/**
 * tests/receipt-generator.test.js
 *
 * Tests for the branded PDF receipt generator (receipt-generator.js).
 * Verifies:
 *   - generateReceiptPdf() resolves to a non-empty Buffer
 *   - Output is valid PDF (starts with %PDF magic bytes)
 *   - Works when schoolLogoB64 is omitted (fallback header path)
 *   - Works when allocations list is empty
 *   - Handles corrupt logo base64 gracefully (try/catch in generator)
 *   - Larger allocations set produces a larger PDF
 */
import { describe, it, expect } from 'vitest';

// pdfkit is a pure Node.js dependency — Vitest runs in Node, so we can import real module.
const { generateReceiptPdf } = require('../receipt-generator');

const BASE_DATA = {
  schoolName:      'Nexus Academy',
  schoolAddress:   '1 School Lane, Lagos',
  schoolPhone:     '08012345678',
  studentName:     'Ada Okonkwo',
  studentClass:    'JSS 2B',
  parentEmail:     'parent@example.com',
  academicSession: '2025/2026',
  term:            'Third Term',
  reference:       'PAY-TEST-001',
  paymentDate:     '06/07/2026',
  paymentMethod:   'Paystack Online',
  amountPaid:      15000,
  allocations: [
    { name: 'School Fees',   amount: 10000, balance: 0 },
    { name: 'Computer Levy', amount:  5000, balance: 0 },
  ],
};

describe('Receipt PDF Generator', () => {
  it('resolves to a non-empty Buffer', async () => {
    const buf = await generateReceiptPdf(BASE_DATA);
    expect(buf).toBeInstanceOf(Buffer);
    expect(buf.length).toBeGreaterThan(500);
  });

  it('output begins with the PDF magic bytes (%PDF)', async () => {
    const buf = await generateReceiptPdf(BASE_DATA);
    const header = buf.subarray(0, 4).toString('ascii');
    expect(header).toBe('%PDF');
  });

  it('works when schoolLogoB64 is not provided (fallback drawDefaultHeader path)', async () => {
    const buf = await generateReceiptPdf({ ...BASE_DATA, schoolLogoB64: undefined });
    expect(buf).toBeInstanceOf(Buffer);
    expect(buf.length).toBeGreaterThan(500);
  });

  it('works when allocations array is empty', async () => {
    const buf = await generateReceiptPdf({ ...BASE_DATA, allocations: [] });
    expect(buf).toBeInstanceOf(Buffer);
    expect(buf.length).toBeGreaterThan(500);
  });

  it('works when parentEmail is not provided', async () => {
    const buf = await generateReceiptPdf({ ...BASE_DATA, parentEmail: undefined });
    expect(buf).toBeInstanceOf(Buffer);
    expect(buf.length).toBeGreaterThan(500);
  });

  it('falls back gracefully when schoolLogoB64 is an invalid base64 string', async () => {
    // The generator wraps logo decode in try/catch — must not reject
    await expect(generateReceiptPdf({ ...BASE_DATA, schoolLogoB64: 'NOT_VALID_BASE64!!!' }))
      .resolves.toBeInstanceOf(Buffer);
  });

  it('renders correctly when schoolLogoB64 is a data URI (data:image/png;base64,...)', async () => {
    // This is the exact format identityPacket.logoBase64 stores —
    // the fix strips the prefix before Buffer.from() to prevent silent corruption.
    // A 1×1 transparent PNG in data URI form:
    const DATA_URI_LOGO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const buf = await generateReceiptPdf({ ...BASE_DATA, schoolLogoB64: DATA_URI_LOGO });
    expect(buf).toBeInstanceOf(Buffer);
    expect(buf.subarray(0, 4).toString('ascii')).toBe('%PDF');
    // Must produce a valid PDF regardless of the logo format
    expect(buf.length).toBeGreaterThan(500);
  });

  it('produces a larger buffer when there are more allocation rows', async () => {
    const sparse = await generateReceiptPdf({ ...BASE_DATA, allocations: [] });
    const rich   = await generateReceiptPdf({
      ...BASE_DATA,
      allocations: Array.from({ length: 10 }, (_, i) => ({
        name: `Fee Item ${i + 1}`, amount: 1000 * (i + 1), balance: 0,
      })),
    });
    expect(rich.length).toBeGreaterThan(sparse.length);
  });

  // ── Safeguard assertions for recent production fixes ───────────────────────
  const extractPdfText = (buf) => {
    const zlib = require('zlib');
    const str = buf.toString('latin1');
    const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
    let match;
    let fullText = '';
    while ((match = streamRegex.exec(str)) !== null) {
      try {
        const decomp = zlib.inflateSync(Buffer.from(match[1], 'binary')).toString('latin1');
        const hexRegex = /<([0-9a-fA-F]+)>/g;
        let h;
        while ((h = hexRegex.exec(decomp)) !== null) {
          fullText += Buffer.from(h[1], 'hex').toString('latin1');
        }
      } catch (_) {}
    }
    return fullText;
  };

  it('renders parentName in BILL TO section when provided', async () => {
    const buf = await generateReceiptPdf({ ...BASE_DATA, parentName: 'Dr. Emeka Ani' });
    const text = extractPdfText(buf);
    expect(text).toContain('BILL TO:');
    expect(text).toContain('Dr. Emeka Ani');
  });

  it('falls back to "Dear Parent" when parentName is omitted or blank', async () => {
    const buf = await generateReceiptPdf({ ...BASE_DATA, parentName: undefined });
    const text = extractPdfText(buf);
    expect(text).toContain('BILL TO:');
    expect(text).toContain('Dear Parent');
  });

  it('uses standard NGN currency formatting and net school credit wording without broken symbols (¦)', async () => {
    const buf = await generateReceiptPdf(BASE_DATA);
    const text = extractPdfText(buf);
    expect(text).toContain('Allocated (NGN)');
    expect(text).toContain('Remaining Balance (NGN)');
    expect(text).toContain('AMOUNT CREDITED (NGN)');
    expect(text).toContain('Credited to school after applicable transaction fees.');
    expect(text).not.toContain('¦');
  });

  it('formats single ward as Student: and multiple wards as Wards: N Students', async () => {
    const singleBuf = await generateReceiptPdf({ ...BASE_DATA, studentName: 'Ada Okonkwo' });
    const singleText = extractPdfText(singleBuf);
    expect(singleText).toContain('Student: Ada Okonkwo');

    const multiBuf = await generateReceiptPdf({ ...BASE_DATA, studentName: 'Ada Okonkwo, Chidi Okonkwo' });
    const multiText = extractPdfText(multiBuf);
    expect(multiText).toContain('Wards: 2 Students (See Details Below)');
  });

  it('handles remote HTTP image URL gracefully when unreachable without throwing', async () => {
    const buf = await generateReceiptPdf({
      ...BASE_DATA,
      schoolLogoB64: 'http://127.0.0.1:59999/nonexistent-logo.png',
    });
    expect(buf).toBeInstanceOf(Buffer);
    expect(buf.subarray(0, 4).toString('ascii')).toBe('%PDF');
    const text = extractPdfText(buf);
    expect(text).toContain('Nexus Academy');
  });
});
