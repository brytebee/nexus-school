import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
const path = require('path');
const { database } = require('@nexus/engine');
const { findCandidateDbPaths, inspectClassDeps, deleteDuplicateClassFromDb } = require('../scripts/delete-duplicate-class');
const { pushStaffRosterToWebsite, pullOnlineAdmissions } = require('../sync-worker');

describe('Single-Class Delete & Duplicate Guard Cleanup', () => {
  let db;

  beforeEach(() => {
    db = database.init(':memory:');
    db.exec(`
      DELETE FROM subject_attendance;
      DELETE FROM daily_attendance;
      DELETE FROM teacher_allocations;
      DELETE FROM form_teachers;
      DELETE FROM fee_extras;
      DELETE FROM fee_structures;
      DELETE FROM cbt_tokens;
      DELETE FROM cbt_exams;
      DELETE FROM cbt_question_banks;
      DELETE FROM students;
      DELETE FROM teachers;
      DELETE FROM class_arm_configs;
      DELETE FROM class_arms;
      DELETE FROM class_configs;
      DELETE FROM app_settings;
    `);
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('class_hierarchy', ?)").run(
      JSON.stringify(['Grade 6', 'Grade 6 Duplicate', 'Grade 6 ACE', 'JSS 1'])
    );
    db.prepare("INSERT INTO class_configs (hierarchy_class, max_subjects) VALUES ('Grade 6', 12), ('Grade 6 Duplicate', 10), ('Grade 6 ACE', 10), ('JSS 1', 12)").run();
    db.prepare("INSERT INTO class_arms (hierarchy_class, arm) VALUES ('Grade 6', 'ACE')").run();
  });

  it('deletes an empty duplicate class ("Grade 6 ACE") without affecting "Grade 6" + arm "ACE"', () => {
    const res = deleteDuplicateClassFromDb(db, { hierarchyClass: 'Grade 6 ACE' });
    expect(res.success).toBe(true);
    expect(res.transferred).toBe(0);

    const hierarchy = JSON.parse(db.prepare("SELECT value FROM system_settings WHERE key = 'class_hierarchy'").get().value);
    expect(hierarchy).toEqual(['Grade 6', 'Grade 6 Duplicate', 'JSS 1']);
    expect(db.prepare("SELECT * FROM class_configs WHERE hierarchy_class = 'Grade 6 ACE'").get()).toBeUndefined();
    expect(db.prepare("SELECT arm FROM class_arms WHERE hierarchy_class = 'Grade 6'").all().map(r => r.arm)).toEqual(['ACE']);
  });

  it('refuses deleting a class that has dependencies when no transfer destination is supplied', () => {
    db.prepare("INSERT INTO students (id, name, class_name, class_arm, is_active) VALUES ('STU-99', 'Stephanie Shekara', 'Grade 6 ACE', '', 1)").run();

    const blocked = deleteDuplicateClassFromDb(db, { hierarchyClass: 'Grade 6 ACE' });
    expect(blocked.success).toBe(false);
    expect(blocked.reason).toBe('HAS_DEPENDENCIES');
    expect(blocked.counts.students).toBe(1);
    expect(db.prepare("SELECT * FROM class_configs WHERE hierarchy_class = 'Grade 6 ACE'").get()).toBeDefined();
  });

  it('transfers students, allocations, attendance, fees, and CBT exams before deleting the class', () => {
    db.prepare("INSERT INTO teachers (id, name, is_active) VALUES ('TCH-1', 'Grace Okafor', 1)").run();
    db.prepare("INSERT INTO students (id, name, class_name, class_arm, is_active) VALUES ('STU-10', 'Test Pupil', 'Grade 6 Duplicate', '', 1)").run();
    db.prepare("INSERT INTO teacher_allocations (teacher_id, class_name, subject) VALUES ('TCH-1', 'Grade 6 Duplicate', 'Mathematics')").run();
    db.prepare("INSERT INTO teacher_allocations (teacher_id, class_name, subject) VALUES ('TCH-1', 'Grade 6 ACE', 'Mathematics')").run();
    db.prepare("INSERT INTO form_teachers (class_name, teacher_id) VALUES ('Grade 6 Duplicate', 'TCH-1')").run();
    db.prepare("INSERT INTO daily_attendance (student_id, class_name, date, status, academic_session, term) VALUES ('STU-10', 'Grade 6 Duplicate', '2026-12-01', 'present', '2025/2026', 'First Term')").run();
    db.prepare("INSERT INTO subject_attendance (student_id, subject_name, class_name, date, status) VALUES ('STU-10', 'Mathematics', 'Grade 6 Duplicate', '2026-12-01', 'present')").run();
    db.prepare("INSERT INTO fee_structures (class_name, item_name, amount, term) VALUES ('Grade 6 Duplicate', 'Tuition', 50000, 'All Terms')").run();
    db.prepare("INSERT INTO fee_extras (class_name, item_name, amount, term) VALUES ('Grade 6 Duplicate', 'Sports', 5000, 'All Terms')").run();
    const bankId = db.prepare("INSERT INTO cbt_question_banks (name, subject, class_category) VALUES ('Bank', 'Mathematics', 'Grade 6')").run().lastInsertRowid;
    db.prepare("INSERT INTO cbt_exams (title, bank_id, class_name, academic_session, term, question_count, duration_minutes) VALUES ('Mock', ?, 'Grade 6 Duplicate', '2025/2026', 'First Term', 10, 30)").run(bankId);

    const deps = inspectClassDeps(db, 'Grade 6 Duplicate');
    expect(deps.students).toBe(1);
    expect(deps.teacherAllocations).toBe(1);
    expect(deps.cbtExams).toBe(1);

    const res = deleteDuplicateClassFromDb(db, { hierarchyClass: 'Grade 6 Duplicate', transferToClass: 'Grade 6', targetArm: 'ACE' });
    expect(res.success).toBe(true);

    const stu = db.prepare("SELECT class_name, class_arm FROM students WHERE id = 'STU-10'").get();
    expect(stu).toEqual({ class_name: 'Grade 6', class_arm: 'ACE' });
    expect(db.prepare("SELECT COUNT(*) AS c FROM teacher_allocations WHERE class_name = 'Grade 6 Duplicate'").get().c).toBe(0);
    expect(db.prepare("SELECT class_name FROM cbt_exams WHERE title = 'Mock'").get().class_name).toBe('Grade 6 ACE');
    expect(db.prepare("SELECT class_name FROM daily_attendance WHERE student_id = 'STU-10'").get().class_name).toBe('Grade 6 ACE');
    expect(db.prepare("SELECT * FROM class_configs WHERE hierarchy_class = 'Grade 6 Duplicate'").get()).toBeUndefined();
  });

  it('prioritizes platform userData directories matching Electron main.js app.setName', () => {
    const macPaths = findCandidateDbPaths('darwin', {}, '/Users/tester');
    expect(macPaths[0]).toBe(path.join('/Users/tester', 'Library', 'Application Support', 'NexusSchoolOS', 'nexus_os.db'));
    expect(macPaths[1]).toBe(path.join('/Users/tester', 'Library', 'Application Support', 'nexus-school-os', 'nexus_os.db'));

    const winPaths = findCandidateDbPaths('win32', { APPDATA: '/win/AppData/Roaming' }, '/win');
    expect(winPaths[0]).toBe(path.join('/win/AppData/Roaming', 'NexusSchoolOS', 'nexus_os.db'));
    expect(winPaths[1]).toBe(path.join('/win/AppData/Roaming', 'nexus-school-os', 'nexus_os.db'));

    const linuxPaths = findCandidateDbPaths('linux', { XDG_CONFIG_HOME: '/home/tester/.config' }, '/home/tester');
    expect(linuxPaths[0]).toBe(path.join('/home/tester/.config', 'nexus-school-os', 'nexus_os.db'));
    expect(linuxPaths[1]).toBe(path.join('/home/tester/.config', 'NexusSchoolOS', 'nexus_os.db'));
  });
});

describe('Website Roster Purge & Deactivation Sync Contract', () => {
  let db;
  let originalFetch;

  beforeEach(() => {
    db = database.init(':memory:');
    db.exec(`
      DELETE FROM sync_warnings;
      DELETE FROM teacher_allocations;
      DELETE FROM form_teachers;
      DELETE FROM students;
      DELETE FROM teachers;
      DELETE FROM app_settings;
    `);
    db.prepare("INSERT INTO app_settings (key, value) VALUES ('school_cloud_id', 'school-potters'), ('nexus_sync_token', 'sync-secret'), ('school_website_url', 'https://potters.example.com')").run();
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('sends full roster flags, deactivated/deleted IDs, and separate class_name & class_arm to /api/sync/staff', async () => {
    db.prepare("INSERT INTO teachers (id, name, is_active) VALUES ('TCH-1', 'Grace Okafor', 1), ('TCH-2', 'Old Teacher', 0)").run();
    db.prepare("INSERT INTO students (id, name, class_name, class_arm, is_active) VALUES ('STU-AG9056QU', 'Gracious Musa', 'Learning to Read', 'A', 1), ('STU-066', 'GRACIOUS Musa', 'Learning to Read', '', 0)").run();

    const capturedCalls = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      capturedCalls.push({ url, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, synced: { teachers: 1, students: 1 } }),
      };
    });

    const result = await pushStaffRosterToWebsite({
      deletedStudentIds: ['STU-032'],
      deletedTeacherIds: ['TCH-99'],
    });

    expect(result.ok).toBe(true);
    expect(capturedCalls.length).toBe(1);
    expect(capturedCalls[0].url).toBe('https://potters.example.com/api/sync/staff');

    const payload = capturedCalls[0].body;
    expect(payload.fullTeacherRoster).toBe(true);
    expect(payload.fullStudentRoster).toBe(true);
    expect(payload.emptyTeacherRoster).toBe(false);
    expect(payload.emptyStudentRoster).toBe(false);
    expect(payload.deactivatedStudentIds).toContain('STU-066');
    expect(payload.deletedStudentIds).toContain('STU-032');
    expect(payload.deletedTeacherIds).toContain('TCH-99');

    expect(payload.teachers).toEqual([
      expect.objectContaining({ id: 'TCH-1', is_active: 1 }),
      expect.objectContaining({ id: 'TCH-2', is_active: 0 }),
    ]);
    expect(payload.students).toEqual([
      expect.objectContaining({
        id: 'STU-AG9056QU',
        class_name: 'Learning to Read',
        class_arm: 'A',
      }),
    ]);
  });

  it('pullOnlineAdmissions updates existing student dossier without duplicating rows, flipping gender, or clobbering fees', async () => {
    db.exec(`
      DELETE FROM fee_transactions;
      DELETE FROM student_fees;
      DELETE FROM students;
    `);
    db.prepare(`
      INSERT INTO students (id, name, class_name, class_arm, gender, parent_phone, parent_name, fee_status, is_active)
      VALUES ('STU-009', 'Abigail Daniel', 'Reading Readiness 1', '', 'Female', '09038973717', 'Mrs. Daniel', 'cleared', 1)
    `).run();
    db.prepare(`
      INSERT INTO student_fees (student_id, academic_session, term, total_billed, total_paid, status)
      VALUES ('STU-009', '2025/2026', 'First Term', 50000, 50000, 'cleared')
    `).run();

    const ackRequests = [];
    globalThis.fetch = vi.fn(async (url, init = {}) => {
      if (init.method === 'PATCH') {
        ackRequests.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          data: [
            {
              id: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
              studentName: 'Abigail Daniel',
              classApplied: 'Reading Readiness 1',
              className: 'Reading Readiness 1',
              classArm: '',
              gender: '',
              dob: '',
              photoUrl: 'data:image/png;base64,iVBORw==',
              parentName: 'Parent / Guardian',
              parentPhone: '+2349038973717',
              parentPhone2: '08022223333',
              parentEmail: 'parent@example.com',
              feePayments: [],
              totalPaidKobo: 0,
            },
          ],
        }),
      };
    });

    const res = await pullOnlineAdmissions();
    expect(res.ok).toBe(true);
    expect(res.ingested).toBe(1);
    expect(ackRequests).toHaveLength(1);
    expect(ackRequests[0].enrollmentIds).toEqual(['a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d']);

    const rows = db.prepare('SELECT id, name, gender, photo, parent_phone, parent_phone_2, parent_name FROM students').all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'STU-009',
      name: 'Abigail Daniel',
      gender: 'Female',
      photo: 'data:image/png;base64,iVBORw==',
      parent_phone: '09038973717',
      parent_phone_2: '08022223333',
      parent_name: 'Mrs. Daniel',
    });

    const feeRows = db.prepare("SELECT academic_session, status FROM student_fees WHERE student_id = 'STU-009'").all();
    expect(feeRows).toEqual([{ academic_session: '2025/2026', status: 'cleared' }]);
  });
});
