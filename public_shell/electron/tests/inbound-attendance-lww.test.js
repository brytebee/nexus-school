import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const database = require('../node_modules/@nexus/engine/src/database.js');
const { reconcileStaffPullData } = require('../sync-worker.js');

describe('Desktop Inbound Attendance LWW & Session Normalization', () => {
  let tmpDir;
  let db;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-att-lww-'));
    database.init(path.join(tmpDir, 'att-lww.db'));
    db = database.getDb();
  });

  beforeEach(() => {
    db.exec(`
      DELETE FROM student_attendance;
      DELETE FROM daily_attendance;
      DELETE FROM students;
      DELETE FROM school_term_config;
    `);
    db.prepare(`INSERT INTO school_term_config (id, academic_session, term) VALUES (1, '2026/2027', 'First Term')`).run();
    db.prepare(`INSERT INTO students (id, name, class_name, class_arm, is_active) VALUES ('STU-1', 'Alice', 'JSS 2', '', 1)`).run();
    db.prepare(`INSERT INTO students (id, name, class_name, class_arm, is_active) VALUES ('STU-2', 'Bob', 'Grade 6', 'ACE', 1)`).run();
  });

  afterAll(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  });

  it('normalizes Sep–Dec 2026 local rows mis-tagged 2025/2026 without touching pre-Aug 2026 rows', () => {
    db.prepare(`
      INSERT INTO daily_attendance (student_id, class_name, date, status, academic_session, term)
      VALUES
        ('STU-1', 'JSS 2', '2025-10-10', 'Present', '2025/2026', 'First Term'),
        ('STU-1', 'JSS 2', '2026-09-21', 'Present', '2025/2026', 'First Term'),
        ('STU-2', 'Grade 6 ACE', '2026-10-02', 'Present', '2025/2026', 'First Term')
    `).run();
    db.prepare(`
      INSERT INTO student_attendance (student_id, academic_session, term, total_days, days_attended)
      VALUES ('STU-1', '2026/2027', 'First Term', 1, 0)
    `).run();

    reconcileStaffPullData(db, { ok: true, attendance: [] });

    const rows = db.prepare(`SELECT student_id, date, academic_session FROM daily_attendance ORDER BY date ASC`).all();
    expect(rows).toEqual([
      { student_id: 'STU-1', date: '2025-10-10', academic_session: '2025/2026' },
      { student_id: 'STU-1', date: '2026-09-21', academic_session: '2026/2027' },
      { student_id: 'STU-2', date: '2026-10-02', academic_session: '2026/2027' },
    ]);

    const summary = db.prepare(`SELECT total_days, days_attended FROM student_attendance WHERE student_id = 'STU-1' AND academic_session = '2026/2027'`).get();
    expect(summary).toEqual({ total_days: 2, days_attended: 1 });
  });

  it('applies inbound cloud academic_session and LWW updated_at while shielding newer local edits', () => {
    try { db.exec(`ALTER TABLE daily_attendance ADD COLUMN updated_at TEXT DEFAULT NULL;`); } catch (_) {}

    // STU-1 on 2026-11-10 has an older timestamped local Absent row -> newer cloud Present should win
    // STU-2 on 2026-11-10 has a newer timestamped local Excused row -> stale cloud Absent must be shielded
    db.prepare(`
      INSERT INTO daily_attendance (student_id, class_name, date, status, academic_session, term, updated_at)
      VALUES
        ('STU-1', 'JSS 2', '2026-11-10', 'Absent', '2025/2026', 'First Term', '2026-12-10T10:00:00.000Z'),
        ('STU-2', 'Grade 6 ACE', '2026-11-10', 'Excused', '2026/2027', 'First Term', '2026-12-12T05:00:00.000Z')
    `).run();

    reconcileStaffPullData(db, {
      ok: true,
      attendance: [
        {
          studentId: 'STU-1',
          className: 'JSS 2',
          date: '2026-11-10',
          status: 'Present',
          academicSession: '2026/2027',
          term: 'First Term',
          updatedAt: '2026-12-12T06:00:00.000Z',
        },
        {
          studentId: 'STU-2',
          className: 'Grade 6',
          classArm: 'ACE',
          date: '2026-11-10',
          status: 'Absent',
          academicSession: '2026/2027',
          term: 'First Term',
          updatedAt: '2026-12-11T18:00:00.000Z',
        },
      ],
    });

    const row1 = db.prepare(`SELECT status, academic_session, updated_at FROM daily_attendance WHERE student_id = 'STU-1' AND date = '2026-11-10'`).get();
    const row2 = db.prepare(`SELECT status, academic_session, updated_at FROM daily_attendance WHERE student_id = 'STU-2' AND date = '2026-11-10'`).get();

    expect(row1.status).toBe('Present');
    expect(row1.academic_session).toBe('2026/2027');
    expect(row1.updated_at).toBe('2026-12-12T06:00:00.000Z');

    expect(row2.status).toBe('Excused');
    expect(row2.updated_at).toBe('2026-12-12T05:00:00.000Z');
  });
});
