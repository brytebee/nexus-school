const { google } = require('googleapis');
const { database } = require('@nexus/engine');
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const { cloudFetch } = require('./cloud-http.js');

const SCOPES = ['https://www.googleapis.com/auth/drive.file'];
const ALGORITHM = 'aes-256-gcm';
const SQLITE_HEADER_PREFIX = 'SQLite format 3\0';
const CLOUD_VAULT_DAILY_CADENCE_MS = 24 * 60 * 60 * 1000;

let electronApp = null;
try {
    electronApp = require('electron').app;
} catch (_) {}

function getUserDataPath() {
    if (electronApp && typeof electronApp.getPath === 'function') {
        return electronApp.getPath('userData');
    }
    return process.env.APPDATA || process.env.HOME || '.';
}

function getSchoolLicenseToken() {
    try {
        const licensePath = path.join(getUserDataPath(), 'license.nexus');
        if (fs.existsSync(licensePath)) {
            return fs.readFileSync(licensePath, 'utf-8').trim();
        }
    } catch (_) {}
    return null;
}

function decodeTokenSchoolId(token) {
    if (!token) return null;
    try {
        const parts = token.split('.');
        if (parts.length !== 2) return null;
        const payloadJson = Buffer.from(parts[0], 'base64url').toString('utf8');
        const parsed = JSON.parse(payloadJson);
        return parsed.school_id || null;
    } catch (_) {
        return null;
    }
}

function getSyncTokenForVault(db) {
    const fileToken = getSchoolLicenseToken();
    if (fileToken) return fileToken;
    try {
        const row = db?.prepare?.("SELECT value FROM app_settings WHERE key = 'nexus_sync_token'").get();
        if (row?.value) return row.value.trim();
    } catch (_) {}
    return null;
}

function getSchoolIdForVault(db, token) {
    try {
        const row = db?.prepare?.("SELECT value FROM app_settings WHERE key = 'school_cloud_id'").get();
        if (row?.value) return row.value.trim();
    } catch (_) {}
    return decodeTokenSchoolId(token);
}

/**
 * Compresses raw SQLite bytes with gzip and encrypts using AES-256-GCM.
 */
function encryptDatabaseSnapshot(dbBuffer, hexKey) {
    const compressed = zlib.gzipSync(dbBuffer, { level: 6 });
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(ALGORITHM, Buffer.from(hexKey, 'hex'), iv);
    const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `v2:gzip:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypts either a v2 compressed snapshot (`v2:gzip:...`) or legacy hex snapshot
 * (`<iv>:<tag>:<ciphertextHex>`) and verifies the SQLite magic file header.
 */
function decryptDatabaseSnapshot(payloadStr, hexKey) {
    if (!payloadStr || typeof payloadStr !== 'string') {
        throw new Error('Encrypted snapshot payload is empty');
    }
    const cleanKey = String(hexKey || '').trim();
    if (!/^[0-9a-f]{64}$/i.test(cleanKey)) {
        throw new Error('Invalid AES-256 backup key');
    }

    const keyBuf = Buffer.from(cleanKey, 'hex');
    let sqliteBuf;

    if (payloadStr.startsWith('v2:gzip:')) {
        const parts = payloadStr.split(':');
        if (parts.length !== 5) {
            throw new Error('Malformed v2 encrypted snapshot payload');
        }
        const [, , ivHex, tagHex, ctB64] = parts;
        const decipher = crypto.createDecipheriv(ALGORITHM, keyBuf, Buffer.from(ivHex, 'hex'));
        decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
        const compressed = Buffer.concat([
            decipher.update(Buffer.from(ctB64, 'base64')),
            decipher.final(),
        ]);
        sqliteBuf = zlib.gunzipSync(compressed);
    } else {
        const parts = payloadStr.split(':');
        if (parts.length !== 3) {
            throw new Error('Malformed legacy encrypted snapshot payload');
        }
        const [ivHex, tagHex, ctHex] = parts;
        const decipher = crypto.createDecipheriv(ALGORITHM, keyBuf, Buffer.from(ivHex, 'hex'));
        decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
        let decrypted = decipher.update(ctHex, 'hex', 'utf8');
        decrypted += decipher.final('utf8');
        sqliteBuf = Buffer.from(decrypted, 'base64');
    }

    if (sqliteBuf.subarray(0, 16).toString('utf8') !== SQLITE_HEADER_PREFIX) {
        throw new Error('Decrypted snapshot is not a valid SQLite 3 database');
    }
    return sqliteBuf;
}

class PulseExporter {
    constructor() {
        this.oAuth2Client = null;
        this.isSyncing = false;
        this.isVaultBackingUp = false;
        this.cloudVaultTimer = null;
        this.driveTimer = null;
        this.getLicenseTier = () => "Unified Suite";
    }

    /**
     * Initializes the Google OAuth2 client using credentials from DB (available across Unified Suite)
     */
    async init() {
        const db = database.getDb();
        const clientId = db.prepare("SELECT value FROM app_settings WHERE key = 'google_client_id'").get()?.value;
        const clientSecret = db.prepare("SELECT value FROM app_settings WHERE key = 'google_client_secret'").get()?.value;
        const redirectUri = 'http://localhost:3004/google-callback';

        if (clientId && clientSecret) {
            this.oAuth2Client = new google.auth.OAuth2(clientId, clientSecret, redirectUri);
            
            const tokens = db.prepare("SELECT value FROM app_settings WHERE key = 'google_tokens'").get()?.value;
            if (tokens) {
                this.oAuth2Client.setCredentials(JSON.parse(tokens));
            }
        }
    }

    /**
     * Generates or retrieves the unique AES-256 Pulse Security Key
     */
    getOrCreateSecurityKey() {
        const db = database.getDb();
        let key = db.prepare("SELECT value FROM app_settings WHERE key = 'pulse_security_key'").get()?.value;
        
        if (!key) {
            key = crypto.randomBytes(32).toString('hex');
            db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('pulse_security_key', ?)").run(key);
            console.log("[Pulse Exporter] Generated new Pulse Security Key.");
        }
        return key;
    }

    /**
     * Retrieves the Google Refresh Token from local database
     */
    getRefreshToken() {
        const db = database.getDb();
        const tokensStr = db.prepare("SELECT value FROM app_settings WHERE key = 'google_tokens'").get()?.value;
        if (tokensStr) {
            try {
                const tokens = JSON.parse(tokensStr);
                return tokens.refresh_token || null;
            } catch (err) {
                console.error("[Pulse Exporter] Error parsing google_tokens JSON:", err);
                return null;
            }
        }
        return null;
    }

    /**
     * Encrypts data using AES-256-GCM
     */
    encrypt(text, key) {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv(ALGORITHM, Buffer.from(key, 'hex'), iv);
        let encrypted = cipher.update(text, 'utf8', 'hex');
        encrypted += cipher.final('hex');
        const authTag = cipher.getAuthTag().toString('hex');
        return `${iv.toString('hex')}:${authTag}:${encrypted}`;
    }

    /**
     * Aggregates all necessary data for the Pulse Cloud Bridge
     */
    generateCache() {
        const db = database.getDb();
        const termConfig = db.prepare("SELECT * FROM school_term_config WHERE id = 1").get();
        const schoolNameRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_name'").get();
        const schoolName = schoolNameRow?.value || "Nexus School";

        const students = db.prepare(`
            SELECT id, name, class_name, parent_phone 
            FROM students 
            WHERE parent_phone IS NOT NULL AND parent_phone != ''
        `).all();

        const feeSettingsRow = db.prepare("SELECT value FROM app_settings WHERE key = 'fee_settings'").get();
        const feeSettings    = feeSettingsRow ? JSON.parse(feeSettingsRow.value) : {};

        const data = {
            schoolName,
            termConfig,
            feeSettings,
            lastUpdated: new Date().toISOString(),
            parents: {}
        };

        for (const student of students) {
            // Normalize phone for JSON key
            const phone = student.parent_phone.replace(/\D/g, '').slice(-10);
            if (!phone) continue;

            if (!data.parents[phone]) {
                data.parents[phone] = { students: [] };
            }

            // Get results
            const results = db.prepare(`
                SELECT subject, score, term, academic_session 
                FROM student_records 
                WHERE student_id = ?
            `).all(student.id);

            // Get attendance summary
            const attendance = db.prepare(`
                SELECT date, status, term, academic_session 
                FROM daily_attendance 
                WHERE student_id = ?
            `).all(student.id);

            // Get latest fee status from Phase 5 table
            const fees = db.prepare(`
                SELECT total_billed, total_paid, status, next_due_date
                FROM student_fees
                WHERE student_id = ? AND academic_session = ? AND term = ?
            `).get(student.id, termConfig?.academic_session, termConfig?.term) || {
                total_billed: 0,
                total_paid: 0,
                status: 'unpaid',
                next_due_date: ''
            };

            data.parents[phone].students.push({
                id: student.id,
                name: student.name,
                class_name: student.class_name,
                fee_details: {
                    billed: fees.total_billed,
                    paid: fees.total_paid,
                    balance: fees.total_billed - fees.total_paid,
                    status: fees.status,
                    dueDate: fees.next_due_date
                },
                results,
                attendance
            });
        }

        return JSON.stringify(data);
    }

    /**
     * Exports the encrypted cache and full database backup to Google Drive
     */

    /**
     * Ensures the Nexus folder architecture exists in Google Drive
     * Returns a map of folder names to their Drive IDs
     */
    async ensureFolderArchitecture(drive) {
        // Helper to find or create a folder
        const getOrCreateFolder = async (name, parentId = null) => {
            const query = `name = '${name}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false` + 
                          (parentId ? ` and '${parentId}' in parents` : ` and 'root' in parents`);
            
            const response = await drive.files.list({ q: query, fields: 'files(id)' });
            
            if (response.data.files.length > 0) {
                return response.data.files[0].id;
            } else {
                const resource = {
                    name: name,
                    mimeType: 'application/vnd.google-apps.folder'
                };
                if (parentId) resource.parents = [parentId];
                
                const created = await drive.files.create({
                    resource,
                    fields: 'id'
                });
                return created.data.id;
            }
        };

        const db = database.getDb();
        const schoolNameRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_name'").get();
        const schoolName = schoolNameRow?.value || "Nexus School";

        const rootId = await getOrCreateFolder('Nexus School OS');
        const schoolId = await getOrCreateFolder(schoolName, rootId);
        
        const folders = {
            root: rootId,
            school: schoolId,
            backups: await getOrCreateFolder('Backups', schoolId),
            cache: await getOrCreateFolder('Cache', schoolId),
            knowledge: await getOrCreateFolder('Knowledge Base', schoolId),
            exports: await getOrCreateFolder('Exports', schoolId),
            inbox: await getOrCreateFolder('Pulse Inbox Archive', schoolId)
        };
        
        return folders;
    }

    /**
     * Exports the encrypted cache and full database backup to Google Drive
     */
    async syncToDrive() {
        if (!this.oAuth2Client || this.isSyncing) return;
        this.isSyncing = true;

        try {
            // 1. Sync the Pulse Cache (for the WhatsApp Bot)
            const cache = this.generateCache();
            const key = this.getOrCreateSecurityKey();
            const encryptedData = this.encrypt(cache, key);

            const drive = google.drive({ version: 'v3', auth: this.oAuth2Client });

            // Ensure Diamond folder architecture
            const folders = await this.ensureFolderArchitecture(drive);

            const response = await drive.files.list({
                q: `name = 'pulse_cache.enc' and '${folders.cache}' in parents and trashed = false`,
                fields: 'files(id)',
            });

            const media = { mimeType: 'text/plain', body: encryptedData };

            if (response.data.files.length > 0) {
                await drive.files.update({ fileId: response.data.files[0].id, media });
                console.log("[Pulse Exporter] Cache Sync Successful.");
            } else {
                await drive.files.create({
                    resource: { name: 'pulse_cache.enc', mimeType: 'text/plain', parents: [folders.cache] },
                    media,
                    fields: 'id',
                });
                console.log("[Pulse Exporter] Cache Sync Successful (Created).");
            }

            // 2. Perform Full Database Backup (Sovereign Shield Requirement)
            await this.backupDatabaseToDrive(drive, key, folders);

        } catch (err) {
            console.error("[Pulse Exporter] Sync Failed:", err);

            // ── Classify the error so the UI shows an actionable message ─────────
            let errorMessage;
            const status = err.code ?? err.status ?? err.response?.status;
            const reason = err.errors?.[0]?.reason ?? '';

            if (status === 403 || reason === 'forbidden' || reason === 'accessNotConfigured') {
                errorMessage = "Google Drive API is disabled or access was denied. Enable the Drive API in your Google Cloud Console and re-authorise.";
            } else if (status === 401 || err.code === 'invalid_grant') {
                errorMessage = "Google authorisation expired. Re-link your Google account in the Nexus Pulse settings.";
            } else if (!this.oAuth2Client) {
                errorMessage = "Google Drive not configured. Add your Client ID and Secret in the Pulse settings.";
            } else {
                errorMessage = `Sync Failed: ${err.message || 'Unknown Error'}`;
            }

            if (this.onSyncError) this.onSyncError(errorMessage);
        } finally {
            this.isSyncing = false;
        }
    }

    /**
     * Executes the Weekly 3-Pillar Database Backup:
     * 1. Google Drive Weekly Rolling Substitute: Uploads new encrypted snapshot, deletes previous backups.
     * 2. Cloud Vault (nexus-api + Cloudinary): Uploads encrypted snapshot to cloud vault.
     * Guarded by a 7-day timestamp in system_settings.
     */
    async backupDatabaseToDrive(drive, key, folders) {
        const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
        try {
            const { database } = require('@nexus/engine');
            const db = database.getDb();

            // ── 7-Day Weekly Cadence Guard ─────────────────────────────────
            let lastTs = 0;
            try {
                const row = db.prepare("SELECT value FROM system_settings WHERE key = 'last_weekly_backup_ts'").get();
                if (row && row.value) lastTs = parseInt(row.value, 10);
            } catch (_) {}

            const now = Date.now();
            if (lastTs && (now - lastTs) < SEVEN_DAYS_MS) {
                const hoursAgo = Math.round((now - lastTs) / (3600 * 1000));
                console.log(`[Pulse Exporter] Weekly DB backup skipped: last backup was ${hoursAgo}h ago (weekly cadence active)`);
                return;
            }

            const dbPath = db.name;
            if (!fs.existsSync(dbPath)) {
                console.warn('[Pulse Exporter] DB backup skipped: file not found at', dbPath);
                return;
            }

            const dbContent = fs.readFileSync(dbPath);
            const encrypted = this.encrypt(dbContent.toString('base64'), key);
            const fileName = `nexus_backup_${new Date().toISOString().split('T')[0]}.enc`;

            // ── Pillar 1: Google Drive Weekly Rolling Substitution ──────────
            if (drive && folders && folders.backups) {
                try {
                    // Query existing backups in the folder to delete after substitution
                    const existing = await drive.files.list({
                        q: `'${folders.backups}' in parents and trashed = false`,
                        fields: 'files(id, name, createdTime)',
                    });
                    const oldFileIds = (existing.data.files || []).map(f => f.id);

                    // Upload new backup
                    const createdFile = await drive.files.create({
                        resource: { name: fileName, mimeType: 'text/plain', parents: [folders.backups] },
                        media: { body: encrypted },
                        fields: 'id',
                    });
                    console.log(`[Pulse Exporter] Google Drive backup uploaded: ${fileName} (${createdFile.data.id})`);

                    // Substitute: Delete previous backups now that new upload is confirmed
                    for (const oldId of oldFileIds) {
                        try {
                            await drive.files.delete({ fileId: oldId });
                            console.log(`[Pulse Exporter] Substituted: deleted previous Drive backup ${oldId}`);
                        } catch (delErr) {
                            console.warn(`[Pulse Exporter] Could not delete old backup ${oldId}:`, delErr.message);
                        }
                    }
                } catch (driveErr) {
                    console.error("[Pulse Exporter] Google Drive backup error:", driveErr.message);
                }
            }

            // ── Pillar 2: Cloud Vault (nexus-api + Cloudinary) ──────────────
            await this.runCloudVaultBackup({ force: true });

            // ── Record Timestamp ───────────────────────────────────────────
            try {
                db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('last_weekly_backup_ts', ?)").run(String(now));
            } catch (_) {}

            console.log(`[Pulse Exporter] Weekly 3-Pillar Backup cycle completed.`);
        } catch (err) {
            console.error("[Pulse Exporter] DB Backup cycle failed:", err);
        }
    }

    /**
     * Runs an automatic daily Cloud Vault full-DB backup independently of Google Drive.
     * Checkpoints SQLite WAL, compresses with gzip, encrypts with AES-256-GCM, and
     * wraps the AES key via nexus-api /api/sync/backup-snapshot for PC crash recovery.
     */
    async runCloudVaultBackup({ force = false } = {}) {
        if (this.isVaultBackingUp) return { ok: false, reason: 'already_running' };
        this.isVaultBackingUp = true;
        try {
            const db = database.getDb();
            if (!db || !db.name || db.name === ':memory:') {
                return { ok: false, reason: 'no_db_file' };
            }

            if (!force) {
                const cloudEnabled = db.prepare("SELECT value FROM app_settings WHERE key = 'cloud_pulse_enabled'").get()?.value;
                const hasToken = getSyncTokenForVault(db);
                if (cloudEnabled !== 'true' && !hasToken) {
                    return { ok: false, reason: 'cloud_not_connected' };
                }

                const lastVaultRow = db.prepare("SELECT value FROM app_settings WHERE key = 'last_cloud_vault_backup_ts'").get();
                const lastTs = lastVaultRow?.value ? parseInt(lastVaultRow.value, 10) : 0;
                if (lastTs && Date.now() - lastTs < CLOUD_VAULT_DAILY_CADENCE_MS) {
                    return { ok: true, skipped: true, reason: 'cadence_active' };
                }
            }

            try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (_) {}

            if (!fs.existsSync(db.name)) {
                return { ok: false, reason: 'db_file_missing' };
            }

            const key = this.getOrCreateSecurityKey();
            const dbContent = fs.readFileSync(db.name);
            const encryptedPayload = encryptDatabaseSnapshot(dbContent, key);

            return await this.backupDatabaseToCloudVault(encryptedPayload, {
                snapshotKey: key,
                format: 'v2-gzip',
                db,
            });
        } catch (err) {
            console.warn('[Pulse Exporter] Cloud Vault backup error (non-fatal):', err.message);
            return { ok: false, error: err.message };
        } finally {
            this.isVaultBackingUp = false;
        }
    }

    /**
     * Uploads the encrypted database snapshot to the Central Cloud Vault (nexus-api / Cloudinary)
     */
    async backupDatabaseToCloudVault(encryptedData, opts = {}) {
        try {
            const db = opts.db || database.getDb();
            const token = opts.syncToken || getSyncTokenForVault(db);
            if (!token) {
                console.warn('[Pulse Exporter] Cloud Vault backup skipped: no sync/license token found');
                return { ok: false, reason: 'no_token' };
            }
            const schoolId = opts.schoolId || getSchoolIdForVault(db, token);
            if (!schoolId) {
                console.warn('[Pulse Exporter] Cloud Vault backup skipped: invalid school_id');
                return { ok: false, reason: 'no_school_id' };
            }

            const snapshotKey = opts.snapshotKey || this.getOrCreateSecurityKey();
            const API_BASE = (opts.apiBase || process.env.NEXUS_API_URL || 'https://api.nexusos.com.ng').replace(/\/$/, '');
            const res = await cloudFetch(
                `${API_BASE}/api/sync/backup-snapshot`,
                {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'x-nexus-sync-token': token,
                        'Authorization': `Bearer ${token}`,
                    },
                    body: JSON.stringify({
                        school_id: schoolId,
                        encrypted_data: encryptedData,
                        snapshot_key: snapshotKey,
                        format: opts.format || 'legacy',
                        timestamp: Date.now(),
                    }),
                },
                { timeoutMs: 45000, maxAttempts: 2, label: 'CloudVault:Backup', fetchImpl: opts.fetchImpl }
            );

            const data = await res.json().catch(() => ({}));
            if (res.ok && data.ok) {
                try {
                    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('last_cloud_vault_backup_ts', ?)").run(String(Date.now()));
                    if (data.snapshot_url) {
                        db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('last_cloud_vault_snapshot_url', ?)").run(data.snapshot_url);
                    }
                } catch (_) {}
                console.log(`[Pulse Exporter] ✅ Cloud Vault backup uploaded (${opts.format || 'legacy'}): ${data.snapshot_url || 'saved'}`);
                return { ok: true, snapshot_url: data.snapshot_url };
            }
            console.warn(`[Pulse Exporter] Cloud Vault backup response warning:`, data.error || res.statusText);
            return { ok: false, error: data.error || res.statusText };
        } catch (cloudErr) {
            console.warn('[Pulse Exporter] Cloud Vault upload warning (offline or unreachable):', cloudErr.message);
            return { ok: false, error: cloudErr.message };
        }
    }

    /**
     * Checks GET /api/sync/backup-snapshot and, if an encrypted snapshot exists with a
     * wrapped key, downloads, decrypts, verifies SQLite integrity, and swaps the active DB.
     */
    async restoreDatabaseFromCloudVault({ db, cloudId, syncToken, apiBase, fetchImpl } = {}) {
        const activeDb = db || database.getDb();
        const dbPath = activeDb?.name;
        if (!dbPath || dbPath === ':memory:') {
            return { ok: false, restored: false, reason: 'invalid_db_path' };
        }

        const resolvedBase = (apiBase || process.env.NEXUS_API_URL || 'https://api.nexusos.com.ng').replace(/\/$/, '');
        const resolvedToken = syncToken || getSyncTokenForVault(activeDb);
        const resolvedSchoolId = cloudId || getSchoolIdForVault(activeDb, resolvedToken);
        if (!resolvedToken || !resolvedSchoolId) {
            return { ok: false, restored: false, reason: 'missing_credentials' };
        }

        const metaRes = await cloudFetch(
            `${resolvedBase}/api/sync/backup-snapshot?school_id=${encodeURIComponent(resolvedSchoolId)}`,
            {
                method: 'GET',
                headers: {
                    'x-nexus-sync-token': resolvedToken,
                    'Authorization': `Bearer ${resolvedToken}`,
                },
            },
            { timeoutMs: 20000, maxAttempts: 2, label: 'CloudVault:Lookup', fetchImpl }
        );

        if (metaRes.status === 404) {
            return { ok: true, restored: false, reason: 'no_snapshot' };
        }

        const meta = await metaRes.json().catch(() => ({}));
        if (!metaRes.ok || !meta?.ok || !meta?.snapshot_url) {
            return { ok: false, restored: false, reason: meta?.error || `HTTP ${metaRes.status}` };
        }

        let decryptionKey = meta.snapshot_key || null;
        if (!decryptionKey) {
            try {
                decryptionKey = activeDb.prepare("SELECT value FROM app_settings WHERE key = 'pulse_security_key'").get()?.value || null;
            } catch (_) {}
        }
        if (!decryptionKey) {
            return { ok: false, restored: false, reason: 'missing_snapshot_key' };
        }

        const snapRes = await cloudFetch(
            meta.snapshot_url,
            { method: 'GET' },
            { timeoutMs: 45000, maxAttempts: 2, label: 'CloudVault:Download', fetchImpl }
        );
        if (!snapRes.ok) {
            return { ok: false, restored: false, reason: `download_http_${snapRes.status}` };
        }

        const encryptedPayload = await snapRes.text();
        const sqliteBuffer = decryptDatabaseSnapshot(encryptedPayload.trim(), decryptionKey);

        const tmpPath = `${dbPath}.restore-tmp`;
        fs.writeFileSync(tmpPath, sqliteBuffer);

        try {
            if (typeof database.close === 'function') {
                database.close();
            } else {
                try { activeDb.pragma('wal_checkpoint(TRUNCATE)'); } catch (_) {}
                try { activeDb.close(); } catch (_) {}
            }

            for (const suffix of ['-wal', '-shm']) {
                const sidecar = `${dbPath}${suffix}`;
                if (fs.existsSync(sidecar)) {
                    try { fs.unlinkSync(sidecar); } catch (_) {}
                }
            }

            try {
                fs.renameSync(tmpPath, dbPath);
            } catch (_) {
                fs.copyFileSync(tmpPath, dbPath);
                try { fs.unlinkSync(tmpPath); } catch (__) {}
            }
        } catch (swapErr) {
            try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
            try { database.init(dbPath); } catch (_) {}
            throw swapErr;
        }

        const restoredDb = database.init(dbPath);
        try {
            restoredDb.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('pulse_security_key', ?)").run(decryptionKey);
        } catch (_) {}

        console.log(`[Pulse Exporter] ✅ Restored full Cloud Vault snapshot (${sqliteBuffer.length} bytes) into ${dbPath}`);
        return {
            ok: true,
            restored: true,
            db: restoredDb,
            snapshotTimestamp: meta.timestamp || null,
            snapshotUrl: meta.snapshot_url,
            snapshotKey: decryptionKey,
        };
    }

    /**
     * Schedules automatic daily Cloud Vault full-DB backups independent of Google Drive.
     */
    startCloudVaultSchedule(intervalMs = 6 * 60 * 60 * 1000) {
        if (this.cloudVaultTimer) clearInterval(this.cloudVaultTimer);
        setTimeout(() => {
            this.runCloudVaultBackup().catch(() => {});
        }, 45 * 1000);
        this.cloudVaultTimer = setInterval(() => {
            this.runCloudVaultBackup().catch(() => {});
        }, intervalMs);
    }

    /**
     * Start periodic Google Drive sync (e.g., every 30 minutes)
     */
    startPeriodicSync(intervalMs = 30 * 60 * 1000) {
        if (!this.oAuth2Client) return;
        if (this.driveTimer) clearInterval(this.driveTimer);
        this.driveTimer = setInterval(() => this.syncToDrive(), intervalMs);
        this.syncToDrive();
    }
}

const exporterInstance = new PulseExporter();
exporterInstance.encryptDatabaseSnapshot = encryptDatabaseSnapshot;
exporterInstance.decryptDatabaseSnapshot = decryptDatabaseSnapshot;
module.exports = exporterInstance;
