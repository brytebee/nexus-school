import { describe, it, expect, beforeEach } from 'vitest';
const { database } = require('@nexus/engine');
const archiveEngine = require('../../../private_engine/src/archiveEngine');
const analyticsEngine = require('../../../private_engine/src/analyticsEngine');

function seedMultiTermSchool() {
  if (typeof database.close === 'function') database.close();
  const db = database.init(':memory:');

  const wipe = [
    'document_issuances',
    'teacher_term_assignments',
    'student_term_enrollments',
    'class_term_snapshots',
    'student_term_metrics',
    'fee_structure_snapshots',
    'term_calendars',
    'cbt_answers',
    'cbt_tokens',
    'cbt_exams',
    'cbt_question_banks',
    'fee_transactions',
    'fee_adjustments',
    'student_fee_advances',
    'student_fees',
    'fee_structures',
    'daily_attendance',
    'student_attendance',
    'subject_attendance_agg',
    'subject_attendance',
    'teacher_remarks',
    'student_domains',
    'ils_records',
    'student_records',
    'student_subjects',
    'form_teachers',
    'teacher_allocations',
    'teachers',
    'students',
  ];
  for (const t of wipe) {
    try { db.prepare(`DELETE FROM ${t}`).run(); } catch (_) {}
  }

  // Term 1 (2025/2026 First Term)
  db.prepare(`
    INSERT OR REPLACE INTO school_term_config
      (id, academic_session, term, term_start_date, term_end_date, resumption_date)
    VALUES (1, '2025/2026', 'First Term', '2025-09-15', '2025-12-12', '2026-01-12')
  `).run();

  db.prepare(`
    INSERT INTO students (id, name, class_name, class_arm, gender, admission_no, is_active, enrollment_status, admitted_session, admitted_term, admitted_at)
    VALUES
      ('S1', 'Ada Okafor', 'JSS 1', 'Gold', 'Female', 'ADM/001', 1, 'active', '2025/2026', 'First Term', '2025-09-10T08:00:00Z'),
      ('S2', 'Chidi Bello', 'JSS 1', 'Gold', 'Male', 'ADM/002', 0, 'transferred', '2025/2026', 'First Term', '2025-09-10T08:00:00Z')
  `).run();
  db.prepare(`
    UPDATE students SET exited_session = '2025/2026', exited_term = 'First Term', exited_at = '2025-12-15T10:00:00Z', exit_reason = 'Family relocated'
    WHERE id = 'S2'
  `).run();

  db.prepare(`
    INSERT INTO teachers (id, name, email, is_active, employment_status, hired_at)
    VALUES
      ('T1', 'Mr. Musa', 'musa@school.test', 1, 'active', '2025-09-01T08:00:00Z'),
      ('T2', 'Mrs. Ade', 'ade@school.test', 0, 'exited', '2025-09-01T08:00:00Z')
  `).run();
  db.prepare(`UPDATE teachers SET exited_at = '2026-01-05T10:00:00Z', exit_reason = 'Resigned' WHERE id = 'T2'`).run();

  db.prepare(`INSERT INTO student_subjects (student_id, subject) VALUES ('S1','Mathematics'), ('S1','English'), ('S2','Mathematics'), ('S2','English')`).run();
  db.prepare(`INSERT INTO teacher_allocations (teacher_id, class_name, subject) VALUES ('T1', 'JSS 1 Gold', 'Mathematics'), ('T2', 'JSS 1 Gold', 'English')`).run();
  db.prepare(`INSERT INTO form_teachers (class_name, teacher_id) VALUES ('JSS 1 Gold', 'T1')`).run();

  // Mid-term teacher reassignment A -> B -> A in Term 1 for T1
  archiveEngine.syncTeacherAssignmentsHistory(
    db, 'T1', 'Mr. Musa',
    [{ class_name: 'JSS 1', class_arm: 'Gold', subjects: ['Mathematics'] }],
    'JSS 1 Gold', '2025/2026', 'First Term', 'initial', '2025-09-15T08:00:00Z'
  );
  archiveEngine.syncTeacherAssignmentsHistory(
    db, 'T1', 'Mr. Musa',
    [{ class_name: 'JSS 2', class_arm: 'Silver', subjects: ['Basic Science'] }],
    null, '2025/2026', 'First Term', 'reassigned', '2025-10-15T08:00:00Z'
  );
  archiveEngine.syncTeacherAssignmentsHistory(
    db, 'T1', 'Mr. Musa',
    [{ class_name: 'JSS 1', class_arm: 'Gold', subjects: ['Mathematics'] }],
    'JSS 1 Gold', '2025/2026', 'First Term', 'reassigned', '2025-11-10T08:00:00Z'
  );
  archiveEngine.syncTeacherAssignmentsHistory(
    db, 'T2', 'Mrs. Ade',
    [{ class_name: 'JSS 1', class_arm: 'Gold', subjects: ['English'] }],
    null, '2025/2026', 'First Term', 'initial', '2025-09-15T08:00:00Z'
  );

  // Term 1 Grades: S1 strong Maths (80), weaker English (70); S2 Maths (60), English (65)
  db.prepare(`
    INSERT INTO student_records (student_id, academic_session, term, subject, assessment, score, breakdown, teacher_id)
    VALUES
      ('S1', '2025/2026', 'First Term', 'Mathematics', 'FULL', 80, '{"CA1":30,"Exam":50}', 'T1'),
      ('S1', '2025/2026', 'First Term', 'English', 'FULL', 70, '{"CA1":25,"Exam":45}', 'T2'),
      ('S2', '2025/2026', 'First Term', 'Mathematics', 'FULL', 60, '{"CA1":20,"Exam":40}', 'T1'),
      ('S2', '2025/2026', 'First Term', 'English', 'FULL', 65, '{"CA1":25,"Exam":40}', 'T2')
  `).run();

  // Term 1 Attendance
  db.prepare(`
    INSERT INTO daily_attendance (student_id, class_name, date, status, academic_session, term)
    VALUES
      ('S1', 'JSS 1 Gold', '2025-09-16', 'Present', '2025/2026', 'First Term'),
      ('S1', 'JSS 1 Gold', '2025-09-17', 'Present', '2025/2026', 'First Term'),
      ('S2', 'JSS 1 Gold', '2025-09-16', 'Present', '2025/2026', 'First Term'),
      ('S2', 'JSS 1 Gold', '2025-09-17', 'Absent', '2025/2026', 'First Term')
  `).run();

  // Term 1 CBT
  db.prepare(`INSERT INTO cbt_question_banks (id, name, subject, class_category) VALUES (1, 'JSS1 Maths', 'Mathematics', 'JSS 1')`).run();
  db.prepare(`INSERT INTO cbt_exams (id, title, bank_id, class_name, academic_session, term, question_count, duration_minutes, pass_mark_percentage, exam_date, assessment_subject) VALUES (1, 'T1 Maths CBT', 1, 'JSS 1 Gold', '2025/2026', 'First Term', 20, 30, 50, '2025-10-20', 'Mathematics')`).run();
  db.prepare(`INSERT INTO cbt_tokens (exam_id, student_id, token, status, score, submitted_at) VALUES (1, 'S1', 'TOK1', 'submitted', 16, '2025-10-20T10:00:00Z')`).run();

  // Term 1 Fees (S1 owes 20k balance at close)
  db.prepare(`INSERT INTO fee_structures (class_name, item_name, amount, term) VALUES ('JSS 1 Gold', 'Tuition', 50000, 'All Terms')`).run();
  db.prepare(`INSERT INTO student_fees (student_id, academic_session, term, term_billed, prior_arrears, total_billed, total_paid, status) VALUES ('S1', '2025/2026', 'First Term', 50000, 0, 50000, 30000, 'partial'), ('S2', '2025/2026', 'First Term', 50000, 0, 50000, 50000, 'cleared')`).run();
  db.prepare(`INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method, reference_number, entry_type) VALUES ('S1', '2025/2026', 'First Term', 30000, 'cash', 'T1-S1', 'term_fee'), ('S2', '2025/2026', 'First Term', 50000, 'transfer', 'T1-S2', 'term_fee')`).run();

  // Close & archive Term 1
  archiveEngine.closeAndArchiveTerm(db, '2025/2026', 'First Term', {
    term_start_date: '2025-09-15',
    term_end_date: '2025-12-12',
    next_resumption_date: '2026-01-12',
    closedBy: 'SUPERADMIN',
  });

  // Advance to open Term 2 (2025/2026 Second Term)
  db.prepare(`
    UPDATE school_term_config
    SET academic_session = '2025/2026', term = 'Second Term',
        term_start_date = '2026-01-12', term_end_date = '2026-04-03', resumption_date = '2026-04-20'
    WHERE id = 1
  `).run();

  // Term 2 live grades: S1 declines in Maths (80 -> 68), improves in English (70 -> 82)
  db.prepare(`
    INSERT INTO student_records (student_id, academic_session, term, subject, assessment, score, breakdown, teacher_id)
    VALUES
      ('S1', '2025/2026', 'Second Term', 'Mathematics', 'FULL', 68, '{"CA1":24,"Exam":44}', 'T1'),
      ('S1', '2025/2026', 'Second Term', 'English', 'FULL', 82, '{"CA1":30,"Exam":52}', 'T1')
  `).run();
  db.prepare(`
    INSERT INTO daily_attendance (student_id, class_name, date, status, academic_session, term)
    VALUES ('S1', 'JSS 1 Gold', '2026-01-13', 'Present', '2025/2026', 'Second Term')
  `).run();
  db.prepare(`INSERT INTO student_fees (student_id, academic_session, term, term_billed, prior_arrears, total_billed, total_paid, status) VALUES ('S1', '2025/2026', 'Second Term', 50000, 20000, 70000, 20000, 'partial')`).run();
  db.prepare(`
    INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method, reference_number, entry_type, applies_to_session, applies_to_term)
    VALUES ('S1', '2025/2026', 'Second Term', 20000, 'transfer', 'ARR-1', 'arrears_settlement', '2025/2026', 'First Term')
  `).run();

  return db;
}

describe('Phase 4: Historical Analytics & Longitudinal Query Engine', () => {
  let db;

  beforeEach(() => {
    db = seedMultiTermSchool();
  });

  it('lists sessions and terms with full dates, closed/active flags, and chronological ordering', () => {
    const res = analyticsEngine.listSessionsAndTerms(db);
    expect(res.ok).toBe(true);
    expect(res.activeSession).toBe('2025/2026');
    expect(res.activeTerm).toBe('Second Term');
    expect(res.chronologicalTerms).toHaveLength(2);
    expect(res.chronologicalTerms[0]).toMatchObject({
      academic_session: '2025/2026',
      term: 'First Term',
      term_start_date: '2025-09-15',
      term_end_date: '2025-12-12',
      next_resumption_date: '2026-01-12',
      is_closed: true,
      is_active: false,
      source: 'snapshot',
    });
    expect(res.chronologicalTerms[1]).toMatchObject({
      academic_session: '2025/2026',
      term: 'Second Term',
      is_closed: false,
      is_active: true,
      source: 'live_open',
    });
  });

  it('returns school-wide overview KPIs and multi-term trend series for closed & live terms', () => {
    const t1 = analyticsEngine.getOverviewDashboard(db, { session: '2025/2026', term: 'First Term' });
    expect(t1.ok).toBe(true);
    expect(t1.period.source).toBe('snapshot');
    expect(t1.kpis.totalStudents).toBe(2);
    expect(t1.kpis.activeStudents).toBe(1);
    expect(t1.kpis.exitedStudents).toBe(1);
    expect(t1.kpis.totalTeachers).toBe(2);
    expect(t1.kpis.exitedTeachers).toBe(1);
    expect(t1.kpis.schoolAverage).toBe(68.75);
    expect(t1.kpis.totalBilled).toBe(100000);
    expect(t1.kpis.totalCollected).toBe(80000);
    expect(t1.kpis.cbtAvgPct).toBe(80);
    expect(t1.termTrends).toHaveLength(2);
    expect(t1.termTrends[0].school_average).toBe(68.75);
    expect(t1.termTrends[1].source).toBe('live');
  });

  it('returns full longitudinal history including exited students, CBT scores, and arrears_settlement ledger', () => {
    const s1 = analyticsEngine.getStudentLongitudinalHistory(db, 'S1');
    expect(s1.ok).toBe(true);
    expect(s1.terms).toHaveLength(2);
    expect(s1.tenure.total_terms_enrolled).toBe(2);
    expect(s1.tenure.total_days_present).toBe(3);
    expect(s1.terms[0].cbt.details[0]).toMatchObject({ title: 'T1 Maths CBT', percentage: 80 });
    expect(s1.financialLedger.arrears_settlements).toHaveLength(1);
    expect(s1.financialLedger.arrears_settlements[0]).toMatchObject({
      reference_number: 'ARR-1',
      applies_to_session: '2025/2026',
      applies_to_term: 'First Term',
    });

    const mathTrend = s1.subjectTrends.find((t) => t.subject === 'Mathematics');
    const engTrend = s1.subjectTrends.find((t) => t.subject === 'English');
    expect(mathTrend).toMatchObject({ first_score: 80, latest_score: 68, net_delta: -12, trend: 'declining' });
    expect(engTrend).toMatchObject({ first_score: 70, latest_score: 82, net_delta: 12, trend: 'improving' });

    // Exited student history remains intact and searchable
    const foundExited = analyticsEngine.searchStudents(db, 'Chidi');
    expect(foundExited).toHaveLength(1);
    expect(foundExited[0].enrollment_status).toBe('transferred');
    const s2 = analyticsEngine.getStudentLongitudinalHistory(db, 'S2');
    expect(s2.ok).toBe(true);
    expect(s2.student.exit_reason).toBe('Family relocated');
    expect(s2.terms).toHaveLength(1);
    expect(s2.terms[0].average_score).toBe(62.5);
  });

  it('zooms into a single subject with class mean gap, teacher attribution, CBT scores, and decline flag', () => {
    const zoom = analyticsEngine.getStudentSubjectZoom(db, 'S1', 'mathematics');
    expect(zoom.ok).toBe(true);
    expect(zoom.subject).toBe('Mathematics');
    expect(zoom.points).toHaveLength(2);
    expect(zoom.points[0]).toMatchObject({ score: 80, class_mean: 70, gap_from_class_mean: 10, teacher_name: 'Mr. Musa' });
    expect(zoom.points[0].cbt_scores).toHaveLength(1);
    expect(zoom.points[1]).toMatchObject({ score: 68, delta: -12 });
    expect(zoom.summary.decline_flag).toBe(true);
    expect(zoom.summary.trend).toBe('declining');
  });

  it('returns teacher career history for active and exited teachers including A -> B -> A mid-term swaps', () => {
    const t1 = analyticsEngine.getTeacherCareerHistory(db, 'T1');
    expect(t1.ok).toBe(true);
    expect(t1.teacher.name).toBe('Mr. Musa');
    // 5 archived stints in Term 1 (A -> B -> A swaps) + 2 live allocations in open Term 2
    const t1Stints = t1.assignments.filter((a) => a.term === 'First Term');
    const t2LiveStints = t1.assignments.filter((a) => a.term === 'Second Term');
    expect(t1Stints).toHaveLength(5);
    expect(t2LiveStints).toHaveLength(2);
    expect(t1.assignments).toHaveLength(7);
    expect(t1.reassignmentHistory.length).toBeGreaterThanOrEqual(3);
    const fm = t1.formMasterTenure.find((f) => f.term === 'First Term' && f.is_current);
    expect(fm).toMatchObject({ class_name: 'JSS 1', class_arm: 'Gold', class_average: 68.75 });
    const subjPerf = t1.subjectStintsPerformance.find((s) => s.term === 'First Term' && s.subject === 'Mathematics' && s.is_current);
    expect(subjPerf.mean_score).toBe(70);

    // Exited teacher searchable by name
    const exited = analyticsEngine.getTeacherCareerHistory(db, 'Mrs. Ade');
    expect(exited.ok).toBe(true);
    expect(exited.teacher.employment_status).toBe('exited');
    expect(exited.teacher.exit_reason).toBe('Resigned');
    expect(exited.subjectStintsPerformance[0]).toMatchObject({ subject: 'English', mean_score: 67.5 });
  });

  it('returns historical class cohort roster, rankings, form teacher, assignments, and fee structure snapshot', () => {
    const cohort = analyticsEngine.getHistoricalClassCohort(db, {
      session: '2025/2026',
      term: 'First Term',
      className: 'JSS 1',
      classArm: 'Gold',
    });
    expect(cohort.ok).toBe(true);
    expect(cohort.period.source).toBe('snapshot');
    expect(cohort.cohort.form_teacher_name).toBe('Mr. Musa');
    expect(cohort.cohort.student_count).toBe(2);
    expect(cohort.roster).toHaveLength(2);
    expect(cohort.roster[0]).toMatchObject({ student_id: 'S1', class_position: 1, average_score: 75 });
    expect(cohort.roster[1]).toMatchObject({ student_id: 'S2', class_position: 2, average_score: 62.5, current_enrollment_status: 'transferred' });
    expect(cohort.feeStructure).toHaveLength(1);
    expect(cohort.feeStructure[0].amount).toBe(50000);
  });
});
