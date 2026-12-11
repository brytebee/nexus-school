import { describe, it, expect, beforeEach } from 'vitest';
import path from 'node:path';
import Database from 'better-sqlite3';
import { PDFDocument } from 'pdf-lib';

const compiler = require(path.resolve(__dirname, '../node_modules/@nexus/engine/src/report-compiler.js'));
const assembler = require(path.resolve(__dirname, '../node_modules/@nexus/engine/src/report-assembler.js'));
const { database } = require('@nexus/engine');
const { splitMultiPagePdf, runWithConcurrency } = require(path.resolve(__dirname, '../node_modules/@nexus/engine/src/result-dispatcher.js'));
const syncWorker = require(path.resolve(__dirname, '../sync-worker.js'));
const engineBaseDir = path.resolve(__dirname, '../node_modules/@nexus/engine');

describe('Report Parity & ILS Object Key Fixes', () => {
  it('renders 3-digit & non-sequential ILS object PAC keys instead of 0 / —', () => {
    const html = compiler.generateILSHTMLPages({
      students: [
        {
          id: 'STU-163',
          name: 'Jotham Jonah',
          class_name: 'Grade 4 ACE',
          pac_count: 10,
          pac_labels: ['501', '502', '503', '504', '505', '506', '507', '508', '509', '510'],
          il_subjects: [
            { subject: 'Bible', packs: { 401: 93, 402: 83, 403: 80 }, average: 85.3, hundreds_count: 0 },
            { subject: 'Heritage studies', packs: { 401: 84, 402: 100, 403: 100 }, average: 94.7, hundreds_count: 2 },
            { subject: 'Mathematics', packs: { 204: 96, 505: 100 }, average: 98, hundreds_count: 1 },
          ],
          verse_count: 4,
          attendance: { days_attended: 60, total_days: 62 },
        },
      ],
      termConfig: { academic_session: '2026/2027', term: 'First Term', show_attendance: 1 },
      identity: { name: 'Potters Berean Christian Academy', tier: 'Gold', stampStyle: 'classic_round' },
      templateId: 'clean_slate',
    }, engineBaseDir);

    expect(html).toContain('204');
    expect(html).toContain('401');
    expect(html).toContain('402');
    expect(html).toContain('403');
    expect(html).toContain('505');
    expect(html).toContain('PACs Completed');
    expect(html).not.toContain('PACs Completed: 0');
    expect(html).toContain('60 / 62');
    // Subtotals and overall totals must reflect actual scored PACEs (256 + 284 + 196 = 736, avg 92%)
    expect(html).toContain('736');
    expect(html).toContain('92%');
  });

  it('does not leak Principal signature onto matched section managers lacking own sign_base64', () => {
    const fakePrincipalPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const fakeNurseryPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

    const html = compiler.generateHTMLPages({
      students: [
        {
          id: 'STU-RR1',
          name: 'Yisheng Collinson',
          class_name: 'Reading Readiness 1',
          subjects: [
            { name: 'Arts', score: null, breakdown: {}, isRegistered: true },
            { name: 'Creative Art', score: 100, breakdown: { Exam: 100 }, isRegistered: true },
          ],
          attendance: { days_attended: 62, total_days: 65 },
        },
        {
          id: 'STU-JSS1',
          name: 'David Gideon',
          class_name: 'JSS 1',
          subjects: [
            { name: 'Physical Education', score: null, breakdown: {}, isRegistered: true },
            { name: 'Mathematics', score: 40, breakdown: { CA1: 11, CA2: 16, Exam: 13 }, isRegistered: true },
          ],
          attendance: { days_attended: 55, total_days: 60 },
        },
        {
          id: 'STU-UNMATCHED',
          name: 'Default Fallback',
          class_name: 'Vocational Lab',
          subjects: [
            { name: 'Mathematics', score: 80, breakdown: { Exam: 80 }, isRegistered: true },
          ],
          attendance: { days_attended: 50, total_days: 50 },
        },
      ],
      departmentManagers: [
        { id: 1, section_name: 'Nursery', class_prefixes: JSON.stringify(['READING READINESS']), manager_title: 'Head of Nursery', manager_name: 'Mrs Nursery', sign_base64: fakeNurseryPng },
        { id: 2, section_name: 'Junior Secondary', class_prefixes: JSON.stringify(['JSS']), manager_title: 'Vice Principal (Junior)', manager_name: 'Mr Junior', sign_base64: null },
      ],
      termConfig: { academic_session: '2026/2027', term: 'First Term', show_attendance: 1 },
      identity: {
        name: 'Potters Berean Christian Academy',
        tier: 'Gold',
        signature: 'The Director',
        principalSignBase64: fakePrincipalPng,
        stampStyle: 'classic_round',
      },
      templateId: 'class_photo',
    }, engineBaseDir, null);

    // Phantom empty rows must not render
    expect(html).not.toContain('>Arts<');
    expect(html).not.toContain('>Physical Education<');
    expect(html).toContain('Creative Art');

    const principalBody = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg';
    const nurseryBody = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg';

    // JSS 1 matched a department without sign_base64 -> should render manager title WITHOUT principal image
    const jssSlice = html.slice(html.indexOf('David Gideon'));
    const fallbackSlice = jssSlice.slice(0, jssSlice.indexOf('Default Fallback'));
    expect(fallbackSlice).toContain('Vice Principal (Junior)');
    expect(fallbackSlice).not.toContain(principalBody);
    expect(fallbackSlice).not.toContain(nurseryBody);

    // Unmatched class DOES receive principal fallback signature
    const unmatchedSlice = html.slice(html.indexOf('Default Fallback'));
    expect(unmatchedSlice).toContain(principalBody);
  });

  describe('SQLite assembler attendance & subject allocation resolution', () => {
    let db;

    beforeEach(() => {
      db = new Database(':memory:');
      db.exec(`
        CREATE TABLE school_term_config (id INTEGER PRIMARY KEY, academic_session TEXT, term TEXT, exclude_unregistered_from_totals INTEGER DEFAULT 0, template TEXT);
        CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE students (id TEXT PRIMARY KEY, name TEXT, class_name TEXT, class_arm TEXT DEFAULT '', is_active INTEGER DEFAULT 1);
        CREATE TABLE student_records (student_id TEXT, subject TEXT, assessment TEXT, score REAL, breakdown TEXT, academic_session TEXT, term TEXT, PRIMARY KEY (student_id, subject, assessment, academic_session, term));
        CREATE TABLE student_subjects (student_id TEXT, subject TEXT);
        CREATE TABLE student_domains (student_id TEXT, academic_session TEXT, term TEXT, domain_type TEXT, trait TEXT, grade TEXT);
        CREATE TABLE teacher_remarks (student_id TEXT, teacher_id TEXT, academic_session TEXT, term TEXT, remark TEXT, principal_remark TEXT);
        CREATE TABLE student_attendance (student_id TEXT, academic_session TEXT, term TEXT, total_days INTEGER, days_attended INTEGER);
        CREATE TABLE daily_attendance (student_id TEXT, class_name TEXT, date TEXT, status TEXT, academic_session TEXT, term TEXT);
        CREATE TABLE teachers (id TEXT PRIMARY KEY, name TEXT, signature TEXT);
        CREATE TABLE form_teachers (class_name TEXT PRIMARY KEY, teacher_id TEXT);
        CREATE TABLE teacher_allocations (teacher_id TEXT, class_name TEXT, subject TEXT);
        INSERT INTO school_term_config (id, academic_session, term) VALUES (1, '2026/2027', 'First Term');
      `);
    });

    it('prefers full daily_attendance over partial student_attendance and handles lowercase arms/status', () => {
      db.prepare(`INSERT INTO students (id, name, class_name, class_arm) VALUES ('S1', 'Theresa', 'Reading Readiness 2', 'B')`).run();
      // Stale partial summary (5/5) vs 8 actual days across lowercase 'b' & uppercase 'B'
      db.prepare(`INSERT INTO student_attendance VALUES ('S1', '2026/2027', 'First Term', 5, 5)`).run();
      for (let d = 1; d <= 6; d++) {
        db.prepare(`INSERT INTO daily_attendance VALUES ('S1', 'Reading Readiness 2 b', '2026-10-0${d}', 'present', '2026/2027', 'First Term')`).run();
      }
      db.prepare(`INSERT INTO daily_attendance VALUES ('S1', 'Reading Readiness 2 B', '2026-12-02', 'Present', '2026/2027', 'First Term')`).run();
      db.prepare(`INSERT INTO daily_attendance VALUES ('S1', 'Reading Readiness 2 B', '2026-12-03', 'Absent', '2026/2027', 'First Term')`).run();

      const { students } = assembler.assembleStudentsForReport(db, ['S1'], 'First Term', '2026/2027');
      expect(students[0].attendance.total_days).toBe(8);
      expect(students[0].attendance.days_attended).toBe(7);
    });

    it('uses ONE global school-days-opened denominator across all classes and excludes isolated outlier dates', () => {
      db.prepare(`INSERT INTO students (id, name, class_name, class_arm) VALUES ('S1', 'Abner', 'Grade 1', 'ACE')`).run();
      db.prepare(`INSERT INTO students (id, name, class_name, class_arm) VALUES ('S2', 'Ethel', 'JSS 1', '')`).run();
      db.prepare(`INSERT INTO students (id, name, class_name, class_arm) VALUES ('S3', 'Goodness', 'SSS 1', 'Science')`).run();

      // 5 genuine school-open dates across >= 2 classes
      const schoolDates = ['2026-09-14', '2026-09-15', '2026-09-16', '2026-09-17', '2026-09-18'];
      schoolDates.forEach((dt, idx) => {
        if (idx < 3) db.prepare(`INSERT INTO daily_attendance VALUES ('S1', 'Grade 1 ACE', ?, 'Present', '2026/2027', 'First Term')`).run(dt);
        db.prepare(`INSERT INTO daily_attendance VALUES ('S2', 'JSS 1', ?, ?, '2026/2027', 'First Term')`).run(dt, idx < 4 ? 'Present' : 'Absent');
        db.prepare(`INSERT INTO daily_attendance VALUES ('S3', 'SSS 1 Science', ?, ?, '2026/2027', 'First Term')`).run(dt, idx < 2 ? 'Late' : 'Absent');
      });
      // Isolated single-class wrong-year typo row must not inflate the global school-days denominator
      db.prepare(`INSERT INTO daily_attendance VALUES ('S1', 'Grade 1 ACE', '2025-11-24', 'Present', '2026/2027', 'First Term')`).run();

      const { students } = assembler.assembleStudentsForReport(db, ['S1', 'S2', 'S3'], 'First Term', '2026/2027');
      const byId = Object.fromEntries(students.map(s => [s.id, s]));
      expect(byId['S1'].attendance).toEqual({ total_days: 5, days_attended: 3 });
      expect(byId['S2'].attendance).toEqual({ total_days: 5, days_attended: 4 });
      expect(byId['S3'].attendance).toEqual({ total_days: 5, days_attended: 2 });
    });

    it('suppresses false Unreg. badges for class-allocated subjects while still flagging genuine extra electives', () => {
      db.prepare(`INSERT INTO students (id, name, class_name, class_arm) VALUES ('S1', 'Yisheng', 'Reading Readiness 1', '')`).run();
      db.prepare(`INSERT INTO student_subjects VALUES ('S1', 'Arts'), ('S1', 'Bible')`).run();
      db.prepare(`INSERT INTO teacher_allocations VALUES ('T1', 'Reading Readiness 1', 'Creative Art')`).run();
      db.prepare(`INSERT INTO student_records VALUES ('S1', 'Bible', 'Exam', 93, '{"Exam":93}', '2026/2027', 'First Term')`).run();
      db.prepare(`INSERT INTO student_records VALUES ('S1', 'Creative Art', 'Exam', 100, '{"Exam":100}', '2026/2027', 'First Term')`).run();
      db.prepare(`INSERT INTO student_records VALUES ('S1', 'CRK', 'Exam', 75, '{"Exam":75}', '2026/2027', 'First Term')`).run();

      const { students } = assembler.assembleStudentsForReport(db, ['S1'], 'First Term', '2026/2027');
      const byName = Object.fromEntries(students[0].subjects.map(s => [s.name, s]));
      expect(byName['Arts']).toBeUndefined();
      expect(byName['Bible'].isRegistered).toBe(true);
      expect(byName['Creative Art'].isRegistered).toBe(true);
      expect(byName['CRK'].isRegistered).toBe(false);
    });
  });

  describe('Class-batch PDF splitter & concurrent upload pool', () => {
    it('splits a multi-page class PDF into individual 1-page buffers and returns null on page-count mismatch', async () => {
      const doc = await PDFDocument.create();
      doc.addPage([595, 842]);
      doc.addPage([595, 842]);
      doc.addPage([595, 842]);
      const buf = Buffer.from(await doc.save());

      const splitOk = await splitMultiPagePdf(buf, 3);
      expect(splitOk).toHaveLength(3);
      for (const singleBuf of splitOk) {
        const parsed = await PDFDocument.load(singleBuf);
        expect(parsed.getPageCount()).toBe(1);
      }

      const mismatch = await splitMultiPagePdf(buf, 2);
      expect(mismatch).toBeNull();
    });

    it('runs bounded concurrency worker pool preserving index order', async () => {
      const items = [10, 20, 30, 40, 50];
      let inFlight = 0;
      let maxInFlight = 0;
      const out = await runWithConcurrency(items, 2, async (v, idx) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(r => setTimeout(r, 5));
        inFlight -= 1;
        return `${idx}:${v * 2}`;
      });
      expect(maxInFlight).toBeLessThanOrEqual(2);
      expect(out).toEqual(['0:20', '1:40', '2:60', '3:80', '4:100']);
    });
  });

  describe('Canonical cloud portalSlug enforcement', () => {
    it('overwrites stale desktop portalSlug across app_settings and school_identity during pull reconciliation', () => {
      const db = database.init(':memory:');
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('portal_slug', 'potters-old')").run();
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_slug', 'potters-old')").run();
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_identity', ?)").run(
        JSON.stringify({ name: 'Potters Berean Christian Academy', portalSlug: 'potters-old' })
      );

      const res = syncWorker.reconcileStaffPullData(db, { ok: true, slug: 'thepotters' });
      expect(res.ok).toBe(true);
      expect(db.prepare("SELECT value FROM app_settings WHERE key = 'portal_slug'").get().value).toBe('thepotters');
      expect(db.prepare("SELECT value FROM app_settings WHERE key = 'school_slug'").get().value).toBe('thepotters');
      const ident = JSON.parse(db.prepare("SELECT value FROM app_settings WHERE key = 'school_identity'").get().value);
      expect(ident.portalSlug).toBe('thepotters');
    });
  });
});
