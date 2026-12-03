import { describe, it, expect, beforeEach } from 'vitest';
const { database } = require('@nexus/engine');
const { queryAttendance } = require('../pulse-bot');
const {
  normalizeAttendanceStatus,
  getMonitorFilters,
  getMonitoringDashboard,
  getClassDailyMonitoring,
  getSubjectAttendanceMonitoring,
} = require('../attendance-monitoring');

describe('Attendance Monitoring & Compliance Helpers', () => {
  let db;

  beforeEach(() => {
    db = database.init(':memory:');
    db.exec(`
      DELETE FROM subject_attendance_agg;
      DELETE FROM subject_attendance;
      DELETE FROM daily_attendance;
      DELETE FROM student_attendance;
      DELETE FROM teacher_allocations;
      DELETE FROM form_teachers;
      DELETE FROM student_subjects;
      DELETE FROM students;
      DELETE FROM teachers;
    `);
  });

  function seedBaseFixtures() {
    db.prepare(`INSERT INTO teachers (id, name, is_active) VALUES (?, ?, 1)`).run('TCH-1', 'Grace Okafor');
    db.prepare(`INSERT INTO teachers (id, name, is_active) VALUES (?, ?, 1)`).run('TCH-2', 'Samuel Bello');
    db.prepare(`INSERT INTO form_teachers (class_name, teacher_id) VALUES (?, ?)`).run('JSS 1', 'TCH-1');
    db.prepare(`INSERT INTO form_teachers (class_name, teacher_id) VALUES (?, ?)`).run('JSS 2', 'TCH-2');

    db.prepare(`INSERT INTO teacher_allocations (teacher_id, class_name, subject) VALUES (?, ?, ?)`).run('TCH-2', 'JSS 1', 'Mathematics');

    db.prepare(`INSERT INTO students (id, name, class_name, class_arm, is_active) VALUES (?, ?, ?, '', 1)`).run('STU-1', 'Ada Obi', 'JSS 1');
    db.prepare(`INSERT INTO students (id, name, class_name, class_arm, is_active) VALUES (?, ?, ?, '', 1)`).run('STU-2', 'Bode Ade', 'JSS 1');
    db.prepare(`INSERT INTO students (id, name, class_name, class_arm, is_active) VALUES (?, ?, ?, '', 1)`).run('STU-3', 'Chidi Eze', 'JSS 2');
  }

  it('normalizes status casings uniformly without inventing Present defaults', () => {
    expect(normalizeAttendanceStatus('present')).toBe('Present');
    expect(normalizeAttendanceStatus('LATE')).toBe('Late');
    expect(normalizeAttendanceStatus('Absent')).toBe('Absent');
    expect(normalizeAttendanceStatus(null)).toBeNull();
    expect(normalizeAttendanceStatus('')).toBeNull();
  });

  it('reports pending vs taken form-teacher attendance and resolves synced teacher names', () => {
    seedBaseFixtures();
    const date = '2026-12-01';

    // Before marking, JSS 1 shows taken=false and never fabricates Present
    const unmarked = getClassDailyMonitoring(db, { class_name: 'JSS 1', date });
    expect(unmarked.taken).toBe(false);
    expect(unmarked.assignedFormTeacher).toBe('Grace Okafor');
    expect(unmarked.rows.every((r) => r.status === null)).toBe(true);

    // Website-synced record writes teacher name string while LAN/Android writes teacher_id
    db.prepare(`
      INSERT INTO daily_attendance (student_id, class_name, date, status, academic_session, term, recorded_by_teacher_id)
      VALUES (?, ?, ?, ?, '2026/2027', 'First Term', ?)
    `).run('STU-1', 'JSS 1', date, 'Late', 'Grace Okafor');
    db.prepare(`
      INSERT INTO daily_attendance (student_id, class_name, date, status, academic_session, term, recorded_by_teacher_id)
      VALUES (?, ?, ?, ?, '2026/2027', 'First Term', ?)
    `).run('STU-2', 'JSS 1', date, 'absent', 'TCH-1');

    const marked = getClassDailyMonitoring(db, { class_name: 'JSS 1', date });
    expect(marked.taken).toBe(true);
    expect(marked.recordedBy).toEqual(['Grace Okafor']);
    expect(marked.summary).toEqual({
      totalStudents: 2,
      markedCount: 2,
      unmarkedCount: 0,
      present: 0,
      late: 1,
      absent: 1,
    });

    // Overview dashboard shows 1/2 classes marked, includes Late in rate, and JSS 2 remains pending
    const dash = getMonitoringDashboard(db, { date });
    expect(dash.summary.classes_marked).toBe(1);
    expect(dash.summary.total_classes).toBe(2);
    expect(dash.summary.late_count).toBe(1);
    expect(dash.summary.absent_count).toBe(1);
    expect(dash.summary.attendance_rate).toBe(50);

    const jss2 = dash.classSummaries.find((c) => c.class_name === 'JSS 2');
    expect(jss2?.status).toBe('pending');
    expect(jss2?.assigned_form_teacher).toBe('Samuel Bello');
  });

  it('tracks subject attendance as None rendered when empty and taken once recorded', () => {
    seedBaseFixtures();
    const date = '2026-12-01';

    const emptySubj = getSubjectAttendanceMonitoring(db, {
      class_name: 'JSS 1',
      subject_name: 'Mathematics',
      date,
    });
    expect(emptySubj.taken).toBe(false);
    expect(emptySubj.assignedTeachers).toEqual(['Samuel Bello']);

    db.prepare(`
      INSERT INTO subject_attendance (student_id, subject_name, class_name, date, status, marked_by)
      VALUES (?, 'Mathematics', 'JSS 1', ?, 'present', 'Samuel Bello')
    `).run('STU-1', date);
    db.prepare(`
      INSERT INTO subject_attendance (student_id, subject_name, class_name, date, status, marked_by)
      VALUES (?, 'Mathematics', 'JSS 1', ?, 'absent', 'TCH-2')
    `).run('STU-2', date);

    const takenSubj = getSubjectAttendanceMonitoring(db, {
      class_name: 'JSS 1',
      subject_name: 'Mathematics',
      date,
    });
    expect(takenSubj.taken).toBe(true);
    expect(takenSubj.recordedBy).toEqual(['Samuel Bello']);
    expect(takenSubj.summary.present).toBe(1);
    expect(takenSubj.summary.absent).toBe(1);

    const filters = getMonitorFilters(db);
    expect(filters.subjectsByClass['JSS 1']).toContain('Mathematics');
  });

  it('queryAttendance in pulse-bot includes Late, case-insensitive session/term, and student_attendance fallback', () => {
    seedBaseFixtures();

    db.prepare(`
      INSERT INTO daily_attendance (student_id, class_name, date, status, academic_session, term)
      VALUES ('STU-1', 'JSS 1', '2026-12-01', 'Late', '2026/2027', 'first term')
    `).run();
    db.prepare(`
      INSERT INTO daily_attendance (student_id, class_name, date, status, academic_session, term)
      VALUES ('STU-1', 'JSS 1', '2026-12-02', 'absent', '2026/2027', 'First Term')
    `).run();

    const live = queryAttendance(db, 'STU-1', ' 2026/2027 ', 'First Term');
    expect(live.total).toBe(2);
    expect(live.present).toBe(1);
    expect(live.absentRows.length).toBe(1);

    // When daily_attendance is empty for STU-3, fall back to student_attendance(days_attended, total_days)
    db.prepare(`
      INSERT INTO student_attendance (student_id, academic_session, term, total_days, days_attended)
      VALUES ('STU-3', '2026/2027', 'First Term', 40, 36)
    `).run();

    const fallback = queryAttendance(db, 'STU-3', '2026/2027', 'first term');
    expect(fallback.total).toBe(40);
    expect(fallback.present).toBe(36);
  });
});
