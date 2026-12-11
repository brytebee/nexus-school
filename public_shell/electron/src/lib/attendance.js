// Attendance Aggregation logic - extracted from report-compiler.js

function computeAttendanceScore(daysAttended, totalDays, weight) {
  const tDays = Number(totalDays) || 0;
  const aDays = Number(daysAttended) || 0;
  const w = Number(weight) || 0;
  if (tDays <= 0 || w <= 0) return 0;
  return Math.round((aDays / tDays) * w);
}

/**
 * Resolves the single global "total number of days school opened" for a (session, term)
 * and computes each student's present+late count within those open school days.
 * Ensures `total_days` is uniform across every student in the school regardless of class.
 */
function createSchoolAttendanceResolver(db, session, term) {
  const normSess = String(session || '').trim();
  const normTerm = String(term || '').trim();

  let termStart = '';
  let termEnd = '';
  try {
    const cal = db.prepare(`
      SELECT term_start_date, term_end_date FROM term_calendars
      WHERE LOWER(TRIM(academic_session)) = LOWER(TRIM(?))
        AND LOWER(TRIM(term)) = LOWER(TRIM(?))
      LIMIT 1
    `).get(normSess, normTerm);
    if (cal) {
      termStart = String(cal.term_start_date || '').trim();
      termEnd = String(cal.term_end_date || '').trim();
    }
  } catch (_) {}

  if (!termStart && !termEnd) {
    try {
      const cfg = db.prepare(`
        SELECT academic_session, term, term_start_date, term_end_date
        FROM school_term_config WHERE id = 1
      `).get();
      if (
        cfg &&
        String(cfg.academic_session || '').trim().toLowerCase() === normSess.toLowerCase() &&
        String(cfg.term || '').trim().toLowerCase() === normTerm.toLowerCase()
      ) {
        termStart = String(cfg.term_start_date || '').trim();
        termEnd = String(cfg.term_end_date || '').trim();
      }
    } catch (_) {}
  }

  let dateRows = [];
  try {
    dateRows = db.prepare(`
      SELECT TRIM(date) AS att_date,
             COUNT(DISTINCT COALESCE(NULLIF(TRIM(class_name), ''), student_id)) AS cls_cnt
      FROM daily_attendance
      WHERE LOWER(TRIM(COALESCE(academic_session, ''))) = LOWER(TRIM(?))
        AND LOWER(TRIM(COALESCE(term, ''))) = LOWER(TRIM(?))
        AND TRIM(COALESCE(date, '')) != ''
      GROUP BY TRIM(date)
      ORDER BY TRIM(date)
    `).all(normSess, normTerm);
  } catch (_) {
    dateRows = [];
  }

  const boundedRows = dateRows.filter((r) => {
    if (termStart && r.att_date < termStart) return false;
    if (termEnd && r.att_date > termEnd) return false;
    return true;
  });
  const candidateRows = boundedRows.length > 0 ? boundedRows : dateRows;
  const maxClsCnt = candidateRows.reduce((max, r) => Math.max(max, Number(r.cls_cnt) || 0), 0);
  // In multi-class schools (>=3 classes taking roll calls), ignore isolated 1-class wrong-year/weekend outliers
  const minClassThreshold = maxClsCnt >= 3 ? 2 : 1;
  const validDateSet = new Set(
    candidateRows
      .filter((r) => (Number(r.cls_cnt) || 0) >= minClassThreshold)
      .map((r) => r.att_date)
  );

  let globalTotalDays = validDateSet.size;
  const hasDailySchoolDays = globalTotalDays > 0;

  if (!hasDailySchoolDays) {
    try {
      const saMax = db.prepare(`
        SELECT MAX(COALESCE(total_days, 0)) AS max_days
        FROM student_attendance
        WHERE LOWER(TRIM(COALESCE(academic_session, ''))) = LOWER(TRIM(?))
          AND LOWER(TRIM(COALESCE(term, ''))) = LOWER(TRIM(?))
      `).get(normSess, normTerm);
      globalTotalDays = Number(saMax?.max_days || 0);
    } catch (_) {
      globalTotalDays = 0;
    }
  }

  let getStudentPresentDates = null;
  let getStudentAnyDates = null;
  let getTermAttRow = null;
  try {
    getStudentPresentDates = db.prepare(`
      SELECT DISTINCT TRIM(date) AS att_date
      FROM daily_attendance
      WHERE student_id = ?
        AND LOWER(TRIM(status)) IN ('present', 'late')
        AND LOWER(TRIM(COALESCE(academic_session, ''))) = LOWER(TRIM(?))
        AND LOWER(TRIM(COALESCE(term, ''))) = LOWER(TRIM(?))
    `);
    getStudentAnyDates = db.prepare(`
      SELECT COUNT(*) AS cnt
      FROM daily_attendance
      WHERE student_id = ?
        AND LOWER(TRIM(COALESCE(academic_session, ''))) = LOWER(TRIM(?))
        AND LOWER(TRIM(COALESCE(term, ''))) = LOWER(TRIM(?))
    `);
  } catch (_) {}
  try {
    getTermAttRow = db.prepare(`
      SELECT total_days, days_attended
      FROM student_attendance
      WHERE student_id = ?
        AND LOWER(TRIM(COALESCE(academic_session, ''))) = LOWER(TRIM(?))
        AND LOWER(TRIM(COALESCE(term, ''))) = LOWER(TRIM(?))
      LIMIT 1
    `);
  } catch (_) {}

  function getStudentAttendance(studentId) {
    const termAtt = getTermAttRow ? getTermAttRow.get(studentId, normSess, normTerm) : null;
    if (hasDailySchoolDays && getStudentPresentDates) {
      const presentRows = getStudentPresentDates.all(studentId, normSess, normTerm);
      let daysAttended = 0;
      for (const r of presentRows) {
        if (validDateSet.has(r.att_date)) daysAttended += 1;
      }
      if (daysAttended === 0 && termAtt && Number(termAtt.days_attended || 0) > 0) {
        const hasAnyDaily = getStudentAnyDates
          ? Number(getStudentAnyDates.get(studentId, normSess, normTerm)?.cnt || 0) > 0
          : false;
        if (!hasAnyDaily) {
          daysAttended = Math.min(Number(termAtt.days_attended), globalTotalDays);
        }
      }
      return { total_days: globalTotalDays, days_attended: daysAttended };
    }
    const rawAttended = Number(termAtt?.days_attended || 0);
    return {
      total_days: globalTotalDays,
      days_attended: globalTotalDays > 0 ? Math.min(rawAttended, globalTotalDays) : rawAttended,
    };
  }

  return {
    globalTotalDays,
    hasDailySchoolDays,
    validDateSet,
    getStudentAttendance,
  };
}

module.exports = { computeAttendanceScore, createSchoolAttendanceResolver };
