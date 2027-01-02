// ═══════════════════════════════════════════════════════════════════════════════
// Nexus Pulse Bot — Stateful Conversation Engine
// ═══════════════════════════════════════════════════════════════════════════════
"use strict";

const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");
const { database } = require("@nexus/engine");
const path = require("path");
const os   = require("os");
const fs   = require("fs");
const QRCode = require("qrcode");
const paystackService = require("./paystack-service");
const { calculatePaystackCharge, calculatePaymentBreakdown, getHostedCheckoutSplitParams, formatNaira } = require("./src/lib/paystackUtils");
const { buildClassCandidates } = require("./src/lib/fee-calculator");
const { BotLoopGuard } = require("./src/lib/botLoopGuard");

const localLoopGuard = new BotLoopGuard();

// Suppress Puppeteer "Execution context was destroyed" noise that fires
// when WhatsApp LOGOUT causes a page navigation mid-inject. This is expected
// and harmless — the bot self-recovers by clearing the stale auth.
process.on("unhandledRejection", (reason) => {
  if (reason?.message?.includes("Execution context was destroyed")) return;
  if (reason?.message?.includes("Session closed")) return;
  console.error("[Pulse Bot] Unhandled rejection:", reason);
});

// ─── Module-level WA client state ─────────────────────────────────────────────
let client          = null;
let mainWindowRef   = null;
let isReady         = false;
let qrCodeData      = null;
let _authPath       = null; // set when startPulse() runs
let _initInProgress = false; // true while client.initialize() is pending
let _cloudBotActive = false; // true when cloud VPS bot is connected and handling replies

// ─── Conversation Session Manager ─────────────────────────────────────────────
// Key: last-10-digit phone string  |  Value: Session object
const sessions = new Map();
const SESSION_TTL_MS = 5 * 60 * 1000; // 5 minutes inactivity

// ─── JID → Phone Resolution Cache ─────────────────────────────────────────────
// Keyed by raw JID string (msg.from). Avoids re-running the 4-strategy async
// resolution (200 ms – 5 s) on every subsequent message from the same contact.
// Lives for the lifetime of the bot session — cleared on destroyPulse().
const _jidPhoneCache = new Map();



const STATE = Object.freeze({
  MENU:                    "MENU",
  SCOPE:                   "SCOPE",
  TERM_SELECT:             "TERM_SELECT",
  AWAITING_RECEIPT:        "AWAITING_RECEIPT",
  AWAITING_PAYMENT_OPTION: "AWAITING_PAYMENT_OPTION",
  AWAITING_ONLINE_OPTION:  "AWAITING_ONLINE_OPTION",
  AWAITING_PARTIAL_PLAN:   "AWAITING_PARTIAL_PLAN",
  AWAITING_CUSTOM_AMOUNT:  "AWAITING_CUSTOM_AMOUNT",
  AWAITING_EMAIL_INPUT:    "AWAITING_EMAIL_INPUT",
  AWAITING_PAYMENT_CHANNEL:"AWAITING_PAYMENT_CHANNEL",
  AWAITING_EXTRAS_SELECTION: "AWAITING_EXTRAS_SELECTION",
});

function createSession(students, termConfig, schoolName, parentPhone = null) {
  return {
    state: STATE.MENU,
    students,
    termConfig,
    schoolName,
    parentPhone,
    pendingPinCode: null,
    accessCheck: null,
    menuChoice: null, // 'result' | 'attendance' | 'fees'
    scope: null,      // 'term' | 'year' | 'specific'
    timeoutId: null,
  };
}

function getSession(key) {
  return sessions.get(key) ?? null;
}

function setSession(key, session) {
  _clearTimeout(key);
  session.timeoutId = setTimeout(() => sessions.delete(key), SESSION_TTL_MS);
  sessions.set(key, session);
}

function clearSession(key) {
  _clearTimeout(key);
  sessions.delete(key);
}

function _clearTimeout(key) {
  const existing = sessions.get(key);
  if (existing?.timeoutId) clearTimeout(existing.timeoutId);
}

// ─── WhatsApp Client Lifecycle ─────────────────────────────────────────────────
const _readyHandlers = new Set();

function initPulseBot(mainWindow) {
  mainWindowRef = mainWindow;
}

/**
 * Registers a main-process callback invoked whenever the local WhatsApp bot
 * transitions to the `ready` state. Returns an unsubscribe function.
 */
function onBotReady(handler) {
  if (typeof handler === "function") {
    _readyHandlers.add(handler);
  }
  return () => _readyHandlers.delete(handler);
}

function sendStatus(status, data = null) {
  if (mainWindowRef) {
    mainWindowRef.webContents.send("pulse-status", { status, data });
  }
}

async function startPulse() {
  if (client) {
    console.log("[Pulse Bot] Client already exists. Returning current state.");
    if (qrCodeData && !isReady) sendStatus("qr", qrCodeData);
    else if (isReady) sendStatus("ready");
    return;
  }

  console.log("[Pulse Bot] Starting...");
  sendStatus("starting");
  // Re-broadcast "starting" after 900 ms — covers the tight window where the
  // renderer's onPulseStatus listener registers just after the first event
  // fires (e.g. auto-start triggered milliseconds before React mounts fully).
  setTimeout(() => {
    if (client && !isReady) sendStatus("starting");
  }, 900);

  // ── Resolve Chromium path for packaged Electron app ───────────────────────
  // Strategy (in priority order):
  //   1. Dynamic `which` lookup — finds any PATH-visible install (apt, brew, .deb)
  //   2. Static snap paths — Electron's restricted PATH excludes /snap/bin on Linux
  //   3. Mac static paths — `which` covers most cases but static is a reliable fallback
  //   4. Windows static paths — `which` not available on win32
  //   5. Puppeteer bundled Chromium — dev only; unreliable inside asar
  function resolveChromiumPath() {
    const { execSync } = require("child_process");

    // Stage 1 — dynamic `which` lookup (covers PATH-visible installs on Linux + Mac)
    const whichCandidates = {
      linux:  ["google-chrome-stable", "google-chrome", "chromium-browser", "chromium"],
      darwin: ["google-chrome", "chromium"],
      win32:  [],
    }[process.platform] ?? [];

    for (const bin of whichCandidates) {
      try {
        const p = execSync(`which ${bin} 2>/dev/null`, { encoding: "utf8" }).trim();
        if (p && fs.existsSync(p)) {
          console.log(`[Pulse Bot] Using system Chrome (which): ${p}`);
          return p;
        }
      } catch (_) {}
    }

    // Stage 2 — static Linux paths (native deb/apt first, then snap fallbacks)
    if (process.platform === "linux") {
      const linuxPaths = [
        "/usr/bin/google-chrome-stable",
        "/usr/bin/google-chrome",
        "/usr/bin/chromium-browser",
        "/usr/bin/chromium",
        "/snap/bin/chromium",
        "/var/lib/snapd/snap/bin/chromium",
      ];
      for (const p of linuxPaths) {
        if (fs.existsSync(p)) {
          console.log(`[Pulse Bot] Using system Chrome (static): ${p}`);
          return p;
        }
      }
    }

    // Stage 3 — Mac static fallback (for cases where `which` yields nothing)
    if (process.platform === "darwin") {
      const macPaths = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
      ];
      for (const p of macPaths) {
        if (fs.existsSync(p)) {
          console.log(`[Pulse Bot] Using system Chrome (static): ${p}`);
          return p;
        }
      }
    }

    // Stage 4 — Windows static paths
    if (process.platform === "win32") {
      const winPaths = [
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      ];
      for (const p of winPaths) {
        if (fs.existsSync(p)) {
          console.log(`[Pulse Bot] Using system Chrome (static): ${p}`);
          return p;
        }
      }
    }

    // Stage 5 — Puppeteer bundled Chromium (dev only; unreliable in packaged asar)
    try {
      const puppeteer = require("puppeteer");
      const chromePath = puppeteer.executablePath();
      if (chromePath && fs.existsSync(chromePath)) {
        console.log(`[Pulse Bot] Using Puppeteer Chromium: ${chromePath}`);
        return chromePath;
      }
    } catch (_) {}

    console.warn("[Pulse Bot] No Chromium found on this machine.");
    return undefined;
  }

  const chromiumPath = resolveChromiumPath();

  _authPath = path.join(os.homedir(), ".nexus_pulse_auth");
  
  // Clean any stale Chromium locks left by crashed or abruptly closed sessions
  function clearStaleLocks(dir) {
    try {
      if (!fs.existsSync(dir)) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          clearStaleLocks(fullPath);
        } else if (
          entry.name.startsWith("Singleton") ||
          entry.name === "DevToolsActivePort" ||
          entry.name === "lockfile" ||
          entry.name.endsWith(".lock")
        ) {
          try { fs.unlinkSync(fullPath); } catch (_) {}
        }
      }
    } catch (_) {}
  }
  clearStaleLocks(_authPath);

  const MODERN_CHROME_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

  try {
    client = new Client({
      authStrategy: new LocalAuth({ dataPath: _authPath }),
      userAgent: MODERN_CHROME_UA,
      puppeteer: {
        headless: true,
        executablePath: chromiumPath,
        protocolTimeout: 120000, // 120 s — prevents Runtime.callFunctionOn timeout on slow machines
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-dev-shm-usage",
          "--no-first-run",
          "--no-default-browser-check",
          `--user-agent=${MODERN_CHROME_UA}`,
        ],
      },
    });

    client.on("qr", async (qr) => {
      console.log("[Pulse Bot] QR RECEIVED");
      try {
        const qrDataUrl = await QRCode.toDataURL(qr);
        qrCodeData = qrDataUrl;
        isReady = false;
        sendStatus("qr", qrDataUrl);
      } catch (err) {
        console.error("[Pulse Bot] Failed to generate QR data URL:", err);
      }
    });

    client.on("ready", async () => {
      console.log("[Pulse Bot] Client is ready!");
      isReady = true;
      qrCodeData = null;
      await ensureLidSafetyPatch(client);
      sendStatus("ready");

      for (const handler of _readyHandlers) {
        try {
          Promise.resolve(handler()).catch((err) => {
            console.error("[Pulse Bot] Ready handler error:", err);
          });
        } catch (err) {
          console.error("[Pulse Bot] Ready handler sync error:", err);
        }
      }

      // Guard against WhatsApp Web silently reloading its page (version pushes,
      // service-worker restarts). When the frame detaches, pupPage.evaluate calls
      // throw "Attempted to use detached Frame". Reset isReady immediately so the
      // next outbound call gets a clean "bot is reconnecting" error instead of
      // a raw Puppeteer frame ID in the user-facing dialog.
      try {
        client.pupPage.once('close', () => {
          console.warn('[Pulse Bot] WhatsApp Web page closed — marking disconnected and cleaning up.');
          if (isReady) { isReady = false; destroyPulse(); }
        });
      } catch (_) {}
    });

    client.on("authenticated", () => {
      console.log("[Pulse Bot] Authenticated");
      sendStatus("authenticated");
    });

    client.on("auth_failure", (reason) => {
      console.error("[Pulse Bot] Authentication failure", reason);
      sendStatus("error", "Authentication failed. Please restart the bot.");
      destroyPulse();
    });

    client.on("disconnected", (reason) => {
      console.log("[Pulse Bot] Disconnected:", reason);
      const userMsg = reason === "LOGOUT"
        ? "WhatsApp session was logged out. Click \"Start Bot\" to scan a fresh QR."
        : null;
      sendStatus("disconnected", userMsg);

      if (reason === "LOGOUT" && _authPath) {
        // Clear the stale LocalAuth folder so next start shows a fresh QR
        try {
          if (fs.existsSync(_authPath)) {
            fs.rmSync(_authPath, { recursive: true, force: true });
            console.log("[Pulse Bot] Stale auth session cleared — next start will show QR.");
          }
        } catch (clearErr) {
          console.error("[Pulse Bot] Could not clear stale auth:", clearErr.message);
        }
      }

      // Delay destroy so client.initialize() can settle before Puppeteer tears down
      const delay = _initInProgress ? 3000 : 0;
      setTimeout(() => destroyPulse(), delay);
    });

    client.on("message", async (msg) => {
      try {
        await handleMessage(msg);
      } catch (err) {
        console.error("[Pulse Bot] Unhandled error in handleMessage:", err);
      }
    });

    client.on("message_ack", async (msg, ack) => {
      try {
        const waId = msg?.id?._serialized;
        if (!waId) return;
        const db = database.getDb();
        if (!db) return;

        let status = null;
        let deliveredAt = null;
        let readAt = null;

        if (ack === 1) {
          status = 'SENT_OFFLINE';
        } else if (ack === 2) {
          status = 'DELIVERED';
          deliveredAt = new Date().toISOString();
        } else if (ack >= 3) {
          status = 'READ';
          readAt = new Date().toISOString();
        }

        if (status) {
          if (status === 'READ') {
            db.prepare(`
              UPDATE fee_pulse_logs
              SET ack_level = MAX(ack_level, ?),
                  status = 'READ',
                  read_at = COALESCE(read_at, ?)
              WHERE wa_message_id = ?
            `).run(ack, readAt, waId);
          } else if (status === 'DELIVERED') {
            db.prepare(`
              UPDATE fee_pulse_logs
              SET ack_level = MAX(ack_level, ?),
                  status = CASE WHEN status = 'READ' THEN 'READ' ELSE 'DELIVERED' END,
                  delivered_at = COALESCE(delivered_at, ?)
              WHERE wa_message_id = ?
            `).run(ack, deliveredAt, waId);
          } else if (status === 'SENT_OFFLINE') {
            db.prepare(`
              UPDATE fee_pulse_logs
              SET ack_level = MAX(ack_level, ?),
                  status = CASE WHEN status IN ('READ', 'DELIVERED') THEN status ELSE 'SENT_OFFLINE' END
              WHERE wa_message_id = ?
            `).run(ack, waId);
          }
        }
      } catch (err) {
        // Table may not exist yet or defensive catch
      }
    });

    _initInProgress = true;
    try {
      await client.initialize();
    } finally {
      _initInProgress = false;
    }
  } catch (err) {
    _initInProgress = false;
    // Chromium not installed — surface a specific actionable modal in the UI
    const isChromiumMissing =
      err?.message?.includes("Could not find Chrome") ||
      err?.message?.includes("Failed to launch the browser process");
    if (isChromiumMissing) {
      console.warn("[Pulse Bot] Chromium not found — prompting user to install.");
      sendStatus("error", "__CHROMIUM_MISSING__");
      // Null out the partially-constructed client so the 900ms deferred
      // sendStatus("starting") timeout does not fire (condition: client && !isReady).
      // Also ensures getPulseStatus() returns "disconnected" so the next
      // "Start Bot" click can re-enter startPulse() cleanly.
      client = null;
      return;
    }
    // Suppress context-destroyed noise from LOGOUT — handled by disconnected event
    if (!err?.message?.includes("Execution context was destroyed") &&
        !err?.message?.includes("Session closed")) {
      console.error("[Pulse Bot] Failed to initialize:", err);
      sendStatus("error", err.message);
    }
    destroyPulse();
  }
}

async function destroyPulse() {
  if (client) {
    try { await client.destroy(); } catch (e) {
      console.error("[Pulse Bot] Error destroying client", e);
    }
    client = null;
  }
  isReady = false;
  qrCodeData = null;
  _jidPhoneCache.clear(); // Flush the resolution cache on disconnect
  sendStatus("disconnected");
}

// ─── Phone Number Resolution ───────────────────────────────────────────────────
// whatsapp-web.js LIDs (Linked Device IDs) look like long numbers starting with
// 5, 6, or 7 (e.g., 66267268534294). We detect and reject these in favour of
// the actual E.164 phone number via multiple fallback strategies.
//
// Results are cached by JID so returning contacts resolve instantly (O(1))
// instead of paying the 200 ms – 5 s puppeteer IPC cost on every message.

async function resolvePhoneNumber(msg) {
  const fromJid = msg.from || "";

  // ── Fast path: cache hit ──────────────────────────────────────────────────
  const cached = _jidPhoneCache.get(fromJid);
  if (cached) {
    console.log(`[Pulse Bot] Phone resolved via cache for JID: ${fromJid}`);
    return cached;
  }

  try {
    let resolved = null;

    // Strategy 1: Standard Consumer JID (@c.us) — sender phone is directly in the JID
    if (fromJid.includes("@c.us")) {
      const extracted = fromJid.split("@")[0].split(":")[0];
      if (isLikelyPhone(extracted)) {
        console.log("[Pulse Bot] Phone resolved via @c.us JID");
        resolved = extracted;
      }
    }

    // Strategy 2: Linked Identity (@lid) — opaque device ID, requires resolution to PN (@c.us)
    if (!resolved && fromJid.includes("@lid")) {
      // 2a. Check if contact model already has the resolved PN wid in id._serialized
      try {
        const contact = await msg.getContact();
        const contactJid = contact?.id?._serialized || "";
        if (contactJid.includes("@c.us")) {
          const extracted = contactJid.split("@")[0].split(":")[0];
          if (isLikelyPhone(extracted)) {
            console.log("[Pulse Bot] Phone resolved via contact.id @c.us");
            resolved = extracted;
          }
        }
      } catch (cErr) {
        console.warn("[Pulse Bot] contact fetch failed:", cErr.message);
      }

      // 2b. Explicit LID -> PN resolution via whatsapp-web.js enforceLidAndPnRetrieval
      if (!resolved && client && typeof client.getContactLidAndPhone === "function") {
        try {
          const cleanLid = fromJid.split(":")[0].split("@")[0] + "@lid";
          const pairs = await client.getContactLidAndPhone([cleanLid]);
          const pnJid = pairs?.[0]?.pn || "";
          if (pnJid.includes("@c.us")) {
            const extracted = pnJid.split("@")[0].split(":")[0];
            if (isLikelyPhone(extracted)) {
              console.log("[Pulse Bot] Phone resolved via getContactLidAndPhone");
              resolved = extracted;
            }
          }
        } catch (lidErr) {
          console.warn("[Pulse Bot] getContactLidAndPhone failed:", lidErr.message);
        }
      }
    }

    // Strategy 3: Fallback via contact.number — ONLY permitted if neither message nor contact is @lid
    if (!resolved) {
      try {
        const contact = await msg.getContact();
        const contactJid = contact?.id?._serialized || "";
        if (!fromJid.includes("@lid") && !contactJid.includes("@lid") && contact?.number) {
          if (isLikelyPhone(contact.number)) {
            console.log("[Pulse Bot] Phone resolved via fallback contact.number");
            resolved = contact.number;
          }
        }
      } catch (_) {}
    }

    if (!resolved) {
      console.warn("[Pulse Bot] All resolution strategies exhausted.", {
        from: fromJid,
      });
      return null;
    }

    // ── Cache the resolved phone so future messages from this JID are instant
    _jidPhoneCache.set(fromJid, resolved);
    return resolved;

  } catch (err) {
    console.error("[Pulse Bot] resolvePhoneNumber failed:", err);
    return null;
  }
}

/**
 * Returns true only for real phone numbers in E.164, Nigerian local, or 10-digit
 * bare format (7–15 digits in E.164 standard; we require 10–15 digits).
 */
function isLikelyPhone(value) {
  if (!value) return false;
  const digits = String(value).replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) return false;
  return true;
}

/**
 * Reduces any phone format to the last 10 significant digits for DB matching:
 *   +2347066324306  → 7066324306
 *    07066324306    → 7066324306
 *      7066324306   → 7066324306
 */
function getMatchableDigits(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : null;
}

/**
 * Returns every student whose parent_phone OR parent_phone_2 normalises to
 * the same last-10 significant digits as `matchable`. Handles every real-world
 * storage format:
 *   +2348012345678  •  08012345678  •  8012345678
 *   +234-801-234-5678  •  234 801 234 5678  (with spaces / dashes)
 * i.e. any phone that, after stripping non-digits, ends with the same 10 digits.
 *
 * Two columns are fetched beyond the basics so a single call satisfies both
 * the inbox-logging path (needs parent_name) and the session-creation path
 * (needs class_name / class_arm).
 */
function findStudentsByPhone(db, matchable) {
  if (!matchable) return [];
  // Fetch all students that have at least a primary parent_phone.
  // parent_phone_2 may be NULL on older rows — COALESCE to '' so the filter is safe.
  // Typical school DB is ≤5 000 rows — JS-side filter is fast (<1 ms).
  const candidates = db.prepare(
    `SELECT id, name, class_name, class_arm, parent_name, parent_phone,
            COALESCE(parent_phone_2, '') AS parent_phone_2
       FROM students
      WHERE parent_phone IS NOT NULL AND parent_phone != ''`
  ).all();
  return candidates.filter(s =>
    getMatchableDigits(s.parent_phone) === matchable ||
    (s.parent_phone_2 && getMatchableDigits(s.parent_phone_2) === matchable)
  );
}

// ─── Formatting Helpers ────────────────────────────────────────────────────────
const DIV = "";

function gradeColor(score) {
  if (score >= 70) return "🟢";
  if (score >= 60) return "🟡";
  if (score >= 50) return "🟠";
  return "🔴";
}

function gradeLetter(avg) {
  if (avg >= 70) return "A";
  if (avg >= 60) return "B";
  if (avg >= 50) return "C";
  if (avg >= 45) return "D";
  return "F";
}

function attendanceEmoji(pct) {
  if (pct === null) return "⚪";
  if (pct >= 75) return "🟢";
  if (pct >= 50) return "🟡";
  return "🔴";
}

function formatDate(dateStr) {
  // Expects YYYY-MM-DD. Formats to e.g. "Mon, 05 Jan"
  if (!dateStr) return dateStr;
  try {
    const d = new Date(dateStr);
    return d.toLocaleDateString("en-NG", { weekday: "short", day: "2-digit", month: "short" });
  } catch {
    return dateStr;
  }
}

// ─── Menu Builders & Intent Detection ──────────────────────────────────────────
function detectIntent(text) {
  if (!text) return 'UNKNOWN';
  const clean = text.toLowerCase().trim();

  if (/\b(transcript|statement\s+of\s+results?|certificate|testimonial|transfer\s+clearance|clearance\s+letter)\b/.test(clean)) return 'DOCUMENTS';
  if (/\b(fee|fees|pay|payment|billed|balance|owing|tuition|cost)\b/.test(clean)) return 'FEES';
  if (/\b(news|announcements?|notice|ptas?|updates?)\b/.test(clean)) return 'NEWS';
  if (/\b(policy|policies|rules?|faqs?|resumption|calendar|term date|dates?)\b/.test(clean)) return 'POLICIES';
  if (/\b(result|grade|score|report|card|performance)\b/.test(clean)) return 'RESULTS';
  if (/\b(attendance|absent|present|truancy)\b/.test(clean)) return 'ATTENDANCE';
  if (/\b(extra|extras|uniform|books?|excursion|supplies)\b/.test(clean)) return 'EXTRAS';
  if (/\b(menu|options|help|start|hello|hi)\b/.test(clean)) return 'MENU';

  return 'UNKNOWN';
}

function buildMainMenu(schoolName) {
  return (
    `🎓 *${schoolName} — Parent Portal*\n${DIV}\n` +
    `Hello! How can I help you today?\n\n` +
    `*1.* 📊 Academic Results\n` +
    `*2.* 📅 Attendance Record\n` +
    `*3.* 💳 Fee Status & Pay Online\n` +
    `*4.* 🧩 Optional Extras (Uniforms, Books & Materials)\n` +
    `*5.* 📢 School News & Announcements\n` +
    `*6.* 📋 School Policies & Resumption Calendar\n` +
    `*7.* 📜 Official Transcripts, Statements & Certificates\n\n` +
    `_Reply with 1–7, or type any question naturally._`
  );
}

function buildScopeMenu(menuChoice, termConfig, accessCheck = null) {
  const icons = { result: "📊", attendance: "📅", fees: "💳" };
  const labels = { result: "Results", attendance: "Attendance", fees: "Fee Status" };
  const quotaNote =
    menuChoice === "result" &&
    accessCheck &&
    !accessCheck.pin_valid &&
    Number(accessCheck.free_quota_remaining || 0) > 0 &&
    accessCheck.granted_term
      ? `\n\n🎟️ _Complimentary access (${accessCheck.free_quota_remaining} check${accessCheck.free_quota_remaining === 1 ? "" : "s"} left) covers *${accessCheck.granted_term}* (${accessCheck.granted_session || termConfig.academic_session})._`
      : "";
  return (
    `${icons[menuChoice]} *${labels[menuChoice]} — Select Period*\n${DIV}\n` +
    `*1.* Current Term _(${termConfig.term}, ${termConfig.academic_session})_\n` +
    `*2.* Full Academic Year _(${termConfig.academic_session})_\n` +
    `*3.* Choose a specific term\n\n` +
    `_Reply with 1, 2, or 3._` +
    quotaNote
  );
}

function buildTermMenu() {
  return (
    `📅 *Select Term*\n${DIV}\n` +
    `*1.* First Term\n` +
    `*2.* Second Term\n` +
    `*3.* Third Term\n\n` +
    `_Reply with 1, 2, or 3._`
  );
}

// ─── Official Documents Website-Only Redirect ─────────────────────────────────
function detectRequestedDocType(text) {
  const clean = String(text || "").toLowerCase();
  if (/statement/.test(clean)) return "statement_of_results";
  if (/certificate|testimonial|clearance/.test(clean)) return "certificate";
  return "transcript";
}

function resolveSchoolWebsiteUrl(db) {
  try {
    const raw = db?.prepare?.("SELECT value FROM app_settings WHERE key = 'school_website_url'")?.get?.()?.value;
    if (raw && /^https?:\/\//i.test(String(raw).trim())) {
      return String(raw).trim().replace(/\/+$/, "");
    }
    const slug =
      db?.prepare?.("SELECT value FROM app_settings WHERE key = 'portal_slug'")?.get?.()?.value ||
      db?.prepare?.("SELECT value FROM app_settings WHERE key = 'school_slug'")?.get?.()?.value ||
      db?.prepare?.("SELECT value FROM app_settings WHERE key = 'school_cloud_id'")?.get?.()?.value ||
      "portal";
    return `https://sch.nexusos.com.ng/${String(slug).trim() || "portal"}`;
  } catch (_) {
    return "https://sch.nexusos.com.ng/portal";
  }
}

function buildOfficialDocumentRedirectMessage(schoolName, websiteUrl, docType = "transcript", studentId = null) {
  const labels = {
    transcript: "Official Academic Transcript",
    statement_of_results: "Cumulative Statement of Results",
    certificate: "Certificate / Testimonial / Transfer Clearance",
  };
  const base = String(websiteUrl || "https://sch.nexusos.com.ng/portal").replace(/\/+$/, "");
  const params = new URLSearchParams({ type: docType });
  if (studentId) params.set("student", studentId);
  const url = `${base}/documents?${params.toString()}`;
  return (
    `📜 *${labels[docType] || "Official School Documents"} — ${schoolName}*\n${DIV}\n` +
    `Official Transcripts, Statements of Results, and Certificates are paid for, issued with their own individual PIN, and downloaded *exclusively on the school website* (not via WhatsApp).\n\n` +
    `🔗 *Request & Download Here:*\n${url}\n\n` +
    `_Each document type requires its own dedicated PIN (separate from term Result Checker PINs) and includes a QR authenticity verification code._\n\n` +
    `Reply *0* for Main Menu.`
  );
}

async function sendOfficialDocumentRedirect(msg, session, rawText = "") {
  const db = database.getDb();
  const websiteUrl = resolveSchoolWebsiteUrl(db);
  const docType = detectRequestedDocType(rawText);
  const primaryStudentId = session?.students?.length === 1 ? session.students[0].id : null;
  await msg.reply(
    buildOfficialDocumentRedirectMessage(
      session?.schoolName || "Nexus School",
      websiteUrl,
      docType,
      primaryStudentId
    )
  );
}

// ─── Result PIN & Complimentary Quota Gate ────────────────────────────────────

function _getBotApiBase() {
  const override = process.env.NEXUS_API_URL;
  if (override) {
    try {
      const { app } = require("electron");
      if (app.isPackaged && !override.startsWith("https://")) return "https://api.nexusos.com.ng";
    } catch (_) {}
    return override;
  }
  return "https://api.nexusos.com.ng";
}

function _getSchoolCloudId(db) {
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key='school_cloud_id'").get();
    return row?.value ?? null;
  } catch (_) {
    return null;
  }
}

function _getBotAuthHeaders(db, extra = {}) {
  const headers = { ...extra };
  const nexusSecret = process.env.NEXUS_API_SECRET ?? "";
  if (nexusSecret) headers["x-nexus-secret"] = nexusSecret;
  try {
    const tokenRow = db.prepare("SELECT value FROM app_settings WHERE key = 'nexus_sync_token'").get();
    const hwRow    = db.prepare("SELECT value FROM app_settings WHERE key = 'hardware_id'").get();
    const syncToken = tokenRow?.value || hwRow?.value || "";
    if (syncToken) headers["x-nexus-sync-token"] = syncToken;
  } catch (_) {}
  return headers;
}

function _normalizeTermStr(v) {
  return String(v || "").trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Pure check enforcing that free quota access without a paid PIN only unlocks
 * the exact granted term/session (never Full Year or other terms).
 */
function validateResultScopeAccess(accessCheck, targetSession, targetTerm, scope) {
  if (accessCheck?.pin_valid) return { ok: true };
  if (!accessCheck || (!accessCheck.allowed && !accessCheck.valid)) {
    return { ok: false, reason: accessCheck?.reason || "unauthorized" };
  }
  if (scope === "year") {
    return { ok: false, reason: "year_not_covered" };
  }
  const gSession = _normalizeTermStr(accessCheck.granted_session);
  const gTerm    = _normalizeTermStr(accessCheck.granted_term);
  const tSession = _normalizeTermStr(targetSession);
  const tTerm    = _normalizeTermStr(targetTerm);
  if (gSession && tSession && gSession !== tSession) {
    return { ok: false, reason: "term_mismatch" };
  }
  if (gTerm && tTerm && gTerm !== tTerm) {
    return { ok: false, reason: "term_mismatch" };
  }
  return { ok: true };
}

function formatBlockedResultPrompt(accessCheck) {
  if (accessCheck?.offline) {
    return "⚠️ Could not verify your result access right now (network unavailable). Please try again shortly.";
  }
  if (accessCheck?.reason === "bound_to_other_term" && accessCheck?.error) {
    return `🔒 *Result PIN Already Used*\n\n${accessCheck.error}\n\nReply *0* to return to the main menu.`;
  }
  if (accessCheck?.reason === "term_mismatch" && accessCheck?.granted_term) {
    return (
      `🔒 *Result Check Requires a PIN*\n\n` +
      `Complimentary checks apply only to *${accessCheck.granted_term} (${accessCheck.granted_session || ""})*.\n` +
      `Purchase a Result Checker PIN for other terms.\n\n` +
      `👉 Visit your school's website and tap *Generate PIN → Result Checker PIN*.\n\n` +
      `Reply *0* to return to the main menu.`
    );
  }
  if (accessCheck?.free_exhausted) {
    const termNote = accessCheck.granted_term ? ` for *${accessCheck.granted_term}*` : "";
    return (
      `🔒 *Result Check Requires a PIN*\n\n` +
      `You have used your complimentary result check(s)${termNote}.\n` +
      `Purchase a Result Checker PIN to continue checking results.\n\n` +
      `👉 Visit your school's website and tap *Generate PIN → Result Checker PIN*.\n\n` +
      `Reply *0* to return to the main menu.`
    );
  }
  return (
    `🔒 *Result Check Requires a PIN*\n\n` +
    `Purchase a Result Checker PIN to view academic results.\n\n` +
    `👉 Visit your school's website and tap *Generate PIN → Result Checker PIN*.\n\n` +
    `Reply *0* to return to the main menu.`
  );
}

/**
 * Read-only eligibility check across Nexus Pulse free term quota + ResultPin.
 */
async function checkResultAccess(db, phone, opts = {}) {
  try {
    const schoolCloudId = _getSchoolCloudId(db);
    if (!schoolCloudId) return { valid: false, allowed: false, reason: "no_cloud_id" };

    const params = new URLSearchParams({
      school_id: schoolCloudId,
      phone:     String(phone || ""),
      consume:   "false",
    });
    if (opts.pinCode)         params.set("pin_code", opts.pinCode);
    if (opts.academicSession) params.set("academic_session", opts.academicSession);
    if (opts.term)            params.set("term", opts.term);
    if (opts.scope)           params.set("scope", opts.scope);

    const res = await fetch(`${_getBotApiBase()}/api/result-pins?${params.toString()}`, {
      headers: _getBotAuthHeaders(db),
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) return { valid: false, allowed: false, reason: "api_error" };
    return await res.json();
  } catch (_) {
    return { valid: false, allowed: false, offline: true };
  }
}

/**
 * Atomically consumes 1 result check (Free Term Quota first, else ResultPin).
 */
async function consumeResultAccess(db, phone, opts = {}) {
  try {
    const schoolCloudId = _getSchoolCloudId(db);
    if (!schoolCloudId) return { valid: false, allowed: false, reason: "no_cloud_id" };

    const res = await fetch(`${_getBotApiBase()}/api/pulse/result-access/consume`, {
      method:  "POST",
      headers: _getBotAuthHeaders(db, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        school_id:        schoolCloudId,
        phone:            String(phone || ""),
        pin_code:         opts.pinCode ?? null,
        academic_session: opts.academicSession ?? null,
        term:             opts.term ?? null,
        scope:            opts.scope ?? null,
        student_id:       opts.studentId ?? null,
      }),
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) return { valid: false, allowed: false, reason: "api_error" };
    return await res.json();
  } catch (_) {
    return { valid: false, allowed: false, offline: true };
  }
}

/**
 * Legacy-compatible helper: delegates to checkResultAccess / consumeResultAccess.
 */
async function hasValidResultPin(db, phone, consume = false, pinCode = null, opts = {}) {
  return consume
    ? consumeResultAccess(db, phone, { pinCode, ...opts })
    : checkResultAccess(db, phone, { pinCode, ...opts });
}

// ─── Data Fetchers ─────────────────────────────────────────────────────────────
function queryResults(db, studentId, academicSession, term) {
  if (term) {
    return db.prepare(
      "SELECT subject, score FROM student_records WHERE student_id=? AND academic_session=? AND term=? ORDER BY subject"
    ).all(studentId, academicSession, term);
  }
  // Full year: include term column
  return db.prepare(
    "SELECT subject, score, term FROM student_records WHERE student_id=? AND academic_session=? ORDER BY term, subject"
  ).all(studentId, academicSession);
}

function queryAttendance(db, studentId, academicSession, term) {
  const base = "FROM daily_attendance WHERE student_id=? AND LOWER(TRIM(COALESCE(academic_session, ''))) = LOWER(TRIM(?))";
  const termClause = term ? " AND LOWER(TRIM(COALESCE(term, ''))) = LOWER(TRIM(?))" : "";
  const args = term ? [studentId, academicSession, term] : [studentId, academicSession];

  let present = db.prepare(`SELECT COUNT(*) as c ${base}${termClause} AND LOWER(TRIM(status)) IN ('present', 'late')`).get(...args).c;
  let total   = db.prepare(`SELECT COUNT(*) as c ${base}${termClause}`).get(...args).c;

  // Fetch absent dates for the report
  const absentRows = db.prepare(
    `SELECT date, term ${base}${termClause} AND LOWER(TRIM(status))='absent' ORDER BY date`
  ).all(...args);

  // Fallback to term summary table if daily roll calls are empty
  if (total === 0) {
    try {
      const saBase = "FROM student_attendance WHERE student_id=? AND LOWER(TRIM(COALESCE(academic_session, ''))) = LOWER(TRIM(?))";
      const saRow = db.prepare(`SELECT days_attended, total_days ${saBase}${termClause}`).get(...args);
      if (saRow && Number(saRow.total_days || 0) > 0) {
        present = Number(saRow.days_attended || 0);
        total = Number(saRow.total_days || 0);
      }
    } catch (_) {}
  }

  let subjectAggRows = [];
  try {
    const subBase = "FROM subject_attendance_agg WHERE student_id=? AND LOWER(TRIM(COALESCE(academic_session, ''))) = LOWER(TRIM(?))";
    subjectAggRows = db.prepare(
      `SELECT subject_name, total_classes, classes_attended, term ${subBase}${termClause} ORDER BY subject_name`
    ).all(...args);
  } catch (_) {}

  return { present, total, absentRows, subjectAggRows };
}

// ─── Fee Gate Config (mirrors main.js isStudentFeeGated) ──────────────────────
function _getPulseFeeGateConfig(db) {
  try {
    const raw = db.prepare("SELECT value FROM app_settings WHERE key = 'fee_settings'").get()?.value;
    const s = raw ? JSON.parse(raw) : {};
    return {
      enabled:   s.fee_gate_enabled !== false,
      mode:      s.fee_gate_mode      || 'fixed',
      threshold: Number(s.fee_gate_threshold) || 0,
    };
  } catch { return { enabled: true, mode: 'fixed', threshold: 0 }; }
}

function _isPulseFeeGated(db, studentId, session, termOrNull) {
  const cfg = _getPulseFeeGateConfig(db);
  if (!cfg.enabled) return { gated: false, balance: 0 };
  const balRow = termOrNull
    ? db.prepare(`SELECT COALESCE(SUM(total_billed-total_paid),0) AS bal FROM student_fees WHERE student_id=? AND academic_session=? AND term=?`).get(studentId, session, termOrNull)
    : db.prepare(`SELECT COALESCE(SUM(total_billed-total_paid),0) AS bal FROM student_fees WHERE student_id=? AND academic_session=?`).get(studentId, session);
  const balance = balRow?.bal || 0;
  if (balance <= 0) return { gated: false, balance: 0 };
  if (cfg.mode === 'percent') {
    const billedRow = db.prepare(`SELECT COALESCE(SUM(total_billed),0) AS b FROM student_fees WHERE student_id=? AND academic_session=?`).get(studentId, session);
    const b = billedRow?.b || 0;
    return { gated: b > 0 && (balance / b * 100) >= cfg.threshold, balance };
  }
  return { gated: cfg.threshold === 0 ? balance > 0 : balance >= cfg.threshold, balance };
}

// ─── Engine Report Helpers for PDF Delivery ──────────────────────────────────
const _resultDispatcher = (() => {
  try { return require("@nexus/engine/src/result-dispatcher"); }
  catch (_) {
    try { return require("../../private_engine/src/result-dispatcher"); } catch (__) {}
    return null;
  }
})();

const _reportAssembler = (() => {
  try { return require("@nexus/engine/src/report-assembler"); }
  catch (_) {
    try { return require("../../private_engine/src/report-assembler"); } catch (__) {}
    return null;
  }
})();

function _resolveEngineBaseDir() {
  const candidates = [
    path.join(__dirname, "../../private_engine"),
    path.join(__dirname, "node_modules/@nexus/engine"),
    path.join(process.resourcesPath || "", "app.asar.unpacked/private_engine"),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return __dirname;
}

// ─── Response Builders ─────────────────────────────────────────────────────────
async function sendResults(msg, session, termOverride = null) {
  const db = database.getDb();
  const { students, termConfig, scope } = session;
  const activeTerm = termOverride ?? termConfig.term;
  const periodLabel = scope === "year"
    ? `Full Year ${termConfig.academic_session}`
    : `${activeTerm}, ${termConfig.academic_session}`;

  let tier = 'Gold';
  // Phase 1: Evaluate Fee Gate & published records BEFORE consuming free quota or PIN.
  const preNotices = [];
  const deliverables = [];

  for (const student of students) {
    try {
      const termForGate = scope === 'year' ? null : activeTerm;
      const gate = _isPulseFeeGated(db, student.id, termConfig.academic_session, termForGate);
      if (gate.gated) {
        const fmt = (n) => Number(n||0).toLocaleString('en-NG', {minimumFractionDigits:0});
        preNotices.push(
          `👤 *${student.name}* — ${student.class_name}\n` +
          `🔒 *Results Withheld — Outstanding Fee Balance*\n` +
          `   Balance: *₦${fmt(gate.balance)}*\n` +
          `Please contact the school bursar to clear fees and unlock your results.\n\n` +
          `Reply *0* for Main Menu.`
        );
        continue;
      }
    } catch(feeErr) {
      console.warn('[Pulse] Fee gate check failed (non-fatal):', feeErr.message);
    }

    const records = queryResults(db, student.id, termConfig.academic_session, scope === "year" ? null : activeTerm);
    if (records.length === 0) {
      preNotices.push(`👤 *${student.name}* (${student.class_name})\n_No results available for ${periodLabel}._\n\nReply *0* for Main Menu.`);
      continue;
    }

    deliverables.push({ student, records });
  }

  for (const notice of preNotices) {
    await msg.reply(notice);
  }

  // Nothing deliverable (all owing fees or no results published): preserve free check & PIN
  if (deliverables.length === 0) {
    session.pendingPinCode = null;
    return;
  }

  // Phase 2: Consume ONE access count atomically now that >= 1 child will receive results
  const parentPhone = session.parentPhone || getMatchableDigits(msg.from);
  const access = await consumeResultAccess(db, parentPhone, {
    pinCode:         session.pendingPinCode || null,
    academicSession: termConfig.academic_session,
    term:            scope === "year" ? null : activeTerm,
    scope,
    studentId:       deliverables[0]?.student?.id,
  });
  session.pendingPinCode = null;

  if (!access?.allowed) {
    await msg.reply(formatBlockedResultPrompt(access));
    return;
  }

  // Phase 3: Compile and dispatch PDF (or portal link fallback) for each deliverable child
  for (const { student, records } of deliverables) {
    let pdfSent = false;
    if (_resultDispatcher?.compileStudentPdf && _reportAssembler?.assembleStudentsForReport) {
      try {
        const assembled = _reportAssembler.assembleStudentsForReport(
          db,
          [student.id],
          activeTerm,
          termConfig.academic_session
        );
        const profile = assembled?.students?.[0];
        if (profile && (profile.subjects?.length > 0 || profile.il_subjects?.length > 0)) {
          const baseDir = _resolveEngineBaseDir();
          const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-pulse-report-"));
          try {
            const rawBuf = await _resultDispatcher.compileStudentPdf(
              profile,
              termConfig,
              baseDir,
              tempDir,
              'clean_slate'
            );
            if (rawBuf && rawBuf.length > 0) {
              const pdfBuffer = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
              const pdfFileName = `${student.name.replace(/\s+/g, '_')}_${activeTerm.replace(/\s+/g, '_')}_Report_Card.pdf`;
              const caption = `🎓 *Official Terminal Report Card*\n\n` +
                `👤 *${student.name}* (${student.class_name})\n` +
                `📅 *Period:* ${periodLabel}\n` +
                `🏫 ${session.schoolName || "Nexus School"}\n\n` +
                `_Powered by Nexus Pulse_ 🎓`;
              const media = new MessageMedia("application/pdf", pdfBuffer.toString("base64"), pdfFileName);
              await client.sendMessage(msg.from, media, { caption, sendMediaAsDocument: true });
              pdfSent = true;
            }
          } finally {
            try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
          }
        }
      } catch (pdfErr) {
        console.warn(`[Pulse Bot] PDF generation for ${student.name} failed, falling back to link:`, pdfErr.message);
      }
    }

    if (!pdfSent) {
      let total = 0;
      for (const r of records) total += Number(r.score || 0);
      const avg = records.length > 0 ? (total / records.length) : 0;
      const schoolSlug = (() => {
        try { return db.prepare("SELECT value FROM app_settings WHERE key='school_cloud_id'").get()?.value; } catch(_) { return null; }
      })() || "portal";

      const summaryText =
        `📊 *Academic Result — ${student.name}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `👤 *Class:* ${student.class_name}\n` +
        `📅 *Period:* ${periodLabel}\n` +
        `📈 *Average:* ${avg.toFixed(1)}% (Grade ${gradeLetter(avg)})\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `👉 *View & Download Full Official Terminal Report Card (HTML & PDF):*\n` +
        `🔗 https://sch.nexusos.com.ng/${schoolSlug}/parent?tab=results\n\n` +
        `Reply *0* for Main Menu.`;
      await msg.reply(summaryText);
    }
  }

  // Phase 4: Notify parent of remaining complimentary checks (or final check notice)
  if (access.source === "free_quota") {
    const termLabel = access.granted_term || activeTerm;
    const footerMsg = access.free_quota_remaining > 0
      ? `🎟️ _Complimentary access used: *${access.free_quota_remaining}* free check${access.free_quota_remaining === 1 ? "" : "s"} remaining for ${termLabel}._`
      : `🎟️ _Complimentary access used. That was your final free check for ${termLabel}; future result requests require a Result Checker PIN._`;
    await msg.reply(footerMsg);
  } else if (access.source === "pin") {
    const left = access.pin_uses_left ?? 0;
    await msg.reply(`🔑 _Result PIN verified (${left} check${left === 1 ? "" : "s"} remaining)._`);
  }
}

async function sendAttendance(msg, session, termOverride = null) {
  const db = database.getDb();
  const { students, termConfig, scope } = session;
  const activeTerm = termOverride ?? termConfig.term;
  const periodLabel = scope === "year"
    ? `Full Year ${termConfig.academic_session}`
    : `${activeTerm}, ${termConfig.academic_session}`;

  let text = `📅 *Attendance Record*\n_Period: ${periodLabel}_\n${DIV}\n\n`;

  for (const student of students) {
    const { present, total, absentRows, subjectAggRows } = queryAttendance(
      db, student.id, termConfig.academic_session,
      scope === "year" ? null : activeTerm
    );

    const pct = total > 0 ? (present / total) * 100 : null;
    const emoji = attendanceEmoji(pct);

    text += `👤 *${student.name}* (${student.class_name})\n`;

    if (total === 0) {
      text += `⚪ _No attendance records found for this period._\n\n`;
      continue;
    }

    text += `${emoji} *${present}/${total} days present* (${pct.toFixed(1)}%)\n`;

    if (absentRows.length > 0) {
      text += `\n📌 *Days Absent (${absentRows.length}):*\n`;

      if (scope === "year") {
        // Group absences by term for full-year view
        const byTerm = absentRows.reduce((acc, row) => {
          (acc[row.term] = acc[row.term] || []).push(row.date);
          return acc;
        }, {});
        for (const [term, dates] of Object.entries(byTerm)) {
          text += `_${term}:_ `;
          text += dates.map(formatDate).join(", ") + "\n";
        }
      } else {
        // Single term — just list dates cleanly in rows of 3
        const formatted = absentRows.map(r => formatDate(r.date));
        // Chunk into rows of 3 for readability
        for (let i = 0; i < formatted.length; i += 3) {
          text += formatted.slice(i, i + 3).join("  ·  ") + "\n";
        }
      }
    } else {
      text += `✅ _No absences recorded!_\n`;
    }

    if (subjectAggRows && subjectAggRows.length > 0) {
      text += `\n🔬 *Subject-Level Engagement:*\n`;
      let currentTerm = "";
      for (const row of subjectAggRows) {
         if (scope === "year" && row.term !== currentTerm) {
            currentTerm = row.term;
            text += `_${currentTerm}:_\n`;
         }
         const subPct = row.total_classes > 0 ? (row.classes_attended / row.total_classes) * 100 : 0;
         text += `  • ${row.subject_name}: *${subPct.toFixed(0)}%*\n`;
      }
    }

    text += `\n`;
  }

  text += `${DIV}\n💡 *Quick Menu:* 1=Results · 2=Attendance · 3=Fees · 4=Extras · 5=News · 6=Policies · 0=Menu\n\n_For queries, please contact the school office._\n_Powered by Nexus Pulse_ 🎓`;
  await msg.reply(text);
}

function _formatCompactSession(session) {
  const clean = String(session || '').trim();
  if (!clean) return '';
  const m = clean.match(/^(\d{4})\/(\d{4})$/);
  return m ? `${m[1]}/${m[2].slice(-2)}` : clean;
}

function _formatFeePeriodTitle(session, term) {
  const compactSession = _formatCompactSession(session);
  const cleanTerm = String(term || '').trim();
  if (compactSession && cleanTerm) return `${compactSession} ${cleanTerm}`;
  return compactSession || cleanTerm;
}

// ─── Fee Status Response ───────────────────────────────────────────────────────
// Reads from the `student_fees` table (populated by the Financial Hub) so the
// balance is always accurate — NOT from the stale `students.fee_status` text
// column, which is never updated when a payment is recorded via the Hub.
async function sendFeeStatus(msg, session, matchable) {
  const db = database.getDb();
  const { students, termConfig, schoolName } = session;

  const fmt = (n) => `₦${Number(n || 0).toLocaleString('en-NG')}`;
  const feePeriodTitle = _formatFeePeriodTitle(termConfig?.academic_session, termConfig?.term);

  let text = feePeriodTitle
    ? `💳 *School Fee Status: ${feePeriodTitle}*\n${DIV}\n\n`
    : `💳 *School Fee Status*\n${DIV}\n\n`;
  let totalSiblingBalance = 0;
  let totalPriorRemaining = 0;
  let totalTermRemaining = 0;
  const studentDetailsList = [];

  for (const student of students) {
    const studentClassNameWithArm = student.class_name + (student.class_arm ? ' ' + student.class_arm : '');
    text += `👤 *${student.name}* (${studentClassNameWithArm})\n`;

    const fees = db.prepare(`
      SELECT total_billed,
             COALESCE(term_billed, 0) AS term_billed,
             COALESCE(prior_arrears, 0) AS prior_arrears,
             total_paid
      FROM   student_fees
      WHERE  student_id       = ?
        AND  academic_session = ?
        AND  term             = ?
    `).get(student.id, termConfig.academic_session, termConfig.term);

    const priorTermRows = db.prepare(`
      SELECT academic_session, term,
             COALESCE(total_billed, 0) - COALESCE(total_paid, 0) AS fee_balance
      FROM   student_fees
      WHERE  student_id = ?
        AND  (TRIM(academic_session) != TRIM(?) OR LOWER(TRIM(term)) != LOWER(TRIM(?)))
        AND  (COALESCE(total_billed, 0) - COALESCE(total_paid, 0)) > 0
      ORDER BY id ASC
    `).all(student.id, termConfig.academic_session, termConfig.term);

    // Fetch fee breakdown — arm-specific candidate first, bare class only as fallback
    // so bare + arm fee_structures rows never double-count in WhatsApp breakdowns.
    let breakdown = [];
    try {
      const feeStructStmt = db.prepare(`
        SELECT item_name, amount
        FROM   fee_structures
        WHERE  UPPER(replace(class_name, ' ', '')) = UPPER(replace(?, ' ', ''))
          AND  (LOWER(TRIM(term)) IN ('all terms', 'all term') OR LOWER(TRIM(term)) = LOWER(TRIM(?)))
        ORDER BY item_name ASC
      `);
      for (const candidate of buildClassCandidates(student.class_name, student.class_arm)) {
        const rows = feeStructStmt.all(candidate, termConfig.term);
        if (rows && rows.length > 0) {
          breakdown = rows;
          break;
        }
      }

      // Also append active assigned extras for this student
      const extraItems = db.prepare(`
        SELECT fe.item_name || ' (Extra)' AS item_name, fe.amount
        FROM student_extra_selections ses
        JOIN fee_extras fe ON fe.id = ses.extra_id
        WHERE ses.student_id = ? AND ses.academic_session = ? AND ses.term = ? AND fe.is_active = 1
        ORDER BY fe.item_name ASC
      `).all(student.id, termConfig.academic_session, termConfig.term);

      if (extraItems && extraItems.length > 0) {
        breakdown.push(...extraItems);
      }
    } catch (err) {
      console.error("[Pulse Bot] Failed to query breakdown for status:", err);
    }

    // Compute balance — if no ledger row yet, estimate from fee_structures
    // so the parent still sees what they owe and gets payment options.
    let totalBilled, termBilled, priorArrears, totalPaid, balance, cleared;
    if (fees && (fees.total_billed || fees.total_paid || fees.prior_arrears)) {
      priorArrears = Math.max(0, Number(fees.prior_arrears || 0));
      totalBilled = Math.max(0, Number(fees.total_billed || 0));
      termBilled = Number(fees.term_billed || 0) > 0
        ? Number(fees.term_billed)
        : Math.max(0, totalBilled - priorArrears);
      if (totalBilled === 0 && (termBilled > 0 || priorArrears > 0)) {
        totalBilled = termBilled + priorArrears;
      }
      totalPaid   = Math.max(0, Number(fees.total_paid || 0));
      balance     = totalBilled - totalPaid;
      cleared     = balance <= 0;
    } else {
      const estimatedTotal = breakdown.reduce((sum, item) => sum + (item.amount || 0), 0);
      if (estimatedTotal <= 0 && (!priorTermRows || priorTermRows.length === 0)) {
        // Truly no data at all — nothing we can show
        text += `⚪ _No fee record for this term. Please contact the school office._\n\n`;
        continue;
      }
      // Ledger not yet initialised by the bursar — estimate from fee structures
      priorArrears = 0;
      totalBilled = estimatedTotal;
      termBilled  = estimatedTotal;
      totalPaid   = 0;
      balance     = estimatedTotal;
      cleared     = estimatedTotal <= 0;
      if (estimatedTotal > 0) {
        text += `⚠️ _Fee total estimated from current fee schedule (ledger not yet initialised)._\n`;
      }
    }

    const priorPaid = Math.min(totalPaid, priorArrears);
    const priorRemaining = Math.max(0, priorArrears - priorPaid);
    const termPaid = Math.max(0, totalPaid - priorPaid);
    const termRemaining = Math.max(0, Math.min(Math.max(0, balance), termBilled - termPaid));

    if (breakdown.length > 0) {
      text += `📋 *Fee Breakdown*:\n`;
      if (priorArrears > 0) {
        text += `   • Previous Debt (Arrears b/f): ${fmt(priorArrears)}\n`;
      }
      for (const item of breakdown) {
        text += `   • ${item.item_name}: ${fmt(item.amount)}\n`;
      }
      text += `   ─────────────────────\n`;
    }

    text += `${cleared ? '🟢' : '🔴'} *${cleared ? 'Fees Cleared ✅' : 'Outstanding Balance ⚠️'}*\n`;
    if (priorArrears > 0) {
      if (priorRemaining === 0) {
        text += `   Prev. Debt   : ${fmt(priorArrears)} _(Cleared ✅)_\n`;
      } else if (priorPaid > 0) {
        text += `   Prev. Debt   : *${fmt(priorRemaining)}* remaining _(${fmt(priorArrears)} b/f − ${fmt(priorPaid)} paid)_\n`;
      } else {
        text += `   Prev. Debt   : *${fmt(priorArrears)}* _(Arrears b/f)_\n`;
      }
      text += `   Current Term : ${fmt(termBilled)}\n`;
      text += `   Total Billed : ${fmt(totalBilled)}\n`;
    } else {
      text += `   Billed       : ${fmt(totalBilled)}\n`;
    }
    text += `   Paid         : ${fmt(totalPaid)}\n`;

    if (priorTermRows && priorTermRows.length > 0) {
      for (const prev of priorTermRows) {
        text += `   ⚠️ _Prior Term Balance (${prev.term}${prev.academic_session ? ` ${prev.academic_session}` : ''}): ${fmt(prev.fee_balance)}_\n`;
      }
    }

    if (!cleared && balance > 0) {
      totalSiblingBalance += balance;
      totalPriorRemaining += priorRemaining;
      totalTermRemaining += termRemaining;
      studentDetailsList.push({ id: student.id, name: student.name, balance });
      text += `   *Balance: ${fmt(balance)}*\n`;
    }

    text += `\n`;
  }

  if (totalSiblingBalance > 0) {
    let installmentPlans = [];
    let allowCustom = true;
    try {
      const settingsRow = db.prepare(`SELECT value FROM app_settings WHERE key = 'fee_settings'`).get();
      const settings = settingsRow ? JSON.parse(settingsRow.value) : {};
      installmentPlans = Array.isArray(settings.installment_plans)
        ? settings.installment_plans.filter(p => p.label && Number(p.percent) > 0)
        : [];
      allowCustom = settings.allow_custom_payments !== false;
    } catch (_) {}

    // Filter plans that have reached max occurrences
    const activePlans = [];
    for (const plan of installmentPlans) {
      const limit = plan.max_occurrences !== undefined ? Number(plan.max_occurrences) : 0;
      if (limit > 0) {
        const mLabel = `Milestone: ${plan.label} (${plan.percent}%)`;
        const countRow = db.prepare(`
          SELECT COUNT(*) as count 
          FROM fee_payment_sessions 
          WHERE parent_phone = ? 
            AND status = 'settled' 
            AND payment_type = ?
        `).get(matchable, mLabel);
        const count = countRow?.count || 0;
        if (count >= limit) {
          continue;
        }
      }
      activePlans.push(plan);
    }

    text += `${DIV}\n`;
    if (totalPriorRemaining > 0) {
      text += `⚠️ *Arrears Notice:* Balance includes *${fmt(totalPriorRemaining)}* in Previous Debt`;
      if (totalTermRemaining > 0) {
        text += ` + *${fmt(totalTermRemaining)}* in Current Term Fees`;
      }
      text += `.\n_Payments clear Previous Debt first before Current Term Fees._\n\n`;
    }
    text += `💳 *Total Sibling Balance: ${fmt(totalSiblingBalance)}*\n\n`;
    text += `💬 *Payment Options*\n\n`;
    text += `Reply *1* to *Pay in Full* (${fmt(totalSiblingBalance)})\n`;
    if (activePlans.length > 0) {
      text += `Reply *2* to *Choose a Part Payment Milestone*\n`;
    }
    if (allowCustom) {
      text += `Reply *9* for *Custom Amount*\n`;
    }
    text += `\n_Reply 0 to return to the main menu_`;

    session.paymentContext = {
      studentDetails: studentDetailsList,
      totalBalance: totalSiblingBalance,
      totalPriorRemaining,
      activePlans: activePlans
    };
    session.state = STATE.AWAITING_ONLINE_OPTION;
    if (matchable) setSession(matchable, session);
  } else {
    text += `${DIV}\n✅ *All sibling accounts are fully cleared!*\n\n`;
    text += `_Reply 0 to return to the main menu_`;
    session.state = STATE.MENU;
    if (matchable) setSession(matchable, session);
  }

  await msg.reply(text);
}

// ─── News & Announcements Response ───────────────────────────────────────────
async function sendNewsAnnouncements(msg, session) {
  const db = database.getDb();
  let text = `📢 *School News & Announcements*\n_${session.schoolName || 'Nexus School'}_\n${DIV}\n\n`;

  try {
    const newsItems = db.prepare(`
      SELECT title, category, body, created_at
      FROM portal_news
      WHERE is_published = 1
      ORDER BY id DESC
      LIMIT 5
    `).all();

    if (!newsItems || newsItems.length === 0) {
      text += `_No published news or announcements at this time._\n\n`;
    } else {
      for (const item of newsItems) {
        text += `📌 *${item.title}* [${item.category || 'Notice'}]\n`;
        text += `${item.body}\n\n`;
      }
    }
  } catch (err) {
    console.error('[Pulse Bot] Failed to query portal news:', err.message);
    text += `_No announcements currently available._\n\n`;
  }

  text += `${DIV}\n💡 *Quick Menu:* 1=Results · 2=Attendance · 3=Fees · 4=Extras · 5=News · 6=Policies · 0=Menu\n\n_Powered by Nexus Pulse_ 🎓`;
  await msg.reply(text);
}

// ─── Policies & School Calendar Response ──────────────────────────────────────
async function sendPoliciesAndFaq(msg, session) {
  const db = database.getDb();
  let text = `📋 *School Policies & Calendar*\n_${session.schoolName || 'Nexus School'}_\n${DIV}\n\n`;

  try {
    const termConfig = db.prepare("SELECT academic_session, term, resumption_date FROM school_term_config WHERE id = 1").get();
    if (termConfig) {
      text += `🗓️ *Current Term:* ${termConfig.term}, ${termConfig.academic_session}\n`;
      if (termConfig.resumption_date) {
        text += `🚪 *Next Resumption Date:* ${termConfig.resumption_date}\n`;
      }
      text += `\n`;
    }

    const policies = db.prepare(`
      SELECT title, body
      FROM portal_policies
      WHERE is_published = 1
      ORDER BY order_num ASC, id ASC
      LIMIT 5
    `).all();

    if (policies && policies.length > 0) {
      text += `📜 *School Policies & Rules:*\n\n`;
      for (const p of policies) {
        text += `• *${p.title}*:\n  ${p.body}\n\n`;
      }
    }
  } catch (err) {
    console.error('[Pulse Bot] Failed to query portal policies:', err.message);
  }

  text += `${DIV}\n💡 *Quick Menu:* 1=Results · 2=Attendance · 3=Fees · 4=Extras · 5=News · 6=Policies · 0=Menu\n\n_Powered by Nexus Pulse_ 🎓`;
  await msg.reply(text);
}

// ─── Optional Extras & Materials Response ─────────────────────────────────────
async function sendOptionalExtras(msg, session, matchable) {
  const db = database.getDb();
  const { students, termConfig, schoolName } = session;

  const fmt = (n) => `₦${Number(n || 0).toLocaleString('en-NG')}`;

  let text = `🧩 *Optional Extras & Materials*\n_${termConfig.term}, ${termConfig.academic_session}_\n${DIV}\n\n`;

  const availableExtrasMap = new Map();

  for (const student of students) {
    const fullClassName = student.class_name + (student.class_arm ? ' ' + student.class_arm : '');
    text += `👤 *${student.name}* (${fullClassName})\n`;

    const extras = db.prepare(`
      SELECT fe.id, fe.item_name, fe.amount, fe.term
      FROM fee_extras fe
      WHERE (fe.class_name = ? OR fe.class_name = ? OR fe.class_name = 'All Classes')
        AND (fe.term = 'All Terms' OR fe.term = ?)
        AND fe.is_active = 1
      ORDER BY fe.id ASC
    `).all(fullClassName, student.class_name, termConfig.term);

    const selections = db.prepare(`
      SELECT extra_id
      FROM student_extra_selections
      WHERE student_id = ?
        AND academic_session = ?
        AND term = ?
    `).all(student.id, termConfig.academic_session, termConfig.term);

    const selectedExtraIds = new Set(selections.map(s => s.extra_id));

    if (extras.length === 0) {
      text += `_No optional extras registered for this class._\n\n`;
    } else {
      extras.forEach((ex) => {
        const isSelected = selectedExtraIds.has(ex.id);
        text += `${isSelected ? '✅' : '⚪'} *${ex.item_name}*: ${fmt(ex.amount)}\n`;
        text += `   _${isSelected ? 'Opted In' : 'Not Selected'}_\n`;
        if (!availableExtrasMap.has(ex.id)) {
          availableExtrasMap.set(ex.id, ex);
        }
      });
      text += `\n`;
    }
  }

  const selectableExtras = Array.from(availableExtrasMap.values());
  const paystackConnected = (() => {
    try {
      const val = db.prepare("SELECT value FROM app_settings WHERE key = 'paystack_connected'").get()?.value;
      if (val === 'true') return true;
      const acc = db.prepare("SELECT subaccount_code FROM bank_accounts WHERE is_active = 1 AND subaccount_code IS NOT NULL LIMIT 1").get();
      return !!acc?.subaccount_code;
    } catch (_) { return false; }
  })();

  if (paystackConnected && selectableExtras.length > 0) {
    text += `${DIV}\n💳 *Pay Online for Optional Extras*\n\n`;
    selectableExtras.forEach((ex, idx) => {
      text += `Reply *${idx + 1}* to Pay Online for *${ex.item_name}* (${fmt(ex.amount)})\n`;
    });
    text += `\n_You can also select multiple items at once — e.g. reply *1,2,3*_\n`;
    text += `\n_Reply 0 to return to the main menu_`;

    session.state = STATE.AWAITING_EXTRAS_SELECTION;
    session.selectableExtras = selectableExtras;
    if (matchable) setSession(matchable, session);
  } else {
    text += `${DIV}\n💡 *Quick Menu:* 1=Results · 2=Attendance · 3=Fees · 4=Extras · 5=News · 6=Policies · 0=Menu`;
  }

  await msg.reply(text);
}


/**
 * Shared entry handler for Result checks from natural-language/PIN detection or Main Menu.
 * Checks eligibility read-only without consuming until delivery succeeds.
 */
async function enterResultMenuFlow(msg, session, matchable, pinCandidate = null) {
  const db = database.getDb();
  const accessCheck = await checkResultAccess(db, matchable, { pinCode: pinCandidate });
  if (!accessCheck.allowed && !accessCheck.valid) {
    await msg.reply(formatBlockedResultPrompt(accessCheck));
    session.menuChoice = null;
    session.state = STATE.MENU;
    setSession(matchable, session);
    return;
  }
  session.pendingPinCode = pinCandidate;
  session.accessCheck    = accessCheck;
  session.state          = STATE.SCOPE;
  setSession(matchable, session);
  await msg.reply(buildScopeMenu("result", session.termConfig, accessCheck));
}

// ─── Main Message Handler (State Machine) ──────────────────────────────────────
async function handleMessage(msg) {
  // Allow media messages even when body is empty (needed for receipt photo uploads)
  if (!msg.from || (!msg.body && !msg.hasMedia)) return;
  if (msg.from.includes("@g.us") || msg.from === "status@broadcast") return;


  const text = (msg.body || '').trim();


  // Match any positive integer (1-9, 10, 100…) so "9" (custom amount) and
  // multi-digit plan indices are captured. "0" stays null — cancel paths use text === '0'.
  const numericInput = /^[1-9]\d*$/.test(text) ? parseInt(text, 10) : null;

  // ── Resolve phone ────────────────────────────────────────────────────────────
  const rawPhone = await resolvePhoneNumber(msg);
  const matchable = getMatchableDigits(rawPhone);
  console.log(`[Pulse Bot] From: ${msg.from} | Phone: ${rawPhone} | Key: ${matchable}`);

  if (!matchable) {
    await msg.reply(
      "⚠️ We couldn't identify your phone number.\nPlease contact the school office directly."
    );
    return;
  }

  let session = getSession(matchable);

  // ── Intercept msg.reply to log outgoing bot responses ──
  const originalReply = msg.reply.bind(msg);
  msg.reply = async function(replyText, ...args) {
    const response = await originalReply(replyText, ...args);
    localLoopGuard.recordOutgoing("local", matchable);
    try {
      const db = database.getDb();
      const res = db.prepare(`
        INSERT INTO pulse_inbox (sender_name, sender_phone, content, status, direction)
        VALUES (?, ?, ?, 'read', 'outgoing')
      `).run("Nexus Pulse Bot", rawPhone, replyText);

      const newMsgId = res.lastInsertRowid;

      if (mainWindowRef && !mainWindowRef.isDestroyed()) {
        mainWindowRef.webContents.send("pulse:new-message", {
          id: newMsgId,
          sender_name: "Nexus Pulse Bot",
          sender_phone: rawPhone,
          content: replyText,
          received_at: new Date().toISOString(),
          status: 'read',
          direction: 'outgoing'
        });
      }
    } catch (err) {
      console.error("[Pulse Bot] Failed to log outgoing bot response to inbox:", err);
    }
    return response;
  };

  // ── Determine if the incoming message will be handled by the bot ──
  let isBotHandled = false;
  if (session) {
    if (session.state === STATE.MENU && (numericInput !== null || detectIntent(text) !== 'UNKNOWN')) {
      isBotHandled = true;
    } else if (session.state === STATE.SCOPE && numericInput !== null) {
      isBotHandled = true;
    } else if (session.state === STATE.TERM_SELECT && numericInput !== null) {
      isBotHandled = true;
    } else if (session.state === STATE.AWAITING_RECEIPT && (text === '0' || msg.hasMedia)) {
      isBotHandled = true;
    } else if (session.state === STATE.AWAITING_PAYMENT_OPTION && (text === '0' || numericInput !== null)) {
      isBotHandled = true;
    } else if (session.state === STATE.AWAITING_ONLINE_OPTION && (text === '0' || numericInput !== null)) {
      isBotHandled = true;
    } else if (session.state === STATE.AWAITING_PARTIAL_PLAN && (text === '0' || numericInput !== null)) {
      isBotHandled = true;
    } else if (session.state === STATE.AWAITING_CUSTOM_AMOUNT && (text === '0' || !isNaN(parseFloat(text)))) {
      isBotHandled = true;
    } else if (session.state === STATE.AWAITING_EMAIL_INPUT) {
      isBotHandled = true;
    } else if (session.state === STATE.AWAITING_PAYMENT_CHANNEL && (text === '0' || numericInput !== null)) {
      isBotHandled = true;
    } else if (session.state === STATE.AWAITING_EXTRAS_SELECTION &&
               (text === '0' || numericInput !== null || /^\d[\d,\s]*$/.test(text))) {
      // Covers single "1", numeric "9", and comma-separated "1,2,3"
      isBotHandled = true;
    }
  }

  const status = isBotHandled ? 'bot_handled' : 'unread';
  const aiConfidence = isBotHandled ? 100 : 0;

  // ── Log in the inbox ──
  try {
    const db = database.getDb();
    const students = findStudentsByPhone(db, matchable);

    let senderName = "Unknown Parent";
    if (students.length > 0) {
      const parentName = students[0].parent_name;
      if (parentName) {
        senderName = parentName;
      } else {
        senderName = `Parent of ${students.map(s => s.name).join(", ")}`;
      }
    }

    const content = text || (msg.hasMedia ? "[Media Attachment]" : "");

    const res = db.prepare(`
      INSERT INTO pulse_inbox (sender_name, sender_phone, content, status, ai_confidence, direction)
      VALUES (?, ?, ?, ?, ?, 'incoming')
    `).run(senderName, rawPhone, content, status, aiConfidence);

    const newMsgId = res.lastInsertRowid;

    if (mainWindowRef && !mainWindowRef.isDestroyed()) {
      mainWindowRef.webContents.send("pulse:new-message", {
        id: newMsgId,
        sender_name: senderName,
        sender_phone: rawPhone,
        content: content,
        received_at: new Date().toISOString(),
        status: status,
        ai_confidence: aiConfidence,
        direction: 'incoming'
      });
    }
  } catch (dbErr) {
    console.error("[Pulse Bot] Failed to log incoming message to inbox:", dbErr);
  }

  // ── Cloud Bot Active Guard ──────────────────────────────────────────────────
  // If the cloud VPS bot is connected and active on the same WhatsApp account,
  // it owns all inbound replies. We already logged the incoming message above
  // for the desktop admin inbox UI, so exit early before sending any reply.
  if (_cloudBotActive) {
    console.log(`[Pulse Bot] Cloud bot is active — skipping local reply for ${matchable}`);
    return;
  }

  // ── Bot-to-bot loop breaker (prevents infinite automated reply loops) ──────
  if (text) {
    const localDb = database.getDb();
    const matchedStudents = findStudentsByPhone(localDb, matchable);
    const loopDecision = localLoopGuard.checkIncoming({
      schoolId: "local",
      senderPhone: matchable,
      text,
      isRegistered: Boolean(matchedStudents?.length),
    });
    if (loopDecision.action === "drop") {
      console.warn(`[Pulse Bot] Loop suppressed for ...${matchable.slice(-4)} (${loopDecision.reason})`);
      return;
    }
    if (loopDecision.action === "pause_notice") {
      console.warn(`[Pulse Bot] Loop paused for ...${matchable.slice(-4)} (${loopDecision.reason})`);
      clearSession(matchable);
      await msg.reply(loopDecision.reply);
      return;
    }
  }

  // ── Any non-numeric input OR new session → evaluate intent or show main menu ─
  // Exception: states that expect free-text input must bypass this gate so the
  // parent's typed email / custom amount reaches the correct handler below.
  // AWAITING_EXTRAS_SELECTION included so comma-separated input ("1,2,3") isn't
  // intercepted by the !numericInput main-menu gate.
  const FREE_TEXT_STATES = [
    STATE.AWAITING_EMAIL_INPUT,
    STATE.AWAITING_CUSTOM_AMOUNT,
    STATE.AWAITING_RECEIPT,
    STATE.AWAITING_EXTRAS_SELECTION,
  ];
  const inFreeTextState  = session && FREE_TEXT_STATES.includes(session.state);

  if (!inFreeTextState && (!session || !numericInput)) {
    const db = database.getDb();
    const students = findStudentsByPhone(db, matchable);

    if (!students?.length) {
      return;
    }

    const termConfig = db.prepare("SELECT * FROM school_term_config WHERE id=1").get();
    if (!termConfig) {
      await msg.reply("⚠️ School configuration is incomplete. Please contact the administrator.");
      return;
    }

    // Defensive read — app_settings may not exist on older databases that
    // haven't restarted since the schema migration that added the table.
    let schoolName = "Nexus School";
    try {
      const schoolRow = db.prepare("SELECT value FROM app_settings WHERE key='school_name'").get();
      if (schoolRow?.value) schoolName = schoolRow.value;
    } catch (_) { /* table not yet migrated — use default */ }

    if (!session) {
      session = createSession(students, termConfig, schoolName, matchable);
      setSession(matchable, session);
    } else {
      session.parentPhone = matchable;
      if (students.length > 0 && students.length !== (session.students || []).length) {
        // Refresh the student list if siblings were added/removed or a previous
        // session was created before the phone-normalisation fix.
        session.students = students;
      }
      setSession(matchable, session);
    }

    // Smart Intent Engine: check natural language query before defaulting to Main Menu
    const trimmedText = (text || "").trim().toUpperCase();
    const looksLikePin = /^(PIN|PRN)-[A-Z0-9-]+$/i.test(trimmedText) || (/^[A-Z0-9]{8,16}$/i.test(trimmedText) && !/^(MENU|HOME|HELP)$/i.test(trimmedText));

    const detected = looksLikePin ? "RESULTS" : detectIntent(text);
    const intentChoiceMap = {
      DOCUMENTS: "documents",
      FEES: "fees",
      EXTRAS: "extras",
      NEWS: "news",
      POLICIES: "policies",
      RESULTS: "result",
      ATTENDANCE: "attendance",
    };
    const inferredChoice = intentChoiceMap[detected];

    if (inferredChoice) {
      session.menuChoice = inferredChoice;
      if (inferredChoice === "documents") {
        await sendOfficialDocumentRedirect(msg, session, text);
        session.state = STATE.MENU;
        setSession(matchable, session);
        return;
      }
      if (inferredChoice === "fees") {
        await sendFeeStatus(msg, session, matchable);
        // sendFeeStatus sets its own session state (AWAITING_PAYMENT_OPTION or
        // AWAITING_RECEIPT) before returning — do NOT overwrite it here.
        return;
      }
      if (inferredChoice === "extras") {
        await sendOptionalExtras(msg, session, matchable);
        // sendOptionalExtras manages its own session state (AWAITING_EXTRAS_SELECTION or MENU)
        return;
      }
      if (inferredChoice === "news") {
        await sendNewsAnnouncements(msg, session);
        session.state = STATE.MENU;
        setSession(matchable, session);
        return;
      }
      if (inferredChoice === "policies") {
        await sendPoliciesAndFaq(msg, session);
        session.state = STATE.MENU;
        setSession(matchable, session);
        return;
      }
      if (inferredChoice === "result") {
        await enterResultMenuFlow(msg, session, matchable, looksLikePin ? trimmedText : null);
        return;
      }
      if (inferredChoice === "attendance") {
        session.state = STATE.SCOPE;
        setSession(matchable, session);
        await msg.reply(buildScopeMenu(inferredChoice, session.termConfig));
        return;
      }
    }

    session.state = STATE.MENU;
    setSession(matchable, session);
    await msg.reply(buildMainMenu(schoolName));
    return;
  }


  // Global shortcut to return to Main Menu from any state
  if (text === '0' || (text && (text.toLowerCase() === 'menu' || text.toLowerCase() === 'home'))) {
    session.state = STATE.MENU;
    setSession(matchable, session);
    await msg.reply(buildMainMenu(session.schoolName || "Nexus School"));
    return;
  }

  // ── STATE: MENU — waiting for topic selection (1, 2, 3, 4, 5, 6) ─────────────
  if (session.state === STATE.MENU) {
    const choiceMap = {
      1: "result",
      2: "attendance",
      3: "fees",
      4: "extras",
      5: "news",
      6: "policies",
      7: "documents",
    };
    const intentChoiceMap = {
      DOCUMENTS: "documents",
      FEES: "fees",
      EXTRAS: "extras",
      NEWS: "news",
      POLICIES: "policies",
      RESULTS: "result",
      ATTENDANCE: "attendance",
    };
    const choice = choiceMap[numericInput] || intentChoiceMap[detectIntent(text)];

    if (!choice) {
      await msg.reply("Please reply with *1* to *7* to choose an option, or *0* for Main Menu.");
      return;
    }

    session.menuChoice = choice;

    if (choice === "documents") {
      await sendOfficialDocumentRedirect(msg, session, text);
      session.state = STATE.MENU;
      setSession(matchable, session);
      return;
    }

    if (choice === "fees") {
      await sendFeeStatus(msg, session, matchable);
      // sendFeeStatus sets its own session state (AWAITING_PAYMENT_OPTION or
      // AWAITING_RECEIPT) before returning — do NOT overwrite it here.
      return;
    }

    if (choice === "extras") {
      await sendOptionalExtras(msg, session, matchable);
      // sendOptionalExtras manages its own session state (AWAITING_EXTRAS_SELECTION or MENU)
      return;
    }

    if (choice === "news") {
      await sendNewsAnnouncements(msg, session);
      session.state = STATE.MENU;
      setSession(matchable, session);
      return;
    }

    if (choice === "policies") {
      await sendPoliciesAndFaq(msg, session);
      session.state = STATE.MENU;
      setSession(matchable, session);
      return;
    }

    if (choice === "result") {
      await enterResultMenuFlow(msg, session, matchable, null);
      return;
    }

    session.state = STATE.SCOPE;
    setSession(matchable, session);
    await msg.reply(buildScopeMenu(choice, session.termConfig));
    return;
  }

  // ── STATE: SCOPE — waiting for period selection (1, 2, 3) ───────────────────
  const deliverPeriodSelection = async (scope, termOverride = null) => {
    session.scope = scope;
    if (session.menuChoice === "result") {
      const targetTerm = scope === "year" ? null : (termOverride ?? session.termConfig.term);
      const scopeGuard = validateResultScopeAccess(
        session.accessCheck,
        session.termConfig.academic_session,
        targetTerm,
        scope
      );
      if (!scopeGuard.ok) {
        if (scopeGuard.reason === "year_not_covered" && session.accessCheck?.granted_term) {
          await msg.reply(
            `🔒 *Full Academic Year Requires a PIN*\n\n` +
            `Complimentary access only covers *${session.accessCheck.granted_term} (${session.accessCheck.granted_session || session.termConfig.academic_session})*.\n\n` +
            `Reply *1* for Current Term, or purchase a Result Checker PIN for full-year transcripts. Reply *0* for Main Menu.`
          );
          session.state = STATE.SCOPE;
          setSession(matchable, session);
          return false;
        }
        await msg.reply(formatBlockedResultPrompt({ ...session.accessCheck, reason: scopeGuard.reason }));
        session.state = STATE.MENU;
        setSession(matchable, session);
        return false;
      }
      await sendResults(msg, session, termOverride);
    } else {
      await sendAttendance(msg, session, termOverride);
    }
    session.state = STATE.MENU;
    setSession(matchable, session);
    return true;
  };

  if (session.state === STATE.SCOPE) {
    if (numericInput === 1) {
      await deliverPeriodSelection("term");
    } else if (numericInput === 2) {
      await deliverPeriodSelection("year");
    } else if (numericInput === 3) {
      session.state = STATE.TERM_SELECT;
      setSession(matchable, session);
      await msg.reply(buildTermMenu());
    } else {
      await msg.reply("Please reply with *1*, *2*, or *3*, or *0* for Main Menu.");
    }
    return;
  }

  // ── STATE: TERM_SELECT — waiting for specific term ───────────────────────────
  if (session.state === STATE.TERM_SELECT) {
    const termMap = { 1: "First Term", 2: "Second Term", 3: "Third Term" };
    const chosenTerm = termMap[numericInput];

    if (!chosenTerm) {
      await msg.reply("Please reply with *1*, *2*, or *3* to select a term.");
      return;
    }

    await deliverPeriodSelection("specific", chosenTerm);
    return;
  }

  // ── STATE: AWAITING_PAYMENT_OPTION ──────────────────────────────────────────
  if (session.state === STATE.AWAITING_PAYMENT_OPTION) {
    if (text === '0') {
      clearSession(matchable);
      await msg.reply(buildMainMenu(session.schoolName));
      return;
    }

    if (numericInput === 1) {
      // Pay Online
      const db = database.getDb();
      let totalBalance = 0;
      const studentDetailsList = [];
      
      for (const std of session.students) {
        const row = db.prepare("SELECT COALESCE(total_billed - total_paid, 0) as bal FROM student_fees WHERE student_id = ? AND academic_session = ? AND term = ?").get(std.id, session.termConfig.academic_session, session.termConfig.term);
        const bal = row?.bal || 0;
        if (bal > 0) {
          totalBalance += bal;
          studentDetailsList.push({ id: std.id, name: std.name, balance: bal });
        }
      }

      if (totalBalance <= 0) {
        await msg.reply("🟢 All outstanding fees for this term have already been cleared. Thank you!");
        clearSession(matchable);
        return;
      }

      // Check if school has installment plans or custom payments enabled
      let installmentPlans = [];
      let allowCustom = false;
      try {
        const settingsRow = db.prepare(`SELECT value FROM app_settings WHERE key = 'fee_settings'`).get();
        const settings = settingsRow ? JSON.parse(settingsRow.value) : {};
        installmentPlans = settings.installment_plans || [];
        allowCustom = settings.allow_custom_payments !== false;
      } catch (_) {}

      session.paymentContext = {
        studentDetails: studentDetailsList,
        totalBalance: totalBalance
      };

      if (installmentPlans.length > 0 || allowCustom) {
        let partMsg = `💳 *Pay Online via Paystack*\n\n`;
        partMsg += `Total Outstanding Balance: ₦${totalBalance.toLocaleString('en-NG')}\n\n`;
        partMsg += `Choose a payment option:\n`;
        partMsg += `Reply *1* to Pay in Full\n`;
        if (installmentPlans.length > 0) {
          partMsg += `Reply *2* to Choose a Part Payment milestone\n`;
        }
        if (allowCustom) {
          partMsg += `Reply *9* for Custom Amount\n`;
        }
        partMsg += `\n_Reply 0 to cancel and return to main menu_`;

        session.state = STATE.AWAITING_ONLINE_OPTION;
        setSession(matchable, session);
        await msg.reply(partMsg);
      } else {
        await checkOrPromptEmail(msg, session, matchable, totalBalance, "Full Payment");
      }
      return;
    }

    if (numericInput === 2) {
      // Manual bank details transfer
      const db = database.getDb();
      let allowManual = true;
      try {
        const settingsRow = db.prepare(`SELECT value FROM app_settings WHERE key = 'fee_settings'`).get();
        const settings = settingsRow ? JSON.parse(settingsRow.value) : {};
        allowManual = settings.allow_manual_payments !== false;
      } catch (_) {}

      if (!allowManual) {
        await msg.reply("⚠️ Manual bank transfer payments are disabled. Please use the Pay Online option or contact the school office.");
        return;
      }

      const accounts = db.prepare("SELECT bank_name as bank, account_number as number, account_name as name, paystack_verified FROM bank_accounts WHERE is_active = 1").all();
      
      if (!accounts.length) {
        await msg.reply("⚠️ No manual payment bank details are configured. Please contact the school office.");
        clearSession(matchable);
        return;
      }

      let manualMsg = `🏦 *Manual Payment Accounts*\n\n`;
      accounts.forEach(a => {
        manualMsg += `*${a.bank}*${a.paystack_verified ? ' (✅ Verified)' : ''}\n${a.number} — ${a.name}\n\n`;
      });
      manualMsg += `${DIV}\n📤 *Submit Proof of Payment*\nReply to this message with a clear *photo or screenshot* of your transfer receipt.\n\n_Reply 0 to return to the main menu_`;

      session.state = STATE.AWAITING_RECEIPT;
      setSession(matchable, session);
      await msg.reply(manualMsg);
      return;
    }

    // Re-prompt with a balance reminder so the parent has context
    let rePromptBalance = '';
    try {
      const db = database.getDb();
      let runningTotal = 0;
      for (const std of session.students) {
        const row = db.prepare("SELECT COALESCE(total_billed - total_paid, 0) as bal FROM student_fees WHERE student_id = ? AND academic_session = ? AND term = ?").get(std.id, session.termConfig.academic_session, session.termConfig.term);
        runningTotal += row?.bal || 0;
      }
      if (runningTotal > 0) rePromptBalance = `\n\nOutstanding Balance: *₦${runningTotal.toLocaleString('en-NG')}*`;
    } catch (_) {}
    await msg.reply(`⚠️ Please choose a valid option:${rePromptBalance}\n\nReply *1* to Pay Online via Paystack\nReply *2* to Pay via Manual Bank Transfer\nReply *0* to return to the Main Menu`);
    return;
  }

  // ── STATE: AWAITING_ONLINE_OPTION ───────────────────────────────────────────
  if (session.state === STATE.AWAITING_ONLINE_OPTION) {
    if (text === '0') {
      clearSession(matchable);
      await msg.reply(buildMainMenu(session.schoolName));
      return;
    }

    if (numericInput === 1) {
      const totalBalance = session.paymentContext.totalBalance;
      await checkOrPromptEmail(msg, session, matchable, totalBalance, "Full Payment");
      return;
    }

    if (numericInput === 9) {
      const db = database.getDb();
      let allowCustom = true;
      try {
        const settingsRow = db.prepare(`SELECT value FROM app_settings WHERE key = 'fee_settings'`).get();
        const settings = settingsRow ? JSON.parse(settingsRow.value) : {};
        allowCustom = settings.allow_custom_payments !== false;
      } catch (_) {}

      if (!allowCustom) {
        await msg.reply("⚠️ Custom payment amount is not enabled for this school.");
        return;
      }

      session.state = STATE.AWAITING_CUSTOM_AMOUNT;
      setSession(matchable, session);
      const priorRem = Number(session.paymentContext?.totalPriorRemaining || 0);
      await msg.reply(
        `💳 *Custom Payment Amount*\n\n` +
        `Outstanding Balance: *₦${Number(session.paymentContext?.totalBalance || 0).toLocaleString('en-NG')}*\n` +
        (priorRem > 0 ? `⚠️ _Includes ₦${priorRem.toLocaleString('en-NG')} Previous Debt (settled first)._\n\n` : `\n`) +
        `Enter the amount you wish to pay in Naira (e.g. *15000*):\n\n_Reply 0 to return to main menu_`
      );
      return;
    }

    if (numericInput === 2) {
      const db = database.getDb();
      let installmentPlans = [];
      let allowCustom = true;
      try {
        const settingsRow = db.prepare(`SELECT value FROM app_settings WHERE key = 'fee_settings'`).get();
        const settings = settingsRow ? JSON.parse(settingsRow.value) : {};
        installmentPlans = settings.installment_plans || [];
        allowCustom = settings.allow_custom_payments !== false;
      } catch (_) {}

      // V2: Filter plans that have reached max occurrences
      const activePlans = [];
      for (const plan of installmentPlans) {
        const limit = plan.max_occurrences !== undefined ? Number(plan.max_occurrences) : 0;
        if (limit > 0) {
          const mLabel = `Milestone: ${plan.label} (${plan.percent}%)`;
          const countRow = db.prepare(`
            SELECT COUNT(*) as count 
            FROM fee_payment_sessions 
            WHERE parent_phone = ? 
              AND status = 'settled' 
              AND payment_type = ?
          `).get(matchable, mLabel);
          const count = countRow?.count || 0;
          if (count >= limit) {
            continue; // Skip this plan
          }
        }
        activePlans.push(plan);
      }

      if (activePlans.length === 0) {
        await msg.reply("⚠️ Milestone payment plans are either completed or unavailable. Please pay the remaining balance in full.");
        return;
      }

      session.paymentContext.activePlans = activePlans;
      const totalBalance = session.paymentContext.totalBalance;
      const priorRem = Number(session.paymentContext?.totalPriorRemaining || 0);

      let milestoneMsg = `💳 *Select Milestone Payment*\n\n`;
      milestoneMsg += `Outstanding Balance: *₦${Number(totalBalance || 0).toLocaleString('en-NG')}*\n`;
      if (priorRem > 0) {
        milestoneMsg += `⚠️ _Includes ₦${priorRem.toLocaleString('en-NG')} Previous Debt (settled first)._\n`;
      }
      milestoneMsg += `\n`;
      activePlans.forEach((plan, index) => {
        const amt = Math.round((plan.percent / 100) * totalBalance);
        milestoneMsg += `Reply *${index + 1}* for *${plan.label}* — ${plan.percent}% (₦${amt.toLocaleString('en-NG')})\n`;
      });
      if (allowCustom) {
        milestoneMsg += `Reply *9* for *Custom Amount*\n\n`;
      } else {
        milestoneMsg += `\n`;
      }
      milestoneMsg += `_Reply 0 to return to main menu_`;

      session.state = STATE.AWAITING_PARTIAL_PLAN;
      setSession(matchable, session);
      await msg.reply(milestoneMsg);
      return;
    }

    await msg.reply("Please reply with *1* (Pay in Full), *2* (Milestone Payment), *9* (Custom Amount), or *0* (Cancel).");
    return;
  }

  // ── STATE: AWAITING_PARTIAL_PLAN ───────────────────────────────────────────
  if (session.state === STATE.AWAITING_PARTIAL_PLAN) {
    if (text === '0') {
      clearSession(matchable);
      await msg.reply(buildMainMenu(session.schoolName));
      return;
    }

    if (numericInput === 9) {
      session.state = STATE.AWAITING_CUSTOM_AMOUNT;
      setSession(matchable, session);
      await msg.reply(`💳 *Custom Payment Amount*\n\nPlease enter the exact amount you wish to pay in Naira (e.g. *15000*):`);
      return;
    }

    const selectedIndex = numericInput - 1;
    const activePlans = session.paymentContext.activePlans || [];
    const plan = activePlans[selectedIndex];

    if (!plan) {
      await msg.reply(`Please reply with a number from 1 to ${activePlans.length}, 9 for Custom, or 0 to cancel.`);
      return;
    }

    const totalBalance = session.paymentContext.totalBalance;
    const partialAmount = Math.round((plan.percent / 100) * totalBalance);
    await checkOrPromptEmail(msg, session, matchable, partialAmount, `Milestone: ${plan.label} (${plan.percent}%)`, plan.percent);
    return;
  }

  // ── STATE: AWAITING_EXTRAS_SELECTION ──────────────────────────────────────────
  if (session.state === STATE.AWAITING_EXTRAS_SELECTION) {
    if (text === '0') {
      clearSession(matchable);
      await msg.reply(buildMainMenu(session.schoolName));
      return;
    }

    const selectableExtras = session.selectableExtras || [];

    // ── Parse selection — supports single ("2") or comma-separated ("1,2,3") ──
    const rawParts = text.split(',').map(p => p.trim()).filter(Boolean);
    const selectedIndices = rawParts
      .map(p => parseInt(p, 10) - 1)            // convert 1-based to 0-based
      .filter(i => !isNaN(i) && i >= 0 && i < selectableExtras.length);

    if (selectedIndices.length === 0) {
      const range = selectableExtras.length === 1
        ? '*1*'
        : `*1* to *${selectableExtras.length}*`;
      await msg.reply(
        `⚠️ Invalid selection.\n` +
        `Reply with a number ${range} to select an item, or comma-separated (e.g. *1,2,3*) for multiple.\n` +
        `Reply *0* for Main Menu.`
      );
      return;
    }

    // Deduplicate (in case user sends "1,1,2")
    const uniqueIndices = [...new Set(selectedIndices)];
    const chosenExtras = uniqueIndices.map(i => selectableExtras[i]);

    // Auto opt-in each chosen extra for every student in this session
    const db = database.getDb();
    const termConfig = session.termConfig;
    for (const stu of session.students) {
      for (const ex of chosenExtras) {
        try {
          db.prepare(`
            INSERT OR IGNORE INTO student_extra_selections (student_id, extra_id, academic_session, term)
            VALUES (?, ?, ?, ?)
          `).run(stu.id, ex.id, termConfig.academic_session, termConfig.term);
        } catch (_) {}
      }
    }

    // Build combined label and total
    const itemNames = chosenExtras.map(e => e.item_name).join(', ');
    const perStudentTotal = chosenExtras.reduce((sum, e) => sum + Number(e.amount), 0);
    const totalAmount = perStudentTotal * session.students.length;

    session.paymentContext = {
      studentDetails: session.students.map(s => ({
        id: s.id, name: s.name, balance: perStudentTotal,
      })),
      totalBalance: totalAmount,
      extraIds: chosenExtras.map(e => e.id),
      extraItemName: itemNames,
    };

    const paymentLabel = chosenExtras.length === 1
      ? `Optional Extra: ${itemNames}`
      : `Optional Extras (${chosenExtras.length} items): ${itemNames}`;

    await checkOrPromptEmail(msg, session, matchable, totalAmount, paymentLabel);
    return;
  }

  // ── STATE: AWAITING_CUSTOM_AMOUNT ──────────────────────────────────────────
  if (session.state === STATE.AWAITING_CUSTOM_AMOUNT) {
    if (text === '0') {
      clearSession(matchable);
      await msg.reply(buildMainMenu(session.schoolName));
      return;
    }

    const customAmt = parseFloat(text.replace(/,/g, ''));
    const totalBalance = session.paymentContext.totalBalance;

    if (isNaN(customAmt) || customAmt <= 0) {
      await msg.reply("⚠️ Invalid amount. Please enter a valid number greater than 0 (e.g. *10000*):");
      return;
    }

    if (customAmt > totalBalance) {
      await msg.reply(`⚠️ The amount entered (₦${customAmt.toLocaleString('en-NG')}) exceeds your outstanding balance (₦${totalBalance.toLocaleString('en-NG')}).\nPlease enter a smaller amount:`);
      return;
    }

    const percentage = Math.round((customAmt / totalBalance) * 100);
    await checkOrPromptEmail(msg, session, matchable, customAmt, "Custom Partial Payment", percentage);
    return;
  }

  // ── STATE: AWAITING_RECEIPT — parent is expected to send a media file ─────────
  if (session.state === STATE.AWAITING_RECEIPT) {
    // Allow "0" to cancel
    if (text === '0') {
      clearSession(matchable);
      await msg.reply(buildMainMenu(session.schoolName));
      return;
    }
    // Non-media text while waiting — re-prompt
    if (!msg.hasMedia) {
      await msg.reply(`📤 Please send a *photo or screenshot* of your bank transfer receipt, or reply *0* to return to the main menu.`);
      return;
    }

    // Download media
    let media;
    try { media = await msg.downloadMedia(); } catch(e) {
      await msg.reply(`⚠️ Could not receive the image. Please try again or contact the school office.`);
      return;
    }

    clearSession(matchable);

    const db = database.getDb();
    const termConfig = session.termConfig;

    // Get tier
    let tier = 'Gold';
    try {
      const ls = db.prepare(`SELECT value FROM app_settings WHERE key='license_payload'`).get();
      if (ls) tier = JSON.parse(ls.value).tier || 'Gold';
    } catch(_) {}

    // Build base64
    const fileDataB64 = media.data; // already base64 from wwebjs
    const fileType    = media.mimetype || 'image/jpeg';

    // Extract PDF text if applicable
    let pdfRawText = null;
    if (fileType === 'application/pdf') {
      try {
        const { extractPdfText } = require('./receipt-analysis');
        const pr = await extractPdfText(fileDataB64);
        pdfRawText = pr.ok ? pr.text : null;
      } catch(_) {}
    }

    // AI analysis (available when Gemini API key is configured)
    let aiFields = {};
    try {
      const { analyzeReceiptAI, fuzzyNameMatch } = require('./receipt-analysis');
      const keyRow = db.prepare(`SELECT value FROM app_settings WHERE key='gemini_api_key'`).get();
      const gemKey = keyRow?.value || null;
      if (gemKey) {
        const ai = await analyzeReceiptAI(fileDataB64, fileType, gemKey);
        if (ai.ok) {
          aiFields = {
            extracted_amount:     ai.amount,
            extracted_reference:  ai.reference,
            extracted_date:       ai.date,
            extracted_payer_name: ai.payerName,
            extracted_bank:       ai.bank,
            extracted_confidence: ai.confidence,
            ai_raw_response:      ai.rawResponse,
          };
          // Name match against first student found
          const firstStu = db.prepare(`SELECT parent_name FROM students WHERE id=?`).get(session.students[0]?.id);
          if (firstStu?.parent_name && ai.payerName)
            aiFields.name_match_score = fuzzyNameMatch(firstStu.parent_name, ai.payerName);
        }
      }
    } catch(e) { console.warn('[Pulse] AI receipt analysis failed:', e.message); }

    // Insert receipt for each student linked to this parent
    const ins = db.prepare(`
      INSERT INTO payment_receipts
        (student_id, submitted_via, file_data_b64, file_type,
         extracted_amount, extracted_reference, extracted_date, extracted_payer_name,
         extracted_bank, extracted_confidence, name_match_score,
         pdf_raw_text, ai_raw_response, academic_session, term, status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')
    `);

    for (const stu of session.students) {
      try {
        ins.run(
          stu.id, 'whatsapp', fileDataB64, fileType,
          aiFields.extracted_amount     ?? null, aiFields.extracted_reference  ?? null,
          aiFields.extracted_date       ?? null, aiFields.extracted_payer_name ?? null,
          aiFields.extracted_bank       ?? null, aiFields.extracted_confidence ?? null,
          aiFields.name_match_score     ?? null,
          pdfRawText, aiFields.ai_raw_response ?? null,
          termConfig.academic_session, termConfig.term
        );
      } catch(_) {}
    }

    // Notify hub
    try {
      const { mainWindow: mw } = require('electron').app._windows || {};
      // Use global mainWindowRef set at initPulseBot
      if (mainWindowRef && !mainWindowRef.isDestroyed()) {
        const pending = db.prepare(`SELECT COUNT(*) as c FROM payment_receipts WHERE status='pending'`).get().c;
        mainWindowRef.webContents.send('receipt:new', { count: pending, studentName: session.students[0]?.name || 'A parent' });
      }
    } catch(_) {}

    // Reply with extracted AI fields when available
    const fmt = (n) => `₦${Number(n||0).toLocaleString('en-NG')}`;
    if (aiFields.extracted_amount != null) {
      const confPct = Math.round((aiFields.extracted_confidence || 0) * 100);
      let reply = `✅ *Receipt Received*\n${DIV}\n\n`;
      if (aiFields.extracted_amount)     reply += `💰 Amount:    *${fmt(aiFields.extracted_amount)}*\n`;
      if (aiFields.extracted_bank)       reply += `🏦 Bank:      ${aiFields.extracted_bank}\n`;
      if (aiFields.extracted_reference)  reply += `📋 Reference: ${aiFields.extracted_reference}\n`;
      if (aiFields.extracted_date)       reply += `📅 Date:      ${aiFields.extracted_date}\n`;
      if (aiFields.extracted_payer_name) reply += `👤 Payer:     ${aiFields.extracted_payer_name}\n`;
      reply += `\n_Our admin team will verify and update your fees record. You will receive a confirmation message once approved._\n_Powered by Nexus Pulse_ 🎓`;
      await msg.reply(reply);
    } else {
      await msg.reply(`✅ *Receipt Received!*\n\nOur admin team will verify and update your fee record.\n_You will be notified once approved._\n\n_Powered by Nexus Pulse_ 🎓`);
    }
    return;
  }

  // ── STATE: AWAITING_EMAIL_INPUT ──────────────────────────────────────────────
  if (session.state === STATE.AWAITING_EMAIL_INPUT) {
    if (text === '0') {
      clearSession(matchable);
      await msg.reply(buildMainMenu(session.schoolName));
      return;
    }

    const txContext = session.paymentContext?.pendingTx;
    if (!txContext) {
      clearSession(matchable);
      await msg.reply("⚠️ Session error. Please request your fees menu again to start over.");
      return;
    }

    const input = text.trim();
    let emailToUse = null;

    if (input === '1' && session.paymentContext.existingEmail) {
      emailToUse = session.paymentContext.existingEmail;
    } else if (input === '2') {
      // Fetch fallback email from fee settings
      const db = database.getDb();
      try {
        const settingsRow = db.prepare(`SELECT value FROM app_settings WHERE key = 'fee_settings'`).get();
        const settings = settingsRow ? JSON.parse(settingsRow.value) : {};
        emailToUse = settings.fallback_email || `parent-${matchable}@nexusos.com.ng`;
      } catch (_) {
        emailToUse = `parent-${matchable}@nexusos.com.ng`;
      }
    } else {
      // Check if it is a valid email format
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (emailRegex.test(input)) {
        emailToUse = input;
        // Update database for all students in this session to clean data!
        const db = database.getDb();
        try {
          db.transaction(() => {
            const updateStmt = db.prepare("UPDATE students SET parent_email = ? WHERE id = ?");
            for (const std of session.students) {
              updateStmt.run(input, std.id);
            }
          })();
          await msg.reply("✅ Email address updated in our school records.");
        } catch (dbErr) {
          console.error("[Pulse Bot] Failed to update parent email:", dbErr.message);
        }
      } else {
        await msg.reply("⚠️ Invalid input. Please type a valid email address (e.g. *parent@domain.com*) or reply *2* to skip and use fallback email.");
        return;
      }
    }

    // Show channel selection prompt instead of going straight to Paystack
    session.paymentContext.resolvedEmail = emailToUse;
    session.state = STATE.AWAITING_PAYMENT_CHANNEL;
    setSession(matchable, session);

    const breakdown = calculatePaymentBreakdown(txContext.amount);
    const platformFeeStr = formatNaira(breakdown.platformFeeNaira);

    let dvaInfo = null;
    try {
      const dvaRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_dva'").get();
      if (dvaRow && dvaRow.value) {
        dvaInfo = JSON.parse(dvaRow.value);
      }
    } catch (_) {}
    const hasDva = !!(dvaInfo && dvaInfo.account_number);

    let channelMsg = ``;
    const transferGrossCeil = Math.ceil(breakdown.transfer.grossNaira);
    const transferFeeCeil = transferGrossCeil - txContext.amount - breakdown.platformFeeNaira;

    if (!hasDva) {
      channelMsg += `💳 *Payment Method for ${formatNaira(txContext.amount)}*\n\n`;
      channelMsg += `Reply *1* for *Debit / Credit Card & Online Checkout*\n`;
      channelMsg += `   • Platform Fee: ${platformFeeStr}\n`;
      channelMsg += `   • Processing Fee: ${formatNaira(breakdown.card.gatewayFeeNaira)}\n`;
      channelMsg += `   • Total to Pay: *${formatNaira(breakdown.card.grossNaira)}*\n\n`;
    } else if (breakdown.cheapestChannel === 'bank_transfer') {
      channelMsg += `💳 *Choose Payment Method for ${formatNaira(txContext.amount)}*\n\n`;
      channelMsg += `Reply *1* for *Direct Bank Transfer* 🟢 *(Cheapest · Save ${formatNaira(breakdown.savingsNaira)})*\n`;
      channelMsg += `   • Platform Fee: ${platformFeeStr}\n`;
      channelMsg += `   • Transfer Fee: ${formatNaira(transferFeeCeil)}\n`;
      channelMsg += `   • Total to Pay: *${formatNaira(transferGrossCeil)}*\n\n`;
      channelMsg += `Reply *2* for *Debit / Credit Card*\n`;
      channelMsg += `   • Platform Fee: ${platformFeeStr}\n`;
      channelMsg += `   • Card Processing Fee: ${formatNaira(breakdown.card.gatewayFeeNaira)}\n`;
      channelMsg += `   • Total to Pay: *${formatNaira(breakdown.card.grossNaira)}*\n\n`;
    } else {
      channelMsg += `💳 *Choose Payment Method for ${formatNaira(txContext.amount)}*\n\n`;
      channelMsg += `Reply *1* for *Debit / Credit Card* 🟢 *(Cheapest · Save ${formatNaira(breakdown.savingsNaira)})*\n`;
      channelMsg += `   • Platform Fee: ${platformFeeStr}\n`;
      channelMsg += `   • Card Processing Fee: ${formatNaira(breakdown.card.gatewayFeeNaira)}\n`;
      channelMsg += `   • Total to Pay: *${formatNaira(breakdown.card.grossNaira)}*\n\n`;
      channelMsg += `Reply *2* for *Direct Bank Transfer*\n`;
      channelMsg += `   • Platform Fee: ${platformFeeStr}\n`;
      channelMsg += `   • Transfer Fee: ${formatNaira(transferFeeCeil)}\n`;
      channelMsg += `   • Total to Pay: *${formatNaira(transferGrossCeil)}*\n\n`;
    }
    channelMsg += `_Reply 0 to cancel and return to main menu_`;
    await msg.reply(channelMsg);
    return;
  }

  // ── STATE: AWAITING_PAYMENT_CHANNEL ─────────────────────────────────────────
  if (session.state === STATE.AWAITING_PAYMENT_CHANNEL) {
    if (text === '0') {
      clearSession(matchable);
      await msg.reply(buildMainMenu(session.schoolName));
      return;
    }

    const txContext = session.paymentContext?.pendingTx;
    const parentEmail = session.paymentContext?.resolvedEmail;
    if (!txContext || !parentEmail) {
      clearSession(matchable);
      await msg.reply("⚠️ Session error. Please request your fees menu again to start over.");
      return;
    }

    const db = database.getDb();
    let dvaInfo = null;
    try {
      const dvaRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_dva'").get();
      if (dvaRow && dvaRow.value) {
        dvaInfo = JSON.parse(dvaRow.value);
      }
    } catch (_) {}
    const hasDva = !!(dvaInfo && dvaInfo.account_number);

    const breakdown = calculatePaymentBreakdown(txContext.amount);
    let chosenChannel;
    if (!hasDva) {
      chosenChannel = 'card';
    } else if (breakdown.cheapestChannel === 'bank_transfer') {
      chosenChannel = numericInput === 1 ? 'bank_transfer' : 'card';
    } else {
      chosenChannel = numericInput === 1 ? 'card' : 'bank_transfer';
    }

    await generatePaystackLink(msg, session, matchable, txContext.amount, txContext.paymentType, parentEmail, txContext.percentage, chosenChannel);
    return;
  }


}

// ─── Paystack Email Validation / Collection Hook ──────────────────────────────
async function checkOrPromptEmail(msg, session, matchable, amount, paymentType, percentage = null) {
  const db = database.getDb();
  let existingEmail = null;
  for (const std of session.students) {
    const studentRow = db.prepare("SELECT parent_email FROM students WHERE id = ?").get(std.id);
    if (studentRow?.parent_email) {
      existingEmail = studentRow.parent_email;
      break;
    }
  }

  // Save transaction details to continue after email is confirmed
  session.paymentContext = {
    ...session.paymentContext,
    pendingTx: { amount, paymentType, percentage },
    existingEmail
  };
  session.state = STATE.AWAITING_EMAIL_INPUT;
  setSession(matchable, session); // ← keyed on matchable, NOT msg.from

  if (existingEmail) {
    let confirmMsg = `📧 *Confirm Your Email Address*\n\n`;
    confirmMsg += `Paystack requires a valid email address to send your payment receipt.\n\n`;
    confirmMsg += `Registered Email: *${existingEmail}*\n\n`;
    confirmMsg += `Reply *1* to use this email.\n`;
    confirmMsg += `Reply *2* to skip and use the school's fallback address.\n\n`;
    confirmMsg += `_Or type a new email address directly to update it._`;
    await msg.reply(confirmMsg);
  } else {
    let promptMsg = `📧 *Email Address Required*\n\n`;
    promptMsg += `Paystack requires a valid email address to send your payment receipt.\n\n`;
    promptMsg += `Currently: *None registered*\n\n`;
    promptMsg += `- *Type your email address* directly (e.g. *parent@example.com*) to save it.\n`;
    promptMsg += `- Reply *2* to skip and use the school's fallback address.`;
    await msg.reply(promptMsg);
  }
}

// ─── Paystack Transaction Link Generator ───────────────────────────────────────
async function generatePaystackLink(msg, session, matchable, amount, paymentType, parentEmail, percentage = null, chosenChannel = 'bank_transfer') {
  const db = database.getDb();

  // 2. Query active collection subaccount code
  let activeAcc = null;
  try {
    const activeAccRow = db.prepare("SELECT value FROM app_settings WHERE key = 'fee_settings'").get();
    const settings = activeAccRow ? JSON.parse(activeAccRow.value) : {};
    const activeId = settings.active_bank_account_id;
    if (activeId) {
      activeAcc = db.prepare("SELECT subaccount_code FROM bank_accounts WHERE id = ? AND paystack_verified = 1").get(activeId);
    }
  } catch (_) {}

  if (!activeAcc) {
    activeAcc = db.prepare("SELECT subaccount_code FROM bank_accounts WHERE is_active = 1 AND paystack_verified = 1 AND subaccount_code IS NOT NULL LIMIT 1").get();
  }

  const subaccountCode = activeAcc?.subaccount_code;

  if (!subaccountCode) {
    await msg.reply("⚠️ The school has not fully set up their Paystack settlement account. Please contact the school office.");
    clearSession(matchable);
    return;
  }

  // 3. Generate Paystack reference
  const reference = `PAY-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;

  try {
    await msg.reply("⏳ _Generating your secure checkout link..._");

    // Use the unified fee engine to compute correct amounts per channel
    const breakdown = calculatePaymentBreakdown(amount);
    const isCard = chosenChannel === 'card';
    // Check if school has a Dedicated Virtual Account configured
    let dvaInfo = null;
    try {
      const dvaRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_dva'").get();
      if (dvaRow && dvaRow.value) {
        dvaInfo = JSON.parse(dvaRow.value);
      }
    } catch (_) {}
    const hasDva = !!(dvaInfo && dvaInfo.account_number);

    // CRITICAL RATE FIX: If no DVA configured or channel is card, ALWAYS use card rate (1.5% + ₦100)
    // so hosted checkout bank transfer deductions match the collected amount exactly.
    const effectiveIsCard = isCard || !hasDva;
    const channelData = effectiveIsCard ? breakdown.card : breakdown.dva;

    const baseKobo = breakdown.baseKobo;
    const platformFeeKobo = breakdown.platformFeeKobo;
    const platformFeeNaira = breakdown.platformFeeNaira;

    // For DVA transfer, ceiling-round to nearest whole Naira to prevent mobile banking rounding shortfall
    const grossNaira = effectiveIsCard ? channelData.grossNaira : Math.ceil(channelData.grossNaira);
    const gatewayFeeNaira = effectiveIsCard ? channelData.gatewayFeeNaira : (grossNaira - amount - platformFeeNaira);
    const grossKobo = Math.round(grossNaira * 100);
    const gatewayFeeKobo = Math.round(gatewayFeeNaira * 100);

    // If DVA is configured and direct transfer chosen: restricted to transfer
    // If hosted checkout: allow card, bank_transfer, ussd on Paystack page
    const paystackChannels = (hasDva && !isCard)
      ? ['bank_transfer', 'ussd']
      : ['card', 'bank_transfer', 'ussd'];

    // ── DVA Direct Bank Transfer path ────────────────────────────────────────
    // A Dedicated Virtual Account is a static NUBAN — no Paystack checkout URL needed.
    // Skip paystackService.initializeTransaction() entirely for DVA transfers so a
    // stale subaccount code or Paystack API hiccup can NEVER block parents from
    // seeing the bank details.
    if (hasDva && !isCard) {
      const dvaReference = `DVA-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
      const studentIds = session.students.map(s => s.id).join(",");
      try {
        db.prepare(`
          INSERT INTO fee_payment_sessions (parent_phone, student_ids, total_amount, payment_type, partial_percent, paystack_ref, paystack_access_code, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
        `).run(matchable, studentIds, amount, paymentType, percentage, dvaReference, '');
      } catch (sessionErr) {
        console.warn("[Pulse Bot] DVA session insert warning (non-fatal):", sessionErr.message);
      }

      let dvaMsg = `🏦 *Direct Bank Transfer*\n\n`;
      dvaMsg += `Plan: *${paymentType}*\n`;
      dvaMsg += `School Fee: *${formatNaira(amount)}*\n`;
      dvaMsg += `Platform Fee: *${formatNaira(platformFeeNaira)}*\n`;
      dvaMsg += `Transfer Fee: *${formatNaira(gatewayFeeNaira)}*\n\n`;
      dvaMsg += `Total to Transfer: *${formatNaira(grossNaira)}*\n\n`;
      dvaMsg += `🏦 *Bank:* ${dvaInfo.bank_name || 'Wema Bank'}\n`;
      dvaMsg += `🔢 *Account Number:* \`${dvaInfo.account_number}\`\n`;
      dvaMsg += `🏷️ *Account Name:* ${dvaInfo.account_name || 'School Settlement'}\n\n`;
      dvaMsg += `⚠️ *Important:* Please put your phone number (\`${matchable}\`) in the transfer remarks/narration.\n\n`;
      dvaMsg += `_Once payment is successful, your school records will update automatically._`;

      clearSession(matchable);
      await msg.reply(dvaMsg);
      return;
    }

    // ── Card / Hosted Checkout path ───────────────────────────────────────────
    const splitParams = getHostedCheckoutSplitParams(breakdown, 'card');

    const tx = await paystackService.initializeTransaction({
      email: parentEmail,
      amount: grossKobo,
      transactionCharge: splitParams.transactionChargeKobo,
      reference: reference,
      subaccountCode: subaccountCode,
      bearer: 'account',
      channels: ['card', 'bank_transfer', 'ussd'],
      callbackUrl: "https://nexusos.com.ng/payment-complete",
      metadata: {
        base_amount:           amount,
        platform_enabling_fee: platformFeeNaira,
        gateway_fee:           gatewayFeeNaira,
        gateway_channel:       chosenChannel,
        gross_amount:          grossNaira,
        custom_fields: [
          { display_name: 'School Fee',       variable_name: 'base_amount',   value: formatNaira(amount) },
          { display_name: 'Platform Fee',     variable_name: 'platform_fee',  value: formatNaira(platformFeeNaira) },
          { display_name: 'Processing Fee',   variable_name: 'gateway_fee',   value: formatNaira(gatewayFeeNaira) },
          { display_name: 'Total Charged',    variable_name: 'gross',         value: formatNaira(grossNaira) },
        ]
      }
    });

    if (tx && tx.authorization_url) {
      const studentIds = session.students.map(s => s.id).join(",");
      db.prepare(`
        INSERT INTO fee_payment_sessions (parent_phone, student_ids, total_amount, payment_type, partial_percent, paystack_ref, paystack_access_code, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
      `).run(matchable, studentIds, amount, paymentType, percentage, reference, tx.access_code);

      let payLinkMsg = `🔗 *Secure Checkout Link*\n\n`;
      payLinkMsg += `Plan: *${paymentType}*\n`;
      payLinkMsg += `School Fee: *${formatNaira(amount)}*\n`;
      payLinkMsg += `Platform Fee: *${formatNaira(platformFeeNaira)}*\n`;
      payLinkMsg += `Processing Fee: *${formatNaira(gatewayFeeNaira)}*\n\n`;
      payLinkMsg += `Total to Pay: *${formatNaira(grossNaira)}*\n\n`;
      payLinkMsg += `👉 *Tap the link below to complete your payment securely via Paystack:*\n`;
      payLinkMsg += `${tx.authorization_url}\n\n`;
      payLinkMsg += `_Channel: Card, Bank Transfer & USSD. Once payment is confirmed, your school records will update automatically._`;

      clearSession(matchable);
      await msg.reply(payLinkMsg);
    } else {
      throw new Error("Invalid transaction response");
    }
  } catch (err) {
    console.error("[Pulse Bot] Paystack transaction initialization failed:", err.message);
    await msg.reply(`⚠️ Failed to generate online payment checkout link: ${err.message}.\nPlease choose Manual Transfer instead.`);
  }
}


// Defensive patch: WhatsApp Web internal memoization getter throws
// "Data passed to getter must include an id property" when interacting with
// contacts that are un-cached or lack an .id property on their model.
async function ensureLidSafetyPatch(botClient) {
  if (!botClient?.pupPage) return;
  try {
    await botClient.pupPage.evaluate(() => {
      try {
        const patchModule = (modName) => {
          try {
            const mod = window.require(modName);
            if (mod && !mod._antiCrashPatched) {
              mod._antiCrashPatched = true;
              for (const k of Object.keys(mod)) {
                if (typeof mod[k] === 'function') {
                  const orig = mod[k];
                  mod[k] = function(contact, ...args) {
                    if (!contact) return false;
                    if (!contact.id) {
                      contact.id = contact.wid || contact.phoneNumber || { _serialized: 'user@c.us', user: 'user' };
                    }
                    try {
                      return orig.call(this, contact, ...args);
                    } catch (e) {
                      if (e && e.message && e.message.includes('Data passed to getter must include an id property')) {
                        return false;
                      }
                      throw e;
                    }
                  };
                }
              }
            }
          } catch (_) {}
        };

        patchModule('WAWebContactGetters');
        patchModule('WAWebFrontendContactGetters');

        // Patch WAWebUserPrefsMeUser so getMaybeMePnUser falls back to LID user (and vice-versa).
        // Prevents: "Data passed to getter must include an id property (it's how we memoize) but got undefined"
        // caused when getMaybeMePnUser() returns undefined in LID-mode sessions.
        try {
          const userPrefs = window.require('WAWebUserPrefsMeUser');
          if (userPrefs && !userPrefs._pnFallbackPatched) {
            userPrefs._pnFallbackPatched = true;
            const origPn = userPrefs.getMaybeMePnUser;
            const origLid = userPrefs.getMaybeMeLidUser;
            const getAnyMe = () => {
              try {
                return window.require('WAWebConnModel')?.Conn?.wid;
              } catch (_) {
                return null;
              }
            };
            userPrefs.getMaybeMePnUser = function() {
              return origPn?.() || origLid?.() || getAnyMe();
            };
            userPrefs.getMaybeMeLidUser = function() {
              return origLid?.() || origPn?.() || getAnyMe();
            };
          }
        } catch (_) {}

        // Patch WAWebWidFactory.createWidFromWidLike so it never throws on undefined
        try {
          const widFactory = window.require('WAWebWidFactory');
          if (widFactory && !widFactory._safeCreateWidPatched) {
            widFactory._safeCreateWidPatched = true;
            const origCreateWid = widFactory.createWidFromWidLike;
            widFactory.createWidFromWidLike = function(widLike) {
              if (!widLike) return null;
              try {
                return origCreateWid.call(this, widLike);
              } catch (_) {
                return null;
              }
            };
          }
        } catch (_) {}

        // Patch WAWebMsgGetters so getSender never throws on any internal error
        try {
          const msgGetters = window.require('WAWebMsgGetters');
          if (msgGetters && !msgGetters._safeGetSenderPatched) {
            msgGetters._safeGetSenderPatched = true;
            const origGetSender = msgGetters.getSender;
            msgGetters.getSender = function(msg, ...args) {
              if (msg && !msg.id) {
                msg.id = msg.key || { toString: () => 'msg_' + Date.now() };
              }
              try {
                const res = origGetSender.call(this, msg, ...args);
                if (res) return res;
              } catch (_) {}
              return msg?.from || msg?.author || (window.require('WAWebUserPrefsMeUser')?.getMaybeMePnUser?.() || window.require('WAWebUserPrefsMeUser')?.getMaybeMeLidUser?.());
            };
            const origGetOrigSender = msgGetters.getOriginalSender;
            msgGetters.getOriginalSender = function(msg, ...args) {
              try {
                const res = origGetOrigSender?.call(this, msg, ...args);
                if (res) return res;
              } catch (_) {}
              return msg?.from || msg?.author || null;
            };
          }
        } catch (_) {}
      } catch (_) {}
    });
  } catch (_) {}
}

// ─── Module Exports ────────────────────────────────────────────────────────────
module.exports = {
  initPulseBot,
  onBotReady,
  startPulse,
  destroyPulse,
  sendFeeStatus,
  getPulseStatus: () => {
    if (!client) return { status: "disconnected" };
    if (isReady) return { status: "ready" };
    if (qrCodeData) return { status: "qr", data: qrCodeData };
    return { status: "starting" };
  },
  setCloudBotActive: (active) => {
    _cloudBotActive = !!active;
    console.log(`[Pulse Bot] Cloud bot active status updated: ${_cloudBotActive}`);
  },
  isCloudBotActive: () => _cloudBotActive,
  sendOTP: async (phone, pin, schoolName) => {
    if (!client || !isReady) throw new Error("WhatsApp bot not ready");
    if (client.pupPage?.isClosed()) {
      isReady = false;
      destroyPulse();
      throw new Error('WhatsApp is reconnecting after a page reload. Please wait 30 seconds and try again.');
    }
    // Normalize phone to E.164 robustly
    let target = phone.replace(/\D/g, "");
    if (target.length === 10) target = "234" + target;
    else if (target.length === 11 && target.startsWith("0")) target = "234" + target.slice(1);
    if (!target.includes("@c.us")) target += "@c.us";

    await ensureLidSafetyPatch(client);

    try {
      const numberId = await client.getNumberId(target);
      // NEVER overwrite with @lid — whatsapp-web.js requires @c.us for 1-on-1 sends
      if (numberId?._serialized && !numberId._serialized.includes('@lid')) {
        target = numberId._serialized;
      }
    } catch (_) {}

    // Pre-warm the chat/contact in WhatsApp Web store
    try {
      await client.getChatById(target);
    } catch (_) {}
    
    const message = `🔐 *Nexus Security Challenge*\n\nYour access PIN for *${schoolName}* is: *${pin}*\n\nThis PIN is valid for 12 hours. Do not share this code with anyone.`;
    await client.sendMessage(target, message);
  },
  sendAttendanceAlert: async (phone, studentName, schoolName, date) => {
    if (!client || !isReady) return; // Silent fail for background alerts
    let target = phone.replace(/\D/g, "");
    if (target.length === 10) target = "234" + target;
    else if (target.length === 11 && target.startsWith("0")) target = "234" + target.slice(1);
    if (!target.includes("@c.us")) target += "@c.us";

    const formattedDate = date ? new Date(date).toLocaleDateString('en-NG', { weekday: 'long', day: 'numeric', month: 'long' }) : 'today';
    const message = `🔔 *Guardian Alert: Attendance*\n\nHello, this is to inform you that *${studentName}* was marked *ABSENT* ${formattedDate} at *${schoolName}*.\n\nIf you believe this is an error, please contact the school office immediately.`;
    
    await client.sendMessage(target, message);
  },
  sendFeeReminder: async (phone, studentName, schoolName, balance, studentId, className, classArm, term) => {
    if (!client || !isReady) return;
    let target = (phone || "").replace(/\D/g, "");
    if (!target) return;
    if (target.length === 10) target = "234" + target;
    else if (target.length === 11 && target.startsWith("0")) target = "234" + target.slice(1);
    if (!target.includes("@c.us")) target += "@c.us";

    const formattedBal = Number(balance || 0).toLocaleString('en-NG');
    const message = `Hello! This is a reminder from ${schoolName}.\n\nStudent: *${studentName}*\nOutstanding Balance: *₦${formattedBal}*\n\nKindly make payment to avoid any inconvenience. Thank you! 📚`;
    
    await client.sendMessage(target, message);
  },
  sendMorningBriefing: async (phone, schoolName, stats) => {
    if (!client || !isReady) return;
    let target = phone.replace(/\D/g, "");
    if (target.length === 10) target = "234" + target;
    else if (target.length === 11 && target.startsWith("0")) target = "234" + target.slice(1);
    if (!target.includes("@c.us")) target += "@c.us";

    const date = new Date().toLocaleDateString('en-NG', { weekday: 'long', day: 'numeric', month: 'long' });
    const message = `📊 *Principal's Morning Briefing*\n_Nexus School OS — ${schoolName}_\n\n🗓️ *Date:* ${date}\n━━━━━━━━━━━━━━━━━━━━\n\n🔹 *Student Enrollment:* ${stats.studentCount}\n🔹 *Present Today:* ${stats.attendance}\n🔹 *Absence Rate:* ${stats.absenceRate}%\n\n✅ *System Status:* Secure & Synchronized\n\n_Generated by Nexus Pulse_ 🎓`;
    
    await client.sendMessage(target, message);
  },

  // ── Generic raw send — used by the Message Queue Worker ─────────────────────
  // Takes a pre-formatted message and a raw phone number. Normalises to E.164.
  sendRawMessage: async (phone, message) => {
    if (!client || !isReady) throw new Error('WhatsApp bot not connected');
    if (client.pupPage?.isClosed()) {
      isReady = false;
      destroyPulse();
      throw new Error('WhatsApp is reconnecting after a page reload. Please wait 30 seconds and try again.');
    }
    let target = phone.replace(/\D/g, "");
    if (target.length === 10) target = "234" + target;
    else if (target.length === 11 && target.startsWith("0")) target = "234" + target.slice(1);
    if (!target.includes("@c.us")) target += "@c.us";

    await ensureLidSafetyPatch(client);

    try {
      const numberId = await client.getNumberId(target);
      // NEVER overwrite with @lid — whatsapp-web.js requires @c.us for 1-on-1 sends
      if (numberId?._serialized && !numberId._serialized.includes('@lid')) {
        target = numberId._serialized;
      }
    } catch (_) {}

    // Pre-warm the chat/contact in WhatsApp Web store
    try {
      await client.getChatById(target);
    } catch (_) {}

    await client.sendMessage(target, message);
  },

  // ── High-Reliability Fee Reminder Dispatcher ────────────────────────────────
  // Returns delivery metadata ({ ok, wa_message_id, ack, status })
  sendFeeReminderRaw: async (phone, message) => {
    if (!client || !isReady) throw new Error('WhatsApp bot is not connected');
    if (client.pupPage?.isClosed()) {
      isReady = false;
      destroyPulse();
      throw new Error('WhatsApp is reconnecting after page reload. Please wait 30 seconds.');
    }
    let target = (phone || "").replace(/\D/g, "");
    if (!target) throw new Error('Invalid phone number specified');
    if (target.length === 10) target = "234" + target;
    else if (target.length === 11 && target.startsWith("0")) target = "234" + target.slice(1);
    if (!target.includes("@c.us")) target += "@c.us";

    await ensureLidSafetyPatch(client);

    let isRegistered = true;
    try {
      const numberId = await client.getNumberId(target);
      if (!numberId) {
        isRegistered = false;
      } else if (numberId?._serialized && !numberId._serialized.includes('@lid')) {
        target = numberId._serialized;
      }
    } catch (_) {}

    if (!isRegistered) {
      return { ok: false, status: 'NOT_ON_WHATSAPP', error: 'Number not registered on WhatsApp' };
    }

    try {
      await client.getChatById(target);
    } catch (_) {}

    const sentMsg = await client.sendMessage(target, message);

    // LID (Linked Device) sessions can return a message object where
    // _serialized is not yet populated at the moment sendMessage() resolves.
    // A short yield lets the internal promise chain settle before we read it.
    await new Promise(r => setTimeout(r, 150));

    const waId = sentMsg?.id?._serialized
      || (sentMsg?.id?.id && sentMsg?.id?.remote
          ? `${sentMsg.id.remote}_${sentMsg.id.id}`
          : null)
      || null;

    if (!waId) {
      console.warn('[Pulse Bot] sendFeeReminderRaw: wa_message_id could not be resolved — ACK delivery tracking will be unavailable for this message.');
    }

    const ack = sentMsg?.ack || 1;
    const status = ack === 2 ? 'DELIVERED' : (ack >= 3 ? 'READ' : 'SENT_OFFLINE');

    return {
      ok: true,
      wa_message_id: waId,
      ack,
      status
    };
  },

  // ── Smart Intent & Knowledge Engine Exports ──────────────────────────────────
  detectIntent,
  buildMainMenu,
  sendFeeStatus,
  sendNewsAnnouncements,
  sendPoliciesAndFaq,
  sendOptionalExtras,
  sendOfficialDocumentRedirect,
  buildOfficialDocumentRedirectMessage,
  detectRequestedDocType,

  // ── Phone Normalisation & Access Gate Exports (for unit testing) ──────────────
  getMatchableDigits,
  findStudentsByPhone,
  validateResultScopeAccess,
  formatBlockedResultPrompt,
  checkResultAccess,
  consumeResultAccess,
  queryAttendance,
};

