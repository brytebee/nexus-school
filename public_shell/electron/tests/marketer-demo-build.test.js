import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const demoConfig = require('../../../private_engine/src/demo-config');
const reports = require('../../../private_engine/src/report-compiler');
const { validateClassArmRef } = require('../../../private_engine/src/classArmValidator');
const database = require('../../../private_engine/src/database');
const server = require('../../../private_engine/src/server');
const { generateReceiptPdf } = require('../receipt-generator');

const {
  DEMO_CAPS,
  isDemoBuild,
  isDemoExpired,
  installDemoTriggers,
  validateDemoDatabase,
  checkDemoCap,
} = demoConfig;

function createTempDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE system_settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE class_configs (hierarchy_class TEXT PRIMARY KEY, max_subjects INTEGER DEFAULT 0, curriculum_type TEXT DEFAULT 'STANDARD_NIGERIAN', pac_count INTEGER DEFAULT 12, pac_labels TEXT DEFAULT '[]');
    CREATE TABLE students (id TEXT PRIMARY KEY, name TEXT, class_name TEXT, class_arm TEXT DEFAULT '', dob TEXT DEFAULT '');
    CREATE TABLE teachers (id TEXT PRIMARY KEY, name TEXT, phone TEXT, email TEXT);
    CREATE TABLE admin_users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE, secret_hash TEXT, auth_type TEXT DEFAULT 'pin', role_level INTEGER DEFAULT 1);
    CREATE TABLE connected_devices (device_id TEXT PRIMARY KEY, device_model TEXT, label TEXT, tier TEXT, paired_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE cbt_question_banks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, subject TEXT, class_category TEXT, description TEXT);
    CREATE TABLE cbt_questions (id INTEGER PRIMARY KEY AUTOINCREMENT, bank_id INTEGER, question_text TEXT, option_a TEXT, option_b TEXT, option_c TEXT, option_d TEXT, correct_option TEXT, marks REAL DEFAULT 1);
    CREATE TABLE cbt_exams (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, bank_id INTEGER, class_name TEXT);
    CREATE TABLE cbt_external_candidates (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
    CREATE TABLE fee_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, student_id TEXT, amount_paid REAL);
    INSERT INTO system_settings (key, value) VALUES ('_sys_demo_seed', 'true');
  `);
  return db;
}

describe('Marketer Demo Build Gating', () => {
  const origDemoEnv = process.env.DEMO_BUILD;

  beforeEach(() => {
    process.env.DEMO_BUILD = 'true';
  });

  afterEach(() => {
    if (origDemoEnv === undefined) delete process.env.DEMO_BUILD;
    else process.env.DEMO_BUILD = origDemoEnv;
  });

  it('activates demo mode when DEMO_BUILD=true', () => {
    expect(isDemoBuild()).toBe(true);
    expect(DEMO_CAPS.students).toBe(15);
    expect(DEMO_CAPS.teachers).toBe(5);
    expect(DEMO_CAPS.devices).toBe(2);
  });

  it('enforces student (15), teacher (5), admin (3), and device (2) caps via SQLite triggers while permitting UPSERT updates', () => {
    const db = createTempDb();
    installDemoTriggers(db);

    const insStu = db.prepare(`
      INSERT INTO students (id, name, class_name) VALUES (?, ?, 'JSS 1')
      ON CONFLICT(id) DO UPDATE SET name = excluded.name
    `);
    for (let i = 1; i <= 15; i++) {
      insStu.run(`STU-${i}`, `Student ${i}`);
    }
    expect(() => insStu.run('STU-16', 'Student 16')).toThrow(/DEMO_CAP_EXCEEDED/);
    // Updating an existing student must still succeed at cap
    expect(() => insStu.run('STU-1', 'Student 1 Edited')).not.toThrow();

    const insTch = db.prepare(`
      INSERT INTO teachers (id, name) VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name
    `);
    for (let i = 1; i <= 5; i++) {
      insTch.run(`TCH-${i}`, `Teacher ${i}`);
    }
    expect(() => insTch.run('TCH-6', 'Teacher 6')).toThrow(/DEMO_CAP_EXCEEDED/);
    expect(() => insTch.run('TCH-1', 'Teacher 1 Edited')).not.toThrow();

    const insAdmin = db.prepare(`INSERT INTO admin_users (username, secret_hash, role_level) VALUES (?, 'h', 9)`);
    insAdmin.run('a1');
    insAdmin.run('a2');
    insAdmin.run('a3');
    expect(() => insAdmin.run('a4')).toThrow(/DEMO_CAP_EXCEEDED/);

    const insDev = db.prepare(`INSERT INTO connected_devices (device_id, device_model, label, tier) VALUES (?, 'M', 'L', 'Diamond')`);
    insDev.run('DEV-1');
    insDev.run('DEV-2');
    expect(() => insDev.run('DEV-3')).toThrow(/DEMO_CAP_EXCEEDED/);
    expect(checkDemoCap(db, 'devices', 'DEV-1')).toBeNull();
    expect(checkDemoCap(db, 'devices', 'DEV-3')).toMatch(/Demo limit reached/);

    db.close();
  });

  it('enforces CBT banks, questions per bank, exams, external candidates, and fee transaction caps', () => {
    const db = createTempDb();
    installDemoTriggers(db);

    const insBank = db.prepare(`INSERT INTO cbt_question_banks (name, subject, class_category) VALUES (?, 'Math', 'JSS 1')`);
    for (let i = 1; i <= 3; i++) insBank.run(`Bank ${i}`);
    expect(() => insBank.run('Bank 4')).toThrow(/DEMO_CAP_EXCEEDED/);

    const insQ = db.prepare(`INSERT INTO cbt_questions (bank_id, question_text, option_a, option_b, correct_option) VALUES (1, ?, 'A', 'B', 'A')`);
    for (let i = 1; i <= 25; i++) insQ.run(`Q${i}`);
    expect(() => insQ.run('Q26')).toThrow(/DEMO_CAP_EXCEEDED/);

    const insExam = db.prepare(`INSERT INTO cbt_exams (title, bank_id, class_name) VALUES (?, 1, 'JSS 1')`);
    for (let i = 1; i <= 3; i++) insExam.run(`Exam ${i}`);
    expect(() => insExam.run('Exam 4')).toThrow(/DEMO_CAP_EXCEEDED/);

    const insExt = db.prepare(`INSERT INTO cbt_external_candidates (name) VALUES (?)`);
    for (let i = 1; i <= 5; i++) insExt.run(`Ext ${i}`);
    expect(() => insExt.run('Ext 6')).toThrow(/DEMO_CAP_EXCEEDED/);

    const insFee = db.prepare(`INSERT INTO fee_transactions (student_id, amount_paid) VALUES ('STU-1', 1000)`);
    for (let i = 1; i <= 30; i++) insFee.run();
    expect(() => insFee.run()).toThrow(/DEMO_CAP_EXCEEDED/);

    db.close();
  });

  it('rejects backups missing _sys_demo_seed or exceeding demo caps', () => {
    const db = createTempDb();
    db.prepare(`DELETE FROM system_settings WHERE key = '_sys_demo_seed'`).run();
    const noMarker = validateDemoDatabase(db, { requireSeedMarker: true });
    expect(noMarker.valid).toBe(false);
    expect(noMarker.violations.join(' ')).toMatch(/Marketer Demo/);

    db.prepare(`INSERT INTO system_settings (key, value) VALUES ('_sys_demo_seed', 'true')`).run();
    expect(validateDemoDatabase(db, { requireSeedMarker: true }).valid).toBe(true);

    // Insert 16 students without triggers to simulate an external production backup
    const insStu = db.prepare(`INSERT INTO students (id, name, class_name) VALUES (?, ?, 'JSS 1')`);
    for (let i = 1; i <= 16; i++) insStu.run(`EXT-${i}`, `Student ${i}`);
    const overCap = validateDemoDatabase(db, { requireSeedMarker: true });
    expect(overCap.valid).toBe(false);
    expect(overCap.violations.join(' ')).toMatch(/students count \(16\) exceeds demo cap \(15\)/);

    db.close();
  });

  it('validates the bundled sanitized DMS demo seed database', () => {
    const seedPath = path.resolve(__dirname, '../assets/demo-seed/demo-seed.sqlite');
    expect(fs.existsSync(seedPath)).toBe(true);
    const db = new Database(seedPath, { readonly: true });
    const res = validateDemoDatabase(db, { requireSeedMarker: true });
    expect(res.valid).toBe(true);

    const stuCount = db.prepare('SELECT COUNT(*) AS c FROM students').get().c;
    const tchCount = db.prepare('SELECT COUNT(*) AS c FROM teachers').get().c;
    const bankCount = db.prepare('SELECT COUNT(*) AS c FROM cbt_question_banks').get().c;
    const missingDob = db.prepare("SELECT COUNT(*) AS c FROM students WHERE dob IS NULL OR TRIM(dob) = ''").get().c;
    const syncToken = db.prepare("SELECT value FROM app_settings WHERE key = 'nexus_sync_token'").get();

    expect(stuCount).toBeGreaterThan(0);
    expect(stuCount).toBeLessThanOrEqual(DEMO_CAPS.students);
    expect(tchCount).toBeGreaterThan(0);
    expect(tchCount).toBeLessThanOrEqual(DEMO_CAPS.teachers);
    expect(bankCount).toBeGreaterThan(0);
    expect(missingDob).toBe(0);
    expect(syncToken).toBeUndefined();
    db.close();
  });

  it('enforces demo expiry timestamps and injects watermarks on reports & receipts', async () => {
    expect(isDemoExpired(Date.now())).toBe(false);
    expect(isDemoExpired(Date.parse('2099-01-01T00:00:00Z'))).toBe(true);

    const broadsheet = reports.generateBroadsheetHTML({
      students: [{ id: 'S1', name: 'Test Student', class_name: 'JSS 1', subjects: [] }],
      termConfig: { academic_session: '2026/2027', term: 'First Term' },
      subject: 'Mathematics',
      class_name: 'JSS 1',
      identity: { name: 'DMS Demo' },
    });
    expect(broadsheet).toContain('DEMO / TEST ONLY');

    process.env.DEMO_BUILD = 'false';
    const prodBroadsheet = reports.generateBroadsheetHTML({
      students: [{ id: 'S1', name: 'Test Student', class_name: 'JSS 1', subjects: [] }],
      termConfig: { academic_session: '2026/2027', term: 'First Term' },
      subject: 'Mathematics',
      class_name: 'JSS 1',
      identity: { name: 'DMS Demo' },
    });
    expect(prodBroadsheet).not.toContain('DEMO / TEST ONLY');

    process.env.DEMO_BUILD = 'true';
    const pdfBuf = await generateReceiptPdf({
      schoolName: 'Dapson Memorial Schools',
      studentName: 'Test Student',
      studentClass: 'JSS 1',
      academicSession: '2026/2027',
      term: 'First Term',
      amountPaid: 50000,
      allocations: [{ name: 'Tuition', amount: 50000, balance: 0 }],
    });
    expect(Buffer.isBuffer(pdfBuf)).toBe(true);
    expect(pdfBuf.slice(0, 4).toString('utf8')).toBe('%PDF');
  });

  it('validates armed DMS CSVs via validateCSVDryRun and surfaces demo cap truncation decisions', async () => {
    // Both hierarchy_class and legacy class_name arm shapes must resolve
    expect(validateClassArmRef('JSS 1 Gold', ['JSS 1'], [{ hierarchy_class: 'JSS 1', arm: 'Gold' }], { mode: 'strict' }).ok).toBe(true);
    expect(validateClassArmRef('JSS 1 Gold', ['JSS 1'], [{ class_name: 'JSS 1', arm: 'Gold' }], { mode: 'strict' }).ok).toBe(true);

    const seedSrc = path.resolve(__dirname, '../assets/demo-seed/demo-seed.sqlite');
    const studentsCsv = path.resolve(__dirname, '../assets/demo-seed/Demo_DMS_Students_17.csv');
    const teachersCsv = path.resolve(__dirname, '../assets/demo-seed/Demo_DMS_Teachers_7.csv');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-dryrun-'));
    const tmpDb = path.join(tmpDir, 'demo-seed-copy.sqlite');
    fs.copyFileSync(seedSrc, tmpDb);

    const runDryRun = (filePath, type) => new Promise((resolve, reject) => {
      server.validateCSVDryRun(filePath, type, (res, err) => {
        if (err) reject(new Error(err));
        else resolve(res);
      });
    });

    try {
      const db = database.init(tmpDb, Database);

      // 1. Preloaded DMS DB (5 students, 2 teachers): remaining slots = 10 students, 3 teachers
      const stuPre = await runDryRun(studentsCsv, 'students');
      expect(stuPre.blocking).toEqual([]);
      expect(stuPre.cleanCount).toBe(17);
      expect(stuPre.demoCapInfo).toMatchObject({
        entity: 'students',
        cap: 15,
        currentCount: 5,
        remainingSlots: 10,
        willImportCount: 10,
        skippedCount: 7,
      });

      const tchPre = await runDryRun(teachersCsv, 'teachers');
      expect(tchPre.blocking).toEqual([]);
      expect(tchPre.cleanCount).toBe(7);
      expect(tchPre.demoCapInfo).toMatchObject({
        entity: 'teachers',
        cap: 5,
        currentCount: 2,
        remainingSlots: 3,
        willImportCount: 3,
        skippedCount: 4,
      });

      // 2. Wiped DB keeping class_configs/class_arms: remaining slots = 15 students, 5 teachers
      db.prepare('DELETE FROM student_subjects').run();
      db.prepare('DELETE FROM teacher_allocations').run();
      db.prepare('DELETE FROM students').run();
      db.prepare('DELETE FROM teachers').run();

      const stuWiped = await runDryRun(studentsCsv, 'students');
      expect(stuWiped.blocking).toEqual([]);
      expect(stuWiped.cleanCount).toBe(17);
      expect(stuWiped.demoCapInfo).toMatchObject({
        entity: 'students',
        cap: 15,
        currentCount: 0,
        willImportCount: 15,
        skippedCount: 2,
      });

      const tchWiped = await runDryRun(teachersCsv, 'teachers');
      expect(tchWiped.blocking).toEqual([]);
      expect(tchWiped.cleanCount).toBe(7);
      expect(tchWiped.demoCapInfo).toMatchObject({
        entity: 'teachers',
        cap: 5,
        currentCount: 0,
        willImportCount: 5,
        skippedCount: 2,
      });

      // 3. Non-demo build: no demoCapInfo attached
      process.env.DEMO_BUILD = 'false';
      const stuProd = await runDryRun(studentsCsv, 'students');
      expect(stuProd.blocking).toEqual([]);
      expect(stuProd.demoCapInfo).toBeNull();
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch (_) {}
    }
  });
});
