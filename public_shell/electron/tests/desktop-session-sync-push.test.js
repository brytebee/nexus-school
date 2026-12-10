import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const database = require('../node_modules/@nexus/engine/src/database.js');
const {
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
    expect(staffCall?.body?.academicSession).toBe('2026/2027');
    expect(staffCall?.body?.termName).toBe('Second Term');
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
});
