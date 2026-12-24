import { describe, it, expect, beforeEach } from 'vitest';
const { database } = require('@nexus/engine');
const archiveEngine = require('../../../private_engine/src/archiveEngine');

const DAY_MS = 24 * 60 * 60 * 1000;

function freshDb() {
  if (typeof database.close === 'function') database.close();
  const db = database.init(':memory:');
  const wipe = [
    'teacher_term_assignments',
    'student_term_enrollments',
    'class_term_snapshots',
    'student_term_metrics',
    'fee_structure_snapshots',
    'document_issuances',
    'term_errata_log',
    'term_calendars',
    'cbt_answers',
    'cbt_tokens',
    'cbt_exams',
    'cbt_question_banks',
    'fee_transactions',
    'fee_adjustments',
    'student_extra_selections',
    'fee_extras',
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
  db.prepare(`
    INSERT OR REPLACE INTO school_term_config
      (id, academic_session, term, term_start_date, term_end_date, resumption_date)
    VALUES (1, '2025/2026', 'First Term', '2025-09-15', '2025-12-12', '2026-01-12')
  `).run();
  return db;
}

describe('Phase 1: Historical Archive Engine & 150-Day Purge Authority', () => {
  let db;
  const NOW = Date.parse('2026-06-01T12:00:00Z');

  beforeEach(() => {
    db = freshDb();
  });

  // ── Schema Verification ────────────────────────────────────────────────────

  it('creates all Phase 1 archive tables and lifecycle columns', () => {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name);

    for (const req of [
      'term_calendars',
      'student_term_enrollments',
      'teacher_term_assignments',
      'class_term_snapshots',
      'student_term_metrics',
      'fee_structure_snapshots',
      'document_issuances',
      'term_errata_log',
    ]) {
      expect(tables).toContain(req);
    }

    const stuCols = db.prepare('PRAGMA table_info(students)').all().map((c) => c.name);
    for (const col of ['admitted_session', 'admitted_term', 'admitted_at', 'exited_session', 'exited_term', 'exited_at', 'exit_reason', 'graduated_session']) {
      expect(stuCols).toContain(col);
    }

    const tchCols = db.prepare('PRAGMA table_info(teachers)').all().map((c) => c.name);
    for (const col of ['created_at', 'employment_status', 'hired_at', 'exited_at', 'exit_reason']) {
      expect(tchCols).toContain(col);
    }

    const saCols = db.prepare('PRAGMA table_info(subject_attendance)').all().map((c) => c.name);
    expect(saCols).toContain('academic_session');
    expect(saCols).toContain('term');

    const ftCols = db.prepare('PRAGMA table_info(fee_transactions)').all().map((c) => c.name);
    expect(ftCols).toContain('entry_type');
    expect(ftCols).toContain('applies_to_session');
    expect(ftCols).toContain('applies_to_term');
  });

  // ── Student 150-Day Purge Authority ────────────────────────────────────────

  it('blocks student purge when admission/created date is unknown (legacy NULL)', () => {
    db.prepare(`INSERT INTO students (id, name, class_name, admitted_at, created_at) VALUES ('s-leg', 'Legacy', 'JSS 1', NULL, NULL)`).run();
    const res = archiveEngine.canSchoolSuperAdminPurgeStudent(db, 's-leg', NOW);
    expect(res.eligible).toBe(false);
    expect(res.reason).toBe('UNKNOWN_TENURE_DEVELOPER_ONLY');
  });

  it('allows student purge when tenure < 150 days and zero results/payments', () => {
    const admittedAt = new Date(NOW - 30 * DAY_MS).toISOString();
    db.prepare(`INSERT INTO students (id, name, class_name, admitted_at) VALUES ('s-new', 'New Kid', 'JSS 1', ?)`).run(admittedAt);
    const res = archiveEngine.canSchoolSuperAdminPurgeStudent(db, 's-new', NOW);
    expect(res.eligible).toBe(true);
    expect(res.tenureDays).toBe(30);
  });

  it('blocks student purge when tenure < 150 days BUT terminal results exist', () => {
    const admittedAt = new Date(NOW - 20 * DAY_MS).toISOString();
    db.prepare(`INSERT INTO students (id, name, class_name, admitted_at) VALUES ('s-grd', 'Graded', 'JSS 1', ?)`).run(admittedAt);
    db.prepare(`INSERT INTO student_records (student_id, subject, assessment, score, academic_session, term) VALUES ('s-grd', 'Mathematics', 'CA1', 18, '2025/2026', 'First Term')`).run();
    const res = archiveEngine.canSchoolSuperAdminPurgeStudent(db, 's-grd', NOW);
    expect(res.eligible).toBe(false);
    expect(res.reason).toBe('HAS_TERMINAL_RESULTS');
  });

  it('blocks student purge when tenure < 150 days BUT settled online Paystack payment exists', () => {
    const admittedAt = new Date(NOW - 10 * DAY_MS).toISOString();
    db.prepare(`INSERT INTO students (id, name, class_name, admitted_at) VALUES ('s-pay', 'Paid Kid', 'JSS 1', ?)`).run(admittedAt);
    db.prepare(`INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method, reference_number) VALUES ('s-pay', '2025/2026', 'First Term', 50000, 'paystack', 'PAY-12345')`).run();
    const res = archiveEngine.canSchoolSuperAdminPurgeStudent(db, 's-pay', NOW);
    expect(res.eligible).toBe(false);
    expect(res.reason).toBe('HAS_SETTLED_ONLINE_PAYMENT');
  });

  it('blocks student purge when tenure >= 150 days even with zero results', () => {
    const admittedAt = new Date(NOW - 150 * DAY_MS).toISOString();
    db.prepare(`INSERT INTO students (id, name, class_name, admitted_at) VALUES ('s-old', 'Senior', 'SS 1', ?)`).run(admittedAt);
    const res = archiveEngine.canSchoolSuperAdminPurgeStudent(db, 's-old', NOW);
    expect(res.eligible).toBe(false);
    expect(res.reason).toBe('TENURE_EXCEEDS_150_DAYS_DEVELOPER_ONLY');
  });

  // ── Teacher 150-Day Purge Authority ────────────────────────────────────────

  it('blocks teacher purge for unknown legacy hire date', () => {
    db.prepare(`INSERT INTO teachers (id, name, hired_at, created_at) VALUES ('t-leg', 'Legacy Teacher', NULL, NULL)`).run();
    const res = archiveEngine.canSchoolSuperAdminPurgeTeacher(db, 't-leg', NOW);
    expect(res.eligible).toBe(false);
    expect(res.reason).toBe('UNKNOWN_TENURE_DEVELOPER_ONLY');
  });

  it('allows teacher purge when tenure < 150 days and zero closed-term history', () => {
    const hiredAt = new Date(NOW - 45 * DAY_MS).toISOString();
    db.prepare(`INSERT INTO teachers (id, name, hired_at) VALUES ('t-new', 'New Teacher', ?)`).run(hiredAt);
    const res = archiveEngine.canSchoolSuperAdminPurgeTeacher(db, 't-new', NOW);
    expect(res.eligible).toBe(true);
    expect(res.tenureDays).toBe(45);
  });

  it('blocks teacher purge when tenure >= 150 days', () => {
    const hiredAt = new Date(NOW - 151 * DAY_MS).toISOString();
    db.prepare(`INSERT INTO teachers (id, name, hired_at) VALUES ('t-old', 'Veteran', ?)`).run(hiredAt);
    const res = archiveEngine.canSchoolSuperAdminPurgeTeacher(db, 't-old', NOW);
    expect(res.eligible).toBe(false);
    expect(res.reason).toBe('TENURE_EXCEEDS_150_DAYS_DEVELOPER_ONLY');
  });

  it('blocks teacher purge when closed-term assignment or grade attribution exists', () => {
    const hiredAt = new Date(NOW - 20 * DAY_MS).toISOString();
    db.prepare(`INSERT INTO teachers (id, name, hired_at) VALUES ('t-hist', 'Hist Teacher', ?)`).run(hiredAt);
    db.prepare(`INSERT INTO student_records (student_id, subject, assessment, score, teacher_id, academic_session, term) VALUES ('s-1', 'Maths', 'FULL', 80, 't-hist', '2025/2026', 'First Term')`).run();
    db.prepare(`INSERT INTO term_calendars (academic_session, term, is_closed) VALUES ('2025/2026', 'First Term', 1)`).run();
    const res = archiveEngine.canSchoolSuperAdminPurgeTeacher(db, 't-hist', NOW);
    expect(res.eligible).toBe(false);
    expect(res.reason).toBe('HAS_CLOSED_TERM_HISTORY');
  });

  // ── Append-Only Mid-Term Teacher Reassignments (A -> B -> A) ───────────────

  it('preserves full A -> B -> A mid-term reassignment history without deleting rows', () => {
    db.prepare(`INSERT INTO teachers (id, name, hired_at) VALUES ('t-swap', 'Mr. Okafor', '2026-01-10T09:00:00Z')`).run();

    // Assignment A: JSS 1 Gold / Mathematics + Form Master JSS 1 Gold
    archiveEngine.syncTeacherAssignmentsHistory(
      db, 't-swap', 'Mr. Okafor',
      [{ class_name: 'JSS 1', class_arm: 'Gold', subjects: ['Mathematics'] }],
      'JSS 1 Gold', '2025/2026', 'First Term', 'initial', '2025-09-15T08:00:00Z'
    );

    // Reassign to B: JSS 2 Silver / Basic Science + Form Master JSS 2 Silver
    archiveEngine.syncTeacherAssignmentsHistory(
      db, 't-swap', 'Mr. Okafor',
      [{ class_name: 'JSS 2', class_arm: 'Silver', subjects: ['Basic Science'] }],
      'JSS 2 Silver', '2025/2026', 'First Term', 'reassigned', '2025-10-15T08:00:00Z'
    );

    // Reassign back to A: JSS 1 Gold / Mathematics (no form master)
    archiveEngine.syncTeacherAssignmentsHistory(
      db, 't-swap', 'Mr. Okafor',
      [{ class_name: 'JSS 1', class_arm: 'Gold', subjects: ['Mathematics'] }],
      null, '2025/2026', 'First Term', 'reassigned', '2025-11-15T08:00:00Z'
    );

    const stints = db
      .prepare(`SELECT role, class_name, class_arm, subject, assigned_at, ended_at, is_current, change_reason FROM teacher_term_assignments WHERE teacher_id = 't-swap' ORDER BY id ASC`)
      .all();

    expect(stints.length).toBe(5);
    // First stint (JSS 1 Gold Maths) closed on 2025-10-15
    expect(stints[0]).toMatchObject({ role: 'subject_teacher', class_name: 'JSS 1', class_arm: 'Gold', subject: 'Mathematics', is_current: 0, ended_at: '2025-10-15T08:00:00Z' });
    // Second stint (Form Master JSS 1 Gold) closed on 2025-10-15
    expect(stints[1]).toMatchObject({ role: 'form_master', class_name: 'JSS 1', class_arm: 'Gold', is_current: 0, ended_at: '2025-10-15T08:00:00Z' });
    // Third stint (JSS 2 Silver Basic Science) closed on 2025-11-15
    expect(stints[2]).toMatchObject({ role: 'subject_teacher', class_name: 'JSS 2', class_arm: 'Silver', subject: 'Basic Science', is_current: 0, ended_at: '2025-11-15T08:00:00Z' });
    // Fourth stint (Form Master JSS 2 Silver) closed on 2025-11-15
    expect(stints[3]).toMatchObject({ role: 'form_master', class_name: 'JSS 2', class_arm: 'Silver', is_current: 0, ended_at: '2025-11-15T08:00:00Z' });
    // Fifth stint (back to JSS 1 Gold Maths) still active
    expect(stints[4]).toMatchObject({ role: 'subject_teacher', class_name: 'JSS 1', class_arm: 'Gold', subject: 'Mathematics', is_current: 1, ended_at: null });
  });

  // ── Snapshot Hash Determinism & closeAndArchiveTerm Completeness ───────────

  it('snapshots grades, attendance, CBT, fees, and computes deterministic SHA-256 hash', () => {
    db.prepare(`INSERT INTO teachers (id, name, hired_at) VALUES ('t1', 'Mrs. Bello', '2025-09-01T00:00:00Z')`).run();
    db.prepare(`INSERT INTO teacher_allocations (teacher_id, class_name, subject) VALUES ('t1', 'JSS 1 Gold', 'Mathematics')`).run();
    db.prepare(`INSERT INTO form_teachers (class_name, teacher_id) VALUES ('JSS 1 Gold', 't1')`).run();

    db.prepare(`INSERT INTO students (id, name, class_name, class_arm, gender, admitted_at) VALUES ('s1', 'Ada', 'JSS 1', 'Gold', 'Female', '2025-09-10T00:00:00Z')`).run();
    db.prepare(`INSERT INTO students (id, name, class_name, class_arm, gender, admitted_at) VALUES ('s2', 'Chidi', 'JSS 1', 'Gold', 'Male', '2025-09-10T00:00:00Z')`).run();
    db.prepare(`INSERT INTO student_subjects (student_id, subject) VALUES ('s1', 'Mathematics'), ('s2', 'Mathematics')`).run();

    db.prepare(`INSERT INTO student_records (student_id, subject, assessment, score, breakdown, teacher_id, academic_session, term) VALUES ('s1', 'Mathematics', 'FULL', 85, '{"CA1":25,"Exam":60}', 't1', '2025/2026', 'First Term')`).run();
    db.prepare(`INSERT INTO student_records (student_id, subject, assessment, score, breakdown, teacher_id, academic_session, term) VALUES ('s2', 'Mathematics', 'FULL', 65, '{"CA1":20,"Exam":45}', 't1', '2025/2026', 'First Term')`).run();

    db.prepare(`INSERT INTO daily_attendance (student_id, class_name, date, status, academic_session, term) VALUES ('s1', 'JSS 1 Gold', '2025-09-16', 'Present', '2025/2026', 'First Term'), ('s1', 'JSS 1 Gold', '2025-09-17', 'Absent', '2025/2026', 'First Term'), ('s2', 'JSS 1 Gold', '2025-09-16', 'Present', '2025/2026', 'First Term'), ('s2', 'JSS 1 Gold', '2025-09-17', 'Late', '2025/2026', 'First Term')`).run();

    db.prepare(`INSERT INTO cbt_question_banks (id, name, subject, class_category) VALUES (1, 'JSS1 Maths', 'Mathematics', 'JSS 1')`).run();
    db.prepare(`INSERT INTO cbt_exams (id, title, bank_id, class_name, academic_session, term, question_count, duration_minutes, pass_mark_percentage, exam_date, assessment_subject) VALUES (1, 'Mid-Term Maths CBT', 1, 'JSS 1 Gold', '2025/2026', 'First Term', 20, 30, 50, '2025-10-20', 'Mathematics')`).run();
    db.prepare(`INSERT INTO cbt_tokens (exam_id, student_id, token, status, score, submitted_at) VALUES (1, 's1', 'TOK-1', 'submitted', 18, '2025-10-20T10:00:00Z')`).run();

    db.prepare(`INSERT INTO fee_structures (class_name, item_name, amount, term) VALUES ('JSS 1 Gold', 'Tuition', 50000, 'First Term')`).run();
    db.prepare(`INSERT INTO student_fees (student_id, academic_session, term, term_billed, prior_arrears, total_billed, total_paid, status) VALUES ('s1', '2025/2026', 'First Term', 50000, 0, 50000, 50000, 'cleared'), ('s2', '2025/2026', 'First Term', 50000, 0, 50000, 30000, 'partial')`).run();
    db.prepare(`INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method, reference_number) VALUES ('s1', '2025/2026', 'First Term', 50000, 'paystack', 'PAY-S1'), ('s2', '2025/2026', 'First Term', 30000, 'cash', 'CSH-S2')`).run();

    // Determinism check: hashing bundle twice gives identical SHA-256
    const b1 = archiveEngine.buildTermArchiveBundle(db, '2025/2026', 'First Term');
    const b2 = archiveEngine.buildTermArchiveBundle(db, '2025/2026', 'First Term');
    expect(archiveEngine.computeSnapshotHash(b1)).toBe(archiveEngine.computeSnapshotHash(b2));

    // Close atomically
    const res = archiveEngine.closeAndArchiveTerm(db, '2025/2026', 'First Term', { closedBy: 'principal' });
    expect(res.ok).toBe(true);
    expect(res.alreadyClosed).toBe(false);
    expect(res.snapshotHash).toMatch(/^[a-f0-9]{64}$/);

    // Second close is idempotent
    const second = archiveEngine.closeAndArchiveTerm(db, '2025/2026', 'First Term');
    expect(second.alreadyClosed).toBe(true);
    expect(second.snapshotHash).toBe(res.snapshotHash);

    // Verify all 5 snapshot tables populated + term_calendars marked closed
    const cal = db.prepare(`SELECT is_closed, school_days_open, snapshot_hash, closed_by FROM term_calendars WHERE academic_session = '2025/2026' AND term = 'First Term'`).get();
    expect(cal.is_closed).toBe(1);
    expect(cal.school_days_open).toBe(2);
    expect(cal.closed_by).toBe('principal');
    expect(cal.snapshot_hash).toBe(res.snapshotHash);

    const s1m = db.prepare(`SELECT * FROM student_term_metrics WHERE student_id = 's1' AND academic_session = '2025/2026'`).get();
    expect(s1m.average_score).toBe(85);
    expect(s1m.class_position).toBe(1);
    expect(s1m.days_present).toBe(1);
    expect(s1m.days_absent).toBe(1);
    expect(s1m.attendance_pct).toBe(50);
    expect(s1m.cbt_exams_taken).toBe(1);
    expect(s1m.cbt_avg_pct).toBe(90);
    expect(s1m.closing_balance).toBe(0);

    const s2m = db.prepare(`SELECT * FROM student_term_metrics WHERE student_id = 's2' AND academic_session = '2025/2026'`).get();
    expect(s2m.average_score).toBe(65);
    expect(s2m.class_position).toBe(2);
    expect(s2m.days_present).toBe(1);
    expect(s2m.days_late).toBe(1);
    expect(s2m.attendance_pct).toBe(100);
    expect(s2m.closing_balance).toBe(20000);

    const cts = db.prepare(`SELECT * FROM class_term_snapshots WHERE academic_session = '2025/2026' AND term = 'First Term'`).get();
    expect(cts.student_count).toBe(2);
    expect(cts.class_average).toBe(75);
    expect(cts.pass_rate).toBe(100);
    expect(cts.total_billed).toBe(100000);
    expect(cts.total_collected).toBe(80000);
    expect(cts.collection_rate).toBe(80);
    expect(cts.form_teacher_name).toBe('Mrs. Bello');

    expect(db.prepare('SELECT COUNT(*) AS c FROM fee_structure_snapshots').get().c).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS c FROM student_term_enrollments').get().c).toBe(2);
    expect(db.prepare('SELECT COUNT(*) AS c FROM teacher_term_assignments').get().c).toBe(2);
  });

  // ── Legacy Discovery & Backfill ────────────────────────────────────────────

  it('discovers unarchived past terms and backfills them using session_history', () => {
    const history = JSON.stringify([{ session: '2024/2025', class: 'JSS 1', arm: 'Silver', action: 'promoted' }]);
    db.prepare(`INSERT INTO students (id, name, class_name, class_arm, session_history) VALUES ('s-old', 'Tunde', 'JSS 2', 'Gold', ?)`).run(history);
    db.prepare(`INSERT INTO student_records (student_id, subject, assessment, score, academic_session, term) VALUES ('s-old', 'English Language', 'FULL', 72, '2024/2025', 'Second Term')`).run();

    const legacy = archiveEngine.discoverLegacyUnarchivedTerms(db);
    expect(legacy.length).toBe(1);
    expect(legacy[0].academic_session).toBe('2024/2025');
    expect(legacy[0].term).toBe('Second Term');
    expect(legacy[0].counts.records).toBe(1);

    const bf = archiveEngine.backfillLegacyTermSnapshot(db, '2024/2025', 'Second Term', {
      term_start_date: '2025-01-13',
      term_end_date: '2025-04-11',
    });
    expect(bf.ok).toBe(true);

    const enr = db.prepare(`SELECT class_name, class_arm, is_legacy_backfill FROM student_term_enrollments WHERE student_id = 's-old'`).get();
    expect(enr.class_name).toBe('JSS 1');
    expect(enr.class_arm).toBe('Silver');
    expect(enr.is_legacy_backfill).toBe(1);

    // No longer reported as unarchived after backfill
    expect(archiveEngine.discoverLegacyUnarchivedTerms(db).length).toBe(0);
  });
});
