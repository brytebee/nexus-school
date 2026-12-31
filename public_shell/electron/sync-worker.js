"use strict";

const { database, gradingConfigResolver } = require("@nexus/engine");
const termLock = require("@nexus/engine").termLock || (() => {
  try { return require("../../private_engine/src/termLock"); }
  catch (_) { return require("@nexus/engine/src/termLock"); }
})();
const { getMatchableDigits } = require("./phone-utils");
const { normalizeAttendanceStatus } = require("./attendance-monitoring");
const attendanceLib = require("./src/lib/attendance");
const gradingLib = require("./src/lib/grading");
const path = require("path");
const crypto = require("crypto");
const { cloudFetch, downloadPhotoAsDataUri } = require("./cloud-http.js");

let syncTimer = null;
let isSyncing = false;
let mainWindowRef = null;
let lastSyncSuccess = null;
let lastSyncError = null;
// Registered by main.js — called for full settlement (writes fee_transactions + student_fees)
let _onPaymentSettled = null;

function getApiBase() {
  const override = process.env.NEXUS_API_URL;
  if (override) {
    // In packaged (production) builds, silently ignore any non-HTTPS override
    // (e.g. http://localhost:3001 from a misconfigured GitHub Secret).
    // Dev builds (app.isPackaged === false) still honour any override for local testing.
    try {
      const { app } = require('electron');
      if (app.isPackaged && !override.startsWith('https://')) {
        return 'https://api.nexusos.com.ng';
      }
    } catch (_) {}
    return override;
  }
  return 'https://api.nexusos.com.ng';
}

function isCloudEnabled(db) {
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key = 'cloud_pulse_enabled'").get();
    return row?.value === 'true';
  } catch (_) {
    return false;
  }
}

function getSchoolId(db) {
  try {
    // 1. Explicit cloud ID set after first successful activation
    const row = db.prepare("SELECT value FROM app_settings WHERE key = 'school_cloud_id'").get();
    if (row && row.value) return row.value;

    // 2. Read school_id directly from the license.nexus file on disk
    //    (license_payload is NOT stored in the DB — the file is the source of truth)
    try {
      const { app } = require('electron');
      const fs = require('fs');
      const path = require('path');
      const licensePath = path.join(app.getPath('userData'), 'license.nexus');
      if (fs.existsSync(licensePath)) {
        const raw = fs.readFileSync(licensePath, 'utf8').trim();
        const header = raw.split('.')[0];
        const payload = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
        if (payload.school_id) return payload.school_id;
        if (payload.hardware_id) return payload.hardware_id;
      }
    } catch (_) {}

    // 3. DB fallback — legacy installs that stored license_payload in app_settings
    const licenseRow = db.prepare("SELECT value FROM app_settings WHERE key = 'license_payload'").get();
    if (licenseRow && licenseRow.value) {
      const payload = JSON.parse(licenseRow.value);
      if (payload.school_id) return payload.school_id;
      if (payload.hardware_id) return payload.hardware_id;
    }

    // 4. Final fallback: hardware_id stored in app_settings
    const hwRow = db.prepare("SELECT value FROM app_settings WHERE key = 'hardware_id'").get();
    if (hwRow && hwRow.value) return hwRow.value;
  } catch (_) {}
  return null;
}

function getSyncToken(db) {
  try {
    // 1. Explicit sync token stored in app_settings
    const syncTokenRow = db.prepare("SELECT value FROM app_settings WHERE key = 'nexus_sync_token'").get();
    if (syncTokenRow?.value) return syncTokenRow.value;

    // 2. hardware_id directly in app_settings
    const hwRow = db.prepare("SELECT value FROM app_settings WHERE key = 'hardware_id'").get();
    if (hwRow?.value) return hwRow.value;

    // 3. Return the full signed token from license.nexus — this is the exact
    //    435-char string stored in License.token in PostgreSQL.
    //    verifySyncAuth's (l.token === syncToken) check matches it directly,
    //    requiring no server-side changes.
    try {
      const { app } = require('electron');
      const fs = require('fs');
      const path = require('path');
      const licensePath = path.join(app.getPath('userData'), 'license.nexus');
      if (fs.existsSync(licensePath)) {
        const raw = fs.readFileSync(licensePath, 'utf8').trim();
        if (raw) return raw;
      }
    } catch (_) {}

    // 4. Legacy DB fallback — license_payload key (kept for forward-compat)
    const licenseRow = db.prepare("SELECT value FROM app_settings WHERE key = 'license_payload'").get();
    if (licenseRow?.value) {
      const payload = JSON.parse(licenseRow.value);
      if (payload.hardware_id) return payload.hardware_id;
      if (payload.token) return payload.token;
    }
  } catch (_) {}
  return "nexus_desktop_client";
}

function getSchoolWebsiteUrl(db) {
  let websiteUrl = "";
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key = 'school_website_url'").get();
    if (row && row.value) websiteUrl = row.value.trim().replace(/\/+$/, "");
  } catch (_) {}

  if (!websiteUrl && process.env.SCHOOL_WEBSITE_URL) {
    websiteUrl = process.env.SCHOOL_WEBSITE_URL.trim().replace(/\/+$/, "");
  }

  // Development fallback: when electron runs on 3000, school-website runs on 3005
  if (!websiteUrl) {
    websiteUrl = "http://localhost:3005";
  }

  return websiteUrl;
}

/**
 * 1. Outbound Push: Gathers parent-facing data chunks from local SQLite
 * and pushes to nexus-api /api/sync/push
 */
function ensurePeriodSyncColumns(db) {
  try { db.exec("ALTER TABLE school_term_config ADD COLUMN period_updated_at TEXT DEFAULT NULL"); } catch (_) {}
  try { db.exec("ALTER TABLE school_term_config ADD COLUMN period_version INTEGER NOT NULL DEFAULT 1"); } catch (_) {}
}

/**
 * Single canonical active-period reader for all Desktop outbound sync payloads.
 * Returns matching academic_session, term, period_updated_at (ISO), and monotonic period_version.
 */
function getCanonicalActivePeriod(db) {
  ensurePeriodSyncColumns(db);
  let row = null;
  try {
    row = db.prepare("SELECT * FROM school_term_config WHERE id = 1").get() || null;
  } catch (_) {}
  const academic_session = String(row?.academic_session || "2026/2027").trim() || "2026/2027";
  const term = String(row?.term || "First Term").trim() || "First Term";
  const period_version = Math.max(1, Number(row?.period_version || 1));
  const period_updated_at =
    row?.period_updated_at && String(row.period_updated_at).trim()
      ? String(row.period_updated_at).trim()
      : null;
  return {
    academic_session,
    term,
    period_updated_at,
    period_version,
    term_start_date: row?.term_start_date || "",
    term_end_date: row?.term_end_date || "",
    resumption_date: row?.resumption_date || "",
    next_resumption_date: row?.next_resumption_date || row?.resumption_date || "",
    school_days_open: Number(row?.school_days_open || 0),
    raw: row || {},
  };
}

async function pushSchoolDelta() {
  const db = database.getDb();
  const schoolId = getSchoolId(db);
  if (!schoolId) {
    return { ok: false, reason: "no_school_id" };
  }

  // 1. Gather Students + Fees + Results Summaries + Attendance Stats + Advance Balances
  // Belt-and-suspenders: ensure parent_phone_2, admission_no, and parent_name columns exist
  try { db.exec(`ALTER TABLE students ADD COLUMN parent_phone_2 TEXT DEFAULT NULL`); } catch (_) {}
  try { db.exec(`ALTER TABLE students ADD COLUMN admission_no TEXT DEFAULT ''`); } catch (_) {}
  try { db.exec(`ALTER TABLE students ADD COLUMN parent_name TEXT DEFAULT NULL`); } catch (_) {}
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS student_fee_advances (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        student_id       TEXT NOT NULL,
        amount           REAL NOT NULL,
        amount_used      REAL NOT NULL DEFAULT 0,
        payment_method   TEXT NOT NULL DEFAULT 'cash',
        reference_number TEXT NOT NULL,
        source_session   TEXT NOT NULL,
        source_term      TEXT NOT NULL,
        target_session   TEXT DEFAULT NULL,
        target_term      TEXT DEFAULT NULL,
        recorded_by      TEXT,
        note             TEXT,
        status           TEXT NOT NULL DEFAULT 'available',
        created_at       DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_advances_student ON student_fee_advances(student_id, status);
    `);
  } catch (_) {}

  const termConfig = getCanonicalActivePeriod(db);

  let departmentManagers = [];
  try {
    departmentManagers = db.prepare("SELECT * FROM department_managers").all();
  } catch (_) {}

  try {
    database.consolidatePriorTermArrears(db, termConfig.academic_session, termConfig.term);
  } catch (_) {}

  const attendanceResolver = attendanceLib.createSchoolAttendanceResolver(
    db,
    termConfig.academic_session,
    termConfig.term
  );

  const students = db.prepare(`
    SELECT s.id, s.name, s.class_name, s.class_arm,
           COALESCE(s.admission_no, '') as admission_no,
           COALESCE(s.parent_name, NULL) as parent_name,
           s.parent_phone,
           COALESCE(s.parent_phone_2, NULL) as parent_phone_2,
           s.parent_email,
           COALESCE(sf.total_billed, 0) as total_billed,
           COALESCE(sf.term_billed, 0) as term_billed,
           COALESCE(sf.prior_arrears, 0) as prior_arrears,
           COALESCE(s.is_staff_child, 0) as is_staff_child,
           COALESCE(sf.total_paid, 0) as total_paid,
           COALESCE(sf.total_billed - sf.total_paid, 0) as fee_balance,
           sf.status as fee_status,
           COALESCE(adv.advance_balance, 0) as advance_balance,
           COALESCE(adj.total_adjustments, 0) as total_adjustments
    FROM students s
    LEFT JOIN student_fees sf ON sf.student_id = s.id
      AND sf.academic_session = ? AND sf.term = ?
    LEFT JOIN (
      SELECT student_id, SUM(amount - amount_used) AS advance_balance
      FROM student_fee_advances
      WHERE status != 'exhausted' AND (amount - amount_used) > 0
      GROUP BY student_id
    ) adv ON adv.student_id = s.id
    LEFT JOIN (
      SELECT student_id, SUM(amount) AS total_adjustments
      FROM fee_adjustments
      WHERE academic_session = ? AND term = ?
      GROUP BY student_id
    ) adj ON adj.student_id = s.id
    WHERE COALESCE(s.is_active, 1) = 1
  `).all(termConfig.academic_session, termConfig.term, termConfig.academic_session, termConfig.term);

  const onlineSettledMap = new Map();
  const termFeesByStudent = new Map();
  let manualPaidTotal = 0;
  try {
    const allTermFeeRows = db.prepare(`
      SELECT sf.student_id, sf.academic_session, sf.term,
             COALESCE(sf.total_billed, 0) AS total_billed,
             COALESCE(sf.term_billed, 0) AS term_billed,
             COALESCE(sf.prior_arrears, 0) AS prior_arrears,
             COALESCE(sf.carried_forward, 0) AS carried_forward,
             COALESCE(sf.total_paid, 0) AS total_paid,
             COALESCE(sf.total_billed - sf.total_paid, 0) AS fee_balance,
             sf.status AS fee_status
      FROM student_fees sf
      INNER JOIN students s ON s.id = sf.student_id
      WHERE COALESCE(s.is_active, 1) = 1
    `).all();
    for (const row of allTermFeeRows) {
      if (!row?.student_id || !row?.term || !row?.academic_session) continue;
      const key = `${String(row.term).trim()} ${String(row.academic_session).trim()}`;
      const map = termFeesByStudent.get(row.student_id) || {};
      map[key] = {
        academic_session: String(row.academic_session).trim(),
        term: String(row.term).trim(),
        total_billed: Number(row.total_billed || 0),
        term_billed: Number(row.term_billed || 0),
        prior_arrears: Number(row.prior_arrears || 0),
        carried_forward: Number(row.carried_forward || 0),
        total_paid: Number(row.total_paid || 0),
        fee_balance: Number(row.fee_balance || 0),
        fee_status: row.fee_status || null,
      };
      termFeesByStudent.set(row.student_id, map);
    }
  } catch (_) {}
  try {
    const onlineRows = db.prepare(`
      SELECT student_id, COALESCE(SUM(amount), 0) AS online_settled
      FROM fee_transactions
      WHERE academic_session = ? AND term = ?
        AND (
          payment_method IN ('paystack', 'online')
          OR reference_number LIKE 'PAY-%'
          OR note LIKE '%Paystack%'
        )
      GROUP BY student_id
    `).all(termConfig.academic_session, termConfig.term);
    for (const r of onlineRows) {
      if (r?.student_id) {
        onlineSettledMap.set(r.student_id, Math.max(0, Number(r.online_settled || 0)));
      }
    }
    const manualRow = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) AS manual_paid
      FROM fee_transactions
      WHERE academic_session = ? AND term = ?
        AND (
          payment_method IN ('cash', 'transfer', 'pos', 'bank_teller')
          AND (reference_number NOT LIKE 'PAY-%' OR reference_number IS NULL)
          AND (note IS NULL OR note NOT LIKE '%Paystack%')
        )
    `).get(termConfig.academic_session, termConfig.term);
    manualPaidTotal = Math.max(0, Number(manualRow?.manual_paid || 0));
  } catch (_) {}

  const studentPayload = students.map((st) => {
    // Query published result summary for active term from real SQLite tables (only when published)
    let resultsSummary = [];
    try {
      const isPublished = db.prepare(`
        SELECT 1 FROM published_results_cache
        WHERE student_id = ?
          AND LOWER(TRIM(COALESCE(academic_session, ''))) = LOWER(TRIM(?))
          AND LOWER(TRIM(COALESCE(term, ''))) = LOWER(TRIM(?))
        LIMIT 1
      `).get(st.id, termConfig.academic_session, termConfig.term);

      if (isPublished) {
        const ilsRows = db.prepare(`
          SELECT subject, AVG(score) AS avg_score, COUNT(*) AS pacs_completed
          FROM ils_records
          WHERE student_id = ? AND academic_session = ? AND term = ?
          GROUP BY subject
        `).all(st.id, termConfig.academic_session, termConfig.term);

        if (ilsRows && ilsRows.length > 0) {
          resultsSummary = ilsRows.map((r) => ({
            subject: r.subject,
            score: Math.round((Number(r.avg_score) || 0) * 10) / 10,
            grade: `${Number(r.pacs_completed || 0)} PACs`,
            remark: Number(r.pacs_completed || 0) > 0 ? "Completed" : "In Progress",
          }));
        } else {
          const secCfg = gradingConfigResolver.resolveSectionResultConfig({
            className: st.class_name,
            departmentManagers,
            termConfig,
          });
          const secScale = secCfg.scale && secCfg.scale.length ? secCfg.scale : gradingLib.defaultScale;
          const recRows = db.prepare(`
            SELECT subject, SUM(COALESCE(score, 0)) AS total_score
            FROM student_records
            WHERE student_id = ? AND academic_session = ? AND term = ?
            GROUP BY subject
          `).all(st.id, termConfig.academic_session, termConfig.term);

          resultsSummary = (recRows || []).map((r) => {
            const rawScore = Number(r.total_score || 0);
            const basis = (secCfg.totalMaxScore > 0 && secCfg.totalMaxScore !== 100)
              ? (rawScore / secCfg.totalMaxScore) * 100
              : rawScore;
            const gi = gradingLib.getGradeInfo(basis, secScale);
            return {
              subject: r.subject,
              score: rawScore,
              grade: gi.grade,
              remark: gi.remark,
            };
          });
        }
      }
    } catch (_) {}

    // Query attendance summary for active term using unified global school-open denominator
    const resolvedAtt = attendanceResolver.getStudentAttendance(st.id);
    const globalTotalDays = Number(resolvedAtt?.total_days || 0);
    let attendanceStats = {
      present: Number(resolvedAtt?.days_attended || 0),
      total: globalTotalDays,
      global_total: globalTotalDays,
      absent_dates: [],
    };
    try {
      let attRows = db.prepare(`
        SELECT date, status
        FROM daily_attendance
        WHERE student_id = ? AND academic_session = ? AND term = ?
      `).all(st.id, termConfig.academic_session, termConfig.term);

      // Case/whitespace-insensitive fallback
      if (!attRows || attRows.length === 0) {
        attRows = db.prepare(`
          SELECT date, status
          FROM daily_attendance
          WHERE student_id = ?
            AND LOWER(TRIM(COALESCE(academic_session, ''))) = LOWER(TRIM(?))
            AND LOWER(TRIM(COALESCE(term, ''))) = LOWER(TRIM(?))
        `).all(st.id, termConfig.academic_session, termConfig.term);
      }

      if (attRows && attRows.length > 0) {
        const present = globalTotalDays > 0
          ? Number(resolvedAtt?.days_attended || 0)
          : attRows.filter(r => {
              const s = String(r.status || "").trim().toLowerCase();
              return s === "present" || s === "late";
            }).length;
        const absentDates = attRows
          .filter(r => String(r.status || "").trim().toLowerCase() === "absent")
          .map(r => r.date);
        attendanceStats = {
          present,
          total: globalTotalDays > 0 ? globalTotalDays : attRows.length,
          global_total: globalTotalDays > 0 ? globalTotalDays : attRows.length,
          absent_dates: absentDates,
        };
      }
    } catch (_) {}

    return {
      id: st.id,
      name: st.name,
      class_name: st.class_name,
      class_arm: st.class_arm,
      admission_no: st.admission_no || null,
      parent_name: st.parent_name || null,
      parent_phone: st.parent_phone || '',
      parent_phone_2: st.parent_phone_2 || null,
      parent_email: st.parent_email || null,
      total_billed: st.total_billed,
      term_billed: st.term_billed || 0,
      prior_arrears: st.prior_arrears || 0,
      is_staff_child: Number(st.is_staff_child || 0) === 1,
      total_paid: st.total_paid,
      fee_balance: st.fee_balance,
      fee_status: st.fee_status || null,
      term_fees: termFeesByStudent.get(st.id) || {},
      online_settled: onlineSettledMap.has(st.id)
        ? Math.min(Number(st.total_paid || 0), onlineSettledMap.get(st.id))
        : 0,
      total_adjustments: st.total_adjustments || 0,
      advance_balance: st.advance_balance || 0,
      results_summary: resultsSummary,
      attendance_stats: attendanceStats
    };
  });

  // 2. Gather Published News
  let newsPayload = [];
  try {
    newsPayload = db.prepare(`
      SELECT title, category, body
      FROM portal_news
      WHERE is_published = 1
      ORDER BY id DESC LIMIT 10
    `).all();
  } catch (_) {}

  // 3. Gather Published Policies
  let policiesPayload = [];
  try {
    policiesPayload = db.prepare(`
      SELECT title, body, order_num
      FROM portal_policies
      WHERE is_published = 1
      ORDER BY order_num ASC, id ASC
    `).all();
  } catch (_) {}

  // 4. Gather Fee Settings (FinancialHub settings) + Extensible school_policies
  let feeSettingsPayload = null;
  try {
    const fsRow = db.prepare("SELECT value FROM app_settings WHERE key = 'fee_settings'").get();
    if (fsRow?.value) {
      feeSettingsPayload = JSON.parse(fsRow.value);
    }
  } catch (_) {}
  try {
    const spRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_policies'").get();
    if (spRow?.value) {
      const parsedPolicies = JSON.parse(spRow.value);
      feeSettingsPayload = {
        ...(feeSettingsPayload || {}),
        policies: parsedPolicies,
        ...(parsedPolicies?.fees?.allow_manual_receipts !== undefined
          ? { allow_manual_receipts: Boolean(parsedPolicies.fees.allow_manual_receipts) }
          : {}),
      };
    }
  } catch (_) {}

  // 4b. Gather Active Fee Extras (Optional Fees & Materials)
  let extrasPayload = [];
  try {
    extrasPayload = db.prepare(`
      SELECT id, class_name, item_name, amount, term
      FROM fee_extras
      WHERE is_active = 1
      ORDER BY id ASC
    `).all();
  } catch (_) {}

  // 5. Gather Active Paystack Verified Subaccount Code
  let subaccountCode = null;
  try {
    if (feeSettingsPayload?.active_bank_account_id) {
      const acc = db.prepare("SELECT subaccount_code FROM bank_accounts WHERE id = ? AND paystack_verified = 1").get(feeSettingsPayload.active_bank_account_id);
      if (acc?.subaccount_code) subaccountCode = acc.subaccount_code;
    }
    if (!subaccountCode) {
      const acc = db.prepare("SELECT subaccount_code FROM bank_accounts WHERE is_active = 1 AND paystack_verified = 1 AND subaccount_code IS NOT NULL LIMIT 1").get();
      if (acc?.subaccount_code) subaccountCode = acc.subaccount_code;
    }
  } catch (_) {}

  // 6. Gather School Portal Slug and Name
  let portalSlug = null;
  let schoolName = null;
  try {
    const slugSetting = db.prepare("SELECT value FROM app_settings WHERE key = 'portal_slug'").get();
    if (slugSetting?.value && slugSetting.value.trim() && slugSetting.value.trim() !== 'sch') {
      portalSlug = slugSetting.value.trim().toLowerCase();
    }
  } catch (_) {}
  try {
    const identRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_identity'").get();
    if (identRow?.value) {
      const parsed = JSON.parse(identRow.value);
      if (!portalSlug && parsed.portalSlug) portalSlug = parsed.portalSlug;
      if (parsed.name) schoolName = parsed.name;
    }
  } catch (_) {}

  if (!portalSlug) {
    try {
      const { app } = require('electron');
      const fs = require('fs');
      const path = require('path');
      const idPath = path.join(app.getPath('userData'), 'identity.json');
      if (fs.existsSync(idPath)) {
        const parsed = JSON.parse(fs.readFileSync(idPath, 'utf8'));
        if (parsed.portalSlug) portalSlug = parsed.portalSlug;
        if (parsed.name && !schoolName) schoolName = parsed.name;
      }
    } catch (_) {}
  }

  if (!schoolName) {
    try {
      const nameRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_name'").get();
      if (nameRow?.value) schoolName = nameRow.value;
    } catch (_) {}
  }

  // 6b. Gather School Address, Phone, and Logo
  let schoolAddress = null;
  let schoolPhone = null;
  let schoolLogo = null;
  try {
    const identRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_identity'").get();
    if (identRow?.value) {
      const parsed = JSON.parse(identRow.value);
      if (parsed.address) schoolAddress = parsed.address;
      if (parsed.phone) schoolPhone = parsed.phone;
      if (parsed.logoBase64) schoolLogo = parsed.logoBase64;
    }
  } catch (_) {}

  if (!schoolAddress || !schoolPhone || !schoolLogo) {
    try {
      const { app } = require('electron');
      const fs = require('fs');
      const path = require('path');
      const idPath = path.join(app.getPath('userData'), 'identity.json');
      if (fs.existsSync(idPath)) {
        const parsed = JSON.parse(fs.readFileSync(idPath, 'utf8'));
        if (parsed.address && !schoolAddress) schoolAddress = parsed.address;
        if (parsed.phone && !schoolPhone) schoolPhone = parsed.phone;
        if (parsed.logoBase64 && !schoolLogo) schoolLogo = parsed.logoBase64;
      }
    } catch (_) {}
  }

  if (!schoolAddress) {
    try {
      const addrRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_address'").get();
      if (addrRow?.value) schoolAddress = addrRow.value;
    } catch (_) {}
  }

  if (!schoolPhone) {
    try {
      const phoneRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_phone'").get();
      if (phoneRow?.value) schoolPhone = phoneRow.value;
    } catch (_) {}
  }

  if (!schoolLogo) {
    try {
      const logoRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_logo_b64'").get();
      if (logoRow?.value) schoolLogo = logoRow.value;
    } catch (_) {}
  }

  // Delta/hash student push: send only changed students on 2-min ticks; force full reconciliation every 24h.
  const FULL_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
  let prevHashes = {};
  let lastFullPushMs = 0;
  try {
    const hashRow = db.prepare("SELECT value FROM app_settings WHERE key = 'sync_student_hashes'").get();
    if (hashRow?.value) prevHashes = JSON.parse(hashRow.value) || {};
  } catch (_) {}
  try {
    const fullRow = db.prepare("SELECT value FROM app_settings WHERE key = 'sync_last_full_students_push'").get();
    if (fullRow?.value) lastFullPushMs = Date.parse(fullRow.value) || 0;
  } catch (_) {}

  const forceFullStudents =
    !lastFullPushMs ||
    Date.now() - lastFullPushMs >= FULL_SYNC_INTERVAL_MS ||
    Object.keys(prevHashes).length === 0;

  const nextHashes = {};
  const changedStudentsPayload = [];
  const activeStudentIds = [];
  let maxGlobalAttendanceDays = 0;

  for (const st of studentPayload) {
    activeStudentIds.push(st.id);
    const gt = Number(st?.attendance_stats?.global_total || st?.attendance_stats?.total || 0);
    if (gt > maxGlobalAttendanceDays && gt <= 250) maxGlobalAttendanceDays = gt;

    const hash = crypto
      .createHash("sha1")
      .update(JSON.stringify(st))
      .digest("hex");
    nextHashes[st.id] = hash;
    if (forceFullStudents || prevHashes[st.id] !== hash) {
      changedStudentsPayload.push(st);
    }
  }

  const syncToken = getSyncToken(db);
  const url = `${getApiBase()}/api/sync/push`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-nexus-sync-token": syncToken
    },
    body: JSON.stringify({
      school_id: schoolId,
      delta: {
        students: changedStudentsPayload,
        students_is_delta: !forceFullStudents,
        active_student_ids: activeStudentIds,
        ...(maxGlobalAttendanceDays > 0 ? { global_attendance_days: maxGlobalAttendanceDays } : {}),
        news: newsPayload,
        policies: policiesPayload,
        fee_settings: feeSettingsPayload,
        extras: extrasPayload,
        paystack_subaccount_code: subaccountCode,
        portal_slug: portalSlug,
        school_name: schoolName,
        school_address: schoolAddress,
        school_phone: schoolPhone,
        school_logo: schoolLogo,
        active_academic_session: termConfig.academic_session,
        active_term: termConfig.term,
        period_updated_at: termConfig.period_updated_at || new Date().toISOString(),
        period_version: termConfig.period_version,
        calendarUpdatedAt: termConfig.period_updated_at || new Date().toISOString()
      }
    })
  });

  const json = await response.json();
  if (!response.ok || !json.ok) {
    throw new Error(json.error || `Sync push failed with HTTP ${response.status}`);
  }

  // Persist student hashes only after server acknowledges HTTP 200 ok
  try {
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('sync_student_hashes', ?)").run(
      JSON.stringify(nextHashes)
    );
    if (forceFullStudents) {
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('sync_last_full_students_push', ?)").run(
        new Date().toISOString()
      );
    }
  } catch (_) {}

  if (json.slug_warning) {
    console.warn(`[Sync Worker] ${json.slug_warning}`);
    try {
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('portal_slug_clash_warning', ?)").run(json.slug_warning);
    } catch (_) {}
  } else {
    try {
      db.prepare("DELETE FROM app_settings WHERE key = 'portal_slug_clash_warning'").run();
    } catch (_) {}
  }

  persistSyncedFeatureFlags(db, json.features, "push");

  // Best-effort sync of term-scoped adjustments & Paystack/manual split directly to school-website
  try {
    const websiteRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_website_url'").get();
    const explicitWebsiteUrl = (websiteRow?.value || process.env.SCHOOL_WEBSITE_URL || "").trim().replace(/\/+$/, "");
    if (explicitWebsiteUrl) {
      let webSyncToken = "";
      try {
        const tokRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_website_sync_token'").get();
        if (tokRow?.value) webSyncToken = tokRow.value.trim();
      } catch (_) {}
      if (!webSyncToken) {
        webSyncToken = process.env.SCHOOL_WEBSITE_SYNC_TOKEN || syncToken;
      }

      const adjustmentsByStudent = {};
      const onlineByStudent = {};
      let totalAdjustments = 0;
      let onlinePaidTotal = 0;
      for (const p of studentPayload) {
        if (p.total_adjustments > 0) {
          adjustmentsByStudent[p.id] = p.total_adjustments;
          totalAdjustments += p.total_adjustments;
        }
        if (p.online_settled > 0) {
          onlineByStudent[p.id] = p.online_settled;
          onlinePaidTotal += p.online_settled;
        }
      }

      let bucketBreakdown = null;
      let feeStructureWeightsByClass = null;
      try {
        if (typeof database.computeFeeBucketBreakdown === 'function') {
          bucketBreakdown = database.computeFeeBucketBreakdown(db, {
            academic_session: termConfig.academic_session,
            term: termConfig.term,
          });
        }
        if (typeof database.getFeeStructureWeightsByClass === 'function') {
          feeStructureWeightsByClass = database.getFeeStructureWeightsByClass(db, termConfig.term);
        }
      } catch (_) {}

      await fetch(`${explicitWebsiteUrl}/api/sync/financials`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-sync-token": webSyncToken,
          "x-nexus-sync-token": webSyncToken,
        },
        body: JSON.stringify({
          schoolCloudId: schoolId,
          ...(portalSlug ? { slug: portalSlug, portal_slug: portalSlug } : {}),
          academicSession: termConfig.academic_session,
          term: termConfig.term,
          termName: termConfig.term,
          calendarUpdatedAt: termConfig.period_updated_at || new Date().toISOString(),
          periodVersion: termConfig.period_version,
          totalAdjustments,
          onlinePaidTotal,
          manualPaidTotal,
          adjustmentsByStudent,
          onlineByStudent,
          ...(bucketBreakdown ? { bucketBreakdown } : {}),
          ...(feeStructureWeightsByClass ? { feeStructureWeightsByClass } : {}),
        }),
      }).catch(() => {});
    }
  } catch (_) {}

  return { ok: true, count: studentPayload.length, synced_at: json.synced_at };
}

/**
 * 2. Inbound Pull: Retrieves settled cloud events (Paystack settlements)
 * and reconciles local SQLite tables
 */
function persistSyncedFeatureFlags(db, features, sourceLabel) {
  if (!features) return;
  try {
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('feature_results_dispatch', ?)").run(features.results_dispatch_active ? '1' : '0');
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('feature_pulse_free_quota', ?)").run(String(Number(features.pulse_free_quota || 0)));
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('feature_pulse_free_session', ?)").run(features.pulse_free_session || '');
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('feature_pulse_free_term', ?)").run(features.pulse_free_term || '');
    if (mainWindowRef && !mainWindowRef.isDestroyed()) {
      mainWindowRef.webContents.send('feature-flags-updated', features);
    }
  } catch (fErr) {
    console.warn(`[Sync Worker] Failed to persist feature flags on ${sourceLabel}:`, fErr.message);
  }
}

async function pullPendingSyncEvents() {
  const db = database.getDb();
  const schoolId = getSchoolId(db);
  if (!schoolId) return { ok: false, reason: "no_school_id" };

  const syncToken = getSyncToken(db);
  const url = `${getApiBase()}/api/sync/pull?school_id=${encodeURIComponent(schoolId)}`;
  const response = await fetch(url, {
    headers: {
      "x-nexus-sync-token": syncToken
    }
  });
  const json = await response.json();

  if (!response.ok || !json.ok) {
    throw new Error(json.error || `Sync pull failed with HTTP ${response.status}`);
  }

  if (json.portal_slug) {
    persistCanonicalPortalSlug(db, json.portal_slug);
  }
  persistSyncedFeatureFlags(db, json.features, "pull");

  const events = json.events || [];
  const ackIds = [];

  for (const ev of events) {
    if (ev.event_type === "PAYMENT_SETTLED") {
      const {
        paystack_ref,
        amount,
        receipt_url,
        settled_at,
        student_ids,
        parent_phone,
        payment_type
      } = ev.payload || {};

      try {
        if (paystack_ref) {
          // 1. Auto-provision fee_payment_sessions row if payment originated on the cloud
          const rawStudentIds = Array.isArray(student_ids)
            ? student_ids.join(",")
            : (typeof student_ids === "string" ? student_ids : "");
          const totalAmount = Number(amount || 0);

          const existing = db.prepare(
            "SELECT id, status, total_amount FROM fee_payment_sessions WHERE paystack_ref = ?"
          ).get(paystack_ref);

          if (!existing) {
            db.prepare(`
              INSERT INTO fee_payment_sessions (
                parent_phone, student_ids, total_amount, payment_type, paystack_ref, status, receipt_url, created_at
              ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
            `).run(
              parent_phone || "",
              rawStudentIds,
              totalAmount,
              payment_type || "full",
              paystack_ref,
              receipt_url || null,
              settled_at || new Date().toISOString()
            );
            console.log(`[Sync Worker] Auto-provisioned pending fee session for cloud payment: ${paystack_ref}`);
          } else if (
            existing.status === "pending" &&
            totalAmount > 0 &&
            Math.abs(Number(existing.total_amount || 0) - totalAmount) > 0.01
          ) {
            db.prepare(
              "UPDATE fee_payment_sessions SET total_amount = ? WHERE id = ? AND status = 'pending'"
            ).run(totalAmount, existing.id);
            console.log(`[Sync Worker] Aligned pending session ${paystack_ref} total_amount to cloud net credit: ₦${totalAmount}`);
          }
        }

        if (_onPaymentSettled) {
          // Full path: processSuccessfulPayment() writes fee_transactions,
          // student_fees, marks session 'settled', and sends the WhatsApp receipt.
          // It MUST run while the local session is still 'pending' — if the
          // UPDATE ran first the guard inside processSuccessfulPayment would
          // return early and nothing would be written.
          await _onPaymentSettled(paystack_ref, Math.round((amount || 0) * 100), null, ev.payload?.allocations);

          // Store the Cloudinary receipt URL if the cloud webhook generated one
          if (receipt_url) {
            try {
              db.prepare(
                `UPDATE fee_payment_sessions SET receipt_url = ? WHERE paystack_ref = ?`
              ).run(receipt_url, paystack_ref);
            } catch (_) {}
          }
        } else {
          // Fallback (no callback — test context or pre-registration race):
          // status flag only.  The 'AND status = 'pending'' guard is critical —
          // without it a duplicate pull would overwrite an already-settled session.
          db.prepare(`
            UPDATE fee_payment_sessions
            SET status = 'settled', settled_at = ?
            WHERE paystack_ref = ? AND status = 'pending'
          `).run(settled_at || new Date().toISOString(), paystack_ref);
        }
        console.log(`[Sync Worker] Reconciled settled payment session: ${paystack_ref}`);
      } catch (err) {
        console.warn(`[Sync Worker] Failed to reconcile payment ${paystack_ref}:`, err.message);
      }
    } else if (ev.event_type === "ADVANCE_CREDITED") {
      // Parent paid advance credit via WhatsApp bot (advance_direct or custom_with_advance overpayment)
      const {
        source_ref,
        student_ids,
        advance_naira,
        settled_at,
        note
      } = ev.payload || {};

      try {
        // Ensure student_fee_advances table exists
        try {
          db.exec(`
            CREATE TABLE IF NOT EXISTS student_fee_advances (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              student_id TEXT NOT NULL,
              amount REAL NOT NULL DEFAULT 0,
              source_ref TEXT,
              source TEXT DEFAULT 'manual',
              note TEXT,
              created_at TEXT DEFAULT (datetime('now')),
              term_id INTEGER
            )
          `);
        } catch (_) {}

        const rawIds = Array.isArray(student_ids)
          ? student_ids
          : (typeof student_ids === "string" ? student_ids.split(",").map(s => s.trim()).filter(Boolean) : []);

        const totalAdvNaira = Number(advance_naira || 0);
        if (rawIds.length > 0 && totalAdvNaira > 0) {
          // Split advance equally across students
          const perStudent = Math.round((totalAdvNaira / rawIds.length) * 100) / 100;
          const advRef = `ADV-${source_ref || Date.now()}`;
          const createdAt = settled_at || new Date().toISOString();
          const advNote = note || "WhatsApp Bot Advance Credit";

          for (const sid of rawIds) {
            // Look up local student by cloud ID or exact id match
            const localStudent = db.prepare(
              "SELECT id FROM students WHERE id = ? OR cloud_id = ?"
            ).get(sid, sid);
            const localId = localStudent ? localStudent.id : sid;

            // Idempotency: skip if same source_ref already recorded for this student
            const existing = db.prepare(
              "SELECT id FROM student_fee_advances WHERE source_ref = ? AND student_id = ?"
            ).get(advRef, localId);
            if (!existing) {
              db.prepare(
                `INSERT INTO student_fee_advances (student_id, amount, source_ref, source, note, created_at)
                 VALUES (?, ?, ?, ?, ?, ?)`
              ).run(localId, perStudent, advRef, "whatsapp_bot", advNote, createdAt);
              console.log(`[Sync Worker] 💳 Recorded advance credit: ${perStudent} for student ${localId} (ref: ${advRef})`);
            }
          }
        }
      } catch (err) {
        console.warn(`[Sync Worker] Failed to record ADVANCE_CREDITED event:`, err.message);
      }
    } else if (ev.event_type === "STUDENT_UPDATED") {
      const {
        student_id,
        parent_phone,
        parent_phone_2,
        parent_name,
        parent_email,
        address
      } = ev.payload || {};

      try {
        if (student_id) {
          try { db.exec(`ALTER TABLE students ADD COLUMN parent_phone_2 TEXT DEFAULT NULL`); } catch (_) {}
          try { db.exec(`ALTER TABLE students ADD COLUMN parent_name TEXT DEFAULT NULL`); } catch (_) {}
          try { db.exec(`ALTER TABLE students ADD COLUMN parent_email TEXT DEFAULT NULL`); } catch (_) {}
          try { db.exec(`ALTER TABLE students ADD COLUMN address TEXT DEFAULT NULL`); } catch (_) {}

          const updates = [];
          const params = [];

          if (parent_phone !== undefined) {
            updates.push("parent_phone = ?");
            params.push(parent_phone);
          }
          if (parent_phone_2 !== undefined) {
            updates.push("parent_phone_2 = ?");
            params.push(parent_phone_2);
          }
          if (parent_name !== undefined) {
            updates.push("parent_name = ?");
            params.push(parent_name);
          }
          if (parent_email !== undefined) {
            updates.push("parent_email = ?");
            params.push(parent_email);
          }
          if (address !== undefined) {
            updates.push("address = ?");
            params.push(address);
          }

          if (updates.length > 0) {
            params.push(student_id);
            db.prepare(`
              UPDATE students
              SET ${updates.join(", ")}
              WHERE id = ?
            `).run(...params);
            console.log(`[Sync Worker] Reconciled updated student profile for ${student_id}`);
          }
        }
      } catch (err) {
        console.warn(`[Sync Worker] Failed to update student ${student_id}:`, err.message);
      }
    }
    ackIds.push(ev.id);
  }

  // Acknowledge processed events
  if (ackIds.length > 0) {
    await fetch(`${getApiBase()}/api/sync/ack`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-nexus-sync-token": syncToken
      },
      body: JSON.stringify({ school_id: schoolId, ack_ids: ackIds })
    });
  }

  return { ok: true, processed: ackIds.length };
}

/**
 * 2b. Inbound Online Admissions Pull: Ingests newly accepted candidate bio-data,
 * enrolled subjects, and acceptance fee payments directly from the school web portal.
 */
async function pullOnlineAdmissions() {
  const db = database.getDb();
  const schoolId = getSchoolId(db);
  if (!schoolId) return { ok: false, reason: "no_school_id" };

  const websiteUrl = getSchoolWebsiteUrl(db);
  if (!websiteUrl) {
    return { ok: true, skipped: true, reason: "no_school_website_url" };
  }

  // Read sync token
  let syncToken = "";
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key = 'school_website_sync_token'").get();
    if (row && row.value) syncToken = row.value.trim();
  } catch (_) {}

  if (!syncToken) {
    syncToken = process.env.SCHOOL_WEBSITE_SYNC_TOKEN || getSyncToken(db);
  }

  const pollUrl = `${websiteUrl}/api/sync/enrollments?school_cloud_id=${encodeURIComponent(schoolId)}&status=accepted`;

  let response;
  try {
    response = await fetch(pollUrl, {
      headers: {
        "x-sync-token": syncToken,
      },
    });
  } catch (netErr) {
    console.warn("[Sync Worker] Failed to connect to school website:", netErr.message);
    return { ok: false, error: netErr.message };
  }

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    console.warn(`[Sync Worker] School website sync poll returned HTTP ${response.status}: ${errText}`);
    return { ok: false, error: `HTTP ${response.status}` };
  }

  const json = await response.json().catch(() => ({}));
  if (!json.ok || !Array.isArray(json.data)) {
    return { ok: false, error: json.error || "invalid_response_format" };
  }

  const candidates = json.data;
  if (candidates.length === 0) {
    return { ok: true, ingested: 0 };
  }

  // Belt-and-suspenders column check
  try { db.exec("ALTER TABLE students ADD COLUMN parent_phone_2 TEXT DEFAULT NULL"); } catch (_) {}

  const ackIds = [];

  const termConfig = db.prepare("SELECT academic_session, term FROM school_term_config WHERE id = 1").get() || {
    academic_session: "2026/2027",
    term: "First Term",
  };

  for (const cand of candidates) {
    try {
      // Offline-first photo ingestion: Convert remote HTTP/Cloudinary URLs into base64 data URIs
      // so student photos render offline and never depend on external network connectivity
      const photoDataUri = await downloadPhotoAsDataUri(cand.photoUrl, { label: 'SyncWorker:Photo' });

      db.transaction(() => {
        // Resolve student ID
        let existing = null;
        if (cand.admissionNo) {
          existing = db.prepare("SELECT id, gender, class_name, class_arm FROM students WHERE admission_no = ? LIMIT 1").get(cand.admissionNo);
        }
        if (!existing && cand.studentName && cand.parentPhone) {
          existing = db.prepare("SELECT id, gender, class_name, class_arm FROM students WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND parent_phone = ? LIMIT 1").get(cand.studentName, cand.parentPhone);
        }
        if (!existing && cand.studentName && cand.parentPhone) {
          const targetDigits = getMatchableDigits(cand.parentPhone);
          if (targetDigits && targetDigits.length >= 7) {
            const nameMatches = db.prepare("SELECT id, gender, class_name, class_arm, parent_phone, parent_phone_2 FROM students WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))").all(cand.studentName);
            existing = nameMatches.find((row) =>
              getMatchableDigits(row.parent_phone) === targetDigits ||
              getMatchableDigits(row.parent_phone_2) === targetDigits
            ) || null;
          }
        }

        const studentId = existing
          ? existing.id
          : (cand.id || `STU-${Date.now().toString(36).toUpperCase()}`);

        // Decompose incoming class and arm if arm is missing or combined
        let incomingClassName = (cand.className || cand.classApplied || "").trim();
        let incomingClassArm = (cand.classArm || "").trim();

        if (!incomingClassArm && incomingClassName) {
          const match = incomingClassName.match(/^((?:(?:JSS|SSS|SS|JS|Basic|Grade|Primary|Nursery|KG|Kindergarten)\s*\d+)|Creche|Beginners)\s*[- ]\s*(.+)$/i);
          if (match) {
            incomingClassName = match[1].trim();
            incomingClassArm = match[2].trim();
          }
        }

        if (!incomingClassArm && cand.classApplied && cand.classApplied !== incomingClassName) {
          const match = cand.classApplied.match(/^((?:(?:JSS|SSS|SS|JS|Basic|Grade|Primary|Nursery|KG|Kindergarten)\s*\d+)|Creche|Beginners)\s*[- ]\s*(.+)$/i);
          if (match) {
            incomingClassArm = match[2].trim();
          }
        }

        if (existing && (!incomingClassName || incomingClassName === 'Enrolled')) {
          incomingClassName = existing.class_name || incomingClassName;
        }
        if (existing && !incomingClassArm && existing.class_arm) {
          incomingClassArm = existing.class_arm;
        }

        let incomingGender = (cand.gender || "").trim();
        if (incomingGender) {
          const upperG = incomingGender.toUpperCase();
          incomingGender = upperG.startsWith("F") ? "Female" : upperG.startsWith("M") ? "Male" : "";
        }

        // Insert or update student
        db.prepare(`
          INSERT INTO students (
            id, name, class_name, class_arm, reg_no, admission_no, gender, dob, photo,
            parent_email, parent_phone, parent_phone_2, parent_name, fee_status, enrollment_status
          ) VALUES (
            @id, @name, @class_name, @class_arm, @reg_no, @admission_no, @gender, @dob, @photo,
            @parent_email, @parent_phone, @parent_phone_2, @parent_name, @fee_status, @enrollment_status
          )
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            class_name = excluded.class_name,
            class_arm = CASE WHEN excluded.class_arm != '' THEN excluded.class_arm ELSE students.class_arm END,
            admission_no = COALESCE(NULLIF(excluded.admission_no, ''), students.admission_no),
            gender = CASE WHEN excluded.gender != '' THEN excluded.gender ELSE students.gender END,
            dob = COALESCE(NULLIF(excluded.dob, ''), students.dob),
            photo = COALESCE(excluded.photo, students.photo),
            parent_email = COALESCE(NULLIF(excluded.parent_email, ''), students.parent_email),
            parent_phone = COALESCE(NULLIF(students.parent_phone, ''), excluded.parent_phone),
            parent_phone_2 = COALESCE(excluded.parent_phone_2, students.parent_phone_2),
            parent_name = COALESCE(NULLIF(NULLIF(excluded.parent_name, 'Parent / Guardian'), ''), students.parent_name),
            enrollment_status = 'active'
        `).run({
          id: studentId,
          name: cand.studentName,
          class_name: incomingClassName,
          class_arm: incomingClassArm,
          reg_no: cand.admissionNo || "",
          admission_no: cand.admissionNo || "",
          gender: incomingGender || existing?.gender || "",
          dob: cand.dob || "",
          photo: photoDataUri,
          parent_email: cand.parentEmail || "",
          parent_phone: cand.parentPhone || "",
          parent_phone_2: cand.parentPhone2 || null,
          parent_name: (cand.parentName && cand.parentName !== 'Parent / Guardian') ? cand.parentName : null,
          fee_status: cand.totalPaidKobo > 0 ? "cleared" : "owing",
          enrollment_status: "active",
        });

        // Ensure newly observed class arm is registered in class_arms
        // Guard: only register arms for classes that exist in this tenant's local DB
        if (incomingClassName && incomingClassArm) {
          const isLocalClass = db.prepare('SELECT 1 FROM class_configs WHERE hierarchy_class = ? LIMIT 1').get(incomingClassName);
          if (isLocalClass) {
            try {
              db.prepare(`
                INSERT OR IGNORE INTO class_arms (hierarchy_class, arm)
                VALUES (?, ?)
              `).run(incomingClassName, incomingClassArm);
            } catch (_) {}
          } else {
            console.warn(`[Sync Worker] Skipping class_arm registration for foreign class: ${incomingClassName}`);
          }
        }

        // Insert enrolled subjects & cache into custom_subjects
        if (Array.isArray(cand.selectedSubjects) && cand.selectedSubjects.length > 0) {
          try {
            db.exec(`
              CREATE TABLE IF NOT EXISTS custom_subjects (
                name TEXT PRIMARY KEY COLLATE NOCASE,
                created_at TEXT DEFAULT (datetime('now'))
              )
            `);
          } catch (_) {}
          const insertSubj = db.prepare("INSERT OR IGNORE INTO student_subjects (student_id, subject) VALUES (?, ?)");
          const insertCustom = db.prepare("INSERT INTO custom_subjects (name) VALUES (?) ON CONFLICT(name) DO NOTHING");
          for (const subj of cand.selectedSubjects) {
            if (typeof subj === "string" && subj.trim().length > 0) {
              const cleanSubj = subj.trim();
              insertSubj.run(studentId, cleanSubj);
              try {
                insertCustom.run(cleanSubj);
              } catch (_) {}
            }
          }
        }

        // Record acceptance fee payments
        if (Array.isArray(cand.feePayments) && cand.feePayments.length > 0) {
          for (const payment of cand.feePayments) {
            const amountNaira = (payment.amountKobo || 0) / 100;
            if (amountNaira > 0 && payment.paystackRef) {
              const txExists = db.prepare("SELECT 1 FROM fee_transactions WHERE reference_number = ? LIMIT 1").get(payment.paystackRef);
              if (!txExists) {
                db.prepare(`
                  INSERT INTO fee_transactions (
                    student_id, academic_session, term, amount, payment_method, reference_number, note, recorded_by, created_at
                  ) VALUES (?, ?, ?, ?, 'transfer', ?, ?, 'Online Admission Portal', ?)
                `).run(
                  studentId,
                  termConfig.academic_session,
                  termConfig.term,
                  amountNaira,
                  payment.paystackRef,
                  `Acceptance: ${payment.itemName || 'Admission Fee'} (${payment.receiptNumber || ''})`,
                  payment.paidAt || new Date().toISOString()
                );
              }
            }
          }
        }

        // Calculate and initialize student_fees only for newly enrolled online candidates or incoming fee payments
        // (Avoid creating/modifying fee rows during parent profile/photo updates on existing desktop students.)
        const hasNewPayments = Array.isArray(cand.feePayments) && cand.feePayments.length > 0;
        if (!existing || hasNewPayments) {
          const classCandidates = [
            cand.classApplied,
            `${cand.className || ''} ${cand.classArm || ''}`.trim(),
            `${cand.className || ''}-${cand.classArm || ''}`.trim(),
            cand.className,
          ].filter(Boolean);

          let classTotalBilled = 0;
          const feeQuery = db.prepare(`
            SELECT COALESCE(SUM(amount), 0) AS total FROM fee_structures
            WHERE (UPPER(REPLACE(class_name, ' ', '')) = UPPER(REPLACE(?, ' ', '')))
              AND (LOWER(TRIM(term)) IN ('all terms', 'all term') OR term = ?)
          `);

          for (const cls of classCandidates) {
            const row = feeQuery.get(cls, termConfig.term);
            if (row && row.total > 0) {
              classTotalBilled = row.total;
              break;
            }
            if (cls.includes('-')) {
              const baseCls = cls.split('-')[0].trim();
              const baseRow = feeQuery.get(baseCls, termConfig.term);
              if (baseRow && baseRow.total > 0) {
                classTotalBilled = baseRow.total;
                break;
              }
            }
          }

          const existingFeeRow = db.prepare(`
            SELECT COALESCE(total_billed, 0) AS total_billed FROM student_fees
            WHERE student_id = ? AND academic_session = ? AND term = ?
          `).get(studentId, termConfig.academic_session, termConfig.term);

          const finalTotalBilled = (existingFeeRow && existingFeeRow.total_billed > 0)
            ? existingFeeRow.total_billed
            : classTotalBilled;

          const totalPaidRow = db.prepare(`
            SELECT COALESCE(SUM(amount), 0) AS total_paid FROM fee_transactions
            WHERE student_id = ? AND academic_session = ? AND term = ?
          `).get(studentId, termConfig.academic_session, termConfig.term);
          const paidAmt = totalPaidRow?.total_paid || 0;

          let feeStatus = "unpaid";
          if (finalTotalBilled > 0 && paidAmt >= finalTotalBilled) {
            feeStatus = "cleared";
          } else if (paidAmt > 0) {
            feeStatus = "partial";
          }

          db.prepare(`
            INSERT INTO student_fees (student_id, academic_session, term, total_billed, total_paid, status, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
            ON CONFLICT(student_id, academic_session, term) DO UPDATE SET
              total_billed = CASE WHEN student_fees.total_billed > 0 THEN student_fees.total_billed ELSE excluded.total_billed END,
              total_paid   = excluded.total_paid,
              status       = excluded.status,
              updated_at   = datetime('now')
          `).run(studentId, termConfig.academic_session, termConfig.term, finalTotalBilled, paidAmt, feeStatus);
        }

        ackIds.push(cand.id);
      })();
      console.log(`[Sync Worker] Ingested online candidate: ${cand.studentName} (${cand.admissionNo || cand.id})`);
    } catch (candErr) {
      console.warn(`[Sync Worker] Failed to ingest candidate ${cand.id}:`, candErr.message);
    }
  }

  // Acknowledge successfully ingested enrollments
  if (ackIds.length > 0) {
    try {
      await fetch(`${websiteUrl}/api/sync/enrollments`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "x-sync-token": syncToken,
        },
        body: JSON.stringify({ enrollmentIds: ackIds }),
      });
      console.log(`[Sync Worker] Acknowledged ${ackIds.length} ingested candidates to web portal.`);
    } catch (ackErr) {
      console.warn("[Sync Worker] Failed to send ACK to school website:", ackErr.message);
    }
  }

  return { ok: true, ingested: ackIds.length };
}

function parseUtcMs(val) {
  if (!val || typeof val !== 'string') return NaN;
  const trimmed = val.trim();
  if (!trimmed) return NaN;
  const isoLike = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)
    ? trimmed.replace(' ', 'T') + 'Z'
    : trimmed;
  const ms = new Date(isoLike).getTime();
  return Number.isNaN(ms) ? NaN : ms;
}

function getMaxDeptUpdatedAtIso(deptRows) {
  if (!Array.isArray(deptRows) || deptRows.length === 0) return null;
  let maxMs = NaN;
  for (const d of deptRows) {
    const ms = parseUtcMs(d?.updated_at || d?.updatedAt);
    if (!Number.isNaN(ms) && (Number.isNaN(maxMs) || ms > maxMs)) {
      maxMs = ms;
    }
  }
  return Number.isNaN(maxMs) ? null : new Date(maxMs).toISOString();
}

function getMaxRecordUpdatedAtIso(rows, fallbackIso = null) {
  let maxMs = parseUtcMs(fallbackIso);
  if (Array.isArray(rows)) {
    for (const row of rows) {
      const ms = parseUtcMs(row?.updated_at || row?.updatedAt || row?.created_at || row?.createdAt);
      if (!Number.isNaN(ms) && (Number.isNaN(maxMs) || ms > maxMs)) {
        maxMs = ms;
      }
    }
  }
  return Number.isNaN(maxMs) ? null : new Date(maxMs).toISOString();
}

function matchesTombstoneClassFilter(className, classArm, classNames, classPrefixes) {
  const names = Array.isArray(classNames)
    ? classNames.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean)
    : [];
  const prefixes = Array.isArray(classPrefixes)
    ? classPrefixes.map((p) => String(p || '').trim().toLowerCase()).filter(Boolean)
    : [];

  if (names.length === 0 && prefixes.length === 0) return true;

  const base = String(className || '').trim().toLowerCase();
  const arm = String(classArm || '').trim().toLowerCase();
  const composite = arm && !base.includes(arm) ? `${base} ${arm}`.trim() : base;
  if (!base) return false;

  for (const name of names) {
    if (name === '*' || base === name || composite === name || composite.startsWith(`${name} `)) {
      return true;
    }
  }
  for (const prefix of prefixes) {
    if (prefix === '*' || base === prefix || base.startsWith(`${prefix} `) || composite.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function isRecordAtOrBeforeTombstone(recordTs, deletedAtMs) {
  if (Number.isNaN(deletedAtMs)) return false;
  if (!recordTs) return true;
  const localMs = parseUtcMs(recordTs);
  if (Number.isNaN(localMs)) return true;
  return localMs <= deletedAtMs;
}

/**
 * 2c. Outbound Push Classes to Website: Pushes authoritative class hierarchy and arms
 * to the connected school website so public applicants choose from exact school classes.
 */
async function pushClassesToWebsite() {
  const db = database.getDb();
  const schoolId = getSchoolId(db);
  if (!schoolId) return { ok: false, reason: "no_school_id" };

  const websiteUrl = getSchoolWebsiteUrl(db);
  if (!websiteUrl) {
    return { ok: true, skipped: true, reason: "no_school_website_url" };
  }

  let syncToken = "";
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key = 'school_website_sync_token'").get();
    if (row && row.value) syncToken = row.value.trim();
  } catch (_) {}

  if (!syncToken) {
    syncToken = process.env.SCHOOL_WEBSITE_SYNC_TOKEN || getSyncToken(db);
  }

  try {
    const setting = db.prepare("SELECT value FROM system_settings WHERE key = 'class_hierarchy'").get();
    const hierarchy = setting ? JSON.parse(setting.value) : [];
    const configs = db.prepare("SELECT hierarchy_class, max_subjects, pass_mark_override, curriculum_type FROM class_configs").all();
    const arms = db.prepare("SELECT hierarchy_class, arm FROM class_arms ORDER BY arm ASC").all();

    let armConfigsList = [];
    try {
      armConfigsList = db.prepare("SELECT hierarchy_class, arm, curriculum_type, pac_count, pac_labels FROM class_arm_configs").all();
    } catch (_) {}
    const armConfigsMap = {};
    armConfigsList.forEach(ac => {
      if (!armConfigsMap[ac.hierarchy_class]) armConfigsMap[ac.hierarchy_class] = {};
      let labels = [];
      try { labels = ac.pac_labels ? JSON.parse(ac.pac_labels) : []; } catch (_) {}
      armConfigsMap[ac.hierarchy_class][ac.arm] = {
        type: ac.curriculum_type || 'STANDARD_NIGERIAN',
        pacCount: ac.pac_count || 12,
        pacLabels: labels,
      };
    });

    const armsMap = {};
    arms.forEach(r => {
      if (!armsMap[r.hierarchy_class]) armsMap[r.hierarchy_class] = [];
      armsMap[r.hierarchy_class].push(r.arm);
    });

    const configsMap = {};
    configs.forEach(c => {
      configsMap[c.hierarchy_class] = c;
    });

    const hierarchyPayload = hierarchy.filter(cls => configsMap[cls]).map(cls => {
      const c = configsMap[cls];
      return {
        hierarchyClass: cls,
        maxSubjects: c.max_subjects || 0,
        passMarkOverride: c.pass_mark_override || null,
        curriculumType: c.curriculum_type || 'STANDARD_NIGERIAN',
        arms: armsMap[cls] || [],
        armConfigs: armConfigsMap[cls] || {},
      };
    });

    const flatList = [];
    hierarchyPayload.forEach(item => {
      if (item.arms && item.arms.length > 0) {
        item.arms.forEach(arm => {
          const fullName = arm.startsWith(`${item.hierarchyClass} `) ? arm : `${item.hierarchyClass} ${arm}`;
          flatList.push(fullName);
        });
      } else {
        flatList.push(item.hierarchyClass);
      }
    });

    if (hierarchyPayload.length === 0 && flatList.length === 0) {
      return { ok: true, skipped: true, reason: "no_classes_configured" };
    }

    let deptMgrs = [];
    let departmentsUpdatedAt = null;
    try {
      deptMgrs = db.prepare("SELECT * FROM department_managers ORDER BY id ASC").all() || [];
      departmentsUpdatedAt = getMaxDeptUpdatedAtIso(deptMgrs);
    } catch (_) {}

    let classesUpdatedAt = null;
    try {
      const clsWmRow = db.prepare("SELECT value FROM app_settings WHERE key = 'last_classes_updated_at'").get();
      classesUpdatedAt = getMaxRecordUpdatedAtIso(configs, clsWmRow?.value || null);
    } catch (_) {}

    let globalGradingConfig = null;
    const activeTermConfig = getCanonicalActivePeriod(db);
    try {
      const tcRow = activeTermConfig.raw || {};
      if (gradingConfigResolver?.resolveSectionResultConfig) {
        const eff = gradingConfigResolver.resolveSectionResultConfig({
          className: '',
          departmentManagers: [],
          termConfig: tcRow,
        });
        globalGradingConfig = {
          scale: eff.scale,
          components: eff.components,
          staffComponents: eff.staffComponents,
          showPosition: eff.showPosition,
          includeAttendanceInGrades: eff.includeAttendanceInGrades,
          attendanceWeight: eff.attendanceWeight,
        };
      }
    } catch (_) {}

    let rosterWatermark = null;
    try {
      const pullWmRow = db.prepare("SELECT value FROM app_settings WHERE key = 'last_cloud_grades_pull_at'").get();
      if (pullWmRow?.value) rosterWatermark = pullWmRow.value;
    } catch (_) {}

    let portalSlug = "";
    try {
      const slugRow = db.prepare("SELECT value FROM app_settings WHERE key = 'portal_slug'").get();
      if (slugRow?.value) portalSlug = slugRow.value;
    } catch (_) {}
    if (!portalSlug) {
      try {
        const sRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_slug'").get();
        if (sRow?.value) portalSlug = sRow.value;
      } catch (_) {}
    }

    const res = await fetch(`${websiteUrl}/api/sync/classes`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-sync-token": syncToken,
        "x-nexus-sync-token": syncToken,
      },
      body: JSON.stringify({
        schoolCloudId: schoolId,
        slug: portalSlug,
        portal_slug: portalSlug,
        hierarchy: hierarchyPayload,
        fullList: flatList,
        ...(classesUpdatedAt ? { classesUpdatedAt } : {}),
        departmentManagers: deptMgrs,
        ...(departmentsUpdatedAt ? { departmentsUpdatedAt } : {}),
        globalGradingConfig,
        defaultAssessmentComponents: globalGradingConfig?.components || undefined,
        academicSession: activeTermConfig.academic_session,
        termName: activeTermConfig.term,
        calendarUpdatedAt: activeTermConfig.period_updated_at || new Date().toISOString(),
        periodVersion: activeTermConfig.period_version,
        source: "desktop_sync",
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      console.warn(`[Sync Worker] Classes push returned HTTP ${res.status}: ${errText}`);
      return { ok: false, error: `HTTP ${res.status}` };
    }

    const data = await res.json().catch(() => ({}));
    console.log(`[Sync Worker] Successfully pushed ${flatList.length} classes to school website.`);
    return { ok: true, count: flatList.length };
  } catch (err) {
    console.warn("[Sync Worker] Failed to push classes to website:", err.message);
    return { ok: false, error: err.message };
  }
}

/**
 * Pushes active teachers, allocations, and enrolled students roster to school-website.
 * Enables the online /staff portal to mirror local staff portal grading and attendance.
 */
async function pushStaffRosterToWebsite(options = {}) {
  const { deletedStudentIds = [], deletedTeacherIds = [], force = false } = options || {};
  const db = database.getDb();
  const schoolId = getSchoolId(db);
  if (!schoolId) return { ok: false, reason: "no_school_id" };

  const websiteUrl = getSchoolWebsiteUrl(db);
  if (!websiteUrl) return { ok: false, reason: "no_school_website_url" };

  let syncToken = "";
  try {
    const row = db
      .prepare("SELECT value FROM app_settings WHERE key = 'school_website_sync_token'")
      .get();
    if (row && row.value) syncToken = row.value.trim();
  } catch (_) {}

  if (!syncToken) {
    syncToken = process.env.SCHOOL_WEBSITE_SYNC_TOKEN || getSyncToken(db);
  }

  try {
    // 1. Gather teachers
    try { db.exec("ALTER TABLE teachers ADD COLUMN updated_at TEXT DEFAULT NULL"); } catch (_) {}
    let teachers = [];
    try {
      teachers = db.prepare(`
        SELECT t.id, t.name, t.email, t.phone, t.password_hash,
               COALESCE(t.is_active, 1) as is_active,
               (SELECT GROUP_CONCAT(f.class_name, ', ') FROM form_teachers f WHERE f.teacher_id = t.id) as form_class,
               COALESCE(t.updated_at, '') as updated_at
        FROM teachers t
      `).all();
    } catch (_) {
      try {
        teachers = db.prepare(`
          SELECT t.id, t.name, t.email, t.phone, t.password_hash, COALESCE(t.is_active, 1) as is_active,
                 (SELECT GROUP_CONCAT(f.class_name, ', ') FROM form_teachers f WHERE f.teacher_id = t.id) as form_class
          FROM teachers t
        `).all();
      } catch (_) {}
    }

    // 2. Gather teacher allocations
    let allocations = [];
    try {
      allocations = db.prepare("SELECT teacher_id, class_name, subject FROM teacher_allocations").all();
    } catch (_) {}

    // 3. Gather active and soft-deactivated students (with updated_at for LWW)
    try { db.exec("ALTER TABLE students ADD COLUMN updated_at TEXT DEFAULT NULL"); } catch (_) {}
    let students = [];
    let deactivatedStudentIds = [];
    try {
      students = db.prepare(`
        SELECT id, name, class_name,
               COALESCE(class_arm, '') as class_arm,
               COALESCE(admission_no, '') as admission_no,
               COALESCE(is_active, 1) as is_active,
               COALESCE(updated_at, '') as updated_at
        FROM students
        WHERE is_active = 1
      `).all();
      deactivatedStudentIds = db.prepare(`
        SELECT id FROM students WHERE COALESCE(is_active, 1) = 0
      `).all().map(r => r.id).filter(Boolean);
    } catch (_) {
      try {
        students = db.prepare(`
          SELECT id, name, class_name,
                 COALESCE(class_arm, '') as class_arm,
                 COALESCE(admission_no, '') as admission_no,
                 COALESCE(is_active, 1) as is_active
          FROM students
          WHERE is_active = 1
        `).all();
      } catch (_) {}
    }

    // 4. Gather custom subjects with grading_scope
    let customSubjects = [];
    try {
      customSubjects = db.prepare("SELECT name, grading_scope FROM custom_subjects").all();
    } catch (_) {}

    // 5. Gather desktop grades (student_records with timestamps for cloud LWW ingestion)
    //    Uses a watermark (last_desktop_grades_push_at) so only new/changed rows travel
    //    upstream. First run (no watermark) sends all rows. Safe: watermark is only
    //    written after a confirmed successful push, so a failed push never advances it.
    let grades = [];
    let gradeWatermark = null;
    try {
      const wmRow = db.prepare("SELECT value FROM app_settings WHERE key = 'last_desktop_grades_push_at'").get();
      gradeWatermark = wmRow ? wmRow.value : null;

      if (gradeWatermark) {
        grades = db.prepare(`
          SELECT student_id, subject, assessment, score, breakdown, teacher_id, academic_session, term, timestamp
          FROM student_records
          WHERE timestamp > ?
          ORDER BY timestamp ASC
          LIMIT 1000
        `).all(gradeWatermark);
      } else {
        // First ever push — send all records (baseline)
        grades = db.prepare(`
          SELECT student_id, subject, assessment, score, breakdown, teacher_id, academic_session, term, timestamp
          FROM student_records
          ORDER BY timestamp ASC
          LIMIT 1000
        `).all();
      }
    } catch (_) {}

    let ilsGrades = [];
    let ilsWatermark = null;
    try {
      const wmRow = db.prepare("SELECT value FROM app_settings WHERE key = 'last_desktop_ils_grades_push_at'").get();
      ilsWatermark = wmRow ? wmRow.value : null;
      ilsGrades = ilsWatermark
        ? db.prepare(`
            SELECT student_id, academic_session, term, subject, pack_number, score, passed, teacher_id, created_at
            FROM ils_records
            WHERE created_at > ?
            ORDER BY created_at ASC
            LIMIT 1000
          `).all(ilsWatermark)
        : db.prepare(`
            SELECT student_id, academic_session, term, subject, pack_number, score, passed, teacher_id, created_at
            FROM ils_records
            ORDER BY created_at ASC
            LIMIT 1000
          `).all();
    } catch (_) {}

    let gradeAuditLogs = [];
    try {
      const auditWmRow = db.prepare("SELECT value FROM app_settings WHERE key = 'last_grade_audit_push_id'").get();
      const lastAuditId = parseInt(auditWmRow?.value || '0', 10) || 0;
      gradeAuditLogs = db.prepare(`
        SELECT id, student_id, student_name, class_name, subject, assessment,
               academic_session, term, previous_score, new_score,
               previous_breakdown, new_breakdown, action,
               actor_teacher_id, actor_name, channel, ip_address, created_at
        FROM grade_audit_logs
        WHERE id > ? AND channel != 'desktop_sync'
        ORDER BY id ASC
        LIMIT 500
      `).all(lastAuditId);
    } catch (_) {}

    // 6. Gather desktop attendance (daily_attendance + subject_attendance + scope for cloud portal visibility)
    try { db.exec("ALTER TABLE daily_attendance ADD COLUMN updated_at TEXT DEFAULT NULL"); } catch (_) {}
    let attendance = [];
    try {
      attendance = db.prepare(`
        SELECT student_id, class_name, date, status, academic_session, term, recorded_by_teacher_id,
               COALESCE(updated_at, created_at, '') as updated_at
        FROM daily_attendance
        ORDER BY date DESC
        LIMIT 500
      `).all();
    } catch (_) {
      try {
        attendance = db.prepare(`
          SELECT student_id, class_name, date, status, academic_session, term, recorded_by_teacher_id
          FROM daily_attendance
          ORDER BY date DESC
          LIMIT 500
        `).all();
      } catch (_) {}
    }

    try { db.exec("ALTER TABLE subject_attendance ADD COLUMN updated_at TEXT DEFAULT NULL"); } catch (_) {}
    let subjectAttendance = [];
    try {
      subjectAttendance = db.prepare(`
        SELECT student_id, subject_name, class_name, date, status, marked_by,
               COALESCE(updated_at, '') as updated_at
        FROM subject_attendance
        ORDER BY date DESC
        LIMIT 1000
      `).all();
    } catch (_) {
      try {
        subjectAttendance = db.prepare(`
          SELECT student_id, subject_name, class_name, date, status, marked_by
          FROM subject_attendance
          ORDER BY date DESC
          LIMIT 1000
        `).all();
      } catch (_) {}
    }

    let attendanceScope = "form_class_only";
    try {
      const scRow = db.prepare("SELECT value FROM system_settings WHERE key = 'teacher_attendance_scope'").get();
      if (scRow?.value) attendanceScope = String(scRow.value).trim();
    } catch (_) {}

    const activeTermConfig = getCanonicalActivePeriod(db);

    const hasExplicitPurge = (Array.isArray(deletedStudentIds) && deletedStudentIds.length > 0) ||
      (Array.isArray(deletedTeacherIds) && deletedTeacherIds.length > 0);
    if (!force && !hasExplicitPurge && teachers.length === 0 && students.length === 0 && deactivatedStudentIds.length === 0 && grades.length === 0 && ilsGrades.length === 0 && gradeAuditLogs.length === 0) {
      return { ok: true, skipped: true, reason: "no_staff_or_students" };
    }

    let rosterWatermark = null;
    try {
      const pullWmRow = db.prepare("SELECT value FROM app_settings WHERE key = 'last_cloud_grades_pull_at'").get();
      if (pullWmRow?.value) rosterWatermark = pullWmRow.value;
    } catch (_) {}

    let portalSlug = "";
    try {
      const slugRow = db.prepare("SELECT value FROM app_settings WHERE key = 'portal_slug'").get();
      if (slugRow?.value) portalSlug = slugRow.value;
    } catch (_) {}
    if (!portalSlug) {
      try {
        const sRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_slug'").get();
        if (sRow?.value) portalSlug = sRow.value;
      } catch (_) {}
    }

    let termCalendarsPayload = [];
    try {
      termCalendarsPayload = db.prepare(`
        SELECT academic_session, term, term_order, term_start_date, term_end_date,
               resumption_date, next_resumption_date, school_days_open, is_closed, is_legacy_backfill
        FROM term_calendars
      `).all();
    } catch (_) {}
    if (
      activeTermConfig?.academic_session &&
      activeTermConfig?.term &&
      !termCalendarsPayload.some(
        (c) => c.academic_session === activeTermConfig.academic_session && c.term === activeTermConfig.term
      )
    ) {
      termCalendarsPayload.push({
        academic_session: activeTermConfig.academic_session,
        term: activeTermConfig.term,
        term_order: 0,
        term_start_date: activeTermConfig.term_start_date || '',
        term_end_date: activeTermConfig.term_end_date || '',
        resumption_date: activeTermConfig.resumption_date || '',
        next_resumption_date: activeTermConfig.next_resumption_date || activeTermConfig.resumption_date || '',
        school_days_open: Number(activeTermConfig.school_days_open || 0),
        is_closed: 0,
        is_legacy_backfill: 0,
      });
    }

    const res = await fetch(`${websiteUrl}/api/sync/staff`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-sync-token": syncToken,
        "x-nexus-sync-token": syncToken,
      },
      body: JSON.stringify({
        schoolCloudId: schoolId,
        slug: portalSlug,
        portal_slug: portalSlug,
        attendanceScope,
        ...(rosterWatermark ? { rosterWatermark } : {}),
        academicSession: activeTermConfig.academic_session,
        termName: activeTermConfig.term,
        calendarUpdatedAt: activeTermConfig.period_updated_at || new Date().toISOString(),
        periodVersion: activeTermConfig.period_version,
        termCalendars: termCalendarsPayload,
        fullTeacherRoster: true,
        emptyTeacherRoster: teachers.length === 0,
        deletedTeacherIds,
        teachers,
        allocations,
        fullStudentRoster: true,
        emptyStudentRoster: (students.length + deactivatedStudentIds.length) === 0,
        deactivatedStudentIds,
        deletedStudentIds,
        students,
        customSubjects,
        grades,
        ilsGrades,
        gradeAuditLogs,
        attendance,
        subjectAttendance,
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      console.warn(`[Sync Worker] Staff roster push returned HTTP ${res.status}: ${errText}`);
      return { ok: false, error: `HTTP ${res.status}` };
    }

    const data = await res.json().catch(() => ({}));

    // Advance the watermark only after confirmed success.
    // Use the max timestamp from the batch that was just sent so the next run
    // only fetches records newer than what we already pushed.
    if (grades.length > 0) {
      try {
        // grades are ordered ASC so the last element has the highest timestamp
        const latestTs = grades[grades.length - 1].timestamp;
        if (latestTs) {
          db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('last_desktop_grades_push_at', ?)").run(latestTs);
        }
      } catch (_) {}
    }
    if (ilsGrades.length > 0) {
      try {
        const latestIlsTs = ilsGrades[ilsGrades.length - 1].created_at;
        if (latestIlsTs) {
          db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('last_desktop_ils_grades_push_at', ?)").run(latestIlsTs);
        }
      } catch (_) {}
    }
    if (gradeAuditLogs.length > 0) {
      try {
        const latestAuditId = gradeAuditLogs[gradeAuditLogs.length - 1].id;
        if (latestAuditId) {
          db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('last_grade_audit_push_id', ?)").run(String(latestAuditId));
        }
      } catch (_) {}
    }

    console.log(`[Sync Worker] Successfully pushed staff roster (${teachers.length} teachers, ${allocations.length} allocations, ${students.length} students, ${grades.length} grade rows) to school website.`);
    return { ok: true, synced: data.synced };
  } catch (err) {
    console.warn("[Sync Worker] Failed to push staff roster to website:", err.message);
    return { ok: false, error: err.message };
  }
}

/**
 * 2d. Inbound Cloud Staff-Data Pull: Fetches grades, attendance, ILS PAC scores,
 * and subject grading scopes from the cloud website into local SQLite.
 * Uses a LWW (last-write-wins) watermark stored in app_settings.
 */
async function pullStaffGradesFromWebsite() {
  const db = database.getDb();
  const schoolId = getSchoolId(db);
  if (!schoolId) return { ok: false, reason: "no_school_id" };

  const websiteUrl = getSchoolWebsiteUrl(db);
  if (!websiteUrl) return { ok: false, reason: "no_school_website_url" };

  let syncToken = "";
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key = 'school_website_sync_token'").get();
    if (row && row.value) syncToken = row.value.trim();
  } catch (_) {}
  if (!syncToken) syncToken = process.env.SCHOOL_WEBSITE_SYNC_TOKEN || getSyncToken(db);
  if (!syncToken) return { ok: false, reason: "no_sync_token" };

  // Read last pull watermark
  let since = "";
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key = 'last_cloud_grades_pull_at'").get();
    if (row && row.value) since = row.value.trim();
  } catch (_) {}

  let portalSlug = "";
  try {
    const slugRow = db.prepare("SELECT value FROM app_settings WHERE key = 'portal_slug'").get();
    if (slugRow?.value) portalSlug = slugRow.value;
  } catch (_) {}
  if (!portalSlug) {
    try {
      const sRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_slug'").get();
      if (sRow?.value) portalSlug = sRow.value;
    } catch (_) {}
  }

  const buildPullUrl = (forceFullAtt = false) =>
    `${websiteUrl}/api/sync/staff/pull?schoolCloudId=${encodeURIComponent(schoolId)}${portalSlug ? `&slug=${encodeURIComponent(portalSlug)}` : ""}${since && !forceFullAtt ? `&since=${encodeURIComponent(since)}` : ""}${forceFullAtt ? `&fullAttendance=1` : ""}`;

  try {
    const res = await cloudFetch(
      buildPullUrl(false),
      {
        headers: {
          "x-sync-token": syncToken,
          "x-nexus-sync-token": syncToken,
        },
      },
      { timeoutMs: 15000, maxAttempts: 2, label: "SyncWorker:StaffPull" }
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      console.warn(`[Sync Worker] pullStaffGradesFromWebsite HTTP ${res.status}: ${errText}`);
      return { ok: false, reason: `http_${res.status}` };
    }
    let data = await res.json();
    if (!data.ok) {
      console.warn("[Sync Worker] pullStaffGradesFromWebsite remote error:", data.error);
      return { ok: false, reason: data.error };
    }

    // Backfill full attendance history automatically if local DB holds fewer daily_attendance
    // rows than cloud total (recovers historical rows missed by prior watermark/restores).
    const cloudTotalAtt = Number(data.counts?.totalAttendance || 0);
    if (since && cloudTotalAtt > 0) {
      let localAttCount = 0;
      try {
        localAttCount = Number(db.prepare("SELECT COUNT(*) AS cnt FROM daily_attendance").get()?.cnt || 0);
      } catch (_) {}
      if (localAttCount < cloudTotalAtt && (!Array.isArray(data.attendance) || data.attendance.length < cloudTotalAtt)) {
        try {
          const fullRes = await cloudFetch(
            buildPullUrl(true),
            {
              headers: {
                "x-sync-token": syncToken,
                "x-nexus-sync-token": syncToken,
              },
            },
            { timeoutMs: 25000, maxAttempts: 2, label: "SyncWorker:StaffPullFullAtt" }
          );
          if (fullRes.ok) {
            const fullData = await fullRes.json();
            if (fullData?.ok && Array.isArray(fullData.attendance)) {
              data = fullData;
              console.log(`[Sync Worker] Backfilled full daily_attendance (${fullData.attendance.length}/${cloudTotalAtt} rows; local was ${localAttCount}).`);
            }
          }
        } catch (backfillErr) {
          console.warn("[Sync Worker] Full attendance backfill retry failed (non-fatal):", backfillErr.message);
        }
      }
    }

    return reconcileStaffPullData(db, data);
  } catch (err) {
    console.warn("[Sync Worker] pullStaffGradesFromWebsite error (non-fatal):", err.message);
    return { ok: false, error: err.message };
  }
}

function persistCanonicalPortalSlug(db, rawSlug) {
  const cleanSlug = String(rawSlug || '').toLowerCase().trim().replace(/[^a-z0-9-]/g, '');
  if (!db || !cleanSlug || cleanSlug === 'sch') return null;

  try {
    const upsert = db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)");
    upsert.run('portal_slug', cleanSlug);
    upsert.run('school_slug', cleanSlug);
  } catch (_) {}

  try {
    const idRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_identity'").get();
    if (idRow?.value) {
      const parsed = JSON.parse(idRow.value);
      if (parsed.portalSlug !== cleanSlug) {
        parsed.portalSlug = cleanSlug;
        db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_identity', ?)")
          .run(JSON.stringify(parsed));
      }
    }
  } catch (_) {}

  try {
    const { app } = require('electron');
    const fsMod = require('fs');
    const idPath = path.join(app.getPath('userData'), 'identity.json');
    if (fsMod.existsSync(idPath)) {
      const parsed = JSON.parse(fsMod.readFileSync(idPath, 'utf8'));
      if (parsed.portalSlug !== cleanSlug) {
        parsed.portalSlug = cleanSlug;
        fsMod.writeFileSync(idPath, JSON.stringify(parsed, null, 2));
      }
    }
  } catch (_) {}

  return cleanSlug;
}

/**
 * Reconciles /api/sync/staff/pull payload (grades, attendance, ILS PAC scores,
 * subjects, teachers, allocations, admins, domains, departments) into SQLite.
 */
function reconcileStaffPullData(db, data) {
  if (!db || !data || !data.ok) {
    return { ok: false, reason: data?.error || "invalid_payload" };
  }

  if (data.slug) {
    persistCanonicalPortalSlug(db, data.slug);
  }

  const skippedClosedTerm = {
    grades: 0,
    attendance: 0,
    subjectAttendance: 0,
    ilsGrades: 0,
    domains: 0,
    gradeDeletions: 0,
    subjectDeletions: 0,
  };
  const logClosedSkip = (kind, ref, detail) => {
    skippedClosedTerm[kind] = (skippedClosedTerm[kind] || 0) + 1;
    console.warn(`[Sync Worker] Skipped closed-term ${kind} (${ref}): ${detail}`);
    try {
      db.prepare("INSERT INTO sync_warnings (device_id, teacher_id, student_id, mismatched_subject) VALUES (?, ?, ?, ?)")
        .run('CLOUD_PULL', 'website', String(ref || 'unknown'), `${termLock.TERM_CLOSED_ERROR_CODE}:${kind}:${detail}`);
    } catch (_) {}
  };

    // ── 1. Reconcile student_records (grades with LWW & breakdown merging) ─
    const totalGradesAttempted = Array.isArray(data.grades) ? data.grades.length : 0;
    let totalGradesSucceeded = 0;
    if (totalGradesAttempted > 0) {
      let upsertGrade;
      let selectGradeBreakdown;
      try {
        selectGradeBreakdown = db.prepare(`
          SELECT score, breakdown, timestamp FROM student_records 
          WHERE student_id = ? AND subject = ? AND assessment = ? AND academic_session = ? AND term = ?
        `);

        upsertGrade = db.prepare(`
          INSERT INTO student_records
            (student_id, subject, assessment, score, breakdown, teacher_id, academic_session, term, timestamp)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(student_id, subject, assessment, academic_session, term)
          DO UPDATE SET
            score       = CASE 
                            WHEN excluded.score IS NOT NULL AND (timestamp IS NULL OR excluded.timestamp >= timestamp) THEN excluded.score 
                            ELSE score 
                          END,
            breakdown   = CASE 
                            WHEN excluded.breakdown IS NOT NULL AND (timestamp IS NULL OR excluded.timestamp >= timestamp) THEN excluded.breakdown 
                            ELSE breakdown 
                          END,
            teacher_id  = CASE 
                            WHEN excluded.teacher_id IS NOT NULL AND (timestamp IS NULL OR excluded.timestamp >= timestamp) THEN excluded.teacher_id 
                            ELSE teacher_id 
                          END,
            timestamp   = CASE
                            WHEN (timestamp IS NULL OR excluded.timestamp >= timestamp) THEN excluded.timestamp
                            ELSE timestamp
                          END
        `);
      } catch (_) {}

      if (upsertGrade) {
        const insertMany = db.transaction((grades) => {
          for (const g of grades) {
            try {
              const sId = g.studentId || g.student_id;
              const subj = g.subject;
              const assess = g.assessment;
              const sess = g.academicSession || g.academic_session || null;
              const term = g.term || null;
              const incomingTime = g.updatedAt || g.updated_at || new Date().toISOString();

              if (sess && term && termLock.isTermClosed(db, sess, term)) {
                logClosedSkip('grades', sId, `${subj} (${term} ${sess})`);
                continue;
              }

              let breakdownStr = null;
              if (g.breakdown) {
                try {
                  const incomingObj = typeof g.breakdown === "string" ? JSON.parse(g.breakdown) : g.breakdown;
                  if (selectGradeBreakdown) {
                    const existing = selectGradeBreakdown.get(sId, subj, assess, sess, term);
                    if (existing && existing.breakdown) {
                      try {
                        const existingObj = JSON.parse(existing.breakdown);
                        breakdownStr = JSON.stringify({ ...existingObj, ...incomingObj });
                      } catch (_) {
                        breakdownStr = JSON.stringify(incomingObj);
                      }
                    } else {
                      breakdownStr = JSON.stringify(incomingObj);
                    }
                  } else {
                    breakdownStr = JSON.stringify(incomingObj);
                  }
                } catch (_) {
                  breakdownStr = typeof g.breakdown === "string" ? g.breakdown : JSON.stringify(g.breakdown);
                }
              }

              const actorTeacherId = g.teacherId || g.teacher_id || 'CLOUD_STAFF';
              let prevStdRow = null;
              if (selectGradeBreakdown) {
                try { prevStdRow = selectGradeBreakdown.get(sId, subj, assess, sess, term); } catch (_) {}
              }
              const shouldLogAudit = !prevStdRow || !prevStdRow.timestamp || incomingTime >= prevStdRow.timestamp;

              upsertGrade.run(
                sId,
                subj,
                assess,
                g.score ?? null,
                breakdownStr,
                g.teacherId || g.teacher_id || null,
                sess,
                term,
                incomingTime
              );
              totalGradesSucceeded++;
              if (shouldLogAudit && typeof database.recordGradeAudit === 'function') {
                database.recordGradeAudit(db, {
                  studentId: sId,
                  subject: subj,
                  assessment: assess,
                  academicSession: sess || '2026/2027',
                  term: term || 'First Term',
                  previousScore: prevStdRow ? prevStdRow.score : null,
                  newScore: g.score ?? null,
                  previousBreakdown: prevStdRow ? prevStdRow.breakdown : null,
                  newBreakdown: breakdownStr,
                  action: prevStdRow ? 'update' : 'insert',
                  actorTeacherId,
                  channel: 'desktop_sync',
                });
              }
            } catch (gradeErr) {
              const sid = g.studentId || g.student_id || 'unknown';
              console.warn(`[Sync Worker] Skipped pulled grade for student ${sid} (${g.subject}): ${gradeErr.message}`);
              try {
                db.prepare("INSERT INTO sync_warnings (device_id, teacher_id, student_id, mismatched_subject) VALUES (?, ?, ?, ?)")
                  .run('CLOUD_PULL', g.teacherId || g.teacher_id || 'website', String(sid), `grade:${g.subject || ''}:${gradeErr.message}`);
              } catch (_) {}
            }
          }
        });
        insertMany(data.grades);
      }
    }

    // ── 2. Reconcile daily_attendance (LWW updated_at + State Precedence Lattice) ─
    try { db.exec("ALTER TABLE daily_attendance ADD COLUMN updated_at TEXT DEFAULT NULL"); } catch (_) {}

    // Idempotent local normalization: fix Sep–Dec 2026 rows mis-tagged 2025/2026
    // while leaving historical (< 2026-08-01) attendance rows untouched.
    try {
      const normRes = db.prepare(`
        UPDATE daily_attendance
        SET academic_session = '2026/2027'
        WHERE academic_session = '2025/2026'
          AND date >= '2026-08-01'
          AND NOT EXISTS (
            SELECT 1 FROM term_calendars tc
            WHERE TRIM(tc.academic_session) = '2025/2026'
              AND LOWER(TRIM(tc.term)) = LOWER(TRIM(daily_attendance.term))
              AND tc.is_closed = 1
          )
      `).run();
      if (normRes?.changes > 0) {
        console.log(`[Sync Worker] Normalized ${normRes.changes} local 2026 daily_attendance rows from 2025/2026 -> 2026/2027.`);
        const termCfg = (() => {
          try { return db.prepare('SELECT term FROM school_term_config WHERE id = 1').get() || {}; }
          catch (_) { return {}; }
        })();
        const activeTerm = String(termCfg.term || 'First Term').trim();
        const affectedRows = db.prepare(`
          SELECT DISTINCT student_id FROM student_attendance WHERE academic_session = '2026/2027' AND term = ?
        `).all(activeTerm);
        if (affectedRows.length > 0 && attendanceLib?.createSchoolAttendanceResolver) {
          const resolver = attendanceLib.createSchoolAttendanceResolver(db, '2026/2027', activeTerm);
          const updateSummary = db.prepare(`
            UPDATE student_attendance SET total_days = ?, days_attended = ?
            WHERE student_id = ? AND academic_session = '2026/2027' AND term = ?
          `);
          for (const row of affectedRows) {
            const att = resolver.getStudentAttendance(row.student_id);
            updateSummary.run(att.total_days, att.days_attended, row.student_id, activeTerm);
          }
        }
      }
    } catch (_) {}

    if (Array.isArray(data.attendance) && data.attendance.length > 0) {
      let selectExistingAtt;
      let insertAtt;
      let updateAtt;
      let syncStudentSummary;
      try {
        selectExistingAtt = db.prepare(`
          SELECT status, class_name, academic_session, term, recorded_by_teacher_id, updated_at
          FROM daily_attendance
          WHERE student_id = ? AND date = ?
        `);
        insertAtt = db.prepare(`
          INSERT INTO daily_attendance
            (student_id, class_name, date, status, academic_session, term, recorded_by_teacher_id, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        updateAtt = db.prepare(`
          UPDATE daily_attendance
          SET status = ?,
              class_name = COALESCE(?, class_name),
              academic_session = ?,
              term = ?,
              recorded_by_teacher_id = COALESCE(?, recorded_by_teacher_id),
              updated_at = COALESCE(?, updated_at)
          WHERE student_id = ? AND date = ?
        `);

        syncStudentSummary = db.prepare(`
          INSERT INTO student_attendance (student_id, academic_session, term, total_days, days_attended)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(student_id, academic_session, term) DO UPDATE SET
            total_days = excluded.total_days,
            days_attended = excluded.days_attended
        `);
      } catch (_) {}

      if (selectExistingAtt && insertAtt && updateAtt) {
        const termCfg = (() => {
          try { return db.prepare('SELECT academic_session, term FROM school_term_config WHERE id = 1').get() || {}; }
          catch (_) { return {}; }
        })();

        const insertMany = db.transaction((rows) => {
          const touchedSummaries = new Set();
          for (const a of rows) {
            try {
              const sid = a.studentId || a.student_id;
              if (!sid || !a.date) continue;

              const sess = String(a.academicSession || a.academic_session || termCfg.academic_session || '2026/2027').trim();
              const trm = String(a.term || termCfg.term || 'First Term').trim();
              if (termLock.isTermClosed(db, sess, trm) || termLock.findClosedTermByDate(db, a.date)) {
                logClosedSkip('attendance', sid, `${a.date} (${trm} ${sess})`);
                continue;
              }
              const normStatus = normalizeAttendanceStatus(a.status, 'Absent');
              const rawAttCls = (a.className || a.class_name || '').trim();
              const rawAttArm = (a.classArm || a.class_arm || '').trim();
              const fullAttClass = (rawAttCls && rawAttArm && !rawAttCls.toLowerCase().includes(rawAttArm.toLowerCase()))
                ? `${rawAttCls} ${rawAttArm}`
                : (rawAttCls || null);
              const marker = a.teacherId || a.recorded_by_teacher_id || a.markedBy || null;
              const incomingUpdatedAt = a.updatedAt || a.updated_at || null;
              const inMs = parseUtcMs(incomingUpdatedAt);

              const existing = selectExistingAtt.get(sid, a.date);
              if (!existing) {
                insertAtt.run(
                  sid,
                  fullAttClass || '',
                  a.date,
                  normStatus,
                  sess,
                  trm,
                  marker,
                  !Number.isNaN(inMs) ? new Date(inMs).toISOString() : null
                );
                if (sess && trm) touchedSummaries.add(`${sid}::${sess}::${trm}`);
                continue;
              }

              const exMs = parseUtcMs(existing.updated_at);
              const incomingStrictlyNewer = !Number.isNaN(inMs) && !Number.isNaN(exMs) && inMs > exMs;
              const legacyLocal = !existing.updated_at || Number.isNaN(exMs);

              // Shield newer/equal timestamped local edits from stale cloud rows
              if (!legacyLocal && (Number.isNaN(inMs) || inMs <= exMs)) {
                continue;
              }

              // State Precedence (Excused > Late > Present > Absent) protects concurrent edits
              // on untimestamped local rows, while explicitly newer cloud timestamps win directly.
              const exLower = String(existing.status || '').trim().toLowerCase();
              const inLower = normStatus.toLowerCase();
              const isDowngrade =
                (exLower === 'excused' && inLower !== 'excused') ||
                (exLower === 'late' && inLower === 'present');
              const nextStatus = (!incomingStrictlyNewer && isDowngrade) ? existing.status : normStatus;
              const nextSess = sess || existing.academic_session || '2026/2027';
              const nextTerm = trm || existing.term || 'First Term';
              const nextUpdatedAt = !Number.isNaN(inMs) ? new Date(inMs).toISOString() : existing.updated_at;

              updateAtt.run(
                nextStatus,
                fullAttClass,
                nextSess,
                nextTerm,
                marker,
                nextUpdatedAt,
                sid,
                a.date
              );
              if (nextSess && nextTerm) touchedSummaries.add(`${sid}::${nextSess}::${nextTerm}`);
            } catch (attErr) {
              const sid = a.studentId || a.student_id || 'unknown';
              console.warn(`[Sync Worker] Skipped pulled daily_attendance for student ${sid}: ${attErr.message}`);
              try {
                db.prepare("INSERT INTO sync_warnings (device_id, teacher_id, student_id, mismatched_subject) VALUES (?, ?, ?, ?)")
                  .run('CLOUD_PULL', a.teacherId || a.markedBy || 'website', String(sid), `attendance:${a.date}:${attErr.message}`);
              } catch (_) {}
            }
          }
          if (syncStudentSummary) {
            const resolverCache = new Map();
            for (const key of touchedSummaries) {
              const [sid, sess, trm] = key.split('::');
              try {
                const cacheKey = `${sess}::${trm}`;
                if (!resolverCache.has(cacheKey)) {
                  resolverCache.set(cacheKey, attendanceLib.createSchoolAttendanceResolver(db, sess, trm));
                }
                const att = resolverCache.get(cacheKey).getStudentAttendance(sid);
                syncStudentSummary.run(sid, sess, trm, att.total_days, att.days_attended);
              } catch (_) {}
            }
          }
        });
        insertMany(data.attendance);
      }
    }

    // ── 2b. Reconcile subject_attendance (Inbound from Website Staff Portal) ─
    if (Array.isArray(data.subjectAttendance) && data.subjectAttendance.length > 0) {
      try {
        const termCfg = db.prepare('SELECT academic_session, term FROM school_term_config WHERE id = 1').get() || {};
        const checkSub = db.prepare(`SELECT status FROM subject_attendance WHERE student_id = ? AND subject_name = ? AND date = ?`);
        const upsertSub = db.prepare(`
          INSERT INTO subject_attendance (student_id, subject_name, class_name, date, status, marked_by, academic_session, term)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(student_id, subject_name, date) DO UPDATE SET
            status = excluded.status,
            marked_by = COALESCE(excluded.marked_by, marked_by),
            academic_session = COALESCE(excluded.academic_session, academic_session),
            term = COALESCE(excluded.term, term)
        `);
        const insertAgg = db.prepare(`
          INSERT INTO subject_attendance_agg (student_id, subject_name, academic_session, term, total_classes, classes_attended)
          VALUES (?, ?, ?, ?, 1, ?)
          ON CONFLICT(student_id, subject_name, academic_session, term) DO UPDATE SET
            total_classes = total_classes + 1,
            classes_attended = classes_attended + excluded.classes_attended
        `);
        const adjustAgg = db.prepare(`
          UPDATE subject_attendance_agg SET classes_attended = MAX(0, classes_attended + ?)
          WHERE student_id = ? AND subject_name = ? AND academic_session = ? AND term = ?
        `);

        const insertSubjects = db.transaction((rows) => {
          for (const sa of rows) {
            try {
              const sid = sa.studentId || sa.student_id;
              const subj = sa.subjectName || sa.subject_name;
              const cls = sa.className || sa.class_name || '';
              const dt = sa.date;
              if (!sid || !subj || !dt) continue;
              const lowStatus = String(sa.status || 'absent').trim().toLowerCase();
              const safeStatus = (lowStatus === 'present' || lowStatus === 'late' || lowStatus === 'absent') ? lowStatus : 'absent';
              const sess = sa.academicSession || sa.academic_session || termCfg.academic_session || '2026/2027';
              const trm = sa.term || termCfg.term || 'First Term';
              if (termLock.isTermClosed(db, sess, trm) || termLock.findClosedTermByDate(db, dt)) {
                logClosedSkip('subjectAttendance', sid, `${subj} ${dt} (${trm} ${sess})`);
                continue;
              }

              const prev = checkSub.get(sid, subj, dt);
              upsertSub.run(sid, subj, cls, dt, safeStatus, sa.markedBy || sa.marked_by || sa.teacherId || null, sess, trm);

              const newAtt = (safeStatus === 'present' || safeStatus === 'late') ? 1 : 0;
              if (!prev) {
                insertAgg.run(sid, subj, sess, trm, newAtt);
              } else {
                const oldAtt = (String(prev.status || '').toLowerCase() === 'present' || String(prev.status || '').toLowerCase() === 'late') ? 1 : 0;
                if (newAtt !== oldAtt) adjustAgg.run(newAtt - oldAtt, sid, subj, sess, trm);
              }
            } catch (_) {}
          }
        });
        insertSubjects(data.subjectAttendance);
      } catch (subPullErr) {
        console.warn('[Sync Worker] Failed to reconcile subject_attendance:', subPullErr.message);
      }
    }

    // ── 3. Reconcile ils_records (ACE PAC scores with LWW) ──────────────────
    const totalIlsAttempted = Array.isArray(data.ilsGrades) ? data.ilsGrades.length : 0;
    let totalIlsSucceeded = 0;
    if (totalIlsAttempted > 0) {
      let selectIlsExisting;
      let upsertIls;
      try {
        selectIlsExisting = db.prepare(`
          SELECT score, created_at FROM ils_records
          WHERE student_id = ? AND academic_session = ? AND term = ? AND subject = ? AND pack_number = ?
        `);
        upsertIls = db.prepare(`
          INSERT INTO ils_records
            (student_id, academic_session, term, subject, pack_number, score, passed, teacher_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(student_id, academic_session, term, subject, pack_number)
          DO UPDATE SET
            score      = CASE WHEN excluded.score IS NOT NULL AND (created_at IS NULL OR excluded.created_at >= created_at) THEN excluded.score ELSE score END,
            passed     = CASE WHEN excluded.passed IS NOT NULL AND (created_at IS NULL OR excluded.created_at >= created_at) THEN excluded.passed ELSE passed END,
            teacher_id = CASE WHEN excluded.teacher_id IS NOT NULL AND (created_at IS NULL OR excluded.created_at >= created_at) THEN excluded.teacher_id ELSE teacher_id END,
            created_at = CASE WHEN (created_at IS NULL OR excluded.created_at >= created_at) THEN excluded.created_at ELSE created_at END
        `);
      } catch (_) {}

      if (upsertIls) {
        const insertMany = db.transaction((rows) => {
          for (const r of rows) {
            try {
              const incomingTime = r.updatedAt || r.updated_at || new Date().toISOString();
              const stuId = r.studentId || r.student_id;
              const sess = r.academicSession || r.academic_session || null;
              const term = r.term || null;
              const packNum = r.packNumber || r.pack_number;
              const teacherId = r.teacherId || r.teacher_id || null;
              if (sess && term && termLock.isTermClosed(db, sess, term)) {
                logClosedSkip('ilsGrades', stuId, `${r.subject} PAC ${packNum} (${term} ${sess})`);
                continue;
              }
              const prevIls = selectIlsExisting ? selectIlsExisting.get(stuId, sess, term, r.subject, packNum) : null;
              const shouldLogIls = !prevIls || !prevIls.created_at || incomingTime >= prevIls.created_at;
              // SQLite better-sqlite3 rejects JS booleans; coerce Postgres boolean to 1/0.
              const passedInt = (r.passed === undefined || r.passed === null) ? null : (r.passed ? 1 : 0);

              upsertIls.run(
                stuId,
                sess,
                term,
                r.subject,
                packNum,
                r.score ?? null,
                passedInt,
                teacherId,
                incomingTime
              );
              totalIlsSucceeded++;
              if (shouldLogIls && typeof database.recordGradeAudit === 'function') {
                database.recordGradeAudit(db, {
                  studentId: stuId,
                  subject: r.subject,
                  assessment: `PAC ${packNum}`,
                  academicSession: sess || '2026/2027',
                  term: term || 'First Term',
                  previousScore: prevIls ? prevIls.score : null,
                  newScore: r.score ?? null,
                  action: prevIls ? 'update' : 'insert',
                  actorTeacherId: teacherId || 'CLOUD_STAFF',
                  channel: 'desktop_sync',
                });
              }
            } catch (ilsErr) {
              const sid = r.studentId || r.student_id || 'unknown';
              console.warn(`[Sync Worker] Skipped pulled ils_record for student ${sid}: ${ilsErr.message}`);
              try {
                db.prepare("INSERT INTO sync_warnings (device_id, teacher_id, student_id, mismatched_subject) VALUES (?, ?, ?, ?)")
                  .run('CLOUD_PULL', 'website', String(sid), `ils:${r.subject}:${ilsErr.message}`);
              } catch (_) {}
            }
          }
        });
        insertMany(data.ilsGrades);
      }
    }

    // ── 4. Reconcile custom_subjects grading_scope ─────────────────────────
    if (Array.isArray(data.subjects) && data.subjects.length > 0) {
      let upsertScope;
      try {
        upsertScope = db.prepare(`
          INSERT INTO custom_subjects (name, grading_scope)
          VALUES (?, ?)
          ON CONFLICT(name) DO UPDATE SET grading_scope = excluded.grading_scope
        `);
      } catch (_) {}

      if (upsertScope) {
        const insertMany = db.transaction((rows) => {
          for (const s of rows) {
            try {
              if (s.name && s.grading_scope) {
                upsertScope.run(s.name, s.grading_scope);
              }
            } catch (_) {}
          }
        });
        insertMany(data.subjects);
      }
    }

    // ── 5. Reconcile teachers & allocations ───────────────────────────────
    // Build local valid-class allowlist to prevent cross-tenant contamination
    const validLocalClasses = new Set(
      db.prepare('SELECT hierarchy_class FROM class_configs').all().map(r => r.hierarchy_class)
    );

    // Ensure teachers.updated_at exists before reconciling timestamps & signatures
    try { db.exec("ALTER TABLE teachers ADD COLUMN updated_at TEXT DEFAULT NULL"); } catch (_) {}

    // Snapshot local teacher timestamps and allocation counts BEFORE updating teachers
    // so stale cloud allocations never wipe newer local Desktop edits.
    const localTeacherTsMap = new Map();
    try {
      for (const lt of db.prepare('SELECT id, updated_at FROM teachers').all()) {
        localTeacherTsMap.set(lt.id, lt.updated_at || '');
      }
    } catch (_) {}

    const localAllocCountMap = new Map();
    try {
      for (const row of db.prepare('SELECT teacher_id, COUNT(*) AS cnt FROM teacher_allocations GROUP BY teacher_id').all()) {
        localAllocCountMap.set(row.teacher_id, Number(row.cnt) || 0);
      }
    } catch (_) {}

    const cloudTeacherUpdatedAtMap = new Map();

    if (Array.isArray(data.teachers) && data.teachers.length > 0) {
      let upsertTeacher;
      let upsertFormTeacher;
      try {
        upsertTeacher = db.prepare(`
          INSERT INTO teachers (id, name, email, phone, is_active, password_hash, signature, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = CASE
              WHEN excluded.updated_at IS NOT NULL AND (teachers.updated_at IS NULL OR teachers.updated_at = '' OR excluded.updated_at > teachers.updated_at)
                THEN COALESCE(excluded.name, teachers.name)
              ELSE teachers.name
            END,
            email = CASE
              WHEN excluded.updated_at IS NOT NULL AND (teachers.updated_at IS NULL OR teachers.updated_at = '' OR excluded.updated_at > teachers.updated_at)
                THEN COALESCE(excluded.email, teachers.email)
              ELSE teachers.email
            END,
            phone = CASE
              WHEN excluded.updated_at IS NOT NULL AND (teachers.updated_at IS NULL OR teachers.updated_at = '' OR excluded.updated_at > teachers.updated_at)
                THEN COALESCE(excluded.phone, teachers.phone)
              ELSE teachers.phone
            END,
            is_active = CASE
              WHEN excluded.updated_at IS NOT NULL AND (teachers.updated_at IS NULL OR teachers.updated_at = '' OR excluded.updated_at > teachers.updated_at)
                THEN COALESCE(excluded.is_active, teachers.is_active)
              ELSE teachers.is_active
            END,
            password_hash = CASE WHEN excluded.password_hash IS NOT NULL THEN excluded.password_hash ELSE teachers.password_hash END,
            signature = CASE
              WHEN excluded.updated_at IS NOT NULL AND (teachers.updated_at IS NULL OR teachers.updated_at = '' OR excluded.updated_at > teachers.updated_at)
                THEN excluded.signature
              WHEN excluded.signature IS NOT NULL
                THEN excluded.signature
              ELSE teachers.signature
            END,
            updated_at = CASE
              WHEN excluded.updated_at IS NOT NULL AND (teachers.updated_at IS NULL OR teachers.updated_at = '' OR excluded.updated_at > teachers.updated_at)
                THEN excluded.updated_at
              ELSE teachers.updated_at
            END
        `);
      } catch (_) {}

      try {
        upsertFormTeacher = db.prepare(`
          INSERT INTO form_teachers (class_name, teacher_id)
          VALUES (?, ?)
          ON CONFLICT(class_name) DO UPDATE SET teacher_id = excluded.teacher_id
        `);
      } catch (_) {}

      if (upsertTeacher) {
        const insertTeachers = db.transaction((rows) => {
          for (const t of rows) {
            try {
              const teacherId = t.teacherId || t.id;
              const cloudUpdatedAt = t.updatedAt || t.updated_at || null;
              if (teacherId && cloudUpdatedAt) {
                cloudTeacherUpdatedAtMap.set(teacherId, String(cloudUpdatedAt));
              }

              const localTs = localTeacherTsMap.get(teacherId);
              const cloudMs = cloudUpdatedAt ? new Date(cloudUpdatedAt).getTime() : NaN;
              const localMs = localTs ? new Date(localTs).getTime() : NaN;
              const cloudIsNewer = !localTs || isNaN(localMs) || (!isNaN(cloudMs) && cloudMs > localMs);

              upsertTeacher.run(
                teacherId,
                t.name,
                t.email || null,
                t.phone || null,
                t.isActive !== false ? 1 : 0,
                t.passwordHash || null,
                t.signature || null,
                cloudUpdatedAt
              );

              const hostClass = t.formClass || t.form_class;
              if (hostClass && upsertFormTeacher) {
                for (const fc of String(hostClass).split(',').map(s => s.trim()).filter(Boolean)) {
                  try {
                    upsertFormTeacher.run(fc, teacherId);
                  } catch (_) {}
                }
              }
            } catch (_) {}
          }
        });
        insertTeachers(data.teachers);
      }
    }

    if (Array.isArray(data.allocations) && data.allocations.length > 0) {
      try {
        // Collect all valid allocations from the pulled data
        const validAllocRows = [];
        for (const a of data.allocations) {
          const classMatches = a.className && [...validLocalClasses].some(lc => a.className === lc || a.className.startsWith(lc + ' '));
          if (classMatches && a.teacherId && a.className && a.subject) {
            validAllocRows.push({ teacherId: a.teacherId, className: a.className, subject: a.subject });
          }
        }

        // Distinct teachers present in incoming allocations, filtered by LWW timestamp guard
        const candidateTeacherIds = Array.from(new Set(validAllocRows.map(r => r.teacherId)));
        const teacherIdsToOverwrite = new Set();

        for (const tid of candidateTeacherIds) {
          const localCount = localAllocCountMap.get(tid) || 0;
          const localTs = localTeacherTsMap.get(tid);
          const cloudTs = cloudTeacherUpdatedAtMap.get(tid);
          const localMs = localTs ? new Date(localTs).getTime() : NaN;
          const cloudMs = cloudTs ? new Date(cloudTs).getTime() : NaN;

          if (localCount === 0) {
            teacherIdsToOverwrite.add(tid);
          } else if (!isNaN(cloudMs) && (isNaN(localMs) || cloudMs > localMs)) {
            teacherIdsToOverwrite.add(tid);
          }
        }

        if (teacherIdsToOverwrite.size > 0) {
          const syncAllocsTx = db.transaction(() => {
            const delAlloc = db.prepare('DELETE FROM teacher_allocations WHERE teacher_id = ?');
            for (const tid of teacherIdsToOverwrite) {
              delAlloc.run(tid);
            }
            const insAlloc = db.prepare(`
              INSERT OR IGNORE INTO teacher_allocations (teacher_id, class_name, subject)
              VALUES (?, ?, ?)
            `);
            for (const a of validAllocRows) {
              if (teacherIdsToOverwrite.has(a.teacherId)) {
                insAlloc.run(a.teacherId, a.className, a.subject);
              }
            }
          });
          syncAllocsTx();
        }
      } catch (err) {
        console.warn('[Sync Worker] Failed to reconcile teacher allocations:', err.message);
      }
    }

    // ── 5.5. Reconcile administrator accounts (Super Admins & Principal) ────
    if (Array.isArray(data.admins) && data.admins.length > 0) {
      try {
        const primaryAdmin = db.prepare("SELECT secret_hash, auth_type FROM admin_users WHERE role_level = 9 ORDER BY id ASC LIMIT 1").get();
        const fallbackHash = primaryAdmin?.secret_hash || '';
        const fallbackAuth = primaryAdmin?.auth_type || 'pin';

        const upsertAdmin = db.prepare(`
          INSERT INTO admin_users (username, secret_hash, auth_type, role_level, recovery_email)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(username) DO UPDATE SET
            role_level = excluded.role_level,
            recovery_email = COALESCE(excluded.recovery_email, admin_users.recovery_email)
        `);

        for (const admin of data.admins) {
          const cleanUser = (admin.username || '').trim().toLowerCase();
          if (!cleanUser) continue;
          upsertAdmin.run(
            cleanUser,
            fallbackHash,
            fallbackAuth,
            admin.role_level || (admin.role === 'principal' ? 7 : 9),
            admin.email || null
          );
        }
      } catch (adminErr) {
        console.warn('[Sync Worker] Failed to reconcile admin accounts:', adminErr.message);
      }
    }

    // ── 5b. Reconcile student_domains (Affective & Psychomotor traits) ──────
    if (Array.isArray(data.domains) && data.domains.length > 0) {
      try {
        const upsertDomain = db.prepare(`
          INSERT INTO student_domains (student_id, academic_session, term, domain_type, trait, grade)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(student_id, academic_session, term, domain_type, trait) DO UPDATE SET
            grade = excluded.grade
        `);
        db.transaction(() => {
          for (const d of data.domains) {
            const sid = d.student_id || d.studentId;
            const trait = d.trait;
            const grade = d.grade;
            if (!sid || !trait || !grade) continue;
            const dSess = String(d.academic_session || d.academicSession || '2026/2027').trim();
            const dTerm = String(d.term || 'First Term').trim();
            if (termLock.isTermClosed(db, dSess, dTerm)) {
              logClosedSkip('domains', sid, `${trait} (${dTerm} ${dSess})`);
              continue;
            }
            upsertDomain.run(
              String(sid).trim(),
              dSess,
              dTerm,
              String(d.domain_type || d.domainType || 'affective').toLowerCase().trim(),
              String(trait).trim(),
              String(grade).trim()
            );
          }
        })();
      } catch (domainErr) {
        console.warn('[Sync Worker] Failed to reconcile student_domains:', domainErr.message);
      }
    }

    // ── 5c. Reconcile department_managers (Section Results & Grading Configs) ─
    if (Array.isArray(data.departments) && data.departments.length > 0) {
      try {
        const localDepts = db.prepare("SELECT id, section_name, updated_at FROM department_managers").all() || [];
        let maxLocalDeptMs = NaN;
        for (const ld of localDepts) {
          const ms = parseUtcMs(ld.updated_at);
          if (!Number.isNaN(ms) && (Number.isNaN(maxLocalDeptMs) || ms > maxLocalDeptMs)) {
            maxLocalDeptMs = ms;
          }
        }
        const cloudDeptMs = parseUtcMs(data.departmentsUpdatedAt);
        const shouldPullDepts =
          localDepts.length === 0 ||
          (!Number.isNaN(cloudDeptMs) && (Number.isNaN(maxLocalDeptMs) || cloudDeptMs > maxLocalDeptMs));

        if (shouldPullDepts) {
          const cloudDeptIso = !Number.isNaN(cloudDeptMs)
            ? new Date(cloudDeptMs).toISOString()
            : new Date().toISOString();
          const upsertDept = db.prepare(`
            INSERT INTO department_managers (section_name, class_prefixes, manager_title, manager_name, sign_base64, grading_scale, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(section_name) DO UPDATE SET
              class_prefixes = excluded.class_prefixes,
              manager_title  = excluded.manager_title,
              manager_name   = excluded.manager_name,
              sign_base64    = excluded.sign_base64,
              grading_scale  = excluded.grading_scale,
              updated_at     = excluded.updated_at
          `);
          db.transaction(() => {
            for (const d of data.departments) {
              const secName = String(d.sectionName || d.section_name || '').trim();
              if (!secName) continue;
              const prefixesArr = Array.isArray(d.classPrefixes || d.class_prefixes)
                ? (d.classPrefixes || d.class_prefixes)
                : [];
              const rawScale = d.gradingScale !== undefined ? d.gradingScale : d.grading_scale;
              const scaleStr = rawScale
                ? (typeof rawScale === 'string' ? rawScale : JSON.stringify(rawScale))
                : null;
              upsertDept.run(
                secName,
                JSON.stringify(prefixesArr),
                String(d.managerTitle || d.manager_title || 'Section Head').trim(),
                String(d.managerName || d.manager_name || '').trim(),
                d.signBase64 || d.sign_base64 || null,
                scaleStr,
                cloudDeptIso
              );
            }
          })();
        }
      } catch (deptErr) {
        console.warn('[Sync Worker] Failed to reconcile department_managers:', deptErr.message);
      }
    }

    // ── 5d. Sync cloud stamp & theme branding into local school_identity ───
    if (data.schoolConfig && typeof data.schoolConfig === 'object') {
      try {
        const idRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_identity'").get();
        if (idRow?.value) {
          const parsedId = JSON.parse(idRow.value);
          let changed = false;
          const sc = data.schoolConfig;
          if (sc.stampStyle && parsedId.stampStyle !== sc.stampStyle) {
            parsedId.stampStyle = sc.stampStyle;
            changed = true;
          }
          if (sc.stampCustomColor !== undefined) {
            const nextColor = sc.stampCustomColor || '';
            if ((parsedId.stampCustomColor || '') !== nextColor) {
              parsedId.stampCustomColor = nextColor;
              changed = true;
            }
          }
          if (sc.principalName && !parsedId.signature) {
            parsedId.signature = sc.principalName;
            changed = true;
          }
          if (sc.themePrimary && !parsedId.themePrimary) {
            parsedId.themePrimary = sc.themePrimary;
            changed = true;
          }
          if (changed) {
            db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_identity', ?)")
              .run(JSON.stringify(parsedId));
          }
        }
      } catch (cfgErr) {
        console.warn('[Sync Worker] Failed to reconcile schoolConfig identity:', cfgErr.message);
      }
    }

    // ── 5e. Apply Cloud-to-Desktop Deletion Tombstones (LWW) ───────────────
    if (Array.isArray(data.gradeDeletions) && data.gradeDeletions.length > 0) {
      try {
        const selStd = db.prepare(`
          SELECT timestamp FROM student_records
          WHERE student_id = ? AND LOWER(TRIM(subject)) = LOWER(TRIM(?)) AND LOWER(TRIM(assessment)) = LOWER(TRIM(?))
            AND LOWER(TRIM(academic_session)) = LOWER(TRIM(?)) AND LOWER(TRIM(term)) = LOWER(TRIM(?))
        `);
        const delStd = db.prepare(`
          DELETE FROM student_records
          WHERE student_id = ? AND LOWER(TRIM(subject)) = LOWER(TRIM(?)) AND LOWER(TRIM(assessment)) = LOWER(TRIM(?))
            AND LOWER(TRIM(academic_session)) = LOWER(TRIM(?)) AND LOWER(TRIM(term)) = LOWER(TRIM(?))
        `);
        const selIls = db.prepare(`
          SELECT created_at FROM ils_records
          WHERE student_id = ? AND LOWER(TRIM(subject)) = LOWER(TRIM(?)) AND pack_number = ?
            AND LOWER(TRIM(academic_session)) = LOWER(TRIM(?)) AND LOWER(TRIM(term)) = LOWER(TRIM(?))
        `);
        const delIls = db.prepare(`
          DELETE FROM ils_records
          WHERE student_id = ? AND LOWER(TRIM(subject)) = LOWER(TRIM(?)) AND pack_number = ?
            AND LOWER(TRIM(academic_session)) = LOWER(TRIM(?)) AND LOWER(TRIM(term)) = LOWER(TRIM(?))
        `);

        db.transaction(() => {
          for (const gd of data.gradeDeletions) {
            const deletedAtMs = parseUtcMs(gd?.deletedAt);
            if (!gd?.studentId || !gd?.subject || !gd?.assessment || Number.isNaN(deletedAtMs)) continue;
            const sess = String(gd.academicSession || '2026/2027').trim();
            const trm = String(gd.term || 'First Term').trim();
            if (termLock.isTermClosed(db, sess, trm)) {
              logClosedSkip('gradeDeletions', gd.studentId, `${gd.subject} ${gd.assessment} (${trm} ${sess})`);
              continue;
            }
            const row = selStd.get(gd.studentId, gd.subject, gd.assessment, sess, trm);
            if (row && isRecordAtOrBeforeTombstone(row.timestamp, deletedAtMs)) {
              delStd.run(gd.studentId, gd.subject, gd.assessment, sess, trm);
            }
            const pacMatch = String(gd.assessment).match(/^PAC\s+(\d+)$/i);
            if (pacMatch) {
              const packNum = Number(pacMatch[1]);
              const ilsRow = selIls.get(gd.studentId, gd.subject, packNum, sess, trm);
              if (ilsRow && isRecordAtOrBeforeTombstone(ilsRow.created_at, deletedAtMs)) {
                delIls.run(gd.studentId, gd.subject, packNum, sess, trm);
              }
            }
          }
        })();
      } catch (gdErr) {
        console.warn('[Sync Worker] Failed to apply gradeDeletions:', gdErr.message);
      }
    }

    if (Array.isArray(data.subjectDeletions) && data.subjectDeletions.length > 0) {
      try {
        const selBySubject = db.prepare(`
          SELECT sr.rowid AS row_id, sr.student_id, sr.academic_session, sr.term, sr.timestamp,
                 s.class_name, s.class_arm
          FROM student_records sr
          LEFT JOIN students s ON s.id = sr.student_id
          WHERE LOWER(TRIM(sr.subject)) = LOWER(TRIM(?))
        `);
        const delStdByRowId = db.prepare(`DELETE FROM student_records WHERE rowid = ?`);

        const selIlsBySubject = db.prepare(`
          SELECT ir.id, ir.student_id, ir.academic_session, ir.term, ir.created_at,
                 s.class_name, s.class_arm
          FROM ils_records ir
          LEFT JOIN students s ON s.id = ir.student_id
          WHERE LOWER(TRIM(ir.subject)) = LOWER(TRIM(?))
        `);
        const delIlsById = db.prepare(`DELETE FROM ils_records WHERE id = ?`);

        const selAllocsBySubject = db.prepare(`
          SELECT id, class_name FROM teacher_allocations WHERE LOWER(TRIM(subject)) = LOWER(TRIM(?))
        `);
        const delAllocById = db.prepare(`DELETE FROM teacher_allocations WHERE id = ?`);

        let subjRecordsDeleted = 0;
        let subjAllocsDeleted = 0;

        db.transaction(() => {
          for (const sd of data.subjectDeletions) {
            const subj = String(sd?.subject || '').trim();
            const deletedAtMs = parseUtcMs(sd?.deletedAt);
            if (!subj || Number.isNaN(deletedAtMs)) continue;

            const classNames = Array.isArray(sd.classNames) ? sd.classNames : [];
            const classPrefixes = Array.isArray(sd.classPrefixes) ? sd.classPrefixes : [];
            const filterSess = String(sd.academicSession || '*').trim();
            const filterTerm = String(sd.term || '*').trim();

            for (const row of selBySubject.all(subj)) {
              if (filterSess !== '*' && String(row.academic_session || '').trim().toLowerCase() !== filterSess.toLowerCase()) continue;
              if (filterTerm !== '*' && String(row.term || '').trim().toLowerCase() !== filterTerm.toLowerCase()) continue;
              if (!matchesTombstoneClassFilter(row.class_name, row.class_arm, classNames, classPrefixes)) continue;
              if (!isRecordAtOrBeforeTombstone(row.timestamp, deletedAtMs)) continue;
              if (termLock.isTermClosed(db, row.academic_session, row.term)) {
                logClosedSkip('subjectDeletions', row.student_id, `${subj} (${row.term} ${row.academic_session})`);
                continue;
              }
              delStdByRowId.run(row.row_id);
              subjRecordsDeleted++;
            }

            for (const row of selIlsBySubject.all(subj)) {
              if (filterSess !== '*' && String(row.academic_session || '').trim().toLowerCase() !== filterSess.toLowerCase()) continue;
              if (filterTerm !== '*' && String(row.term || '').trim().toLowerCase() !== filterTerm.toLowerCase()) continue;
              if (!matchesTombstoneClassFilter(row.class_name, row.class_arm, classNames, classPrefixes)) continue;
              if (!isRecordAtOrBeforeTombstone(row.created_at, deletedAtMs)) continue;
              if (termLock.isTermClosed(db, row.academic_session, row.term)) {
                logClosedSkip('subjectDeletions', row.student_id, `${subj} ILS (${row.term} ${row.academic_session})`);
                continue;
              }
              delIlsById.run(row.id);
              subjRecordsDeleted++;
            }

            if (sd.cleanAllocations !== false) {
              for (const alloc of selAllocsBySubject.all(subj)) {
                if (!matchesTombstoneClassFilter(alloc.class_name, '', classNames, classPrefixes)) continue;
                delAllocById.run(alloc.id);
                subjAllocsDeleted++;
              }
            }
          }
        })();

        if (subjRecordsDeleted > 0 || subjAllocsDeleted > 0) {
          console.log(`[Sync Worker] Applied subjectDeletions: removed ${subjRecordsDeleted} grade row(s) and ${subjAllocsDeleted} allocation(s).`);
        }
      } catch (sdErr) {
        console.warn('[Sync Worker] Failed to apply subjectDeletions:', sdErr.message);
      }
    }

    // ── 6. Update pull watermark ───────────────────────────────────────────
    const skippedClosedTermCount = Object.values(skippedClosedTerm).reduce((s, n) => s + n, 0);
    if (skippedClosedTermCount > 0) {
      console.warn(`[Sync Worker] Completed pull with ${skippedClosedTermCount} closed-term item(s) skipped:`, skippedClosedTerm);
    }
    const allGradesFailed = totalGradesAttempted > 0 && totalGradesSucceeded === 0 && skippedClosedTerm.grades === 0;
    const allIlsFailed = totalIlsAttempted > 0 && totalIlsSucceeded === 0 && skippedClosedTerm.ilsGrades === 0;
    if (data.serverTime && !allGradesFailed && !allIlsFailed) {
      try {
        db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('last_cloud_grades_pull_at', ?)").run(data.serverTime);
      } catch (_) {}
    }

    console.log(`[Sync Worker] pullStaffGradesFromWebsite: grades=${data.counts?.grades ?? 0}, attendance=${data.counts?.attendance ?? 0}, ils=${data.counts?.ilsGrades ?? 0}, subjects=${data.counts?.subjects ?? 0}, teachers=${data.counts?.teachers ?? 0}`);
    return { ok: true, pulled: data.counts };
}

function computeCbtQuestionHash(q) {
  if (q?.hash) return String(q.hash);
  if (q?.questionHash) return String(q.questionHash);
  return crypto
    .createHash("sha256")
    .update(
      String(q?.question_text ?? q?.questionText ?? "").trim() +
      String(q?.option_a ?? q?.optionA ?? "").trim() +
      String(q?.option_b ?? q?.optionB ?? "").trim() +
      String(q?.option_c ?? q?.optionC ?? "").trim() +
      String(q?.option_d ?? q?.optionD ?? "").trim() +
      String(q?.correct_option ?? q?.correctOption ?? "A").trim().toUpperCase()
    )
    .digest("hex");
}

/**
 * Reconciles NexPack CBT question banks (/api/sync/cbt) into local SQLite
 * tables `cbt_question_banks` and `cbt_questions` idempotently.
 */
function reconcileCbtPacks(db, packs) {
  if (!db || !Array.isArray(packs) || packs.length === 0) {
    return { ok: true, banksSeeded: 0, questionsSeeded: 0 };
  }

  let banksSeeded = 0;
  let questionsSeeded = 0;

  const findBankByPackId = db.prepare("SELECT id FROM cbt_question_banks WHERE pack_id = ? LIMIT 1");
  const findBankByNameSubject = db.prepare("SELECT id FROM cbt_question_banks WHERE name = ? AND subject = ? LIMIT 1");
  const insertBank = db.prepare(`
    INSERT INTO cbt_question_banks (name, subject, class_category, is_premium, pack_id)
    VALUES (?, ?, ?, ?, ?)
  `);
  const updateBank = db.prepare(`
    UPDATE cbt_question_banks
    SET name = ?, subject = ?, class_category = ?, is_premium = ?, pack_id = COALESCE(?, pack_id)
    WHERE id = ?
  `);
  const findQuestionByHash = db.prepare("SELECT id FROM cbt_questions WHERE bank_id = ? AND question_hash = ? LIMIT 1");
  const findQuestionByText = db.prepare("SELECT id FROM cbt_questions WHERE bank_id = ? AND question_text = ? LIMIT 1");
  const insertQuestion = db.prepare(`
    INSERT INTO cbt_questions (
      bank_id, question_text, option_a, option_b, option_c, option_d,
      correct_option, marks, difficulty, question_hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.transaction(() => {
    for (const pack of packs) {
      const title = String(pack?.title || pack?.name || "").trim();
      const subject = String(pack?.subject || pack?.class_category || "General").trim();
      if (!title) continue;

      const packId = pack?.pack_id ? String(pack.pack_id).trim() : null;
      const classCategory = String(pack?.class_category || pack?.classCategory || "General").trim();
      const isPremium = pack?.is_premium || pack?.isPremium ? 1 : 0;

      let existingBank = packId ? findBankByPackId.get(packId) : null;
      if (!existingBank) existingBank = findBankByNameSubject.get(title, subject);

      let bankId;
      if (existingBank) {
        bankId = existingBank.id;
        updateBank.run(title, subject, classCategory, isPremium, packId, bankId);
      } else {
        const res = insertBank.run(title, subject, classCategory, isPremium, packId);
        bankId = res.lastInsertRowid;
      }
      banksSeeded++;

      const questions = Array.isArray(pack?.questions) ? pack.questions : [];
      for (const q of questions) {
        const qText = String(q?.question_text ?? q?.questionText ?? "").trim();
        if (!qText) continue;

        const rawCorrect = String(q?.correct_option ?? q?.correctOption ?? "A").trim().toUpperCase();
        const correctOption = ["A", "B", "C", "D"].includes(rawCorrect) ? rawCorrect : "A";
        const rawDiff = String(q?.difficulty || "medium").trim().toLowerCase();
        const difficulty = ["easy", "medium", "hard"].includes(rawDiff) ? rawDiff : "medium";
        const marks = Number(q?.marks) > 0 ? Number(q.marks) : 1;
        const hash = computeCbtQuestionHash(q);

        const existingQ = findQuestionByHash.get(bankId, hash) || findQuestionByText.get(bankId, qText);
        if (existingQ) continue;

        insertQuestion.run(
          bankId,
          qText,
          String(q?.option_a ?? q?.optionA ?? ""),
          String(q?.option_b ?? q?.optionB ?? ""),
          String(q?.option_c ?? q?.optionC ?? ""),
          String(q?.option_d ?? q?.optionD ?? ""),
          correctOption,
          marks,
          difficulty,
          hash
        );
        questionsSeeded++;
      }
    }
  })();

  return { ok: true, banksSeeded, questionsSeeded };
}

/**
 * Pulls question banks from the school website (/api/sync/cbt) and hydrates local SQLite.
 */
async function pullCbtBanksFromWebsite() {
  const db = database.getDb();
  const schoolId = getSchoolId(db);
  if (!schoolId) return { ok: false, reason: "no_school_id" };

  const websiteUrl = getSchoolWebsiteUrl(db);
  if (!websiteUrl) return { ok: false, reason: "no_school_website_url" };

  let syncToken = "";
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key = 'school_website_sync_token'").get();
    if (row?.value) syncToken = row.value.trim();
  } catch (_) {}
  if (!syncToken) syncToken = process.env.SCHOOL_WEBSITE_SYNC_TOKEN || getSyncToken(db);
  if (!syncToken) return { ok: false, reason: "no_sync_token" };

  const url = `${websiteUrl}/api/sync/cbt?school_cloud_id=${encodeURIComponent(schoolId)}`;
  try {
    const res = await cloudFetch(
      url,
      {
        headers: {
          "x-sync-token": syncToken,
          "x-nexus-sync-token": syncToken,
        },
      },
      { timeoutMs: 12000, maxAttempts: 2, label: "SyncWorker:CbtPull" }
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      console.warn(`[Sync Worker] pullCbtBanksFromWebsite HTTP ${res.status}: ${errText}`);
      return { ok: false, reason: `http_${res.status}` };
    }
    const data = await res.json();
    if (!data?.ok) {
      return { ok: false, reason: data?.error || "remote_error" };
    }
    return reconcileCbtPacks(db, data.packs || []);
  } catch (err) {
    console.warn("[Sync Worker] pullCbtBanksFromWebsite error (non-fatal):", err.message);
    return { ok: false, error: err.message };
  }
}

/**
 * Gathers a complete snapshot of local school data ready for staging, preview, and sync.
 */
async function gatherSyncPackage() {
  const db = database.getDb();
  const schoolId = getSchoolId(db);
  const websiteUrl = getSchoolWebsiteUrl(db);

  // 1. Classes & Hierarchy
  let hierarchy = [];
  let hierarchyPayload = [];
  let flatList = [];
  try {
    const setting = db.prepare("SELECT value FROM system_settings WHERE key = 'class_hierarchy'").get();
    hierarchy = setting ? JSON.parse(setting.value) : [];
    const configs = db.prepare("SELECT hierarchy_class, max_subjects, pass_mark_override, curriculum_type FROM class_configs").all();
    const arms = db.prepare("SELECT hierarchy_class, arm FROM class_arms ORDER BY arm ASC").all();

    let armConfigsList = [];
    try {
      armConfigsList = db.prepare("SELECT hierarchy_class, arm, curriculum_type, pac_count, pac_labels FROM class_arm_configs").all();
    } catch (_) {}
    const armConfigsMap = {};
    armConfigsList.forEach(ac => {
      if (!armConfigsMap[ac.hierarchy_class]) armConfigsMap[ac.hierarchy_class] = {};
      let labels = [];
      try { labels = ac.pac_labels ? JSON.parse(ac.pac_labels) : []; } catch (_) {}
      armConfigsMap[ac.hierarchy_class][ac.arm] = {
        type: ac.curriculum_type || 'STANDARD_NIGERIAN',
        pacCount: ac.pac_count || 12,
        pacLabels: labels,
      };
    });

    const armsMap = {};
    arms.forEach((r) => {
      if (!armsMap[r.hierarchy_class]) armsMap[r.hierarchy_class] = [];
      armsMap[r.hierarchy_class].push(r.arm);
    });

    const configsMap = {};
    configs.forEach((c) => {
      configsMap[c.hierarchy_class] = c;
    });

    hierarchyPayload = hierarchy
      .filter((cls) => configsMap[cls])
      .map((cls) => {
        const c = configsMap[cls];
        return {
          hierarchyClass: cls,
          maxSubjects: c.max_subjects || 0,
          passMarkOverride: c.pass_mark_override || null,
          curriculumType: c.curriculum_type || 'STANDARD_NIGERIAN',
          arms: armsMap[cls] || [],
          armConfigs: armConfigsMap[cls] || {},
        };
      });

    hierarchyPayload.forEach((item) => {
      if (item.arms && item.arms.length > 0) {
        item.arms.forEach((arm) => {
          const fullName = arm.startsWith(`${item.hierarchyClass} `)
            ? arm
            : `${item.hierarchyClass} ${arm}`;
          flatList.push(fullName);
        });
      } else {
        flatList.push(item.hierarchyClass);
      }
    });
  } catch (err) {
    console.error("[Sync Worker] Error gathering classes for sync:", err);
  }

  // 1b. Educational Departments & Section Managers
  let departments = [];
  let departmentsUpdatedAt = null;
  try {
    const deptRows = db.prepare("SELECT * FROM department_managers ORDER BY id ASC").all() || [];
    departmentsUpdatedAt = getMaxDeptUpdatedAtIso(deptRows);
    departments = deptRows.map((r) => {
      let prefixes = [];
      try {
        prefixes = typeof r.class_prefixes === 'string'
          ? JSON.parse(r.class_prefixes)
          : (r.class_prefixes || []);
      } catch (_) {
        prefixes = [];
      }
      let gradingScale = null;
      if (r.grading_scale) {
        try {
          gradingScale = typeof r.grading_scale === 'string'
            ? JSON.parse(r.grading_scale)
            : r.grading_scale;
        } catch (_) {
          gradingScale = null;
        }
      }
      return {
        id: String(r.id),
        sectionName: (r.section_name || '').trim(),
        classPrefixes: Array.isArray(prefixes) ? prefixes.map((p) => String(p).trim()).filter(Boolean) : [],
        managerTitle: (r.manager_title || 'Section Head').trim(),
        managerName: (r.manager_name || '').trim(),
        signBase64: r.sign_base64 || null,
        gradingScale,
        updatedAt: r.updated_at || null,
      };
    }).filter((d) => Boolean(d.sectionName));
  } catch (err) {
    console.warn("[Sync Worker] Error gathering department managers for sync:", err.message);
  }

  // 2. School Profile & Branding
  let branding = {
    schoolName: "",
    motto: "",
    address: "",
    phone: "",
    email: "",
    primaryColor: "#0B3D2E",
    accentColor: "#D4AF37",
    logoUrl: null,
  };
  try {
    const getSetting = (key) => {
      const row = db.prepare("SELECT value FROM app_settings WHERE key = ?").get(key);
      return row ? row.value : "";
    };
    branding.schoolName = getSetting("school_name");
    branding.motto = getSetting("school_motto");
    branding.address = getSetting("school_address");
    branding.phone = getSetting("school_phone");
    branding.email = getSetting("school_email");

    const identityRow = db
      .prepare("SELECT value FROM app_settings WHERE key = 'school_identity'")
      .get();
    if (identityRow && identityRow.value) {
      try {
        const ident = JSON.parse(identityRow.value);
        if (ident.name) branding.schoolName = ident.name;
        if (ident.themePrimary) branding.primaryColor = ident.themePrimary;
        if (ident.themeSecondary) branding.accentColor = ident.themeSecondary;
        if (ident.logoBase64) branding.logoUrl = ident.logoBase64;
      } catch (_) {}
    }
  } catch (err) {
    console.error("[Sync Worker] Error gathering branding for sync:", err);
  }

  // 3. Academic Calendar & Session
  let calendar = {
    academicSession: "2026/2027",
    term: "First Term",
  };
  try {
    const sessRow = db
      .prepare("SELECT value FROM system_settings WHERE key = 'current_academic_session'")
      .get();
    if (sessRow && sessRow.value) calendar.academicSession = sessRow.value;
    const termRow = db.prepare("SELECT value FROM system_settings WHERE key = 'current_term'").get();
    if (termRow && termRow.value) calendar.term = termRow.value;
  } catch (err) {
    console.error("[Sync Worker] Error gathering calendar for sync:", err);
  }

  // 4. Fee Structures
  let fees = [];
  try {
    const rows = db
      .prepare("SELECT class_name, item_name, amount, term, is_optional FROM fee_structures")
      .all();
    fees = rows.map((r) => ({
      className: r.class_name,
      itemName: r.item_name,
      amount: r.amount,
      term: r.term,
      isOptional: Boolean(r.is_optional),
    }));
  } catch (err) {
    console.error("[Sync Worker] Error gathering fees for sync:", err);
  }

  // 5. Custom Subjects
  let customSubjects = [];
  try {
    const rows = db.prepare("SELECT name FROM custom_subjects").all();
    customSubjects = rows.map((r) => r.name).filter(Boolean);
  } catch (err) {
    console.error("[Sync Worker] Error gathering custom subjects for sync:", err);
  }

  // 6. Entrance & Online CBT Exams
  let cbtExams = [];
  try {
    const tableExists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='cbt_exams'")
      .get();
    if (tableExists) {
      let rows = [];
      try {
        rows = db
          .prepare(
            "SELECT * FROM cbt_exams WHERE delivery_mode = 'online' OR exam_type = 'external'"
          )
          .all();
      } catch (colErr) {
        // Fallback if delivery_mode column hasn't migrated yet
        rows = db
          .prepare("SELECT * FROM cbt_exams WHERE exam_type = 'external'")
          .all();
      }

      cbtExams = rows.map((r) => {
        let targetClasses = [];
        try {
          targetClasses = r.target_classes ? JSON.parse(r.target_classes) : [];
        } catch (e) {
          targetClasses = [];
        }
        if (!Array.isArray(targetClasses) || targetClasses.length === 0) {
          targetClasses = r.class_name
            ? r.class_name.split(',').map((s) => s.trim()).filter(Boolean)
            : [];
        }

        let subjectQuotas = [];
        try {
          subjectQuotas = r.subject_quotas ? JSON.parse(r.subject_quotas) : [];
        } catch (e) {
          subjectQuotas = [];
        }

        let secProfile = {};
        try {
          secProfile = r.security_profile ? JSON.parse(r.security_profile) : {};
        } catch (e) {
          secProfile = {};
        }

        const enforceKiosk = Boolean(secProfile.kiosk);
        const enableProctoring =
          r.enable_proctoring !== undefined && r.enable_proctoring !== null
            ? Boolean(r.enable_proctoring)
            : Boolean(secProfile.proctoring);

        const calculatorType =
          r.calculator_type ||
          (secProfile.calculator
            ? secProfile.calculator_type || 'basic'
            : 'none');

        return {
          id: r.id,
          title: r.title,
          className:
            r.class_name ||
            (targetClasses.length > 0 ? targetClasses.join(', ') : 'All Classes'),
          targetClasses,
          academicSession: r.academic_session || '2026/2027',
          durationMinutes: r.duration_minutes || 45,
          questionCount: r.question_count || 40,
          passMarkPercentage: r.pass_mark_percentage || 50,
          passPercentage: r.pass_mark_percentage || 50,
          shuffleQuestions: r.shuffle_questions !== 0,
          shuffleOptions: r.shuffle_options !== 0,
          examType: r.exam_type === 'external' ? 'entrance' : (r.exam_type || 'entrance'),
          deliveryMode:
            r.delivery_mode || (r.exam_type === 'external' ? 'online' : 'on_premises'),
          isPromotional: Boolean(r.is_promotional),
          calculatorType,
          enableProctoring,
          enforceKiosk,
          resultReleasePolicy: r.result_release_policy || 'immediate',
          pcCount: r.pc_count ? Number(r.pc_count) : 30,
          autoIssueOffer:
            r.auto_issue_offer !== undefined && r.auto_issue_offer !== null
              ? Boolean(r.auto_issue_offer)
              : true,
          instructions: r.instructions || '',
          subjectQuotas,
          ...(r.updated_at || r.created_at ? { updatedAt: r.updated_at || r.created_at } : {}),
        };
      });
    }
  } catch (err) {
    console.error("[Sync Worker] Error gathering CBT exams for sync:", err);
  }

  // 7. Question Banks & Questions (For Cloud Scheduling & Self-Serve Admissions)
  let cbtQuestionBanks = [];
  try {
    const banksTableExists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='cbt_question_banks'")
      .get();
    if (banksTableExists) {
      const bankRows = db.prepare("SELECT * FROM cbt_question_banks ORDER BY created_at DESC").all();
      const questionStmt = db.prepare("SELECT * FROM cbt_questions WHERE bank_id = ? ORDER BY id ASC");

      cbtQuestionBanks = bankRows.map((b) => {
        let questions = [];
        try {
          questions = questionStmt.all(b.id).map((q) => {
            let hash = q.question_hash;
            if (!hash) {
              hash = crypto
                .createHash("sha256")
                .update(
                  (q.question_text || "").trim() +
                    (q.option_a || "").trim() +
                    (q.option_b || "").trim() +
                    (q.option_c || "").trim() +
                    (q.option_d || "").trim() +
                    (q.correct_option || "").trim().toUpperCase()
                )
                .digest("hex");
            }
            return {
              id: q.id,
              questionText: q.question_text,
              optionA: q.option_a,
              optionB: q.option_b,
              optionC: q.option_c,
              optionD: q.option_d,
              correctOption: (q.correct_option || "A").toUpperCase(),
              marks: q.marks || 1,
              difficulty: q.difficulty || "medium",
              questionHash: hash,
            };
          });
        } catch (qErr) {
          console.error(`[Sync Worker] Error reading questions for bank ${b.id}:`, qErr);
        }

        return {
          id: b.id,
          name: b.name,
          subject: b.subject || b.class_category || "General",
          classCategory: b.class_category || "General",
          description: b.description || "",
          isPremium: Boolean(b.is_premium),
          packId: b.pack_id || `local_bank_${b.id}`,
          questionCount: questions.length,
          questions,
          ...(b.updated_at || b.created_at ? { updatedAt: b.updated_at || b.created_at } : {}),
        };
      });
    }
  } catch (err) {
    console.error("[Sync Worker] Error gathering CBT question banks for sync:", err);
  }

  // 8. Optional Fee Extras (Financial Hub extras/optional catalog → shop_items on website)
  let extras = [];
  try {
    const extrasTableExists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='fee_extras'")
      .get();
    if (extrasTableExists) {
      const rows = db.prepare(`
        SELECT fe.id, fe.class_name, fe.item_name, fe.amount, fe.term,
               ba.subaccount_code, ba.bank_name
        FROM fee_extras fe
        LEFT JOIN bank_accounts ba ON ba.id = fe.bank_account_id
        WHERE fe.is_active = 1
        ORDER BY fe.class_name ASC, fe.item_name ASC
      `).all();
      extras = rows.map((r) => ({
        id: r.id,
        itemName: r.item_name,
        className: r.class_name || 'All Classes',
        amount: r.amount,          // Naira — website converts to kobo (× 100)
        term: r.term || 'All Terms',
        bankName: r.bank_name || null,
        subaccountCode: r.subaccount_code || null,
      }));
    }
  } catch (err) {
    console.error("[Sync Worker] Error gathering extras for sync:", err);
  }

  let globalGradingConfig = null;
  try {
    const tcRow = db.prepare("SELECT grading_scale, attendance_score_weight, include_attendance_in_grades, show_attendance, show_position FROM school_term_config WHERE id = 1").get() || {};
    if (gradingConfigResolver?.resolveSectionResultConfig) {
      const eff = gradingConfigResolver.resolveSectionResultConfig({
        className: '',
        departmentManagers: [],
        termConfig: tcRow,
      });
      globalGradingConfig = {
        scale: eff.scale,
        components: eff.components,
        staffComponents: eff.staffComponents,
        showPosition: eff.showPosition,
        includeAttendanceInGrades: eff.includeAttendanceInGrades,
        attendanceWeight: eff.attendanceWeight,
      };
    }
  } catch (_) {}

  let syncPackageClassesUpdatedAt = null;
  try {
    const clsWmRow = db.prepare("SELECT value FROM app_settings WHERE key = 'last_classes_updated_at'").get();
    if (clsWmRow?.value) syncPackageClassesUpdatedAt = clsWmRow.value;
    const cfgRows = db.prepare("SELECT * FROM class_configs").all() || [];
    syncPackageClassesUpdatedAt = getMaxRecordUpdatedAtIso(cfgRows, syncPackageClassesUpdatedAt);
  } catch (_) {}

  return {
    ok: true,
    schoolCloudId: schoolId,
    websiteUrl,
    modules: {
      classes: {
        hierarchy: hierarchyPayload,
        fullList: flatList,
        ...(syncPackageClassesUpdatedAt ? { updatedAt: syncPackageClassesUpdatedAt } : {}),
        defaultAssessmentComponents: globalGradingConfig?.components || undefined,
        globalGradingConfig,
      },
      departments,
      ...(departmentsUpdatedAt ? { departmentsUpdatedAt } : {}),
      branding,
      calendar,
      fees,
      customSubjects,
      cbtExams,
      cbtQuestionBanks,
      extras,
    },
  };
}

/**
 * Sends a vetted sync package to the school website (supports dryRun = true).
 */
async function dispatchSyncPackage(payload, options = {}) {
  const db = database.getDb();
  const schoolId = getSchoolId(db);
  if (!schoolId) return { ok: false, error: "no_school_id" };

  const websiteUrl = getSchoolWebsiteUrl(db);
  if (!websiteUrl) return { ok: false, error: "no_school_website_url" };

  let syncToken = "";
  try {
    const row = db
      .prepare("SELECT value FROM app_settings WHERE key = 'school_website_sync_token'")
      .get();
    if (row && row.value) syncToken = row.value.trim();
  } catch (_) {}

  if (!syncToken) {
    syncToken = process.env.SCHOOL_WEBSITE_SYNC_TOKEN || getSyncToken(db);
  }

  let portalSlug = "";
  try {
    const slugRow = db.prepare("SELECT value FROM app_settings WHERE key = 'portal_slug'").get();
    if (slugRow?.value) portalSlug = slugRow.value;
  } catch (_) {}
  if (!portalSlug) {
    try {
      const sRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_slug'").get();
      if (sRow?.value) portalSlug = sRow.value;
    } catch (_) {}
  }

  const dryRun = Boolean(options.dryRun);
  const targetEndpoint = `${websiteUrl}/api/sync/package`;

  const bodyData = {
    schoolCloudId: schoolId,
    slug: portalSlug,
    portal_slug: portalSlug,
    dryRun,
    modules: payload?.modules || {},
  };

  const res = await fetch(targetEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-sync-token": syncToken,
      "x-nexus-sync-token": syncToken,
    },
    body: JSON.stringify(bodyData),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { ok: false, status: res.status, error: data.error || `HTTP ${res.status}` };
  }

  return { ok: true, dryRun, impact: data.impact, message: data.message };
}

/**
 * 3. Full 2-Way Sync Loop Cycle
 */
async function syncStudentSubjectsWithWebsite() {
  const db = database.getDb();
  const websiteUrl = getWebsiteUrl(db);
  const schoolId = getSchoolId(db);
  if (!websiteUrl || !schoolId) return { ok: false, skipped: true };

  const termConfig = getActiveTermConfig(db) || {};
  const activeSession = termConfig.academic_session || '2026/2027';
  const activeTerm = termConfig.term || 'First Term';

  let syncToken = '';
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key = 'sync_token'").get();
    syncToken = row?.value || '';
  } catch (_) {}

  let lastPullIso = null;
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key = 'student_subjects_last_sync'").get();
    lastPullIso = row?.value || null;
  } catch (_) {}

  let localRows = [];
  try {
    localRows = db.prepare(`
      SELECT student_id, subject, academic_session, term, status, confirmed_by, confirmed_by_role, confirmed_at, updated_at
      FROM student_subjects
    `).all();
  } catch (_) {
    return { ok: false, skipped: true };
  }

  const res = await fetch(`${websiteUrl}/api/sync/student-subjects`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(syncToken ? { 'x-nexus-sync-token': syncToken } : {}),
    },
    body: JSON.stringify({
      schoolCloudId: schoolId,
      academicSession: activeSession,
      term: activeTerm,
      since: lastPullIso,
      rows: localRows.map((r) => ({
        student_id: r.student_id,
        academic_session: r.academic_session || activeSession,
        term: r.term || activeTerm,
        subject: r.subject,
        status: r.status || 'registered',
        confirmed_by: r.confirmed_by || null,
        confirmed_by_role: r.confirmed_by_role || null,
        confirmed_at: r.confirmed_at || null,
        updated_at: r.updated_at || null,
      })),
    }),
    signal: AbortSignal.timeout(20_000),
  });

  if (!res.ok) {
    throw new Error(`student-subjects sync HTTP ${res.status}`);
  }

  const data = await res.json();
  const pulled = Array.isArray(data?.rows) ? data.rows : [];
  if (pulled.length > 0) {
    const getLocal = db.prepare(
      'SELECT id, updated_at, confirmed_at FROM student_subjects WHERE student_id = ? AND subject = ?'
    );
    const updateLocal = db.prepare(`
      UPDATE student_subjects
      SET academic_session = ?, term = ?, status = ?, confirmed_by = ?, confirmed_by_role = ?, confirmed_at = ?, updated_at = ?
      WHERE id = ?
    `);
    const insertLocal = db.prepare(`
      INSERT INTO student_subjects (student_id, subject, academic_session, term, status, confirmed_by, confirmed_by_role, confirmed_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const applyTx = db.transaction(() => {
      for (const r of pulled) {
        if (!r?.student_id || !r?.subject) continue;
        const local = getLocal.get(r.student_id, r.subject);
        const incomingMs = r.updated_at ? Date.parse(r.updated_at) : 0;
        const localMs = local?.updated_at ? Date.parse(local.updated_at) : 0;
        const shouldApply =
          !local ||
          incomingMs > localMs ||
          (incomingMs === localMs && Boolean(r.confirmed_at) && !local.confirmed_at);
        if (!shouldApply) continue;

        if (local) {
          updateLocal.run(
            r.academic_session || activeSession,
            r.term || activeTerm,
            r.status || 'registered',
            r.confirmed_by || null,
            r.confirmed_by_role || null,
            r.confirmed_at || null,
            r.updated_at || new Date().toISOString(),
            local.id
          );
        } else {
          insertLocal.run(
            r.student_id,
            r.subject,
            r.academic_session || activeSession,
            r.term || activeTerm,
            r.status || 'registered',
            r.confirmed_by || null,
            r.confirmed_by_role || null,
            r.confirmed_at || null,
            r.updated_at || new Date().toISOString()
          );
        }
      }
    });
    applyTx();
  }

  if (data?.serverTime) {
    try {
      db.prepare(`
        INSERT INTO app_settings (key, value) VALUES ('student_subjects_last_sync', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(data.serverTime);
    } catch (_) {}
  }

  return { ok: true, applied: data?.applied || 0, pulled: pulled.length };
}

async function syncGradeConfirmationsWithWebsite() {
  const { schoolId, websiteUrl } = getConfig();
  if (!schoolId || !websiteUrl) return { ok: false, skipped: true };

  const db = database.getDb();
  let activeSession = '';
  let activeTerm = '';
  try {
    const cfg = db.prepare("SELECT academic_session, term FROM school_term_config WHERE id = 1").get();
    activeSession = cfg?.academic_session || '';
    activeTerm = cfg?.term || '';
  } catch (_) {}

  let syncToken = '';
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key = 'sync_token'").get();
    syncToken = row?.value || '';
  } catch (_) {}

  let lastPullIso = null;
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key = 'grade_confirmations_last_sync'").get();
    lastPullIso = row?.value || null;
  } catch (_) {}

  let localRows = [];
  try {
    localRows = db.prepare(`
      SELECT student_id, academic_session, term, subject, status, note, score_snapshot, confirmed_by, confirmed_by_role, confirmed_at, updated_at
      FROM student_grade_confirmations
    `).all();
  } catch (_) {
    return { ok: false, skipped: true };
  }

  const res = await fetch(`${websiteUrl}/api/sync/grade-confirmations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(syncToken ? { 'x-nexus-sync-token': syncToken } : {}),
    },
    body: JSON.stringify({
      schoolCloudId: schoolId,
      academicSession: activeSession,
      term: activeTerm,
      since: lastPullIso,
      studentRows: localRows.map((r) => ({
        student_id: r.student_id,
        academic_session: r.academic_session || activeSession,
        term: r.term || activeTerm,
        subject: r.subject,
        status: r.status || 'pending',
        note: r.note || null,
        score_snapshot: r.score_snapshot || null,
        confirmed_by: r.confirmed_by || null,
        confirmed_by_role: r.confirmed_by_role || null,
        confirmed_at: r.confirmed_at || null,
        updated_at: r.updated_at || null,
      })),
    }),
    signal: AbortSignal.timeout(20_000),
  });

  if (!res.ok) {
    throw new Error(`grade-confirmations sync HTTP ${res.status}`);
  }

  const data = await res.json();
  const pulled = Array.isArray(data?.studentRows) ? data.studentRows : [];
  if (pulled.length > 0) {
    const getLocal = db.prepare(`
      SELECT id, status, confirmed_at, updated_at
      FROM student_grade_confirmations
      WHERE student_id = ? AND academic_session = ? AND term = ? AND subject = ?
    `);
    const updateLocal = db.prepare(`
      UPDATE student_grade_confirmations
      SET status = ?, note = ?, score_snapshot = ?, confirmed_by = ?, confirmed_by_role = ?, confirmed_at = ?, updated_at = ?
      WHERE id = ?
    `);
    const insertLocal = db.prepare(`
      INSERT INTO student_grade_confirmations (student_id, academic_session, term, subject, status, note, score_snapshot, confirmed_by, confirmed_by_role, confirmed_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const applyTx = db.transaction(() => {
      for (const r of pulled) {
        if (!r?.student_id || !r?.subject) continue;
        const sess = r.academic_session || activeSession;
        const trm = r.term || activeTerm;
        const local = getLocal.get(r.student_id, sess, trm, r.subject);
        const incomingMs = r.updated_at ? Date.parse(r.updated_at) : 0;
        const localMs = local?.updated_at ? Date.parse(local.updated_at) : 0;
        const shouldApply =
          !local ||
          incomingMs > localMs ||
          (incomingMs === localMs && r.status === 'confirmed' && local.status !== 'confirmed');
        if (!shouldApply) continue;

        if (local) {
          updateLocal.run(
            r.status || 'pending',
            r.note || null,
            r.score_snapshot || null,
            r.confirmed_by || null,
            r.confirmed_by_role || null,
            r.confirmed_at || null,
            r.updated_at || new Date().toISOString(),
            local.id
          );
        } else {
          insertLocal.run(
            r.student_id,
            sess,
            trm,
            r.subject,
            r.status || 'pending',
            r.note || null,
            r.score_snapshot || null,
            r.confirmed_by || null,
            r.confirmed_by_role || null,
            r.confirmed_at || null,
            r.updated_at || new Date().toISOString()
          );
        }
      }
    });
    applyTx();
  }

  if (data?.serverTime) {
    try {
      db.prepare(`
        INSERT INTO app_settings (key, value) VALUES ('grade_confirmations_last_sync', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(data.serverTime);
    } catch (_) {}
  }

  return { ok: true, applied: data?.applied || 0, pulled: pulled.length };
}

async function performSyncCycle() {
  if (isSyncing) return;
  isSyncing = true;
  try {
    // 1. Inbound pull first: reconcile cloud events into local ledger
    const pullRes = await pullPendingSyncEvents();

    // 2. Inbound online admissions pull: ingest accepted web enrollments
    let admissionsRes = { ok: true, skipped: true };
    try {
      admissionsRes = await pullOnlineAdmissions();
    } catch (admErr) {
      console.warn("[Sync Worker] Online admissions pull error (non-fatal):", admErr.message);
    }

    // 2b. Outbound class roster sync: push current classes and arms to website
    try {
      await pushClassesToWebsite();
    } catch (clsErr) {
      console.warn("[Sync Worker] Classes push error (non-fatal):", clsErr.message);
    }

    // 2c. Outbound staff & student roster sync FIRST: push local teachers, allocations, and students to website
    //     so newer Desktop edits are persisted before pulling cloud updates.
    try {
      await pushStaffRosterToWebsite();
    } catch (staffErr) {
      console.warn("[Sync Worker] Staff roster push error (non-fatal):", staffErr.message);
    }

    // 2d. Inbound cloud staff data pull SECOND: reconcile cloud passwords, grades, attendance, ILS, and grading scopes into SQLite
    try {
      await pullStaffGradesFromWebsite();
    } catch (pullErr) {
      console.warn("[Sync Worker] Staff data pull error (non-fatal):", pullErr.message);
    }

    // 2e. Bidirectional student subject registration confirmation sync (LWW)
    try {
      await syncStudentSubjectsWithWebsite();
    } catch (subjErr) {
      console.warn("[Sync Worker] Student subjects sync error (non-fatal):", subjErr.message);
    }

    // 2f. Bidirectional grade confirmation sign-off sync (LWW)
    try {
      await syncGradeConfirmationsWithWebsite();
    } catch (gcErr) {
      console.warn("[Sync Worker] Grade confirmations sync error (non-fatal):", gcErr.message);
    }

    // 3. Outbound push third: push fresh local state (including newly reconciled balances)
    const pushRes = await pushSchoolDelta();

    lastSyncSuccess = new Date().toISOString();
    lastSyncError = null;

    if (mainWindowRef && !mainWindowRef.isDestroyed()) {
      mainWindowRef.webContents.send("sync:status", {
        status: "idle",
        lastSync: lastSyncSuccess,
        error: null
      });
    }
    return { ok: true, push: pushRes, pull: pullRes };
  } catch (err) {
    lastSyncError = err.message;
    console.warn("[Sync Worker] Sync cycle warning:", err.message);
    if (mainWindowRef && !mainWindowRef.isDestroyed()) {
      mainWindowRef.webContents.send("sync:status", {
        status: "error",
        lastSync: lastSyncSuccess,
        error: lastSyncError
      });
    }
    return { ok: false, error: err.message };
  } finally {
    isSyncing = false;
  }
}

function initSyncWorker(mainWindow) {
  mainWindowRef = mainWindow;
}

function startSyncSchedule(intervalMs = 2 * 60 * 1000) {
  const db = database.getDb();
  if (!isCloudEnabled(db)) {
    console.log("[Sync Worker] Cloud Pulse is disabled — sync schedule not started.");
    return;
  }

  if (syncTimer) clearInterval(syncTimer);
  // Run first cycle 10 seconds after app startup
  setTimeout(() => {
    performSyncCycle().catch(() => {});
  }, 10000);

  // Background interval every 5 minutes
  syncTimer = setInterval(() => {
    performSyncCycle().catch(() => {});
  }, intervalMs);
}

function stopSyncSchedule() {
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
}

// ── Cloud Bot QR Poll ─────────────────────────────────────────────────────
// After init-bot triggers the VPS, the VPS calls POST /api/pulse/qr-relay to
// store a 2-minute QR. We poll GET /api/pulse/qr-relay every 3 seconds and
// forward the QR to the renderer so the admin can scan without leaving the app.

let _qrPollTimer = null;
let _statusPollTimer = null;

function stopCloudPolls() {
  if (_qrPollTimer)     { clearInterval(_qrPollTimer);     _qrPollTimer = null; }
  if (_statusPollTimer) { clearInterval(_statusPollTimer); _statusPollTimer = null; }
}

function startCloudStatusPoll(schoolId, apiBase, token) {
  let attempts = 0;
  const MAX = 10; // 10 × 3s = 30s

  _statusPollTimer = setInterval(async () => {
    attempts++;
    if (attempts > MAX) {
      clearInterval(_statusPollTimer);
      _statusPollTimer = null;
      return;
    }
    try {
      const r    = await fetch(`${apiBase}/api/pulse/bot-status?school_id=${schoolId}`,
        { headers: { 'x-nexus-sync-token': token } });
      const json = await r.json();
      if (json.status === 'connected' || json.status === 'CONNECTED') {
        clearInterval(_statusPollTimer);
        _statusPollTimer = null;
        if (mainWindowRef && !mainWindowRef.isDestroyed()) {
          mainWindowRef.webContents.send('cloud-pulse:connected');
          console.log('[Sync Worker] Cloud bot connected — sent cloud-pulse:connected to renderer.');
        }
      } else if (json.status === 'error' || json.status === 'ERROR' || json.status === 'disconnected' || json.status === 'DISCONNECTED') {
        clearInterval(_statusPollTimer);
        _statusPollTimer = null;
        if (mainWindowRef && !mainWindowRef.isDestroyed()) {
          mainWindowRef.webContents.send('cloud-pulse:error', json.status);
          console.log('[Sync Worker] Cloud bot entered error/disconnected state:', json.status);
        }
      }
    } catch (_) {}
  }, 3000);
}

function startCloudQrPoll(db) {
  stopCloudPolls(); // cancel any previous poll cycle

  const schoolId = getSchoolId(db);
  const apiBase  = getApiBase();
  const token    = getSyncToken(db);

  if (!schoolId || !apiBase) {
    console.warn('[Sync Worker] Cannot start QR poll — missing school_id or apiBase.');
    return;
  }

  let attempts      = 0;
  let hadQr         = false; // true once we have seen at least one AWAITING_QR_SCAN
  const MAX_ATTEMPTS = 50;   // 50 × 3s ≈ 150s (slightly beyond 2-min QR TTL)
  // Skip the bot-status short-circuit for the first GRACE_TICKS ticks.
  // Chrome takes 5-15s to load WhatsApp Web and generate a QR after a fresh
  // session wipe. Without this grace period the poll can see a briefly-stale
  // CONNECTED status from the previous session during the destroy/recreate
  // window and stop before the QR is ever generated.
  const GRACE_TICKS = 5; // 5 × 3s = 15s

  console.log('[Sync Worker] Starting cloud QR poll for', schoolId);

  _qrPollTimer = setInterval(async () => {
    attempts++;
    if (attempts > MAX_ATTEMPTS) {
      clearInterval(_qrPollTimer);
      _qrPollTimer = null;
      console.log('[Sync Worker] QR poll timed out — QR was not scanned in time.');
      return;
    }
    try {
      // 1. Check if bot is already connected or errored — but only AFTER the grace period.
      //    During grace we go straight to the QR relay check so a stale
      //    status cannot prematurely stop the poll.
      if (attempts > GRACE_TICKS) {
        try {
          const sRes = await fetch(`${apiBase}/api/pulse/bot-status?school_id=${schoolId}`,
            { headers: { 'x-nexus-sync-token': token } });
          const sJson = await sRes.json();
          if (sJson.status === 'connected' || sJson.status === 'CONNECTED') {
            clearInterval(_qrPollTimer);
            _qrPollTimer = null;
            if (mainWindowRef && !mainWindowRef.isDestroyed()) {
              mainWindowRef.webContents.send('cloud-pulse:connected');
              console.log('[Sync Worker] Cloud bot already connected!');
            }
            return;
          }
          if (sJson.status === 'error' || sJson.status === 'ERROR' || sJson.status === 'disconnected' || sJson.status === 'DISCONNECTED') {
            clearInterval(_qrPollTimer);
            _qrPollTimer = null;
            if (mainWindowRef && !mainWindowRef.isDestroyed()) {
              mainWindowRef.webContents.send('cloud-pulse:error', sJson.status);
              console.log('[Sync Worker] Cloud bot error during QR poll:', sJson.status);
            }
            return;
          }
        } catch (_) {}
      }

      // 2. Poll QR relay
      const r    = await fetch(`${apiBase}/api/pulse/qr-relay?school_id=${schoolId}`,
        { headers: { 'x-nexus-sync-token': token } });
      const json = await r.json();

      if (json.status === 'AWAITING_QR_SCAN' && json.qr) {
        hadQr = true;
        let qrDataUrl = json.qr;
        if (!qrDataUrl.startsWith('data:image/')) {
          try {
            const QRCode = require('qrcode');
            qrDataUrl = await QRCode.toDataURL(json.qr);
          } catch (qrErr) {
            console.error('[Sync Worker] Failed to convert QR string to data URL:', qrErr);
          }
        }
        if (mainWindowRef && !mainWindowRef.isDestroyed()) {
          mainWindowRef.webContents.send('cloud-pulse:qr', qrDataUrl);
        }
      }


      // Note: EXPIRED_OR_NONE alone does NOT mean the QR was scanned.
      // WhatsApp rotates QR codes every ~20s; the bot relays each new one with a
      // fresh 2-min TTL. Keep polling — the status check above (after GRACE_TICKS)
      // detects a real scan via 'connected' state, and MAX_ATTEMPTS caps the loop.

    } catch (_) {}
  }, 3000);
}

async function requestCloudBotInit(db) {
  const schoolId = getSchoolId(db);
  const apiBase  = getApiBase();
  const token    = getSyncToken(db);

  if (!schoolId || !apiBase) {
    console.warn('[Sync Worker] Cannot init cloud bot — missing school_id or apiBase.');
    return { ok: false, error: 'Missing School Cloud ID or API Base URL' };
  }

  console.log('[Sync Worker] Triggering POST /api/pulse/init-bot for', schoolId);
  try {
    const res = await fetch(`${apiBase}/api/pulse/init-bot`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-nexus-sync-token': token,
      },
      body: JSON.stringify({ school_id: schoolId }),
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok && json.ok) {
      console.log('[Sync Worker] Cloud bot init triggered successfully — starting QR poll.');
      startCloudQrPoll(db);
      return { ok: true };
    } else {
      console.warn(`[Sync Worker] init-bot returned ${res.status}:`, json);
      return { ok: false, error: json.error || `HTTP ${res.status}` };
    }
  } catch (err) {
    console.warn('[Sync Worker] Bot init call failed:', err.message);
    return { ok: false, error: err.message };
  }
}

async function checkCloudBotStatus(db) {
  const schoolId = getSchoolId(db);
  const apiBase  = getApiBase();
  const token    = getSyncToken(db);
  if (!schoolId || !apiBase) return { status: 'offline' };
  try {
    const res = await fetch(`${apiBase}/api/pulse/bot-status?school_id=${schoolId}`,
      { headers: { 'x-nexus-sync-token': token } });
    return await res.json();
  } catch (_) {
    return { status: 'offline' };
  }
}

/**
 * Resets the cloud bot session (wipes VPS WhatsApp credentials) then
 * immediately triggers a fresh init so a new QR code is generated.
 * Called by the "Re-pair WhatsApp Number" button in the desktop app.
 */
async function requestCloudBotReset(db) {
  const schoolId = getSchoolId(db);
  const apiBase  = getApiBase();
  const token    = getSyncToken(db);

  if (!schoolId || !apiBase) {
    console.warn('[Sync Worker] Cannot reset cloud bot — missing school_id or apiBase.');
    return { ok: false, error: 'Missing School Cloud ID or API Base URL' };
  }

  console.log('[Sync Worker] Triggering POST /api/pulse/reset-session for', schoolId);
  try {
    const res = await fetch(`${apiBase}/api/pulse/reset-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-nexus-sync-token': token },
      body: JSON.stringify({ school_id: schoolId }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.ok) {
      const msg = json.error || `HTTP ${res.status}`;
      console.warn('[Sync Worker] reset-session failed:', msg);
      return { ok: false, error: msg };
    }
    console.log('[Sync Worker] Session reset OK — triggering fresh init + QR poll.');
    // Give the VPS 1 s to finish cleanup before launching the new session
    await new Promise(r => setTimeout(r, 1000));
    return requestCloudBotInit(db);
  } catch (err) {
    console.warn('[Sync Worker] Bot reset call failed:', err.message);
    return { ok: false, error: err.message };
  }
}

async function activateCloud(options = {}) {
  const db = database.getDb();
  const schoolCloudId = options.schoolCloudId || getSchoolId(db);

  if (!schoolCloudId) {
    throw new Error("Cannot activate Cloud Pulse without a valid School Cloud ID.");
  }

  db.prepare(`
    INSERT OR REPLACE INTO app_settings (key, value)
    VALUES ('cloud_pulse_enabled', 'true')
  `).run();

  if (options.schoolCloudId) {
    db.prepare(`
      INSERT OR REPLACE INTO app_settings (key, value)
      VALUES ('school_cloud_id', ?)
    `).run(options.schoolCloudId);
  }

  // Start sync timer
  startSyncSchedule();

  // Trigger VPS bot initialisation (fire-and-forget — failures don't block sync activation)
  requestCloudBotInit(db).catch((e) => console.warn('[Sync Worker] Auto-init bot warning:', e));

  // Run immediate sync cycle
  const result = await performSyncCycle();
  return { ok: true, syncResult: result };
}

async function deactivateCloud() {
  const db = database.getDb();
  db.prepare(`
    INSERT OR REPLACE INTO app_settings (key, value)
    VALUES ('cloud_pulse_enabled', 'false')
  `).run();

  stopSyncSchedule();

  // Tell the VPS to wipe the WhatsApp session — mirrors removing a linked device.
  // Does NOT call requestCloudBotInit() afterwards; the admin must scan a fresh QR
  // to reactivate, same as re-linking a device on WhatsApp.
  // Local deactivation always completes even if the VPS call fails.
  const schoolId = getSchoolId(db);
  const apiBase  = getApiBase();
  const token    = getSyncToken(db);

  if (schoolId && apiBase) {
    try {
      const res = await fetch(`${apiBase}/api/pulse/reset-session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nexus-sync-token': token
        },
        body: JSON.stringify({ school_id: schoolId }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) {
        console.warn('[Sync Worker] deactivateCloud: reset-session failed —', json.error || `HTTP ${res.status}`);
      } else {
        console.log('[Sync Worker] deactivateCloud: VPS session wiped for', schoolId);
      }
    } catch (err) {
      console.warn('[Sync Worker] deactivateCloud: reset-session call threw —', err.message);
    }
  } else {
    console.warn('[Sync Worker] deactivateCloud: no schoolId/apiBase — skipping VPS reset');
  }

  if (mainWindowRef && !mainWindowRef.isDestroyed()) {
    mainWindowRef.webContents.send("sync:status", {
      status: "disabled",
      lastSync: lastSyncSuccess,
      error: null
    });
  }

  return { ok: true };
}

function getCloudConfig() {
  const db = database.getDb();
  return {
    isEnabled: isCloudEnabled(db),
    schoolCloudId: getSchoolId(db),
    isSyncing,
    lastSyncSuccess,
    lastSyncError
  };
}

function getSyncStatus() {
  return {
    isSyncing,
    lastSyncSuccess,
    lastSyncError
  };
}

/**
 * Register a callback invoked when a PAYMENT_SETTLED cloud event is pulled.
 * Called from main.js with processSuccessfulPayment so the full settlement
 * (fee_transactions + student_fees + WhatsApp receipt) runs on cloud payments.
 * Must be registered BEFORE the first sync cycle fires.
 */
function registerPaymentSettledHandler(fn) {
  _onPaymentSettled = fn;
}

/**
 * Resolves and binds the cloud tenant website URL from school-website API.
 * Can be run on app startup (if unbound) or manually triggered via UI recycle icon.
 */
async function pullWebsiteBinding(force = false) {
  const db = database.getDb();
  const schoolId = getSchoolId(db);
  if (!schoolId) {
    return { ok: false, error: "no_school_id", message: "No local school or license ID found." };
  }

  // If not forced, check if already configured
  if (!force) {
    try {
      const existing = db.prepare("SELECT value FROM app_settings WHERE key = 'school_website_url'").get();
      if (existing && existing.value) {
        return { ok: true, isBound: true, skipped: true, websiteUrl: existing.value };
      }
    } catch (_) {}
  }

  let portalSlug = "";
  try {
    const slugRow = db.prepare("SELECT value FROM app_settings WHERE key = 'portal_slug'").get();
    if (slugRow?.value) portalSlug = slugRow.value;
  } catch (_) {}
  if (!portalSlug) {
    try {
      const sRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_slug'").get();
      if (sRow?.value) portalSlug = sRow.value;
    } catch (_) {}
  }

  // Check candidate portals: env override, local dev (3005), school subdomain, and production root
  let candidateBases = [];
  if (process.env.SCHOOL_WEBSITE_URL) {
    candidateBases.push(process.env.SCHOOL_WEBSITE_URL.trim().replace(/\/+$/, ""));
  }
  candidateBases.push("http://localhost:3005");
  if (portalSlug) {
    candidateBases.push(`https://${portalSlug}.nexusos.com.ng`);
  }
  candidateBases.push("https://crestmont.nexusos.com.ng");

  let boundData = null;

  for (const base of candidateBases) {
    try {
      const endpoint = `${base}/api/sync/binding?school_cloud_id=${encodeURIComponent(schoolId)}${portalSlug ? `&slug=${encodeURIComponent(portalSlug)}` : ''}`;
      const res = await fetch(endpoint, {
        method: "GET",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(3500),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.ok && data.isBound && data.websiteUrl) {
          boundData = data;
          break;
        }
      }
    } catch (_) {
      // Continue to next candidate
    }
  }

  if (boundData && boundData.websiteUrl) {
    if (boundData.slug) {
      persistCanonicalPortalSlug(db, boundData.slug);
    }
    try {
      db.prepare(`
        INSERT OR REPLACE INTO app_settings (key, value)
        VALUES ('school_website_url', ?)
      `).run(boundData.websiteUrl);

      db.prepare(`
        INSERT OR REPLACE INTO app_settings (key, value)
        VALUES ('school_cloud_id', ?)
      `).run(schoolId);
    } catch (dbErr) {
      console.error("[Sync Worker] Failed to save pulled website URL to app_settings:", dbErr);
    }

    console.log(`[Sync Worker] Successfully pulled and bound website URL: ${boundData.websiteUrl} (${boundData.schoolName || ''})`);
    return {
      ok: true,
      isBound: true,
      websiteUrl: boundData.websiteUrl,
      schoolName: boundData.schoolName,
      slug: boundData.slug,
    };
  }

  return {
    ok: true,
    isBound: false,
    schoolId,
    message: `No cloud website is currently bound to school license (${schoolId}). Please bind via /admin/system or sovereign console.`,
  };
}

/**
 * registerReceiptSession — pushes a lightweight transaction receipt record
 * to nexus-api (/api/receipts/register) so the cloud server has the ground-truth
 * amount, student, session, and term in its database.
 * This keeps the parent's WhatsApp receipt URL short, clean, and minimal.
 */
async function registerReceiptSession(db, payload) {
  const schoolId = getSchoolId(db);
  if (!schoolId) return { ok: false, reason: "no_school_id" };
  const syncToken = getSyncToken(db);
  const url = `${getApiBase()}/api/receipts/register`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-nexus-sync-token": syncToken
      },
      body: JSON.stringify({
        school_id: schoolId,
        ...payload
      })
    });
    const json = await res.json();
    return json;
  } catch (err) {
    console.warn("[Sync Worker] registerReceiptSession error (non-fatal):", err.message);
    return { ok: false, error: err.message };
  }
}

module.exports = {
  initSyncWorker,
  registerPaymentSettledHandler,
  pushSchoolDelta,
  pullPendingSyncEvents,
  pullOnlineAdmissions,
  pushClassesToWebsite,
  pushStaffRosterToWebsite,
  pullStaffGradesFromWebsite,
  reconcileStaffPullData,
  reconcileCbtPacks,
  pullCbtBanksFromWebsite,
  gatherSyncPackage,
  dispatchSyncPackage,
  performSyncCycle,
  startSyncSchedule,
  stopSyncSchedule,
  activateCloud,
  deactivateCloud,
  getCloudConfig,
  getSyncStatus,
  startCloudQrPoll,
  requestCloudBotInit,
  requestCloudBotReset,
  checkCloudBotStatus,
  pullWebsiteBinding,
  persistCanonicalPortalSlug,
  getSchoolId,
  registerReceiptSession,
  ensurePeriodSyncColumns,
  getCanonicalActivePeriod,
};


