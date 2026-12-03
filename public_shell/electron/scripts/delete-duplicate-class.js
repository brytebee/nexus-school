#!/usr/bin/env node
/**
 * Standalone local SQLite cleanup utility for removing an accidentally duplicated
 * standalone class (e.g. "Grade 6 ACE" created alongside "Grade 6" with arm "ACE").
 *
 * Usage:
 *   node scripts/delete-duplicate-class.js --class="Grade 6 ACE" [--transfer-to="Grade 6"] [--db="/path/to/nexus_os.db"] [--dry-run]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

function findCandidateDbPaths(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  const baseDir =
    platform === 'darwin'
      ? path.join(homeDir, 'Library', 'Application Support')
      : platform === 'win32'
        ? env.APPDATA || path.join(homeDir, 'AppData', 'Roaming')
        : env.XDG_CONFIG_HOME || path.join(homeDir, '.config');

  const appDirNames =
    platform === 'linux'
      ? ['nexus-school-os', 'NexusSchoolOS', 'Nexus School OS']
      : ['NexusSchoolOS', 'nexus-school-os', 'Nexus School OS'];

  const candidates = appDirNames.map(name => path.join(baseDir, name, 'nexus_os.db'));
  candidates.push(path.resolve(__dirname, '..', 'nexus_os.db'));
  return candidates;
}

function resolveDbPath(explicitPath) {
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Database file not found at: ${resolved}`);
    }
    return resolved;
  }
  for (const candidate of findCandidateDbPaths()) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Could not locate nexus_os.db automatically. Pass --db="/full/path/to/nexus_os.db". Checked: ${findCandidateDbPaths().join(', ')}`
  );
}

function tableExists(db, tableName) {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
  return Boolean(row);
}

const normExpr = (col) => `UPPER(replace(TRIM(COALESCE(${col}, '')), ' ', ''))`;

function buildMatchSet(db, cleanClass) {
  const norm = cleanClass.replace(/\s+/g, '').toUpperCase();
  const armRows = tableExists(db, 'class_arms')
    ? db.prepare("SELECT arm FROM class_arms WHERE LOWER(TRIM(hierarchy_class)) = LOWER(?)").all(cleanClass)
    : [];
  const fullNorms = Array.from(new Set([
    norm,
    ...armRows.map(r => `${cleanClass} ${r.arm}`.replace(/\s+/g, '').toUpperCase()),
  ]));
  return { norm, fullNorms };
}

function inspectClassDeps(db, hierarchyClass) {
  const cleanClass = String(hierarchyClass || '').trim();
  const { norm, fullNorms } = buildMatchSet(db, cleanClass);
  const inPlaceholders = fullNorms.map(() => '?').join(',');

  const countIn = (table) => {
    if (!tableExists(db, table)) return 0;
    const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE ${normExpr('class_name')} IN (${inPlaceholders})`).get(...fullNorms);
    return row ? Number(row.cnt) : 0;
  };

  const students = tableExists(db, 'students')
    ? Number(db.prepare(`
        SELECT COUNT(*) AS cnt FROM students
        WHERE ${normExpr('class_name')} = ?
           OR UPPER(replace(TRIM(COALESCE(class_name,'') || ' ' || COALESCE(class_arm,'')), ' ', '')) = ?
      `).get(norm, norm)?.cnt || 0)
    : 0;

  const counts = {
    students,
    teacherAllocations: countIn('teacher_allocations'),
    formTeachers: countIn('form_teachers'),
    dailyAttendance: countIn('daily_attendance'),
    subjectAttendance: countIn('subject_attendance'),
    feeStructures: countIn('fee_structures'),
    feeExtras: countIn('fee_extras'),
    cbtExams: countIn('cbt_exams'),
  };
  counts.total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  counts.fullNorms = fullNorms;
  return counts;
}

function deleteDuplicateClassFromDb(db, { hierarchyClass, transferToClass = null, targetArm = '', dryRun = false }) {
  const target = String(hierarchyClass || '').trim();
  if (!target) throw new Error('hierarchyClass is required');
  const dest = transferToClass ? String(transferToClass).trim() : null;
  const cleanTargetArm = String(targetArm || '').trim();
  if (dest && dest.replace(/\s+/g, '').toUpperCase() === target.replace(/\s+/g, '').toUpperCase()) {
    throw new Error('transferToClass must differ from hierarchyClass');
  }

  const counts = inspectClassDeps(db, target);
  if (counts.total > 0 && !dest) {
    return {
      success: false,
      dryRun,
      reason: 'HAS_DEPENDENCIES',
      counts,
      message: `Class "${target}" still has ${counts.total} linked record(s). Re-run with --transfer-to="<Destination Class>" to move them safely before deleting.`,
    };
  }

  const settingRow = tableExists(db, 'system_settings')
    ? db.prepare("SELECT value FROM system_settings WHERE key = 'class_hierarchy'").get()
    : null;
  let hierarchy = [];
  try {
    hierarchy = settingRow && settingRow.value ? JSON.parse(settingRow.value) : [];
  } catch (_) {
    hierarchy = [];
  }
  const hasHierarchyEntry = hierarchy.some(c => String(c).trim().toLowerCase() === target.toLowerCase());
  const hasConfigRow = tableExists(db, 'class_configs')
    ? Boolean(db.prepare('SELECT 1 FROM class_configs WHERE LOWER(TRIM(hierarchy_class)) = LOWER(?) OR hierarchy_class = ?').get(target, target))
    : false;
  const armCount = tableExists(db, 'class_arms')
    ? Number(db.prepare('SELECT COUNT(*) AS cnt FROM class_arms WHERE LOWER(TRIM(hierarchy_class)) = LOWER(?) OR hierarchy_class = ?').get(target, target)?.cnt || 0)
    : 0;

  if (dryRun) {
    return {
      success: true,
      dryRun: true,
      counts,
      hasHierarchyEntry,
      hasConfigRow,
      armCount,
    };
  }

  const placeholders = counts.fullNorms.map(() => '?').join(',');
  const normSource = target.replace(/\s+/g, '').toUpperCase();
  const destFullClass = dest ? (cleanTargetArm ? `${dest} ${cleanTargetArm}` : dest) : null;

  db.transaction(() => {
    if (dest && counts.total > 0) {
      if (tableExists(db, 'students')) {
        db.prepare(`
          UPDATE students SET class_name = ?, class_arm = ?
          WHERE ${normExpr('class_name')} = ?
             OR UPPER(replace(TRIM(COALESCE(class_name,'') || ' ' || COALESCE(class_arm,'')), ' ', '')) = ?
        `).run(dest, cleanTargetArm, normSource, normSource);
      }
      if (tableExists(db, 'teacher_allocations')) {
        db.prepare(`
          INSERT OR IGNORE INTO teacher_allocations (teacher_id, class_name, subject)
          SELECT teacher_id, ?, subject FROM teacher_allocations
          WHERE ${normExpr('class_name')} IN (${placeholders})
        `).run(destFullClass, ...counts.fullNorms);
        db.prepare(`DELETE FROM teacher_allocations WHERE ${normExpr('class_name')} IN (${placeholders})`).run(...counts.fullNorms);
      }
      if (tableExists(db, 'form_teachers')) {
        db.prepare(`
          INSERT OR IGNORE INTO form_teachers (class_name, teacher_id)
          SELECT ?, teacher_id FROM form_teachers
          WHERE ${normExpr('class_name')} IN (${placeholders})
        `).run(destFullClass, ...counts.fullNorms);
        db.prepare(`DELETE FROM form_teachers WHERE ${normExpr('class_name')} IN (${placeholders})`).run(...counts.fullNorms);
      }
      if (tableExists(db, 'fee_structures')) {
        db.prepare(`
          INSERT OR IGNORE INTO fee_structures (class_name, item_name, amount, term, bank_account_id, is_optional)
          SELECT ?, item_name, amount, term, bank_account_id, is_optional FROM fee_structures
          WHERE ${normExpr('class_name')} IN (${placeholders})
        `).run(destFullClass, ...counts.fullNorms);
        db.prepare(`DELETE FROM fee_structures WHERE ${normExpr('class_name')} IN (${placeholders})`).run(...counts.fullNorms);
      }
      for (const tbl of ['fee_extras', 'daily_attendance', 'subject_attendance', 'cbt_exams']) {
        if (tableExists(db, tbl)) {
          db.prepare(`UPDATE ${tbl} SET class_name = ? WHERE ${normExpr('class_name')} IN (${placeholders})`).run(destFullClass, ...counts.fullNorms);
        }
      }
    }

    if (tableExists(db, 'class_arm_configs')) db.prepare('DELETE FROM class_arm_configs WHERE LOWER(TRIM(hierarchy_class)) = LOWER(?) OR hierarchy_class = ?').run(target, target);
    if (tableExists(db, 'class_arms')) db.prepare('DELETE FROM class_arms WHERE LOWER(TRIM(hierarchy_class)) = LOWER(?) OR hierarchy_class = ?').run(target, target);
    if (tableExists(db, 'class_configs')) db.prepare('DELETE FROM class_configs WHERE LOWER(TRIM(hierarchy_class)) = LOWER(?) OR hierarchy_class = ?').run(target, target);
    if (tableExists(db, 'system_settings')) {
      const updated = hierarchy.filter(c => String(c).trim().toLowerCase() !== target.toLowerCase());
      db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('class_hierarchy', ?)").run(JSON.stringify(updated));
    }
  })();

  return {
    success: true,
    dryRun: false,
    transferred: counts.total,
    hasHierarchyEntry,
    hasConfigRow,
    armCount,
  };
}

function parseCliArgs(argv) {
  const opts = { hierarchyClass: 'Grade 6 ACE', transferToClass: null, targetArm: '', dbPath: null, dryRun: false };
  for (const arg of argv) {
    if (arg.startsWith('--class=')) opts.hierarchyClass = arg.slice('--class='.length);
    else if (arg.startsWith('--transfer-to=')) opts.transferToClass = arg.slice('--transfer-to='.length);
    else if (arg.startsWith('--target-arm=')) opts.targetArm = arg.slice('--target-arm='.length);
    else if (arg.startsWith('--db=')) opts.dbPath = arg.slice('--db='.length);
    else if (arg === '--dry-run') opts.dryRun = true;
  }
  return opts;
}

if (require.main === module) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const dbFile = resolveDbPath(opts.dbPath);
    let Database;
    try {
      Database = require('better-sqlite3');
    } catch (err) {
      console.error('Failed to load better-sqlite3 for current Node runtime:', err.message);
      console.error('Tip: If running from public_shell/electron, run `node scripts/use-node-sqlite.js` first (and `node scripts/use-electron-sqlite.js` before launching Electron).');
      process.exit(1);
    }

    if (!opts.dryRun) {
      const backupPath = `${dbFile}.bak.${Date.now()}`;
      fs.copyFileSync(dbFile, backupPath);
      console.log(`Created backup: ${backupPath}`);
    }

    const db = new Database(dbFile);
    const result = deleteDuplicateClassFromDb(db, opts);
    db.close();

    console.log(JSON.stringify({ dbFile, ...result }, null, 2));
    if (!result.success) process.exit(2);
  } catch (err) {
    console.error('Error:', err.message);
    process.exit(1);
  }
}

module.exports = {
  findCandidateDbPaths,
  inspectClassDeps,
  deleteDuplicateClassFromDb,
  parseCliArgs,
};
