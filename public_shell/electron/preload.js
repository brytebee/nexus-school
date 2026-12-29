const { contextBridge, ipcRenderer } = require('electron');

// Shared API object — exposed as both 'electronAPI' (legacy) and 'nexusAPI' (lock screen + new code)
const nexusAPI = {
    onQrPayload: (callback) => ipcRenderer.on('qr-payload', (_event, value) => callback(value)),
    onHandshakeComplete: (callback) => ipcRenderer.on('handshake-complete', (_event, value) => callback(value)),
    onSyncUpdate: (callback) => ipcRenderer.on('sync-update', (_event, value) => callback(value)),
    processCSV: (filePathOrPayload) => ipcRenderer.invoke('process-csv', filePathOrPayload),
    onCSVLoaded: (callback) => {
        ipcRenderer.removeAllListeners('csv-loaded');
        ipcRenderer.on('csv-loaded', (_event, value) => callback(value));
    },
    processGradesCSV: (filePath) => ipcRenderer.send('process-grades-csv', filePath),
    onGradesCSVLoaded: (callback) => {
        ipcRenderer.removeAllListeners('grades-csv-loaded');
        ipcRenderer.on('grades-csv-loaded', (_event, value) => callback(value));
    },
    processAttendanceCSV: (filePath) => ipcRenderer.send('process-attendance-csv', filePath),
    onAttendanceCSVLoaded: (callback) => {
        ipcRenderer.removeAllListeners('attendance-csv-loaded');
        ipcRenderer.on('attendance-csv-loaded', (_event, value) => callback(value));
    },
    processClassesCSV: (filePath) => ipcRenderer.send('process-classes-csv', filePath),
    onClassesCSVLoaded: (callback) => {
        ipcRenderer.removeAllListeners('classes-csv-loaded');
        ipcRenderer.on('classes-csv-loaded', (_event, value) => callback(value));
    },
    // Fee CSV imports
    processFeeStructureCSV:   (filePath) => ipcRenderer.send('process-fee-structure-csv', filePath),
    onFeeStructureCSVLoaded:  (callback) => {
        ipcRenderer.removeAllListeners('fee-structure-csv-loaded');
        ipcRenderer.on('fee-structure-csv-loaded', (_event, v) => callback(v));
    },
    processFeePaymentCSV:     (filePath) => ipcRenderer.send('process-fee-payment-csv', filePath),
    onFeePaymentCSVLoaded:    (callback) => {
        ipcRenderer.removeAllListeners('fee-payment-csv-loaded');
        ipcRenderer.on('fee-payment-csv-loaded', (_event, v) => callback(v));
    },
    processFeeAdjustmentCSV:  (filePath) => ipcRenderer.send('process-fee-adjustment-csv', filePath),
    onFeeAdjustmentCSVLoaded: (callback) => {
        ipcRenderer.removeAllListeners('fee-adjustment-csv-loaded');
        ipcRenderer.on('fee-adjustment-csv-loaded', (_event, v) => callback(v));
    },
    processPriorArrearsCSV:   (filePath) => ipcRenderer.send('process-prior-arrears-csv', filePath),
    onPriorArrearsCSVLoaded:  (callback) => {
        ipcRenderer.removeAllListeners('prior-arrears-csv-loaded');
        ipcRenderer.on('prior-arrears-csv-loaded', (_event, v) => callback(v));
    },
    // Activity Log
    getActivityLog: (opts) => ipcRenderer.invoke('activity-log:get', opts),
    validateCSVDryRun: (data) => ipcRenderer.invoke('validate-csv-dry-run', data),

    backupDatabase: () => ipcRenderer.invoke('database:backup'),
    restoreDatabase: () => ipcRenderer.invoke('database:restore'),
    uiReady: () => ipcRenderer.send('ui-ready'),
    ensureFocus: () => ipcRenderer.send('window:ensure-focus'),
    getIdentity: () => ipcRenderer.invoke('get-identity'),
    saveIdentity: (packet) => ipcRenderer.invoke('save-identity', packet),
    generateReports: (payload) => ipcRenderer.invoke('generate-reports', payload),
    resetAppData:     () => ipcRenderer.invoke('reset-app-data'),
    // Push event — main fires this right before app.exit(0) so the renderer
    // can render a "Resetting..." screen for the 400 ms before the process dies.
    onFactoryReset:   (cb) => ipcRenderer.on('app:factory-reset-complete', (_e) => cb()),
    wasRestored:      () => ipcRenderer.invoke('app:was-restored'),
    getQuotaStatus:   () => ipcRenderer.invoke('app:quota-status'),
    getVersion:       () => ipcRenderer.invoke('app:get-version'),
    flagsGet:         () => ipcRenderer.invoke('flags:get'),
    onFeatureFlagsUpdated: (cb) => {
      const handler = (_e, v) => cb(v);
      ipcRenderer.on('feature-flags-updated', handler);
      return () => ipcRenderer.removeListener('feature-flags-updated', handler);
    },

    getTeachers: () => ipcRenderer.invoke('get-teachers'),
    setTeacher: (data) => ipcRenderer.invoke('set-teacher', data),
    generateAdminQR: () => ipcRenderer.invoke('generateAdminQR'),
    getDbStats: () => ipcRenderer.invoke('get-db-stats'),
    addTeacherForm: (data) => ipcRenderer.invoke('add-teacher-form', data),
    updateTeacher: (data) => ipcRenderer.invoke('update-teacher', data),
    addStudentForm: (data) => ipcRenderer.invoke('add-student-form', data),
    onLicenseStatus: (callback) => ipcRenderer.on('license-status', (_event, value) => callback(value)),
    getLicenseStatus: ()         => ipcRenderer.invoke('license:get-status'),
    getAllTeachers: (params) => ipcRenderer.invoke('get-all-teachers', params),
    getAllStudents: (params) => ipcRenderer.invoke('get-all-students', params),
    getClasses:     ()       => ipcRenderer.invoke('get-classes'),
    deleteTeacher: (data) => ipcRenderer.invoke('delete-teacher', data),
    deleteStudent: (data) => ipcRenderer.invoke('delete-student', data),
    // Window chrome controls
    winMinimize: () => ipcRenderer.send('win-minimize'),
    winMaximize: () => ipcRenderer.send('win-maximize'),
    winClose:    () => ipcRenderer.send('win-close'),
    getPlatform: () => ipcRenderer.invoke('get-platform'),
    // V2: Term config & Print Hub
    getTermConfig:      ()       => ipcRenderer.invoke('get-term-config'),
    saveTermConfig:     (data)   => ipcRenderer.invoke('save-term-config', data),
    getTermCalendar:    (params) => ipcRenderer.invoke('get-term-calendar', params),
    getSubjectRegPreflight: (params) => ipcRenderer.invoke('subjects:get-preflight', params),
    listDepartmentManagers:   ()          => ipcRenderer.invoke('department-managers:list'),
    saveDepartmentManager:   (data)      => ipcRenderer.invoke('department-managers:save', data),
    deleteDepartmentManager: (params)    => ipcRenderer.invoke('department-managers:delete', params),
    resolveGradingForClass:  (className) => ipcRenderer.invoke('grading:resolve-for-class', { className }),
    queryResults:       (filter) => ipcRenderer.invoke('query-results', filter),
    saveDomainScores:   (data)   => ipcRenderer.invoke('save-domain-scores', data),
    saveTeacherRemark:  (data)   => ipcRenderer.invoke('save-teacher-remark', data),
    // V2.1: Edit existing resources
    updateStudent:      (data)   => ipcRenderer.invoke('update-student', data),
    promoteStudentOverflow: (data) => ipcRenderer.invoke('promote-student-overflow', data),
    updateTeacherFull:  (data)   => ipcRenderer.invoke('update-teacher-full', data),
    // V3: Result Studio
    copyResultImage:    (data)   => ipcRenderer.invoke('copy-result-image', data),
    // Phase 2: Form Teachers & Remarks
    getFormTeachers:    ()       => ipcRenderer.invoke('get-form-teachers'),
    setFormTeacher:     (data)   => ipcRenderer.invoke('set-form-teacher', data),
    saveBulkRemarks:    (data)   => ipcRenderer.invoke('save-bulk-remarks', data),
    // V4 (Phase 0): Limit Engine
    revokeDevice:       (id)     => ipcRenderer.invoke('revoke-device', id),
    onShowUpgradeModal: (callback) => ipcRenderer.on('show-upgrade-modal', (_event, value) => callback(value)),
    // ── Teacher Access Revocation (Sync Hub) ──────────────────────────────
    teacher: {
        getAccessList:  ()       => ipcRenderer.invoke('teacher:get-access-list'),
        revokeAccess:   (data)   => ipcRenderer.invoke('teacher:revoke-access',  data),
        restoreAccess:  (data)   => ipcRenderer.invoke('teacher:restore-access', data),
        onRevokeBroadcast: (cb)  => ipcRenderer.on('teacher-revoke-broadcast', (_e, v) => cb(v)),
    },
    // Phase 3.1: The Wow Factor (UDP Heartbeats)
    onPulseHeartbeat:   (callback) => ipcRenderer.on('pulse-heartbeat', (_event, value) => callback(value)),
    // V2.2: Dynamic Stamps & Metadata
    getStampPreview:    (data)   => ipcRenderer.invoke('get-stamp-preview', data),
    getUniqueMetadata:  ()       => ipcRenderer.invoke('get-unique-metadata'),
    getHardwareId:      ()       => ipcRenderer.invoke('get-hardware-id'),
    
    classes: {
        getAll: () => ipcRenderer.invoke('classes:getAll'),
        getFullList: () => ipcRenderer.invoke('classes:getFullList'),
        saveConfig: (data) => ipcRenderer.invoke('classes:saveConfig', data),
        saveArms: (data) => ipcRenderer.invoke('classes:saveArms', data),
        addArm: (data) => ipcRenderer.invoke('classes:addArm', data),
        removeArm: (data) => ipcRenderer.invoke('classes:removeArm', data),
        inspectDependencies: (data) => ipcRenderer.invoke('classes:inspectDependencies', data),
        delete: (data) => ipcRenderer.invoke('classes:delete', data),
        syncToWebsite: () => ipcRenderer.invoke('classes:syncToWebsite'),
        create: (data) => ipcRenderer.invoke('create-class', data),
    },
    webSync: {
        getPackage: () => ipcRenderer.invoke('webSync:getPackage'),
        dryRun: (payload) => ipcRenderer.invoke('webSync:dryRun', payload),
        dispatch: (payload) => ipcRenderer.invoke('webSync:dispatch', payload),
        pullBinding: (force) => ipcRenderer.invoke('webSync:pullBinding', force),
    },
    insertScore: (data) => ipcRenderer.invoke('insert-score', data),
    db: {
        getClearImpact: (data) => ipcRenderer.invoke('db:get-clear-impact', data),
        clearData: (data) => ipcRenderer.invoke('db:clear-data', data),
    },
    dashboard: {
        getSnapshot: () => ipcRenderer.invoke('dashboard:getSnapshot'),
    },
    
    // Gold Phase A: Attendance
    getDailyAttendance: (data)   => ipcRenderer.invoke('get-daily-attendance', data),
    saveDailyAttendance:(data)   => ipcRenderer.invoke('save-daily-attendance', data),
    getStudentAttendanceReport: (data) => ipcRenderer.invoke('get-student-attendance-report', data),

    // Gold Phase B: Nexus Pulse (WhatsApp Bot)
    onPulseStatus:      (callback) => ipcRenderer.on('pulse-status', (_event, value) => callback(value)),
    pulse: {
        start: () => ipcRenderer.send('pulse:start'),
        stop: () => ipcRenderer.send('pulse:stop'),
        status: () => ipcRenderer.invoke('pulse:status'),
        // Cloud Bridge (Turn 2)
        saveGoogleCreds: (creds) => ipcRenderer.send('pulse:save-google-creds', creds),
        getGoogleAuthUrl: () => ipcRenderer.invoke('pulse:get-google-auth-url'),
        getCloudStatus: () => ipcRenderer.invoke('pulse:get-cloud-status'),
        triggerSync: () => ipcRenderer.send('pulse:trigger-sync'),
        onCloudSynced: (callback) => ipcRenderer.on('pulse:cloud-synced', (_event, value) => callback(value)),
        onSyncError: (callback) => ipcRenderer.on('pulse:sync-error', (_event, value) => callback(value)),
        setAutostart: (enabled) => ipcRenderer.send('pulse:set-autostart', enabled),
        getAutostart: () => ipcRenderer.invoke('pulse:get-autostart'),
        // Cloud 2-Way Delta Sync
        syncPush: () => ipcRenderer.invoke('sync:push'),
        syncPull: () => ipcRenderer.invoke('sync:pull'),
        syncTrigger: () => ipcRenderer.invoke('sync:trigger'),
        syncStatus: () => ipcRenderer.invoke('sync:status'),
        onSyncStatus: (callback) => ipcRenderer.on('sync:status', (_event, value) => callback(value)),
        activateCloud: (options) => ipcRenderer.invoke('sync:activate-cloud', options),
        deactivateCloud: () => ipcRenderer.invoke('sync:deactivate-cloud'),
        getCloudConfig: () => ipcRenderer.invoke('sync:get-cloud-config'),
    },
    // Phase 5: Fee Management
    fees: {
        getRoster:       (params) => ipcRenderer.invoke('fees:get-roster',        params),
        getSummary:      (params) => ipcRenderer.invoke('fees:get-summary',       params),
        upsert:          (params) => ipcRenderer.invoke('fees:upsert',            params),
        recordPayment:   (params) => ipcRenderer.invoke('fees:record-payment',    params),
        recordAdvancePayment: (params) => ipcRenderer.invoke('fees:record-advance-payment', params),
        getAdvanceBalance:    (params) => ipcRenderer.invoke('fees:get-advance-balance', params),
        applyAdvanceCredit:   (params) => ipcRenderer.invoke('fees:apply-advance-credit', params),
        getTransactions: (params) => ipcRenderer.invoke('fees:get-transactions',  params),
        getLedger:       (params) => ipcRenderer.invoke('fees:get-transactions',  {
            student_id: params?.student_id || params?.studentId,
            academic_session: params?.academic_session || params?.session,
            term: params?.term,
        }),
        getSettings:     ()       => ipcRenderer.invoke('fees:get-settings'),
        saveSettings:    (patch)  => ipcRenderer.invoke('fees:save-settings',     patch),
        getBanks:        ()       => ipcRenderer.invoke('paystack:get-banks'),
        resolveAccount:  (params) => ipcRenderer.invoke('paystack:resolve-account', params),
        clearData:       (params) => ipcRenderer.invoke('fees:clear-data',         params),
        refund:          (params) => ipcRenderer.invoke('fees:refund',             params),
        sendReceiptPdf:  (params) => ipcRenderer.invoke('fees:send-receipt-pdf',   params),
        printReceipt:    (params) => ipcRenderer.invoke('fees:print-receipt',       params),
        // Phase 8: Financial Hub completion
        reverseTransaction:    (data)   => ipcRenderer.invoke('fees:reverse-transaction',    data),
        getPaymentSessions:    (params) => ipcRenderer.invoke('fees:get-payment-sessions',   params),
        markSessionSettled:    (data)   => ipcRenderer.invoke('fees:mark-session-settled',   data),
        exportRosterCsv:       (params) => ipcRenderer.invoke('fees:export-roster-csv',      params),
        dryRunRecoveryPulse:   (params) => ipcRenderer.invoke('fees:dry-run-recovery-pulse', params),
        getArrears:            (params) => ipcRenderer.invoke('fees:get-arrears',            params),
        upsertPriorArrears:    (data)   => ipcRenderer.invoke('fees:upsert-prior-arrears',   data),
        setStaffChild:         (data)   => ipcRenderer.invoke('fees:set-staff-child',        data),
    },
    policies: {
        get:  ()      => ipcRenderer.invoke('policies:get'),
        save: (patch) => ipcRenderer.invoke('policies:save', patch),
    },
    // Global export utilities (available to all views)
    export: {
        tablePdf: (params) => ipcRenderer.invoke('export:table-pdf', params),
    },
    results: {
        dispatch:          (params) => ipcRenderer.invoke('results:dispatch', params),
        publish:           (params) => ipcRenderer.invoke('results:publish',  params),
        onPublishProgress: (cb)     => ipcRenderer.on('publish:progress', (_e, v) => cb(v)),
    },
    smtp: {
        save: (config) => ipcRenderer.invoke('settings:smtp:save', config),
        get:  ()       => ipcRenderer.invoke('settings:smtp:get'),
        test: (params) => ipcRenderer.invoke('settings:smtp:test', params),
    },
    receipts: {
        getPending:  ()       => ipcRenderer.invoke('receipts:get-pending'),
        getCount:    ()       => ipcRenderer.invoke('receipts:get-count'),
        approve:     (data)   => ipcRenderer.invoke('receipts:approve',  data),
        reject:      (data)   => ipcRenderer.invoke('receipts:reject',   data),
        onNew:       (cb)     => ipcRenderer.on('receipt:new', (_e, v)  => cb(v)),
    },
    // Phase 3.2: Sovereign Portal (Nexus Mask Architecture)
    portal: {
        getInfo: () => ipcRenderer.invoke('portal:get-info'),
    },
    // ── Admin Authentication (The Vault) ──────────────────────────────────
    auth: {
        getAdmins:  ()       => ipcRenderer.invoke('auth:get-admins'),
        verifyPin:  (data)   => ipcRenderer.invoke('auth:verify-pin', data),
        unlock:     ()       => ipcRenderer.send('auth:unlock'),
        lock:       ()       => ipcRenderer.send('auth:lock'),
        getSession: ()       => ipcRenderer.invoke('auth:get-session'),
        logout:     ()       => ipcRenderer.invoke('auth:logout'),
        getAuditLogs:()      => ipcRenderer.invoke('auth:get-audit-logs'),
        forgotPassword: (data)=> ipcRenderer.invoke('auth:forgot-password', data),
        verifyOtpLogin: (data)=> ipcRenderer.invoke('auth:verify-otp-login', data),
        getAdminProfile: ()  => ipcRenderer.invoke('auth:get-admin-profile'),
        updateAdminProfile: (data) => ipcRenderer.invoke('auth:update-admin-profile', data),
        setupTotp:       ()  => ipcRenderer.invoke('auth:setup-totp'),
        verifyTotp:      (data) => ipcRenderer.invoke('auth:verify-totp', data),
        disableTotp:     (data) => ipcRenderer.invoke('auth:disable-totp', data),
    },
    // ── Fee Structure Management ───────────────────────────────────────
    feeStructure: {
        getAll:      (params) => ipcRenderer.invoke('fee-structure:get-all',       params),
        upsertItem:  (data)   => ipcRenderer.invoke('fee-structure:upsert-item',   data),
        deleteItem:  (id)     => ipcRenderer.invoke('fee-structure:delete-item',   id),
        applyToClass:(data)   => ipcRenderer.invoke('fee-structure:apply-to-class',data),
        getAdjustments: (params) => ipcRenderer.invoke('fee-structure:get-adjustments', params),
        addAdjustment:  (data)   => ipcRenderer.invoke('fee-structure:add-adjustment',  data),
        deleteAdjustment:(id)    => ipcRenderer.invoke('fee-structure:delete-adjustment',id),
    },
    // ── Phase 8: Optional Fees & Multi-Bank Routing ───────────────────
    feeExtras: {
        getAll:                  (params) => ipcRenderer.invoke('fee-extras:get-all',                   params),
        upsert:                  (data)   => ipcRenderer.invoke('fee-extras:upsert',                    data),
        delete:                  (data)   => ipcRenderer.invoke('fee-extras:delete',                    data),
        getSelections:           (params) => ipcRenderer.invoke('fee-extras:get-selections',            params),
        toggleSelection:         (data)   => ipcRenderer.invoke('fee-extras:toggle-selection',          data),
        getOrders:               (params) => ipcRenderer.invoke('fee-extras:get-orders',                params),
        markFulfilled:           (data)   => ipcRenderer.invoke('fee-extras:mark-fulfilled',            data),
        getAvailableForClass:    (params) => ipcRenderer.invoke('fee-extras:get-available-for-class',     params),
        getStudentExtrasSummary: (params) => ipcRenderer.invoke('fee-extras:get-student-extras-summary', params),
        addStudentExtra:         (data)   => ipcRenderer.invoke('fee-extras:add-student-extra',          data),
        removeStudentExtra:      (data)   => ipcRenderer.invoke('fee-extras:remove-student-extra',       data),
        createMasterExtra:       (data)   => ipcRenderer.invoke('fee-extras:create-master-extra',        data),
    },
    // ── Message Queue (WhatsApp bulk send) ───────────────────────────
    queue: {
        getStatus:   ()       => ipcRenderer.invoke('queue:get-status'),
        onProgress:  (cb)     => ipcRenderer.on('queue:progress', (_e, v) => cb(v)),
    },
    // ── CBT Engine ───────────────────────────────────────────────────
    cbt: {
        getBanks:       ()       => ipcRenderer.invoke('cbt:get-banks'),
        createBank:     (data)   => ipcRenderer.invoke('cbt:create-bank', data),
        getQuestions:   (bankId) => ipcRenderer.invoke('cbt:get-questions', bankId),
        addQuestion:    (data)   => ipcRenderer.invoke('cbt:add-question', data),
        bulkImport:     (data)   => ipcRenderer.invoke('cbt:bulk-import-questions', data),
        bulkSetBankMarks: (data) => ipcRenderer.invoke('cbt:bulk-set-bank-marks', data),
        getExams:       ()       => ipcRenderer.invoke('cbt:get-exams'),
        deployExam:     (data)   => ipcRenderer.invoke('cbt:deploy-exam', data),
        getBatches:     (examId) => ipcRenderer.invoke('cbt:get-batches', examId),
        createBatch:    (data)   => ipcRenderer.invoke('cbt:create-batch', data),
        updateBatchStatus: (data)=> ipcRenderer.invoke('cbt:update-batch-status', data),
        activateAllBatches: (examId) => ipcRenderer.invoke('cbt:activate-all-batches', examId),
        importExternalCandidates: (data) => ipcRenderer.invoke('cbt:import-external-candidates', data),
        generateTokens: (data)   => ipcRenderer.invoke('cbt:generate-tokens', data),
        getTokens:      (examId) => ipcRenderer.invoke('cbt:get-tokens', examId),
        addExpansionKey: (data)  => ipcRenderer.invoke('cbt:add-expansion-key', data),
        getExternalBalance: ()   => ipcRenderer.invoke('cbt:get-external-balance'),
        getSystemSettings: ()    => ipcRenderer.invoke('cbt:get-system-settings'),
        saveSystemSetting: (data)=> ipcRenderer.invoke('cbt:save-system-setting', data),
        finalizePromotionalExam: (data) => ipcRenderer.invoke('cbt:finalize-promotional-exam', data),
        getStudentsForClass: (data) => ipcRenderer.invoke('cbt:get-students-for-class', data),
        scholarExtract: (data)   => ipcRenderer.invoke('cbt:scholar-extract', data),
        installNexPack: (data)   => ipcRenderer.invoke('cbt:install-nexpack', data),
        deleteBank:     (data)   => ipcRenderer.invoke('cbt:delete-bank', data),
        deleteQuestion: (data)   => ipcRenderer.invoke('cbt:delete-question', data),
        deleteExam:     (data)   => ipcRenderer.invoke('cbt:delete-exam', data),
        updateExam:     (data)   => ipcRenderer.invoke('cbt:update-exam', data),
        updateBank:     (data)   => ipcRenderer.invoke('cbt:update-bank', data),
        updateQuestion: (data)   => ipcRenderer.invoke('cbt:update-question', data),
        dispatchPulseNotifications: (data) => ipcRenderer.invoke('cbt:dispatch-pulse-notifications', data),
        autoScheduleBatches: (data) => ipcRenderer.invoke('cbt:auto-schedule-batches', data),
    },
    // ── Attendance Engine (V2.3 + Compliance Monitor) ─────────────────────
    attendance: {
        getSettings:                    ()     => ipcRenderer.invoke('attendance:get-settings'),
        saveSettings:                   (data) => ipcRenderer.invoke('attendance:save-settings', data),
        getMonitorFilters:              ()     => ipcRenderer.invoke('attendance:get-monitor-filters'),
        getMonitoringDashboard:         (data) => ipcRenderer.invoke('attendance:get-monitoring-dashboard', data),
        getClassDailyMonitoring:        (data) => ipcRenderer.invoke('attendance:get-class-daily-monitoring', data),
        getSubjectAttendanceMonitoring: (data) => ipcRenderer.invoke('attendance:get-subject-attendance-monitoring', data),
        saveSubjectAttendance:          (data) => ipcRenderer.invoke('attendance:save-subject-attendance', data),
        getSubjectAttendance:           (data) => ipcRenderer.invoke('attendance:get-subject-attendance', data),
        getSubjectAgg:                  (data) => ipcRenderer.invoke('attendance:get-subject-agg', data),
        getTruancyFlags:                (data) => ipcRenderer.invoke('attendance:get-truancy-flags', data),
        getTruancyReport:               (data) => ipcRenderer.invoke('attendance:get-truancy-report', data),
        dismissTruancyFlag:             (data) => ipcRenderer.invoke('attendance:dismiss-truancy-flag', data),
    },
    // ── Subject Consistency Engine ───────────────────────────────────────
    subjects: {
        getCanonicalList:      ()           => ipcRenderer.invoke('subjects:get-canonical-list'),
        getCustomList:         ()           => ipcRenderer.invoke('subjects:get-custom-list'),
        addToCanonical:        (args)       => ipcRenderer.invoke('subjects:add-to-canonical', args),
        deleteCustom:          (args)       => ipcRenderer.invoke('subjects:delete-custom', args),
        getClassSubjects:      (args)       => ipcRenderer.invoke('subjects:get-class-subjects', args),
        getSyncWarnings:       ()           => ipcRenderer.invoke('subjects:get-sync-warnings'),
        clearSyncWarnings:     ()           => ipcRenderer.invoke('subjects:clear-sync-warnings'),
    },
    // ── Asset Clearing ────────────────────────────────────────────────────
    assets: {
        clear: (params) => ipcRenderer.invoke('assets:clear', params),
    },
    // ── Student Directory Settings ────────────────────────────────────────
    students: {
        getSettings:    ()     => ipcRenderer.invoke('students:get-settings'),
        saveSettings:   (data) => ipcRenderer.invoke('students:save-settings', data),
        getGrades:      (data) => ipcRenderer.invoke('get-student-grades',     data),
        saveGrades:     (data) => ipcRenderer.invoke('save-student-grades',    data),
        validateCSV:    (data) => ipcRenderer.invoke('students:validate-csv',  data),
        getCount:       ()     => ipcRenderer.invoke('students:get-count'),
        // Phase 7: Soft-deactivation (Manager+) — pass { studentId, is_active: bool }
        deactivate:     (data) => ipcRenderer.invoke('student:deactivate',     data),
        // Phase 1: Soft-exit lifecycle archive (Manager+)
        archive:        (data) => ipcRenderer.invoke('student:archive',        data),
    },
    // ── Phase 7: Teacher Directory Management ────────────────────────────
    teachers: {
        // Soft-deactivation (Manager+) — pass { teacherId, is_active: bool }
        deactivate: (data) => ipcRenderer.invoke('teacher:deactivate', data),
        // Phase 1: Soft-exit lifecycle archive (Manager+)
        archive:    (data) => ipcRenderer.invoke('teacher:archive',    data),
    },
    // ── Generic bridge (Guardian Shield, etc.) ───────────────────────
    invoke: (channel, data)  => ipcRenderer.invoke(channel, data),
    send:   (channel, data)  => ipcRenderer.send(channel, data),
    on:     (channel, cb)    => {
        const handler = (_event, value) => cb(value);
        ipcRenderer.on(channel, handler);
        return () => ipcRenderer.removeListener(channel, handler);
    },
    off:    (channel, cb)    => ipcRenderer.removeListener(channel, cb),
    openExternal: (url)      => ipcRenderer.send('shell:openExternal', url),
    checkVersionUpdate: (opts) => ipcRenderer.invoke('system:check-version-update', opts),
    fetchAds:     ()         => ipcRenderer.invoke('fetch-ads'),
    // ── Admin Management ──────────────────────────────────────────────
    getAdmins:    ()     => ipcRenderer.invoke('auth:get-admins'),
    createAdmin:  (data) => ipcRenderer.invoke('auth:create-admin', data),
    deleteAdmin:  (data) => ipcRenderer.invoke('auth:delete-admin', data),

    // ── License management ────────────────────────────────────────────
    license: {
        importFile:     ()     => ipcRenderer.invoke('license:import'),
        activateOnline: ()     => ipcRenderer.invoke('license:activate-online'),
        getStatus:      ()     => ipcRenderer.invoke('license:get-status'),
        refresh:        ()     => ipcRenderer.invoke('license:refresh'),
        relaunch:       ()     => ipcRenderer.invoke('app:relaunch'),
        onStatus:       (cb)   => ipcRenderer.on('license-status', (_e, v) => cb(v)),
    },

    // ── System shell / external links ───────────────────────────────
    shell: {
        openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
    },

    // ── Portal slug ───────────────────────────────────────────────────
    slug: {
        checkAvailability: (slug) => ipcRenderer.invoke('slug:check-availability', slug),
    },


    // ── Auto-updater (Phase 9 hardened) ───────────────────────────────
    updater: {
        check:         ()    => ipcRenderer.invoke('updater:check'),
        install:       ()    => ipcRenderer.invoke('updater:install'),
        // Gap 2: canonical event is now update:ready only (main.js no longer dual-emits)
        onReady:       (cb)  => ipcRenderer.on('update:ready',     (_e, v) => cb(v)),
        // legacy alias so UpdateBanner.tsx onUpdateReady still works
        onUpdateReady: (cb)  => ipcRenderer.on('update:ready',     (_e, v) => cb(v)),
        onAvailable:   (cb)  => ipcRenderer.on('update-available', (_e, v) => cb(v)),
        onProgress:    (cb)  => ipcRenderer.on('update-progress',  (_e, v) => cb(v)),
        onError:       (cb)  => ipcRenderer.on('update-error',     (_e, v) => cb(v)),
        // Gap 3: fires when checkForUpdates finds nothing new
        onNone:        (cb)  => ipcRenderer.on('update:none',      (_e, v) => cb(v)),
        // Gap 5: renderer calls this once mounted so main can re-emit any pending update:ready
        notifyReady:   ()    => ipcRenderer.send('renderer:ready'),
    },

    // ── Phase 10: ILS (Individualized Learning System) ────────────────
    ils: {
        getClassType:      (className, classArm)     => ipcRenderer.invoke('ils:get-class-type', className, classArm),
        setClassType:      (payload)                  => ipcRenderer.invoke('ils:set-class-type', payload),
        checkClassRecords: (className)               => ipcRenderer.invoke('ils:check-class-records', className),
        insertPacScore:    (data)                    => ipcRenderer.invoke('ils:insert-pac-score', data),
        getPacScores:      (studentId)               => ipcRenderer.invoke('ils:get-pac-scores', studentId),
        getVerseCount:     (studentId)               => ipcRenderer.invoke('ils:get-verse-count', studentId),
        setVerseCount:     (studentId, count)        => ipcRenderer.invoke('ils:set-verse-count', { studentId, count }),
        getArmTypes:       (className)               => ipcRenderer.invoke('ils:get-arm-types', className),
        setArmType:        (payload)                 => ipcRenderer.invoke('ils:set-arm-type', payload),
    },

    // ── School-wide Settings ──────────────────────────────────────────
    schoolSettings: {
        getTeacherScope: ()      => ipcRenderer.invoke('settings:get-teacher-scope'),
        setTeacherScope: (scope) => ipcRenderer.invoke('settings:set-teacher-scope', scope),
    },

    // ── Standalone Pack ───────────────────────────────────────────────
    standalone: {
        getDevices: () => ipcRenderer.invoke('standalone:get-devices'),
        revokeDevice: (data) => ipcRenderer.invoke('standalone:revoke-device', data),
    },

    // ── Phase 3B: Rollover Engine ─────────────────────────────────────
    rollover: {
        sessionPreview: ()        => ipcRenderer.invoke('app:rollover-session-preview'),
        session:        (payload) => ipcRenderer.invoke('app:rollover-session', payload),
        byClass:        (payload) => ipcRenderer.invoke('app:rollover-class', payload),
        students:       (payload) => ipcRenderer.invoke('app:rollover-students', payload),
        student:        (payload) => ipcRenderer.invoke('app:rollover-student', payload),
    },

    // ── Grade Audit Trail ─────────────────────────────────────────────
    grades: {
        getAuditLogs: (opts) => ipcRenderer.invoke('grades:get-audit-logs', opts),
    },

    // ── Phase 1: Historical Archive & Purge Eligibility ───────────────
    archive: {
        discoverLegacy:      ()     => ipcRenderer.invoke('archive:discover-legacy'),
        backfillTerm:        (data) => ipcRenderer.invoke('archive:backfill-term', data),
        getPurgeEligibility: (data) => ipcRenderer.invoke('archive:get-purge-eligibility', data),
        listTermCalendars:   ()     => ipcRenderer.invoke('archive:list-term-calendars'),
        isTermClosed:        (data) => ipcRenderer.invoke('archive:is-term-closed', data),
    },

    // ── Phase 4: Historical Analytics & Longitudinal Queries ──────────
    analytics: {
        listSessionsTerms:     ()       => ipcRenderer.invoke('analytics:list-sessions-terms'),
        getOverview:           (params) => ipcRenderer.invoke('analytics:get-overview', params),
        searchStudents:        (params) => ipcRenderer.invoke('analytics:search-students', params),
        getStudentHistory:     (params) => ipcRenderer.invoke('analytics:get-student-history', params),
        getStudentSubjectZoom: (params) => ipcRenderer.invoke('analytics:get-student-subject-zoom', params),
        searchTeachers:        (params) => ipcRenderer.invoke('analytics:search-teachers', params),
        getTeacherHistory:     (params) => ipcRenderer.invoke('analytics:get-teacher-history', params),
        getClassCohort:        (params) => ipcRenderer.invoke('analytics:get-class-cohort', params),
    },
};


// Expose under both names — legacy code uses electronAPI, new code (lock.html etc.) uses nexusAPI
contextBridge.exposeInMainWorld('electronAPI', nexusAPI);
contextBridge.exposeInMainWorld('nexusAPI', nexusAPI);

