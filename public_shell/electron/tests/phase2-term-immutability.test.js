import { describe, it, expect, beforeEach } from 'vitest';
const { database } = require('@nexus/engine');
const archiveEngine = require('../../../private_engine/src/archiveEngine');
const termLock = require('../../../private_engine/src/termLock');
const { reconcileStaffPullData } = require('../sync-worker');

function freshDb() {
  if (typeof database.close === 'function') database.close();
  const db = database.init(':memory:');
  const wipe = [
    'sync_warnings',
    'grade_audit_logs',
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
    'cbt_batches',
    'cbt_exams',
    'cbt_questions',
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
    'ils_verse_memory',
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

  db.prepare(`
    INSERT INTO students (id, name, class_name, class_arm, is_active, enrollment_status)
    VALUES ('STU-1', 'Ada Lovelace', 'JSS 1', 'Gold', 1, 'active')
  `).run();

  db.prepare(`
    INSERT INTO teachers (id, name, email, is_active, employment_status)
    VALUES ('TCH-1', 'Mr. Euler', 'euler@school.test', 1, 'active')
  `).run();

  db.prepare(`
    INSERT INTO fee_structures (class_name, item_name, amount, term, is_optional)
    VALUES ('JSS 1', 'Tuition', 50000, 'All Terms', 0)
  `).run();

  db.prepare(`
    INSERT INTO student_records (student_id, academic_session, term, subject, assessment, score, breakdown, teacher_id)
    VALUES ('STU-1', '2025/2026', 'First Term', 'Mathematics', 'FULL', 78, '{"CA1":28,"Exam":50}', 'TCH-1')
  `).run();

  db.prepare(`
    INSERT INTO student_domains (student_id, academic_session, term, domain_type, trait, grade)
    VALUES ('STU-1', '2025/2026', 'First Term', 'affective', 'Punctuality', 'A')
  `).run();

  db.prepare(`
    INSERT INTO teacher_remarks (student_id, teacher_id, academic_session, term, remark, principal_remark)
    VALUES ('STU-1', 'TCH-1', '2025/2026', 'First Term', 'Focused learner.', 'Keep it up.')
  `).run();

  db.prepare(`
    INSERT INTO ils_records (student_id, academic_session, term, subject, pack_number, score, passed, teacher_id)
    VALUES ('STU-1', '2025/2026', 'First Term', 'English', 1, 90, 1, 'TCH-1')
  `).run();

  db.prepare(`
    INSERT INTO ils_verse_memory (student_id, academic_session, term, verse_count)
    VALUES ('STU-1', '2025/2026', 'First Term', 4)
  `).run();

  db.prepare(`
    INSERT INTO daily_attendance (student_id, class_name, date, status, academic_session, term)
    VALUES ('STU-1', 'JSS 1', '2025-10-06', 'Present', '2025/2026', 'First Term')
  `).run();

  db.prepare(`
    INSERT INTO student_attendance (student_id, academic_session, term, total_days, days_attended)
    VALUES ('STU-1', '2025/2026', 'First Term', 1, 1)
  `).run();

  db.prepare(`
    INSERT INTO subject_attendance (student_id, subject_name, class_name, date, status, marked_by, academic_session, term)
    VALUES ('STU-1', 'Mathematics', 'JSS 1', '2025-10-06', 'present', 'Mr. Euler', '2025/2026', 'First Term')
  `).run();

  db.prepare(`
    INSERT INTO subject_attendance_agg (student_id, subject_name, academic_session, term, total_classes, classes_attended)
    VALUES ('STU-1', 'Mathematics', '2025/2026', 'First Term', 1, 1)
  `).run();

  db.prepare(`
    INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method, reference_number, note)
    VALUES ('STU-1', '2025/2026', 'First Term', 20000, 'cash', 'TX-T1-1', 'Initial part payment')
  `).run();

  db.prepare(`
    INSERT INTO student_fees (student_id, academic_session, term, term_billed, prior_arrears, total_billed, total_paid, status)
    VALUES ('STU-1', '2025/2026', 'First Term', 50000, 0, 50000, 20000, 'partial')
  `).run();

  db.prepare(`
    INSERT INTO fee_adjustments (student_id, academic_session, term, adjustment_type, description, amount, approved_by)
    VALUES ('STU-1', '2025/2026', 'First Term', 'discount', 'Early bird', 0, 'Admin')
  `).run();

  const bankId = db.prepare(`
    INSERT INTO cbt_question_banks (name, subject, class_category)
    VALUES ('Math Bank', 'Mathematics', 'JSS 1')
  `).run().lastInsertRowid;

  const qId = db.prepare(`
    INSERT INTO cbt_questions (bank_id, question_text, option_a, option_b, option_c, option_d, correct_option, marks)
    VALUES (?, '2+2=?', '3', '4', '5', '6', 'B', 1)
  `).run(bankId).lastInsertRowid;

  const examId = db.prepare(`
    INSERT INTO cbt_exams (title, bank_id, class_name, academic_session, term, question_count, duration_minutes, status, exam_type)
    VALUES ('T1 Math CBT', ?, 'JSS 1', '2025/2026', 'First Term', 1, 30, 'completed', 'internal')
  `).run(bankId).lastInsertRowid;

  const tokenId = db.prepare(`
    INSERT INTO cbt_tokens (exam_id, student_id, token, status, score)
    VALUES (?, 'STU-1', 'TOK123', 'submitted', 1)
  `).run(examId).lastInsertRowid;

  db.prepare(`
    INSERT INTO cbt_answers (token_id, question_id, selected_option, is_correct)
    VALUES (?, ?, 'B', 1)
  `).run(tokenId, qId);

  return { db, bankId, qId, examId, tokenId };
}

describe('Phase 2: Closed-Term Immutability Enforcement', () => {
  let ctx;

  beforeEach(() => {
    ctx = freshDb();
  });

  it('installs SQLite immutability triggers during database.init() and still lets closeAndArchiveTerm() succeed atomically', () => {
    const { db } = ctx;
    const triggers = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_%_closed_%'")
      .all()
      .map((r) => r.name);

    expect(triggers).toContain('trg_student_records_closed_upd');
    expect(triggers).toContain('trg_daily_attendance_closed_ins');
    expect(triggers).toContain('trg_subject_attendance_closed_ins');
    expect(triggers).toContain('trg_student_fees_closed_upd');
    expect(triggers).toContain('trg_fee_transactions_closed_ins');
    expect(triggers).toContain('trg_cbt_tokens_closed_upd');
    expect(triggers).toContain('trg_cbt_answers_closed_del');
    expect(triggers).toContain('trg_term_calendars_closed_upd');

    const res = archiveEngine.closeAndArchiveTerm(db, '2025/2026', 'First Term', {
      term_start_date: '2025-09-15',
      term_end_date: '2025-12-12',
      next_resumption_date: '2026-01-12',
      closedBy: 'SUPERADMIN',
    });

    expect(res.ok).toBe(true);
    expect(res.alreadyClosed).toBe(false);
    expect(res.snapshotHash).toMatch(/^[a-f0-9]{64}$/);
    expect(termLock.isTermClosed(db, '2025/2026', 'First Term')).toBe(true);
  });

  it('blocks raw SQLite INSERT, UPDATE, and DELETE on all closed-term academic, attendance, CBT, fee, and snapshot tables', () => {
    const { db, examId, qId, tokenId } = ctx;
    archiveEngine.closeAndArchiveTerm(db, '2025/2026', 'First Term', {
      term_start_date: '2025-09-15',
      term_end_date: '2025-12-12',
      next_resumption_date: '2026-01-12',
    });

    const expectLocked = (fn) => {
      expect(fn).toThrow(/TERM_CLOSED_IMMUTABLE/);
    };

    // Grades
    expectLocked(() =>
      db.prepare(`INSERT INTO student_records (student_id, academic_session, term, subject, assessment, score) VALUES ('STU-1', '2025/2026', 'First Term', 'English', 'FULL', 70)`).run()
    );
    expectLocked(() =>
      db.prepare(`UPDATE student_records SET score = 99 WHERE student_id = 'STU-1' AND term = 'First Term'`).run()
    );
    expectLocked(() =>
      db.prepare(`DELETE FROM student_records WHERE student_id = 'STU-1' AND term = 'First Term'`).run()
    );

    // Domains & remarks
    expectLocked(() =>
      db.prepare(`UPDATE student_domains SET grade = 'B' WHERE student_id = 'STU-1'`).run()
    );
    expectLocked(() =>
      db.prepare(`UPDATE teacher_remarks SET remark = 'Tampered' WHERE student_id = 'STU-1'`).run()
    );

    // ILS
    expectLocked(() =>
      db.prepare(`UPDATE ils_records SET score = 99 WHERE student_id = 'STU-1'`).run()
    );
    expectLocked(() =>
      db.prepare(`UPDATE ils_verse_memory SET verse_count = 9 WHERE student_id = 'STU-1'`).run()
    );

    // Daily & aggregate attendance (including date-bound check even if session/term were open)
    expectLocked(() =>
      db.prepare(`UPDATE daily_attendance SET status = 'Absent' WHERE student_id = 'STU-1'`).run()
    );
    expectLocked(() =>
      db.prepare(`INSERT INTO daily_attendance (student_id, class_name, date, status, academic_session, term) VALUES ('STU-1', 'JSS 1', '2025-10-10', 'Present', '2025/2026', 'Second Term')`).run()
    );
    expectLocked(() =>
      db.prepare(`UPDATE student_attendance SET days_attended = 99 WHERE student_id = 'STU-1'`).run()
    );

    // Subject attendance (session/term AND date-range fallback with NULL session/term)
    expectLocked(() =>
      db.prepare(`INSERT INTO subject_attendance (student_id, subject_name, class_name, date, status, academic_session, term) VALUES ('STU-1', 'English', 'JSS 1', '2025-10-10', 'present', NULL, NULL)`).run()
    );
    expectLocked(() =>
      db.prepare(`UPDATE subject_attendance_agg SET classes_attended = 10 WHERE student_id = 'STU-1'`).run()
    );

    // Financials
    expectLocked(() =>
      db.prepare(`INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method) VALUES ('STU-1', '2025/2026', 'First Term', 30000, 'cash')`).run()
    );
    expectLocked(() =>
      db.prepare(`UPDATE student_fees SET total_paid = 50000, status = 'cleared' WHERE student_id = 'STU-1' AND academic_session = '2025/2026' AND term = 'First Term'`).run()
    );
    expectLocked(() =>
      db.prepare(`DELETE FROM student_fees WHERE student_id = 'STU-1' AND term = 'First Term'`).run()
    );
    expectLocked(() =>
      db.prepare(`UPDATE fee_adjustments SET amount = 5000 WHERE student_id = 'STU-1'`).run()
    );

    // Snapshots
    expectLocked(() =>
      db.prepare(`UPDATE student_term_metrics SET average_score = 100 WHERE student_id = 'STU-1'`).run()
    );
    expectLocked(() =>
      db.prepare(`DELETE FROM student_term_enrollments WHERE student_id = 'STU-1'`).run()
    );
    expectLocked(() =>
      db.prepare(`UPDATE class_term_snapshots SET class_average = 100 WHERE term = 'First Term'`).run()
    );
    expectLocked(() =>
      db.prepare(`DELETE FROM fee_structure_snapshots WHERE term = 'First Term'`).run()
    );

    // CBT hierarchy (exams, tokens, answers)
    expectLocked(() =>
      db.prepare(`UPDATE cbt_exams SET title = 'Altered' WHERE id = ?`).run(examId)
    );
    expectLocked(() =>
      db.prepare(`UPDATE cbt_tokens SET score = 99 WHERE id = ?`).run(tokenId)
    );
    expectLocked(() =>
      db.prepare(`UPDATE cbt_answers SET selected_option = 'A', is_correct = 0 WHERE token_id = ? AND question_id = ?`).run(tokenId, qId)
    );
    expectLocked(() =>
      db.prepare(`DELETE FROM cbt_answers WHERE token_id = ?`).run(tokenId)
    );
  });

  it('keeps open-term writes working cleanly while previous term is closed', () => {
    const { db } = ctx;
    archiveEngine.closeAndArchiveTerm(db, '2025/2026', 'First Term', {
      term_start_date: '2025-09-15',
      term_end_date: '2025-12-12',
      next_resumption_date: '2026-01-12',
    });

    // Advance active term to Second Term
    db.prepare(`UPDATE school_term_config SET term = 'Second Term', term_start_date = '2026-01-12', term_end_date = '2026-04-03' WHERE id = 1`).run();

    expect(() => {
      db.prepare(`INSERT INTO student_records (student_id, academic_session, term, subject, assessment, score) VALUES ('STU-1', '2025/2026', 'Second Term', 'Mathematics', 'FULL', 85)`).run();
      db.prepare(`INSERT INTO daily_attendance (student_id, class_name, date, status, academic_session, term) VALUES ('STU-1', 'JSS 1', '2026-01-15', 'Present', '2025/2026', 'Second Term')`).run();
      db.prepare(`INSERT INTO subject_attendance (student_id, subject_name, class_name, date, status, academic_session, term) VALUES ('STU-1', 'Mathematics', 'JSS 1', '2026-01-15', 'present', '2025/2026', 'Second Term')`).run();
      db.prepare(`INSERT INTO student_fees (student_id, academic_session, term, term_billed, prior_arrears, total_billed, total_paid, status) VALUES ('STU-1', '2025/2026', 'Second Term', 50000, 30000, 80000, 0, 'unpaid')`).run();
    }).not.toThrow();

    // Non-mutating arrears settlement written into open Second Term referencing closed First Term
    db.prepare(`
      INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method, reference_number, note, entry_type, applies_to_session, applies_to_term)
      VALUES ('STU-1', '2025/2026', 'Second Term', 30000, 'transfer', 'TX-ARR-1', 'Late First Term balance', 'arrears_settlement', '2025/2026', 'First Term')
    `).run();

    const closedFee = db.prepare(`SELECT total_paid, status FROM student_fees WHERE student_id = 'STU-1' AND term = 'First Term'`).get();
    expect(closedFee.total_paid).toBe(20000);
    expect(closedFee.status).toBe('partial');

    const settlement = db.prepare(`SELECT entry_type, applies_to_session, applies_to_term, term FROM fee_transactions WHERE reference_number = 'TX-ARR-1'`).get();
    expect(settlement).toEqual({
      entry_type: 'arrears_settlement',
      applies_to_session: '2025/2026',
      applies_to_term: 'First Term',
      term: 'Second Term',
    });

    // consolidatePriorTermArrears() monotonic carried_forward bookkeeping still allowed without mutating closed totals
    expect(() => {
      database.consolidatePriorTermArrears(db, '2025/2026', 'Second Term');
    }).not.toThrow();
    const closedAfterCarry = db.prepare(`SELECT total_billed, total_paid, status, carried_forward FROM student_fees WHERE student_id = 'STU-1' AND term = 'First Term'`).get();
    expect(closedAfterCarry.total_billed).toBe(50000);
    expect(closedAfterCarry.total_paid).toBe(20000);
    expect(closedAfterCarry.status).toBe('partial');
    expect(closedAfterCarry.carried_forward).toBe(30000);

    // Decreasing carried_forward is blocked
    expect(() => {
      db.prepare(`UPDATE student_fees SET carried_forward = 0 WHERE student_id = 'STU-1' AND term = 'First Term'`).run();
    }).toThrow(/TERM_CLOSED_IMMUTABLE/);
  });

  it('freezes term_calendars core dates on close but allows next_resumption_date edits until the next term closes', () => {
    const { db } = ctx;
    archiveEngine.closeAndArchiveTerm(db, '2025/2026', 'First Term', {
      term_start_date: '2025-09-15',
      term_end_date: '2025-12-12',
      next_resumption_date: '2026-01-12',
    });

    // Core dates & deletion are locked immediately
    expect(() =>
      db.prepare(`UPDATE term_calendars SET term_end_date = '2025-12-19' WHERE academic_session = '2025/2026' AND term = 'First Term'`).run()
    ).toThrow(/TERM_CLOSED_IMMUTABLE/);
    expect(() =>
      db.prepare(`UPDATE term_calendars SET school_days_open = 99 WHERE academic_session = '2025/2026' AND term = 'First Term'`).run()
    ).toThrow(/TERM_CLOSED_IMMUTABLE/);
    expect(() =>
      db.prepare(`UPDATE term_calendars SET is_closed = 0 WHERE academic_session = '2025/2026' AND term = 'First Term'`).run()
    ).toThrow(/TERM_CLOSED_IMMUTABLE/);
    expect(() =>
      db.prepare(`DELETE FROM term_calendars WHERE academic_session = '2025/2026' AND term = 'First Term'`).run()
    ).toThrow(/TERM_CLOSED_IMMUTABLE/);

    // next_resumption_date remains editable while Second Term is not yet closed
    expect(termLock.isNextTermClosed(db, '2025/2026', 'First Term')).toBe(false);
    expect(() =>
      db.prepare(`UPDATE term_calendars SET next_resumption_date = '2026-01-19', resumption_date = '2026-01-19' WHERE academic_session = '2025/2026' AND term = 'First Term'`).run()
    ).not.toThrow();

    // Once Second Term closes, First Term's next_resumption_date locks permanently
    archiveEngine.closeAndArchiveTerm(db, '2025/2026', 'Second Term', {
      term_start_date: '2026-01-19',
      term_end_date: '2026-04-03',
      next_resumption_date: '2026-04-20',
    });
    expect(termLock.isNextTermClosed(db, '2025/2026', 'First Term')).toBe(true);
    expect(() =>
      db.prepare(`UPDATE term_calendars SET next_resumption_date = '2026-01-26' WHERE academic_session = '2025/2026' AND term = 'First Term'`).run()
    ).toThrow(/TERM_CLOSED_IMMUTABLE/);
  });

  it('skips and logs closed-term inbound sync pull items without crashing open-term items', () => {
    const { db } = ctx;
    archiveEngine.closeAndArchiveTerm(db, '2025/2026', 'First Term', {
      term_start_date: '2025-09-15',
      term_end_date: '2025-12-12',
      next_resumption_date: '2026-01-12',
    });

    const pullResult = reconcileStaffPullData(db, {
      ok: true,
      grades: [
        // Closed term — must be skipped & logged
        { studentId: 'STU-1', subject: 'Mathematics', assessment: 'FULL', score: 99, academicSession: '2025/2026', term: 'First Term' },
        // Open term — must succeed
        { studentId: 'STU-1', subject: 'English', assessment: 'FULL', score: 88, academicSession: '2025/2026', term: 'Second Term' },
      ],
      attendance: [
        // Closed date — must be skipped
        { studentId: 'STU-1', date: '2025-10-08', status: 'Absent', academicSession: '2025/2026', term: 'Second Term' },
      ],
      domains: [
        { studentId: 'STU-1', domainType: 'affective', trait: 'Punctuality', grade: 'C', academicSession: '2025/2026', term: 'First Term' },
      ],
      gradeDeletions: [
        { studentId: 'STU-1', subject: 'Mathematics', assessment: 'FULL', academicSession: '2025/2026', term: 'First Term', deletedAt: '2026-02-01T00:00:00Z' },
      ],
      serverTime: '2026-02-01T00:00:00Z',
    });

    expect(pullResult.ok).toBe(true);

    // Closed-term data preserved untouched
    expect(db.prepare(`SELECT score FROM student_records WHERE student_id = 'STU-1' AND term = 'First Term' AND subject = 'Mathematics'`).get().score).toBe(78);
    expect(db.prepare(`SELECT grade FROM student_domains WHERE student_id = 'STU-1' AND term = 'First Term' AND trait = 'Punctuality'`).get().grade).toBe('A');
    expect(db.prepare(`SELECT COUNT(*) AS c FROM daily_attendance WHERE date = '2025-10-08'`).get().c).toBe(0);

    // Open-term grade still written cleanly
    expect(db.prepare(`SELECT score FROM student_records WHERE student_id = 'STU-1' AND term = 'Second Term' AND subject = 'English'`).get().score).toBe(88);

    // Warnings logged with TERM_CLOSED_IMMUTABLE
    const warnings = db.prepare(`SELECT mismatched_subject FROM sync_warnings WHERE mismatched_subject LIKE 'TERM_CLOSED_IMMUTABLE%'`).all();
    expect(warnings.length).toBeGreaterThanOrEqual(4);
  });
});
