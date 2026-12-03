'use strict';

/**
 * Shared read-only attendance monitoring queries and normalization helpers
 * used by Electron IPC handlers and unit tests.
 */

function normalizeClassKey(name) {
  return String(name || '').replace(/\s+/g, '').toUpperCase();
}

function normalizeAttendanceStatus(status, fallback = null) {
  const s = String(status || '').trim().toLowerCase();
  if (s === 'present') return 'Present';
  if (s === 'absent') return 'Absent';
  if (s === 'late') return 'Late';
  if (s === 'excused') return 'Excused';
  return fallback;
}

function isAttendedStatus(status) {
  const s = String(status || '').trim().toLowerCase();
  return s === 'present' || s === 'late';
}

function getTodayDateString() {
  return new Date().toISOString().split('T')[0];
}

function getSettingValue(db, key, defaultValue = null) {
  try {
    const row = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(key);
    if (!row) return defaultValue;
    try {
      return JSON.parse(row.value);
    } catch (_) {
      return row.value;
    }
  } catch (_) {
    return defaultValue;
  }
}

function buildTeacherLookup(db) {
  const byId = new Map();
  const byLowerName = new Map();
  try {
    const teachers = db.prepare('SELECT id, name FROM teachers').all();
    for (const t of teachers) {
      if (t.id) byId.set(String(t.id), t.name);
      if (t.name) byLowerName.set(String(t.name).trim().toLowerCase(), t.name);
    }
  } catch (_) {}

  const resolve = (raw) => {
    if (!raw) return null;
    const trimmed = String(raw).trim();
    if (!trimmed) return null;
    return byId.get(trimmed) || byLowerName.get(trimmed.toLowerCase()) || trimmed;
  };

  return { byId, byLowerName, resolve };
}

function buildFormTeacherMap(db, teacherLookup) {
  const map = new Map();
  try {
    const rows = db.prepare('SELECT class_name, teacher_id FROM form_teachers').all();
    for (const r of rows) {
      const key = normalizeClassKey(r.class_name);
      const name = teacherLookup.resolve(r.teacher_id);
      if (key && name) map.set(key, name);
    }
  } catch (_) {}
  return map;
}

/**
 * Decomposes a UI/allocated class string into base class_name and optional class_arm.
 */
function decomposeClassAndArm(db, rawClassName) {
  const raw = String(rawClassName || '').trim();
  if (!raw) return { baseName: '', arm: null };

  try {
    const exactBase = db
      .prepare('SELECT class_name FROM students WHERE COALESCE(is_active, 1) = 1 AND UPPER(replace(class_name, \' \', \'\')) = ? LIMIT 1')
      .get(normalizeClassKey(raw));
    if (exactBase) {
      return { baseName: exactBase.class_name, arm: null };
    }
  } catch (_) {}

  try {
    const configs = db.prepare('SELECT hierarchy_class, arm FROM class_arm_configs').all();
    for (const cfg of configs) {
      const combined = `${cfg.hierarchy_class} ${cfg.arm || ''}`.trim();
      if (normalizeClassKey(combined) === normalizeClassKey(raw) ||
          normalizeClassKey(`${cfg.hierarchy_class}-${cfg.arm || ''}`) === normalizeClassKey(raw)) {
        return { baseName: cfg.hierarchy_class, arm: cfg.arm || null };
      }
    }
  } catch (_) {}

  try {
    const pairs = db
      .prepare("SELECT DISTINCT class_name, class_arm FROM students WHERE COALESCE(is_active, 1) = 1 AND class_arm IS NOT NULL AND class_arm != ''")
      .all();
    for (const p of pairs) {
      const combined = `${p.class_name} ${p.class_arm}`.trim();
      if (normalizeClassKey(combined) === normalizeClassKey(raw)) {
        return { baseName: p.class_name, arm: p.class_arm };
      }
    }
  } catch (_) {}

  return { baseName: raw, arm: null };
}

function getActiveStudentsForClass(db, className) {
  const { baseName, arm } = decomposeClassAndArm(db, className);
  const normBase = normalizeClassKey(baseName || className);
  if (!normBase) return [];

  if (arm) {
    return db.prepare(`
      SELECT id, name, class_name, COALESCE(class_arm, '') AS class_arm
      FROM students
      WHERE COALESCE(is_active, 1) = 1
        AND UPPER(replace(class_name, ' ', '')) = ?
        AND UPPER(replace(COALESCE(class_arm, ''), ' ', '')) = ?
      ORDER BY name ASC
    `).all(normBase, normalizeClassKey(arm));
  }

  return db.prepare(`
    SELECT id, name, class_name, COALESCE(class_arm, '') AS class_arm
    FROM students
    WHERE COALESCE(is_active, 1) = 1
      AND (
        UPPER(replace(class_name, ' ', '')) = ?
        OR UPPER(replace(class_name || COALESCE(' ' || NULLIF(class_arm, ''), ''), ' ', '')) = ?
      )
    ORDER BY name ASC
  `).all(normBase, normalizeClassKey(className));
}

function getAllocatedSubjectTeachers(db, className, subjectName, teacherLookup) {
  const { baseName, arm } = decomposeClassAndArm(db, className);
  const targetFull = normalizeClassKey(className);
  const targetBase = normalizeClassKey(baseName);
  const targetSubj = String(subjectName || '').trim().toLowerCase();
  if (!targetSubj) return [];

  const names = new Set();
  try {
    const rows = db.prepare(`
      SELECT DISTINCT teacher_id, class_name, subject
      FROM teacher_allocations
      WHERE LOWER(TRIM(subject)) = ?
    `).all(targetSubj);

    for (const r of rows) {
      const alloc = decomposeClassAndArm(db, r.class_name);
      const allocFull = normalizeClassKey(r.class_name);
      const allocBase = normalizeClassKey(alloc.baseName);
      const matchesClass =
        allocFull === targetFull ||
        (allocBase === targetBase && (!arm || !alloc.arm || normalizeClassKey(alloc.arm) === normalizeClassKey(arm)));
      if (matchesClass) {
        const resolved = teacherLookup.resolve(r.teacher_id);
        if (resolved) names.add(resolved);
      }
    }
  } catch (_) {}
  return Array.from(names).sort();
}

function resolveFormTeacher(formTeacherMap, className, baseName) {
  return (
    formTeacherMap.get(normalizeClassKey(className)) ||
    formTeacherMap.get(normalizeClassKey(baseName)) ||
    null
  );
}

/**
 * Returns available classes, subjects per class, and active attendance settings
 * for the Desktop Admin Monitoring Inspector.
 */
function getMonitorFilters(db) {
  const activeStudents = db.prepare(`
    SELECT class_name, COALESCE(class_arm, '') AS class_arm
    FROM students
    WHERE COALESCE(is_active, 1) = 1
  `).all();

  const classSet = new Set();
  for (const s of activeStudents) {
    const label = s.class_arm ? `${s.class_name} ${s.class_arm}`.trim() : s.class_name;
    if (label) classSet.add(label);
  }
  try {
    const armCfgs = db.prepare('SELECT hierarchy_class, arm FROM class_arm_configs').all();
    for (const c of armCfgs) {
      const label = c.arm ? `${c.hierarchy_class} ${c.arm}`.trim() : c.hierarchy_class;
      if (label) classSet.add(label);
    }
  } catch (_) {}

  const classes = Array.from(classSet).sort();
  const subjectsByClass = {};

  for (const cls of classes) {
    subjectsByClass[cls] = getSubjectsForClass(db, cls);
  }

  const termCfg = db.prepare('SELECT academic_session, term FROM school_term_config WHERE id = 1').get() || {};
  return {
    ok: true,
    classes,
    subjectsByClass,
    enableDaily: getSettingValue(db, 'enable_daily_attendance', true) === true || getSettingValue(db, 'enable_daily_attendance', 'true') === 'true',
    enableSubject: getSettingValue(db, 'enable_subject_attendance', false) === true || getSettingValue(db, 'enable_subject_attendance', 'false') === 'true',
    attendanceScope: String(getSettingValue(db, 'teacher_attendance_scope', 'form_class_only') || 'form_class_only'),
    academicSession: termCfg.academic_session || '2025/2026',
    term: termCfg.term || 'First Term',
  };
}

function getSubjectsForClass(db, className) {
  const { baseName, arm } = decomposeClassAndArm(db, className);
  const normFull = normalizeClassKey(className);
  const normBase = normalizeClassKey(baseName);
  const subjects = new Map(); // lower -> display name

  const addSubject = (raw) => {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (!subjects.has(key)) subjects.set(key, trimmed);
  };

  try {
    const allocs = db.prepare('SELECT class_name, subject FROM teacher_allocations').all();
    for (const a of allocs) {
      const dec = decomposeClassAndArm(db, a.class_name);
      const aFull = normalizeClassKey(a.class_name);
      const aBase = normalizeClassKey(dec.baseName);
      if (aFull === normFull || (aBase === normBase && (!arm || !dec.arm || normalizeClassKey(dec.arm) === normalizeClassKey(arm)))) {
        addSubject(a.subject);
      }
    }
  } catch (_) {}

  try {
    const stuSubjs = db.prepare(`
      SELECT DISTINCT ss.subject
      FROM student_subjects ss
      JOIN students s ON s.id = ss.student_id
      WHERE COALESCE(s.is_active, 1) = 1
        AND UPPER(replace(s.class_name, ' ', '')) = ?
        ${arm ? "AND UPPER(replace(COALESCE(s.class_arm, ''), ' ', '')) = ?" : ''}
    `).all(...(arm ? [normBase, normalizeClassKey(arm)] : [normBase]));
    for (const r of stuSubjs) addSubject(r.subject);
  } catch (_) {}

  try {
    const recSubjs = db.prepare(`
      SELECT DISTINCT subject_name
      FROM subject_attendance
      WHERE UPPER(replace(class_name, ' ', '')) IN (?, ?)
    `).all(normFull, normBase);
    for (const r of recSubjs) addSubject(r.subject_name);
  } catch (_) {}

  return Array.from(subjects.values()).sort((a, b) => a.localeCompare(b));
}

/**
 * Snapshot dashboard across classes (Form Teacher Daily) and rendered subjects.
 */
function getMonitoringDashboard(db, { date } = {}) {
  const targetDate = date || getTodayDateString();
  const teacherLookup = buildTeacherLookup(db);
  const formTeacherMap = buildFormTeacherMap(db, teacherLookup);

  const activeStudents = db.prepare(`
    SELECT id, name, class_name, COALESCE(class_arm, '') AS class_arm
    FROM students
    WHERE COALESCE(is_active, 1) = 1
    ORDER BY class_name ASC, class_arm ASC, name ASC
  `).all();

  const dailyRows = db.prepare(`
    SELECT student_id, class_name, status, recorded_by_teacher_id, COALESCE(source, 'teacher') AS source
    FROM daily_attendance
    WHERE date = ?
  `).all(targetDate);

  const dailyByStudent = new Map();
  for (const r of dailyRows) {
    dailyByStudent.set(r.student_id, r);
  }

  // Group active students by class label (base or composite with arm)
  const classBuckets = new Map();
  for (const s of activeStudents) {
    const label = s.class_arm ? `${s.class_name} ${s.class_arm}`.trim() : s.class_name;
    if (!classBuckets.has(label)) {
      classBuckets.set(label, { className: label, baseName: s.class_name, students: [] });
    }
    classBuckets.get(label).students.push(s);
  }

  let totalPresent = 0;
  let totalLate = 0;
  let totalAbsent = 0;
  let totalMarked = 0;
  let classesMarked = 0;

  const classSummaries = [];
  for (const bucket of classBuckets.values()) {
    let present = 0;
    let late = 0;
    let absent = 0;
    let marked = 0;
    const recorders = new Set();
    const sources = new Set();

    for (const stu of bucket.students) {
      const rec = dailyByStudent.get(stu.id);
      if (!rec) continue;
      const st = normalizeAttendanceStatus(rec.status);
      if (!st) continue;
      marked++;
      if (st === 'Present') present++;
      else if (st === 'Late') late++;
      else if (st === 'Absent') absent++;

      const recName = teacherLookup.resolve(rec.recorded_by_teacher_id);
      if (recName) recorders.add(recName);
      if (rec.source) sources.add(rec.source);
    }

    const total = bucket.students.length;
    const isTaken = marked > 0;
    if (isTaken) classesMarked++;
    totalPresent += present;
    totalLate += late;
    totalAbsent += absent;
    totalMarked += marked;

    const assignedFormTeacher = resolveFormTeacher(formTeacherMap, bucket.className, bucket.baseName);
    const rate = marked > 0 ? Math.round(((present + late) / marked) * 100) : 0;

    classSummaries.push({
      class_name: bucket.className,
      base_class: bucket.baseName,
      total_students: total,
      marked_count: marked,
      unmarked_count: Math.max(0, total - marked),
      present_count: present,
      late_count: late,
      absent_count: absent,
      attendance_rate: rate,
      status: isTaken ? 'marked' : 'pending',
      assigned_form_teacher: assignedFormTeacher,
      recorded_by: Array.from(recorders),
      sources: Array.from(sources),
    });
  }

  // Subject attendance snapshot for targetDate
  let subjectSummaries = [];
  let totalAllocatedSubjectClasses = 0;
  let renderedSubjectKeys = new Set();

  try {
    const rawSubjRows = db.prepare(`
      SELECT sa.class_name, sa.subject_name, sa.status, sa.marked_by, s.class_name AS stu_class, COALESCE(s.class_arm, '') AS stu_arm
      FROM subject_attendance sa
      LEFT JOIN students s ON s.id = sa.student_id
      WHERE sa.date = ?
    `).all(targetDate);

    const subjMap = new Map();
    for (const r of rawSubjRows) {
      const displayClass = r.stu_class
        ? (r.stu_arm ? `${r.stu_class} ${r.stu_arm}`.trim() : r.stu_class)
        : r.class_name;
      const key = `${normalizeClassKey(displayClass)}::${String(r.subject_name).trim().toLowerCase()}`;
      renderedSubjectKeys.add(key);

      if (!subjMap.has(key)) {
        subjMap.set(key, {
          class_name: displayClass,
          subject_name: r.subject_name,
          marked_count: 0,
          present_count: 0,
          late_count: 0,
          absent_count: 0,
          recorded_by: new Set(),
          assigned_teachers: getAllocatedSubjectTeachers(db, displayClass, r.subject_name, teacherLookup),
        });
      }
      const entry = subjMap.get(key);
      entry.marked_count++;
      const st = normalizeAttendanceStatus(r.status);
      if (st === 'Present') entry.present_count++;
      else if (st === 'Late') entry.late_count++;
      else if (st === 'Absent') entry.absent_count++;
      const marker = teacherLookup.resolve(r.marked_by);
      if (marker) entry.recorded_by.add(marker);
    }

    subjectSummaries = Array.from(subjMap.values())
      .map((item) => ({
        ...item,
        recorded_by: Array.from(item.recorded_by),
        attendance_rate: item.marked_count > 0
          ? Math.round(((item.present_count + item.late_count) / item.marked_count) * 100)
          : 0,
      }))
      .sort((a, b) => a.class_name.localeCompare(b.class_name) || a.subject_name.localeCompare(b.subject_name));
  } catch (_) {}

  try {
    const allocRows = db.prepare('SELECT DISTINCT class_name, subject FROM teacher_allocations').all();
    totalAllocatedSubjectClasses = allocRows.length;
  } catch (_) {}

  const totalActiveStudents = activeStudents.length;
  const totalClasses = classSummaries.length;
  const overallRate = totalMarked > 0 ? Math.round(((totalPresent + totalLate) / totalMarked) * 100) : 0;

  return {
    ok: true,
    date: targetDate,
    summary: {
      total_active_students: totalActiveStudents,
      total_marked: totalMarked,
      unmarked_students: Math.max(0, totalActiveStudents - totalMarked),
      present_count: totalPresent,
      late_count: totalLate,
      absent_count: totalAbsent,
      attendance_rate: overallRate,
      classes_marked: classesMarked,
      total_classes: totalClasses,
      subject_sessions_rendered: subjectSummaries.length,
      total_allocated_subject_classes: totalAllocatedSubjectClasses,
    },
    classSummaries,
    subjectSummaries,
    settings: {
      enable_daily_attendance: getSettingValue(db, 'enable_daily_attendance', true) === true || getSettingValue(db, 'enable_daily_attendance', 'true') === 'true',
      enable_subject_attendance: getSettingValue(db, 'enable_subject_attendance', false) === true || getSettingValue(db, 'enable_subject_attendance', 'false') === 'true',
      teacher_attendance_scope: String(getSettingValue(db, 'teacher_attendance_scope', 'form_class_only') || 'form_class_only'),
    },
  };
}

/**
 * Returns form-teacher daily register state for (class_name, date) read-only.
 */
function getClassDailyMonitoring(db, { class_name, date }) {
  if (!class_name || !date) {
    return { ok: false, error: 'class_name and date are required' };
  }

  const teacherLookup = buildTeacherLookup(db);
  const formTeacherMap = buildFormTeacherMap(db, teacherLookup);
  const { baseName } = decomposeClassAndArm(db, class_name);
  const assignedFormTeacher = resolveFormTeacher(formTeacherMap, class_name, baseName);
  const students = getActiveStudentsForClass(db, class_name);

  const studentIds = students.map((s) => s.id);
  const dailyMap = new Map();
  if (studentIds.length > 0) {
    const placeholders = studentIds.map(() => '?').join(',');
    const records = db.prepare(`
      SELECT student_id, status, recorded_by_teacher_id, COALESCE(source, 'teacher') AS source
      FROM daily_attendance
      WHERE date = ? AND student_id IN (${placeholders})
    `).all(date, ...studentIds);

    for (const r of records) {
      dailyMap.set(r.student_id, r);
    }
  } else {
    // Fallback if class had records even with empty active roster match
    const records = db.prepare(`
      SELECT da.student_id, s.name AS student_name, COALESCE(s.class_arm, '') AS class_arm, da.status, da.recorded_by_teacher_id, COALESCE(da.source, 'teacher') AS source
      FROM daily_attendance da
      LEFT JOIN students s ON s.id = da.student_id
      WHERE da.date = ? AND UPPER(replace(da.class_name, ' ', '')) IN (?, ?)
    `).all(date, normalizeClassKey(class_name), normalizeClassKey(baseName));

    for (const r of records) {
      students.push({ id: r.student_id, name: r.student_name || r.student_id, class_arm: r.class_arm || '' });
      dailyMap.set(r.student_id, r);
    }
  }

  let present = 0;
  let late = 0;
  let absent = 0;
  let markedCount = 0;
  const recorders = new Set();
  const sources = new Set();

  const rows = students.map((stu) => {
    const rec = dailyMap.get(stu.id);
    const status = rec ? normalizeAttendanceStatus(rec.status) : null;
    const recordedBy = rec ? teacherLookup.resolve(rec.recorded_by_teacher_id) : null;

    if (status) {
      markedCount++;
      if (status === 'Present') present++;
      else if (status === 'Late') late++;
      else if (status === 'Absent') absent++;
    }
    if (recordedBy) recorders.add(recordedBy);
    if (rec?.source) sources.add(rec.source);

    return {
      student_id: stu.id,
      student_name: stu.name,
      class_arm: stu.class_arm || '',
      status,
      recorded_by: recordedBy,
      source: rec?.source || null,
    };
  });

  return {
    ok: true,
    taken: markedCount > 0,
    class_name,
    date,
    assignedFormTeacher,
    recordedBy: Array.from(recorders),
    sources: Array.from(sources),
    summary: {
      totalStudents: rows.length,
      markedCount,
      unmarkedCount: Math.max(0, rows.length - markedCount),
      present,
      late,
      absent,
    },
    rows,
  };
}

/**
 * Returns subject-teacher register state for (class_name, subject_name, date) read-only.
 */
function getSubjectAttendanceMonitoring(db, { class_name, subject_name, date }) {
  if (!class_name || !subject_name || !date) {
    return { ok: false, error: 'class_name, subject_name, and date are required' };
  }

  const teacherLookup = buildTeacherLookup(db);
  const assignedTeachers = getAllocatedSubjectTeachers(db, class_name, subject_name, teacherLookup);
  const classStudents = getActiveStudentsForClass(db, class_name);
  const targetSubjLower = String(subject_name).trim().toLowerCase();

  // If student_subjects is populated for this class, narrow to enrolled subject takers unless records already exist
  let enrolledIds = new Set();
  try {
    if (classStudents.length > 0) {
      const ph = classStudents.map(() => '?').join(',');
      const subRows = db.prepare(`
        SELECT DISTINCT student_id FROM student_subjects
        WHERE LOWER(TRIM(subject)) = ? AND student_id IN (${ph})
      `).all(targetSubjLower, ...classStudents.map((s) => s.id));
      enrolledIds = new Set(subRows.map((r) => r.student_id));
    }
  } catch (_) {}

  const existingRecords = db.prepare(`
    SELECT sa.student_id, s.name AS student_name, COALESCE(s.class_arm, '') AS class_arm, sa.status, sa.marked_by
    FROM subject_attendance sa
    LEFT JOIN students s ON s.id = sa.student_id
    WHERE sa.date = ?
      AND LOWER(TRIM(sa.subject_name)) = ?
      AND (
        sa.student_id IN (${classStudents.length > 0 ? classStudents.map(() => '?').join(',') : "''"})
        OR UPPER(replace(sa.class_name, ' ', '')) IN (?, ?)
      )
    ORDER BY COALESCE(s.name, sa.student_id) ASC
  `).all(
    date,
    targetSubjLower,
    ...classStudents.map((s) => s.id),
    normalizeClassKey(class_name),
    normalizeClassKey(decomposeClassAndArm(db, class_name).baseName)
  );

  const recByStudent = new Map();
  for (const r of existingRecords) recByStudent.set(r.student_id, r);

  const targetRoster = classStudents.filter((s) =>
    enrolledIds.size === 0 || enrolledIds.has(s.id) || recByStudent.has(s.id)
  );
  // Include any orphaned record belonging to class not present in active targetRoster
  const rosterIdSet = new Set(targetRoster.map((s) => s.id));
  for (const r of existingRecords) {
    if (!rosterIdSet.has(r.student_id)) {
      targetRoster.push({ id: r.student_id, name: r.student_name || r.student_id, class_arm: r.class_arm || '' });
    }
  }

  let present = 0;
  let late = 0;
  let absent = 0;
  let markedCount = 0;
  const recorders = new Set();

  const rows = targetRoster.map((stu) => {
    const rec = recByStudent.get(stu.id);
    const status = rec ? normalizeAttendanceStatus(rec.status) : null;
    const markedBy = rec ? teacherLookup.resolve(rec.marked_by) : null;

    if (status) {
      markedCount++;
      if (status === 'Present') present++;
      else if (status === 'Late') late++;
      else if (status === 'Absent') absent++;
    }
    if (markedBy) recorders.add(markedBy);

    return {
      student_id: stu.id,
      student_name: stu.name,
      class_arm: stu.class_arm || '',
      status,
      marked_by: markedBy,
    };
  });

  return {
    ok: true,
    taken: markedCount > 0,
    class_name,
    subject_name,
    date,
    assignedTeachers,
    recordedBy: Array.from(recorders),
    summary: {
      totalStudents: rows.length,
      markedCount,
      unmarkedCount: Math.max(0, rows.length - markedCount),
      present,
      late,
      absent,
    },
    rows,
  };
}

module.exports = {
  normalizeClassKey,
  normalizeAttendanceStatus,
  isAttendedStatus,
  decomposeClassAndArm,
  getMonitorFilters,
  getSubjectsForClass,
  getMonitoringDashboard,
  getClassDailyMonitoring,
  getSubjectAttendanceMonitoring,
};
