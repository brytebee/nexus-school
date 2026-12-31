## What's New in v1.2.19

This release completes the **Subject Registration Confirmation Workflow, Per-Student Dynamic Grade Confirmation & Result Studio Publish Gates, PIN-Gated Self-Onboarding Guide, Arrears & Receipt Hardening, and Delta Sync Scale Upgrades**.

### ✅ Per-Student Dynamic Grade Confirmation & Publish Gate
- **Dynamic Score Verification**: Admins, Form Masters, and Subject Teachers (controlled by Super Admin policy) can now inspect and sign off actual entered scores per student before publishing — rendering **ACE/ILS PAC chips** (with pass/fail + average), **single-grade badges** (Early Years), or **dynamic CA1/CA2/Assignment/Exam/Total** breakdowns directly from DB records.
- **Snapshot-Based Edit Detection**: Any score or PAC edited after sign-off is automatically flagged **Changed After Confirm** via canonical score snapshots.
- **Desktop Preflight & Gate (`ResultStudio.tsx` & `main.js`)**: Unions both `student_records` and `ils_records` inside `subjects:get-preflight`, displaying Confirmed, Unconfirmed, and Needs Revision counts in the Pre-Publish Audit modal and strictly blocking publish when required by policy.
- **Bidirectional LWW Sync**: Added SQLite `student_grade_confirmations` table (`@nexus/engine@1.0.52`) and LWW sync cycle in `sync-worker.js`.

### 📚 Subject Registration Confirmation & Scale Hardening
- **Term-Scoped `student_subjects` Sync**: Bidirectional LWW sync keeps registered subjects aligned between Desktop and the School Website Admin/Staff portals.
- **SHA-1 Delta Student Push**: Switched the 2-minute sync worker push from full-roster uploads to SHA-1 delta sync with daily full reconciliation.
- **Commercial & Settlement Integrity**: Fixed same-family DVA retry matching, aligned net-school-credit receipt generation, kept fixed PTF Levy/PACs billed amounts exact, and enforced term-scoped manual-settlement unlock guards.

### 🧭 Self-Onboarding Guide & Finance Search Improvements
- **PIN-Gated Setup Portal**: Added private, revocable self-setup guide documentation (`docs/guides/31-school-self-onboarding-guide.md`) and `sch.nexusos.com.ng/setup-your-school` covering **Connect Cloud School** and end-to-end launch steps.
- **Finance Arrears Search (`@nexus/engine@1.0.52`)**: Added searchable `StudentSearchPicker` inside the Finance arrears modal (48/48 engine unit tests passing).

---

## What's New in v1.2.18

This release delivers the **Analytics & Archive Hub, Closed-Term Immutability Engine, Single Canonical Active Period Sync (fixing First/Second Term drift), Website-Only Official Documents with Individual PINs & QR Verification, Unified Prior Arrears, and Full Tier-Gate Retirement**.

### 📅 Canonical Active Period Sync (Eliminating Session/Term Drift)
- **Single Source of Truth (`school_term_config`)**: Added `period_updated_at` and monotonic `period_version` columns to `school_term_config` (`private_engine/src/database.js` & `sync-worker.js`), fixing the default session from `2024/2025` to `2026/2027`.
- **Unified Outbound Envelope**: Added `getCanonicalActivePeriod(db)` in `sync-worker.js` so `/api/sync/push`, `/api/sync/classes`, `/api/sync/staff`, and `/api/sync/financials` all push matching `academicSession`, `termName`/`term`, `calendarUpdatedAt`, and `periodVersion`.
- **Immediate Post-Rollover Propagation**: `save-term-config` and both Mode A (term advance) and Mode B (session rollover) of `app:rollover-session` now bump period metadata and immediately push to both `nexus-api` and `school-website`.
- **Term Calendar Sync**: Desktop staff sync now pushes open-term `term_calendars` dates (`term_start_date`, `term_end_date`, `next_resumption_date`, `school_days_open`) without overwriting immutable closed archives.

### 📊 Analytics & Archive Hub + Dashboard Visuals
- **Promoted Primary Hub (`AnalyticsDashboard.tsx`)**: Full 5-tab Analytics & Archive Hub (`Overview`, `Students`, `Teachers`, `Classes`, `Legacy Archives`) with zero tier or Coming-Soon gating.
- **Dashboard Mini-Graphs**: Clickable **Analytics Pulse** sparkline cards on `Dashboard.tsx` deep-linking directly to `overview`, `classes`, and `students` sub-tabs.
- **Longitudinal History & ACE/ILS PAC Support**: Subject Zoom dual-line trends (student vs class mean), decline alerts, ACE/ILS PAC subject chips, append-only mid-term teacher reassignment timelines, historical cohort rosters, frozen fee structures, and issued document history.

### 🔒 Closed-Term Immutability, Soft-Exit Lifecycle & Purge Authority
- **Atomic Snapshot Engine (`archiveEngine.js`)**: Captures enrollments, append-only teacher assignments, class snapshots, student metrics, fee structure snapshots, and SHA-256 `snapshot_hash` before flipping `is_closed = 1`.
- **Defense-in-Depth Locking (`termLock.js`)**: SQLite `BEFORE INSERT/UPDATE/DELETE` triggers plus IPC and LAN HTTP `409` guards across grades, attendance, CBT, and closed-term fees (late payments redirect to active-term `arrears_settlement`).
- **Soft-Exit & 150-Day Purge Rule**: School Super Admin purge restricted to `< 150 days` with zero terminal results/closed-term records; older/historical records remain soft-exit only (developer-only audited purge on cloud).
- **Rollover Fixes**: Fixed `class` → `class_name`, `prevClass`, pre-close `newSession` validation, and `fee_pulse_logs.student_id` migration.

### 📜 Website-Only Official Documents & WhatsApp Bot Redirect
- **Desktop Readiness Card**: Students tab displays term coverage, missing dates, and fee clearance with `"Issue Transcript / Statement of Results / Certificate ↗"` buttons opening the school website `/documents` portal.
- **WhatsApp Bot Option `*7.*`**: `pulse-bot.js` detects transcript, statement of results, certificate, testimonial, and transfer clearance requests and redirects parents exclusively to `<school-website>/documents?type=...&student=...`.

### 💳 Unified Prior Arrears & Tier-Gate Retirement
- **Prior Arrears Consolidation**: Unified prior-term debts into synced `prior_arrears`, included full per-term `student_fees` inside `term_fees`, added `StudentSearchPicker`, arrears tab, CSV coverage import, waterfall preview, and FIFO arrears notice in WhatsApp fee status.
- **Zero Tier Gating**: Retired remaining `Silver` / `Gold` / `Diamond` / `Standalone` feature gates across IPC handlers, `main.js`, `pulse-bot.js`, `report-compiler.js`, and React views.

---

## What's New in v1.2.17

This release delivers **Persistent OS-UUID Hardware Fingerprinting, OTP-Verified Connect Cloud Device Re-Binding, Main-Account Fee Bucket Allocation Tracking (Tuition / PTF Levy / PACs), Multi-Subaccount Expansion, Result Studio Upload Retries, and Greencode Infrastructure Limited Legal Alignment**.

### 🔐 Licensing, Hardware Binding & Connect Cloud Reliability
- **OS-UUID Hardware Anchoring**: Anchored `getHardwareFingerprint()` on the machine's persistent OS UUID (`IOPlatformUUID` on macOS, `MachineGuid` on Windows, `/etc/machine-id` on Linux) instead of volatile Wi-Fi/SoftAP/iBridge MAC lists (`ap1`, `en6`, Private Wi-Fi Address rotation, USB-C Ethernet adapters). Retained legacy MAC-hash fallback matching so existing `v1.2.16` deployments upgrade without false lockouts.
- **Connect Cloud OTP Loop Eliminated**: `sync:cloud-connect` and `sync:cloud-bootstrap` now always send the machine's live fingerprint rather than stale SQLite `app_settings.hardware_id` values (including after Cloud Vault DB restores), and `refreshLicenseStatusFromDisk()` verifies hardware binding before clearing lock state.

### 💳 Financial Hub & Main-Account Bucket Tracking
- **Tuition, PTF Levy & PACs Breakdown (`@nexus/engine 1.0.50`)**: Added `feeBuckets.js` classification and Main Bucket Allocation cards across both the Desktop Financial Hub and LAN Admin Dashboard (`/api/fees/summary`, `/api/admin/finance/summary`) so proprietors can remit PTF and PACs portions cleanly from single-account settlements.
- **Expanded Subaccount Support**: Raised the Paystack subaccount ceiling from 3 to 8 slots across Desktop IPC and Financial Hub setup, plus aligned cloud fee push fields for `fees` and `extras`.

### 📊 Result Studio, Sync & Legal Attribution
- **Partial Publish Failure Visibility & Upload Retries**: Surfaced `failedStudents` on Result Studio batch publish alongside Cloudinary retry-with-backoff, and aggregated published `results_summary` from both `student_records` and `ils_records`.
- **Global Attendance Denominator Sync**: Pushed school-wide global attendance denominators cleanly in `sync-worker.js`.
- **Corporate Attribution**: Updated NexusPulse legal entity references to Greencode Infrastructure Limited.

---

## What's New in v1.2.08

This release delivers the **Arm-Priority Fee Structure Resolution Engine, Safe Scholarship & Fee Adjustment Recalculation, Un-Armed Fallback Preservation, and WhatsApp Pulse Bot Billing Accuracy**.

### 💳 Financial & Bursary Billing Engine
- **Arm-Priority Candidate Resolution**: Completely eliminated bare+armed fee structure double-counting. Billing queries now evaluate candidates in strict specificity order: `Class Arm` (e.g. `Learning to Read ACE`, `Reading Readiness 2 A`) → `Class-Arm` → bare `Class` (`Learning to Read`). Halts at the first match, preventing sum-duplication across duplicate bare and armed fee schedules.
- **Scholarship & Fee Adjustment Recalculation**: Startup reconciliations (`reconcileExistingFeeAdjustments`, `reconcileExistingStudentExtras`) and batch billing handlers (`apply-to-class` / `POST /api/admin/finance/apply-structure`) now factor active scholarships/waivers (`fee_adjustments`) and optional extras (`fee_extras`) dynamically. Scholarships survive repeated app reboots without being overwritten by un-adjusted schedule totals.
- **Un-Armed Fallback Integrity**: Bare class fee schedules are safely preserved as fallback defaults for un-armed students (e.g., `STU-033` Eunice Yakubu in `Reading Readiness 2`), ensuring zero data loss and accurate billing across mixed-arm cohorts.
- **Manual Billing Guard**: Engine recalculation skips students without an active fee structure configuration (`applied: false`), preventing manually assigned tuition bills from being inadvertently zeroed out during batch operations.

### 🤖 WhatsApp Pulse Bot & Billing Dispatch
- **Accurate Itemized Breakdown**: Replaced legacy multi-candidate SQL `OR` joins in `sendFeeStatus` with the priority candidate resolver. Inbound parent fee inquiries receive exact itemized fee items and accurate total estimates without phantom duplicate line items.

---

## What's New in v1.2.07

This release delivers **Report Template Harmonization, Dynamic Affective & Psychomotor Domain Matrices, Department-Scoped Grading Scales, Financial Hub Desktop Dashboard, and 100% Student Vault Sync**.

### 🎨 Report Card Templates & Printing Engine
- **Dynamic Affective & Psychomotor Domain Matrix**: Royal, Prestige, Azure, and Monarch templates dynamically bind paired rows of Affective Traits (Punctuality, Decorum, Integrity, Leadership) and Psychomotor Traits (Handwriting, Fluency, Athletics, Creative Crafts).
- **Glitch-Free Single-Tick Rating**: Eliminated legacy multi-tick checkmark duplication across the 1–5 rating scales in Royal, Azure, and Prestige templates, guaranteeing clean single checkmarks.
- **Department-Scoped Grading Scales**: Added `grading_scale` to department managers. Result compilation now resolves grading boundaries dynamically per student based on their class's assigned department (e.g. Primary vs Secondary).
- **Commercial De-Branding & Watermark Purge**: Purged legacy GOLD TIER and DIAMOND TIER watermark arc texts, background watermarks, and tier badges from Royal, Monarch, and Sterling templates.
- **Sovereign ILS & Signature Alignment**: Repositioned Sovereign ILS serial number box to center-right beside the verification QR code, resolving visual overlap with the Principal's stamp.
- **Live Form Teacher Signatures**: Multi-tier form teacher and signature lookup ensures live teacher signatures render reliably across all departmentalized student report cards.
- **Strict 0px Overflow Containment**: Preserved strict 0px print overflow containment on both A4 portrait and landscape exports across all 18 variations.

### 💳 Desktop Financial Hub Dashboard & Experience
- **Executive Dashboard Tab**: Added a dedicated Dashboard Tab as the first view in the tab rail, with live KPI summary cards and fast-nav shortcuts to Fee Roster, Fee Structures, Adjustments, and Receipts.
- **Negative Balance Clamping**: Clamped balance calculation (`Math.max(0, bal)`), eliminating negative balances for cleared and advance-paying students.
- **Advance Credit Badges**: Overpaid accounts now clearly display a prominent cyan `(+₦N credit)` badge.
- **Horizontal Scroll Rail with Wheel Delegation**: Enabled smooth horizontal scrolling with trackpad/mouse wheel vertical-to-horizontal delegation and custom sleek scrollbars for compact displays.
- **SQLite ABI 125 Resilience**: Restored Electron SQLite ABI 125 compatibility and added defensive database initialization during Cloud Connect.

### 🔄 Student Vault & Offline Sync
- **100% Active Student Vault Sync**: Removed restrictive parent phone filter in `sync-worker.js`, ensuring all active students sync to the cloud vault with safe empty-phone fallback.
- **Bi-Directional Domain Sync**: Real-time serialization and reconciliation of department grading scales and domain ratings, with dual camelCase and snake_case payload compatibility.
- **Parent WhatsApp Phone Mandatory**: Marked Parent WhatsApp Phone as mandatory in local desktop registration.

### 🏛️ Sovereign Installment & Contract Enforcement
- **Grace Period Warning Banner**: Amber contract status warning banner in desktop shell when a school's installment contract is in `MATURED_IN_GRACE`.
- **Direct Online Settlement**: "Pay Balance Online" button opens the balance settlement portal directly via `nexusAPI.openExternal`.

---

## What's New in v1.2.05

This release delivers **Class-Scoped Ranking, Ordinal Numbering Fixes, and Official Template Preservation on Portal Publishing**.

### 🏆 Standard Curriculum Class-Scoped Position Ranking
- **Class-Grouped Rank Calculation**: Result publishing and PDF generation now calculate cohort rankings strictly scoped to each student's class rather than globally across multi-class publishes.
- **Singleton Compile Override**: Pre-computed class positions are now passed directly to student report card compilation, completely eliminating the class-of-one issue where single-student PDF compilations defaulted to 1st position.
- **Accurate Ordinal Suffix Math**: Corrected rank suffix arithmetic to properly handle 11th, 12th, 13th, and compound ordinals (e.g., 21st, 22nd, 23rd).
- **Attendance Weight & Exclusions Integrity**: Position ranking now prioritizes pre-computed student averages incorporating attendance score weights and subject exclusions.

### 🎨 Report Card Template Fidelity
- **Selected Template Forwarding**: Fixed portal publishing pipeline to honour the selected official school template (Royal / Gold Tier, Sovereign, Sterling, Classic) chosen in Result Studio instead of hardcoding `clean_slate`.
- **Dynamic Save-Point Cache Busting**: Included the selected template ID in the deterministic PDF compilation hash, ensuring that switching templates invalidates stale cached PDFs and compiles fresh ones.

### 🔒 Term Immutability & Scoped Pre-Publish Audits
- **Dual-Layer Concluded Term Lock**: Concluded term dates and calendars are strictly immutable across both UI forms and IPC/API validation layers once a term has closed.
- **Targeted Audit Scoping**: Result Studio pre-publish audits are now strictly scoped to the active session and term selected in the studio.

---

## What's New in v1.2.02

This release delivers **Onboarding Stability Fixes — First-Run Boot, Cloud Connect, and View Error Guards**.

### 🚀 First-Run & Cloud Connect Boot Reliability
- **First-Run Priority Boot**: Setup wizard screen now correctly takes priority over the licence lock screen on a completely fresh install (no `license.nexus` present).
- **Cloud Connect Escape Hatch**: Lock screen now shows a **☁️ Connect Cloud School** button when a known school identity exists, allowing Cloud Connect without needing a local licence file first.
- **In-Memory Licence Refresh**: After a successful Cloud Connect, the app's in-memory licence state is refreshed immediately from disk — the app no longer falls back to "Licence Required" after connecting.

### 🛡️ View Error Guards (Array Safety)
- **Financial Hub**: Fee Structures and Fee Adjustments tabs no longer crash with `be.filter is not a function` on a fresh database.
- **CBT Arena**: Banks and Live Exam tabs no longer crash with `O.map is not a function` on a fresh database.
- **Sovereign Portal**: IP interface list no longer crashes with `Cannot read properties of undefined (reading 'map')` when portal info is unavailable.

> **Root cause:** All affected views used `data || []` to guard IPC-sourced state. This guard only protects against `null`/`undefined`; non-array objects (e.g. error envelopes returned from IPC handlers on empty tables) still caused `.filter()`/`.map()` crashes in the minified bundle. Fixed across all views with `Array.isArray(data) ? data : []`.

---

## What's New in v1.2.01

This release delivers **Manual Payment Reversal Hardening, Unique Parents Telemetry, and Cloud Sync Expansion**.

### 💳 Financial Hub Reversal Engine
- **Payload Parameter Alignment**: Resolved IPC mismatch where reversal target identifier was lost between renderer and main process, preventing "Transaction not found" errors.
- **SQLite CHECK Constraint Adherence**: Fixed fee status recalculation after reversals to strictly use lowercase schema-compliant statuses (`cleared`, `partial`, `unpaid`).
- **Post-Reversal Ledger Refresh**: Replaced obsolete ledger handler invocation with reliable transaction reload and advance balance refresh.
- **Atomic Operations**: Wrapped ledger reversal insertion, paid sum recomputation, status updates, and audit logging into single atomic database transactions.

### 👨‍👩‍👧‍👦 Dashboard & Portal Parents Metrics
- **Command Center Metric**: Replaced legacy "Devices Synced" stat card with a deduplicated "Parents" count (deduplicated by primary parent phone).
- **Web Admin Active Students Split**: Displayed `Students / Parents` (e.g. `892 / 885`) with distinct violet styling for the parent count.

### 🔄 Web Sync & Infrastructure
- **Educational Departments Module**: Added Departments sync support to WebSyncModal with responsive flex-wrap button improvements in Classes view.

---

## What's New in v1.2.0

This release delivers **Cloud Bot Co-Existence Guard, Pulse State Conflict Prevention, and Outbound Alert Hardening**.

### 🤖 Nexus Pulse Dual-Bot Co-Existence & Reply Guard
- **Automated Cloud Bot Active Detection**: When the cloud VPS bot is connected and active on the school's WhatsApp account, the local Electron bot automatically suppresses its own automated conversation replies while continuing to record incoming parent inquiries into the admin desktop inbox.
- **Eliminated Spurious State Responses**: Prevents concurrent duplicate responses (e.g. term selection prompts or attendance digests firing alongside custom fee payment prompts) caused by independent session state machines on the same WhatsApp account.
- **Proactive Cloud Status Synchronization**: Synchronizes cloud bot connection status on desktop application startup and maintains periodic 60-second background alignment, instantly restoring local bot reply functionality if the cloud bot disconnects.
- **Preserved Outgoing Direct Alerts**: Unrestricted direct outbound delivery for automated fee reminders, attendance absence notifications, security challenge OTPs, and manual staff messages.

---

## What's New in v1.1.99

This release delivers **Direct WhatsApp Fee Payment Flow, DVA Savings Engine, and Puppeteer Stability Hardening**.

### 💳 Direct WhatsApp Fee Payments & Sibling Aggregation
- **Unified Sibling Balance & Payment Options**: Nexus Pulse now aggregates balances across all enrolled siblings for a guardian and directly surfaces **Pay in Full**, **Milestone**, and **Custom Amount** payment paths.
- **Removed Dead-End Portal Redirection**: Eliminated fallback "For payment enquiries..." and external web portal links from the fee inquiry flow, keeping parent interactions self-contained in WhatsApp.
- **Dynamic Payment Routing**: Supports direct bank transfer virtual accounts (DVA) and card payments with transparent fee breakdowns.

### 💰 Paystack Fee Engine & DVA Savings
- **1.0% Platform Enabling Fee**: Fair 1.0% platform fee calculation strictly capped at ₦1,500 across all fee brackets.
- **Direct Bank Transfer (DVA) Fee**: 1.0% gateway fee capped at ₦300, providing significant savings over traditional card payments (1.5% + ₦100 capped at ₦2,000).
- **Subaccount & Channel Splitting**: Properly structures `channels: ['bank_transfer', 'card']` and `transaction_charge` payloads while preserving exact base tuition credit for the school ledger.

### 🤖 Nexus Pulse Puppeteer Stability
- **Eliminated `TargetCloseError` & Timeout Crashes**: Modernized headless Chrome launch parameters by stripping incompatible flags (`--disable-background-networking`, `--disable-gpu`) that severed Chrome DevTools Protocol (CDP) WebSocket sessions.
- **Modern Desktop User-Agent**: Configured genuine Chrome/131 User-Agent string to prevent WhatsApp Web headless bot detection and infinite initialization loops.
- **Singleton Lock Cleanup**: Enhanced pre-launch cleanup to purge all stale `Singleton*` lock files and DevTools socket ports on restart.

---

## What's New in v1.1.98

This release delivers **CBT Security Hardening, Strict DOB 2FA Verification, Submission Resilience, and Auto-Schedule Cascade Protection**.

### 🛡️ CBT Security & Authentication Hardening
- **Strict DOB 2FA Authentication Guard**: Candidate login now requires a verified Date of Birth registered on their profile. Missing DOB entries are strictly rejected with HTTP 403, preventing blank-DOB 2FA bypass.
- **Tab-Switch Trap Immunity Plug**: Removed the `window.isModalActive` bypass so anti-cheat tab-switch detection remains active and enforces fullscreen lockdown even when the submission confirmation modal is visible.
- **Client Submission Resilience**: Preserves answers in local session storage and retries gracefully on transient server network errors without wiping candidate work.
- **External Candidate Submission Fix**: Resolved SQLite query crash during external candidate submission by replacing invalid column reference with `COALESCE(ec.guardian_phone, '')`.

### ⏱️ CBT Auto-Schedule & Sitting Window Expansion
- **Cascade Deletion Guard**: Automatically unassigns `batch_id` from candidate tokens before purging old batches, preventing SQLite `ON DELETE CASCADE` from deleting candidate tokens during re-scheduling.
- **Dynamic Sitting Window Expansion**: Automatically expands the parent exam start and end times to encompass all auto-generated batch schedules.
- **Late Entry Cutoff Controls**: Added `Late Entry Cutoff (Minutes)` configuration in both Deploy Exam and Edit Exam dialogs to prohibit late logins while exam sittings are active.

---

## What's New in v1.1.92

This release delivers the **Executive Portal for Superadmin / School Owners, Persistent SQLite PIN Pairing, Universal Device Tracking, and Android Companion v1.0.5**.

### 🏛️ Executive Portal & Management Controls
- **Executive Overview for School Owners**: Level 9 companions (Superadmin / School Owner / Principal) launch into the Executive Portal displaying live School Performance Snapshot metrics: Total Enrolled Students, Active Teachers, Configured Classes & Arms, and Last Sync Timestamp.
- **Executive Navigation Shortcuts**: Direct one-tap jump from Executive Overview to **Companion Devices & Security** and **Fee Collections & Finance Hub**.
- **Back Navigation**: Added back arrow navigation (`←`) across all management views (`ItAdminActivity` and `BursarActivity`) to seamlessly return to the overview.
- **Instant Admin Handshake (<50ms)**: Management roles omit the heavy student grading roster matrix during handshake, preventing massive 15MB gzipped payloads and eliminating client connection timeouts.

### 🔑 Persistent SQLite PIN Pairing & Universal Device Tracking
- **Restart-Resilient PINs**: Pairing PINs are now stored in SQLite (`pairing_pins` table). PINs survive desktop app and engine restarts with full 30-minute rolling TTL and single-use security.
- **Universal Connected Device Tracking**: All paired devices across all license tiers (Standalone, Silver, Gold, Diamond) are now automatically registered in `connected_devices`, eliminating `403 Forbidden` errors on `/api/devices`, `/api/dashboard-summary`, and `/api/fees/summary`.
- **String-Safe Type Casting**: All teacher and admin IDs are strictly cast to strings, resolving Kotlin deserialization type mismatches.

### 📱 Android Companion v1.0.5 (`versionCode = 6`)
- Auto-navigates management roles straight to the Executive Portal on marriage.
- Lenient JSON parser with graceful error surfacing.
- Compiled, signed, and bundled into the desktop release payload.

---

## What's New in v1.1.91

This release delivers **Camera-Free Teacher Pairing, Offline Local Web Bridge, and Release Guard Automation** — solving the barrier for teachers with older Android devices who cannot scan dense monitor QR codes.

### 🔑 Camera-Free PIN Pairing & Local Web Bridge (`/pair`)
- **Direct LAN APK Download (`GET /pair/apk`)**: Teachers connect to school local Wi-Fi, open `http://<hub-ip>:3000/pair`, and download the Android companion app directly from the PC hard drive with **zero cellular data** and no third-party transfer apps (Xender/Bluetooth).
- **Single-Use 6-Digit Pairing PIN**: Replaces manual payload copy-paste with rolling 6-digit OTP codes. Stamped with a 30-minute rolling TTL and automatically consumed and deleted on successful marriage.
- **Per-Teacher PIN Rollover**: Selecting a teacher from the dropdown immediately regenerates and recycles their active PIN code.
- **Android Chrome Intent Deep Linking**: One-tap "Launch & Pair" button dispatches `intent://pair?ip=...&port=...&pin=...#Intent;scheme=nexus;package=com.nexus.school;end` with direct anchor fallback to open the app and trigger auto-marriage without Chrome navigation blocking.
- **Sovereign Portal (Port 3002) Forwarding Bridge**: Port 3002 automatically redirects `/pair` and `/pair/apk` requests to port 3000.

### 🛡️ Release Guard & Build Automation
- **Auto-Signed Android Release Builds**: Gradle automatically falls back to debug signing when release keystore credentials are not present locally, ensuring release builds always produce installable `Nexus-release.apk` packages.
- **Pre-Distribution Packaging Guard**: `scripts/ensure-release-apk.js` integrated into `predist:*` scripts in `package.json` to verify the Android APK is compiled and signed before packaging the desktop app.
- **Version Bumps**: Electron shell bumped to `v1.1.91`; Android companion app bumped to `v1.0.4` (`versionCode = 5`).

---

## What's New in v1.0.4

This release delivers the **Phase 11 Activation Security Gate** — a server-authoritative activation layer that protects all value outputs across every license tier. PDF report generation, result dispatch, portal publishing, Nexus Pulse, and CBT are now hard-locked until a school's device is confirmed as activated in the central Nexus database. This update spans all four repositories.

### 🔐 Activation Security Gate (All Tiers — Including Standalone)

**nexus-api**
- `License` model gains `activated_at DateTime?` column. `null` = unactivated. Set on hardware binding.
- `POST /api/license/activate-silver` — sets `activated_at` on first Silver boot.
- `POST /api/license/activate-standalone` — sets `activated_at` on first Standalone boot.
- `POST /api/license/issue` — school self-service portal activation; sets `activated_at` on hardware bind.
- `GET /api/license/validate` (heartbeat) — now returns `is_activated: true/false` in Gold/Diamond heartbeat responses.
- `PATCH /api/sovereign/licenses` — accepts `activate: true/false` for back-office activation toggling.
- `GET /api/license/list` — includes `activated_at` in returned records.

**nexusos (Web Portal)**
- Portal License page (`/portal/license`) shows three distinct states: *Not yet bound*, *Pending activation*, and ✅ *Activated*.
- Sovereign Admin dashboard (`/sovereign/licenses`) gains an **Activated** column and Activate / Deactivate / Revoke action buttons via new `<LicenseActions />` Client Component.

**nexus-school (Desktop App)**
- IPC channels `generate-reports`, `results:dispatch`, `results:publish`, `pulse:*`, and `cbt:*` are blocked for unactivated schools via `assertActivated()`.
- 30-day payment grace period from first boot (`_sys_registration_ts`). Fee recording hard-locks on day 31 (`PAYMENT_LOCKED`).
- `_sys_is_activated` and `_sys_registration_ts` persisted to SQLite `system_settings`; updated reactively via OTA callbacks without app restart.
- Red **Unactivated School Warning Banner** in the app header with a direct link to the activation portal.
- **Result Studio**: Generate PDF, Dispatch, and Publish buttons disabled with lock tooltips when unactivated.
- **Nexus Pulse**: Bot start toggle disabled; auto-start checkbox forced unchecked and greyed out with *(requires activation)* hint.
- **Print Hub**: Navigation to result generation blocked when unactivated.
- Defense-in-depth: `result-dispatcher.js` (`compileStudentPdf`, `dispatchResults`) also verifies `is_activated` at the LAN engine level.

**nexus-school (Android Companion App)**
- No changes in this release. Companion app remains at v1.0.3.

### 🐛 Bug Fixes
- **`query-results` crash on existing installs**: `COALESCE(status, 'active')` in the results query threw `no such column: status` on databases created before Phase 11. Fixed via `alterSafe` migration in `database.js` — applied automatically on first app restart.
- **`setActivationStatus` silent bypass**: The function was exported from `server.js` but omitted from the `main.js` server destructure, causing the `typeof` guard to always evaluate `false` and leaving the LAN engine's gate uncalled. Fixed.

### ⚠️ Deployment Checklist for This Release

> Before pushing this release to clients, complete the following in order:

1. **nexus-api**: Run `npx prisma db push` against production to add the `activated_at` column to the `License` table.
2. **nexus-api**: Deploy the updated API to your hosting provider.
3. **nexusos**: Deploy the updated portal. Confirm `LicenseActions` renders on `/sovereign/licenses`.
4. **nexus-school**: Pack updated engine tarball (`npm pack` in `private_engine/`, copy to `public_shell/electron/`), bump version, and build installers.
5. **Activate existing client licenses**: Log into the Sovereign Admin dashboard and activate all existing paid licenses. Client desktops will unlock on their next heartbeat (within a week) or on relaunch.

---

## What's New in v1.0.3



This is the **landmark Phase 1–10 release**, completing the full initial feature set for Nexus School OS — a sovereign desktop school management system for Nigerian private schools.

### 🏫 Individualized Learning System (ILS / ACE PAC)
- **Swappable Curriculum Add-on**: Classes can be individually switched between Standard Nigerian grading and ILS/ACE PAC mode from within Class Manager (Level 7+ authorization required).
- **Custom PAC Labels**: Configure 5–25 custom PAC column headers per class (e.g. G1U1, G1U2 … G6U10).
- **Verse Memory Tracking**: Termly Bible verse memorization counter per student in ILS classes.
- **No Position Ranking**: Class rank is suppressed on ILS report cards by design.
- **Landscape Report Cards**: All delivery channels (WhatsApp, Email, Portal) produce landscape PDF reports for ILS students automatically.
- **7-Tile Summary Bar**: PACs Completed, Total Score, Average, 100s, Completion Rate, Verse Memory, and Days Present.

### 🔐 Admin Passwords, RBAC & Soft-Deactivation
- **Admin Password Field**: Admin creation and edit now includes a secure password field for role authentication.
- **Soft-Deactivation**: Students and teachers can be deactivated (removed from grade entry, attendance, fee billing) without permanent deletion.
- **RBAC Delete Guards**: Managers (Level < 9) cannot delete staff or students — only Superadmins (Level ≥ 9) can, with full audit logging.

### 💰 Optional Fees & Multi-Bank Routing
- **Optional Extras**: Schools can define optional items (uniforms, sports kits, trips) separate from mandatory tuition fees.
- **Multi-Bank Account Routing**: Each fee item can be routed to a different bank account on payment.
- **Itemized Receipts**: Payment receipts are broken down by fee item and bank account.

### 🔄 OTA Update Pipeline
- **Seamless Updates**: Linux AppImage and Windows users receive automatic over-the-air updates on new releases.
- **UpdateBanner**: Persistent update notification banner with localStorage state survives app restarts.
- **macOS**: Update detection works; unsigned builds show Gatekeeper warning on first install only.

### 🏷️ Sovereign Portal Slug & Seat Expansion
- **Custom Portal Slug**: Schools can claim a custom URL slug (e.g. `sch.nexusos.com.ng/your-school`) from the desktop app.
- **Seat Capacity**: Schools can view and request seat upgrades directly from the Student Manager header.

### 📋 Multi-Department Manager Signatures
- **Section Signatories**: Separate digital signatures for Primary (Headmaster), Secondary (Principal), and Nursery (Manager) sections on report cards, resolved automatically by class prefix.

### 📊 Paystack 0.99% Enabling-Fee Split
- **Zero-Cost for Schools**: The 0.99% platform enabling fee is added on top of the base invoice and routed directly to the Nexus platform account — schools receive 100% of their base fee.

### 📱 Android Companion App
- Updated to **v1.0.3 (versionCode 4)** — includes all new sync capabilities including ILS/PAC score sync via the LAN mobile gateway.

---

> **Downloads**: Choose the installer for your platform below.
> - **Windows**: `Nexus-School-OS-Setup-1.0.3.exe`
> - **Linux (AppImage — OTA)**: `Nexus-School-OS-1.0.3.AppImage`
> - **Linux (.deb — package manager)**: `nexus-school-os_1.0.3_amd64.deb`
> - **macOS**: `Nexus-School-OS-1.0.3-arm64.dmg` or `Nexus-School-OS-1.0.3.dmg`
> - **Android**: `Nexus-release.apk`
