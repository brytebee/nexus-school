import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import BetterSqlite3 from 'better-sqlite3';

const { database, server, gradingConfigResolver } = require('@nexus/engine');
const syncWorker = require('../sync-worker');

describe('Electron Section Results Config & Sync Integration', () => {
  let db;
  let origFetch;
  let tempDir;

  beforeEach(() => {
    origFetch = global.fetch;
    db = database.init(':memory:');
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-sec-csv-'));

    try { db.exec("ALTER TABLE class_configs ADD COLUMN curriculum_type TEXT DEFAULT 'STANDARD_NIGERIAN'"); } catch (_) {}
    try { db.exec("ALTER TABLE class_configs ADD COLUMN pac_count INTEGER DEFAULT 12"); } catch (_) {}
    try { db.exec("ALTER TABLE class_configs ADD COLUMN pac_labels TEXT DEFAULT NULL"); } catch (_) {}
    try { db.exec("DELETE FROM department_managers"); } catch (_) {}
    try { db.exec("DELETE FROM class_configs"); } catch (_) {}
    try { db.exec("DELETE FROM student_records"); } catch (_) {}
    try { db.exec("DELETE FROM students"); } catch (_) {}

    db.prepare(`INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_cloud_id', 'sch_test_sec')`).run();
    db.prepare(`INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_website_url', 'https://berean.example.com')`).run();
    db.prepare(`INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_website_sync_token', 'tok_secret')`).run();
    db.prepare(`INSERT OR REPLACE INTO system_settings (key, value) VALUES ('class_hierarchy', ?)`).run(
      JSON.stringify(['Beginners', 'Grade 1', 'JSS 1'])
    );
    db.prepare(`INSERT OR REPLACE INTO class_configs (hierarchy_class, curriculum_type) VALUES ('Beginners', 'STANDARD_NIGERIAN')`).run();
    db.prepare(`INSERT OR REPLACE INTO class_configs (hierarchy_class, curriculum_type) VALUES ('Grade 1', 'ILS')`).run();
    db.prepare(`INSERT OR REPLACE INTO class_configs (hierarchy_class, curriculum_type) VALUES ('JSS 1', 'STANDARD_NIGERIAN')`).run();
  });

  afterEach(() => {
    global.fetch = origFetch;
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
  });

  it('pushClassesToWebsite sends section gradingScale & school defaultAssessmentComponents', async () => {
    db.prepare(`
      UPDATE school_term_config
      SET academic_session = '2026/2027',
          term = 'First Term',
          grading_scale = ?
      WHERE id = 1
    `).run(JSON.stringify({
      components: [
        { key: 'CA1', label: 'C.A. 1', max: 15 },
        { key: 'CA2', label: 'C.A. 2', max: 15 },
        { key: 'Exam', label: 'Exam', max: 70 },
      ],
      scale: [],
    }));

    db.prepare(`
      INSERT INTO department_managers (section_name, class_prefixes, manager_title, manager_name, grading_scale)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      'Nursery',
      JSON.stringify(['Beginners', 'Nursery']),
      'Head of Nursery',
      'Mrs. Grace',
      JSON.stringify({
        components: [{ key: 'Exam', label: 'Exam', max: 100 }],
        showPosition: false,
      })
    );

    let capturedBody = null;
    global.fetch = vi.fn(async (_url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      };
    });

    const res = await syncWorker.pushClassesToWebsite();
    expect(res.ok).toBe(true);
    expect(capturedBody).toBeTruthy();
    expect(capturedBody.defaultAssessmentComponents.map((c) => c.max)).toEqual([15, 15, 70]);
    const nurseryDept = capturedBody.departmentManagers.find((d) => d.section_name === 'Nursery');
    expect(nurseryDept).toBeTruthy();
    expect(JSON.parse(nurseryDept.grading_scale).components).toEqual([{ key: 'Exam', label: 'Exam', max: 100 }]);
  });

  it('handleGradesCSVUpload auto-maps single Score column into Exam breakdown for Nursery Exam-only class', async () => {
    db.prepare(`
      UPDATE school_term_config
      SET academic_session = '2026/2027',
          term = 'First Term'
      WHERE id = 1
    `).run();

    db.prepare(`
      INSERT INTO department_managers (section_name, class_prefixes, manager_title, manager_name, grading_scale)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      'Nursery',
      JSON.stringify(['Beginners']),
      'Head of Nursery',
      'Mrs. Grace',
      JSON.stringify({
        components: [{ key: 'Exam', label: 'Exam', max: 100 }],
        showPosition: false,
      })
    );

    db.prepare(`INSERT INTO students (id, name, class_name) VALUES ('STU-NUR-1', 'Tolu Ade', 'Beginners')`).run();

    const csvPath = path.join(tempDir, 'nursery_grades.csv');
    fs.writeFileSync(csvPath, 'Student_ID,Subject,Score\nSTU-NUR-1,Phonics,91\n');

    await new Promise((resolve, reject) => {
      server.handleGradesCSVUpload(csvPath, (count, err) => {
        if (err) reject(new Error(err));
        else {
          expect(count).toBe(1);
          resolve();
        }
      });
    });

    const rec = db.prepare(`SELECT score, breakdown FROM student_records WHERE student_id = 'STU-NUR-1' AND subject = 'Phonics'`).get();
    expect(rec.score).toBe(91);
    expect(JSON.parse(rec.breakdown)).toEqual({ Exam: 91 });
  });

  it('resolves section config independently across Nursery, Grade 1-6 ILS, and Secondary', () => {
    const deptMgrs = [
      {
        section_name: 'Nursery',
        class_prefixes: JSON.stringify(['Beginners', 'Reading Readiness']),
        grading_scale: JSON.stringify({ components: [{ key: 'Exam', label: 'Exam', max: 100 }], showPosition: false }),
      },
      {
        section_name: 'Primary Graders',
        class_prefixes: JSON.stringify(['Grade 1', 'Grade 2']),
        grading_scale: null,
      },
      {
        section_name: 'Secondary',
        class_prefixes: JSON.stringify(['JSS', 'SSS']),
        grading_scale: null,
      },
    ];
    const tc = {
      attendance_score_weight: 10,
      include_attendance_in_grades: 1,
      show_attendance: 1,
      show_position: 1,
    };

    const nur = gradingConfigResolver.resolveSectionResultConfig({ className: 'Reading Readiness 1', departmentManagers: deptMgrs, termConfig: tc });
    const jss = gradingConfigResolver.resolveSectionResultConfig({ className: 'JSS 2 Gold', departmentManagers: deptMgrs, termConfig: tc });
    expect(nur.components).toEqual([{ key: 'Exam', label: 'Exam', max: 100 }]);
    expect(nur.attendanceWeight).toBe(0);
    expect(jss.components.map((c) => c.key)).toEqual(['CA1', 'CA2', 'Exam']);
    expect(jss.attendanceWeight).toBe(10);
  });

  it('pullStaffGradesFromWebsite ingests newer /admin/classes department grading configs and shields newer local configs', async () => {
    db.prepare(`
      INSERT INTO department_managers (section_name, class_prefixes, manager_title, manager_name, grading_scale, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      'Nursery',
      JSON.stringify(['Beginners']),
      'Head of Nursery',
      'Mrs. Grace',
      JSON.stringify({ components: [{ key: 'CA1', label: 'CA1', max: 20 }, { key: 'Exam', label: 'Exam', max: 80 }] }),
      '2026-12-03T10:00:00.000Z'
    );

    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        serverTime: '2026-12-03T12:00:00.000Z',
        counts: {},
        grades: [],
        attendance: [],
        subjectAttendance: [],
        ilsGrades: [],
        subjects: [],
        teachers: [],
        allocations: [],
        admins: [],
        domains: [],
        departmentsUpdatedAt: '2026-12-03T11:30:00.000Z',
        departments: [
          {
            sectionName: 'Nursery',
            classPrefixes: ['Beginners', 'Reading Readiness'],
            managerTitle: 'Head of Nursery',
            managerName: 'Mrs. Grace',
            gradingScale: {
              components: [{ key: 'Exam', label: 'Exam', max: 100 }],
              showPosition: false,
            },
          },
        ],
      }),
    }));

    const res1 = await syncWorker.pullStaffGradesFromWebsite();
    expect(res1.ok).toBe(true);
    const updatedRow = db.prepare(`SELECT grading_scale, updated_at FROM department_managers WHERE section_name = 'Nursery'`).get();
    expect(JSON.parse(updatedRow.grading_scale).components).toEqual([{ key: 'Exam', label: 'Exam', max: 100 }]);
    expect(updatedRow.updated_at).toBe('2026-12-03T11:30:00.000Z');

    // Now simulate a stale cloud response older than local updated_at — must NOT overwrite local
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        serverTime: '2026-12-03T12:05:00.000Z',
        counts: {},
        grades: [],
        attendance: [],
        subjectAttendance: [],
        ilsGrades: [],
        subjects: [],
        teachers: [],
        allocations: [],
        admins: [],
        domains: [],
        departmentsUpdatedAt: '2026-12-03T09:00:00.000Z',
        departments: [
          {
            sectionName: 'Nursery',
            classPrefixes: ['Beginners'],
            managerTitle: 'Head of Nursery',
            managerName: 'Mrs. Old',
            gradingScale: { components: [{ key: 'CA1', label: 'CA1', max: 50 }, { key: 'Exam', label: 'Exam', max: 50 }] },
          },
        ],
      }),
    }));

    const res2 = await syncWorker.pullStaffGradesFromWebsite();
    expect(res2.ok).toBe(true);
    const shieldedRow = db.prepare(`SELECT grading_scale, manager_name FROM department_managers WHERE section_name = 'Nursery'`).get();
    expect(JSON.parse(shieldedRow.grading_scale).components).toEqual([{ key: 'Exam', label: 'Exam', max: 100 }]);
    expect(shieldedRow.manager_name).toBe('Mrs. Grace');
  });
});
