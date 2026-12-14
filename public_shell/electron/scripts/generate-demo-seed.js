/**
 * generate-demo-seed.js
 * Builds a sanitized, self-contained DMS demo database + identity JSON
 * for baked marketer builds (<= 15 students, <= 5 teachers, zero live PII/tokens).
 */
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const Database = require("better-sqlite3");

const DEFAULT_SRC_DB = path.join(
  process.env.HOME || "",
  "Library/Application Support/NexusSchoolOS/nexus_os.db"
);
const DEFAULT_SRC_IDENTITY = path.join(
  process.env.HOME || "",
  "Library/Application Support/NexusSchoolOS/identity.json"
);

const OUT_DIR = path.resolve(__dirname, "../assets/demo-seed");
const OUT_DB = path.join(OUT_DIR, "demo-seed.sqlite");
const OUT_IDENTITY = path.join(OUT_DIR, "demo-identity.json");

function sha256(val) {
  return crypto.createHash("sha256").update(String(val).trim()).digest("hex");
}

function main() {
  const srcDb = process.argv[2] || DEFAULT_SRC_DB;
  const srcIdentity = process.argv[3] || DEFAULT_SRC_IDENTITY;

  if (!fs.existsSync(srcDb)) {
    throw new Error(`Source DB not found: ${srcDb}`);
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });

  // Copy DB + WAL/SHM to temp path first so we merge WAL cleanly without touching source
  const tmpDb = path.join(OUT_DIR, "_tmp_dms.sqlite");
  for (const suffix of ["", "-wal", "-shm"]) {
    const s = srcDb + suffix;
    const d = tmpDb + suffix;
    if (fs.existsSync(d)) fs.unlinkSync(d);
    if (fs.existsSync(s)) fs.copyFileSync(s, d);
  }

  const db = new Database(tmpDb);
  try {
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.pragma("journal_mode = DELETE");
    db.pragma("foreign_keys = OFF");

    db.transaction(() => {
      // 1. Strip sensitive cloud/license/SMTP/WhatsApp settings
      const stripAppKeys = [
        "nexus_sync_token",
        "school_cloud_id",
        "school_website_url",
        "hardware_id",
        "pulse_security_key",
        "cloud_pulse_enabled",
        "cloud_bootstrap_at",
        "cloud_connected_at",
        "last_desktop_grades_push_at",
        "last_cloud_grades_pull_at",
        "smtp_config",
        "school_logo_url",
        "google_refresh_token",
        "paystack_subaccount_code",
        "paystack_secret",
      ];
      const delApp = db.prepare("DELETE FROM app_settings WHERE key = ?");
      for (const k of stripAppKeys) delApp.run(k);

      const upsertApp = db.prepare(
        "INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      );
      upsertApp.run("school_email", "demo@nexusos.com.ng");
      upsertApp.run("school_phone", "08000000000");
      upsertApp.run("portal_slug", "dms-demo");
      upsertApp.run("school_slug", "dms-demo");
      upsertApp.run("cloud_pulse_enabled", "false");

      const stripSysKeys = [
        "_sys_standalone_last_checkin",
        "_sys_activation_token",
        "_sys_activation_pending_since",
        "_sys_registration_ts",
        "_sys_last_run",
      ];
      const delSys = db.prepare("DELETE FROM system_settings WHERE key = ?");
      for (const k of stripSysKeys) delSys.run(k);

      const upsertSys = db.prepare(
        "INSERT INTO system_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      );
      upsertSys.run("_sys_demo_seed", "true");
      upsertSys.run("_sys_is_activated", "true");

      // 2. Clear transient / device / log / payment tables
      const tablesToClear = [
        "devices",
        "connected_devices",
        "revoked_devices",
        "pending_pulse_messages",
        "fee_pulse_logs",
        "sync_logs",
        "cloud_sync_queue",
        "activity_log",
        "audit_logs",
        "pairing_pins",
        "bank_accounts",
        "fee_transactions",
        "cbt_answers",
        "cbt_tokens",
        "cbt_batches",
        "cbt_exams",
        "cbt_external_candidates",
      ];
      for (const tbl of tablesToClear) {
        const exists = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
          .get(tbl);
        if (exists) db.prepare(`DELETE FROM "${tbl}"`).run();
      }

      // 3. Enforce <= 15 students and sanitize PII + ensure valid DOB for CBT 2FA
      const students = db.prepare("SELECT id, dob FROM students ORDER BY id ASC").all();
      const keptStudents = students.slice(0, 15);
      if (students.length > 15) {
        const dropIds = students.slice(15).map((s) => s.id);
        const delStu = db.prepare("DELETE FROM students WHERE id = ?");
        for (const id of dropIds) delStu.run(id);
      }

      const updStu = db.prepare(`
        UPDATE students
        SET parent_phone = ?,
            parent_phone_2 = NULL,
            parent_email = ?,
            parent_name = ?,
            address = 'Plot 12 Demo Way, Abuja',
            dob = COALESCE(NULLIF(TRIM(dob), ''), ?)
        WHERE id = ?
      `);
      keptStudents.forEach((s, idx) => {
        const num = String(idx + 1).padStart(2, "0");
        const dummyDob = `2011-05-${String(10 + (idx % 18)).padStart(2, "0")}`;
        updStu.run(
          `080000000${num}`,
          `parent${idx + 1}@demo.nexus`,
          `Demo Parent ${idx + 1}`,
          dummyDob,
          s.id
        );
      });

      // 4. Enforce <= 5 teachers and sanitize phone/email
      const teachers = db.prepare("SELECT id FROM teachers ORDER BY id ASC").all();
      const keptTeachers = teachers.slice(0, 5);
      if (teachers.length > 5) {
        const dropIds = teachers.slice(5).map((t) => t.id);
        const delTch = db.prepare("DELETE FROM teachers WHERE id = ?");
        for (const id of dropIds) delTch.run(id);
      }
      const updTch = db.prepare(
        "UPDATE teachers SET phone = ?, email = ? WHERE id = ?"
      );
      keptTeachers.forEach((t, idx) => {
        const num = String(idx + 1).padStart(2, "0");
        updTch.run(`080000010${num}`, `teacher${idx + 1}@demo.nexus`, t.id);
      });

      // 5. Reset admin_users to clean demo accounts (PIN: 1234)
      db.prepare("DELETE FROM admin_users").run();
      const pinHash = sha256("1234");
      const insAdmin = db.prepare(`
        INSERT INTO admin_users (username, secret_hash, auth_type, role_level, phone, recovery_question, recovery_answer_hash, recovery_email, totp_secret, totp_enabled)
        VALUES (?, ?, 'pin', ?, '', '', '', '', NULL, 0)
      `);
      insAdmin.run("dms-demo", pinHash, 9);
      insAdmin.run("principal", pinHash, 7);

      // 6. Seed 1 sample CBT bank (10 questions) if none exist
      const bankCount = db.prepare("SELECT COUNT(*) AS c FROM cbt_question_banks").get().c;
      if (bankCount === 0) {
        const bankRes = db
          .prepare(
            "INSERT INTO cbt_question_banks (name, subject, class_category, description) VALUES (?, ?, ?, ?)"
          )
          .run(
            "JSS 1 Mathematics Demo Bank",
            "Mathematics",
            "JSS 1",
            "Preloaded sample questions for CBT Arena demonstrations"
          );
        const bankId = bankRes.lastInsertRowid;
        const sampleQuestions = [
          ["What is 15 × 4?", "45", "50", "60", "75", "C"],
          ["Simplify: 3/4 + 1/4", "1/2", "1", "3/8", "2", "B"],
          ["Find the perimeter of a square of side 7 cm.", "14 cm", "21 cm", "28 cm", "49 cm", "C"],
          ["What is 25% of 200?", "25", "40", "50", "100", "C"],
          ["Solve for x: 2x + 6 = 14", "2", "4", "6", "8", "B"],
          ["How many degrees are in a right angle?", "45°", "90°", "180°", "360°", "B"],
          ["What is the value of 3² + 4²?", "7", "12", "25", "49", "C"],
          ["Convert 0.75 to a fraction in lowest terms.", "3/4", "7/10", "3/5", "4/5", "A"],
          ["What is the LCM of 6 and 8?", "12", "16", "24", "48", "C"],
          ["If a triangle has angles 60° and 70°, what is the third angle?", "40°", "50°", "60°", "70°", "B"],
        ];
        const insQ = db.prepare(`
          INSERT INTO cbt_questions (bank_id, question_text, option_a, option_b, option_c, option_d, correct_option, marks)
          VALUES (?, ?, ?, ?, ?, ?, ?, 1)
        `);
        for (const q of sampleQuestions) {
          insQ.run(bankId, q[0], q[1], q[2], q[3], q[4], q[5]);
        }
      }

      // 7. Build sanitized identity JSON
      let identity = {
        name: "Dapson Memorial Schools",
        portalSlug: "dms-demo",
        themePrimary: "#1A237E",
        themeSecondary: "#00E5FF",
        logoBase64: null,
        address: "Plot 12 Demo Way, Abuja",
        motto: "Excellence in everything",
        signature: "",
      };

      if (fs.existsSync(srcIdentity)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(srcIdentity, "utf8"));
          identity = {
            ...parsed,
            name: parsed.name || "Dapson Memorial Schools",
            portalSlug: "dms-demo",
            phone: "08000000000",
            email: "demo@nexusos.com.ng",
          };
        } catch (_) {}
      } else {
        const row = db.prepare("SELECT value FROM app_settings WHERE key = 'school_identity'").get();
        if (row?.value) {
          try {
            const parsed = JSON.parse(row.value);
            identity = {
              ...parsed,
              portalSlug: "dms-demo",
              phone: "08000000000",
              email: "demo@nexusos.com.ng",
            };
          } catch (_) {}
        }
      }

      upsertApp.run("school_identity", JSON.stringify(identity));
      fs.writeFileSync(OUT_IDENTITY, JSON.stringify(identity, null, 2));
    })();

    db.pragma("foreign_keys = ON");
    db.exec("VACUUM");
  } finally {
    db.close();
  }

  if (fs.existsSync(OUT_DB)) fs.unlinkSync(OUT_DB);
  fs.renameSync(tmpDb, OUT_DB);
  for (const suffix of ["-wal", "-shm"]) {
    if (fs.existsSync(tmpDb + suffix)) fs.unlinkSync(tmpDb + suffix);
  }

  const stat = fs.statSync(OUT_DB);
  console.log(`✅ Generated sanitized DMS demo seed at ${OUT_DB} (${(stat.size / 1024 / 1024).toFixed(2)} MB)`);
  console.log(`✅ Generated sanitized DMS identity at ${OUT_IDENTITY}`);
}

main();
