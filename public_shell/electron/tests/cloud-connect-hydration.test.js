import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const database = require('../node_modules/@nexus/engine/src/database.js');
const { downloadPhotoAsDataUri, mapWithConcurrency } = require('../cloud-http.js');
const { reconcileStaffPullData, reconcileCbtPacks } = require('../sync-worker.js');

describe('Cloud Connect hydration: photos, grades, domains, and CBT banks', () => {
  let tmpDir;
  let db;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cloud-hydration-'));
    database.init(path.join(tmpDir, 'hydration-test.db'));
    db = database.getDb();
  });

  beforeEach(() => {
    db.exec(`
      DELETE FROM cbt_questions;
      DELETE FROM cbt_question_banks;
      DELETE FROM student_domains;
      DELETE FROM ils_records;
      DELETE FROM student_records;
      DELETE FROM students;
      DELETE FROM teachers;
      DELETE FROM class_configs;
    `);
    db.prepare(`INSERT INTO class_configs (hierarchy_class, max_subjects) VALUES (?, ?)`).run('JSS 1', 12);
    db.prepare(`INSERT INTO teachers (id, name) VALUES (?, ?)`).run('TCH-1', 'Ada Lovelace');
    db.prepare(`INSERT INTO students (id, name, class_name, class_arm) VALUES (?, ?, ?, ?)`)
      .run('STU-1', 'Test Student', 'JSS 1', 'A');
  });

  afterAll(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  });

  it('downloads remote photos to offline base64 data URIs and falls back cleanly on errors', async () => {
    const imgBytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]);
    const okFetch = vi.fn().mockResolvedValue(
      new Response(imgBytes, { status: 200, headers: { 'Content-Type': 'image/jpeg; charset=utf-8' } })
    );
    const dataUri = await downloadPhotoAsDataUri('https://res.cloudinary.com/demo/image/upload/test.jpg', {
      fetchImpl: okFetch,
      sleepFn: () => Promise.resolve(),
    });
    expect(dataUri).toBe(`data:image/jpeg;base64,${Buffer.from(imgBytes).toString('base64')}`);

    const failFetch = vi.fn().mockRejectedValue(new Error('network down'));
    const fallback = await downloadPhotoAsDataUri('https://res.cloudinary.com/demo/image/upload/test.jpg', {
      fetchImpl: failFetch,
      maxAttempts: 1,
    });
    expect(fallback).toBe('https://res.cloudinary.com/demo/image/upload/test.jpg');

    const mapped = await mapWithConcurrency(['a', 'b', 'c'], 2, async (x) => x.toUpperCase());
    expect(mapped).toEqual(['A', 'B', 'C']);
  });

  it('reconciles grades, ILS PAC records, and domains from staff/pull into SQLite', () => {
    const res = reconcileStaffPullData(db, {
      ok: true,
      counts: { grades: 1, ilsGrades: 1, domains: 1 },
      grades: [
        {
          studentId: 'STU-1',
          subject: 'Mathematics',
          assessment: 'FULL',
          score: 89,
          breakdown: { ca1: 18, ca2: 17, exam: 54 },
          teacherId: 'TCH-1',
          academicSession: '2026/2027',
          term: 'First Term',
          updatedAt: '2026-11-14T18:18:44.000Z',
        },
      ],
      ilsGrades: [
        {
          studentId: 'STU-1',
          subject: 'English PACE',
          packNumber: 1042,
          score: 92,
          passed: 1,
          teacherId: 'TCH-1',
          academicSession: '2026/2027',
          term: 'First Term',
          updatedAt: '2026-11-14T18:18:44.000Z',
        },
      ],
      domains: [
        {
          student_id: 'STU-1',
          academic_session: '2026/2027',
          term: 'First Term',
          domain_type: 'affective',
          trait: 'Punctuality',
          grade: 'A',
        },
      ],
      serverTime: '2026-12-05T18:00:00.000Z',
    });

    expect(res.ok).toBe(true);
    const grade = db.prepare(`SELECT score, teacher_id FROM student_records WHERE student_id = 'STU-1'`).get();
    expect(grade).toEqual({ score: 89, teacher_id: 'TCH-1' });
    const ils = db.prepare(`SELECT score, passed FROM ils_records WHERE student_id = 'STU-1'`).get();
    expect(ils).toEqual({ score: 92, passed: 1 });
    const domain = db.prepare(`SELECT grade FROM student_domains WHERE student_id = 'STU-1'`).get();
    expect(domain).toEqual({ grade: 'A' });
  });

  it('reconciles CBT question banks and questions idempotently without duplicates', () => {
    const samplePacks = [
      {
        pack_id: 'pack_math_jss1',
        title: 'JSS 1 Mathematics Bank',
        subject: 'Mathematics',
        class_category: 'JSS 1',
        is_premium: false,
        questions: [
          {
            question_text: 'What is 2 + 2?',
            option_a: '3',
            option_b: '4',
            option_c: '5',
            option_d: '6',
            correct_option: 'b',
            marks: 2,
            difficulty: 'easy',
          },
        ],
      },
    ];

    const first = reconcileCbtPacks(db, samplePacks);
    expect(first).toEqual({ ok: true, banksSeeded: 1, questionsSeeded: 1 });

    const second = reconcileCbtPacks(db, samplePacks);
    expect(second).toEqual({ ok: true, banksSeeded: 1, questionsSeeded: 0 });

    const bankCount = db.prepare('SELECT COUNT(*) AS c FROM cbt_question_banks').get().c;
    const qRow = db.prepare('SELECT correct_option, marks FROM cbt_questions').get();
    expect(bankCount).toBe(1);
    expect(qRow).toEqual({ correct_option: 'B', marks: 2 });
  });

  it('coerces JS boolean passed values (true/false) cleanly for extended PAC numbers (101+) and resolves arm-level ILS configs', () => {
    const res = reconcileStaffPullData(db, {
      ok: true,
      counts: { ilsGrades: 2 },
      ilsGrades: [
        {
          studentId: 'STU-1',
          subject: 'Math PACE',
          packNumber: 101,
          score: 94,
          passed: true,
          teacherId: 'TCH-1',
          academicSession: '2026/2027',
          term: 'First Term',
          updatedAt: '2026-12-10T12:00:00.000Z',
        },
        {
          studentId: 'STU-1',
          subject: 'Math PACE',
          packNumber: 102,
          score: 65,
          passed: false,
          teacherId: 'TCH-1',
          academicSession: '2026/2027',
          term: 'First Term',
          updatedAt: '2026-12-10T12:00:00.000Z',
        },
      ],
      serverTime: '2026-12-10T12:01:00.000Z',
    });

    expect(res.ok).toBe(true);
    const rows = db.prepare(
      `SELECT pack_number, score, passed FROM ils_records WHERE student_id = 'STU-1' AND subject = 'Math PACE' ORDER BY pack_number`
    ).all();
    expect(rows).toEqual([
      { pack_number: 101, score: 94, passed: 1 },
      { pack_number: 102, score: 65, passed: 0 },
    ]);

    // Verify watermark did NOT drop when valid rows succeeded
    const wm = db.prepare(`SELECT value FROM app_settings WHERE key = 'last_cloud_grades_pull_at'`).get();
    expect(wm?.value).toBe('2026-12-10T12:01:00.000Z');

    // Verify arm-level override beats class-level STANDARD_NIGERIAN even when concatenated ("Grade 5 ACE", "ACE")
    db.prepare(`INSERT OR REPLACE INTO class_configs (hierarchy_class, max_subjects, curriculum_type, pac_count) VALUES ('Grade 5', 5, 'STANDARD_NIGERIAN', 12)`).run();
    db.prepare(`INSERT OR REPLACE INTO class_arm_configs (hierarchy_class, arm, curriculum_type, pac_count, pac_labels) VALUES ('Grade 5', 'ACE', 'ILS', 10, '["501"]')`).run();
    expect(database.getEffectiveCurriculum('Grade 5', 'ACE').type).toBe('ILS');
    expect(database.getEffectiveCurriculum('Grade 5 ACE', 'ACE').type).toBe('ILS');
    expect(database.getEffectiveCurriculum('Grade 5', 'British Nigeria').type).toBe('STANDARD_NIGERIAN');
  });

  it('does not advance last_cloud_grades_pull_at if every pulled ILS record fails', () => {
    db.prepare(`INSERT OR REPLACE INTO app_settings (key, value) VALUES ('last_cloud_grades_pull_at', '2026-12-01T00:00:00.000Z')`).run();
    db.exec(`
      CREATE TEMP TRIGGER fail_ils_insert
      BEFORE INSERT ON ils_records
      BEGIN
        SELECT RAISE(ABORT, 'simulated_ils_failure');
      END;
    `);
    try {
      reconcileStaffPullData(db, {
        ok: true,
        ilsGrades: [
          {
            studentId: 'STU-1',
            subject: 'Word Building PACE',
            packNumber: 103,
            score: 88,
            passed: true,
            academicSession: '2026/2027',
            term: 'First Term',
          },
        ],
        serverTime: '2026-12-10T12:05:00.000Z',
      });
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_ils_insert;');
    }

    const wm = db.prepare(`SELECT value FROM app_settings WHERE key = 'last_cloud_grades_pull_at'`).get();
    expect(wm?.value).toBe('2026-12-01T00:00:00.000Z');
  });
});
