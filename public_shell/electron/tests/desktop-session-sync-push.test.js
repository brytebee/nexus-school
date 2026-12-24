import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const database = require('../node_modules/@nexus/engine/src/database.js');
const {
  pushSchoolDelta,
  pushClassesToWebsite,
  pushStaffRosterToWebsite,
  reconcileStaffPullData,
} = require('../sync-worker.js');

describe('Canonical 2026/2027 default & desktop active period sync push', () => {
  let tmpDir;
  let db;
  const originalFetch = globalThis.fetch;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-session-sync-'));
    database.init(path.join(tmpDir, 'session-sync.db'));
    db = database.getDb();
  });

  beforeEach(() => {
    db.exec(`
      DELETE FROM sync_warnings;
      DELETE FROM student_records;
      DELETE FROM teachers;
      DELETE FROM students;
      DELETE FROM class_configs;
      DELETE FROM app_settings;
      DELETE FROM school_term_config;
    `);
    db.prepare(`INSERT INTO school_term_config (id, academic_session, term) VALUES (1, '2026/2027', 'Second Term')`).run();
    db.prepare(`INSERT INTO app_settings (key, value) VALUES ('school_cloud_id', 'cloud-test-1')`).run();
    db.prepare(`INSERT INTO app_settings (key, value) VALUES ('school_website_url', 'https://thepotters.com.ng')`).run();
    db.prepare(`INSERT INTO app_settings (key, value) VALUES ('portal_slug', 'thepotters')`).run();
    db.prepare(`INSERT INTO app_settings (key, value) VALUES ('school_website_sync_token', 'sync-secret-123')`).run();
    db.prepare(`INSERT INTO system_settings (key, value) VALUES ('class_hierarchy', '["Grade 1"]') ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run();
    db.prepare(`INSERT INTO class_configs (hierarchy_class, max_subjects, curriculum_type) VALUES ('Grade 1', 12, 'ACE_ILS')`).run();
    db.prepare(`INSERT INTO teachers (id, name, email, is_active) VALUES ('TCH-1', 'Grace Hopper', 'grace@school.ng', 1)`).run();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  afterAll(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  });

  it('seeds 2026/2027 as the default current_academic_session in system_settings', () => {
    const row = db.prepare(`SELECT value FROM system_settings WHERE key = 'current_academic_session'`).get();
    expect(row?.value).toBe('2026/2027');
  });

  it('includes desktop active academicSession and termName in pushClassesToWebsite & pushStaffRosterToWebsite payloads', async () => {
    const calls = [];
    globalThis.fetch = vi.fn(async (url, opts) => {
      calls.push({ url, body: JSON.parse(opts.body) });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const classRes = await pushClassesToWebsite();
    expect(classRes.ok).toBe(true);

    const staffRes = await pushStaffRosterToWebsite({ force: true });
    expect(staffRes.ok).toBe(true);

    const classesCall = calls.find((c) => c.url.endsWith('/api/sync/classes'));
    const staffCall = calls.find((c) => c.url.endsWith('/api/sync/staff'));
    expect(classesCall?.body?.academicSession).toBe('2026/2027');
    expect(classesCall?.body?.termName).toBe('Second Term');
    expect(classesCall?.body?.calendarUpdatedAt).toBeTruthy();
    expect(classesCall?.body?.periodVersion).toBeGreaterThanOrEqual(1);
    expect(staffCall?.body?.academicSession).toBe('2026/2027');
    expect(staffCall?.body?.termName).toBe('Second Term');
    expect(staffCall?.body?.calendarUpdatedAt).toBeTruthy();
    expect(staffCall?.body?.periodVersion).toBeGreaterThanOrEqual(1);
  });

  it('records a sync_warnings entry instead of swallowing errors when a pulled grade fails constraint checks', () => {
    db.exec(`
      CREATE TEMP TRIGGER fail_student_records_insert
      BEFORE INSERT ON student_records
      BEGIN
        SELECT RAISE(ABORT, 'simulated_constraint_failure');
      END;
    `);
    try {
      reconcileStaffPullData(db, {
        ok: true,
        grades: [
          {
            studentId: 'STU-999',
            subject: 'Mathematics',
            assessment: 'Exam',
            score: 80,
            academicSession: '2026/2027',
            term: 'First Term',
          },
        ],
      });
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_student_records_insert;');
    }

    const warnings = db.prepare(`SELECT * FROM sync_warnings WHERE device_id = 'CLOUD_PULL'`).all();
    expect(warnings.length).toBeGreaterThanOrEqual(1);
    expect(warnings[0].mismatched_subject).toContain('grade:Mathematics:');
  });

  it('includes total_adjustments, online_settled, and fee_status in pushSchoolDelta and forwards financialSnapshot to website', async () => {
    db.exec(`
      DELETE FROM fee_adjustments;
      DELETE FROM fee_transactions;
      DELETE FROM student_fees;
    `);
    db.prepare(`INSERT INTO students (id, name, class_name, parent_phone, is_active) VALUES ('STU-FIN-1', 'Ada Obi', 'Grade 1', '08012345678', 1)`).run();
    db.prepare(`INSERT INTO students (id, name, class_name, parent_phone, is_active) VALUES ('STU-FIN-2', 'Waived Kid', 'Grade 1', '08012345679', 1)`).run();
    db.prepare(`INSERT INTO student_fees (student_id, academic_session, term, total_billed, total_paid, status) VALUES ('STU-FIN-1', '2026/2027', 'Second Term', 50000, 40000, 'partial')`).run();
    db.prepare(`INSERT INTO student_fees (student_id, academic_session, term, total_billed, total_paid, status) VALUES ('STU-FIN-2', '2026/2027', 'Second Term', 0, 0, 'cleared')`).run();
    db.prepare(`INSERT INTO fee_adjustments (student_id, academic_session, term, adjustment_type, amount) VALUES ('STU-FIN-2', '2026/2027', 'Second Term', 'scholarship', 50000)`).run();
    db.prepare(`INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method, reference_number) VALUES ('STU-FIN-1', '2026/2027', 'Second Term', 15000, 'paystack', 'PAY-TEST-1')`).run();
    db.prepare(`INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method, reference_number) VALUES ('STU-FIN-1', '2026/2027', 'Second Term', 25000, 'cash', 'MAN-TEST-1')`).run();

    const calls = [];
    globalThis.fetch = vi.fn(async (url, opts) => {
      calls.push({ url, body: opts?.body ? JSON.parse(opts.body) : null });
      return new Response(JSON.stringify({ ok: true, synced_at: '2026-12-19T08:00:00Z' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const res = await pushSchoolDelta();
    expect(res.ok).toBe(true);

    const pushCall = calls.find((c) => c.url.endsWith('/api/sync/push'));
    expect(pushCall).toBeTruthy();
    const stu1 = pushCall.body.delta.students.find((s) => s.id === 'STU-FIN-1');
    const stu2 = pushCall.body.delta.students.find((s) => s.id === 'STU-FIN-2');
    expect(stu1.online_settled).toBe(15000);
    expect(stu1.fee_status).toBe('partial');
    expect(stu2.total_adjustments).toBe(50000);
    expect(stu2.fee_status).toBe('cleared');

    const finCall = calls.find((c) => c.url.endsWith('/api/sync/financials'));
    expect(finCall).toBeTruthy();
    expect(finCall.body.academicSession).toBe('2026/2027');
    expect(finCall.body.term).toBe('Second Term');
    expect(finCall.body.totalAdjustments).toBe(50000);
    expect(finCall.body.onlinePaidTotal).toBe(15000);
    expect(finCall.body.manualPaidTotal).toBe(25000);
    expect(finCall.body.onlineByStudent['STU-FIN-1']).toBe(15000);
    expect(finCall.body.adjustmentsByStudent['STU-FIN-2']).toBe(50000);
  });

  it('auto-consolidates unpaid prior-term balance into Second Term prior_arrears and emits carried_forward in term_fees before push', async () => {
    db.exec(`
      DELETE FROM fee_adjustments;
      DELETE FROM fee_transactions;
      DELETE FROM student_fees;
      DELETE FROM students;
    `);
    db.prepare(`INSERT INTO students (id, name, class_name, parent_phone, is_active) VALUES ('STU-PRIOR-1', 'Jeremy Philip', 'Grade 1', '08112491539', 1)`).run();
    db.prepare(`INSERT INTO student_fees (student_id, academic_session, term, term_billed, prior_arrears, total_billed, total_paid, status) VALUES ('STU-PRIOR-1', '2026/2027', 'First Term', 50000, 0, 50000, 35000, 'partial')`).run();
    db.prepare(`INSERT INTO student_fees (student_id, academic_session, term, term_billed, prior_arrears, total_billed, total_paid, status) VALUES ('STU-PRIOR-1', '2026/2027', 'Second Term', 62000, 0, 62000, 0, 'unpaid')`).run();

    const calls = [];
    globalThis.fetch = vi.fn(async (url, opts) => {
      calls.push({ url, body: opts?.body ? JSON.parse(opts.body) : null });
      return new Response(JSON.stringify({ ok: true, synced_at: '2026-12-24T12:00:00Z' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const res = await pushSchoolDelta();
    expect(res.ok).toBe(true);

    const pushCall = calls.find((c) => c.url.endsWith('/api/sync/push'));
    const stu = pushCall.body.delta.students.find((s) => s.id === 'STU-PRIOR-1');
    expect(stu.prior_arrears).toBe(15000);
    expect(stu.term_billed).toBe(62000);
    expect(stu.total_billed).toBe(77000);
    expect(stu.fee_balance).toBe(77000);
    expect(stu.term_fees['First Term 2026/2027'].carried_forward).toBe(15000);
  });
});
