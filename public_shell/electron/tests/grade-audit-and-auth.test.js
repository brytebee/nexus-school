import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const database = require('../node_modules/@nexus/engine/src/database.js');

describe('Strict (class, subject) Teacher Auth & Grade Audit Trail', () => {
  let tmpDir;
  let db;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-grade-audit-'));
    database.init(path.join(tmpDir, 'audit-test.db'));
    db = database.getDb();
  });

  beforeEach(() => {
    db.exec(`
      DELETE FROM grade_audit_logs;
      DELETE FROM ils_records;
      DELETE FROM student_records;
      DELETE FROM teacher_allocations;
      DELETE FROM teachers;
      DELETE FROM students;
    `);

    db.prepare(`INSERT INTO teachers (id, name) VALUES (?, ?)`).run('TCH-MATH-GOLD', 'Mr. Gold');
    db.prepare(`INSERT INTO teacher_allocations (teacher_id, class_name, subject) VALUES (?, ?, ?)`).run(
      'TCH-MATH-GOLD',
      'JSS 1 Gold',
      'Mathematics'
    );
    db.prepare(`INSERT INTO students (id, name, class_name, class_arm, is_active) VALUES (?, ?, ?, ?, 1)`).run(
      'STU-GOLD-1',
      'Ada Gold',
      'JSS 1',
      'Gold'
    );
    db.prepare(`INSERT INTO students (id, name, class_name, class_arm, is_active) VALUES (?, ?, ?, ?, 1)`).run(
      'STU-DIAMOND-1',
      'Chidi Diamond',
      'JSS 1',
      'Diamond'
    );
    db.prepare(`INSERT INTO students (id, name, class_name, class_arm, is_active) VALUES (?, ?, ?, ?, 1)`).run(
      'STU-SS3-1',
      'Tunde SS3',
      'SS 3',
      'Science'
    );
  });

  afterAll(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  });

  it('rejects cross-arm and cross-class grade writes for unallocated (class, subject)', () => {
    const okAccess = database.verifyTeacherClassSubjectAllocation(db, 'TCH-MATH-GOLD', {
      className: 'JSS 1 Gold',
      subject: 'Mathematics',
    });
    expect(okAccess.allowed).toBe(true);
    expect(okAccess.isStudentAuthorized('JSS 1', 'Gold')).toBe(true);
    expect(okAccess.isStudentAuthorized('JSS 1', 'Diamond')).toBe(false);
    expect(okAccess.isStudentAuthorized('SS 3', 'Science')).toBe(false);

    const wrongArm = database.verifyTeacherClassSubjectAllocation(db, 'TCH-MATH-GOLD', {
      className: 'JSS 1',
      classArm: 'Diamond',
      subject: 'Mathematics',
    });
    expect(wrongArm.allowed).toBe(false);

    const wrongSubject = database.verifyTeacherClassSubjectAllocation(db, 'TCH-MATH-GOLD', {
      className: 'JSS 1 Gold',
      subject: 'English Language',
    });
    expect(wrongSubject.allowed).toBe(false);
  });

  it('records grade audit entries across all 5 channels including mobile_app and skips no-op updates', () => {
    const channels = ['web_staff', 'lan_staff', 'desktop_app', 'desktop_sync', 'mobile_app'];
    channels.forEach((ch, idx) => {
      const inserted = database.recordGradeAudit(db, {
        studentId: 'STU-GOLD-1',
        subject: 'Mathematics',
        assessment: 'FULL',
        academicSession: '2026/2027',
        term: 'First Term',
        previousScore: idx === 0 ? null : 60 + idx - 1,
        newScore: 60 + idx,
        action: idx === 0 ? 'insert' : 'update',
        actorTeacherId: 'TCH-MATH-GOLD',
        channel: ch,
      });
      expect(inserted).toBe(true);
    });

    const noop = database.recordGradeAudit(db, {
      studentId: 'STU-GOLD-1',
      subject: 'Mathematics',
      assessment: 'FULL',
      academicSession: '2026/2027',
      term: 'First Term',
      previousScore: 64,
      newScore: 64,
      previousBreakdown: { CA1: 24, Exam: 40 },
      newBreakdown: { Exam: 40, CA1: 24 },
      action: 'update',
      actorTeacherId: 'TCH-MATH-GOLD',
      channel: 'lan_staff',
    });
    expect(noop).toBe(false);

    const rows = db.prepare('SELECT channel, actor_name, student_name FROM grade_audit_logs ORDER BY id ASC').all();
    expect(rows.map((r) => r.channel)).toEqual(channels);
    expect(rows[0].actor_name).toBe('Mr. Gold');
    expect(rows[0].student_name).toBe('Ada Gold');

    db.prepare(`
      INSERT INTO ils_records (student_id, academic_session, term, subject, pack_number, score, passed, teacher_id)
      VALUES ('STU-GOLD-1', '2026/2027', 'First Term', 'Mathematics', 101, 92, 1, 'TCH-MATH-GOLD')
    `).run();
    const ilsRow = db.prepare(`SELECT teacher_id FROM ils_records WHERE student_id = 'STU-GOLD-1'`).get();
    expect(ilsRow.teacher_id).toBe('TCH-MATH-GOLD');
  });
});
