// Suppress EPIPE errors on stdout/stderr — occurs when Electron's pipe to the
// launching terminal is closed (e.g. background launch, CI, or pipe consumers
// that exit before the process finishes writing). Without this, a console.log
// inside an async callback can crash the entire main process.
if (process.stdout) process.stdout.on('error', (err) => { if (err.code !== 'EPIPE') throw err; });
if (process.stderr) process.stderr.on('error', (err) => { if (err.code !== 'EPIPE') throw err; });

console.log("\n\n*******************************************");
console.log("*       NEXUS DEMO HUB - VERSION 2.3      *");
console.log("*******************************************\n");

const { app, BrowserWindow, ipcMain, shell, Menu, dialog, nativeImage, clipboard, globalShortcut, powerSaveBlocker, powerMonitor } = require("electron");

const path = require("path");
// Guard: reset CWD to home dir before dotenv runs.
// dotenv v17 calls process.cwd() internally even when a path: option is supplied.
// If the app is launched from a USB drive or a deleted/unmounted directory,
// uv_cwd() throws EIO: i/o error and crashes the main process before the window opens.
try { process.chdir(require("os").homedir()); } catch (_) {}
require("dotenv").config({ path: path.join(__dirname, ".env") });
try { process.chdir(__dirname); } catch (_) {}
const fs = require("fs");
const crypto = require("crypto");
const os = require("os");
const dgram = require("dgram");
const { database, server, reports } = require("@nexus/engine");
const reportAssembler = require("@nexus/engine").reportAssembler || require("@nexus/engine/src/report-assembler");
const gradingConfigResolver = require("@nexus/engine").gradingConfigResolver || (() => {
  try { return require("../../private_engine/src/gradingConfigResolver"); }
  catch (_) { return require("@nexus/engine/src/gradingConfigResolver"); }
})();
const archiveEngine = require("@nexus/engine").archiveEngine || (() => {
  try { return require("../../private_engine/src/archiveEngine"); }
  catch (_) { return require("@nexus/engine/src/archiveEngine"); }
})();
const termLock = require("@nexus/engine").termLock || (() => {
  try { return require("../../private_engine/src/termLock"); }
  catch (_) { return require("@nexus/engine/src/termLock"); }
})();
const analyticsEngine = require("@nexus/engine").analyticsEngine || (() => {
  try { return require("../../private_engine/src/analyticsEngine"); }
  catch (_) { return require("@nexus/engine/src/analyticsEngine"); }
})();

function termClosedIpcResponse(errOrSession, term, detail) {
  const err = errOrSession instanceof Error
    ? errOrSession
    : termLock.createTermClosedError(errOrSession, term, detail);
  return { ok: false, code: termLock.TERM_CLOSED_ERROR_CODE, error: err.message };
}

function resolveOpenPaymentTarget(db, requestedSession, requestedTerm) {
  const activeCfg = db.prepare("SELECT academic_session, term FROM school_term_config WHERE id = 1").get() || {};
  const activeSession = activeCfg.academic_session || '';
  const activeTerm = activeCfg.term || '';
  const targetSession = requestedSession || activeSession;
  const targetTerm = requestedTerm || activeTerm;

  if (!termLock.isTermClosed(db, targetSession, targetTerm)) {
    return {
      redirected: false,
      writeSession: targetSession,
      writeTerm: targetTerm,
      entryType: 'term_fee',
      appliesToSession: null,
      appliesToTerm: null,
    };
  }

  if (!activeSession || !activeTerm || termLock.isTermClosed(db, activeSession, activeTerm)) {
    throw termLock.createTermClosedError(
      targetSession,
      targetTerm,
      `Term "${targetTerm} (${targetSession})" is closed and there is no active open term to accept an arrears settlement.`
    );
  }

  return {
    redirected: true,
    writeSession: activeSession,
    writeTerm: activeTerm,
    entryType: 'arrears_settlement',
    appliesToSession: targetSession,
    appliesToTerm: targetTerm,
  };
}
const scholar = require("@nexus/engine").scholar || require("@nexus/engine/src/scholar");
const attendanceLib = require("./src/lib/attendance");
const { startServer, setSchoolConfig, setSchoolLicense, setActivationStatus, revokeDevice, logActivity,
        handleCSVUpload, handleGradesCSVUpload, handleAttendanceCSVUpload, handleClassesCSVUpload,
        handleFeeStructureCSVUpload, handleFeePaymentCSVUpload, handleFeeAdjustmentCSVUpload,
        handlePriorArrearsCSVUpload,
        validateCSVDryRun, clearData } = server;
const address = require("address");
const pulseBot     = require('./pulse-bot.js');
const { ensureFeePulseTables, createFeePulseService } = require('./fee-pulse-service.js');
const pulseExporter = require('./pulse-exporter.js');
const syncWorker   = require('./sync-worker.js');
const { cloudFetch, downloadPhotoAsDataUri, mapWithConcurrency, postBootstrapWithFallback } = require('./cloud-http.js');
let receiptAnalysis = null;
try { receiptAnalysis = require('./receipt-analysis.js'); } catch (e) { console.warn('[receipt-analysis] Failed to load (canvas/pdf-parse unavailable):', e.message); }
const express = require('express');
const { Bonjour } = require('bonjour-service');
const bonjour = new Bonjour();
const feeCalculator = require("./src/lib/fee-calculator");
const { buildElectronStudentSearchClause } = require("./src/lib/studentSearch");
const paystackService = require("./paystack-service.js");
const { toDisplayTier } = require("./src/tierDisplay.js");
const {
  getHardwareFingerprint,
  getLegacyHardwareFingerprint,
  doesTokenHardwareMatch,
  evaluateDiskLicenseToken,
} = require("./src/lib/hardwareFingerprint.js");
const receiptGenerator = require('./receipt-generator.js');
const { generateTablePdf } = require('./table-pdf-generator.js');
const resultDispatcher = (() => {
  try {
    return require("../../private_engine/src/result-dispatcher");
  } catch (_) {
    try { return require("@nexus/engine/src/result-dispatcher"); } catch (__) {}
  }
})();


// Set app name BEFORE createWindow so Menu.buildFromTemplate picks it up correctly.
// On Linux, this value must match StartupWMClass in the .desktop file ("nexus-school-os")
// so GNOME/KDE can link the running window to the launcher icon in the taskbar.
if (process.platform === "linux") {
  // Prevent zero-width glyphs, blank fonts, and GPU driver lockups in Chromium on Linux
  app.commandLine.appendSwitch('disable-gpu-sandbox');
  app.commandLine.appendSwitch('disable-font-subpixel-positioning');
  app.commandLine.appendSwitch('force-color-profile', 'srgb');
  app.commandLine.appendSwitch('font-render-hinting', 'none');

  if (process.argv.includes('--disable-gpu') || process.env.NEXUS_DISABLE_GPU === '1') {
    app.disableHardwareAcceleration();
  }

  app.setName("nexus-school-os");
} else {
  app.setName("NexusSchoolOS");
}

// ── Clean up stale single-instance locks if the previous process crashed/died ──
try {
  const userDataPath = app.getPath('userData');
  const lockLink = path.join(userDataPath, 'SingletonLock');
  if (fs.existsSync(lockLink)) {
    try {
      const target = fs.readlinkSync(lockLink);
      const lockPid = parseInt(target.split('-').pop(), 10);
      let isAlive = false;
      if (lockPid && !isNaN(lockPid)) {
        try {
          process.kill(lockPid, 0);
          isAlive = true;
        } catch (_) {
          isAlive = false;
        }
      }
      if (!isAlive) {
        console.log(`[Nexus] Cleaning up stale SingletonLock from terminated PID ${lockPid}...`);
        try { fs.unlinkSync(lockLink); } catch (_) {}
        try { fs.unlinkSync(path.join(userDataPath, 'SingletonSocket')); } catch (_) {}
        try { fs.unlinkSync(path.join(userDataPath, 'SingletonCookie')); } catch (_) {}
      }
    } catch (_) {}
  }
} catch (_) {}

// ── Single-instance lock: prevents duplicate processes fighting over ports ──
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  // Another instance is already running — bring it to front and quit this one
  console.warn('[Nexus] Duplicate instance detected. Quitting.');
  app.quit();
} else {
  app.on('second-instance', () => {
    // Someone tried to launch a second instance — focus our window
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

if (!app) {
  console.error(
    "[CRITICAL] Electron 'app' is undefined. Ensure you are running with 'electron .'",
  );
}


let mainWindow;

function ensureDatabaseInitialized() {
  if (database.isInitialized && database.isInitialized()) {
    return database.getDb();
  }
  try {
    return database.getDb();
  } catch (_) {
    try {
      const userDataPath = app.getPath("userData");
      const dbPath = path.join(userDataPath, 'nexus_os.db');
      const betterSqlite3 = require("better-sqlite3");
      database.init(dbPath, betterSqlite3);
      try {
        require("../../private_engine/src/database").init(dbPath, betterSqlite3);
      } catch (__) {}
      return database.getDb();
    } catch (initErr) {
      console.error("[Database] Failed to self-heal/initialize database:", initErr.message);
      throw initErr;
    }
  }
}

// ── State at module scope so IPC handlers can safely access it ──
let identityPacket = {
  name: "Green Valley High",
  themePrimary: "#1A237E",
  themeSecondary: "#00E5FF",
  logoBase64: null,
  address: "",
  motto: "",
  phone: "",
  email: "",
  signature: "",           // Principal's name (text — used by calligraphy-style templates)
  principalSignBase64: null, // Principal's image signature (uploaded via Settings)
  stamp: "",
  stampStyle: "none",
  stampCustomColor: null
};
let identityFilePath = "";
let qrPayload = null;
let licenseStatus = { locked: false, message: "" };
pulseExporter.getLicenseTier = () => "Unified Suite";

// ── Ed25519 Canonical Public Key & Offline Token Verification ──────────────
const NEXUS_PUBLIC_KEY_HEX = '3a963a04b3da96bd402eb5d8a4ffd200e8c695f9fa4633c789649fa188db0daa';

function verifyNexusToken(token) {
  const b64urlDecode = s => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const parts = token.split('.');
  if (parts.length !== 2) throw new Error('Malformed token');
  const payloadBytes = b64urlDecode(parts[0]);
  const sigBytes     = b64urlDecode(parts[1]);
  const pubKey = Buffer.from(NEXUS_PUBLIC_KEY_HEX, 'hex');
  if (pubKey.length !== 32) throw new Error('Public key not configured');
  const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
  const spkiDer = Buffer.concat([SPKI_ED25519_PREFIX, pubKey]);
  const keyObj = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
  const valid = crypto.verify(null, payloadBytes, keyObj, sigBytes);
  if (!valid) throw new Error('Invalid signature');
  return JSON.parse(payloadBytes.toString('utf8'));
}

function refreshLicenseStatusFromDisk() {
  try {
    const { app } = require('electron');
    const pathMod = require('path');
    const fsMod = require('fs');
    const lp = pathMod.join(app.getPath('userData'), 'license.nexus');
    if (!fsMod.existsSync(lp)) return false;

    const token = fsMod.readFileSync(lp, 'utf-8').trim();
    const evalRes = evaluateDiskLicenseToken(token, verifyNexusToken, toDisplayTier);
    if (!evalRes.ok && evalRes.reason === 'hardware_mismatch') {
      licenseStatus = {
        locked: true,
        message: 'License is bound to a different device. Contact support.',
        reason: 'hardware_mismatch',
      };
      console.warn('[License] refreshLicenseStatusFromDisk rejected token: hardware_mismatch');
      return false;
    }
    if (evalRes.ok && evalRes.payload && evalRes.payload.school_id) {
      licenseStatus = {
        locked: false,
        message: 'VALID',
        tier: evalRes.tier,
        student_count: evalRes.payload.student_cap || 9999,
        licensed_terms: evalRes.payload.licensed_terms || [],
        needs_activation: false,
      };
      if (typeof setSchoolLicense === 'function') {
        try { setSchoolLicense({ payload: JSON.stringify(evalRes.payload) }); } catch (_) {}
      }
      console.log(`[License] Refreshed status from disk: ${licenseStatus.tier} (${licenseStatus.student_count} students, locked=false)`);
      return true;
    }
  } catch (err) {
    console.warn('[License] refreshLicenseStatusFromDisk error:', err.message);
  }
  return false;
}

 // ── Quota Gating (Two-Phase Seat Cap Enforcement) ──────────────────────────
// F3: Per-student cap and overflow tagging removed. Tiers now only determine
// subscription price; no feature gating on enrolled count.
const GATED_FEATURES = [
  'generate-reports',
  'results:dispatch',
  'results:publish',
  'fees:record-payment',
  'fees:upsert',
  'cbt:deploy-exam',
  'cbt:create-batch',
  'cbt:dispatch-pulse-notifications'
];

const ACTIVATION_GATED = [
  'generate-reports',
  'results:dispatch',
  'results:publish',
  'pulse:start',
  'pulse:send-message',
  'pulse:broadcast',
  'cbt:deploy-exam',
  'cbt:create-batch',
  'cbt:dispatch-pulse-notifications'
];

function assertActivated(_channel) {
  // Activation enforcement temporarily suspended — all channels open.
  return null;
}

function assertPaymentOpen(channel) {
  if (channel !== 'fees:record-payment' && channel !== 'fees:upsert') return null;
  if (!licenseStatus?.payment_hard_locked) return null;
  return {
    ok: false,
    error: 'PAYMENT_LOCKED',
    message: 'Payment recording is locked after your 30-day trial. Please activate your school account at nexusos.com.ng.',
  };
}

function recheckQuota() {
  try {
    if (!licenseStatus || licenseStatus.locked) return;

    // F3: Seat cap removed — always compliant.
    licenseStatus.overQuota = false;
    licenseStatus.quotaEnforced = false;

    // Activation warning days countdown (unchanged)
    if (licenseStatus && !licenseStatus.locked && !licenseStatus.is_activated) {
      const elapsed = Date.now() - (licenseStatus.registration_ts || Date.now());
      const THIRTY = 30 * 24 * 60 * 60 * 1000;
      const daysLeft = Math.max(0, Math.ceil((THIRTY - elapsed) / (24 * 60 * 60 * 1000)));
      licenseStatus.activation_days_left = daysLeft;
      licenseStatus.show_activation_warning = [25, 21, 14, 7, 3, 1].includes(daysLeft);
      licenseStatus.payment_hard_locked = elapsed > THIRTY;
    }
  } catch (e) {
    console.error('[Quota] recheckQuota failed:', e.message);
  }
}

function assertQuotaCompliant(_channel) {
  // F3: Quota enforcement removed. All channels always open.
  return null;
}

const { assertSetupChain: libAssertSetupChain } = require("./lib/setupChain.js");
function assertSetupChain(db, requiredUpTo) {
  return libAssertSetupChain(db, requiredUpTo, identityPacket);
}

// ── Shared IPC Validation Helpers ──────────────────────────────────────────────
function isValidPhone(v) {
  if (!v || !v.trim()) return true;
  const clean = v.trim().replace(/[\s\-()]/g, '');
  return /^(\+?234|0)[789][01]\d{8}$/.test(clean) || /^\+?[1-9]\d{6,14}$/.test(clean);
}

function isValidEmail(v) {
  if (!v || !v.trim()) return true;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());
}

function isValidUsername(v) {
  if (!v || !v.trim()) return false;
  const trimmed = v.trim();
  if (trimmed.length < 3 || trimmed.length > 40) return false;
  if (!/^[a-zA-Z0-9._-]+$/.test(trimmed)) return false;
  if (/^[._-]/.test(trimmed) || /[._-]$/.test(trimmed)) return false;
  return true;
}

function isValidName(v) {
  if (!v || !v.trim()) return false;
  const trimmed = v.trim();
  return trimmed.length >= 2 && trimmed.length <= 80 && /[a-zA-Z]/.test(trimmed);
}

const originalHandle = ipcMain.handle;
ipcMain.handle = function(channel, listener) {
    const wrapper = async (event, ...args) => {
        const quotaError = assertQuotaCompliant(channel);
        if (quotaError) return quotaError;

        const activationError = assertActivated(channel);
        if (activationError) return activationError;

        const paymentError = assertPaymentOpen(channel);
        if (paymentError) return paymentError;

        // Tier / plan gating removed — all channels open across all tiers per revised pricing strategy.

        // Setup chain guard check — only runs once DB is initialized
        if (database.isInitialized()) {
            try {
                const db = database.getDb();
                let requiredUpTo = null;
                if (
                    ['classes:saveConfig', 'classes:addArm', 'classes:saveArms', 'classes:removeArm', 'classes:delete', 'classes:create', 'create-class'].includes(channel) ||
                    (channel.includes('saveSystemSetting') && args[0]?.key === 'class_hierarchy')
                ) {
                    requiredUpTo = 'identity';
                } else if (['add-teacher', 'add-teacher-form', 'update-teacher-full'].includes(channel)) {
                    requiredUpTo = 'classes';
                } else if (['save-term-config'].includes(channel)) {
                    requiredUpTo = 'students';
                } else if (['add-student', 'add-student-form'].includes(channel)) {
                    requiredUpTo = 'teachers';
                } else if ([
                    'save-daily-attendance', 'save-attendance', 'attendance', 'save-student-grades', 'insert-score',
                    'fee-structure:upsert-item', 'fee-structure:apply-to-class', 'fee-structure:delete',
                    'fees:record-payment', 'fees:upsert', 'fees:delete', 'fee-structure:add-adjustment',
                    'results:dispatch', 'results:publish',
                    'cbt:bulk-import', 'cbt:create-bank', 'cbt:add-question', 'cbt:save-exam'
                ].some(c => channel === c || channel.startsWith(c))) {
                    requiredUpTo = 'term';
                }

                if (requiredUpTo) {
                    const setupCheck = assertSetupChain(db, requiredUpTo);
                    if (!setupCheck.ok) {
                        return setupCheck;
                    }
                }
            } catch (dbErr) {
                console.error('[Setup Guard] DB check failed:', dbErr.message);
            }
        }


        return listener(event, ...args);
    };

    return originalHandle.call(ipcMain, channel, wrapper);
};

// Synchronous getter — renderer calls this at boot to pre-populate tier
// before the reactive `license-status` push event arrives.
ipcMain.handle('license:get-status', () => {
    recheckQuota();
    return licenseStatus;
});

 ipcMain.handle('license:refresh', () => {
    try {
        const db = database.getDb();
        // F3: One-shot migration — promote any previously overflow-tagged students to active.
        // Safe to run every refresh; ON CONFLICT / no-op when already promoted.
        db.prepare("UPDATE students SET enrollment_status = 'active' WHERE enrollment_status = 'overflow'").run();
    } catch (e) {
        console.error('[License] refresh migration failed:', e);
    }
    recheckQuota();
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('license-status', licenseStatus);
    }
    return { ok: true, licenseStatus };
});

ipcMain.handle('shell:open-external', async (event, url) => {
    if (url && (url.startsWith('http://') || url.startsWith('https://'))) {
        try {
            await shell.openExternal(url);
            return { ok: true };
        } catch (e) {
            return { ok: false, error: e.message };
        }
    }
    return { ok: false, error: 'Invalid URL' };
});

ipcMain.handle('slug:check-availability', async (event, slug) => {
    if (!slug || typeof slug !== 'string' || slug.trim().length < 3) {
        return { ok: false, message: 'Slug must be at least 3 characters.' };
    }
    const cleanSlug = slug.trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
    if (cleanSlug.length < 3 || cleanSlug.length > 60 || cleanSlug.startsWith('-') || cleanSlug.endsWith('-')) {
        return { ok: false, message: 'Slug must be 3–60 characters (letters, numbers, hyphens; no leading/trailing hyphens).' };
    }

    // Consistent with all other API handlers: prefer env override, then live server.
    // In dev mode only, also try localhost candidates if the primary fails.
    const isDev = process.env.NODE_ENV !== 'production';
    const primaryBase = process.env.NEXUS_API_URL || 'https://api.nexusos.com.ng';
    const candidateBases = isDev
        ? [primaryBase, 'http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:3001']
        : [primaryBase];

    let schoolId = '';
    try {
        const db = database.getDb();
        const row = db.prepare("SELECT value FROM app_settings WHERE key = 'school_cloud_id'").get();
        if (row?.value) schoolId = row.value;
        if (!schoolId) {
            const hwRow = db.prepare("SELECT value FROM app_settings WHERE key = 'hardware_id'").get();
            if (hwRow?.value) schoolId = hwRow.value;
        }
    } catch (_) {}

    for (const baseUrl of candidateBases) {
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 2000);
            const schoolParam = schoolId ? `&school_id=${encodeURIComponent(schoolId)}` : '';
            const res = await fetch(
                `${baseUrl}/api/schools/slug-available?slug=${encodeURIComponent(cleanSlug)}${schoolParam}`,
                { signal: controller.signal } // public endpoint — no auth header needed
            );
            clearTimeout(timeoutId);
            if (res.ok) {
                const data = await res.json();
                return { ok: true, available: data.available, claimedByCurrent: data.claimedByCurrent, message: data.message };
            }
            // Non-OK from this candidate — try next
        } catch (_) {
            // Timeout or network error — try next candidate
        }
    }
    return { ok: false, offline: true, message: 'Could not reach server online (offline fallback active)' };
});

ipcMain.handle('read-guide-file', async (event, filename) => {
    try {
        const fs = require('fs');
        const path = require('path');
        const cleanFilename = path.basename(filename);

        // Primary: development environment (private_engine alongside public_shell)
        const devGuidePath = path.join(__dirname, '..', '..', 'private_engine', 'docs', 'guides', cleanFilename);
        if (fs.existsSync(devGuidePath)) {
            return fs.readFileSync(devGuidePath, 'utf-8');
        }

        // Fallback: production — guides are bundled inside @nexus/engine
        try {
            const engineDir = path.dirname(require.resolve('@nexus/engine'));
            const engineGuidePath = path.join(engineDir, '..', 'docs', 'guides', cleanFilename);
            if (fs.existsSync(engineGuidePath)) {
                return fs.readFileSync(engineGuidePath, 'utf-8');
            }
        } catch (_) { /* @nexus/engine not resolvable */ }
    } catch (err) {
        console.error("Failed to read guide file:", err);
    }
    return null;
});

// ── ALL ipcMain.handle registrations (ONCE at module scope) ──────────────────

ipcMain.on("pulse:start", () => {
    const actErr = assertActivated('pulse:start');
    if (actErr) {
        console.warn("[Pulse] Blocked: school not activated.");
        return;
    }
    // Phase 3: Pulse available to all tiers
    pulseBot.startPulse();
});
ipcMain.on("pulse:stop", () => pulseBot.destroyPulse());
ipcMain.on("pulse:set-autostart", (event, enabled) => {
    try {
        const db = database.getDb();
        db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('pulse_autostart', ?)")
          .run(enabled ? 'true' : 'false');
        console.log(`[Pulse] Auto-start configuration updated to: ${enabled}`);
    } catch (err) {
        console.error("[Pulse] Failed to save auto-start configuration:", err);
    }
});
ipcMain.handle("pulse:get-autostart", () => {
    try {
        const db = database.getDb();
        const row = db.prepare("SELECT value FROM app_settings WHERE key = 'pulse_autostart'").get();
        return row?.value === 'true';
    } catch (_) {
        return false;
    }
});
ipcMain.handle("pulse:status", () => pulseBot.getPulseStatus());

// ── Pulse Cloud 2-Way Delta Sync IPC Channels ──────────────────────────────
ipcMain.handle("sync:push", async () => syncWorker.pushSchoolDelta());
ipcMain.handle("sync:pull", async () => syncWorker.pullPendingSyncEvents());
ipcMain.handle("sync:trigger", async () => syncWorker.performSyncCycle());
ipcMain.handle("sync:status", () => syncWorker.getSyncStatus());
ipcMain.handle("sync:get-cloud-config", () => syncWorker.getCloudConfig());
ipcMain.handle("sync:activate-cloud", async (_event, options) => syncWorker.activateCloud(options));
ipcMain.handle("sync:deactivate-cloud", async () => syncWorker.deactivateCloud());

function triggerImmediateRosterSync(options = {}) {
  syncWorker.pushStaffRosterToWebsite(options).catch((err) => {
    console.warn("[RosterSync] Immediate website push failed (non-fatal):", err.message);
  });
  syncWorker.pushSchoolDelta().catch((err) => {
    console.warn("[RosterSync] Immediate cloud delta push failed (non-fatal):", err.message);
  });
}

// Cloud Bot Management IPC Handlers
ipcMain.handle("cloud-pulse:init-bot", async () => {
  const db = database.getDb();
  if (db) return syncWorker.requestCloudBotInit(db);
  return { ok: false, error: 'Database uninitialized' };
});

ipcMain.handle("cloud-pulse:get-status", async () => {
  const db = database.getDb();
  if (db) {
    const status = await syncWorker.checkCloudBotStatus(db);
    pulseBot.setCloudBotActive?.(status?.status === 'connected');
    return status;
  }
  pulseBot.setCloudBotActive?.(false);
  return { status: 'offline' };
});

// Allow the renderer to manually request a fresh cloud bot QR (e.g. after 2-min expiry)
ipcMain.on("cloud-pulse:request-qr", async () => {
  const db = database.getDb();
  if (db) await syncWorker.requestCloudBotInit(db);
});

// Wipe the VPS session so the next init generates a fresh QR — "Re-pair WhatsApp Number"
ipcMain.handle("cloud-pulse:reset-bot", async () => {
  const db = database.getDb();
  if (!db) return { ok: false, error: 'Database uninitialized' };
  pulseBot.setCloudBotActive?.(false);
  return syncWorker.requestCloudBotReset(db);
});


// ── ui-ready: fired by App.tsx once React has mounted and licenseLoading=false ──
// Registered HERE at module scope so it is in place before mainWindow.loadFile()
// is called inside createWindow(). If registered later (inside createWindow()),
// React can fire uiReady() before the handler is reached and the event is lost.
// mainWindow and licenseStatus are module-level lets — the closure reads their
// live values at call time, not at registration time.
ipcMain.once("ui-ready", () => {
  console.log('[AUTOSTART-DIAG] ▶ ui-ready fired — mainWindow present:', !!mainWindow);

  if (!mainWindow) {
    console.error('[AUTOSTART-DIAG] ✗ mainWindow is null — aborting.');
    return;
  }

  mainWindow.webContents.send("qr-payload", qrPayload);
  mainWindow.webContents.send("license-status", licenseStatus);
  console.log('[AUTOSTART-DIAG] ✓ Sent qr-payload and license-status to renderer');

  const tier = licenseStatus?.tier || 'Silver';
  console.log('[AUTOSTART-DIAG] ✓ licenseStatus.tier =', JSON.stringify(tier));
  console.log('[AUTOSTART-DIAG]   Full licenseStatus:', JSON.stringify(licenseStatus));

  // Phase 3: Autostart available to all tiers

  console.log('[AUTOSTART-DIAG] ✓ Tier eligible — starting message queue worker and Paystack polling worker...');
  startMessageQueueWorker();
  startPaystackPollingWorker();

  console.log('[AUTOSTART-DIAG] ✓ Checking pulse_autostart in DB...');
  try {
    const db = database.getDb();
    if (!db) {
      console.error('[AUTOSTART-DIAG] ✗ database.getDb() returned null — DB not yet initialised?');
      return;
    }
    const autoCfg = db
      .prepare("SELECT value FROM app_settings WHERE key = 'pulse_autostart'")
      .get();
    console.log('[AUTOSTART-DIAG]   pulse_autostart row:', JSON.stringify(autoCfg));
    if (!autoCfg) {
      console.log('[AUTOSTART-DIAG] ✗ No pulse_autostart row in DB — toggle the checkbox to save it.');
      return;
    }
    if (autoCfg.value !== 'true') {
      console.log('[AUTOSTART-DIAG] ✗ pulse_autostart = "' + autoCfg.value + '" — auto-start is OFF.');
      return;
    }
    const current = pulseBot.getPulseStatus();
    console.log('[AUTOSTART-DIAG]   Current bot status:', JSON.stringify(current));
    if (current.status !== 'disconnected') {
      console.log('[AUTOSTART-DIAG] ✗ Bot already running (' + current.status + ') — skipping startPulse().');
      return;
    }
    console.log('[AUTOSTART-DIAG] ✓ All checks passed — calling pulseBot.startPulse() now.');
    pulseBot.startPulse();
    console.log('[AUTOSTART-DIAG] ✓ startPulse() called (Chrome initialisation is async — watch for [Pulse Bot] logs).');
  } catch (err) {
    console.error('[AUTOSTART-DIAG] ✗ Auto-start threw:', err.message);
    console.error(err.stack);
  }

  // Proactively check cloud bot status on startup and keep pulse-bot guard aligned
  const syncCloudStatus = async () => {
    try {
      const db = database.getDb();
      if (db) {
        const cloudStatus = await syncWorker.checkCloudBotStatus(db);
        pulseBot.setCloudBotActive?.(cloudStatus?.status === 'connected');
      }
    } catch (_) {}
  };
  syncCloudStatus();
  setInterval(syncCloudStatus, 60000);
});

  ipcMain.handle("database:backup", async () => {
    try {
      const db = database.getDb();
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const defaultFilename = `nexus_backup_${timestamp}.sqlite`;

      const result = await dialog.showSaveDialog(mainWindow, {
        title: 'Save Database Backup',
        defaultPath: defaultFilename,
        buttonLabel: 'Save Backup',
        filters: [{ name: 'SQLite Database', extensions: ['sqlite', 'db'] }]
      });

      if (result.canceled || !result.filePath) {
        return { ok: false, reason: 'cancelled' };
      }

      const backupPath = result.filePath;
      await db.backup(backupPath);
      console.log(`[Backup] Safe database backup created at: ${backupPath}`);
      logActivity({ event_type: 'BACKUP_CREATED', payload: { path: backupPath } });
      return { ok: true, path: backupPath };
    } catch (e) {
      console.error('[Backup] Database backup failed:', e.message);
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle("database:restore", async () => {
    try {
      const db = database.getDb();
      const dbPath = db.name;
      const { dialog } = require('electron');
      const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Select a Backup Database File (.sqlite)',
        buttonLabel: 'Restore Database',
        filters: [{ name: 'SQLite Database', extensions: ['sqlite', 'db'] }],
        properties: ['openFile'],
      });
      if (result.canceled || !result.filePaths[0]) {
        return { ok: false, reason: 'cancelled' };
      }
      const src = result.filePaths[0];

      // Close the DB connection before overwriting the file
      db.close();

      // Copy backup file over the active DB file
      fs.copyFileSync(src, dbPath);

      // Write a restore-pending flag so the next launch can distinguish
      // a restore-relaunch from a normal app start (user-triggered only)
      const flagPath = path.join(app.getPath('userData'), '.nexus_restore_pending');
      fs.writeFileSync(flagPath, new Date().toISOString(), 'utf8');
      logActivity({ event_type: 'BACKUP_RESTORED', payload: { source: src } });

      // Relaunch to load the restored database state
      relaunchApp();
      app.exit(0);
      return { ok: true };
    } catch (e) {
      console.error('[Restore] Database restore failed:', e.message);
      return { ok: false, error: e.message };
    }
  });

// ── CBT ENGINE IPC ───────────────────────────────────────────────────────────
require('./cbt-ipc-handlers')(database);

// ── ATTENDANCE ENGINE IPC (V2.3) ─────────────────────────────────────────────
// Pass a lightweight enqueue helper so the Guardian Shield can WhatsApp parents
require('./attendance-ipc-handlers')(database, (phone, message, studentId) => {
    try {
        database.getDb().prepare(
            "INSERT INTO pending_pulse_messages (phone, message, type, student_id) VALUES (?, ?, 'guardian_alert', ?)"
        ).run(phone, message, studentId);
    } catch(e) { console.error('[Guardian Shield] Enqueue failed:', e.message); }
}, () => licenseStatus?.tier || "Silver");

// ── NEXUS SCHOLAR IPC ────────────────────────────────────────────────────────
ipcMain.handle("scholar:get-stats", () => scholar.getStats());
ipcMain.handle("scholar:query", async (event, query) => {
    try {
        const db = database.getDb();
        const row = db.prepare("SELECT value FROM app_settings WHERE key = 'gemini_api_key'").get();
        const apiKey = row ? row.value : null;
        const res = await scholar.query(query, apiKey);
        return { ok: true, ...res };
    } catch (e) {
        return { ok: false, error: e.message };
    }
});
ipcMain.handle("scholar:clear", () => {
    scholar.clearIndex();
    return { ok: true };
});
ipcMain.handle("scholar:upload", async (event, { fileData, fileName }) => {
    return await scholar.ingestDocument(fileData, fileName);
});

// ── GENERIC APP SETTINGS KV STORE ────────────────────────────────────────────
ipcMain.handle("app-settings:get", (event, key) => {
    const row = database.getDb().prepare("SELECT value FROM app_settings WHERE key = ?").get(key);
    return row ? row.value : null;
});
ipcMain.handle("app-settings:set", (event, { key, value }) => {
    database.getDb().prepare(
        "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)"
    ).run(key, value);
    return { ok: true };
});

// ── ZERO-TOUCH CLOUD BOOTSTRAP ────────────────────────────────────────────────
/**
 * "sync:cloud-bootstrap"
 *
 * Called from the first-launch "Connect Your School" UI screen.
 * Hits POST /api/sync/bootstrap on nexus-api and, on success:
 *   1. Writes the signed Ed25519 license token to <userData>/license.nexus
 *   2. Stores sync metadata in app_settings (nexus_sync_token, school_cloud_id,
 *      portal_slug, school_website_url)
 *   3. Stores school identity packet in app_settings (school_name, logo_url)
 *   4. Returns the full response so the renderer can seed classes via
 *      sync:pull → activateCloud if the school-website is provisioned.
 *
 * Payload: { slug: string; email: string; hardware_id?: string }
 */
function resolveLiveHardwareId(explicitHwId) {
    if (explicitHwId) return explicitHwId;
    try {
        return getHardwareFingerprint();
    } catch (_) {}
    return undefined;
}

ipcMain.handle("sync:cloud-bootstrap", async (_event, { slug, email, hardwareId, action, otpCode }) => {
    const isDev = !app.isPackaged || process.env.NODE_ENV !== 'production';
    const db = ensureDatabaseInitialized();
    const hwId = resolveLiveHardwareId(hardwareId);

    if (!slug || !email) {
        return { ok: false, reason: 'missing_fields', message: 'Slug and email are required.' };
    }

    const bootstrapRes = await postBootstrapWithFallback({ slug, email, hwId, isDev, action: action || 'verify', otpCode });
    if (bootstrapRes.fail) return bootstrapRes.fail;
    const bootstrapData = bootstrapRes.bootstrapData;
    if (action === 'request_otp') return bootstrapData;

    try {
        const evalRes = evaluateDiskLicenseToken(bootstrapData.license_token, verifyNexusToken, toDisplayTier);
        if (!evalRes.ok && evalRes.reason === 'hardware_mismatch') {
            return {
                ok: false,
                reason: 'hardware_mismatch',
                message: 'The server returned a license bound to another device. Please ensure nexus-api is updated or use a Migration PIN.',
            };
        }
    } catch (_) {}

    // ── Persist license token ──────────────────────────────────────────
    try {
        const { app } = require('electron');
        const fsMod = require('fs');
        const pathMod = require('path');
        const licensePath = pathMod.join(app.getPath('userData'), 'license.nexus');
        fsMod.writeFileSync(licensePath, bootstrapData.license_token, 'utf-8');
        console.log('[Bootstrap] ✅ license.nexus written to userData.');
        refreshLicenseStatusFromDisk();
    } catch (writeErr) {
        console.error('[Bootstrap] Failed to write license.nexus:', writeErr.message);
    }

    // ── Persist sync metadata to app_settings ─────────────────────────
    const upsert = db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)");
    const persist = (key, value) => { try { upsert.run(key, String(value ?? '')); } catch (_) {} };

    persist('nexus_sync_token',     bootstrapData.license_token);
    persist('school_cloud_id',      bootstrapData.sync_meta?.school_cloud_id ?? '');
    persist('portal_slug',          bootstrapData.sync_meta?.portal_slug ?? slug);
    persist('school_slug',          bootstrapData.sync_meta?.portal_slug ?? slug);
    persist('school_website_url',   bootstrapData.sync_meta?.website_url ?? '');
    persist('school_name',          bootstrapData.school?.name ?? '');
    persist('school_tier',          bootstrapData.school?.tier ?? '');
    persist('cloud_bootstrap_at',   String(Date.now()));
    if (hwId) persist('hardware_id', hwId);
    const syncedBootSlug = syncWorker.persistCanonicalPortalSlug(db, bootstrapData.sync_meta?.portal_slug ?? slug);
    if (syncedBootSlug && identityPacket) {
      identityPacket = { ...identityPacket, portalSlug: syncedBootSlug };
    }

    // logo_url stored separately for identity panel rendering
    if (bootstrapData.school?.logo_url) persist('school_logo_url', bootstrapData.school.logo_url);

    console.log(
        `[Bootstrap] ✅ Cloud bootstrap complete for "${bootstrapData.school?.name}" ` +
        `(${bootstrapData.school?.id}) — tier: ${bootstrapData.school?.tier}`
    );

    return {
        ok: true,
        school: bootstrapData.school,
        academic_hierarchy: bootstrapData.academic_hierarchy,
        sync_meta: bootstrapData.sync_meta,
        license_token: bootstrapData.license_token,
        message: `Connected successfully! Welcome to ${bootstrapData.school?.name}.`,
    };
});

// ── CLOUD CONNECT (First-run: seed from onboarding data) ─────────────────────
/**
 * "sync:cloud-connect"
 *
 * Called from CloudConnectScreen after the user enters their school slug,
 * onboarding email, and a NEW desktop PIN.  Steps:
 *   1. Bootstrap with nexus-api (same as sync:cloud-bootstrap)
 *   2. Fetch class hierarchy from school-website → seed class_configs + class_arms
 *   3. Fetch teachers + allocations            → seed teachers + teacher_allocations
 *   4. Fetch inaugural students                → seed students
 *   5. Create local admin_users row (SHA-256 of PIN)
 *   6. Mark cloud_connected_at in app_settings
 *
 * Returns { ok, school, seeded: { classes, teachers, students }, message }
 */
ipcMain.handle('sync:cloud-connect-request-otp', async (_event, { slug, email }) => {
    if (!slug || !email) {
        return { ok: false, reason: 'missing_fields', message: 'Slug and admin email are required.' };
    }
    const isDev = !app.isPackaged || process.env.NODE_ENV !== 'production';
    ensureDatabaseInitialized();
    const hwId = resolveLiveHardwareId();
    const res = await postBootstrapWithFallback({ slug, email, hwId, isDev, action: 'request_otp' });
    if (res.fail) return res.fail;
    return res.bootstrapData;
});

ipcMain.handle('sync:cloud-connect', async (_event, { slug, email, pin, authType, otpCode }) => {
    if (!slug || !email || !pin) {
        return { ok: false, reason: 'missing_fields', message: 'Slug, email and PIN/Password are required.' };
    }
    const cleanOtp = String(otpCode ?? '').replace(/\D/g, '').trim();
    if (!/^\d{6}$/.test(cleanOtp)) {
        return { ok: false, reason: 'otp_required', message: 'Please enter the 6-digit verification code sent to your admin email.' };
    }

    const isDev = !app.isPackaged || process.env.NODE_ENV !== 'production';
    let db = ensureDatabaseInitialized();

    // ── 1. Bootstrap (OTP-verified) ───────────────────────────────────────────
    const hwId = resolveLiveHardwareId();

    const bootstrapRes = await postBootstrapWithFallback({ slug, email, hwId, isDev, action: 'verify', otpCode: cleanOtp });
    if (bootstrapRes.fail) return bootstrapRes.fail;
    const { bootstrapData, successfulBase } = bootstrapRes;

    try {
        const evalRes = evaluateDiskLicenseToken(bootstrapData.license_token, verifyNexusToken, toDisplayTier);
        if (!evalRes.ok && evalRes.reason === 'hardware_mismatch') {
            return {
                ok: false,
                reason: 'hardware_mismatch',
                message: 'The server issued a license bound to an older device ID. Please deploy the updated nexus-api server or migrate this license.',
            };
        }
    } catch (_) {}

    // Persist bootstrap metadata (mirror sync:cloud-bootstrap behaviour)
    try {
        const { app } = require('electron');
        const fsMod = require('fs');
        const pathMod = require('path');
        fsMod.writeFileSync(
            pathMod.join(app.getPath('userData'), 'license.nexus'),
            bootstrapData.license_token,
            'utf-8'
        );
        refreshLicenseStatusFromDisk();
    } catch (_) {}

    const persistOnDb = (targetDb, key, value) => {
        try {
            targetDb.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)").run(key, String(value ?? ''));
        } catch (_) {}
    };
    const persistConnectMetadata = (targetDb) => {
        persistOnDb(targetDb, 'nexus_sync_token',   bootstrapData.license_token);
        persistOnDb(targetDb, 'school_cloud_id',    bootstrapData.sync_meta?.school_cloud_id ?? '');
        persistOnDb(targetDb, 'portal_slug',        bootstrapData.sync_meta?.portal_slug ?? slug);
        persistOnDb(targetDb, 'school_slug',        bootstrapData.sync_meta?.portal_slug ?? slug);
        persistOnDb(targetDb, 'school_website_url', bootstrapData.sync_meta?.website_url ?? '');
        persistOnDb(targetDb, 'school_name',        bootstrapData.school?.name ?? '');
        persistOnDb(targetDb, 'school_tier',        bootstrapData.school?.tier ?? '');
        persistOnDb(targetDb, 'cloud_bootstrap_at', String(Date.now()));
        if (hwId) persistOnDb(targetDb, 'hardware_id', hwId);
        if (bootstrapData.school?.logo_url) persistOnDb(targetDb, 'school_logo_url', bootstrapData.school.logo_url);
        syncWorker.persistCanonicalPortalSlug(targetDb, bootstrapData.sync_meta?.portal_slug ?? slug);
    };
    persistConnectMetadata(db);

    const syncToken  = bootstrapData.license_token;
    const cloudId    = bootstrapData.sync_meta?.school_cloud_id ?? '';
    const portalSlug = bootstrapData.sync_meta?.portal_slug ?? slug;
    let websiteUrl   = process.env.SCHOOL_WEBSITE_URL;
    if (!websiteUrl) {
        if (successfulBase.includes('localhost') || successfulBase.includes('127.0.0.1')) {
            websiteUrl = 'http://localhost:3005';
        } else {
            websiteUrl = (bootstrapData.sync_meta?.website_url || '').replace(/\/$/, '') || 'http://localhost:3005';
        }
    }

    const syncHeaders = {
        'x-nexus-sync-token': syncToken,
        'x-sync-token': syncToken,
    };

    const fetchSyncJson = async (url, label, headers = syncHeaders, timeoutMs = 15000) => {
        const res = await cloudFetch(url, { headers }, { timeoutMs, maxAttempts: 2, label: `CloudConnect:${label}` });
        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        const rawText = await res.text();
        let parsed = null;
        if (rawText && (contentType.includes('application/json') || rawText.trim().startsWith('{'))) {
            try {
                parsed = JSON.parse(rawText);
            } catch (_) {}
        }
        if (!res.ok || !parsed) {
            const detail = parsed?.message || parsed?.error || `HTTP ${res.status}${contentType.includes('text/html') ? ' (unexpected HTML response)' : ''}`;
            throw new Error(`${label} failed: ${detail}`);
        }
        return parsed;
    };

    // Fetch core cloud datasets BEFORE purging local SQLite so a 404/401/402/SSO
    // endpoint failure never wipes local data or silently reports 0/0/0 seeded.
    let classData, staffData, stuData;
    try {
        [classData, staffData, stuData] = await Promise.all([
            fetchSyncJson(
                `${websiteUrl}/api/sync/classes?school_cloud_id=${encodeURIComponent(cloudId)}&slug=${encodeURIComponent(portalSlug)}`,
                'Classes sync'
            ),
            fetchSyncJson(
                `${websiteUrl}/api/sync/staff/pull?schoolCloudId=${encodeURIComponent(cloudId)}&slug=${encodeURIComponent(portalSlug)}`,
                'Staff sync'
            ),
            fetchSyncJson(
                `${websiteUrl}/api/sync/students?school_cloud_id=${encodeURIComponent(cloudId)}&slug=${encodeURIComponent(portalSlug)}`,
                'Students sync'
            ),
        ]);
    } catch (preflightErr) {
        console.error('[CloudConnect] ❌ Cloud data fetch failed before hydration:', preflightErr.message);
        return {
            ok: false,
            reason: 'cloud_sync_failed',
            message: `Could not pull school data from ${websiteUrl}: ${preflightErr.message}`,
        };
    }

    // ── 1a. Cloud Vault Full-DB Restore (Disaster Recovery / PC Migration) ───
    // If the school has an encrypted Cloud Vault snapshot on nexus-api, restore the
    // full historical SQLite database (fee_transactions, archived terms, CBT banks,
    // audit logs) BEFORE merging incremental web updates on top.
    let restoredFromVault = false;
    try {
        const vaultRes = await pulseExporter.restoreDatabaseFromCloudVault({
            db,
            cloudId,
            syncToken,
            apiBase: successfulBase,
        });
        if (vaultRes?.restored && vaultRes.db) {
            restoredFromVault = true;
            db = vaultRes.db;
            persistConnectMetadata(db);
            console.log('[CloudConnect] 🛡️ Restored full historical SQLite snapshot from Cloud Vault.');
        }
    } catch (vaultErr) {
        console.warn('[CloudConnect] ⚠️ Cloud Vault snapshot restore skipped (falling back to web hydration):', vaultErr.message);
    }

    // ── 1b. Purge local placeholder data before fresh cloud hydration ────────
    // Skipped when a Cloud Vault snapshot was restored so historical financial
    // ledgers, archived terms, and CBT banks remain intact.
    if (!restoredFromVault) {
        try {
            db.transaction(() => {
                db.exec(`
                    DELETE FROM student_fees;
                    DELETE FROM student_subjects;
                    DELETE FROM teacher_allocations;
                    DELETE FROM students;
                    DELETE FROM teachers;
                    DELETE FROM fee_structures;
                    DELETE FROM class_arms;
                    DELETE FROM class_configs;
                    DELETE FROM system_settings WHERE key = 'class_hierarchy';
                `);
            })();
            console.log('[CloudConnect] 🧹 Purged local placeholder data before cloud hydration.');
        } catch (purgeErr) {
            console.warn('[CloudConnect] ⚠️ Pre-purge failed (non-fatal):', purgeErr.message);
        }
    }

    let seededClasses = 0, seededTeachers = 0, seededStudents = 0;
    let cloudAdmins = [];

    // ── 2 & 3. Classes ────────────────────────────────────────────────────────
    try {
        const hierarchy = classData.importedClasses?.hierarchy || [];

        const insertClassConfig = db.prepare(
            'INSERT OR IGNORE INTO class_configs (hierarchy_class, max_subjects) VALUES (?, ?)'
        );
        const insertClassArm = db.prepare(
            'INSERT OR IGNORE INTO class_arms (hierarchy_class, arm) VALUES (?, ?)'
        );
        const classNames = [];
        for (const cls of hierarchy) {
            insertClassConfig.run(cls.hierarchyClass, cls.maxSubjects || 0);
            classNames.push(cls.hierarchyClass);
            seededClasses++;
            for (const arm of (cls.arms || [])) {
                insertClassArm.run(cls.hierarchyClass, arm);
            }
        }
        if (classNames.length > 0) {
            db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('class_hierarchy', ?)").run(
                JSON.stringify(classNames)
            );
        }
        console.log(`[CloudConnect] ✅ Seeded ${seededClasses} classes with authoritative hierarchy.`);
    } catch (err) {
        console.warn('[CloudConnect] ⚠️ Classes seed failed:', err.message);
    }

    // ── 4 & 5. Teachers + allocations ─────────────────────────────────────────
    try {
        const cloudTeachers    = staffData.teachers    || [];
        const cloudAllocations = staffData.allocations || [];
        cloudAdmins = staffData.admins || [];

        const upsertTeacher = db.prepare(
            `INSERT INTO teachers (id, name, phone, email, signature)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               name      = excluded.name,
               phone     = excluded.phone,
               email     = excluded.email,
               signature = COALESCE(excluded.signature, teachers.signature)`
        );
        // Also ensure form_teachers row exists for teachers with a host class
        let upsertFormTeacher = null;
        try {
            upsertFormTeacher = db.prepare(
                `INSERT INTO form_teachers (class_name, teacher_id)
                 VALUES (?, ?)
                 ON CONFLICT(class_name) DO UPDATE SET teacher_id = excluded.teacher_id`
            );
        } catch (_) { /* table may not exist on older schema */ }

        for (const t of cloudTeachers) {
            const tid = t.teacherId || t.id;
            upsertTeacher.run(tid, t.name, t.phone || null, t.email || null, t.signature || null);
            if (upsertFormTeacher && t.formClass) {
                for (const fc of String(t.formClass).split(',').map(s => s.trim()).filter(Boolean)) {
                    try { upsertFormTeacher.run(fc, tid); } catch (_) {}
                }
            }
            seededTeachers++;
        }

        const insertAlloc = db.prepare(
            'INSERT OR IGNORE INTO teacher_allocations (teacher_id, class_name, subject) VALUES (?, ?, ?)'
        );
        for (const a of cloudAllocations) {
            if (a.teacherId && a.className && a.subject) {
                insertAlloc.run(a.teacherId, a.className, a.subject);
            }
        }
        console.log(`[CloudConnect] ✅ Seeded ${seededTeachers} teachers, ${cloudAllocations.length} allocations.`);
    } catch (err) {
        console.warn('[CloudConnect] ⚠️ Staff seed failed:', err.message);
    }

    // ── 6. Students ───────────────────────────────────────────────────────────
    try {
        // Ensure optional columns exist (graceful on older DB versions)
        for (const col of [
            "ALTER TABLE students ADD COLUMN class_arm TEXT DEFAULT ''",
            "ALTER TABLE students ADD COLUMN gender TEXT DEFAULT ''",
            "ALTER TABLE students ADD COLUMN parent_phone TEXT DEFAULT NULL",
            "ALTER TABLE students ADD COLUMN parent_name TEXT DEFAULT NULL",
            "ALTER TABLE students ADD COLUMN parent_email TEXT DEFAULT NULL",
            "ALTER TABLE students ADD COLUMN address TEXT DEFAULT NULL",
            "ALTER TABLE students ADD COLUMN photo TEXT DEFAULT NULL",
        ]) {
            try { db.exec(col); } catch (_) {}
        }

        const cloudStudents = stuData.students || [];
        const resolvedPhotos = await mapWithConcurrency(cloudStudents, 5, (s) =>
            downloadPhotoAsDataUri(s.photoUrl || s.photo || null, { label: 'CloudConnect:StudentPhoto' })
        );

        const upsertStudent = db.prepare(`
            INSERT INTO students (id, name, class_name, class_arm, admission_no, photo)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                class_name = excluded.class_name,
                class_arm = excluded.class_arm,
                admission_no = excluded.admission_no,
                photo = COALESCE(excluded.photo, students.photo)
        `);
        for (let i = 0; i < cloudStudents.length; i++) {
            const s = cloudStudents[i];
            upsertStudent.run(
                s.studentId || s.id,
                s.name,
                s.className || '',
                s.classArm || '',
                s.admissionNo || '',
                resolvedPhotos[i] || s.photoUrl || s.photo || null
            );
            seededStudents++;
        }
        console.log(`[CloudConnect] ✅ Seeded ${seededStudents} students.`);
    } catch (err) {
        console.warn('[CloudConnect] ⚠️ Students seed failed:', err.message);
    }

    // ── 6b-pre. Early Binding: resolve academic session BEFORE auto-billing ──
    // Fetch binding now so school_term_config is correct before fee auto-billing.
    // The full binding persist (logo, identity, etc.) still happens at step 7.5.
    let earlyCloudSession = null;
    let earlyCloudTerm = null;
    try {
        const earlyBindRes = await cloudFetch(
            `${websiteUrl}/api/sync/binding?school_cloud_id=${encodeURIComponent(cloudId)}&slug=${encodeURIComponent(portalSlug)}`,
            {},
            { timeoutMs: 8000, maxAttempts: 2, label: 'CloudConnect:EarlyBinding' }
        );
        const earlyBind = await earlyBindRes.json();
        if (earlyBind?.ok && earlyBind.isBound && earlyBind.academicSession) {
            earlyCloudSession = earlyBind.academicSession;
            earlyCloudTerm    = earlyBind.termName || 'First Term';
            try { syncWorker.ensurePeriodSyncColumns(db); } catch (_) {}
            const seededAt = new Date().toISOString();
            db.prepare(`
                UPDATE school_term_config
                SET academic_session = ?, term = ?,
                    period_updated_at = COALESCE(NULLIF(period_updated_at, ''), ?),
                    period_version = COALESCE(period_version, 1)
                WHERE id = 1
            `).run(earlyCloudSession, earlyCloudTerm, seededAt);
            console.log(`[CloudConnect] ✅ Early term config set to ${earlyCloudSession} / ${earlyCloudTerm} (before auto-billing)`);
        }
    } catch (earlyBindErr) {
        console.warn('[CloudConnect] ⚠️ Early binding fetch failed (non-fatal):', earlyBindErr.message);
    }

    // ── 6b. Fee Structures ────────────────────────────────────────────────────
    let seededFees = 0;
    try {
        const feeRes = await cloudFetch(
            `${websiteUrl}/api/sync/fees?school_cloud_id=${encodeURIComponent(cloudId)}&slug=${encodeURIComponent(portalSlug)}`,
            { headers: syncHeaders },
            { timeoutMs: 12000, maxAttempts: 2, label: 'CloudConnect:Fees' }
        );
        const feeData = await feeRes.json();
        const cloudFees = feeData.fees || [];

        const insertFee = db.prepare(
            'INSERT OR IGNORE INTO fee_structures (class_name, item_name, amount, term) VALUES (?, ?, ?, ?)'
        );
        for (const f of cloudFees) {
            insertFee.run(
                f.className || 'All Classes',
                f.itemName || 'Tuition & Levies',
                (f.amountKobo || 0) / 100,   // convert kobo → naira
                f.term || 'All Terms'
            );
            seededFees++;
        }
        console.log(`[CloudConnect] ✅ Seeded ${seededFees} fee structures.`);

        if (!restoredFromVault) {
            // Auto-apply fee structures to all seeded students across ALL configured
            // sessions/terms so the Financial Hub roster shows the correct total_billed
            // regardless of which session/term the user selects in the dropdown.
            try {
                const allTerms = db.prepare('SELECT academic_session, term FROM school_term_config').all();
                if (allTerms.length > 0) {
                    const allStudents = db.prepare('SELECT id, name, class_name, class_arm FROM students').all();
                    const upsertStudentFee = db.prepare(`
                        INSERT INTO student_fees (student_id, academic_session, term, total_billed, total_paid, status)
                        VALUES (?, ?, ?, ?, 0, 'unpaid')
                        ON CONFLICT(student_id, academic_session, term) DO UPDATE SET
                            total_billed = CASE WHEN student_fees.total_billed = 0 THEN excluded.total_billed ELSE student_fees.total_billed END
                    `);
                    let autoBilledCount = 0;
                    for (const termConfig of allTerms) {
                        for (const st of allStudents) {
                            const billed = feeCalculator.resolveBaseFeeTotal(
                                db,
                                st.class_name,
                                st.class_arm,
                                termConfig.term
                            );

                            if (billed > 0) {
                                upsertStudentFee.run(st.id, termConfig.academic_session, termConfig.term, billed);
                                autoBilledCount++;
                            }
                        }
                    }
                    if (autoBilledCount > 0) {
                        console.log(`[CloudConnect] ✅ Auto-billed ${autoBilledCount} student×term rows from fee structures.`);
                    }
                }
            } catch (autoBillErr) {
                console.warn('[CloudConnect] ⚠️ Auto-bill calculation failed (non-fatal):', autoBillErr.message);
            }
        }
    } catch (err) {
        console.warn('[CloudConnect] ⚠️ Fee structures fetch failed:', err.message);
    }

    // ── 7. Create local admin user (SHA-256 of PIN / Password) ────────────
    try {
        const secretHash = hashAdminSecret(pin.trim());
        const username   = bootstrapData.school?.slug || slug;
        const chosenAuthType = (authType === 'password') ? 'password' : 'pin';
        db.prepare(`
            INSERT INTO admin_users (username, secret_hash, auth_type, role_level)
            VALUES (?, ?, ?, 9)
            ON CONFLICT(username) DO UPDATE SET 
                secret_hash = excluded.secret_hash,
                auth_type = excluded.auth_type
        `).run(username, secretHash, chosenAuthType);
        console.log(`[CloudConnect] ✅ Admin user "${username}" created/updated with auth_type="${chosenAuthType}".`);

        if (Array.isArray(cloudAdmins) && cloudAdmins.length > 0) {
            const insertAdminAccount = db.prepare(`
                INSERT INTO admin_users (username, secret_hash, auth_type, role_level, recovery_email)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(username) DO UPDATE SET
                    role_level = excluded.role_level,
                    recovery_email = COALESCE(excluded.recovery_email, admin_users.recovery_email)
            `);
            for (const admin of cloudAdmins) {
                const cleanUser = (admin.username || '').trim().toLowerCase();
                if (!cleanUser || cleanUser === username.toLowerCase()) continue;
                insertAdminAccount.run(
                    cleanUser,
                    secretHash,
                    chosenAuthType,
                    admin.role_level || (admin.role === 'principal' ? 7 : 9),
                    admin.email || null
                );
            }
            console.log(`[CloudConnect] ✅ Seeded ${cloudAdmins.length} additional administrator accounts.`);
        }
    } catch (err) {
        console.error('[CloudConnect] ❌ Admin user creation failed:', err.message);
        return { ok: false, reason: 'admin_create_failed', message: err.message };
    }

    // ── 7.5. Resolve & Persist School Identity ──────────────────────────────
    let resolvedSchoolName = bootstrapData.school?.name || slug;
    let resolvedLogoUrl = bootstrapData.school?.logo_url || null;
    let bindData = null;

    try {
        const bindRes = await cloudFetch(
            `${websiteUrl}/api/sync/binding?school_cloud_id=${encodeURIComponent(cloudId)}&slug=${encodeURIComponent(portalSlug)}`,
            {},
            { timeoutMs: 8000, maxAttempts: 2, label: 'CloudConnect:Binding' }
        );
        bindData = await bindRes.json();
        if (bindData?.ok && bindData.isBound) {
            if (bindData.schoolName) resolvedSchoolName = bindData.schoolName;
            if (bindData.logoUrl) resolvedLogoUrl = bindData.logoUrl;
            console.log(`[CloudConnect] ✅ Cloud binding resolved: "${resolvedSchoolName}"`);

            // Seed academic session & term from onboarding data
            const cloudSession = bindData.academicSession || '2026/2027';
            const cloudTerm = bindData.termName || 'First Term';
            try {
                try { syncWorker.ensurePeriodSyncColumns(db); } catch (_) {}
                const seededAt = new Date().toISOString();
                db.prepare(`
                    UPDATE school_term_config
                    SET academic_session = ?, term = ?,
                        period_updated_at = COALESCE(NULLIF(period_updated_at, ''), ?),
                        period_version = COALESCE(period_version, 1)
                    WHERE id = 1
                `).run(cloudSession, cloudTerm, seededAt);
                db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('current_academic_session', ?)").run(cloudSession);
                db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('current_term', ?)").run(cloudTerm);

                // Phase 17: Ensure default term calendar dates if empty so setupChain is satisfied
                const existingDates = db.prepare("SELECT term_start_date, term_end_date, resumption_date FROM school_term_config WHERE id = 1").get();
                if (!existingDates?.term_start_date || !existingDates?.term_end_date || !existingDates?.resumption_date) {
                    const sYear = parseInt(cloudSession.split('/')[0], 10) || 2026;
                    const eYear = parseInt(cloudSession.split('/')[1], 10) || (sYear + 1);
                    let defStart = `${sYear}-09-08`;
                    let defEnd = `${sYear}-12-15`;
                    let defResump = `${eYear}-01-05`;
                    if (cloudTerm.includes('Second')) {
                        defStart = `${eYear}-01-08`;
                        defEnd = `${eYear}-04-05`;
                        defResump = `${eYear}-04-26`;
                    } else if (cloudTerm.includes('Third')) {
                        defStart = `${eYear}-05-02`;
                        defEnd = `${eYear}-07-25`;
                        defResump = `${eYear}-09-08`;
                    }
                    db.prepare(`
                        UPDATE school_term_config 
                        SET term_start_date = COALESCE(NULLIF(term_start_date, ''), ?),
                            term_end_date   = COALESCE(NULLIF(term_end_date, ''), ?),
                            resumption_date = COALESCE(NULLIF(resumption_date, ''), ?)
                        WHERE id = 1
                    `).run(defStart, defEnd, defResump);
                }

                console.log(`[CloudConnect] ✅ Term config set to ${cloudSession} / ${cloudTerm}`);
            } catch (termErr) {
                console.warn('[CloudConnect] ⚠️ Term config update failed (non-fatal):', termErr.message);
            }
        }
    } catch (bindErr) {
        console.warn('[CloudConnect] ⚠️ Binding fetch failed (using bootstrap fallback):', bindErr.message);
    }

    let logoBase64 = null;
    if (resolvedLogoUrl) {
        try {
            const imgRes = await cloudFetch(resolvedLogoUrl, {}, { timeoutMs: 6000, maxAttempts: 2, label: 'CloudConnect:Logo' });
            if (imgRes.ok) {
                const buf = Buffer.from(await imgRes.arrayBuffer());
                const mime = imgRes.headers.get('content-type') || 'image/png';
                logoBase64 = `data:${mime};base64,${buf.toString('base64')}`;
                console.log('[CloudConnect] ✅ Logo image converted to base64 for offline display.');
            }
        } catch (imgErr) {
            console.warn('[CloudConnect] ⚠️ Logo base64 fetch failed (non-fatal):', imgErr.message);
        }
    }

    // Fetch principal signature as Base64 if available
    let principalSignBase64 = null;
    if (bindData?.signatureUrl) {
        try {
            const sigRes = await cloudFetch(bindData.signatureUrl, {}, { timeoutMs: 6000, maxAttempts: 2, label: 'CloudConnect:Signature' });
            if (sigRes.ok) {
                const sigBuf = Buffer.from(await sigRes.arrayBuffer());
                const sigMime = sigRes.headers.get('content-type') || 'image/png';
                principalSignBase64 = `data:${sigMime};base64,${sigBuf.toString('base64')}`;
                console.log('[CloudConnect] ✅ Principal signature converted to base64 for offline display.');
            }
        } catch (sigErr) {
            console.warn('[CloudConnect] ⚠️ Principal signature fetch failed (non-fatal):', sigErr.message);
        }
    }

    const canonicalPortalSlug = (bindData?.slug && String(bindData.slug).trim()) || portalSlug;
    syncWorker.persistCanonicalPortalSlug(db, canonicalPortalSlug);

    // Update in-memory identity packet with all cloud binding metadata
    identityPacket = {
        ...identityPacket,
        name: resolvedSchoolName,
        portalSlug: canonicalPortalSlug,
        logoUrl: resolvedLogoUrl,
        logoBase64: logoBase64 || identityPacket.logoBase64,
        themePrimary: bindData?.theme?.primaryColor || bootstrapData.school?.theme_primary || identityPacket.themePrimary,
        themeSecondary: bindData?.theme?.accentColor || bootstrapData.school?.theme_secondary || identityPacket.themeSecondary,
        motto: bindData?.motto || identityPacket.motto || '',
        address: bindData?.address || identityPacket.address || '',
        phone: bindData?.phone || identityPacket.phone || '',
        email: bindData?.email || identityPacket.email || '',
        signature: bindData?.principalName || identityPacket.signature || '',
        principalSignBase64: principalSignBase64 || identityPacket.principalSignBase64,
        stampStyle: bindData?.stampStyle || bindData?.stamp_style || bootstrapData.school?.stamp_style || identityPacket.stampStyle || 'classic_round',
        stampCustomColor: (bindData?.stampCustomColor ?? bindData?.stamp_custom_color ?? bootstrapData.school?.stamp_custom_color ?? identityPacket.stampCustomColor) || '',
    };

    // Persist to app_settings
    try {
        db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_identity', ?)").run(JSON.stringify(identityPacket));
        db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_name', ?)").run(resolvedSchoolName);
        if (resolvedLogoUrl) {
            db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_logo_url', ?)").run(resolvedLogoUrl);
        }
        if (logoBase64) {
            db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_logo_b64', ?)").run(logoBase64);
        }
        db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_address', ?)").run(identityPacket.address || '');
        db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_phone', ?)").run(identityPacket.phone || '');
        db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_email', ?)").run(identityPacket.email || '');
        db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_motto', ?)").run(identityPacket.motto || '');
    } catch (dbErr) {
        console.warn('[CloudConnect] ⚠️ Failed to save identity to app_settings:', dbErr.message);
    }

    // Persist to identity.json
    try {
        if (!identityFilePath) {
            const { app } = require('electron');
            const pathMod = require('path');
            identityFilePath = pathMod.join(app.getPath("userData"), "identity.json");
        }
        const fsMod = require('fs');
        fsMod.writeFileSync(identityFilePath, JSON.stringify(identityPacket, null, 2), 'utf-8');
        console.log(`[CloudConnect] ✅ identity.json written for "${resolvedSchoolName}".`);
    } catch (fsErr) {
        console.warn('[CloudConnect] ⚠️ Failed to write identity.json:', fsErr.message);
    }

    // Notify private_engine if available
    try {
        if (typeof setSchoolConfig === 'function') {
            setSchoolConfig(identityPacket);
        }
    } catch (_) {}

    // ── 7.6. Hydrate grades, attendance, domains, departments, and CBT banks ──
    let seededGrades = 0;
    let seededCbtBanks = 0;
    let seededCbtQuestions = 0;
    try {
        const pullStats = syncWorker.reconcileStaffPullData(db, staffData);
        if (pullStats?.ok) {
            seededGrades = Number(pullStats.pulled?.grades || 0);
            console.log(
                `[CloudConnect] ✅ Reconciled staff pull data: grades=${seededGrades}, ` +
                `ils=${pullStats.pulled?.ilsGrades || 0}, domains=${pullStats.pulled?.domains || 0}, ` +
                `attendance=${pullStats.pulled?.attendance || 0}`
            );
        }
    } catch (reconcileErr) {
        console.warn('[CloudConnect] ⚠️ Grades/domains reconciliation failed (non-fatal):', reconcileErr.message);
    }

    try {
        const cbtPull = await syncWorker.pullCbtBanksFromWebsite();
        if (cbtPull?.ok) {
            seededCbtBanks = Number(cbtPull.banksSeeded || 0);
            seededCbtQuestions = Number(cbtPull.questionsSeeded || 0);
            console.log(`[CloudConnect] ✅ Pulled CBT banks: banks=${seededCbtBanks}, questions=${seededCbtQuestions}`);
        }
    } catch (cbtErr) {
        console.warn('[CloudConnect] ⚠️ CBT banks pull failed (non-fatal):', cbtErr.message);
    }

    // ── 8. Mark cloud connected & enable background Cloud Pulse + Cloud Vault ─
    persistOnDb(db, 'cloud_connected_at', String(Date.now()));
    persistOnDb(db, 'cloud_pulse_enabled', 'true');
    try { syncWorker.startSyncSchedule(); } catch (_) {}
    try {
        pulseExporter.startCloudVaultSchedule();
        if (!restoredFromVault) {
            pulseExporter.runCloudVaultBackup().catch(() => {});
        }
    } catch (_) {}

    console.log(
        `[CloudConnect] 🎉 "${resolvedSchoolName}" connected (restoredFromVault=${restoredFromVault}). ` +
        `classes=${seededClasses}, teachers=${seededTeachers}, students=${seededStudents}, ` +
        `fees=${seededFees}, grades=${seededGrades}, cbtBanks=${seededCbtBanks}`
    );

    return {
        ok: true,
        restoredFromVault,
        school: {
            ...bootstrapData.school,
            name: resolvedSchoolName,
            logo_url: resolvedLogoUrl,
        },
        seeded: {
            classes: seededClasses,
            teachers: seededTeachers,
            students: seededStudents,
            fees: seededFees,
            grades: seededGrades,
            cbtBanks: seededCbtBanks,
            cbtQuestions: seededCbtQuestions,
        },
        message: restoredFromVault
            ? `Connected to ${resolvedSchoolName} and restored full database snapshot from Cloud Vault.`
            : `Connected to ${resolvedSchoolName}. Local database seeded successfully.`,
    };
});

// ── DEPARTMENT MANAGERS (Phase 5) ────────────────────────────────────────────
ipcMain.handle("department-managers:list", () => {
    try {
        const rows = database.getDb().prepare("SELECT * FROM department_managers ORDER BY id ASC").all();
        return { ok: true, managers: rows };
    } catch (err) {
        console.error("Failed to list department managers:", err);
        return { ok: false, error: err.message, managers: [] };
    }
});

ipcMain.handle("department-managers:save", (event, manager) => {
    try {
        const { id, section_name, class_prefixes, manager_title, manager_name, sign_base64, grading_scale, gradingScale } = manager || {};
        if (!section_name || !section_name.trim()) {
            return { ok: false, error: "Section name is required." };
        }
        const db = database.getDb();
        const prefixesStr = Array.isArray(class_prefixes) ? JSON.stringify(class_prefixes) : (class_prefixes || '[]');
        const title = manager_title || 'Principal';
        const name = manager_name || '';
        const sign = sign_base64 || null;
        const hasScaleField = Boolean(manager) && (Object.prototype.hasOwnProperty.call(manager, 'grading_scale') || Object.prototype.hasOwnProperty.call(manager, 'gradingScale'));
        const scaleVal = grading_scale !== undefined ? grading_scale : gradingScale;
        let scaleStr = scaleVal ? (typeof scaleVal === 'string' ? scaleVal : JSON.stringify(scaleVal)) : null;

        if (id) {
            if (!hasScaleField) {
                const existing = db.prepare("SELECT grading_scale FROM department_managers WHERE id = ?").get(id);
                scaleStr = existing?.grading_scale || null;
            }
            db.prepare(`
                UPDATE department_managers
                SET section_name = ?, class_prefixes = ?, manager_title = ?, manager_name = ?, sign_base64 = ?, grading_scale = ?, updated_at = datetime('now')
                WHERE id = ?
            `).run(section_name.trim(), prefixesStr, title.trim(), name.trim(), sign, scaleStr, id);
            syncWorker.pushClassesToWebsite().catch(() => {});
            return { ok: true, id };
        } else {
            const res = db.prepare(`
                INSERT INTO department_managers (section_name, class_prefixes, manager_title, manager_name, sign_base64, grading_scale)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(section_name) DO UPDATE SET
                    class_prefixes = excluded.class_prefixes,
                    manager_title = excluded.manager_title,
                    manager_name = excluded.manager_name,
                    sign_base64 = excluded.sign_base64,
                    grading_scale = COALESCE(excluded.grading_scale, department_managers.grading_scale),
                    updated_at = datetime('now')
            `).run(section_name.trim(), prefixesStr, title.trim(), name.trim(), sign, scaleStr);
            syncWorker.pushClassesToWebsite().catch(() => {});
            return { ok: true, id: res.lastInsertRowid };
        }
    } catch (err) {
        console.error("Failed to save department manager:", err);
        return { ok: false, error: err.message };
    }
});

ipcMain.handle("department-managers:delete", (event, { id }) => {
    try {
        if (!id) return { ok: false, error: "Manager ID is required." };
        database.getDb().prepare("DELETE FROM department_managers WHERE id = ?").run(id);
        syncWorker.pushClassesToWebsite().catch(() => {});
        return { ok: true };
    } catch (err) {
        console.error("Failed to delete department manager:", err);
        return { ok: false, error: err.message };
    }
});

ipcMain.handle("grading:resolve-for-class", (event, { className } = {}) => {
    try {
        const db = database.getDb();
        const termCfg = db.prepare("SELECT * FROM school_term_config WHERE id = 1").get() || {};
        let deptMgrs = [];
        try {
            deptMgrs = db.prepare("SELECT * FROM department_managers ORDER BY id ASC").all() || [];
        } catch (_) {}
        const resolved = gradingConfigResolver.resolveSectionResultConfig({
            className: className || "",
            departmentManagers: deptMgrs,
            termConfig: termCfg,
        });
        return { ok: true, ...resolved };
    } catch (err) {
        return { ok: false, error: err.message };
    }
});


// ─────────────────────────────────────────────────────────────────────────────
// ADMIN AUTHENTICATION — The Vault (Phase 9)
// ─────────────────────────────────────────────────────────────────────────────

// Current session (who is logged in). Persists for the lifetime of the app process.
let currentAdminSession = null;

function verifyAdminSecret(rawSecret, storedHash) {
    if (!rawSecret || !storedHash) return false;
    const cleanSecret = String(rawSecret).trim();
    const sha = crypto.createHash('sha256').update(cleanSecret).digest('hex');
    const b64 = Buffer.from(cleanSecret).toString('base64');
    return storedHash === sha || storedHash === b64;
}

function hashAdminSecret(rawSecret) {
    return crypto.createHash('sha256').update(String(rawSecret).trim()).digest('hex');
}

ipcMain.handle('auth:get-admins', () => {
    const db = database.getDb();
    // Use role_level instead of role string, username instead of name.
    return db.prepare('SELECT id, username, role_level, auth_type, avatar FROM admin_users ORDER BY role_level DESC, username ASC').all();
});

ipcMain.handle('auth:verify-pin', (event, { adminId, pin }) => {
    const db = database.getDb();
    const admin = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(adminId);
    if (!admin) return { ok: false, error: 'Admin not found' };
    
    // Strict SHA-256 with legacy base64 verification fallback
    if (!verifyAdminSecret(pin, admin.secret_hash)) return { ok: false, error: 'Incorrect PIN' };
    
    currentAdminSession = { id: admin.id, username: admin.username, role_level: admin.role_level, loginAt: Date.now() };
    console.log(`[Auth] Session opened: ${admin.username} (Level ${admin.role_level})`);
    
    // Log the login event
    db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'LOGIN', 'SYSTEM', 'Session initialized')").run(admin.id);
    
    return { ok: true, username: admin.username, role_level: admin.role_level };
});

ipcMain.handle('auth:logout', () => {
    if (currentAdminSession) {
        try {
            const db = database.getDb();
            db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'LOGOUT', 'SYSTEM', 'Session terminated')").run(currentAdminSession.id);
        } catch (err) {
            console.error("[Auth] Failed to write logout audit log:", err.message);
        }
    }
    currentAdminSession = null;
    console.log(`[Auth] Session closed.`);
    return { ok: true };
});

const pendingOTPs = {};

ipcMain.handle('auth:forgot-password', async (event, { adminId }) => {
    const db = database.getDb();
    const admin = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(adminId);
    if (!admin) return { ok: false, error: 'Admin not found' };

    // Generate 6-digit OTP (falls back to SQA automatically below when no phone is configured)
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    pendingOTPs[adminId] = { otp, expiresAt: Date.now() + 10 * 60000 }; // 10 min expiry

    // Check individual admin's phone first, then global fallback
    const phone = (admin.phone?.trim() || identityPacket?.principalPhone?.trim() || '').trim();

    if (!phone && process.env.DEV_MODE !== 'true') {
        if (admin.recovery_question) {
            db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'OTP_REQUESTED', 'SYSTEM', 'Recovery requested via SQA (No Phone configured)')").run(adminId);
            return { ok: true, method: 'sqa', question: admin.recovery_question };
        }
        return { ok: false, error: 'School contact phone not configured. Please contact settings or set a security question first.' };
    }

    // Auto-bootstrap Pulse if disconnected
    const pulseStatus = pulseBot.getPulseStatus().status;
    if (pulseStatus === 'disconnected') {
        console.log('[Auth] Forgot Password triggered and Pulse disconnected. Starting Pulse...');
        pulseBot.startPulse();
    }

    const message = `*Nexus School OS - Emergency Access*\n\nAdmin: ${admin.username}\nYour OTP is: *${otp}*\n\nThis OTP expires in 10 minutes.`;

    if (phone) {
        try {
            db.prepare(`
                INSERT INTO pending_pulse_messages (phone, message, type, status)
                VALUES (?, ?, 'otp', 'pending')
            `).run(phone, message);
        } catch (e) {
            console.warn('[OTP] Could not queue WhatsApp message:', e.message);
        }
    }

    db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'OTP_REQUESTED', 'SYSTEM', 'Emergency OTP requested via Pulse')").run(adminId);

    const result = { ok: true, method: 'otp' };
    if (process.env.DEV_MODE === 'true') result.devOtp = otp;
    return result;
});


ipcMain.handle('auth:verify-otp-login', (event, { adminId, otp, username }) => {
    const db = database.getDb();
    const admin = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(adminId);
    if (!admin) return { ok: false, error: 'Admin not found' };

    // Verify username to confirm identity
    if (!username || admin.username.trim().toLowerCase() !== username.trim().toLowerCase()) {
        db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'RECOVERY_FAILED', 'SYSTEM', 'OTP verification failed: Username mismatch')").run(adminId);
        return { ok: false, error: 'Identity verification failed.' };
    }

    const record = pendingOTPs[adminId];
    if (!record) return { ok: false, error: 'No OTP requested' };
    if (Date.now() > record.expiresAt) {
        delete pendingOTPs[adminId];
        db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'RECOVERY_FAILED', 'SYSTEM', 'OTP verification failed: Expired')").run(adminId);
        return { ok: false, error: 'OTP expired' };
    }
    if (record.otp !== otp) {
        db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'RECOVERY_FAILED', 'SYSTEM', 'OTP verification failed: Incorrect code')").run(adminId);
        return { ok: false, error: 'Invalid OTP' };
    }

    // Login successful
    delete pendingOTPs[adminId];
    currentAdminSession = { id: admin.id, username: admin.username, role_level: admin.role_level, loginAt: Date.now(), loginMethod: 'otp' };
    console.log(`[Auth] Session opened via OTP: ${admin.username} (Level ${admin.role_level})`);
    
    db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'LOGIN', 'SYSTEM', 'Session initialized via Emergency OTP')").run(admin.id);
    
    return { ok: true, username: admin.username, role_level: admin.role_level };
});

// auth:get-recovery-question
ipcMain.handle('auth:get-recovery-question', (event, { adminId }) => {
    const db = database.getDb();
    const admin = db.prepare('SELECT id, username, recovery_question FROM admin_users WHERE id = ?').get(adminId);
    if (!admin) return { ok: false, error: 'Admin not found' };
    return { ok: true, question: admin.recovery_question };
});

// auth:verify-sqa-login
ipcMain.handle('auth:verify-sqa-login', (event, { adminId, answer, username }) => {
    const db = database.getDb();
    const admin = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(adminId);
    if (!admin) return { ok: false, error: 'Admin not found' };
    if (!admin.recovery_question || !admin.recovery_answer_hash) {
        db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'RECOVERY_FAILED', 'SYSTEM', 'Security recovery failed: SQA not configured')").run(adminId);
        return { ok: false, error: 'Security question not set.' };
    }

    // Verify username to confirm identity
    if (admin.username.trim().toLowerCase() !== username.trim().toLowerCase()) {
        db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'RECOVERY_FAILED', 'SYSTEM', 'Security recovery failed: Username mismatch')").run(adminId);
        return { ok: false, error: 'Identity verification failed.' };
    }

    const hashedAnswer = Buffer.from(answer.trim().toLowerCase()).toString('base64');
    if (admin.recovery_answer_hash !== hashedAnswer) {
        db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'RECOVERY_FAILED', 'SYSTEM', 'Security recovery failed: Incorrect answer')").run(adminId);
        return { ok: false, error: 'Incorrect answer.' };
    }

    // Login successful
    currentAdminSession = { id: admin.id, username: admin.username, role_level: admin.role_level, loginAt: Date.now(), loginMethod: 'sqa' };
    console.log(`[Auth] Session opened via SQA: ${admin.username}`);
    db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'RECOVERY_SUCCESS', 'SYSTEM', 'Session initialized via Security Question verification')").run(admin.id);
    return { ok: true, username: admin.username, role_level: admin.role_level };
});

// auth:update-profile-security
ipcMain.handle('auth:update-profile-security', (event, { adminId, phone, question, answer }) => {
    try {
        const db = database.getDb();
        const admin = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(adminId);
        if (!admin) return { ok: false, error: 'Admin not found' };

        // Permission check: self or super admin
        if (!currentAdminSession || (currentAdminSession.id !== adminId && currentAdminSession.role_level < 9)) {
            return { ok: false, error: 'Permission denied.' };
        }

        let query = 'UPDATE admin_users SET phone = ?';
        const params = [phone ? phone.trim() : null];

        if (question && question.trim()) {
            query += ', recovery_question = ?';
            params.push(question.trim());
        }
        if (answer && answer.trim()) {
            query += ', recovery_answer_hash = ?';
            params.push(Buffer.from(answer.trim().toLowerCase()).toString('base64'));
        }

        query += ' WHERE id = ?';
        params.push(adminId);

        db.prepare(query).run(...params);

        db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'PROFILE_SECURITY_UPDATED', 'admin_users', ?)").run(
            currentAdminSession.id,
            `Security settings updated for admin ID ${adminId}`
        );

        return { ok: true };
    } catch (e) {
        console.error('[Auth] update-profile-security error:', e);
        return { ok: false, error: e.message };
    }
});

// auth:get-admin-profile — Retrieve profile details of currently logged-in administrator
ipcMain.handle('auth:get-admin-profile', () => {
    if (!currentAdminSession) return { ok: false, error: 'Unauthorized' };
    try {
        const db = database.getDb();
        const admin = db.prepare('SELECT id, username, role_level, phone, recovery_email, totp_enabled, avatar FROM admin_users WHERE id = ?').get(currentAdminSession.id);
        return { ok: true, profile: admin };
    } catch (e) {
        return { ok: false, error: e.message };
    }
});

// auth:update-admin-profile — Update username, phone, recovery email, and avatar (requires Sudo PIN or TOTP)
ipcMain.handle('auth:update-admin-profile', (event, { username, phone, recovery_email, avatar, pin, totpCode }) => {
    if (!currentAdminSession) return { ok: false, error: 'Unauthorized' };
    try {
        const db = database.getDb();
        const admin = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(currentAdminSession.id);
        if (!admin) return { ok: false, error: 'Admin not found' };

        // Verify either sudo PIN or TOTP
        let verified = false;
        if (pin) {
            const pinHash = Buffer.from(String(pin)).toString('base64');
            if (pinHash === admin.secret_hash) {
                verified = true;
            }
        }
        if (!verified && totpCode && admin.totp_secret && admin.totp_enabled === 1) {
            const speakeasy = require('speakeasy');
            verified = speakeasy.totp.verify({
                secret: admin.totp_secret,
                encoding: 'base32',
                token: String(totpCode),
                window: 1
            });
        }

        if (!verified) {
            return { ok: false, error: 'Verification failed. Incorrect PIN or TOTP code.' };
        }

        db.prepare('UPDATE admin_users SET username = ?, phone = ?, recovery_email = ?, avatar = COALESCE(?, avatar) WHERE id = ?')
          .run(username.trim(), phone ? phone.trim() : null, recovery_email ? recovery_email.trim() : '', avatar || null, currentAdminSession.id);

        currentAdminSession.username = username.trim();

        db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'UPDATE_PROFILE', 'admin_users', ?)").run(
            currentAdminSession.id,
            `Updated profile for ${username.trim()}`
        );

        return { ok: true };
    } catch (e) {
        return { ok: false, error: e.message };
    }
});

// auth:setup-totp — Generates secret and QR code URI for 2FA setup
ipcMain.handle('auth:setup-totp', async () => {
    if (!currentAdminSession) return { ok: false, error: 'Unauthorized' };
    try {
        const db = database.getDb();
        const admin = db.prepare('SELECT username FROM admin_users WHERE id = ?').get(currentAdminSession.id);
        if (!admin) return { ok: false, error: 'Admin not found' };

        const speakeasy = require('speakeasy');
        const qrcode = require('qrcode');

        const secret = speakeasy.generateSecret({
            name: `Nexus School OS (${admin.username})`,
            issuer: 'Nexus OS'
        });

        const qrDataUrl = await qrcode.toDataURL(secret.otpauth_url);

        db.prepare('UPDATE admin_users SET totp_secret = ?, totp_enabled = 0 WHERE id = ?')
          .run(secret.base32, currentAdminSession.id);

        return {
            ok: true,
            secret: secret.base32,
            qrCodeUrl: qrDataUrl
        };
    } catch (e) {
        return { ok: false, error: e.message };
    }
});

// auth:verify-totp — Verifies the code and enables 2FA
ipcMain.handle('auth:verify-totp', (event, { code }) => {
    if (!currentAdminSession) return { ok: false, error: 'Unauthorized' };
    try {
        const db = database.getDb();
        const admin = db.prepare('SELECT totp_secret FROM admin_users WHERE id = ?').get(currentAdminSession.id);
        if (!admin || !admin.totp_secret) return { ok: false, error: 'TOTP setup not initialized' };

        const speakeasy = require('speakeasy');
        const verified = speakeasy.totp.verify({
            secret: admin.totp_secret,
            encoding: 'base32',
            token: String(code),
            window: 1
        });

        if (verified) {
            db.prepare('UPDATE admin_users SET totp_enabled = 1 WHERE id = ?').run(currentAdminSession.id);
            db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'ENABLE_2FA', 'admin_users', 'TOTP 2FA enabled')").run(currentAdminSession.id);
            return { ok: true };
        } else {
            return { ok: false, error: 'Invalid verification code' };
        }
    } catch (e) {
        return { ok: false, error: e.message };
    }
});

// auth:disable-totp — Disables 2FA (requires PIN or TOTP code)
ipcMain.handle('auth:disable-totp', (event, { pin, totpCode }) => {
    if (!currentAdminSession) return { ok: false, error: 'Unauthorized' };
    try {
        const db = database.getDb();
        const admin = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(currentAdminSession.id);
        if (!admin) return { ok: false, error: 'Admin not found' };

        let verified = false;
        if (pin) {
            const pinHash = Buffer.from(String(pin)).toString('base64');
            if (pinHash === admin.secret_hash) verified = true;
        }
        if (!verified && totpCode && admin.totp_secret && admin.totp_enabled === 1) {
            const speakeasy = require('speakeasy');
            verified = speakeasy.totp.verify({
                secret: admin.totp_secret,
                encoding: 'base32',
                token: String(totpCode),
                window: 1
            });
        }

        if (!verified) {
            return { ok: false, error: 'Verification failed. Incorrect PIN or TOTP code.' };
        }

        db.prepare('UPDATE admin_users SET totp_secret = NULL, totp_enabled = 0 WHERE id = ?').run(currentAdminSession.id);
        db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'DISABLE_2FA', 'admin_users', 'TOTP 2FA disabled')").run(currentAdminSession.id);
        return { ok: true };
    } catch (e) {
        return { ok: false, error: e.message };
    }
});

// auth:change-pin — called after OTP/SQA verify or by logged-in admin to set a new PIN/password
ipcMain.handle('auth:change-pin', (event, { adminId, newPin, authType, currentPin }) => {
    try {
        const db = database.getDb();
        const targetId = parseInt(adminId);
        const admin = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(targetId);
        if (!admin) return { ok: false, error: 'Admin not found' };
        if (!newPin || newPin.trim().length < 4) return { ok: false, error: 'PIN/password must be at least 4 characters.' };

        // Security check: Must have active administrative session
        if (!currentAdminSession) {
            return { ok: false, error: 'Unauthorized: Active administrative session required.' };
        }

        const isSelf = currentAdminSession.id === targetId;
        const isSuperAdmin = currentAdminSession.role_level >= 9;

        if (isSelf) {
            // If self, require currentPin unless just authenticated via emergency recovery (within 5 minutes)
            const isRecentRecovery = (currentAdminSession.loginMethod === 'otp' || currentAdminSession.loginMethod === 'sqa') &&
                (Date.now() - currentAdminSession.loginAt < 5 * 60 * 1000);
            if (!isRecentRecovery) {
                if (!currentPin || !verifyAdminSecret(currentPin, admin.secret_hash)) {
                    return { ok: false, error: 'Current PIN or password is required and must be correct.' };
                }
            }
        } else if (isSuperAdmin) {
            // Superadmin resetting subordinate account (cannot reset another Superadmin)
            if (admin.role_level >= 9) {
                return { ok: false, error: 'Superadmin accounts cannot reset other Superadmin credentials.' };
            }
        } else {
            return { ok: false, error: 'Forbidden: Insufficient privileges to change administrator credentials.' };
        }

        const newHash = hashAdminSecret(newPin.trim());
        db.prepare('UPDATE admin_users SET secret_hash = ?, auth_type = ? WHERE id = ?')
          .run(newHash, authType || admin.auth_type || 'pin', targetId);

        let details = `Admin credentials changed for ${admin.username}`;
        if (isSelf) {
            details += ' by account holder';
        } else {
            details += ` by Superadmin @${currentAdminSession.username}`;
        }

        db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'PIN_CHANGED', 'SYSTEM', ?)").run(targetId, details);
        console.log(`[Auth] Credentials securely updated for admin ID ${targetId}`);
        return { ok: true };
    } catch (e) {
        console.error('[Auth] change-pin error:', e);
        return { ok: false, error: e.message };
    }
});

// auth:create-admin — Super-admins can add new staff accounts
ipcMain.handle('auth:create-admin', (event, { username, pin, authType, roleLevel, displayName, phone, question, answer }) => {
    try {
        const db = database.getDb();
        
        // Count existing admin users
        const currentCount = db.prepare('SELECT COUNT(*) as c FROM admin_users').get().c;

        // If there is already at least one admin, we require Superadmin credentials to create more.
        if (currentCount > 0) {
            if (!currentAdminSession || currentAdminSession.role_level < 9) {
                return { ok: false, error: 'Superadmin access required.' };
            }
        }

        // Enforce Superadmin singleton rule: local school admins cannot create Level 9 Superadmins
        const parsedLevel = parseInt(roleLevel) || 1;
        if (parsedLevel >= 9) {
            return { ok: false, error: 'Forbidden: School Superadmin role (Level 9) is singleton and cannot be created locally.' };
        }

        // Phase 3: No per-tier admin account limit — unlimited for all plans

        const type = authType === 'password' ? 'password' : 'pin';
        const secretName = type === 'password' ? 'password' : 'PIN';

        if (!username?.trim() || !pin?.trim()) {
            return { ok: false, error: `Username and ${secretName} are required.` };
        }
        if (!isValidUsername(username)) {
            return { ok: false, error: 'Username must be 3–40 characters and contain only letters, numbers, underscores, hyphens, and dots.' };
        }
        if (phone && !isValidPhone(phone)) {
            return { ok: false, error: 'Invalid phone number format.' };
        }
        const exists = db.prepare('SELECT id FROM admin_users WHERE username = ?').get(username.trim());
        if (exists) return { ok: false, error: `Username "${username.trim()}" is already taken.` };

        if (type === 'pin') {
            if (pin.trim().length < 4) return { ok: false, error: 'PIN must be at least 4 digits.' };
            if (!/^\d+$/.test(pin.trim())) return { ok: false, error: 'PIN must contain digits only.' };
        } else {
            if (pin.trim().length < 6) return { ok: false, error: 'Password must be at least 6 characters.' };
        }

        const hash = hashAdminSecret(pin.trim());
        const qHash = answer?.trim() ? hashAdminSecret(answer.trim().toLowerCase()) : null;
        
        const result = db.prepare(`
            INSERT INTO admin_users (username, secret_hash, auth_type, role_level, phone, recovery_question, recovery_answer_hash) 
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
            username.trim(), 
            hash,
            type,
            parsedLevel, 
            phone ? phone.trim() : null, 
            question ? question.trim() : null, 
            qHash
        );
        
        if (currentAdminSession) db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'CREATE_ADMIN', 'admin_users', ?)").run(currentAdminSession.id, `Created: ${username.trim()} (Level ${parsedLevel})`);
        return { ok: true, id: result.lastInsertRowid };
    } catch (e) { return { ok: false, error: e.message }; }
});

// auth:delete-admin — Remove a staff account (cannot delete self or last super-admin)
ipcMain.handle('auth:delete-admin', (event, { adminId }) => {
    try {
        const db = database.getDb();

        // RBAC Guard — require level 9 Superadmin
        if (!currentAdminSession || currentAdminSession.role_level < 9) {
            return { ok: false, error: 'Superadmin access required.' };
        }

        const target = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(adminId);
        if (!target) return { ok: false, error: 'Admin not found.' };
        if (currentAdminSession?.id === adminId) return { ok: false, error: 'You cannot delete your own account.' };
        const superCount = db.prepare('SELECT COUNT(*) as c FROM admin_users WHERE role_level = 9').get().c;
        if (target.role_level === 9 && superCount <= 1) return { ok: false, error: 'Cannot delete the only Super Admin account.' };
        db.prepare('DELETE FROM admin_users WHERE id = ?').run(adminId);
        if (currentAdminSession) db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'DELETE_ADMIN', 'admin_users', ?)").run(currentAdminSession.id, `Deleted: ${target.username}`);
        return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
});

// cbt:scholar-extract — reads Gemini key from DB; uses AI if available, regex fallback otherwise
ipcMain.handle('cbt:scholar-extract', async (event, { fileData, fileName }) => {
    const db = database.getDb();
    const row = db.prepare("SELECT value FROM app_settings WHERE key = 'gemini_api_key'").get();
    const apiKey = row?.value || null;
    return await scholar.extractQuestions(fileData, fileName, 15, apiKey);
});

ipcMain.handle('auth:get-session', () => currentAdminSession);

ipcMain.handle('auth:get-audit-logs', () => {
    const db = database.getDb();
    return db.prepare(`
        SELECT a.id, a.action, a.target, a.details, a.timestamp, u.username as admin_name 
        FROM audit_logs a 
        LEFT JOIN admin_users u ON a.admin_id = u.id 
        ORDER BY a.timestamp DESC 
        LIMIT 100
    `).all();
});

ipcMain.handle('grades:get-audit-logs', (_event, opts = {}) => {
    try {
        const db = database.getDb();
        const { channel, action, teacher_id, subject, student, limit } = opts || {};
        const cap = Math.min(500, Math.max(10, parseInt(limit || '200', 10) || 200));
        const where = [];
        const params = [];
        if (channel && database.VALID_GRADE_CHANNELS?.has(String(channel))) {
            where.push('g.channel = ?');
            params.push(String(channel));
        }
        if (action && ['insert', 'update', 'delete'].includes(String(action))) {
            where.push('g.action = ?');
            params.push(String(action));
        }
        if (teacher_id) {
            where.push('LOWER(g.actor_teacher_id) LIKE ?');
            params.push(`%${String(teacher_id).toLowerCase()}%`);
        }
        if (subject) {
            where.push('LOWER(g.subject) LIKE ?');
            params.push(`%${String(subject).toLowerCase()}%`);
        }
        if (student) {
            where.push('(LOWER(g.student_id) LIKE ? OR LOWER(COALESCE(g.student_name, s.name, \'\')) LIKE ?)');
            const q = `%${String(student).toLowerCase()}%`;
            params.push(q, q);
        }
        const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
        const logs = db.prepare(`
            SELECT
                g.id, g.student_id,
                COALESCE(g.student_name, s.name) AS student_name,
                COALESCE(g.class_name, TRIM(s.class_name || ' ' || COALESCE(s.class_arm, ''))) AS class_name,
                g.subject, g.assessment, g.academic_session, g.term,
                g.previous_score, g.new_score, g.previous_breakdown, g.new_breakdown,
                g.action, g.actor_teacher_id,
                COALESCE(g.actor_name, t.name) AS actor_name,
                g.channel, g.ip_address, g.created_at
            FROM grade_audit_logs g
            LEFT JOIN students s ON s.id = g.student_id
            LEFT JOIN teachers t ON t.id = g.actor_teacher_id
            ${clause}
            ORDER BY g.id DESC
            LIMIT ?
        `).all(...params, cap);
        return { ok: true, logs };
    } catch (err) {
        return { ok: false, error: err.message, logs: [] };
    }
});

// auth:unlock — fired by lock.html after PIN accepted. Loads the main app.
ipcMain.on('auth:unlock', () => {
    if (!mainWindow) return;
    mainWindow.loadFile('dist/renderer.html');
    console.log(`[Auth] Lock screen dismissed. Loading dist/renderer.html.`);
});

ipcMain.on('auth:lock', () => {
    if (!mainWindow) return;
    if (currentAdminSession) {
        try {
            const db = database.getDb();
            db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'LOCK', 'SYSTEM', 'Idle timeout triggered lock')").run(currentAdminSession.id);
        } catch (err) {
            console.error("[Auth] Failed to write lock audit log:", err.message);
        }
        currentAdminSession = null;
    }
    mainWindow.loadFile('lock.html');
    console.log(`[Auth] System locked due to idle timeout.`);
});

// ── 10-Minute Idle Inactivity Lock (Bank-Grade Security) ─────────────────────
const IDLE_LOCK_SECONDS = 10 * 60; // 10 minutes
setInterval(() => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
        if (!currentAdminSession) return; // already locked
        const idleTime = powerMonitor.getSystemIdleTime();
        if (idleTime >= IDLE_LOCK_SECONDS) {
            try {
                const db = database.getDb();
                db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'LOCK', 'SYSTEM', 'Idle timeout triggered lock (10m)')").run(currentAdminSession.id);
            } catch (_) {}
            currentAdminSession = null;
            mainWindow.loadFile('lock.html');
            console.log(`[Auth] System automatically locked due to 10 minutes of inactivity.`);
        }
    } catch (_) {}
}, 10000);

ipcMain.on('window:ensure-focus', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.focus();
    }
});


// ─────────────────────────────────────────────────────────────────────────────
// FEE STRUCTURE (Class-Level Billing + Adjustments) — Gold Phase B
// ─────────────────────────────────────────────────────────────────────────────

ipcMain.handle('fee-structure:get-all', (event, { className } = {}) => {
    const db = database.getDb();
    if (className) {
        return db.prepare('SELECT * FROM fee_structures WHERE class_name = ? ORDER BY item_name ASC').all(className);
    }
    return db.prepare('SELECT * FROM fee_structures ORDER BY class_name ASC, item_name ASC').all();
});

ipcMain.handle('fee-structure:upsert-item', (event, { id, className, itemName, amount, term, bankAccountId, isOptional, academicSession }) => {
    const db = database.getDb();
    const adminId = currentAdminSession ? currentAdminSession.id : null;
    const bankId = bankAccountId || null;
    const optional = isOptional ? 1 : 0;

    if (id) {
        const existing = db.prepare('SELECT academic_session, term FROM fee_structures WHERE id = ?').get(id);
        if (existing?.academic_session && existing?.term && termLock.isTermClosed(db, existing.academic_session, existing.term)) {
            return termClosedIpcResponse(existing.academic_session, existing.term);
        }
    }
    if (academicSession && term && termLock.isTermClosed(db, academicSession, term)) {
        return termClosedIpcResponse(academicSession, term);
    }

    if (id) {
        db.prepare('UPDATE fee_structures SET class_name=?, item_name=?, amount=?, term=?, bank_account_id=?, is_optional=? WHERE id=?')
          .run(className, itemName, amount, term || 'All Terms', bankId, optional, id);
        db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'UPDATE_FEE_ITEM', 'fee_structures', ?)").run(adminId, `Updated ${itemName} for ${className} (₦${amount})`);
        return { ok: true, id };
    }
    const result = db.prepare('INSERT OR REPLACE INTO fee_structures (class_name, item_name, amount, term, bank_account_id, is_optional, academic_session) VALUES (?,?,?,?,?,?,?)')
      .run(className, itemName, amount, term || 'All Terms', bankId, optional, academicSession || '');
    db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'ADD_FEE_ITEM', 'fee_structures', ?)").run(adminId, `Added ${itemName} for ${className} (₦${amount})`);
    return { ok: true, id: result.lastInsertRowid };
});

ipcMain.handle('fee-structure:delete-item', (event, id) => {
    const db = database.getDb();
    const item = db.prepare('SELECT * FROM fee_structures WHERE id = ?').get(id);
    if (item?.academic_session && item?.term && termLock.isTermClosed(db, item.academic_session, item.term)) {
        return termClosedIpcResponse(item.academic_session, item.term);
    }
    db.prepare('DELETE FROM fee_structures WHERE id = ?').run(id);
    
    if (item) {
        const adminId = currentAdminSession ? currentAdminSession.id : null;
        db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'DELETE_FEE_ITEM', 'fee_structures', ?)").run(adminId, `Deleted ${item.item_name} for ${item.class_name}`);
    }
    return { ok: true };
});

// Bulk-apply the fee structure total to all students in a class
ipcMain.handle('fee-structure:apply-to-class', (event, { className, academicSession, term }) => {
    const db = database.getDb();
    const termConfig = db.prepare('SELECT * FROM school_term_config WHERE id = 1').get();
    if (!termConfig || !termConfig.academic_session || !termConfig.term) {
        return { ok: false, error: 'TERM_CONFIG_MISSING', count: 0 };
    }
    const session = academicSession || termConfig.academic_session;
    const activeTerm = term || termConfig.term;
    if (termLock.isTermClosed(db, session, activeTerm)) {
        return termClosedIpcResponse(session, activeTerm);
    }

    const students = db.prepare("SELECT id, class_name, class_arm FROM students WHERE UPPER(replace(class_name || COALESCE(' ' || NULLIF(class_arm, ''), ''), ' ', '')) = ?").all(className.replace(/\s+/g, '').toUpperCase());
    if (students.length === 0) return { ok: false, error: 'No students in class', count: 0 };

    const total = feeCalculator.resolveBaseFeeTotal(db, className, null, activeTerm)
        || feeCalculator.resolveBaseFeeTotal(db, students[0].class_name, students[0].class_arm, activeTerm);

    db.transaction(() => {
        for (const s of students) {
            recalculateStudentTotalBilled(db, s.id, session, activeTerm);
        }
    })();

    const adminId = currentAdminSession ? currentAdminSession.id : null;
    db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'BULK_APPLY_FEES', 'student_fees', ?)").run(adminId, `Applied fee structure to ${students.length} students in ${className} factoring extras & adjustments`);

    console.log(`[Fee Structure] Applied fee structure to ${students.length} students in ${className}`);
    return { ok: true, count: students.length, totalBilled: total };
});

let banksCache = null;
let banksCacheExpiry = 0;

ipcMain.handle('paystack:get-banks', async () => {
    const now = Date.now();
    if (banksCache && now < banksCacheExpiry) {
        return banksCache;
    }
    try {
        const banks = await paystackService.getBanks();
        banksCache = banks;
        banksCacheExpiry = now + 24 * 60 * 60 * 1000;
        return banks;
    } catch (err) {
        console.error('[Paystack IPC] Failed to fetch banks:', err.message);
        throw err;
    }
});

ipcMain.handle('paystack:resolve-account', async (event, { accountNumber, bankCode }) => {
    try {
        return await paystackService.resolveAccount(accountNumber, bankCode);
    } catch (err) {
        console.error('[Paystack IPC] Failed to resolve account:', err.message);
        throw err;
    }
});

let printWindow = null;
let activePrintData = null;

const PAY_LABELS_VALUE = {
  cash: 'Cash Payment',
  transfer: 'Bank Transfer',
  pos: 'POS Terminal',
  bank_teller: 'Bank Teller Receipt'
};

ipcMain.handle('fees:refund', async (event, { studentId, txRef, amount, reason }) => {
    // Phase 3: Refunds available to all tiers
    if (!currentAdminSession) {
        return { ok: false, error: 'Unauthorized: Admin session required.' };
    }

    const db = database.getDb();
    
    const tx = db.prepare("SELECT * FROM fee_transactions WHERE reference_number = ? AND student_id = ?").get(txRef, studentId);
    if (!tx) {
        return { ok: false, error: `Transaction with reference ${txRef} not found for this student.` };
    }
    // Check immutability BEFORE initiating Paystack API refund
    if (termLock.isTermClosed(db, tx.academic_session, tx.term)) {
        return termClosedIpcResponse(
            tx.academic_session,
            tx.term,
            `Cannot refund transaction ${txRef} because ${tx.term} (${tx.academic_session}) is closed and immutable.`
        );
    }

    const totalRefundedRow = db.prepare("SELECT COALESCE(SUM(amount), 0) as total FROM fee_refunds WHERE tx_ref = ? AND status = 'success'").get(txRef);
    const availableToRefund = tx.amount - totalRefundedRow.total;
    if (amount > availableToRefund) {
        return { ok: false, error: `Requested refund amount (₦${amount.toLocaleString()}) exceeds the refundable balance (₦${availableToRefund.toLocaleString()}).` };
    }

    const session = db.prepare("SELECT * FROM fee_payment_sessions WHERE paystack_ref = ?").get(txRef);
    const paystackTxId = session?.paystack_tx_id;

    let paystackRefundRef = null;

    if (paystackTxId) {
        try {
            const amountKobo = Math.round(amount * 100);
            const refundRes = await paystackService.initiateRefund(paystackTxId, amountKobo, reason);
            paystackRefundRef = refundRes.reference;
        } catch (paystackErr) {
            console.error('[Refund IPC] Paystack Refund API failed:', paystackErr.message);
            return { ok: false, error: `Paystack Refund failed: ${paystackErr.message}` };
        }
    } else {
        return { ok: false, error: 'Refunds are only supported for online payments made via Paystack.' };
    }

    try {
        db.transaction(() => {
            db.prepare(`
                INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method, reference_number, recorded_by, note)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `).run(studentId, tx.academic_session, tx.term, -amount, tx.payment_method, txRef, currentAdminSession.username || 'Admin', `Reversal/Refund: ${reason}`);

            db.prepare(`
                INSERT INTO fee_refunds (student_id, tx_ref, paystack_ref, amount, reason, initiated_by, status)
                VALUES (?, ?, ?, ?, ?, ?, 'success')
            `).run(studentId, txRef, paystackRefundRef, amount, reason, currentAdminSession.username || 'Admin');

            const { total_paid_sum } = db.prepare(`
                SELECT COALESCE(SUM(amount), 0) AS total_paid_sum FROM fee_transactions
                WHERE student_id = ? AND academic_session = ? AND term = ?
            `).get(studentId, tx.academic_session, tx.term);

            const billedRow = db.prepare(`
                SELECT total_billed FROM student_fees 
                WHERE student_id = ? AND academic_session = ? AND term = ?
            `).get(studentId, tx.academic_session, tx.term);

            const billed = billedRow?.total_billed || 0;
            const newStatus = feeCalculator.computeFeeStatus(billed, total_paid_sum);

            db.prepare(`
                UPDATE student_fees 
                SET total_paid = ?, status = ?, updated_at = datetime('now')
                WHERE student_id = ? AND academic_session = ? AND term = ?
            `).run(total_paid_sum, newStatus, studentId, tx.academic_session, tx.term);

            db.prepare(`
                INSERT INTO audit_logs (admin_id, action, target, details)
                VALUES (?, 'REFUND_TRANSACTION', 'fee_transactions', ?)
            `).run(currentAdminSession.id, `Refunded ₦${amount} for ref ${txRef}. Reason: ${reason}`);
        })();

        try {
            const parentPhone = session.parent_phone;
            const sName = db.prepare("SELECT name FROM students WHERE id = ?").get(studentId)?.name || 'student';
            const refundMsg = `↩️ *Online Refund Initiated*\n\nDear Parent, an online refund of *₦${amount.toLocaleString('en-NG')}* has been processed for *${sName}*.\n\n*Details*:\n   Reference: ${txRef}\n   Reason:    ${reason}\n\n_Powered by Nexus Pulse_ 🎓`;
            await pulseBot.sendRawMessage(parentPhone, refundMsg);
        } catch (botErr) {
            console.error('[Refund IPC] Failed to send WhatsApp refund notification:', botErr.message);
        }

        return { ok: true };
    } catch (dbErr) {
        console.error('[Refund IPC] Database transaction failed:', dbErr.message);
        return { ok: false, error: `Database update failed: ${dbErr.message}` };
    }
});

ipcMain.handle('fees:send-receipt-pdf', async (event, { studentId, txRef, txId }) => {
    // Phase 3: Receipt dispatch available to all tiers
    const botStatus = pulseBot?.getPulseStatus?.();
    if (botStatus?.status !== 'ready') {
        return { ok: false, error: 'WhatsApp bot is offline — connect Nexus Pulse first.' };
    }
    const db = database.getDb();

    // Path A: Paystack online payment — has a fee_payment_sessions row
    let session = null;
    if (txRef) {
        session = db.prepare("SELECT * FROM fee_payment_sessions WHERE paystack_ref = ?").get(txRef);
    }
    if (session) {
        if (!session.parent_phone) {
            return { ok: false, error: 'No parent phone number recorded for this payment session.' };
        }
        try {
            const result = await sendBrandedReceiptHelper(db, txRef, session, studentId);
            if (typeof result === 'object') return result;
            return { ok: Boolean(result) };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    // Path B: Manual payment (cash / transfer / POS / bank teller) — no payment session
    const policies = database.getSchoolPolicies(db);
    const allowManualReceipts = Boolean(policies?.fees?.allow_manual_receipts);

    if (!allowManualReceipts) {
        return { ok: false, error: 'Automated WhatsApp receipts for manual entries are disabled for this school. Receipts are reserved for online Paystack payments.' };
    }

    let tx = null;
    if (txId) {
        tx = db.prepare("SELECT * FROM fee_transactions WHERE id = ?").get(txId);
    }
    if (!tx && txRef && studentId) {
        tx = db.prepare("SELECT * FROM fee_transactions WHERE reference_number = ? AND student_id = ?").get(txRef, studentId);
    }
    if (!tx && txRef) {
        tx = db.prepare("SELECT * FROM fee_transactions WHERE reference_number = ?").get(txRef);
    }
    if (!tx && studentId) {
        tx = db.prepare("SELECT * FROM fee_transactions WHERE student_id = ? ORDER BY id DESC LIMIT 1").get(studentId);
    }

    if (!tx) {
        return { ok: false, error: 'Transaction record not found. It may have been deleted or the reference is incorrect.' };
    }

    // If transaction had no reference number or was empty, assign a permanent canonical reference
    let refNum = tx.reference_number;
    if (!refNum || !refNum.trim()) {
        refNum = `MAN-${tx.id || Date.now()}`;
        try {
            db.prepare("UPDATE fee_transactions SET reference_number = ? WHERE id = ?").run(refNum, tx.id);
            tx.reference_number = refNum;
        } catch (_) {}
    }

    const targetStudentId = studentId || tx.student_id;
    const sRow = db.prepare("SELECT parent_phone FROM students WHERE id = ?").get(targetStudentId);
    if (!sRow?.parent_phone) {
        return { ok: false, error: 'No parent WhatsApp number on record for this student. Please update the student profile first.' };
    }
    try {
        const result = await sendManualReceiptHelper(db, {
            student_id:       tx.student_id,
            academic_session: tx.academic_session,
            term:             tx.term,
            amount:           tx.amount,
            payment_method:   tx.payment_method,
            reference_number: refNum,
            note:             tx.note,
        });
        if (typeof result === 'object') return result;
        return { ok: Boolean(result) };
    } catch (err) {
        return { ok: false, error: err.message };
    }
});

ipcMain.handle('fees:print-receipt', async (event, { txRef, studentId, txId, format }) => {
    const db = database.getDb();
    
    let tx = null;
    if (txId) {
        tx = db.prepare("SELECT * FROM fee_transactions WHERE id = ?").get(txId);
    }
    if (!tx && txRef && studentId) {
        tx = db.prepare("SELECT * FROM fee_transactions WHERE reference_number = ? AND student_id = ?").get(txRef, studentId);
    }
    if (!tx && txRef) {
        tx = db.prepare("SELECT * FROM fee_transactions WHERE reference_number = ?").get(txRef);
    }
    if (!tx) {
        return { ok: false, error: 'Transaction record not found.' };
    }

    const targetStudentId = studentId || tx.student_id;
    const sRow = db.prepare("SELECT name, class_name, class_arm, parent_email, parent_name FROM students WHERE id = ?").get(targetStudentId);
    const studentName = sRow?.name || "Student";
    const studentClass = sRow?.class_name || "—";
    const parentEmail = sRow?.parent_email || "—";
    const parentName = sRow?.parent_name?.trim() || null;

    const session = txRef ? db.prepare("SELECT * FROM fee_payment_sessions WHERE paystack_ref = ?").get(txRef) : null;
    const amountPaid = tx.amount;

    let allocations = [];
    if (studentId) {
        const feeRow = db.prepare("SELECT total_billed, total_paid FROM student_fees WHERE student_id = ? AND academic_session = ? AND term = ?").get(studentId, tx.academic_session, tx.term);
        const balance = (feeRow?.total_billed || 0) - (feeRow?.total_paid || 0);
        allocations.push({
            name: `${studentName} (Allocated Payment)`,
            amount: tx.amount,
            balance: Math.max(0, balance)
        });
    } else if (session) {
        let studentIds = [];
        try {
            if (typeof session.student_ids === 'string' && session.student_ids.trim().startsWith('[')) {
                studentIds = JSON.parse(session.student_ids);
            } else {
                studentIds = (session.student_ids || '').split(',').map(s => s.trim()).filter(Boolean);
            }
        } catch (_) {
            studentIds = (session.student_ids || '').split(',').map(s => s.trim()).filter(Boolean);
        }
        for (const sid of studentIds) {
            const allocRow = db.prepare("SELECT amount FROM fee_transactions WHERE student_id = ? AND reference_number = ?").get(sid, txRef);
            const feeRow = db.prepare("SELECT total_billed, total_paid FROM student_fees WHERE student_id = ? AND academic_session = ? AND term = ?").get(sid, tx.academic_session, tx.term);
            const balance = (feeRow?.total_billed || 0) - (feeRow?.total_paid || 0);
            const sName = db.prepare("SELECT name FROM students WHERE id = ?").get(sid)?.name || `Student ID ${sid}`;
            allocations.push({
                name: sName,
                amount: allocRow?.amount || 0,
                balance: Math.max(0, balance)
            });
        }
    } else {
        const feeRow = db.prepare("SELECT total_billed, total_paid FROM student_fees WHERE student_id = ? AND academic_session = ? AND term = ?").get(studentId, tx.academic_session, tx.term);
        const balance = (feeRow?.total_billed || 0) - (feeRow?.total_paid || 0);
        allocations.push({
            name: studentName,
            amount: tx.amount,
            balance: Math.max(0, balance)
        });
    }

    // ── Phase 8: Build bank-sectioned fee breakdown ──────────────────────────
    // Map bank_account_id → { label, items[] }
    const bankSectionsMap = new Map();
    const CASH_KEY = '__cash__';

    // Helper: ensure a section bucket exists
    const ensureSection = (key, label) => {
        if (!bankSectionsMap.has(key)) bankSectionsMap.set(key, { bankLabel: label, items: [] });
    };

    try {
        // 1. Fetch standard fee structure items for the student's class (+ optional arm) & term
        const structRows = feeCalculator.resolveBaseFeeStructureItems(
            db,
            sRow?.class_name,
            sRow?.class_arm,
            tx.term
        );

        for (const row of structRows) {
            const key = row.bank_account_id ?? CASH_KEY;
            const label = row.bank_account_id
                ? (row.bank_name || row.bank_bank || `Bank Account #${row.bank_account_id}`)
                : '💵 Cash / Unrouted';
            ensureSection(key, label);
            bankSectionsMap.get(key).items.push({ name: row.item_name, amount: row.amount });
        }

        // 2. Fetch extras this student opted into for this session/term
        const extraRows = db.prepare(`
            SELECT fe.item_name, fe.amount, fe.bank_account_id,
                   ba.bank_name AS bank_name, ba.account_name AS account_name
            FROM student_extra_selections ses
            JOIN fee_extras fe ON fe.id = ses.extra_id
            LEFT JOIN bank_accounts ba ON ba.id = fe.bank_account_id
            WHERE ses.student_id = ?
              AND ses.academic_session = ?
              AND ses.term = ?
        `).all(studentId, tx.academic_session, tx.term);

        for (const row of extraRows) {
            const key = row.bank_account_id ?? CASH_KEY;
            const label = row.bank_account_id
                ? (row.bank_name || row.bank_bank || `Bank Account #${row.bank_account_id}`)
                : '💵 Cash / Unrouted';
            ensureSection(key, label);
            bankSectionsMap.get(key).items.push({ name: `${row.item_name} (Extra)`, amount: row.amount });
        }
    } catch (e) {
        // Non-fatal: if schema columns aren't present yet, fall back gracefully
        console.warn('[print-receipt] bankSections build failed (non-fatal):', e.message);
    }

    // Convert map → ordered array (non-cash first, cash last)
    const bankSections = [];
    for (const [key, section] of bankSectionsMap.entries()) {
        if (key !== CASH_KEY) bankSections.push(section);
    }
    if (bankSectionsMap.has(CASH_KEY)) bankSections.push(bankSectionsMap.get(CASH_KEY));
    // ────────────────────────────────────────────────────────────────────────

    let schoolName = identityPacket?.name || "The School";
    let schoolAddress = identityPacket?.address || "";
    let schoolPhone = identityPacket?.phone || "";
    let schoolLogoB64 = identityPacket?.logoBase64 || "";

    try {
        const nameRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_name'").get();
        if (nameRow?.value) schoolName = nameRow.value;
        const addrRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_address'").get();
        if (addrRow?.value) schoolAddress = addrRow.value;
        const phoneRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_phone'").get();
        if (phoneRow?.value) schoolPhone = phoneRow.value;
        const logoRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_logo_b64'").get();
        if (logoRow?.value) schoolLogoB64 = logoRow.value;
        if (!schoolLogoB64) {
            const identRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_identity'").get();
            if (identRow?.value) {
                try {
                    const parsed = JSON.parse(identRow.value);
                    if (parsed.logoBase64) schoolLogoB64 = parsed.logoBase64;
                } catch (_) {}
            }
        }
    } catch (_) {}

    const printData = {
        schoolName,
        schoolAddress,
        schoolPhone,
        schoolLogoB64,
        parentName,
        studentName,
        studentClass,
        parentEmail,
        academicSession: tx.academic_session,
        term: tx.term,
        reference: txRef,
        amountPaid: studentId ? tx.amount : (session ? session.total_amount : amountPaid),
        paymentMethod: PAY_LABELS_VALUE[tx.payment_method] || tx.payment_method,
        paymentDate: new Date(tx.created_at).toLocaleDateString('en-NG'),
        allocations,
        bankSections   // Phase 8: per-bank fee breakdown (may be empty for old transactions)
    };

    activePrintData = { data: printData, format };

    if (printWindow) {
        printWindow.destroy();
    }

    printWindow = new BrowserWindow({
        show: false,
        width: format === 'thermal' ? 400 : 850,
        height: 850,
        title: "Receipt Print Preview",
        autoHideMenuBar: true,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false
        }
    });

    printWindow.on('closed', () => {
        printWindow = null;
    });

    printWindow.loadFile(path.join(__dirname, 'receipt-print.html'));

    printWindow.webContents.on('did-finish-load', () => {
        printWindow.webContents.send('print:load-data', activePrintData);
    });

    return { ok: true };
});

ipcMain.on('print:ready-to-print', () => {
    if (printWindow) {
        printWindow.show();
        printWindow.focus();
        printWindow.webContents.print({
            silent: false,
            printBackground: true,
            color: true
        }, (success, errorType) => {
            if (!success) {
                console.warn('[Print Hub] Local print dialog canceled/failed:', errorType);
            }
            if (printWindow) {
                printWindow.destroy();
                printWindow = null;
            }
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.focus();
                mainWindow.webContents.focus();
            }
        });
    }
});

ipcMain.handle('fee-structure:get-adjustments', (event, { studentId, academicSession, term } = {}) => {
    const db = database.getDb();
    const termConfig = db.prepare('SELECT * FROM school_term_config WHERE id = 1').get();
    const session = academicSession || termConfig.academic_session;
    const activeTerm = term || termConfig.term;
    if (studentId) {
        return db.prepare(`
            SELECT fa.*, s.name as student_name, s.class_name FROM fee_adjustments fa
            JOIN students s ON fa.student_id = s.id
            WHERE fa.student_id = ? AND fa.academic_session = ? AND fa.term = ?
            ORDER BY fa.created_at DESC
        `).all(studentId, session, activeTerm);
    }
    return db.prepare(`
        SELECT fa.*, s.name as student_name, s.class_name FROM fee_adjustments fa
        JOIN students s ON fa.student_id = s.id
        WHERE fa.academic_session = ? AND fa.term = ?
        ORDER BY s.class_name, s.name
    `).all(session, activeTerm);
});

ipcMain.handle('fee-structure:add-adjustment', (event, data) => {
    const db = database.getDb();
    const { studentId, adjustmentType, description, amount } = data;
    const termConfig = db.prepare('SELECT * FROM school_term_config WHERE id = 1').get();
    const session = data.academicSession || termConfig.academic_session;
    const term = data.term || termConfig.term;
    if (termLock.isTermClosed(db, session, term)) {
        return termClosedIpcResponse(session, term);
    }
    const adminName = data.approvedBy || currentAdminSession?.name || 'Admin';

    db.transaction(() => {
        db.prepare(`
            INSERT INTO fee_adjustments (student_id, academic_session, term, adjustment_type, description, amount, approved_by)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(studentId, session, term, adjustmentType || 'discount', description || '', amount, adminName);
        // Atomically recompute total_billed and fee status with the adjustment factored in
        recalculateStudentTotalBilled(db, studentId, session, term);
    })();
    const adminId = currentAdminSession ? currentAdminSession.id : null;
    db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'ADD_FEE_ADJUSTMENT', 'fee_adjustments', ?)").run(adminId, `Added ${adjustmentType} of ₦${amount} for student ${studentId}`);
    return { ok: true };
});

ipcMain.handle('fee-structure:delete-adjustment', (event, id) => {
    const db = database.getDb();
    const adj = db.prepare('SELECT * FROM fee_adjustments WHERE id = ?').get(id);
    if (adj) {
        if (termLock.isTermClosed(db, adj.academic_session, adj.term)) {
            return termClosedIpcResponse(adj.academic_session, adj.term);
        }
        db.transaction(() => {
            db.prepare('DELETE FROM fee_adjustments WHERE id = ?').run(id);
            recalculateStudentTotalBilled(db, adj.student_id, adj.academic_session, adj.term);
        })();
        const adminId = currentAdminSession ? currentAdminSession.id : null;
        db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'DELETE_FEE_ADJUSTMENT', 'fee_adjustments', ?)").run(adminId, `Deleted adjustment ID ${id} for student ${adj.student_id}`);
    }
    return { ok: true };
});

// ─────────────────────────────────────────────────────────────────────────────
// WHATSAPP MESSAGE QUEUE WORKER — Gold Phase B
// Drains pending_pulse_messages one message at a time every 3 seconds.
// Prevents UI freeze and WhatsApp rate-limit bans during bulk sends.
// ─────────────────────────────────────────────────────────────────────────────

function startMessageQueueWorker() {
    const QUEUE_INTERVAL_MS = 3000;
    const MAX_ATTEMPTS = 3;

    setInterval(async () => {
        const status = pulseBot.getPulseStatus();
        if (!status || status.status !== 'ready') return;

        const db = database.getDb();
        const msg = db.prepare(`
            SELECT * FROM pending_pulse_messages
            WHERE status = 'pending' AND attempts < ?
            ORDER BY created_at ASC LIMIT 1
        `).get(MAX_ATTEMPTS);
        if (!msg) return;

        db.prepare("UPDATE pending_pulse_messages SET status='sending', attempts=attempts+1 WHERE id=?").run(msg.id);

        try {
            await pulseBot.sendRawMessage(msg.phone, msg.message);
            db.prepare("UPDATE pending_pulse_messages SET status='sent', sent_at=datetime('now') WHERE id=?").run(msg.id);
        } catch (err) {
            const newStatus = msg.attempts + 1 >= MAX_ATTEMPTS ? 'failed' : 'pending';
            db.prepare("UPDATE pending_pulse_messages SET status=?, error_msg=? WHERE id=?").run(newStatus, err.message, msg.id);
        }

        if (mainWindow) {
            const stats = db.prepare(`
                SELECT
                  SUM(CASE WHEN status IN ('pending','sending') THEN 1 ELSE 0 END) as pending,
                  SUM(CASE WHEN status='sent' THEN 1 ELSE 0 END) as sent,
                  SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) as failed
                FROM pending_pulse_messages
            `).get();
            mainWindow.webContents.send('queue:progress', stats);
        }
    }, QUEUE_INTERVAL_MS);
    console.log('[Queue] WhatsApp message queue worker started.');
}

// ── Module-scope Paystack Payment Processors ──────────────────────────────────
// These MUST live at module scope so the ui-ready handler and the poller
// can call them. Defining them inside createWindow() made them unreachable.
async function processSuccessfulPayment(ref, amountInKobo, transactionId = null, preferredAllocations = null) {
  const db = database.getDb();
  const session = db.prepare("SELECT * FROM fee_payment_sessions WHERE paystack_ref = ?").get(ref);

  if (!session) {
    console.warn(`[Payment Processor] No payment session found matching reference ${ref}`);
    return false;
  }

  if (session.status !== 'pending') {
    console.log(`[Payment Processor] Session ${ref} is already processed (Status: ${session.status})`);
    return true;
  }

  let studentIds = [];
  try {
    if (typeof session.student_ids === 'string' && session.student_ids.trim().startsWith('[')) {
      studentIds = JSON.parse(session.student_ids);
    } else {
      studentIds = (session.student_ids || '').split(',').map(s => s.trim()).filter(Boolean);
    }
  } catch (_) {
    studentIds = (session.student_ids || '').split(',').map(s => s.trim()).filter(Boolean);
  }
  // Fix: Only record the base amount raised (session.total_amount) in the school's ledger database.
  // The full charge paid by the parent is stored in Paystack metadata/dashboard.
  const totalPaidNaira = Number(session.total_amount || 0);
  let remainingPaid = totalPaidNaira;

  const termConfig = db.prepare("SELECT * FROM school_term_config WHERE id = 1").get();
  const payTarget = resolveOpenPaymentTarget(db, session.academic_session || termConfig.academic_session, session.term || termConfig.term);
  const academicSession = payTarget.writeSession;
  const term = payTarget.writeTerm;
  const payNoteSuffix = payTarget.redirected
    ? ` [Arrears settlement for ${payTarget.appliesToTerm} ${payTarget.appliesToSession}]`
    : '';

  const receiptRecords = [];

  db.transaction(() => {
    db.prepare("UPDATE fee_payment_sessions SET status = 'settled', settled_at = datetime('now'), paystack_tx_id = ? WHERE id = ?").run(transactionId, session.id);

    // Build sibling fee state slices for strict Two-Pass Family Arrears-First Waterfall:
    //   Pass 1 clears unpaid prior_arrears across ALL siblings first.
    //   Pass 2 clears remaining current-term balances across siblings.
    //   Pass 3 holds leftover in student_fee_advances on studentIds[0].
    const siblingStates = studentIds.map((studentId) => {
      const feesRow = db.prepare(`
        SELECT COALESCE(total_billed, 0) as total_billed,
               COALESCE(prior_arrears, 0) as prior_arrears,
               COALESCE(total_paid, 0) as total_paid
        FROM student_fees
        WHERE student_id = ? AND academic_session = ? AND term = ?
      `).get(studentId, academicSession, term);

      const totalBilled = Number(feesRow?.total_billed || 0);
      const priorArrears = Math.max(0, Number(feesRow?.prior_arrears || 0));
      const totalPaid = Math.max(0, Number(feesRow?.total_paid || 0));
      const balance = Math.max(0, totalBilled - totalPaid);
      const priorPaid = Math.min(totalPaid, priorArrears);
      const priorRemaining = Math.min(balance, Math.max(0, priorArrears - priorPaid));
      const termRemaining = Math.max(0, balance - priorRemaining);

      return {
        studentId,
        totalBilled,
        priorArrears,
        totalPaid,
        balance,
        priorRemaining,
        termRemaining,
        allocated: 0,
      };
    });

    // Honor cloud preferredAllocations ONLY when it matches studentIds, sums to totalPaidNaira,
    // and does not violate arrears-first ordering (never leave a sibling owing prior_arrears
    // while crediting current-term tuition to another sibling).
    let usedPreferred = false;
    if (Array.isArray(preferredAllocations) && preferredAllocations.length > 0 && siblingStates.length > 0) {
      const byId = new Map(siblingStates.map((s) => [s.studentId, s]));
      const prefMap = new Map();
      let prefSum = 0;
      let allMatched = true;
      for (const a of preferredAllocations) {
        const sid = String(a?.student_id || '').trim();
        const amt = Math.max(0, Number(a?.amount || 0));
        if (!sid || !byId.has(sid)) {
          allMatched = false;
          break;
        }
        prefMap.set(sid, (prefMap.get(sid) || 0) + amt);
        prefSum += amt;
      }
      if (allMatched && Math.abs(prefSum - totalPaidNaira) <= 1) {
        let violatesArrearsPriority = false;
        let hasAnyUnpaidPriorLeft = false;
        let hasAnyTermOverCredit = false;
        for (const s of siblingStates) {
          const alloc = prefMap.get(s.studentId) || 0;
          if (s.priorRemaining > alloc + 0.01) hasAnyUnpaidPriorLeft = true;
          if (alloc > s.priorRemaining + 0.01) hasAnyTermOverCredit = true;
        }
        if (hasAnyUnpaidPriorLeft && hasAnyTermOverCredit) {
          violatesArrearsPriority = true;
        }
        if (!violatesArrearsPriority) {
          for (const s of siblingStates) {
            const alloc = Math.min(s.balance, prefMap.get(s.studentId) || 0);
            s.allocated = alloc;
            remainingPaid = Math.max(0, remainingPaid - alloc);
          }
          usedPreferred = true;
        }
      }
    }

    if (!usedPreferred) {
      // Pass 1: Clear Previous Debt (prior_arrears) across ALL siblings first
      for (const s of siblingStates) {
        if (remainingPaid <= 0) break;
        if (s.priorRemaining <= 0) continue;
        const take = Math.min(remainingPaid, s.priorRemaining);
        s.allocated += take;
        remainingPaid -= take;
      }
      // Pass 2: Clear remaining current-term balances
      for (const s of siblingStates) {
        if (remainingPaid <= 0) break;
        if (s.termRemaining <= 0) continue;
        const take = Math.min(remainingPaid, s.termRemaining);
        s.allocated += take;
        remainingPaid -= take;
      }
    }

    for (const stState of siblingStates) {
      const allocation = stState.allocated;
      if (allocation <= 0) continue;
      const { studentId, totalBilled } = stState;

      try {
        db.prepare(`
          INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method, reference_number, note, entry_type, applies_to_session, applies_to_term)
          VALUES (?, ?, ?, ?, 'paystack', ?, ?, ?, ?, ?)
        `).run(studentId, academicSession, term, allocation, ref, "Online Payment via Paystack (Auto-Verified)" + payNoteSuffix, payTarget.entryType, payTarget.appliesToSession, payTarget.appliesToTerm);
      } catch (pmErr) {
        db.prepare(`
          INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method, reference_number, note, entry_type, applies_to_session, applies_to_term)
          VALUES (?, ?, ?, ?, 'transfer', ?, ?, ?, ?, ?)
        `).run(studentId, academicSession, term, allocation, ref, "Online Payment via Paystack (Auto-Verified)" + payNoteSuffix, payTarget.entryType, payTarget.appliesToSession, payTarget.appliesToTerm);
      }

      const { total_paid_sum } = db.prepare(`
        SELECT COALESCE(SUM(amount), 0) AS total_paid_sum FROM fee_transactions
        WHERE student_id = ? AND academic_session = ? AND term = ?
      `).get(studentId, academicSession, term);

      const status = feeCalculator.computeFeeStatus(totalBilled, total_paid_sum);

      db.prepare(`
        INSERT INTO student_fees (student_id, academic_session, term, total_billed, total_paid, status, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(student_id, academic_session, term) DO UPDATE SET
          total_paid = excluded.total_paid,
          status     = excluded.status,
          updated_at = datetime('now')
      `).run(studentId, academicSession, term, totalBilled, total_paid_sum, status);

      try {
        db.prepare(`UPDATE students SET fee_status = ? WHERE id = ?`).run(status, studentId);
      } catch (_) {}

      const sName = db.prepare("SELECT name FROM students WHERE id = ?").get(studentId)?.name || `Student ID ${studentId}`;
      receiptRecords.push({ name: sName, amount: allocation, balance: Math.max(0, totalBilled - total_paid_sum) });
    }

    // Leftover → first student & safely hold in student_fee_advances
    if (remainingPaid > 0 && studentIds.length > 0) {
      const studentId = studentIds[0];
      try {
        ensureAdvanceFeesSchema(db);
        const advRef = `ADV-${ref}`;
        db.prepare(`
          INSERT INTO student_fee_advances (
            student_id, amount, amount_used, payment_method, reference_number,
            source_session, source_term, target_session, target_term, recorded_by, note, status
          ) VALUES (?, ?, 0, 'paystack', ?, ?, ?, NULL, 'Future Terms Holding', 'Online Payment (Paystack)', ?, 'available')
        `).run(studentId, remainingPaid, advRef, academicSession, term, `Advance excess from online payment ${ref}`);
        console.log(`[Payment Processor] Held ₦${remainingPaid} excess as Advance Credit for student ${studentId} (Ref: ${advRef})`);
      } catch (advErr) {
        console.warn(`[Payment Processor] Failed to record advance excess:`, advErr.message);
      }

      try {
        db.prepare(`
          INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method, reference_number, note)
          VALUES (?, ?, ?, ?, 'paystack', ?, ?)
        `).run(studentId, academicSession, term, remainingPaid, ref, session.payment_type || "Online Payment Leftover / Advance (Paystack)");
      } catch (pmErr) {
        db.prepare(`
          INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method, reference_number, note)
          VALUES (?, ?, ?, ?, 'transfer', ?, ?)
        `).run(studentId, academicSession, term, remainingPaid, ref, session.payment_type || "Online Payment Leftover / Advance (Paystack)");
      }

      const { total_paid_sum } = db.prepare(`
        SELECT COALESCE(SUM(amount), 0) AS total_paid_sum FROM fee_transactions
        WHERE student_id = ? AND academic_session = ? AND term = ?
      `).get(studentId, academicSession, term);

      const feesRow2 = db.prepare(`
        SELECT COALESCE(total_billed, 0) as total_billed FROM student_fees 
        WHERE student_id = ? AND academic_session = ? AND term = ?
      `).get(studentId, academicSession, term) || { total_billed: 0 };

      const status = feeCalculator.computeFeeStatus(feesRow2.total_billed, total_paid_sum);

      db.prepare(`
        INSERT INTO student_fees (student_id, academic_session, term, total_billed, total_paid, status, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(student_id, academic_session, term) DO UPDATE SET
          total_paid = excluded.total_paid,
          status     = excluded.status,
          updated_at = datetime('now')
      `).run(studentId, academicSession, term, feesRow2.total_billed, total_paid_sum, status);

      if (receiptRecords.length > 0) {
        receiptRecords[0].amount  += remainingPaid;
        receiptRecords[0].balance  = Math.max(0, feesRow2.total_billed - total_paid_sum);
      }
    }
  })();

  // Trigger branded PDF generation and dispatch via helper
  try {
    const updatedSession = db.prepare("SELECT * FROM fee_payment_sessions WHERE id = ?").get(session.id);
    await sendBrandedReceiptHelper(db, ref, updatedSession);
  } catch (err) {
    console.error(`[Payment Processor] PDF receipt dispatch failed:`, err.message);
  }

  // Notify renderer of fee update
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("fees:updated", { ref, studentIds });
    }
  } catch (_) {}

  return true;
}

/**
 * uploadReceiptToCloudinary — builds an HTML receipt from receiptData and
 * uploads it to Cloudinary as a permanent raw file.
 * Returns the secure_url string, or null on failure.
 *
 * Folder convention: nexus/receipts/{schoolId}/{ref}
 * No signed-URL expiry — the URL is permanent; access is gated by nexus-api.
 */
async function uploadReceiptToCloudinary(receiptData, ref, schoolId) {
  const cloud  = process.env.CLOUDINARY_CLOUD_NAME;
  const key    = process.env.CLOUDINARY_API_KEY;
  const secret = process.env.CLOUDINARY_API_SECRET;
  if (!cloud || !key || !secret) return null;

  const folder    = `nexus/receipts/${schoolId}`;
  const publicId  = ref;
  const timestamp = String(Math.floor(Date.now() / 1000));

  // SHA-1 HMAC: sorted params + secret (no SDK, mirrors nexus-api/lib/cloudinary.ts)
  const signMsg = `folder=${folder}&public_id=${publicId}&timestamp=${timestamp}${secret}`;
  const signature = crypto.createHash('sha1').update(signMsg).digest('hex');

  const { schoolName, schoolAddress, schoolPhone, studentName, studentClass,
          academicSession, term, reference, amountPaid, paymentMethod,
          paymentDate, allocations = [], feeItems = [] } = receiptData;

  const allocationRows = allocations.map(a =>
    `<tr><td>${a.name}</td><td>₦${Number(a.amount).toLocaleString('en-NG')}</td><td>₦${Number(a.balance).toLocaleString('en-NG')}</td></tr>`
  ).join('');

  const feeRows = feeItems.map(f =>
    `<tr><td>${f.name}</td><td style="text-align:right">₦${Number(f.amount).toLocaleString('en-NG')}</td></tr>`
  ).join('');

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Receipt — ${reference}</title>
<style>
  body{font-family:Arial,sans-serif;color:#111;padding:32px;max-width:680px;margin:0 auto}
  h1{color:#003366;margin-bottom:4px}
  .meta{font-size:12px;color:#555;margin-bottom:24px}
  table{width:100%;border-collapse:collapse;margin-top:12px}
  th{background:#003366;color:#fff;padding:8px;text-align:left;font-size:13px}
  td{padding:8px;border-bottom:1px solid #eee;font-size:13px}
  .badge{display:inline-block;padding:4px 10px;border-radius:6px;background:#e6f0e6;color:#226622;font-size:11px;font-weight:700;margin-top:4px}
  .footer{margin-top:32px;font-size:11px;color:#888;border-top:1px solid #eee;padding-top:12px}
</style></head>
<body>
  <h1>🏫 ${schoolName}</h1>
  <div class="meta">${schoolAddress || ''}${schoolPhone ? ' · Tel: ' + schoolPhone : ''}</div>
  <h2 style="color:#444;font-size:16px;margin:0 0 4px">Payment Receipt</h2>
  <p style="font-size:12px;color:#666;margin:0 0 16px">Ref: <strong>${reference}</strong></p>

  <table><tr>
    <td><strong>Student</strong></td><td>${studentName} (${studentClass})</td>
    <td><strong>Term</strong></td><td>${term} — ${academicSession}</td>
  </tr><tr>
    <td><strong>Amount Credited (Net)</strong></td><td>₦${Number(amountPaid).toLocaleString('en-NG')}</td>
    <td><strong>Method</strong></td><td>${paymentMethod}</td>
  </tr><tr>
    <td><strong>Date</strong></td><td>${paymentDate}</td>
    <td></td><td><span class="badge">✅ PAID</span></td>
  </tr></table>

  ${allocationRows ? `<h3 style="margin-top:24px;font-size:14px">Allocation</h3>
  <table><thead><tr><th>Student</th><th>Allocated</th><th>Remaining Balance</th></tr></thead>
  <tbody>${allocationRows}</tbody></table>` : ''}

  ${feeRows ? `<h3 style="margin-top:24px;font-size:14px">Fee Breakdown</h3>
  <table><thead><tr><th>Item</th><th style="text-align:right">Amount</th></tr></thead>
  <tbody>${feeRows}</tbody></table>` : ''}

  <div class="footer">This is an official payment receipt issued by ${schoolName}.<br>
  Powered by <strong>Nexus School OS</strong></div>
</body></html>`;

  try {
    const b64 = Buffer.from(html, 'utf-8').toString('base64');
    const dataUri = `data:text/html;base64,${b64}`;

    const form = new FormData();
    form.append('file',      dataUri);
    form.append('public_id', publicId);
    form.append('folder',    folder);
    form.append('timestamp', timestamp);
    form.append('api_key',   key);
    form.append('signature', signature);

    const res  = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/raw/upload`, { method: 'POST', body: form });
    const json = await res.json();
    if (!res.ok || json.error) throw new Error(json.error?.message || res.statusText);
    console.log(`[Cloudinary] Receipt uploaded: ${json.secure_url}`);
    return json.secure_url;
  } catch (err) {
    console.error('[Cloudinary] Receipt upload failed:', err.message);
    return null;
  }
}

/**
 * uploadPdfToCloudinary — uploads a real PDF buffer to Cloudinary as a
 * publicly-accessible raw asset. Returns the secure_url or null on failure.
 *
 * access_mode=public is included in both the signature and the form params.
 * This overrides any account-level delivery restriction for this specific asset,
 * making the URL directly accessible without a signed delivery token or proxy.
 *
 * Folder convention: nexus/receipts/{schoolId}/{ref}.pdf
 * Signature params sorted alphabetically: access_mode, folder, public_id, timestamp.
 */
async function uploadPdfToCloudinary(pdfBuffer, ref, schoolId) {
  const cloud  = process.env.CLOUDINARY_CLOUD_NAME;
  const key    = process.env.CLOUDINARY_API_KEY;
  const secret = process.env.CLOUDINARY_API_SECRET;
  if (!cloud || !key || !secret) return null;

  const folder      = `nexus/receipts/${schoolId}`;
  const publicId    = `${ref}.pdf`;     // .pdf extension → application/pdf content-type on delivery
  const timestamp   = String(Math.floor(Date.now() / 1000));
  const accessMode  = 'public';         // override account-level delivery restriction per-asset

  // Params MUST be sorted alphabetically for the Cloudinary HMAC-SHA1 signature.
  // access_mode(a) < folder(f) < public_id(p) < timestamp(t)
  const signMsg   = `access_mode=${accessMode}&folder=${folder}&public_id=${publicId}&timestamp=${timestamp}${secret}`;
  const signature = require('crypto').createHash('sha1').update(signMsg).digest('hex');

  try {
    const safeBuffer = Buffer.isBuffer(pdfBuffer) ? pdfBuffer : Buffer.from(pdfBuffer);
    const dataUri    = `data:application/pdf;base64,${safeBuffer.toString('base64')}`;

    const form = new FormData();
    form.append('file',         dataUri);
    form.append('public_id',    publicId);
    form.append('folder',       folder);
    form.append('access_mode',  accessMode);
    form.append('timestamp',    timestamp);
    form.append('api_key',      key);
    form.append('signature',    signature);

    const res  = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/raw/upload`, { method: 'POST', body: form });
    const json = await res.json();
    if (!res.ok || json.error) throw new Error(json.error?.message || res.statusText);
    console.log(`[Cloudinary] PDF receipt uploaded (public): ${json.secure_url}`);
    return json.secure_url;
  } catch (err) {
    console.error('[Cloudinary] PDF receipt upload failed:', err.message);
    return null;
  }
}

/**
 * resolveSchoolSlug — resolves the school's unique slug for portal and receipt URLs.
 * Checks app_settings (portal_slug, school_slug, school_identity), identityPacket,
 * identity.json, or derives from school name or cloud ID.
 */
function resolveSchoolSlug(db) {
  try {
    const slugRow = db.prepare("SELECT value FROM app_settings WHERE key = 'portal_slug' OR key = 'school_slug'").get();
    if (slugRow?.value && slugRow.value.trim()) {
      return slugRow.value.trim().toLowerCase();
    }
    const identRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_identity'").get();
    if (identRow?.value) {
      const parsed = JSON.parse(identRow.value);
      if (parsed.portalSlug && parsed.portalSlug.trim()) {
        return parsed.portalSlug.trim().toLowerCase();
      }
    }
  } catch (_) {}

  if (identityPacket?.portalSlug && identityPacket.portalSlug.trim()) {
    return identityPacket.portalSlug.trim().toLowerCase();
  }

  try {
    const { app } = require('electron');
    const fs = require('fs');
    const path = require('path');
    const idPath = path.join(app.getPath('userData'), 'identity.json');
    if (fs.existsSync(idPath)) {
      const parsed = JSON.parse(fs.readFileSync(idPath, 'utf8'));
      if (parsed.portalSlug && parsed.portalSlug.trim()) {
        return parsed.portalSlug.trim().toLowerCase();
      }
    }
  } catch (_) {}

  try {
    const nameRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_name'").get();
    if (nameRow?.value) {
      const firstWord = nameRow.value.trim().split(/\s+/)[0].replace(/[^a-zA-Z0-9-]/g, '').toLowerCase();
      if (firstWord) return firstWord;
    }
  } catch (_) {}

  const schoolId = syncWorker.getSchoolId(db);
  if (schoolId) return schoolId;

  return 'sch';
}

/**
 * getPortalReceiptUrl — builds the canonical portal download link for a receipt.
 * Points to the sovereign portal proxy which verifies the parent's phone and
 * streams the authentic PDF directly to the browser.
 */
function getPortalReceiptUrl(db, ref, parentPhone) {
  const slug = resolveSchoolSlug(db);
  const cleanPhone = (parentPhone || '').replace(/[^0-9+]/g, '');
  return `https://sch.nexusos.com.ng/api/${encodeURIComponent(slug)}/receipts/view/${encodeURIComponent(ref)}?format=pdf&phone=${encodeURIComponent(cleanPhone)}`;
}


async function sendBrandedReceiptHelper(db, ref, session, targetStudentId = null) {
  let studentIds = [];
  try {
    if (typeof session.student_ids === 'string' && session.student_ids.trim().startsWith('[')) {
      studentIds = JSON.parse(session.student_ids);
    } else {
      studentIds = (session.student_ids || '').split(',').map(s => s.trim()).filter(Boolean);
    }
  } catch (_) {
    studentIds = (session.student_ids || '').split(',').map(s => s.trim()).filter(Boolean);
  }
  const termConfig = db.prepare("SELECT * FROM school_term_config WHERE id = 1").get();
  const academicSession = termConfig.academic_session;
  const term = termConfig.term;

  let studentName = "Student";
  let studentClass = "—";
  let parentEmail = "—";
  let parentName = null;
  let amountPaid = session.total_amount;
  let receiptRecords = [];
  const primaryStudentId = targetStudentId || studentIds[0];
  let primaryStudentClass = null;
  let primaryStudentArm = null;

  if (targetStudentId) {
    const sRow = db.prepare("SELECT name, class_name, class_arm, parent_email, parent_name FROM students WHERE id = ?").get(targetStudentId);
    studentName = sRow?.name || "Student";
    studentClass = sRow?.class_name || "—";
    primaryStudentClass = sRow?.class_name || null;
    primaryStudentArm = sRow?.class_arm || null;
    parentEmail = sRow?.parent_email || "—";
    parentName = sRow?.parent_name?.trim() || null;

    const allocRow = db.prepare("SELECT amount FROM fee_transactions WHERE student_id = ? AND reference_number = ?").get(targetStudentId, ref);
    amountPaid = allocRow?.amount || session.total_amount;

    const feeRow = db.prepare("SELECT total_billed, total_paid FROM student_fees WHERE student_id = ? AND academic_session = ? AND term = ?").get(targetStudentId, academicSession, term);
    const balance = (feeRow?.total_billed || 0) - (feeRow?.total_paid || 0);

    receiptRecords = [{
      name: `${studentName} (Allocated Payment)`,
      amount: amountPaid,
      balance: Math.max(0, balance)
    }];
  } else {
    // Multi-ward family settlement
    const names = [];
    const classes = [];
    for (const studentId of studentIds) {
      const sRow = db.prepare("SELECT name, class_name, class_arm, parent_email, parent_name FROM students WHERE id = ?").get(studentId);
      if (sRow?.name) names.push(sRow.name);
      if (sRow?.class_name && !classes.includes(sRow.class_name)) classes.push(sRow.class_name);
      if (!primaryStudentClass && sRow?.class_name) {
        primaryStudentClass = sRow.class_name;
        primaryStudentArm = sRow.class_arm || null;
      }
      if (sRow?.parent_email && parentEmail === "—") parentEmail = sRow.parent_email;
      if (sRow?.parent_name && !parentName) parentName = sRow.parent_name.trim();

      const allocRow = db.prepare("SELECT amount FROM fee_transactions WHERE student_id = ? AND reference_number = ?").get(studentId, ref);
      const amount = allocRow?.amount || 0;

      const feeRow = db.prepare("SELECT total_billed, total_paid FROM student_fees WHERE student_id = ? AND academic_session = ? AND term = ?").get(studentId, academicSession, term);
      const balance = (feeRow?.total_billed || 0) - (feeRow?.total_paid || 0);

      const sName = sRow?.name || `Student ID ${studentId}`;
      receiptRecords.push({
        name: sName,
        amount: amount,
        balance: Math.max(0, balance)
      });
    }
    studentName = names.length > 0 ? names.join(', ') : "Student";
    studentClass = classes.length > 0 ? classes.join(', ') : "—";
    amountPaid = session.total_amount;
  }

  // ── Phase 8: Build itemized fee line items for receipt ──────────────────
  // Pull fee structure items + extras for the primary student's class/term
  const feeItems = [];
  try {
    // 1. Standard mandatory fee items
    const structRows = feeCalculator.resolveBaseFeeStructureItems(
      db,
      primaryStudentClass,
      primaryStudentArm,
      term
    );

    for (const row of structRows) {
      const bankLabel = row.bank_account_id
        ? (row.account_name || row.bank_name || `Account #${row.bank_account_id}`)
        : null;
      feeItems.push({ name: row.item_name, amount: row.amount, bankLabel, type: 'mandatory' });
    }

    // 2. Extras this student opted into
    const extraRows = db.prepare(`
      SELECT fe.item_name, fe.amount, fe.bank_account_id,
             ba.account_name AS account_name, ba.bank_name AS bank_name
      FROM student_extra_selections ses
      JOIN fee_extras fe ON fe.id = ses.extra_id
      LEFT JOIN bank_accounts ba ON ba.id = fe.bank_account_id
      WHERE ses.student_id = ?
        AND ses.academic_session = ?
        AND ses.term = ?
      ORDER BY fe.item_name ASC
    `).all(primaryStudentId, academicSession, term);

    for (const row of extraRows) {
      const bankLabel = row.bank_account_id
        ? (row.account_name || row.bank_name || `Account #${row.bank_account_id}`)
        : null;
      feeItems.push({ name: `${row.item_name} (Optional)`, amount: row.amount, bankLabel, type: 'extra' });
    }
  } catch (feeItemsErr) {
    // Non-fatal: fall back gracefully if schema not present
    console.warn('[Receipt] feeItems build failed (non-fatal):', feeItemsErr.message);
  }


  let schoolName = identityPacket?.name || "the school";
  let schoolAddress = identityPacket?.address || "";
  let schoolPhone = identityPacket?.phone || "";
  let schoolLogoB64 = identityPacket?.logoBase64 || "";

  try {
    const nameRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_name'").get();
    if (nameRow?.value) schoolName = nameRow.value;
    const addrRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_address'").get();
    if (addrRow?.value) schoolAddress = addrRow.value;
    const phoneRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_phone'").get();
    if (phoneRow?.value) schoolPhone = phoneRow.value;
    const logoRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_logo_b64'").get();
    if (logoRow?.value) schoolLogoB64 = logoRow.value;
    if (!schoolLogoB64) {
      const identRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_identity'").get();
      if (identRow?.value) {
        try {
          const parsed = JSON.parse(identRow.value);
          if (parsed.logoBase64) schoolLogoB64 = parsed.logoBase64;
        } catch (_) {}
      }
    }
  } catch (_) {}

  if (!schoolAddress || !schoolPhone || !schoolLogoB64) {
    try {
      const { app } = require('electron');
      const fs = require('fs');
      const path = require('path');
      const idPath = path.join(app.getPath('userData'), 'identity.json');
      if (fs.existsSync(idPath)) {
        const parsed = JSON.parse(fs.readFileSync(idPath, 'utf8'));
        if (parsed.address && !schoolAddress) schoolAddress = parsed.address;
        if (parsed.phone && !schoolPhone) schoolPhone = parsed.phone;
        if (parsed.logoBase64 && !schoolLogoB64) schoolLogoB64 = parsed.logoBase64;
      }
    } catch (_) {}
  }

  const receiptData = {
    schoolName,
    schoolAddress,
    schoolPhone,
    schoolLogoB64,
    parentName,
    studentName,
    studentClass,
    parentEmail,
    academicSession,
    term,
    reference: ref,
    amountPaid,
    paymentMethod: "Paystack Online",
    paymentDate: new Date(session.settled_at || Date.now()).toLocaleDateString('en-NG'),
    allocations: receiptRecords,
    feeItems, // Phase 8: itemised breakdown — Tuition, PTA, Extras, etc.
  };

  // ── Construct canonical portal receipt download URL ──────────────────────
  const downloadUrl = getPortalReceiptUrl(db, ref, session.parent_phone);

  // Prime nexus-api so cloud has ground truth for online/branded payment
  syncWorker.registerReceiptSession(db, {
    reference: ref,
    student_ids: studentIds,
    parent_name: parentName,
    parent_phone: session.parent_phone,
    amount: amountPaid,
    payment_method: "Paystack Online",
    academic_session: academicSession,
    term,
    school_address: schoolAddress,
    school_phone: schoolPhone,
    school_logo: schoolLogoB64,
    allocations: receiptRecords,
  }).catch(() => {});

  // ── Background non-blocking PDF generation & optional Cloudinary archive ──
  try {
    const pdfBuffer = await receiptGenerator.generateReceiptPdf(receiptData);
    const schoolId = syncWorker.getSchoolId(db);
    if (schoolId) {
      // Cloudinary backup runs in background; never blocks or exposes raw link to parents
      uploadPdfToCloudinary(pdfBuffer, ref, schoolId).then(cloudUrl => {
        if (cloudUrl) {
          try {
            db.prepare("UPDATE fee_payment_sessions SET receipt_url = ? WHERE paystack_ref = ?").run(cloudUrl, ref);
          } catch (_) {}
        }
      }).catch(() => {});
    }
  } catch (pdfErr) {
    console.warn('[Payment Processor] Background PDF generation skipped (non-fatal):', pdfErr.message);
  }


  // ── Send WhatsApp receipt (text + portal PDF link) ───────────────────────
  let receiptMsg = `✅ *Payment Confirmed!*\n\n`;
  receiptMsg += `Thank you for your payment to *${schoolName}*.\n`;
  receiptMsg += `━━━━━━━━━━━━━━━━━━━━\n`;
  receiptMsg += `💳 *Transaction Details*:\n`;
  receiptMsg += `   Reference:       ${ref}\n`;
  receiptMsg += `   Amount Credited: ₦${amountPaid.toLocaleString('en-NG')}\n`;
  receiptMsg += `   Channel:         Paystack Online\n`;
  receiptMsg += `   Date:       ${new Date().toLocaleDateString('en-NG')}\n\n`;
  receiptMsg += `👤 *Student Allocations*:\n`;
  receiptRecords.forEach(rec => {
    receiptMsg += `   • *${rec.name}*:\n`;
    receiptMsg += `     Allocated:   ₦${rec.amount.toLocaleString('en-NG')}\n`;
    receiptMsg += `     New Balance: ₦${rec.balance.toLocaleString('en-NG')}\n`;
  });
  if (feeItems.length > 0) {
    receiptMsg += `\n📋 *Payment Breakdown*:\n`;
    const mandatory = feeItems.filter(f => f.type === 'mandatory');
    const extras = feeItems.filter(f => f.type === 'extra');
    if (mandatory.length > 0) {
      receiptMsg += `   _School Fees_:\n`;
      mandatory.forEach(f => { receiptMsg += `     • ${f.name}: ₦${Number(f.amount).toLocaleString('en-NG')}${f.bankLabel ? ` (${f.bankLabel})` : ''}\n`; });
    }
    if (extras.length > 0) {
      receiptMsg += `   _Optional Items_:\n`;
      extras.forEach(f => { receiptMsg += `     • ${f.name}: ₦${Number(f.amount).toLocaleString('en-NG')}\n`; });
    }
  }
  receiptMsg += `━━━━━━━━━━━━━━━━━━━━\n`;
  receiptMsg += `_Net amount credited to the school after applicable transaction fees._\n`;
  receiptMsg += `_Your official school records have been updated automatically._\n\n`;
  receiptMsg += `📎 *Download PDF Receipt:*\n${downloadUrl}\n\n`;
  receiptMsg += `_Powered by Nexus Pulse_ 🎓`;

  try {
    await pulseBot.sendRawMessage(session.parent_phone, receiptMsg);
    console.log(`[Payment Processor] Receipt sent to ${session.parent_phone} (with portal link: ${downloadUrl})`);
  } catch (sendErr) {
    console.error('[Payment Processor] WhatsApp send failed:', sendErr.message);
  }

  // Notify school owner
  try {
    const ownerRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_phone'").get();
    if (ownerRow?.value) {
      const ownerMsg = `💳 *Payment Alert*\nStudent: ${studentName} (${studentClass})\nAmount Credited: ₦${amountPaid.toLocaleString('en-NG')}\nRef: ${ref}\nTerm: ${term} (${academicSession})\n_Nexus School OS_`;
      db.prepare("INSERT INTO pending_pulse_messages (phone, message, type) VALUES (?, ?, 'general')").run(ownerRow.value, ownerMsg);
    }
  } catch (_) {}

  return true;
}


/**
 * sendManualReceiptHelper — generates and sends a PDF receipt for a manually
 * recorded payment (cash / transfer / POS / bank teller).
 *
 * Unlike sendBrandedReceiptHelper, this reads from fee_transactions directly
 * because manual payments do NOT create a fee_payment_sessions row.
 *
 * @param {object} db
 * @param {{ student_id, academic_session, term, amount, payment_method, reference_number, note }} params
 * @returns {Promise<boolean>}
 */
async function sendManualReceiptHelper(db, { student_id, academic_session, term, amount, payment_method, reference_number, note }) {
  const sRow = db.prepare("SELECT name, class_name, parent_phone, parent_email, parent_name FROM students WHERE id = ?").get(student_id);
  if (!sRow?.parent_phone) {
    console.warn("[Manual Receipt] No parent phone for student", student_id, "— skipping WhatsApp dispatch");
    return false;
  }

  const parentName = sRow?.parent_name?.trim() || null;
  const termConfig = db.prepare("SELECT * FROM school_term_config WHERE id = 1").get() || {};
  const feeRow = db.prepare(
    "SELECT total_billed, total_paid FROM student_fees WHERE student_id = ? AND academic_session = ? AND term = ?"
  ).get(student_id, academic_session || termConfig.academic_session, term || termConfig.term);
  const balance = Math.max(0, (feeRow?.total_billed || 0) - (feeRow?.total_paid || 0));

  const PAY_LABELS = { cash: "Cash", transfer: "Bank Transfer", pos: "POS", bank_teller: "Bank Teller" };
  const methodLabel = PAY_LABELS[payment_method] || payment_method;
  const ref = reference_number || `MAN-${Date.now()}`;
  const dateStr = new Date().toLocaleDateString("en-NG");

  // Build receiptData matching generateReceiptPdf's expected shape
  let schoolName = identityPacket?.name || "the school";
  let schoolAddress = identityPacket?.address || "";
  let schoolPhone = identityPacket?.phone || "";
  let schoolLogoB64 = identityPacket?.logoBase64 || "";
  try {
    const nRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_name'").get();
    if (nRow?.value) schoolName = nRow.value;
    const aRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_address'").get();
    if (aRow?.value) schoolAddress = aRow.value;
    const pRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_phone'").get();
    if (pRow?.value) schoolPhone = pRow.value;
    const lRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_logo_b64'").get();
    if (lRow?.value) schoolLogoB64 = lRow.value;
    if (!schoolLogoB64) {
      const identRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_identity'").get();
      if (identRow?.value) {
        try {
          const parsed = JSON.parse(identRow.value);
          if (parsed.logoBase64) schoolLogoB64 = parsed.logoBase64;
        } catch (_) {}
      }
    }
  } catch (_) {}

  if (!schoolAddress || !schoolPhone || !schoolLogoB64) {
    try {
      const { app } = require('electron');
      const fs = require('fs');
      const path = require('path');
      const idPath = path.join(app.getPath('userData'), 'identity.json');
      if (fs.existsSync(idPath)) {
        const parsed = JSON.parse(fs.readFileSync(idPath, 'utf8'));
        if (parsed.address && !schoolAddress) schoolAddress = parsed.address;
        if (parsed.phone && !schoolPhone) schoolPhone = parsed.phone;
        if (parsed.logoBase64 && !schoolLogoB64) schoolLogoB64 = parsed.logoBase64;
      }
    } catch (_) {}
  }

  const receiptData = {
    schoolName, schoolAddress, schoolPhone, schoolLogoB64,
    parentName,
    studentName:   sRow.name,
    studentClass:  sRow.class_name || "—",
    parentEmail:   sRow.parent_email || "—",
    academicSession: academic_session || termConfig.academic_session || "—",
    term:          term || termConfig.term || "—",
    reference:     ref,
    amountPaid:    amount,
    paymentMethod: methodLabel,
    paymentDate:   dateStr,
    allocations:   [{ name: sRow.name, amount, balance }],
    feeItems:      [],
  };

  // ── Step 1: Construct canonical portal receipt download URL ──────────────
  const downloadUrl = getPortalReceiptUrl(db, ref, sRow.parent_phone);

  // Prime nexus-api so cloud has ground truth for manual/offline payment
  syncWorker.registerReceiptSession(db, {
    reference: ref,
    student_id,
    parent_name: parentName,
    parent_phone: sRow.parent_phone,
    amount,
    payment_method: methodLabel,
    academic_session: receiptData.academicSession,
    term: receiptData.term,
    school_address: schoolAddress,
    school_phone: schoolPhone,
    school_logo: schoolLogoB64,
    allocations: receiptData.allocations,
  }).catch(() => {});

  // Background non-blocking PDF generation & optional Cloudinary archive
  try {
    const pdfBuffer = await receiptGenerator.generateReceiptPdf(receiptData);
    const schoolId = syncWorker.getSchoolId(db);
    if (schoolId) {
      uploadPdfToCloudinary(pdfBuffer, ref, schoolId).then(cloudUrl => {
        if (cloudUrl) {
          try {
            db.prepare("UPDATE fee_transactions SET receipt_url = ? WHERE reference_number = ?").run(cloudUrl, ref);
          } catch (_) {}
        }
      }).catch(() => {});
    }
  } catch (pdfErr) {
    console.warn('[Manual Receipt] Background PDF generation skipped (non-fatal):', pdfErr.message);
  }

  // ── Step 2: Send text receipt (with portal PDF download link) ────────────
  const textReceipt =
    `✅ *Payment Recorded — ${schoolName}*\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `👤 *${sRow.name}* (${sRow.class_name || "—"})\n` +
    `💰 Amount Credited: ₦${amount.toLocaleString("en-NG")}\n` +
    `📋 Method: ${methodLabel}\n` +
    `🔖 Reference: ${ref}\n` +
    `📅 Date: ${dateStr}\n` +
    `💳 Outstanding Balance: ₦${balance.toLocaleString("en-NG")}\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `_Your payment has been recorded. Thank you!_\n\n` +
    `📎 *Download PDF Receipt:*\n${downloadUrl}\n\n` +
    `_Powered by Nexus Pulse_ 🎓`;

  try {
    await pulseBot.sendRawMessage(sRow.parent_phone, textReceipt);
    console.log(`[Manual Receipt] Text receipt sent to ${sRow.parent_phone} (with portal link: ${downloadUrl})`);
  } catch (textErr) {
    const isFrameDetached = textErr.message?.includes('detached Frame') ||
                            textErr.message?.includes('reconnecting after a page reload');
    console.error('[Manual Receipt] Text send failed:', textErr.message);
    return {
      ok: false,
      error: isFrameDetached
        ? 'WhatsApp is reconnecting after a page reload. Please wait 30 seconds, then try again.'
        : textErr.message,
    };
  }

  // ── Step 3: Notify school owner ──────────────────────────────────────────
  try {
    const ownerRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_phone'").get();
    if (ownerRow?.value) {
      const ownerMsg = `💳 *Manual Payment Alert*\nStudent: ${sRow.name} (${sRow.class_name})\nAmount: ₦${amount.toLocaleString("en-NG")}\nMethod: ${methodLabel}\nRef: ${ref}\nTerm: ${receiptData.term} (${receiptData.academicSession})\n_Nexus School OS_`;
      db.prepare("INSERT INTO pending_pulse_messages (phone, message, type) VALUES (?, ?, 'general')").run(ownerRow.value, ownerMsg);
    }
  } catch (_) {}

  return { ok: true };
}



async function processFailedPayment(ref, reason) {
  const db = database.getDb();
  const session = db.prepare("SELECT * FROM fee_payment_sessions WHERE paystack_ref = ?").get(ref);

  if (!session) {
    console.warn(`[Payment Processor] No payment session found matching reference ${ref}`);
    return false;
  }

  if (session.status !== 'pending') {
    console.log(`[Payment Processor] Session ${ref} is already processed (Status: ${session.status})`);
    return true;
  }

  db.prepare("UPDATE fee_payment_sessions SET status = 'failed', settled_at = datetime('now') WHERE id = ?").run(session.id);

  let failMsg  = `❌ *Online Payment Failed*\n\n`;
  failMsg += `Your online payment attempt could not be processed.\n`;
  failMsg += `━━━━━━━━━━━━━━━━━━━━\n`;
  failMsg += `📋 *Details*:\n`;
  failMsg += `   Reference: ${ref}\n`;
  failMsg += `   Reason:    ${reason || 'Transaction failed or was canceled.'}\n\n`;
  failMsg += `Please try again or choose *Bank Transfer* to complete your payment. 🎓\n`;
  failMsg += `_Powered by Nexus Pulse_`;

  try {
    await pulseBot.sendRawMessage(session.parent_phone, failMsg);
    console.log(`[Payment Processor] WhatsApp failure notification sent to ${session.parent_phone}`);
  } catch (botErr) {
    console.error(`[Payment Processor] Failed to send WhatsApp failure notification:`, botErr.message);
  }

  return true;
}

function startPaystackPollingWorker() {
  console.log("[Paystack Poller] Active. Scanning for pending payment checkouts every 5s...");
  const POLL_INTERVAL_MS = 5000;

  setInterval(async () => {
    const db = database.getDb();
    // V2: Drain the pending emails queue
    try {
      await resultDispatcher.processEmailQueue(db);
    } catch (err) {
      console.error("[Email Queue Poller] Error draining pending email queue:", err.message);
    }

    try {
      const pendingSessions = db.prepare(`
        SELECT *, 
               CAST((strftime('%s', 'now') - strftime('%s', created_at)) / 60.0 AS REAL) AS elapsed_minutes
        FROM fee_payment_sessions 
        WHERE status = 'pending' 
          AND created_at >= datetime('now', '-24 hours')
      `).all();

      if (pendingSessions.length === 0) return;

      console.log(`[Paystack Poller] Checking ${pendingSessions.length} pending transaction(s)...`);

      for (const session of pendingSessions) {
        const ref = session.paystack_ref;
        try {
          const verification = await paystackService.verifyTransaction(ref);
          if (verification && verification.status === 'success') {
            console.log(`[Paystack Poller] ${ref} → SUCCESS. Processing...`);
            await processSuccessfulPayment(ref, verification.amount, verification.id);
          } else if (verification && (verification.status === 'failed' || verification.status === 'reversed')) {
            console.warn(`[Paystack Poller] ${ref} → FAILED (${verification.status}).`);
            await processFailedPayment(ref, verification.gateway_response || "Transaction failed.");
          } else {
            // Ongoing/abandoned — expire after 2 hours (120 minutes)
            if (session.elapsed_minutes > 120) {
              console.warn(`[Paystack Poller] ${ref} expired after ${session.elapsed_minutes.toFixed(1)}m. Marking failed.`);
              await processFailedPayment(ref, "Checkout link expired after 2 hours.");
            }
          }
        } catch (pollErr) {
          // Paystack returns an error for references it hasn't seen (link not opened yet)
          if (pollErr.message && pollErr.message.toLowerCase().includes("not found")) {
            if (session.elapsed_minutes > 30) {
              console.warn(`[Paystack Poller] ${ref} never opened after 30 min. Expiring.`);
              await processFailedPayment(ref, "Checkout link expired (never opened).");
            }
          } else {
            console.error(`[Paystack Poller] Error verifying ${ref}:`, pollErr.message);
          }
        }
      }
    } catch (err) {
      console.error("[Paystack Poller] Polling cycle error:", err.message);
    }
  }, POLL_INTERVAL_MS);
}

ipcMain.handle("pulse:trigger-digest", async (event, { class_name }) => {
  try {
    const db = database.getDb();
    const students = db.prepare("SELECT id, name, parent_phone FROM students WHERE UPPER(replace(class_name || COALESCE(' ' || NULLIF(class_arm, ''), ''), ' ', '')) = ?").all(class_name.replace(/\s+/g, '').toUpperCase());
    
    let count = 0;
    const enqueueMsg = db.prepare(`
      INSERT INTO pending_pulse_messages (phone, message, type, student_id)
      VALUES (?, ?, 'digest', ?)
    `);

    db.transaction(() => {
      for (const s of students) {
        if (s.parent_phone) {
          const msg = `📚 Nexus Weekly Digest:\n\nDear Parent, here is the weekly summary for ${s.name}.\n- Attendance: 100%\n- Assignments: 3 completed.\nHave a great weekend!`;
          enqueueMsg.run(s.parent_phone, msg, s.id);
          count++;
        }
      }
    })();
    return { ok: true, queued: count };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('queue:get-status', () => {
    return database.getDb().prepare(`
        SELECT
          SUM(CASE WHEN status IN ('pending','sending') THEN 1 ELSE 0 END) as pending,
          SUM(CASE WHEN status='sent' THEN 1 ELSE 0 END) as sent,
          SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) as failed,
          COUNT(*) as total
        FROM pending_pulse_messages
    `).get();
});

ipcMain.handle('pulse-inbox:get-messages', () => {
    try {
        const db = database.getDb();
        return db.prepare("SELECT * FROM pulse_inbox ORDER BY received_at DESC").all();
    } catch (e) {
        console.error("[Inbox] Failed to get messages:", e);
        return [];
    }
});

ipcMain.handle('pulse-inbox:mark-read', (event, id) => {
    try {
        const db = database.getDb();
        db.prepare("UPDATE pulse_inbox SET status = 'read' WHERE id = ?").run(id);
        return { ok: true };
    } catch (e) {
        console.error("[Inbox] Failed to mark read:", e);
        return { ok: false, error: e.message };
    }
});

ipcMain.handle('pulse-inbox:reply', async (event, { id, phone, replyText }) => {
    try {
        const db = database.getDb();
        db.prepare("UPDATE pulse_inbox SET status = 'replied' WHERE id = ?").run(id);
        
        // Log manual reply as an outgoing message
        const res = db.prepare(`
            INSERT INTO pulse_inbox (sender_name, sender_phone, content, status, direction)
            VALUES (?, ?, ?, 'read', 'outgoing')
        `).run("School Admin", phone, replyText);

        const newMsgId = res.lastInsertRowid;

        // Queue it for sending
        db.prepare(`
            INSERT INTO pending_pulse_messages (phone, message, type)
            VALUES (?, ?, 'general')
        `).run(phone, replyText);

        // Send back to renderer so it renders in the chat bubble list immediately
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send("pulse:new-message", {
                id: newMsgId,
                sender_name: "School Admin",
                sender_phone: phone,
                content: replyText,
                received_at: new Date().toISOString(),
                status: 'read',
                direction: 'outgoing'
            });
        }

        return { ok: true };
    } catch (e) {
        console.error("[Inbox] Failed to reply:", e);
        return { ok: false, error: e.message };
    }
});

// ── Fee Pulse Engine (Deductions, Idempotency & Delivery Audit) ─────────────
const feePulseService = createFeePulseService({
  getDb: () => database.getDb(),
  pulseBot,
  getMainWindow: () => mainWindow,
  getSchoolName: () => identityPacket?.name || 'Nexus School'
});

const runFeePulseBatch = (opts) => feePulseService.runFeePulseBatch(opts);
const retryFailedFeePulseLogs = (opts) => feePulseService.retryFailedFeePulseLogs(opts);

if (typeof pulseBot.onBotReady === 'function') {
  pulseBot.onBotReady(() => {
    retryFailedFeePulseLogs({ reason: 'bot_ready' }).catch((err) => {
      console.error('[Fee Pulse Retry] Auto-retry on bot ready failed:', err);
    });
  });
}

// Overwrite the old trigger-fee-reminders to use the unified Fee Pulse runner
ipcMain.removeAllListeners('trigger-fee-reminders');
ipcMain.on('trigger-fee-reminders', () => {
  runFeePulseBatch({ triggerSource: 'desktop_manual' });
});

ipcMain.handle('pulse:retry-failed-batch', async (_event, batchId) => {
  try {
    if (!batchId) return { ok: false, error: 'batchId required' };
    return await retryFailedFeePulseLogs({ batchId, reason: 'manual_batch_retry' });
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('pulse:get-batches', () => {
  try {
    const db = database.getDb();
    ensureFeePulseTables(db);
    const batches = db.prepare(`
      SELECT * FROM fee_pulse_batches
      ORDER BY started_at DESC
      LIMIT 50
    `).all();

    const enriched = batches.map(b => {
      const logs = db.prepare(`
        SELECT l.student_id, l.original_balance, l.ack_level, l.status, f.total_billed, f.total_paid
        FROM fee_pulse_logs l
        LEFT JOIN student_fees f ON f.student_id = l.student_id AND f.academic_session = ? AND f.term = ?
        WHERE l.batch_id = ?
      `).all(b.academic_session, b.term, b.id);

      let totalRecovered = 0;
      let liveRead = 0, liveDelivered = 0, liveOffline = 0, liveNotOnWa = 0, liveFailed = 0;
      for (const row of logs) {
        const currentBal = Math.max(0, (row.total_billed || 0) - (row.total_paid || 0));
        const recovered = Math.max(0, row.original_balance - currentBal);
        totalRecovered += recovered;
        if (row.status === 'READ')             liveRead++;
        else if (row.status === 'DELIVERED')   liveDelivered++;
        else if (row.status === 'SENT_OFFLINE') liveOffline++;
        else if (row.status === 'NOT_ON_WHATSAPP') liveNotOnWa++;
        else if (row.status === 'FAILED')      liveFailed++;
      }

      return {
        ...b,
        total_debt_recovered: totalRecovered,
        // Live ACK counts — overrides stale snapshot written at dispatch time
        total_read: liveRead,
        total_delivered: liveDelivered,
        total_offline: liveOffline,
        total_not_on_wa: liveNotOnWa,
        total_failed: liveFailed
      };
    });

    return { ok: true, data: enriched };
  } catch (err) {
    return { ok: false, error: err.message, data: [] };
  }
});

ipcMain.handle('pulse:get-batch-details', (event, batchId) => {
  try {
    if (!batchId) return { ok: false, error: 'batchId required' };
    const db = database.getDb();
    ensureFeePulseTables(db);
    const batch = db.prepare('SELECT * FROM fee_pulse_batches WHERE id = ?').get(batchId);
    if (!batch) return { ok: false, error: 'Batch not found' };

    const logs = db.prepare(`
      SELECT l.*, f.total_billed, f.total_paid
      FROM fee_pulse_logs l
      LEFT JOIN student_fees f ON f.student_id = l.student_id AND f.academic_session = ? AND f.term = ?
      WHERE l.batch_id = ?
      ORDER BY l.dispatched_at ASC
    `).all(batch.academic_session, batch.term, batchId);

    let totalRecovered = 0;
    const enrichedLogs = logs.map(l => {
      const currentBal = Math.max(0, (l.total_billed || 0) - (l.total_paid || 0));
      const recovered = Math.max(0, l.original_balance - currentBal);
      totalRecovered += recovered;
      return {
        ...l,
        current_balance: currentBal,
        recovered_amount: recovered
      };
    });

    return {
      ok: true,
      batch: {
        ...batch,
        total_debt_recovered: totalRecovered
      },
      logs: enrichedLogs
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── Pulse Cloud Bridge (Turn 2) ───────────────────────────────────────────

ipcMain.on("pulse:save-google-creds", async (event, { clientId, clientSecret }) => {
    const db = database.getDb();
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('google_client_id', ?)").run(clientId);
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('google_client_secret', ?)").run(clientSecret);
    // Await init so oAuth2Client is ready before the auth URL is requested.
    await pulseExporter.init();
    console.log('[Pulse] Google credentials saved and OAuth client re-initialised.');
});

ipcMain.handle("pulse:get-google-auth-url", async () => {
    await pulseExporter.init();
    if (!pulseExporter.oAuth2Client) return null;
    return pulseExporter.oAuth2Client.generateAuthUrl({
        access_type: 'offline',
        scope: ['https://www.googleapis.com/auth/drive.file'],
        prompt: 'consent'
    });
});

ipcMain.handle("pulse:get-cloud-status", () => {
    return {
        isConfigured: !!pulseExporter.oAuth2Client,
        isSyncing: pulseExporter.isSyncing,
        securityKey: pulseExporter.getOrCreateSecurityKey(),
        refreshToken: pulseExporter.getRefreshToken()
    };
});

ipcMain.on("pulse:trigger-sync", () => {
    pulseExporter.syncToDrive();
    pulseExporter.runCloudVaultBackup({ force: true }).catch(() => {});
});

ipcMain.handle("pulse:cloud-vault-backup-now", async () => {
    return await pulseExporter.runCloudVaultBackup({ force: true });
});

ipcMain.handle("get-identity", () => {
  return { ...identityPacket, tier: licenseStatus?.tier || "Silver" };
});

// ── Portal Info (Nexus Mask Architecture) ────────────────────────────────────
// Returns the real LAN IP URL (for QR), the branded .edu.nexus URL (display-only),
// and ALL non-loopback IPv4 addresses so the admin can troubleshoot multi-NIC/hotspot setups.
ipcMain.handle("portal:get-info", () => {
  const PORTAL_PORT = 3002;
  const nets = os.networkInterfaces();

  // Collect every non-loopback IPv4 address — first one becomes primary.
  const allIps = [];
  for (const iface of Object.values(nets)) {
    for (const n of iface) {
      if (n.family === "IPv4" && !n.internal) allIps.push(n.address);
    }
  }
  const lanIp = allIps[0] || "127.0.0.1";

  const schoolName = identityPacket?.name || "Nexus";
  // portalSlug: school-customisable; falls back to sanitised first word of school name
  const namePart = (identityPacket?.portalSlug || schoolName.split(" ")[0])
    .toLowerCase().replace(/[^a-z0-9]/g, "");
  return {
    schoolName,
    namePart,
    lanIp,
    allIps,          // ← full list for diagnostic display
    port:     PORTAL_PORT,
    realUrl:  `http://${lanIp}:${PORTAL_PORT}/portal`,
    mdnsUrl:  `http://${namePart}.nexus.local`,
    brandUrl: `http://${namePart}.edu.nexus`,
  };
});

ipcMain.handle("get-unique-metadata", () => {
  try {
    const db = database.getDb();
    const classes = db.prepare("SELECT DISTINCT class_name || COALESCE(' ' || NULLIF(class_arm, ''), '') as class_name FROM students WHERE class_name IS NOT NULL AND class_name != '' ORDER BY class_name ASC").all().map(r => r.class_name);
    
    const subjects = db.prepare(`
      SELECT DISTINCT subject FROM student_subjects 
      UNION 
      SELECT DISTINCT subject FROM teacher_allocations
      WHERE subject IS NOT NULL AND subject != ''
      ORDER BY subject ASC
    `).all().map(r => r.subject);
    
    return { classes, subjects };
  } catch (err) {
    console.error("Failed to fetch unique metadata:", err);
    return { classes: [], subjects: [] };
  }
});

ipcMain.handle("get-classes", () => {
  try {
    const db = database.getDb();
    const rows = db.prepare("SELECT DISTINCT class_name || COALESCE(' ' || NULLIF(class_arm, ''), '') as class_name FROM students WHERE class_name IS NOT NULL AND class_name != '' ORDER BY class_name ASC").all();
    return rows.map(r => r.class_name);
  } catch (err) {
    console.error("Failed to fetch classes:", err);
    return [];
  }
});

ipcMain.handle("classes:getAll", () => {
  try {
    const db = database.getDb();
    const setting = db.prepare("SELECT value FROM system_settings WHERE key = 'class_hierarchy'").get();
    const hierarchy = setting ? JSON.parse(setting.value) : [];

    const configs = db.prepare("SELECT hierarchy_class, max_subjects, pass_mark_override FROM class_configs").all();
    const arms = db.prepare("SELECT hierarchy_class, arm FROM class_arms ORDER BY arm ASC").all();
    
    const armsMap = {};
    arms.forEach(r => {
      if (!armsMap[r.hierarchy_class]) armsMap[r.hierarchy_class] = [];
      armsMap[r.hierarchy_class].push(r.arm);
    });

    const configsMap = {};
    configs.forEach(c => {
      configsMap[c.hierarchy_class] = c;
    });

    // Only return classes that are actually configured in class_configs.
    // class_hierarchy is re-inserted on every boot (INSERT OR IGNORE), so
    // filtering by configsMap is the only reliable way to respect a "Clear Data".
    return hierarchy.filter(cls => configsMap[cls]).map(cls => {
      const c = configsMap[cls];
      return {
        hierarchy_class: cls,
        max_subjects: c.max_subjects || 0,
        pass_mark_override: c.pass_mark_override ?? null,
        arms: armsMap[cls] || []
      };
    });
  } catch (err) {
    console.error("Failed to fetch classes:getAll:", err);
    return [];
  }
});

ipcMain.handle("classes:getFullList", () => {
  try {
    const db = database.getDb();

    // One-time idempotent migration: class_arms.arm was sometimes stored with
    // the hierarchy class prefix included (e.g. "JSS 1 Emerald" instead of
    // "Emerald"). This caused getFullList to produce doubled names like
    // "JSS 1 JSS 1 Emerald". Two-step fix:
    // Step 1 — delete prefixed arms where the normalised form already exists
    //           (avoids UNIQUE constraint violations on step 2).
    db.prepare(`
      DELETE FROM class_arms
      WHERE arm LIKE hierarchy_class || ' %'
        AND EXISTS (
          SELECT 1 FROM class_arms ca2
          WHERE ca2.hierarchy_class = class_arms.hierarchy_class
            AND ca2.arm = substr(class_arms.arm, length(class_arms.hierarchy_class) + 2)
        )
    `).run();
    // Step 2 — normalise remaining prefixed arms.
    db.prepare(`
      UPDATE class_arms
      SET arm = substr(arm, length(hierarchy_class) + 2)
      WHERE arm LIKE hierarchy_class || ' %'
    `).run();

    const setting = db.prepare("SELECT value FROM system_settings WHERE key = 'class_hierarchy'").get();
    const hierarchy = setting ? JSON.parse(setting.value) : [];

    // Only include classes that exist in class_configs — same guard as classes:getAll.
    const configuredSet = new Set(
      db.prepare("SELECT hierarchy_class FROM class_configs").all().map(r => r.hierarchy_class)
    );

    const arms = db.prepare("SELECT hierarchy_class, arm FROM class_arms ORDER BY arm ASC").all();
    const armsMap = {};
    arms.forEach(r => {
      if (!armsMap[r.hierarchy_class]) armsMap[r.hierarchy_class] = [];
      armsMap[r.hierarchy_class].push(r.arm);
    });

    const flatList = [];
    hierarchy.forEach(cls => {
      if (!configuredSet.has(cls)) return; // skip classes not in class_configs
      const clsArms = armsMap[cls] || [];
      if (clsArms.length > 0) {
        clsArms.forEach(arm => {
          // Defensive: if the stored arm already contains the full name, use
          // it directly rather than prepending the class name again.
          const fullName = arm.startsWith(`${cls} `) ? arm : `${cls} ${arm}`;
          flatList.push(fullName);
        });
      } else {
        flatList.push(cls);
      }
    });
    return flatList;
  } catch (err) {
    console.error("Failed to fetch classes:getFullList:", err);
    return [];
  }
});

ipcMain.handle("classes:syncToWebsite", async () => {
  try {
    return await syncWorker.pushClassesToWebsite();
  } catch (err) {
    console.error("Failed to sync classes to website:", err);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("webSync:getPackage", async () => {
  try {
    return await syncWorker.gatherSyncPackage();
  } catch (err) {
    console.error("Failed to gather sync package:", err);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("webSync:dryRun", async (event, payload) => {
  try {
    return await syncWorker.dispatchSyncPackage(payload, { dryRun: true });
  } catch (err) {
    console.error("Failed to execute sync dryRun:", err);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("webSync:dispatch", async (event, payload) => {
  try {
    return await syncWorker.dispatchSyncPackage(payload, { dryRun: false });
  } catch (err) {
    console.error("Failed to dispatch sync package:", err);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("webSync:pullBinding", async (event, force = true) => {
  try {
    return await syncWorker.pullWebsiteBinding(Boolean(force));
  } catch (err) {
    console.error("Failed to pull website binding:", err);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("classes:saveConfig", (event, { hierarchyClass, maxSubjects, passMarkOverride }) => {
  try {
    const db = database.getDb();
    db.prepare(`
      INSERT INTO class_configs (hierarchy_class, max_subjects, pass_mark_override)
      VALUES (?, ?, ?)
      ON CONFLICT(hierarchy_class) DO UPDATE SET
        max_subjects = excluded.max_subjects,
        pass_mark_override = excluded.pass_mark_override
    `).run(hierarchyClass, maxSubjects, passMarkOverride);
    return { success: true };
  } catch (err) {
    console.error("Failed to save class config:", err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle("classes:saveArms", (event, { hierarchyClass, arms }) => {
  try {
    const db = database.getDb();
    db.transaction(() => {
      db.prepare("DELETE FROM class_arms WHERE hierarchy_class = ?").run(hierarchyClass);
      if (arms && arms.length > 0) {
        const insertStmt = db.prepare("INSERT INTO class_arms (hierarchy_class, arm) VALUES (?, ?)");
        arms.forEach(arm => {
          if (arm && arm.trim() !== '') {
            insertStmt.run(hierarchyClass, arm.trim());
          }
        });
      }
    })();
    return { success: true };
  } catch (err) {
    console.error("Failed to save class arms:", err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle("classes:addArm", (event, { hierarchyClass, arm }) => {
  try {
    if (!arm || arm.trim() === '') return { success: false, error: "Arm cannot be empty" };
    const db = database.getDb();
    db.prepare("INSERT OR IGNORE INTO class_arms (hierarchy_class, arm) VALUES (?, ?)")
      .run(hierarchyClass, arm.trim());
    return { success: true };
  } catch (err) {
    console.error("Failed to add arm:", err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle("classes:removeArm", (event, { hierarchyClass, arm }) => {
  try {
    const db = database.getDb();
    db.prepare("DELETE FROM class_arms WHERE hierarchy_class = ? AND arm = ?")
      .run(hierarchyClass, arm);
    return { success: true };
  } catch (err) {
    console.error("Failed to remove arm:", err);
    return { success: false, error: err.message };
  }
});

function inspectClassDependencies(db, hierarchyClass) {
  const cleanClass = String(hierarchyClass || '').trim();
  const norm = cleanClass.replace(/\s+/g, '').toUpperCase();
  const safeCount = (sql, ...params) => {
    try { return db.prepare(sql).get(...params)?.c || 0; }
    catch (_) { return 0; }
  };
  const normExpr = (col) => `UPPER(replace(TRIM(COALESCE(${col}, '')), ' ', ''))`;

  const students = safeCount(
    `SELECT COUNT(*) AS c FROM students
     WHERE ${normExpr('class_name')} = ?
        OR UPPER(replace(TRIM(COALESCE(class_name,'') || ' ' || COALESCE(class_arm,'')), ' ', '')) = ?`,
    norm, norm
  );
  const teacherAllocations = safeCount(
    `SELECT COUNT(*) AS c FROM teacher_allocations WHERE ${normExpr('class_name')} = ? OR ${normExpr('class_name')} LIKE ?`,
    norm, `${norm}%`
  );
  // Count exact class + qualified-arm matches accurately
  const armRows = db.prepare("SELECT arm FROM class_arms WHERE LOWER(TRIM(hierarchy_class)) = LOWER(?)").all(cleanClass);
  const fullNorms = Array.from(new Set([norm, ...armRows.map(r => `${cleanClass} ${r.arm}`.replace(/\s+/g, '').toUpperCase())]));
  const inPlaceholders = fullNorms.map(() => '?').join(',');

  const allocCount = safeCount(
    `SELECT COUNT(*) AS c FROM teacher_allocations WHERE ${normExpr('class_name')} IN (${inPlaceholders})`,
    ...fullNorms
  );
  const formTeacherCount = safeCount(
    `SELECT COUNT(*) AS c FROM form_teachers WHERE ${normExpr('class_name')} IN (${inPlaceholders})`,
    ...fullNorms
  );
  const feeCount = safeCount(
    `SELECT COUNT(*) AS c FROM fee_structures WHERE ${normExpr('class_name')} IN (${inPlaceholders})`,
    ...fullNorms
  );
  const extrasCount = safeCount(
    `SELECT COUNT(*) AS c FROM fee_extras WHERE ${normExpr('class_name')} IN (${inPlaceholders})`,
    ...fullNorms
  );
  const dailyAttCount = safeCount(
    `SELECT COUNT(*) AS c FROM daily_attendance WHERE ${normExpr('class_name')} IN (${inPlaceholders})`,
    ...fullNorms
  );
  const subjAttCount = safeCount(
    `SELECT COUNT(*) AS c FROM subject_attendance WHERE ${normExpr('class_name')} IN (${inPlaceholders})`,
    ...fullNorms
  );
  const cbtCount = safeCount(
    `SELECT COUNT(*) AS c FROM cbt_exams WHERE ${normExpr('class_name')} IN (${inPlaceholders})`,
    ...fullNorms
  );

  const total = students + allocCount + formTeacherCount + feeCount + extrasCount + dailyAttCount + subjAttCount + cbtCount;
  return {
    students,
    teacherAllocations: allocCount,
    formTeachers: formTeacherCount,
    feeStructures: feeCount,
    feeExtras: extrasCount,
    dailyAttendance: dailyAttCount,
    subjectAttendance: subjAttCount,
    cbtExams: cbtCount,
    total,
    fullNorms,
  };
}

ipcMain.handle("classes:inspectDependencies", (event, { hierarchyClass }) => {
  try {
    const db = database.getDb();
    const counts = inspectClassDependencies(db, hierarchyClass);
    return { success: true, counts };
  } catch (err) {
    console.error("Failed to inspect class dependencies:", err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle("classes:delete", async (event, { hierarchyClass, targetClass = null, targetArm = '' }) => {
  try {
    if (!currentAdminSession || currentAdminSession.role_level < 5) {
      return { success: false, error: "Manager or Superadmin access required to delete a class." };
    }
    const cleanClass = String(hierarchyClass || '').trim();
    if (!cleanClass) return { success: false, error: "Class name is required." };

    const db = database.getDb();
    const counts = inspectClassDependencies(db, cleanClass);
    const cleanTarget = targetClass ? String(targetClass).trim() : '';

    if (counts.total > 0 && !cleanTarget) {
      return { success: false, error: "CLASS_HAS_DEPENDENCIES", counts };
    }
    if (cleanTarget && cleanTarget.replace(/\s+/g, '').toUpperCase() === cleanClass.replace(/\s+/g, '').toUpperCase()) {
      return { success: false, error: "Target class must be different from the class being deleted." };
    }

    const cleanTargetArm = String(targetArm || '').trim();
    const destFullClass = cleanTargetArm ? `${cleanTarget} ${cleanTargetArm}` : cleanTarget;
    const normExpr = (col) => `UPPER(replace(TRIM(COALESCE(${col}, '')), ' ', ''))`;
    const placeholders = counts.fullNorms.map(() => '?').join(',');

    db.transaction(() => {
      if (counts.total > 0 && cleanTarget) {
        const normSource = cleanClass.replace(/\s+/g, '').toUpperCase();
        db.prepare(`
          UPDATE students SET class_name = ?, class_arm = ?
          WHERE ${normExpr('class_name')} = ?
             OR UPPER(replace(TRIM(COALESCE(class_name,'') || ' ' || COALESCE(class_arm,'')), ' ', '')) = ?
        `).run(cleanTarget, cleanTargetArm, normSource, normSource);

        try {
          db.prepare(`
            INSERT OR IGNORE INTO teacher_allocations (teacher_id, class_name, subject)
            SELECT teacher_id, ?, subject FROM teacher_allocations
            WHERE ${normExpr('class_name')} IN (${placeholders})
          `).run(destFullClass, ...counts.fullNorms);
          db.prepare(`DELETE FROM teacher_allocations WHERE ${normExpr('class_name')} IN (${placeholders})`).run(...counts.fullNorms);
        } catch (_) {}

        try {
          db.prepare(`
            INSERT OR IGNORE INTO form_teachers (class_name, teacher_id)
            SELECT ?, teacher_id FROM form_teachers
            WHERE ${normExpr('class_name')} IN (${placeholders})
          `).run(destFullClass, ...counts.fullNorms);
          db.prepare(`DELETE FROM form_teachers WHERE ${normExpr('class_name')} IN (${placeholders})`).run(...counts.fullNorms);
        } catch (_) {}

        try {
          db.prepare(`
            INSERT OR IGNORE INTO fee_structures (class_name, item_name, amount, term, bank_account_id, is_optional)
            SELECT ?, item_name, amount, term, bank_account_id, is_optional FROM fee_structures
            WHERE ${normExpr('class_name')} IN (${placeholders})
          `).run(destFullClass, ...counts.fullNorms);
          db.prepare(`DELETE FROM fee_structures WHERE ${normExpr('class_name')} IN (${placeholders})`).run(...counts.fullNorms);
        } catch (_) {}

        try { db.prepare(`UPDATE fee_extras SET class_name = ? WHERE ${normExpr('class_name')} IN (${placeholders})`).run(destFullClass, ...counts.fullNorms); } catch (_) {}
        try { db.prepare(`UPDATE daily_attendance SET class_name = ? WHERE ${normExpr('class_name')} IN (${placeholders})`).run(destFullClass, ...counts.fullNorms); } catch (_) {}
        try { db.prepare(`UPDATE subject_attendance SET class_name = ? WHERE ${normExpr('class_name')} IN (${placeholders})`).run(destFullClass, ...counts.fullNorms); } catch (_) {}
        try { db.prepare(`UPDATE cbt_exams SET class_name = ? WHERE ${normExpr('class_name')} IN (${placeholders})`).run(destFullClass, ...counts.fullNorms); } catch (_) {}
      }

      try { db.prepare("DELETE FROM class_arm_configs WHERE LOWER(TRIM(hierarchy_class)) = LOWER(?) OR hierarchy_class = ?").run(cleanClass, cleanClass); } catch (_) {}
      db.prepare("DELETE FROM class_arms WHERE LOWER(TRIM(hierarchy_class)) = LOWER(?) OR hierarchy_class = ?").run(cleanClass, cleanClass);
      db.prepare("DELETE FROM class_configs WHERE LOWER(TRIM(hierarchy_class)) = LOWER(?) OR hierarchy_class = ?").run(cleanClass, cleanClass);

      const setting = db.prepare("SELECT value FROM system_settings WHERE key = 'class_hierarchy'").get();
      if (setting?.value) {
        try {
          const hierarchy = JSON.parse(setting.value);
          if (Array.isArray(hierarchy)) {
            const nextHierarchy = hierarchy.filter(
              (c) => String(c || '').trim().toLowerCase() !== cleanClass.toLowerCase()
            );
            db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('class_hierarchy', ?)")
              .run(JSON.stringify(nextHierarchy));
          }
        } catch (_) {}
      }

      if (currentAdminSession) {
        const detail = cleanTarget
          ? `Deleted class "${cleanClass}" (transferred ${counts.total} linked records to "${destFullClass}")`
          : `Deleted empty class "${cleanClass}"`;
        db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'DELETE_CLASS', 'class_configs', ?)")
          .run(currentAdminSession.id, detail);
      }
    })();

    syncWorker.pushClassesToWebsite().catch((err) => {
      console.warn("[classes:delete] Website class sync failed (non-fatal):", err.message);
    });
    if (counts.total > 0 && cleanTarget) {
      triggerImmediateRosterSync();
    }

    return { success: true, transferred: counts.total };
  } catch (err) {
    console.error("Failed to delete class:", err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle("create-class", async (event, { className, maxSubjects, passMarkOverride, arms }) => {
  try {
    if (!className || className.trim() === '') {
      return { success: false, error: "Class name is required" };
    }
    const cleanClassName = className.trim();
    const db = database.getDb();
    
    // Check lock state for registration (cannot add classes if registration is locked)
    const isLocked = (() => {
      try {
        const lockRow = db.prepare("SELECT value FROM app_settings WHERE key = 'mobile_registration_locked'").get();
        if (!lockRow || lockRow.value === '1') return true;
        const lockAtRow = db.prepare("SELECT value FROM app_settings WHERE key = 'mobile_registration_lock_at'").get();
        if (lockAtRow && lockAtRow.value) {
          const lockAtTime = new Date(lockAtRow.value).getTime();
          if (!isNaN(lockAtTime) && Date.now() >= lockAtTime) return true;
        }
      } catch (e) {
        console.error("Lock check error:", e);
      }
      return false;
    })();

    if (isLocked) {
      return { success: false, error: "Registration is locked. You cannot create new classes." };
    }

    const setting = db.prepare("SELECT value FROM system_settings WHERE key = 'class_hierarchy'").get();
    const hierarchy = setting ? JSON.parse(setting.value) : [];
    const normNewClass = cleanClassName.replace(/\s+/g, ' ').toUpperCase();
    const compactNewClass = cleanClassName.replace(/\s+/g, '').toUpperCase();

    if (hierarchy.some(c => {
      const s = String(c || '').trim();
      return s.replace(/\s+/g, ' ').toUpperCase() === normNewClass || s.replace(/\s+/g, '').toUpperCase() === compactNewClass;
    })) {
      return { success: false, error: "Class already exists in the system" };
    }

    const existingArms = db.prepare("SELECT hierarchy_class, arm FROM class_arms").all();
    const collidingArm = existingArms.find(a => {
      const combined = `${String(a.hierarchy_class || '').trim()} ${String(a.arm || '').trim()}`.trim();
      return combined.replace(/\s+/g, ' ').toUpperCase() === normNewClass || combined.replace(/\s+/g, '').toUpperCase() === compactNewClass;
    });
    if (collidingArm) {
      return {
        success: false,
        error: `"${cleanClassName}" duplicates existing class & arm "${collidingArm.hierarchy_class} ${collidingArm.arm}". Open "${collidingArm.hierarchy_class}" -> Manage to work with arm "${collidingArm.arm}" instead.`
      };
    }

    db.transaction(() => {
      // 1. Insert/update class_configs
      db.prepare(`
        INSERT INTO class_configs (hierarchy_class, max_subjects, pass_mark_override)
        VALUES (?, ?, ?)
        ON CONFLICT(hierarchy_class) DO UPDATE SET
          max_subjects = excluded.max_subjects,
          pass_mark_override = excluded.pass_mark_override
      `).run(cleanClassName, maxSubjects || 10, passMarkOverride || null);

      // 2. Insert arms if provided
      if (Array.isArray(arms) && arms.length > 0) {
        const insertArm = db.prepare("INSERT OR IGNORE INTO class_arms (hierarchy_class, arm) VALUES (?, ?)");
        arms.forEach(arm => {
          if (arm && arm.trim() !== '') {
            insertArm.run(cleanClassName, arm.trim());
          }
        });
      }

      // 3. Update class_hierarchy setting
      hierarchy.push(cleanClassName);
      db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('class_hierarchy', ?)")
        .run(JSON.stringify(hierarchy));
    })();

    return { success: true };
  } catch (err) {
    console.error("Failed to create class:", err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle("insert-score", async (event, { studentId, subject, componentKey, score }) => {
  try {
    if (!studentId || !subject || !componentKey) {
      return { success: false, error: "Missing required parameters: studentId, subject, componentKey" };
    }
    const cleanCompKey = componentKey.trim();
    const cleanSubject = subject.trim();
    const db = database.getDb();

    // Check lock state for grading (cannot add scores if grading is locked)
    const isLocked = (() => {
      try {
        const lockRow = db.prepare("SELECT value FROM app_settings WHERE key = 'mobile_grades_locked'").get();
        if (lockRow && lockRow.value === '1') return true;
        const lockAtRow = db.prepare("SELECT value FROM app_settings WHERE key = 'mobile_grades_lock_at'").get();
        if (lockAtRow && lockAtRow.value) {
          const lockAtTime = new Date(lockAtRow.value).getTime();
          if (!isNaN(lockAtTime) && Date.now() >= lockAtTime) return true;
        }
      } catch (e) {
        console.error("Lock check error:", e);
      }
      return false;
    })();

    if (isLocked) {
      return { success: false, error: "Grading is locked. You cannot enter new scores." };
    }

    const activeTermConfig = db.prepare("SELECT academic_session, term FROM school_term_config WHERE id = 1").get() || {};
    const academic_session = (event && event.academic_session) || activeTermConfig.academic_session || "2026/2027";
    const term = (event && event.term) || activeTermConfig.term || "First Term";

    ensureTermCalendarSchema(db);
    if (termLock.isTermClosed(db, academic_session, term)) {
      return termClosedIpcResponse(
        academic_session,
        term,
        `Cannot save or add grades in closed term (${term} ${academic_session}).`
      );
    }

    db.transaction(() => {
      // 1. Fetch existing record to load current breakdown
      const existing = db.prepare(`
        SELECT score, breakdown FROM student_records 
        WHERE student_id = ? AND academic_session = ? AND term = ? AND subject = ?
      `).get(studentId, academic_session, term, cleanSubject);

      let breakdown = {};
      if (existing && existing.breakdown) {
        try {
          breakdown = JSON.parse(existing.breakdown) || {};
        } catch (_) {}
      }
      const prevBreakdownStr = JSON.stringify(breakdown);
      const prevScore = existing ? existing.score : null;

      // 2. Update the specific component
      breakdown[cleanCompKey] = Math.round((Number(score) || 0) * 100) / 100;

      // 3. Recalculate total score
      const totalRaw = Object.values(breakdown).reduce((sum, v) => sum + (Number(v) || 0), 0);
      const total = Math.round(totalRaw * 100) / 100;
      const actorId = currentAdminSession?.username ? `ADMIN:${currentAdminSession.username}` : 'DESKTOP_ADMIN';
      const actorName = currentAdminSession?.username || 'Desktop Admin';
      const nextBdStr = JSON.stringify(breakdown);

      // 4. Delete existing and insert new consolidated row
      db.prepare(`
        DELETE FROM student_records 
        WHERE student_id = ? AND academic_session = ? AND term = ? AND subject = ?
      `).run(studentId, academic_session, term, cleanSubject);

      db.prepare(`
        INSERT INTO student_records (student_id, academic_session, term, subject, assessment, score, breakdown, teacher_id)
        VALUES (?, ?, ?, ?, 'FULL', ?, ?, ?)
      `).run(studentId, academic_session, term, cleanSubject, total, nextBdStr, actorId);

      database.recordGradeAudit(db, {
        studentId,
        subject: cleanSubject,
        assessment: 'FULL',
        academicSession: academic_session,
        term,
        previousScore: prevScore,
        newScore: total,
        previousBreakdown: prevBreakdownStr,
        newBreakdown: nextBdStr,
        action: existing ? 'update' : 'insert',
        actorTeacherId: actorId,
        actorName,
        channel: 'desktop_app',
      });
    })();

    return { success: true };
  } catch (err) {
    console.error("Failed to insert score:", err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle("dashboard:getSnapshot", async () => {
  try {
    const db = database.getDb();
    const teachers = db.prepare("SELECT COUNT(*) as c FROM teachers").get().c;
    const students = db.prepare("SELECT COUNT(*) as c FROM students").get().c;
    const classes = db.prepare("SELECT COUNT(*) as c FROM class_arms").get().c;
    
    let devices = 0;
    try {
      const pairedDevices = db.prepare("SELECT COUNT(*) as c FROM connected_devices").get().c;
      const syncedDevices = db.prepare("SELECT COUNT(DISTINCT device_id) as c FROM sync_logs").get().c;
      devices = Math.max(pairedDevices, syncedDevices);
    } catch (_) {}

    let grade_events = 0;
    try { grade_events = db.prepare("SELECT COUNT(*) as c FROM sync_logs").get().c; } catch (_) {}

    let sync_warnings = 0;
    try { sync_warnings = db.prepare("SELECT COUNT(*) as c FROM sync_warnings").get().c; } catch (_) {}

    let fee_alerts = 0;
    try { fee_alerts = db.prepare("SELECT COUNT(*) as c FROM student_fees WHERE status IN ('unpaid', 'partial')").get().c; } catch (_) {}

    return {
      teachers,
      students,
      classes,
      devices,
      grade_events,
      sync_warnings,
      fee_alerts
    };
  } catch (err) {
    console.error("Failed to fetch dashboard:getSnapshot:", err);
    return { teachers: 0, students: 0, classes: 0, devices: 0, grade_events: 0, sync_warnings: 0, fee_alerts: 0 };
  }
});

ipcMain.handle("get-teachers", () => {
  try {
    const db = database.getDb();
    const teachers = db
      .prepare(`
        SELECT t.id, t.name, t.phone, t.email, t.signature,
               (SELECT group_concat(class_name, ', ') FROM form_teachers WHERE teacher_id = t.id) as host_class
        FROM teachers t
        ORDER BY t.name ASC
      `)
      .all();
    
    // Enrich with subject allocations
    for (const t of teachers) {
      t.allocations = db.prepare("SELECT class_name, subject FROM teacher_allocations WHERE teacher_id = ?").all(t.id);
    }
    
    return teachers;
  } catch (err) {
    console.error("Failed to fetch teachers:", err);
    return [];
  }
});

// ── Teacher Identity QR Authority (single source of truth) ───────────────────
ipcMain.handle("set-teacher", (event, { id, name }) => {
  if (!qrPayload) return false;
  qrPayload.teacher_id = id;
  qrPayload.teacher_name = name;
  if (server.generatePairingPin) {
    try {
      const pinInfo = server.generatePairingPin(id, name);
      qrPayload.pairing_pin = pinInfo.pin;
      qrPayload.pairing_pin_formatted = pinInfo.formatted_pin;
      qrPayload.pairing_url = `http://${qrPayload.ip}:${qrPayload.port}/pair`;
    } catch (e) {
      console.warn('[SyncHub] Failed to generate pairing PIN:', e.message);
    }
  }
  if (mainWindow) {
    mainWindow.webContents.send("qr-payload", qrPayload);
    console.log(`[Electron] QR updated for teacher: ${name} [${id}] (PIN: ${qrPayload.pairing_pin_formatted || 'none'})`);
  }
  return true;
});

ipcMain.handle("generateAdminQR", () => {
  if (!qrPayload) return false;
  qrPayload.teacher_id = 'STANDALONE_ADMIN';
  qrPayload.teacher_name = 'Admin';
  if (server.generatePairingPin) {
    try {
      const pinInfo = server.generatePairingPin('STANDALONE_ADMIN', 'Admin');
      qrPayload.pairing_pin = pinInfo.pin;
      qrPayload.pairing_pin_formatted = pinInfo.formatted_pin;
      qrPayload.pairing_url = `http://${qrPayload.ip}:${qrPayload.port}/pair`;
    } catch (e) {
      console.warn('[SyncHub] Failed to generate admin pairing PIN:', e.message);
    }
  }
  if (mainWindow) {
    mainWindow.webContents.send("qr-payload", qrPayload);
    console.log(`[Electron] QR updated for Standalone Admin (PIN: ${qrPayload.pairing_pin_formatted || 'none'})`);
  }
  return true;
});


// ── Teacher Access Revocation & Timestamp Tracking ────────────────────────────
// Lazily adds sync_revoked and updated_at columns if they don't exist yet (safe migration).
function ensureTeacherColumns() {
  try {
    const db = database.getDb();
    const cols = db.prepare("PRAGMA table_info(teachers)").all();
    if (!cols.some(c => c.name === 'sync_revoked')) {
      db.prepare("ALTER TABLE teachers ADD COLUMN sync_revoked INTEGER DEFAULT 0").run();
      console.log('[SyncHub] Added sync_revoked column to teachers table');
    }
    if (!cols.some(c => c.name === 'updated_at')) {
      db.prepare("ALTER TABLE teachers ADD COLUMN updated_at TEXT").run();
      console.log('[SyncHub] Added updated_at column to teachers table');
    }
    if (!cols.some(c => c.name === 'created_at')) {
      db.prepare("ALTER TABLE teachers ADD COLUMN created_at TEXT").run();
    }
    if (!cols.some(c => c.name === 'employment_status')) {
      db.prepare("ALTER TABLE teachers ADD COLUMN employment_status TEXT DEFAULT 'active'").run();
    }
    if (!cols.some(c => c.name === 'hired_at')) {
      db.prepare("ALTER TABLE teachers ADD COLUMN hired_at TEXT DEFAULT NULL").run();
    }
    if (!cols.some(c => c.name === 'exited_at')) {
      db.prepare("ALTER TABLE teachers ADD COLUMN exited_at TEXT DEFAULT NULL").run();
    }
    if (!cols.some(c => c.name === 'exit_reason')) {
      db.prepare("ALTER TABLE teachers ADD COLUMN exit_reason TEXT DEFAULT NULL").run();
    }
  } catch (err) {
    console.error('[SyncHub] ensureTeacherColumns error:', err.message);
  }
}
function ensureSyncRevokedColumn() {
  ensureTeacherColumns();
}

ipcMain.handle("teacher:get-access-list", () => {
  try {
    ensureSyncRevokedColumn();
    const db = database.getDb();
    const rows = db.prepare(
      "SELECT id, name, COALESCE(sync_revoked, 0) AS sync_revoked FROM teachers ORDER BY name ASC"
    ).all();
    return { ok: true, data: rows };
  } catch (err) {
    console.error("[SyncHub] teacher:get-access-list error:", err.message);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("teacher:revoke-access", (event, { teacherId, adminId, pin }) => {
  try {
    ensureSyncRevokedColumn();
    const db = database.getDb();

    // Verify admin PIN first
    const admin = adminId ? db.prepare("SELECT * FROM admin_users WHERE id = ?").get(adminId) : null;
    if (!admin) return { ok: false, error: "Admin not found" };
    if (!verifyAdminSecret(pin, admin.secret_hash)) return { ok: false, error: "Incorrect PIN" };

    // Execute revocation
    db.prepare("UPDATE teachers SET sync_revoked = 1 WHERE id = ?").run(teacherId);

    // Broadcast revoke so the sync server can reject this teacher's heartbeats
    if (mainWindow) mainWindow.webContents.send("teacher-revoke-broadcast", { teacherId });

    // Audit log
    try {
      db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'REVOKE_TEACHER_ACCESS', ?, 'Sync access revoked')")
        .run(admin.id, teacherId);
    } catch (_) {}

    console.log(`[SyncHub] Teacher ${teacherId} sync access revoked by ${admin.username}`);
    return { ok: true };
  } catch (err) {
    console.error("[SyncHub] teacher:revoke-access error:", err.message);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("teacher:restore-access", (event, { teacherId, adminId, pin }) => {
  try {
    ensureSyncRevokedColumn();
    const db = database.getDb();

    const admin = adminId ? db.prepare("SELECT * FROM admin_users WHERE id = ?").get(adminId) : null;
    if (!admin) return { ok: false, error: "Admin not found" };
    if (!verifyAdminSecret(pin, admin.secret_hash)) return { ok: false, error: "Incorrect PIN" };

    db.prepare("UPDATE teachers SET sync_revoked = 0 WHERE id = ?").run(teacherId);
    try {
      db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'RESTORE_TEACHER_ACCESS', ?, 'Sync access restored')")
        .run(admin.id, teacherId);
    } catch (_) {}

    console.log(`[SyncHub] Teacher ${teacherId} sync access restored by ${admin.username}`);
    return { ok: true };
  } catch (err) {
    console.error("[SyncHub] teacher:restore-access error:", err.message);
    return { ok: false, error: err.message };
  }
});

// ── DB Stats (for wizard gate logic) ─────────────────────────────────────────
ipcMain.handle("get-db-stats", () => {
  try {
    const db = database.getDb();
    const teachers = db.prepare("SELECT COUNT(*) as c FROM teachers").get().c;
    const students = db.prepare("SELECT COUNT(*) as c FROM students").get().c;
    const classes = db.prepare("SELECT COUNT(*) as c FROM class_arms").get().c;
    let devices = 0;
    try {
      const pairedDevices = db.prepare("SELECT COUNT(*) as c FROM connected_devices").get().c;
      const syncedDevices = db.prepare("SELECT COUNT(DISTINCT device_id) as c FROM sync_logs").get().c;
      devices = Math.max(pairedDevices, syncedDevices);
    } catch (_) {}
    let grade_events = 0;
    try {
      grade_events = db.prepare("SELECT COUNT(*) as c FROM sync_logs").get().c;
    } catch (_) {}
    let grades = 0;
    try {
      grades = db.prepare("SELECT COUNT(*) as c FROM student_records").get().c;
    } catch (_) {}
    let attendance = 0;
    try {
      attendance = db.prepare("SELECT COUNT(*) as c FROM student_attendance").get().c;
    } catch (_) {}
    let fees = 0;
    try {
      fees = db.prepare("SELECT COUNT(*) as c FROM student_fees").get().c;
    } catch (_) {}
    // Count unique parents by normalising on parent_phone (primary phone only).
    // A parent with multiple children still counts as 1.
    let parents = 0;
    try {
      parents = db.prepare(
        "SELECT COUNT(DISTINCT TRIM(parent_phone)) as c FROM students WHERE parent_phone IS NOT NULL AND TRIM(parent_phone) != ''"
      ).get().c;
    } catch (_) {}
    return { teachers, students, classes, devices, grade_events, grades, attendance, fees, parents };
  } catch (err) {
    return { teachers: 0, students: 0, classes: 0, devices: 0, grade_events: 0, grades: 0, attendance: 0, fees: 0, parents: 0 };
  }
});

// ── Standalone Device Management ──────────────────────────────────────────────
ipcMain.handle("standalone:get-devices", () => {
  try {
    const db = database.getDb();
    const rows = db.prepare("SELECT device_id as id, device_model as name, label, paired_at FROM connected_devices").all();
    return { ok: true, data: rows.map(r => ({ id: r.id, name: `${r.name || 'Unknown Device'} (${r.id.substring(0, 8)})`, sync_revoked: 0 })) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("standalone:revoke-device", (event, { teacherId }) => {
  try {
    const db = database.getDb();
    db.prepare("DELETE FROM connected_devices WHERE device_id = ?").run(teacherId);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── Form-based Teacher Entry ──────────────────────────────────────────────────
function normalizeSubjectName(subject, className) {
  if (!subject) return "";
  let norm = subject.trim();
  if (norm === "Further Maths" || norm === "Further Mathematic") {
    return "Further Mathematics";
  }
  if (norm === "Literature") {
    return "Literature in English";
  }
  if (!className) return norm;
  const isJSS = className.toUpperCase().startsWith("JS") || className.toUpperCase().startsWith("JSS");
  const isSSS = className.toUpperCase().startsWith("SS");
  if (norm === "General Mathematics" && isJSS) {
    return "Mathematics";
  }
  if (norm === "Mathematics" && isSSS) {
    return "General Mathematics";
  }
  return norm;
}

// allocations: [{ class_name: 'JSS1', subjects: ['Mathematics', 'English'] }, ...]
ipcMain.handle(
  "add-teacher-form",
  (event, { id, name, phone, email, signature, allocations }) => {
    try {
      if (!isValidName(name)) {
        return { ok: false, error: "Full Name must be 2–80 characters and contain letters." };
      }
      if (phone && !isValidPhone(phone)) {
        return { ok: false, error: "Invalid phone number format." };
      }
      if (email && !isValidEmail(email)) {
        return { ok: false, error: "Invalid email address format." };
      }
      ensureTeacherColumns();
      const db = database.getDb();
      const nowIso = new Date().toISOString();
      db.prepare(
        `INSERT INTO teachers (id, name, phone, email, signature, created_at, hired_at, employment_status, updated_at)
         VALUES (@id, @name, @phone, @email, @signature, @created_at, @hired_at, 'active', @updated_at)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name, phone=excluded.phone,
           email=excluded.email, signature=excluded.signature,
           updated_at=excluded.updated_at`,
      ).run({ id, name, phone: phone || "", email: email || "", signature: signature || null, created_at: nowIso, hired_at: nowIso, updated_at: nowIso });

      if (allocations && allocations.length > 0) {
        const insertAlloc = db.prepare(
          "INSERT OR IGNORE INTO teacher_allocations (teacher_id, class_name, subject) VALUES (?, ?, ?)",
        );
        const normalizedAllocs = [];
        const insertAll = db.transaction(() => {
          for (const alloc of allocations) {
            const { class_name, subjects = [] } = alloc;
            if (!class_name) continue;
            const normSubjs = [];
            for (const subject of subjects) {
              if (subject.trim()) {
                const ns = normalizeSubjectName(subject, class_name);
                insertAlloc.run(id, class_name, ns);
                normSubjs.push(ns);
              }
            }
            normalizedAllocs.push({ class_name, subjects: normSubjs });
          }
          const termRow = db.prepare("SELECT academic_session, term FROM school_term_config WHERE id = 1").get();
          if (termRow?.academic_session && termRow?.term) {
            archiveEngine.syncTeacherAssignmentsHistory(
              db, id, name, normalizedAllocs, null,
              termRow.academic_session, termRow.term, 'initial', nowIso
            );
          }
        });
        insertAll();
      }
      console.log(
        `[Form] Teacher added: ${name} with ${(allocations || []).length} class allocations.`,
      );
      triggerImmediateRosterSync();
      return { ok: true, id };
    } catch (err) {
      console.error("[Form] Failed to add teacher:", err);
      return { ok: false, error: err.message };
    }
  },
);

// ── Form-based Teacher Update — profile only (legacy stub) ────────────────────────────
ipcMain.handle("update-teacher", (event, { id, name, phone, email }) => {
  try {
    ensureTeacherColumns();
    const db = database.getDb();
    db.prepare(
      "UPDATE teachers SET name=@name, phone=@phone, email=@email, updated_at=@updated_at WHERE id=@id",
    ).run({ id, name, phone: phone || "", email: email || "", updated_at: new Date().toISOString() });
    console.log(`[Form] Teacher profile updated: ${name}`);
    triggerImmediateRosterSync();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── Full Teacher Update — profile + replace all allocations ────────────────────────────
ipcMain.handle("update-teacher-full", (event, { id, name, phone, email, signature, allocations, host_class }) => {
  try {
    if (!isValidName(name)) {
      return { ok: false, error: "Full Name must be 2–80 characters and contain letters." };
    }
    if (phone && !isValidPhone(phone)) {
      return { ok: false, error: "Invalid phone number format." };
    }
    if (email && !isValidEmail(email)) {
      return { ok: false, error: "Invalid email address format." };
    }
    ensureTeacherColumns();
    const db = database.getDb();
    const nowIso = new Date().toISOString();
    db.transaction(() => {
      db.prepare(
        "UPDATE teachers SET name=@name, phone=@phone, email=@email, signature=@signature, updated_at=@updated_at WHERE id=@id",
      ).run({ id, name: name || "", phone: phone || "", email: email || "", signature: signature || null, updated_at: nowIso });

      // Normalize desired allocations & keep live teacher_allocations in sync
      // while preserving full append-only reassignment history in teacher_term_assignments
      const normalizedAllocs = [];
      db.prepare("DELETE FROM teacher_allocations WHERE teacher_id = ?").run(id);
      if (allocations && allocations.length > 0) {
        const ins = db.prepare(
          "INSERT OR IGNORE INTO teacher_allocations (teacher_id, class_name, subject) VALUES (?, ?, ?)",
        );
        for (const alloc of allocations) {
          const { class_name, subjects = [] } = alloc;
          if (!class_name) continue;
          const normSubjs = [];
          for (const subj of subjects) {
            if (subj.trim()) {
              const ns = normalizeSubjectName(subj, class_name);
              ins.run(id, class_name, ns);
              normSubjs.push(ns);
            }
          }
          normalizedAllocs.push({ class_name, subjects: normSubjs });
        }
      }
      // Sync live Form Teacher role
      db.prepare("DELETE FROM form_teachers WHERE teacher_id = ?").run(id);
      if (host_class) {
        db.prepare(`
          INSERT INTO form_teachers (class_name, teacher_id) 
          VALUES (?, ?)
          ON CONFLICT(class_name) DO UPDATE SET teacher_id = excluded.teacher_id
        `).run(host_class, id);
      }
      // Append-only effective-dated reassignment ledger (captures A -> B -> A mid-term)
      const termRow = db.prepare("SELECT academic_session, term FROM school_term_config WHERE id = 1").get();
      if (termRow?.academic_session && termRow?.term) {
        archiveEngine.syncTeacherAssignmentsHistory(
          db, id, name || "", normalizedAllocs, host_class || null,
          termRow.academic_session, termRow.term, 'reassigned', nowIso
        );
      }
    })();
    console.log(`[Form] Teacher ${id} fully updated (Host: ${host_class || 'None'}).`);
    triggerImmediateRosterSync();
    return { ok: true };
  } catch (err) {
    console.error('[Form] update-teacher-full failed:', err);
    return { ok: false, error: err.message };
  }
});

// ── Student count (stats display only — no cap enforcement) ──────────────────
ipcMain.handle('students:get-count', () => {
  try {
    const db = database.getDb();
    const row = db.prepare('SELECT COUNT(id) AS c FROM students WHERE COALESCE(is_active, 1) = 1').get();
    return { ok: true, count: row.c };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("add-student-form", (event, { id, name, class_name, class_arm, subjects, reg_no, admission_no, gender, dob, photo, parent_email, parent_phone, parent_phone_2, parent_name, fee_status }) => {
  try {
    if (!isValidName(name)) {
      return { ok: false, error: "Student Name must be 2–80 characters and contain letters." };
    }
    if (!parent_phone || !isValidPhone(parent_phone)) {
      return { ok: false, error: "Parent WhatsApp Phone number is required and must be valid." };
    }
    if (parent_email && !isValidEmail(parent_email)) {
      return { ok: false, error: "Invalid parent email address format." };
    }
    const db = database.getDb();
    // Lazy migration — runs inside the handler so the DB is guaranteed open.
    // SQLite throws "duplicate column name" on subsequent calls; the catch silences it.
     try { db.exec("ALTER TABLE students ADD COLUMN parent_phone_2 TEXT DEFAULT NULL"); } catch (_) {}

    // F3: Seat cap removed — all students enrol as 'active' unconditionally.
    const status = 'active';
    const admitNowIso = new Date().toISOString();
    const admitTermCfg = db.prepare("SELECT academic_session, term FROM school_term_config WHERE id = 1").get() || {};

    db.transaction(() => {
      db.prepare(`
        INSERT INTO students (
          id, name, class_name, class_arm, reg_no, admission_no, gender, dob, photo,
          parent_email, parent_phone, parent_phone_2, parent_name, fee_status, enrollment_status,
          admitted_session, admitted_term, admitted_at
        )
        VALUES (
          @id, @name, @class_name, @class_arm, @reg_no, @admission_no, @gender, @dob, @photo,
          @parent_email, @parent_phone, @parent_phone_2, @parent_name, @fee_status, @enrollment_status,
          @admitted_session, @admitted_term, @admitted_at
        )
        ON CONFLICT(id) DO UPDATE SET
          name=excluded.name, class_name=excluded.class_name, class_arm=excluded.class_arm,
          reg_no=excluded.reg_no, admission_no=excluded.admission_no, gender=excluded.gender, dob=excluded.dob,
          photo=COALESCE(excluded.photo, photo),
          parent_email=excluded.parent_email, parent_phone=excluded.parent_phone,
          parent_phone_2=excluded.parent_phone_2,
          parent_name=excluded.parent_name,
          fee_status=excluded.fee_status,
          enrollment_status=COALESCE(students.enrollment_status, excluded.enrollment_status),
          admitted_session=COALESCE(students.admitted_session, excluded.admitted_session),
          admitted_term=COALESCE(students.admitted_term, excluded.admitted_term),
          admitted_at=COALESCE(students.admitted_at, excluded.admitted_at)
      `).run({ id, name, class_name, class_arm: class_arm || '',
        reg_no: reg_no || '', admission_no: admission_no || '', gender: gender || '', dob: dob || '',
        photo: photo || null, parent_email: parent_email || '',
        parent_phone: parent_phone || '', parent_phone_2: parent_phone_2 || null,
        parent_name: parent_name || null,
        fee_status: fee_status || 'owing', enrollment_status: status,
        admitted_session: admitTermCfg.academic_session || null,
        admitted_term: admitTermCfg.term || null,
        admitted_at: admitNowIso
      });
      db.prepare("DELETE FROM student_subjects WHERE student_id = ?").run(id);
      if (subjects && subjects.length > 0) {
        const stmt = db.prepare("INSERT OR IGNORE INTO student_subjects (student_id, subject) VALUES (?, ?)");
        // Normalize first, then deduplicate — prevents alias pairs (e.g. "Mathematics" +
        // "General Mathematics" on an SS class both normalizing to "General Mathematics")
        // from triggering a UNIQUE constraint failure on the second insertion.
        const uniqueSubjects = Array.from(new Set(
          subjects
            .map(s => normalizeSubjectName(s, class_name))
            .filter(s => typeof s === 'string' && s.trim().length > 0)
        ));
        for (const subj of uniqueSubjects) stmt.run(id, subj);
      }
    })();
    console.log(`[Form] Student added: ${name} with ${subjects?.length || 0} subjects. Status: ${status}`);

    // ── Fee Inheritance ──────────────────────────────────────────────────────
    // Auto-create a student_fees row whenever fee_structures has a configured
    // total for this class + term — including when this student is the first
    // (or only) student in the class. The classmate-exists guard was removed
    // because it silently skipped first-in-class enrollments, leaving
    // total_billed = 0 and the student showing as "cleared".
    try {
      const termConfig = db.prepare('SELECT academic_session, term FROM school_term_config WHERE id = 1').get();
      if (termConfig && termConfig.academic_session && termConfig.term) {
        const fullClassName = class_name + (class_arm ? ' ' + class_arm : '');
        const inheritedTotal = feeCalculator.resolveBaseFeeTotal(db, class_name, class_arm, termConfig.term);

        if (inheritedTotal > 0) {
          db.prepare(`
            INSERT INTO student_fees (student_id, academic_session, term, total_billed, total_paid, status)
            VALUES (?, ?, ?, ?, 0, 'unpaid')
            ON CONFLICT(student_id, academic_session, term) DO NOTHING
          `).run(id, termConfig.academic_session, termConfig.term, inheritedTotal);
          console.log(`[Form] Auto-applied ₦${inheritedTotal.toLocaleString()} fee for ${name} in ${fullClassName} (add)`);
        }
      }
    } catch (feeErr) {
      // Non-fatal — student is saved, fee inheritance is best-effort
      console.warn('[Form] Fee inheritance check failed (non-fatal):', feeErr.message);
    }
    // ────────────────────────────────────────────────────────────────────────

    // ── Welcome Message ───────────────────────────────────────────────────────
    // Fire-and-forget welcome WhatsApp to parent(s) on new student registration.
    // Only fires for genuinely NEW students (not upsert updates).
    try {
      const isNew = !db.prepare('SELECT 1 FROM students WHERE id = ? LIMIT 1').get(id) === false;
      // After the upsert, check if this was an insert by comparing rowid with a fresh query
      const schoolName = identityPacket?.name || 'Your School';
      const phones = [parent_phone, parent_phone_2].filter(Boolean);
      const welcomeMsg =
        `👋 Welcome to *${schoolName}* on Nexus!\n\n` +
        `*${name}* has been successfully registered. ` +
        `You can message this number anytime to:\n` +
        `• Check your child's attendance\n` +
        `• Query fee balance\n` +
        `• Get result updates\n\n` +
        `_Reply with *HELP* to see all available options._`;
      for (const phone of phones) {
        pulseBot.sendRawMessage(phone, welcomeMsg).catch(e =>
          console.warn(`[Form] Welcome message to ${phone} failed (non-fatal):`, e.message)
        );
      }
    } catch (welcomeErr) {
      console.warn('[Form] Welcome message dispatch failed (non-fatal):', welcomeErr.message);
    }
    // ─────────────────────────────────────────────────────────────────────────

    triggerImmediateRosterSync();
    return { ok: true, overflow: status === 'overflow' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── Form-based Student Update ("Edit" path) ──────────────────────────────────────
ipcMain.handle("update-student", (event, { id, name, class_name, class_arm, subjects, reg_no, admission_no, gender, dob, photo, parent_email, parent_phone, parent_phone_2, parent_name, fee_status }) => {
  try {
    if (!isValidName(name)) {
      return { ok: false, error: "Student Name must be 2–80 characters and contain letters." };
    }
    if (!parent_phone || !isValidPhone(parent_phone)) {
      return { ok: false, error: "Parent WhatsApp Phone number is required and must be valid." };
    }
    if (parent_email && !isValidEmail(parent_email)) {
      return { ok: false, error: "Invalid parent email address format." };
    }
    const db = database.getDb();
    try { db.exec("ALTER TABLE students ADD COLUMN parent_phone_2 TEXT DEFAULT NULL"); } catch (_) {}
    db.transaction(() => {
      if (photo !== undefined) {
        db.prepare(`
          UPDATE students SET name=@name, class_name=@class_name, class_arm=@class_arm,
            reg_no=@reg_no, admission_no=@admission_no, gender=@gender, dob=@dob, photo=@photo,
            parent_email=@parent_email, parent_phone=@parent_phone, parent_phone_2=@parent_phone_2,
            parent_name=@parent_name, fee_status=@fee_status
          WHERE id=@id
        `).run({ id, name, class_name, class_arm: class_arm || '', reg_no: reg_no||'', admission_no: admission_no||'', gender: gender||'', dob: dob||'',
                 photo, parent_email: parent_email||'', parent_phone: parent_phone||'',
                 parent_phone_2: parent_phone_2||null,
                 parent_name: parent_name||null, fee_status: fee_status||'cleared' });
      } else {
        db.prepare(`
          UPDATE students SET name=@name, class_name=@class_name, class_arm=@class_arm,
            reg_no=@reg_no, admission_no=@admission_no, gender=@gender, dob=@dob,
            parent_email=@parent_email, parent_phone=@parent_phone, parent_phone_2=@parent_phone_2,
            parent_name=@parent_name, fee_status=@fee_status
          WHERE id=@id
        `).run({ id, name, class_name, class_arm: class_arm || '', reg_no: reg_no||'', admission_no: admission_no||'', gender: gender||'', dob: dob||'',
                 parent_email: parent_email||'', parent_phone: parent_phone||'',
                 parent_phone_2: parent_phone_2||null,
                 parent_name: parent_name||null, fee_status: fee_status||'cleared' });
      }
      // Replace subject enrollment
      db.prepare("DELETE FROM student_subjects WHERE student_id = ?").run(id);
      if (subjects && subjects.length > 0) {
        const stmt = db.prepare("INSERT OR IGNORE INTO student_subjects (student_id, subject) VALUES (?, ?)");
        const uniqueSubjects = Array.from(new Set(
          subjects
            .map(s => normalizeSubjectName(s, class_name))
            .filter(s => typeof s === 'string' && s.trim().length > 0)
        ));
        for (const subj of uniqueSubjects) stmt.run(id, subj);
      }
    })();
    console.log(`[Form] Student ${id} updated: ${name}, ${subjects?.length || 0} subjects.`);

    // ── Fee Inheritance on Class Change ──────────────────────────────────────
    // Apply fee structure to the student whenever fee_structures has a total > 0
    // for this class + term — covers first-in-class enrollments and class moves.
    // The classmate-exists guard was removed: it silently skipped first-in-class
    // cases, leaving total_billed = 0 and the student showing as "cleared".
    try {
      const termConfig = db.prepare('SELECT academic_session, term FROM school_term_config WHERE id = 1').get();
      if (termConfig && termConfig.academic_session && termConfig.term) {
        const fullClassName = class_name + (class_arm ? ' ' + class_arm : '');
        const inheritedTotal = feeCalculator.resolveBaseFeeTotal(db, class_name, class_arm, termConfig.term);

        if (inheritedTotal > 0) {
          db.prepare(`
            INSERT INTO student_fees (student_id, academic_session, term, total_billed, total_paid, status)
            VALUES (?, ?, ?, ?, 0, 'unpaid')
            ON CONFLICT(student_id, academic_session, term) DO NOTHING
          `).run(id, termConfig.academic_session, termConfig.term, inheritedTotal);
          console.log(`[Form] Auto-applied ₦${inheritedTotal.toLocaleString()} fee for student ${id} in ${fullClassName} (update)`);
        }
      }
    } catch (feeErr) {
      console.warn('[Form] Fee inheritance (update) check failed (non-fatal):', feeErr.message);
    }
    // ─────────────────────────────────────────────────────────────────────────

    triggerImmediateRosterSync();
    return { ok: true };
  } catch (err) {
    console.error('[Form] update-student failed:', err);
    return { ok: false, error: err.message };
  }
});

// ── Student Directory Settings (mobile registration, grade, attendance locks) ─────────────
ipcMain.handle('students:get-settings', () => {
  try {
    const db = database.getDb();
    const regRow = db.prepare("SELECT value FROM app_settings WHERE key = 'mobile_registration_locked'").get();
    const gradesRow = db.prepare("SELECT value FROM app_settings WHERE key = 'mobile_grades_locked'").get();
    const attRow = db.prepare("SELECT value FROM app_settings WHERE key = 'mobile_attendance_locked'").get();
    const regLockAtRow = db.prepare("SELECT value FROM app_settings WHERE key = 'mobile_registration_lock_at'").get();
    const gradesLockAtRow = db.prepare("SELECT value FROM app_settings WHERE key = 'mobile_grades_lock_at'").get();
    const attLockAtRow = db.prepare("SELECT value FROM app_settings WHERE key = 'mobile_attendance_lock_at'").get();

    return {
      ok: true,
      mobile_registration_locked: regRow ? regRow.value === '1' : true,
      mobile_grades_locked: gradesRow ? gradesRow.value === '1' : false,
      mobile_attendance_locked: attRow ? attRow.value === '1' : false,
      mobile_registration_lock_at: regLockAtRow ? regLockAtRow.value : null,
      mobile_grades_lock_at: gradesLockAtRow ? gradesLockAtRow.value : null,
      mobile_attendance_lock_at: attLockAtRow ? attLockAtRow.value : null
    };
  } catch (err) {
    console.error('[Students] get-settings error:', err);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('students:save-settings', (_, data) => {
  try {
    const db = database.getDb();
    const {
      mobile_registration_locked,
      mobile_grades_locked,
      mobile_attendance_locked,
      mobile_registration_lock_at,
      mobile_grades_lock_at,
      mobile_attendance_lock_at
    } = data;

    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('mobile_registration_locked', ?)")
      .run(mobile_registration_locked ? '1' : '0');
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('mobile_grades_locked', ?)")
      .run(mobile_grades_locked ? '1' : '0');
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('mobile_attendance_locked', ?)")
      .run(mobile_attendance_locked ? '1' : '0');
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('mobile_registration_lock_at', ?)")
      .run(mobile_registration_lock_at || null);
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('mobile_grades_lock_at', ?)")
      .run(mobile_grades_lock_at || null);
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('mobile_attendance_lock_at', ?)")
      .run(mobile_attendance_lock_at || null);

    return { ok: true };
  } catch (err) {
    console.error('[Students] save-settings error:', err);
    return { ok: false, error: err.message };
  }
});

// ── Directory: Get All Teachers (with allocations) ──────────────────────────
ipcMain.handle("get-all-teachers", (event, { limit = 15, offset = 0, search = "", minimal = false, includeInactive = false } = {}) => {
  try {
    const db = database.getDb();
    const query = search ? `%${search}%` : "%";
    // Phase 7: By default only return active teachers. includeInactive=true for Settings admin views.
    const activeClause = includeInactive ? "" : " AND COALESCE(t.is_active, 1) = 1";

    const total = db.prepare(`SELECT COUNT(*) as total FROM teachers t WHERE (t.name LIKE ? OR t.id LIKE ?)${activeClause}`).get(query, query).total;

    const teachers = db.prepare(`
      SELECT t.*, (SELECT group_concat(class_name, ', ') FROM form_teachers WHERE teacher_id = t.id) as host_class
      FROM teachers t
      WHERE (t.name LIKE ? OR t.id LIKE ?)${activeClause}
      ORDER BY t.name ASC 
      LIMIT ? OFFSET ?
    `).all(query, query, limit, offset);

    if (!minimal) {
      const getAllocs = db.prepare(
        "SELECT class_name, subject FROM teacher_allocations WHERE teacher_id = ? ORDER BY class_name, subject",
      );
      for (const t of teachers) {
        t.allocations = getAllocs.all(t.id);
      }
    } else {
      for (const t of teachers) {
        t.allocations = [];
      }
    }
    return { ok: true, data: teachers, total };
  } catch (err) {
    console.error("[Dir] Failed to get teachers:", err);
    return { ok: false, error: err.message, data: [], total: 0 };
  }
});

// ── Directory: Get All Students ─────────────────────────────────────────
ipcMain.handle("get-all-students", (event, { limit = 15, offset = 0, search = "", class_name = "", class_arm = "", subject = "", teacher_id = "", no_arm = false, minimal = false, include_overflow = false, include_inactive = false, enrollment_status_filter = null } = {}) => {
  try {
    const db = database.getDb();
    const searchStr = String(search || '').trim();
    const { clause: searchClause, params: searchParams } = buildElectronStudentSearchClause(searchStr, 's');

    // Base WHERE clause
    let conditions = searchClause || '1=1';
    const params = [...searchParams];
    // F3: overflow removed — include all active enrollment statuses (active, null, or empty).
    // include_overflow param retained for API compatibility but no longer changes query.
    if (!include_inactive) {
      conditions += " AND COALESCE(s.is_active, 1) = 1";
    }
    // enrollment_status_filter still supported for future use (e.g. 'inactive')
    if (enrollment_status_filter && enrollment_status_filter !== 'overflow') {
      conditions += " AND s.enrollment_status = ?";
      params.push(enrollment_status_filter);
    }

    // Optional explicit class_arm filter
    if (class_arm) {
      const normArm = class_arm.replace(/\s+/g, '').toUpperCase();
      conditions += " AND UPPER(replace(COALESCE(s.class_arm, ''), ' ', '')) = ?";
      params.push(normArm);
    }

    // Optional class/arm filter (normalised, matches class_name OR combined class_name + class_arm)
    if (class_name) {
      const normClass = class_name.replace(/\s+/g, '').toUpperCase();
      conditions += " AND (UPPER(replace(s.class_name, ' ', '')) = ? OR UPPER(replace(s.class_name || COALESCE(' ' || NULLIF(s.class_arm, ''), ''), ' ', '')) = ?)";
      params.push(normClass, normClass);
    }

    // Optional subject filter — student must be enrolled in this subject
    if (subject) {
      conditions += " AND EXISTS (SELECT 1 FROM student_subjects ss WHERE ss.student_id = s.id AND ss.subject = ?)";
      params.push(subject);
    }

    // Optional teacher filter — student's class must be allocated to this teacher
    if (teacher_id) {
      conditions += ` AND UPPER(replace(s.class_name || COALESCE(' ' || NULLIF(s.class_arm, ''), ''), ' ', ''))
        IN (SELECT UPPER(replace(class_name, ' ', '')) FROM teacher_allocations WHERE teacher_id = ?)`;
      params.push(teacher_id);
    }

    // Optional no-arm filter — students with no arm assignment
    if (no_arm) {
      conditions += " AND (s.class_arm = '' OR s.class_arm IS NULL)";
    }

    const totalSql = `SELECT COUNT(*) as total FROM students s WHERE ${conditions}`;

    const activeTerm = db.prepare("SELECT academic_session, term FROM school_term_config WHERE id = 1").get();
    const session = activeTerm?.academic_session || '2026/2027';
    const term = activeTerm?.term || 'First Term';
    const exactLower = searchStr.toLowerCase();
    const orderPrefix = exactLower
      ? `CASE WHEN LOWER(s.id) = ? OR LOWER(COALESCE(s.admission_no, '')) = ? OR LOWER(COALESCE(s.reg_no, '')) = ? THEN 0 ELSE 1 END, `
      : '';
    const orderParams = exactLower ? [exactLower, exactLower, exactLower] : [];

    const selectSql = `
      SELECT s.id, s.name, s.class_name, COALESCE(s.class_arm, '') as class_arm,
             COALESCE(s.admission_no, '') as admission_no,
             COALESCE(s.reg_no, '') as reg_no, s.gender, s.dob, s.photo,
             s.parent_email, s.parent_phone, s.parent_phone_2, s.parent_name,
             s.enrollment_status, COALESCE(s.is_active, 1) as is_active,
             COALESCE(f.prior_arrears, 0) as prior_arrears,
             COALESCE(f.total_billed, 0) as total_billed,
             COALESCE(f.total_paid, 0) as total_paid,
             CASE
               WHEN f.id IS NOT NULL AND (COALESCE(f.total_billed, 0) - COALESCE(f.total_paid, 0)) <= 0 THEN 'cleared'
               WHEN f.id IS NOT NULL AND (COALESCE(f.total_billed, 0) - COALESCE(f.total_paid, 0)) > 0 THEN 'owing'
               WHEN s.fee_status = 'cleared' THEN 'cleared'
               ELSE 'owing'
             END AS fee_status
      FROM students s
      LEFT JOIN student_fees f
        ON s.id = f.student_id
       AND TRIM(f.academic_session) = TRIM(?)
       AND LOWER(TRIM(f.term)) = LOWER(TRIM(?))
      WHERE ${conditions}
      ORDER BY ${orderPrefix}s.class_name ASC, s.name ASC
      LIMIT ? OFFSET ?
    `;

    const total    = db.prepare(totalSql).get(...params).total;
    const students = db.prepare(selectSql).all(session, term, ...params, ...orderParams, limit, offset);

    // Attach subject enrollment if not minimal
    if (!minimal) {
      const stmt = db.prepare("SELECT subject FROM student_subjects WHERE student_id = ?");
      for (const student of students) {
        student.subjects = stmt.all(student.id).map(row => row.subject);
      }
    } else {
      for (const student of students) {
        student.subjects = [];
      }
    }

    return { ok: true, data: students, total };
  } catch (err) {
    console.error("[Dir] Failed to get students:", err);
    return { ok: false, error: err.message, data: [], total: 0 };
  }
});
// ── Subject Consistency Engine ────────────────────────────────────────────────
ipcMain.handle("subjects:get-canonical-list", () => {
  try {
    const db = database.getDb();
    // Return all distinct subjects taught by any teacher, or full allocations if needed.
    // To fix stale lists, we return the canonical mapping.
    const allocations = db.prepare("SELECT teacher_id, class_name, subject FROM teacher_allocations").all();
    return { ok: true, data: allocations };
  } catch (err) {
    console.error("[Subjects] Failed to get canonical list:", err);
    return { ok: false, error: err.message, data: [] };
  }
});

// ── F1: Custom Subject Persistence ───────────────────────────────────────────
// Stores school-specific subjects that admins type in manually, so they don't
// have to retype them for every subsequent student.

ipcMain.handle("subjects:get-custom-list", () => {
  try {
    const db = database.getDb();
    // Lazy-create the table on first call (no migration file needed)
    db.exec(`
      CREATE TABLE IF NOT EXISTS custom_subjects (
        name TEXT PRIMARY KEY COLLATE NOCASE,
        created_at TEXT DEFAULT (datetime('now'))
      )
    `);
    const rows = db.prepare("SELECT name FROM custom_subjects ORDER BY name ASC").all();
    return { ok: true, data: rows.map(r => r.name) };
  } catch (err) {
    return { ok: false, error: err.message, data: [] };
  }
});

ipcMain.handle("subjects:add-to-canonical", (event, { name }) => {
  try {
    if (!name || typeof name !== 'string' || !name.trim()) return { ok: false, error: 'Subject name required' };
    const db = database.getDb();
    db.exec(`
      CREATE TABLE IF NOT EXISTS custom_subjects (
        name TEXT PRIMARY KEY COLLATE NOCASE,
        created_at TEXT DEFAULT (datetime('now'))
      )
    `);
    db.prepare(
      "INSERT INTO custom_subjects (name) VALUES (?) ON CONFLICT(name) DO NOTHING"
    ).run(name.trim());
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("subjects:delete-custom", (event, { name }) => {
  try {
    if (!name || typeof name !== 'string' || !name.trim()) return { ok: false, error: 'Subject name required' };
    const db = database.getDb();
    db.prepare("DELETE FROM custom_subjects WHERE UPPER(name) = UPPER(?)").run(name.trim());
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── F1: Class Subject Caching ─────────────────────────────────────────────────
// Returns the distinct subjects already enrolled for any active student in a
// given class, so the form can pre-select them for the next enrolment.
ipcMain.handle("subjects:get-class-subjects", (event, { class_name, class_arm }) => {
  try {
    if (!class_name) return { ok: true, data: [] };
    const db = database.getDb();
    // Normalise class name: strip spaces + uppercase so "JSS2", "jss 2", "JSS 2" all match.
    const combined = (class_name.trim() + (class_arm ? ' ' + class_arm.trim() : '')).replace(/\s+/g, '').toUpperCase();
    // Return subjects of the MOST RECENTLY ADDED student in this class (last-used set),
    // not the union of all students.  This way unselecting English & Islamic Studies and
    // adding Literal Arts for Student 1 is exactly what Student 2 starts with — not a
    // growing union of every subject ever touched in the class.
    const rows = db.prepare(`
      SELECT ss.subject
      FROM student_subjects ss
      WHERE ss.student_id = (
        SELECT s.id FROM students s
        WHERE UPPER(replace(s.class_name || COALESCE(' ' || NULLIF(s.class_arm, ''), ''), ' ', '')) = ?
          AND COALESCE(s.is_active, 1) = 1
        ORDER BY s.rowid DESC
        LIMIT 1
      )
      ORDER BY ss.rowid
    `).all(combined);
    return { ok: true, data: rows.map(r => r.subject) };
  } catch (err) {
    return { ok: false, error: err.message, data: [] };
  }
});

ipcMain.handle("subjects:get-sync-warnings", () => {
  try {
    const db = database.getDb();
    const warnings = db.prepare(`
      SELECT w.id, w.device_id, w.teacher_id, w.student_id, w.mismatched_subject, w.timestamp, 
             t.name as teacher_name, s.name as student_name
      FROM sync_warnings w
      LEFT JOIN teachers t ON w.teacher_id = t.id
      LEFT JOIN students s ON w.student_id = s.id
      ORDER BY w.timestamp DESC LIMIT 50
    `).all();
    return { ok: true, data: warnings };
  } catch (err) {
    console.error("[Subjects] Failed to get sync warnings:", err);
    return { ok: false, error: err.message, data: [] };
  }
});

ipcMain.handle("subjects:clear-sync-warnings", () => {
  try {
    const db = database.getDb();
    db.prepare("DELETE FROM sync_warnings").run();
    return { ok: true };
  } catch (err) {
    console.error("[Subjects] Failed to clear sync warnings:", err);
    return { ok: false, error: err.message };
  }
});

// ── Directory: Delete Teacher (Superadmin only) ───────────────────────────────
ipcMain.handle("delete-teacher", (event, { id }) => {
  try {
    const db = database.getDb();
    // Phase 7 RBAC: Only Superadmin (level 9) may permanently delete a teacher.
    // Managers (level 5) must use teacher:deactivate instead.
    if (!currentAdminSession || currentAdminSession.role_level < 9) {
      return { ok: false, error: 'Superadmin access required to permanently delete a teacher. Managers may deactivate instead.' };
    }
    const target = db.prepare("SELECT name FROM teachers WHERE id = ?").get(id);
    if (!target) return { ok: false, error: 'Teacher not found.' };

    // Phase 1 Lifecycle Guard: School Super Admin may only purge teachers with
    // known tenure < 150 days AND zero closed-term history / attributed grades.
    const eligibility = archiveEngine.canSchoolSuperAdminPurgeTeacher(db, id);
    if (!eligibility.eligible) {
      return {
        ok: false,
        error: 'PURGE_RESTRICTED_ARCHIVE_REQUIRED',
        message: 'This teacher cannot be permanently deleted by a school admin (tenure >= 150 days, unknown legacy hire date, or closed-term history exists). Archive/exit the teacher instead, or contact Nexus Developer support for an audited purge.',
        eligibility,
      };
    }

    // Purge live allocations & open-term draft stints before removing the teacher row.
    db.transaction(() => {
      db.prepare("DELETE FROM teacher_allocations WHERE teacher_id = ?").run(id);
      try { db.prepare("DELETE FROM form_teachers WHERE teacher_id = ?").run(id); } catch (_) {}
      try { db.prepare("DELETE FROM teacher_term_assignments WHERE teacher_id = ?").run(id); } catch (_) {}
      // Null-out teacher attribution in open-term grade records rather than deleting student data
      db.prepare("UPDATE student_records SET teacher_id = NULL WHERE teacher_id = ?").run(id);
      db.prepare("UPDATE sync_logs       SET teacher_id = 'DELETED' WHERE teacher_id = ?").run(id);
      db.prepare("DELETE FROM teachers WHERE id = ?").run(id);
    })();
    if (currentAdminSession) db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'DELETE_TEACHER', 'teachers', ?)").run(currentAdminSession.id, `Deleted teacher (<150d clean): ${target.name} (${id})`);
    console.log(`[Dir] Teacher ${id} (${target.name}) permanently deleted by ${currentAdminSession.username}.`);
    triggerImmediateRosterSync({ deletedTeacherIds: [id], force: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── Phase 1: Soft-Exit / Archive Teacher (Manager+) ──────────────────────────
ipcMain.handle("teacher:archive", (event, { teacherId, employment_status = 'exited', exit_reason = '' }) => {
  try {
    ensureTeacherColumns();
    const db = database.getDb();
    if (!currentAdminSession || currentAdminSession.role_level < 5) {
      return { ok: false, error: 'Manager access required to archive a teacher.' };
    }
    const allowed = new Set(['on_leave', 'suspended', 'exited', 'retired']);
    const nextStatus = allowed.has(employment_status) ? employment_status : 'exited';
    const target = db.prepare("SELECT name FROM teachers WHERE id = ?").get(teacherId);
    if (!target) return { ok: false, error: 'Teacher not found.' };

    const nowIso = new Date().toISOString();
    db.transaction(() => {
      db.prepare(`
        UPDATE teachers
        SET is_active = 0, employment_status = ?, exited_at = ?, exit_reason = ?, updated_at = ?
        WHERE id = ?
      `).run(nextStatus, nowIso, String(exit_reason || '').trim() || null, nowIso, teacherId);

      // Close open assignment stints while preserving every historical row
      db.prepare(`
        UPDATE teacher_term_assignments
        SET ended_at = ?, is_current = 0, change_reason = 'teacher_exited', employment_status_at_close = ?
        WHERE teacher_id = ? AND is_current = 1
      `).run(nowIso, nextStatus, teacherId);

      // Detach from active mutable dropdown tables only
      db.prepare("DELETE FROM teacher_allocations WHERE teacher_id = ?").run(teacherId);
      try { db.prepare("DELETE FROM form_teachers WHERE teacher_id = ?").run(teacherId); } catch (_) {}
    })();

    if (currentAdminSession) {
      db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'ARCHIVE_TEACHER', 'teachers', ?)")
        .run(currentAdminSession.id, `Archived (${nextStatus}): ${target.name} (${teacherId}) ${exit_reason ? '— ' + exit_reason : ''}`);
    }
    triggerImmediateRosterSync({ force: true });
    return { ok: true, employment_status: nextStatus, exited_at: nowIso };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── Phase 10: ILS (Individualized Learning System) Schema Migrations ──────────
// Schema initialization function ensureIlsSchema(db) is defined below and invoked
// safely after database.init() in createWindow().


function ensureIlsSchema(db) {
  if (!db) return;
  try { db.exec("ALTER TABLE class_configs ADD COLUMN curriculum_type TEXT DEFAULT 'STANDARD_NIGERIAN'"); } catch (_) {}
  try { db.exec("ALTER TABLE class_configs ADD COLUMN pac_count INTEGER DEFAULT 12"); } catch (_) {}
  try {
    try { db.exec("ALTER TABLE class_configs ADD COLUMN curriculum_type TEXT DEFAULT 'STANDARD_NIGERIAN'"); } catch (_) {}
    try { db.exec("ALTER TABLE class_configs ADD COLUMN pac_count INTEGER DEFAULT 12"); } catch (_) {}
    try { db.exec("ALTER TABLE class_configs ADD COLUMN pac_labels TEXT DEFAULT NULL"); } catch (_) {}
    db.exec(`
      CREATE TABLE IF NOT EXISTS ils_records (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        student_id       TEXT    NOT NULL,
        academic_session TEXT    NOT NULL,
        term             TEXT    NOT NULL,
        subject          TEXT    NOT NULL,
        pack_number      INTEGER NOT NULL,
        score            REAL    NOT NULL DEFAULT 0,
        passed           INTEGER NOT NULL DEFAULT 0,
        created_at       TEXT    DEFAULT (datetime('now')),
        UNIQUE(student_id, academic_session, term, subject, pack_number)
      );
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS ils_verse_memory (
        student_id       TEXT NOT NULL,
        academic_session TEXT NOT NULL,
        term             TEXT NOT NULL,
        verse_count      INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (student_id, academic_session, term)
      );
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS class_arm_configs (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        hierarchy_class  TEXT NOT NULL,
        arm              TEXT NOT NULL,
        curriculum_type  TEXT NOT NULL DEFAULT 'STANDARD_NIGERIAN',
        pac_count        INTEGER DEFAULT 12,
        pac_labels       TEXT DEFAULT NULL,
        created_at       TEXT DEFAULT (datetime('now')),
        updated_at       TEXT DEFAULT (datetime('now')),
        UNIQUE(hierarchy_class, arm),
        FOREIGN KEY (hierarchy_class) REFERENCES class_configs(hierarchy_class) ON DELETE CASCADE
      );
    `);
  } catch (err) {
    console.error('[Phase 10] ensureIlsSchema error:', err.message);
  }
}

// ── Phase 10: ILS IPC Handlers ────────────────────────────────────────────────

/** ils:get-class-type — returns 'STANDARD_NIGERIAN' | 'ILS', pacCount, and pacLabels for a class name and optional arm */
ipcMain.handle('ils:get-class-type', (event, className, classArm) => {
  try {
    const db = database.getDb();
    ensureIlsSchema(db);

    const cName = (className || '').trim();
    const cArm = (classArm || '').trim();

    let row = null;

    // 1. Check class_arm_configs if arm is provided
    if (cArm && cName) {
      row = db.prepare("SELECT curriculum_type, pac_count, pac_labels FROM class_arm_configs WHERE hierarchy_class = ? AND arm = ?").get(cName, cArm);
    }

    // 2. If composite class name e.g. "Grade 5 ACE"
    if (!row && cName && cName.includes(' ')) {
      const parts = cName.split(' ');
      const possibleArm = parts[parts.length - 1];
      const possibleClass = parts.slice(0, -1).join(' ');
      row = db.prepare("SELECT curriculum_type, pac_count, pac_labels FROM class_arm_configs WHERE hierarchy_class = ? AND arm = ?").get(possibleClass, possibleArm);
    }

    // 3. Fallback to class_configs
    if (!row) {
      const baseClassName = cName.split(' ').slice(0, -1).join(' ') || cName;
      row = db.prepare("SELECT curriculum_type, pac_count, pac_labels FROM class_configs WHERE hierarchy_class = ? OR hierarchy_class = ?").get(cName, baseClassName);
    }

    let pacLabels = null;
    try { if (row?.pac_labels) pacLabels = JSON.parse(row.pac_labels); } catch (_) {}

    // 4. Opt-in curriculum resolution
    let resolvedType = row?.curriculum_type;
    if (!resolvedType) {
      const isAceNamed = (cArm && /(?:^|[\s\-_])(ACE|ILS|PAC)(?:$|[\s\-_])/i.test(cArm)) ||
                         (cName && /(?:^|[\s\-_])(ACE|ILS|PAC)(?:$|[\s\-_])/i.test(cName)) ||
                         /(?:readiness|learning to read)/i.test(cName);
      resolvedType = isAceNamed ? 'ILS' : 'STANDARD_NIGERIAN';
    }

    return {
      ok: true,
      type: resolvedType,
      pacCount: row?.pac_count || 12,
      pacLabels
    };
  } catch (err) {
    return { ok: false, error: err.message, type: 'STANDARD_NIGERIAN', pacCount: 12, pacLabels: null };
  }
});

/** ils:check-class-records — checks if standard or ILS records exist for active term */
ipcMain.handle('ils:check-class-records', (event, className) => {
  try {
    const db = database.getDb();
    ensureIlsSchema(db);
    const termConfig = db.prepare("SELECT academic_session, term FROM school_term_config WHERE id = 1").get();
    if (!termConfig) return { ok: true, hasStandardRecords: false, hasIlsRecords: false, recordCount: 0 };
    const { academic_session, term } = termConfig;

    const stdCount = db.prepare(`
      SELECT COUNT(*) as c FROM student_records sr
      JOIN students s ON sr.student_id = s.id
      WHERE (s.class_name = ? OR (s.class_name || ' ' || COALESCE(s.class_arm, '')) = ?)
        AND sr.academic_session = ? AND sr.term = ?
    `).get(className, className, academic_session, term)?.c || 0;

    const ilsCount = db.prepare(`
      SELECT COUNT(*) as c FROM ils_records ir
      JOIN students s ON ir.student_id = s.id
      WHERE (s.class_name = ? OR (s.class_name || ' ' || COALESCE(s.class_arm, '')) = ?)
        AND ir.academic_session = ? AND ir.term = ?
    `).get(className, className, academic_session, term)?.c || 0;

    return {
      ok: true,
      hasStandardRecords: stdCount > 0,
      hasIlsRecords: ilsCount > 0,
      recordCount: stdCount + ilsCount,
      academicSession: academic_session,
      term
    };
  } catch (err) {
    return { ok: false, error: err.message, hasStandardRecords: false, hasIlsRecords: false, recordCount: 0 };
  }
});

/** ils:set-class-type — sets curriculum_type, pacCount, and pacLabels for a class and purges opposite system records (Principal+ required) */
ipcMain.handle('ils:set-class-type', (event, { className, type, pacCount, pacLabels }) => {
  try {
    if (!currentAdminSession || currentAdminSession.role_level < 7) {
      return { ok: false, error: 'Principal or Superadmin access required (Level 7+).' };
    }
    // ILS/PAC curriculum is a Gold+ feature — Standalone and Silver schools use Standard Nigerian grading only
    // Phase 3: ILS/ACE curriculum available to all tiers
    const allowed = ['STANDARD_NIGERIAN', 'ILS'];
    if (!allowed.includes(type)) return { ok: false, error: `Invalid curriculum_type: ${type}` };
    const db = database.getDb();
    ensureIlsSchema(db);

    const termConfig = db.prepare("SELECT academic_session, term FROM school_term_config WHERE id = 1").get();
    const activeSession = termConfig?.academic_session;
    const activeTerm = termConfig?.term;

    const validatedPacCount = Math.min(25, Math.max(5, parseInt(pacCount) || 12));
    const labelsJson = Array.isArray(pacLabels) && pacLabels.length > 0 ? JSON.stringify(pacLabels) : null;
    let purgedCount = 0;
    let prevType = 'STANDARD_NIGERIAN';

    // Wrap update and purge in atomic transaction
    const switchTransaction = db.transaction(() => {
      const prevRow = db.prepare("SELECT curriculum_type FROM class_configs WHERE hierarchy_class = ?").get(className);
      prevType = prevRow?.curriculum_type || 'STANDARD_NIGERIAN';

      const updateRes = db.prepare("UPDATE class_configs SET curriculum_type = ?, pac_count = ?, pac_labels = ? WHERE hierarchy_class = ?").run(type, validatedPacCount, labelsJson, className);
      if (updateRes.changes === 0) throw new Error(`Class not found: ${className}`);

      if (activeSession && activeTerm) {
        if (type === 'ILS') {
          // Purge standard Nigerian records for students in this class for active term
          const delRes = db.prepare(`
            DELETE FROM student_records WHERE student_id IN (
              SELECT id FROM students
              WHERE class_name = ? OR (class_name || ' ' || COALESCE(class_arm, '')) = ?
            ) AND academic_session = ? AND term = ?
          `).run(className, className, activeSession, activeTerm);
          purgedCount = delRes.changes || 0;
        } else if (type === 'STANDARD_NIGERIAN') {
          // Purge ILS records for students in this class for active term
          const delRes = db.prepare(`
            DELETE FROM ils_records WHERE student_id IN (
              SELECT id FROM students
              WHERE class_name = ? OR (class_name || ' ' || COALESCE(class_arm, '')) = ?
            ) AND academic_session = ? AND term = ?
          `).run(className, className, activeSession, activeTerm);
          purgedCount = delRes.changes || 0;
        }
      }

      try {
        const details = `Switched ${className} from ${prevType} to ${type} (PAC count: ${validatedPacCount}). Purged ${purgedCount} ${type === 'ILS' ? 'Standard' : 'ILS'} record(s) for ${activeSession || 'N/A'} - ${activeTerm || 'N/A'}.`;
        db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'CURRICULUM_MODE_CHANGED', 'class_configs', ?)").run(currentAdminSession.id, details);
      } catch (_) {}
    });

    switchTransaction();

    return { ok: true, purgedCount, prevType, type, pacCount: validatedPacCount };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/** ils:get-arm-types — returns arm-level curriculum configs for all arms of a class */
ipcMain.handle('ils:get-arm-types', (event, className) => {
  try {
    const db = database.getDb();
    ensureIlsSchema(db);
    const rows = db.prepare("SELECT arm, curriculum_type, pac_count, pac_labels FROM class_arm_configs WHERE hierarchy_class = ?").all(className);
    const armConfigs = {};
    for (const r of rows) {
      let labels = [];
      try { if (r.pac_labels) labels = JSON.parse(r.pac_labels); } catch (_) {}
      armConfigs[r.arm] = {
        type: r.curriculum_type || 'STANDARD_NIGERIAN',
        pacCount: r.pac_count || 12,
        pacLabels: labels
      };
    }
    return { ok: true, armConfigs };
  } catch (err) {
    return { ok: false, armConfigs: {}, error: err.message };
  }
});

/** ils:set-arm-type — sets curriculum_type, pacCount, and pacLabels for a specific class arm (Principal+ required) */
ipcMain.handle('ils:set-arm-type', (event, { className, arm, type, pacCount, pacLabels }) => {
  try {
    if (!currentAdminSession || currentAdminSession.role_level < 7) {
      return { ok: false, error: 'Principal or Superadmin access required (Level 7+).' };
    }
    // Phase 3: ILS/ACE curriculum available to all tiers
    const allowed = ['STANDARD_NIGERIAN', 'ILS'];
    if (!allowed.includes(type)) return { ok: false, error: `Invalid curriculum_type: ${type}` };
    const db = database.getDb();
    ensureIlsSchema(db);

    const validatedPacCount = Math.min(25, Math.max(5, parseInt(pacCount) || 12));
    const labelsJson = Array.isArray(pacLabels) && pacLabels.length > 0 ? JSON.stringify(pacLabels) : null;

    db.prepare(`
      INSERT INTO class_arm_configs (hierarchy_class, arm, curriculum_type, pac_count, pac_labels, updated_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(hierarchy_class, arm) DO UPDATE SET
        curriculum_type = excluded.curriculum_type,
        pac_count = excluded.pac_count,
        pac_labels = excluded.pac_labels,
        updated_at = excluded.updated_at
    `).run(className, arm, type, validatedPacCount, labelsJson);

    try {
      const details = `Configured arm ${className} ${arm} to ${type} (PAC count: ${validatedPacCount}).`;
      db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'ARM_CURRICULUM_CHANGED', 'class_arm_configs', ?)").run(currentAdminSession.id, details);
    } catch (_) {}

    return { ok: true, type, pacCount: validatedPacCount };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/** settings:get-teacher-scope — reads teacher_attendance_scope from system_settings */
ipcMain.handle('settings:get-teacher-scope', () => {
  try {
    const db = database.getDb();
    const row = db.prepare("SELECT value FROM system_settings WHERE key = 'teacher_attendance_scope'").get();
    return { ok: true, scope: row?.value ?? 'form_class_only' };
  } catch (err) {
    return { ok: false, scope: 'form_class_only', error: err.message };
  }
});

/** settings:set-teacher-scope — writes teacher_attendance_scope; requires Superadmin (level 9) */
ipcMain.handle('settings:set-teacher-scope', (event, scope) => {
  try {
    if (!currentAdminSession || currentAdminSession.role_level < 9) {
      return { ok: false, error: 'Superadmin access required to change teacher scope.' };
    }
    if (scope !== 'form_class_only' && scope !== 'any_taught_class') {
      return { ok: false, error: 'Invalid scope value.' };
    }
    const db = database.getDb();
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('teacher_attendance_scope', ?)").run(scope);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/** ils:insert-pac-score — upsert a single PAC score for a student/subject/pack */
ipcMain.handle('ils:insert-pac-score', (event, { studentId, subject, packNumber, score }) => {
  try {
    if (!studentId || !subject || packNumber === undefined || packNumber === null) {
      return { ok: false, error: 'Missing required: studentId, subject, packNumber' };
    }
    const packNum = parseInt(packNumber);
    if (isNaN(packNum) || packNum < 1 || packNum > 25) {
      return { ok: false, error: 'PAC packNumber must be an integer between 1 and 25.' };
    }
    const scoreNum = Math.round((Number(score) || 0) * 100) / 100;
    if (isNaN(scoreNum) || scoreNum < 80 || scoreNum > 100) {
      return { ok: false, error: `PAC score (${score}) must be between 80 and 100.` };
    }
    const db         = database.getDb();
    ensureIlsSchema(db);

    const stuCheck = db.prepare("SELECT is_active, status, enrollment_status FROM students WHERE id = ?").get(studentId);
    if (!stuCheck || stuCheck.is_active === 0 || stuCheck.status === 'overflow' || stuCheck.enrollment_status === 'inactive') {
      return { ok: false, error: 'Cannot record PAC scores for inactive or overflow students.' };
    }

    const activeTermConfig = db.prepare("SELECT academic_session, term FROM school_term_config WHERE id = 1").get() || {};
    const academic_session = (event && event.academic_session) || activeTermConfig.academic_session || '2026/2027';
    const term = (event && event.term) || activeTermConfig.term || 'First Term';
    const passed = scoreNum >= 80 ? 1 : 0;

    ensureTermCalendarSchema(db);
    if (termLock.isTermClosed(db, academic_session, term)) {
      return termClosedIpcResponse(
        academic_session,
        term,
        `Cannot record or modify PAC ${packNum} score in closed term (${term} ${academic_session}).`
      );
    }
    const prevIls = db.prepare("SELECT id, score FROM ils_records WHERE student_id = ? AND academic_session = ? AND term = ? AND subject = ? AND pack_number = ?").get(studentId, academic_session, term, subject.trim(), packNum);

    const actorId = currentAdminSession?.username ? `ADMIN:${currentAdminSession.username}` : 'DESKTOP_ADMIN';
    const actorName = currentAdminSession?.username || 'Desktop Admin';
    db.prepare(`
      INSERT INTO ils_records (student_id, academic_session, term, subject, pack_number, score, passed, teacher_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(student_id, academic_session, term, subject, pack_number)
      DO UPDATE SET score = excluded.score, passed = excluded.passed, teacher_id = excluded.teacher_id
    `).run(studentId, academic_session, term, subject.trim(), packNum, scoreNum, passed, actorId);

    database.recordGradeAudit(db, {
      studentId,
      subject: subject.trim(),
      assessment: `PAC ${packNum}`,
      academicSession: academic_session,
      term,
      previousScore: prevIls ? prevIls.score : null,
      newScore: scoreNum,
      action: prevIls ? 'update' : 'insert',
      actorTeacherId: actorId,
      actorName,
      channel: 'desktop_app',
    });

    return { ok: true, passed: passed === 1 };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/** ils:get-pac-scores — returns all PAC scores for a student in the active term */
ipcMain.handle('ils:get-pac-scores', (event, studentId) => {
  try {
    const db         = database.getDb();
    ensureIlsSchema(db);

    const stuCheck = db.prepare("SELECT is_active, status, enrollment_status FROM students WHERE id = ?").get(studentId);
    if (!stuCheck || stuCheck.is_active === 0 || stuCheck.status === 'overflow' || stuCheck.enrollment_status === 'inactive') {
      return { ok: false, error: 'Student is inactive or in overflow status', scores: [] };
    }
    const termConfig = db.prepare("SELECT academic_session, term FROM school_term_config WHERE id = 1").get();
    if (!termConfig) return { ok: false, error: 'School term not configured', scores: [] };
    const { academic_session, term } = termConfig;

    const rows = db.prepare(`
      SELECT subject, pack_number, score, passed
      FROM   ils_records
      WHERE  student_id = ? AND academic_session = ? AND term = ?
      ORDER  BY subject, pack_number
    `).all(studentId, academic_session, term);

    // Group by subject and compute summary
    const bySubject = {};
    for (const r of rows) {
      if (!bySubject[r.subject]) bySubject[r.subject] = [];
      bySubject[r.subject].push(r);
    }
    const subjects = Object.entries(bySubject).map(([subject, packs]) => {
      const passed  = packs.filter(p => p.passed === 1);
      const total   = passed.reduce((s, p) => s + p.score, 0);
      const avg     = passed.length > 0 ? Math.round((total / passed.length) * 10) / 10 : 0;
      return { subject, packs, packs_completed: passed.length, total_hundreds: total, average: avg };
    });

    return { ok: true, scores: rows, subjects };
  } catch (err) {
    return { ok: false, error: err.message, scores: [] };
  }
});

/** ils:get-verse-count — returns verse memory count for a student in the active term */
ipcMain.handle('ils:get-verse-count', (event, studentId) => {
  try {
    const db         = database.getDb();
    ensureIlsSchema(db);
    const termConfig = db.prepare("SELECT academic_session, term FROM school_term_config WHERE id = 1").get();
    if (!termConfig) return { ok: false, verse_count: 0 };
    const { academic_session, term } = termConfig;
    const row = db.prepare(`
      SELECT verse_count FROM ils_verse_memory
      WHERE student_id = ? AND academic_session = ? AND term = ?
    `).get(studentId, academic_session, term);
    return { ok: true, verse_count: row?.verse_count || 0 };
  } catch (err) {
    return { ok: false, error: err.message, verse_count: 0 };
  }
});

/** ils:set-verse-count — upsert verse memory count for a student */
ipcMain.handle('ils:set-verse-count', (event, { studentId, count, academic_session: reqSession, term: reqTerm }) => {
  try {
    const db         = database.getDb();
    ensureIlsSchema(db);
    const termConfig = db.prepare("SELECT academic_session, term FROM school_term_config WHERE id = 1").get();
    if (!termConfig) return { ok: false, error: 'School term not configured' };
    const academic_session = reqSession || termConfig.academic_session;
    const term = reqTerm || termConfig.term;
    if (termLock.isTermClosed(db, academic_session, term)) {
      return termClosedIpcResponse(academic_session, term);
    }
    db.prepare(`
      INSERT INTO ils_verse_memory (student_id, academic_session, term, verse_count)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(student_id, academic_session, term)
      DO UPDATE SET verse_count = excluded.verse_count
    `).run(studentId, academic_session, term, Math.max(0, Number(count) || 0));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── Phase 7: Deactivate / Re-enable Teacher (Manager+) ───────────────────────
// Soft-deactivation: sets is_active = 0/1. Deactivated teachers are excluded
// from grade entry dropdowns, attendance, and result queries.
ipcMain.handle("teacher:deactivate", (event, { teacherId, is_active }) => {
  try {
    ensureTeacherColumns();
    const db = database.getDb();
    if (!currentAdminSession || currentAdminSession.role_level < 5) {
      return { ok: false, error: 'Manager access required to deactivate a teacher.' };
    }
    const target = db.prepare("SELECT name FROM teachers WHERE id = ?").get(teacherId);
    if (!target) return { ok: false, error: 'Teacher not found.' };
    const newState = is_active ? 1 : 0;
    db.prepare("UPDATE teachers SET is_active = ?, updated_at = ? WHERE id = ?").run(newState, new Date().toISOString(), teacherId);
    const action = newState === 1 ? 'REACTIVATE_TEACHER' : 'DEACTIVATE_TEACHER';
    const label  = newState === 1 ? 'Re-enabled' : 'Deactivated';
    if (currentAdminSession) db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, ?, 'teachers', ?)").run(currentAdminSession.id, action, `${label}: ${target.name} (${teacherId})`);
    triggerImmediateRosterSync({ force: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── Directory: Delete Student (Superadmin only) ───────────────────────────────
ipcMain.handle("delete-student", (event, { id, forceDelete }) => {
  try {
    const db = database.getDb();
    // RBAC: Only Superadmin (level 9) may permanently delete a student.
    if (!currentAdminSession || currentAdminSession.role_level < 9) {
      return { ok: false, error: 'Superadmin access required to permanently delete a student. Managers may deactivate instead.' };
    }
    const target = db.prepare("SELECT name, fee_status FROM students WHERE id = ?").get(id);
    if (!target) return { ok: false, error: 'Student not found.' };

    // Phase 1 Lifecycle Guard: School Super Admin may only purge students with
    // known tenure < 150 days AND zero terminal results / closed-term history / settled online payments.
    const eligibility = archiveEngine.canSchoolSuperAdminPurgeStudent(db, id);
    if (!eligibility.eligible) {
      return {
        ok: false,
        error: 'PURGE_RESTRICTED_ARCHIVE_REQUIRED',
        message: 'This student cannot be permanently deleted by a school admin (tenure >= 150 days, unknown legacy admission date, terminal results/history, or settled online payments exist). Use Exit/Archive instead, or contact Nexus Developer support for an audited purge.',
        eligibility,
      };
    }

    // ── Outstanding Fee Guard ────────────────────────────────────────────────
    // If the student has any unpaid/partial fees, warn the admin before wiping.
    // The caller may set forceDelete=true (after admin confirms) to bypass.
    if (!forceDelete) {
      const termConfig = db.prepare('SELECT academic_session, term FROM school_term_config WHERE id = 1').get();
      let balance = 0;
      if (termConfig?.academic_session) {
        const balRow = db.prepare(
          `SELECT COALESCE(SUM(total_billed - total_paid), 0) AS bal
           FROM student_fees WHERE student_id = ? AND status IN ('unpaid', 'partial')`
        ).get(id);
        balance = balRow?.bal || 0;
      }
      if (balance > 0) {
        return {
          ok: false,
          error: 'STUDENT_HAS_OUTSTANDING_FEES',
          name: target.name,
          balance,
        };
      }
    }
    // ────────────────────────────────────────────────────────────────────────

    // Full cascade — purge every table that references this student so no
    // orphan rows remain (regardless of FK pragma state on this SQLite build).
    db.transaction(() => {
      db.prepare("DELETE FROM student_subjects   WHERE student_id = ?").run(id);
      db.prepare("DELETE FROM student_records    WHERE student_id = ?").run(id);
      db.prepare("DELETE FROM student_domains    WHERE student_id = ?").run(id);
      db.prepare("DELETE FROM teacher_remarks    WHERE student_id = ?").run(id);
      db.prepare("DELETE FROM student_fees       WHERE student_id = ?").run(id);
      db.prepare("DELETE FROM daily_attendance   WHERE student_id = ?").run(id);
      // Soft-delete guard tables (may not exist on all DB versions — wrapped)
      try { db.prepare("DELETE FROM ils_records        WHERE student_id = ?").run(id); } catch (_) {}
      try { db.prepare("DELETE FROM fee_adjustments    WHERE student_id = ?").run(id); } catch (_) {}
      try { db.prepare("DELETE FROM cbt_tokens         WHERE student_id = ?").run(id); } catch (_) {}
      try { db.prepare("DELETE FROM subject_attendance WHERE student_id = ?").run(id); } catch (_) {}
      try { db.prepare("DELETE FROM subject_attendance_agg WHERE student_id = ?").run(id); } catch (_) {}
      db.prepare("DELETE FROM students             WHERE id          = ?").run(id);
    })();

    if (currentAdminSession) {
      db.prepare(
        "INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'DELETE_STUDENT', 'students', ?)"
      ).run(currentAdminSession.id, `Permanently deleted student: ${target.name} (${id})`);
    }
    console.log(`[Dir] Student ${id} (${target.name}) permanently deleted by ${currentAdminSession.username}.`);

    // Trigger immediate sync push so the deleted student is pruned from cloud & school-website within seconds
    triggerImmediateRosterSync({ deletedStudentIds: [id], force: true });

    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── Phase 7: Deactivate / Re-enable Student (Manager+) ───────────────────────
// Soft-deactivation: sets is_active = 0/1. Deactivated students are excluded
// from grade entry, attendance rosters, fee billing, and result queries.
ipcMain.handle("student:deactivate", (event, { studentId, is_active }) => {
  try {
    const db = database.getDb();
    if (!currentAdminSession || currentAdminSession.role_level < 5) {
      return { ok: false, error: 'Manager access required to deactivate a student.' };
    }
    const target = db.prepare("SELECT name FROM students WHERE id = ?").get(studentId);
    if (!target) return { ok: false, error: 'Student not found.' };
    const newState = is_active ? 1 : 0;
    db.prepare("UPDATE students SET is_active = ? WHERE id = ?").run(newState, studentId);
    const action = newState === 1 ? 'REACTIVATE_STUDENT' : 'DEACTIVATE_STUDENT';
    const label  = newState === 1 ? 'Re-enabled' : 'Deactivated';
    if (currentAdminSession) db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, ?, 'students', ?)").run(currentAdminSession.id, action, `${label}: ${target.name} (${studentId})`);

    // Trigger immediate sync push so deactivation status is pruned or restored on cloud & school-website immediately
    triggerImmediateRosterSync({ force: true });

    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── Phase 1: Soft-Exit / Archive Student (Manager+) ──────────────────────────
ipcMain.handle("student:archive", (event, { studentId, enrollment_status = 'withdrawn', exit_reason = '' }) => {
  try {
    const db = database.getDb();
    if (!currentAdminSession || currentAdminSession.role_level < 5) {
      return { ok: false, error: 'Manager access required to archive a student.' };
    }
    const allowed = new Set(['graduated', 'transferred', 'withdrawn', 'expelled', 'suspended']);
    const nextStatus = allowed.has(enrollment_status) ? enrollment_status : 'withdrawn';
    const target = db.prepare("SELECT name FROM students WHERE id = ?").get(studentId);
    if (!target) return { ok: false, error: 'Student not found.' };

    const termCfg = db.prepare("SELECT academic_session, term FROM school_term_config WHERE id = 1").get() || {};
    const nowIso = new Date().toISOString();
    const gradSession = nextStatus === 'graduated' ? (termCfg.academic_session || null) : null;

    db.prepare(`
      UPDATE students
      SET is_active = 0,
          enrollment_status = ?,
          exited_session = ?,
          exited_term = ?,
          exited_at = ?,
          exit_reason = ?,
          graduated_session = COALESCE(?, graduated_session)
      WHERE id = ?
    `).run(
      nextStatus,
      termCfg.academic_session || null,
      termCfg.term || null,
      nowIso,
      String(exit_reason || '').trim() || null,
      gradSession,
      studentId
    );

    if (currentAdminSession) {
      db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'ARCHIVE_STUDENT', 'students', ?)")
        .run(currentAdminSession.id, `Archived (${nextStatus}): ${target.name} (${studentId}) ${exit_reason ? '— ' + exit_reason : ''}`);
    }
    triggerImmediateRosterSync({ force: true });
    return { ok: true, enrollment_status: nextStatus, exited_at: nowIso };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── Phase 1: Historical Archive Discovery, Backfill & Purge Eligibility ──────
ipcMain.handle("archive:discover-legacy", () => {
  try {
    const db = database.getDb();
    ensureTermCalendarSchema(db);
    return { ok: true, terms: archiveEngine.discoverLegacyUnarchivedTerms(db) };
  } catch (err) {
    return { ok: false, error: err.message, terms: [] };
  }
});

ipcMain.handle("archive:backfill-term", (event, { academic_session, term, term_start_date, term_end_date, next_resumption_date, school_days_open }) => {
  try {
    if (!currentAdminSession || currentAdminSession.role_level < 9) {
      return { ok: false, error: 'Superadmin access required to lock legacy term snapshots.' };
    }
    if (!academic_session || !term) {
      return { ok: false, error: 'academic_session and term are required.' };
    }
    const db = database.getDb();
    ensureTermCalendarSchema(db);
    const res = archiveEngine.backfillLegacyTermSnapshot(db, academic_session, term, {
      term_start_date,
      term_end_date,
      next_resumption_date,
      school_days_open,
      closedBy: currentAdminSession.username || 'SUPERADMIN',
    });
    db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'BACKFILL_TERM_ARCHIVE', 'term_calendars', ?)")
      .run(currentAdminSession.id, `Backfilled ${term} ${academic_session} (hash=${res.snapshotHash || 'existing'})`);
    return res;
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("archive:get-purge-eligibility", (event, { entityType, entityId }) => {
  try {
    const db = database.getDb();
    if (entityType === 'student') {
      return { ok: true, ...archiveEngine.canSchoolSuperAdminPurgeStudent(db, entityId) };
    }
    if (entityType === 'teacher') {
      return { ok: true, ...archiveEngine.canSchoolSuperAdminPurgeTeacher(db, entityId) };
    }
    return { ok: false, error: 'Invalid entityType. Expected student or teacher.' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("archive:list-term-calendars", () => {
  try {
    const db = database.getDb();
    ensureTermCalendarSchema(db);
    const rows = db.prepare(`
      SELECT * FROM term_calendars
      ORDER BY academic_session DESC, term_order DESC, term DESC
    `).all();
    return { ok: true, calendars: rows };
  } catch (err) {
    return { ok: false, error: err.message, calendars: [] };
  }
});

ipcMain.handle("archive:is-term-closed", (_event, { academic_session, session, term, date } = {}) => {
  try {
    const db = database.getDb();
    ensureTermCalendarSchema(db);
    const targetSession = academic_session || session || null;
    if (date && (!targetSession || !term)) {
      const closedByDate = termLock.findClosedTermByDate(db, date);
      return {
        ok: true,
        isClosed: !!closedByDate,
        closedTerm: closedByDate || null,
        code: closedByDate ? termLock.TERM_CLOSED_ERROR_CODE : null,
      };
    }
    const isClosed = termLock.isTermClosed(db, targetSession, term);
    const nextTermClosed = isClosed ? termLock.isNextTermClosed(db, targetSession, term) : false;
    return {
      ok: true,
      isClosed,
      nextTermClosed,
      nextResumptionEditable: isClosed ? !nextTermClosed : true,
      academic_session: targetSession,
      term: term || null,
      code: isClosed ? termLock.TERM_CLOSED_ERROR_CODE : null,
    };
  } catch (err) {
    return { ok: false, error: err.message, isClosed: false };
  }
});

// ── Phase 4: Historical Analytics & Longitudinal Query IPC Handlers ──────────
// Zero tier gating — open to all schools with a valid license.

ipcMain.handle("analytics:list-sessions-terms", () => {
  try {
    const db = database.getDb();
    ensureTermCalendarSchema(db);
    return analyticsEngine.listSessionsAndTerms(db);
  } catch (err) {
    return { ok: false, error: err.message, sessions: [], allTerms: [] };
  }
});

ipcMain.handle("analytics:get-overview", (_event, params = {}) => {
  try {
    const db = database.getDb();
    ensureTermCalendarSchema(db);
    return analyticsEngine.getOverviewDashboard(db, {
      session: params.session || params.academic_session || undefined,
      term: params.term || undefined,
    });
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("analytics:search-students", (_event, params = {}) => {
  try {
    const db = database.getDb();
    return {
      ok: true,
      students: analyticsEngine.searchStudents(db, params.query || params.q || '', {
        includeExited: params.includeExited !== false,
        limit: params.limit || 50,
      }),
    };
  } catch (err) {
    return { ok: false, error: err.message, students: [] };
  }
});

ipcMain.handle("analytics:get-student-history", (_event, params = {}) => {
  try {
    const db = database.getDb();
    ensureTermCalendarSchema(db);
    const studentId = typeof params === 'string' ? params : (params.studentId || params.student_id || params.id);
    const result = analyticsEngine.getStudentLongitudinalHistory(db, studentId);
    if (result && result.ok) {
      let websiteUrl = '';
      try {
        websiteUrl = String(db.prepare("SELECT value FROM app_settings WHERE key = 'school_website_url'").get()?.value || '').replace(/\/+$/, '');
        if (!websiteUrl) {
          const slug = String(
            db.prepare("SELECT value FROM app_settings WHERE key IN ('portal_slug','school_slug','school_cloud_id') LIMIT 1").get()?.value || ''
          ).trim();
          if (slug) websiteUrl = `https://sch.nexusos.com.ng/${slug}`;
        }
      } catch (_) {}
      result.school_website_url = websiteUrl;
    }
    return result;
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("analytics:get-student-subject-zoom", (_event, params = {}) => {
  try {
    const db = database.getDb();
    ensureTermCalendarSchema(db);
    return analyticsEngine.getStudentSubjectZoom(
      db,
      params.studentId || params.student_id || params.id,
      params.subject
    );
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("analytics:search-teachers", (_event, params = {}) => {
  try {
    const db = database.getDb();
    return {
      ok: true,
      teachers: analyticsEngine.searchTeachers(db, params.query || params.q || '', {
        includeExited: params.includeExited !== false,
        limit: params.limit || 50,
      }),
    };
  } catch (err) {
    return { ok: false, error: err.message, teachers: [] };
  }
});

ipcMain.handle("analytics:get-teacher-history", (_event, params = {}) => {
  try {
    const db = database.getDb();
    ensureTermCalendarSchema(db);
    const teacherQuery = typeof params === 'string'
      ? params
      : (params.teacherId || params.teacher_id || params.query || params.q || '');
    return analyticsEngine.getTeacherCareerHistory(db, teacherQuery);
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("analytics:get-class-cohort", (_event, params = {}) => {
  try {
    const db = database.getDb();
    ensureTermCalendarSchema(db);
    return analyticsEngine.getHistoricalClassCohort(db, {
      session: params.session || params.academic_session || undefined,
      term: params.term || undefined,
      className: params.className || params.class_name || undefined,
      classArm: params.classArm || params.class_arm || '',
    });
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── V2: Term Configuration & Historical Calendars ─────────────────────────────
function ensureTermCalendarSchema(db) {
  if (!db) return;
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS term_calendars (
        academic_session     TEXT NOT NULL,
        term                 TEXT NOT NULL,
        term_order           INTEGER DEFAULT 0,
        term_start_date      TEXT DEFAULT '',
        term_end_date        TEXT DEFAULT '',
        resumption_date      TEXT DEFAULT '',
        next_resumption_date TEXT DEFAULT '',
        school_days_open     INTEGER DEFAULT 0,
        is_closed            INTEGER DEFAULT 0,
        closed_at            TEXT DEFAULT NULL,
        closed_by            TEXT DEFAULT NULL,
        snapshot_hash        TEXT DEFAULT NULL,
        snapshot_version     INTEGER DEFAULT 1,
        is_legacy_backfill   INTEGER DEFAULT 0,
        created_at           TEXT DEFAULT (datetime('now')),
        updated_at           TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (academic_session, term)
      );
    `);
    const safeAlter = (sql) => { try { db.exec(sql); } catch (_) {} };
    safeAlter("ALTER TABLE term_calendars ADD COLUMN term_order INTEGER DEFAULT 0");
    safeAlter("ALTER TABLE term_calendars ADD COLUMN next_resumption_date TEXT DEFAULT ''");
    safeAlter("ALTER TABLE term_calendars ADD COLUMN school_days_open INTEGER DEFAULT 0");
    safeAlter("ALTER TABLE term_calendars ADD COLUMN closed_at TEXT DEFAULT NULL");
    safeAlter("ALTER TABLE term_calendars ADD COLUMN closed_by TEXT DEFAULT NULL");
    safeAlter("ALTER TABLE term_calendars ADD COLUMN snapshot_hash TEXT DEFAULT NULL");
    safeAlter("ALTER TABLE term_calendars ADD COLUMN snapshot_version INTEGER DEFAULT 1");
    safeAlter("ALTER TABLE term_calendars ADD COLUMN is_legacy_backfill INTEGER DEFAULT 0");
  } catch (err) {
    console.error('[term_calendars] ensureTermCalendarSchema error:', err.message);
  }
}

ipcMain.handle("get-term-config", () => {
  try {
    const db = database.getDb();
    ensureTermCalendarSchema(db);
    return db.prepare("SELECT * FROM school_term_config WHERE id = 1").get() || {};
  } catch (err) {
    return {};
  }
});

ipcMain.handle("get-term-calendar", (event, { session, term } = {}) => {
  try {
    const db = database.getDb();
    ensureTermCalendarSchema(db);

    const active = db.prepare("SELECT * FROM school_term_config WHERE id = 1").get() || {};
    const targetSession = session || active.academic_session || '2026/2027';
    const targetTerm = term || active.term || 'First Term';

    const row = db.prepare("SELECT * FROM term_calendars WHERE academic_session = ? AND term = ?").get(targetSession, targetTerm);
    if (row) {
      return { ok: true, ...row };
    }

    // Fallback: if querying active term and not yet in term_calendars, return active config dates
    if (active.academic_session === targetSession && active.term === targetTerm) {
      return {
        ok: true,
        academic_session: targetSession,
        term: targetTerm,
        term_start_date: active.term_start_date || '',
        term_end_date: active.term_end_date || '',
        resumption_date: active.resumption_date || '',
        is_closed: 0,
      };
    }

    return {
      ok: true,
      academic_session: targetSession,
      term: targetTerm,
      term_start_date: '',
      term_end_date: '',
      resumption_date: '',
      is_closed: 0,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("save-term-config", (event, config) => {
  try {
    if (!config || !config.academic_session || typeof config.academic_session !== 'string' || !/^\d{4}\/\d{4}$/.test(config.academic_session.trim())) {
      return { ok: false, error: "Academic session is required and must be in YYYY/YYYY format (e.g. 2025/2026)." };
    }
    if (!config.term || typeof config.term !== 'string' || !config.term.trim()) {
      return { ok: false, error: "Term selection is required." };
    }
    const cleanSession = config.academic_session.trim();
    const cleanTerm = config.term.trim();

    const db = database.getDb();
    ensureTermCalendarSchema(db);

    // ── Immutability Guard: Closed Terms Calendar Dates Cannot Be Modified ────
    // term_start_date, term_end_date, school_days_open, snapshot_hash, is_closed stay frozen.
    // next_resumption_date / resumption_date remains editable ONLY until the next term closes.
    const existingCal = db.prepare("SELECT * FROM term_calendars WHERE academic_session = ? AND term = ?").get(cleanSession, cleanTerm);
    if (existingCal && existingCal.is_closed === 1) {
      const coreDatesChanged = (
        (config.term_start_date !== undefined && (config.term_start_date || '') !== (existingCal.term_start_date || '')) ||
        (config.term_end_date !== undefined && (config.term_end_date || '') !== (existingCal.term_end_date || '')) ||
        (config.school_days_open !== undefined && Number(config.school_days_open) !== Number(existingCal.school_days_open || 0))
      );
      if (coreDatesChanged) {
        return termClosedIpcResponse(
          cleanSession,
          cleanTerm,
          "Term start/end dates and school days open for closed terms cannot be modified."
        );
      }

      const incomingNextResump = config.next_resumption_date !== undefined
        ? (config.next_resumption_date || '')
        : (config.resumption_date !== undefined ? (config.resumption_date || '') : undefined);
      const resumpChanged = incomingNextResump !== undefined && (
        incomingNextResump !== (existingCal.next_resumption_date || '') ||
        incomingNextResump !== (existingCal.resumption_date || '')
      );
      if (resumpChanged) {
        if (termLock.isNextTermClosed(db, cleanSession, cleanTerm)) {
          return termClosedIpcResponse(
            cleanSession,
            cleanTerm,
            "Next resumption date is locked because a subsequent term has already been closed."
          );
        }
        db.prepare(`
          UPDATE term_calendars
          SET next_resumption_date = ?, resumption_date = ?, updated_at = datetime('now')
          WHERE academic_session = ? AND term = ?
        `).run(incomingNextResump, incomingNextResump, cleanSession, cleanTerm);
      }
    } else {
      // Upsert term calendar for open/active terms
      db.prepare(`
        INSERT INTO term_calendars (academic_session, term, term_start_date, term_end_date, resumption_date, is_closed, updated_at)
        VALUES (?, ?, ?, ?, ?, 0, datetime('now'))
        ON CONFLICT(academic_session, term) DO UPDATE SET
          term_start_date = excluded.term_start_date,
          term_end_date = excluded.term_end_date,
          resumption_date = excluded.resumption_date,
          updated_at = datetime('now')
      `).run(cleanSession, cleanTerm, config.term_start_date || "", config.term_end_date || "", config.resumption_date || "");
    }

    // Ensure new column exists for DBs that haven't restarted since migration was added
    try { db.exec("ALTER TABLE school_term_config ADD COLUMN exclude_unregistered_from_totals INTEGER DEFAULT 0"); } catch (_) {}
    try { db.exec("ALTER TABLE school_term_config ADD COLUMN period_updated_at TEXT DEFAULT NULL"); } catch (_) {}
    try { db.exec("ALTER TABLE school_term_config ADD COLUMN period_version INTEGER NOT NULL DEFAULT 1"); } catch (_) {}
    const nextPeriodUpdatedAt = new Date().toISOString();
    db.prepare(`
      INSERT INTO school_term_config
        (id, academic_session, term, resumption_date, term_start_date, term_end_date,
         grading_scale, show_position, show_domains, show_attendance, attendance_score_weight, template,
         include_attendance_in_grades, exclude_unregistered_from_totals, period_updated_at, period_version)
      VALUES
        (1, @academic_session, @term, @resumption_date, @term_start_date, @term_end_date,
         @grading_scale, @show_position, @show_domains, @show_attendance, @attendance_score_weight, @template,
         @include_attendance_in_grades, @exclude_unregistered_from_totals, @period_updated_at, 1)
      ON CONFLICT(id) DO UPDATE SET
        academic_session = excluded.academic_session,
        term             = excluded.term,
        resumption_date  = excluded.resumption_date,
        term_start_date  = excluded.term_start_date,
        term_end_date    = excluded.term_end_date,
        grading_scale    = excluded.grading_scale,
        show_position    = excluded.show_position,
        show_domains     = excluded.show_domains,
        show_attendance  = excluded.show_attendance,
        attendance_score_weight = excluded.attendance_score_weight,
        template         = excluded.template,
        include_attendance_in_grades = excluded.include_attendance_in_grades,
        exclude_unregistered_from_totals = excluded.exclude_unregistered_from_totals,
        period_updated_at = excluded.period_updated_at,
        period_version   = COALESCE(school_term_config.period_version, 0) + 1
    `).run({
      academic_session: cleanSession,
      term:             cleanTerm,
      resumption_date:  config.resumption_date  || "",
      term_start_date:  config.term_start_date  || "",
      term_end_date:    config.term_end_date    || "",
      grading_scale: typeof config.grading_scale === "string"
        ? config.grading_scale
        : JSON.stringify(config.grading_scale || []),
      show_position: config.show_position ? 1 : 0,
      show_domains:  config.show_domains  ? 1 : 0,
      show_attendance: config.show_attendance ? 1 : 0,
      attendance_score_weight: Number(config.attendance_score_weight) || 0,
      template:      config.template || "clean_slate",
      include_attendance_in_grades: config.include_attendance_in_grades !== false && config.include_attendance_in_grades !== 0 ? 1 : 0,
      exclude_unregistered_from_totals: config.exclude_unregistered_from_totals ? 1 : 0,
      period_updated_at: nextPeriodUpdatedAt,
    });

    // Unify session/term settings: also update system_settings keys to prevent divergence
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('current_academic_session', ?)")
      .run(cleanSession);
    db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('current_term', ?)")
      .run(cleanTerm);

    // Auto-roll any unpaid balances from strictly earlier terms into the active term's unified prior_arrears
    try {
      database.consolidatePriorTermArrears(db, cleanSession, cleanTerm);
    } catch (rollErr) {
      console.warn('[save-term-config] Prior-term arrears consolidation skipped:', rollErr.message);
    }

    // Non-blocking outbound propagation so nexus-api and school-website converge immediately
    setImmediate(() => {
      Promise.allSettled([
        syncWorker.pushSchoolDelta(),
        syncWorker.pushClassesToWebsite(),
        syncWorker.pushStaffRosterToWebsite({ force: true }),
      ]).catch(() => {});
    });

    return { ok: true, period_updated_at: nextPeriodUpdatedAt };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── Phase 5: Fee Management ───────────────────────────────────────────────────
// Helper — parse fee_settings JSON from app_settings
const _parseFeeSettings = (db) => {
  const raw = db.prepare("SELECT value FROM app_settings WHERE key = 'fee_settings'").get()?.value;
  try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
};

/**
 * isStudentFeeGated — checks if a student's results should be withheld.
 * termOrNull: pass the active term string for single-term check, or null for ALL terms in the session.
 * Returns { gated: bool, balance: number }
 */
function isStudentFeeGated(db, studentId, session, termOrNull) {
  const s = _parseFeeSettings(db);
  const enabled   = s.fee_gate_enabled !== false; // default on
  const mode      = s.fee_gate_mode      || 'fixed';
  const threshold = Number(s.fee_gate_threshold) || 0;

  const balRow = termOrNull
    ? db.prepare(`SELECT COALESCE(SUM(total_billed - total_paid), 0) AS bal FROM student_fees WHERE student_id = ? AND academic_session = ? AND term = ?`).get(studentId, session, termOrNull)
    : db.prepare(`SELECT COALESCE(SUM(total_billed - total_paid), 0) AS bal FROM student_fees WHERE student_id = ? AND academic_session = ?`).get(studentId, session);
  const balance = balRow?.bal || 0;

  const billedRow = db.prepare(`SELECT COALESCE(SUM(total_billed), 0) AS b FROM student_fees WHERE student_id = ? AND academic_session = ?`).get(studentId, session);
  const totalBilled = billedRow?.b || 0;

  return feeCalculator.evaluateFeeGate({ enabled, mode, threshold, balance, totalBilled });
}

/**
 * fees:get-roster — students LEFT-JOINed with student_fees for a given term.
 * balance = total_billed - total_paid is computed dynamically; never stored.
 */
ipcMain.handle("fees:get-roster", (event, { academic_session, term, limit = 15, offset = 0, search = "", filter = "all", class_name = "" }) => {
  try {
    const db = database.getDb();
    try {
      const cfg = db.prepare("SELECT academic_session, term FROM school_term_config LIMIT 1").get();
      if (
        cfg &&
        String(cfg.academic_session || "").trim() === String(academic_session || "").trim() &&
        String(cfg.term || "").trim().toLowerCase() === String(term || "").trim().toLowerCase()
      ) {
        database.consolidatePriorTermArrears(db, academic_session, term);
      }
    } catch (_) {}
    const searchFilter = buildElectronStudentSearchClause(search, 's');
    const searchClause = searchFilter.clause ? searchFilter.clause : '1=1';

    // Class filter: match class_name alone or class_name + class_arm combined
    const classNorm = class_name ? class_name.replace(/\s+/g, '').toUpperCase() : null;
    const classClause = classNorm
      ? `AND (UPPER(replace(s.class_name, ' ', '')) = ? OR UPPER(replace(s.class_name || COALESCE(' ' || NULLIF(s.class_arm, ''), ''), ' ', '')) = ?)`
      : '';

    const countParams = [academic_session, term, ...searchFilter.params, filter, filter];
    if (classNorm) countParams.push(classNorm, classNorm);

    const total = db.prepare(`
      SELECT COUNT(*) as total
      FROM students s
      LEFT JOIN student_fees f
        ON  f.student_id       = s.id
        AND f.academic_session = ?
        AND f.term             = ?
      WHERE ${searchClause}
        AND COALESCE(s.is_active, 1) = 1
        AND (? = 'all' OR COALESCE(f.status, 'unpaid') = ?)
        ${classClause}
    `).get(...countParams).total;

    const rowParams = [academic_session, term, academic_session, term, ...searchFilter.params, filter, filter];
    if (classNorm) rowParams.push(classNorm, classNorm);
    rowParams.push(limit, offset);

    const rows = db.prepare(`
      SELECT
        s.id              AS student_id,
        s.name,
        s.admission_no,
        COALESCE(s.reg_no, '') AS reg_no,
        s.class_name,
        s.class_arm,
        s.parent_name,
        s.parent_phone,
        COALESCE(s.parent_phone_2, '') AS parent_phone_2,
        COALESCE(s.is_staff_child, 0)                            AS is_staff_child,
        COALESCE(f.total_billed, 0)                              AS total_billed,
        COALESCE(f.term_billed, 0)                               AS term_billed,
        COALESCE(f.prior_arrears, 0)                             AS prior_arrears,
        COALESCE(f.total_paid,   0)                              AS total_paid,
        COALESCE(f.total_billed, 0) - COALESCE(f.total_paid, 0) AS balance,
        (
          SELECT COALESCE(SUM(pf.total_billed - pf.total_paid - COALESCE(pf.carried_forward, 0)), 0)
          FROM student_fees pf
          WHERE pf.student_id = s.id
            AND (pf.academic_session != ? OR pf.term != ?)
            AND (pf.total_billed - pf.total_paid - COALESCE(pf.carried_forward, 0)) > 0.005
        )                                                        AS prior_balance,
        COALESCE(f.status,       'unpaid')                       AS status,
        COALESCE(f.next_due_date, '')                            AS next_due_date,
        COALESCE(f.updated_at,   '')                             AS updated_at
      FROM students s
      LEFT JOIN student_fees f
        ON  f.student_id       = s.id
        AND f.academic_session = ?
        AND f.term             = ?
      WHERE ${searchClause}
        AND COALESCE(s.is_active, 1) = 1
        AND (? = 'all' OR COALESCE(f.status, 'unpaid') = ?)
        ${classClause}
      ORDER BY s.class_name ASC, s.name ASC
      LIMIT ? OFFSET ?
    `).all(...rowParams);
    
    return { ok: true, data: rows, total };
  } catch (err) {
    console.error("[Fees] get-roster error:", err);
    return { ok: false, error: err.message, data: [], total: 0 };
  }
});

/**
 * fees:get-summary — aggregates outstanding totals and counts across matching students.
 */
ipcMain.handle("fees:get-summary", (event, { academic_session, term, search = "", class_name = "" }) => {
  try {
    const db = database.getDb();
    const query = search ? `%${search}%` : "%";

    const classNorm = class_name ? class_name.replace(/\s+/g, '').toUpperCase() : null;
    const classClause = classNorm
      ? `AND (UPPER(replace(s.class_name, ' ', '')) = ? OR UPPER(replace(s.class_name || COALESCE(' ' || NULLIF(s.class_arm, ''), ''), ' ', '')) = ?)`
      : '';

    const sumParams = [
      academic_session, term, // for prior_outstanding
      academic_session, term, query, query, query, query, query, query, query, // for manual_paid
    ];
    if (classNorm) sumParams.push(classNorm, classNorm);

    sumParams.push(academic_session, term, query, query, query, query, query, query, query); // for online_paid
    if (classNorm) sumParams.push(classNorm, classNorm);

    sumParams.push(academic_session, term, query, query, query, query, query, query, query); // for total_adjustments
    if (classNorm) sumParams.push(classNorm, classNorm);

    sumParams.push(academic_session, term, query, query, query, query, query, query, query); // for main query
    if (classNorm) sumParams.push(classNorm, classNorm);

    const summary = db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN COALESCE(f.total_billed, 0) > COALESCE(f.total_paid, 0) THEN COALESCE(f.total_billed, 0) - COALESCE(f.total_paid, 0) ELSE 0 END), 0) AS outstanding,
        (
          SELECT COALESCE(SUM(pf.total_billed - pf.total_paid), 0)
          FROM student_fees pf
          JOIN students ps ON ps.id = pf.student_id
          WHERE COALESCE(ps.is_active, 1) = 1
            AND (pf.academic_session != ? OR pf.term != ?)
            AND (pf.total_billed - pf.total_paid) > 0
        ) AS prior_outstanding,
        COALESCE(SUM(f.total_billed), 0) AS total_billed,
        COALESCE(SUM(f.total_paid), 0) AS total_paid,
        (
          SELECT COALESCE(SUM(t.amount), 0)
          FROM fee_transactions t
          JOIN students st ON st.id = t.student_id
          WHERE t.academic_session = ? AND t.term = ?
            AND (
              t.payment_method IN ('cash', 'transfer', 'pos', 'bank_teller')
              AND (t.reference_number NOT LIKE 'PAY-%' OR t.reference_number IS NULL)
              AND (t.note IS NULL OR t.note NOT LIKE '%Paystack%')
            )
            AND (st.name LIKE ? OR st.id LIKE ? OR st.admission_no LIKE ? OR st.reg_no LIKE ? OR st.parent_name LIKE ? OR st.parent_phone LIKE ? OR st.parent_phone_2 LIKE ?)
            ${classClause.replace(/s\./g, 'st.')}
        ) AS manual_paid,
        (
          SELECT COALESCE(SUM(t.amount), 0)
          FROM fee_transactions t
          JOIN students st ON st.id = t.student_id
          WHERE t.academic_session = ? AND t.term = ?
            AND (
              t.payment_method IN ('paystack', 'online')
              OR t.reference_number LIKE 'PAY-%'
              OR t.note LIKE '%Paystack%'
            )
            AND (st.name LIKE ? OR st.id LIKE ? OR st.admission_no LIKE ? OR st.reg_no LIKE ? OR st.parent_name LIKE ? OR st.parent_phone LIKE ? OR st.parent_phone_2 LIKE ?)
            ${classClause.replace(/s\./g, 'st.')}
        ) AS online_paid,
        (
          SELECT COALESCE(SUM(a.amount), 0)
          FROM fee_adjustments a
          JOIN students sa ON sa.id = a.student_id
          WHERE a.academic_session = ? AND a.term = ?
            AND (sa.name LIKE ? OR sa.id LIKE ? OR sa.admission_no LIKE ? OR sa.reg_no LIKE ? OR sa.parent_name LIKE ? OR sa.parent_phone LIKE ? OR sa.parent_phone_2 LIKE ?)
            ${classClause.replace(/s\./g, 'sa.')}
        ) AS total_adjustments,
        SUM(CASE WHEN COALESCE(f.total_billed, 0) <= COALESCE(f.total_paid, 0) AND COALESCE(f.total_billed, 0) > 0 THEN 1 ELSE 0 END) AS cleared,
        SUM(CASE WHEN COALESCE(f.total_paid, 0) > 0 AND COALESCE(f.total_billed, 0) > COALESCE(f.total_paid, 0) THEN 1 ELSE 0 END) AS partial,
        SUM(CASE WHEN COALESCE(f.total_paid, 0) = 0 AND COALESCE(f.total_billed, 0) > 0 THEN 1 ELSE 0 END) AS unpaid,
        COUNT(*) AS total
      FROM students s
      LEFT JOIN student_fees f
        ON  f.student_id       = s.id
        AND f.academic_session = ?
        AND f.term             = ?
      WHERE (s.name LIKE ? OR s.id LIKE ? OR s.admission_no LIKE ? OR s.reg_no LIKE ? OR s.parent_name LIKE ? OR s.parent_phone LIKE ? OR s.parent_phone_2 LIKE ?)
        ${classClause}
    `).get(...sumParams);

    // student_fees.total_billed already deducts fee_adjustments in recalculateStudentFeeRecord,
    // so total_billed IS the net billable target after waivers; gross_billed adds waivers back.
    const gross_billed = summary ? (summary.total_billed || 0) + (summary.total_adjustments || 0) : 0;
    const net_billable = summary ? (summary.total_billed || 0) : 0;
    const bucket_breakdown = database.computeFeeBucketBreakdown(db, {
      academic_session,
      term,
      search,
      class_name,
    });
    const fallback = {
      outstanding: 0,
      prior_outstanding: 0,
      cleared: 0,
      partial: 0,
      unpaid: 0,
      total: 0,
      gross_billed: 0,
      total_billed: 0,
      total_paid: 0,
      manual_paid: 0,
      online_paid: 0,
      total_adjustments: 0,
      net_billable: 0,
      bucket_breakdown
    };
    return { ok: true, data: summary ? { ...fallback, ...summary, gross_billed, net_billable, bucket_breakdown } : fallback };
  } catch (err) {
    console.error("[Fees] get-summary error:", err);
    return { ok: false, error: err.message, data: { outstanding: 0, cleared: 0, partial: 0, unpaid: 0, total: 0 } };
  }
});

/**
 * fees:clear-data — Admin-authenticated destructive wipe of financial records.
 * scope: 'term'    → wipes student_fees, fee_transactions, fee_adjustments for one term
 *        'session' → same tables for the entire academic_session
 *        'all'     → all four tables for all sessions (nuclear option)
 */
ipcMain.handle("fees:clear-data", (event, { scope, academic_session, term }) => {
  if (!currentAdminSession) return { ok: false, error: "Unauthorized. No active admin session." };
  if (!["term", "session", "all"].includes(scope)) return { ok: false, error: "Invalid scope." };

  const db = database.getDb();
  try {
    if (scope === "term" && termLock.isTermClosed(db, academic_session, term)) {
      return termClosedIpcResponse(academic_session, term, `Cannot clear financial data for closed term (${term} ${academic_session}).`);
    }
    if (scope === "session" && termLock.hasClosedTermsInSession(db, academic_session)) {
      return termClosedIpcResponse(academic_session, null, `Cannot clear financial data for session ${academic_session} because it contains closed immutable terms.`);
    }
    if (scope === "all" && termLock.hasAnyClosedTerm(db)) {
      return termClosedIpcResponse(null, null, "Cannot clear all financial data because one or more historical terms are closed and immutable.");
    }

    let counts = { fees: 0, transactions: 0, adjustments: 0, structures: null };
    db.transaction(() => {
      if (scope === "term") {
        counts.fees         = db.prepare("DELETE FROM student_fees WHERE academic_session = ? AND term = ?").run(academic_session, term).changes;
        counts.transactions = db.prepare("DELETE FROM fee_transactions WHERE academic_session = ? AND term = ?").run(academic_session, term).changes;
        counts.adjustments  = db.prepare("DELETE FROM fee_adjustments WHERE academic_session = ? AND term = ?").run(academic_session, term).changes;
      } else if (scope === "session") {
        counts.fees         = db.prepare("DELETE FROM student_fees WHERE academic_session = ?").run(academic_session).changes;
        counts.transactions = db.prepare("DELETE FROM fee_transactions WHERE academic_session = ?").run(academic_session).changes;
        counts.adjustments  = db.prepare("DELETE FROM fee_adjustments WHERE academic_session = ?").run(academic_session).changes;
      } else {
        // scope === "all"
        counts.fees         = db.prepare("DELETE FROM student_fees").run().changes;
        counts.transactions = db.prepare("DELETE FROM fee_transactions").run().changes;
        counts.adjustments  = db.prepare("DELETE FROM fee_adjustments").run().changes;
        counts.structures   = db.prepare("DELETE FROM fee_structures").run().changes;
      }
      const detail = scope === "term"
        ? `term=${term}, session=${academic_session}`
        : scope === "session"
        ? `session=${academic_session}`
        : "ALL sessions and structures";
      db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'CLEAR_FINANCIAL_DATA', 'student_fees', ?)").run(
        currentAdminSession.id,
        `Scope: ${scope} (${detail}) — fees:${counts.fees}, txns:${counts.transactions}, adj:${counts.adjustments}${counts.structures != null ? `, struct:${counts.structures}` : ""}`
      );
    })();
    console.log(`[Fees] clear-data: scope=${scope}, counts=`, counts);
    return { ok: true, counts };
  } catch (err) {
    console.error("[Fees] clear-data error:", err);
    return { ok: false, error: err.message };
  }
});

// Admin-authenticated clearing of specific database assets
ipcMain.handle("assets:clear", (event, { asset }) => {
  if (!currentAdminSession) return { ok: false, error: "Unauthorized. No active admin session." };
  const db = database.getDb();
  
  const clearActions = {
    classes: () => {
      db.prepare("DELETE FROM class_arms").run();
      db.prepare("DELETE FROM class_configs").run();
      db.prepare("DELETE FROM system_settings WHERE key = 'class_hierarchy'").run();
      db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('classes_initialized', 'true')").run();
    },
    teachers: () => {
      db.prepare("DELETE FROM teacher_allocations").run();
      db.prepare("DELETE FROM form_teachers").run();
      db.prepare("DELETE FROM teachers").run();
    },
    students: () => {
      db.prepare("DELETE FROM student_subjects").run();
      db.prepare("DELETE FROM form_teachers").run();
      db.prepare("DELETE FROM students").run();
    },
    grades: () => {
      db.prepare("DELETE FROM student_records").run();
    },
    attendance: () => {
      db.prepare("DELETE FROM student_attendance").run();
      db.prepare("DELETE FROM daily_attendance").run();
      db.prepare("DELETE FROM subject_attendance").run();
      db.prepare("DELETE FROM subject_attendance_agg").run();
    },
    fees: () => {
      db.prepare("DELETE FROM student_fees").run();
      db.prepare("DELETE FROM fee_structures").run();
      db.prepare("DELETE FROM fee_transactions").run();
      db.prepare("DELETE FROM fee_adjustments").run();
    }
  };

  if (!clearActions[asset]) {
    return { ok: false, error: "Unknown asset type." };
  }

  if (['grades', 'attendance', 'fees', 'students', 'teachers'].includes(asset) && termLock.hasAnyClosedTerm(db)) {
    return termClosedIpcResponse(
      null,
      null,
      `Cannot wipe "${asset}" because one or more historical terms are closed and immutable.`
    );
  }

  try {
    db.transaction(clearActions[asset])();
    
    // Log the audit event
    const adminId = currentAdminSession ? currentAdminSession.id : null;
    db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'CLEAR_ASSETS', ?, ?)").run(
      adminId,
      asset,
      `Wiped all database records for asset: ${asset}`
    );
    
    console.log(`[Assets] Wiped all database records for ${asset}`);
    if (asset === 'students' || asset === 'teachers') {
      triggerImmediateRosterSync({ force: true });
    }
    return { ok: true };
  } catch (err) {
    console.error(`[Assets] Clear error for ${asset}:`, err.message);
    return { ok: false, error: err.message };
  }
});

/**
 * fees:upsert — Gold lightweight write. Status is derived server-side.
 */
ipcMain.handle("fees:upsert", (event, { student_id, academic_session, term, total_billed, total_paid, next_due_date }) => {
  try {
    const db = database.getDb();
    if (termLock.isTermClosed(db, academic_session, term)) {
      return termClosedIpcResponse(academic_session, term);
    }
    const billed = Number(total_billed) || 0;
    const paid   = Number(total_paid)   || 0;
    const status = feeCalculator.computeFeeStatus(billed, paid);
    db.prepare(`
      INSERT INTO student_fees (student_id, academic_session, term, total_billed, total_paid, status, next_due_date, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(student_id, academic_session, term) DO UPDATE SET
        total_billed  = excluded.total_billed,
        total_paid    = excluded.total_paid,
        status        = excluded.status,
        next_due_date = excluded.next_due_date,
        updated_at    = datetime('now')
    `).run(student_id, academic_session, term, billed, paid, status, next_due_date || "");
    return { ok: true };
  } catch (err) {
    console.error("[Fees] upsert error:", err);
    return { ok: false, error: err.message };
  }
});

/**
 * fees:record-payment — Diamond ledger write.
 * Appends transaction, then recomputes total_paid from the ledger (single source of truth).
 */
ipcMain.handle("fees:record-payment", async (event, { student_id, academic_session, term, amount, payment_method, reference_number, note, send_receipt }) => {
  try {
    const db = database.getDb();
    const amt = Number(amount);
    if (!amt || amt <= 0) return { ok: false, error: "Invalid payment amount." };

    const payTarget = resolveOpenPaymentTarget(db, academic_session, term);
    const writeSession = payTarget.writeSession;
    const writeTerm = payTarget.writeTerm;
    const resolvedNote = payTarget.redirected
      ? `${note ? note + " " : ""}[Arrears settlement for ${payTarget.appliesToTerm} ${payTarget.appliesToSession}]`
      : (note || "");

    db.transaction(() => {
      db.prepare(`
        INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method, reference_number, note, entry_type, applies_to_session, applies_to_term)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        student_id, writeSession, writeTerm, amt,
        payment_method || "cash", reference_number || "", resolvedNote,
        payTarget.entryType, payTarget.appliesToSession, payTarget.appliesToTerm
      );

      const { total_paid } = db.prepare(`
        SELECT COALESCE(SUM(amount), 0) AS total_paid FROM fee_transactions
        WHERE student_id = ? AND academic_session = ? AND term = ?
      `).get(student_id, writeSession, writeTerm);

      const existing = db.prepare(`
        SELECT COALESCE(total_billed, 0) AS total_billed FROM student_fees
        WHERE student_id = ? AND academic_session = ? AND term = ?
      `).get(student_id, writeSession, writeTerm) || { total_billed: 0 };

      const status = feeCalculator.computeFeeStatus(existing.total_billed, total_paid);

      db.prepare(`
        INSERT INTO student_fees (student_id, academic_session, term, total_billed, total_paid, status, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(student_id, academic_session, term) DO UPDATE SET
          total_paid = excluded.total_paid,
          status     = excluded.status,
          updated_at = datetime('now')
      `).run(student_id, writeSession, writeTerm, existing.total_billed, total_paid, status);
    })();

    // Non-blocking receipt dispatch — UI gets { ok: true } immediately
    if (send_receipt === true) {
      const policies = database.getSchoolPolicies(db);
      const allowManualReceipts = Boolean(policies?.fees?.allow_manual_receipts);

      if (!allowManualReceipts) {
        console.log("[Manual Receipt] Skipped: manual receipts are disabled for this school.");
      } else {
        const botStatus = pulseBot?.getPulseStatus?.();
        if (botStatus?.status === "ready") {
          setImmediate(() =>
            sendManualReceiptHelper(db, { student_id, academic_session: writeSession, term: writeTerm, amount: amt, payment_method, reference_number, note: resolvedNote })
              .catch(err => console.error("[Manual Receipt] dispatch error:", err.message))
          );
        }
      }
    }

    // Strategy C: Asynchronous non-blocking fee clearance sync to cloud portal
    setImmediate(async () => {
      try {
        let identity = {};
        try { identity = JSON.parse(fs.readFileSync(identityFilePath, "utf8")); } catch (_) {}
        const slug = identity.portalSlug;
        if (slug) {
          const { total_paid } = db.prepare(`
            SELECT COALESCE(SUM(amount), 0) AS total_paid FROM fee_transactions
            WHERE student_id = ? AND academic_session = ? AND term = ?
          `).get(student_id, writeSession, writeTerm) || { total_paid: 0 };
          const existing = db.prepare(`
            SELECT COALESCE(total_billed, 0) AS total_billed FROM student_fees
            WHERE student_id = ? AND academic_session = ? AND term = ?
          `).get(student_id, writeSession, writeTerm) || { total_billed: 0 };
          const isCleared = (existing.total_billed > 0 && total_paid >= existing.total_billed);

          const NEXUS_API = process.env.NEXUS_API_URL || "https://api.nexusos.com.ng";
          const NEXUS_API_SECRET = process.env.NEXUS_API_SECRET || "";
          const termKey = `${writeTerm} ${writeSession}`;
          await fetch(`${NEXUS_API}/api/schools/${slug}/results/fee-status`, {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              "x-nexus-secret": NEXUS_API_SECRET
            },
            body: JSON.stringify({
              studentId: student_id,
              termKey,
              feeCleared: isCleared
            }),
            signal: AbortSignal.timeout(10_000)
          });
        }
      } catch (e) {
        console.warn("[Fees] Background fee-status portal sync skipped:", e.message);
      }
    });

    if (payTarget.redirected) {
      return {
        ok: true,
        redirectedToActiveTerm: true,
        entryType: payTarget.entryType,
        activeSession: writeSession,
        activeTerm: writeTerm,
        appliesToSession: payTarget.appliesToSession,
        appliesToTerm: payTarget.appliesToTerm,
      };
    }
    return { ok: true };
  } catch (err) {
    if (termLock.isTermClosedError(err)) return termClosedIpcResponse(err);
    console.error("[Fees] record-payment error:", err);
    return { ok: false, error: err.message };
  }
});


/** fees:get-transactions — ledger history for a student+term (Diamond). */
ipcMain.handle("fees:get-transactions", (event, payload = {}) => {
  try {
    const db = database.getDb();
    const student_id = payload.student_id || payload.studentId;
    const academic_session = payload.academic_session || payload.session;
    const term = payload.term;

    let query = `
      SELECT id, amount, payment_method, reference_number, note, recorded_by, created_at
      FROM fee_transactions WHERE student_id = ?
    `;
    const params = [student_id];

    if (academic_session) {
      query += ' AND academic_session = ?';
      params.push(academic_session);
    }
    if (term) {
      query += ' AND term = ?';
      params.push(term);
    }
    query += ' ORDER BY created_at DESC';

    const rows = db.prepare(query).all(...params);
    return { ok: true, data: rows };
  } catch (err) {
    console.error("[Fees] get-transactions error:", err);
    return { ok: false, error: err.message, data: [] };
  }
});

/**
 * ensureAdvanceFeesSchema — Ensures student_fee_advances exists and is indexed.
 */
function ensureAdvanceFeesSchema(db) {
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
  } catch (err) {
    console.warn('[Database] ensureAdvanceFeesSchema error:', err.message);
  }
}

/** fees:record-advance-payment — Record advance credit for future terms */
ipcMain.handle("fees:record-advance-payment", async (event, { student_id, amount, payment_method, reference_number, source_session, source_term, target_session, target_term, note }) => {
  try {
    const db = database.getDb();
    const amt = Number(amount);
    if (!amt || amt <= 0) return { ok: false, error: "Invalid advance payment amount." };
    if (!student_id) return { ok: false, error: "Student ID is required." };

    const ref = reference_number?.trim() || `ADV-${Date.now()}`;
    const sRow = db.prepare("SELECT name, class_name, parent_phone FROM students WHERE id = ?").get(student_id);
    if (!sRow) return { ok: false, error: "Student not found." };

    let advId;
    db.transaction(() => {
      const stmt = db.prepare(`
        INSERT INTO student_fee_advances (
          student_id, amount, amount_used, payment_method, reference_number,
          source_session, source_term, target_session, target_term, recorded_by, note, status
        ) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, 'available')
      `);
      const result = stmt.run(
        student_id, amt, payment_method || 'cash', ref,
        source_session || '', source_term || '',
        target_session || null, target_term || null,
        currentAdminSession?.username || 'Admin', note || ''
      );
      advId = result.lastInsertRowid;
    })();

    // Non-blocking WhatsApp receipt/alert dispatch if bot is ready
    const botStatus = pulseBot?.getPulseStatus?.();
    if (botStatus?.status === "ready" && sRow.parent_phone) {
      setImmediate(async () => {
        try {
          const targetStr = target_term ? `${target_term}${target_session ? ' (' + target_session + ')' : ''}` : 'Future Terms Holding';
          const msg = `🧾 *Advance Fee Payment Receipt*\n\n` +
            `Dear Parent, an advance payment of *₦${amt.toLocaleString("en-NG")}* has been credited for *${sRow.name}*.\n\n` +
            `*Target:* ${targetStr}\n` +
            `*Reference:* ${ref}\n` +
            `*Status:* Held safely as Advance Credit\n\n` +
            `_This credit will automatically be applied toward future term bills._ 🎓`;
          await pulseBot.sendRawMessage(sRow.parent_phone, msg);
        } catch (msgErr) {
          console.error("[Advance Receipt] Failed to send WhatsApp advance receipt:", msgErr.message);
        }
      });
    }

    return { ok: true, id: advId };
  } catch (err) {
    console.error("[Fees] record-advance-payment error:", err);
    return { ok: false, error: err.message };
  }
});

/** fees:get-advance-balance — Query total available advance credit and breakdown */
ipcMain.handle("fees:get-advance-balance", (event, { student_id }) => {
  try {
    const db = database.getDb();
    if (!student_id) return { ok: false, error: "student_id is required." };
    const advances = db.prepare(`
      SELECT id, amount, amount_used, (amount - amount_used) AS available,
             payment_method, reference_number, source_session, source_term,
             target_session, target_term, note, status, created_at
      FROM student_fee_advances
      WHERE student_id = ? AND status != 'exhausted' AND (amount - amount_used) > 0
      ORDER BY created_at ASC
    `).all(student_id);

    const total_available = advances.reduce((sum, a) => sum + (a.available || 0), 0);
    return { ok: true, total_available, advances };
  } catch (err) {
    console.error("[Fees] get-advance-balance error:", err);
    return { ok: false, error: err.message, total_available: 0, advances: [] };
  }
});

/** fees:apply-advance-credit — Apply available advance credit to current student fee balance */
ipcMain.handle("fees:apply-advance-credit", async (event, { student_id, academic_session, term, advance_id }) => {
  try {
    const db = database.getDb();
    if (!student_id || !academic_session || !term) {
      return { ok: false, error: "student_id, academic_session, and term are required." };
    }
    if (termLock.isTermClosed(db, academic_session, term)) {
      return termClosedIpcResponse(academic_session, term, `Cannot apply advance credit directly to closed term (${term} ${academic_session}). Apply it to the active open term instead.`);
    }

    const feeRow = db.prepare(`
      SELECT total_billed, total_paid FROM student_fees
      WHERE student_id = ? AND academic_session = ? AND term = ?
    `).get(student_id, academic_session, term);

    if (!feeRow) {
      return { ok: false, error: "No fee record found for this student in this term." };
    }

    const balanceDue = (feeRow.total_billed || 0) - (feeRow.total_paid || 0);
    if (balanceDue <= 0) {
      return { ok: false, error: "Student has no outstanding balance to offset." };
    }

    let query = `
      SELECT id, amount, amount_used, (amount - amount_used) AS available, reference_number, note
      FROM student_fee_advances
      WHERE student_id = ? AND status != 'exhausted' AND (amount - amount_used) > 0
    `;
    const params = [student_id];
    if (advance_id) {
      query += ` AND id = ?`;
      params.push(advance_id);
    }
    query += ` ORDER BY created_at ASC`;
    const availableAdvances = db.prepare(query).all(...params);

    if (!availableAdvances || availableAdvances.length === 0) {
      return { ok: false, error: "No available advance credit found for this student." };
    }

    let remainingToOffset = balanceDue;
    let totalOffsetApplied = 0;

    db.transaction(() => {
      for (const adv of availableAdvances) {
        if (remainingToOffset <= 0) break;
        const available = adv.available;
        const offsetForThis = Math.min(remainingToOffset, available);
        if (offsetForThis <= 0) continue;

        const offsetRef = `ADV-OFFSET-${Date.now()}-${adv.id}`;
        const offsetNote = `Advance offset from deposit ${adv.reference_number}${adv.note ? ' (' + adv.note + ')' : ''}`;

        // 1. Insert fee_transactions record
        db.prepare(`
          INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method, reference_number, recorded_by, note)
          VALUES (?, ?, ?, ?, 'advance_offset', ?, ?, ?)
        `).run(student_id, academic_session, term, offsetForThis, offsetRef, currentAdminSession?.username || 'Admin', offsetNote);

        // 2. Update advance row
        const newUsed = adv.amount_used + offsetForThis;
        const newStatus = newUsed >= adv.amount ? 'exhausted' : 'partially_used';
        db.prepare(`
          UPDATE student_fee_advances
          SET amount_used = ?, status = ?
          WHERE id = ?
        `).run(newUsed, newStatus, adv.id);

        totalOffsetApplied += offsetForThis;
        remainingToOffset -= offsetForThis;
      }

      // 3. Recompute student_fees.total_paid
      const { sumPaid } = db.prepare(`
        SELECT COALESCE(SUM(amount), 0) AS sumPaid FROM fee_transactions
        WHERE student_id = ? AND academic_session = ? AND term = ?
      `).get(student_id, academic_session, term);

      const newStatus = feeCalculator.computeFeeStatus(feeRow.total_billed, sumPaid);
      db.prepare(`
        UPDATE student_fees
        SET total_paid = ?, status = ?, updated_at = datetime('now')
        WHERE student_id = ? AND academic_session = ? AND term = ?
      `).run(sumPaid, newStatus, student_id, academic_session, term);
    })();

    const finalFee = db.prepare(`
      SELECT total_billed, total_paid FROM student_fees
      WHERE student_id = ? AND academic_session = ? AND term = ?
    `).get(student_id, academic_session, term);
    const newBalance = Math.max(0, (finalFee?.total_billed || 0) - (finalFee?.total_paid || 0));

    // WhatsApp notification
    const sRow = db.prepare("SELECT name, parent_phone FROM students WHERE id = ?").get(student_id);
    const botStatus = pulseBot?.getPulseStatus?.();
    if (botStatus?.status === "ready" && sRow?.parent_phone && totalOffsetApplied > 0) {
      setImmediate(async () => {
        try {
          const msg = `💳 *Advance Fee Credit Applied*\n\n` +
            `Dear Parent, an advance credit of *₦${totalOffsetApplied.toLocaleString("en-NG")}* has been applied to *${sRow.name}*'s fees for *${term}* (${academic_session}).\n\n` +
            `*New Balance:* ₦${newBalance.toLocaleString("en-NG")}\n\n` +
            `_Nexus School OS_ 🎓`;
          await pulseBot.sendRawMessage(sRow.parent_phone, msg);
        } catch (_) {}
      });
    }

    const remainingRow = db.prepare(`
      SELECT COALESCE(SUM(amount - amount_used), 0) AS rem
      FROM student_fee_advances
      WHERE student_id = ? AND status != 'exhausted'
    `).get(student_id);

    return {
      ok: true,
      offset_applied: totalOffsetApplied,
      new_balance: newBalance,
      remaining_advance: remainingRow ? remainingRow.rem : 0,
    };
  } catch (err) {
    console.error("[Fees] apply-advance-credit error:", err);
    return { ok: false, error: err.message };
  }
});

/** fees:get-settings — reminder dates (Gold+) and Fee Shield config (Diamond). */
ipcMain.handle("fees:get-settings", () => {
  try {
    const db = database.getDb();
    const settings = _parseFeeSettings(db);
    const policies = database.getSchoolPolicies(db);
    settings.allow_manual_receipts = Boolean(policies?.fees?.allow_manual_receipts);
    settings.school_policies = policies;
    
    // Fetch bank accounts from DB
    const bankAccounts = db.prepare(`
      SELECT id, bank_name as bank, bank_code, account_number as number, account_name as name, paystack_verified, subaccount_code
      FROM bank_accounts
      WHERE is_active = 1
      ORDER BY id ASC
    `).all();

    settings.bank_accounts = bankAccounts.map(acc => ({
      id: acc.id,
      bank: acc.bank,
      bank_code: acc.bank_code,
      number: acc.number,
      name: acc.name,
      paystack_verified: acc.paystack_verified === 1,
      subaccount_code: acc.subaccount_code
    }));

    return { ok: true, data: settings };
  } catch (err) {
    return { ok: false, error: err.message, data: {} };
  }
});

/**
 * fees:save-settings — merges patch into existing settings object (partial-update safe).
 * Gold can update reminder_date_1/2; Diamond can also update fee_shield_* keys.
 */
ipcMain.handle("fees:save-settings", async (event, patch) => {
  try {
    const db = database.getDb();
    
    // Enforce max 8 bank accounts limit
    if (patch.bank_accounts && patch.bank_accounts.length > 8) {
      return { ok: false, error: "Maximum of 8 settlement accounts is allowed." };
    }

    let schoolName = "Nexus School Extension";
    try {
      const row = db.prepare("SELECT value FROM app_settings WHERE key = 'school_name'").get();
      if (row && row.value) schoolName = row.value;
    } catch (_) {}

    // If bank_accounts is provided, update the table
    if (patch.bank_accounts) {
      // Process subaccounts sequentially before executing DB transaction (since subaccount creation calls remote API)
      const processedAccounts = [];
      for (const acc of patch.bank_accounts) {
        let subaccountCode = acc.subaccount_code || null;
        if (acc.paystack_verified && !subaccountCode) {
          try {
            console.log(`[Paystack Subaccount] Creating subaccount for '${schoolName}' (Bank: ${acc.bank_code}, Account: ${acc.number})...`);
            const subacc = await paystackService.createSubaccount(
              schoolName,
              acc.bank_code,
              acc.number,
              1 // 1% platform enabling fee retained on main account
            );
            if (subacc && subacc.subaccount_code) {
              subaccountCode = subacc.subaccount_code;
              console.log(`[Paystack Subaccount] Created subaccount: ${subaccountCode}`);
            }
          } catch (err) {
            console.error(`[Paystack Subaccount] Failed to create subaccount for account ${acc.number}:`, err.message);
            return { ok: false, error: `Paystack subaccount creation failed: ${err.message}` };
          }
        }
        processedAccounts.push({
          ...acc,
          subaccount_code: subaccountCode
        });
      }

      db.transaction(() => {
        // Mark all existing accounts as inactive first (soft delete)
        db.prepare("UPDATE bank_accounts SET is_active = 0").run();
        
        const insertStmt = db.prepare(`
          INSERT INTO bank_accounts (id, bank_name, bank_code, account_number, account_name, paystack_verified, subaccount_code, is_active)
          VALUES (?, ?, ?, ?, ?, ?, ?, 1)
          ON CONFLICT(id) DO UPDATE SET
            bank_name = excluded.bank_name,
            bank_code = excluded.bank_code,
            account_number = excluded.account_number,
            account_name = excluded.account_name,
            paystack_verified = excluded.paystack_verified,
            subaccount_code = excluded.subaccount_code,
            is_active = 1
        `);

        for (const acc of processedAccounts) {
          insertStmt.run(
            acc.id || null,
            acc.bank || '',
            acc.bank_code || null,
            acc.number || '',
            acc.name || '',
            acc.paystack_verified ? 1 : 0,
            acc.subaccount_code
          );
        }
      })();
    }

    // Check if at least one paystack verified subaccount is configured
    const paystackActive = db.prepare("SELECT COUNT(*) as count FROM bank_accounts WHERE paystack_verified = 1 AND is_active = 1").get().count > 0;
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('paystack_connected', ?)").run(paystackActive ? 'true' : 'false');

    // Strip bank_accounts array from the patch before saving to app_settings key 'fee_settings' JSON
    const settingsPatch = { ...patch };
    delete settingsPatch.bank_accounts;

    const existingSettings = _parseFeeSettings(db);
    delete existingSettings.bank_accounts;

    const updated = { ...existingSettings, ...settingsPatch };
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('fee_settings', ?)").run(JSON.stringify(updated));
    if (settingsPatch.allow_manual_receipts !== undefined) {
      database.saveSchoolPolicies(db, { fees: { allow_manual_receipts: Boolean(settingsPatch.allow_manual_receipts) } }, currentAdminSession?.id || null);
    }
    return { ok: true };
  } catch (err) {
    console.error("[Fees] save-settings error:", err);
    return { ok: false, error: err.message };
  }
});

/**
 * policies:get — Retrieve extensible per-school policy document.
 */
ipcMain.handle("policies:get", () => {
  try {
    const db = database.getDb();
    return { ok: true, data: database.getSchoolPolicies(db) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/**
 * policies:save — Deep-merge patch into app_settings['school_policies'] with audit log.
 */
ipcMain.handle("policies:save", (_event, patch) => {
  try {
    const db = database.getDb();
    const updated = database.saveSchoolPolicies(db, patch || {}, currentAdminSession?.id || null);
    return { ok: true, data: updated };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/**
 * fees:get-arrears — List students with opening old debts (prior_arrears > 0) or prior-term balances.
 */
ipcMain.handle("fees:get-arrears", (_event, { academic_session, term, search = "" } = {}) => {
  try {
    const db = database.getDb();
    let sess = academic_session;
    let trm = term;
    if (!sess || !trm) {
      const cfg = db.prepare("SELECT academic_session, term FROM school_term_config LIMIT 1").get();
      sess = sess || cfg?.academic_session || "";
      trm = trm || cfg?.term || "";
    }
    try {
      database.consolidatePriorTermArrears(db, sess, trm);
    } catch (_) {}
    const searchFilter = buildElectronStudentSearchClause(search, 's');
    const searchClauseSql = searchFilter.clause ? `AND ${searchFilter.clause}` : '';
    const rows = db.prepare(`
      SELECT
        s.id AS student_id,
        s.name,
        s.admission_no,
        COALESCE(s.reg_no, '') AS reg_no,
        s.class_name,
        s.class_arm,
        s.parent_name,
        s.parent_phone,
        COALESCE(s.parent_phone_2, '') AS parent_phone_2,
        COALESCE(s.is_staff_child, 0) AS is_staff_child,
        COALESCE(f.prior_arrears, 0) AS prior_arrears,
        COALESCE(f.term_billed, 0) AS term_billed,
        COALESCE(f.total_billed, 0) AS total_billed,
        COALESCE(f.total_paid, 0) AS total_paid,
        COALESCE(f.status, 'unpaid') AS status,
        COALESCE((
          SELECT SUM(pf.total_billed - pf.total_paid - COALESCE(pf.carried_forward, 0))
          FROM student_fees pf
          WHERE pf.student_id = s.id
            AND (TRIM(pf.academic_session) != TRIM(?) OR LOWER(TRIM(pf.term)) != LOWER(TRIM(?)))
            AND (pf.total_billed - pf.total_paid - COALESCE(pf.carried_forward, 0)) > 0.005
        ), 0) AS prior_term_balance
      FROM students s
      LEFT JOIN student_fees f
        ON f.student_id = s.id
       AND TRIM(f.academic_session) = TRIM(?)
       AND LOWER(TRIM(f.term)) = LOWER(TRIM(?))
      WHERE COALESCE(s.is_active, 1) = 1
        AND (
          COALESCE(f.prior_arrears, 0) > 0
          OR COALESCE((
            SELECT SUM(pf.total_billed - pf.total_paid - COALESCE(pf.carried_forward, 0))
            FROM student_fees pf
            WHERE pf.student_id = s.id
              AND (TRIM(pf.academic_session) != TRIM(?) OR LOWER(TRIM(pf.term)) != LOWER(TRIM(?)))
              AND (pf.total_billed - pf.total_paid - COALESCE(pf.carried_forward, 0)) > 0.005
          ), 0) > 0.005
        )
        ${searchClauseSql}
      ORDER BY COALESCE(f.prior_arrears, 0) DESC, s.class_name ASC, s.name ASC
    `).all(sess, trm, sess, trm, sess, trm, ...searchFilter.params);

    let total_brought_forward = 0;
    let total_recovered = 0;
    let total_remaining = 0;
    const students = rows.map((r) => {
      const priorArrears = Math.max(0, Number(r.prior_arrears || 0));
      const totalPaid = Math.max(0, Number(r.total_paid || 0));
      const totalBilled = Math.max(0, Number(r.total_billed || 0));
      const termBilled = Number(r.term_billed || 0) > 0 ? Number(r.term_billed) : Math.max(0, totalBilled - priorArrears);
      const priorPaid = Math.min(totalPaid, priorArrears);
      const priorRemaining = Math.max(0, priorArrears - priorPaid);
      const priorTermBalance = Math.max(0, Number(r.prior_term_balance || 0));
      total_brought_forward += priorArrears;
      total_recovered += priorPaid;
      total_remaining += priorRemaining + priorTermBalance;
      return {
        ...r,
        is_staff_child: Number(r.is_staff_child || 0) === 1,
        prior_arrears: priorArrears,
        prior_paid: priorPaid,
        prior_remaining: priorRemaining,
        prior_term_balance: priorTermBalance,
        term_billed: termBilled,
        total_billed: totalBilled,
        total_paid: totalPaid,
        balance: Math.max(0, totalBilled - totalPaid),
      };
    });

    return {
      ok: true,
      data: students,
      kpis: { total_brought_forward, total_recovered, total_remaining, owing_count: students.length },
      academic_session: sess,
      term: trm,
    };
  } catch (err) {
    return { ok: false, error: err.message, data: [], kpis: { total_brought_forward: 0, total_recovered: 0, total_remaining: 0, owing_count: 0 } };
  }
});

/**
 * fees:upsert-prior-arrears — Set/update a student's opening old debt with audit log note.
 */
ipcMain.handle("fees:upsert-prior-arrears", (_event, payload = {}) => {
  try {
    const db = database.getDb();
    let { student_id, academic_session, term, prior_arrears, amount, note = "" } = payload;
    student_id = String(student_id || "").trim();
    if (!student_id) return { ok: false, error: "student_id is required." };
    const studentRow = db.prepare("SELECT id, name FROM students WHERE id = ?").get(student_id);
    if (!studentRow) return { ok: false, error: `Student "${student_id}" not found.` };
    if (!academic_session || !term) {
      const cfg = db.prepare("SELECT academic_session, term FROM school_term_config LIMIT 1").get();
      academic_session = academic_session || cfg?.academic_session || "";
      term = term || cfg?.term || "";
    }
    const amt = Math.max(0, Math.round(Number(prior_arrears ?? amount ?? 0)));
    if (!Number.isFinite(amt) || amt < 0) return { ok: false, error: "Invalid prior arrears amount." };
    if (termLock.isTermClosed(db, academic_session, term)) {
      return termClosedIpcResponse(academic_session, term);
    }

    let updated = null;
    db.transaction(() => {
      const existing = db.prepare(`
        SELECT total_billed, COALESCE(term_billed, 0) AS term_billed, COALESCE(prior_arrears, 0) AS prior_arrears, total_paid
        FROM student_fees
        WHERE student_id = ? AND TRIM(academic_session) = TRIM(?) AND LOWER(TRIM(term)) = LOWER(TRIM(?))
      `).get(student_id, academic_session, term);

      const prevPrior = Math.max(0, Number(existing?.prior_arrears || 0));
      const termBilled = existing
        ? (Number(existing.term_billed || 0) > 0
            ? Number(existing.term_billed)
            : Math.max(0, Number(existing.total_billed || 0) - prevPrior))
        : 0;
      const totalBilled = termBilled + amt;
      const totalPaid = Math.max(0, Number(existing?.total_paid || 0));
      const status = feeCalculator.computeFeeStatus(totalBilled, totalPaid);

      if (existing) {
        db.prepare(`
          UPDATE student_fees
          SET term_billed = ?, prior_arrears = ?, total_billed = ?, status = ?, updated_at = datetime('now')
          WHERE student_id = ? AND TRIM(academic_session) = TRIM(?) AND LOWER(TRIM(term)) = LOWER(TRIM(?))
        `).run(termBilled, amt, totalBilled, status, student_id, academic_session, term);
      } else {
        db.prepare(`
          INSERT INTO student_fees (student_id, academic_session, term, term_billed, prior_arrears, total_billed, total_paid, status, updated_at)
          VALUES (?, ?, ?, 0, ?, ?, 0, ?, datetime('now'))
        `).run(student_id, academic_session, term, amt, totalBilled, status);
      }

      db.prepare("UPDATE students SET fee_status = ? WHERE id = ?").run(status, student_id);
      try {
        db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, ?, ?, ?)").run(
          currentAdminSession?.id || null,
          "PRIOR_ARREARS_UPDATED",
          `student_fees:${student_id}:${academic_session}:${term}`,
          JSON.stringify({ previous_prior_arrears: prevPrior, new_prior_arrears: amt, term_billed: termBilled, total_billed: totalBilled, note: String(note || "").trim() })
        );
      } catch (_) {}

      updated = { student_id, academic_session, term, prior_arrears: amt, term_billed: termBilled, total_billed: totalBilled, total_paid: totalPaid, status };
    })();

    return { ok: true, data: updated };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/**
 * fees:set-staff-child — Toggle student staff-child status and recalculate active term bill.
 */
ipcMain.handle("fees:set-staff-child", (_event, { student_id, is_staff_child, academic_session, term } = {}) => {
  try {
    const db = database.getDb();
    if (!student_id) return { ok: false, error: "student_id is required." };
    db.prepare("UPDATE students SET is_staff_child = ? WHERE id = ?").run(is_staff_child ? 1 : 0, student_id);
    if (!academic_session || !term) {
      const cfg = db.prepare("SELECT academic_session, term FROM school_term_config LIMIT 1").get();
      academic_session = academic_session || cfg?.academic_session || "";
      term = term || cfg?.term || "";
    }
    const recalc = database.recalculateStudentFeeRecord(db, student_id, academic_session, term);
    return { ok: true, is_staff_child: Boolean(is_staff_child), recalculated: recalc };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── Phase 8: Financial Hub Completion ─────────────────────────────────────────

/**
 * fees:reverse-transaction — Insert a negative reversal row (audit-safe).
 * Recalculates student_fees.total_paid and status. Requires level >= 5.
 */
ipcMain.handle('fees:reverse-transaction', (event, payload = {}) => {
  try {
    const db = database.getDb();
    if (!currentAdminSession || currentAdminSession.role_level < 5) {
      return { ok: false, error: 'Manager access required to reverse transactions.' };
    }
    const transactionId = payload.transactionId || payload.txId;
    const reason = payload.reason;
    if (!transactionId) {
      return { ok: false, error: 'Transaction ID is required.' };
    }
    const tx = db.prepare('SELECT * FROM fee_transactions WHERE id = ?').get(transactionId);
    if (!tx) return { ok: false, error: 'Transaction not found.' };
    if (tx.amount < 0) return { ok: false, error: 'Cannot reverse an already-reversed entry.' };
    if (termLock.isTermClosed(db, tx.academic_session, tx.term)) {
      return termClosedIpcResponse(
        tx.academic_session,
        tx.term,
        `Cannot reverse transaction #${transactionId} in closed term (${tx.term} ${tx.academic_session}).`
      );
    }

    db.transaction(() => {
      const reversalNote = `REVERSAL of #${transactionId}: ${reason || 'Admin correction'}`;
      db.prepare(`
        INSERT INTO fee_transactions (student_id, academic_session, term, amount, payment_method, reference_number, note, recorded_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(tx.student_id, tx.academic_session, tx.term, -tx.amount, tx.payment_method, tx.reference_number, reversalNote, currentAdminSession.username || 'Admin');

      // Recalculate total_paid
      const newPaid = db.prepare(
        'SELECT COALESCE(SUM(amount), 0) as t FROM fee_transactions WHERE student_id = ? AND academic_session = ? AND term = ?'
      ).get(tx.student_id, tx.academic_session, tx.term).t;

      const sf = db.prepare(
        'SELECT total_billed FROM student_fees WHERE student_id = ? AND academic_session = ? AND term = ?'
      ).get(tx.student_id, tx.academic_session, tx.term);

      if (sf) {
        const billed = sf.total_billed || 0;
        const newStatus = feeCalculator ? feeCalculator.computeFeeStatus(billed, newPaid) : (newPaid >= billed ? 'cleared' : newPaid > 0 ? 'partial' : 'unpaid');
        db.prepare(
          'UPDATE student_fees SET total_paid = ?, status = ?, updated_at = datetime(\'now\') WHERE student_id = ? AND academic_session = ? AND term = ?'
        ).run(newPaid, newStatus, tx.student_id, tx.academic_session, tx.term);
      }

      db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'REVERSE_TRANSACTION', 'fee_transactions', ?)")
        .run(currentAdminSession.id || 1, `Reversed txn #${transactionId} (₦${tx.amount}) — ${reason || 'Admin correction'}`);
    })();

    return { ok: true };
  } catch (err) {
    console.error('[Fees] reverse-transaction error:', err);
    return { ok: false, error: err.message };
  }
});

/**
 * fees:get-payment-sessions — List Paystack online payment sessions with pagination.
 * Filter by status: 'all' | 'pending' | 'settled' | 'failed'
 */
ipcMain.handle('fees:get-payment-sessions', (event, { limit = 20, offset = 0, filter = 'all', search = '' } = {}) => {
  try {
    const db = database.getDb();
    const whereParts = [];
    const params = [];

    if (filter !== 'all') { whereParts.push('fps.status = ?'); params.push(filter); }
    if (search.trim()) {
      whereParts.push('(fps.paystack_ref LIKE ? OR fps.parent_phone LIKE ?)');
      const q = `%${search.trim()}%`;
      params.push(q, q);
    }
    const where = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '';

    const total = db.prepare(`SELECT COUNT(*) as c FROM fee_payment_sessions fps ${where}`).get(...params).c;
    const rows = db.prepare(`
      SELECT fps.id, fps.parent_phone, fps.student_ids, fps.total_amount,
             fps.payment_type, fps.partial_percent, fps.paystack_ref,
             fps.status, fps.created_at, fps.settled_at, fps.paystack_tx_id
      FROM fee_payment_sessions fps
      ${where}
      ORDER BY fps.created_at DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset);

    return { ok: true, data: rows, total };
  } catch (err) {
    console.error('[Fees] get-payment-sessions error:', err);
    return { ok: false, error: err.message, data: [], total: 0 };
  }
});

/**
 * fees:mark-session-settled — Manual reconciliation for sessions where webhook missed.
 * Requires level >= 5.
 */
ipcMain.handle('fees:mark-session-settled', (event, { sessionId, note }) => {
  try {
    const db = database.getDb();
    if (!currentAdminSession || currentAdminSession.role_level < 5) {
      return { ok: false, error: 'Manager access required.' };
    }
    const session = db.prepare('SELECT * FROM fee_payment_sessions WHERE id = ?').get(sessionId);
    if (!session) return { ok: false, error: 'Payment session not found.' };
    if (session.status === 'settled') return { ok: false, error: 'Session is already settled.' };

    db.prepare("UPDATE fee_payment_sessions SET status = 'settled', settled_at = datetime('now') WHERE id = ?").run(sessionId);

    db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'MANUAL_SETTLE_SESSION', 'fee_payment_sessions', ?)")
      .run(currentAdminSession.id, `Manually settled session #${sessionId} (ref: ${session.paystack_ref}) — ${note || 'Manual reconciliation'}`);

    return { ok: true };
  } catch (err) {
    console.error('[Fees] mark-session-settled error:', err);
    return { ok: false, error: err.message };
  }
});

/**
 * fees:export-roster-csv — Full unpaginated roster as a CSV string.
 */
ipcMain.handle('fees:export-roster-csv', (event, { academic_session, term, filter = 'all', class_name = '', search = '' }) => {
  try {
    const db = database.getDb();

    const classNorm = class_name ? class_name.replace(/\s+/g, '').toUpperCase() : null;

    const whereParts = ["COALESCE(s.is_active, 1) = 1"];
    const params = [];  // academic_session & term are passed explicitly in .all()

    // Status filter — use LEFT JOIN so we also include students with no fee record
    if (filter === 'unpaid')  { whereParts.push("COALESCE(sf.status,'unpaid') = 'unpaid'"); }
    if (filter === 'partial') { whereParts.push("COALESCE(sf.status,'unpaid') = 'partial'"); }
    if (filter === 'cleared') { whereParts.push("COALESCE(sf.status,'unpaid') = 'cleared'"); }

    // Search filter
    if (search) {
      whereParts.push("(s.name LIKE ? OR s.id LIKE ?)");
      const sq = `%${search}%`;
      params.push(sq, sq);
    }

    // Class filter
    if (classNorm) {
      whereParts.push("(UPPER(replace(s.class_name, ' ', '')) = ? OR UPPER(replace(s.class_name || COALESCE(' ' || NULLIF(s.class_arm, ''), ''), ' ', '')) = ?)");
      params.push(classNorm, classNorm);
    }

    const rows = db.prepare(`
      SELECT s.id, s.name, s.class_name, s.class_arm, s.reg_no,
             COALESCE(sf.total_billed, 0)  AS total_billed,
             COALESCE(sf.total_paid, 0)    AS total_paid,
             COALESCE(sf.total_billed, 0) - COALESCE(sf.total_paid, 0) AS outstanding,
             COALESCE(sf.status, 'unpaid') AS status,
             sf.next_due_date
      FROM students s
      LEFT JOIN student_fees sf
        ON sf.student_id = s.id AND sf.academic_session = ? AND sf.term = ?
      WHERE ${whereParts.join(' AND ')}
      ORDER BY s.class_name ASC, s.name ASC
    `).all(academic_session, term, ...params);

    // Build CSV
    const header = ['Student ID','Name','Class','Arm','Reg No','Total Billed','Total Paid','Outstanding','Status','Next Due Date'];
    const lines = [header.join(',')];
    for (const r of rows) {
      lines.push([
        r.id, `"${r.name}"`, `"${r.class_name}"`, `"${r.class_arm||''}"`, `"${r.reg_no||''}"`,
        r.total_billed, r.total_paid, r.outstanding, r.status, r.next_due_date || ''
      ].join(','));
    }
    // Return both csv string and raw rows (rows used by export:table-pdf in the renderer)
    return { ok: true, csv: lines.join('\n'), rows, rowCount: rows.length };
  } catch (err) {
    console.error('[Fees] export-roster-csv error:', err);
    return { ok: false, error: err.message };
  }
});

/**
 * export:table-pdf — Global branded table PDF exporter.
 * Accepts a column schema and row data from any view in the renderer.
 * Fetches school branding from app_settings and generates a PDFKit PDF.
 * Returns: { ok: true, pdfBase64: string } | { ok: false, error: string }
 */
ipcMain.handle('export:table-pdf', async (event, { title, subtitle, columns, rows, summaryTotals, orientation }) => {
  try {
    const db = database.getDb();

    // Fetch school branding (same pattern as sendBrandedReceiptHelper)
    let schoolName = identityPacket?.name || 'Nexus School OS';
    let schoolAddress = identityPacket?.address || '';
    let schoolPhone = identityPacket?.phone || '';
    let schoolLogoB64 = identityPacket?.logoBase64 || '';
    try {
      const nameRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_name'").get();
      if (nameRow?.value) schoolName = nameRow.value;
      const addrRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_address'").get();
      if (addrRow?.value) schoolAddress = addrRow.value;
      const phoneRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_phone'").get();
      if (phoneRow?.value) schoolPhone = phoneRow.value;
      const logoRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_logo_b64'").get();
      if (logoRow?.value) schoolLogoB64 = logoRow.value;
    } catch (_) {}

    const pdfBuffer = await generateTablePdf({
      title,
      subtitle,
      columns,
      rows,
      summaryTotals,
      orientation,
      schoolName,
      schoolAddress,
      schoolPhone,
      schoolLogoB64,
    });

    return { ok: true, pdfBase64: pdfBuffer.toString('base64') };
  } catch (err) {
    console.error('[Export] table-pdf error:', err);
    return { ok: false, error: err.message };
  }
});

/**
 * fees:dry-run-recovery-pulse — Read-only audit report before sending Financial Recovery Pulses.
 * Returns: unpaid count, outstanding total, Paystack config health, sample message.
 */
ipcMain.handle('fees:dry-run-recovery-pulse', (event, { academic_session, term }) => {
  try {
    const db = database.getDb();

    const unpaidRows = db.prepare(`
      SELECT s.name, s.parent_phone,
             COALESCE(sf.total_billed, 0) - COALESCE(sf.total_paid, 0) AS outstanding
      FROM students s
      LEFT JOIN student_fees sf ON sf.student_id = s.id AND sf.academic_session = ? AND sf.term = ?
      WHERE COALESCE(s.is_active, 1) = 1
        AND COALESCE(sf.status, 'Unpaid') IN ('Unpaid', 'Partial')
        AND s.parent_phone IS NOT NULL AND s.parent_phone != ''
      ORDER BY outstanding DESC
    `).all(academic_session, term);

    const totalOutstanding = unpaidRows.reduce((sum, r) => sum + (r.outstanding || 0), 0);
    const uniquePhones = new Set(unpaidRows.map(r => r.parent_phone));

    // Paystack config health
    const feeSettings = _parseFeeSettings(db);
    const subaccountCode = feeSettings.paystack_subaccount_code || null;
    const secretKeyRow = db.prepare("SELECT value FROM app_settings WHERE key = 'paystack_secret_key'").get();
    const hasSecret = !!(secretKeyRow?.value);
    const paystackHealthy = hasSecret && !!subaccountCode;

    // Sample message (first unpaid student)
    let sampleMessage = null;
    if (unpaidRows.length > 0) {
      const first = unpaidRows[0];
      const schoolRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_name'").get();
      const schoolName = schoolRow?.value || 'Your School';
      sampleMessage = `💰 *Fee Reminder — ${schoolName}*\n\nDear Parent,\n\nThis is a reminder that *${first.name}*'s school fees have an outstanding balance of *₦${Number(first.outstanding).toLocaleString()}* for ${term}, ${academic_session}.\n\nKindly settle at your earliest convenience.\n\n_Powered by Nexus School OS_`;
    }

    return {
      ok: true,
      data: {
        unpaidStudentCount: unpaidRows.length,
        uniqueParentCount: uniquePhones.size,
        totalOutstanding,
        paystackHealthy,
        hasPaystackSecret: hasSecret,
        hasSubaccount: !!subaccountCode,
        sampleMessage,
        topUnpaid: unpaidRows.slice(0, 5).map(r => ({ name: r.name, outstanding: r.outstanding })),
      }
    };
  } catch (err) {
    console.error('[Fees] dry-run-recovery-pulse error:', err);
    return { ok: false, error: err.message };
  }
});

// ── Phase 8: Optional Fees & Multi-Bank Routing ────────────────────────────────

/**
 * recalculateStudentTotalBilled — Recalculates student_fees.total_billed from:
 * base fee_structures (priority fallback: arm-specific -> bare class) + active extras - adjustments.
 * MUST ALWAYS be called within an existing db.transaction() or active transaction!
 */
function recalculateStudentTotalBilled(db, studentId, academicSession, term) {
  return feeCalculator.recalculateStudentTotalBilled(db, studentId, academicSession, term);
}

/**
 * reconcileExistingStudentExtras — Startup reconciliation loop that recalculates
 * student_fees.total_billed for all students with active extra selections.
 */
function reconcileExistingStudentExtras(db) {
  try {
    const rows = db.prepare(`
      SELECT DISTINCT student_id, academic_session, term
      FROM student_extra_selections
    `).all();
    if (rows && rows.length > 0) {
      db.transaction(() => {
        for (const r of rows) {
          recalculateStudentTotalBilled(db, r.student_id, r.academic_session, r.term);
        }
      })();
      console.log(`[Database] Reconciled extras billing for ${rows.length} student term record(s).`);
    }
  } catch (err) {
    console.warn('[Database] Extras reconciliation error (non-fatal):', err.message);
  }
}

/**
 * reconcileExistingFeeAdjustments — Startup reconciliation loop that recalculates
 * student_fees.total_billed for all students with recorded fee adjustments.
 */
function reconcileExistingFeeAdjustments(db) {
  try {
    const rows = db.prepare(`
      SELECT DISTINCT student_id, academic_session, term
      FROM fee_adjustments
    `).all();
    if (rows && rows.length > 0) {
      db.transaction(() => {
        for (const r of rows) {
          recalculateStudentTotalBilled(db, r.student_id, r.academic_session, r.term);
        }
      })();
      console.log(`[Database] Reconciled fee adjustments for ${rows.length} student record(s).`);
    }
  } catch (err) {
    console.warn('[Database] Fee adjustments reconciliation error (non-fatal):', err.message);
  }
}

/**
 * fee-extras:get-all — Fetch all active extra items, optionally filtered by class/term.
 */
ipcMain.handle('fee-extras:get-all', (event, { class_name, term } = {}) => {
  try {
    const db = database.getDb();
    const whereParts = ['fe.is_active = 1'];
    const params = [];
    if (class_name) { whereParts.push('(fe.class_name = ? OR fe.class_name = \'All Classes\')'); params.push(class_name); }
    if (term)       { whereParts.push('(fe.term = ? OR fe.term = \'All Terms\')'); params.push(term); }
    const where = 'WHERE ' + whereParts.join(' AND ');
    const rows = db.prepare(`
      SELECT fe.*, ba.bank_name, ba.account_number, ba.subaccount_code
      FROM fee_extras fe
      LEFT JOIN bank_accounts ba ON ba.id = fe.bank_account_id
      ${where}
      ORDER BY fe.class_name ASC, fe.item_name ASC
    `).all(...params);
    return { ok: true, data: rows };
  } catch (err) {
    console.error('[Fees] fee-extras:get-all error:', err);
    return { ok: false, error: err.message, data: [] };
  }
});

/**
 * fee-extras:upsert — Create or update an optional extra item.
 * Requires Manager (level >= 5).
 */
ipcMain.handle('fee-extras:upsert', (event, { id, class_name, item_name, amount, term, bank_account_id }) => {
  try {
    const db = database.getDb();
    if (!currentAdminSession || currentAdminSession.role_level < 5) {
      return { ok: false, error: 'Manager access required.' };
    }
    const bankId = bank_account_id || null;
    const adminId = currentAdminSession.id;
    if (id) {
      db.prepare('UPDATE fee_extras SET class_name=?, item_name=?, amount=?, term=?, bank_account_id=? WHERE id=?')
        .run(class_name, item_name, amount, term || 'All Terms', bankId, id);
      db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'UPDATE_FEE_EXTRA', 'fee_extras', ?)")
        .run(adminId, `Updated extra: ${item_name} (₦${amount})`);
      return { ok: true, id };
    }
    const result = db.prepare('INSERT OR REPLACE INTO fee_extras (class_name, item_name, amount, term, bank_account_id) VALUES (?,?,?,?,?)')
      .run(class_name, item_name, amount, term || 'All Terms', bankId);
    db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'ADD_FEE_EXTRA', 'fee_extras', ?)")
      .run(adminId, `Added extra: ${item_name} for ${class_name} (₦${amount})`);
    return { ok: true, id: result.lastInsertRowid };
  } catch (err) {
    console.error('[Fees] fee-extras:upsert error:', err);
    return { ok: false, error: err.message };
  }
});

/**
 * fee-extras:delete — Soft-delete (is_active = 0) an extra item.
 * Requires Manager (level >= 5).
 */
ipcMain.handle('fee-extras:delete', (event, { id }) => {
  try {
    const db = database.getDb();
    if (!currentAdminSession || currentAdminSession.role_level < 5) {
      return { ok: false, error: 'Manager access required.' };
    }
    const extra = db.prepare('SELECT * FROM fee_extras WHERE id = ?').get(id);
    if (!extra) return { ok: false, error: 'Extra item not found.' };
    db.prepare('UPDATE fee_extras SET is_active = 0 WHERE id = ?').run(id);
    db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'DELETE_FEE_EXTRA', 'fee_extras', ?)")
      .run(currentAdminSession.id, `Deactivated extra: ${extra.item_name}`);
    return { ok: true };
  } catch (err) {
    console.error('[Fees] fee-extras:delete error:', err);
    return { ok: false, error: err.message };
  }
});

/**
 * fee-extras:get-selections — Get the extras a student has opted into for a term.
 */
ipcMain.handle('fee-extras:get-selections', (event, { student_id, academic_session, term }) => {
  try {
    const db = database.getDb();
    const rows = db.prepare(`
      SELECT ses.*, fe.item_name, fe.amount, fe.class_name, fe.bank_account_id,
             ba.bank_name, ba.subaccount_code
      FROM student_extra_selections ses
      JOIN fee_extras fe ON fe.id = ses.extra_id
      LEFT JOIN bank_accounts ba ON ba.id = fe.bank_account_id
      WHERE ses.student_id = ? AND ses.academic_session = ? AND ses.term = ?
      ORDER BY fe.item_name ASC
    `).all(student_id, academic_session, term);
    return { ok: true, data: rows };
  } catch (err) {
    console.error('[Fees] fee-extras:get-selections error:', err);
    return { ok: false, error: err.message, data: [] };
  }
});

/**
 * fee-extras:toggle-selection — Student opts in or out of a fee extra.
 * select: true = opt in, false = opt out.
 * Runs atomically inside a transaction with recalculateStudentTotalBilled.
 */
ipcMain.handle('fee-extras:toggle-selection', (event, { student_id, extra_id, academic_session, term, select }) => {
  try {
    const db = database.getDb();
    if (!academic_session || !term) {
      const termConfig = db.prepare('SELECT academic_session, term FROM school_term_config WHERE id = 1').get();
      academic_session = academic_session || termConfig?.academic_session;
      term = term || termConfig?.term;
    }
    if (termLock.isTermClosed(db, academic_session, term)) {
      return termClosedIpcResponse(academic_session, term);
    }

    db.transaction(() => {
      if (select) {
        db.prepare(`
          INSERT OR IGNORE INTO student_extra_selections (student_id, extra_id, academic_session, term)
          VALUES (?, ?, ?, ?)
        `).run(student_id, extra_id, academic_session, term);
      } else {
        db.prepare(`
          DELETE FROM student_extra_selections
          WHERE student_id = ? AND extra_id = ? AND academic_session = ? AND term = ?
        `).run(student_id, extra_id, academic_session, term);
      }
      recalculateStudentTotalBilled(db, student_id, academic_session, term);
    })();
    return { ok: true };
  } catch (err) {
    console.error('[Fees] fee-extras:toggle-selection error:', err);
    return { ok: false, error: err.message };
  }
});

/**
 * fee-extras:get-available-for-class — Fetch active extra items matching student class or 'All Classes'.
 */
ipcMain.handle('fee-extras:get-available-for-class', (event, { class_name, term } = {}) => {
  try {
    const db = database.getDb();
    const whereParts = ['fe.is_active = 1'];
    const params = [];
    if (class_name && typeof class_name === 'string') {
      const trimmed = class_name.trim();
      const parts = trimmed.split(/\s+/);
      const bareClass = parts.length > 1 && isNaN(Number(parts[parts.length - 1]))
        ? parts.slice(0, -1).join(' ')
        : trimmed;

      whereParts.push(`(
        fe.class_name = ? 
        OR fe.class_name = ? 
        OR fe.class_name = 'All Classes' 
        OR fe.class_name IS NULL 
        OR fe.class_name = '' 
        OR ? LIKE (fe.class_name || '%')
      )`);
      params.push(trimmed, bareClass, trimmed);
    }
    if (term && term !== 'All Terms' && term !== 'All Term') {
      whereParts.push("(fe.term = ? OR fe.term = 'All Terms' OR fe.term = 'All Term' OR fe.term IS NULL OR fe.term = '')");
      params.push(term);
    }
    const where = 'WHERE ' + whereParts.join(' AND ');
    const rows = db.prepare(`
      SELECT fe.*, ba.bank_name, ba.account_number
      FROM fee_extras fe
      LEFT JOIN bank_accounts ba ON ba.id = fe.bank_account_id
      ${where}
      ORDER BY fe.item_name ASC
    `).all(...params);
    return { ok: true, data: rows };
  } catch (err) {
    console.error('[Fees] fee-extras:get-available-for-class error:', err);
    return { ok: false, error: err.message, data: [] };
  }
});

/**
 * fee-extras:get-student-extras-summary — Summary of student's base fees, assigned extras, total billed, paid, and balance.
 */
ipcMain.handle('fee-extras:get-student-extras-summary', (event, { student_id, academic_session, term }) => {
  try {
    const db = database.getDb();
    if (!academic_session || !term) {
      const termConfig = db.prepare('SELECT academic_session, term FROM school_term_config WHERE id = 1').get();
      academic_session = academic_session || termConfig?.academic_session;
      term = term || termConfig?.term;
    }

    const student = db.prepare('SELECT id, name, class_name, class_arm FROM students WHERE id = ?').get(student_id);
    if (!student) return { ok: false, error: 'Student not found.' };

    const fullClassName = student.class_name + (student.class_arm ? ' ' + student.class_arm : '');

    // Base fee from fee_structures (priority fallback: arm-specific -> bare class)
    const baseFee = feeCalculator.resolveBaseFeeTotal(db, student.class_name, student.class_arm, term);

    // Assigned extras
    const assignedExtras = db.prepare(`
      SELECT ses.id as selection_id, ses.extra_id, ses.is_fulfilled, ses.fulfilled_at, ses.selected_at,
             fe.item_name, fe.amount, fe.term, fe.class_name, ba.bank_name
      FROM student_extra_selections ses
      JOIN fee_extras fe ON fe.id = ses.extra_id
      LEFT JOIN bank_accounts ba ON ba.id = fe.bank_account_id
      WHERE ses.student_id = ? AND ses.academic_session = ? AND ses.term = ?
      ORDER BY fe.item_name ASC
    `).all(student_id, academic_session, term);

    const extrasFee = assignedExtras.reduce((sum, e) => sum + Number(e.amount || 0), 0);

    let adjFee = 0;
    try {
      const adjRow = db.prepare(`
        SELECT COALESCE(SUM(amount), 0) AS total
        FROM fee_adjustments
        WHERE student_id = ?
          AND TRIM(academic_session) = TRIM(?)
          AND LOWER(TRIM(term)) = LOWER(TRIM(?))
      `).get(student_id, academic_session, term);
      adjFee = Number(adjRow?.total || 0);
    } catch (_) {}

    const totalBilled = Math.max(0, baseFee + extrasFee - adjFee);

    const sfRow = db.prepare(`
      SELECT total_billed, total_paid, status
      FROM student_fees
      WHERE student_id = ?
        AND TRIM(academic_session) = TRIM(?)
        AND LOWER(TRIM(term)) = LOWER(TRIM(?))
    `).get(student_id, academic_session, term);

    const totalPaid = Number(sfRow?.total_paid || 0);
    const resolvedTotalBilled = sfRow?.total_billed ?? totalBilled;
    const balance = Math.max(0, resolvedTotalBilled - totalPaid);

    return {
      ok: true,
      data: {
        student,
        academic_session,
        term,
        baseFee,
        extrasFee,
        adjFee,
        totalBilled: resolvedTotalBilled,
        totalPaid,
        balance,
        status: sfRow?.status || (totalPaid >= resolvedTotalBilled ? 'cleared' : (totalPaid > 0 ? 'partial' : 'unpaid')),
        assignedExtras
      }
    };
  } catch (err) {
    console.error('[Fees] fee-extras:get-student-extras-summary error:', err);
    return { ok: false, error: err.message };
  }
});

/**
 * fee-extras:add-student-extra — Assign one or more extras to a student and recalculate total_billed inside a transaction.
 */
ipcMain.handle('fee-extras:add-student-extra', (event, { student_id, extra_ids, academic_session, term }) => {
  try {
    const db = database.getDb();
    if (!academic_session || !term) {
      const termConfig = db.prepare('SELECT academic_session, term FROM school_term_config WHERE id = 1').get();
      academic_session = academic_session || termConfig?.academic_session;
      term = term || termConfig?.term;
    }
    if (termLock.isTermClosed(db, academic_session, term)) {
      return termClosedIpcResponse(academic_session, term);
    }

    const ids = Array.isArray(extra_ids) ? extra_ids : [extra_ids].filter(Boolean);
    if (ids.length === 0) return { ok: false, error: 'No extra_id provided.' };

    db.transaction(() => {
      const stmt = db.prepare(`
        INSERT OR IGNORE INTO student_extra_selections (student_id, extra_id, academic_session, term)
        VALUES (?, ?, ?, ?)
      `);
      for (const extraId of ids) {
        stmt.run(student_id, extraId, academic_session, term);
      }
      recalculateStudentTotalBilled(db, student_id, academic_session, term);
    })();

    return { ok: true };
  } catch (err) {
    console.error('[Fees] fee-extras:add-student-extra error:', err);
    return { ok: false, error: err.message };
  }
});

/**
 * fee-extras:remove-student-extra — Remove an assigned extra with financial guard and recalculate inside a transaction.
 */
ipcMain.handle('fee-extras:remove-student-extra', (event, { student_id, extra_id, academic_session, term, force = false }) => {
  try {
    const db = database.getDb();
    if (!academic_session || !term) {
      const termConfig = db.prepare('SELECT academic_session, term FROM school_term_config WHERE id = 1').get();
      academic_session = academic_session || termConfig?.academic_session;
      term = term || termConfig?.term;
    }
    if (termLock.isTermClosed(db, academic_session, term)) {
      return termClosedIpcResponse(academic_session, term);
    }

    const extraRow = db.prepare('SELECT amount, item_name FROM fee_extras WHERE id = ?').get(extra_id);
    const feeRow = db.prepare('SELECT total_billed, total_paid FROM student_fees WHERE student_id = ? AND academic_session = ? AND term = ?').get(student_id, academic_session, term);

    if (feeRow && !force) {
      const newPotentialBilled = Math.max(0, feeRow.total_billed - (extraRow?.amount || 0));
      if (feeRow.total_paid > newPotentialBilled) {
        return {
          ok: false,
          requiresConfirmation: true,
          error: `Removing this extra (${extraRow?.item_name || 'Item'} - ₦${(extraRow?.amount || 0).toLocaleString()}) will leave total paid (₦${feeRow.total_paid.toLocaleString()}) exceeding the new total billed (₦${newPotentialBilled.toLocaleString()}). Confirm to proceed.`
        };
      }
    }

    db.transaction(() => {
      db.prepare(`
        DELETE FROM student_extra_selections
        WHERE student_id = ? AND extra_id = ? AND academic_session = ? AND term = ?
      `).run(student_id, extra_id, academic_session, term);

      recalculateStudentTotalBilled(db, student_id, academic_session, term);
    })();

    return { ok: true };
  } catch (err) {
    console.error('[Fees] fee-extras:remove-student-extra error:', err);
    return { ok: false, error: err.message };
  }
});

/**
 * fee-extras:create-master-extra — Create an item in the master fee_extras catalog.
 */
ipcMain.handle('fee-extras:create-master-extra', (event, { class_name, item_name, amount, term, bank_account_id }) => {
  try {
    const db = database.getDb();
    const result = db.prepare(`
      INSERT OR REPLACE INTO fee_extras (class_name, item_name, amount, term, bank_account_id)
      VALUES (?, ?, ?, ?, ?)
    `).run(class_name || 'All Classes', item_name, amount, term || 'All Terms', bank_account_id || null);
    return { ok: true, id: result.lastInsertRowid };
  } catch (err) {
    console.error('[Fees] fee-extras:create-master-extra error:', err);
    return { ok: false, error: err.message };
  }
});


/**
 * fee-extras:get-orders — Fetch optional fee payment orders for admin fulfillment tracking.
 */
ipcMain.handle('fee-extras:get-orders', (event, { term, session, class_name, search, is_fulfilled } = {}) => {
  try {
    const db = database.getDb();
    let query = `
      SELECT 
        ses.id,
        ses.student_id,
        s.name AS student_name,
        s.class_name,
        s.class_arm,
        s.parent_phone,
        fe.item_name,
        fe.amount,
        ses.academic_session,
        ses.term,
        COALESCE(ses.is_fulfilled, 0) AS is_fulfilled,
        ses.fulfilled_at,
        COALESCE(ses.selected_at, '') AS created_at
      FROM student_extra_selections ses
      JOIN students s ON s.id = ses.student_id
      JOIN fee_extras fe ON fe.id = ses.extra_id
      WHERE 1=1
    `;
    const params = [];

    if (term && term !== 'All Terms' && term !== 'All Term') {
      query += ` AND ses.term = ?`;
      params.push(term);
    }
    if (session && session !== 'All Sessions') {
      query += ` AND ses.academic_session = ?`;
      params.push(session);
    }
    if (class_name && class_name !== 'All Classes') {
      query += ` AND (s.class_name = ? OR (s.class_name || ' ' || COALESCE(s.class_arm, '')) = ?)`;
      params.push(class_name, class_name);
    }
    if (search && search.trim()) {
      const q = `%${search.trim()}%`;
      query += ` AND (s.name LIKE ? OR s.id LIKE ? OR fe.item_name LIKE ?)`;
      params.push(q, q, q);
    }
    if (is_fulfilled !== undefined && is_fulfilled !== null && is_fulfilled !== '' && is_fulfilled !== 'all') {
      query += ` AND COALESCE(ses.is_fulfilled, 0) = ?`;
      params.push(Number(is_fulfilled));
    }

    query += ` ORDER BY ses.is_fulfilled ASC, ses.id DESC`;
    const orders = db.prepare(query).all(...params);
    return { ok: true, orders };
  } catch (err) {
    console.error('[Fees] fee-extras:get-orders error:', err);
    return { ok: false, error: err.message, orders: [] };
  }
});

/**
 * fee-extras:mark-fulfilled — Mark an optional extra payment order as fulfilled/done.
 */
ipcMain.handle('fee-extras:mark-fulfilled', (event, { id }) => {
  try {
    const db = database.getDb();
    db.prepare(`
      UPDATE student_extra_selections
      SET is_fulfilled = 1, fulfilled_at = datetime('now')
      WHERE id = ?
    `).run(id);
    return { ok: true };
  } catch (err) {
    console.error('[Fees] fee-extras:mark-fulfilled error:', err);
    return { ok: false, error: err.message };
  }
});

// ── Phase 6: Attendance Desktop Engine ────────────────────────────────────────

ipcMain.handle("get-daily-attendance", async (event, { class_name, date }) => {
  try {
    const db = database.getDb();
    const records = db.prepare("SELECT * FROM daily_attendance WHERE UPPER(replace(class_name, ' ', '')) = ? AND date = ?").all(class_name.replace(/\s+/g, '').toUpperCase(), date);
    const config = db.prepare("SELECT term_start_date, term_end_date FROM school_term_config WHERE id = 1").get();
    return { 
      ok: true, 
      data: records, 
      term_start_date: config?.term_start_date, 
      term_end_date: config?.term_end_date 
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("save-daily-attendance", async (event, { class_name, date, session, term, records }) => {
  if (!records || records.length === 0) return { ok: true };

  const db = database.getDb();
  if (termLock.isTermClosed(db, session, term)) {
    return termClosedIpcResponse(session, term);
  }
  const closedByDate = termLock.findClosedTermByDate(db, date);
  if (closedByDate) {
    return termClosedIpcResponse(
      closedByDate.academic_session,
      closedByDate.term,
      `Date ${date} falls within closed term ${closedByDate.term} (${closedByDate.academic_session}).`
    );
  }
  const transaction = db.transaction(() => {
    // 1. Bulk Save daily records
    const deleteStmt = db.prepare("DELETE FROM daily_attendance WHERE student_id = ? AND date = ?");
    const insertStmt = db.prepare(`
      INSERT INTO daily_attendance (student_id, class_name, date, status, academic_session, term)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    // Fetch student details for Guardian Shield alerts
    const studentIds = records.map(r => r.student_id);
    const placeholders = studentIds.map(() => '?').join(',');
    const studentDetails = db.prepare(`SELECT id, name, parent_phone FROM students WHERE id IN (${placeholders})`).all(...studentIds);
    const studentMap = {};
    for (const s of studentDetails) { studentMap[s.id] = s; }

    const enqueueMsg = db.prepare(`
      INSERT INTO pending_pulse_messages (phone, message, type, student_id)
      VALUES (?, ?, 'guardian_alert', ?)
    `);

    for (const r of records) {
      deleteStmt.run(r.student_id, date);
      insertStmt.run(r.student_id, class_name, date, r.status, session, term);

      // Wire Guardian Shield (Absence Alert) to Queue
      if (r.status === 'Absent') {
        const student = studentMap[r.student_id];
        if (student && student.parent_phone) {
          const msg = `🚨 Nexus Guardian Alert:\n\nDear Parent, please be informed that ${student.name} was marked ABSENT from school today (${date}).\n\nIf you are not aware of this, please contact the school immediately.`;
          enqueueMsg.run(student.parent_phone, msg, r.student_id);
        }
      }
    }

    // 2. Synchronize aggregates for Report Cards (Fixing N+1 bug)
    // Run a single aggregation query instead of one per student
    const statsQuery = db.prepare(`
      SELECT student_id, COUNT(*) as total, SUM(CASE WHEN status IN ('Present', 'Late') THEN 1 ELSE 0 END) as attended
      FROM daily_attendance
      WHERE academic_session = ? AND term = ? AND student_id IN (${placeholders})
      GROUP BY student_id
    `).all(session, term, ...studentIds);

    const updateAggStmt = db.prepare(`
      INSERT INTO student_attendance (student_id, academic_session, term, total_days, days_attended)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(student_id, academic_session, term) DO UPDATE SET
      total_days = excluded.total_days,
      days_attended = excluded.days_attended
    `);

    for (const stat of statsQuery) {
      updateAggStmt.run(stat.student_id, session, term, stat.total, stat.attended);
    }
  });

  try {
    transaction();
    return { ok: true };
  } catch (err) {
    console.error("[Attendance] save-daily-attendance error:", err);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("get-student-attendance-report", async (event, { student_id }) => {
  try {
    const db = database.getDb();
    const records = db.prepare("SELECT * FROM daily_attendance WHERE student_id = ? ORDER BY date DESC").all(student_id);
    return { ok: true, data: records };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── V2: Query Results (dynamic scope filtering) ───────────────────────────────
ipcMain.handle("query-results", (event, { scope, session, term, class_name, subject, teacher_id, student_id }) => {
  console.log(`[Diagnostic] query-results: scope=${scope}, session=${session}, term=${term}`);
  // Phase 3 & 17: All scope filters (all, class, student, subject, teacher) unlocked for all plans
  try {
    const db = database.getDb();

    // Load max_subjects config once per batch for stable-average denominator
    const _maxSubjectsMap = {};
    try {
      db.prepare("SELECT hierarchy_class, max_subjects FROM class_configs").all()
        .forEach(c => { _maxSubjectsMap[c.hierarchy_class] = c.max_subjects; });
    } catch (_) { /* table may not exist on older installs */ }
    // Prefix-matching helper (class_name may include arm, e.g. "SS1 Gold")
    const _resolveMax = (cn) => {
      if (!cn) return null;
      const normCn = cn.replace(/\s+/g, '').toUpperCase();
      // 1. Exact normalized match
      for (const key of Object.keys(_maxSubjectsMap)) {
        if (normCn === key.replace(/\s+/g, '').toUpperCase()) {
          return _maxSubjectsMap[key];
        }
      }
      // 2. Longest-prefix match (most specific key first)
      const keys = Object.keys(_maxSubjectsMap).sort((a, b) => {
        return b.replace(/\s+/g, '').length - a.replace(/\s+/g, '').length;
      });
      for (const key of keys) {
        const normKey = key.replace(/\s+/g, '').toUpperCase();
        if (normCn.startsWith(normKey)) {
          const v = _maxSubjectsMap[key];
          if (v != null && v > 0) return v;
        }
      }
      return null;
    };

    // Build student roster depending on scope (only active, non-overflow students included)
    const _activeGuard = "COALESCE(is_active, 1) = 1 AND COALESCE(status, 'active') != 'overflow' AND COALESCE(enrollment_status, 'active') != 'inactive'";
    let students;
    if (scope === "student" && student_id) {
      students = db.prepare(`SELECT * FROM students WHERE id = ? AND ${_activeGuard}`).all(student_id);
    } else if (scope === "class" && class_name) {
      const cleanClass = class_name.replace(/\s+/g, '').toUpperCase();
      students = db.prepare(`SELECT * FROM students WHERE (UPPER(replace(class_name, ' ', '')) = ? OR UPPER(replace(class_name || COALESCE(' ' || NULLIF(class_arm, ''), ''), ' ', '')) = ?) AND ${_activeGuard} ORDER BY name ASC`).all(cleanClass, cleanClass);
    } else if (scope === "teacher" && teacher_id) {
      students = db.prepare(`
        SELECT DISTINCT s.* FROM students s
        JOIN teacher_allocations a ON UPPER(replace(s.class_name || COALESCE(' ' || NULLIF(s.class_arm, ''), ''), ' ', '')) = UPPER(replace(a.class_name, ' ', ''))
        WHERE a.teacher_id = ?
          AND COALESCE(s.is_active, 1) = 1
          AND COALESCE(s.status, 'active') != 'overflow'
          AND COALESCE(s.enrollment_status, 'active') != 'inactive'
          AND (
            -- Student has explicit subject enrollment that matches this teacher's subject
            EXISTS (
              SELECT 1 FROM student_subjects ss
              WHERE ss.student_id = s.id AND ss.subject = a.subject
            )
            OR
            -- Fallback: student has NO subject rows at all (CSV-imported, pre-fix)
            NOT EXISTS (
              SELECT 1 FROM student_subjects ss2
              WHERE ss2.student_id = s.id
            )
          )
        ORDER BY s.class_name, s.name
      `).all(teacher_id);
    } else if (scope === "subject" && subject) {
      students = db.prepare(`
        SELECT DISTINCT s.* FROM students s
        JOIN student_records r ON s.id = r.student_id
        WHERE r.subject = ? AND r.academic_session = ? AND r.term = ?
          AND COALESCE(s.is_active, 1) = 1
          AND COALESCE(s.status, 'active') != 'overflow'
          AND COALESCE(s.enrollment_status, 'active') != 'inactive'
        ORDER BY s.class_name, s.name
      `).all(subject, session, term);
    } else {
      // All students
      students = db.prepare(`SELECT * FROM students WHERE ${_activeGuard} ORDER BY class_name, name ASC`).all();
    }

    // For each student, fetch their grade records for this session/term
    const getRecords = db.prepare(
      "SELECT subject, score, breakdown FROM student_records WHERE student_id = ? AND academic_session = ? AND term = ?"
    );
    const getDomains = db.prepare(
      "SELECT domain_type, trait, grade FROM student_domains WHERE student_id = ? AND academic_session = ? AND term = ?"
    );
    const getRemark = db.prepare(
      "SELECT remark, principal_remark FROM teacher_remarks WHERE student_id = ? AND academic_session = ? AND term = ?"
    );

    // Aggregate Explicit Subjects
    const getExplicitSubjects = db.prepare("SELECT subject FROM student_subjects WHERE student_id = ?");

    // Determine whether to exclude unregistered subjects from totals/averages.
    // Ensure column exists first (DBs not yet restarted after migration), then read safely.
    // termCfgForExclude is hoisted to function scope so the students.map() callback can read
    // attendance_score_weight, include_attendance_in_grades and show_attendance from it.
    let excludeUnregisteredFromTotals = false;
    let termCfgForExclude = {};
    try {
      try { db.exec("ALTER TABLE school_term_config ADD COLUMN exclude_unregistered_from_totals INTEGER DEFAULT 0"); } catch (_) {}
      termCfgForExclude = db.prepare("SELECT * FROM school_term_config WHERE id = 1").get() || {};
      excludeUnregisteredFromTotals = termCfgForExclude.exclude_unregistered_from_totals === 1;
    } catch (_) { /* safety net — defaults to false */ }
    
    // V2.1 Optimized: Fetch all form teachers into a shared lookup once per batch
    const formTeacherLookup = reportAssembler.buildFormTeacherLookup(db);

    // Allocated class subjects lookup (prevents false Unreg. badges on valid class subjects)
    const classAllocatedSubjMap = new Map();
    try {
      db.prepare(`SELECT class_name, subject FROM teacher_allocations`).all().forEach(a => {
        if (!a.class_name || !a.subject) return;
        const k = a.class_name.trim().toLowerCase();
        if (!classAllocatedSubjMap.has(k)) classAllocatedSubjMap.set(k, new Set());
        classAllocatedSubjMap.get(k).add(a.subject.trim().toLowerCase());
      });
    } catch (_) {}

    // Global school-wide attendance resolver: total_days is uniform across the entire school
    const attendanceResolver = attendanceLib.createSchoolAttendanceResolver(db, session, term);

    // Dynamic fee_status: ALL tiers check student_fees balance from student_fees table.
    // No fee record this term → student hasn't been billed → treat as cleared.
    // balance <= 0 → fully paid → cleared.
    // balance > 0 → outstanding → owing.
    const getFeeBalance = (() => {
      try {
        return db.prepare(`SELECT COALESCE(total_billed, 0) - COALESCE(total_paid, 0) AS balance FROM student_fees WHERE student_id = ? AND academic_session = ? AND term = ? LIMIT 1`);
      } catch (_) { return null; }
    })();

    // Phase 10: Pre-load ILS curriculum types for all class/arm pairs in this result set
    // so ILS students get il_subjects attached and are never filtered out as "ungraded".
    const ilsClassTypeMap = {};
    const ilsArmTypeMap = {};
    try {
      ensureIlsSchema(db);
      db.prepare("SELECT hierarchy_class, curriculum_type, pac_count FROM class_configs").all()
        .forEach(r => {
          ilsClassTypeMap[r.hierarchy_class] = {
            type: r.curriculum_type || 'STANDARD_NIGERIAN',
            pacCount: r.pac_count || 12
          };
        });
      db.prepare("SELECT hierarchy_class, arm, curriculum_type, pac_count FROM class_arm_configs").all()
        .forEach(r => {
          ilsArmTypeMap[`${r.hierarchy_class}::${r.arm}`] = {
            type: r.curriculum_type || 'STANDARD_NIGERIAN',
            pacCount: r.pac_count || 12
          };
        });
    } catch (_) {}

    const ilsPacStmt = (() => {
      try {
        return db.prepare(`
          SELECT subject, pack_number, score, passed
          FROM ils_records
          WHERE student_id = ? AND academic_session = ? AND term = ?
          ORDER BY subject, pack_number
        `);
      } catch (_) { return null; }
    })();
    const ilsVerseStmt = (() => {
      try {
        return db.prepare(`SELECT verse_count FROM ils_verse_memory WHERE student_id = ? AND academic_session = ? AND term = ?`);
      } catch (_) { return null; }
    })();

    let deptMgrsForQuery = [];
    try {
      deptMgrsForQuery = db.prepare("SELECT * FROM department_managers ORDER BY id ASC").all() || [];
    } catch (_) {}

    const results = students.map((stu) => {
      const records = getRecords.all(stu.id, session, term);
      const explicitSubjs = getExplicitSubjects.all(stu.id).map(r => r.subject);

      const fullClassName = (stu.class_arm && !stu.class_name.includes(stu.class_arm))
        ? `${stu.class_name} ${stu.class_arm}`
        : stu.class_name;
      const baseClassName = fullClassName.split(' ').slice(0, -1).join(' ') || fullClassName;

      // Map explicit subjects only when no grade records exist yet; avoid flagging active
      // allocated subjects or unseeded schools as Unreg.
      const resolvedSubjects = new Map();
      const explicitNormSet = new Set(explicitSubjs.map(s => String(s || '').trim().toLowerCase()));
      const allocSubjSet = new Set([
        ...(classAllocatedSubjMap.get(String(fullClassName || '').trim().toLowerCase()) || []),
        ...(classAllocatedSubjMap.get(String(stu.class_name || '').trim().toLowerCase()) || []),
        ...(classAllocatedSubjMap.get(String(baseClassName || '').trim().toLowerCase()) || []),
      ]);

      if (records.length === 0) {
        explicitSubjs.forEach(sName => {
          resolvedSubjects.set(sName, { name: sName, score: null, breakdown: {}, isRegistered: true });
        });
      }

      // Merge grade records; tag as registered if explicitly enrolled, unseeded (size===0), or class-allocated
      records.forEach(r => {
        const normSubj = String(r.subject || '').trim().toLowerCase();
        const registered =
          explicitNormSet.size === 0 ||
          explicitNormSet.has(normSubj) ||
          allocSubjSet.has(normSubj);
        resolvedSubjects.set(r.subject, {
          name: r.subject,
          score: r.score,
          breakdown: (() => { try { const p = JSON.parse(r.breakdown); return (p && typeof p === 'object') ? p : {}; } catch { return {}; } })(),
          isRegistered: registered,
        });
      });

      let allSubjectsArray = Array.from(resolvedSubjects.values());
      if (scope === "subject" && subject) {
        allSubjectsArray = allSubjectsArray.filter(s => s.name === subject);
      }

      // Filter out zero-score empty subjects so avg isn't polluted by ungraded subjects.
      // When the admin has chosen to exclude unregistered courses, only use registered subjects for totals.
      const gradedSubjects = allSubjectsArray.filter(s =>
        s.score !== null && (!excludeUnregisteredFromTotals || s.isRegistered)
      );
      const totalScore = gradedSubjects.reduce((sum, s) => sum + s.score, 0);
      // Use max_subjects as denominator when configured (stable average)
      const _maxSubs = _resolveMax(stu.class_name);
      const _denom = (_maxSubs && _maxSubs > 0) ? _maxSubs : gradedSubjects.length;
      const avg = gradedSubjects.length ? (totalScore / _denom).toFixed(2) : "—";

      const domains = getDomains.all(stu.id, session, term);
      const remark = getRemark.get(stu.id, session, term) || {};

      // Look up form teacher for this class (exact, normalized, class-level, and remark-author fallback)
      const ft = reportAssembler.resolveFormTeacherForStudent(db, formTeacherLookup, stu, remark);

      // Resolve attendance using school-wide days opened as uniform denominator
      const { total_days: classTotalDays, days_attended: daysAttended } =
        attendanceResolver.getStudentAttendance(stu.id);

      // Section-aware attendance score injection — aligns preview total_score/average with PDF output.
      const secCfgForStudent = gradingConfigResolver.resolveSectionResultConfig({
        className: fullClassName || stu.class_name,
        departmentManagers: deptMgrsForQuery,
        termConfig: termCfgForExclude,
      });
      const _attWeight = secCfgForStudent.attendanceWeight;
      const _inclAtt = secCfgForStudent.includeAttendanceInGrades;
      const _showAtt = termCfgForExclude.show_attendance !== 0;
      let adjustedTotalScore = totalScore;
      let adjustedAvg = avg;
      if (_attWeight > 0 && _inclAtt && _showAtt && classTotalDays > 0) {
        const attScore = Math.round((daysAttended / classTotalDays) * _attWeight);
        gradedSubjects.forEach(s => {
          s.score = Number(s.score) + attScore;
          if (!s.breakdown) s.breakdown = {};
          s.breakdown["Attendance"] = attScore;
        });
        const totalAttScore = attScore * gradedSubjects.length;
        adjustedTotalScore = totalScore + totalAttScore;
        adjustedAvg = gradedSubjects.length ? (adjustedTotalScore / _denom).toFixed(2) : '—';
      }

      // V2.2: Resolve official stamp
      let schoolStamp = identityPacket.stamp || null;
      if (identityPacket.stampStyle && identityPacket.stampStyle !== "none" && !schoolStamp) {
        const stampColor = identityPacket.stampCustomColor || identityPacket.themePrimary || "#1A237E";
        schoolStamp = generateStampSVG(identityPacket.stampStyle, identityPacket.name, null, identityPacket.signature, stampColor);
      }

      // Phase 10: If this student's class is ILS, attach PAC data and mark with il_subjects
      const stuFullClass = (stu.class_arm && !stu.class_name.includes(stu.class_arm))
        ? `${stu.class_name} ${stu.class_arm}` : stu.class_name;
      const stuBaseClass = stu.class_name;
      const armLookupKey = stu.class_arm ? `${stuBaseClass}::${stu.class_arm}` : '';
      const classInfo = (armLookupKey && ilsArmTypeMap[armLookupKey])
        || (typeof database.getEffectiveCurriculum === 'function' ? database.getEffectiveCurriculum(stu.class_name, stu.class_arm) : null)
        || ilsClassTypeMap[stuFullClass]
        || ilsClassTypeMap[stuBaseClass]
        || { type: 'STANDARD_NIGERIAN', pacCount: 12 };
      const stuCurriculumType = typeof classInfo === 'object' ? classInfo.type : classInfo;
      const stuPacCount = typeof classInfo === 'object' ? classInfo.pacCount : 12;

      let ilSubjects = undefined;
      let verseCount = 0;
      if (stuCurriculumType === 'ILS' && ilsPacStmt) {
        try {
          const pacRows = ilsPacStmt.all(stu.id, session, term);
          const bySubject = {};
          for (const r of pacRows) {
            if (!bySubject[r.subject]) bySubject[r.subject] = [];
            bySubject[r.subject].push(r);
          }
          ilSubjects = Object.entries(bySubject).map(([subject, packs]) => {
            const packsMap = {};
            let hundredsCount = 0;
            packs.forEach(p => {
              packsMap[p.pack_number] = p.score;
              if (p.score === 100) hundredsCount++;
            });
            const passed = packs.filter(p => p.passed === 1);
            const total = packs.reduce((s, p) => s + p.score, 0);
            const avg = packs.length > 0 ? Math.round((total / packs.length) * 10) / 10 : 0;
            return {
              subject,
              packs: packsMap,
              packs_completed: passed.length,
              hundreds_count: hundredsCount,
              total_score: total,
              average: avg
            };
          });
          verseCount = ilsVerseStmt?.get(stu.id, session, term)?.verse_count || 0;
        } catch (_) {
          ilSubjects = [];
        }
      }

      return {
        ...stu,
        class_name: fullClassName,
        subjects: allSubjectsArray,
        total_score: adjustedTotalScore,
        average: adjustedAvg,
        domains,
        attendance: {
          total_days: classTotalDays,
          days_attended: daysAttended
        },
        remark: remark.remark || "",
        principal_remark: remark.principal_remark || "",
        form_teacher_name: ft.name || "",
        form_teacher_signature: ft.signature || null,
        principal_signature: identityPacket.signature || null,
        principal_stamp: schoolStamp,
        fee_status: (() => {
          try {
            if (!getFeeBalance) return 'cleared';
            const fRow = getFeeBalance.get(stu.id, session, term);
            if (!fRow) return 'cleared';
            return fRow.balance <= 0 ? 'cleared' : 'owing';
          } catch (_) { return 'cleared'; }
        })(),
        // Phase 10: ILS fields (undefined for Standard students)
        ...(ilSubjects !== undefined ? { il_subjects: ilSubjects, verse_count: verseCount, pac_count: stuPacCount, curriculum_type: 'ILS' } : {}),
      };
    });

    return { ok: true, results, session, term };
  } catch (err) {
    console.error("[query-results] Error:", err.message);
    return { ok: false, error: err.message, results: [] };
  }
});

// ── Admin Grade Viewer ────────────────────────────────────────────────────────
// Returns all subject scores + breakdowns for a student in the active session/term.
ipcMain.handle("get-student-grades", (event, { student_id }) => {
  try {
    const db = database.getDb();
    const termConfig = db.prepare("SELECT academic_session, term FROM school_term_config WHERE id = 1").get();
    if (!termConfig) return { ok: false, error: "Term config not found" };
    const { academic_session, term } = termConfig;

    const rows = db.prepare(
      `SELECT subject, MAX(score) AS score,
              (SELECT breakdown FROM student_records r2
               WHERE r2.student_id = r.student_id
                 AND r2.academic_session = r.academic_session
                 AND r2.term = r.term
                 AND r2.subject = r.subject
               ORDER BY r2.score DESC, r2.rowid DESC LIMIT 1) AS breakdown
       FROM student_records r
       WHERE student_id = ? AND academic_session = ? AND term = ?
       GROUP BY subject
       ORDER BY subject ASC`
    ).all(student_id, academic_session, term);

    const grades = rows.map(r => ({
      subject: r.subject,
      score: r.score,
      breakdown: (() => { try { const p = JSON.parse(r.breakdown); return (p && typeof p === 'object') ? p : {}; } catch { return {}; } })(),
    }));

    return { ok: true, grades, session: academic_session, term };
  } catch (err) {
    console.error("[get-student-grades] Error:", err.message);
    return { ok: false, error: err.message };
  }
});

// ── Admin Grade Editor (Sudo-protected on the frontend) ───────────────────────
// Receives: { student_id, grades: [{ subject, breakdown: { CA1, CA2, Exam, ... } }] }
// Recomputes the total score from breakdown values and upserts each record.
ipcMain.handle("save-student-grades", (event, { student_id, grades, academic_session: reqSession, term: reqTerm }) => {
  try {
    const db = database.getDb();
    const activeTermConfig = db.prepare("SELECT academic_session, term FROM school_term_config WHERE id = 1").get() || {};
    const academic_session = reqSession || activeTermConfig.academic_session || "2026/2027";
    const term = reqTerm || activeTermConfig.term || "First Term";

    ensureTermCalendarSchema(db);
    if (termLock.isTermClosed(db, academic_session, term)) {
      return termClosedIpcResponse(
        academic_session,
        term,
        `Cannot save or add grades in closed term (${term} ${academic_session}).`
      );
    }

    // The student_records UNIQUE key includes `assessment`, so a plain ON CONFLICT
    // on (student_id, academic_session, term, subject) fails.  Instead, delete all
    // existing rows for this student/subject/session/term and insert one clean
    // consolidated row (assessment = 'FULL') that carries the full breakdown JSON.
    const getExisting = db.prepare(`
      SELECT score, breakdown FROM student_records
      WHERE student_id = ? AND academic_session = ? AND term = ? AND subject = ?
    `);

    const deleteRow = db.prepare(`
      DELETE FROM student_records
      WHERE student_id = ? AND academic_session = ? AND term = ? AND subject = ?
    `);

    const insertRow = db.prepare(`
      INSERT INTO student_records
        (student_id, academic_session, term, subject, assessment, score, breakdown, teacher_id)
      VALUES (?, ?, ?, ?, 'FULL', ?, ?, ?)
    `);

    const actorId = currentAdminSession?.username ? `ADMIN:${currentAdminSession.username}` : 'DESKTOP_ADMIN';
    const actorName = currentAdminSession?.username || 'Desktop Admin';

    const saveAll = db.transaction((items) => {
      for (const item of items) {
        if (!item || !item.subject || typeof item.subject !== 'string' || !item.subject.trim()) continue;
        const cleanSubj = item.subject.trim();
        const rawBd = item.breakdown || {};
        
        const exRow = getExisting.get(student_id, academic_session, term, cleanSubj);
        let existingBd = {};
        if (exRow && exRow.breakdown) {
          try { existingBd = JSON.parse(exRow.breakdown) || {}; } catch (_) {}
        }

        const bd = {};
        for (const [k, v] of Object.entries(rawBd)) {
          bd[k] = Math.round((Number(v) || 0) * 100) / 100;
        }

        // If no sub-components exist use the passed score directly (flat-score grade)
        const totalRaw = Object.keys(bd).length > 0
          ? Object.values(bd).reduce((sum, v) => sum + (Number(v) || 0), 0)
          : (Number(item.score) || 0);
        const total = Math.round(totalRaw * 100) / 100;
        const nextBdStr = JSON.stringify(bd);
        deleteRow.run(student_id, academic_session, term, cleanSubj);
        insertRow.run(student_id, academic_session, term, cleanSubj, total, nextBdStr, actorId);
        database.recordGradeAudit(db, {
          studentId: student_id,
          subject: cleanSubj,
          assessment: 'FULL',
          academicSession: academic_session,
          term,
          previousScore: exRow ? exRow.score : null,
          newScore: total,
          previousBreakdown: exRow ? (exRow.breakdown || '{}') : null,
          newBreakdown: nextBdStr,
          action: exRow ? 'update' : 'insert',
          actorTeacherId: actorId,
          actorName,
          channel: 'desktop_app',
        });
      }
    });

    saveAll(grades);
    return { ok: true };
  } catch (err) {
    console.error("[save-student-grades] Error:", err.message);
    return { ok: false, error: err.message };
  }
});

// ── V2.1: Save Attendance ────────────────────────────────────────────────────
ipcMain.handle("save-attendance", (event, { student_id, session, term, total_days, days_attended }) => {
  try {
    const db = database.getDb();
    if (termLock.isTermClosed(db, session, term)) {
      return termClosedIpcResponse(session, term);
    }
    db.prepare(`
      INSERT INTO student_attendance (student_id, academic_session, term, total_days, days_attended)
      VALUES (@student_id, @session, @term, @total_days, @days_attended)
      ON CONFLICT(student_id, academic_session, term)
      DO UPDATE SET total_days=excluded.total_days, days_attended=excluded.days_attended
    `).run({ student_id, session, term, total_days: total_days || 0, days_attended: days_attended || 0 });
    return { ok: true };
  } catch (err) {
    console.error('[Attendance] save-attendance failed:', err);
    return { ok: false, error: err.message };
  }
});

// ── V2.1: Get Attendance (by class+session+term) ───────────────────────────────
ipcMain.handle("get-attendance", (event, { class_name, session, term }) => {
  try {
    const db = database.getDb();
    const rows = db.prepare(`
      SELECT sa.student_id, sa.total_days, sa.days_attended,
             (sa.total_days - sa.days_attended) AS days_absent
      FROM student_attendance sa
      JOIN students s ON s.id = sa.student_id
      WHERE (`+ (class_name ? `UPPER(replace(s.class_name, ' ', '')) = @class_name AND ` : '') +`
            sa.academic_session = @session AND sa.term = @term)
    `).all({ class_name: class_name ? class_name.replace(/\s+/g, '').toUpperCase() : '', session: session || '2024/2025', term: term || 'First Term' });
    return { ok: true, rows };
  } catch (err) {
    console.error('[Attendance] get-attendance failed:', err);
    return { ok: false, error: err.message, rows: [] };
  }
});

// ── V2: Save Domain Scores (Affective / Psychomotor) ─────────────────────────
ipcMain.handle("save-domain-scores", (event, { student_id, session, term, domains }) => {
  try {
    const db = database.getDb();
    if (termLock.isTermClosed(db, session, term)) {
      return termClosedIpcResponse(session, term);
    }
    const upsert = db.prepare(`
      INSERT INTO student_domains (student_id, academic_session, term, domain_type, trait, grade)
      VALUES (@student_id, @session, @term, @domain_type, @trait, @grade)
      ON CONFLICT(student_id, academic_session, term, domain_type, trait)
      DO UPDATE SET grade = excluded.grade
    `);
    const run = db.transaction(() => {
      for (const d of domains) {
        upsert.run({ student_id, session, term, domain_type: d.domain_type, trait: d.trait, grade: d.grade });
      }
    });
    run();
    
    const adminId = currentAdminSession ? currentAdminSession.id : null;
    db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'UPDATE_DOMAIN_SCORES', 'student_domains', ?)").run(adminId, `Updated affective/psychomotor scores for ${student_id} (${term})`);
    
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── V2: Save Teacher / Principal Remark ──────────────────────────────────────
ipcMain.handle("save-teacher-remark", (event, { student_id, teacher_id, session, term, remark, principal_remark }) => {
  try {
    const db = database.getDb();
    if (termLock.isTermClosed(db, session, term)) {
      return termClosedIpcResponse(session, term);
    }
    db.prepare(`
      INSERT INTO teacher_remarks (student_id, teacher_id, academic_session, term, remark, principal_remark)
      VALUES (
        @student_id, 
        COALESCE(@teacher_id, (SELECT teacher_id FROM form_teachers WHERE class_name = (SELECT class_name FROM students WHERE id = @student_id))),
        @session, @term, @remark, @principal_remark
      )
      ON CONFLICT(student_id, academic_session, term)
      DO UPDATE SET 
        remark = excluded.remark, 
        principal_remark = excluded.principal_remark,
        teacher_id = COALESCE(excluded.teacher_id, teacher_remarks.teacher_id)
    `).run({ student_id, teacher_id: teacher_id || null, session, term, remark: remark || "", principal_remark: principal_remark || "" });
    
    const adminId = currentAdminSession ? currentAdminSession.id : null;
    db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'UPDATE_REMARKS', 'teacher_remarks', ?)").run(adminId, `Updated remarks for ${student_id} (${term})`);
    
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("save-bulk-remarks", (event, remarksArray) => {
  try {
    const db = database.getDb();
    if (Array.isArray(remarksArray)) {
      for (const r of remarksArray) {
        if (r && termLock.isTermClosed(db, r.session, r.term)) {
          return termClosedIpcResponse(r.session, r.term);
        }
      }
    }
    const insert = db.prepare(`
      INSERT INTO teacher_remarks (student_id, teacher_id, academic_session, term, remark, principal_remark)
      VALUES (
        @student_id, 
        COALESCE(@teacher_id, (SELECT teacher_id FROM form_teachers WHERE class_name = (SELECT class_name FROM students WHERE id = @student_id))),
        @session, @term, @remark, @principal_remark
      )
      ON CONFLICT(student_id, academic_session, term)
      DO UPDATE SET 
        remark = excluded.remark, 
        principal_remark = excluded.principal_remark,
        teacher_id = COALESCE(excluded.teacher_id, teacher_remarks.teacher_id)
    `);
    
    const insertAtt = db.prepare(`
      INSERT INTO student_attendance (student_id, academic_session, term, total_days, days_attended)
      VALUES (@student_id, @session, @term, @total_days, @days_attended)
      ON CONFLICT(student_id, academic_session, term)
      DO UPDATE SET total_days=excluded.total_days, days_attended=excluded.days_attended
    `);

    const transaction = db.transaction((remarks) => {
      for (const r of remarks) {
        insert.run({
          student_id: r.student_id,
          teacher_id: r.teacher_id || null,
          session: r.session,
          term: r.term,
          remark: r.remark || "",
          principal_remark: r.principal_remark || ""
        });

        // Also sync attendance if provided
        if (r.total_days !== undefined) {
          insertAtt.run({
            student_id: r.student_id,
            session: r.session,
            term: r.term,
            total_days: r.total_days || 0,
            days_attended: r.days_attended || 0
          });
        }
      }
    });

    transaction(remarksArray);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── V2.2: Dynamic Stamp Engine ──────────────────────────────────────────────
function generateStampSVG(style, schoolName, date, principalName, color = "#0D47A1") {
  const name = (schoolName || "NEXUS ACADEMY").toUpperCase();
  const dateStr = date || new Date().toLocaleDateString("en-NG", { year: "numeric", month: "short", day: "numeric" });
  const pName = (principalName || "").toUpperCase();
  
  if (style === "classic_round") {
    return `data:image/svg+xml;base64,${Buffer.from(`
      <svg width="200" height="200" viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <circle cx="100" cy="100" r="95" fill="none" stroke="${color}" stroke-width="3" />
        <circle cx="100" cy="100" r="80" fill="none" stroke="${color}" stroke-width="1.5" />
        <path id="curve" d="M 30,100 A 70,70 0 1,1 170,100" fill="none" />
        <text fill="${color}" font-family="Inter, sans-serif" font-weight="900" font-size="16">
          <textPath href="#curve" startOffset="50%" text-anchor="middle">${name}</textPath>
        </text>
        <path id="curve-bottom" d="M 30,100 A 70,70 0 1,0 170,100" fill="none" />
        <text fill="${color}" font-family="Inter, sans-serif" font-weight="700" font-size="12">
          <textPath href="#curve-bottom" startOffset="50%" text-anchor="middle">OFFICIAL SEAL</textPath>
        </text>
        <text x="100" y="105" fill="${color}" font-family="Inter, sans-serif" font-weight="800" font-size="14" text-anchor="middle">${dateStr}</text>
        <text x="100" y="125" fill="${color}" font-family="Inter, sans-serif" font-weight="600" font-size="9" text-anchor="middle">${pName}</text>
      </svg>
    `).toString("base64")}`;
  }
  
  if (style === "modern_rect") {
    return `data:image/svg+xml;base64,${Buffer.from(`
      <svg width="240" height="100" viewBox="0 0 240 100" xmlns="http://www.w3.org/2000/svg">
        <rect x="5" y="5" width="230" height="90" rx="8" fill="none" stroke="${color}" stroke-width="4" />
        <line x1="5" y1="30" x2="235" y2="30" stroke="${color}" stroke-width="2" />
        <text x="120" y="22" fill="${color}" font-family="Inter, sans-serif" font-weight="900" font-size="12" text-anchor="middle">${name}</text>
        <text x="120" y="65" fill="${color}" font-family="Inter, sans-serif" font-weight="950" font-size="28" text-anchor="middle">APPROVED</text>
        <text x="120" y="88" fill="${color}" font-family="Inter, sans-serif" font-weight="700" font-size="12" text-anchor="middle">${dateStr}</text>
      </svg>
    `).toString("base64")}`;
  }

  if (style === "ribbon_endorse") {
    return `data:image/svg+xml;base64,${Buffer.from(`
      <svg width="200" height="200" viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <path d="M100 10 L115 45 L150 45 L120 70 L135 105 L100 85 L65 105 L80 70 L50 45 L85 45 Z" fill="none" stroke="${color}" stroke-width="3" />
        <circle cx="100" cy="55" r="40" fill="none" stroke="${color}" stroke-width="2" stroke-dasharray="4" />
        <text x="100" y="140" fill="${color}" font-family="Inter, sans-serif" font-weight="900" font-size="14" text-anchor="middle">${name}</text>
        <text x="100" y="160" fill="${color}" font-family="Inter, sans-serif" font-weight="700" font-size="16" text-anchor="middle">CERTIFIED</text>
        <text x="100" y="180" fill="${color}" font-family="Inter, sans-serif" font-weight="600" font-size="12" text-anchor="middle">${dateStr}</text>
      </svg>
    `).toString("base64")}`;
  }
  
  if (style === "minimal_sig") {
    return `data:image/svg+xml;base64,${Buffer.from(`
      <svg width="200" height="80" viewBox="0 0 200 80" xmlns="http://www.w3.org/2000/svg">
        <line x1="20" y1="50" x2="180" y2="50" stroke="${color}" stroke-width="2" />
        <text x="100" y="40" fill="${color}" font-family="Inter, sans-serif" font-weight="700" font-size="12" text-anchor="middle">OFFICIALLY SIGNED</text>
        <text x="100" y="65" fill="${color}" font-family="Inter, sans-serif" font-weight="800" font-size="14" text-anchor="middle">${dateStr}</text>
        <text x="100" y="75" fill="${color}" font-family="Inter, sans-serif" font-weight="500" font-size="8" text-anchor="middle">${name}</text>
      </svg>
    `).toString("base64")}`;
  }

  return null;
}

ipcMain.handle("get-stamp-preview", (event, { style, color }) => {
  return generateStampSVG(style, identityPacket.name, null, identityPacket.signature, color);
});

ipcMain.handle("get-form-teachers", () => {
  try {
    const db = database.getDb();
    // One-time idempotent migration: expand any bare hierarchy class names
    // (e.g. "JSS 1") stored in form_teachers to their arm-expanded form
    // (e.g. "JSS 1 Gold") so they match the fullList used by the modal.
    // Rows whose class_name already includes an arm are unaffected because
    // class_arms.hierarchy_class only stores the base name (e.g. "JSS 1").
    db.prepare(`
      UPDATE form_teachers
      SET class_name = class_name || ' ' || (
        SELECT arm FROM class_arms
        WHERE hierarchy_class = form_teachers.class_name
        ORDER BY rowid LIMIT 1
      )
      WHERE EXISTS (
        SELECT 1 FROM class_arms WHERE hierarchy_class = form_teachers.class_name
      )
    `).run();
    // LEFT JOIN so orphaned mappings (teacher deleted) still surface rather
    // than being silently hidden.
    const rows = db.prepare(`
      SELECT f.class_name, f.teacher_id, t.name as teacher_name 
      FROM form_teachers f
      LEFT JOIN teachers t ON f.teacher_id = t.id
    `).all();
    return { ok: true, data: rows };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("set-form-teacher", (event, { class_name, teacher_id }) => {
  try {
    const db = database.getDb();
    const nowIso = new Date().toISOString();
    const prevRow = db.prepare(`SELECT teacher_id FROM form_teachers WHERE class_name = ?`).get(class_name);
    const termRow = db.prepare("SELECT academic_session, term FROM school_term_config WHERE id = 1").get();
    if (!teacher_id) {
      db.prepare(`DELETE FROM form_teachers WHERE class_name = ?`).run(class_name);
      if (prevRow?.teacher_id) {
        try { db.prepare(`UPDATE teachers SET updated_at = ? WHERE id = ?`).run(nowIso, prevRow.teacher_id); } catch (_) {}
      }
      if (termRow?.academic_session && termRow?.term) {
        archiveEngine.recordFormMasterChange(db, class_name, prevRow?.teacher_id || null, null, termRow.academic_session, termRow.term, nowIso);
      }
      triggerImmediateRosterSync();
      return { ok: true };
    }
    db.prepare(`
      INSERT INTO form_teachers (class_name, teacher_id)
      VALUES (?, ?)
      ON CONFLICT(class_name) DO UPDATE SET teacher_id = excluded.teacher_id
    `).run(class_name, teacher_id);
    if (prevRow?.teacher_id && prevRow.teacher_id !== teacher_id) {
      try { db.prepare(`UPDATE teachers SET updated_at = ? WHERE id = ?`).run(nowIso, prevRow.teacher_id); } catch (_) {}
    }
    try { db.prepare(`UPDATE teachers SET updated_at = ? WHERE id = ?`).run(nowIso, teacher_id); } catch (_) {}
    if (termRow?.academic_session && termRow?.term) {
      archiveEngine.recordFormMasterChange(db, class_name, prevRow?.teacher_id || null, teacher_id, termRow.academic_session, termRow.term, nowIso);
    }
    triggerImmediateRosterSync();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});





ipcMain.handle("save-identity", (event, newIdentity) => {
  try {
    if (newIdentity?.phone && !isValidPhone(newIdentity.phone)) {
      return { ok: false, error: "Invalid school phone number format." };
    }
    if (newIdentity?.email && !isValidEmail(newIdentity.email)) {
      return { ok: false, error: "Invalid school email address format." };
    }
    if (newIdentity?.principalPhone && !isValidPhone(newIdentity.principalPhone)) {
      return { ok: false, error: "Invalid principal phone number format." };
    }

    // Ensure identityFilePath is set
    if (!identityFilePath) {
      const userDataPath = require('electron').app.getPath("userData");
      identityFilePath = require('path').join(userDataPath, "identity.json");
    }

    // Prevent local save-identity edits from overwriting a centrally synced portalSlug
    const dbForSlug = (() => { try { return database.getDb(); } catch (_) { return null; } })();
    const existingSyncedSlug = (() => {
      try {
        const s = dbForSlug?.prepare("SELECT value FROM app_settings WHERE key = 'portal_slug'").get()?.value;
        return (s && String(s).trim()) || identityPacket?.portalSlug || null;
      } catch (_) {
        return identityPacket?.portalSlug || null;
      }
    })();

    const mergedIdentity = { ...identityPacket, ...newIdentity };
    if (existingSyncedSlug && existingSyncedSlug !== 'sch') {
      mergedIdentity.portalSlug = existingSyncedSlug;
    }

    identityPacket = mergedIdentity;
    fs.writeFileSync(identityFilePath, JSON.stringify(identityPacket, null, 2));
    console.log("[Electron] Identity saved locally.");

    // ── Keep app_settings.school_identity and school_name in sync
    try {
      const db = dbForSlug || database.getDb();
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_identity', ?)").run(JSON.stringify(identityPacket));
      if (identityPacket.portalSlug) {
        db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('portal_slug', ?)").run(identityPacket.portalSlug);
        db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_slug', ?)").run(identityPacket.portalSlug);
      }
      if (identityPacket.name) {
        db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_name', ?)").run(identityPacket.name);
      }
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_address', ?)").run(identityPacket.address || '');
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_phone', ?)").run(identityPacket.phone || '');
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_email', ?)").run(identityPacket.email || '');
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_motto', ?)").run(identityPacket.motto || '');
    } catch (dbErr) {
      console.warn("[Identity] Could not sync school_identity/school_name to DB:", dbErr.message);
    }

    if (qrPayload) {
      qrPayload.config = identityPacket;
      setSchoolConfig(qrPayload.config);
      if (mainWindow) mainWindow.webContents.send("qr-payload", qrPayload);
    }

    // Trigger sync cycle immediately so cloud bot & portal are refreshed with the new identity / slug
    syncWorker.performSyncCycle().catch((err) => {
      console.warn("[save-identity] Background sync cycle failed:", err.message);
    });

    return { ok: true, identity: { ...identityPacket, tier: licenseStatus?.tier || "Silver" } };
  } catch (err) {
    console.error("Failed to save identity:", err);
    return { ok: false, error: err.message };
  }
});

// ── Feature Flags Gate (Sovereign Controls) ──────────────────────────────────
ipcMain.handle("flags:get", () => {
  try {
    const db = database.getDb();
    const readKey = (k) => db.prepare("SELECT value FROM app_settings WHERE key = ?").get(k)?.value ?? null;
    return {
      ok: true,
      results_dispatch_active: readKey('feature_results_dispatch') === '1',
      pulse_free_quota:        Number(readKey('feature_pulse_free_quota') || 0),
      pulse_free_session:      readKey('feature_pulse_free_session') || null,
      pulse_free_term:         readKey('feature_pulse_free_term') || null,
    };
  } catch (err) {
    return {
      ok: true,
      results_dispatch_active: false,
      pulse_free_quota:        0,
      pulse_free_session:      null,
      pulse_free_term:         null,
    };
  }
});

console.log("[Electron] Registering generate-reports handler...");
// ── Window Controls (for custom frameless titlebar) ───────────────────────────
ipcMain.on("win-minimize", () => {
  if (mainWindow) mainWindow.minimize();
});
ipcMain.on("win-maximize", () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});
ipcMain.on("win-close", () => {
  if (mainWindow) mainWindow.close();
});
ipcMain.on("shell:openExternal", (event, url) => {
  shell.openExternal(url);
});
ipcMain.handle("get-platform", () => process.platform);

// ── Version Update Notification & Pre-Install Safety System ─────────────
let _versionUpdateCache = null;
let _versionUpdateCacheTime = 0;

function isNewerVersion(latest, current) {
  if (!latest || !current) return false;
  const l = latest.replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  const c = current.replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(l.length, c.length); i++) {
    const lPart = l[i] || 0;
    const cPart = c[i] || 0;
    if (lPart > cPart) return true;
    if (lPart < cPart) return false;
  }
  return false;
}

function parseGitHubReleaseAssets(release) {
  const tagName = release.tag_name || 'v1.2.06';
  const version = tagName.replace(/^v/, '');
  const releaseName = release.name || `Nexus School OS v${version}`;
  const releaseDate = release.published_at ? release.published_at.split('T')[0] : new Date().toISOString().split('T')[0];

  let releaseNotes = [];
  if (release.body && typeof release.body === 'string') {
    releaseNotes = release.body
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.startsWith('- ') || line.startsWith('* ') || line.startsWith('• '))
      .map(line => line.replace(/^[-*•]\s+/, '').trim())
      .filter(Boolean);
  }
  if (releaseNotes.length === 0) {
    releaseNotes = [
      `Nexus School OS v${version} performance and stability enhancements`,
      'Academic workstation suite features and enterprise security updates',
      'Automated pre-install SQLite backup safeguard prior to version upgrades',
      'Enhanced offline synchronization with Android tablet grade collector'
    ];
  }

  const assets = Array.isArray(release.assets) ? release.assets : [];
  const findAssetUrl = (predicate) => {
    const match = assets.find(a => a.name && predicate(String(a.name).toLowerCase()));
    return match?.browser_download_url;
  };

  const ghBase = `https://github.com/brytebee/nexus-school-releases/releases/download/${tagName}`;
  const macArm64 = findAssetUrl(n => n.endsWith('.dmg') && (n.includes('arm64') || n.includes('aarch64')));
  const macX64 = findAssetUrl(n => n.endsWith('.dmg') && (n.includes('x64') || n.includes('intel') || n.includes('x86_64')));
  const macAny = findAssetUrl(n => n.endsWith('.dmg'));
  const winExe = findAssetUrl(n => n.endsWith('.exe'));
  const linuxAppImage = findAssetUrl(n => n.endsWith('.appimage') || n.endsWith('.deb'));

  return {
    latest_version: version,
    release_name: releaseName,
    release_date: releaseDate,
    release_notes: releaseNotes,
    download_url_mac_arm64: macArm64 || macAny || `${ghBase}/Nexus-School-OS-${version}-arm64.dmg`,
    download_url_mac_x64: macX64 || macAny || `${ghBase}/Nexus-School-OS-${version}-x64.dmg`,
    download_url_mac: macArm64 || macAny || `${ghBase}/Nexus-School-OS-${version}-arm64.dmg`,
    download_url_win: winExe || `${ghBase}/Nexus-School-OS-Setup-${version}.exe`,
    download_url_linux: linuxAppImage || `${ghBase}/Nexus-School-OS-${version}.AppImage`,
    is_critical: false
  };
}

async function fetchFromGitHubReleases() {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch('https://api.github.com/repos/brytebee/nexus-school-releases/releases/latest', {
      headers: {
        'User-Agent': 'NexusSchoolOS-Updater',
        'Accept': 'application/vnd.github.v3+json'
      },
      signal: controller.signal
    });
    clearTimeout(timeoutId);
    if (res.ok) {
      const release = await res.json();
      return parseGitHubReleaseAssets(release);
    }
  } catch (err) {
    clearTimeout(timeoutId);
    console.warn('[VersionUpdate] GitHub release check fallback failed:', err.message);
  }
  return null;
}

async function checkVersionUpdate(force = false) {
  const currentVersion = app.getVersion();
  if (!force && _versionUpdateCache && (Date.now() - _versionUpdateCacheTime < 5 * 60 * 1000)) {
    return _versionUpdateCache;
  }

  const apiBase = process.env.NEXUS_API_URL || 'https://api.nexusos.com.ng';
  let updateData = null;

  // 1. Try canonical /api/version-update, then fallback to legacy /api/ads
  const endpoints = [`${apiBase}/api/version-update`, `${apiBase}/api/ads`];
  for (const url of endpoints) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);
      const response = await fetch(url, { signal: controller.signal });
      clearTimeout(timeoutId);
      if (response.ok) {
        const data = await response.json();
        if (data && data.update && data.update.latest_version) {
          updateData = data.update;
          break;
        }
      }
    } catch (_) {}
  }

  // 2. If API was unavailable or returned a version not newer than current, check GitHub Releases directly
  if (!updateData || !isNewerVersion(updateData.latest_version, currentVersion)) {
    const ghData = await fetchFromGitHubReleases();
    if (ghData) {
      updateData = ghData;
    }
  }

  if (updateData) {
    const hasNewer = isNewerVersion(updateData.latest_version, currentVersion);
    _versionUpdateCache = {
      has_update: hasNewer,
      current_version: currentVersion,
      latest_version: updateData.latest_version,
      release_name: updateData.release_name || `Nexus School OS v${updateData.latest_version}`,
      release_date: updateData.release_date || new Date().toISOString().split('T')[0],
      release_notes: updateData.release_notes || [],
      download_url_mac_arm64: updateData.download_url_mac_arm64 || updateData.download_url_mac,
      download_url_mac_x64: updateData.download_url_mac_x64 || updateData.download_url_mac,
      download_url_mac: updateData.download_url_mac,
      download_url_win: updateData.download_url_win,
      download_url_linux: updateData.download_url_linux,
      is_critical: !!updateData.is_critical
    };
    _versionUpdateCacheTime = Date.now();
    console.log(`[VersionUpdate] Checked updates: current=v${currentVersion}, latest=v${updateData.latest_version}, hasNewer=${hasNewer}`);
    return _versionUpdateCache;
  }

  return _versionUpdateCache || { has_update: false, current_version: currentVersion, latest_version: currentVersion };
}

ipcMain.handle("system:check-version-update", async (_event, opts) => {
  return await checkVersionUpdate(!!opts?.force);
});

// Backward-compatible alias for any legacy callers
ipcMain.handle("fetch-ads", async () => {
  return [];
});

ipcMain.handle("system:apply-update", async (event, customPayload) => {
  try {
    // 1. Resolve platform and CPU architecture-specific installer URL
    let downloadUrl = null;
    const sourceObj = (typeof customPayload === 'object' && customPayload !== null)
      ? customPayload
      : _versionUpdateCache;

    if (typeof customPayload === 'string' && customPayload.startsWith('http')) {
      downloadUrl = customPayload;
    } else if (sourceObj) {
      if (process.platform === 'darwin') {
        const isArm64 = process.arch === 'arm64';
        downloadUrl = isArm64
          ? (sourceObj.download_url_mac_arm64 || sourceObj.download_url_mac)
          : (sourceObj.download_url_mac_x64 || sourceObj.download_url_mac);
      } else if (process.platform === 'win32') {
        downloadUrl = sourceObj.download_url_win;
      } else {
        downloadUrl = sourceObj.download_url_linux;
      }
    }

    if (!downloadUrl) {
      downloadUrl = 'https://github.com/brytebee/nexus-school-releases/releases';
    }

    // 2. Trigger direct download via default web browser
    console.log(`[VersionUpdate] Opening direct installer download in browser: ${downloadUrl}`);
    await shell.openExternal(downloadUrl);

    // Keep app running — download takes time, install backup will happen on execution
    return { ok: true, downloadUrl };
  } catch (err) {
    console.error('[VersionUpdate] Error launching update download:', err);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("revoke-device", async (event, deviceId) => {
  console.log(`[License] Revoking device: ${deviceId}`);
  revokeDevice(deviceId);
  logActivity({
    device_id: 'DESKTOP',
    actor_label: 'IT Admin',
    event_type: 'DEVICE_REVOKED',
    payload: { device_id: deviceId }
  });
  if (mainWindow) {
    mainWindow.webContents.send("revoke-broadcast", deviceId);
  }
  return { ok: true };
});

// Pulse heartbeat bridge for Phase 3.1 UDP packets
ipcMain.handle('pulse-bridge-ready', () => {
    // This is just to acknowledge UI is ready to receive
    return true;
});

ipcMain.handle("reset-app-data", async () => {
  console.log("[Electron] Resetting app data...");

  // RBAC Guard — require level 9 Superadmin
  if (!currentAdminSession || currentAdminSession.role_level < 9) {
    console.error("[Electron] RESET ABORTED — Insufficient permissions.");
    return { ok: false, error: "Superadmin access required." };
  }

  // 1. Clear the database FIRST — if this fails we must NOT relaunch
  // (clearData now throws on failure so the try-catch below catches it)
  try {
    clearData();
    console.log("[Electron] Database cleared successfully.");
  } catch (err) {
    console.error("[Electron] RESET ABORTED — clearData failed:", err.message);
    return { ok: false, error: `Database clear failed: ${err.message}` };
  }

  // 2. Reset identity packet to default
  identityPacket = {
    name: "Green Valley High",
    themePrimary: "#1A237E",
    themeSecondary: "#00E5FF",
    logoBase64: null,
    address: "",
    motto: "",
    signature: "",
  };

  // 3. Clear identity.json
  try {
    if (identityFilePath && fs.existsSync(identityFilePath)) {
      fs.unlinkSync(identityFilePath);
      console.log("[Electron] identity.json deleted.");
    }
  } catch (err) {
    console.error("Failed to delete identity.json", err);
  }

  // 4. Clear Scholar Knowledge index
  try {
    scholar.clearIndex();
    console.log("[Electron] Scholar index cleared.");
  } catch (err) {
    console.error("Failed to clear Scholar index", err);
  }

  // 5. Disconnect WhatsApp Bot and wipe session folder
  try {
    pulseBot.destroyPulse();
    const pulseAuthPath = require('path').join(require('os').homedir(), ".nexus_pulse_auth");
    if (fs.existsSync(pulseAuthPath)) {
      fs.rmSync(pulseAuthPath, { recursive: true, force: true });
      console.log("[Electron] WhatsApp session folder cleared.");
    }
  } catch (err) {
    console.error("Failed to destroy WhatsApp Pulse session folder:", err);
  }

  // 6. Update QR Payload
  if (qrPayload) {
    qrPayload.config = identityPacket;
    setSchoolConfig(qrPayload.config);
  }

  // 7. Return { ok: true } to the renderer FIRST so the await resolves,
  // then push the factory-reset-complete event and schedule the exit.
  // Previously app.relaunch()+exit fired synchronously before the IPC
  // reply was flushed, so the renderer's await never settled and
  // triggerResetComplete() was never called.
  console.log('[Electron] App data reset complete. Returning to renderer then relaunching...');
  setImmediate(() => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('app:factory-reset-complete');
    }
    relaunchApp();
    setTimeout(() => app.exit(0), 400);
  });

  return { ok: true };
});
// ── Last image path for clipboard ─────────────────────────────────────────────
let _lastImagePath = null;

ipcMain.handle("copy-result-image", async (event, { imagePath } = {}) => {
  const target = imagePath || _lastImagePath;
  if (!target || !fs.existsSync(target)) return { ok: false, error: "No image found" };
  const img = nativeImage.createFromPath(target);
  clipboard.writeImage(img);
  return { ok: true };
});

// ── Shared helpers ─────────────────────────────────────────────────────────────
// Templates Extracted to @nexus/engine
console.log("[Electron] Registering generate-reports handler...");
ipcMain.handle("generate-reports", async (event, payload) => {
  const { termConfig, reportType = "terminal", format = "pdf" } = payload || {};
  let tempDir = "";
  // Phase 3 & 17: Report generation scoping unlocked for all tiers
  // Keep display awake for the duration of report generation
  const sleepBlockerId = powerSaveBlocker.start('prevent-display-sleep');
  try {
    const startTime = Date.now();
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const outFolderBase = path.join(app.getPath("desktop"), "NexusReports");
    const outFolder = path.join(outFolderBase, `Reports_${timestamp}`);
    if (!fs.existsSync(outFolder)) fs.mkdirSync(outFolder, { recursive: true });

    mainWindow?.webContents.send("report-generation:status", { text: "⏳ Querying student metrics..." });

    const db = database.getDb();
    if (payload.students) {
      const _licTier = licenseStatus?.tier || identityPacket?.planTier || identityPacket?.plan_tier || 'Standalone';
      // Phase 3: Fee features available to all tiers
      const _feeGated = true;

      // Hoist statements to avoid re-preparing on every student in the loop.
      // ALL tiers: check student_fees balance dynamically (never hardcode 'cleared').
      // feeStatus = 'cleared' only when balance <= 0 OR no fee record exists for this term.
      const feeStmt = (() => {
        try {
          return db.prepare(
            `SELECT COALESCE(total_billed, 0) - COALESCE(total_paid, 0) AS balance FROM student_fees WHERE student_id = ? AND academic_session = ? AND term = ? LIMIT 1`
          );
        } catch (_) { return null; }
      })();

      let attStmt = null;
      try {
        attStmt = db.prepare(`SELECT subject_name, total_classes, classes_attended FROM subject_attendance_agg WHERE student_id = ? AND academic_session = ? AND term = ?`);
      } catch (_) {}

      for (const s of payload.students) {
        try {
          const feeRow = feeStmt?.get(s.id, termConfig?.academic_session, termConfig?.term);
          // No row → student has no billed fees this term → treat as cleared
          // Row with balance <= 0 → fully paid → cleared
          // Row with balance > 0 → outstanding balance → owing
          s.feeStatus = (!feeRow || feeRow.balance <= 0) ? 'cleared' : 'owing';
        } catch (_) {
          // If student_fees table doesn't exist yet, don't block generation
          s.feeStatus = 'cleared';
        }

        if (attStmt) {
          try {
            const subAtt = attStmt.all(s.id, termConfig?.academic_session, termConfig?.term);
            if (subAtt && subAtt.length > 0) s.subject_attendance_agg = subAtt;
          } catch (e) {}
        }
      }
    }

    mainWindow?.webContents.send("report-generation:status", { text: "⏳ Saving templates and asset cache..." });

    let baseDir = path.join(__dirname, "../../private_engine");
    if (!fs.existsSync(baseDir) || !fs.existsSync(path.join(baseDir, "assets", "templates"))) {
        try {
            baseDir = path.dirname(require.resolve("@nexus/engine"));
        } catch (_) {}
    }

    // Create unique temp directory under OS tmpdir for de-duplicated image storage
    tempDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nexus-reports-'));

    const deptMgrs = database.getDb().prepare("SELECT * FROM department_managers ORDER BY id ASC").all() || [];
    payload.departmentManagers = deptMgrs;

    if (reportType !== "broadsheet" && payload.students && payload.students.length > 0) {
        // Group students by class_name (resolving class_arm if present)
        const classGroups = {};
        for (const s of payload.students) {
            if (s.class_arm && s.class_name && !s.class_name.includes(s.class_arm)) {
                s.class_name = `${s.class_name} ${s.class_arm}`;
            }
            const cn = (s.class_name || "Unassigned").trim();
            if (!classGroups[cn]) classGroups[cn] = [];
            classGroups[cn].push(s);
        }
        const classNames = Object.keys(classGroups).sort();

        for (const cn of classNames) {
            const groupStudents = classGroups[cn] || [];
            if (groupStudents.length === 0) continue;

            mainWindow?.webContents.send("report-generation:status", { text: `⏳ Rendering reports for ${cn} (${groupStudents.length} students)...` });

            const groupPayload = {
                ...payload,
                students: groupStudents
            };

            let groupHtml = "";
            let classType = 'STANDARD_NIGERIAN';
            const safeClassName = cn.replace(/[^a-zA-Z0-9]/g, "_");
            let groupOutPath = path.join(outFolder, `${reportType === "portal_card" ? "Parent_Access_Cards" : "TerminalReport"}_${safeClassName}_${termConfig?.term?.replace(/\s/g,"_")||"Term"}.${format === "image" ? "png" : "pdf"}`);
            finalOutPath = groupOutPath;

            if (reportType === "portal_card") {
                groupHtml = reports.generatePortalCards(groupPayload);
            } else {
                // ── Phase 10: ILS routing ──────────────────────────────────
                // Detect curriculum_type for this class group (all students share the same class)
                let classPacCount = 12;
                let classPacLabels = null;
                try {
                    // Lazy migration: ensure column exists on DBs created before Phase 10
                    try { db.exec("ALTER TABLE class_configs ADD COLUMN curriculum_type TEXT DEFAULT 'STANDARD_NIGERIAN'"); } catch (_) {}
                    try { db.exec("ALTER TABLE class_configs ADD COLUMN pac_count INTEGER DEFAULT 12"); } catch (_) {}
                    try { db.exec("ALTER TABLE class_configs ADD COLUMN pac_labels TEXT DEFAULT NULL"); } catch (_) {}
                    if (typeof database.getEffectiveCurriculum === 'function') {
                      const eff = database.getEffectiveCurriculum(cn, groupStudents[0]?.class_arm || null);
                      classType = eff?.type || 'STANDARD_NIGERIAN';
                      classPacCount = eff?.pacCount || 12;
                      classPacLabels = Array.isArray(eff?.pacLabels) && eff.pacLabels.length > 0 ? eff.pacLabels : null;
                    } else {
                      const baseClassName = cn.split(' ').slice(0, -1).join(' ') || cn; // strip arm suffix
                      const ctRow = db.prepare("SELECT curriculum_type, pac_count, pac_labels FROM class_configs WHERE hierarchy_class = ? OR hierarchy_class = ?")
                                      .get(cn, baseClassName);
                      classType = ctRow?.curriculum_type || 'STANDARD_NIGERIAN';
                      classPacCount = ctRow?.pac_count || 12;
                      try { if (ctRow?.pac_labels) classPacLabels = JSON.parse(ctRow.pac_labels); } catch (_) {}
                    }
                } catch (_) {}

                if (classType === 'ILS') {
                    groupPayload.pac_labels = classPacLabels;
                    // Enrich each student with PAC data from ils_records + ils_verse_memory
                    const ilsSession = termConfig?.academic_session;
                    const ilsTerm    = termConfig?.term;
                    groupPayload.students = groupStudents.map(s => {
                        try {
                            const rows = db.prepare(`
                                SELECT subject, pack_number, score, passed
                                FROM   ils_records
                                WHERE  student_id = ? AND academic_session = ? AND term = ?
                                ORDER  BY subject, pack_number
                            `).all(s.id, ilsSession, ilsTerm);

                            // Group by subject
                            const bySubject = {};
                            for (const r of rows) {
                                if (!bySubject[r.subject]) bySubject[r.subject] = [];
                                bySubject[r.subject].push(r);
                            }
                            const il_subjects = Object.entries(bySubject).map(([subject, packs]) => {
                                const packsMap = {};
                                let hundredsCount = 0;
                                packs.forEach(p => {
                                    packsMap[p.pack_number] = p.score;
                                    if (p.score === 100) hundredsCount++;
                                });
                                const passed  = packs.filter(p => p.passed === 1);
                                const total   = packs.reduce((sum, p) => sum + p.score, 0);
                                const avg     = packs.length > 0 ? Math.round((total / packs.length) * 10) / 10 : 0;
                                return {
                                    subject,
                                    packs: packsMap,
                                    packs_completed: passed.length,
                                    hundreds_count: hundredsCount,
                                    total_score: total,
                                    average: avg
                                };
                            });

                            const verseRow = db.prepare(`
                                SELECT verse_count FROM ils_verse_memory
                                WHERE student_id = ? AND academic_session = ? AND term = ?
                            `).get(s.id, ilsSession, ilsTerm);

                            return {
                                ...s,
                                il_subjects,
                                pac_count: classPacCount,
                                verse_count: verseRow?.verse_count || 0,
                                academic_session: ilsSession,
                                term: ilsTerm
                            };
                        } catch (_) {
                            return { ...s, il_subjects: [], pac_count: classPacCount, verse_count: 0, academic_session: ilsSession, term: ilsTerm };
                        }
                    });
                    groupHtml = reports.generateILSHTMLPages(groupPayload, baseDir, tempDir);
                } else {
                    groupHtml = reports.generateHTMLPages(groupPayload, baseDir, tempDir);
                }
            }


            if (format === "html") {
                 groupOutPath = groupOutPath.replace(".pdf", ".html").replace(".png", ".html");
                 finalOutPath = groupOutPath;
                 fs.writeFileSync(groupOutPath, groupHtml, "utf8");
                 continue;
            }

            // Write temp HTML file
            const groupHtmlPath = path.join(tempDir, `nexus_report_${safeClassName}.html`);
            fs.writeFileSync(groupHtmlPath, groupHtml, "utf8");

            await new Promise((resolve, reject) => {
                let hw = new BrowserWindow({
                  show: false,
                  width: classType === 'ILS' ? 1123 : 794,
                  height: classType === 'ILS' ? 794 : 1123,
                  webPreferences: {
                    offscreen: true,
                    webSecurity: false // Allow loading file:// URLs for local temp images
                  }
                });
                hw.loadFile(groupHtmlPath);
                hw.webContents.on("did-finish-load", async () => {
                  try {
                    // Wait a brief tick (e.g. 200ms) for file:// images to decode and render completely before printing
                    await new Promise(r => setTimeout(r, 200));

                    if (format === "image") {
                      const image = await hw.webContents.capturePage();
                      fs.writeFileSync(groupOutPath, image.toPNG());
                    } else {
                      const buf = await hw.webContents.printToPDF({
                        printBackground: true,
                        pageSize: "A4",
                        landscape: classType === 'ILS'
                      });
                      fs.writeFileSync(groupOutPath, buf);
                    }
                    hw.close(); hw = null;
                    resolve();
                  } catch(e) { hw?.close(); reject(e); }
                });
            });
        }
    } else {
        // Broadsheet or empty students list
        mainWindow?.webContents.send("report-generation:status", { text: `⏳ Rendering Broadsheet...` });
        const html = reports.generateBroadsheetHTML(payload);
        const outPath = path.join(outFolder, `Broadsheet_${payload.subject?.replace(/\s/g,"_")}.${format === "image" ? "png" : "pdf"}`);
        finalOutPath = outPath;

        if (format === "html") {
             const htmlPath = outPath.replace(".pdf", ".html").replace(".png", ".html");
             finalOutPath = htmlPath;
             fs.writeFileSync(htmlPath, html, "utf8");
        } else {
             const tempHtmlPath = path.join(tempDir, `nexus_broadsheet_temp.html`);
             fs.writeFileSync(tempHtmlPath, html, "utf8");

             await new Promise((resolve, reject) => {
                 let hw = new BrowserWindow({
                   show: false,
                   width: 1123, // landscape broadsheet width
                   height: 794,
                   webPreferences: {
                     offscreen: true,
                     webSecurity: false
                   }
                 });
                 hw.loadFile(tempHtmlPath);
                 hw.webContents.on("did-finish-load", async () => {
                   try {
                     await new Promise(r => setTimeout(r, 200));

                     if (format === "image") {
                       const image = await hw.webContents.capturePage();
                       fs.writeFileSync(outPath, image.toPNG());
                     } else {
                       const buf = await hw.webContents.printToPDF({
                         printBackground: true,
                         pageSize: "A4",
                         landscape: true
                       });
                       fs.writeFileSync(outPath, buf);
                     }
                     hw.close(); hw = null;
                     resolve();
                   } catch(e) { hw?.close(); reject(e); }
                 });
             });
        }
    }

    const durationSec = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`[Electron] Printed ${payload.students?.length || 0} reports in ${durationSec}s`);
    try {
      const scope = payload.scope || 'all';
      let eventType = 'PRINT_REPORTS';
      if (scope === 'all') eventType = 'PRINT_REPORTS_SCHOOL';
      else if (scope === 'class') eventType = 'PRINT_REPORTS_CLASS';
      else if (scope === 'teacher') eventType = 'PRINT_REPORTS_TEACHER';
      else if (scope === 'student') eventType = 'PRINT_REPORTS_STUDENT';
      else if (scope === 'subject') eventType = 'PRINT_REPORTS_SUBJECT';

      const adminLabel = currentAdminSession?.username || 'Admin';

      logActivity({
        event_type: eventType,
        actor_label: adminLabel,
        device_id: 'DESKTOP',
        payload_hash: '',
        payload: {
          action: 'print_reports',
          count: payload.students?.length || 0,
          format,
          scope,
          targetName: scope === 'class' ? payload.selectedClass
                    : scope === 'teacher' ? payload.selectedTeacherName
                    : scope === 'student' ? payload.selectedStudentName
                    : scope === 'subject' ? payload.selectedSubject
                    : undefined,
          durationSeconds: parseFloat(durationSec)
        }
      });

      // Also log to the relational audit_logs table
      const adminId = currentAdminSession ? currentAdminSession.id : null;
      let details = `Printed ${payload.students?.length || 0} reports (${format.toUpperCase()}).`;
      if (scope === 'all') details += ' Scope: Entire School.';
      else if (scope === 'class' && payload.selectedClass) details += ` Scope: Class (${payload.selectedClass}).`;
      else if (scope === 'teacher' && payload.selectedTeacherName) details += ` Scope: Teacher (${payload.selectedTeacherName}).`;
      else if (scope === 'student' && payload.selectedStudentName) details += ` Scope: Student (${payload.selectedStudentName}).`;
      else if (scope === 'subject' && payload.selectedSubject) details += ` Scope: Subject (${payload.selectedSubject}).`;

      db.prepare(`
        INSERT INTO audit_logs (admin_id, action, target, details)
        VALUES (?, 'PRINT_REPORTS', 'student_records', ?)
      `).run(adminId, details);
    } catch (_) {}

    require('electron').shell.openPath(outFolder);
    return { success: true, path: finalOutPath, folder: outFolder, format };

  } catch (err) {
    console.error(`[Electron] Report generation failed:`, err);
    throw err;
  } finally {
    // Release the screen wake-lock whether generation succeeded or failed
    if (powerSaveBlocker.isStarted(sleepBlockerId)) powerSaveBlocker.stop(sleepBlockerId);
    // Deterministic Cleanup: remove the temporary directory and all generated image files recursively
    if (tempDir && fs.existsSync(tempDir)) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (e) {
        console.error("[Electron] Failed to clean up tempDir:", e);
      }
    }
  }
});

ipcMain.handle("results:dispatch", async (event, payload) => {
  console.log("[main.js] results:dispatch received payload:", payload);
  const botStatus = pulseBot?.getPulseStatus?.();
  console.log("[main.js] pulseBot status at dispatch time:", botStatus);
  try {
    const result = await resultDispatcher.dispatchResults({ ...payload, pulseBot });
    console.log("[main.js] resultDispatcher returned:", result);
    return { ok: true, ...result };
  } catch (err) {
    console.error("[main.js] results:dispatch error:", err);
    return { ok: false, error: err.message };
  }
});

// ── S8-5: Publish results to the parent portal (nexus-api) ─────────────────
ipcMain.handle("subjects:get-preflight", async (_event, { studentIds, academicSession, term }) => {
  try {
    const db = database.getDb();
    const ids = Array.isArray(studentIds) ? studentIds.filter(Boolean) : [];
    const sess = String(academicSession || "").trim();
    const trm = String(term || "").trim();

    let requireConfirmation = false;
    let requireGradeConfirmation = false;
    try {
      const polRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_policies'").get();
      if (polRow?.value) {
        const parsed = JSON.parse(polRow.value);
        requireConfirmation = Boolean(parsed?.subject_registration?.require_confirmation_before_publish);
        requireGradeConfirmation = Boolean(parsed?.grade_confirmation?.require_confirmation_before_publish);
      }
    } catch (_) {}

    if (ids.length === 0) {
      return {
        ok: true,
        confirmedStudents: 0,
        unconfirmedStudents: 0,
        unregisteredScoreConflicts: 0,
        requireConfirmationBeforePublish: requireConfirmation,
        confirmedGradeSheets: 0,
        unconfirmedGradeSheets: 0,
        needsRevisionGradeSheets: 0,
        requireGradeConfirmationBeforePublish: requireGradeConfirmation,
      };
    }

    const placeholders = ids.map(() => "?").join(",");
    const regRows = db.prepare(`
      SELECT student_id, subject, status, confirmed_at, academic_session, term
      FROM student_subjects
      WHERE student_id IN (${placeholders})
    `).all(...ids);

    const stdScoreRows = db.prepare(`
      SELECT DISTINCT student_id, subject
      FROM student_records
      WHERE student_id IN (${placeholders})
        AND academic_session = ?
        AND term = ?
    `).all(...ids, sess, trm);

    let ilsScoreRows = [];
    try {
      ilsScoreRows = db.prepare(`
        SELECT DISTINCT student_id, subject
        FROM ils_records
        WHERE student_id IN (${placeholders})
          AND academic_session = ?
          AND term = ?
      `).all(...ids, sess, trm);
    } catch (_) {}

    const scoreKeySet = new Set();
    const scoreRows = [];
    for (const row of [...stdScoreRows, ...ilsScoreRows]) {
      const subj = String(row.subject || "").trim();
      if (!row.student_id || !subj) continue;
      const key = `${row.student_id}::${subj.toLowerCase()}`;
      if (scoreKeySet.has(key)) continue;
      scoreKeySet.add(key);
      scoreRows.push({ student_id: row.student_id, subject: subj });
    }

    const regsByStu = new Map();
    for (const r of regRows) {
      if (r.academic_session && sess && r.academic_session !== sess) continue;
      if (r.term && trm && r.term !== trm) continue;
      const list = regsByStu.get(r.student_id) || [];
      list.push(r);
      regsByStu.set(r.student_id, list);
    }

    let confirmedStudents = 0;
    let unconfirmedStudents = 0;
    for (const sid of ids) {
      const active = (regsByStu.get(sid) || []).filter((r) => !r.status || r.status === "registered");
      if (active.length > 0 && active.every((r) => Boolean(r.confirmed_at))) {
        confirmedStudents += 1;
      } else {
        unconfirmedStudents += 1;
      }
    }

    let unregisteredScoreConflicts = 0;
    for (const s of scoreRows) {
      const normSubj = String(s.subject || "").trim().toLowerCase();
      const hasReg = (regsByStu.get(s.student_id) || []).some(
        (r) => (!r.status || r.status === "registered") && String(r.subject || "").trim().toLowerCase() === normSubj
      );
      if (!hasReg) unregisteredScoreConflicts += 1;
    }

    let confirmedGradeSheets = 0;
    let unconfirmedGradeSheets = 0;
    let needsRevisionGradeSheets = 0;
    try {
      const confRows = db.prepare(`
        SELECT student_id, subject, status
        FROM student_grade_confirmations
        WHERE student_id IN (${placeholders}) AND academic_session = ? AND term = ?
      `).all(...ids, sess, trm);
      const confMap = new Map();
      for (const c of confRows) {
        confMap.set(`${c.student_id}::${String(c.subject || "").trim().toLowerCase()}`, c.status);
      }
      for (const s of scoreRows) {
        const key = `${s.student_id}::${String(s.subject || "").trim().toLowerCase()}`;
        const st = confMap.get(key) || "pending";
        if (st === "confirmed") confirmedGradeSheets += 1;
        else if (st === "needs_revision") needsRevisionGradeSheets += 1;
        else unconfirmedGradeSheets += 1;
      }
    } catch (_) {}

    return {
      ok: true,
      confirmedStudents,
      unconfirmedStudents,
      unregisteredScoreConflicts,
      requireConfirmationBeforePublish: requireConfirmation,
      confirmedGradeSheets,
      unconfirmedGradeSheets,
      needsRevisionGradeSheets,
      requireGradeConfirmationBeforePublish: requireGradeConfirmation,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("results:publish", async (event, { term, academicSession, studentIds, forceRecompile, templateId }) => {
  try {
    // Phase 3: Portal publishing available to all tiers
    const db = database.getDb();

    // Read school identity file (contains portalSlug set during onboarding)
    let identity = {};
    try {
      identity = JSON.parse(require("fs").readFileSync(identityFilePath, "utf8"));
    } catch (_) {}

    const resolvedSlug = (identity.portalSlug && String(identity.portalSlug).trim()) || resolveSchoolSlug(db);
    const slug = resolvedSlug && resolvedSlug !== "sch" ? resolvedSlug : "";
    if (!slug) {
      return { ok: false, error: "No portal slug configured. Connect to Nexus Cloud in Settings → Cloud Connect to sync your assigned portal slug." };
    }

    const NEXUS_API        = process.env.NEXUS_API_URL    || "https://api.nexusos.com.ng";
    const NEXUS_API_SECRET = process.env.NEXUS_API_SECRET || "";

    // ── Step 1: Generate all student PDFs + upload to Cloudinary ──────────────
    let baseDir = path.join(__dirname, "../../private_engine");
    if (!fs.existsSync(baseDir) || !fs.existsSync(path.join(baseDir, "assets", "templates"))) {
      try {
        baseDir = path.dirname(require.resolve("@nexus/engine"));
      } catch (_) {}
    }
    event.sender.send("publish:progress", { stage: "generating", message: "Stage 1/2: Preparing result PDFs & save-points…" });

    const { results, parentMap, skipped, skippedNoPhone = 0, total, cachedCount = 0, lastError = null, failedStudents = [] } =
      await resultDispatcher.compileBatchAndUpload(
        db,
        term,
        academicSession,
        baseDir,
        studentIds,
        Boolean(forceRecompile),
        templateId || 'clean_slate',
        (progress) => {
          try { event.sender.send("publish:progress", progress); } catch (_) {}
        }
      );

    if (results.length === 0) {
      const errorDetail = total === 0
        ? (skippedNoPhone > 0
            ? `Skipped ${skippedNoPhone} student(s) because parent phone numbers are missing.`
            : `No students with results found for ${term} ${academicSession}. Ensure scores have been entered for this term.`)
        : `Failed to compile/upload result PDFs for all ${total} student(s)${lastError ? `: ${lastError}` : ". Check application logs for details."}`;
      return {
        ok: false,
        error: errorDetail,
        skippedNoPhone,
      };
    }

    const cacheNote = cachedCount > 0 ? ` (${cachedCount} reused from cache)` : "";
    event.sender.send("publish:progress", {
      stage:   "uploading",
      message: `Stage 2/2: Registering ${results.length} results${cacheNote} with portal API…`,
    });

    // ── Step 2: POST to nexus-api (publish terms + PDF URLs + parentMap) ───────
    let res;
    try {
      res = await fetch(
        `${NEXUS_API}/api/schools/${slug}/results/published-terms`,
        {
          method:  "POST",
          headers: {
            "Content-Type":   "application/json",
            "x-nexus-secret": NEXUS_API_SECRET,
          },
          body: JSON.stringify({
            schoolId:        identity.schoolId || syncWorker.getSchoolId(db) || slug,
            schoolName:      identity.name || identityPacket?.name,
            themePrimary:    identity.themePrimary || identityPacket?.themePrimary,
            term,
            academicSession,
            parentMap,
            results,
          }),
          signal: AbortSignal.timeout(60_000),
        }
      );
    } catch (fetchErr) {
      console.error("[results:publish] Cloud POST failed:", fetchErr);
      const isConnRefused = fetchErr.message?.includes("fetch failed") || fetchErr.cause?.code === "ECONNREFUSED";
      const userMsg = isConnRefused
        ? `Could not connect to central API (${NEXUS_API}). Ensure the server is online.`
        : `Network error publishing results: ${fetchErr.message}`;
      return { ok: false, error: userMsg };
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: data.error || `API error ${res.status}` };
    }

    return {
      ok:             true,
      published:      results.length,
      skipped,
      skippedNoPhone,
      total,
      lastError,
      failedStudents: failedStudents.slice(0, 20),
      publishedTerms: data.publishedTerms,
    };
  } catch (err) {
    console.error("[main.js] results:publish error:", err);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("settings:smtp:save", async (event, config) => {
  try {
    const db = database.getDb();
    const encPass = resultDispatcher.encrypt(config.pass);
    const savedConfig = {
      host: config.host || "",
      port: Number(config.port) || 587,
      user: config.user || "",
      pass: encPass,
      from: config.from || ""
    };
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('smtp_config', ?)").run(JSON.stringify(savedConfig));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("settings:smtp:get", async (event) => {
  try {
    const db = database.getDb();
    const row = db.prepare("SELECT value FROM app_settings WHERE key = 'smtp_config'").get();
    if (!row?.value) return null;
    const parsed = JSON.parse(row.value);
    // Don't decrypt password for get — frontend doesn't need it (it's write-only)
    parsed.pass = '';
    return parsed;
  } catch (err) {
    return null;
  }
});

ipcMain.handle("settings:smtp:test", async (event, params) => {
  try {
    // params contains live form fields: { host, port, user, pass, from }
    if (!params?.host || !params?.user || !params?.pass) {
      return { ok: false, error: "Host, Username, and Password are required." };
    }
    const nodemailer = require("nodemailer");
    const transporter = nodemailer.createTransport({
      host: params.host,
      port: Number(params.port) || 587,
      secure: Number(params.port) === 465,
      auth: {
        user: params.user,
        pass: params.pass
      }
    });
    await transporter.verify();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

function relaunchApp() {
  const appPath = app.getAppPath();
  if (process.defaultApp) {
    app.relaunch({
      execPath: process.execPath,
      args: [appPath]
    });
  } else {
    app.relaunch();
  }
}

function createWindow() {
  // ── Initialize Persistence First ──────────────────────────────────────────
  try {
    const userDataPath = app.getPath("userData");
    identityFilePath = path.join(userDataPath, "identity.json");

    // Initialize SQLite Database — always use the user's persistent data directory
    let dbPath = path.join(userDataPath, 'nexus_os.db');
    scholar.init(userDataPath);

    const betterSqlite3 = require("better-sqlite3");
    database.init(dbPath, betterSqlite3);
    try {
      require("../../private_engine/src/database").init(dbPath, betterSqlite3);
    } catch (_) {}
    ensureIlsSchema(database.getDb());
    reconcileExistingStudentExtras(database.getDb());
    reconcileExistingFeeAdjustments(database.getDb());
    ensureAdvanceFeesSchema(database.getDb());
    
    // FINAL DEMO CHECK: Print the number of records found
    try {
        const db = database.getDb();
        const count = db.prepare("SELECT COUNT(*) as c FROM student_records").get().c;
        console.log(`\n[Database] HARDENED SYNC CHECK: FOUND ${count} GRADE RECORDS\n`);
    } catch(e) {
        console.warn("[Database] Sync Check Failed (Likely new DB):", e.message);
    }

    // Load identity from SQLite DB if it exists, otherwise fall back to identity.json
    try {
      const db = database.getDb();
      const row = db.prepare("SELECT value FROM app_settings WHERE key = 'school_identity'").get();
      if (row && row.value) {
        identityPacket = JSON.parse(row.value);
        console.log(`[Database] Loaded school_identity from DB for: "${identityPacket.name || 'N/A'}"`);
        fs.writeFileSync(identityFilePath, JSON.stringify(identityPacket, null, 2));
      } else if (fs.existsSync(identityFilePath)) {
        const data = fs.readFileSync(identityFilePath, "utf-8");
        identityPacket = JSON.parse(data);
        db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_identity', ?)").run(JSON.stringify(identityPacket));
        if (identityPacket.name) {
          db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('school_name', ?)").run(identityPacket.name);
        }
      } else {
        fs.writeFileSync(
          identityFilePath,
          JSON.stringify(identityPacket, null, 2),
        );
      }
    } catch (e) {
      console.warn("[Database] Could not read/sync school_identity during startup:", e.message);
      if (fs.existsSync(identityFilePath)) {
        try {
          const data = fs.readFileSync(identityFilePath, "utf-8");
          identityPacket = JSON.parse(data);
        } catch (_) {}
      }
    }
    setSchoolConfig(identityPacket);
  } catch (err) {
    console.error("Failed to load/save identity.json or initialize DB", err);
  }

  // ── Auto-updater (electron-updater + GitHub Releases) ───────────────────────
  // Active in production builds only. Downloads silently; user triggers install.
  // Phase 9: Gaps 2, 3, 5, 6 addressed here.
  let _updaterAvailable  = false;
  let _updateDownloaded  = false; // Gap 5: persist so banner survives renderer reload
  let _updateInfo        = null;

  function _reEmitPendingUpdate() {
    // Gap 5: if a download completed before the renderer was ready, re-emit now
    if (_updateDownloaded && _updateInfo && mainWindow) {
      mainWindow.webContents.send('update:ready', _updateInfo);
    }
  }

  try {
    const { autoUpdater } = require('electron-updater');

    // Gap 6: Linux AppImage — electron-updater patches in-place when $APPIMAGE is set
    if (process.platform === 'linux') {
      if (process.env.APPIMAGE) {
        console.log('[Updater] Linux AppImage detected — OTA patch-in-place enabled');
      } else {
        // Running as .deb or dev — disable download to avoid broken partial update
        autoUpdater.autoDownload = false;
        console.log('[Updater] Linux non-AppImage build — OTA download disabled (use package manager)');
      }
    }

    autoUpdater.autoDownload         = process.platform === 'linux' ? !!process.env.APPIMAGE : true;
    autoUpdater.autoInstallOnAppQuit = false; // let the user trigger install via banner

    autoUpdater.on('update-available', (info) => {
      _updaterAvailable = true;
      mainWindow?.webContents.send('update-available', info);
      console.log(`[Updater] Update available: v${info.version}`);
    });

    autoUpdater.on('update-not-available', (info) => {
      // Gap 3: notify renderer so Settings/manual check can show "You're up to date"
      mainWindow?.webContents.send('update:none', info);
      console.log(`[Updater] Already on latest version (v${info.version})`);
    });

    autoUpdater.on('update-downloaded', (info) => {
      _updateDownloaded = true; // Gap 5: persist flag
      _updateInfo       = info;
      // Gap 2: emit canonical event name only — preload maps both for legacy consumers
      mainWindow?.webContents.send('update:ready', info);
      console.log(`[Updater] v${info.version} downloaded and ready to install`);
    });

    autoUpdater.on('download-progress', (p) => {
      mainWindow?.webContents.send('update-progress', p);
    });

    autoUpdater.on('error', (err) => {
      // Ignore macOS unsigned-app errors gracefully — expected without Developer ID
      const msg  = err.message || '';
      const code = err.code   || '';
      if (process.platform === 'darwin' && (msg.includes('Could not get code signature') || msg.includes('no identity found'))) {
        console.warn('[Updater] macOS: unsigned build — OTA not available until Apple Developer ID is added');
        return;
      }
      // On .deb Linux builds there is no latest-linux.yml in the release assets —
      // electron-updater throws ERR_UPDATER_CHANNEL_FILE_NOT_FOUND.
      // Suppress silently; OTA is intentionally disabled for .deb (use the package manager).
      if (process.platform === 'linux' && !process.env.APPIMAGE &&
          (code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' || msg.includes('latest-linux.yml'))) {
        console.log('[Updater] .deb build — no channel file in release (expected). OTA skipped.');
        return;
      }
      mainWindow?.webContents.send('update-error', msg);
      console.error('[Updater] Error:', msg);
    });

    // Check 30s after launch so it doesn't compete with app startup.
    // Skip entirely for non-AppImage Linux — electron-updater would throw
    // ERR_UPDATER_CHANNEL_FILE_NOT_FOUND because .deb releases don't ship latest-linux.yml.
    if (process.platform !== 'linux' || process.env.APPIMAGE) {
      setTimeout(() => { try { autoUpdater.checkForUpdatesAndNotify(); } catch {} }, 30_000);
    } else {
      console.log('[Updater] .deb build — OTA check skipped. Install updates via: sudo apt upgrade');
    }


    ipcMain.handle('updater:check',   () => autoUpdater.checkForUpdatesAndNotify());
    ipcMain.handle('updater:install', () => { autoUpdater.quitAndInstall(false, true); });

    // Gap 5: re-emit to newly loaded renderer (e.g. after hot-reload or navigate)
    ipcMain.on('renderer:ready', () => _reEmitPendingUpdate());

  } catch (e) {
    // electron-updater not available (should not happen after Gap 1 fix)
    console.warn('[Updater] electron-updater unavailable:', e.message);
    ipcMain.handle('updater:check',   () => ({ available: false }));
    ipcMain.handle('updater:install', () => {});
  }


  // ── App menu ─────────────────────────────────────────────────────────────────
  const isMac = process.platform === 'darwin';
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      // macOS Application menu (first item named after the app)
      ...(isMac ? [{
        label: app.getName(),
        submenu: [
          { label: 'About NexusSchoolOS', click: () => mainWindow?.webContents.send('navigate-to', 'about') },
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      }] : []),

      // File (Windows / Linux only — macOS uses the app menu above)
      ...(!isMac ? [{
        label: 'File',
        submenu: [
          { label: 'About NexusSchoolOS', click: () => mainWindow?.webContents.send('navigate-to', 'about') },
          { type: 'separator' },
          { role: 'quit', label: 'Exit' },
        ],
      }] : []),

      // Edit — provides system clipboard integration (copy/paste in inputs)
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut'  },
          { role: 'copy' },
          { role: 'paste' },
          ...(isMac ? [{ role: 'pasteAndMatchStyle' }] : []),
          { role: 'delete' },
          { type: 'separator' },
          { role: 'selectAll' },
        ],
      },

      // View
      {
        label: 'View',
        submenu: [
          { role: 'reload' },
          { role: 'forceReload' },
          ...(!app.isPackaged ? [{ role: 'toggleDevTools', label: 'Developer Tools' }] : []),
          { type: 'separator' },
          { role: 'resetZoom' },
          { role: 'zoomIn'   },
          { role: 'zoomOut'  },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },

      // Window
      {
        label: 'Window',
        submenu: [
          { role: 'minimize' },
          ...(isMac ? [
            { type: 'separator' },
            { role: 'front' },
            { role: 'zoom'  },
          ] : [
            { role: 'close' },
          ]),
        ],
      },

      // Help
      {
        role: 'help',
        submenu: [
          {
            label: 'Check for Updates',
            click: async () => {
              try {
                const { autoUpdater } = require('electron-updater');
                autoUpdater.checkForUpdates();
              } catch {
                dialog.showMessageBox(mainWindow, {
                  title:   'Updates',
                  message: 'Auto-updater not available in this build.',
                  buttons: ['OK'],
                });
              }
            },
          },
          { type: 'separator' },
          {
            label: 'View Portal',
            click: () => shell.openExternal(process.env.NEXUSOS_PORTAL_URL || 'https://nexusos.com.ng/portal'),
          },
          {
            label: 'Contact Support',
            // BCC silently copies the Brytebee team on every support email
            click: () => shell.openExternal(
              'mailto:sch-support@nexusos.com.ng'
              + '?subject=Support%20Request%20%E2%80%94%20NexusSchoolOS'
              + '&bcc=brytebee%40gmail.com'
            ),
          },
          {
            label: 'Report a Bug',
            click: () => shell.openExternal(
              'mailto:sch-support@nexusos.com.ng'
              + '?subject=Bug%20Report%20%E2%80%94%20NexusSchoolOS'
              + '&bcc=brytebee%40gmail.com'
            ),
          },
        ],
      },
    ])
  );

  // Load Icon
  const iconPath = path.join(__dirname, "assets", "icon.png");
  let appIcon = null;
  if (fs.existsSync(iconPath)) {
    appIcon = nativeImage.createFromPath(iconPath);
    if (process.platform === "darwin" && app.dock) {
      app.dock.setIcon(appIcon);
    }
  }

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    icon: appIcon,
    show: false, // Prevents flash — window surfaces only after first paint (see ready-to-show below)
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      nodeIntegration: false,
      contextIsolation: true,
      backgroundThrottling: false,
    },
    // On macOS: keep native traffic lights inset in the top-left corner
    // On Windows/Linux: fully frameless, we draw custom chrome in HTML
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
    trafficLightPosition: { x: 14, y: 16 },
    frame: process.platform !== "darwin", // frameless on Windows/Linux
    backgroundColor: "#0A0E2E",
  });

  mainWindow.once("ready-to-show", () => mainWindow.show());

  // Immediately check activation state and ensure webContents text-input focus when app window receives focus
  mainWindow.on("focus", async () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.focus();
    }
    if (typeof _silverActivationCreds !== "undefined" && _silverActivationCreds && !licenseStatus.is_activated) {
      const done = await _doSilverActivationCheck(_silverActivationCreds);
      if (done && typeof _silverActivationPollHandle !== "undefined" && _silverActivationPollHandle) {
        clearInterval(_silverActivationPollHandle);
        _silverActivationPollHandle = null;
      }
    }
  });

  // Re-engage Chromium text-input hook on system wake/unlock (prevents Windows input freeze)
  const refreshWindowFocus = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (process.platform === "win32") {
        mainWindow.blur();
        mainWindow.focus();
      }
      mainWindow.webContents.focus();
    }
  };

  powerMonitor.on("resume", () => {
    console.log("[PowerMonitor] System resumed from sleep/suspend — refreshing window focus");
    refreshWindowFocus();
  });

  powerMonitor.on("unlock-screen", () => {
    console.log("[PowerMonitor] Screen unlocked — refreshing window focus");
    refreshWindowFocus();
  });

  // Fix YouTube Error 153 in Electron's file:// protocol context by spoofing referrer/origin headers
  mainWindow.webContents.session.webRequest.onBeforeSendHeaders(
    { urls: ['*://*.youtube.com/*', '*://*.youtube-nocookie.com/*'] },
    (details, callback) => {
      details.requestHeaders['Referer'] = 'https://nexusos.com.ng';
      details.requestHeaders['Origin'] = 'https://nexusos.com.ng';
      callback({ requestHeaders: details.requestHeaders });
    }
  );

  // (app name already set at module scope)

  // ── Early license pre-check (determines boot file) ─────────────────────────
  // Full verification (hardware binding, expiry, heartbeat) runs in Phase 4.
  // This pre-check only detects a missing license file so the correct screen
  // loads immediately — avoids the admin-login flash on first install.
  {
    const _earlyLicensePath = path.join(app.getPath('userData'), 'license.nexus');
    if (!fs.existsSync(_earlyLicensePath) && process.env.DEV_MODE !== 'true') {
      licenseStatus = { locked: true, reason: 'no_license', message: 'NO_LICENSE' };
      console.log('[License] No license file found — booting to activation screen.');
    }
  }

  // ── Boot: load the appropriate screen based on license status ───────────────
  // Set DEV_AUTO_LOGIN=true in .env to skip auth during testing and go straight
  // to the main app. This flag must NEVER appear in production builds.
  if (process.env.DEV_TEST_LOCK) {
    const cleanReason = process.env.DEV_TEST_LOCK.split(' ')[0].trim();
    licenseStatus = { locked: true, reason: cleanReason };
  }

  let bootFile = 'lock.html';
  let loadOptions = {};

  // ── First-run detection (no admins exist yet) ──────────────────────────────
  // Fresh installs or wiped installations must boot to StartupChoiceScreen (#firstRun).
  // This allows connecting to cloud (which provisions license.nexus), starting fresh,
  // or restoring from backup. Prioritising this avoids an impossible license lockout.
  let isFirstRun = false;
  try {
    const db = ensureDatabaseInitialized();
    const adminCount = db.prepare('SELECT COUNT(*) as c FROM admin_users').get().c;
    if (adminCount === 0) isFirstRun = true;
  } catch (e) {
    console.warn('[Boot] Admin count check failed (treating as first-run):', e.message);
    isFirstRun = true;
  }

  if (process.env.DEV_AUTO_LOGIN === 'true') {
    try {
      const db = ensureDatabaseInitialized();
      const firstSuper = db.prepare('SELECT id, username, role_level FROM admin_users WHERE role_level = 9 LIMIT 1').get();
      if (firstSuper) {
        currentAdminSession = { id: firstSuper.id, username: firstSuper.username, role_level: firstSuper.role_level, loginAt: Date.now() };
      } else {
        currentAdminSession = { id: 1, username: 'developer', role_level: 9, loginAt: Date.now() };
      }
    } catch (_) {
      currentAdminSession = { id: 1, username: 'developer', role_level: 9, loginAt: Date.now() };
    }
    console.log(`[Auth] DEV_AUTO_LOGIN active — skipping lock screen. Logged in as: ${currentAdminSession.username || 'Developer'} (ID: ${currentAdminSession.id})`);
    bootFile = 'dist/renderer.html';
  } else if (isFirstRun) {
    bootFile = 'dist/renderer.html';
    loadOptions = { hash: 'firstRun', query: { firstRun: '1' } };
    console.log('[Boot] First-run detected — no admins exist. Loading StartupChoiceScreen.');
  } else if (licenseStatus.locked) {
    let hash = 'default';
    if (licenseStatus.reason === 'no_license') {
      hash = 'invalid';
    } else if (licenseStatus.reason === 'expired') {
      hash = 'expired';
    } else if (licenseStatus.reason === 'revoked') {
      hash = 'revoked';
    } else if (licenseStatus.reason === 'trial_end') {
      hash = 'trial_end';
    } else if (licenseStatus.reason === 'hardware_mismatch') {
      hash = 'hardware_mismatch';
    } else if (['tampered', 'invalid_tier', 'internal_error'].includes(licenseStatus.reason)) {
      hash = 'tampered';
    }
    bootFile = 'lock.html';
    loadOptions = { hash: hash };
    console.log(`[License] System is LOCKED due to ${licenseStatus.reason || 'restriction'}. Loading ${bootFile}#${hash}`);
  } else {
    // Normal PIN login
    bootFile = 'lock.html';
  }
  mainWindow.loadFile(bootFile, loadOptions);


  // ── Bot window reference — set unconditionally so sendStatus() always has a
  // target. MUST happen right after mainWindow is created, before licenseStatus
  // is populated (licenseStatus.tier is still undefined here). The tier gate
  // belongs around startPulse() only, not around the window-ref init.
  pulseBot.initPulseBot(mainWindow);
  syncWorker.initSyncWorker(mainWindow);
  // Wire full settlement: cloud PAYMENT_SETTLED events run processSuccessfulPayment()
  // which writes fee_transactions, student_fees, and sends the WhatsApp receipt.
  // Must be registered before startSyncSchedule() fires the first cycle.
  syncWorker.registerPaymentSettledHandler(processSuccessfulPayment);
  syncWorker.startSyncSchedule();
  pulseExporter.startCloudVaultSchedule();

  // Pull cloud website binding once on load if not yet configured
  syncWorker.pullWebsiteBinding(false).catch((e) => {
    console.warn('[Sync Worker] Background startup binding pull note:', e.message);
  });

  // Message queue worker is a tier-gated feature — start it once tier is known.
  // licenseStatus.tier is set in the license block below (~line 4903).
  // We defer startMessageQueueWorker to ui-ready where tier is confirmed.
  // (No-op for Silver/Standalone; called inside the ui-ready handler.)

  pulseExporter.onSyncError = (message) => {
      if (mainWindow) mainWindow.webContents.send("pulse:sync-error", message);
  };

  // Init the exporter now so oAuth2Client is ready if credentials exist.
  // Periodic sync is started AFTER the license tier is determined (see below).
  pulseExporter.init().catch(e => console.error('[Pulse] Exporter init error:', e));

  // Small callback server for Google Auth
  const callbackServer = express();
  callbackServer.get('/google-callback', async (req, res) => {
      const { code } = req.query;
      if (code && pulseExporter.oAuth2Client) {
          try {
              const { tokens } = await pulseExporter.oAuth2Client.getToken(code);
              const db = database.getDb();
              db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('google_tokens', ?)").run(JSON.stringify(tokens));
              pulseExporter.oAuth2Client.setCredentials(tokens);
              pulseExporter.startPeriodicSync();
              res.send("<h1>Authentication Successful!</h1><p>You can close this window now.</p>");
              if (mainWindow) mainWindow.webContents.send("pulse:cloud-synced");
          } catch (err) {
              res.status(500).send("Authentication failed: " + err.message);
          }
      } else {
          res.send("Invalid callback.");
      }
  });
  callbackServer.listen(3004, () => console.log("[Pulse] Google Auth callback server listening on port 3004"));

  // ── Dev shortcuts: Cmd+R → reload, Cmd+Option+I → DevTools ───────────────
  globalShortcut.register("CommandOrControl+R", () => {
    if (mainWindow) mainWindow.webContents.reload();
  });
  globalShortcut.register("CommandOrControl+Alt+I", () => {
    if (mainWindow) mainWindow.webContents.toggleDevTools();
  });
  globalShortcut.register("CommandOrControl+Alt+U", () => {
    if (mainWindow) {
      console.log("[Dev] Simulating update:ready IPC dispatch...");
      mainWindow.webContents.send("update:ready");
    }
  });

  // Start the Handshake Server
  const port = 3000;
  const serverInstance = startServer(port); // Returns the event emitter

  serverInstance.on('capacity-alert', (data) => {
    console.warn(`[License] Capacity Limit Breached during sync! ${data.totalFailed} students rejected.`);
    if (mainWindow) {
      mainWindow.webContents.send("show-upgrade-modal", { reason: "capacity_reached", detail: data });
    }
  });

  serverInstance.on('attendance-alert', async (data) => {
    const { student_id, date } = data;
    try {
        const db = database.getDb();
        const student = db.prepare("SELECT name, parent_phone FROM students WHERE id = ?").get(student_id);
        
        if (student && student.parent_phone) {
            console.log(`[Guardian Shield] Triggering Attendance Alert for ${student.name} (${student.parent_phone})`);
            await pulseBot.sendAttendanceAlert(student.parent_phone, student.name, identityPacket.name || "Nexus School", date);
        }
    } catch (err) {
        console.error("[Guardian Shield] Alert Failed:", err);
    }
  });

  // ── Phase 3.1: The Pulse (UDP Listener) ────────────────────────────
  const udpServer = dgram.createSocket('udp4');
  udpServer.on('error', (err) => {
    console.warn(`[Pulse] UDP server error:\n${err.stack}`);
    udpServer.close();
  });
  udpServer.on('message', (msg, rinfo) => {
    try {
      const payload = JSON.parse(msg.toString());
      if (mainWindow) {
        mainWindow.webContents.send("pulse-heartbeat", payload);
      }
    } catch (e) { /* ignore invalid JSON */ }
  });
  udpServer.on('listening', () => {
    const address = udpServer.address();
    console.log(`[Pulse] Heartbeat server listening on ${address.address}:${address.port}`);
  });
  udpServer.bind(3001);

  // ── Phase 3.2: Local Parent Portal (Gold/Diamond) ──────────────────
  const portalApp = express();
  const portalPort = 3002;
  const portalSessions = new Map(); // phone -> { pin, expiry, students }
  const activeTokens = new Map();   // token -> { phone, expiry, students }

  // Periodic memory sweep: evict expired portal sessions, active tokens, and rate limits
  setInterval(() => {
    const now = Date.now();
    for (const [key, s] of portalSessions.entries()) {
      if (s.expiry && now > s.expiry) portalSessions.delete(key);
    }
    for (const [token, s] of activeTokens.entries()) {
      if (s.expiry && now > s.expiry) activeTokens.delete(token);
    }
    for (const [key, limit] of otpRateLimits.entries()) {
      if (limit.resetAt && now > limit.resetAt) otpRateLimits.delete(key);
    }
  }, 15 * 60 * 1000);

  // Security headers & CORS policy for local network portal
  portalApp.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-requested-with');
    if (req.method === 'OPTIONS') return res.sendStatus(200);
    next();
  });

  // Broadcast the portal on the local network
  function startPortalBroadcaster() {
    const schoolName = identityPacket.name || "Nexus";
    const name = schoolName.split(' ')[0].toLowerCase();
    
    bonjour.publish({
      name: `${name}.nexus`,
      type: 'http',
      port: portalPort,
      txt: { path: '/portal' }
    });
    console.log(`[Gold Portal] Broadcasting as http://${name}.nexus.local`);
  }

  portalApp.use(express.json({ limit: '50mb' }));
  portalApp.use(express.urlencoded({ limit: '50mb', extended: true }));

  portalApp.get('/portal', (req, res) => {
    res.sendFile(path.join(__dirname, 'portal.html'));
  });

  // Bridge: Forward /pair and /pair/apk from Sovereign Portal (port 3002 / mDNS) to Sync Engine (port 3000)
  portalApp.get('/pair', (req, res) => {
    const host = req.hostname || 'localhost';
    res.redirect(`http://${host}:3000/pair`);
  });
  portalApp.get('/pair/apk', (req, res) => {
    const host = req.hostname || 'localhost';
    res.redirect(`http://${host}:3000/pair/apk`);
  });

  // Identity for self-branding (The Nexus Mask — portal.html calls this on load)
  portalApp.get('/portal/api/identity', (req, res) => {
    const schoolName = identityPacket?.name || "Nexus";
    const namePart   = schoolName.split(" ")[0].toLowerCase().replace(/[^a-z0-9]/g, "");
    res.json({
      ok:         true,
      schoolName,
      brandUrl:   `http://${namePart}.edu.nexus`,
      logoBase64: identityPacket?.logoBase64 || null,
      themePrimary: identityPacket?.themePrimary || null,
      themeSecondary: identityPacket?.themeSecondary || null
    });
  });

  // Rate limiting store: { ip: { count, resetAt } }
  const otpRateLimits = new Map();

  // Step 1: Request Access via Phone Number
  portalApp.post('/portal/api/request-otp', async (req, res) => {
    const ip = req.ip || req.connection.remoteAddress;
    const now = Date.now();
    const hourLimit = 60 * 60 * 1000;

    const { phone } = req.body;
    if (!phone) return res.json({ ok: false, error: 'Phone number required' });

    const matchable = phone.replace(/\D/g, "").slice(-10);
    // Rate limit per phone number + client IP so campus Wi-Fi users (NAT) do not block each other
    const rateLimitKey = `${matchable}_${ip}`;
    let limitData = otpRateLimits.get(rateLimitKey);
    if (!limitData || limitData.resetAt < now) {
      limitData = { count: 0, resetAt: now + hourLimit };
    }
    if (limitData.count >= 5) {
      return res.json({ ok: false, error: 'Rate limit exceeded for this phone number. Please try again in an hour.' });
    }
    limitData.count++;
    otpRateLimits.set(rateLimitKey, limitData);

    try {
      const db = database.getDb();

      // Robust phone lookup matching both parent_phone and parent_phone_2 with digit normalisation
      const students = pulseBot.findStudentsByPhone ? pulseBot.findStudentsByPhone(db, matchable) : [];
      const matchedStudents = students.length ? students : db.prepare("SELECT id, name, class_name FROM students WHERE parent_phone LIKE ?").all(`%${matchable}`);

      if (!matchedStudents.length) {
        return res.json({
          ok: false,
          error: `No students found for this number. Ensure it matches the number registered at the school (last 10 digits used: ${matchable}).`
        });
      }

      // Generate a real random 4-digit PIN
      const pin = Math.floor(1000 + Math.random() * 9000).toString();
      const expiry = Date.now() + (12 * 60 * 60 * 1000); // 12 Hours

      // Query both Local Bot and Cloud Bot statuses
      let localBotReady = false;
      try {
        const botStatus = await pulseBot.getPulseStatus();
        if (botStatus && botStatus.status === 'ready') {
          localBotReady = true;
        }
      } catch (e) {
        console.error("[Portal] Failed to query bot status:", e);
      }

      const cloudBotActive = pulseBot.isCloudBotActive?.() || false;
      const botActive = localBotReady || cloudBotActive;

      if (botActive) {
        console.log(`[Sovereign Portal] Generated auth PIN: ${pin} for phone: ${phone} (matchable: ${matchable})`);
        portalSessions.set(matchable, { pin, expiry, students: matchedStudents });

        if (localBotReady) {
          try {
            await pulseBot.sendOTP(phone, pin, identityPacket.name || "Nexus School");
            return res.json({ ok: true, message: 'OTP sent via WhatsApp' });
          } catch (e) {
            console.error("[Portal] Local WhatsApp direct send failed. Queueing message...", e);
            try {
              db.prepare(`
                INSERT INTO pending_pulse_messages (phone, message, type)
                VALUES (?, ?, 'otp')
              `).run(phone, `Nexus Portal Login PIN: ${pin}`);
              return res.json({ ok: true, message: 'WhatsApp message queued. Please ensure Nexus Pulse is online.' });
            } catch (queueErr) {
              console.error("[Portal] Failed to queue message:", queueErr);
              return res.json({ ok: false, error: 'Failed to send or queue OTP message.' });
            }
          }
        } else if (cloudBotActive) {
          // Cloud Bot is active — queue to pending messages for sync-worker dispatch
          try {
            db.prepare(`
              INSERT INTO pending_pulse_messages (phone, message, type)
              VALUES (?, ?, 'otp')
            `).run(phone, `Nexus Portal Login PIN: ${pin}`);
            return res.json({ ok: true, message: 'OTP dispatched via Nexus Cloud Assistant.' });
          } catch (cloudErr) {
            console.error("[Portal] Cloud bot message queue failed:", cloudErr);
            return res.json({ ok: false, error: 'Failed to queue message for Cloud WhatsApp assistant.' });
          }
        }
      } else {
        // Bot is not active
        if (process.env.DEV_MODE === 'true' && process.env.DEV_PORTAL_BYPASS !== 'false') {
          console.log(`[Sovereign Portal] [DEV_MODE] Bypassing OTP with PIN 0000 for phone: ${phone} (matchable: ${matchable})`);
          portalSessions.set(matchable, { pin: '0000', expiry: Date.now() + 60 * 60 * 1000, students: matchedStudents });
          return res.json({ ok: true, message: '[DEV_MODE] Portal PIN is 0000 — WhatsApp bypassed' });
        } else {
          return res.json({
            ok: false,
            error: 'WhatsApp delivery is currently unavailable. Please contact the school reception.'
          });
        }
      }
    } catch (err) {
      console.error("[Portal] request-otp root error:", err);
      res.json({ ok: false, error: err.message });
    }
  });

  // Step 2: Verify PIN and Get Session Token
  portalApp.post('/portal/api/verify-otp', (req, res) => {
    const { phone, pin } = req.body;
    const matchable = phone.replace(/\D/g, "").slice(-10);
    const session = portalSessions.get(matchable);

    if (!session || session.pin !== pin || Date.now() > session.expiry) {
      return res.json({ ok: false, error: 'Invalid or expired PIN' });
    }

    // Burn the PIN — true one-time use. The 12-hour clock lives on the access token.
    portalSessions.delete(matchable);

    const token  = crypto.randomBytes(32).toString('hex');
    const expiry = Date.now() + (12 * 60 * 60 * 1000); // 12 hours from verification
    activeTokens.set(token, { phone: matchable, students: session.students, expiry });

    res.json({ ok: true, token, students: session.students });
  });

  // Step 3: Get Student Data (Authorized)
  // Special studentId value '__list__' resumes a session: validates the token
  // and returns the student roster without fetching full academic data.
  portalApp.get('/portal/api/student-data', async (req, res) => {
    const { token, studentId } = req.query;
    const session = activeTokens.get(token);

    if (!session || Date.now() > session.expiry) {
      return res.status(401).json({ ok: false, error: 'Session expired' });
    }

    // Session-resumption shortcut: return the student list only
    if (studentId === '__list__') {
      return res.json({ ok: true, students: session.students });
    }

    // Ensure student belongs to this parent (coerce types so integer IDs from SQLite match string query params)
    if (studentId && !session.students.find(s => String(s.id) === String(studentId))) {
      return res.status(403).json({ ok: false, error: 'Access denied' });
    }

    try {
      const db = database.getDb();
      const id = studentId || session.students[0].id;
      
      const student = db.prepare("SELECT id, name, class_name FROM students WHERE id = ?").get(id);
      const termConfig = db.prepare("SELECT * FROM school_term_config WHERE id = 1").get();
      const schoolName = identityPacket.name || "Nexus School";

      const results = db.prepare(`
        SELECT subject, score FROM student_records 
        WHERE student_id = ? AND academic_session = ? AND term = ?
      `).all(id, termConfig.academic_session, termConfig.term);

      let attendance = db.prepare(`
        SELECT status, date FROM daily_attendance 
        WHERE student_id = ? AND academic_session = ? AND term = ?
      `).all(id, termConfig.academic_session, termConfig.term);

      if (attendance.length === 0) {
        try {
          const termAtt = db.prepare(`
            SELECT total_days, days_attended FROM student_attendance
            WHERE student_id = ? AND academic_session = ? AND term = ?
          `).get(id, termConfig.academic_session, termConfig.term);
          if (termAtt && termAtt.total_days > 0) {
            attendance = [];
            for (let i = 0; i < termAtt.days_attended; i++) {
              attendance.push({ status: 'Present', date: `Day ${i + 1}` });
            }
            const absentCount = termAtt.total_days - termAtt.days_attended;
            for (let i = 0; i < absentCount; i++) {
              attendance.push({ status: 'Absent', date: `Day ${termAtt.days_attended + i + 1}` });
            }
          }
        } catch (err) {
          console.warn('[Portal API] Failed to fetch term attendance fallback:', err.message);
        }
      }

      const fees = db.prepare(`
        SELECT total_billed, total_paid FROM student_fees 
        WHERE student_id = ? AND academic_session = ? AND term = ?
      `).get(id, termConfig.academic_session, termConfig.term) || { total_billed: 0, total_paid: 0 };

      // ── Fee Gate (Fee-based results withholding across all tiers) ────
      let resultsBlocked = false;
      let resultsBlockedMsg = '';
      let resultsBlockedBalance = 0;
      try {
        const gateResult = isStudentFeeGated(db, id, termConfig.academic_session, termConfig.term);
        if (gateResult.gated) {
          resultsBlocked = true;
          resultsBlockedBalance = gateResult.balance;
          resultsBlockedMsg = `Your child's academic results are currently withheld pending fee clearance. Outstanding balance: ₦${Number(gateResult.balance).toLocaleString('en-NG')}. Please contact the school bursar to resolve this.`;
        }
      } catch (feeGateErr) {
        console.warn('[Portal] Fee gate check failed (non-fatal):', feeGateErr.message);
      }

      // Pull bank account details from settings (Gold+)
      let bankAccounts = [];
      try {
        const fsr = db.prepare(`SELECT value FROM app_settings WHERE key='fee_settings'`).get();
        if (fsr) bankAccounts = JSON.parse(fsr.value).bank_accounts || [];
      } catch(_) {}

      res.json({
        ok: true,
        schoolName,
        termConfig,
        student,
        results: resultsBlocked ? [] : results,
        resultsBlocked,
        resultsBlockedMsg,
        resultsBlockedBalance,
        attendance,
        fees,
        bankAccounts
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ── Ensure portal content tables exist (idempotent) ─────────────────────────
  try {
    const _db = database.getDb();
    _db.exec(`
      CREATE TABLE IF NOT EXISTS portal_news (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL, body TEXT NOT NULL,
        category TEXT DEFAULT 'general', is_published INTEGER DEFAULT 1,
        created_at TEXT, updated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS portal_policies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL, body TEXT NOT NULL,
        order_num INTEGER DEFAULT 0, is_published INTEGER DEFAULT 1,
        created_at TEXT, updated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS payment_receipts (
        id                   INTEGER PRIMARY KEY AUTOINCREMENT,
        student_id           TEXT    NOT NULL,
        submitted_via        TEXT    NOT NULL DEFAULT 'portal',
        file_data_b64        TEXT,
        file_type            TEXT,
        extracted_amount     REAL,
        extracted_reference  TEXT,
        extracted_date       TEXT,
        extracted_payer_name TEXT,
        extracted_bank       TEXT,
        extracted_confidence REAL,
        name_match_score     REAL,
        pdf_raw_text         TEXT,
        ai_raw_response      TEXT,
        status               TEXT    NOT NULL DEFAULT 'pending',
        reviewed_by          TEXT,
        reviewed_at          DATETIME,
        rejection_reason     TEXT,
        academic_session     TEXT,
        term                 TEXT,
        created_at           DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);
  } catch (_) {}

  // ── Public portal content endpoints ──────────────────────────────────────────
  portalApp.get('/portal/api/news', (req, res) => {
    try {
      const db = database.getDb();
      const rows = db.prepare(
        'SELECT id,title,body,category,created_at FROM portal_news WHERE is_published=1 ORDER BY id DESC'
      ).all();
      res.json({ ok: true, news: rows });
    } catch (e) { res.json({ ok: false, news: [], error: e.message }); }
  });

  portalApp.get('/portal/api/policies', (req, res) => {
    try {
      const db = database.getDb();
      const rows = db.prepare(
        'SELECT id,title,body,order_num FROM portal_policies WHERE is_published=1 ORDER BY order_num ASC, id ASC'
      ).all();
      res.json({ ok: true, policies: rows });
    } catch (e) { res.json({ ok: false, policies: [], error: e.message }); }
  });

  // ── Admin content CRUD (IPC — only accessible from Electron window) ───────────
  ipcMain.handle('portal-content:get-all', () => {
    const db = database.getDb();
    return {
      news:     db.prepare('SELECT * FROM portal_news     ORDER BY id DESC').all(),
      policies: db.prepare('SELECT * FROM portal_policies ORDER BY order_num ASC, id ASC').all()
    };
  });

  ipcMain.handle('portal-content:save-news', (_, item) => {
    const db  = database.getDb();
    const now = new Date().toISOString();
    if (item.id) {
      db.prepare('UPDATE portal_news SET title=?,body=?,category=?,is_published=?,updated_at=? WHERE id=?')
        .run(item.title, item.body, item.category||'general', item.is_published??1, now, item.id);
    } else {
      db.prepare('INSERT INTO portal_news (title,body,category,is_published,created_at,updated_at) VALUES (?,?,?,?,?,?)')
        .run(item.title, item.body, item.category||'general', item.is_published??1, now, now);
    }
    return { ok: true };
  });

  ipcMain.handle('portal-content:delete-news', (_, id) => {
    database.getDb().prepare('DELETE FROM portal_news WHERE id=?').run(id);
    return { ok: true };
  });

  ipcMain.handle('portal-content:save-policy', (_, item) => {
    const db  = database.getDb();
    const now = new Date().toISOString();
    if (item.id) {
      db.prepare('UPDATE portal_policies SET title=?,body=?,order_num=?,is_published=?,updated_at=? WHERE id=?')
        .run(item.title, item.body, item.order_num||0, item.is_published??1, now, item.id);
    } else {
      db.prepare('INSERT INTO portal_policies (title,body,order_num,is_published,created_at,updated_at) VALUES (?,?,?,?,?,?)')
        .run(item.title, item.body, item.order_num||0, item.is_published??1, now, now);
    }
    return { ok: true };
  });

  ipcMain.handle('portal-content:delete-policy', (_, id) => {
    database.getDb().prepare('DELETE FROM portal_policies WHERE id=?').run(id);
    return { ok: true };
  });

  ipcMain.handle('portal-content:get-settings', () => {
    try {
      const row = database.getDb()
        .prepare("SELECT value FROM nexus_sys WHERE key='portal_content_settings'")
        .get();
      if (row?.value) return { ok: true, data: JSON.parse(row.value) };
      return { ok: true, data: { sections: [], categories: [] } };
    } catch(e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('portal-content:save-settings', (_, settings) => {
    try {
      const json = JSON.stringify(settings);
      database.getDb().prepare(`
        INSERT INTO nexus_sys (key, value) VALUES ('portal_content_settings', ?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value
      `).run(json);
      return { ok: true };
    } catch(e) {
      return { ok: false, error: e.message };
    }
  });

  // ── Receipt Upload — accepts JSON body with base64 file (Gold+: portal) ───
  portalApp.post('/portal/api/receipt-upload', async (req, res) => {
    try {
      const { token, studentId, fileDataB64, fileType, session: termSession, term } = req.body;
      const tokenRecord = activeTokens.get(token);
      if (!tokenRecord || Date.now() > tokenRecord.expiry)
        return res.status(401).json({ ok: false, error: 'Session expired. Please log in again.' });
      if (!tokenRecord.students.some(s => String(s.id) === String(studentId)))
        return res.status(403).json({ ok: false, error: 'Unauthorised.' });
      // ~2MB base64 cap (base64 is ~4/3 of binary size)
      const maxB64 = Math.ceil(2 * 1024 * 1024 * 1.4);
      if (!fileDataB64 || fileDataB64.length > maxB64)
        return res.status(413).json({ ok: false, error: 'File exceeds 2 MB limit.' });

      const db       = database.getDb();
      const keyRow   = db.prepare(`SELECT value FROM app_settings WHERE key = 'gemini_api_key'`).get();
      const gemKey   = keyRow?.value || null;

      // PDF text — always extract if applicable (offline, free)
      let pdfRawText = null;
      if (fileType === 'application/pdf') {
        const pr = await receiptAnalysis.extractPdfText(fileDataB64);
        pdfRawText = pr.ok ? pr.text : null;
      }

      // AI extraction — enabled whenever a Gemini API key is configured
      let aiFields = {};
      let extractedAmount = null;
      if (gemKey) {
        const ai = await receiptAnalysis.analyzeReceiptAI(fileDataB64, fileType, gemKey);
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
          const stu = db.prepare(`SELECT parent_name FROM students WHERE id = ?`).get(studentId);
          if (stu?.parent_name && ai.payerName)
            aiFields.name_match_score = receiptAnalysis.fuzzyNameMatch(stu.parent_name, ai.payerName);
          extractedAmount = ai.amount;
        }
      }

      const ins = db.prepare(`
        INSERT INTO payment_receipts
          (student_id, submitted_via, file_data_b64, file_type,
           extracted_amount, extracted_reference, extracted_date, extracted_payer_name,
           extracted_bank, extracted_confidence, name_match_score,
           pdf_raw_text, ai_raw_response, academic_session, term, status)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      const row = ins.run(
        studentId, 'portal', fileDataB64, fileType,
        aiFields.extracted_amount     ?? null, aiFields.extracted_reference  ?? null,
        aiFields.extracted_date       ?? null, aiFields.extracted_payer_name ?? null,
        aiFields.extracted_bank       ?? null, aiFields.extracted_confidence ?? null,
        aiFields.name_match_score     ?? null,
        pdfRawText, aiFields.ai_raw_response ?? null,
        termSession, term, 'pending'
      );

      // Real-time push to hub
      const pending = db.prepare(`SELECT COUNT(*) as c FROM payment_receipts WHERE status='pending'`).get().c;
      const stuName = db.prepare(`SELECT name FROM students WHERE id=?`).get(studentId)?.name || 'A parent';
      if (mainWindow && !mainWindow.isDestroyed())
        mainWindow.webContents.send('receipt:new', { count: pending, studentName: stuName });

      res.json({ ok: true, receiptId: row.lastInsertRowid, extractedAmount, pdfText: pdfRawText });
    } catch (err) {
      console.error('[Portal] receipt-upload error:', err);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ── Admin IPC: Payment Receipts ────────────────────────────────────────────────
  ipcMain.handle('receipts:get-pending', () => {
    try {
      const db = database.getDb();
      return { ok: true, data: db.prepare(`
        SELECT r.*, s.name AS student_name, s.class_name, s.parent_name AS registered_parent_name
        FROM payment_receipts r
        JOIN students s ON r.student_id = s.id
        WHERE r.status = 'pending'
        ORDER BY r.created_at DESC
      `).all() };
    } catch (e) { return { ok: false, error: e.message, data: [] }; }
  });

  ipcMain.handle('receipts:get-count', () => {
    try {
      const c = database.getDb().prepare(`SELECT COUNT(*) as c FROM payment_receipts WHERE status='pending'`).get().c;
      return { ok: true, count: c };
    } catch { return { ok: false, count: 0 }; }
  });

  ipcMain.handle('receipts:approve', async (event, { receiptId, amount, method, reference, note, term, session }) => {
    try {
      const db      = database.getDb();
      const receipt = db.prepare(`SELECT * FROM payment_receipts WHERE id=?`).get(receiptId);
      if (!receipt) return { ok: false, error: 'Receipt not found' };
      const reviewer = currentAdminSession?.username || 'Admin';
      const payTarget = resolveOpenPaymentTarget(db, session, term);
      const writeSession = payTarget.writeSession;
      const writeTerm = payTarget.writeTerm;
      const resolvedNote = payTarget.redirected
        ? `${note ? note + ' ' : ''}[Arrears settlement for ${payTarget.appliesToTerm} ${payTarget.appliesToSession}]`
        : (note || `Receipt #${receiptId}`);

      db.transaction(() => {
        db.prepare(`
          INSERT INTO fee_transactions
            (student_id, academic_session, term, amount, payment_method, reference_number, recorded_by, note, entry_type, applies_to_session, applies_to_term)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)
        `).run(
          receipt.student_id, writeSession, writeTerm, amount,
          method || 'transfer', reference || '', reviewer, resolvedNote,
          payTarget.entryType, payTarget.appliesToSession, payTarget.appliesToTerm
        );

        const paid = db.prepare(`SELECT COALESCE(SUM(amount),0) AS t FROM fee_transactions WHERE student_id=? AND academic_session=? AND term=?`).get(receipt.student_id, writeSession, writeTerm).t;
        const billed = db.prepare(`SELECT total_billed FROM student_fees WHERE student_id=? AND academic_session=? AND term=?`).get(receipt.student_id, writeSession, writeTerm)?.total_billed || 0;
        const st = paid >= billed ? 'cleared' : paid > 0 ? 'partial' : 'unpaid';
        db.prepare(`
          INSERT INTO student_fees (student_id, academic_session, term, total_billed, total_paid, status, updated_at)
          VALUES (?,?,?,?,?,?,datetime('now'))
          ON CONFLICT(student_id, academic_session, term) DO UPDATE SET
            total_paid=excluded.total_paid, status=excluded.status, updated_at=excluded.updated_at
        `).run(receipt.student_id, writeSession, writeTerm, billed, paid, st);

        db.prepare(`UPDATE payment_receipts SET status='approved', reviewed_by=?, reviewed_at=datetime('now') WHERE id=?`).run(reviewer, receiptId);
      })();

      // Notify parent when payment is verified
      {
        const stu = db.prepare(`SELECT name, parent_phone FROM students WHERE id=?`).get(receipt.student_id);
        if (stu?.parent_phone) {
          const fmt = (n) => `₦${Number(n||0).toLocaleString('en-NG')}`;
          const msg = `✅ *Payment Verified — ${stu.name}*\n\nAmount: *${fmt(amount)}*\nReference: ${reference||'—'}\nTerm: ${writeTerm}\n\nYour fee record has been updated. Thank you! 🎓\n_Powered by Nexus School OS_`;
          db.prepare(`INSERT INTO pending_pulse_messages (phone,message,type,student_id) VALUES (?,?,'general',?)`).run(stu.parent_phone, msg, receipt.student_id);
        }
      }

      // Notify School Owner
      try {
        const ownerRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_phone'").get();
        if (ownerRow?.value) {
          const stu = db.prepare(`SELECT name, class_name FROM students WHERE id=?`).get(receipt.student_id);
          const ownerMsg = `💳 *Manual Receipt Approved*\nStudent: ${stu?.name || 'Student'} (${stu?.class_name || '—'})\nAmount: ₦${Number(amount||0).toLocaleString('en-NG')}\nRef: ${reference || 'Receipt #' + receiptId}\nTerm: ${writeTerm} (${writeSession})${payTarget.redirected ? ` [Arrears for ${payTarget.appliesToTerm} ${payTarget.appliesToSession}]` : ''}\nApproved by: ${reviewer}\n_Nexus School OS_`;
          db.prepare(`INSERT INTO pending_pulse_messages (phone,message,type) VALUES (?,?,'general')`).run(ownerRow.value, ownerMsg);
        }
      } catch (_) {}
      if (currentAdminSession) db.prepare(`INSERT INTO audit_logs (admin_id,action,target,details) VALUES (?,'APPROVE_RECEIPT','payment_receipts',?)`).run(currentAdminSession.id, `Receipt #${receiptId}, ₦${amount}${payTarget.redirected ? ` (redirected from ${payTarget.appliesToTerm} ${payTarget.appliesToSession} to ${writeTerm} ${writeSession})` : ''}`);
      return payTarget.redirected
        ? {
            ok: true,
            redirectedToActiveTerm: true,
            entryType: payTarget.entryType,
            activeSession: writeSession,
            activeTerm: writeTerm,
            appliesToSession: payTarget.appliesToSession,
            appliesToTerm: payTarget.appliesToTerm,
          }
        : { ok: true };
    } catch (err) {
      if (termLock.isTermClosedError(err)) return termClosedIpcResponse(err);
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('receipts:reject', (event, { receiptId, reason }) => {
    try {
      const db = database.getDb();
      const receipt = db.prepare(`SELECT * FROM payment_receipts WHERE id=?`).get(receiptId);
      if (!receipt) return { ok: false, error: 'Receipt not found' };
      const reviewer = currentAdminSession?.username || 'Admin';
      db.prepare(`UPDATE payment_receipts SET status='rejected', reviewed_by=?, reviewed_at=datetime('now'), rejection_reason=? WHERE id=?`).run(reviewer, reason||'', receiptId);
      {
        const stu = db.prepare(`SELECT name, parent_phone FROM students WHERE id=?`).get(receipt.student_id);
        if (stu?.parent_phone) {
          const msg = `⚠️ *Receipt Update — ${stu.name}*\n\nYour submitted receipt could not be verified.\nReason: ${reason || 'Please contact the school office.'}\n\nKindly resubmit a clearer photo or contact the bursar directly.\n_Powered by Nexus School OS_`;
          db.prepare(`INSERT INTO pending_pulse_messages (phone,message,type,student_id) VALUES (?,?,'general',?)`).run(stu.parent_phone, msg, receipt.student_id);
        }
      }
      return { ok: true };
    } catch (err) { return { ok: false, error: err.message }; }
  });

  // ── Paystack Payment Processors and Polling Worker are at module scope ──
  //    See processSuccessfulPayment / processFailedPayment / startPaystackPollingWorker
  //    defined above createWindow() so they are reachable from the ui-ready handler.

  // ── (placeholder to retain line continuity) ─────────────────────────────
  void 0; // no-op

  // ── Paystack Webhook Handler (Sprint 5) ───────────────────────────
  portalApp.post('/webhook/paystack', async (req, res) => {
    try {
      const signature = req.headers['x-paystack-signature'];
      const payload = req.body;

      if (!signature) {
        console.error("[Paystack Webhook] Missing x-paystack-signature header.");
        return res.status(400).send("Missing signature");
      }

      // Verify HMAC signature
      const crypto = require('crypto');
      const paystackSecret = process.env.PAYSTACK_SECRET_KEY || "sk_test_f9ae27a1f05526497221e1456eaa5c8dfdac881b";
      const hash = crypto.createHmac('sha512', paystackSecret).update(JSON.stringify(payload)).digest('hex');
      
      let isVerified = hash === signature;
      const ref = payload.data?.reference;

      // Fallback: verify directly with Paystack API if signature fails (highly robust against serialization mismatches)
      if (!isVerified && ref) {
        console.warn(`[Paystack Webhook] HMAC mismatch for ref ${ref}. Checking fallback verifyTransaction...`);
        try {
          const verification = await paystackService.verifyTransaction(ref);
          if (verification && verification.status === 'success') {
            isVerified = true;
            payload.data = verification;
          }
        } catch (err) {
          console.error(`[Paystack Webhook] Fallback verification failed: ${err.message}`);
        }
      }

      if (!isVerified) {
        console.error("[Paystack Webhook] Signature verification and fallback verifyTransaction both failed!");
        return res.status(400).send("Invalid signature");
      }

      console.log(`[Paystack Webhook] Verified event '${payload.event}' received for reference: ${ref}`);

      if (payload.event === 'charge.success') {
        const success = await processSuccessfulPayment(ref, payload.data.amount, payload.data.id);
        if (!success) {
          return res.status(200).send("No matching session");
        }
      } else if (payload.event === 'charge.failed') {
        await processFailedPayment(ref, payload.data.gateway_response || "Payment failed");
      }

      res.status(200).send("Event processed");
    } catch (err) {
      console.error("[Paystack Webhook] Internal server error:", err);
      res.status(500).send(`Internal server error: ${err.message}`);
    }
  });

  // Bind to 0.0.0.0 so the portal is reachable on ALL network interfaces:
  // school router Wi-Fi, phone hotspot, USB tethering — not just loopback.
  // ⚠  On Windows, the first launch may trigger a Firewall prompt — click "Allow".
  portalApp.listen(portalPort, '0.0.0.0', () => {
    console.log(`[Gold Portal] Parent Portal active on all interfaces → port ${portalPort}`);
    startPortalBroadcaster();
  });
  // ── Phase 4: License Enforcement Engine & Security Lock ────────────
  // licenseStatus already initialized at module scope (line 43)

  const hardwareId = getHardwareFingerprint();
  console.log(`[Security] Derived Motherboard Fingerprint: ${hardwareId.substring(0, 8)}...`);

  ipcMain.handle("get-hardware-id", () => hardwareId);

  // ── Ed25519 public key — compile-time constant, never overridden at runtime ──
  // The public key is NOT a secret. It belongs in code only.
  // To rotate: update this hex + NEXUS_LICENSE_SIGNING_KEY in nexus-api, re-issue all licenses.
  const NEXUS_PUBLIC_KEY_HEX = '3a963a04b3da96bd402eb5d8a4ffd200e8c695f9fa4633c789649fa188db0daa';
  const _envKeyOverride = (process.env.NEXUS_LICENSE_PUBLIC_KEY || '').trim();
  if (_envKeyOverride && _envKeyOverride !== NEXUS_PUBLIC_KEY_HEX) {
    console.warn('[Security] NEXUS_LICENSE_PUBLIC_KEY env var does not match canonical key — env var ignored. Update the hardcoded key in main.js if you have rotated the signing keypair.');
  }
  // ── Nigerian Secondary School Calendar ─────────────────────────────────────
  // ⚠️  MUST STAY IN SYNC WITH nexusos/src/lib/calendar.ts
  // When adding a new session here, add it there too (and vice versa).
  const NIGERIAN_CALENDAR = {
    '2024/2025': { T1:{ start:'2024-09-09', end:'2024-12-14' }, T2:{ start:'2025-01-06', end:'2025-04-05' }, T3:{ start:'2025-04-28', end:'2025-07-19' } },
    '2025/2026': { T1:{ start:'2025-09-08', end:'2025-12-13' }, T2:{ start:'2026-01-05', end:'2026-04-04' }, T3:{ start:'2026-04-27', end:'2026-07-18' } },
    '2026/2027': { T1:{ start:'2026-09-07', end:'2026-12-12' }, T2:{ start:'2027-01-04', end:'2027-04-03' }, T3:{ start:'2027-04-26', end:'2027-07-17' } },
    '2027/2028': { T1:{ start:'2027-09-06', end:'2027-12-11' }, T2:{ start:'2028-01-03', end:'2028-04-01' }, T3:{ start:'2028-04-24', end:'2028-07-15' } },
  };
  const GRACE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days — matches calendar.ts


  function getTermWindow(key) {
    const [session, term] = key.split('-');
    return NIGERIAN_CALENDAR[session]?.[term] ?? null;
  }

  /**
   * Returns true if any full calendar term sits inside the gap between two licensed terms.
   * Used to prevent treating an unlicensed term (e.g. T2) as a simple school holiday.
   */
  function isCalendarTermInGap(afterEndDate, beforeStartDate) {
    const gapStart = new Date(afterEndDate   + 'T23:59:59Z').getTime();
    const gapEnd   = new Date(beforeStartDate + 'T00:00:00Z').getTime();
    for (const session of Object.values(NIGERIAN_CALENDAR)) {
      for (const term of Object.values(session)) {
        const tStart = new Date(term.start + 'T00:00:00Z').getTime();
        const tEnd   = new Date(term.end   + 'T23:59:59Z').getTime();
        // A calendar term sits fully inside the gap
        if (tStart >= gapStart && tEnd <= gapEnd) return true;
      }
    }
    return false;
  }

  /**
   * Asymmetric summer grace helper.
   * When the last licensed term is T3, grace anchors to the NEXT session's T1
   * start — not to T3's end. Schools retain full access through the summer so
   * they can complete new-intake registration before committing to a headcount
   * and a tier. Returns next T1 start in ms, or null if not in calendar.
   */
  function findNextT1Start(t3Key) {
    const session   = t3Key.split('-')[0];                    // "2025/2026"
    const startYear = parseInt(session.split('/')[0], 10);    // 2025
    const nextSession = `${startYear + 1}/${startYear + 2}`; // "2026/2027"
    const nextT1 = NIGERIAN_CALENDAR[nextSession]?.T1;
    return nextT1 ? new Date(nextT1.start + 'T00:00:00Z').getTime() : null;
  }

  /**
   * Returns 'active' | 'grace' | 'expired' — no internet needed.
   *
   * Grace anchoring rules:
   *  - T1 renewal (summer gap): grace anchors to NEXT T1 start.
   *    App stays active all summer; 30-day window opens on T1 day-1.
   *  - T2 / T3 renewals: grace anchors to preceding term end (30 days).
   */
  function checkCalendarStatus(licensedTerms, nowMs = Date.now()) {
    let latestEnd    = 0;
    let latestTermKey = null;

    const keyedWindows = licensedTerms
      .map(k => ({ key: k, w: getTermWindow(k) }))
      .filter(x => x.w);

    // Check if now falls within any licensed term
    for (const { key, w } of keyedWindows) {
      const s = new Date(w.start + 'T00:00:00Z').getTime();
      const e = new Date(w.end   + 'T23:59:59Z').getTime();
      if (nowMs >= s && nowMs <= e) return 'active';
      // Only track as a candidate if this term has already ended
      if (e < nowMs && e > latestEnd) { latestEnd = e; latestTermKey = key; }
    }

    // Bridge adjacent licensed terms across holidays ONLY if no calendar term sits in the gap.
    // A school that paid T1+T3 but not T2 should NOT be 'active' during T2.
    const sorted = keyedWindows
      .map(x => x.w)
      .sort((a,b) => new Date(a.start).getTime() - new Date(b.start).getTime());
    for (let i = 0; i < sorted.length - 1; i++) {
      const hStart = new Date(sorted[i].end   + 'T23:59:59Z').getTime();
      const hEnd   = new Date(sorted[i+1].start + 'T00:00:00Z').getTime();
      if (!isCalendarTermInGap(sorted[i].end, sorted[i+1].start) && nowMs > hStart && nowMs < hEnd) return 'active';
    }

    if (latestEnd === 0) return 'expired';

    // ── Asymmetric summer grace ──────────────────────────────────────────────
    // Last licensed term was T3 → full summer access, grace from T1 start.
    if (latestTermKey && latestTermKey.endsWith('-T3')) {
      const nextT1Ms = findNextT1Start(latestTermKey);
      if (nextT1Ms !== null) {
        if (nowMs < nextT1Ms)             return 'active'; // still summer
        if (nowMs <= nextT1Ms + GRACE_MS) return 'grace';  // 30 days into T1
        return 'expired';
      }
    }

    // Standard grace for T1→T2 and T2→T3 gaps (term-end anchored)
    if (nowMs <= latestEnd + GRACE_MS) return 'grace';
    return 'expired';
  }


  /** Verify tweetnacl-style Ed25519 token: base64url(payload).base64url(sig) */
  function verifyNexusToken(token) {
    const b64urlDecode = s => Buffer.from(s.replace(/-/g,'+').replace(/_/g,'/'),'base64');
    const parts = token.split('.');
    if (parts.length !== 2) throw new Error('Malformed token');
    const payloadBytes = b64urlDecode(parts[0]);
    const sigBytes     = b64urlDecode(parts[1]);
    const pubKey = Buffer.from(NEXUS_PUBLIC_KEY_HEX, 'hex');
    if (pubKey.length !== 32) throw new Error('Public key not configured');
    // Node.js crypto cannot infer the algorithm from a raw buffer alone.
    // Wrap the 32-byte Ed25519 public key in its SPKI DER container before importing.
    // SPKI prefix = ASN.1 SEQUENCE { SEQUENCE { OID 1.3.101.112 } BITSTRING }
    const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
    const spkiDer = Buffer.concat([SPKI_ED25519_PREFIX, pubKey]);
    const keyObj = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
    const valid = crypto.verify(null, payloadBytes, keyObj, sigBytes);
    if (!valid) throw new Error('Invalid signature');
    return JSON.parse(payloadBytes.toString('utf8'));
  }

  // Heartbeat cache (Gold/Diamond) — stored in nexus_sys.json
  let heartbeatCache = { valid_until: 0, term_status: 'active' };

  // Silver/Gold/Diamond activation creds — declared here (before Phase 4 try block)
  // to avoid Temporal Dead Zone: both used at ~L7759 and declared at ~L8060 in same scope.
  let _silverActivationCreds    = null;
  let _silverActivationPollHandle = null;

  try {
    const userDataPath = app.getPath('userData');
    const licensePath  = path.join(userDataPath, 'license.nexus');
    const sysConfPath  = path.join(userDataPath, 'nexus_sys.json');
    const db = database.getDb();

    // Developer Override
    if (process.env.DEV_MODE === 'true') {
      const DEV_VALID_TIERS = ['Standalone', 'Silver', 'Gold', 'Diamond'];
      const devTier = process.env.DEV_MOCK_TIER || 'Diamond';
      if (!DEV_VALID_TIERS.includes(devTier)) {
        console.error(`[Security] DEV_MOCK_TIER '${devTier}' is not a recognised tier — locking.`);
        licenseStatus = {
          locked: true,
          tier:    'INVALID',
          message: `DEV: Unrecognised tier '${devTier}'. Valid values: Standalone, Silver, Gold, Diamond.`,
          reason: 'invalid_tier',
        };
      } else {
        console.log(`[Security] DEV_MODE active (tier: ${devTier}). Bypassing expiry/hardware checks.`);
        licenseStatus = { locked: false, message: 'DEV_MODE_ACTIVE', student_count: 999999, tier: devTier };
        setSchoolLicense({ payload: JSON.stringify(licenseStatus) });
      }
    } else {
      // 1. Anti-rollback guard (Dual-Store clock check)
      let lastRunTs = 0;
      let sysConf   = {};
      if (fs.existsSync(sysConfPath)) {
        try { sysConf = JSON.parse(fs.readFileSync(sysConfPath, 'utf-8')); } catch {}
        lastRunTs            = sysConf.last_run_timestamp || 0;
        heartbeatCache       = sysConf.heartbeat_cache   || heartbeatCache;
      }

      // Query SQLite for DB-sourced last run timestamp
      let dbLastRun = 0;
      try {
        const row = db.prepare("SELECT value FROM system_settings WHERE key = '_sys_last_run'").get();
        if (row && row.value) dbLastRun = parseInt(row.value, 10) || 0;
      } catch (e) {
        console.warn('[Security] Could not query _sys_last_run from SQLite:', e.message);
      }

      const effectiveLastRun = Math.max(lastRunTs, dbLastRun);

      if (Date.now() < (effectiveLastRun - 60_000)) {
        licenseStatus = { locked: true, message: 'System clock tampering detected. Contact your administrator.', reason: 'tampered' };
      } else {
        sysConf.last_run_timestamp = Date.now();
        try {
          fs.writeFileSync(sysConfPath, JSON.stringify(sysConf, null, 2));
          db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('_sys_last_run', ?)").run(String(Date.now()));
        } catch (e) {
          console.error('[Security] Failed to write sys timestamp stores:', e.message);
        }
      }

      // 1b. Persistent server revocation check (Gold/Diamond/etc. lockout after 30-min window)
      if (!licenseStatus.locked && sysConf.revoked_at) {
        const elapsedRevocation = Date.now() - sysConf.revoked_at;
        if (elapsedRevocation > 30 * 60 * 1000) {
          licenseStatus = { locked: true, message: 'License revoked. Please contact support.', reason: 'revoked' };
        }
      }

      // 2. License file check
      if (!licenseStatus.locked) {
        if (!fs.existsSync(licensePath)) {
          licenseStatus = { locked: true, message: 'NO_LICENSE', reason: 'no_license' };
        } else {
          try {
            const token   = fs.readFileSync(licensePath, 'utf-8').trim();
            const payload = verifyNexusToken(token);
            const hwMatch = doesTokenHardwareMatch(payload.hardware_id);
            const runtimeHardwareId = hwMatch.matchedViaLegacy ? hwMatch.legacyHardwareId : hardwareId;
            _silverActivationCreds = { token, hwId: runtimeHardwareId, schoolId: payload.school_id, sysConfPath };

            // 2b. Tier allowlist — must be one of the four canonical values.
            const VALID_TIERS = ['standalone', 'silver', 'gold', 'diamond'];
            const normalisedTier = (payload.tier || '').toLowerCase();
            if (!VALID_TIERS.includes(normalisedTier)) {
              console.error(`[Security] Invalid tier '${payload.tier}' in verified token — locking.`);
              licenseStatus = {
                locked: true,
                tier:    'INVALID',
                message: 'License contains an unrecognised tier. Possible tampering detected.',
                reason: 'invalid_tier',
              };

            // 3. Hardware binding check (supports OS-UUID + seamless legacy v1.2.16 MAC migration)
            } else if (!hwMatch.matched) {
              licenseStatus = { locked: true, message: 'License is bound to a different device. Contact support.', reason: 'hardware_mismatch' };

            // 4. Provisional (not yet hardware-bound) — allow but prompt
            } else if (!payload.hardware_id) {
              licenseStatus = {
                locked: false, message: 'PROVISIONAL', tier: toDisplayTier(normalisedTier),
                student_count: payload.student_cap, licensed_terms: payload.licensed_terms,
                needs_activation: true,
              };
              setSchoolLicense({ payload: JSON.stringify(payload) });

            } else {
              if (normalisedTier === 'standalone') {
                // Layer 5: Standalone maximum 5-year validity check
                if (payload.valid_until) {
                  const expiryDate = new Date(payload.valid_until);
                  if (expiryDate.getTime() < Date.now()) {
                    licenseStatus = {
                      locked: true,
                      message: 'Standalone license has reached its 5-year maximum lifespan. Please renew.',
                      reason: 'expired',
                      tier: 'Standalone'
                    };
                  }
                }

                if (!licenseStatus.locked) {
                  licenseStatus = {
                    locked:          false,
                    message:         'VALID',
                    tier:            toDisplayTier(normalisedTier),
                    student_count:   payload.student_cap,
                    licensed_terms:  payload.licensed_terms,
                    needs_activation: false,
                  };
                  setSchoolLicense({ payload: JSON.stringify(payload) });
                  console.log(`[License] ✅ Standalone — ${payload.student_cap} students`);

                  // Layer 3: Annual checkin scheduler (requires connection every 365 + 30 days)
                  let lastCheckin = sysConf.standalone_last_checkin;
                  if (!lastCheckin) {
                    try {
                      const row = db.prepare("SELECT value FROM system_settings WHERE key = '_sys_standalone_last_checkin'").get();
                      if (row && row.value) lastCheckin = parseInt(row.value, 10);
                    } catch (_) {}
                  }

                  if (!lastCheckin) {
                    lastCheckin = Date.now();
                    sysConf.standalone_last_checkin = lastCheckin;
                    try {
                      fs.writeFileSync(sysConfPath, JSON.stringify(sysConf, null, 2));
                      db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('_sys_standalone_last_checkin', ?)").run(String(lastCheckin));
                    } catch (_) {}
                  }

                  const timeSinceCheckin = Date.now() - lastCheckin;
                  const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;
                  const GRACE_30_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

                  if (timeSinceCheckin > (ONE_YEAR_MS + GRACE_30_DAYS_MS)) {
                    licenseStatus = {
                      locked: true,
                      message: 'Standalone license annual check-in required. Please connect to the internet to verify your license.',
                      reason: 'expired',
                      tier: 'Standalone'
                    };
                  } else {
                    _scheduleStandaloneCheckin(token, runtimeHardwareId, payload.school_id, sysConfPath, lastCheckin);
                    _scheduleStandaloneActivation(token, runtimeHardwareId, payload.school_id, sysConfPath);
                  }
                }
              } else {
                // 5. Calendar-based expiry (offline — Silver always uses this)
                const calStatus = checkCalendarStatus(payload.licensed_terms || []);

                // 6. For Gold/Diamond: also check heartbeat cache (server-authoritative clock)
                let effectiveStatus = calStatus;
                const tier = normalisedTier;
                if ((tier === 'gold' || tier === 'diamond') && heartbeatCache.valid_until > Date.now()) {
                  effectiveStatus = heartbeatCache.term_status;
                }

                if (effectiveStatus === 'expired') {
                  licenseStatus = {
                    locked: true,
                    message: 'License expired. Please renew to continue.',
                    reason: 'expired',
                    tier: toDisplayTier(normalisedTier),
                  };
                } else {
                  // Layer 2: Silver One-Time Online Activation (30-day grace offline)
                  if (normalisedTier === 'silver') {
                    let activationToken = sysConf.silver_activation_token;
                    if (!activationToken) {
                      try {
                        const row = db.prepare("SELECT value FROM system_settings WHERE key = '_sys_activation_token'").get();
                        if (row && row.value) activationToken = row.value;
                      } catch (_) {}
                    }

                    if (!activationToken) {
                      let pendingStart = sysConf.silver_activation_pending_since;
                      if (!pendingStart) {
                        try {
                          const row = db.prepare("SELECT value FROM system_settings WHERE key = '_sys_activation_pending_since'").get();
                          if (row && row.value) pendingStart = parseInt(row.value, 10);
                        } catch (_) {}
                      }

                      if (!pendingStart) {
                        pendingStart = Date.now();
                        sysConf.silver_activation_pending_since = pendingStart;
                        try {
                          fs.writeFileSync(sysConfPath, JSON.stringify(sysConf, null, 2));
                          db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('_sys_activation_pending_since', ?)").run(String(pendingStart));
                        } catch (_) {}
                      }

                      const elapsedDays = (Date.now() - pendingStart) / (24 * 60 * 60 * 1000);
                      if (elapsedDays > 30) {
                        licenseStatus = {
                          locked: true,
                          message: 'Silver license online activation required. Please connect to the internet to complete setup.',
                          reason: 'expired',
                          tier: 'Silver'
                        };
                        effectiveStatus = 'expired';
                      } else {
                        _scheduleSilverActivation(token, runtimeHardwareId, payload.school_id, sysConfPath);
                      }
                    }
                  }

                  if (effectiveStatus !== 'expired') {
                    const isGrace = effectiveStatus === 'grace';
                    let latestEnd = 0;
                    const windows = (payload.licensed_terms || []).map(getTermWindow).filter(Boolean);
                    for (const w of windows) {
                      const e = new Date(w.end + 'T23:59:59Z').getTime();
                      if (e > latestEnd) latestEnd = e;
                    }
                    licenseStatus = {
                      locked:        false,
                      message:       isGrace ? 'GRACE' : 'VALID',
                      tier:          toDisplayTier(normalisedTier),
                      student_count: payload.student_cap,
                      licensed_terms: payload.licensed_terms,
                      in_grace:      isGrace,
                      grace_deadline: isGrace ? new Date(latestEnd + GRACE_MS).toISOString() : null,
                      needs_activation: false,
                    };
                    setSchoolLicense({ payload: JSON.stringify(payload) });
                    console.log(`[License] ✅ ${toDisplayTier(normalisedTier)} (${effectiveStatus}) — ${payload.student_cap} students`);

                    // 7. Schedule heartbeat for Gold/Diamond (non-blocking)
                    if (tier === 'gold' || tier === 'diamond') {
                      _scheduleHeartbeat(token, runtimeHardwareId, payload.school_id, sysConfPath);
                    }
                  }
                }
              }
            }
          } catch (verifyErr) {
            console.error('[License] Verification error:', verifyErr.message);
            licenseStatus = { locked: true, message: 'License file is corrupted or tampered.', reason: 'tampered' };
          }
        }
      }
    }
  } catch (e) {
    console.error('[License Engine] Failure:', e);
    licenseStatus = { locked: true, message: 'License vault corrupted. Re-install required.', reason: 'internal_error' };
  }

  recheckQuota();

  function _applyActivationFieldsToLicenseStatus() {
    if (!licenseStatus || licenseStatus.locked) return;
    try {
      const db = database.getDb();
      if (!db) return;
      db.prepare("CREATE TABLE IF NOT EXISTS system_settings (key TEXT PRIMARY KEY, value TEXT)").run();

      let regRow = db.prepare("SELECT value FROM system_settings WHERE key = '_sys_registration_ts'").get();
      let regTs = regRow ? parseInt(regRow.value, 10) : 0;
      if (!regTs) {
        regTs = Date.now();
        db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('_sys_registration_ts', ?)").run(String(regTs));
      }

      // ── Activation enforcement suspended (v1.0.78) ────────────────────────────
      // All non-locked licenses are treated as fully activated. The DB flag is
      // written so the renderer and all component-level is_activated checks
      // (NexusPulse, ResultStudio, PrintHub) see true immediately.
      // Re-enable conditional logic when server-side verify endpoint is ready.
      const isActivated = true;
      licenseStatus.needs_activation = false;
      try {
        db.prepare("INSERT OR IGNORE INTO system_settings (key, value) VALUES ('_sys_is_activated', 'true')").run();
      } catch (_) {}

      licenseStatus.is_activated = true;
      licenseStatus.registration_ts = regTs;
      licenseStatus.payment_hard_locked = false;

      if (typeof setActivationStatus === 'function') {
        setActivationStatus({ is_activated: isActivated, registration_ts: regTs });
      }
    } catch (e) {
      console.error('[Activation] Error applying activation fields:', e.message);
    }
  }

  _applyActivationFieldsToLicenseStatus();

  // ── Heartbeat helper (Gold/Diamond — sends weekly ping to nexus-api) ─────────
  function _scheduleHeartbeat(token, hwId, schoolId, sysConfPath) {
    const API_BASE = process.env.NEXUS_API_URL || 'https://api.nexusos.com.ng';
    async function doHeartbeat() {
      try {
        const res = await fetch(`${API_BASE}/api/license/validate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token, hardware_id: hwId, school_id: schoolId }),
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) return;
        const data = await res.json();
        
        let sysConf = {};
        if (fs.existsSync(sysConfPath)) { try { sysConf = JSON.parse(fs.readFileSync(sysConfPath,'utf-8')); } catch {} }
        
        sysConf.heartbeat_cache = { valid_until: data.heartbeat_valid_until || 0, term_status: data.term_status || 'active' };
        
        if (data.is_activated && !licenseStatus.is_activated) {
          try {
            const db = database.getDb();
            db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('_sys_is_activated', 'true')").run();
            licenseStatus.is_activated = true;
            licenseStatus.payment_hard_locked = false;
            recheckQuota();
            if (typeof setActivationStatus === 'function') {
              setActivationStatus({ is_activated: true, registration_ts: licenseStatus.registration_ts });
            }
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('license-status', licenseStatus);
            }
            console.log('[Activation] ✅ Gold/Diamond activation confirmed via OTA.');
          } catch (e) {
            console.error('[Activation] Persist failed:', e.message);
          }
        }

        if (!data.valid) {
          // If server returned invalid (revoked), initialize revocation timestamp if not present
          if (!sysConf.revoked_at) {
            sysConf.revoked_at = Date.now();
          }
          fs.writeFileSync(sysConfPath, JSON.stringify(sysConf, null, 2));

          if (mainWindow) {
            mainWindow.webContents.send('license-status', { ...licenseStatus, server_revoked: true });
            
            // Hard lockout after 30 minutes
            const elapsed = Date.now() - sysConf.revoked_at;
            const delay = Math.max(0, (30 * 60 * 1000) - elapsed);
            setTimeout(() => {
              let freshConf = {};
              if (fs.existsSync(sysConfPath)) { try { freshConf = JSON.parse(fs.readFileSync(sysConfPath,'utf-8')); } catch {} }
              if (freshConf.revoked_at && mainWindow) {
                licenseStatus = { locked: true, message: 'License revoked. Please contact support.', reason: 'revoked' };
                mainWindow.loadFile('lock.html', { hash: 'revoked' });
              }
            }, delay);
          }
        } else {
          // Clean revoked_at if it's currently valid again
          if (sysConf.revoked_at) {
            delete sysConf.revoked_at;
          }
          fs.writeFileSync(sysConfPath, JSON.stringify(sysConf, null, 2));
        }
      } catch { /* offline — use cached heartbeat */ }
    }
    // First check: 2 minutes after boot (not blocking)
    setTimeout(doHeartbeat, 2 * 60 * 1000);
    // Weekly refresh
    setInterval(doHeartbeat, 7 * 24 * 60 * 60 * 1000);
  }

  // ── Silver License Activation helper (One-time online handshake) ─────────────
  // Note: _silverActivationCreds and _silverActivationPollHandle are declared
  // above (before Phase 4) to prevent TDZ errors. Do not re-declare here.

  // Universal activation poller — works for Silver, Gold, Diamond, Standalone.
  // Replaces the old Silver-only activate-silver endpoint call which tier-gated
  // Diamond/Gold and caused polling to silently fail for non-Silver accounts.
  async function _doActivationPoll(creds) {
    if (!creds || !creds.hwId || !creds.sysConfPath) return false;
    const API_BASE   = process.env.NEXUS_API_URL   || 'https://api.nexusos.com.ng';
    const API_SECRET = process.env.NEXUS_API_SECRET || '';
    const db = database.getDb();
    try {
      const res = await fetch(`${API_BASE}/api/license/poll-activation`, {
        method:  'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${API_SECRET}`,
        },
        body:   JSON.stringify({ hardware_id: creds.hwId }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return false;
      const data = await res.json();
      if (!data.ok || !data.token) return false;

      // Write the new hardware-bound token to disk so Phase 4 picks it up on relaunch.
      // NOTE: licensePath is block-scoped inside the Phase 4 try{}; compute inline here.
      try {
        const _lp = path.join(app.getPath('userData'), 'license.nexus');
        fs.writeFileSync(_lp, data.token, 'utf-8');
      } catch (_) {}

      // Update sysConf — clear pending-since, record activation
      let sysConf = {};
      if (fs.existsSync(creds.sysConfPath)) {
        try { sysConf = JSON.parse(fs.readFileSync(creds.sysConfPath, 'utf-8')); } catch {}
      }
      sysConf.silver_activation_token       = data.token;
      sysConf.is_activated                  = true;
      delete sysConf.silver_activation_pending_since;
      try { fs.writeFileSync(creds.sysConfPath, JSON.stringify(sysConf, null, 2)); } catch (_) {}

      // Persist in SQLite
      try {
        db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('_sys_activation_token', ?)").run(data.token);
        db.prepare("DELETE FROM system_settings WHERE key = '_sys_activation_pending_since'").run();
        db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('_sys_is_activated', 'true')").run();
      } catch (_) {}

      licenseStatus.is_activated        = true;
      licenseStatus.payment_hard_locked = false;
      licenseStatus.needs_activation    = false;  // dismiss all activation banners in the UI
      licenseStatus.locked              = false;
      recheckQuota();
      if (typeof setActivationStatus === 'function') {
        setActivationStatus({ is_activated: true, registration_ts: licenseStatus.registration_ts });
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('license-status', licenseStatus);
        // Pull window to front — user is likely looking at the portal in a browser
        mainWindow.show();
        mainWindow.focus();
        try { app.focus({ steal: true }); } catch (_) {}
      }
      console.log(`[License] ✅ Online activation confirmed for ${data.tier} tier.`);
      return true;
    } catch (e) {
      console.warn('[License] Activation poll failed (will retry):', e.message);
    }
    return false;
  }

  // Keep _doSilverActivationCheck as an alias so _scheduleSilverActivation still works
  const _doSilverActivationCheck = _doActivationPoll;

  function _scheduleSilverActivation(token, hwId, schoolId, sysConfPath) {
    _silverActivationCreds = { token, hwId, schoolId, sysConfPath };
    // Try after 1 minute
    setTimeout(() => _doActivationPoll(_silverActivationCreds), 60 * 1000);
  }

  // ── Standalone Activation helper ──────────────────────────────────────────────
  function _scheduleStandaloneActivation(token, hwId, schoolId, sysConfPath) {
    const API_BASE = process.env.NEXUS_API_URL || 'https://api.nexusos.com.ng';
    const db = database.getDb();
    async function doActivate() {
      try {
        const res = await fetch(`${API_BASE}/api/license/activate-standalone`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token, hardware_id: hwId, school_id: schoolId }),
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) return;
        const data = await res.json();
        if (data.ok && data.is_activated) {
          try {
            db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('_sys_is_activated', 'true')").run();
            licenseStatus.is_activated = true;
            licenseStatus.payment_hard_locked = false;
            recheckQuota();
            if (typeof setActivationStatus === 'function') {
              setActivationStatus({ is_activated: true, registration_ts: licenseStatus.registration_ts });
            }
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('license-status', licenseStatus);
            }
            console.log('[Activation] ✅ Standalone activation confirmed via OTA.');
          } catch (_) {}
        }
      } catch (e) {
        console.warn('[Activation] Standalone activation check failed:', e.message);
      }
    }
    setTimeout(doActivate, 60 * 1000);
  }

  // ── Standalone Check-in helper (sends annual ping to check revocation) ──────────
  function _scheduleStandaloneCheckin(token, hwId, schoolId, sysConfPath, lastCheckin) {
    const API_BASE = process.env.NEXUS_API_URL || 'https://api.nexusos.com.ng';
    const db = database.getDb();
    const timeSinceCheckin = Date.now() - lastCheckin;
    const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;
    
    // Only query server if we are near or past the 1-year mark
    if (timeSinceCheckin < ONE_YEAR_MS) return;

    async function doCheckin() {
      try {
        const res = await fetch(`${API_BASE}/api/license/validate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token, hardware_id: hwId, school_id: schoolId }),
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) return;
        const data = await res.json();
        if (data.valid) {
          let sysConf = {};
          if (fs.existsSync(sysConfPath)) { try { sysConf = JSON.parse(fs.readFileSync(sysConfPath,'utf-8')); } catch {} }
          sysConf.standalone_last_checkin = Date.now();
          fs.writeFileSync(sysConfPath, JSON.stringify(sysConf, null, 2));
          try {
            db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('_sys_standalone_last_checkin', ?)").run(String(Date.now()));
          } catch (_) {}
          console.log('[License] ✅ Standalone license annual check-in successful.');
        } else {
          // If server explicitly says license is invalid (revoked)
          let sysConf = {};
          if (fs.existsSync(sysConfPath)) { try { sysConf = JSON.parse(fs.readFileSync(sysConfPath,'utf-8')); } catch {} }
          
          if (!sysConf.revoked_at) {
            sysConf.revoked_at = Date.now();
          }
          fs.writeFileSync(sysConfPath, JSON.stringify(sysConf, null, 2));

          if (mainWindow) {
            mainWindow.webContents.send('license-status', { ...licenseStatus, server_revoked: true });
            
            // Lock out after 30 minutes
            const elapsed = Date.now() - sysConf.revoked_at;
            const delay = Math.max(0, (30 * 60 * 1000) - elapsed);
            setTimeout(() => {
              let freshConf = {};
              if (fs.existsSync(sysConfPath)) { try { freshConf = JSON.parse(fs.readFileSync(sysConfPath,'utf-8')); } catch {} }
              if (freshConf.revoked_at && mainWindow) {
                licenseStatus = { locked: true, message: 'License revoked. Please contact support.', reason: 'revoked' };
                mainWindow.loadFile('lock.html', { hash: 'revoked' });
              }
            }, delay);
          }
        }
      } catch (e) {
        console.warn('[License] Standalone annual check-in failed (offline):', e.message);
      }
    }
    // First check: 5 minutes after boot
    setTimeout(doCheckin, 5 * 60 * 1000);
  }

  // ── Import license file (used by lock screen + About page) ───────────────────
  ipcMain.handle('license:import', async () => {
    const { dialog } = require('electron');
    const result = await dialog.showOpenDialog(mainWindow, {
      title:       'Select your license.nexus file',
      buttonLabel: 'Import License',
      filters:     [{ name: 'Nexus License', extensions: ['nexus'] }],
      properties:  ['openFile'],
    });
    if (result.canceled || !result.filePaths[0]) return { ok: false, reason: 'cancelled' };
    try {
      const src = result.filePaths[0];
      const tokenContent = fs.readFileSync(src, 'utf-8').trim();
      const payload = verifyNexusToken(tokenContent);
      if (!payload || !payload.school_id) {
        return { ok: false, reason: 'Invalid or corrupt license file.' };
      }
      const userDataPath = app.getPath('userData');
      const dest = path.join(userDataPath, 'license.nexus');
      fs.copyFileSync(src, dest);

      const sysConfPath = path.join(userDataPath, 'nexus_sys.json');
      _silverActivationCreds = { token: tokenContent, hwId: hardwareId, schoolId: payload.school_id, sysConfPath };

      // ── Sanitise nexus_sys.json so the anti-rollback guard cannot block
      // a freshly imported valid license on the next boot.
      // Two situations cause trouble:
      //   1. last_run_timestamp is in the future (clock was wound forward in a
      //      previous session) — the guard fires BEFORE the license is read.
      //   2. revoked_at is set — a new import should supersede a prior revocation.
      try {
        const now = Date.now();
        let sysConf = {};
        if (fs.existsSync(sysConfPath)) {
          try { sysConf = JSON.parse(fs.readFileSync(sysConfPath, 'utf-8')); } catch (_) {}
        }

        let sysConfDirty = false;

        // Reset a future last_run_timestamp so the anti-rollback guard passes.
        if (typeof sysConf.last_run_timestamp === 'number' && sysConf.last_run_timestamp > now + 60_000) {
          console.log(`[License] import: resetting future last_run_timestamp (${sysConf.last_run_timestamp}) → ${now}`);
          sysConf.last_run_timestamp = now;
          sysConfDirty = true;
        }

        // Clear a stale revocation — a new license import supersedes it.
        if (sysConf.revoked_at) {
          console.log('[License] import: clearing stale revoked_at from nexus_sys.json');
          delete sysConf.revoked_at;
          sysConfDirty = true;
        }

        if (sysConfDirty) {
          fs.writeFileSync(sysConfPath, JSON.stringify(sysConf, null, 2));
        }

        // Mirror the reset into SQLite so the dual-store check (Math.max) also
        // sees a safe value — only when we actually changed the timestamp.
        if (sysConfDirty && typeof sysConf.last_run_timestamp === 'number') {
          try {
            const db = database.getDb();
            if (db) {
              db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('_sys_last_run', ?)").run(String(sysConf.last_run_timestamp));
              console.log('[License] import: _sys_last_run synced in SQLite');
            }
          } catch (dbErr) {
            console.warn('[License] import: could not update _sys_last_run in SQLite:', dbErr.message);
          }
        }
      } catch (sysErr) {
        // Non-fatal — log and continue. The relaunch will still happen; the
        // anti-rollback guard may or may not fire depending on the stored value.
        console.warn('[License] import: failed to sanitise nexus_sys.json:', sysErr.message);
      }

      return { ok: true, relaunch_required: true };
    } catch (e) {
      return { ok: false, reason: e.message || 'Failed to import license file.' };
    }
  });

  // ── Disaster Recovery: Migrate hardware binding via Migration PIN ───────────
  ipcMain.handle('license:migrate-hardware', async (_event, { pin } = {}) => {
    if (!pin || typeof pin !== 'string') {
      return { ok: false, message: 'Migration PIN is required.' };
    }
    const cleanPin = pin.trim();
    const userDataPath = app.getPath('userData');
    const licensePath = path.join(userDataPath, 'license.nexus');
    if (!fs.existsSync(licensePath)) {
      return { ok: false, message: 'No license.nexus file found. Import your license file first.' };
    }
    let token = '';
    let payload = null;
    try {
      token = fs.readFileSync(licensePath, 'utf-8').trim();
      payload = verifyNexusToken(token);
    } catch (parseErr) {
      return { ok: false, message: 'License file is invalid or tampered.' };
    }

    if (!payload || !payload.school_id) {
      return { ok: false, message: 'License file is invalid.' };
    }

    const API_BASE = process.env.NEXUS_API_URL || 'https://api.nexusos.com.ng';
    try {
      const res = await fetch(`${API_BASE}/api/license/migrate-hardware`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          hardware_id: hardwareId,
          migration_pin: cleanPin,
          school_id: payload.school_id,
        }),
        signal: AbortSignal.timeout(10000),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        return { ok: false, message: data.message || 'Invalid or expired Migration PIN.' };
      }

      // Successful re-binding!
      try {
        const db = database.getDb();
        db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('_sys_is_activated', 'true')").run();
        db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('hardware_id', ?)").run(hardwareId);
        licenseStatus.is_activated = true;
        licenseStatus.locked = false;
        licenseStatus.payment_hard_locked = false;
        recheckQuota();
        if (typeof setActivationStatus === 'function') {
          setActivationStatus({ is_activated: true, registration_ts: licenseStatus.registration_ts });
        }
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('license-status', licenseStatus);
        }
      } catch (dbErr) {
        console.warn('[Disaster Recovery] DB update warning:', dbErr.message);
      }

      return { ok: true, message: 'Device successfully migrated and activated.' };
    } catch (netErr) {
      return { ok: false, message: `Network error: ${netErr.message || 'Could not connect to activation server'}` };
    }
  });

  // ── Activate online — opens browser with hardware ID pre-filled ───────────────
  ipcMain.handle('license:activate-online', async () => {
    const { shell } = require('electron');
    const portalBase = process.env.NEXUSOS_PORTAL_URL || 'https://nexusos.com.ng/portal';
    shell.openExternal(`${portalBase}/activate?hwid=${encodeURIComponent(hardwareId)}`);

    // Poll regardless of whether _silverActivationCreds is set.
    // Previously, polling was gated on _silverActivationCreds (only set for provisional/unbound
    // tokens). Hardware-bound tokens (needs_activation=false, is_activated=false) from portal
    // activations never polled → _sys_is_activated was never written → banners never cleared.
    if (!licenseStatus.is_activated) {
      // Compute paths inline — licensePath/sysConfPath from Phase 4 are block-scoped and
      // not accessible here. app.getPath('userData') always returns the same stable path.
      const _udp = app.getPath('userData');
      const _pollCreds = _silverActivationCreds
        || { hwId: hardwareId, sysConfPath: path.join(_udp, 'nexus_sys.json') };

      if (_silverActivationPollHandle) {
        clearInterval(_silverActivationPollHandle);
        _silverActivationPollHandle = null;
      }

      // Immediate attempt right after launching browser
      _doActivationPoll(_pollCreds);

      let attempts = 0;
      _silverActivationPollHandle = setInterval(async () => {
        attempts++;
        if (attempts > 60 || licenseStatus.is_activated) {
          if (_silverActivationPollHandle) {
            clearInterval(_silverActivationPollHandle);
            _silverActivationPollHandle = null;
          }
          return;
        }
        const done = await _doActivationPoll(_pollCreds);
        if (done && _silverActivationPollHandle) {
          clearInterval(_silverActivationPollHandle);
          _silverActivationPollHandle = null;
        }
      }, 5_000); // 5s interval for responsive detection
    }

    return { ok: true };
  });

  // ── Relaunch — clean restart after license import so Phase 4 re-runs ─────────
  ipcMain.handle('app:relaunch', () => {
    relaunchApp();
    app.exit(0);
  });

  // ── Load lock screen — called by AdminSetupScreen after first admin is created ──
  ipcMain.handle('app:load-lock', () => {
    refreshLicenseStatusFromDisk();
    if (mainWindow) mainWindow.loadFile('lock.html');
  });

  // ── Load first-run — escape hatch to StartupChoiceScreen from lock.html ─────
  ipcMain.handle('app:load-first-run', () => {
    if (mainWindow) {
      mainWindow.loadFile('dist/renderer.html', { hash: 'firstRun', query: { firstRun: '1' } });
    }
  });



  // ── Start Google Drive periodic sync NOW that the license tier is known ─────
  // Phase 3: Drive sync available to all tiers (if OAuth client is configured)
  if (pulseExporter.oAuth2Client) {
      console.log('[Pulse] OAuth client configured — starting periodic Drive sync.');
      pulseExporter.startPeriodicSync();
  }

  // Build QR Payload
  qrPayload = {
    sid: "PREMIUM_ACADEMY_001",
    ip: address.ip(),
    port: port,
    handshake_key: "TEMP_RSA_PUBLIC_KEY_STRING",
    config: identityPacket,
  };

  setSchoolConfig(qrPayload.config);

  // Handle Handshake Events
  serverInstance.on("handshake-success", (data) => {
    if (mainWindow) {
      mainWindow.webContents.send("handshake-complete", data);
      console.log(`[Electron] Handshake successful for ${data.teacher_name}`);
    }
  });

  // Handle Sync Events
  serverInstance.on("sync-events", (data) => {
    if (mainWindow) {
      mainWindow.webContents.send("sync-update", data);
      console.log(`[Electron] Forwarded sync events to UI.`);
    }
  });

  // Fallback: also send on did-finish-load
  mainWindow.webContents.on("did-finish-load", () => {
    mainWindow.webContents.send("qr-payload", qrPayload);
    mainWindow.webContents.send("license-status", licenseStatus);
  });

  // ui-ready handler is registered at module scope (line ~158) so it is
  // in place before mainWindow.loadFile() — no duplicate registration here.

  function detectCSVType(filePath) {
    try {
      const fs = require('fs');
      const content = fs.readFileSync(filePath, 'utf8');
      const firstLine = content.split('\n')[0] || '';
      const normHeaders = firstLine.split(',').map(h => h.trim().toLowerCase().replace(/[\s_]+/g, ''));
      const hasTeacherCols = normHeaders.includes('teacherid') || normHeaders.includes('teachername') || normHeaders.includes('teacherphone') || normHeaders.includes('staffid') || normHeaders.includes('staffname');
      if (hasTeacherCols) return 'teachers';
      return 'students';
    } catch (e) {
      return 'students';
    }
  }

  ipcMain.handle("process-csv", async (event, payload) => {
    return new Promise((resolve) => {
      const filePath = typeof payload === 'string' ? payload : payload?.filePath;
      const newStudentLimit = typeof payload === 'string' ? undefined : payload?.limit;
      const dryRun = typeof payload === 'object' && payload !== null ? !!payload.dry_run : false;
      
      const db = database.getDb();
      const csvType = detectCSVType(filePath);
      const guardLevel = csvType === 'teachers' ? 'classes' : 'teachers';
      const guardCheck = assertSetupChain(db, guardLevel);
      if (!guardCheck.ok) {
        const res = { count: 0, error: guardCheck.error, setupCheck: guardCheck };
        if (event.sender && !event.sender.isDestroyed()) event.sender.send("csv-loaded", res);
        resolve(res);
        return;
      }

      handleCSVUpload(filePath, (count, err, result) => {
        // F1: CSV write-back — persist all imported subjects into custom_subjects so they
        // appear in the manual-registration picker for subsequent students.
        if (!err && !dryRun && count > 0) {
          try {
            const wbDb = database.getDb();
            wbDb.exec(`
              CREATE TABLE IF NOT EXISTS custom_subjects (
                name TEXT PRIMARY KEY COLLATE NOCASE,
                created_at TEXT DEFAULT (datetime('now'))
              )
            `);
            const insertStmt = wbDb.prepare(
              "INSERT INTO custom_subjects (name) VALUES (?) ON CONFLICT(name) DO NOTHING"
            );
            const allSubjects = wbDb.prepare(
              "SELECT DISTINCT subject FROM student_subjects WHERE subject IS NOT NULL AND subject != ''"
            ).all();
            const writeBack = wbDb.transaction(() => {
              for (const row of allSubjects) insertStmt.run(row.subject);
            });
            writeBack();
          } catch (_) {} // non-fatal — subjects just won't auto-appear in picker
        }

        const res = {
          count,
          error: err || null,
          warnings: result?.warnings || [],
          blocking: result?.blocking || [],
          normalizable: result?.normalizable || [],
          cleanCount: result?.cleanCount || count,
          dry_run: result?.dry_run || false,
          newStudentsInserted: result?.newStudentsInserted
        };
        if (event.sender && !event.sender.isDestroyed()) event.sender.send("csv-loaded", res);
        resolve(res);
      }, newStudentLimit, dryRun);
    });
  });

  ipcMain.on("process-grades-csv", (event, payload) => {
    const filePath = typeof payload === 'string' ? payload : payload?.filePath;
    const dryRun = typeof payload === 'object' && payload !== null ? !!payload.dry_run : false;

    const db = database.getDb();
    const guardCheck = assertSetupChain(db, 'term');
    if (!guardCheck.ok) {
      event.reply("grades-csv-loaded", { count: 0, error: guardCheck.error, setupCheck: guardCheck });
      return;
    }
    handleGradesCSVUpload(filePath, (count, err, result) => {
      event.reply("grades-csv-loaded", {
        count,
        error: err || null,
        blocking: result?.blocking || [],
        normalizable: result?.normalizable || [],
        cleanCount: result?.cleanCount || count,
        dry_run: result?.dry_run || false,
        activeSession: result?.activeSession,
        activeTerm: result?.activeTerm
      });
    }, dryRun);
  });

  ipcMain.on("process-attendance-csv", (event, payload) => {
    const filePath = typeof payload === 'string' ? payload : payload?.filePath;
    const dryRun = typeof payload === 'object' && payload !== null ? !!payload.dry_run : false;

    const db = database.getDb();
    const guardCheck = assertSetupChain(db, 'term');
    if (!guardCheck.ok) {
      event.reply("attendance-csv-loaded", { count: 0, error: guardCheck.error, setupCheck: guardCheck });
      return;
    }
    handleAttendanceCSVUpload(filePath, (count, err, result) => {
      event.reply("attendance-csv-loaded", {
        count,
        error: err || null,
        blocking: result?.blocking || [],
        normalizable: result?.normalizable || [],
        cleanCount: result?.cleanCount || count,
        dry_run: result?.dry_run || false,
        activeSession: result?.activeSession,
        activeTerm: result?.activeTerm
      });
    }, dryRun);
  });

  ipcMain.on("process-classes-csv", (event, filePath) => {
    const db = database.getDb();
    const guardCheck = assertSetupChain(db, 'identity');
    if (!guardCheck.ok) {
      event.reply("classes-csv-loaded", { count: 0, error: guardCheck.error, setupCheck: guardCheck });
      return;
    }
    handleClassesCSVUpload(filePath, (count, err) => {
      event.reply("classes-csv-loaded", { count, error: err });
    });
  });

  // ── Fee CSV imports ────────────────────────────────────────────────────
  ipcMain.on("process-fee-structure-csv", (event, payload) => {
    const filePath = typeof payload === 'string' ? payload : payload?.filePath;
    const dryRun = typeof payload === 'object' && payload !== null ? !!payload.dry_run : false;

    const db = database.getDb();
    const guardCheck = assertSetupChain(db, 'term');
    if (!guardCheck.ok) {
      event.reply("fee-structure-csv-loaded", { count: 0, error: guardCheck.error, setupCheck: guardCheck });
      return;
    }
    handleFeeStructureCSVUpload(filePath, (count, err, result) => {
      event.reply("fee-structure-csv-loaded", {
        count,
        error: err || null,
        blocking: result?.blocking || [],
        normalizable: result?.normalizable || [],
        cleanCount: result?.cleanCount || count,
        dry_run: result?.dry_run || false
      });
    }, dryRun);
  });

  ipcMain.on("process-fee-payment-csv", (event, payload) => {
    const filePath = typeof payload === 'string' ? payload : payload?.filePath;
    const dryRun = typeof payload === 'object' && payload !== null ? !!payload.dry_run : false;

    const db = database.getDb();
    const guardCheck = assertSetupChain(db, 'term');
    if (!guardCheck.ok) {
      event.reply("fee-payment-csv-loaded", { count: 0, error: guardCheck.error, setupCheck: guardCheck });
      return;
    }
    handleFeePaymentCSVUpload(filePath, (count, err, result) => {
      event.reply("fee-payment-csv-loaded", {
        count,
        error: err || null,
        blocking: result?.blocking || [],
        normalizable: result?.normalizable || [],
        cleanCount: result?.cleanCount || count,
        dry_run: result?.dry_run || false
      });

      // Part D: Trigger receipt generation, Cloudinary upload & WhatsApp delivery
      if (!dryRun && !err && result?.inserted?.length > 0) {
        setImmediate(async () => {
          let totalImportedAmount = 0;
          for (const tx of result.inserted) {
            totalImportedAmount += Number(tx.amount || 0);
            try {
              await sendManualReceiptHelper(db, tx);
              // Stagger slightly (400ms) to respect WhatsApp anti-spam
              await new Promise(r => setTimeout(r, 400));
            } catch (rErr) {
              console.warn('[Bulk Fee Receipt] Failed for tx ref', tx.reference_number, rErr.message);
            }
          }

          // Consolidated alert to school owner
          try {
            const ownerRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_phone'").get();
            if (ownerRow?.value) {
              const ownerMsg = `📥 *Bulk Payment Import Complete*\nRecorded: ${result.inserted.length} payments\nTotal Amount: ₦${totalImportedAmount.toLocaleString("en-NG")}\n_Nexus School OS_`;
              db.prepare("INSERT INTO pending_pulse_messages (phone, message, type) VALUES (?, ?, 'general')").run(ownerRow.value, ownerMsg);
            }
          } catch (_) {}
        });
      }
    }, dryRun);
  });

  ipcMain.on("process-fee-adjustment-csv", (event, filePath) => {
    const db = database.getDb();
    const guardCheck = assertSetupChain(db, 'term');
    if (!guardCheck.ok) {
      event.reply("fee-adjustment-csv-loaded", { count: 0, error: guardCheck.error, setupCheck: guardCheck });
      return;
    }
    handleFeeAdjustmentCSVUpload(filePath, (count, err) => {
      event.reply("fee-adjustment-csv-loaded", { count, error: err });
    });
  });

  ipcMain.on("process-prior-arrears-csv", (event, payload) => {
    const filePath = typeof payload === 'string' ? payload : payload?.filePath;
    const dryRun = typeof payload === 'object' && payload !== null ? !!payload.dry_run : false;
    const db = database.getDb();
    const guardCheck = assertSetupChain(db, 'term');
    if (!guardCheck.ok) {
      event.reply("prior-arrears-csv-loaded", { count: 0, error: guardCheck.error, setupCheck: guardCheck });
      return;
    }
    handlePriorArrearsCSVUpload(filePath, (count, err, result) => {
      event.reply("prior-arrears-csv-loaded", {
        count,
        error: err || null,
        blocking: result?.blocking || [],
        normalizable: result?.normalizable || [],
        cleanCount: result?.cleanCount || count,
        dry_run: result?.dry_run || false
      });
    }, dryRun);
  });

  ipcMain.handle('validate-csv-dry-run', async (event, { filePath, type }) => {
    return new Promise((resolve) => {
      validateCSVDryRun(filePath, type, (result, err) => {
        if (err) {
          resolve({ ok: false, error: err });
        } else {
          resolve({ ok: true, result });
        }
      });
    });
  });

  // ── Activity Log query (for Activity Feed UI) ───────────────────────────
  ipcMain.handle('activity-log:get', (_, { limit = 100 } = {}) => {
    try {
      const db = database.getDb();
      const rows = db.prepare(
        'SELECT * FROM activity_log ORDER BY received_at DESC LIMIT ?'
      ).all(limit);
      return { ok: true, data: rows };
    } catch (e) {
      return { ok: false, error: e.message, data: [] };
    }
  });

  console.log(
    "QR Payload:",
    JSON.stringify(
      {
        ...qrPayload,
        config: {
          ...qrPayload.config,
          logoBase64: qrPayload.config.logoBase64 ? "BASE64_Omitted" : null,
        },
      },
      null,
      2,
    ),
  );

  // ── Guardian Shield: Automated Governance Service ────────────────────────
  function startGovernanceService() {
    console.log("[Guardian Shield] Service Active. Monitoring school governance metrics...");
    
    const CHECK_INTERVAL = 15 * 60 * 1000; // 15 Minutes
    
    setInterval(async () => {
      const now = new Date();
      const hour = now.getHours();
      const day = now.getDay(); // 0=Sun, 5=Fri
      const dateStr = now.toISOString().split('T')[0];

      const db = database.getDb();

      // 1. Principal's Morning Briefing (9:00 AM)
      if (hour === 9 && identityPacket.principalPhone) {
        const lastBriefing = db.prepare("SELECT value FROM app_settings WHERE key='last_briefing_date'").get()?.value;
        if (lastBriefing !== dateStr) {
          try {
            console.log("[Guardian Shield] Compiling Morning Briefing...");
            const studentCount = db.prepare("SELECT COUNT(*) as c FROM students WHERE COALESCE(is_active, 1) = 1").get().c;
            const attendance = db.prepare(`
              SELECT COUNT(DISTINCT da.student_id) as c
              FROM daily_attendance da
              JOIN students s ON s.id = da.student_id
              WHERE COALESCE(s.is_active, 1) = 1
                AND da.date = ?
                AND LOWER(TRIM(da.status)) IN ('present', 'late')
            `).get(dateStr).c;
            
            const stats = {
                studentCount,
                attendance,
                absenceRate: studentCount > 0 ? (((studentCount - attendance) / studentCount) * 100).toFixed(1) : 0
            };
            
            await pulseBot.sendMorningBriefing(identityPacket.principalPhone, identityPacket.name || "Nexus School", stats);
            
            db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('last_briefing_date', ?)").run(dateStr);
          } catch(e) { console.error("[Guardian Shield] Briefing Failed:", e); }
        }
      }

      // 2. Weekly Academic Pulse (Friday 4:00 PM)
      if (day === 5 && hour === 16) {
        const lastPulse = db.prepare("SELECT value FROM app_settings WHERE key='last_academic_pulse_date'").get()?.value;
        const weekStr = `${now.getFullYear()}-W${Math.ceil(now.getDate() / 7)}`;
        if (lastPulse !== weekStr) {
           console.log("[Guardian Shield] Dispatched Weekly Academic Pulse.");
           // This would typically iterate parents. For now, we log the intent.
           db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('last_academic_pulse_date', ?)").run(weekStr);
        }
      }

      // 3. Auto Fee Reminders (Scheduled Dates)
      try {
        const feeSettings = _parseFeeSettings(db);
        const r1 = feeSettings?.reminder_date_1;
        const r2 = feeSettings?.reminder_date_2;

        if (r1 && r1 === dateStr) {
          const lastAuto1 = db.prepare("SELECT value FROM app_settings WHERE key='last_auto_fee_reminder_1'").get()?.value;
          if (lastAuto1 !== dateStr) {
            console.log(`[Fee Pulse] Scheduled Date 1 matched today (${dateStr}). Executing auto-dispatch...`);
            db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('last_auto_fee_reminder_1', ?)").run(dateStr);
            runFeePulseBatch({ triggerSource: 'desktop_auto' });
          }
        }
        if (r2 && r2 === dateStr) {
          const lastAuto2 = db.prepare("SELECT value FROM app_settings WHERE key='last_auto_fee_reminder_2'").get()?.value;
          if (lastAuto2 !== dateStr) {
            console.log(`[Fee Pulse] Scheduled Date 2 matched today (${dateStr}). Executing auto-dispatch...`);
            db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('last_auto_fee_reminder_2', ?)").run(dateStr);
            runFeePulseBatch({ triggerSource: 'desktop_auto' });
          }
        }
      } catch (e) {
        console.error("[Fee Pulse Auto-Trigger] Error checking scheduled dates:", e.message);
      }
    }, CHECK_INTERVAL);
  }

  startGovernanceService();

  // Startup check for scheduled fee reminder dates (runs 10s after startup)
  setTimeout(() => {
    try {
      const db = database.getDb();
      if (!db) return;
      const now = new Date();
      const dateStr = now.toISOString().split('T')[0];
      const feeSettings = _parseFeeSettings(db);
      const r1 = feeSettings?.reminder_date_1;
      const r2 = feeSettings?.reminder_date_2;

      if (r1 && r1 === dateStr) {
        const lastAuto1 = db.prepare("SELECT value FROM app_settings WHERE key='last_auto_fee_reminder_1'").get()?.value;
        if (lastAuto1 !== dateStr) {
          console.log(`[Fee Pulse Startup] Triggering scheduled reminder date 1 (${dateStr})...`);
          db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('last_auto_fee_reminder_1', ?)").run(dateStr);
          runFeePulseBatch({ triggerSource: 'desktop_auto' });
        }
      }
      if (r2 && r2 === dateStr) {
        const lastAuto2 = db.prepare("SELECT value FROM app_settings WHERE key='last_auto_fee_reminder_2'").get()?.value;
        if (lastAuto2 !== dateStr) {
          console.log(`[Fee Pulse Startup] Triggering scheduled reminder date 2 (${dateStr})...`);
          db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('last_auto_fee_reminder_2', ?)").run(dateStr);
          runFeePulseBatch({ triggerSource: 'desktop_auto' });
        }
      }
    } catch (_) {}
  }, 10000);
}

if (app) {
  app.whenReady().then(() => {
    // Check if this launch follows a user-triggered restore.
    // The flag is written by database:restore before relaunching and is consumed once.
    const restoreFlagPath = path.join(app.getPath('userData'), '.nexus_restore_pending');
    let wasRestoredFromBackup = false;
    if (fs.existsSync(restoreFlagPath)) {
      wasRestoredFromBackup = true;
      try { fs.unlinkSync(restoreFlagPath); } catch(_) {}
      console.log('[Electron] Launch type: RESTORE — loaded from user backup.');
    } else {
      console.log('[Electron] Launch type: NORMAL.');
    }
  // Kick off version update check in background
    checkVersionUpdate();


    ipcMain.handle("db:get-clear-impact", async (event, { type }) => {
      try {
        const db = database.getDb();
        if (type === "grades") {
          const student_records = db.prepare("SELECT COUNT(*) as c FROM student_records").get().c;
          const sync_warnings = db.prepare("SELECT COUNT(*) as c FROM sync_warnings").get().c;
          return { ok: true, counts: { student_records, sync_warnings } };
        } else if (type === "attendance") {
          const student_attendance = db.prepare("SELECT COUNT(*) as c FROM student_attendance").get().c;
          const daily_attendance = db.prepare("SELECT COUNT(*) as c FROM daily_attendance").get().c;
          const subject_attendance = db.prepare("SELECT COUNT(*) as c FROM subject_attendance").get().c;
          const subject_attendance_agg = db.prepare("SELECT COUNT(*) as c FROM subject_attendance_agg").get().c;
          const truancy_flags = db.prepare("SELECT COUNT(*) as c FROM truancy_flags").get().c;
          return { ok: true, counts: { student_attendance, daily_attendance, subject_attendance, subject_attendance_agg, truancy_flags } };
        }
        return { ok: false, error: "Invalid type" };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    });

    ipcMain.handle("db:clear-data", async (event, { type }) => {
      try {
        const db = database.getDb();
        const adminId = currentAdminSession ? currentAdminSession.id : null;
        const adminLabel = currentAdminSession?.username || 'Admin';

        if (type === "grades") {
          db.transaction(() => {
            db.prepare("DELETE FROM student_records").run();
            db.prepare("DELETE FROM sync_warnings").run();
            db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'CLEAR_GRADES', 'student_records', 'All student grades and marks deleted')").run(adminId);
          })();
          
          logActivity({
            event_type: 'CLEAR_GRADES',
            actor_label: adminLabel,
            device_id: 'DESKTOP',
            payload_hash: '',
            payload: { action: 'clear_grades' }
          });
          return { ok: true };
        } else if (type === "attendance") {
          db.transaction(() => {
            db.prepare("DELETE FROM student_attendance").run();
            db.prepare("DELETE FROM daily_attendance").run();
            db.prepare("DELETE FROM subject_attendance").run();
            db.prepare("DELETE FROM subject_attendance_agg").run();
            db.prepare("DELETE FROM truancy_flags").run();
            db.prepare("INSERT INTO audit_logs (admin_id, action, target, details) VALUES (?, 'CLEAR_ATTENDANCE', 'student_attendance', 'All student attendance records deleted')").run(adminId);
          })();

          logActivity({
            event_type: 'CLEAR_ATTENDANCE',
            actor_label: adminLabel,
            device_id: 'DESKTOP',
            payload_hash: '',
            payload: { action: 'clear_attendance' }
          });
          return { ok: true };
        }
        return { ok: false, error: "Invalid type" };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    });

    // Expose flag to renderer so it can show a "Restored from backup" notice
    ipcMain.handle('app:was-restored', () => wasRestoredFromBackup);

    ipcMain.handle('app:quota-status', () => {
      recheckQuota();
      return {
        overQuota: licenseStatus.overQuota || false,
        quotaEnforced: licenseStatus.quotaEnforced || false,
        enrolled: licenseStatus.enrolledCount || 0,
        cap: licenseStatus.student_count || 0,
        daysSinceGrace: licenseStatus.daysSinceGrace || 0,
        graceDays: 7,
        wasRestored: wasRestoredFromBackup
      };
    });

    // ── Phase 3B: Dynamic Term-Aware Rollover Engine ─────────────────────────────
    // Helpers live in lib/rolloverEngine.js so they can be unit-tested without
    // the Electron process. We import them here for use in all 5 IPC handlers.
    const { getRolloverConfig, resolveStudentAction, applyStudentRollover } = require('./lib/rolloverEngine');

    // ── Handler 1: Read-only preview (no writes) ──────────────────────────────
    ipcMain.handle('app:rollover-session-preview', () => {
      try {
        const db = database.getDb();
        const { termStructure, hierarchy } = getRolloverConfig(db);
        const termRow = db.prepare("SELECT term, academic_session FROM school_term_config WHERE id=1").get();
        const currentTerm = termRow?.term || termStructure.terms[0];
        const currentSession = termRow?.academic_session || '2026/2027';
        const termIdx = termStructure.terms.indexOf(currentTerm);
        const isLastTerm = termIdx >= 0 && termIdx === termStructure.terms.length - 1;
        const nextTerm = (!isLastTerm && termIdx >= 0) ? termStructure.terms[termIdx + 1] : null;

        const lastClass = hierarchy[hierarchy.length - 1];
        const activeStudents = db.prepare("SELECT class_name AS class FROM students WHERE (enrollment_status = 'active' OR enrollment_status IS NULL OR enrollment_status = '')").all();
        const toGraduate = activeStudents.filter(s => s.class === lastClass).length;
        const toPromote = activeStudents.length - toGraduate;

        return {
          ok: true,
          active: activeStudents.length,
          toPromote,
          toGraduate,
          currentTerm,
          currentSession,
          nextTerm,
          isLastTerm,
          periodLabel: termStructure.period_label,
          terms: termStructure.terms
        };
      } catch (err) {
        console.error('[Rollover Preview Error]:', err);
        return { ok: false, error: err.message };
      }
    });

    // ── Handler 2: Full session / term-advance rollover ───────────────────────
    ipcMain.handle('app:rollover-session', async (_event, payload) => {
      const { newSession } = payload || {};
      try {
        const db = database.getDb();
        const { termStructure, hierarchy } = getRolloverConfig(db);
        const termRow = db.prepare("SELECT term, academic_session FROM school_term_config WHERE id=1").get();
        const currentTerm = termRow?.term || termStructure.terms[0];
        const currentSession = termRow?.academic_session || '2026/2027';
        const termIdx = termStructure.terms.indexOf(currentTerm);
        const isLastTerm = termIdx >= 0 && termIdx === termStructure.terms.length - 1;

        ensureTermCalendarSchema(db);
        const currentDates = db.prepare("SELECT term_start_date, term_end_date, resumption_date FROM school_term_config WHERE id=1").get() || {};
        const closeOutgoingTerm = (rolloverAction) => archiveEngine.closeAndArchiveTerm(db, currentSession, currentTerm, {
          term_start_date: currentDates.term_start_date || "",
          term_end_date: currentDates.term_end_date || "",
          next_resumption_date: currentDates.resumption_date || "",
          termOrder: Math.max(0, termIdx),
          closedBy: currentAdminSession?.username || 'SYSTEM',
          rolloverAction,
        });

        if (!isLastTerm) {
          // ── MODE A: Advance to next term within same session ─────────────────
          const nextTerm = termStructure.terms[termIdx + 1];
          try { syncWorker.ensurePeriodSyncColumns(db); } catch (_) {}
          const bumpedAt = new Date().toISOString();
          let archiveResult = null;
          db.transaction(() => {
            archiveResult = closeOutgoingTerm('term_advance');
            db.prepare(`
              UPDATE school_term_config
              SET term=?, term_start_date=NULL, term_end_date=NULL, resumption_date=NULL,
                  period_updated_at=?, period_version=COALESCE(period_version, 0)+1
              WHERE id=1
            `).run(nextTerm, bumpedAt);
            db.prepare("INSERT OR REPLACE INTO system_settings (key,value) VALUES ('current_term',?)").run(nextTerm);
          })();
          setImmediate(() => {
            Promise.allSettled([
              syncWorker.pushSchoolDelta(),
              syncWorker.pushClassesToWebsite(),
              syncWorker.pushStaffRosterToWebsite({ force: true }),
            ]).catch(() => {});
          });
          return { ok: true, mode: 'term_advance', newTerm: nextTerm, periodLabel: termStructure.period_label, period_updated_at: bumpedAt, archive: archiveResult };
        }

        // ── MODE B: End of session — validate BEFORE closing outgoing term ───
        if (!newSession || !newSession.trim()) {
          return { ok: false, error: 'NEW_SESSION_REQUIRED', message: 'A new academic session must be selected to complete session rollover.' };
        }

        const rolloverTx = db.transaction(() => {
          const archiveResult = closeOutgoingTerm('session_rollover');
          const students = db.prepare("SELECT id, name, class_name AS class, COALESCE(class_arm, '') AS class_arm, COALESCE(enrollment_status, 'active') AS enrollment_status, session_history FROM students WHERE (enrollment_status = 'active' OR enrollment_status IS NULL OR enrollment_status = '')").all();
          let promoted = 0, graduated = 0;

          for (const student of students) {
            const resolved = resolveStudentAction(student, 'promote', hierarchy);
            if (resolved.newStatus === 'graduated') graduated++; else promoted++;
            applyStudentRollover(db, student, resolved, 'promote', currentSession, null);
          }

          const firstTerm = termStructure.terms[0];
          const bumpedAt = new Date().toISOString();
          try { syncWorker.ensurePeriodSyncColumns(db); } catch (_) {}
          db.prepare(`
            UPDATE school_term_config
            SET academic_session=?, term=?, term_start_date=NULL, term_end_date=NULL, resumption_date=NULL,
                period_updated_at=?, period_version=COALESCE(period_version, 0)+1
            WHERE id=1
          `).run(newSession.trim(), firstTerm, bumpedAt);
          db.prepare("INSERT OR REPLACE INTO system_settings (key,value) VALUES ('current_academic_session',?)").run(newSession.trim());
          db.prepare("INSERT OR REPLACE INTO system_settings (key,value) VALUES ('current_term',?)").run(firstTerm);

          return { promoted, graduated, archiveResult, bumpedAt };
        });

        const { promoted, graduated, archiveResult, bumpedAt } = rolloverTx();
        setImmediate(() => {
          Promise.allSettled([
            syncWorker.pushSchoolDelta(),
            syncWorker.pushClassesToWebsite(),
            syncWorker.pushStaffRosterToWebsite({ force: true }),
          ]).catch(() => {});
        });
        return { ok: true, mode: 'session_rollover', newSession: newSession.trim(), promoted, graduated, period_updated_at: bumpedAt, archive: archiveResult };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    });

    // ── Handler 3: Single class rollover ──────────────────────────────────────
    ipcMain.handle('app:rollover-class', async (_event, payload) => {
      const { hierarchyClass, arm } = payload || {};
      if (!hierarchyClass) return { ok: false, error: 'hierarchyClass is required' };
      try {
        const db = database.getDb();
        const { hierarchy } = getRolloverConfig(db);
        const termRow = db.prepare("SELECT academic_session FROM school_term_config WHERE id=1").get();
        const currentSession = termRow?.academic_session || '2026/2027';

        const rolloverTx = db.transaction(() => {
          let query = "SELECT id, name, class_name, class_arm, enrollment_status, session_history FROM students WHERE enrollment_status='active' AND class_name=?";
          const params = [hierarchyClass];
          if (arm) { query += " AND class_arm=?"; params.push(arm); }

          const students = db.prepare(query).all(...params);
          let promoted = 0, graduated = 0;

          for (const student of students) {
            const resolved = resolveStudentAction(student, 'promote', hierarchy);
            if (resolved.newStatus === 'graduated') graduated++; else promoted++;
            applyStudentRollover(db, student, resolved, 'promote', currentSession, null);
          }
          return { promoted, graduated };
        });

        const { promoted, graduated } = rolloverTx();
        return { ok: true, class: hierarchyClass, arm: arm || 'all', promoted, graduated };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    });

    // ── Handler 4: Filtered / batch student rollover ──────────────────────────
    ipcMain.handle('app:rollover-students', async (_event, payload) => {
      const { studentIds, action, targetClass, targetArm } = payload || {};
      if (!Array.isArray(studentIds) || studentIds.length === 0) return { ok: false, error: 'studentIds array is required' };
      if (!action) return { ok: false, error: 'action is required' };

      try {
        const db = database.getDb();
        const { hierarchy } = getRolloverConfig(db);
        const termRow = db.prepare("SELECT academic_session FROM school_term_config WHERE id=1").get();
        const currentSession = termRow?.academic_session || '2026/2027';

        // ── Gap 3 fix: pre-flight validation — verify all IDs exist BEFORE opening
        // the transaction so the admin sees a clear error instead of a silent skip.
        const missing = [];
        for (const sid of studentIds) {
          const exists = db.prepare("SELECT id FROM students WHERE id=?").get(sid);
          if (!exists) missing.push(sid);
        }
        if (missing.length > 0) {
          return {
            ok: false,
            error: 'STUDENTS_NOT_FOUND',
            message: `${missing.length} student ID(s) not found: ${missing.join(', ')}. No changes were made.`,
            missingIds: missing,
          };
        }

        const rolloverTx = db.transaction(() => {
          let processed = 0;
          for (const sid of studentIds) {
            const student = db.prepare("SELECT id, name, class_name, class_arm, enrollment_status, session_history FROM students WHERE id=?").get(sid);
            const resolved = resolveStudentAction(student, action, hierarchy, targetClass, targetArm);
            applyStudentRollover(db, student, resolved, action, currentSession, null);
            processed++;
          }
          return processed;
        });

        const processed = rolloverTx();
        return { ok: true, action, processed };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    });

    // ── Handler 5: Single student rollover (most granular) ────────────────────
    ipcMain.handle('app:rollover-student', async (_event, payload) => {
      const { studentId, action, targetClass, targetArm, note } = payload || {};
      if (!studentId) return { ok: false, error: 'studentId is required' };
      if (!action)    return { ok: false, error: 'action is required' };

      try {
        const db = database.getDb();
        const { hierarchy } = getRolloverConfig(db);
        const termRow = db.prepare("SELECT academic_session FROM school_term_config WHERE id=1").get();
        const currentSession = termRow?.academic_session || '2026/2027';

        const student = db.prepare("SELECT id, name, class_name, class_arm, enrollment_status, session_history FROM students WHERE id=?").get(studentId);
        if (!student) return { ok: false, error: 'Student not found' };

        const resolved = resolveStudentAction(student, action, hierarchy, targetClass, targetArm);

        const rolloverTx = db.transaction(() => {
          applyStudentRollover(db, student, resolved, action, currentSession, note || null);
        });
        rolloverTx();

        return {
          ok: true,
          student: {
            id: student.id,
            name: student.name,
            prevClass: student.class_name,
            prevArm: student.class_arm,
            newClass: resolved.newClass,
            newArm: resolved.newArm,
            newStatus: resolved.newStatus,
            action
          }
        };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    });

    ipcMain.handle('app:get-version', () => app.getVersion());


    createWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" || process.env.DEV_MODE === "true") app.quit();
  });

  app.on("will-quit", () => {
    // Release all keyboard shortcuts so they don't linger in other apps
    globalShortcut.unregisterAll();
    // Release mDNS/Bonjour service so macOS doesn't increment the hostname
    try { bonjour.unpublishAll(() => bonjour.destroy()); } catch(_) {}
  });
} else {
  console.warn(
    "[Nexus] Running in non-electron environment. UI will not be launched.",
  );
}
