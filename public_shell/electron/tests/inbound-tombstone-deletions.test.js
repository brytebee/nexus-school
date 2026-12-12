import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const database = require('../node_modules/@nexus/engine/src/database.js');
const { reconcileStaffPullData } = require('../sync-worker.js');

describe('Desktop Inbound Subject & Grade Deletion Tombstones (LWW)', () => {
  let tmpDir;
  let db;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-tombstones-'));
    database.init(path.join(tmpDir, 'tombstones.db'));
    db = database.getDb();
  });

  beforeEach(() => {
    db.exec(`
      DELETE FROM student_records;
      DELETE FROM teacher_allocations;
      DELETE FROM teachers;
      DELETE FROM students;
    `);
    db.prepare(`INSERT INTO teachers (id, name, is_active) VALUES ('TCH-07', 'Rose Sani', 1)`).run();
    db.prepare(`INSERT INTO teachers (id, name, is_active) VALUES ('TCH-9D', 'Grade5 Teacher', 1)`).run();
    db.prepare(`INSERT INTO students (id, name, class_name, class_arm, is_active) VALUES ('STU-J1', 'Japheth', 'JSS 1', '', 1)`).run();
    db.prepare(`INSERT INTO students (id, name, class_name, class_arm, is_active) VALUES ('STU-G5', 'David', 'Grade 5', 'British Nigeria', 1)`).run();
    db.prepare(`INSERT INTO students (id, name, class_name, class_arm, is_active) VALUES ('STU-S1', 'Goodness', 'SSS 1', 'Science', 1)`).run();
  });

  afterAll(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  });

  it('deletes JSS/SSS duplicate subjects under subjectDeletions while preserving Grade 5, SSS Civic, and post-delete edits', () => {
    // Stale JSS 1 History & Civic Education rows + stale allocation + newer post-delete entry + legitimate Grade 5 History & SSS Civic
    db.prepare(`
      INSERT INTO student_records (student_id, subject, assessment, score, academic_session, term, timestamp)
      VALUES
        ('STU-J1', 'History', 'Exam', 18, '2026/2027', 'First Term', '2026-12-10T10:00:00.000Z'),
        ('STU-J1', 'Civic Education', 'Exam', 17, '2026/2027', 'First Term', '2026-12-10T10:00:00.000Z'),
        ('STU-J1', 'Nigerian History', 'Exam', 81, '2026/2027', 'First Term', '2026-12-10T10:00:00.000Z'),
        ('STU-G5', 'History', 'Exam', 75, '2026/2027', 'First Term', '2026-12-10T10:00:00.000Z'),
        ('STU-S1', 'Civic Education', 'Exam', 94, '2026/2027', 'First Term', '2026-12-10T10:00:00.000Z'),
        ('STU-S1', 'History', 'Exam', 90, '2026/2027', 'First Term', '2026-12-12T12:00:00.000Z')
    `).run();

    db.prepare(`INSERT INTO teacher_allocations (teacher_id, class_name, subject) VALUES ('TCH-07', 'JSS 1', 'History')`).run();
    db.prepare(`INSERT INTO teacher_allocations (teacher_id, class_name, subject) VALUES ('TCH-07', 'JSS 1', 'Nigerian History')`).run();
    db.prepare(`INSERT INTO teacher_allocations (teacher_id, class_name, subject) VALUES ('TCH-9D', 'Grade 5 British Nigeria', 'History')`).run();

    reconcileStaffPullData(db, {
      ok: true,
      subjectDeletions: [
        {
          subject: 'Civic Education',
          classNames: ['JSS 1', 'JSS 2', 'JSS 3'],
          classPrefixes: [],
          academicSession: '2026/2027',
          term: 'First Term',
          cleanAllocations: true,
          deletedAt: '2026-12-12T10:00:00.000Z',
        },
        {
          subject: 'History',
          classNames: [],
          classPrefixes: ['JSS', 'SSS'],
          academicSession: '2026/2027',
          term: 'First Term',
          cleanAllocations: true,
          deletedAt: '2026-12-12T10:00:00.000Z',
        },
      ],
    });

    const remainingRecords = db.prepare(`SELECT student_id, subject, score FROM student_records ORDER BY student_id, subject`).all();
    expect(remainingRecords).toEqual([
      { student_id: 'STU-G5', subject: 'History', score: 75 },
      { student_id: 'STU-J1', subject: 'Nigerian History', score: 81 },
      { student_id: 'STU-S1', subject: 'Civic Education', score: 94 },
      { student_id: 'STU-S1', subject: 'History', score: 90 }, // preserved because timestamp 12:00Z > 10:00Z
    ]);

    const remainingAllocs = db.prepare(`SELECT class_name, subject FROM teacher_allocations ORDER BY class_name, subject`).all();
    expect(remainingAllocs).toEqual([
      { class_name: 'Grade 5 British Nigeria', subject: 'History' },
      { class_name: 'JSS 1', subject: 'Nigerian History' },
    ]);
  });

  it('applies single gradeDeletions under LWW', () => {
    db.prepare(`
      INSERT INTO student_records (student_id, subject, assessment, score, academic_session, term, timestamp)
      VALUES ('STU-J1', 'Civic Education', 'CA1', 15, '2026/2027', 'First Term', '2026-12-11T08:00:00.000Z')
    `).run();

    reconcileStaffPullData(db, {
      ok: true,
      gradeDeletions: [
        {
          studentId: 'STU-J1',
          subject: 'Civic Education',
          assessment: 'CA1',
          academicSession: '2026/2027',
          term: 'First Term',
          deletedAt: '2026-12-12T09:00:00.000Z',
        },
      ],
    });

    const rows = db.prepare(`SELECT * FROM student_records WHERE student_id = 'STU-J1'`).all();
    expect(rows.length).toBe(0);
  });
});
