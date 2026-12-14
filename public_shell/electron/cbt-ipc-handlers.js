const { ipcMain } = require('electron');
const { normalizePhone } = require('./phone-utils');
const { isDemoBuild, DEMO_CAPS, checkDemoCap } = require('@nexus/engine').demoConfig;

// ── Local helpers (mirrors server.js equivalents) ──────────────────────────
function generateCbtToken(length = 8) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let token = '';
    for (let i = 0; i < length; i++) {
        token += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return token;
}

function normalizeCbtMarks(raw, fallback = 1) {
    const parsed = typeof raw === 'number' ? raw : parseFloat(String(raw ?? '').trim());
    if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
    return Math.round(Math.min(100, parsed) * 10000) / 10000;
}

function parseTargetClasses(rawClassName, rawTargetClasses) {
    const list = new Set();
    const parse = (val) => {
        if (!val) return;
        if (typeof val === 'string') {
            val = val.trim();
            if (val.startsWith('[') && val.endsWith(']')) {
                try {
                    const parsed = JSON.parse(val);
                    if (Array.isArray(parsed)) { parsed.forEach(p => parse(p)); return; }
                } catch(e) {}
            }
            val.split(',').forEach(item => {
                let cleaned = item.trim();
                if (cleaned.endsWith('(All Arms)')) cleaned = cleaned.replace(/\(All Arms\)/i, '').trim();
                if (cleaned) list.add(cleaned);
            });
        } else if (Array.isArray(val)) {
            val.forEach(p => parse(p));
        }
    };
    parse(rawTargetClasses);
    if (list.size === 0) parse(rawClassName);
    return Array.from(list);
}

function buildTargetClassesFilter(targetClasses, tablePrefix = '') {
    const p = tablePrefix ? `${tablePrefix}.` : '';
    const conditions = [];
    const params = [];
    for (const tc of targetClasses) {
        conditions.push(`
            TRIM(${p}class_name || ' ' || COALESCE(${p}class_arm, '')) = ?
            OR ${p}class_name = ?
            OR (${p}class_arm IS NOT NULL AND ${p}class_arm != '' AND ${p}class_arm = ?)
            OR ${p}class_name LIKE ? || ' %'
            OR TRIM(${p}class_name || ' ' || COALESCE(${p}class_arm, '')) LIKE ? || ' %'
        `);
        params.push(tc, tc, tc, tc, tc);
    }
    return { conditionSql: conditions.join(' OR '), params };
}
// ──────────────────────────────────────────────────────────────────────────

module.exports = function registerCBTHandlers(database) {
    // --------------------------------------------------------
    // QUESTION BANKS
    // --------------------------------------------------------
    ipcMain.handle("cbt:get-banks", () => {
        return database.getDb().prepare(`
            SELECT b.*, (SELECT COUNT(*) FROM cbt_questions q WHERE q.bank_id = b.id) as question_count
            FROM cbt_question_banks b 
            ORDER BY b.created_at DESC
        `).all();
    });

    ipcMain.handle("cbt:create-bank", (event, { name, description, category }) => {
        const db = database.getDb();
        const capErr = checkDemoCap(db, 'cbt_question_banks');
        if (capErr) return { success: false, error: capErr };
        const stmt = db.prepare(
            "INSERT INTO cbt_question_banks (name, subject, class_category, description) VALUES (?, ?, ?, ?)"
        );
        const info = stmt.run(name, category || 'General', category || 'General', description || '');
        return { success: true, id: info.lastInsertRowid };
    });

    // --------------------------------------------------------
    // QUESTIONS
    // --------------------------------------------------------
    ipcMain.handle("cbt:get-questions", (event, bank_id) => {
        const bank = database.getDb().prepare("SELECT is_premium FROM cbt_question_banks WHERE id = ?").get(bank_id);
        const limitClause = (bank && bank.is_premium) ? " LIMIT 5" : "";
        return database.getDb().prepare(`SELECT * FROM cbt_questions WHERE bank_id = ?${limitClause}`).all(bank_id);
    });

    ipcMain.handle("cbt:install-nexpack", (event, { filePath }) => {
        try {
            const fs = require('fs');
            const crypto = require('crypto');
            const db = database.getDb();
            
            // Read Encrypted NexPack
            const fileData = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            if (!fileData.iv || !fileData.data) throw new Error("Invalid NexPack format.");

            // Decrypt
            const SECRET_KEY = crypto.scryptSync('NEXUS_NEXPACK_SECRET_2026', 'nexus_salt', 32);
            const ALGORITHM = 'aes-256-cbc';
            const decipher = crypto.createDecipheriv(ALGORITHM, SECRET_KEY, Buffer.from(fileData.iv, 'hex'));
            let decrypted = decipher.update(fileData.data, 'hex', 'utf8');
            decrypted += decipher.final('utf8');
            const pack = JSON.parse(decrypted);

            if (!pack.pack_id || !pack.questions || pack.questions.length === 0) {
                throw new Error("NexPack is empty or corrupted.");
            }

            // Database Upsert Transaction
            let imported = 0, skipped = 0;
            let bank_id = null;

            db.transaction(() => {
                // Check if pack already exists
                const existingBank = db.prepare("SELECT id FROM cbt_question_banks WHERE pack_id = ?").get(pack.pack_id);
                
                if (existingBank) {
                    bank_id = existingBank.id;
                } else {
                    // Create new bank
                    const info = db.prepare(`
                        INSERT INTO cbt_question_banks (name, subject, class_category, is_premium, pack_id) 
                        VALUES (?, ?, ?, 1, ?)
                    `).run(pack.title, pack.subject, pack.class_category, pack.pack_id);
                    bank_id = info.lastInsertRowid;
                }

                // Insert questions
                const insertQ = db.prepare(`
                    INSERT OR IGNORE INTO cbt_questions 
                    (bank_id, question_text, option_a, option_b, option_c, option_d, correct_option, marks, difficulty, question_hash) 
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `);

                for (const q of pack.questions) {
                    // We use the deterministic hash. To prevent duplicates across same bank:
                    // SQLite doesn't have UNIQUE constraint on question_hash yet, but we can check manually if we prefer,
                    // or just check existence. Let's check existence manually to avoid relying on schema UNIQUE which we didn't add.
                    const exists = db.prepare("SELECT id FROM cbt_questions WHERE bank_id = ? AND question_hash = ?").get(bank_id, q.hash);
                    
                    if (!exists) {
                        insertQ.run(
                            bank_id,
                            q.question_text,
                            q.option_a,
                            q.option_b,
                            q.option_c,
                            q.option_d,
                            q.correct_option,
                            normalizeCbtMarks(q.marks, 1),
                            q.difficulty,
                            q.hash
                        );
                        imported++;
                    } else {
                        skipped++;
                    }
                }
            })();

            return { success: true, imported, skipped, total: pack.questions.length, bank_id };

        } catch (e) {
            console.error("[CBT] NexPack Install Error:", e);
            return { success: false, error: e.message };
        }
    });

    ipcMain.handle("cbt:add-question", (event, { bank_id, question_text, option_a, option_b, option_c, option_d, correct_option, marks }) => {
        const db = database.getDb();
        if (isDemoBuild()) {
            const qCount = db.prepare("SELECT COUNT(*) AS c FROM cbt_questions WHERE bank_id = ?").get(bank_id)?.c || 0;
            if (qCount >= DEMO_CAPS.cbt_questions_per_bank) {
                return { success: false, error: `Demo limit reached: maximum ${DEMO_CAPS.cbt_questions_per_bank} questions per bank.` };
            }
        }
        const stmt = db.prepare(`
            INSERT INTO cbt_questions (bank_id, question_text, option_a, option_b, option_c, option_d, correct_option, marks) 
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const info = stmt.run(bank_id, question_text, option_a, option_b, option_c, option_d, correct_option, normalizeCbtMarks(marks, 1));
        return { success: true, id: info.lastInsertRowid };
    });

    ipcMain.handle("cbt:bulk-import-questions", (event, { bank_id, questions }) => {
        const db = database.getDb();
        const existingQCount = isDemoBuild()
            ? (db.prepare("SELECT COUNT(*) AS c FROM cbt_questions WHERE bank_id = ?").get(bank_id)?.c || 0)
            : 0;
        const maxAllowed = isDemoBuild() ? Math.max(0, DEMO_CAPS.cbt_questions_per_bank - existingQCount) : Infinity;
        const insert = db.prepare(`
            INSERT INTO cbt_questions (bank_id, question_text, option_a, option_b, option_c, option_d, correct_option, marks) 
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        let imported = 0, skipped = 0;
        const tx = db.transaction((qs) => {
            for (const q of qs) {
                if (imported >= maxAllowed) { skipped++; continue; }
                const text = (q.question_text || '').trim();
                if (!text) { skipped++; continue; }  // skip blank stems
                // Coerce: Gemini may return null when answer key not found
                const correctOpt = (q.correct_option || 'A').toString().toUpperCase().trim() || 'A';
                insert.run(
                    bank_id,
                    text,
                    q.option_a || '—',
                    q.option_b || '—',
                    q.option_c || '—',
                    q.option_d || '—',
                    correctOpt,
                    normalizeCbtMarks(q.marks, 1)
                );
                imported++;
            }
        });
        tx(questions);
        return { success: true, count: imported, skipped };
    });

    ipcMain.handle("cbt:bulk-set-bank-marks", (event, { bank_id, marks }) => {
        const normalized = normalizeCbtMarks(marks, 1);
        const info = database.getDb().prepare(
            "UPDATE cbt_questions SET marks = ? WHERE bank_id = ?"
        ).run(normalized, bank_id);
        return { success: true, updated: info.changes, marks: normalized };
    });

    // --------------------------------------------------------
    // EXAMS & DEPLOYMENT
    // --------------------------------------------------------
    ipcMain.handle("cbt:get-exams", () => {
        return database.getDb().prepare("SELECT * FROM cbt_exams ORDER BY created_at DESC").all();
    });

    ipcMain.handle("cbt:deploy-exam", (event, examData) => {
        const db = database.getDb();
        const examCapErr = checkDemoCap(db, 'cbt_exams');
        if (examCapErr) return { success: false, error: examCapErr };
        const {
            title, bank_id, class_name, academic_session, term, question_count, duration_minutes, pass_mark_percentage,
            shuffle_questions, shuffle_options, exam_type, is_promotional, assessment_mapping, security_profile, result_release_policy,
            pc_count,
            target_classes, delivery_mode, calculator_type, enable_proctoring, auto_issue_offer, instructions, subject_quotas
        } = examData;

        const resolvedTargetClasses = Array.isArray(target_classes)
            ? target_classes
            : (class_name ? [class_name] : []);
        const resolvedClassName = class_name || (resolvedTargetClasses.length > 0 ? resolvedTargetClasses.join(', ') : 'All Classes');

        const resolvedCalculatorType = calculator_type || (security_profile?.calculator ? 'basic' : 'none');
        const resolvedEnableProctoring = enable_proctoring !== undefined
            ? (enable_proctoring ? 1 : 0)
            : (security_profile?.proctoring ? 1 : 0);

        const stmt = database.getDb().prepare(`
            INSERT INTO cbt_exams (
                title, bank_id, class_name, academic_session, term, question_count, duration_minutes, 
                status, pass_mark_percentage, shuffle_questions, shuffle_options, exam_type, is_promotional,
                assessment_mapping, security_profile, result_release_policy, pc_count,
                target_classes, delivery_mode, calculator_type, enable_proctoring, auto_issue_offer, instructions, subject_quotas
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        
        const info = stmt.run(
            title, bank_id, resolvedClassName, academic_session, term, question_count, duration_minutes,
            pass_mark_percentage || 50, shuffle_questions ? 1 : 0, shuffle_options ? 1 : 0, 
            exam_type, is_promotional ? 1 : 0, assessment_mapping, JSON.stringify(security_profile || {}), result_release_policy || 'immediate',
            pc_count ? Number(pc_count) : 30,
            JSON.stringify(resolvedTargetClasses),
            delivery_mode || 'on_premises',
            resolvedCalculatorType,
            resolvedEnableProctoring,
            auto_issue_offer ? 1 : 0,
            instructions || '',
            JSON.stringify(subject_quotas || [])
        );
        return { success: true, id: info.lastInsertRowid };
    });

    // --------------------------------------------------------
    // BATCHES
    // --------------------------------------------------------
    ipcMain.handle("cbt:get-batches", (event, exam_id) => {
        return database.getDb().prepare(`
            SELECT b.*, (SELECT COUNT(*) FROM cbt_tokens t WHERE t.batch_id = b.id) AS candidate_count
            FROM cbt_batches b
            WHERE b.exam_id = ?
            ORDER BY b.id ASC
        `).all(exam_id);
    });

    ipcMain.handle("cbt:create-batch", (event, { exam_id, name, exam_date, start_time, end_time }) => {
        const stmt = database.getDb().prepare("INSERT INTO cbt_batches (exam_id, name, exam_date, start_time, end_time, status) VALUES (?, ?, ?, ?, ?, 'pending')");
        const info = stmt.run(exam_id, name, exam_date, start_time, end_time);
        return { success: true, id: info.lastInsertRowid };
    });

    ipcMain.handle("cbt:update-batch-status", (event, { batch_id, status }) => {
        database.getDb().prepare("UPDATE cbt_batches SET status = ? WHERE id = ?").run(status, batch_id);
        return { success: true };
    });

    ipcMain.handle("cbt:activate-all-batches", (event, exam_id) => {
        const result = database.getDb().prepare("UPDATE cbt_batches SET status = 'active' WHERE exam_id = ?").run(exam_id);
        return { success: true, count: result.changes };
    });

    ipcMain.handle("cbt:auto-schedule-batches", (event, { exam_id, exam_date, start_time, duration_minutes, inter_batch_buffer_minutes, pc_count: overridePcCount, max_batches_per_day }) => {
        const db = database.getDb();
        const exam = db.prepare('SELECT * FROM cbt_exams WHERE id = ?').get(exam_id);
        if (!exam) throw new Error('Exam not found');

        const pcCount = Number(overridePcCount) || Number(exam.pc_count) || 30;
        const durationMins = Number(duration_minutes) || Number(exam.duration_minutes) || 60;
        const bufferMins = Number(inter_batch_buffer_minutes) || 15;
        const maxBatchesPerDay = Number(max_batches_per_day) > 0 ? Number(max_batches_per_day) : 0;

        function addDaysSkippingWeekends(baseDateStr, daysToAdd) {
            if (!daysToAdd) return baseDateStr;
            const parts = baseDateStr.split('-').map(Number);
            const d = new Date(parts[0], parts[1] - 1, parts[2]);
            let added = 0;
            while (added < daysToAdd) {
                d.setDate(d.getDate() + 1);
                const day = d.getDay();
                if (day !== 0 && day !== 6) {
                    added++;
                }
            }
            const y = d.getFullYear();
            const m = String(d.getMonth() + 1).padStart(2, '0');
            const dayOfMonth = String(d.getDate()).padStart(2, '0');
            return `${y}-${m}-${dayOfMonth}`;
        }

        // Fetch tokens for this exam
        let tokens = db.prepare(`
            SELECT t.id AS token_id, t.student_id, t.external_candidate_id, t.question_seed,
                   COALESCE(s.name, ec.name) AS name,
                   COALESCE(s.class_name, ec.target_class, 'Default') AS class_name,
                   COALESCE(s.class_arm, '') AS class_arm
            FROM cbt_tokens t
            LEFT JOIN students s ON s.id = t.student_id
            LEFT JOIN cbt_external_candidates ec ON ec.id = t.external_candidate_id
            WHERE t.exam_id = ?
            ORDER BY COALESCE(s.class_arm, ''), COALESCE(s.name, ec.name)
        `).all(exam_id);

        if (tokens.length === 0) {
            // ── Auto-generate tokens from enrolled students if none exist yet ──
            const targetClasses = parseTargetClasses(exam.class_name, exam.target_classes);
            let autoGenCount = 0;
            if (targetClasses.length > 0) {
                const { conditionSql, params: filterParams } = buildTargetClassesFilter(targetClasses, 's');
                const eligible = conditionSql
                    ? db.prepare(`SELECT id FROM students s WHERE (${conditionSql}) AND (s.enrollment_status = 'active' OR s.enrollment_status IS NULL OR s.enrollment_status = '')`).all(...filterParams)
                    : [];
                if (eligible.length > 0) {
                    const insertToken = db.prepare(`INSERT OR IGNORE INTO cbt_tokens (exam_id, student_id, token, status) VALUES (?, ?, ?, 'unused')`);
                    db.transaction(() => {
                        for (const stu of eligible) {
                            let tok;
                            let attempts = 0;
                            do {
                                tok = generateCbtToken(8);
                                attempts++;
                            } while (attempts < 20 && db.prepare('SELECT 1 FROM cbt_tokens WHERE token = ?').get(tok));
                            insertToken.run(exam_id, stu.id, tok);
                            autoGenCount++;
                        }
                    })();
                }
            }
            if (autoGenCount === 0) {
                return { success: true, batches_created: 0, total_candidates: 0, message: 'No tokens found. Generate tokens first.' };
            }
            // Re-fetch now that tokens have been auto-generated
            tokens = db.prepare(`
                SELECT t.id AS token_id, t.student_id, t.external_candidate_id, t.question_seed,
                       COALESCE(s.name, ec.name) AS name,
                       COALESCE(s.class_name, ec.target_class, 'Default') AS class_name,
                       COALESCE(s.class_arm, '') AS class_arm
                FROM cbt_tokens t
                LEFT JOIN students s ON s.id = t.student_id
                LEFT JOIN cbt_external_candidates ec ON ec.id = t.external_candidate_id
                WHERE t.exam_id = ?
                ORDER BY COALESCE(s.class_arm, ''), COALESCE(s.name, ec.name)
            `).all(exam_id);
        }

        // Round-robin interleave by class_arm or class_name to prevent collusion
        const byArm = {};
        for (const t of tokens) {
            const arm = (t.class_arm || t.class_name || 'DEFAULT').trim();
            if (!byArm[arm]) byArm[arm] = [];
            byArm[arm].push(t);
        }
        const arms = Object.keys(byArm).sort();
        const interleaved = [];
        const maxLen = Math.max(...arms.map(a => byArm[a].length));
        for (let i = 0; i < maxLen; i++) {
            for (const arm of arms) {
                if (byArm[arm][i]) interleaved.push(byArm[arm][i]);
            }
        }

        const batchCount = Math.ceil(interleaved.length / pcCount);
        const [startH, startM] = (start_time || '08:00').split(':').map(Number);
        const startMinutes = (isNaN(startH) ? 8 : startH) * 60 + (isNaN(startM) ? 0 : startM);

        const createdBatches = [];

        db.transaction(() => {
            // CRITICAL: Unassign batch_id from all tokens FIRST so SQLite's ON DELETE CASCADE does not destroy candidate tokens when old batches are deleted!
            db.prepare("UPDATE cbt_tokens SET batch_id = NULL, seat_number = NULL, station_id = NULL WHERE exam_id = ?").run(exam_id);

            // Now safely remove previous auto-generated batches
            const oldBatches = db.prepare("SELECT id FROM cbt_batches WHERE exam_id = ? AND name LIKE 'Batch %'").all(exam_id);
            for (const ob of oldBatches) {
                db.prepare("DELETE FROM cbt_batches WHERE id = ?").run(ob.id);
            }

            for (let b = 0; b < batchCount; b++) {
                const slice = interleaved.slice(b * pcCount, (b + 1) * pcCount);

                // Multi-day rolling: calculate day offset and intra-day batch index
                const dayOffset = maxBatchesPerDay > 0 ? Math.floor(b / maxBatchesPerDay) : 0;
                const batchIndexInDay = maxBatchesPerDay > 0 ? (b % maxBatchesPerDay) : b;
                const baseDate = exam_date || exam.exam_date;
                const currentBatchDate = dayOffset > 0 ? addDaysSkippingWeekends(baseDate, dayOffset) : baseDate;

                // Stagger times: each batch starts after previous ends + buffer (resets to startMinutes each day)
                const batchStartMins = startMinutes + batchIndexInDay * (durationMins + bufferMins);
                const batchEndMins = batchStartMins + durationMins;

                const toTime = (mins) => {
                    const h = Math.floor(mins / 60) % 24;
                    const m = mins % 60;
                    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
                };

                const batchName = `Batch ${b + 1}`;
                const batchResult = db.prepare(`
                    INSERT INTO cbt_batches (exam_id, name, exam_date, start_time, end_time, status)
                    VALUES (?, ?, ?, ?, ?, 'pending')
                `).run(exam_id, batchName, currentBatchDate, toTime(batchStartMins), toTime(batchEndMins));

                const batchId = batchResult.lastInsertRowid;
                createdBatches.push({ id: batchId, name: batchName, exam_date: currentBatchDate, start_time: toTime(batchStartMins), end_time: toTime(batchEndMins), candidate_count: slice.length });

                for (let s = 0; s < slice.length; s++) {
                    const seatNumber = s + 1;
                    const stationId = `S${seatNumber}`;
                    const candidate = slice[s];

                    const useAlternateSeed = seatNumber % 2 === 0;
                    const finalSeed = useAlternateSeed
                        ? String(candidate.question_seed || candidate.token_id) + '_B'
                        : (candidate.question_seed || String(candidate.token_id));

                    db.prepare(`
                        UPDATE cbt_tokens
                        SET batch_id = ?, seat_number = ?, station_id = ?, question_seed = ?
                        WHERE id = ?
                    `).run(batchId, seatNumber, stationId, finalSeed, candidate.token_id);
                }
            }

            // Sync parent exam window to span all generated batches
            if (createdBatches.length > 0) {
                const firstBatch = createdBatches[0];
                const lastBatch = createdBatches[createdBatches.length - 1];
                db.prepare(`UPDATE cbt_exams SET exam_date = ?, start_time = ?, end_time = ? WHERE id = ?`)
                  .run(firstBatch.exam_date, firstBatch.start_time, lastBatch.end_time, exam_id);
            }
        })();

        return {
            success: true,
            batches_created: createdBatches.length,
            pc_count: pcCount,
            total_candidates: interleaved.length,
            batches: createdBatches
        };
    });

    // --------------------------------------------------------
    // EXTERNAL CANDIDATES & TOKENS
    // --------------------------------------------------------
    ipcMain.handle("cbt:import-external-candidates", (event, candidates) => {
        const db = database.getDb();
        if (isDemoBuild()) {
            const currentExt = db.prepare("SELECT COUNT(*) AS c FROM cbt_external_candidates").get()?.c || 0;
            if (currentExt + candidates.length > DEMO_CAPS.cbt_external_candidates) {
                return {
                    success: false,
                    error: `Demo limit reached: maximum ${DEMO_CAPS.cbt_external_candidates} external candidates allowed in Marketer Demo build.`,
                };
            }
        }
        const insert = db.prepare(`
            INSERT INTO cbt_external_candidates (name, guardian_phone, dob_year, dob_month, dob_day, exam_year, exam_month, exam_day, target_class, subjects)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        let insertedIds = [];
        const tx = db.transaction((cands) => {
            for (const c of cands) {
                const info = insert.run(c.name, c.guardian_phone, c.dob_year, c.dob_month, c.dob_day, c.exam_year, c.exam_month, c.exam_day, c.target_class, c.subjects);
                insertedIds.push(info.lastInsertRowid);
            }
        });
        tx(candidates);
        return { success: true, count: candidates.length, ids: insertedIds };
    });

    ipcMain.handle("cbt:generate-tokens", (event, { exam_id, batch_id, is_external, target_ids }) => {
        const db = database.getDb();
        const insertInternal = db.prepare("INSERT OR IGNORE INTO cbt_tokens (exam_id, student_id, batch_id, token, question_seed, status) VALUES (?, ?, ?, ?, ?, 'unused')");
        const insertExternal = db.prepare("INSERT OR IGNORE INTO cbt_tokens (exam_id, external_candidate_id, batch_id, token, question_seed, status) VALUES (?, ?, ?, ?, ?, 'unused')");
        
        let count = 0;
        const tx = db.transaction((ids) => {
            for (const id of ids) {
                const token = Math.random().toString(36).substring(2, 8).toUpperCase(); // 6-char access token
                const seed  = Math.random().toString(36).substring(2, 6).toUpperCase() +
                              Math.random().toString(36).substring(2, 6).toUpperCase(); // 8-char question seed
                if (is_external) {
                    const res = insertExternal.run(exam_id, id, batch_id, token, seed);
                    if (res.changes > 0) count++;
                } else {
                    const res = insertInternal.run(exam_id, id, batch_id, token, seed);
                    if (res.changes > 0) count++;
                }
            }
        });
        tx(target_ids);
        return { success: true, generated: count };
    });

    ipcMain.handle("cbt:get-tokens", (event, exam_id) => {
        const db = database.getDb();
        const exam = db.prepare("SELECT bank_id, question_count FROM cbt_exams WHERE id = ?").get(exam_id);
        const rows = db.prepare(`
            SELECT t.*, 
                   COALESCE(s.name, e.name) as candidate_name,
                   COALESCE(s.class_name, e.target_class) as class_name,
                   s.id as student_id,
                   s.class_arm,
                   s.admission_no,
                   s.parent_name,
                   COALESCE(s.parent_phone, s.parent_phone_2) as parent_phone,
                   b.name as batch_name,
                   b.exam_date as batch_date,
                   b.start_time as batch_start_time,
                   b.end_time as batch_end_time
            FROM cbt_tokens t
            LEFT JOIN students s ON t.student_id = s.id
            LEFT JOIN cbt_external_candidates e ON t.external_candidate_id = e.id
            LEFT JOIN cbt_batches b ON t.batch_id = b.id
            WHERE t.exam_id = ?
            ORDER BY CASE WHEN b.id IS NULL THEN 1 ELSE 0 END, b.id ASC, t.seat_number ASC, COALESCE(s.name, e.name) ASC
        `).all(exam_id);

        let defaultMax = Number(exam?.question_count) || 0;
        if (exam?.bank_id) {
            try {
                const avgRow = db.prepare("SELECT AVG(COALESCE(marks, 1)) AS avg_m FROM cbt_questions WHERE bank_id = ?").get(exam.bank_id);
                if (avgRow && avgRow.avg_m > 0) {
                    defaultMax = Math.round((Number(exam.question_count) || 0) * Number(avgRow.avg_m) * 100) / 100;
                }
            } catch (_) {}
        }

        const qMarksStmt = db.prepare("SELECT id, marks FROM cbt_questions WHERE id = ?");
        return rows.map((r) => {
            let maxScore = defaultMax;
            if (r.question_ids_json) {
                try {
                    const qIds = JSON.parse(r.question_ids_json);
                    if (Array.isArray(qIds) && qIds.length > 0) {
                        const sum = qIds.reduce((acc, qid) => {
                            const qr = qMarksStmt.get(Number(qid));
                            return acc + normalizeCbtMarks(qr?.marks, 1);
                        }, 0);
                        maxScore = Math.round(sum * 100) / 100;
                    }
                } catch (_) {}
            }
            const percentage = (r.score !== null && r.score !== undefined && maxScore > 0)
                ? Math.round((Number(r.score) / maxScore) * 100)
                : null;
            return { ...r, max_score: maxScore, percentage };
        });
    });

    // --------------------------------------------------------
    // MONETIZATION (Tokens)
    // --------------------------------------------------------
    ipcMain.handle("cbt:add-expansion-key", (event, { key }) => {
        if (!key.startsWith("NXT-500-")) {
            return { success: false, error: "Invalid expansion key format." };
        }
        const db = database.getDb();
        try {
            const stmt = db.prepare("INSERT INTO used_expansion_keys (key_hash, tokens_added) VALUES (?, ?)");
            stmt.run(key, 500);
            return { success: true, added: 500 };
        } catch (e) {
            if (e.message.includes('UNIQUE constraint failed')) {
                return { success: false, error: "This expansion key has already been used." };
            }
            throw e;
        }
    });

    ipcMain.handle("cbt:get-external-balance", async () => {
        const db = database.getDb();
        const keysSum = db.prepare("SELECT SUM(tokens_added) as total FROM used_expansion_keys").get().total || 0;
        const usedTokens = db.prepare("SELECT COUNT(id) as count FROM cbt_tokens WHERE external_candidate_id IS NOT NULL").get().count || 0;
        const totalAllowance = 500 + keysSum;
        const remaining = totalAllowance - usedTokens;
        return { allowance: totalAllowance, used: usedTokens, remaining: remaining };
    });

    // --------------------------------------------------------
    // SYSTEM SETTINGS (Academic Pipeline)
    // --------------------------------------------------------
    ipcMain.handle("cbt:get-system-settings", () => {
        const db = database.getDb();
        const rows = db.prepare("SELECT key, value FROM system_settings").all();
        const settings = {};
        for (const row of rows) {
            try { settings[row.key] = JSON.parse(row.value); } 
            catch(e) { settings[row.key] = row.value; }
        }
        return settings;
    });

    ipcMain.handle("cbt:save-system-setting", (event, { key, value }) => {
        // ── Gap 2 fix: validate term_structure before saving ────────────────────
        // An empty or malformed term_structure would silently break Mode A/B
        // detection in the rollover engine. Reject it at the API boundary.
        if (key === 'term_structure') {
            const { validateTermStructure } = require('./lib/rolloverEngine');
            let parsed;
            try {
                parsed = typeof value === 'string' ? JSON.parse(value) : value;
            } catch (_) {
                return { success: false, error: 'term_structure is not valid JSON.' };
            }
            const check = validateTermStructure(parsed);
            if (!check.valid) {
                return { success: false, error: check.reason };
            }
        }

        const db = database.getDb();
        const valStr = typeof value === 'object' ? JSON.stringify(value) : String(value);
        db.prepare("INSERT INTO system_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, valStr);
        
        // Also keep school_term_config in sync to prevent divergence in Pulse Bot/billing
        if (key === 'current_academic_session' || key === 'current_term') {
            try {
                const col = key === 'current_academic_session' ? 'academic_session' : 'term';
                const exists = db.prepare("SELECT COUNT(*) as c FROM school_term_config WHERE id = 1").get()?.c || 0;
                if (exists === 0) {
                    db.prepare("INSERT OR IGNORE INTO school_term_config (id, academic_session, term) VALUES (1, '2026/2027', 'First Term')").run();
                }
                db.prepare(`UPDATE school_term_config SET ${col} = ? WHERE id = 1`).run(String(value));
            } catch (err) {
                console.error("[CBT settings sync] Failed to sync with school_term_config:", err.message);
            }
        }
        
        return { success: true };
    });


    ipcMain.handle("cbt:finalize-promotional-exam", (event, { exam_id, overrides }) => {
        const db = database.getDb();
        
        // Fetch Settings
        let hierarchyStr = db.prepare("SELECT value FROM system_settings WHERE key = 'class_hierarchy'").get()?.value || '[]';
        let currentSession = db.prepare("SELECT value FROM system_settings WHERE key = 'current_academic_session'").get()?.value || 'Unknown';
        let hierarchy = [];
        try { hierarchy = JSON.parse(hierarchyStr); } catch(e) {}

        const getStudent = db.prepare("SELECT id, class_name, class_arm, session_history FROM students WHERE id = ?");
        const updateStudent = db.prepare("UPDATE students SET class_name = ?, class_arm = ?, session_history = ? WHERE id = ?");
        const updateToken = db.prepare("UPDATE cbt_tokens SET status = 'completed' WHERE id = ?");

        const tx = db.transaction((ops) => {
            for (const op of ops) {
                if (!op.student_id || op.student_id === 'null') {
                    // External candidate or null, just mark token completed
                    if (op.token_id) updateToken.run(op.token_id);
                    continue;
                }

                const student = getStudent.get(op.student_id);
                if (!student) continue;

                let history = [];
                try { history = JSON.parse(student.session_history || '[]'); } catch(e) {}

                // Archive the session (store full class name with arm for records)
                const fullClassDisplay = student.class_name + (student.class_arm || '');
                history.push({
                    session: currentSession,
                    class: fullClassDisplay,
                    action: op.action === 'promote' ? 'Promoted' : 'Held Back',
                    exam_id: exam_id
                });

                let newClass = student.class_name;
                let newArm = student.class_arm;
                if (op.action === 'promote') {
                    // Strip spaces for match robustness (matches "SS 1" with "SS1")
                    const cleanHierarchy = hierarchy.map(h => h.replace(/\s+/g, ''));
                    const cleanClassName = student.class_name.replace(/\s+/g, '');
                    const currentIndex = cleanHierarchy.indexOf(cleanClassName);
                    if (currentIndex !== -1 && currentIndex + 1 < hierarchy.length) {
                        newClass = hierarchy[currentIndex + 1];
                    } else if (currentIndex + 1 >= hierarchy.length) {
                        newClass = "Graduated";
                        newArm = ""; // Clear arm for graduated students
                    }
                }

                updateStudent.run(newClass, newArm, JSON.stringify(history), student.id);
                if (op.token_id) updateToken.run(op.token_id);
            }
            
            // Mark Exam as completed
            db.prepare("UPDATE cbt_exams SET status = 'completed' WHERE id = ?").run(exam_id);
        });

        tx(overrides);
        return { success: true };
    });

    ipcMain.handle("cbt:get-students-for-class", (event, { class_name, class_arm }) => {
        const db = database.getDb();
        const normClassName = (class_name || '').replace(/\s+/g, '');
        if (class_arm && class_arm !== 'all') {
            return db.prepare("SELECT id, name, class_name, class_arm FROM students WHERE replace(class_name, ' ', '') = ? AND class_arm = ? AND (enrollment_status = 'active' OR enrollment_status IS NULL OR enrollment_status = '')").all(normClassName, class_arm);
        } else {
            return db.prepare("SELECT id, name, class_name, class_arm FROM students WHERE replace(class_name, ' ', '') = ? AND (enrollment_status = 'active' OR enrollment_status IS NULL OR enrollment_status = '')").all(normClassName);
        }
    });

    // ────────────────────────────────────────────────────────
    // DELETE & UPDATE HANDLERS (SUDO / ADMIN SECURED)
    // ────────────────────────────────────────────────────────
    ipcMain.handle("cbt:delete-bank", (event, { bank_id }) => {
        const db = database.getDb();
        const exam = db.prepare("SELECT id FROM cbt_exams WHERE bank_id = ?").get(bank_id);
        if (exam) {
            throw new Error("Cannot delete this bank because it is currently linked to one or more deployed exams. Please delete the exams first.");
        }
        db.prepare("DELETE FROM cbt_question_banks WHERE id = ?").run(bank_id);
        return { success: true };
    });

    ipcMain.handle("cbt:delete-question", (event, { question_id }) => {
        database.getDb().prepare("DELETE FROM cbt_questions WHERE id = ?").run(question_id);
        return { success: true };
    });

    ipcMain.handle("cbt:delete-exam", (event, { exam_id }) => {
        const db = database.getDb();
        db.transaction(() => {
            db.prepare("DELETE FROM cbt_answers WHERE token_id IN (SELECT id FROM cbt_tokens WHERE exam_id = ?)").run(exam_id);
            db.prepare("DELETE FROM cbt_tokens WHERE exam_id = ?").run(exam_id);
            db.prepare("DELETE FROM cbt_batches WHERE exam_id = ?").run(exam_id);
            db.prepare("DELETE FROM cbt_exams WHERE id = ?").run(exam_id);
        })();
        return { success: true };
    });

    ipcMain.handle("cbt:update-exam", (event, examData) => {
        const {
            id, title, class_name, target_classes, question_count, duration_minutes,
            pass_mark_percentage, exam_date, start_time, end_time,
            shuffle_questions, shuffle_options, allow_mobile_clients,
            result_release_policy, pc_count, negative_marks, instructions, calculator_type,
            security_profile, late_entry_cutoff_minutes
        } = examData;
        const db = database.getDb();
        const exam = db.prepare("SELECT * FROM cbt_exams WHERE id = ?").get(id);
        if (!exam) throw new Error("Exam not found");

        const targetClassesJson = target_classes !== undefined
            ? (Array.isArray(target_classes) ? JSON.stringify(target_classes) : String(target_classes))
            : exam.target_classes;

        let secProfile = {};
        try {
            secProfile = typeof exam.security_profile === 'string'
                ? JSON.parse(exam.security_profile)
                : (exam.security_profile || {});
        } catch (_) {}

        if (security_profile !== undefined) {
            try {
                const incoming = typeof security_profile === 'string' ? JSON.parse(security_profile) : security_profile;
                secProfile = { ...secProfile, ...incoming };
            } catch (_) {}
        }
        if (late_entry_cutoff_minutes !== undefined) {
            if (late_entry_cutoff_minutes === '' || late_entry_cutoff_minutes === null) {
                delete secProfile.late_entry_cutoff_minutes;
            } else {
                secProfile.late_entry_cutoff_minutes = Number(late_entry_cutoff_minutes) || 0;
            }
        }

        db.prepare(`
            UPDATE cbt_exams
            SET title = ?, class_name = ?, target_classes = ?,
                question_count = ?, duration_minutes = ?, pass_mark_percentage = ?,
                exam_date = ?, start_time = ?, end_time = ?,
                shuffle_questions = ?, shuffle_options = ?, allow_mobile_clients = ?,
                result_release_policy = ?, pc_count = ?, negative_marks = ?, instructions = ?,
                calculator_type = ?, security_profile = ?
            WHERE id = ?
        `).run(
            title || exam.title,
            class_name || exam.class_name,
            targetClassesJson,
            Number(question_count) || exam.question_count,
            Number(duration_minutes) || exam.duration_minutes,
            Number(pass_mark_percentage) || exam.pass_mark_percentage,
            exam_date || null,
            start_time || null,
            end_time || null,
            shuffle_questions !== undefined ? (shuffle_questions ? 1 : 0) : exam.shuffle_questions,
            shuffle_options !== undefined ? (shuffle_options ? 1 : 0) : exam.shuffle_options,
            allow_mobile_clients !== undefined ? (allow_mobile_clients ? 1 : 0) : exam.allow_mobile_clients,
            result_release_policy || exam.result_release_policy,
            Number(pc_count) || exam.pc_count,
            Number(negative_marks) || exam.negative_marks,
            instructions !== undefined ? String(instructions) : exam.instructions,
            calculator_type !== undefined ? calculator_type : (exam.calculator_type || 'none'),
            JSON.stringify(secProfile),
            id
        );
        return { success: true };
    });

    ipcMain.handle("cbt:update-bank", (event, { bank_id, name, category, description }) => {
        database.getDb().prepare(
            "UPDATE cbt_question_banks SET name = ?, subject = ?, class_category = ?, description = ? WHERE id = ?"
        ).run(name, category || 'General', category || 'General', description || '', bank_id);
        return { success: true };
    });

    ipcMain.handle("cbt:update-question", (event, { id, question_text, option_a, option_b, option_c, option_d, correct_option, marks }) => {
        database.getDb().prepare(`
            UPDATE cbt_questions 
            SET question_text = ?, option_a = ?, option_b = ?, option_c = ?, option_d = ?, correct_option = ?, marks = ?
            WHERE id = ?
        `).run(question_text, option_a, option_b, option_c, option_d, correct_option, normalizeCbtMarks(marks, 1), id);
        return { success: true };
    });

    ipcMain.handle("cbt:dispatch-pulse-notifications", async (event, { exam_id, notify_parents, notify_teachers }) => {
        if (isDemoBuild()) {
            return { success: false, error: "WhatsApp Pulse broadcast is disabled in Marketer Demo builds." };
        }
        const db = database.getDb();
        
        // 1. Fetch Exam details
        const exam = db.prepare("SELECT * FROM cbt_exams WHERE id = ?").get(exam_id);
        if (!exam) {
            throw new Error("Exam not found");
        }

        // Fetch dynamic school name
        const schoolRow = db.prepare("SELECT value FROM app_settings WHERE key = 'school_name'").get();
        const schoolName = schoolRow ? schoolRow.value : "Nexus School";

        let queuedParents = 0;
        let queuedTeachers = 0;

        // Helper to format timestamps to readable h:mm A (AM/PM)
        const formatTime = (timeStr) => {
            if (!timeStr) return '';
            
            // Check if it's in HH:MM format (e.g. "07:00" or "14:30")
            const match = timeStr.match(/^(\d{1,2}):(\d{2})$/);
            if (match) {
                let hour = parseInt(match[1], 10);
                const minute = match[2];
                const ampm = hour >= 12 ? 'PM' : 'AM';
                hour = hour % 12;
                hour = hour ? hour : 12; // hour '0' is '12'
                return `${hour}:${minute} ${ampm}`;
            }

            // Fallback check for "HH:MM:SS" style
            const parts = timeStr.split(':');
            if (parts.length >= 2) {
                let hour = parseInt(parts[0], 10);
                const minute = parts[1];
                if (!isNaN(hour) && minute.length === 2) {
                    const ampm = hour >= 12 ? 'PM' : 'AM';
                    hour = hour % 12;
                    hour = hour ? hour : 12;
                    return `${hour}:${minute} ${ampm}`;
                }
            }

            if (isNaN(Date.parse(timeStr))) return timeStr;
            
            const date = new Date(timeStr);
            let hour = date.getHours();
            const minute = date.getMinutes().toString().padStart(2, '0');
            const ampm = hour >= 12 ? 'PM' : 'AM';
            hour = hour % 12;
            hour = hour ? hour : 12;
            return `${hour}:${minute} ${ampm}`;
        };

        // 2. Parents notification
        if (notify_parents) {
            if (exam.exam_type === 'external') {
                // External candidates - fetch token + batch info
                const tokens = db.prepare(`
                    SELECT t.token, c.name as candidate_name, c.guardian_phone as parent_phone, 
                           b.name as batch_name, b.exam_date as batch_date, b.start_time as batch_start
                    FROM cbt_tokens t
                    JOIN cbt_external_candidates c ON t.external_candidate_id = c.id
                    LEFT JOIN cbt_batches b ON t.batch_id = b.id
                    WHERE t.exam_id = ?
                `).all(exam_id);

                const enqueue = db.prepare(`
                    INSERT INTO pending_pulse_messages (phone, message, type, student_id)
                    VALUES (?, ?, 'guardian_alert', ?)
                `);

                db.transaction(() => {
                    for (const t of tokens) {
                        const cleanPhone = normalizePhone(t.parent_phone);
                        if (cleanPhone) {
                            const dateStr = t.batch_date || 'TBD';
                            const batchInfo = t.batch_name ? ` (Batch: ${t.batch_name}${t.batch_start ? ' ' + formatTime(t.batch_start) : ''})` : '';
                            const msg = `Dear Parent/Guardian, candidate ${t.candidate_name} is scheduled for ${exam.title} on ${dateStr}${batchInfo}. Access Token: ${t.token}. Please ensure they arrive on time. - ${schoolName}`;
                            enqueue.run(cleanPhone, msg, `EXT-${t.candidate_name}`);
                            queuedParents++;
                        }
                    }
                })();
            } else {
                // Internal students - fetch token + batch info
                const tokens = db.prepare(`
                    SELECT t.token, s.name as student_name, s.parent_phone, s.id as student_id, 
                           b.name as batch_name, b.exam_date as batch_date, b.start_time as batch_start, b.end_time as batch_end
                    FROM cbt_tokens t
                    JOIN students s ON t.student_id = s.id
                    LEFT JOIN cbt_batches b ON t.batch_id = b.id
                    WHERE t.exam_id = ?
                `).all(exam_id);

                const enqueue = db.prepare(`
                    INSERT INTO pending_pulse_messages (phone, message, type, student_id)
                    VALUES (?, ?, 'guardian_alert', ?)
                `);

                db.transaction(() => {
                    for (const t of tokens) {
                        const cleanPhone = normalizePhone(t.parent_phone);
                        if (cleanPhone) {
                            const dateStr = t.batch_date || 'TBD';
                            const batchInfo = t.batch_name ? `Batch: ${t.batch_name}${t.batch_start ? ' (' + formatTime(t.batch_start) + ')' : ''}` : 'Batch: To be assigned';
                            const msg = `Dear Parent, your child ${t.student_name} is scheduled for the ${exam.title} exam on ${dateStr}. ${batchInfo}. Access Token: ${t.token}. Ensure they are prepared. - ${schoolName}`;
                            enqueue.run(cleanPhone, msg, t.student_id);
                            queuedParents++;
                        }
                    }
                })();
            }
        }

        // 3. Teachers notification
        if (notify_teachers) {
            const teachers = db.prepare("SELECT name, phone FROM teachers WHERE phone IS NOT NULL AND phone != ''").all();
            
            // Get unique scheduled dates from all batches of this exam
            const batches = db.prepare("SELECT DISTINCT exam_date FROM cbt_batches WHERE exam_id = ? ORDER BY exam_date").all(exam_id);
            const batchDatesStr = batches.length > 0 ? batches.map(b => b.exam_date).filter(Boolean).join(', ') : 'TBD';

            const enqueue = db.prepare(`
                INSERT INTO pending_pulse_messages (phone, message, type)
                VALUES (?, ?, 'general')
            `);

            db.transaction(() => {
                for (const teacher of teachers) {
                    const cleanPhone = normalizePhone(teacher.phone);
                    if (cleanPhone) {
                        const msg = `Dear ${teacher.name}, you have been assigned invigilation duty for the CBT Exam: "${exam.title}" scheduled for ${batchDatesStr} (Class: ${exam.class_name}). Please log in to view batch details. - ${schoolName}`;
                        enqueue.run(cleanPhone, msg);
                        queuedTeachers++;
                    }
                }
            })();
        }

        return { success: true, parentsCount: queuedParents, teachersCount: queuedTeachers };
    });

};
