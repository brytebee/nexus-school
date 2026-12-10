import { describe, it, expect, beforeEach } from 'vitest';
import path from 'path';
import { isResultStudentGraded } from '../src/lib/resultPublishHelpers';

const { database } = require('@nexus/engine');
const {
  buildPublishScoresHash,
  buildPortalResultSummary,
  compileBatchAndUpload,
} = require('@nexus/engine/src/result-dispatcher');

describe('Result Studio — Standard & ILS/ACE grading filter helpers', () => {
  it('treats Standard students as graded only when numeric average > 0', () => {
    expect(isResultStudentGraded({ average: 72.4, curriculum_type: 'STANDARD_NIGERIAN' })).toBe(true);
    expect(isResultStudentGraded({ average: '65.0' })).toBe(true);
    expect(isResultStudentGraded({ average: 0 })).toBe(false);
    expect(isResultStudentGraded({ average: null })).toBe(false);
    expect(isResultStudentGraded({ average: '—' })).toBe(false);
  });

  it('includes ILS/ACE students with average "—" when PACs or scores are recorded', () => {
    expect(isResultStudentGraded({
      average: '—',
      curriculum_type: 'ILS',
      il_subjects: [
        { subject: 'English', packs: { 1: 92 }, packs_completed: 1, total_score: 92, average: 92 },
      ],
    })).toBe(true);

    // Scored PAC below pass threshold still counts as graded work
    expect(isResultStudentGraded({
      average: '—',
      curriculum_type: 'ILS',
      il_subjects: [
        { subject: 'Maths', packs: { 1: 68 }, packs_completed: 0, total_score: 68, average: 68 },
      ],
    })).toBe(true);
  });

  it('excludes ILS/ACE students with zero recorded PACs', () => {
    expect(isResultStudentGraded({
      average: '—',
      curriculum_type: 'ILS',
      il_subjects: [],
    })).toBe(false);

    expect(isResultStudentGraded({
      average: '—',
      curriculum_type: 'ILS',
      il_subjects: [{ subject: 'Maths', packs: {}, packs_completed: 0, total_score: 0, average: 0 }],
    })).toBe(false);
  });
});

describe('result-dispatcher — ILS/ACE publish hash & portal summary', () => {
  it('invalidates buildPublishScoresHash when ILS PAC scores or verse_count change', () => {
    const baseProfile = {
      curriculum_type: 'ILS',
      subjects: [],
      il_subjects: [
        { subject: 'Word Building', packs: { 1: 90, 2: 95 }, packs_completed: 2, hundreds_count: 0, total_score: 185, average: 92.5 },
      ],
      verse_count: 3,
    };
    const editedPack = {
      ...baseProfile,
      il_subjects: [
        { subject: 'Word Building', packs: { 1: 90, 2: 100 }, packs_completed: 2, hundreds_count: 1, total_score: 190, average: 95 },
      ],
    };
    const editedVerse = {
      ...baseProfile,
      verse_count: 4,
    };

    const h1 = buildPublishScoresHash(baseProfile);
    const h2 = buildPublishScoresHash(editedPack);
    const h3 = buildPublishScoresHash(editedVerse);

    expect(h1).toBeTruthy();
    expect(h2).not.toBe(h1);
    expect(h3).not.toBe(h1);
  });

  it('builds ILS portal summary cleanly instead of returning empty subjects', () => {
    const profile = {
      curriculum_type: 'ILS',
      subjects: [],
      il_subjects: [
        { subject: 'English', packs: { 1: 90, 2: 92 }, packs_completed: 2, average: 91 },
        { subject: 'Math', packs: { 1: 88 }, packs_completed: 1, average: 88 },
      ],
    };

    const result = buildPortalResultSummary(profile, {});
    expect(result.summary).toHaveLength(2);
    expect(result.summary[0]).toEqual({
      subject: 'English',
      score: 91,
      grade: '2/2 PACs',
      remark: 'Completed',
    });
    expect(result.totalScore).toBe(179);
    expect(result.averageScore).toBe('89.5%');
  });
});

describe('result-dispatcher — compileBatchAndUpload missing phone & error reporting', () => {
  let db;
  const baseDir = path.resolve(__dirname, '../../../private_engine');

  beforeEach(() => {
    db = database.init(':memory:');
    db.prepare(`UPDATE school_term_config SET academic_session = '2026/2027', term = 'First Term' WHERE id = 1`).run();
    db.prepare(`INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_identity', ?)`).run(
      JSON.stringify({ name: 'Potters Test Academy', portalSlug: 'thepotters' })
    );
  });

  it('reports skippedNoPhone and explicit lastError when selected students lack parent_phone', async () => {
    db.prepare(`
      INSERT INTO students (id, name, class_name, parent_phone, is_active)
      VALUES ('stu_nophone', 'No Phone Student', 'Grade 1 ACE', '', 1)
    `).run();
    db.prepare(`
      INSERT INTO ils_records (student_id, academic_session, term, subject, pack_number, score, passed)
      VALUES ('stu_nophone', '2026/2027', 'First Term', 'English', 1, 95, 1)
    `).run();

    const out = await compileBatchAndUpload(
      db,
      'First Term',
      '2026/2027',
      baseDir,
      ['stu_nophone'],
      false,
      'clean_slate'
    );

    expect(out.results).toEqual([]);
    expect(out.total).toBe(0);
    expect(out.skippedNoPhone).toBe(1);
    expect(out.lastError).toContain('no parent phone');
  });

  it('captures the root cause in lastError when all PDF compilations fail', async () => {
    db.prepare(`
      INSERT INTO students (id, name, class_name, parent_phone, is_active)
      VALUES ('stu_phone', 'Has Phone Student', 'Beginners', '08012345678', 1)
    `).run();
    db.prepare(`
      INSERT INTO student_records (student_id, academic_session, term, subject, assessment, score)
      VALUES ('stu_phone', '2026/2027', 'First Term', 'Mathematics', 'Exam', 80)
    `).run();

    const out = await compileBatchAndUpload(
      db,
      'First Term',
      '2026/2027',
      baseDir,
      ['stu_phone'],
      false,
      'clean_slate'
    );

    expect(out.results).toEqual([]);
    expect(out.total).toBe(1);
    expect(out.skipped).toBe(1);
    expect(typeof out.lastError).toBe('string');
    expect(out.lastError.length).toBeGreaterThan(0);
  });
});
