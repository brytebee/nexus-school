import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Database from 'better-sqlite3';
const { buildElectronStudentSearchClause } = require('../src/lib/studentSearch');

describe('buildElectronStudentSearchClause multi-key student search', () => {
  let db;

  beforeAll(() => {
    db = new Database(':memory:');
    db.exec(`
      CREATE TABLE students (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        admission_no TEXT DEFAULT '',
        reg_no TEXT DEFAULT '',
        class_name TEXT DEFAULT '',
        class_arm TEXT DEFAULT '',
        parent_name TEXT DEFAULT '',
        parent_email TEXT DEFAULT '',
        parent_phone TEXT DEFAULT '',
        parent_phone_2 TEXT DEFAULT ''
      );
    `);

    const insert = db.prepare(`
      INSERT INTO students (
        id, name, admission_no, reg_no, class_name, class_arm,
        parent_name, parent_email, parent_phone, parent_phone_2
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    insert.run(
      'STU-WXNPBORN',
      'Elroi Abraham',
      'PBCA/2026/014',
      'APP-2026-991',
      'Beginners',
      'Gold',
      'Abraham Kashua',
      'abraham@example.com',
      '2349077123908',
      '08031112222'
    );
    insert.run(
      'STU-070',
      'Jace Josiah',
      'PBCA/2026/070',
      'APP-2026-770',
      'Learning to Read',
      'ACE',
      'Josiah Daniel',
      'josiah@example.com',
      '2347039496295',
      '2348129998877'
    );
  });

  afterAll(() => {
    if (db) db.close();
  });

  function runSearch(query) {
    const { clause, params } = buildElectronStudentSearchClause(query, 's');
    if (!clause) return [];
    return db.prepare(`SELECT s.id, s.name FROM students s WHERE ${clause}`).all(...params);
  }

  it('matches by student id, name, admission_no, reg_no, and class', () => {
    expect(runSearch('STU-WXNPBORN').map(r => r.id)).toEqual(['STU-WXNPBORN']);
    expect(runSearch('elroi').map(r => r.id)).toEqual(['STU-WXNPBORN']);
    expect(runSearch('PBCA/2026/070').map(r => r.id)).toEqual(['STU-070']);
    expect(runSearch('APP-2026-991').map(r => r.id)).toEqual(['STU-WXNPBORN']);
    expect(runSearch('Beginners Gold').map(r => r.id)).toEqual(['STU-WXNPBORN']);
  });

  it('matches by guardian name, email, parent_phone, and parent_phone_2 including 080/234 formats', () => {
    expect(runSearch('Kashua').map(r => r.id)).toEqual(['STU-WXNPBORN']);
    expect(runSearch('josiah@example.com').map(r => r.id)).toEqual(['STU-070']);
    expect(runSearch('09077123908').map(r => r.id)).toEqual(['STU-WXNPBORN']);
    expect(runSearch('2348031112222').map(r => r.id)).toEqual(['STU-WXNPBORN']);
    expect(runSearch('08129998877').map(r => r.id)).toEqual(['STU-070']);
  });

  it('returns empty clause for empty query', () => {
    expect(buildElectronStudentSearchClause('   ')).toEqual({ clause: '', params: [] });
  });
});
