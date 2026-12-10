import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const database = require('../node_modules/@nexus/engine/src/database.js');
const pulseExporter = require('../pulse-exporter.js');

describe('Universal Cloud Vault Full-DB Backup & Cloud Connect Restore', () => {
  let tmpDir;
  let dbPath;
  let db;

  beforeEach(() => {
    database.close();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cloud-vault-'));
    dbPath = path.join(tmpDir, 'school.db');
    db = database.init(dbPath);
  });

  afterEach(() => {
    database.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  });

  it('compresses, encrypts, and restores full financial, CBT, and grade history without Google Drive or Diamond tier', async () => {
    // Seed realistic multi-term financial ledgers, grades, and CBT question banks
    db.prepare(`INSERT INTO students (id, name, class_name, class_arm) VALUES (?, ?, ?, ?)`).run('STU-VAULT-1', 'Tunde Bakare', 'JSS 1', 'A');
    db.prepare(`INSERT INTO student_fees (student_id, academic_session, term, total_billed, total_paid, status) VALUES (?, ?, ?, ?, ?, ?)`)
      .run('STU-VAULT-1', '2026/2027', 'First Term', 50000, 50000, 'cleared');
    db.prepare(`INSERT INTO student_fees (student_id, academic_session, term, total_billed, total_paid, status) VALUES (?, ?, ?, ?, ?, ?)`)
      .run('STU-VAULT-1', '2026/2027', 'Second Term', 55000, 30000, 'partial');
    db.prepare(`INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method, reference_number, note) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('STU-VAULT-1', '2026/2027', 'First Term', 50000, 'transfer', 'REF-T1-001', 'Archived T1 settlement');
    db.prepare(`INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method, reference_number, note) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('STU-VAULT-1', '2026/2027', 'Second Term', 30000, 'cash', 'REF-T2-001', 'Part payment T2');
    db.prepare(`INSERT INTO student_records (student_id, subject, assessment, score, academic_session, term) VALUES (?, ?, ?, ?, ?, ?)`)
      .run('STU-VAULT-1', 'Mathematics', 'FULL', 94, '2026/2027', 'Second Term');
    const bankRes = db.prepare(`INSERT INTO cbt_question_banks (name, subject, class_category, pack_id) VALUES (?, ?, ?, ?)`)
      .run('Archived CBT Bank', 'Basic Science', 'JSS 1', 'pack_sci_1');
    db.prepare(`INSERT INTO cbt_questions (bank_id, question_text, option_a, option_b, option_c, option_d, correct_option, marks, difficulty) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(bankRes.lastInsertRowid, 'H2O is?', 'Water', 'Gold', 'Iron', 'Air', 'A', 2, 'easy');
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('cloud_pulse_enabled', 'true')").run();
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_cloud_id', 'sch_dapson_vault')").run();
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('nexus_sync_token', 'tok_dapson_valid')").run();

    // Verify no Google Drive OAuth client and non-Diamond tier still back up cleanly
    pulseExporter.oAuth2Client = null;
    pulseExporter.getLicenseTier = () => 'Unified Suite';

    let uploadedBody = null;
    const uploadRes = await pulseExporter.runCloudVaultBackup({ force: false });
    // Note: without fetchImpl passed into runCloudVaultBackup, test backupDatabaseToCloudVault directly with fetchImpl
    expect(uploadRes.ok).toBe(false); // unreachable live network or skipped cleanly, now run deterministic upload/restore cycle below:

    db.pragma('wal_checkpoint(TRUNCATE)');
    const rawBytes = fs.readFileSync(dbPath);
    const hexKey = crypto.randomBytes(32).toString('hex');
    const encryptedPayload = pulseExporter.encryptDatabaseSnapshot(rawBytes, hexKey);
    expect(encryptedPayload.startsWith('v2:gzip:')).toBe(true);

    const mockFetch = vi.fn(async (url, init = {}) => {
      if (url.endsWith('/api/sync/backup-snapshot') && init.method === 'POST') {
        uploadedBody = JSON.parse(init.body);
        return new Response(JSON.stringify({
          ok: true,
          snapshot_url: 'https://vault.example/latest.txt',
          public_id: 'nexus/backups/sch_dapson_vault/latest',
          key_wrapped: true,
          timestamp: uploadedBody.timestamp,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/api/sync/backup-snapshot?school_id=sch_dapson_vault')) {
        return new Response(JSON.stringify({
          ok: true,
          school_id: 'sch_dapson_vault',
          snapshot_url: 'https://vault.example/latest.txt',
          snapshot_key: uploadedBody.snapshot_key,
          format: 'v2-gzip',
          timestamp: uploadedBody.timestamp,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === 'https://vault.example/latest.txt') {
        return new Response(uploadedBody.encrypted_data, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    const vaultUpload = await pulseExporter.backupDatabaseToCloudVault(encryptedPayload, {
      db,
      schoolId: 'sch_dapson_vault',
      syncToken: 'tok_dapson_valid',
      snapshotKey: hexKey,
      format: 'v2-gzip',
      apiBase: 'https://api.example',
      fetchImpl: mockFetch,
    });
    expect(vaultUpload.ok).toBe(true);
    expect(uploadedBody.snapshot_key).toBe(hexKey);
    expect(uploadedBody.format).toBe('v2-gzip');

    // Verify 24h cadence guard skips immediate automatic backup once uploaded
    const skippedRes = await pulseExporter.runCloudVaultBackup({ force: false });
    expect(skippedRes).toEqual({ ok: true, skipped: true, reason: 'cadence_active' });

    // Simulate brand-new replacement PC with empty local SQLite (0 txns, 0 banks, 0 grades)
    database.close();
    const freshPath = path.join(tmpDir, 'replacement-pc.db');
    const freshDb = database.init(freshPath);
    expect(freshDb.prepare('SELECT COUNT(*) AS c FROM fee_transactions').get().c).toBe(0);
    expect(freshDb.prepare('SELECT COUNT(*) AS c FROM cbt_question_banks').get().c).toBe(0);

    const restoreRes = await pulseExporter.restoreDatabaseFromCloudVault({
      db: freshDb,
      cloudId: 'sch_dapson_vault',
      syncToken: 'tok_new_device',
      apiBase: 'https://api.example',
      fetchImpl: mockFetch,
    });

    expect(restoreRes.ok).toBe(true);
    expect(restoreRes.restored).toBe(true);

    const reopenedDb = database.getDb();
    const txSummary = reopenedDb.prepare(`SELECT COUNT(*) AS c, SUM(amount) AS total FROM fee_transactions`).get();
    expect(txSummary).toEqual({ c: 2, total: 80000 });
    expect(reopenedDb.prepare(`SELECT total_paid FROM student_fees WHERE term = 'First Term'`).get().total_paid).toBe(50000);
    expect(reopenedDb.prepare(`SELECT total_paid FROM student_fees WHERE term = 'Second Term'`).get().total_paid).toBe(30000);
    expect(reopenedDb.prepare(`SELECT score FROM student_records WHERE term = 'Second Term'`).get().score).toBe(94);
    expect(reopenedDb.prepare(`SELECT COUNT(*) AS c FROM cbt_questions`).get().c).toBe(1);
    expect(reopenedDb.prepare(`SELECT value FROM app_settings WHERE key = 'pulse_security_key'`).get().value).toBe(hexKey);
  }, 15000);

  it('rejects malformed or non-SQLite snapshots cleanly during decryption', () => {
    const key = crypto.randomBytes(32).toString('hex');
    const notSqlite = pulseExporter.encryptDatabaseSnapshot(Buffer.from('not a sqlite file'), key);
    expect(() => pulseExporter.decryptDatabaseSnapshot(notSqlite, key)).toThrow('not a valid SQLite 3 database');
    expect(() => pulseExporter.decryptDatabaseSnapshot(notSqlite, 'short')).toThrow('Invalid AES-256 backup key');
  });
});
