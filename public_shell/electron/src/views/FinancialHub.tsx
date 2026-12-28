import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useClassArms } from '../hooks/useClassArms';
import { Combobox } from '../components/Combobox';
import { StudentSearchPicker, SearchableStudent } from '../components/StudentSearchPicker';
import { generateSessionsList } from '../lib/sessions';
import { useTermConfig } from '../hooks/useTermConfig';
import { applyInlineEdit, validatePaymentInput, validateRefundInput, validateBankAccounts } from '../lib/financialUtils';
import { SetupGuardModal } from '../components/SetupGuardModal';
import { CSVReviewModal } from '../components/CSVReviewModal';
import { useExportPdf } from '../lib/useExportPdf';

// ── Interfaces ────────────────────────────────────────────────────────────────
interface RosterRow {
  student_id: string;
  name: string;
  class_name: string;
  total_billed: number;
  term_billed?: number;
  prior_arrears?: number;
  total_paid: number;
  balance: number;
  prior_balance?: number;
  is_staff_child?: number | boolean;
  status: 'cleared' | 'partial' | 'unpaid';
  next_due_date: string;
}
interface FeeStructureItem {
  id: number;
  class_name: string;
  item_name: string;
  term: string;
  amount: number;
}
interface FeeAdjustment {
  id: number;
  student_id: string;
  student_name: string;
  class_name: string;
  adjustment_type: string;
  description: string;
  amount: number;
  approved_by: string;
  created_at: string;
}
interface Receipt {
  id: number;
  student_id: string;
  student_name: string;
  class_name: string;
  submitted_via: string;
  extracted_amount: number;
  extracted_reference: string;
  extracted_payer_name: string;
  name_match_score: number | null;
  created_at: string;
  file_type: string;
  file_data_b64: string;
  pdf_raw_text: string | null;
  term: string;
  academic_session: string;
}
interface BankAccount   { id?: number; bank: string; number: string; name: string; paystack_verified?: boolean; bank_code?: string | null; subaccount_code?: string | null; }
interface InstallPlan   { label: string; percent: number; }

// ── Helpers ───────────────────────────────────────────────────────────────────
const STATUS_CONFIG = {
  cleared: { label: 'Cleared', color: '#4CAF50', bg: 'rgba(76,175,80,0.12)'  },
  partial:  { label: 'Partial', color: '#FFC107', bg: 'rgba(255,193,7,0.12)'  },
  unpaid:   { label: 'Unpaid',  color: '#FF5252', bg: 'rgba(255,82,82,0.12)'  },
};
const PAY_LABELS: Record<string, string> = {
  cash: '💵 Cash', transfer: '🏦 Transfer', pos: '💳 POS', bank_teller: '🧾 Bank Teller',
};
const ADJ_EMOJI: Record<string, string> = {
  scholarship:'🎓', waiver:'✋', owner_grant:'🏫', bursary:'💼', discount:'🏷️',
};
const fmt = (n: number | null | undefined) =>
  Number(n || 0).toLocaleString('en-NG', { minimumFractionDigits: 0 });
const fmtDate = (iso: string | null | undefined) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
};
const PAGE_SIZE = 15;

// ── Label helper (V1 ph-label) ────────────────────────────────────────────────
const Lbl: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <label className="ph-label">{children}</label>
);

const splitClass = (selected: string, configs: { hierarchy_class: string }[]) => {
  const safeConfigs = Array.isArray(configs) ? configs : [];
  const sorted = [...safeConfigs].sort((a, b) => b.hierarchy_class.length - a.hierarchy_class.length);
  for (const conf of sorted) {
    const prefix = conf.hierarchy_class;
    if (selected === prefix) {
      return { class_name: prefix, class_arm: '' };
    }
    if (selected.startsWith(prefix + ' ')) {
      return { class_name: prefix, class_arm: selected.substring(prefix.length + 1).trim() };
    }
  }
  const lastSpace = selected.lastIndexOf(' ');
  if (lastSpace > -1) {
    return {
      class_name: selected.substring(0, lastSpace).trim(),
      class_arm: selected.substring(lastSpace + 1).trim()
    };
  }
  return { class_name: selected, class_arm: '' };
};

// PaystackBankSelect helper component
function PaystackBankSelect({ value, onChange }: { value: string; onChange: (name: string, code: string) => void }) {
  const [banks, setBanks] = useState<{ name: string; code: string }[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const fetchBanks = async () => {
      if (!window.electronAPI?.fees?.getBanks) return;
      setLoading(true);
      try {
        const res = await window.electronAPI.fees.getBanks();
        if (Array.isArray(res)) {
          setBanks(res.map((b: any) => ({ name: b.name, code: b.code })));
        }
      } catch (err) {
        console.error('Failed to load Paystack banks:', err);
      } finally {
        setLoading(false);
      }
    };
    fetchBanks();
  }, []);

  return (
    <select
      value={value}
      onChange={e => {
        const selectedCode = e.target.value;
        const selectedBank = banks.find(b => b.code === selectedCode);
        if (selectedBank) {
          onChange(selectedBank.name, selectedBank.code);
        }
      }}
      className="modern-input"
      style={{ width: '100%', fontSize: '11px', padding: '6px 10px' }}
    >
      <option value="">{loading ? "Loading..." : "Select Bank"}</option>
      {banks.map(b => (
        <option key={b.code} value={b.code}>{b.name}</option>
      ))}
    </select>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// FinancialHub
// ═══════════════════════════════════════════════════════════════════════════════
export function FinancialHub() {
  const { fullList, configs } = useClassArms();
  const { termsList } = useTermConfig();
  const Swal       = (window as any).Swal;

  // ── Active tab ────────────────────────────────────────────────────────────
  const [activeTab, setActiveTab] = useState<'dashboard'|'roster'|'arrears'|'structure'|'adjustments'|'receipts'|'online-payments'|'import'|'optional-orders'|'student-extras'|'pulse-reports'>('roster');

  // ── Arrears (Previous Debts) & School Policies state ──────────────────────
  const [arrearsRows, setArrearsRows] = useState<any[]>([]);
  const [arrearsKpis, setArrearsKpis] = useState({ total_brought_forward: 0, total_recovered: 0, total_remaining: 0, owing_count: 0 });
  const [arrearsLoading, setArrearsLoading] = useState(false);
  const [arrearsSearch, setArrearsSearch] = useState('');
  const [arrearsModalOpen, setArrearsModalOpen] = useState(false);
  const [arrearsForm, setArrearsForm] = useState<{ student_id: string; name: string; amount: string; note: string }>({ student_id: '', name: '', amount: '', note: '' });
  const [selectedArrearsStudent, setSelectedArrearsStudent] = useState<SearchableStudent | null>(null);
  const [savingArrears, setSavingArrears] = useState(false);
  const [policyAllocationMode, setPolicyAllocationMode] = useState<'pro_rata'|'priority_waterfall'>('pro_rata');
  const [policyStaffEnabled, setPolicyStaffEnabled] = useState(false);
  const [policyStaffDiscountPct, setPolicyStaffDiscountPct] = useState('0');
  const [policyStaffExemptPtf, setPolicyStaffExemptPtf] = useState(true);
  const [policyAllowArrears, setPolicyAllowArrears] = useState(true);

  // ── Fee Pulse Audit Reports State ──────────────────────────────────────────
  const [pulseBatches, setPulseBatches] = useState<any[]>([]);
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(null);
  const [selectedBatchDetails, setSelectedBatchDetails] = useState<any | null>(null);
  const [loadingBatches, setLoadingBatches] = useState<boolean>(false);
  const [loadingBatchDetails, setLoadingBatchDetails] = useState<boolean>(false);
  const [pulseStatusFilter, setPulseStatusFilter] = useState<string>('ALL');
  const [pulseSearch, setPulseSearch] = useState<string>('');
  const [retryingBatchId, setRetryingBatchId] = useState<string | null>(null);

  // ── Session/Term ──────────────────────────────────────────────────────────
  const [sessions,        setSessions]        = useState<string[]>([]);
  const [selectedSession, setSelectedSession] = useState('');
  const [selectedTerm,    setSelectedTerm]    = useState('First Term');
  const [dbSummary, setDbSummary] = useState<{
    outstanding: number;
    prior_outstanding?: number;
    cleared: number;
    partial: number;
    unpaid: number;
    total: number;
    gross_billed?: number;
    total_billed?: number;
    total_paid?: number;
    manual_paid?: number;
    online_paid?: number;
    total_adjustments?: number;
    net_billable?: number;
    bucket_breakdown?: {
      prior_arrears?: { billed: number; collected: number; outstanding: number };
      tuition: { billed: number; collected: number; outstanding: number };
      ptf: { billed: number; collected: number; outstanding: number };
      pacs: { billed: number; collected: number; outstanding: number };
      online?: { prior_arrears?: number; tuition: number; ptf: number; pacs: number };
    };
  } | null>(null);
  const [bucketViewMode, setBucketViewMode] = useState<'all' | 'online'>('all');
  const [searchVal, setSearchVal] = useState('');
  const [adjMatchedStudents, setAdjMatchedStudents] = useState<{ id: string; name: string; class_name: string }[]>([]);

  // ── Roster ────────────────────────────────────────────────────────────────
  const [roster,        setRoster]        = useState<RosterRow[]>([]);
  const [totalCount,    setTotalCount]    = useState(0);
  const [rosterPage,    setRosterPage]    = useState(0);
  const [statusFilter,  setStatusFilter]  = useState('all');
  const [searchQuery,   setSearchQuery]   = useState('');
  const [classFilter,   setClassFilter]   = useState('All Classes');
  const [loading,       setLoading]       = useState(false);
  const [pendingEdits,  setPendingEdits]  = useState<Record<string, Partial<RosterRow>>>({});

  // Session/term/class refs — needed for callbacks that fire after state updates
  const sessionRef     = useRef('');
  const termRef        = useRef('First Term');
  const classFilterRef = useRef('All Classes');

  // ── Global PDF export hook ────────────────────────────────────────────────
  const { exportTablePdf, exporting: exportingPdf } = useExportPdf();

  // Derived class list from useClassArms — includes arms (e.g. "JSS 1 Gold", "SSS 2 Science")
  const uniqueClasses = useMemo(() => Array.isArray(fullList) ? [...fullList].sort() : [], [fullList]);

  // ── Fee Structure ─────────────────────────────────────────────────────────
  const [structClass,   setStructClass]   = useState('');
  const [structTerm,    setStructTerm]    = useState('All Terms');
  const [structItems,   setStructItems]   = useState<FeeStructureItem[]>([]);
  const [loadingStruct, setLoadingStruct] = useState(false);
  const [newName,       setNewName]       = useState('');
  const [newTerm,       setNewTerm]       = useState('All Terms');
  const [newAmount,     setNewAmount]     = useState('');
  const [addingItem,    setAddingItem]    = useState(false);
  const [applyingFs,    setApplyingFs]    = useState(false);

  // ── Adjustments ───────────────────────────────────────────────────────────
  const [adjustments,   setAdjustments]   = useState<FeeAdjustment[]>([]);
  const [loadingAdj,    setLoadingAdj]    = useState(false);
  const [isAdjOpen,     setIsAdjOpen]     = useState(false);
  const [adjClass,      setAdjClass]      = useState('');
  const [adjStudentStr, setAdjStudentStr] = useState('');
  const [adjStudentId,  setAdjStudentId]  = useState('');
  const [adjType,       setAdjType]       = useState('scholarship');
  const [adjAmount,     setAdjAmount]     = useState('');
  const [adjDesc,       setAdjDesc]       = useState('');
  const [applyingAdj,   setApplyingAdj]   = useState(false);

  // ── Receipts ──────────────────────────────────────────────────────────────
  const [receipts,     setReceipts]     = useState<Receipt[]>([]);
  const [receiptBadge, setReceiptBadge] = useState(0);
  const [lightbox,     setLightbox]     = useState<{ type: 'image'|'pdf'; src: string }|null>(null);
  // Approve modal
  const [approveR,       setApproveR]       = useState<Receipt|null>(null);
  const [approveAmt,     setApproveAmt]     = useState('');
  const [approveMethod,  setApproveMethod]  = useState('transfer');
  const [approveRef,     setApproveRef]     = useState('');
  const [approveTerm,    setApproveTerm]    = useState('First Term');
  const [approveSession, setApproveSession] = useState('');
  const [approveNote,    setApproveNote]    = useState('');
  const [approvingR,     setApprovingR]     = useState(false);
  // Reject modal
  const [rejectR,      setRejectR]      = useState<Receipt|null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectingR,   setRejectingR]   = useState(false);

  // ── Record Payment (Diamond) ──────────────────────────────────────────────
  const [payStudent,   setPayStudent]   = useState<{ id: string; name: string; total_billed?: number; term_billed?: number; prior_arrears?: number; total_paid?: number; balance?: number; prior_balance?: number; is_staff_child?: boolean; class_name?: string }|null>(null);
  const [payAmount,    setPayAmount]    = useState('');
  const [payMethod,    setPayMethod]    = useState('cash');
  const [payRef,       setPayRef]       = useState('');
  const [payNote,      setPayNote]      = useState('');
  const [recordingPay, setRecordingPay] = useState(false);
  const [botLive,      setBotLive]      = useState(false);   // WhatsApp bot ready at modal open?
  const [sendReceipt,  setSendReceipt]  = useState(false);   // admin's choice — send receipt?
  const [holdAdvanceExcess, setHoldAdvanceExcess] = useState(true);
  const [advanceTargetTerm, setAdvanceTargetTerm] = useState('Second Term');
  const [advanceBalance,    setAdvanceBalance]    = useState<{ total_available: number; advances: any[] }>({ total_available: 0, advances: [] });
  const [applyingAdvance,   setApplyingAdvance]   = useState(false);


  // ── Ledger (Diamond) ──────────────────────────────────────────────────────
  const [ledgerStudent, setLedgerStudent] = useState<{ id: string; name: string }|null>(null);
  const [ledgerTx,      setLedgerTx]      = useState<any[]>([]);
  const [loadingLedger, setLoadingLedger] = useState(false);

  // ── Refund & Receipts Modal States ─────────────────────────────────────────
  const [refundTarget, setRefundTarget] = useState<{ studentId: string; txRef: string; amount: number; maxAmount: number }|null>(null);
  const [refundAmt, setRefundAmt] = useState('');
  const [refundReason, setRefundReason] = useState('');
  const [submittingRefund, setSubmittingRefund] = useState(false);

  const [receiptTarget, setReceiptTarget] = useState<{ studentId: string; txRef: string; txId?: number; isOnline: boolean }|null>(null);
  const [sendingReceipt, setSendingReceipt] = useState(false);
  const [printingReceipt, setPrintingReceipt] = useState(false);

  // ── Settings panel ────────────────────────────────────────────────────────
  const [settingsOpen,     setSettingsOpen]     = useState(false);
  const [reminder1,        setReminder1]        = useState('');
  const [reminder2,        setReminder2]        = useState('');
  const [clearScope,       setClearScope]       = useState<'term'|'session'|'all'>('term');
  const [clearingData,     setClearingData]     = useState(false);
  const [bankAccounts,     setBankAccounts]     = useState<BankAccount[]>([{ bank:'',number:'',name:'' }]);
  const [activeBankAccountId, setActiveBankAccountId] = useState<number|null>(null);
  const [installPlans,     setInstallPlans]     = useState<InstallPlan[]>([{ label:'', percent:0 }]);
  const [allowManualPayments, setAllowManualPayments] = useState(true);
  const [allowCustomPayments, setAllowCustomPayments] = useState(true);
  const [allowManualReceipts, setAllowManualReceipts] = useState(false);
  const [gateEnabled,      setGateEnabled]      = useState(true);
  const [gateMode,         setGateMode]         = useState<'any'|'fixed'|'percent'>('fixed');
  const [gateThreshold,    setGateThreshold]    = useState('');
  const [shieldEnabled,    setShieldEnabled]    = useState(false);
  const [shieldMode,       setShieldMode]       = useState<'warn'|'watermark'|'block'>('warn');
  const [fallbackEmail,    setFallbackEmail]    = useState('');
  const [savingSettings,   setSavingSettings]   = useState(false);

  // ── UI indicator ──────────────────────────────────────────────────────────
  const [indicator,     setIndicator]     = useState<{ text:string; color:string }|null>(null);
  const [dispatchPulse, setDispatchPulse] = useState(false);

  // ── Fee CSV Import state ──────────────────────────────────────────────────
  const [csvImportStatus, setCsvImportStatus] = useState<Record<string, { loading: boolean; result: string | null }>>({
    structure:  { loading: false, result: null },
    payment:    { loading: false, result: null },
    adjustment: { loading: false, result: null },
    arrears:    { loading: false, result: null },
  });

  // ── Setup Guard & CSV Review states ───────────────────────────────────────
  const [setupGuardOpen, setSetupGuardOpen] = useState(false);
  const [setupGuardStep, setSetupGuardStep] = useState('');
  const [setupGuardMessage, setSetupGuardMessage] = useState('');
  const [csvReviewOpen, setCsvReviewOpen] = useState(false);
  const [csvReviewResult, setCsvReviewResult] = useState<any>(null);
  const [pendingFeeCSV, setPendingFeeCSV] = useState<{ file: any; type: 'structure'|'payment'|'adjustment'|'arrears' } | null>(null);

  // ── Phase 7: Online Payment Sessions ─────────────────────────────────────
  const [paymentSessions,     setPaymentSessions]     = useState<any[]>([]);
  const [loadingSessions,     setLoadingSessions]     = useState(false);
  const [sessionsFilter,      setSessionsFilter]      = useState<'all'|'pending'|'settled'|'failed'>('all');
  const [markingSessionId,    setMarkingSessionId]    = useState<number|null>(null);

  // ── Phase 7: Reversal state ───────────────────────────────────────────────
  const [reversalTarget,   setReversalTarget]   = useState<{ txId: number; studentId: string; amount: number; ref: string } | null>(null);
  const [reversalReason,   setReversalReason]   = useState('');
  const [reversingTx,      setReversingTx]      = useState(false);

  // ── Phase 7: Recovery Pulse dry-run ──────────────────────────────────────
  const [pulsePreview,     setPulsePreview]     = useState<any>(null);
  const [pulseLoading,     setPulseLoading]     = useState(false);
  const [dispatchingPulse, setDispatchingPulse] = useState(false);

  // ── Phase 8: Extras Manager state ────────────────────────────────────────
  const [extras,           setExtras]           = useState<any[]>([]);
  const [loadingExtras,    setLoadingExtras]    = useState(false);
  const [extrasOpen,       setExtrasOpen]       = useState(false);
  const [newExtraName,     setNewExtraName]     = useState('');
  const [newExtraAmount,   setNewExtraAmount]   = useState('');
  const [newExtraTerm,     setNewExtraTerm]     = useState('All Terms');
  const [newExtraBankId,   setNewExtraBankId]   = useState<number|null>(null);
  const [newExtraClass,    setNewExtraClass]    = useState<string>('All Classes');
  const [addingExtra,      setAddingExtra]      = useState(false);
  // ── Phase 8: Roster row expand (student extras) ───────────────────────────
  const [expandedStudentId,  setExpandedStudentId]  = useState<string|null>(null);
  const [studentExtrasCache, setStudentExtrasCache] = useState<Record<string, any[]>>({});
  const [loadingStudentExtras, setLoadingStudentExtras] = useState(false);

  // ── Optional Payment Order Fulfillment Tracking State ───────────────────────
  const [optionalOrders,       setOptionalOrders]       = useState<any[]>([]);
  const [loadingOrders,        setLoadingOrders]        = useState(false);
  const [ordersClassFilter,    setOrdersClassFilter]    = useState('All Classes');
  const [ordersFulfillFilter,  setOrdersFulfillFilter]  = useState<string>('all');
  const [ordersSearch,         setOrdersSearch]         = useState('');
  const [markingOrderId,       setMarkingOrderId]       = useState<number|null>(null);

  // ── Student Extras Tab State ──────────────────────────────────────────────
  const [seSearch,          setSeSearch]          = useState('');
  const [seStudents,        setSeStudents]        = useState<any[]>([]);
  const [seSelectedStudent, setSeSelectedStudent] = useState<any | null>(null);
  const [seSummary,         setSeSummary]         = useState<any | null>(null);
  const [seLoadingSummary,  setSeLoadingSummary]  = useState(false);
  const [seAvailExtras,     setSeAvailExtras]     = useState<any[]>([]);
  const [seSelectedExtraId, setSeSelectedExtraId] = useState<number | null>(null);
  const [seAddingExtra,     setSeAddingExtra]     = useState(false);
  const [seRemovingId,      setSeRemovingId]      = useState<number | null>(null);
  const [seNewItem,         setSeNewItem]         = useState({ item_name: '', amount: '', class_name: 'All Classes', term: 'All Terms' });
  const [seShowNewForm,     setSeShowNewForm]     = useState(false);
  const [seCreatingItem,    setSeCreatingItem]    = useState(false);
  const [seCatalog,         setSeCatalog]         = useState<any[]>([]);
  const [seLoadingCatalog,  setSeLoadingCatalog]  = useState(false);


  const handleFeeCSV = (type: 'structure' | 'payment' | 'adjustment' | 'arrears') => {
    const api = (window as any).electronAPI;
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.csv';
    input.onchange = async (e: any) => {
      const file = e.target?.files?.[0];
      if (!file) return;
      setCsvImportStatus(prev => ({ ...prev, [type]: { loading: true, result: null } }));

      const listeners: Record<string, string> = {
        structure:  'onFeeStructureCSVLoaded',
        payment:    'onFeePaymentCSVLoaded',
        adjustment: 'onFeeAdjustmentCSVLoaded',
        arrears:    'onPriorArrearsCSVLoaded',
      };
      const senders: Record<string, string> = {
        structure:  'processFeeStructureCSV',
        payment:    'processFeePaymentCSV',
        adjustment: 'processFeeAdjustmentCSV',
        arrears:    'processPriorArrearsCSV',
      };

      api?.[listeners[type]]?.((res: { count: number; error: string | null; blocking?: any[]; warnings?: string[]; setupCheck?: any }) => {
        // ── Setup guard intercept ──
        if (res.error === 'SETUP_INCOMPLETE' || res.setupCheck) {
          const sc = res.setupCheck || {};
          setSetupGuardStep(sc.step || 'term');
          setSetupGuardMessage(sc.message || 'Complete setup before importing fee records.');
          setSetupGuardOpen(true);
          setCsvImportStatus(prev => ({ ...prev, [type]: { loading: false, result: null } }));
          return;
        }

        const blocking: any[] = res.blocking || [];
        const warnings: string[] = res.warnings || [];
        const msg = (res.error || blocking.length > 0)
          ? `❌ Error: ${res.error || `${blocking.length} conflicting row(s)`}`
          : `✅ ${res.count} row${res.count === 1 ? '' : 's'} imported successfully.`;
        setCsvImportStatus(prev => ({ ...prev, [type]: { loading: false, result: msg } }));

        const Swal = (window as any).Swal;
        if (Swal) {
          if (res.error || blocking.length > 0) {
            let htmlContent = '';
            if (res.error && res.error.startsWith('WRONG_TEMPLATE:')) {
              htmlContent = '<div style="font-size: 13px; color: #fca5a5;">Wrong file selected. Please use the official Nexus Fee CSV template.</div>';
            } else if (blocking && blocking.length > 0) {
              const issuesHtml = blocking.map((b: any) => `
                <div style="background: rgba(239, 68, 68, 0.12); border: 1px solid rgba(239, 68, 68, 0.3); padding: 8px 12px; border-radius: 6px; font-size: 12px; text-align: left; margin-bottom: 6px;">
                  <strong style="color: #f87171;">Row ${b.rowIndex || '?'}${b.field ? ` (${b.field})` : ''}:</strong> <span style="color: #fca5a5;">${b.reason || 'Invalid data value'}</span>
                </div>
              `).join('');

              htmlContent = `
                <div style="display: flex; flex-direction: column; gap: 8px; text-align: left;">
                  <p style="margin: 0 0 10px; font-size: 13px; color: #fca5a5; font-weight: 600;">
                    ${res.error || 'Import blocked due to conflicting or unregistered items.'}
                  </p>
                  <div style="font-size: 11px; font-weight: 700; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 4px;">
                    Conflicting / Unregistered Items (${blocking.length}):
                  </div>
                  <div style="max-height: 220px; overflow-y: auto; padding-right: 4px;">
                    ${issuesHtml}
                  </div>
                </div>
              `;
            } else {
              htmlContent = `<div style="font-size: 13px; color: #fca5a5; text-align: left;">${res.error}</div>`;
            }

            Swal.fire({
              title: 'Import Failed',
              html: htmlContent,
              icon: 'error',
              background: '#0b0f19',
              color: '#fff',
              confirmButtonColor: '#ef4444',
              width: blocking && blocking.length > 0 ? '540px' : '420px',
            });
          } else if (type === 'structure') {
            Swal.fire({
              title: 'Structure Imported!',
              html: `<p>${res.count} row${res.count === 1 ? '' : 's'} imported.</p><p style="margin-top:10px;font-size:13px;color:#94a3b8;">Next step: go to the <strong style="color:#00E5FF">Fee Structure</strong> tab, select a class, and click <strong style="color:#00E5FF">Apply to Class</strong> to bill students for this term.</p>`,
              icon: 'success',
              background: '#0b0f19',
              color: '#fff',
              confirmButtonColor: '#00E5FF'
            });
          } else {
            const warningNotice = warnings.length > 0
              ? `<div style="margin-top: 10px; font-size: 12px; color: #f59e0b;">⚠️ ${warnings.length} warning(s): ${warnings.join(', ')}</div>`
              : '';
            Swal.fire({
              title: 'Success!',
              html: `<div>${res.count} row${res.count === 1 ? '' : 's'} imported successfully.</div>${warningNotice}`,
              icon: 'success',
              background: '#0b0f19',
              color: '#fff',
              confirmButtonColor: '#00E5FF'
            });
          }
        }

        if (!res.error) {
          doLoadRoster(sessionRef.current, termRef.current, 0, searchQuery, statusFilter, classFilterRef.current);
        }
      });
      // ── Dry-run validation before sending ────────────────────────────────
      try {
        const csvTypeMap: Record<string, string> = {
          structure: 'fee-structure',
          payment: 'fee-payment',
          adjustment: 'fee-adjustment',
          arrears: 'prior-arrears',
        };
        const dryRun = await (window as any).nexusAPI?.validateCSVDryRun?.({ filePath: file.path, type: csvTypeMap[type] });
        if (dryRun && (dryRun.blocking?.length > 0 || dryRun.normalizable?.length > 0)) {
          setPendingFeeCSV({ file, type });
          setCsvReviewResult(dryRun);
          setCsvReviewOpen(true);
          setCsvImportStatus(prev => ({ ...prev, [type]: { loading: false, result: null } }));
          return;
        }
      } catch (err) {
        console.warn('Dry-run validation skipped:', err);
      }

      api?.[senders[type]]?.(file.path);
    };
    input.click();
  };
  const handleFeeCSVReviewAccept = () => {
    setCsvReviewOpen(false);
    if (!pendingFeeCSV) return;
    const { file, type } = pendingFeeCSV;
    setPendingFeeCSV(null);
    const api = (window as any).electronAPI;
    const senders: Record<string, string> = {
      structure: 'processFeeStructureCSV',
      payment: 'processFeePaymentCSV',
      adjustment: 'processFeeAdjustmentCSV',
      arrears: 'processPriorArrearsCSV',
    };
    setCsvImportStatus(prev => ({ ...prev, [type]: { loading: true, result: null } }));
    api?.[senders[type]]?.(file.path);
  };

  const showIndicator = useCallback((text: string, color = '#4CAF50') => {
    setIndicator({ text, color });
    setTimeout(() => setIndicator(null), 2500);
  }, []);

  // ═══════════════════════════════════════════════════════════════════════════
  // MOUNT — replicate feesInit exactly
  // ═══════════════════════════════════════════════════════════════════════════
  useEffect(() => {
    // 1. Build session list — unified with PrintHub, Dashboard, Classes
    const list = generateSessionsList();
    setSessions(list);

    const boot = async () => {
      if (!window.electronAPI) return;
      try {
        // 2. Load classes configuration (handled by useClassArms hook)
        if (fullList.length > 0) {
          setStructClass(fullList[0]);
        } else {
          setStructClass('JSS 1');
        }



        // 4. Resolve term config — exact V1 feesInit pattern
        const config = await window.electronAPI.getTermConfig();
        let initSession = list[0] || '';
        let initTerm    = 'First Term';
        if (config?.academic_session) initSession = config.academic_session;
        if (config?.term)             initTerm    = config.term;

        setSelectedSession(initSession);
        setSelectedTerm(initTerm);
        sessionRef.current = initSession;
        termRef.current    = initTerm;

        // 5. Load bank accounts and settings for bank routing dropdowns
        try {
          if (window.electronAPI?.fees?.getSettings) {
            const settingsRes = await window.electronAPI.fees.getSettings();
            if (settingsRes?.ok) {
              if (settingsRes.data?.bank_accounts) {
                setBankAccounts(settingsRes.data.bank_accounts);
                if (settingsRes.data.active_bank_account_id) {
                  setActiveBankAccountId(settingsRes.data.active_bank_account_id);
                }
              }
              if (settingsRes.data?.allow_manual_receipts !== undefined) {
                setAllowManualReceipts(Boolean(settingsRes.data.allow_manual_receipts));
              }
            }
          }
        } catch (e) {
          console.warn('[FinancialHub] Failed to load initial bank settings:', e);
        }

        // 6. Receipt badge
        try {
          const cnt = await window.electronAPI.receipts?.getCount?.();
          if (cnt?.ok) setReceiptBadge(cnt.count || 0);
        } catch (_) {}

        // 7. Auto-load roster — exact V1 _loadRoster call
        await doLoadRoster(initSession, initTerm, 0, '', 'all');
      } catch (err) {
        console.error('[FinancialHub] boot error:', err);
      }
    };

    boot();

    // 7. Real-time receipt push
    try {
      window.electronAPI?.receipts?.onNew?.((d: any) => {
        setReceiptBadge(d.count);
        showIndicator(`📄 New receipt from ${d.studentName}'s parent`, '#00E5FF');
      });
    } catch (_) {}

    // 8. Badge polling (30 s)
    const poll = setInterval(async () => {
      try {
        const r = await window.electronAPI?.receipts?.getCount?.();
        if (r?.ok) setReceiptBadge(r.count || 0);
      } catch (_) {}
    }, 30000);

    return () => clearInterval(poll);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!structClass && fullList.length > 0) {
      setStructClass(fullList[0]);
    }
  }, [fullList, structClass]);

  const handleCopyToAllArms = async () => {
    if (!structClass || !configs || !structItems.length) return;
    const { class_name } = splitClass(structClass, configs);
    const conf = configs.find(c => c.hierarchy_class === class_name);
    if (!conf) {
      if (Swal) {
        Swal.fire({
          title: 'Error',
          text: 'Class configuration not found.',
          icon: 'error',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#ef4444'
        });
      } else alert('Class configuration not found.');
      return;
    }
    const otherArms = (conf.arms || [])
      .map(arm => `${class_name} ${arm}`)
      .filter(armClass => armClass !== structClass);

    if (otherArms.length === 0) {
      if (Swal) {
        Swal.fire({
          title: 'Info',
          text: `No other arms found for class level "${class_name}".`,
          icon: 'info',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#00E5FF'
        });
      } else alert(`No other arms found for class level "${class_name}".`);
      return;
    }

    const ok = Swal
      ? (await Swal.fire({
          title: 'Copy Fee Structure?',
          text: `Copy all ${structItems.length} fee items from "${structClass}" to other arms: ${otherArms.join(', ')}? This will overwrite existing items on those arms with the same name.`,
          icon: 'warning',
          showCancelButton: true,
          confirmButtonText: 'Yes, copy',
          confirmButtonColor: '#f59e0b',
          background: '#0b0f19',
          color: '#fff'
        })).isConfirmed
      : confirm(`Copy fee items from ${structClass} to: ${otherArms.join(', ')}?`);

    if (!ok) return;

    setLoadingStruct(true);
    try {
      for (const targetClass of otherArms) {
        for (const item of structItems) {
          await window.electronAPI.feeStructure.upsertItem({
            className: targetClass,
            itemName: item.item_name,
            term: item.term,
            amount: item.amount
          });
        }
      }
      if (Swal) {
        Swal.fire({
          title: 'Success',
          text: `Successfully copied fee structure to: ${otherArms.join(', ')}`,
          icon: 'success',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#00E5FF'
        });
      } else alert(`Successfully copied fee structure to: ${otherArms.join(', ')}`);
    } catch (err) {
      console.error('Failed to copy fee structure:', err);
      if (Swal) {
        Swal.fire({
          title: 'Error',
          text: 'An error occurred while copying fee structure.',
          icon: 'error',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#ef4444'
        });
      } else alert('An error occurred while copying fee structure.');
    } finally {
      setLoadingStruct(false);
    }
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // ROSTER LOAD
  // ═══════════════════════════════════════════════════════════════════════════
  const doLoadRoster = async (
    session: string, term: string, page: number, search: string, _filter: string, _classFilter = 'All Classes'
  ) => {
    if (!session || !term) {
      console.warn('[FinancialHub] doLoadRoster: missing session or term', { session, term });
      return;
    }
    if (!window.electronAPI?.fees?.getRoster) {
      console.error('[FinancialHub] fees.getRoster not available on window.electronAPI');
      return;
    }
    setLoading(true);
    setPendingEdits({});
    try {
      const res = await window.electronAPI.fees.getRoster({
        academic_session: session,
        term,
        limit:      PAGE_SIZE,
        offset:     page * PAGE_SIZE,
        search:     search || '',
        filter:     _filter || 'all',
        class_name: _classFilter === 'All Classes' ? '' : _classFilter,
      });
      if (res?.ok) {
        setRoster(res.data  || []);
        setTotalCount(res.total || 0);
      } else {
        console.error('[FinancialHub] getRoster error:', res?.error);
      }
      // Also load summary stats (pass the same class filter)
      await loadDbSummary(session, term, search, _classFilter);
    } catch (err) {
      console.error('[FinancialHub] getRoster threw:', err);
    } finally {
      setLoading(false);
    }
  };

  const loadDbSummary = async (session: string, term: string, search: string, _classFilter = 'All Classes') => {
    if (!window.electronAPI?.fees?.getSummary) return;
    try {
      const res = await window.electronAPI.fees.getSummary({
        academic_session: session,
        term,
        search,
        class_name: _classFilter === 'All Classes' ? '' : _classFilter,
      });
      if (res?.ok) {
        setDbSummary(res.data);
      }
    } catch (err) {
      console.error('Error loading db summary:', err);
    }
  };

  const isFirstRender = useRef(true);
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      return;
    }
    const handler = setTimeout(() => {
      setSearchQuery(searchVal);
      setRosterPage(0);
      doLoadRoster(sessionRef.current, termRef.current, 0, searchVal, statusFilter, classFilterRef.current);
    }, 300);
    return () => clearTimeout(handler);
  }, [searchVal]);

  // Load matched students dynamically based on search
  useEffect(() => {
    const searchStudents = async () => {
      if (!adjStudentStr.trim() || !window.electronAPI?.getAllStudents) {
        setAdjMatchedStudents([]);
        return;
      }
      try {
        const res = await window.electronAPI.getAllStudents({
          search: adjStudentStr,
          class_name: adjClass || undefined,
          limit: 10,
          minimal: true
        });
        if (res?.ok) {
          setAdjMatchedStudents(res.data || []);
        }
      } catch (err) {
        console.error('Error searching students for adjustments:', err);
      }
    };

    const handler = setTimeout(searchStudents, 300);
    return () => clearTimeout(handler);
  }, [adjStudentStr, adjClass]);

  const handleLoad = () => {
    sessionRef.current = selectedSession;
    termRef.current    = selectedTerm;
    setRosterPage(0);
    doLoadRoster(selectedSession, selectedTerm, 0, searchQuery, statusFilter, classFilterRef.current);
  };

  const handleClearData = async () => {
    const api = (window as any).electronAPI;
    if (!Swal || !api?.auth) return;
    // Step 1: get admins list
    let admins: { id: number; username: string; role_level: number; avatar?: string }[] = [];
    try { admins = await api.auth.getAdmins(); } catch (_) {}
    if (!admins.length) {
      Swal.fire({ title: 'No Admins Found', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
      return;
    }
    const adminOptions = admins.map((a: any) => `<option value="${a.id}">${a.username} (Level ${a.role_level})</option>`).join('');
    // Step 2: PIN prompt
    const pinResult = await Swal.fire({
      title: '🔐 Admin Verification Required',
      html: `
        <p style="font-size:13px;color:#94a3b8;margin-bottom:16px">Authenticate to continue with this destructive action.</p>
        <select id="swal-admin-select" class="swal2-input" style="margin-bottom:8px">${adminOptions}</select>
        <input id="swal-pin-input" type="password" class="swal2-input" placeholder="Enter PIN / Password" autocomplete="current-password" />
      `,
      background: '#0b0f19',
      color: '#fff',
      confirmButtonColor: '#ef4444',
      confirmButtonText: 'Verify',
      showCancelButton: true,
      cancelButtonText: 'Cancel',
      focusConfirm: false,
      preConfirm: () => {
        const adminId = (document.getElementById('swal-admin-select') as HTMLSelectElement)?.value;
        const pin = (document.getElementById('swal-pin-input') as HTMLInputElement)?.value;
        if (!adminId || !pin) { Swal.showValidationMessage('Please select an admin and enter your PIN.'); return false; }
        return { adminId: Number(adminId), pin };
      }
    });
    if (!pinResult.isConfirmed || !pinResult.value) return;
    // Step 3: verify PIN
    let verified = false;
    try {
      const vr = await api.auth.verifyPin(pinResult.value);
      verified = !!vr?.ok;
      if (!verified) {
        Swal.fire({ title: 'Incorrect PIN', text: vr?.error || 'PIN verification failed.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
        return;
      }
    } catch (e) {
      Swal.fire({ title: 'Verification Error', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
      return;
    }
    // Step 4: type-DELETE confirm
    const scopeLabel = clearScope === 'term' ? `${selectedTerm}, ${selectedSession}` : clearScope === 'session' ? `all of ${selectedSession}` : 'ALL financial records (including fee structures)';
    const deleteConfirm = await Swal.fire({
      title: '⚠️ Final Confirmation',
      html: `<p style="font-size:13px;color:#fca5a5">You are about to permanently delete <strong>${scopeLabel}</strong>. This <strong>cannot be undone</strong>.</p><p style="margin-top:12px;font-size:13px;color:#94a3b8">Type <strong style="color:#ef4444">DELETE</strong> to confirm:</p>`,
      input: 'text',
      inputPlaceholder: 'Type DELETE here',
      background: '#0b0f19',
      color: '#fff',
      confirmButtonColor: '#ef4444',
      confirmButtonText: 'Clear Data',
      showCancelButton: true,
      inputValidator: (v) => v !== 'DELETE' ? 'You must type DELETE exactly to confirm.' : null
    });
    if (!deleteConfirm.isConfirmed) return;
    // Step 5: execute
    setClearingData(true);
    try {
      const res = await api.fees.clearData({ scope: clearScope, academic_session: selectedSession, term: selectedTerm });
      if (res?.ok) {
        const c = res.counts || {};
        
        // Clear all local states to avoid stale rendering in different tabs
        setRoster([]);
        setStructItems([]);
        setAdjustments([]);
        setReceipts([]);
        setDbSummary(null);

        Swal.fire({
          title: 'Data Cleared',
          html: `<p style="font-size:13px;color:#94a3b8">Deleted: ${c.fees ?? 0} fee records, ${c.transactions ?? 0} transactions, ${c.adjustments ?? 0} adjustments${c.structures != null ? `, ${c.structures} fee structure items` : ''}.</p>`,
          icon: 'success',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#00E5FF'
        });
        setSettingsOpen(false);
        
        // Reload all data streams from the DB
        doLoadRoster(sessionRef.current, termRef.current, 0, searchQuery, statusFilter, classFilterRef.current);
        loadStructure();
        loadAdjustments();
        loadReceipts();
      } else {
        Swal.fire({ title: 'Clear Failed', text: res?.error || 'Unknown error.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
      }
    } catch (err: any) {
      Swal.fire({ title: 'Error', text: err?.message || 'Unexpected error.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
    } finally {
      setClearingData(false);
    }
  };

  const handlePage = (p: number) => {
    setRosterPage(p);
    doLoadRoster(sessionRef.current, termRef.current, p, searchQuery, statusFilter, classFilterRef.current);
  };

  // Inline edit (Gold)
  const handleInlineChange = (sid: string, field: string, val: string) => {
    setPendingEdits(prev => applyInlineEdit({ sid, field, val, roster, prevEdits: prev }));
  };

  const handleSaveAll = async () => {
    const entries = Object.entries(pendingEdits);
    if (!entries.length || !window.electronAPI?.fees?.upsert) return;
    setLoading(true);
    try {
      const results = await Promise.all(
        entries.map(([sid, vals]) =>
          window.electronAPI.fees.upsert({
            student_id: sid,
            academic_session: sessionRef.current,
            term: termRef.current,
            ...vals,
          })
        )
      );
      const failed = results.filter(r => !r?.ok);
      if (failed.length) {
        showIndicator(`⚠️ ${failed.length} save(s) failed`, '#FF5252');
        if (Swal) {
          Swal.fire({
            title: 'Saves Partially Failed',
            text: `${failed.length} of ${entries.length} student updates could not be saved.`,
            icon: 'warning',
            background: '#0b0f19',
            color: '#fff',
            confirmButtonColor: '#ef4444'
          });
        }
      } else {
        showIndicator('✅ All changes saved');
        if (Swal) {
          Swal.fire({
            title: 'Changes Saved',
            text: 'All pending edits to the fee roster have been successfully saved.',
            icon: 'success',
            background: '#0b0f19',
            color: '#fff',
            confirmButtonColor: '#00E5FF'
          });
        }
        setPendingEdits({});
      }
      doLoadRoster(sessionRef.current, termRef.current, rosterPage, searchQuery, statusFilter, classFilterRef.current);
    } catch (err) {
      showIndicator('❌ Error saving changes');
      if (Swal) {
        Swal.fire({
          title: 'Error',
          text: err.message || 'An unexpected error occurred while saving.',
          icon: 'error',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#ef4444'
        });
      }
    } finally { setLoading(false); }
  };

  // Database-level filtered stats summary
  const summaryText = dbSummary
    ? statusFilter === 'all'
      ? `${dbSummary.cleared}/${dbSummary.total} cleared · ₦${fmt(dbSummary.outstanding)} outstanding`
      : statusFilter === 'cleared'
        ? `${dbSummary.cleared}/${dbSummary.cleared} cleared · ₦0 outstanding`
        : statusFilter === 'partial'
          ? `0/${dbSummary.partial} cleared · ₦${fmt(dbSummary.outstanding)} outstanding`
          : `0/${dbSummary.unpaid} cleared · ₦${fmt(dbSummary.outstanding)} outstanding`
    : '';

  const unsavedCount = Object.keys(pendingEdits).length;

  // Server-side filtering is handled by getRoster (search + statusFilter params),
  // so filteredRoster is just the roster slice already returned by the backend.
  const filteredRoster = roster;

  // ═══════════════════════════════════════════════════════════════════════════
  // FEE STRUCTURE
  // ═══════════════════════════════════════════════════════════════════════════
  const loadStructure = useCallback(async () => {
    if (!structClass || !window.electronAPI?.feeStructure?.getAll) return;
    setLoadingStruct(true);
    try {
      const data = await window.electronAPI.feeStructure.getAll({ className: structClass });
      setStructItems(Array.isArray(data) ? data : []);
    } catch (e) { console.error(e); } finally { setLoadingStruct(false); }
  }, [structClass]);

  const loadArrears = useCallback(async () => {
    const api = (window as any).electronAPI?.fees?.getArrears;
    if (!api) return;
    setArrearsLoading(true);
    try {
      const res = await api({ academic_session: sessionRef.current, term: termRef.current, search: arrearsSearch });
      if (res?.ok) {
        setArrearsRows(res.data || []);
        setArrearsKpis(res.kpis || { total_brought_forward: 0, total_recovered: 0, total_remaining: 0, owing_count: 0 });
      }
    } finally {
      setArrearsLoading(false);
    }
  }, [arrearsSearch]);

  useEffect(() => {
    if (activeTab === 'arrears') loadArrears();
  }, [activeTab, selectedSession, selectedTerm, loadArrears]);

  const handleSavePriorArrears = async () => {
    const api = (window as any).electronAPI?.fees?.upsertPriorArrears;
    if (!api || !arrearsForm.student_id.trim()) return;
    const amt = Math.max(0, Math.round(Number(arrearsForm.amount) || 0));
    setSavingArrears(true);
    try {
      const res = await api({
        student_id: arrearsForm.student_id.trim(),
        academic_session: sessionRef.current,
        term: termRef.current,
        prior_arrears: amt,
        note: arrearsForm.note.trim(),
      });
      if (res?.ok) {
        showIndicator(`✅ Saved old debt (₦${fmt(amt)}) for ${arrearsForm.name || arrearsForm.student_id}`);
        setArrearsModalOpen(false);
        setSelectedArrearsStudent(null);
        setArrearsForm({ student_id: '', name: '', amount: '', note: '' });
        loadArrears();
        doLoadRoster(sessionRef.current, termRef.current, rosterPage, searchQuery, statusFilter, classFilterRef.current);
      } else {
        showIndicator(`❌ ${res?.error || 'Failed to save old debt'}`);
      }
    } finally {
      setSavingArrears(false);
    }
  };

  useEffect(() => { if (activeTab === 'structure') loadStructure(); }, [activeTab, structClass]);

  const handleAddItem = async () => {
    if (!structClass || !newName.trim() || !newAmount) return;
    setAddingItem(true);
    try {
      const res = await window.electronAPI.feeStructure.upsertItem({ className:structClass, itemName:newName.trim(), term:newTerm, amount:Number(newAmount)||0 });
      if (res?.error === 'SETUP_INCOMPLETE' || res?.step) {
        setSetupGuardStep(res.step || 'term');
        setSetupGuardMessage(res.message || 'Complete setup before adding fee structure items.');
        setSetupGuardOpen(true);
        return;
      }
      if (res?.ok === false || res?.error) {
        const errMsg = res.message || res.error || 'Failed to add fee item.';
        if (Swal) {
          Swal.fire({ title: 'Cannot Add Fee Item', text: errMsg, icon: 'error', background: '#0b0f19', color: '#fff' });
        } else {
          alert(`Error: ${errMsg}`);
        }
        return;
      }
      setNewName(''); setNewAmount('');
      loadStructure();
    } catch (err: any) {
      const errMsg = err?.message || 'Failed to add fee item.';
      if (Swal) {
        Swal.fire({ title: 'Error', text: errMsg, icon: 'error', background: '#0b0f19', color: '#fff' });
      } else {
        alert(`Error: ${errMsg}`);
      }
    } finally { setAddingItem(false); }
  };

  const handleDeleteItem = async (id: number) => {
    const ok = Swal
      ? (await Swal.fire({
          title: 'Delete Fee Item?',
          text: 'Are you sure you want to delete this fee item?',
          icon: 'warning',
          showCancelButton: true,
          confirmButtonText: 'Yes, Delete',
          confirmButtonColor: '#ef4444',
          background: '#0b0f19',
          color: '#fff'
        })).isConfirmed
      : confirm('Delete this fee item?');
    if (!ok) return;
    try {
      await window.electronAPI.feeStructure?.deleteItem(id);
      loadStructure();
      showIndicator('✅ Fee item deleted');
    } catch (err) {
      if (Swal) {
        Swal.fire({
          title: 'Error',
          text: err.message || 'Failed to delete fee item',
          icon: 'error',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#ef4444'
        });
      } else {
        alert(err.message || 'Failed to delete fee item');
      }
    }
  };

  const handleApplyToClass = async () => {
    if (!structClass || !sessionRef.current || !termRef.current) return;
    const term = structTerm === 'All Terms' ? termRef.current : structTerm;
    const ok   = Swal
      ? (await Swal.fire({
          title: 'Apply Fee Structure?',
          text: `Bill ALL students in ${structClass} for ${term}?`,
          icon: 'warning',
          showCancelButton: true,
          confirmButtonText: 'Yes, Apply',
          confirmButtonColor: '#f59e0b',
          background: '#0b0f19',
          color: '#fff'
        })).isConfirmed
      : confirm(`Apply to ${structClass}?`);
    if (!ok) return;
    setApplyingFs(true);
    try {
      const res = await window.electronAPI.feeStructure.applyToClass({ className:structClass, academicSession:sessionRef.current, term });
      if (res?.ok) {
        showIndicator(`✅ Billed ₦${fmt(res.totalBilled)} to ${res.count} students`);
        if (Swal) {
          Swal.fire({
            title: 'Billing Applied',
            text: `Successfully billed ₦${fmt(res.totalBilled)} to ${res.count} students.`,
            icon: 'success',
            background: '#0b0f19',
            color: '#fff',
            confirmButtonColor: '#00E5FF'
          });
        }
      } else {
        showIndicator('❌ Billing failed');
        if (res?.error === 'SETUP_INCOMPLETE' || res?.step) {
          setSetupGuardStep(res.step || 'term');
          setSetupGuardMessage(res.message || 'Setup step required before applying fee billing.');
          setSetupGuardOpen(true);
        } else if (Swal) {
          if (res?.error === 'TERM_CONFIG_MISSING') {
            Swal.fire({
              title: 'Academic Session & Term Not Configured',
              text: 'Academic Session & Term are not configured in the database. Please go to Print Hub -> Report Settings -> Term Configuration to set them before billing.',
              icon: 'error',
              background: '#0b0f19',
              color: '#fff',
              confirmButtonColor: '#f59e0b'
            });
          } else {
            Swal.fire({
              title: 'Billing Failed',
              text: res?.error || 'Failed to apply fee structure.',
              icon: 'error',
              background: '#0b0f19',
              color: '#fff',
              confirmButtonColor: '#ef4444'
            });
          }
        }
      }
    } catch (err) {
      showIndicator('❌ Billing error');
      if (Swal) {
        Swal.fire({
          title: 'Billing Error',
          text: err.message || 'An unexpected error occurred.',
          icon: 'error',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#ef4444'
        });
      }
    } finally { setApplyingFs(false); }
  };

  const structFiltered = structItems.filter(i => structTerm === 'All Terms' || i.term === structTerm || i.term === 'All Terms');
  const structTotal    = structFiltered.reduce((s, i) => s + i.amount, 0);

  // ═══════════════════════════════════════════════════════════════════════════
  // ADJUSTMENTS
  // ═══════════════════════════════════════════════════════════════════════════
  const loadAdjustments = useCallback(async () => {
    if (!sessionRef.current || !termRef.current || !window.electronAPI?.feeStructure?.getAdjustments) return;
    setLoadingAdj(true);
    try {
      const data = await window.electronAPI.feeStructure.getAdjustments({ academicSession:sessionRef.current, term:termRef.current });
      setAdjustments(Array.isArray(data) ? data : []);
    } finally { setLoadingAdj(false); }
  }, []);

  useEffect(() => { if (activeTab === 'adjustments') loadAdjustments(); }, [activeTab]);

  const handleSubmitAdj = async (e: React.FormEvent) => {
    e.preventDefault();
    const sid = adjStudentId || adjStudentStr.split(' ')[0].trim();
    if (!sid || !adjAmount) return;
    setApplyingAdj(true);
    try {
      const res = await window.electronAPI.feeStructure.addAdjustment({
        studentId:sid, academicSession:sessionRef.current, term:termRef.current,
        adjustmentType:adjType, description:adjDesc.trim(), amount:Number(adjAmount)||0,
      });
      if (res?.ok) {
        setIsAdjOpen(false);
        setAdjStudentStr(''); setAdjStudentId(''); setAdjAmount(''); setAdjDesc('');
        showIndicator('✅ Adjustment applied');
        if (Swal) {
          Swal.fire({
            title: 'Adjustment Applied',
            text: 'Fee adjustment has been applied successfully.',
            icon: 'success',
            background: '#0b0f19',
            color: '#fff',
            confirmButtonColor: '#00E5FF'
          });
        }
        loadAdjustments();
      } else {
        showIndicator('❌ Adjustment failed');
        if (Swal) {
          Swal.fire({
            title: 'Adjustment Failed',
            text: res?.error || 'Failed to apply adjustment.',
            icon: 'error',
            background: '#0b0f19',
            color: '#fff',
            confirmButtonColor: '#ef4444'
          });
        }
      }
    } catch (err) {
      showIndicator('❌ Adjustment error');
      if (Swal) {
        Swal.fire({
          title: 'Adjustment Error',
          text: err.message || 'An unexpected error occurred.',
          icon: 'error',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#ef4444'
        });
      }
    } finally { setApplyingAdj(false); }
  };

  const handleDeleteAdj = async (id: number) => {
    const ok = Swal
      ? (await Swal.fire({
          title: 'Delete Adjustment?',
          text: "Delete this adjustment? It won't auto-reverse the student's bill.",
          icon: 'warning',
          showCancelButton: true,
          confirmButtonText: 'Yes, Delete',
          confirmButtonColor: '#ef4444',
          background: '#0b0f19',
          color: '#fff'
        })).isConfirmed
      : confirm("Delete this adjustment? It won't auto-reverse the student's bill.");
    if (!ok) return;
    try {
      await window.electronAPI.feeStructure?.deleteAdjustment(id);
      showIndicator('✅ Adjustment deleted');
      loadAdjustments();
    } catch (err) {
      if (Swal) {
        Swal.fire({
          title: 'Error',
          text: err.message || 'Failed to delete adjustment.',
          icon: 'error',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#ef4444'
        });
      } else {
        alert(err.message || 'Failed to delete adjustment.');
      }
    }
  };


  // ═══════════════════════════════════════════════════════════════════════════
  // PHASE 7 — ONLINE PAYMENT SESSIONS
  // ═══════════════════════════════════════════════════════════════════════════
  const loadPaymentSessions = async () => {
    if (!window.electronAPI?.fees?.getPaymentSessions) return;
    setLoadingSessions(true);
    try {
      const res = await window.electronAPI.fees.getPaymentSessions({ filter: 'all' });
      if (res?.ok) setPaymentSessions(res.data || []);
      else console.error('[FinancialHub] getPaymentSessions error:', res?.error);
    } catch (err) { console.error('[FinancialHub] getPaymentSessions threw:', err); }
    finally { setLoadingSessions(false); }
  };

  useEffect(() => { if (activeTab === 'online-payments') loadPaymentSessions(); }, [activeTab]);

  // ═══════════════════════════════════════════════════════════════════════════
  // OPTIONAL PAYMENT ORDER FULFILLMENT
  // ═══════════════════════════════════════════════════════════════════════════
  const loadOptionalOrders = async () => {
    const api = (window as any).electronAPI;
    if (!api?.feeExtras?.getOrders) return;
    setLoadingOrders(true);
    try {
      const res = await api.feeExtras.getOrders({
        term: termRef.current,
        session: sessionRef.current,
        class_name: ordersClassFilter,
        search: ordersSearch,
        is_fulfilled: ordersFulfillFilter === 'all' ? null : Number(ordersFulfillFilter)
      });
      if (res?.ok) setOptionalOrders(res.orders || []);
    } catch (err) {
      console.error('[FinancialHub] getOrders error:', err);
    } finally {
      setLoadingOrders(false);
    }
  };

  useEffect(() => {
    if (activeTab === 'optional-orders') loadOptionalOrders();
  }, [activeTab, ordersClassFilter, ordersFulfillFilter, ordersSearch]);

  const handleMarkOrderFulfilled = async (orderId: number) => {
    const api = (window as any).electronAPI;
    if (!api?.feeExtras?.markFulfilled) return;
    setMarkingOrderId(orderId);
    try {
      const res = await api.feeExtras.markFulfilled({ id: orderId });
      if (res?.ok) {
        showIndicator('✅ Order marked as fulfilled');
        await loadOptionalOrders();
      } else {
        if (Swal) Swal.fire({ title: 'Error', text: res?.error || 'Failed to mark order fulfilled.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
      }
    } catch (err: any) {
      if (Swal) Swal.fire({ title: 'Error', text: err?.message || 'Unexpected error.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
    } finally {
      setMarkingOrderId(null);
    }
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // STUDENT EXTRAS TAB
  // ═══════════════════════════════════════════════════════════════════════════
  const seLoadCatalog = async () => {
    setSeLoadingCatalog(true);
    try {
      const res = await window.electronAPI.feeExtras.getAll();
      if (res?.ok) setSeCatalog(res.data || []);
    } catch (_) {} finally { setSeLoadingCatalog(false); }
  };

  useEffect(() => {
    if (activeTab === 'student-extras') {
      seLoadCatalog();
    }
  }, [activeTab]);

  const seSearchStudents = async (q: string) => {
    if (!q || q.trim().length < 2) { setSeStudents([]); return; }
    try {
      const res = await window.electronAPI.getAllStudents({
        search: q.trim(),
        limit: 20,
      });
      if (res?.ok) {
        setSeStudents(res.data || []);
      }
    } catch (_) {}
  };

  const seLoadSummary = async (student: any) => {
    const studentId = student.id || student.student_id;
    if (!studentId) return;
    setSeSelectedStudent({ ...student, id: studentId });
    setSeSummary(null);
    setSeLoadingSummary(true);
    try {
      const res = await window.electronAPI.feeExtras.getStudentExtrasSummary({
        student_id: studentId,
        academic_session: sessionRef.current,
        term: termRef.current,
      });
      if (res?.ok) {
        setSeSummary(res.data);
        // Also load available extras for this student's class
        const cls = student.class_name + (student.class_arm ? ' ' + student.class_arm : '');
        const aRes = await window.electronAPI.feeExtras.getAvailableForClass({ class_name: cls, term: termRef.current });
        if (aRes?.ok) setSeAvailExtras(aRes.data || []);
      }
    } catch (_) {} finally { setSeLoadingSummary(false); }
  };

  const seHandleAddExtra = async () => {
    const studentId = seSelectedStudent?.id || seSelectedStudent?.student_id;
    if (!studentId || !seSelectedExtraId) return;
    setSeAddingExtra(true);
    try {
      const res = await window.electronAPI.feeExtras.addStudentExtra({
        student_id: studentId,
        extra_ids: [seSelectedExtraId],
        academic_session: sessionRef.current,
        term: termRef.current,
      });
      if (res?.ok) {
        setSeSelectedExtraId(null);
        await seLoadSummary(seSelectedStudent);
        showIndicator('✅ Extra assigned and billing updated');
      } else {
        if (Swal) Swal.fire({ title: 'Error', text: res?.error, icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
      }
    } catch (_) {} finally { setSeAddingExtra(false); }
  };

  const seHandleRemoveExtra = async (selectionId: number, extraId: number, force = false) => {
    const studentId = seSelectedStudent?.id || seSelectedStudent?.student_id;
    if (!studentId) return;
    setSeRemovingId(selectionId);
    try {
      const res = await window.electronAPI.feeExtras.removeStudentExtra({
        student_id: studentId,
        extra_id: extraId,
        academic_session: sessionRef.current,
        term: termRef.current,
        force,
      });
      if (res?.ok) {
        await seLoadSummary(seSelectedStudent);
        showIndicator('✅ Extra removed and billing updated');
      } else if (res?.requiresConfirmation) {
        const confirm = await Swal?.fire({ title: 'Confirm Removal', text: res.error, icon: 'warning', showCancelButton: true, confirmButtonText: 'Remove Anyway', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
        if (confirm?.isConfirmed) await seHandleRemoveExtra(selectionId, extraId, true);
      } else {
        if (Swal) Swal.fire({ title: 'Error', text: res?.error, icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
      }
    } catch (_) {} finally { setSeRemovingId(null); }
  };

  const seHandleDeleteCatalogExtra = async (id: number) => {
    const confirm = await Swal?.fire({
      title: 'Deactivate Extra Item?',
      text: 'This will deactivate the item from the catalog. Existing billing records are preserved.',
      icon: 'warning',
      showCancelButton: true,
      confirmButtonText: 'Yes, Deactivate',
      background: '#0b0f19',
      color: '#fff',
      confirmButtonColor: '#ef4444',
    });
    if (!confirm?.isConfirmed) return;
    try {
      const res = await window.electronAPI.feeExtras.delete({ id });
      if (res?.ok) {
        showIndicator('✅ Extra item deactivated');
        await seLoadCatalog();
        if (seSelectedStudent) await seLoadSummary(seSelectedStudent);
      }
    } catch (_) {}
  };

  const seHandleCreateMasterExtra = async () => {
    if (!seNewItem.item_name || !seNewItem.amount) return;
    setSeCreatingItem(true);
    try {
      const res = await window.electronAPI.feeExtras.createMasterExtra({
        item_name: seNewItem.item_name,
        amount: Number(seNewItem.amount),
        class_name: seNewItem.class_name || 'All Classes',
        term: seNewItem.term || 'All Terms',
      });
      if (res?.ok) {
        setSeNewItem({ item_name: '', amount: '', class_name: 'All Classes', term: 'All Terms' });
        setSeShowNewForm(false);
        await seLoadCatalog();
        if (seSelectedStudent) await seLoadSummary(seSelectedStudent);
        showIndicator('✅ New extra item created');
      }
    } catch (_) {} finally { setSeCreatingItem(false); }
  };

  const handleMarkSettled = async (sessionId: number) => {
    if (!window.electronAPI?.fees?.markSessionSettled) return;
    setMarkingSessionId(sessionId);
    try {
      const res = await window.electronAPI.fees.markSessionSettled({ sessionId });
      if (res?.ok) {
        showIndicator('✅ Session marked as settled');
        await loadPaymentSessions();
      } else {
        if (Swal) Swal.fire({ title: 'Error', text: res?.error || 'Failed to mark settled.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
      }
    } catch (err: any) {
      if (Swal) Swal.fire({ title: 'Error', text: err?.message || 'Unexpected error.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
    } finally { setMarkingSessionId(null); }
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // PHASE 7 — EXPORT ROSTER CSV / PDF
  // ═══════════════════════════════════════════════════════════════════════════
  const handleExportRosterCsv = async () => {
    if (!window.electronAPI?.fees?.exportRosterCsv) return;
    try {
      const res = await window.electronAPI.fees.exportRosterCsv({
        academic_session: sessionRef.current,
        term:       termRef.current,
        filter:     statusFilter,
        search:     searchQuery,
        class_name: classFilterRef.current === 'All Classes' ? '' : classFilterRef.current,
      });
      if (res?.ok && res.csv) {
        const blob = new Blob([res.csv], { type: 'text/csv' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `fee-roster-${sessionRef.current || 'export'}-${termRef.current || ''}.csv`.replace(/\s/g, '-');
        a.click();
        URL.revokeObjectURL(url);
        showIndicator(`✅ Exported ${res.rowCount || ''} rows`);
      } else {
        if (Swal) Swal.fire({ title: 'Export Failed', text: res?.error || 'No data to export.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
      }
    } catch (err: any) {
      if (Swal) Swal.fire({ title: 'Export Error', text: err?.message || 'Unexpected error.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
    }
  };

  const handleExportRosterPdf = async () => {
    if (!window.electronAPI?.fees?.exportRosterCsv) return;
    try {
      // Fetch the full unpaginated dataset (same as CSV export — reuse query)
      const res = await window.electronAPI.fees.exportRosterCsv({
        academic_session: sessionRef.current,
        term:       termRef.current,
        filter:     statusFilter,
        search:     searchQuery,
        class_name: classFilterRef.current === 'All Classes' ? '' : classFilterRef.current,
      });
      if (!res?.ok || !Array.isArray(res.rows)) {
        if (Swal) Swal.fire({ title: 'Export Failed', text: res?.error || 'No data to export.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
        return;
      }
      if (res.rows.length === 0) {
        if (Swal) Swal.fire({ title: 'Nothing to Export', text: 'No students match the current filters.', icon: 'info', background: '#0b0f19', color: '#fff', confirmButtonColor: '#00E5FF' });
        return;
      }

      // Build indexed rows for the PDF
      const rows = res.rows.map((r: any, i: number) => ({ ...r, _idx: i + 1 }));

      // Build subtitle from active filters
      const parts: string[] = [
        `Session: ${sessionRef.current}`,
        `Term: ${termRef.current}`,
      ];
      if (classFilterRef.current !== 'All Classes') parts.push(`Class: ${classFilterRef.current}`);
      if (statusFilter !== 'all') parts.push(`Status: ${statusFilter.charAt(0).toUpperCase() + statusFilter.slice(1)}`);

      // Summary totals
      const totalBilled   = rows.reduce((s: number, r: any) => s + Number(r.total_billed || 0), 0);
      const totalPaid     = rows.reduce((s: number, r: any) => s + Number(r.total_paid   || 0), 0);
      const totalOutstanding = rows.reduce((s: number, r: any) => s + Number(r.outstanding || 0), 0);

      const filename = `fee-roster-${sessionRef.current}-${termRef.current}${classFilterRef.current !== 'All Classes' ? '-' + classFilterRef.current : ''}`.replace(/\s/g, '-');

      await exportTablePdf({
        title: 'STUDENT FEE ROSTER',
        subtitle: parts.join('  |  '),
        columns: [
          { key: '_idx',        header: '#',               width: 30,  align: 'left' },
          { key: 'name',        header: 'Student Name',    width: 180, align: 'left' },
          { key: 'class_name',  header: 'Class',           width: 100, align: 'left' },
          { key: 'reg_no',      header: 'Reg No',          width: 80,  align: 'left' },
          { key: 'total_billed',header: 'Total Billed (NGN)',width: 100, align: 'right', format: 'currency' },
          { key: 'total_paid',  header: 'Amount Paid (NGN)', width: 100, align: 'right', format: 'currency' },
          { key: 'outstanding', header: 'Balance (NGN)',     width: 100, align: 'right', format: 'currency' },
          { key: 'status',      header: 'Status',            width: 70,  align: 'center' },
        ],
        rows,
        summaryTotals: [
          { label: 'Total Students',  value: rows.length },
          { label: 'Total Billed',    value: totalBilled,      format: 'currency' },
          { label: 'Total Paid',      value: totalPaid,        format: 'currency' },
          { label: 'Outstanding',     value: totalOutstanding, format: 'currency' },
        ],
        orientation: 'landscape',
        filename,
      });

      showIndicator(`✅ PDF exported — ${rows.length} students`);
    } catch (err: any) {
      if (Swal) Swal.fire({ title: 'PDF Export Error', text: err?.message || 'Unexpected error generating PDF.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
    }
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // PHASE 7 — RECOVERY PULSE DRY-RUN
  // ═══════════════════════════════════════════════════════════════════════════
  const handlePreviewRecoveryPulse = async () => {
    if (!window.electronAPI?.fees?.dryRunRecoveryPulse) return;
    setPulseLoading(true);
    try {
      const res = await window.electronAPI.fees.dryRunRecoveryPulse({
        academic_session: sessionRef.current,
        term: termRef.current,
      });
      if (res?.ok) {
        setPulsePreview(res);
      } else {
        if (Swal) Swal.fire({ title: 'Dry-Run Failed', text: res?.error || 'Could not preview pulse.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
      }
    } catch (err: any) {
      if (Swal) Swal.fire({ title: 'Error', text: err?.message || 'Unexpected error.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
    } finally { setPulseLoading(false); }
  };

  const handleConfirmPulse = async () => {
    if (!pulsePreview) return;
    setDispatchingPulse(true);
    try {
      const res = await (window as any).electronAPI?.fees?.dispatchRecoveryPulse?.({
        academic_session: sessionRef.current,
        term: termRef.current,
      });
      setPulsePreview(null);
      if (res?.ok) {
        showIndicator(`✅ Pulse dispatched to ${pulsePreview.uniqueParentCount} parents`);
        if (Swal) Swal.fire({ title: 'Recovery Pulse Sent!', text: `Sent reminders to ${pulsePreview.uniqueParentCount} parent${pulsePreview.uniqueParentCount !== 1 ? 's' : ''} for ${pulsePreview.unpaidStudentCount} unpaid student${pulsePreview.unpaidStudentCount !== 1 ? 's' : ''}.`, icon: 'success', background: '#0b0f19', color: '#fff', confirmButtonColor: '#00E5FF' });
      } else {
        if (Swal) Swal.fire({ title: 'Dispatch Failed', text: res?.error || 'Could not send pulse.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
      }
    } catch (err: any) {
      if (Swal) Swal.fire({ title: 'Error', text: err?.message || 'Unexpected error.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
    } finally { setDispatchingPulse(false); }
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // PHASE 7 — TRANSACTION REVERSAL
  // ═══════════════════════════════════════════════════════════════════════════
  const handleReversalSubmit = async () => {
    if (!reversalTarget || !reversalReason.trim()) return;
    setReversingTx(true);
    try {
      const res = await window.electronAPI.fees.reverseTransaction({
        transactionId: reversalTarget.txId,
        txId: reversalTarget.txId,
        studentId: reversalTarget.studentId,
        reason: reversalReason.trim(),
      });
      if (res?.ok) {
        setReversalTarget(null);
        setReversalReason('');
        showIndicator('✅ Transaction reversed');
        if (Swal) Swal.fire({ title: 'Reversed', text: `Payment of ₦${fmt(reversalTarget.amount)} has been reversed. The ledger has been updated.`, icon: 'success', background: '#0b0f19', color: '#fff', confirmButtonColor: '#00E5FF' });
        // Refresh ledger if open
        if (ledgerStudent) {
          await openLedger(ledgerStudent.id, ledgerStudent.name);
        }
        doLoadRoster(sessionRef.current, termRef.current, rosterPage, searchQuery, statusFilter, classFilterRef.current);
      } else {
        if (Swal) Swal.fire({ title: 'Reversal Failed', text: res?.error || 'Could not reverse transaction.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
      }
    } catch (err: any) {
      if (Swal) Swal.fire({ title: 'Error', text: err?.message || 'Unexpected error.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
    } finally { setReversingTx(false); }
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // PHASE 8 — OPTIONAL EXTRAS
  // ═══════════════════════════════════════════════════════════════════════════
  // Load extras opted-in for a specific student (roster row expand)
  const loadStudentExtras = useCallback(async (studentId: string, session: string, term: string) => {
    if (!window.electronAPI?.feeExtras?.getSelections) return;
    setLoadingStudentExtras(true);
    try {
      const res = await window.electronAPI.feeExtras.getSelections({ student_id: studentId, academic_session: session, term });
      if (res?.ok) {
        setStudentExtrasCache(prev => ({ ...prev, [studentId]: res.data || [] }));
      } else {
        setStudentExtrasCache(prev => ({ ...prev, [studentId]: [] }));
      }
    } catch (_) {
      setStudentExtrasCache(prev => ({ ...prev, [studentId]: [] }));
    } finally {
      setLoadingStudentExtras(false);
    }
  }, []);

  const loadExtras = useCallback(async () => {
    if (!structClass || !window.electronAPI?.feeExtras?.getAll) return;
    setLoadingExtras(true);
    try {
      const res = await window.electronAPI.feeExtras.getAll({ class_name: structClass, term: structTerm === 'All Terms' ? undefined : structTerm });
      if (res?.ok) setExtras(res.data || []);
      else setExtras([]);
    } catch (e) { console.error(e); setExtras([]); }
    finally { setLoadingExtras(false); }
  }, [structClass, structTerm]);

  const handleAddExtra = async () => {
    if (!newExtraName.trim() || !newExtraAmount) return;
    setAddingExtra(true);
    try {
      const res = await window.electronAPI.feeExtras.upsert({
        class_name: newExtraClass,
        item_name: newExtraName.trim(),
        amount: Number(newExtraAmount) || 0,
        term: newExtraTerm,
        bank_account_id: newExtraBankId,
      });
      if (res?.ok) {
        setNewExtraName('');
        setNewExtraAmount('');
        setNewExtraBankId(null);
        setNewExtraClass('All Classes');
        showIndicator('✅ Extra item added');
        await loadExtras();
      } else {
        if (Swal) Swal.fire({ title: 'Failed', text: res?.error || 'Could not add extra.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
      }
    } catch (err: any) {
      if (Swal) Swal.fire({ title: 'Error', text: err?.message || 'Unexpected error.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
    } finally { setAddingExtra(false); }
  };

  const handleDeleteExtra = async (extraId: number) => {
    const ok = Swal
      ? (await Swal.fire({ title: 'Delete Extra?', text: 'Remove this optional fee item?', icon: 'warning', showCancelButton: true, confirmButtonText: 'Yes, Delete', confirmButtonColor: '#ef4444', background: '#0b0f19', color: '#fff' })).isConfirmed
      : confirm('Delete this extra item?');
    if (!ok) return;
    try {
      await window.electronAPI.feeExtras.delete({ id: extraId });
      showIndicator('✅ Extra deleted');
      await loadExtras();
    } catch (err: any) {
      if (Swal) Swal.fire({ title: 'Error', text: err?.message || 'Failed to delete extra.', icon: 'error', background: '#0b0f19', color: '#fff', confirmButtonColor: '#ef4444' });
    }
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // RECEIPTS
  // ═══════════════════════════════════════════════════════════════════════════
  const loadReceipts = useCallback(async () => {
    if (!window.electronAPI?.receipts?.getPending) return;
    try {
      const res = await window.electronAPI.receipts.getPending();
      if (res?.ok) { setReceipts(res.data||[]); setReceiptBadge(res.data?.length||0); }
    } catch (e) { console.error(e); }
  }, []);

  useEffect(() => { if (activeTab === 'receipts') loadReceipts(); }, [activeTab]);

  // ═══════════════════════════════════════════════════════════════════════════
  // FEE PULSE AUDIT REPORTS
  // ═══════════════════════════════════════════════════════════════════════════
  const loadPulseBatches = useCallback(async () => {
    setLoadingBatches(true);
    try {
      const api = (window as any).electronAPI;
      if (!api?.invoke) return;
      const res = await api.invoke('pulse:get-batches');
      if (res?.ok && Array.isArray(res.data)) {
        setPulseBatches(res.data);
        if (res.data.length > 0 && !selectedBatchId) {
          setSelectedBatchId(res.data[0].id);
        }
      } else if (res && !res.ok) {
        console.warn('[FinancialHub] pulse:get-batches returned non-ok result:', res.error);
      }
    } catch (err) {
      console.error('[FinancialHub] Failed to load pulse batches:', err);
    } finally {
      setLoadingBatches(false);
    }
  }, [selectedBatchId]);

  const loadBatchDetails = useCallback(async (batchId: string) => {
    if (!batchId) return;
    setLoadingBatchDetails(true);
    try {
      const api = (window as any).electronAPI;
      if (!api?.invoke) return;
      const res = await api.invoke('pulse:get-batch-details', batchId);
      if (res?.ok) {
        setSelectedBatchDetails(res);
      } else if (res && !res.ok) {
        console.warn('[FinancialHub] pulse:get-batch-details returned non-ok result:', res.error);
      }
    } catch (err) {
      console.error('[FinancialHub] Failed to load batch details:', err);
    } finally {
      setLoadingBatchDetails(false);
    }
  }, []);

  useEffect(() => {
    if (activeTab === 'pulse-reports') {
      loadPulseBatches();
    }
  }, [activeTab, loadPulseBatches]);

  useEffect(() => {
    if (selectedBatchId && activeTab === 'pulse-reports') {
      loadBatchDetails(selectedBatchId);
    }
  }, [selectedBatchId, activeTab, loadBatchDetails]);

  useEffect(() => {
    if (activeTab !== 'pulse-reports') return;
    const api = (window as any).electronAPI;
    if (!api?.on) return;
    const unlisten = api.on('fee-reminders-complete', () => {
      loadPulseBatches();
      if (selectedBatchId) {
        loadBatchDetails(selectedBatchId);
      }
    });
    return () => {
      if (typeof unlisten === 'function') unlisten();
    };
  }, [activeTab, selectedBatchId, loadPulseBatches, loadBatchDetails]);

  const handleRetryFailedBatch = async (batchId: string) => {
    if (!batchId || retryingBatchId) return;
    const api = (window as any).electronAPI;
    if (!api?.invoke) return;
    setRetryingBatchId(batchId);
    try {
      const res = await api.invoke('pulse:retry-failed-batch', batchId);
      if (!res?.ok) {
        if (Swal) {
          Swal.fire({
            title: 'Retry Blocked',
            text: res?.error || 'Could not retry failed messages.',
            icon: 'warning',
            background: '#0b0f19',
            color: '#fff',
            confirmButtonColor: '#00E5FF'
          });
        } else {
          alert(res?.error || 'Could not retry failed messages.');
        }
        return;
      }
      await Promise.all([loadPulseBatches(), loadBatchDetails(batchId)]);
      showIndicator(`✅ Retried: ${res.sent || 0} sent${res.cleared ? `, ${res.cleared} cleared` : ''}`);
    } catch (err: any) {
      console.error('[FinancialHub] Failed to retry batch:', err);
      if (Swal) {
        Swal.fire({
          title: 'Retry Error',
          text: err?.message || 'An unexpected error occurred.',
          icon: 'error',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#ef4444'
        });
      }
    } finally {
      setRetryingBatchId(null);
    }
  };

  useEffect(() => {
    const handleFeesNav = (e: any) => {
      if (e.detail) {
        setActiveTab(e.detail);
      }
    };
    window.addEventListener('nexus:navigate-fees-tab', handleFeesNav);
    const cached = localStorage.getItem('nexus_fees_active_tab');
    if (cached === 'pulse-reports') {
      setActiveTab('pulse-reports');
      localStorage.removeItem('nexus_fees_active_tab');
    }
    return () => window.removeEventListener('nexus:navigate-fees-tab', handleFeesNav);
  }, []);

  const openApprove = (r: Receipt) => {
    setApproveR(r);
    setApproveAmt(r.extracted_amount ? String(r.extracted_amount) : '');
    setApproveRef(r.extracted_reference || '');
    setApproveTerm(r.term || termRef.current);
    setApproveSession(r.academic_session || sessionRef.current);
    setApproveNote(''); setApproveMethod('transfer');
  };

  const handleApproveSubmit = async () => {
    if (!approveR || !approveAmt) return;
    const amt = parseFloat(approveAmt);
    if (!amt || isNaN(amt)) {
      if (Swal) {
        Swal.fire({
          title: 'Validation Error',
          text: 'Please enter a valid payment amount.',
          icon: 'error',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#00E5FF'
        });
      } else {
        alert('Enter the payment amount.');
      }
      return;
    }
    setApprovingR(true);
    try {
      const res = await window.electronAPI.receipts.approve({ receiptId:approveR.id, amount:amt, method:approveMethod, reference:approveRef.trim(), note:approveNote.trim(), term:approveTerm, session:approveSession });
      if (res?.ok) {
        setApproveR(null);
        showIndicator('✅ Receipt approved & recorded');
        if (Swal) {
          Swal.fire({
            title: 'Receipt Approved',
            text: 'Payment receipt has been approved and transaction recorded successfully.',
            icon: 'success',
            background: '#0b0f19',
            color: '#fff',
            confirmButtonColor: '#00E5FF'
          });
        }
        loadReceipts();
      } else {
        if (Swal) {
          Swal.fire({
            title: 'Approval Failed',
            text: res?.error || 'Unknown error occurred.',
            icon: 'error',
            background: '#0b0f19',
            color: '#fff',
            confirmButtonColor: '#ef4444'
          });
        } else {
          alert('Error: '+(res?.error||'Unknown'));
        }
      }
    } catch (err) {
      if (Swal) {
        Swal.fire({
          title: 'Approval Error',
          text: err.message || 'An unexpected error occurred.',
          icon: 'error',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#ef4444'
        });
      } else {
        alert('Error: '+err.message);
      }
    } finally { setApprovingR(false); }
  };

  const handleRejectSubmit = async () => {
    if (!rejectR) return;
    setRejectingR(true);
    try {
      const res = await window.electronAPI.receipts.reject({ receiptId:rejectR.id, reason:rejectReason.trim() });
      if (res?.ok) {
        setRejectR(null); setRejectReason('');
        showIndicator('❌ Receipt rejected');
        if (Swal) {
          Swal.fire({
            title: 'Receipt Rejected',
            text: 'The payment receipt was rejected.',
            icon: 'info',
            background: '#0b0f19',
            color: '#fff',
            confirmButtonColor: '#00E5FF'
          });
        }
        loadReceipts();
      } else {
        if (Swal) {
          Swal.fire({
            title: 'Rejection Failed',
            text: res?.error || 'Unknown error occurred.',
            icon: 'error',
            background: '#0b0f19',
            color: '#fff',
            confirmButtonColor: '#ef4444'
          });
        } else {
          alert('Error: '+(res?.error||'Unknown'));
        }
      }
    } catch (err) {
      if (Swal) {
        Swal.fire({
          title: 'Rejection Error',
          text: err.message || 'An unexpected error occurred.',
          icon: 'error',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#ef4444'
        });
      } else {
        alert('Error: '+err.message);
      }
    } finally { setRejectingR(false); }
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // SETTINGS PANEL
  // ═══════════════════════════════════════════════════════════════════════════
  const handleOpenSettings = async () => {
    if (!window.electronAPI?.fees?.getSettings) return;
    try {
      const res = await window.electronAPI.fees.getSettings();
      const s   = res?.ok ? (res.data||{}) : {};
      setReminder1(s.reminder_date_1||'');
      setReminder2(s.reminder_date_2||'');
      setBankAccounts(s.bank_accounts?.length ? s.bank_accounts : [{ bank:'',number:'',name:'' }]);
      setActiveBankAccountId(s.active_bank_account_id || null);
      setInstallPlans(s.installment_plans?.length ? s.installment_plans.map((p: any) => ({
        label: p.label || '',
        percent: p.percent || 0,
        max_occurrences: p.max_occurrences !== undefined ? p.max_occurrences : 1
      })) : [{ label:'', percent:0, max_occurrences: 1 }]);
      setAllowManualPayments(s.allow_manual_payments !== false);
      setAllowCustomPayments(s.allow_custom_payments !== false);
      setAllowManualReceipts(Boolean(s.allow_manual_receipts));
      const sp = s.school_policies?.fees;
      if (sp) {
        setPolicyAllocationMode(sp.allocation_mode === 'priority_waterfall' ? 'priority_waterfall' : 'pro_rata');
        setPolicyStaffEnabled(Boolean(sp.staff_child_policy?.enabled));
        setPolicyStaffDiscountPct(String(sp.staff_child_policy?.tuition_discount_percent ?? 0));
        setPolicyStaffExemptPtf(Array.isArray(sp.staff_child_policy?.exempt_buckets) ? sp.staff_child_policy.exempt_buckets.includes('ptf') : true);
        setPolicyAllowArrears(sp.allow_prior_arrears_onboarding !== false);
      }
      const thresh = Number(s.fee_gate_threshold)||0;
      setGateEnabled(s.fee_gate_enabled !== false);
      setGateMode(thresh===0 && s.fee_gate_mode==='fixed' ? 'any' : (s.fee_gate_mode||'fixed'));
      setGateThreshold(thresh ? String(thresh) : '');
      setShieldEnabled(!!s.fee_shield_enabled);
      setShieldMode(s.fee_shield_mode||'warn');
      setFallbackEmail(s.fallback_email || '');
      setSettingsOpen(true);
    } catch (e) { console.error(e); }
  };

  const handleSaveSettings = async () => {
    if (!window.electronAPI?.fees?.saveSettings) return;

    const bankValidation = validateBankAccounts(bankAccounts);
    if (!bankValidation.ok) {
      showIndicator(`❌ ${bankValidation.error}`);
      if (Swal) {
        Swal.fire({
          title: 'Validation Error',
          text: bankValidation.error,
          icon: 'error',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#ef4444'
        });
      }
      return;
    }

    setSavingSettings(true);
    try {
      const patch: any = {
        reminder_date_1: reminder1,
        reminder_date_2: reminder2,
        bank_accounts:   bankAccounts.filter(a => a.bank.trim() && a.number.trim()),
        active_bank_account_id: activeBankAccountId,
        installment_plans: installPlans
          .filter(i => i.label.trim() && i.percent > 0)
          .map(i => ({
            label: i.label.trim(),
            percent: i.percent,
            max_occurrences: i.max_occurrences !== undefined ? i.max_occurrences : 1
          })),
        allow_manual_payments: allowManualPayments,
        allow_custom_payments: allowCustomPayments,
        fee_gate_enabled:   gateEnabled,
        fee_gate_mode:      gateMode === 'any' ? 'fixed' : gateMode,
        fee_gate_threshold: gateMode === 'any' ? 0 : (Number(gateThreshold)||0),
        fallback_email:     fallbackEmail.trim(),
      };
      patch.fee_shield_enabled = shieldEnabled; patch.fee_shield_mode = shieldMode;
      patch.allow_manual_receipts = allowManualReceipts;
      const res = await window.electronAPI.fees.saveSettings(patch);
      try {
        await (window as any).electronAPI?.policies?.save?.({
          fees: {
            allocation_mode: policyAllocationMode,
            allow_manual_receipts: allowManualReceipts,
            allow_prior_arrears_onboarding: policyAllowArrears,
            staff_child_policy: {
              enabled: policyStaffEnabled,
              exempt_buckets: policyStaffExemptPtf ? ['ptf'] : [],
              tuition_discount_percent: Math.min(100, Math.max(0, Number(policyStaffDiscountPct) || 0)),
            },
          },
        });
      } catch (_) {}
      if (res?.ok) {
        // Re-fetch settings so newly assigned bank account IDs are reflected in state
        try {
          const freshRes = await window.electronAPI.fees.getSettings();
          if (freshRes?.ok && freshRes.data?.bank_accounts) {
            setBankAccounts(freshRes.data.bank_accounts);
            if (freshRes.data.active_bank_account_id) {
              setActiveBankAccountId(freshRes.data.active_bank_account_id);
            }
          }
        } catch (_) {}

        setSettingsOpen(false);
        showIndicator('✅ Settings saved');
        if (Swal) {
          Swal.fire({
            title: 'Settings Saved',
            text: 'Financial settings and settlement bank accounts have been saved successfully.',
            icon: 'success',
            background: '#0b0f19',
            color: '#fff',
            confirmButtonColor: '#00E5FF'
          });
        }
      } else {
        showIndicator(`❌ ${res?.error || 'Failed to save settings'}`);
        if (Swal) {
          Swal.fire({
            title: 'Error Saving Settings',
            text: res?.error || 'Failed to save settings.',
            icon: 'error',
            background: '#0b0f19',
            color: '#fff',
            confirmButtonColor: '#ef4444'
          });
        }
      }
    } catch (err) {
      showIndicator('❌ Save settings error');
      if (Swal) {
        Swal.fire({
          title: 'Error',
          text: err.message || 'An unexpected error occurred.',
          icon: 'error',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#ef4444'
        });
      }
    } finally { setSavingSettings(false); }
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // DIAMOND: Record Payment
  // ═══════════════════════════════════════════════════════════════════════════
  // Check bot status whenever the record-payment or receipt modal opens
  useEffect(() => {
    if (!payStudent && !receiptTarget) return;
    window.electronAPI?.pulse?.status?.().then((s: { status: string }) => {
      const alive = s?.status === 'ready';
      setBotLive(alive);
      if (payStudent) setSendReceipt(alive); // pre-check if bot is live, admin can uncheck
    }).catch(() => { setBotLive(false); if (payStudent) setSendReceipt(false); });
  }, [payStudent, receiptTarget]);

  const handlePaymentSubmit = async () => {
    if (!payStudent) return;
    const payValidation = validatePaymentInput(payStudent, payAmount, payMethod, payRef);
    if (!payValidation.ok) {
      showIndicator(`❌ ${payValidation.error}`);
      return;
    }
    setRecordingPay(true);
    try {
      const payNum = Number(payAmount);
      const currentBal = Math.max(0, (payStudent.balance ?? 0));
      const hasExcess = currentBal > 0 && payNum > currentBal && holdAdvanceExcess;
      const termPaymentAmt = hasExcess ? currentBal : payNum;
      const excessAmt = hasExcess ? payNum - currentBal : 0;

      const res = await window.electronAPI.fees.recordPayment({
        student_id: payStudent.id, academic_session: sessionRef.current, term: termRef.current,
        amount: termPaymentAmt, payment_method: payMethod, reference_number: payRef.trim(), note: payNote.trim(),
        send_receipt: sendReceipt,
      });

      if (res?.ok) {
        if (excessAmt > 0) {
          try {
            await window.electronAPI.fees.recordAdvancePayment({
              student_id: payStudent.id,
              amount: excessAmt,
              payment_method: payMethod,
              reference_number: payRef.trim() ? `${payRef.trim()}-ADV` : `ADV-${Date.now()}`,
              source_session: sessionRef.current,
              source_term: termRef.current,
              target_term: advanceTargetTerm,
              note: `Advance deposit from overpayment (${payNote.trim() || 'Credit'})`
            });
          } catch (advErr: any) {
            console.warn('[FinancialHub] Failed to save advance excess:', advErr);
          }
        }

        setPayStudent(null);
        showIndicator('✅ Payment recorded' + (excessAmt > 0 ? ' & advance held' : ''));
        if (Swal) {
          Swal.fire({
            title: 'Payment Recorded',
            text: excessAmt > 0
              ? `Recorded ₦${fmt(termPaymentAmt)} for ${termRef.current} and safely held ₦${fmt(excessAmt)} as Advance Credit for ${advanceTargetTerm}.`
              : `Successfully recorded payment of ₦${fmt(payNum)} for ${payStudent.name}.`,
            icon: 'success',
            background: '#0b0f19',
            color: '#fff',
            confirmButtonColor: '#00E5FF'
          });
        }
        doLoadRoster(sessionRef.current, termRef.current, rosterPage, searchQuery, statusFilter, classFilterRef.current);
      } else {
        showIndicator('❌ Payment record failed');
        if (Swal) {
          Swal.fire({
            title: 'Recording Failed',
            text: res?.error || 'Failed to record fee payment.',
            icon: 'error',
            background: '#0b0f19',
            color: '#fff',
            confirmButtonColor: '#ef4444'
          });
        }
      }
    } catch (err: any) {
      showIndicator('❌ Payment recording error');
      if (Swal) {
        Swal.fire({
          title: 'Error',
          text: err.message || 'An unexpected error occurred.',
          icon: 'error',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#ef4444'
        });
      }
    } finally { setRecordingPay(false); }
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // DIAMOND: Ledger
  // ═══════════════════════════════════════════════════════════════════════════
  const openLedger = async (sid: string, name: string) => {
    setLedgerStudent({ id:sid, name });
    setLedgerTx([]); setLoadingLedger(true);
    setAdvanceBalance({ total_available: 0, advances: [] });
    try {
      const [res, advRes] = await Promise.all([
        window.electronAPI.fees.getTransactions({ student_id:sid, academic_session:sessionRef.current, term:termRef.current }),
        window.electronAPI.fees.getAdvanceBalance({ student_id:sid }).catch(() => null)
      ]);
      if (res?.ok) setLedgerTx(res.data||[]);
      if (advRes?.ok) setAdvanceBalance({ total_available: advRes.total_available || 0, advances: advRes.advances || [] });
    } finally { setLoadingLedger(false); }
  };

  const handleApplyAdvance = async () => {
    if (!ledgerStudent) return;
    setApplyingAdvance(true);
    try {
      const res = await window.electronAPI.fees.applyAdvanceCredit({
        student_id: ledgerStudent.id,
        academic_session: sessionRef.current,
        term: termRef.current
      });
      if (res?.ok) {
        showIndicator(`✅ Applied ₦${fmt(res.offset_applied)} advance credit`);
        if (Swal) {
          Swal.fire({
            title: 'Advance Credit Applied',
            text: `Successfully applied ₦${fmt(res.offset_applied)} to ${termRef.current} fees. Remaining balance: ₦${fmt(res.new_balance)}.`,
            icon: 'success',
            background: '#0b0f19',
            color: '#fff',
            confirmButtonColor: '#00E5FF'
          });
        }
        openLedger(ledgerStudent.id, ledgerStudent.name);
        doLoadRoster(sessionRef.current, termRef.current, rosterPage, searchQuery, statusFilter, classFilterRef.current);
      } else {
        if (Swal) {
          Swal.fire({
            title: 'Offset Failed',
            text: res?.error || 'Could not apply advance credit.',
            icon: 'info',
            background: '#0b0f19',
            color: '#fff',
            confirmButtonColor: '#00E5FF'
          });
        }
      }
    } catch (err: any) {
      showIndicator('❌ ' + (err.message || 'Error applying advance credit'));
    } finally {
      setApplyingAdvance(false);
    }
  };

  const handleRefundSubmit = async () => {
    const refValidation = validateRefundInput(refundTarget, refundAmt, refundReason);
    if (!refValidation.ok) {
      if (Swal) {
        Swal.fire({
          title: 'Validation Error',
          text: refValidation.error,
          icon: 'warning',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#b8860b'
        });
      }
      return;
    }

    setSubmittingRefund(true);
    try {
      const res = await window.electronAPI.fees.refund({
        studentId: refundTarget.studentId,
        txRef: refundTarget.txRef,
        amount: Number(refundAmt),
        reason: refundReason.trim()
      });

      if (res?.ok) {
        if (Swal) {
          Swal.fire({
            title: 'Refund Processed',
            text: 'Refund has been successfully initiated and recorded.',
            icon: 'success',
            background: '#0b0f19',
            color: '#fff',
            confirmButtonColor: '#4CAF50'
          });
        }
        setRefundTarget(null);
        setRefundAmt('');
        setRefundReason('');
        
        // Refresh Ledger
        if (ledgerStudent) {
          openLedger(ledgerStudent.id, ledgerStudent.name);
        }
        // Refresh roster
        doLoadRoster(sessionRef.current, termRef.current, rosterPage, searchQuery, statusFilter, classFilterRef.current);
      } else {
        throw new Error(res?.error || 'Refund initiation failed.');
      }
    } catch (err: any) {
      if (Swal) {
        Swal.fire({
          title: 'Refund Error',
          text: err.message,
          icon: 'error',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#ef4444'
        });
      }
    } finally {
      setSubmittingRefund(false);
    }
  };

  const handleSendReceiptPdf = async () => {
    if (!receiptTarget) return;
    setSendingReceipt(true);
    try {
      const res = await window.electronAPI.fees.sendReceiptPdf({
        studentId: receiptTarget.studentId,
        txRef: receiptTarget.txRef,
        txId: receiptTarget.txId
      });
      if (res?.ok) {
        showIndicator(res.fallback ? 'ℹ️ Receipt sent via WhatsApp (Text Fallback)' : '✅ PDF Receipt dispatched to WhatsApp!');
        setReceiptTarget(null);
      } else {
        throw new Error(res?.error || 'Failed to dispatch WhatsApp PDF receipt.');
      }
    } catch (err: any) {
      if (Swal) {
        Swal.fire({
          title: 'WhatsApp Failed',
          text: err.message,
          icon: 'error',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#ef4444'
        });
      }
    } finally {
      setSendingReceipt(false);
    }
  };

  const handlePrintReceipt = async (format: 'a4' | 'thermal') => {
    if (!receiptTarget) return;
    setPrintingReceipt(true);
    try {
      const res = await window.electronAPI.fees.printReceipt({
        studentId: receiptTarget.studentId,
        txRef: receiptTarget.txRef,
        txId: receiptTarget.txId,
        format
      });
      if (res?.ok) {
        showIndicator('🖨️ Local print job sent to spooler!');
        setReceiptTarget(null);
      } else {
        throw new Error(res?.error || 'Local printing failed.');
      }
    } catch (err: any) {
      if (Swal) {
        Swal.fire({
          title: 'Print Error',
          text: err.message,
          icon: 'error',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#ef4444'
        });
      }
    } finally {
      setPrintingReceipt(false);
    }
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // FEE PULSE
  // ═══════════════════════════════════════════════════════════════════════════
  const handleTriggerPulse = async () => {
    const ok = Swal
      ? (await Swal.fire({
          title: 'Trigger Fee Reminders?',
          text: 'Send WhatsApp reminders to ALL parents with outstanding balances?',
          icon: 'info',
          showCancelButton: true,
          confirmButtonColor: '#f59e0b',
          confirmButtonText: '🚀 Yes, Send',
          background: '#0b0f19',
          color: '#fff'
        })).isConfirmed
      : confirm('Send outstanding fee reminders?');
    if (!ok) return;
    setDispatchPulse(true);
    window.electronAPI?.send('trigger-fee-reminders');
    window.electronAPI?.on?.('fee-reminders-sent', (data: any) => {
      setDispatchPulse(false);
      if (Swal) {
        Swal.fire({
          title: 'Pulse Dispatched',
          text: `Sent reminders to ${data.count} parents.`,
          icon: 'success',
          background: '#0b0f19',
          color: '#fff',
          confirmButtonColor: '#00E5FF'
        });
      }
    });
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // RENDER
  // ═══════════════════════════════════════════════════════════════════════════
  return (
    <div style={{ display:'flex', flexDirection:'column', height:'100%', overflow:'hidden', position:'relative' }}>

      {/* ── VIEW HEADER (V1 exact) ── */}
      <div className="view-header">
        <div>
          <h2 className="view-title">💳 Financial Hub</h2>
          <p className="view-sub" id="fees-subtitle">
            Full financial ledger — record payments, view transaction history, and enforce Fee Shield.
          </p>
        </div>
        <div style={{ display:'flex', gap:'10px', alignItems:'center' }}>
          {indicator && (
            <span id="fees-save-indicator" style={{ fontSize:'12px', color:indicator.color, transition:'opacity 0.3s' }}>
              {indicator.text}
            </span>
          )}
          {/* Search input — V1 places it in the view-header via NexusUI.injectSearch */}
          <div style={{ display:'flex', alignItems:'center', gap:'6px', background:'rgba(255,255,255,0.05)', border:'1px solid rgba(255,255,255,0.1)', borderRadius:'8px', padding:'5px 10px', height:'32px' }}>
            <span style={{ fontSize:'13px', color:'var(--text-dim)' }}>🔍</span>
            <input
              type="text"
              value={searchVal}
              onChange={e => setSearchVal(e.target.value)}
              placeholder="Search by name, ID, admission no, parent, or phone..."
              style={{ background:'none', border:'none', color:'var(--text-main)', fontSize:'12px', width:'250px', outline:'none' }}
            />
          </div>
          <button
            className="primary-btn"
            onClick={() => (window as any).showModuleSetupGuide?.('fees')}
            style={{ padding:'7px 16px', fontSize:'12px', background:'rgba(0,229,255,0.1)', border:'1px solid rgba(0,229,255,0.3)', color:'#00e5ff', boxShadow:'none' }}
          >
            💡 Setup Guide
          </button>
          <button
            id="btn-trigger-fee-pulse"
            onClick={handleTriggerPulse}
            disabled={dispatchPulse}
            className="primary-btn"
            style={{ padding:'7px 16px', fontSize:'12px', background:'rgba(212,175,55,0.15)', border:'1px solid rgba(212,175,55,0.4)', color:'var(--gold)', boxShadow:'none' }}
          >
            {dispatchPulse ? '⌛ Sending...' : '🚀 Trigger Fee Pulse'}
          </button>
          <button
            id="btn-fees-settings"
            onClick={handleOpenSettings}
            title="Financial Hub Settings"
            className="small-btn"
            style={{ fontSize:'16px', padding:'6px 10px', background:'rgba(255,255,255,0.06)', borderColor:'var(--glass-border)' }}
          >
            ⚙️
          </button>
        </div>
      </div>

      {/* ── TAB RAIL (V1 exact) ── */}
      <div
        className="fees-tab-rail"
        onWheel={(e) => {
          if (e.deltaY !== 0) {
            e.currentTarget.scrollLeft += e.deltaY;
          }
        }}
        style={{
          display: 'flex',
          gap: '4px',
          padding: '0 20px',
          borderBottom: '1px solid var(--glass-border)',
          flexShrink: 0,
          overflowX: 'auto',
          overflowY: 'hidden',
          whiteSpace: 'nowrap',
          scrollbarWidth: 'thin',
        }}
      >
        <button
          id="fees-tab-btn-dashboard"
          className={`fees-tab-btn${activeTab==='dashboard'?' active':''}`}
          onClick={() => setActiveTab('dashboard')}
        >
          📊 Dashboard
        </button>
        {(['roster','arrears','structure','adjustments'] as const).map(tab => {
          const labels = { roster:'📋 Fee Roster', arrears:'⏳ Arrears', structure:'🏗️ Fee Structure', adjustments:'🎓 Adjustments' };
          return (
            <button
              key={tab}
              id={`fees-tab-btn-${tab}`}
              className={`fees-tab-btn${activeTab===tab?' active':''}`}
              onClick={() => setActiveTab(tab)}
            >
              {labels[tab]}
            </button>
          );
        })}
        <button
          id="fees-tab-btn-receipts"
          className={`fees-tab-btn${activeTab==='receipts'?' active':''}`}
          onClick={() => setActiveTab('receipts')}
          style={{ position:'relative' }}
        >
          📄 Receipts
          {receiptBadge > 0 && (
            <span id="receipts-badge" style={{ display:'inline-block', background:'#ff4444', color:'#fff', borderRadius:'50%', fontSize:'10px', fontWeight:700, padding:'1px 5px', position:'absolute', top:'4px', right:'4px', lineHeight:1.4 }}>
              {receiptBadge}
            </span>
          )}
        </button>
        <button
          id="fees-tab-btn-online-payments"
          className={`fees-tab-btn${activeTab==='online-payments'?' active':''}`}
          onClick={() => setActiveTab('online-payments')}
        >
          💳 Online Payments
        </button>
        <button
          id="fees-tab-btn-optional-orders"
          className={`fees-tab-btn${activeTab==='optional-orders'?' active':''}`}
          onClick={() => setActiveTab('optional-orders')}
        >
          📦 Optional Orders
        </button>
        <button
          id="fees-tab-btn-student-extras"
          className={`fees-tab-btn${activeTab==='student-extras'?' active':''}`}
          onClick={() => setActiveTab('student-extras')}
        >
          🎒 Student Extras
        </button>
        <button
          id="fees-tab-btn-import"
          className={`fees-tab-btn${activeTab==='import'?' active':''}`}
          onClick={() => setActiveTab('import')}
        >
          📥 Bulk Import
        </button>
        <button
          id="fees-tab-btn-pulse-reports"
          className={`fees-tab-btn${activeTab==='pulse-reports'?' active':''}`}
          onClick={() => setActiveTab('pulse-reports')}
        >
          📡 Pulse Reports
        </button>
      </div>

      {/* ══════════════════════════════════════════════════════════════════════
          TAB PANELS
      ══════════════════════════════════════════════════════════════════════ */}
      <div style={{ flex:1, overflow:'hidden', display:'flex', flexDirection:'column' }}>

        {/* ══ TAB: FINANCIAL DASHBOARD ══ */}
        {activeTab === 'dashboard' && (
          <div id="fees-tab-dashboard" style={{ flex:1, overflowY:'auto', padding:'24px 28px', display:'flex', flexDirection:'column', gap:'24px' }}>
            {/* Header & Term Selector */}
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', flexWrap:'wrap', gap:'16px' }}>
              <div>
                <h3 style={{ margin:0, fontSize:'18px', fontWeight:700, color:'var(--text-main)' }}>
                  📊 Financial Operations &amp; Tuition Intelligence
                </h3>
                <p style={{ margin:'4px 0 0', fontSize:'12px', color:'var(--text-dim)' }}>
                  Executive cash flow, fee collection targets, and gate debt clearance for {selectedSession} ({selectedTerm}).
                </p>
              </div>

              <div style={{ display:'flex', gap:'12px', alignItems:'center' }}>
                <select
                  value={selectedSession}
                  onChange={e => {
                    const s = e.target.value;
                    setSelectedSession(s);
                    sessionRef.current = s;
                    loadDbSummary(s, termRef.current, searchQuery, classFilterRef.current);
                  }}
                  className="modern-input"
                  style={{ width:'130px', fontSize:'12px' }}
                >
                  {sessions.map(s => <option key={s} value={s}>{s}</option>)}
                </select>

                <select
                  value={selectedTerm}
                  onChange={e => {
                    const t = e.target.value;
                    setSelectedTerm(t);
                    termRef.current = t;
                    loadDbSummary(sessionRef.current, t, searchQuery, classFilterRef.current);
                  }}
                  className="modern-input"
                  style={{ width:'140px', fontSize:'12px' }}
                >
                  {termsList.map(t => <option key={t} value={t}>{t}</option>)}
                </select>

                <button
                  onClick={() => loadDbSummary(selectedSession, selectedTerm, searchQuery, classFilterRef.current)}
                  className="small-btn"
                  style={{ padding:'7px 14px', fontSize:'12px' }}
                >
                  🔄 Refresh
                </button>
              </div>
            </div>

            {/* Metric KPI Cards Ribbon (Horizontal Scroll) */}
            <div style={{ display:'flex', gap:'16px', overflowX:'auto', overflowY:'hidden', flexShrink:0, minHeight:'125px', paddingBottom:'12px', scrollSnapType:'x mandatory' }}>
              {/* Card 1: Outstanding Debt */}
              <div style={{ minWidth:'240px', flexShrink:0, scrollSnapAlign:'start', background:'linear-gradient(135deg, rgba(239,68,68,0.12), rgba(15,23,42,0.6))', border:'1px solid rgba(239,68,68,0.25)', borderRadius:'14px', padding:'18px 20px' }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                  <span style={{ fontSize:'11px', fontWeight:700, textTransform:'uppercase', color:'#f87171', letterSpacing:'0.5px' }}>Total Outstanding</span>
                  <span style={{ fontSize:'16px' }}>⚠️</span>
                </div>
                <div style={{ fontSize:'24px', fontWeight:800, color:'#fca5a5', fontFamily:'var(--font-mono)', marginTop:'8px' }}>
                  ₦{fmt(dbSummary?.outstanding || 0)}
                </div>
                <div style={{ fontSize:'11px', color:'rgba(248,113,113,0.8)', marginTop:'6px' }}>
                  {(dbSummary?.unpaid || 0) + (dbSummary?.partial || 0)} students with arrears
                </div>
              </div>

              {/* Card 2: Gross Billed */}
              <div style={{ minWidth:'240px', flexShrink:0, scrollSnapAlign:'start', background:'linear-gradient(135deg, rgba(148,163,184,0.1), rgba(15,23,42,0.6))', border:'1px solid rgba(148,163,184,0.2)', borderRadius:'14px', padding:'18px 20px' }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                  <span style={{ fontSize:'11px', fontWeight:700, textTransform:'uppercase', color:'#94a3b8', letterSpacing:'0.5px' }}>Gross Billed</span>
                  <span style={{ fontSize:'16px' }}>🎓</span>
                </div>
                <div style={{ fontSize:'24px', fontWeight:800, color:'#f1f5f9', fontFamily:'var(--font-mono)', marginTop:'8px' }}>
                  ₦{fmt(dbSummary?.gross_billed ?? ((dbSummary?.total_billed || 0) + (dbSummary?.total_adjustments || 0)))}
                </div>
                <div style={{ fontSize:'11px', color:'var(--text-dim)', marginTop:'6px' }}>
                  Before ₦{fmt(dbSummary?.total_adjustments || 0)} waivers · {dbSummary?.total || 0} students
                </div>
              </div>

              {/* Card 3: Net Billable Target */}
              <div style={{ minWidth:'240px', flexShrink:0, scrollSnapAlign:'start', background:'linear-gradient(135deg, rgba(99,102,241,0.12), rgba(15,23,42,0.6))', border:'1px solid rgba(99,102,241,0.25)', borderRadius:'14px', padding:'18px 20px' }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                  <span style={{ fontSize:'11px', fontWeight:700, textTransform:'uppercase', color:'#818cf8', letterSpacing:'0.5px' }}>Net Billable Target</span>
                  <span style={{ fontSize:'16px' }}>🎯</span>
                </div>
                <div style={{ fontSize:'24px', fontWeight:800, color:'#c7d2fe', fontFamily:'var(--font-mono)', marginTop:'8px' }}>
                  ₦{fmt(dbSummary?.net_billable ?? dbSummary?.total_billed ?? 0)}
                </div>
                <div style={{ fontSize:'11px', color:'rgba(165,180,252,0.8)', marginTop:'6px' }}>
                  Payable after ₦{fmt(dbSummary?.total_adjustments || 0)} waivers
                </div>
              </div>

              {/* Card 4: Total Collected */}
              <div style={{ minWidth:'240px', flexShrink:0, scrollSnapAlign:'start', background:'linear-gradient(135deg, rgba(34,197,94,0.12), rgba(15,23,42,0.6))', border:'1px solid rgba(34,197,94,0.25)', borderRadius:'14px', padding:'18px 20px' }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                  <span style={{ fontSize:'11px', fontWeight:700, textTransform:'uppercase', color:'#4ade80', letterSpacing:'0.5px' }}>Total Collected</span>
                  <span style={{ fontSize:'16px' }}>💰</span>
                </div>
                <div style={{ fontSize:'24px', fontWeight:800, color:'#86efac', fontFamily:'var(--font-mono)', marginTop:'8px' }}>
                  ₦{fmt(dbSummary?.total_paid || 0)}
                </div>
                <div style={{ fontSize:'11px', color:'rgba(74,222,128,0.8)', marginTop:'6px' }}>
                  {(dbSummary?.net_billable || dbSummary?.total_billed || 0) > 0 ? Math.round(((dbSummary?.total_paid || 0) / (dbSummary?.net_billable || dbSummary?.total_billed || 1)) * 100) : 0}% of net target
                </div>
              </div>

              {/* Card 5: Online Payments (Paystack) */}
              <div style={{ minWidth:'240px', flexShrink:0, scrollSnapAlign:'start', background:'linear-gradient(135deg, rgba(16,185,129,0.12), rgba(15,23,42,0.6))', border:'1px solid rgba(16,185,129,0.25)', borderRadius:'14px', padding:'18px 20px' }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                  <span style={{ fontSize:'11px', fontWeight:700, textTransform:'uppercase', color:'#34d399', letterSpacing:'0.5px' }}>Online (Paystack)</span>
                  <span style={{ fontSize:'16px' }}>⚡</span>
                </div>
                <div style={{ fontSize:'24px', fontWeight:800, color:'#6ee7b7', fontFamily:'var(--font-mono)', marginTop:'8px' }}>
                  ₦{fmt(dbSummary?.online_paid || 0)}
                </div>
                <div style={{ fontSize:'11px', color:'rgba(52,211,153,0.8)', marginTop:'6px' }}>
                  Auto-verified portal payments
                </div>
              </div>

              {/* Card 6: Manual Entry */}
              <div style={{ minWidth:'240px', flexShrink:0, scrollSnapAlign:'start', background:'linear-gradient(135deg, rgba(6,182,212,0.12), rgba(15,23,42,0.6))', border:'1px solid rgba(6,182,212,0.25)', borderRadius:'14px', padding:'18px 20px' }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                  <span style={{ fontSize:'11px', fontWeight:700, textTransform:'uppercase', color:'#22d3ee', letterSpacing:'0.5px' }}>Manual Entry</span>
                  <span style={{ fontSize:'16px' }}>👛</span>
                </div>
                <div style={{ fontSize:'24px', fontWeight:800, color:'#a5f3fc', fontFamily:'var(--font-mono)', marginTop:'8px' }}>
                  ₦{fmt(dbSummary?.manual_paid || 0)}
                </div>
                <div style={{ fontSize:'11px', color:'rgba(34,211,238,0.8)', marginTop:'6px' }}>
                  Cash · Transfer · POS · Bank Teller
                </div>
              </div>

              {/* Card 7: Total Adjustments */}
              <div style={{ minWidth:'240px', flexShrink:0, scrollSnapAlign:'start', background:'linear-gradient(135deg, rgba(245,158,11,0.12), rgba(15,23,42,0.6))', border:'1px solid rgba(245,158,11,0.25)', borderRadius:'14px', padding:'18px 20px' }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                  <span style={{ fontSize:'11px', fontWeight:700, textTransform:'uppercase', color:'#fbbf24', letterSpacing:'0.5px' }}>Total Adjustments</span>
                  <span style={{ fontSize:'16px' }}>🏷️</span>
                </div>
                <div style={{ fontSize:'24px', fontWeight:800, color:'#fde68a', fontFamily:'var(--font-mono)', marginTop:'8px' }}>
                  ₦{fmt(dbSummary?.total_adjustments || 0)}
                </div>
                <div style={{ fontSize:'11px', color:'rgba(251,191,36,0.8)', marginTop:'6px' }}>
                  Scholarships, Waivers &amp; Discounts
                </div>
              </div>

              {/* Card 8: Status Breakdown */}
              <div style={{ minWidth:'280px', flexShrink:0, scrollSnapAlign:'start', background:'linear-gradient(135deg, rgba(168,85,247,0.12), rgba(15,23,42,0.6))', border:'1px solid rgba(168,85,247,0.25)', borderRadius:'14px', padding:'18px 20px', display:'flex', flexDirection:'column', justifyContent:'space-between' }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                  <span style={{ fontSize:'11px', fontWeight:700, textTransform:'uppercase', color:'#c084fc', letterSpacing:'0.5px' }}>Status Breakdown</span>
                  <span style={{ fontSize:'16px' }}>📊</span>
                </div>
                <div style={{ display:'grid', gridTemplateColumns:'repeat(4, 1fr)', gap:'8px', marginTop:'10px', textAlign:'center' }}>
                  <div>
                    <div style={{ fontSize:'10px', color:'#4ade80', fontWeight:700 }}>Cleared</div>
                    <div style={{ fontSize:'18px', fontWeight:800, color:'#fff', fontFamily:'var(--font-mono)' }}>{dbSummary?.cleared || 0}</div>
                  </div>
                  <div>
                    <div style={{ fontSize:'10px', color:'#fbbf24', fontWeight:700 }}>Partial</div>
                    <div style={{ fontSize:'18px', fontWeight:800, color:'#fff', fontFamily:'var(--font-mono)' }}>{dbSummary?.partial || 0}</div>
                  </div>
                  <div>
                    <div style={{ fontSize:'10px', color:'#f87171', fontWeight:700 }}>Unpaid</div>
                    <div style={{ fontSize:'18px', fontWeight:800, color:'#fff', fontFamily:'var(--font-mono)' }}>{dbSummary?.unpaid || 0}</div>
                  </div>
                  <div>
                    <div style={{ fontSize:'10px', color:'#94a3b8', fontWeight:700 }}>Unbilled</div>
                    <div style={{ fontSize:'18px', fontWeight:800, color:'#cbd5e1', fontFamily:'var(--font-mono)' }}>
                      {Math.max(0, (dbSummary?.total || 0) - ((dbSummary?.cleared || 0) + (dbSummary?.partial || 0) + (dbSummary?.unpaid || 0)))}
                    </div>
                  </div>
                </div>
                <div style={{ fontSize:'11px', color:'rgba(192,132,252,0.8)', marginTop:'6px', textAlign:'center' }}>
                  {dbSummary?.total || 0} active student profiles
                </div>
              </div>

              {/* Card 9: Bucket Allocation (Previous Debt · Tuition · PTF · PACs) */}
              {(() => {
                const bb = dbSummary?.bucket_breakdown;
                const isOnline = bucketViewMode === 'online';
                const priorCollected = isOnline ? (bb?.online?.prior_arrears || 0) : (bb?.prior_arrears?.collected || 0);
                const tuitionCollected = isOnline ? (bb?.online?.tuition || 0) : (bb?.tuition?.collected || 0);
                const ptfCollected = isOnline ? (bb?.online?.ptf || 0) : (bb?.ptf?.collected || 0);
                const pacsCollected = isOnline ? (bb?.online?.pacs || 0) : (bb?.pacs?.collected || 0);
                const priorBilled = bb?.prior_arrears?.billed || 0;
                const tuitionBilled = bb?.tuition?.billed || 0;
                const ptfBilled = bb?.ptf?.billed || 0;
                const pacsBilled = bb?.pacs?.billed || 0;
                const bucketTotalCollected = priorCollected + tuitionCollected + ptfCollected + pacsCollected;
                const bucketTotalBilled = priorBilled + tuitionBilled + ptfBilled + pacsBilled;
                return (
                  <div style={{ minWidth:'320px', flexShrink:0, scrollSnapAlign:'start', background:'linear-gradient(135deg, rgba(14,165,233,0.14), rgba(15,23,42,0.65))', border:'1px solid rgba(56,189,248,0.3)', borderRadius:'14px', padding:'16px 20px', display:'flex', flexDirection:'column', justifyContent:'space-between' }}>
                    <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', gap:'8px' }}>
                      <span style={{ fontSize:'11px', fontWeight:700, textTransform:'uppercase', color:'#38bdf8', letterSpacing:'0.5px' }}>Bucket Allocation</span>
                      <div style={{ display:'flex', background:'rgba(15,23,42,0.7)', borderRadius:'8px', padding:'2px', border:'1px solid rgba(56,189,248,0.2)' }}>
                        <button
                          onClick={() => setBucketViewMode('all')}
                          style={{ fontSize:'10px', fontWeight:700, padding:'2px 7px', borderRadius:'6px', border:'none', cursor:'pointer', background: !isOnline ? '#0ea5e9' : 'transparent', color: !isOnline ? '#0f172a' : '#94a3b8' }}
                        >
                          All
                        </button>
                        <button
                          onClick={() => setBucketViewMode('online')}
                          style={{ fontSize:'10px', fontWeight:700, padding:'2px 7px', borderRadius:'6px', border:'none', cursor:'pointer', background: isOnline ? '#10b981' : 'transparent', color: isOnline ? '#0f172a' : '#94a3b8' }}
                        >
                          Paystack
                        </button>
                      </div>
                    </div>
                    <div style={{ display:'flex', flexDirection:'column', gap:'4px', marginTop:'8px', fontSize:'12px' }}>
                      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                        <span style={{ color:'#fbbf24', fontWeight:600 }}>Prev. Debt</span>
                        <span style={{ fontFamily:'var(--font-mono)', fontWeight:700, color:'#fde68a' }}>
                          ₦{fmt(priorCollected)}
                          <span style={{ fontSize:'10px', color:'rgba(148,163,184,0.85)', fontWeight:500 }}> / ₦{fmt(priorBilled)}</span>
                        </span>
                      </div>
                      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                        <span style={{ color:'#cbd5e1', fontWeight:600 }}>Tuition</span>
                        <span style={{ fontFamily:'var(--font-mono)', fontWeight:700, color:'#6ee7b7' }}>
                          ₦{fmt(tuitionCollected)}
                          <span style={{ fontSize:'10px', color:'rgba(148,163,184,0.85)', fontWeight:500 }}> / ₦{fmt(tuitionBilled)}</span>
                        </span>
                      </div>
                      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                        <span style={{ color:'#cbd5e1', fontWeight:600 }}>PTF Levy</span>
                        <span style={{ fontFamily:'var(--font-mono)', fontWeight:700, color:'#7dd3fc' }}>
                          ₦{fmt(ptfCollected)}
                          <span style={{ fontSize:'10px', color:'rgba(148,163,184,0.85)', fontWeight:500 }}> / ₦{fmt(ptfBilled)}</span>
                        </span>
                      </div>
                      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                        <span style={{ color:'#cbd5e1', fontWeight:600 }}>PACs</span>
                        <span style={{ fontFamily:'var(--font-mono)', fontWeight:700, color:'#c4b5fd' }}>
                          ₦{fmt(pacsCollected)}
                          <span style={{ fontSize:'10px', color:'rgba(148,163,184,0.85)', fontWeight:500 }}> / ₦{fmt(pacsBilled)}</span>
                        </span>
                      </div>
                      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', borderTop:'1px solid rgba(148,163,184,0.2)', paddingTop:'4px', marginTop:'2px', fontSize:'11px' }}>
                        <span style={{ color:'#94a3b8', fontWeight:700 }}>Total</span>
                        <span style={{ fontFamily:'var(--font-mono)', fontWeight:800, color:'#f8fafc' }}>
                          ₦{fmt(bucketTotalCollected)}
                          <span style={{ fontSize:'10px', color:'rgba(148,163,184,0.85)', fontWeight:500 }}> / ₦{fmt(bucketTotalBilled)}</span>
                        </span>
                      </div>
                    </div>
                    <div style={{ fontSize:'10px', color:'rgba(125,211,252,0.8)', marginTop:'6px' }}>
                      {isOnline ? 'Paystack collections by bucket (T+1 payout)' : 'All ledger payments (Online + Manual)'}
                    </div>
                  </div>
                );
              })()}
            </div>

            {/* Quick Navigation Cards */}
            <div>
              <h4 style={{ margin:'0 0 12px', fontSize:'13px', fontWeight:600, color:'var(--text-dim)', textTransform:'uppercase', letterSpacing:'0.5px' }}>
                Fast Operational Navigation
              </h4>
              <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(240px, 1fr))', gap:'14px' }}>
                <div
                  onClick={() => setActiveTab('roster')}
                  style={{ background:'rgba(255,255,255,0.03)', border:'1px solid var(--glass-border)', borderRadius:'12px', padding:'16px', cursor:'pointer', transition:'all 0.2s' }}
                  onMouseEnter={e => (e.currentTarget.style.borderColor = 'rgba(0,229,255,0.4)')}
                  onMouseLeave={e => (e.currentTarget.style.borderColor = 'var(--glass-border)')}
                >
                  <div style={{ fontSize:'15px', fontWeight:700, color:'var(--text-main)', display:'flex', alignItems:'center', gap:'8px' }}>
                    📋 Fee Roster
                  </div>
                  <div style={{ fontSize:'12px', color:'var(--text-dim)', marginTop:'4px' }}>
                    View complete student fee ledger, print debt lists, and export Excel rosters.
                  </div>
                </div>

                <div
                  onClick={() => setActiveTab('structure')}
                  style={{ background:'rgba(255,255,255,0.03)', border:'1px solid var(--glass-border)', borderRadius:'12px', padding:'16px', cursor:'pointer', transition:'all 0.2s' }}
                  onMouseEnter={e => (e.currentTarget.style.borderColor = 'rgba(0,229,255,0.4)')}
                  onMouseLeave={e => (e.currentTarget.style.borderColor = 'var(--glass-border)')}
                >
                  <div style={{ fontSize:'15px', fontWeight:700, color:'var(--text-main)', display:'flex', alignItems:'center', gap:'8px' }}>
                    🏗️ Fee Structure
                  </div>
                  <div style={{ fontSize:'12px', color:'var(--text-dim)', marginTop:'4px' }}>
                    Configure class tuition line items, bank accounts, and bulk-apply to classes.
                  </div>
                </div>

                <div
                  onClick={() => setActiveTab('adjustments')}
                  style={{ background:'rgba(255,255,255,0.03)', border:'1px solid var(--glass-border)', borderRadius:'12px', padding:'16px', cursor:'pointer', transition:'all 0.2s' }}
                  onMouseEnter={e => (e.currentTarget.style.borderColor = 'rgba(0,229,255,0.4)')}
                  onMouseLeave={e => (e.currentTarget.style.borderColor = 'var(--glass-border)')}
                >
                  <div style={{ fontSize:'15px', fontWeight:700, color:'var(--text-main)', display:'flex', alignItems:'center', gap:'8px' }}>
                    🎓 Adjustments
                  </div>
                  <div style={{ fontSize:'12px', color:'var(--text-dim)', marginTop:'4px' }}>
                    Record scholarships, bursaries, staff discounts, and humanitarian fee waivers.
                  </div>
                </div>

                <div
                  onClick={() => setActiveTab('receipts')}
                  style={{ background:'rgba(255,255,255,0.03)', border:'1px solid var(--glass-border)', borderRadius:'12px', padding:'16px', cursor:'pointer', transition:'all 0.2s' }}
                  onMouseEnter={e => (e.currentTarget.style.borderColor = 'rgba(0,229,255,0.4)')}
                  onMouseLeave={e => (e.currentTarget.style.borderColor = 'var(--glass-border)')}
                >
                  <div style={{ fontSize:'15px', fontWeight:700, color:'var(--text-main)', display:'flex', alignItems:'center', gap:'8px' }}>
                    📄 Receipts &amp; Transactions
                  </div>
                  <div style={{ fontSize:'12px', color:'var(--text-dim)', marginTop:'4px' }}>
                    Inspect payment transactions, generate official PDF receipts, and audit collections.
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ══ TAB: FEE ROSTER ══ */}
        {activeTab === 'roster' && (
          <div id="fees-tab-roster" style={{ display:'flex', flexDirection:'column', flex:1, overflow:'hidden' }}>

            {/* Term Context Bar — V1 inline style override of ph-config-strip */}
            <div className="ph-config-strip" style={{ display:'flex', gap:'14px', alignItems:'center', flexWrap:'wrap', padding:'14px 20px', flexShrink:0, background:'transparent', border:'none', borderRadius:0, marginBottom:0 }}>
              <div className="ph-config-group">
                <Lbl>Session</Lbl>
                <select id="fees-session-select" value={selectedSession} onChange={e => {
                    const newSession = e.target.value;
                    setSelectedSession(newSession);
                    sessionRef.current = newSession;
                    setRosterPage(0);
                    doLoadRoster(newSession, termRef.current, 0, searchQuery, statusFilter, classFilterRef.current);
                  }}
                  className="modern-input" style={{ width:'130px', fontSize:'12px' }}>
                  {sessions.map(s => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>
              <div className="ph-config-group">
                <Lbl>Term</Lbl>
                <select id="fees-term-select" value={selectedTerm} onChange={e => {
                    const newTerm = e.target.value;
                    setSelectedTerm(newTerm);
                    termRef.current = newTerm;
                    setRosterPage(0);
                    doLoadRoster(sessionRef.current, newTerm, 0, searchQuery, statusFilter, classFilterRef.current);
                  }}
                  className="modern-input" style={{ width:'140px', fontSize:'12px' }}>
                  {termsList.map(t => <option key={t} value={t}>{t}</option>)}
                </select>
              </div>
              <div className="ph-config-group">
                <Lbl>Filter</Lbl>
                <select id="fees-status-filter" value={statusFilter} onChange={e => {
                    const newFilter = e.target.value;
                    setStatusFilter(newFilter);
                    setRosterPage(0);
                    doLoadRoster(sessionRef.current, termRef.current, 0, searchQuery, newFilter, classFilterRef.current);
                  }}
                  className="modern-input" style={{ width:'130px', fontSize:'12px' }}>
                  <option value="all">All Students</option>
                  <option value="unpaid">Unpaid Only</option>
                  <option value="partial">Partial Only</option>
                  <option value="cleared">Cleared Only</option>
                </select>
              </div>
              <div className="ph-config-group">
                <Lbl>Class</Lbl>
                <select
                  id="fees-class-filter"
                  value={classFilter}
                  onChange={e => {
                    const val = e.target.value;
                    setClassFilter(val);
                    classFilterRef.current = val;
                    setRosterPage(0);
                    doLoadRoster(sessionRef.current, termRef.current, 0, searchQuery, statusFilter, val);
                  }}
                  className="modern-input"
                  style={{ width:'155px', fontSize:'12px' }}
                >
                  <option value="All Classes">All Classes</option>
                  {uniqueClasses.map(cls => (
                    <option key={cls} value={cls}>{cls}</option>
                  ))}
                </select>
              </div>
              <div style={{ marginLeft:'auto', display:'flex', gap:'10px', alignItems:'center' }}>
                <span id="fees-summary-pill" style={{ fontSize:'12px', background:'rgba(0,0,0,0.25)', border:'1px solid var(--glass-border)', borderRadius:'20px', padding:'4px 14px', color:'var(--text-dim)', whiteSpace:'nowrap' }}>
                  {summaryText}
                </span>
                <button
                  id="btn-fees-export-csv"
                  onClick={handleExportRosterCsv}
                  className="primary-btn"
                  style={{ padding:'7px 16px', fontSize:'12px', background:'rgba(255,255,255,0.06)', border:'1px solid rgba(255,255,255,0.15)' }}
                >
                  📤 Export CSV
                </button>
                <button
                  id="btn-fees-export-pdf"
                  onClick={handleExportRosterPdf}
                  disabled={exportingPdf}
                  className="primary-btn"
                  title="Export this roster as a branded PDF report"
                  style={{ padding:'7px 16px', fontSize:'12px', background:'rgba(218,165,32,0.10)', border:'1px solid rgba(218,165,32,0.35)', color:'#daa520' }}
                >
                  {exportingPdf ? '⌛ Generating…' : '🖨️ Export PDF'}
                </button>
                <button
                  id="btn-fees-view-reports"
                  onClick={() => setActiveTab('pulse-reports')}
                  className="primary-btn"
                  title="View Fee Pulse audit report and delivery metrics"
                  style={{ padding:'7px 16px', fontSize:'12px', background:'rgba(0,229,255,0.07)', border:'1px solid rgba(0,229,255,0.2)', color:'#00e5ff' }}
                >
                  📊 View Reports
                </button>
                <button id="btn-fees-load" onClick={handleLoad} disabled={loading} className="primary-btn" style={{ padding:'7px 18px', fontSize:'12px' }}>
                  {loading ? '⌛ Loading...' : 'Load'}
                </button>
              </div>
            </div>

            {/* Fee Roster Table — V1 exact */}
            <div className="table-container" style={{ flex:1, overflowY:'auto', overflowX:'auto' }}>
              <table className="data-table" id="fees-table" style={{ minWidth: '750px' }}>
                <thead>
                  <tr>
                    <th style={{ width:'32px' }}>#</th>
                    <th>Student Name</th>
                    <th>Class</th>
                    <th style={{ textAlign:'right' }}>Total Billed (₦)</th>
                    <th style={{ textAlign:'right' }}>Amount Paid (₦)</th>
                    <th style={{ textAlign:'right' }}>Balance (₦)</th>
                    <th style={{ textAlign:'center' }}>Status</th>
                    <th style={{ textAlign:'center' }}>Due Date</th>
                    <th id="fees-th-actions" style={{ textAlign:'center' }}>Actions</th>
                    <th style={{ width:'32px' }} />
                  </tr>
                </thead>
                <tbody id="fees-tbody">
                  {loading ? (
                    <tr><td colSpan={9} style={{ textAlign:'center', padding:'40px', color:'var(--text-dim)' }}>Loading…</td></tr>
                  ) : filteredRoster.length === 0 ? (
                    <tr><td colSpan={9} style={{ textAlign:'center', padding:'50px', color:'var(--text-dim)' }}>
                      {roster.length === 0
                        ? <>Select a session and term, then click <strong>Load</strong>.</>
                        : 'No students match the selected filter.'}
                    </td></tr>
                  ) : filteredRoster.map((row, i) => {
                    const pend   = pendingEdits[row.student_id] as any;
                    const billed = pend?.total_billed !== undefined ? pend.total_billed : row.total_billed;
                    const paid   = pend?.total_paid   !== undefined ? pend.total_paid   : row.total_paid;
                    const rawBal = (billed as number) - (paid as number);
                    const bal    = Math.max(0, rawBal);
                    const advanceCredit = Math.max(0, (paid as number) - (billed as number));
                    const due    = pend?.next_due_date !== undefined ? pend.next_due_date : row.next_due_date;
                    // Re-derive status from live values (pending edits change it)
                    const st: 'cleared'|'partial'|'unpaid' = rawBal <= 0 ? 'cleared' : (paid as number) > 0 ? 'partial' : 'unpaid';
                    const sc = STATUS_CONFIG[st];
                    const isExpanded = expandedStudentId === row.student_id;
                    const studentExtras = studentExtrasCache[row.student_id] || [];
                    const colSpan = 10;
                    return (
                      <>
                        <tr key={row.student_id} data-id={row.student_id}
                          style={{ cursor: 'pointer' }}
                          onClick={() => {
                            if (isExpanded) {
                              setExpandedStudentId(null);
                            } else {
                              setExpandedStudentId(row.student_id);
                              if (!studentExtrasCache[row.student_id]) {
                                loadStudentExtras(row.student_id, selectedSession, selectedTerm);
                              }
                            }
                          }}
                        >
                          <td style={{ color:'var(--text-dim)', fontSize:'12px' }}>{rosterPage*PAGE_SIZE+i+1}</td>
                          <td style={{ fontWeight:500 }}>{row.name}</td>
                          <td style={{ fontSize:'12px', color:'var(--text-dim)' }}>{row.class_name}</td>
                          {/* Total Billed */}
                          <td style={{ textAlign:'right', fontFamily:'var(--font-mono)', fontSize:'13px' }}>₦{fmt(billed)}</td>
                          {/* Amount Paid */}
                          <td style={{ textAlign:'right', fontFamily:'var(--font-mono)', fontSize:'13px', color:'#4CAF50' }}>₦{fmt(paid)}</td>
                          {/* Balance */}
                          <td style={{ textAlign:'right', fontFamily:'var(--font-mono)', fontSize:'13px', color: bal>0 ? '#FF5252' : '#4CAF50' }}>
                            <div>₦{fmt(bal)}</div>
                            {advanceCredit > 0 && (
                              <div style={{ fontSize:'10px', color:'#00E5FF', fontWeight:600 }} title="Advance credit / overpayment">
                                (+₦{fmt(advanceCredit)} credit)
                              </div>
                            )}
                            {Number(row.prior_balance) > 0 && (
                              <div style={{ fontSize:'10px', color:'#F59E0B', fontWeight:600 }} title="Prior term arrears">
                                +₦{fmt(Number(row.prior_balance))} prior
                              </div>
                            )}
                          </td>
                          {/* Status */}
                          <td style={{ textAlign:'center' }}>
                            <span style={{ display:'inline-block', padding:'3px 10px', borderRadius:'12px', fontSize:'11px', fontWeight:600, background:sc.bg, color:sc.color }}>{sc.label}</span>
                          </td>
                          {/* Due Date */}
                          <td style={{ textAlign:'center', fontSize:'12px' }}>{fmtDate(due as string)}</td>
                          {/* Actions */}
                          <td style={{ textAlign:'center', whiteSpace:'nowrap' }} onClick={e => e.stopPropagation()}>
                            <button onClick={() => { setPayStudent({id:row.student_id, name:row.name, total_billed: row.total_billed, term_billed: row.term_billed, prior_arrears: row.prior_arrears, total_paid: row.total_paid, balance: bal, prior_balance: row.prior_balance || 0, is_staff_child: Boolean(row.is_staff_child), class_name: row.class_name}); setPayAmount(''); setPayRef(''); setPayNote(''); setPayMethod('cash'); setHoldAdvanceExcess(true); }} className="small-btn btn-record-payment" style={{ fontSize:'11px', padding:'4px 10px', marginRight:'4px', background:'rgba(0,229,255,0.08)', color:'var(--accent)', borderColor:'rgba(0,229,255,0.3)' }}>+Pay</button>
                            <button onClick={() => openLedger(row.student_id, row.name)} className="small-btn btn-view-ledger" style={{ fontSize:'11px', padding:'4px 10px', background:'rgba(255,255,255,0.05)', color:'var(--text-dim)', borderColor:'var(--glass-border)' }}>Ledger</button>
                          </td>
                          {/* Expand chevron */}
                          <td style={{ textAlign:'center', width:'32px', color:'var(--text-dim)', fontSize:'10px', userSelect:'none' }}>
                            {isExpanded ? '▲' : '▼'}
                          </td>
                        </tr>
                        {/* Expanded extras sub-row */}
                        {isExpanded && (
                          <tr key={`${row.student_id}-extras`} style={{ background:'rgba(0,229,255,0.03)' }}>
                            <td colSpan={colSpan} style={{ padding:'10px 24px 12px 36px', borderBottom:'1px solid rgba(0,229,255,0.1)' }}>
                              <div style={{ display:'flex', alignItems:'center', gap:'12px', flexWrap:'wrap' }}>
                                <span style={{ fontSize:'11px', fontWeight:600, color:'#00e5ff', textTransform:'uppercase', letterSpacing:'0.5px' }}>🧩 Extras:</span>
                                {loadingStudentExtras && !studentExtrasCache[row.student_id] ? (
                                  <span style={{ fontSize:'11px', color:'var(--text-dim)' }}>Loading…</span>
                                ) : studentExtras.length === 0 ? (
                                  <span style={{ fontSize:'11px', color:'var(--text-dim)', fontStyle:'italic' }}>No extras opted-in for this term.</span>
                                ) : studentExtras.map((ex: any) => (
                                  <div key={ex.extra_id} style={{ display:'inline-flex', alignItems:'center', gap:'6px', background:'rgba(0,229,255,0.08)', border:'1px solid rgba(0,229,255,0.2)', borderRadius:'20px', padding:'3px 10px', fontSize:'11px' }}>
                                    <span style={{ fontWeight:600 }}>{ex.item_name}</span>
                                    <span style={{ color:'#4CAF50', fontFamily:'var(--font-mono)' }}>₦{fmt(ex.amount)}</span>
                                    {ex.bank_name && (
                                      <span style={{ color:'var(--text-dim)' }}>· 🏦 {ex.bank_name}</span>
                                    )}
                                    <button
                                      title="Remove this extra selection"
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        await window.electronAPI?.feeExtras?.toggleSelection({
                                          student_id: row.student_id,
                                          extra_id: ex.extra_id,
                                          academic_session: selectedSession,
                                          term: selectedTerm,
                                          action: 'deselect',
                                        });
                                        // Invalidate cache to force reload on next expand
                                        setStudentExtrasCache(prev => { const n = {...prev}; delete n[row.student_id]; return n; });
                                        loadStudentExtras(row.student_id, selectedSession, selectedTerm);
                                      }}
                                      style={{ background:'none', border:'none', color:'#FF5252', cursor:'pointer', fontSize:'11px', padding:'0 2px', lineHeight:1 }}
                                    >✕</button>
                                  </div>
                                ))}
                              </div>
                            </td>
                          </tr>
                        )}
                      </>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Gold: Save bar / Pagination — V1: hidden when no edits, pagination inside */}
            <div id="fees-save-bar" style={{ display: unsavedCount>0 ? 'flex' : totalCount>PAGE_SIZE ? 'flex' : 'none', padding:'14px 20px', borderTop:'1px solid var(--glass-border)', background:'rgba(0,0,0,0.2)', alignItems:'center', justifyContent:'space-between', flexShrink:0 }}>
              {unsavedCount > 0 ? (
                <>
                  <span id="fees-pending-count" style={{ fontSize:'12px', color:'var(--text-dim)' }}>{unsavedCount} unsaved change{unsavedCount!==1?'s':''}</span>
                  <div style={{ display:'flex', gap:'10px' }}>
                    <button id="btn-fees-discard" className="secondary-btn" style={{ fontSize:'12px', padding:'7px 16px' }}
                      onClick={() => { setPendingEdits({}); doLoadRoster(sessionRef.current,termRef.current,rosterPage,searchQuery,statusFilter,classFilterRef.current); }}>
                      Discard
                    </button>
                    <button id="btn-fees-save-all" onClick={handleSaveAll} className="primary-btn" style={{ fontSize:'12px', padding:'7px 18px', background:'linear-gradient(135deg,#b8860b,#ffd700)', color:'#000', border:'none', boxShadow:'none' }}>
                      💾 Save All
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <span style={{ fontSize:'12px', color:'var(--text-dim)' }}>
                    {totalCount > 0 ? `Showing ${rosterPage*PAGE_SIZE+1}–${Math.min((rosterPage+1)*PAGE_SIZE,totalCount)} of ${totalCount} students` : ''}
                  </span>
                  <div id="fees-pagination" style={{ display:'flex', gap:'8px' }}>
                    <button className="small-btn" style={{ fontSize:'12px' }} disabled={rosterPage===0} onClick={() => handlePage(rosterPage-1)}>← Prev</button>
                    <button className="small-btn" style={{ fontSize:'12px' }} disabled={(rosterPage+1)*PAGE_SIZE>=totalCount} onClick={() => handlePage(rosterPage+1)}>Next →</button>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {/* ══ TAB: FEE STRUCTURE ══ */}
        {activeTab === 'arrears' && (
          <div id="fees-tab-arrears" style={{ flex:1, overflowY:'auto', padding:'20px 24px', display:'flex', flexDirection:'column', gap:'18px' }}>
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', flexWrap:'wrap', gap:'12px' }}>
              <div>
                <h3 style={{ margin:0, fontSize:'17px', fontWeight:700 }}>⏳ Previous Debts &amp; Arrears</h3>
                <p style={{ margin:'4px 0 0', fontSize:'12px', color:'var(--text-dim)' }}>
                  Unified previous-debt ledger combining manual opening balances and unpaid prior-term balances into a single synced amount. Payments clear <strong>0. Previous Debt</strong> before current-term Tuition, PACs (ILS), and PTF Levy.
                </p>
              </div>
              <div style={{ display:'flex', gap:'8px', flexWrap:'wrap' }}>
                <button
                  onClick={() => handleFeeCSV('arrears')}
                  className="secondary-btn"
                  style={{ fontSize:'12px', padding:'7px 14px' }}
                >
                  📥 Import Old Debts CSV
                </button>
                <button
                  onClick={() => { setSelectedArrearsStudent(null); setArrearsForm({ student_id:'', name:'', amount:'', note:'' }); setArrearsModalOpen(true); }}
                  className="primary-btn"
                  style={{ fontSize:'12px', padding:'7px 14px', background:'linear-gradient(135deg,#f59e0b,#d97706)', color:'#000', border:'none' }}
                >
                  + Add / Edit Old Debt
                </button>
              </div>
            </div>

            <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit,minmax(190px,1fr))', gap:'12px' }}>
              {[
                { label: 'Brought Forward', value: `₦${fmt(arrearsKpis.total_brought_forward)}`, color: '#f59e0b' },
                { label: 'Recovered This Term', value: `₦${fmt(arrearsKpis.total_recovered)}`, color: '#4CAF50' },
                { label: 'Remaining Owing', value: `₦${fmt(arrearsKpis.total_remaining)}`, color: '#FF5252' },
                { label: 'Students Owing Previously', value: String(arrearsKpis.owing_count), color: '#00E5FF' },
              ].map((kpi) => (
                <div key={kpi.label} style={{ background:'rgba(255,255,255,0.03)', border:'1px solid rgba(255,255,255,0.08)', borderRadius:'10px', padding:'14px 16px' }}>
                  <div style={{ fontSize:'11px', textTransform:'uppercase', letterSpacing:'0.05em', color:'var(--text-dim)', marginBottom:'6px' }}>{kpi.label}</div>
                  <div style={{ fontSize:'20px', fontWeight:700, color:kpi.color }}>{kpi.value}</div>
                </div>
              ))}
            </div>

            <div style={{ display:'flex', gap:'10px', alignItems:'center' }}>
              <input
                type="text"
                placeholder="Search student name, ID, admission no, or phone…"
                value={arrearsSearch}
                onChange={(e) => setArrearsSearch(e.target.value)}
                className="modern-input"
                style={{ flex:1, maxWidth:'420px', fontSize:'12px' }}
              />
              <button onClick={loadArrears} className="secondary-btn" style={{ fontSize:'12px', padding:'7px 14px' }}>
                🔄 Refresh
              </button>
            </div>

            <div style={{ overflowX:'auto', background:'rgba(255,255,255,0.02)', border:'1px solid rgba(255,255,255,0.07)', borderRadius:'10px' }}>
              <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'12px' }}>
                <thead>
                  <tr style={{ background:'rgba(255,255,255,0.04)', textAlign:'left', color:'var(--text-dim)', fontSize:'11px', textTransform:'uppercase' }}>
                    <th style={{ padding:'10px 12px' }}>Student</th>
                    <th style={{ padding:'10px 12px' }}>Class</th>
                    <th style={{ padding:'10px 12px', textAlign:'right' }}>Previous Debt</th>
                    <th style={{ padding:'10px 12px', textAlign:'right' }}>Recovered</th>
                    <th style={{ padding:'10px 12px', textAlign:'right' }}>Remaining Due</th>
                    <th style={{ padding:'10px 12px', textAlign:'right' }}>Current Term</th>
                    <th style={{ padding:'10px 12px', textAlign:'right' }}>Total Balance</th>
                    <th style={{ padding:'10px 12px', textAlign:'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {arrearsLoading ? (
                    <tr><td colSpan={8} style={{ padding:'24px', textAlign:'center', color:'var(--text-dim)' }}>Loading arrears ledger…</td></tr>
                  ) : arrearsRows.length === 0 ? (
                    <tr><td colSpan={8} style={{ padding:'24px', textAlign:'center', color:'var(--text-dim)' }}>No students currently carry previous debts or prior-term balances.</td></tr>
                  ) : arrearsRows.map((row) => (
                    <tr key={row.student_id} style={{ borderTop:'1px solid rgba(255,255,255,0.05)' }}>
                      <td style={{ padding:'10px 12px' }}>
                        <div style={{ fontWeight:600 }}>{row.name}</div>
                        <div style={{ fontSize:'11px', color:'var(--text-dim)' }}>
                          {row.student_id}{row.is_staff_child ? ' · 🎓 Staff Child' : ''}
                        </div>
                      </td>
                      <td style={{ padding:'10px 12px' }}>{row.class_name}{row.class_arm ? ` ${row.class_arm}` : ''}</td>
                      <td style={{ padding:'10px 12px', textAlign:'right', color:'#f59e0b', fontWeight:600 }}>₦{fmt(row.prior_arrears)}</td>
                      <td style={{ padding:'10px 12px', textAlign:'right', color:'#4CAF50' }}>₦{fmt(row.prior_paid)}</td>
                      <td style={{ padding:'10px 12px', textAlign:'right', color: row.prior_remaining > 0 ? '#FF5252' : '#4CAF50', fontWeight:600 }}>₦{fmt(row.prior_remaining)}</td>
                      <td style={{ padding:'10px 12px', textAlign:'right' }}>₦{fmt(row.term_billed)}</td>
                      <td style={{ padding:'10px 12px', textAlign:'right', color: (row.balance || 0) > 0 ? '#f59e0b' : '#4CAF50', fontWeight:600 }}>₦{fmt(row.balance)}</td>
                      <td style={{ padding:'10px 12px', textAlign:'right', whiteSpace:'nowrap' }}>
                        <button
                          onClick={() => {
                            setSelectedArrearsStudent({
                              id: row.student_id,
                              name: row.name,
                              class_name: row.class_name,
                              class_arm: row.class_arm,
                              admission_no: row.admission_no,
                              reg_no: row.reg_no,
                              parent_name: row.parent_name,
                              parent_phone: row.parent_phone,
                              parent_phone_2: row.parent_phone_2,
                              prior_arrears: row.prior_arrears,
                            });
                            setArrearsForm({ student_id: row.student_id, name: row.name, amount: String(row.prior_arrears || 0), note: '' });
                            setArrearsModalOpen(true);
                          }}
                          className="small-btn"
                          style={{ fontSize:'11px', padding:'4px 9px', marginRight:'6px' }}
                        >
                          Edit
                        </button>
                        <button
                          onClick={() => { setPayStudent({ id: row.student_id, name: row.name, total_billed: row.total_billed, term_billed: row.term_billed, prior_arrears: row.prior_arrears, total_paid: row.total_paid, balance: row.balance, prior_balance: row.prior_term_balance || 0, is_staff_child: Boolean(row.is_staff_child), class_name: row.class_name }); setPayAmount(''); setPayRef(''); setPayNote(''); setPayMethod('cash'); setHoldAdvanceExcess(true); }}
                          className="small-btn"
                          style={{ fontSize:'11px', padding:'4px 9px', background:'rgba(0,229,255,0.08)', color:'var(--accent)', borderColor:'rgba(0,229,255,0.3)' }}
                        >
                          +Pay
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {arrearsModalOpen && (
              <div style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.65)', backdropFilter:'blur(6px)', zIndex:1050, display:'flex', alignItems:'center', justifyContent:'center' }}>
                <div style={{ background:'var(--bg-panel)', border:'1px solid var(--glass-border)', borderRadius:'14px', padding:'24px 28px', width:'460px', maxWidth:'92vw' }}>
                  <h3 style={{ margin:'0 0 12px', fontSize:'16px' }}>Set / Update Opening Old Debt</h3>
                  <div style={{ display:'flex', flexDirection:'column', gap:'12px' }}>
                    <div>
                      <Lbl>Student</Lbl>
                      <StudentSearchPicker
                        selectedStudent={selectedArrearsStudent}
                        autoFocus={!selectedArrearsStudent}
                        onSelect={(stu) => {
                          setSelectedArrearsStudent(stu);
                          if (!stu) {
                            setArrearsForm(f => ({ ...f, student_id: '', name: '' }));
                            return;
                          }
                          const matchedRow = arrearsRows.find(row => row.student_id === stu.id);
                          const existingPrior = Math.max(0, Number(matchedRow?.prior_arrears ?? stu.prior_arrears ?? 0));
                          setArrearsForm(f => ({
                            ...f,
                            student_id: stu.id,
                            name: stu.name,
                            amount: existingPrior > 0 ? String(existingPrior) : f.amount,
                          }));
                        }}
                      />
                    </div>
                    <div>
                      <Lbl>Opening Old Debt Amount (₦)</Lbl>
                      <input type="number" min={0} className="modern-input" style={{ width:'100%' }} value={arrearsForm.amount} onChange={(e) => setArrearsForm(f => ({ ...f, amount: e.target.value }))} placeholder="e.g. 25000" />
                    </div>
                    <div>
                      <Lbl>Audit Note / Reason</Lbl>
                      <input type="text" className="modern-input" style={{ width:'100%' }} value={arrearsForm.note} onChange={(e) => setArrearsForm(f => ({ ...f, note: e.target.value }))} placeholder="e.g. Balance brought forward from 2025/2026 Third Term" />
                    </div>
                  </div>
                  <div style={{ display:'flex', justifyContent:'flex-end', gap:'10px', marginTop:'18px' }}>
                    <button className="secondary-btn" onClick={() => setArrearsModalOpen(false)}>Cancel</button>
                    <button className="primary-btn" disabled={savingArrears || !arrearsForm.student_id.trim()} onClick={handleSavePriorArrears} style={{ background:'linear-gradient(135deg,#f59e0b,#d97706)', color:'#000', border:'none' }}>
                      {savingArrears ? 'Saving…' : 'Save Old Debt'}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {activeTab === 'structure' && (
          <div id="fees-tab-structure" style={{ display:'flex', flexDirection:'column', flex:1, overflow:'hidden' }}>
            {/* Filter strip */}
            <div style={{ display:'flex', gap:'12px', alignItems:'center', padding:'16px 20px', borderBottom:'1px solid var(--glass-border)', flexShrink:0, flexWrap:'wrap' }}>
              <div className="ph-config-group">
                <Lbl>Class</Lbl>
                <Combobox
                  options={fullList}
                  value={structClass}
                  onChange={setStructClass}
                  style={{ width:'160px' }}
                />
              </div>
              <div className="ph-config-group">
                <Lbl>Applies To</Lbl>
                <select id="fs-term-filter" value={structTerm} onChange={e => setStructTerm(e.target.value)} className="modern-input" style={{ width:'140px', fontSize:'12px' }}>
                  <option value="All Terms">All Terms</option>
                  {termsList.map(t => <option key={t} value={t}>{t}</option>)}
                </select>
              </div>
              <div style={{ marginLeft:'auto', display:'flex', gap:'8px' }}>
                <button
                  id="btn-fs-copy-arms"
                  onClick={handleCopyToAllArms}
                  disabled={loadingStruct || !structClass || !structItems.length}
                  className="primary-btn"
                  style={{ padding:'7px 16px', fontSize:'12px', background:'rgba(255,255,255,0.08)', border:'1px solid rgba(255,255,255,0.15)' }}
                >
                  📋 Copy to all arms of {splitClass(structClass, configs).class_name}
                </button>
                <button id="btn-fs-load" onClick={loadStructure} disabled={loadingStruct} className="primary-btn" style={{ padding:'7px 16px', fontSize:'12px' }}>
                  {loadingStruct ? '⌛' : 'Load'}
                </button>
                <button id="btn-fs-apply" onClick={handleApplyToClass} disabled={applyingFs} className="primary-btn" style={{ padding:'7px 16px', fontSize:'12px', background:'linear-gradient(135deg,#1A237E,#00E5FF)', border:'none' }}>
                  {applyingFs ? '⌛ Applying...' : '⚡ Apply to Class'}
                </button>
              </div>
            </div>
            {/* Table */}
            <div className="table-container" style={{ flex:1, overflowY:'auto' }}>
              <table className="data-table" id="fs-table">
                <thead><tr>
                  <th>Fee Item</th>
                  <th style={{ width:'160px' }}>Applies To</th>
                  <th style={{ textAlign:'right', width:'140px' }}>Amount (₦)</th>
                  <th style={{ width:'180px' }}>Bank Routing</th>
                  <th style={{ width:'80px', textAlign:'center' }}>Action</th>
                </tr></thead>
                <tbody id="fs-tbody">
                  {loadingStruct ? (
                    <tr><td colSpan={5} style={{ textAlign:'center', padding:'30px', color:'var(--text-dim)' }}>Loading...</td></tr>
                  ) : structItems.length === 0 ? (
                    <tr><td colSpan={5} style={{ textAlign:'center', padding:'40px', color:'var(--text-dim)' }}>Select a class and click Load.</td></tr>
                  ) : structItems.map((item: any) => (
                    <tr key={item.id}>
                      <td style={{ fontWeight:500 }}>{item.item_name}</td>
                      <td style={{ fontSize:'12px', color:'var(--text-dim)' }}>{item.term}</td>
                      <td style={{ textAlign:'right', fontFamily:'var(--font-mono)', fontSize:'13px' }}>₦{fmt(item.amount)}</td>
                      <td style={{ fontSize:'12px' }}>
                        <select
                          className="modern-input"
                          style={{ width:'100%', fontSize:'11px', padding:'4px 8px', background:'var(--bg-card)' }}
                          value={item.bank_account_id ?? ''}
                          onChange={async e => {
                            const bankId = e.target.value ? Number(e.target.value) : null;
                            await window.electronAPI.feeStructure.upsertItem({
                              id: item.id,
                              className: item.class_name,
                              itemName: item.item_name,
                              term: item.term,
                              amount: item.amount,
                              bankAccountId: bankId,
                            });
                            loadStructure();
                          }}
                        >
                          <option value="">💵 Cash (no routing)</option>
                          {bankAccounts.filter((b: any) => b.id).map((b: any) => (
                            <option key={b.id} value={b.id}>
                              🏦 {b.bank} {b.name ? `(${b.name})` : b.number ? `(${b.number})` : ''}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td style={{ textAlign:'center' }}>
                        <button className="small-btn btn-fs-del" onClick={() => handleDeleteItem(item.id)} style={{ color:'#ff6b6b', borderColor:'rgba(255,107,107,0.2)' }}>✕</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td style={{ padding:'10px 12px' }}><input type="text" id="fs-new-name" placeholder="e.g. Tuition Fee" value={newName} onChange={e => setNewName(e.target.value)} className="modern-input" style={{ width:'100%', fontSize:'12px' }} /></td>
                    <td style={{ padding:'10px 12px' }}><select id="fs-new-term" value={newTerm} onChange={e => setNewTerm(e.target.value)} className="modern-input" style={{ width:'100%', fontSize:'12px' }}><option value="All Terms">All Terms</option>{termsList.map(t => <option key={t} value={t}>{t}</option>)}</select></td>
                    <td style={{ padding:'10px 12px' }}><input type="number" id="fs-new-amount" placeholder="e.g. 80000" min={0} value={newAmount} onChange={e => setNewAmount(e.target.value)} className="modern-input" style={{ width:'100%', textAlign:'right', fontSize:'12px' }} /></td>
                    <td style={{ padding:'10px 12px' }}>
                      <select
                        value={''}
                        className="modern-input"
                        style={{ width:'100%', fontSize:'11px', padding:'4px 8px' }}
                        disabled
                      >
                        <option value="">Set after add</option>
                      </select>
                    </td>
                    <td style={{ textAlign:'center', padding:'10px 12px' }}><button id="btn-fs-add-item" onClick={handleAddItem} disabled={addingItem||!newName.trim()||!newAmount} className="primary-btn" style={{ padding:'5px 12px', fontSize:'12px' }}>+ Add</button></td>
                  </tr>
                </tfoot>
              </table>
            </div>

            {/* Extras Sub-section (Optional Fee Items) */}
            <div style={{ borderTop:'1px solid var(--glass-border)', flexShrink:0 }}>
              <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', padding:'10px 20px', background:'rgba(0,0,0,0.15)' }}>
                <div style={{ display:'flex', alignItems:'center', gap:'10px' }}>
                  <span style={{ fontSize:'13px', fontWeight:600, color:'var(--text-dim)' }}>🧩 Optional Extras</span>
                  {extras.length > 0 && (
                    <span style={{ fontSize:'11px', background:'rgba(0,229,255,0.1)', color:'#00e5ff', borderRadius:'10px', padding:'1px 8px' }}>
                      {extras.length} item{extras.length !== 1 ? 's' : ''}
                    </span>
                  )}
                </div>
                <button
                  id="btn-fs-extras-toggle"
                  onClick={() => { setExtrasOpen(!extrasOpen); if (!extrasOpen && structClass) loadExtras(); }}
                  className="small-btn"
                  style={{ fontSize:'11px' }}
                >
                  {extrasOpen ? '▲ Hide' : '▼ Show Extras'}
                </button>
              </div>
              {extrasOpen && (
                <div id="fs-extras-panel" style={{ padding:'12px 20px', display:'flex', flexDirection:'column', gap:'8px' }}>
                  {loadingExtras ? (
                    <p style={{ fontSize:'12px', color:'var(--text-dim)' }}>Loading extras...</p>
                  ) : extras.length === 0 ? (
                    <p style={{ fontSize:'12px', color:'var(--text-dim)', margin:0 }}>No optional extras for {structClass} or All Classes.</p>
                  ) : extras.map((ex: any) => (
                    <div key={ex.id} style={{ display:'flex', alignItems:'center', gap:'10px', background:'rgba(255,255,255,0.03)', border:'1px solid rgba(255,255,255,0.08)', borderRadius:'8px', padding:'8px 12px' }}>
                      <span style={{ flex:1, fontSize:'13px', fontWeight:500 }}>{ex.item_name}</span>
                      <span style={{ fontSize:'12px', fontFamily:'var(--font-mono)', color:'#00e5ff' }}>₦{fmt(ex.amount)}</span>
                      <span style={{ fontSize:'11px', color:'var(--text-dim)' }}>{ex.term}</span>
                      {/* Scope badge — shows whether this extra is school-wide or class-specific */}
                      <span style={{
                        fontSize:'10px', fontWeight:600, padding:'1px 7px', borderRadius:'10px',
                        background: ex.class_name === 'All Classes' ? 'rgba(0,229,255,0.12)' : 'rgba(255,255,255,0.07)',
                        color: ex.class_name === 'All Classes' ? '#00e5ff' : 'var(--text-dim)',
                        border: ex.class_name === 'All Classes' ? '1px solid rgba(0,229,255,0.3)' : '1px solid rgba(255,255,255,0.1)',
                        whiteSpace: 'nowrap',
                      }}>
                        {ex.class_name === 'All Classes' ? '🌐 All Classes' : ex.class_name}
                      </span>
                      <span style={{ fontSize:'11px', color: ex.bank_account_id ? '#4CAF50' : 'var(--text-dim)' }}>
                        {ex.bank_name ? `🏦 ${ex.bank_name}` : '💵 Cash'}
                      </span>
                      <button
                        className="small-btn"
                        onClick={() => handleDeleteExtra(ex.id)}
                        style={{ color:'#ff6b6b', borderColor:'rgba(255,107,107,0.2)', fontSize:'11px', padding:'2px 8px' }}
                      >✕</button>
                    </div>
                  ))}
                  {/* Add new extra */}
                  <div style={{ display:'flex', gap:'8px', alignItems:'center', flexWrap:'wrap', paddingTop:'4px' }}>
                    <input
                      id="extras-new-name"
                      type="text"
                      placeholder="Item name (e.g. School Uniform)"
                      value={newExtraName}
                      onChange={e => setNewExtraName(e.target.value)}
                      className="modern-input"
                      style={{ flex:2, minWidth:'140px', fontSize:'12px' }}
                    />
                    <input
                      id="extras-new-amount"
                      type="number"
                      placeholder="Amount"
                      min={0}
                      value={newExtraAmount}
                      onChange={e => setNewExtraAmount(e.target.value)}
                      className="modern-input"
                      style={{ width:'110px', fontSize:'12px', textAlign:'right' }}
                    />
                    {/* Class scope — "All Classes" makes the extra visible to all students school-wide */}
                    <select
                      id="extras-new-class"
                      value={newExtraClass}
                      onChange={e => setNewExtraClass(e.target.value)}
                      className="modern-input"
                      style={{ width:'145px', fontSize:'12px' }}
                    >
                      <option value="All Classes">🌐 All Classes</option>
                      {fullList.map(c => <option key={c} value={c}>{c}</option>)}
                    </select>
                    <select
                      id="extras-new-term"
                      value={newExtraTerm}
                      onChange={e => setNewExtraTerm(e.target.value)}
                      className="modern-input"
                      style={{ width:'130px', fontSize:'12px' }}
                    >
                      <option value="All Terms">All Terms</option>
                      {termsList.map(t => <option key={t} value={t}>{t}</option>)}
                    </select>
                    <select
                      id="extras-new-bank"
                      value={newExtraBankId ?? ''}
                      onChange={e => setNewExtraBankId(e.target.value ? Number(e.target.value) : null)}
                      className="modern-input"
                      style={{ width:'140px', fontSize:'12px', background:'var(--bg-card)' }}
                    >
                      <option value="">💵 Cash (no routing)</option>
                      {bankAccounts.filter((b: any) => b.id).map((b: any) => (
                        <option key={b.id} value={b.id}>
                          🏦 {b.bank} {b.name ? `(${b.name})` : b.number ? `(${b.number})` : ''}
                        </option>
                      ))}
                    </select>
                    <button
                      id="btn-extras-add"
                      onClick={handleAddExtra}
                      disabled={addingExtra || !newExtraName.trim() || !newExtraAmount}
                      className="primary-btn"
                      style={{ padding:'5px 14px', fontSize:'12px' }}
                    >
                      {addingExtra ? '...' : '+ Add Extra'}
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', padding:'12px 20px', borderTop:'1px solid var(--glass-border)', flexShrink:0, background:'rgba(0,0,0,0.15)' }}>
              <span id="fs-class-count" style={{ fontSize:'12px', color:'var(--text-dim)' }}>{structClass ? `${structItems.length} item${structItems.length!==1?'s':''} for ${structClass}` : ''}</span>
              <span id="fs-total-display" style={{ fontSize:'15px', fontWeight:600 }}>Total ({structTerm}): ₦{fmt(structTotal)}</span>
            </div>
          </div>
        )}

        {/* ══ TAB: ADJUSTMENTS ══ */}
        {activeTab === 'adjustments' && (
          <div id="fees-tab-adjustments" style={{ display:'flex', flexDirection:'column', flex:1, overflow:'hidden' }}>
            <div style={{ display:'flex', gap:'12px', alignItems:'center', padding:'16px 20px', borderBottom:'1px solid var(--glass-border)', flexShrink:0, flexWrap:'wrap' }}>
              <span style={{ fontSize:'13px', fontWeight:500 }}>Fee Adjustments — Scholarships, Waivers &amp; Grants</span>
              <button id="btn-adj-add" onClick={() => { setAdjStudentStr(''); setAdjStudentId(''); setAdjAmount(''); setAdjDesc(''); setIsAdjOpen(true); }} className="primary-btn" style={{ marginLeft:'auto', padding:'7px 16px', fontSize:'12px' }}>+ New Adjustment</button>
            </div>
            <div className="table-container" style={{ flex:1, overflowY:'auto' }}>
              <table className="data-table" id="adj-table">
                <thead><tr>
                  <th>Student</th><th>Class</th><th>Type</th><th>Description</th>
                  <th style={{ textAlign:'right' }}>Amount (₦)</th><th>Approved By</th><th style={{ textAlign:'center' }}>Action</th>
                </tr></thead>
                <tbody id="adj-tbody">
                  {loadingAdj ? (
                    <tr><td colSpan={7} style={{ textAlign:'center', padding:'40px', color:'var(--text-dim)' }}>Loading...</td></tr>
                  ) : adjustments.length === 0 ? (
                    <tr><td colSpan={7} style={{ textAlign:'center', padding:'40px', color:'var(--text-dim)' }}>No adjustments this term.</td></tr>
                  ) : adjustments.map(adj => (
                    <tr key={adj.id}>
                      <td style={{ fontWeight:500 }}>{adj.student_name}</td>
                      <td style={{ fontSize:'12px', color:'var(--text-dim)' }}>{adj.class_name}</td>
                      <td style={{ fontSize:'12px' }}>{ADJ_EMOJI[adj.adjustment_type]||'🏷️'} {adj.adjustment_type.replace('_',' ')}</td>
                      <td style={{ fontSize:'12px', color:'var(--text-dim)' }}>{adj.description||'—'}</td>
                      <td style={{ textAlign:'right', fontFamily:'var(--font-mono)', fontSize:'13px', color:'#4CAF50' }}>₦{fmt(adj.amount)}</td>
                      <td style={{ fontSize:'11px', color:'var(--text-dim)' }}>{adj.approved_by}</td>
                      <td style={{ textAlign:'center' }}>
                        <button className="small-btn btn-adj-del" onClick={() => handleDeleteAdj(adj.id)} style={{ color:'#ff6b6b', borderColor:'rgba(255,107,107,0.2)' }}>✕</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* ══ TAB: RECEIPTS ══ */}
        {activeTab === 'receipts' && (
          <div id="fees-tab-receipts" style={{ display:'flex', flexDirection:'column', flex:1, overflow:'hidden' }}>
            <div style={{ padding:'16px 20px 8px', display:'flex', justifyContent:'space-between', alignItems:'center', borderBottom:'1px solid var(--glass-border)', flexShrink:0 }}>
              <div>
                <div style={{ fontWeight:600, fontSize:'15px' }}>📄 Payment Receipts</div>
                <div style={{ fontSize:'12px', color:'var(--text-dim)', marginTop:'2px' }}>Review and approve parent-submitted proof of payment</div>
              </div>
              <button onClick={loadReceipts} className="small-btn" style={{ fontSize:'12px' }}>🔄 Refresh</button>
            </div>
            <div style={{ flex:1, overflowY:'auto', padding:'0 20px 20px' }}>
              {receipts.length === 0 ? (
                <div id="receipts-empty" style={{ textAlign:'center', padding:'60px 20px', color:'var(--text-dim)' }}>
                  <div style={{ fontSize:'40px', marginBottom:'12px' }}>✅</div>
                  <div style={{ fontSize:'14px', fontWeight:600 }}>All caught up!</div>
                  <div style={{ fontSize:'12px', marginTop:'4px' }}>No pending payment receipts to review.</div>
                </div>
              ) : (
                <table className="data-table" id="receipts-table">
                  <thead><tr>
                    <th>Student</th><th>Via</th><th>Amount</th><th>Reference</th>
                    <th>Payer Name</th><th>Match</th><th>Submitted</th><th>Actions</th>
                  </tr></thead>
                  <tbody id="receipts-tbody">
                    {receipts.map(r => {
                      const pct  = r.name_match_score!==null ? Math.round(r.name_match_score*100) : null;
                      const mClr = pct!==null&&pct>=80?'#4CAF50':pct!==null&&pct>=50?'#FFB300':'#ff4444';
                      const mLbl = pct!==null&&pct>=80?'🟢':pct!==null&&pct>=50?'🟡':'🔴';
                      const hasImg = r.file_type?.startsWith('image/');
                      const hasPdf = r.file_type==='application/pdf'&&r.pdf_raw_text;
                      return (
                        <tr key={r.id}>
                          <td><div style={{ fontWeight:600 }}>{r.student_name}</div><div style={{ fontSize:'11px', color:'var(--text-dim)' }}>{r.class_name}</div></td>
                          <td>{r.submitted_via==='whatsapp' ? <span style={{ color:'#25D366',fontSize:'11px' }}>📱 WhatsApp</span> : <span style={{ color:'var(--accent)',fontSize:'11px' }}>🌐 Portal</span>}</td>
                          <td style={{ fontWeight:600 }}>{r.extracted_amount?`₦${fmt(r.extracted_amount)}`:'—'}</td>
                          <td style={{ fontSize:'11px', color:'var(--text-dim)' }}>{r.extracted_reference||'—'}</td>
                          <td style={{ fontSize:'11px' }}>{r.extracted_payer_name||'—'}</td>
                          <td>{pct!==null?<span style={{ color:mClr,fontSize:'11px' }} title={`${pct}% match`}>{mLbl} {pct}%</span>:<span style={{ color:'var(--text-dim)',fontSize:'11px' }}>—</span>}</td>
                          <td style={{ fontSize:'11px', color:'var(--text-dim)' }}>{r.created_at?new Date(r.created_at).toLocaleDateString('en-NG'):'—'}</td>
                          <td style={{ display:'flex', gap:'6px', flexWrap:'wrap' }}>
                            {hasImg && <button className="tbl-action-btn" style={{ color:'#00e5ff',borderColor:'rgba(0,229,255,0.3)' }} onClick={() => setLightbox({ type:'image', src:`data:${r.file_type};base64,${r.file_data_b64}` })}>👁️ View</button>}
                            {hasPdf && <button className="tbl-action-btn" style={{ color:'#00e5ff',borderColor:'rgba(0,229,255,0.3)' }} onClick={() => setLightbox({ type:'pdf', src:r.pdf_raw_text||'' })}>📄 View</button>}
                            <button className="tbl-action-btn" style={{ color:'#4CAF50',borderColor:'rgba(76,175,80,0.3)' }} onClick={() => openApprove(r)}>✅ Approve</button>
                            <button className="tbl-action-btn" onClick={() => { setRejectR(r); setRejectReason(''); }}>❌ Reject</button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        )}

        {/* ── Student Extras Panel ──────────────────────────────────────────── */}
        {activeTab === 'student-extras' && (
          <div id="fees-tab-student-extras" style={{ flex:1, overflowY:'auto', padding:'24px 28px', display:'flex', flexDirection:'column', gap:'20px' }}>
            {/* Header */}
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', flexWrap:'wrap', gap:'10px' }}>
              <div>
                <div style={{ fontWeight:700, fontSize:'16px' }}>🎒 Student Extras & Optional Billing</div>
                <div style={{ fontSize:'12px', color:'var(--text-dim)', marginTop:'2px' }}>
                  Manage the school's optional extras catalog and assign extra items to students.
                </div>
              </div>
              <div style={{ display:'flex', gap:'8px' }}>
                <button
                  className="small-btn"
                  onClick={seLoadCatalog}
                  disabled={seLoadingCatalog}
                  style={{ fontSize:'12px', padding:'6px 12px' }}
                >
                  {seLoadingCatalog ? '⌛' : '🔄 Refresh Catalog'}
                </button>
                <button
                  className="primary-btn"
                  onClick={() => setSeShowNewForm(v => !v)}
                  style={{ fontSize:'12px', padding:'6px 14px' }}
                >
                  {seShowNewForm ? '✕ Cancel' : '＋ New Catalog Extra'}
                </button>
              </div>
            </div>

            {/* New Extra Item Form */}
            {seShowNewForm && (
              <div style={{ background:'rgba(255,255,255,0.04)', border:'1px solid var(--glass-border)', borderRadius:'10px', padding:'16px 20px', display:'flex', flexDirection:'column', gap:'12px' }}>
                <div style={{ fontWeight:600, fontSize:'13px', color:'var(--text-main)' }}>Create New Master Extra Item</div>
                <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(180px, 1fr))', gap:'10px' }}>
                  <div>
                    <label style={{ fontSize:'11px', color:'var(--text-dim)', display:'block', marginBottom:'4px' }}>Item Name</label>
                    <input
                      placeholder="e.g. Uniform, Books, Cardigan"
                      value={seNewItem.item_name}
                      onChange={e => setSeNewItem(p => ({ ...p, item_name: e.target.value }))}
                      style={{ width:'100%', padding:'8px 10px', borderRadius:'6px', border:'1px solid var(--glass-border)', background:'rgba(255,255,255,0.05)', color:'var(--text-main)', fontSize:'13px' }}
                    />
                  </div>
                  <div>
                    <label style={{ fontSize:'11px', color:'var(--text-dim)', display:'block', marginBottom:'4px' }}>Amount (₦)</label>
                    <input
                      placeholder="e.g. 24000"
                      type="number"
                      value={seNewItem.amount}
                      onChange={e => setSeNewItem(p => ({ ...p, amount: e.target.value }))}
                      style={{ width:'100%', padding:'8px 10px', borderRadius:'6px', border:'1px solid var(--glass-border)', background:'rgba(255,255,255,0.05)', color:'var(--text-main)', fontSize:'13px' }}
                    />
                  </div>
                  <div>
                    <label style={{ fontSize:'11px', color:'var(--text-dim)', display:'block', marginBottom:'4px' }}>Applicable Class</label>
                    <select
                      value={seNewItem.class_name}
                      onChange={e => setSeNewItem(p => ({ ...p, class_name: e.target.value }))}
                      style={{ width:'100%', padding:'8px 10px', borderRadius:'6px', border:'1px solid var(--glass-border)', background:'rgba(255,255,255,0.05)', color:'var(--text-main)', fontSize:'13px' }}
                    >
                      <option value="All Classes">All Classes</option>
                      {fullList.map(c => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </div>
                  <div>
                    <label style={{ fontSize:'11px', color:'var(--text-dim)', display:'block', marginBottom:'4px' }}>Term</label>
                    <select
                      value={seNewItem.term}
                      onChange={e => setSeNewItem(p => ({ ...p, term: e.target.value }))}
                      style={{ width:'100%', padding:'8px 10px', borderRadius:'6px', border:'1px solid var(--glass-border)', background:'rgba(255,255,255,0.05)', color:'var(--text-main)', fontSize:'13px' }}
                    >
                      <option value="All Terms">All Terms</option>
                      <option value="1st Term">1st Term</option>
                      <option value="2nd Term">2nd Term</option>
                      <option value="3rd Term">3rd Term</option>
                    </select>
                  </div>
                </div>
                <div style={{ display:'flex', justifyContent:'flex-end', gap:'8px' }}>
                  <button
                    className="small-btn"
                    onClick={() => setSeShowNewForm(false)}
                    style={{ padding:'7px 14px', fontSize:'12px' }}
                  >
                    Cancel
                  </button>
                  <button
                    className="primary-btn"
                    disabled={seCreatingItem || !seNewItem.item_name.trim() || !seNewItem.amount}
                    onClick={seHandleCreateMasterExtra}
                    style={{ padding:'7px 20px', fontSize:'12px' }}
                  >
                    {seCreatingItem ? 'Saving…' : 'Save Item to Catalog'}
                  </button>
                </div>
              </div>
            )}

            {/* Student Search Box */}
            <div style={{ position:'relative', width:'100%' }}>
              <label style={{ fontSize:'12px', fontWeight:600, color:'var(--text-main)', display:'block', marginBottom:'6px' }}>
                🔍 Select Student to Assign & Manage Extras
              </label>
              <div style={{ display:'flex', gap:'8px' }}>
                <input
                  placeholder="Search student by name, ID, admission no, parent, or phone..."
                  value={seSearch}
                  onChange={e => {
                    setSeSearch(e.target.value);
                    seSearchStudents(e.target.value);
                  }}
                  style={{ flex:1, padding:'10px 14px', borderRadius:'8px', border:'1px solid var(--glass-border)', background:'rgba(255,255,255,0.05)', color:'var(--text-main)', fontSize:'13px' }}
                />
                {seSelectedStudent && (
                  <button
                    className="small-btn"
                    onClick={() => {
                      setSeSelectedStudent(null);
                      setSeSummary(null);
                      setSeSearch('');
                    }}
                    style={{ fontSize:'12px', padding:'0 14px' }}
                  >
                    ✕ Clear Student
                  </button>
                )}
              </div>

              {/* Autocomplete Dropdown */}
              {seSearch && seStudents.length > 0 && (
                <div style={{
                  position:'absolute', top:'100%', left:0, right:0, marginTop:'4px',
                  background:'var(--bg-dark)', border:'1px solid var(--glass-border)',
                  borderRadius:'8px', maxHeight:'260px', overflowY:'auto', zIndex:1000,
                  boxShadow:'0 12px 32px rgba(0,0,0,0.6)'
                }}>
                  {seStudents.map((s: any) => {
                    const sid = s.id || s.student_id;
                    const sClass = s.class_name + (s.class_arm ? ' ' + s.class_arm : '');
                    return (
                      <div
                        key={sid}
                        onClick={() => {
                          setSeSearch(s.name);
                          setSeStudents([]);
                          seLoadSummary(s);
                        }}
                        style={{
                          padding:'10px 16px', cursor:'pointer',
                          borderBottom:'1px solid rgba(255,255,255,0.04)',
                          display:'flex', justifyContent:'space-between', alignItems:'center',
                          transition:'background 0.15s'
                        }}
                        onMouseEnter={e => (e.currentTarget.style.background = 'rgba(255,255,255,0.08)')}
                        onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
                      >
                        <div>
                          <span style={{ fontWeight:600, color:'var(--text-main)' }}>{s.name}</span>
                          <span style={{ color:'var(--text-dim)', marginLeft:'8px', fontSize:'11px' }}>({sid})</span>
                        </div>
                        <span style={{ fontSize:'12px', color:'var(--accent)', fontWeight:500 }}>
                          {sClass}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Loading Indicator */}
            {seLoadingSummary && <div style={{ textAlign:'center', color:'var(--text-dim)', padding:'24px 0' }}>Loading student billing record…</div>}

            {/* Student Selected View */}
            {seSelectedStudent && seSummary && !seLoadingSummary && (
              <div style={{ display:'flex', flexDirection:'column', gap:'16px', background:'rgba(255,255,255,0.02)', border:'1px solid var(--glass-border)', borderRadius:'12px', padding:'20px' }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', flexWrap:'wrap', gap:'10px' }}>
                  <div>
                    <h3 style={{ margin:0, fontSize:'16px', fontWeight:700, color:'var(--text-main)' }}>
                      👤 {seSelectedStudent.name}
                    </h3>
                    <p style={{ margin:'4px 0 0', fontSize:'12px', color:'var(--text-dim)' }}>
                      Class: <strong style={{ color:'var(--text-main)' }}>{seSelectedStudent.class_name}{seSelectedStudent.class_arm ? ' ' + seSelectedStudent.class_arm : ''}</strong> · Student ID: {seSelectedStudent.id || seSelectedStudent.student_id}
                    </p>
                  </div>
                </div>

                {/* Summary Cards */}
                <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(130px, 1fr))', gap:'10px' }}>
                  {[
                    { label:'Base Tuition', value: seSummary.baseFee, color:'var(--text-dim)' },
                    { label:'Extras Billed', value: seSummary.extrasFee, color:'#f59e0b' },
                    { label:'Total Billed', value: seSummary.totalBilled, color:'var(--text-main)' },
                    { label:'Total Paid', value: seSummary.totalPaid, color:'#22c55e' },
                    { label:'Balance Due', value: seSummary.balance, color: seSummary.balance > 0 ? '#ef4444' : '#22c55e' },
                  ].map(c => (
                    <div key={c.label} style={{ background:'rgba(255,255,255,0.04)', border:'1px solid var(--glass-border)', borderRadius:'8px', padding:'12px 14px' }}>
                      <div style={{ fontSize:'10px', color:'var(--text-dim)', textTransform:'uppercase', letterSpacing:'0.05em' }}>{c.label}</div>
                      <div style={{ fontSize:'15px', fontWeight:700, color:c.color, marginTop:'4px' }}>₦{Number(c.value||0).toLocaleString()}</div>
                    </div>
                  ))}
                </div>

                {/* Assigned Extras Table */}
                <div style={{ background:'rgba(255,255,255,0.03)', border:'1px solid var(--glass-border)', borderRadius:'10px', overflow:'hidden' }}>
                  <div style={{ padding:'12px 16px', borderBottom:'1px solid var(--glass-border)', fontWeight:600, fontSize:'13px', display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                    <span>Assigned Extras for {termRef.current || 'Active Term'}</span>
                    <span style={{ fontSize:'11px', color:'var(--text-dim)' }}>{seSummary.assignedExtras.length} items</span>
                  </div>
                  {seSummary.assignedExtras.length === 0 ? (
                    <div style={{ padding:'24px', textAlign:'center', fontSize:'13px', color:'var(--text-dim)' }}>
                      No extras currently assigned to this student. Choose an item below to assign.
                    </div>
                  ) : (
                    <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'13px' }}>
                      <thead>
                        <tr style={{ background:'rgba(255,255,255,0.04)' }}>
                          {['Item', 'Amount', 'Fulfillment', 'Action'].map(h => (
                            <th key={h} style={{ padding:'8px 14px', textAlign:'left', color:'var(--text-dim)', fontWeight:600, fontSize:'11px' }}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {seSummary.assignedExtras.map((e: any) => (
                          <tr key={e.selection_id} style={{ borderTop:'1px solid rgba(255,255,255,0.04)' }}>
                            <td style={{ padding:'10px 14px', fontWeight:500 }}>{e.item_name}</td>
                            <td style={{ padding:'10px 14px', color:'#f59e0b', fontWeight:600 }}>₦{Number(e.amount).toLocaleString()}</td>
                            <td style={{ padding:'10px 14px' }}>
                              <span style={{ fontSize:'11px', padding:'2px 8px', borderRadius:'4px', background: e.is_fulfilled ? 'rgba(34,197,94,0.15)' : 'rgba(239,68,68,0.12)', color: e.is_fulfilled ? '#22c55e' : '#f87171' }}>
                                {e.is_fulfilled ? '✅ Fulfilled' : '⏳ Pending'}
                              </span>
                            </td>
                            <td style={{ padding:'10px 14px' }}>
                              <button
                                className="small-btn"
                                disabled={seRemovingId === e.selection_id}
                                onClick={() => seHandleRemoveExtra(e.selection_id, e.extra_id)}
                                style={{ fontSize:'11px', padding:'4px 10px', color:'#f87171', borderColor:'rgba(239,68,68,0.3)', background:'rgba(239,68,68,0.08)' }}
                              >
                                {seRemovingId === e.selection_id ? '…' : 'Remove & Deduct'}
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>

                {/* Assign Extra Control */}
                <div style={{ display:'flex', gap:'10px', alignItems:'center', flexWrap:'wrap', paddingTop:'4px' }}>
                  <select
                    value={seSelectedExtraId ?? ''}
                    onChange={e => setSeSelectedExtraId(Number(e.target.value) || null)}
                    style={{ flex:1, minWidth:'220px', padding:'9px 12px', borderRadius:'8px', border:'1px solid var(--glass-border)', background:'rgba(255,255,255,0.05)', color:'var(--text-main)', fontSize:'13px' }}
                  >
                    <option value="">— Select an extra to assign & bill —</option>
                    {seAvailExtras
                      .filter((a: any) => !seSummary.assignedExtras.some((x: any) => x.extra_id === a.id))
                      .map((a: any) => (
                        <option key={a.id} value={a.id}>{a.item_name} — ₦{Number(a.amount).toLocaleString()}</option>
                      ))}
                  </select>
                  <button
                    className="primary-btn"
                    disabled={seAddingExtra || !seSelectedExtraId}
                    onClick={seHandleAddExtra}
                    style={{ padding:'9px 18px', fontSize:'13px' }}
                  >
                    {seAddingExtra ? 'Assigning…' : '＋ Assign & Bill'}
                  </button>
                </div>
              </div>
            )}

            {/* School Master Extras Catalog Section */}
            <div style={{ marginTop:'10px', display:'flex', flexDirection:'column', gap:'12px' }}>
              <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                <h4 style={{ margin:0, fontSize:'14px', fontWeight:600, color:'var(--text-main)' }}>
                  📦 School Extras Catalog ({seCatalog.length} Active Items)
                </h4>
              </div>

              {seCatalog.length === 0 ? (
                <div style={{ background:'rgba(255,255,255,0.02)', border:'1px solid var(--glass-border)', borderRadius:'10px', padding:'32px', textAlign:'center', color:'var(--text-dim)', fontSize:'13px' }}>
                  No extra items configured in the school catalog yet.
                  <br />
                  Click <strong>＋ New Catalog Extra</strong> above to add uniforms, cardigans, excursion fees, or optional books.
                </div>
              ) : (
                <div style={{ background:'rgba(255,255,255,0.03)', border:'1px solid var(--glass-border)', borderRadius:'10px', overflow:'hidden' }}>
                  <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'13px' }}>
                    <thead>
                      <tr style={{ background:'rgba(255,255,255,0.04)' }}>
                        {['Item Name', 'Applicable Class', 'Term', 'Amount', 'Action'].map(h => (
                          <th key={h} style={{ padding:'10px 14px', textAlign:'left', color:'var(--text-dim)', fontWeight:600, fontSize:'11px' }}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {seCatalog.map((item: any) => (
                        <tr key={item.id} style={{ borderTop:'1px solid rgba(255,255,255,0.04)' }}>
                          <td style={{ padding:'10px 14px', fontWeight:600, color:'var(--text-main)' }}>{item.item_name}</td>
                          <td style={{ padding:'10px 14px', color:'var(--text-dim)' }}>{item.class_name || 'All Classes'}</td>
                          <td style={{ padding:'10px 14px', color:'var(--text-dim)' }}>{item.term || 'All Terms'}</td>
                          <td style={{ padding:'10px 14px', color:'#f59e0b', fontWeight:700 }}>₦{Number(item.amount).toLocaleString()}</td>
                          <td style={{ padding:'10px 14px' }}>
                            <button
                              className="small-btn"
                              onClick={() => seHandleDeleteCatalogExtra(item.id)}
                              style={{ fontSize:'11px', padding:'4px 10px', color:'#f87171', borderColor:'rgba(239,68,68,0.3)', background:'rgba(239,68,68,0.08)' }}
                            >
                              Deactivate
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

        {/* ── Bulk Import Panel ────────────────────────────────────────────── */}
        {activeTab === 'import' && (
          <div id="fees-tab-import" style={{ flex:1, overflowY:'auto', padding:'24px 28px' }}>
            <div style={{ marginBottom:'20px' }}>
              <div style={{ fontWeight:700, fontSize:'16px', marginBottom:'4px' }}>📥 Bulk Fee Import</div>
              <div style={{ fontSize:'12px', color:'var(--text-dim)' }}>
                Download a template, fill it in, then upload to bulk-import fee data. All imports run in a transaction — partial failures are rejected.
              </div>
            </div>

            {/* Helper to render one import card */}
            {(
              [
                {
                  key:   'structure' as const,
                  title: '🏗️ Fee Structure',
                  desc:  'Define billing line items per class and term. Upserts existing rows.',
                  cols:  'Class_Name | Item_Name | Amount | Term',
                  example: 'JSS 1 Gold | Tuition | 35000 | First Term',
                  tplName: 'Nexus_FeeStructure_Template.csv',
                  tplContent: 'Class_Name,Item_Name,Amount,Term\nJSS 1 Gold,Tuition,35000,First Term\nJSS 1 Gold,PTA Levy,5000,All Terms\n',
                },
                {
                  key:   'payment' as const,
                  title: '💰 Fee Payments',
                  desc:  'Record bulk payments. Updates the fee ledger and student balance.',
                  cols:  'Student_ID | Academic_Session | Term | Amount_Paid | Payment_Method | Reference_Number* | Payment_Date* | Recorded_By*',
                  example: 'STU001 | 2025/2026 | First Term | 30000 | cash |  | 2025-09-01 | Bursar',
                  tplName: 'Nexus_FeePayment_Template.csv',
                  tplContent: 'Student_ID,Academic_Session,Term,Amount_Paid,Payment_Method,Reference_Number,Payment_Date,Recorded_By\nSTU001,2025/2026,First Term,30000,cash,,2025-09-01,Bursar\n',
                },
                {
                  key:   'adjustment' as const,
                  title: '🎓 Fee Adjustments',
                  desc:  'Apply scholarships, waivers, and discounts in bulk.',
                  cols:  'Student_ID | Academic_Session | Term | Adjustment_Type | Amount | Description* | Approved_By*',
                  example: 'STU002 | 2025/2026 | First Term | scholarship | 15000 | 50% Tuition Waiver | Principal',
                  tplName: 'Nexus_FeeAdjustment_Template.csv',
                  tplContent: 'Student_ID,Academic_Session,Term,Adjustment_Type,Amount,Description,Approved_By\nSTU002,2025/2026,First Term,scholarship,15000,50% Tuition Waiver,Principal\n',
                },
                {
                  key:   'arrears' as const,
                  title: '⏳ Previous Debts (Opening Arrears)',
                  desc:  'Import pre-onboarding old debts cleared first in the payment waterfall (Priority 0).',
                  cols:  'Student_ID | Old_Debt_Amount | Note*',
                  example: 'STU001 | 25000 | Brought forward from last session',
                  tplName: 'Nexus_PriorArrears_Template.csv',
                  tplContent: 'Student_ID,Old_Debt_Amount,Note\nSTU001,25000,Brought forward from last session\n',
                },
              ] as const
            ).map(card => {
              const status = csvImportStatus[card.key];
              const downloadTpl = () => {
                const blob = new Blob([card.tplContent], { type: 'text/csv' });
                const url  = URL.createObjectURL(blob);
                const a    = document.createElement('a');
                a.href = url; a.download = card.tplName; a.click();
                URL.revokeObjectURL(url);
              };
              return (
                <div key={card.key} style={{
                  background: 'rgba(255,255,255,0.03)',
                  border: '1px solid rgba(255,255,255,0.09)',
                  borderRadius: '10px',
                  padding: '18px 20px',
                  marginBottom: '16px',
                }}>
                  <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', marginBottom:'10px' }}>
                    <div>
                      <div style={{ fontWeight:600, fontSize:'14px', marginBottom:'3px' }}>{card.title}</div>
                      <div style={{ fontSize:'12px', color:'var(--text-dim)' }}>{card.desc}</div>
                    </div>
                    <button
                      onClick={downloadTpl}
                      style={{ fontSize:'12px', padding:'5px 14px', borderRadius:'6px', cursor:'pointer',
                        background:'rgba(0,229,255,0.08)', border:'1px solid rgba(0,229,255,0.25)',
                        color:'#00e5ff', whiteSpace:'nowrap', flexShrink:0, marginLeft:'16px' }}
                    >
                      ⬇️ Download Template
                    </button>
                  </div>

                  <div style={{ fontSize:'11px', color:'var(--text-dim)', marginBottom:'8px', fontFamily:'monospace',
                    background:'rgba(0,0,0,0.2)', borderRadius:'5px', padding:'6px 10px' }}>
                    <strong>Columns:</strong> {card.cols}<br />
                    <strong>Example:</strong> {card.example}
                    <span style={{ marginLeft:'8px', color:'rgba(255,255,255,0.3)', fontSize:'10px' }}>* optional</span>
                  </div>

                  <div style={{ display:'flex', alignItems:'center', gap:'12px', flexWrap:'wrap' }}>
                    <button
                      onClick={() => handleFeeCSV(card.key)}
                      disabled={status.loading}
                      style={{ fontSize:'13px', padding:'7px 18px', borderRadius:'7px', cursor:'pointer',
                        background:'rgba(255,255,255,0.07)', border:'1px solid rgba(255,255,255,0.15)',
                        color:'var(--text)', opacity: status.loading ? 0.6 : 1 }}
                    >
                      {status.loading ? '⌛ Importing…' : '📂 Choose CSV & Import'}
                    </button>
                    {status.result && (
                      <span style={{ fontSize:'12px', color: status.result.startsWith('✅') ? '#4CAF50' : '#ff5252' }}>
                        {status.result}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}

            <p style={{ fontSize:'11px', color:'var(--text-dim)', marginTop:'8px' }}>
              ⚠️ Use pipe <code>|</code> only for multi-value fields. Adjustment_Type must be one of: <code>scholarship</code>, <code>waiver</code>, <code>owner_grant</code>, <code>bursary</code>, <code>discount</code>. Payment_Method must be: <code>cash</code>, <code>transfer</code>, <code>pos</code>, or <code>bank_teller</code>.
            </p>
          </div>
        )}

        {/* ══ TAB: ONLINE PAYMENTS ══ */}
        {activeTab === 'online-payments' && (
          <div id="fees-tab-online-payments" style={{ display:'flex', flexDirection:'column', flex:1, overflow:'hidden' }}>
            <div style={{ display:'flex', gap:'12px', alignItems:'center', padding:'16px 20px', borderBottom:'1px solid var(--glass-border)', flexShrink:0, flexWrap:'wrap' }}>
              <div>
                <div style={{ fontWeight:600, fontSize:'15px' }}>💳 Online Payment Sessions</div>
                <div style={{ fontSize:'12px', color:'var(--text-dim)', marginTop:'2px' }}>Paystack checkout sessions from parent payments via WhatsApp bot</div>
              </div>
              <div style={{ marginLeft:'auto', display:'flex', gap:'8px', alignItems:'center' }}>
                <select
                  id="op-filter-select"
                  value={sessionsFilter}
                  onChange={e => setSessionsFilter(e.target.value as any)}
                  className="modern-input"
                  style={{ fontSize:'12px', width:'130px' }}
                >
                  <option value="all">All Sessions</option>
                  <option value="pending">Pending</option>
                  <option value="settled">Settled</option>
                  <option value="failed">Failed</option>
                </select>
                <button
                  id="btn-op-refresh"
                  onClick={loadPaymentSessions}
                  disabled={loadingSessions}
                  className="small-btn"
                  style={{ fontSize:'12px' }}
                >
                  {loadingSessions ? '⌛' : '🔄 Refresh'}
                </button>
              </div>
            </div>
            <div className="table-container" style={{ flex:1, overflowY:'auto' }}>
              <table className="data-table" id="op-table">
                <thead><tr>
                  <th>Date</th>
                  <th>Student</th>
                  <th>Class</th>
                  <th style={{ textAlign:'right' }}>Amount (₦)</th>
                  <th>Reference</th>
                  <th style={{ textAlign:'center' }}>Status</th>
                  <th style={{ textAlign:'center', width:'120px' }}>Action</th>
                </tr></thead>
                <tbody id="op-tbody">
                  {loadingSessions ? (
                    <tr><td colSpan={7} style={{ textAlign:'center', padding:'40px', color:'var(--text-dim)' }}>Loading…</td></tr>
                  ) : paymentSessions.length === 0 ? (
                    <tr><td colSpan={7} style={{ textAlign:'center', padding:'50px', color:'var(--text-dim)' }}>
                      No payment sessions found. Click Refresh to load.
                    </td></tr>
                  ) : paymentSessions
                      .filter(s => sessionsFilter === 'all' || s.status === sessionsFilter)
                      .map((s: any) => {
                        const STATUS_BADGES: Record<string, { label: string; color: string; bg: string }> = {
                          pending:  { label:'Pending',  color:'#FFC107', bg:'rgba(255,193,7,0.1)' },
                          settled:  { label:'Settled',  color:'#4CAF50', bg:'rgba(76,175,80,0.1)' },
                          failed:   { label:'Failed',   color:'#FF5252', bg:'rgba(255,82,82,0.1)' },
                          abandoned:{ label:'Abandoned',color:'#94a3b8', bg:'rgba(148,163,184,0.1)' },
                        };
                        const badge = STATUS_BADGES[s.status] || { label: s.status, color:'#94a3b8', bg:'rgba(148,163,184,0.1)' };
                        return (
                          <tr key={s.id}>
                            <td style={{ fontSize:'12px', whiteSpace:'nowrap' }}>{fmtDate(s.created_at)}</td>
                            <td style={{ fontWeight:500, fontSize:'13px' }}>{s.student_name}</td>
                            <td style={{ fontSize:'12px', color:'var(--text-dim)' }}>{s.class_name}</td>
                            <td style={{ textAlign:'right', fontFamily:'var(--font-mono)', fontSize:'13px', color:'#00e5ff' }}>₦{fmt(s.amount)}</td>
                            <td style={{ fontSize:'11px', fontFamily:'var(--font-mono)', color:'var(--text-dim)' }}>{s.reference || '—'}</td>
                            <td style={{ textAlign:'center' }}>
                              <span style={{ fontSize:'11px', fontWeight:600, padding:'3px 10px', borderRadius:'20px', color:badge.color, background:badge.bg, border:`1px solid ${badge.color}30` }}>
                                {badge.label}
                              </span>
                            </td>
                            <td style={{ textAlign:'center' }}>
                              {s.status === 'pending' && (
                                <button
                                  id={`btn-op-settle-${s.id}`}
                                  onClick={() => handleMarkSettled(s.id)}
                                  disabled={markingSessionId === s.id}
                                  className="small-btn"
                                  style={{ fontSize:'11px', padding:'3px 8px', background:'rgba(76,175,80,0.1)', color:'#4CAF50', borderColor:'rgba(76,175,80,0.3)' }}
                                >
                                  {markingSessionId === s.id ? '...' : '✓ Mark Settled'}
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })
                  }
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* ══ TAB: OPTIONAL ORDERS FULFILLMENT ══ */}
        {activeTab === 'optional-orders' && (
          <div id="fees-tab-optional-orders" style={{ display:'flex', flexDirection:'column', flex:1, overflow:'hidden' }}>
            <div style={{ display:'flex', gap:'12px', alignItems:'center', padding:'16px 20px', borderBottom:'1px solid var(--glass-border)', flexShrink:0, flexWrap:'wrap' }}>
              <div>
                <div style={{ fontWeight:600, fontSize:'15px' }}>📦 Optional Fee Order Fulfillment</div>
                <div style={{ fontSize:'12px', color:'var(--text-dim)', marginTop:'2px' }}>Track and mark fulfillment for uniforms, cardigans, books, and optional extras</div>
              </div>
              <div style={{ marginLeft:'auto', display:'flex', gap:'8px', alignItems:'center', flexWrap:'wrap' }}>
                <input
                  id="oo-search-input"
                  type="text"
                  placeholder="Search student or item..."
                  value={ordersSearch}
                  onChange={e => setOrdersSearch(e.target.value)}
                  className="modern-input"
                  style={{ fontSize:'12px', width:'180px' }}
                />
                <select
                  id="oo-class-select"
                  value={ordersClassFilter}
                  onChange={e => setOrdersClassFilter(e.target.value)}
                  className="modern-input"
                  style={{ fontSize:'12px', width:'130px' }}
                >
                  <option value="All Classes">All Classes</option>
                  {fullList.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
                <select
                  id="oo-status-select"
                  value={ordersFulfillFilter}
                  onChange={e => setOrdersFulfillFilter(e.target.value)}
                  className="modern-input"
                  style={{ fontSize:'12px', width:'130px' }}
                >
                  <option value="all">All Orders</option>
                  <option value="0">⏳ Pending</option>
                  <option value="1">✅ Fulfilled</option>
                </select>
                <button
                  id="btn-oo-refresh"
                  onClick={loadOptionalOrders}
                  disabled={loadingOrders}
                  className="small-btn"
                  style={{ fontSize:'12px' }}
                >
                  {loadingOrders ? '⌛' : '🔄 Refresh'}
                </button>
              </div>
            </div>
            <div className="table-container" style={{ flex:1, overflowY:'auto' }}>
              <table className="data-table" id="oo-table">
                <thead><tr>
                  <th>Ordered Date</th>
                  <th>Student Name</th>
                  <th>Class</th>
                  <th>Item Name</th>
                  <th style={{ textAlign:'right' }}>Amount (₦)</th>
                  <th style={{ textAlign:'center' }}>Status</th>
                  <th style={{ textAlign:'center', width:'140px' }}>Fulfillment</th>
                </tr></thead>
                <tbody id="oo-tbody">
                  {loadingOrders ? (
                    <tr><td colSpan={7} style={{ textAlign:'center', padding:'40px', color:'var(--text-dim)' }}>Loading optional orders…</td></tr>
                  ) : optionalOrders.length === 0 ? (
                    <tr><td colSpan={7} style={{ textAlign:'center', padding:'50px', color:'var(--text-dim)' }}>
                      No optional orders found matching the selected filters.
                    </td></tr>
                  ) : optionalOrders.map((ord: any) => {
                    const isDone = ord.is_fulfilled === 1;
                    return (
                      <tr key={ord.id}>
                        <td style={{ fontSize:'12px' }}>{ord.created_at ? new Date(ord.created_at).toLocaleDateString('en-NG') : '—'}</td>
                        <td style={{ fontWeight:600 }}>{ord.student_name}</td>
                        <td style={{ fontSize:'12px', color:'var(--text-dim)' }}>{ord.class_name}</td>
                        <td style={{ fontWeight:500 }}>{ord.item_name}</td>
                        <td style={{ textAlign:'right', fontFamily:'var(--font-mono)' }}>₦{fmt(ord.amount)}</td>
                        <td style={{ textAlign:'center' }}>
                          <span style={{
                            display:'inline-block',
                            padding:'2px 8px',
                            borderRadius:'10px',
                            fontSize:'11px',
                            fontWeight:600,
                            background: isDone ? 'rgba(76,175,80,0.15)' : 'rgba(255,152,0,0.15)',
                            color: isDone ? '#4CAF50' : '#FF9800'
                          }}>
                            {isDone ? '✅ Done' : '⏳ Pending'}
                          </span>
                        </td>
                        <td style={{ textAlign:'center' }}>
                          {isDone ? (
                            <span style={{ fontSize:'11px', color:'var(--text-dim)' }}>
                              {ord.fulfilled_at ? new Date(ord.fulfilled_at).toLocaleDateString('en-NG') : 'Completed'}
                            </span>
                          ) : (
                            <button
                              id={`btn-oo-fulfill-${ord.id}`}
                              onClick={() => handleMarkOrderFulfilled(ord.id)}
                              disabled={markingOrderId === ord.id}
                              className="small-btn"
                              style={{ fontSize:'11px', padding:'4px 10px', background:'rgba(0,229,255,0.1)', color:'#00e5ff', borderColor:'rgba(0,229,255,0.3)' }}
                            >
                              {markingOrderId === ord.id ? '...' : '✓ Mark Done'}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* ══ TAB: FEE PULSE DELIVERY AUDIT & RECOVERY REPORTS ══ */}
        {activeTab === 'pulse-reports' && (
          <div id="fees-tab-pulse-reports" style={{ display:'flex', flex:1, overflow:'hidden', background:'rgba(11,15,25,0.6)' }}>
            {/* Left Batch Selector */}
            <div style={{ width:'320px', borderRight:'1px solid var(--glass-border)', display:'flex', flexDirection:'column', flexShrink:0, background:'rgba(0,0,0,0.2)' }}>
              <div style={{ padding:'16px', borderBottom:'1px solid var(--glass-border)', display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                <div>
                  <div style={{ fontWeight:700, fontSize:'14px' }}>📡 Pulse Batches</div>
                  <div style={{ fontSize:'11px', color:'var(--text-dim)' }}>Recent reminder runs</div>
                </div>
                <button
                  onClick={loadPulseBatches}
                  disabled={loadingBatches}
                  className="small-btn"
                  style={{ fontSize:'11px', padding:'4px 8px' }}
                >
                  {loadingBatches ? '...' : '🔄 Refresh'}
                </button>
              </div>

              <div style={{ flex:1, overflowY:'auto', padding:'12px', display:'flex', flexDirection:'column', gap:'8px' }}>
                {pulseBatches.length === 0 ? (
                  <div style={{ textAlign:'center', padding:'32px 16px', color:'var(--text-dim)', fontSize:'12px' }}>
                    No Fee Pulse reminder batches recorded yet. Trigger fee reminders from the roster to start tracking delivery.
                  </div>
                ) : (
                  pulseBatches.map(b => {
                    const isSelected = selectedBatchId === b.id;
                    const isAuto = b.trigger_source === 'desktop_auto' || b.trigger_source === 'cloud_cron';
                    return (
                      <div
                        key={b.id}
                        onClick={() => setSelectedBatchId(b.id)}
                        style={{
                          padding:'12px',
                          borderRadius:'8px',
                          cursor:'pointer',
                          background: isSelected ? 'rgba(0, 229, 255, 0.08)' : 'rgba(255, 255, 255, 0.03)',
                          border: isSelected ? '1px solid rgba(0, 229, 255, 0.4)' : '1px solid rgba(255, 255, 255, 0.06)',
                          transition:'all 0.15s ease'
                        }}
                      >
                        <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'4px' }}>
                          <span style={{
                            fontSize:'10px',
                            fontWeight:700,
                            padding:'2px 6px',
                            borderRadius:'4px',
                            background: isAuto ? 'rgba(168, 85, 247, 0.15)' : 'rgba(0, 229, 255, 0.15)',
                            color: isAuto ? '#c084fc' : '#00e5ff',
                            textTransform:'uppercase'
                          }}>
                            {isAuto ? '🤖 Scheduled' : '👤 Manual'}
                          </span>
                          <span style={{ fontSize:'11px', color:'var(--text-dim)' }}>
                            {new Date(b.started_at).toLocaleDateString('en-NG', { month:'short', day:'numeric', hour:'2-digit', minute:'2-digit' })}
                          </span>
                        </div>

                        <div style={{ fontSize:'12px', fontWeight:600, color:'#fff', marginBottom:'6px' }}>
                          {b.academic_session} • {b.term}
                        </div>

                        <div style={{ display:'flex', justifyContent:'space-between', fontSize:'11px', color:'var(--text-dim)' }}>
                          <span>
                            Targeted: <b style={{ color:'#cbd5e1' }}>{b.total_targeted}</b>
                            {Number(b.total_failed || 0) > 0 && (
                              <span style={{ color:'#f87171', fontWeight:600, marginLeft:'6px' }}>
                                • {b.total_failed} failed
                              </span>
                            )}
                          </span>
                          <span style={{ color:'#10b981', fontWeight:700 }}>
                            +₦{Number(b.total_debt_recovered || 0).toLocaleString('en-NG')} ROI
                          </span>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            {/* Right Batch Detail View */}
            <div style={{ flex:1, display:'flex', flexDirection:'column', overflow:'hidden' }}>
              {loadingBatchDetails ? (
                <div style={{ flex:1, display:'flex', alignItems:'center', justifyContent:'center', color:'var(--text-dim)' }}>
                  Loading batch delivery details...
                </div>
              ) : !selectedBatchDetails?.batch ? (
                <div style={{ flex:1, display:'flex', alignItems:'center', justifyContent:'center', color:'var(--text-dim)', fontSize:'13px' }}>
                  Select a Fee Pulse batch on the left to inspect its delivery audit and recovery stats.
                </div>
              ) : (
                (() => {
                  const b = selectedBatchDetails.batch;
                  const logs = selectedBatchDetails.logs || [];
                  const filteredLogs = logs.filter((l: any) => {
                    const matchStatus = pulseStatusFilter === 'ALL' || l.status === pulseStatusFilter;
                    const matchSearch = !pulseSearch ||
                      l.student_name?.toLowerCase().includes(pulseSearch.toLowerCase()) ||
                      l.parent_phone?.includes(pulseSearch) ||
                      l.class_name?.toLowerCase().includes(pulseSearch.toLowerCase());
                    return matchStatus && matchSearch;
                  });

                  const recoveryRate = b.total_debt_targeted > 0
                    ? Math.round((b.total_debt_recovered / b.total_debt_targeted) * 100)
                    : 0;

                  return (
                    <div style={{ display:'flex', flexDirection:'column', flex:1, overflow:'hidden' }}>
                      {/* Metric Summary Cards */}
                      <div style={{ padding:'16px 20px', borderBottom:'1px solid var(--glass-border)', display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(180px, 1fr))', gap:'12px' }}>
                        <div className="card" style={{ padding:'12px', background:'rgba(255,255,255,0.02)', border:'1px solid rgba(255,255,255,0.06)' }}>
                          <div style={{ fontSize:'11px', color:'var(--text-dim)' }}>Debt Targeted</div>
                          <div style={{ fontSize:'16px', fontWeight:800, color:'#fff', marginTop:'2px' }}>
                            ₦{Number(b.total_debt_targeted || 0).toLocaleString('en-NG')}
                          </div>
                          <div style={{ fontSize:'10px', color:'var(--text-dim)', marginTop:'2px' }}>{b.total_targeted} parent recipients</div>
                        </div>

                        <div className="card" style={{ padding:'12px', background:'rgba(16, 185, 129, 0.05)', border:'1px solid rgba(16, 185, 129, 0.2)' }}>
                          <div style={{ fontSize:'11px', color:'#10b981' }}>Total Debt Recovered</div>
                          <div style={{ fontSize:'16px', fontWeight:800, color:'#10b981', marginTop:'2px' }}>
                            ₦{Number(b.total_debt_recovered || 0).toLocaleString('en-NG')}
                          </div>
                          <div style={{ fontSize:'10px', color:'#6ee7b7', marginTop:'2px' }}>{recoveryRate}% collected since pulse</div>
                        </div>

                        <div className="card" style={{ padding:'12px', background:'rgba(0, 229, 255, 0.05)', border:'1px solid rgba(0, 229, 255, 0.2)' }}>
                          <div style={{ fontSize:'11px', color:'#00e5ff' }}>Delivery Breakdown</div>
                          <div style={{ fontSize:'13px', fontWeight:700, color:'#fff', marginTop:'4px', display:'flex', gap:'8px' }}>
                            <span>🔵 {logs.filter((l: any) => l.status === 'READ').length} read</span>
                            <span>🟡 {logs.filter((l: any) => l.status === 'DELIVERED').length} deliv</span>
                            <span>🟢 {logs.filter((l: any) => l.status === 'SENT_OFFLINE').length} offl</span>
                          </div>
                          <div style={{ fontSize:'10px', color:'var(--text-dim)', marginTop:'2px' }}>
                            🔴 {logs.filter((l: any) => l.status === 'NOT_ON_WHATSAPP').length} not on WA • ❌ {logs.filter((l: any) => l.status === 'FAILED').length} failed
                          </div>
                        </div>
                      </div>

                      {/* Filter Bar & Search */}
                      {(() => {
                        const failedCount = logs.filter((l: any) => l.status === 'FAILED').length;
                        const clearedCount = logs.filter((l: any) => l.status === 'CLEARED').length;
                        const filters = [
                          { key: 'ALL', label: `All (${logs.length})` },
                          { key: 'READ', label: `🔵 Read (${logs.filter((l: any) => l.status === 'READ').length})` },
                          { key: 'DELIVERED', label: `🟡 Delivered (${logs.filter((l: any) => l.status === 'DELIVERED').length})` },
                          { key: 'SENT_OFFLINE', label: `🟢 Sent / Offline (${logs.filter((l: any) => l.status === 'SENT_OFFLINE').length})` },
                          { key: 'NOT_ON_WHATSAPP', label: `🔴 Not on WA (${logs.filter((l: any) => l.status === 'NOT_ON_WHATSAPP').length})` },
                          { key: 'FAILED', label: `❌ Failed (${failedCount})` },
                          ...(clearedCount > 0 ? [{ key: 'CLEARED', label: `✅ Paid / Cleared (${clearedCount})` }] : []),
                        ];
                        return (
                          <div style={{ padding:'12px 20px', borderBottom:'1px solid var(--glass-border)', display:'flex', justifyContent:'space-between', alignItems:'center', gap:'12px', flexWrap:'wrap' }}>
                            <div style={{ display:'flex', gap:'6px', flexWrap:'wrap' }}>
                              {filters.map(f => (
                                <button
                                  key={f.key}
                                  onClick={() => setPulseStatusFilter(f.key)}
                                  style={{
                                    background: pulseStatusFilter === f.key ? 'rgba(0,229,255,0.2)' : 'rgba(255,255,255,0.04)',
                                    border: pulseStatusFilter === f.key ? '1px solid #00e5ff' : '1px solid rgba(255,255,255,0.08)',
                                    color: pulseStatusFilter === f.key ? '#fff' : 'var(--text-dim)',
                                    borderRadius:'6px',
                                    padding:'4px 10px',
                                    fontSize:'11px',
                                    cursor:'pointer'
                                  }}
                                >
                                  {f.label}
                                </button>
                              ))}
                            </div>

                            <div style={{ display:'flex', gap:'8px', alignItems:'center', flexWrap:'wrap' }}>
                              {failedCount > 0 && (
                                <button
                                  id="btn-retry-failed-pulse"
                                  onClick={() => handleRetryFailedBatch(b.id)}
                                  disabled={retryingBatchId === b.id}
                                  className="small-btn"
                                  title="Re-dispatch failed messages in this batch using the local WhatsApp bot"
                                  style={{
                                    background: 'rgba(248, 113, 113, 0.15)',
                                    border: '1px solid rgba(248, 113, 113, 0.45)',
                                    color: '#fca5a5',
                                    borderRadius: '6px',
                                    padding: '6px 12px',
                                    fontSize: '11px',
                                    fontWeight: 700,
                                    cursor: retryingBatchId === b.id ? 'not-allowed' : 'pointer',
                                    whiteSpace: 'nowrap'
                                  }}
                                >
                                  {retryingBatchId === b.id ? '⌛ Retrying...' : `🔄 Retry Failed (${failedCount})`}
                                </button>
                              )}
                              <input
                                type="text"
                                placeholder="Search student, class, phone..."
                                value={pulseSearch}
                                onChange={e => setPulseSearch(e.target.value)}
                                className="modern-input"
                                style={{ width:'220px', fontSize:'12px', padding:'6px 12px' }}
                              />
                            </div>
                          </div>
                        );
                      })()}

                      {/* Recipient Audit Table */}
                      <div style={{ flex:1, overflowY:'auto' }}>
                        <table style={{ width:'100%', borderCollapse:'collapse', fontSize:'12px' }}>
                          <thead>
                            <tr style={{ borderBottom:'1px solid var(--glass-border)', background:'rgba(0,0,0,0.1)', color:'var(--text-dim)', textAlign:'left' }}>
                              <th style={{ padding:'10px 16px' }}>Student</th>
                              <th style={{ padding:'10px 16px' }}>Parent Phone</th>
                              <th style={{ padding:'10px 16px' }}>Balance Reminded</th>
                              <th style={{ padding:'10px 16px' }}>Delivery Status</th>
                              <th style={{ padding:'10px 16px' }}>Current Debt</th>
                              <th style={{ padding:'10px 16px' }}>Recovered</th>
                            </tr>
                          </thead>
                          <tbody>
                            {filteredLogs.length === 0 ? (
                              <tr>
                                <td colSpan={6} style={{ textAlign:'center', padding:'32px', color:'var(--text-dim)' }}>
                                  No student records match the selected filter.
                                </td>
                              </tr>
                            ) : (
                              filteredLogs.map((l: any) => {
                                const isRecovered = Number(l.recovered_amount || 0) > 0;
                                let badgeColor = '#64748b';
                                let badgeBg = 'rgba(100, 116, 139, 0.1)';
                                let statusLabel = l.status;

                                if (l.status === 'READ') {
                                  badgeColor = '#38bdf8';
                                  badgeBg = 'rgba(56, 189, 248, 0.15)';
                                  statusLabel = '🔵 Read';
                                } else if (l.status === 'DELIVERED') {
                                  badgeColor = '#eab308';
                                  badgeBg = 'rgba(234, 179, 8, 0.15)';
                                  statusLabel = '🟡 Delivered';
                                } else if (l.status === 'SENT_OFFLINE') {
                                  badgeColor = '#22c55e';
                                  badgeBg = 'rgba(34, 197, 94, 0.15)';
                                  statusLabel = '🟢 Sent (Offline)';
                                } else if (l.status === 'NOT_ON_WHATSAPP') {
                                  badgeColor = '#ef4444';
                                  badgeBg = 'rgba(239, 68, 68, 0.15)';
                                  statusLabel = '🔴 Not on WhatsApp';
                                } else if (l.status === 'FAILED') {
                                  badgeColor = '#f87171';
                                  badgeBg = 'rgba(248, 113, 113, 0.15)';
                                  statusLabel = '❌ Failed';
                                } else if (l.status === 'CLEARED') {
                                  badgeColor = '#10b981';
                                  badgeBg = 'rgba(16, 185, 129, 0.15)';
                                  statusLabel = '✅ Paid / Cleared';
                                }

                                return (
                                  <tr key={l.id} style={{ borderBottom:'1px solid rgba(255,255,255,0.03)' }}>
                                    <td style={{ padding:'10px 16px' }}>
                                      <div style={{ fontWeight:600, color:'#fff' }}>{l.student_name}</div>
                                      <div style={{ fontSize:'10px', color:'var(--text-dim)' }}>{l.class_name}</div>
                                    </td>
                                    <td style={{ padding:'10px 16px', color:'#cbd5e1' }}>
                                      {l.parent_phone}
                                    </td>
                                    <td style={{ padding:'10px 16px', fontWeight:600 }}>
                                      ₦{Number(l.original_balance || 0).toLocaleString('en-NG')}
                                    </td>
                                    <td style={{ padding:'10px 16px' }}>
                                      <span
                                        title={l.error_message || undefined}
                                        style={{
                                          fontSize:'11px',
                                          fontWeight:600,
                                          padding:'3px 8px',
                                          borderRadius:'12px',
                                          background: badgeBg,
                                          color: badgeColor
                                        }}
                                      >
                                        {statusLabel}
                                      </span>
                                    </td>
                                    <td style={{ padding:'10px 16px', color: l.current_balance === 0 ? '#10b981' : '#f87171' }}>
                                      ₦{Number(l.current_balance || 0).toLocaleString('en-NG')}
                                    </td>
                                    <td style={{ padding:'10px 16px' }}>
                                      {isRecovered ? (
                                        <span style={{ color:'#10b981', fontWeight:700 }}>
                                          +₦{Number(l.recovered_amount).toLocaleString('en-NG')}
                                        </span>
                                      ) : (
                                        <span style={{ color:'var(--text-dim)' }}>—</span>
                                      )}
                                    </td>
                                  </tr>
                                );
                              })
                            )}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  );
                })()
              )}
            </div>
          </div>
        )}

      </div>

      {/* ══════════════════════════════════════════════════════════════════════
          SETTINGS PANEL (V1 exact structure — position:absolute/fixed slide-in)
      ══════════════════════════════════════════════════════════════════════ */}
      {settingsOpen && (
        <>
          <div style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.4)', zIndex:99 }} onClick={() => setSettingsOpen(false)} />
          <div id="fees-settings-panel" style={{ position:'fixed', right:0, top:0, bottom:0, width:'420px', background:'#0d1235', borderLeft:'1px solid var(--glass-border)', zIndex:100, display:'flex', flexDirection:'column', boxShadow:'-10px 0 40px rgba(0,0,0,0.7)' }}>
            {/* Header */}
            <div style={{ padding:'20px', borderBottom:'1px solid var(--glass-border)', display:'flex', justifyContent:'space-between', alignItems:'center', flexShrink:0 }}>
              <h3 style={{ margin:0, fontSize:'16px' }}>⚙️ Financial Hub Settings</h3>
              <button id="btn-fees-settings-close" onClick={() => setSettingsOpen(false)} style={{ background:'none', border:'none', color:'var(--text-dim)', fontSize:'24px', cursor:'pointer', lineHeight:1 }}>&times;</button>
            </div>
            {/* Scrollable body */}
            <div style={{ padding:'20px', flex:1, overflowY:'auto', display:'flex', flexDirection:'column', gap:'16px' }}>

              {/* Nexus Pulse Reminders */}
              <div className="card" style={{ padding:'16px', background:'rgba(0,229,255,0.04)', border:'1px solid rgba(0,229,255,0.15)' }}>
                <p style={{ fontSize:'11px', color:'var(--accent)', textTransform:'uppercase', letterSpacing:'1px', fontWeight:700, marginBottom:'10px' }}>🤖 Nexus Pulse — Automated Fee Reminders</p>
                <p style={{ fontSize:'11px', color:'var(--text-dim)', marginBottom:'14px', lineHeight:1.6 }}>Set two dates per term when the bot automatically sends fee reminders to parents with outstanding balances.</p>
                <div style={{ display:'flex', gap:'12px', flexWrap:'wrap' }}>
                  <div style={{ flex:1, minWidth:'140px' }}>
                    <Lbl>First Reminder Date</Lbl>
                    <input type="date" id="fees-reminder-1" value={reminder1} onChange={e => setReminder1(e.target.value)} className="modern-input" style={{ width:'100%', fontSize:'12px' }} />
                  </div>
                  <div style={{ flex:1, minWidth:'140px' }}>
                    <Lbl>Second Reminder Date</Lbl>
                    <input type="date" id="fees-reminder-2" value={reminder2} onChange={e => setReminder2(e.target.value)} className="modern-input" style={{ width:'100%', fontSize:'12px' }} />
                  </div>
                </div>
              </div>

              {/* Fallback Parent Email */}
              <div className="card" style={{ padding:'16px', background:'rgba(0,229,255,0.03)', border:'1px solid rgba(0,229,255,0.12)' }}>
                <p style={{ fontSize:'11px', color:'var(--accent)', textTransform:'uppercase', letterSpacing:'1px', fontWeight:700, marginBottom:'8px' }}>📧 WhatsApp Checkout — Fallback Email</p>
                <p style={{ fontSize:'11px', color:'var(--text-dim)', marginBottom:'14px', lineHeight:1.6 }}>
                  Used when a parent pays via WhatsApp and has <strong>no email on record</strong> or chooses to skip providing one. Paystack requires an email to generate checkout links.
                  <br/><br/>
                  If left blank, the bot will auto-generate a placeholder. It is <strong style={{ color:'var(--accent)' }}>strongly recommended</strong> you set a real school email (e.g. <em>bursary@yourschool.edu.ng</em>) so Paystack receipts are traceable.
                </p>
                <div>
                  <Lbl>Fallback Email Address</Lbl>
                  <input
                    type="email"
                    id="fees-fallback-email"
                    value={fallbackEmail}
                    onChange={e => setFallbackEmail(e.target.value)}
                    placeholder="e.g. bursary@yourschool.edu.ng"
                    className="modern-input"
                    style={{ width:'100%', fontSize:'13px' }}
                  />
                </div>
              </div>

              {/* Settlement Accounts */}
              <div className="card" style={{ padding:'16px', background:'rgba(255,255,255,0.02)', border:'1px solid var(--glass-border)' }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'10px' }}>
                  <div style={{ display:'flex', gap:'8px', alignItems:'center' }}>
                    <p style={{ fontSize:'11px', color:'var(--text-dim)', textTransform:'uppercase', letterSpacing:'1px', fontWeight:700, margin:0 }}>🏦 Settlement Accounts</p>
                    {bankAccounts.some(a => a.paystack_verified && a.subaccount_code) && (
                      <span style={{ fontSize:'9px', background:'rgba(76,175,80,0.12)', color:'#4CAF50', padding:'2px 6px', borderRadius:'4px', fontWeight:600 }}>Paystack Connected ✅</span>
                    )}
                  </div>
                  <button 
                    id="btn-fees-add-account" 
                    onClick={() => {
                      if (bankAccounts.length >= 8) return;
                      setBankAccounts(p => [...p,{bank:'',number:'',name:'',paystack_verified:false}]);
                    }} 
                    disabled={bankAccounts.length >= 8}
                    className="small-btn" 
                    style={{ padding:'4px 8px', fontSize:'10px', opacity: bankAccounts.length >= 8 ? 0.5 : 1, cursor: bankAccounts.length >= 8 ? 'not-allowed' : 'pointer' }}
                    title={bankAccounts.length >= 8 ? "Maximum 8 accounts reached" : ""}
                  >
                    {bankAccounts.length >= 8 ? "Max 8 Accounts" : "+ Add Bank"}
                  </button>
                </div>
                
                <div id="fees-accounts-list" style={{ display:'flex', flexDirection:'column', gap:'12px', marginBottom:'8px' }}>
                  {bankAccounts.map((acc,i) => (
                    <div key={i} style={{ display:'flex', flexDirection:'column', gap:'6px', padding:'10px', background:'rgba(0,0,0,0.2)', borderRadius:'6px', border:'1px solid rgba(255,255,255,0.04)' }}>
                      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                        <div style={{ display:'flex', gap:'12px', alignItems:'center' }}>
                          <label style={{ display:'flex', alignItems:'center', gap:'6px', fontSize:'10px', color:'var(--text-dim)', cursor:'pointer' }}>
                            <input 
                              type="checkbox" 
                              checked={!!acc.paystack_verified} 
                              onChange={e => {
                                const c = [...bankAccounts];
                                c[i].paystack_verified = e.target.checked;
                                c[i].bank = '';
                                c[i].number = '';
                                c[i].name = '';
                                c[i].bank_code = null;
                                c[i].subaccount_code = null;
                                setBankAccounts(c);
                              }} 
                            />
                            Verify with Paystack
                          </label>
                          <label style={{ display:'flex', alignItems:'center', gap:'4px', fontSize:'10px', color: activeBankAccountId === acc.id ? '#4CAF50' : 'var(--text-dim)', cursor: acc.id ? 'pointer' : 'not-allowed', opacity: acc.id ? 1 : 0.5 }}>
                            <input 
                              type="radio" 
                              name="active_bank_account"
                              checked={activeBankAccountId !== null && activeBankAccountId === acc.id}
                              disabled={!acc.id}
                              onChange={() => {
                                if (acc.id) {
                                  setActiveBankAccountId(acc.id);
                                }
                              }} 
                              title={!acc.id ? "Save settings first to enable this account" : ""}
                            />
                            Active Collection
                          </label>
                        </div>
                        <button 
                          onClick={() => setBankAccounts(p => p.filter((_,j) => j!==i))} 
                          className="small-btn" 
                          style={{ color:'#ff6b6b', borderColor:'rgba(255,107,107,0.2)', padding:'2px 6px', fontSize:'9px' }}
                        >
                          Remove
                        </button>
                      </div>

                      {acc.paystack_verified ? (
                        <div style={{ display:'flex', flexDirection:'column', gap:'8px' }}>
                          <PaystackBankSelect 
                            value={acc.bank_code || ''} 
                            onChange={(bankName, bankCode) => {
                              const c = [...bankAccounts];
                              c[i].bank = bankName;
                              c[i].bank_code = bankCode;
                              c[i].name = '';
                              setBankAccounts(c);
                            }} 
                          />
                          <div style={{ display:'flex', gap:'8px', alignItems:'center' }}>
                            <input 
                              type="text" 
                              placeholder="Account No." 
                              value={acc.number} 
                              maxLength={10}
                              onChange={async e => {
                                const val = e.target.value.replace(/\D/g, '').slice(0, 10);
                                const c = [...bankAccounts];
                                c[i].number = val;
                                setBankAccounts(c);
                                
                                if (val.length === 10 && c[i].bank_code) {
                                  c[i].name = 'Resolving...';
                                  setBankAccounts([...c]);
                                  try {
                                    const res = await window.electronAPI.fees.resolveAccount({
                                      accountNumber: val,
                                      bankCode: c[i].bank_code
                                    });
                                    if (res && res.account_name) {
                                      const updated = [...bankAccounts];
                                      updated[i].name = res.account_name;
                                      setBankAccounts(updated);
                                    } else {
                                      const updated = [...bankAccounts];
                                      updated[i].name = 'Verification failed';
                                      setBankAccounts(updated);
                                    }
                                  } catch (err) {
                                    const updated = [...bankAccounts];
                                    updated[i].name = 'Verification failed';
                                    setBankAccounts(updated);
                                  }
                                }
                              }} 
                              className="modern-input" 
                              style={{ flex:1, fontSize:'11px', padding:'6px 10px' }} 
                            />
                            <input 
                              type="text" 
                              placeholder="Account Name" 
                              value={acc.name} 
                              disabled 
                              className="modern-input" 
                              style={{ flex:1, fontSize:'11px', padding:'6px 10px', background:'rgba(255,255,255,0.03)', color: acc.name === 'Verification failed' ? '#ff6b6b' : acc.name === 'Resolving...' ? 'var(--text-dim)' : '#4CAF50', fontWeight: 600 }} 
                            />
                          </div>
                        </div>
                      ) : (
                        <div style={{ display:'flex', flexDirection:'column', gap:'8px' }}>
                          <input 
                            type="text" 
                            placeholder="Bank Name (e.g. Access Bank)" 
                            value={acc.bank} 
                            onChange={e => {
                              const c = [...bankAccounts];
                              c[i].bank = e.target.value;
                              setBankAccounts(c);
                            }} 
                            className="modern-input" 
                            style={{ flex:1, fontSize:'11px', padding:'6px 10px' }} 
                          />
                          <div style={{ display:'flex', gap:'8px', alignItems:'center' }}>
                            <input 
                              type="text" 
                              placeholder="Account No." 
                              value={acc.number} 
                              maxLength={10}
                              onChange={e => {
                                const val = e.target.value.replace(/\D/g, '').slice(0, 10);
                                const c = [...bankAccounts];
                                c[i].number = val;
                                setBankAccounts(c);
                              }} 
                              className="modern-input" 
                              style={{ flex:1, fontSize:'11px', padding:'6px 10px' }} 
                            />
                            <input 
                              type="text" 
                              placeholder="Account Name" 
                              value={acc.name} 
                              onChange={e => {
                                const c = [...bankAccounts];
                                c[i].name = e.target.value;
                                setBankAccounts(c);
                              }} 
                              className="modern-input" 
                              style={{ flex:1, fontSize:'11px', padding:'6px 10px' }} 
                            />
                          </div>
                        </div>
                      )}
                      
                      {acc.number && acc.number.length !== 10 && (
                        <span style={{ fontSize:'9px', color:'#ff6b6b' }}>⚠️ Account number must be exactly 10 digits</span>
                      )}
                      {!acc.paystack_verified && acc.number.length === 10 && (!acc.bank.trim() || !acc.name.trim()) && (
                        <span style={{ fontSize:'9px', color:'#e67e22' }}>⚠️ Bank name and Account name cannot be empty</span>
                      )}
                    </div>
                  ))}
                </div>
                <p style={{ fontSize:'10px', color:'var(--text-dim)', margin:0 }}>Shown to parents on WhatsApp when they initiate a payment.</p>
              </div>

              {/* Installment Plans */}
              <div className="card" style={{ padding:'16px', background:'rgba(255,255,255,0.02)', border:'1px solid var(--glass-border)' }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'10px' }}>
                  <p style={{ fontSize:'11px', color:'var(--text-dim)', textTransform:'uppercase', letterSpacing:'1px', fontWeight:700, margin:0 }}>💳 Installment Plans</p>
                  <button id="btn-fees-add-installment" onClick={() => setInstallPlans(p => [...p,{label:'',percent:0,max_occurrences:1}])} className="small-btn" style={{ padding:'4px 8px', fontSize:'10px' }}>+ Add Milestone</button>
                </div>
                <div id="fees-installments-list" style={{ display:'flex', flexDirection:'column', gap:'8px' }}>
                  {installPlans.map((inst,i) => (
                    <div key={i} style={{ display:'flex', gap:'8px', alignItems:'center' }}>
                      <input type="text" placeholder="Milestone (e.g. 1st Installment)" value={inst.label} onChange={e => { const c=[...installPlans]; c[i].label=e.target.value; setInstallPlans(c); }} className="modern-input" style={{ flex:2, fontSize:'11px', padding:'6px 10px' }} />
                      <input type="number" placeholder="%" value={inst.percent||''} min={1} max={100} onChange={e => { const c=[...installPlans]; c[i].percent=parseInt(e.target.value)||0; setInstallPlans(c); }} className="modern-input" style={{ flex:1, fontSize:'11px', padding:'6px 10px' }} />
                      <span style={{ fontSize:'11px', color:'var(--text-dim)' }}>%</span>
                      <select
                        value={inst.max_occurrences !== undefined ? inst.max_occurrences : 1}
                        onChange={e => { const c=[...installPlans]; c[i].max_occurrences=parseInt(e.target.value); setInstallPlans(c); }}
                        className="modern-input"
                        style={{ flex:1.5, fontSize:'10px', padding:'6px' }}
                      >
                        <option value={1}>Limit: 1 Loop</option>
                        <option value={2}>Limit: 2 Loops</option>
                        <option value={3}>Limit: 3 Loops</option>
                        <option value={4}>Limit: 4 Loops</option>
                        <option value={5}>Limit: 5 Loops</option>
                        <option value={6}>Limit: 6 Loops</option>
                        <option value={7}>Limit: 7 Loops</option>
                      </select>
                      <button onClick={() => setInstallPlans(p => p.filter((_,j) => j!==i))} className="small-btn" style={{ color:'#ff6b6b', borderColor:'rgba(255,107,107,0.2)', padding:'4px 8px' }}>×</button>
                    </div>
                  ))}
                </div>
              </div>

              {/* Payment Channels (S8-3) */}
              <div className="card" style={{ padding:'16px', background:'rgba(255,255,255,0.02)', border:'1px solid var(--glass-border)' }}>
                <p style={{ fontSize:'11px', color:'var(--text-dim)', textTransform:'uppercase', letterSpacing:'1px', fontWeight:700, marginBottom:'10px', margin:0 }}>🌐 Payment Channels</p>
                <p style={{ fontSize:'11px', color:'var(--text-dim)', marginBottom:'12px', marginTop:'6px', lineHeight:1.5 }}>Configure which payment options are presented to parents.</p>
                <div style={{ display:'flex', flexDirection:'column', gap:'10px' }}>
                  <label style={{ display:'flex', alignItems:'center', gap:'8px', cursor:'pointer', fontSize:'12px', color:'var(--text-dim)' }}>
                    <input type="checkbox" checked={allowManualPayments} onChange={e => setAllowManualPayments(e.target.checked)} style={{ width:'14px', height:'14px', accentColor:'var(--accent)' }} />
                    <span>Allow Bank Transfer / Manual payments</span>
                  </label>
                  <label style={{ display:'flex', alignItems:'center', gap:'8px', cursor:'pointer', fontSize:'12px', color:'var(--text-dim)' }}>
                    <input type="checkbox" checked={allowCustomPayments} onChange={e => setAllowCustomPayments(e.target.checked)} style={{ width:'14px', height:'14px', accentColor:'var(--accent)' }} />
                    <span>Allow Custom Amount entry on WhatsApp</span>
                  </label>

                  <div style={{ marginTop:'6px', paddingTop:'10px', borderTop:'1px solid var(--glass-border)', display:'flex', alignItems:'center', justifyContent:'space-between' }}>
                    <div>
                      <div style={{ fontSize:'12px', fontWeight:600, color:'var(--text-main)' }}>Automated Manual Receipts</div>
                      <div style={{ fontSize:'11px', color:'var(--text-dim)', marginTop:'2px' }}>
                        Automated WhatsApp dispatch for bursar manual entries.
                      </div>
                    </div>
                    <span style={{
                      fontSize:'11px',
                      fontWeight:700,
                      padding:'3px 8px',
                      borderRadius:'6px',
                      background: allowManualReceipts ? 'rgba(76,175,80,0.15)' : 'rgba(255,82,82,0.15)',
                      color: allowManualReceipts ? '#4CAF50' : '#FF5252',
                      border: `1px solid ${allowManualReceipts ? 'rgba(76,175,80,0.3)' : 'rgba(255,82,82,0.3)'}`
                    }} title="Platform-controlled grant. Governed by Sovereign tier policy.">
                      {allowManualReceipts ? 'Enabled (Platform Grant)' : 'Disabled (Paystack Only)'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Result Access Gate */}
              <div className="card" style={{ padding:'16px', background:'rgba(255,80,80,0.04)', border:'1px solid rgba(255,80,80,0.2)' }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'4px' }}>
                  <p style={{ fontSize:'11px', color:'#ff8080', textTransform:'uppercase', letterSpacing:'1px', fontWeight:700, margin:0 }}>🔒 Result Access Gate</p>
                </div>
                <p style={{ fontSize:'11px', color:'var(--text-dim)', marginBottom:'14px', lineHeight:1.6 }}>Withhold academic results for students with outstanding fee balances.</p>
                <label style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'14px', cursor:'pointer' }}>
                  <span style={{ fontSize:'13px' }}>Enable Result Gate</span>
                  <input type="checkbox" id="fee-gate-enabled" checked={gateEnabled} onChange={e => setGateEnabled(e.target.checked)} style={{ transform:'scale(1.3)', accentColor:'#ff8080' }} />
                </label>
                {gateEnabled && (
                  <div id="fee-gate-config-group" style={{ display:'flex', flexDirection:'column', gap:'12px' }}>
                    <div>
                      <Lbl>Gate Mode</Lbl>
                      <select id="fee-gate-mode" value={gateMode} onChange={e => setGateMode(e.target.value as any)} className="modern-input" style={{ width:'100%', fontSize:'12px' }}>
                        <option value="any">🔴 Any positive balance (₦1+)</option>
                        <option value="fixed">💰 Fixed ₦ threshold</option>
                        <option value="percent">📊 Percentage of billed</option>
                      </select>
                    </div>
                    {gateMode !== 'any' && (
                      <div id="fee-gate-threshold-group">
                        <Lbl>{gateMode==='percent'?'Threshold (% of billed)':'Threshold Amount (₦)'}</Lbl>
                        <input type="number" id="fee-gate-threshold" placeholder={gateMode==='percent'?'e.g. 50':'e.g. 5000'} value={gateThreshold} onChange={e => setGateThreshold(e.target.value)} className="modern-input" min={0} style={{ width:'100%', fontSize:'12px' }} />
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Fee Shield */}
              <div id="fees-shield-section" className="card" style={{ padding:'16px', background:'rgba(212,175,55,0.06)', border:'1px solid rgba(212,175,55,0.2)' }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'4px' }}>
                  <p style={{ fontSize:'11px', color:'var(--gold)', textTransform:'uppercase', letterSpacing:'1px', fontWeight:700, margin:0 }}>💎 Fee Shield — PDF Enforcement</p>
                </div>
                <p style={{ fontSize:'11px', color:'var(--text-dim)', marginBottom:'14px', lineHeight:1.6 }}>Control what happens when a student has outstanding fees at report card generation.</p>
                <label style={{ display:'flex', alignItems:'center', gap:'8px', cursor:'pointer', fontSize:'12px', color:'var(--text-dim)', marginBottom:'12px' }}>
                  <input type="checkbox" id="fees-shield-enabled" checked={shieldEnabled} onChange={e => setShieldEnabled(e.target.checked)} style={{ width:'14px', height:'14px', accentColor:'var(--gold)' }} />
                  <span>Enable Fee Shield enforcement</span>
                </label>
                {shieldEnabled && (
                  <div id="fees-shield-mode-group">
                    <Lbl>Enforcement Mode</Lbl>
                    <select id="fees-shield-mode" value={shieldMode} onChange={e => setShieldMode(e.target.value as any)} className="modern-input" style={{ width:'100%', fontSize:'12px' }}>
                      <option value="warn">⚠️ Warning Prompt Only</option>
                      <option value="watermark">🖋️ Watermark PDF ("OUTSTANDING BALANCE")</option>
                      <option value="block">🚫 Block PDF Generation Entirely</option>
                    </select>
                  </div>
                )}
              </div>

              {/* Danger Zone */}
              <div className="card" style={{ padding:'16px', background:'rgba(239,68,68,0.04)', border:'1px solid rgba(239,68,68,0.3)' }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'8px' }}>
                  <p style={{ fontSize:'11px', color:'#f87171', textTransform:'uppercase', letterSpacing:'1px', fontWeight:700, margin:0 }}>⚠️ Danger Zone</p>
                </div>
                <p style={{ fontSize:'11px', color:'var(--text-dim)', marginBottom:'14px', lineHeight:1.6 }}>
                  Permanently delete financial records. This action is <strong style={{ color:'#f87171' }}>irreversible</strong> and requires admin PIN verification.
                </p>
                <div style={{ marginBottom:'10px' }}>
                  <label style={{ fontSize:'11px', color:'var(--text-dim)', display:'block', marginBottom:'6px', fontWeight:600, textTransform:'uppercase', letterSpacing:'0.6px' }}>Scope</label>
                  <select
                    id="fees-clear-scope"
                    value={clearScope}
                    onChange={e => setClearScope(e.target.value as 'term'|'session'|'all')}
                    className="modern-input"
                    style={{ width:'100%', fontSize:'12px' }}
                  >
                    <option value="term">Current Term Only ({selectedTerm}, {selectedSession})</option>
                    <option value="session">Entire Session ({selectedSession}, all terms)</option>
                    <option value="all">Everything (all sessions + fee structures)</option>
                  </select>
                </div>
                <button
                  id="btn-fees-clear-data"
                  onClick={handleClearData}
                  disabled={clearingData}
                  style={{
                    width:'100%', padding:'9px', borderRadius:'8px', border:'1px solid rgba(239,68,68,0.5)',
                    background: clearingData ? 'rgba(239,68,68,0.08)' : 'rgba(239,68,68,0.12)',
                    color:'#f87171', fontWeight:700, fontSize:'13px', cursor: clearingData ? 'not-allowed' : 'pointer',
                    opacity: clearingData ? 0.6 : 1, transition:'background 0.2s',
                  }}
                  onMouseEnter={e => { if (!clearingData) e.currentTarget.style.background='rgba(239,68,68,0.22)'; }}
                  onMouseLeave={e => { if (!clearingData) e.currentTarget.style.background='rgba(239,68,68,0.12)'; }}
                >
                  {clearingData ? '⌛ Clearing…' : '🗑 Clear Financial Data'}
                </button>
              </div>

              {/* ── Extensible School Policies (Progressive Visibility) ── */}
              <div style={{ marginTop:'16px', padding:'14px', borderRadius:'10px', background:'rgba(0,229,255,0.04)', border:'1px solid rgba(0,229,255,0.18)', display:'flex', flexDirection:'column', gap:'10px' }}>
                <div style={{ fontSize:'11px', fontWeight:700, textTransform:'uppercase', letterSpacing:'0.05em', color:'#00E5FF' }}>
                  ⚙️ School Fee &amp; Allocation Policies
                </div>
                <div>
                  <Lbl>Allocation Mode</Lbl>
                  <select className="modern-input" style={{ width:'100%', fontSize:'12px' }} value={policyAllocationMode} onChange={e => setPolicyAllocationMode(e.target.value as 'pro_rata'|'priority_waterfall')}>
                    <option value="pro_rata">Pro-Rata (Hamilton Split)</option>
                    <option value="priority_waterfall">Priority Waterfall (0→1→2→3 ILS · 0→1→3 Non-ILS)</option>
                  </select>
                </div>
                <label style={{ display:'flex', alignItems:'center', gap:'8px', fontSize:'12px', cursor:'pointer' }}>
                  <input type="checkbox" checked={policyStaffEnabled} onChange={e => setPolicyStaffEnabled(e.target.checked)} style={{ accentColor:'#00E5FF' }} />
                  Enable Staff Child Policy (PTF exemption / scholarship)
                </label>
                {policyStaffEnabled && (
                  <div style={{ paddingLeft:'18px', display:'flex', flexDirection:'column', gap:'8px' }}>
                    <label style={{ display:'flex', alignItems:'center', gap:'8px', fontSize:'12px', cursor:'pointer' }}>
                      <input type="checkbox" checked={policyStaffExemptPtf} onChange={e => setPolicyStaffExemptPtf(e.target.checked)} style={{ accentColor:'#00E5FF' }} />
                      Exempt staff children from PTF Levy
                    </label>
                    <div>
                      <Lbl>Staff Child Tuition Discount (%)</Lbl>
                      <input type="number" min={0} max={100} className="modern-input" style={{ width:'100%', fontSize:'12px' }} value={policyStaffDiscountPct} onChange={e => setPolicyStaffDiscountPct(e.target.value)} />
                    </div>
                  </div>
                )}
                <label style={{ display:'flex', alignItems:'center', gap:'8px', fontSize:'12px', cursor:'pointer' }}>
                  <input type="checkbox" checked={policyAllowArrears} onChange={e => setPolicyAllowArrears(e.target.checked)} style={{ accentColor:'#00E5FF' }} />
                  Allow Previous Debts (Opening Arrears) onboarding
                </label>
              </div>

            </div>
            {/* Save footer */}
            <div style={{ padding:'16px 20px', borderTop:'1px solid var(--glass-border)', flexShrink:0 }}>
              <button id="btn-fees-settings-save" onClick={handleSaveSettings} disabled={savingSettings} className="primary-btn" style={{ width:'100%', justifyContent:'center', background:'linear-gradient(135deg,#b8860b,#ffd700)', color:'#000', border:'none', boxShadow:'none' }}>
                {savingSettings ? 'Saving…' : 'Save Settings'}
              </button>
            </div>
          </div>
        </>
      )}

      {/* ══════════════════════════════════════════════════════════════════════
          MODAL: New Adjustment
      ══════════════════════════════════════════════════════════════════════ */}
      {isAdjOpen && (
        <div id="modal-adj" style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.72)', backdropFilter:'blur(8px)', zIndex:1000, display:'flex', alignItems:'center', justifyContent:'center' }}>
          <div style={{ background:'#0d1640', border:'1px solid rgba(255,255,255,0.1)', borderRadius:'18px', padding:'32px 36px', width:'540px', maxWidth:'94vw', boxShadow:'0 24px 80px rgba(0,0,0,0.7)' }}>

            {/* Header */}
            <div style={{ marginBottom:'24px' }}>
              <h3 style={{ margin:'0 0 6px', fontSize:'22px', fontWeight:700, color:'#fff', display:'flex', alignItems:'center', gap:'10px' }}>
                💰 New Fee Adjustment
              </h3>
              <p style={{ margin:0, fontSize:'13px', color:'var(--text-dim)', lineHeight:1.5 }}>
                Create a new fee adjustment for scholarships, fines, or other fees.
              </p>
            </div>

            <form onSubmit={handleSubmitAdj}>
              <div style={{ display:'flex', flexDirection:'column', gap:'18px' }}>

                {/* Row 1: Class Filter + Student Search */}
                <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'14px' }}>
                  <div style={{ display:'flex', flexDirection:'column', gap:'6px' }}>
                    <label style={{ fontSize:'11px', fontWeight:700, color:'var(--text-dim)', textTransform:'uppercase', letterSpacing:'0.6px' }}>Class Filter</label>
                    <Combobox
                      options={['All Classes', ...fullList]}
                      value={adjClass || 'All Classes'}
                      onChange={val => {
                        const v = val === 'All Classes' ? '' : val;
                        setAdjClass(v);
                        setAdjStudentStr('');
                        setAdjStudentId('');
                      }}
                      placeholder="All Classes"
                      style={{ width:'100%' }}
                    />
                  </div>

                  <div style={{ display:'flex', flexDirection:'column', gap:'6px' }}>
                    <label style={{ fontSize:'11px', fontWeight:700, color:'var(--text-dim)', textTransform:'uppercase', letterSpacing:'0.6px' }}>Student (Search)</label>
                    <div style={{ position:'relative' }}>
                      <span style={{ position:'absolute', left:'12px', top:'50%', transform:'translateY(-50%)', fontSize:'13px', color:'var(--text-dim)', pointerEvents:'none', zIndex:1 }}>🔍</span>
                      <input
                        type="text"
                        id="adj-student-select"
                        list="adj-students-datalist"
                        value={adjStudentStr}
                        onChange={e => { setAdjStudentStr(e.target.value); const m=adjMatchedStudents.find(s=>s.name===e.target.value||s.id===e.target.value); if(m) setAdjStudentId(m.id); else setAdjStudentId(''); }}
                        placeholder="Search name, ID, admission no, parent, or phone..."
                        className="modern-input"
                        style={{ width:'100%', paddingLeft:'34px', fontSize:'13px', background:'rgba(255,255,255,0.06)', border:'1px solid rgba(255,255,255,0.12)', borderRadius:'10px', color:'#fff', height:'42px', boxSizing:'border-box' }}
                      />
                      <datalist id="adj-students-datalist">
                        {adjMatchedStudents.map(s => <option key={s.id} value={s.id}>{s.name} ({s.class_name})</option>)}
                      </datalist>
                    </div>
                  </div>
                </div>

                {/* Row 2: Type + Amount */}
                <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'14px' }}>
                  <div style={{ display:'flex', flexDirection:'column', gap:'6px' }}>
                    <label style={{ fontSize:'11px', fontWeight:700, color:'var(--text-dim)', textTransform:'uppercase', letterSpacing:'0.6px' }}>Type</label>
                    <select
                      id="adj-type"
                      value={adjType}
                      onChange={e => setAdjType(e.target.value)}
                      className="modern-input"
                      style={{ width:'100%', fontSize:'13px', background:'rgba(255,255,255,0.06)', border:'1px solid rgba(255,255,255,0.12)', borderRadius:'10px', color:'#fff', height:'42px' }}
                    >
                      <option value="scholarship">🎓 Scholarship</option>
                      <option value="waiver">✋ Waiver</option>
                      <option value="owner_grant">🏫 Owner Grant</option>
                      <option value="bursary">💼 Bursary</option>
                      <option value="discount">🏷️ Discount</option>
                    </select>
                  </div>

                  <div style={{ display:'flex', flexDirection:'column', gap:'6px' }}>
                    <label style={{ fontSize:'11px', fontWeight:700, color:'var(--text-dim)', textTransform:'uppercase', letterSpacing:'0.6px' }}>Amount (₦)</label>
                    <input
                      type="number"
                      id="adj-amount"
                      placeholder="e.g. 20000"
                      min={1}
                      value={adjAmount}
                      onChange={e => setAdjAmount(e.target.value)}
                      className="modern-input"
                      style={{ width:'100%', fontSize:'13px', background:'rgba(255,255,255,0.06)', border:'1px solid rgba(255,255,255,0.12)', borderRadius:'10px', color:'#fff', height:'42px', boxSizing:'border-box' }}
                    />
                  </div>
                </div>

                {/* Row 3: Description */}
                <div style={{ display:'flex', flexDirection:'column', gap:'6px' }}>
                  <label style={{ fontSize:'11px', fontWeight:700, color:'var(--text-dim)', textTransform:'uppercase', letterSpacing:'0.6px' }}>Description</label>
                  <input
                    type="text"
                    id="adj-description"
                    placeholder="e.g. 50% merit scholarship"
                    value={adjDesc}
                    onChange={e => setAdjDesc(e.target.value)}
                    className="modern-input"
                    style={{ width:'100%', fontSize:'13px', background:'rgba(255,255,255,0.06)', border:'1px solid rgba(255,255,255,0.12)', borderRadius:'10px', color:'#fff', height:'42px', boxSizing:'border-box' }}
                  />
                </div>
              </div>

              {/* Divider */}
              <div style={{ borderTop:'1px solid rgba(255,255,255,0.08)', margin:'28px 0 20px' }} />

              {/* Buttons */}
              <div style={{ display:'flex', gap:'12px', justifyContent:'flex-end', alignItems:'center' }}>
                <button
                  type="button"
                  id="btn-adj-cancel"
                  onClick={() => setIsAdjOpen(false)}
                  style={{
                    background:'transparent',
                    border:'1px solid rgba(255,255,255,0.18)',
                    borderRadius:'10px',
                    color:'#fff',
                    fontSize:'14px',
                    fontWeight:600,
                    padding:'10px 24px',
                    cursor:'pointer',
                    transition:'background 0.2s',
                  }}
                  onMouseEnter={e => (e.currentTarget.style.background='rgba(255,255,255,0.07)')}
                  onMouseLeave={e => (e.currentTarget.style.background='transparent')}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  id="btn-adj-submit"
                  disabled={applyingAdj || !adjAmount}
                  style={{
                    background:'linear-gradient(135deg, #0ea5e9, #00e5ff)',
                    border:'none',
                    borderRadius:'10px',
                    color:'#000',
                    fontSize:'14px',
                    fontWeight:700,
                    padding:'10px 28px',
                    cursor: applyingAdj||!adjAmount ? 'not-allowed' : 'pointer',
                    opacity: applyingAdj||!adjAmount ? 0.55 : 1,
                    transition:'opacity 0.2s, transform 0.15s',
                    display:'inline-flex',
                    alignItems:'center',
                    gap:'6px',
                    boxShadow:'0 4px 18px rgba(0,229,255,0.3)',
                  }}
                >
                  {applyingAdj ? '⌛ Applying...' : 'Apply Adjustment'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════════
          MODAL: Record Payment (Diamond)
      ══════════════════════════════════════════════════════════════════════ */}
      {payStudent && (
        <div id="modal-record-payment" style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.65)', backdropFilter:'blur(6px)', zIndex:1000, display:'flex', alignItems:'center', justifyContent:'center' }}>
          <div style={{ background:'var(--bg-panel)', border:'1px solid var(--glass-border)', borderRadius:'16px', padding:'28px 32px', width:'440px', maxWidth:'92vw' }}>
            <h3 style={{ marginBottom:'4px', fontSize:'16px' }}>Record Payment</h3>
            <p id="payment-modal-student-name" style={{ fontSize:'12px', color:'var(--text-dim)', marginBottom: payStudent.prior_balance ? '8px' : '20px' }}>Student: {payStudent.name}</p>
            {Number(payStudent.prior_balance) > 0 && (
              <div style={{ background:'rgba(245, 158, 11, 0.1)', border:'1px solid rgba(245, 158, 11, 0.3)', borderRadius:'8px', padding:'8px 12px', marginBottom:'16px', fontSize:'11.5px', color:'#F59E0B' }}>
                ⚠️ <strong>Prior Balance:</strong> ₦{fmt(Number(payStudent.prior_balance))} outstanding from previous terms is not included in current term billing.
              </div>
            )}
            <input type="hidden" id="payment-student-id" value={payStudent.id} />
            <div style={{ display:'flex', flexDirection:'column', gap:'14px' }}>
              <div><Lbl>Amount Paid (₦)</Lbl><input type="number" id="payment-amount" placeholder="e.g. 50000" min={1} value={payAmount} onChange={e => setPayAmount(e.target.value)} className="modern-input" style={{ width:'100%' }} /></div>

              {/* Priority Waterfall Preview */}
              {(() => {
                const payNum = Math.max(0, Math.round(Number(payAmount) || 0));
                if (payNum <= 0) return null;
                const priorOwed = Math.max(0, Math.round(Number(payStudent?.prior_arrears || 0)));
                const paidAlready = Math.max(0, Math.round(Number(payStudent?.total_paid || 0)));
                const priorRemaining = Math.max(0, priorOwed - paidAlready);
                const toPrior = Math.min(payNum, priorRemaining);
                const toTerm = Math.max(0, payNum - toPrior);
                const termOwed = Math.max(0, Math.round(Number(payStudent?.balance ?? 0)) - priorRemaining);
                const toTermCapped = Math.min(toTerm, termOwed);
                const excessAdv = Math.max(0, toTerm - termOwed);
                if (priorRemaining <= 0 && excessAdv <= 0) return null;
                return (
                  <div style={{ background:'rgba(0,229,255,0.06)', border:'1px solid rgba(0,229,255,0.2)', borderRadius:'8px', padding:'8px 12px', fontSize:'11.5px', display:'flex', flexDirection:'column', gap:'4px' }}>
                    <div style={{ fontWeight:700, color:'#00E5FF' }}>Allocation Preview (Waterfall)</div>
                    {toPrior > 0 && <div>0. Previous Debt: <strong>₦{fmt(toPrior)}</strong></div>}
                    {toTermCapped > 0 && <div>1–3. Current Term ({payStudent?.is_staff_child ? 'Staff Child — PTF exempt' : 'Tuition → PACs (ILS) → PTF'}): <strong>₦{fmt(toTermCapped)}</strong></div>}
                    {excessAdv > 0 && <div style={{ color:'#4ade80' }}>→ Advance Credit: <strong>₦{fmt(excessAdv)}</strong></div>}
                  </div>
                );
              })()}

              {/* Overpayment / Advance Credit Detector */}
              {(() => {
                const currentBal = Math.max(0, (payStudent?.balance ?? 0));
                const payNum = Number(payAmount) || 0;
                const excess = currentBal > 0 && payNum > currentBal ? payNum - currentBal : 0;
                if (excess <= 0) return null;
                return (
                  <div style={{ background: 'rgba(74, 222, 128, 0.08)', border: '1px solid rgba(74, 222, 128, 0.25)', borderRadius: '8px', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    <div style={{ fontSize: '11px', color: '#4ade80', fontWeight: 600 }}>
                      💡 ₦{fmt(excess)} exceeds current term balance (₦{fmt(currentBal)})
                    </div>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', color: 'var(--text-main)', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={holdAdvanceExcess}
                        onChange={e => setHoldAdvanceExcess(e.target.checked)}
                        style={{ accentColor: '#22c55e', width: '14px', height: '14px' }}
                      />
                      <span>Hold ₦{fmt(excess)} as Advance Credit for future terms</span>
                    </label>
                    {holdAdvanceExcess && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '2px' }}>
                        <label style={{ fontSize: '10px', color: 'var(--text-dim)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Target Term / Period</label>
                        <select
                          value={advanceTargetTerm}
                          onChange={e => setAdvanceTargetTerm(e.target.value)}
                          className="modern-input"
                          style={{ fontSize: '11px', padding: '4px 8px' }}
                        >
                          <option value="Second Term">Second Term</option>
                          <option value="Third Term">Third Term</option>
                          <option value="Next Academic Session">Next Academic Session</option>
                          <option value="General Holding">General Advance Holding</option>
                        </select>
                      </div>
                    )}
                  </div>
                );
              })()}

              <div><Lbl>Payment Method</Lbl><select id="payment-method" value={payMethod} onChange={e => setPayMethod(e.target.value)} className="modern-input" style={{ width:'100%' }}><option value="cash">💵 Cash</option><option value="transfer">🏦 Bank Transfer</option><option value="pos">💳 POS</option><option value="bank_teller">🧾 Bank Teller</option></select></div>
              <div><Lbl>Reference / Teller No. <span style={{ color:'var(--text-dim)', fontWeight:'normal', textTransform:'none' }}>(optional)</span></Lbl><input type="text" id="payment-reference" placeholder="e.g. TXN12345678" value={payRef} onChange={e => setPayRef(e.target.value)} className="modern-input" style={{ width:'100%' }} /></div>
              <div><Lbl>Note <span style={{ color:'var(--text-dim)', fontWeight:'normal', textTransform:'none' }}>(optional)</span></Lbl><input type="text" id="payment-note" placeholder="e.g. Part payment" value={payNote} onChange={e => setPayNote(e.target.value)} className="modern-input" style={{ width:'100%' }} /></div>

              {/* ── WhatsApp receipt gate ────────────────────────────── */}
              {allowManualReceipts && (
                <div style={{ background: botLive ? 'rgba(76,175,80,0.08)' : 'rgba(255,82,82,0.08)', border: `1px solid ${botLive ? 'rgba(76,175,80,0.25)' : 'rgba(255,82,82,0.25)'}`, borderRadius:'8px', padding:'10px 12px', display:'flex', alignItems:'center', gap:'10px' }}>
                  <span style={{ fontSize:'16px' }}>{botLive ? '🟢' : '🔴'}</span>
                  <div style={{ flex:1, fontSize:'12px', color:'var(--text-dim)' }}>
                    {botLive ? 'WhatsApp bot is live' : 'WhatsApp bot is offline — receipt will not be sent'}
                  </div>
                  <label style={{ display:'flex', alignItems:'center', gap:'6px', cursor: botLive ? 'pointer' : 'default', fontSize:'12px', fontWeight:600, color: botLive ? 'var(--accent)' : 'var(--text-dim)', whiteSpace:'nowrap' }}>
                    <input
                      type="checkbox"
                      checked={sendReceipt}
                      disabled={!botLive}
                      onChange={e => setSendReceipt(e.target.checked)}
                      style={{ accentColor:'var(--accent)', width:'14px', height:'14px' }}
                    />
                    Send receipt
                  </label>
                </div>
              )}
            </div>
            <div style={{ display:'flex', gap:'10px', marginTop:'22px', justifyContent:'flex-end' }}>
              <button id="btn-payment-cancel" className="secondary-btn" onClick={() => setPayStudent(null)}>Cancel</button>
              <button id="btn-payment-submit" onClick={handlePaymentSubmit} disabled={recordingPay||!payAmount||Number(payAmount)<=0} className="primary-btn" style={{ background:'linear-gradient(135deg,#b8860b,#ffd700)', color:'#000', border:'none', boxShadow:'none' }}>
                {recordingPay ? 'Recording…' : 'Record Payment'}
              </button>
            </div>
          </div>
        </div>
      )}


      {/* ══════════════════════════════════════════════════════════════════════
          MODAL: Ledger (Diamond)
      ══════════════════════════════════════════════════════════════════════ */}
      {ledgerStudent && (
        <div id="modal-ledger" style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.65)', backdropFilter:'blur(6px)', zIndex:1000, display:'flex', alignItems:'center', justifyContent:'center' }} onClick={() => setLedgerStudent(null)}>
          <div style={{ background:'var(--bg-panel)', border:'1px solid var(--glass-border)', borderRadius:'16px', padding:'28px 32px', width:'720px', maxWidth:'96vw', maxHeight:'85vh', display:'flex', flexDirection:'column' }} onClick={e => e.stopPropagation()}>
            <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'16px' }}>
              <div>
                <h3 style={{ fontSize:'16px', marginBottom:'2px' }}>Payment History</h3>
                <p id="ledger-modal-student-name" style={{ fontSize:'12px', color:'var(--text-dim)', margin:0 }}>{ledgerStudent.name}</p>
              </div>
              <button id="btn-ledger-close" onClick={() => setLedgerStudent(null)} style={{ background:'none', border:'none', color:'var(--text-dim)', fontSize:'20px', cursor:'pointer' }}>✕</button>
            </div>

            {/* Advance Credit Holding Available Banner */}
            {advanceBalance.total_available > 0 && (
              <div style={{
                background: 'rgba(74, 222, 128, 0.08)',
                border: '1px solid rgba(74, 222, 128, 0.25)',
                borderRadius: '8px',
                padding: '10px 14px',
                marginBottom: '14px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexShrink: 0
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '18px' }}>💳</span>
                  <div>
                    <div style={{ fontSize: '12px', fontWeight: 600, color: '#4ade80' }}>
                      ₦{fmt(advanceBalance.total_available)} Advance Credit Available
                    </div>
                    <div style={{ fontSize: '11px', color: 'var(--text-dim)' }}>
                      {advanceBalance.advances.length} advance deposit(s) on file for future term fees
                    </div>
                  </div>
                </div>
                <button
                  onClick={handleApplyAdvance}
                  disabled={applyingAdvance}
                  className="primary-btn"
                  style={{
                    padding: '6px 14px',
                    fontSize: '11px',
                    background: '#16a34a',
                    borderColor: '#22c55e',
                    color: '#fff',
                    borderRadius: '6px'
                  }}
                >
                  {applyingAdvance ? 'Applying...' : 'Apply to Current Fees'}
                </button>
              </div>
            )}

            <div style={{ overflowY:'auto', flex:1 }}>
              <table className="data-table" id="ledger-table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th style={{ textAlign:'right' }}>Amount (₦)</th>
                    <th>Method</th>
                    <th>Reference</th>
                    <th>Note</th>
                    <th style={{ textAlign:'center', width:'130px' }}>Actions</th>
                  </tr>
                </thead>
                <tbody id="ledger-tbody">
                  {loadingLedger ? (
                    <tr><td colSpan={6} style={{ textAlign:'center', padding:'30px', color:'var(--text-dim)' }}>Loading…</td></tr>
                  ) : ledgerTx.length === 0 ? (
                    <tr><td colSpan={6} style={{ textAlign:'center', padding:'30px', color:'var(--text-dim)' }}>No transactions recorded.</td></tr>
                  ) : ledgerTx.map((tx,i) => {
                    const isPositive = tx.amount > 0;
                    const isPaystack = isPositive && tx.reference_number && tx.reference_number.startsWith('PAY-');
                    return (
                      <tr key={i}>
                        <td style={{ fontSize:'12px', whiteSpace:'nowrap' }}>{fmtDate(tx.created_at)}</td>
                        <td style={{ textAlign:'right', fontFamily:'var(--font-mono)', fontSize:'12px', color: tx.amount < 0 ? '#FF5252' : '#4CAF50', fontWeight: 600 }}>
                          {tx.amount < 0 ? '-' : ''}₦{fmt(Math.abs(tx.amount))}
                        </td>
                        <td style={{ fontSize:'12px' }}>{PAY_LABELS[tx.payment_method]||tx.payment_method}</td>
                        <td style={{ fontSize:'12px', fontFamily:'var(--font-mono)', color:'var(--text-dim)' }}>{tx.reference_number||'—'}</td>
                        <td style={{ fontSize:'12px', color:'var(--text-dim)' }}>{tx.note||'—'}</td>
                        <td style={{ textAlign:'center', whiteSpace:'nowrap' }}>
                          {isPositive ? (
                            <div style={{ display: 'flex', gap: '4px', justifyContent: 'center' }}>
                              <button 
                                onClick={() => setReceiptTarget({ studentId: ledgerStudent.id, txRef: tx.reference_number, txId: tx.id, isOnline: !!isPaystack })}
                                className="small-btn"
                                style={{ fontSize: '10px', padding: '3px 6px', background: 'rgba(76,175,80,0.1)', color: '#4CAF50', borderColor: 'rgba(76,175,80,0.3)' }}
                                title="Print / Send Receipt"
                              >
                                📄 Receipt
                              </button>
                              {isPaystack ? (
                                <button 
                                  onClick={() => setRefundTarget({ studentId: ledgerStudent.id, txRef: tx.reference_number, amount: tx.amount, maxAmount: tx.amount })}
                                  className="small-btn"
                                  style={{ fontSize: '10px', padding: '3px 6px', background: 'rgba(255,193,7,0.1)', color: '#FFC107', borderColor: 'rgba(255,193,7,0.3)' }}
                                  title="Issue Online Refund"
                                >
                                  ↩️ Refund
                                </button>
                              ) : (
                                <button
                                  id={`btn-reverse-tx-${tx.id}`}
                                  onClick={() => setReversalTarget({ txId: tx.id, studentId: ledgerStudent.id, amount: tx.amount, ref: tx.reference_number || '' })}
                                  className="small-btn"
                                  style={{ fontSize: '10px', padding: '3px 6px', background: 'rgba(255,82,82,0.08)', color: '#FF5252', borderColor: 'rgba(255,82,82,0.25)' }}
                                  title="Reverse this payment"
                                >
                                  ⏪ Reverse
                                </button>
                              )}
                            </div>
                          ) : (
                            <span style={{ fontSize: '11px', color: 'var(--text-dim)', fontStyle: 'italic' }}>Reversal</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════════
          MODAL: Refund Transaction (Diamond)
      ══════════════════════════════════════════════════════════════════════ */}
      {refundTarget && (
        <div id="modal-refund" style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.65)', backdropFilter:'blur(6px)', zIndex:1500, display:'flex', alignItems:'center', justifyContent:'center' }}>
          <div style={{ background:'var(--bg-panel)', border:'1px solid var(--glass-border)', borderRadius:'16px', padding:'28px 32px', width:'440px', maxWidth:'94vw' }}>
            <h3 style={{ marginBottom:'4px', fontSize:'16px' }}>↩️ Process Online Refund</h3>
            <p style={{ fontSize:'12px', color:'var(--text-dim)', marginBottom:'16px' }}>
              Reference: <strong style={{ fontFamily: 'monospace' }}>{refundTarget.txRef}</strong>
            </p>
            <div style={{ display:'flex', flexDirection:'column', gap:'12px' }}>
              <div>
                <label style={{ fontSize:'11px', color:'var(--text-dim)' }}>Refund Amount (₦) (Max: ₦{refundTarget.maxAmount.toLocaleString()})</label>
                <input 
                  type="number" 
                  placeholder="e.g. 5000" 
                  value={refundAmt} 
                  onChange={e => setRefundAmt(e.target.value)} 
                  className="modern-input" 
                  style={{ marginTop:'4px', width:'100%', background:'rgba(255,255,255,0.06)', border:'1px solid var(--glass-border)', borderRadius:'6px', color:'#fff', padding:'8px 12px' }} 
                />
              </div>
              <div>
                <label style={{ fontSize:'11px', color:'var(--text-dim)' }}>Reason for Refund</label>
                <textarea 
                  rows={3} 
                  placeholder="e.g. Duplicate payment, sibling fee reallocation..." 
                  value={refundReason} 
                  onChange={e => setRefundReason(e.target.value)} 
                  className="modern-input" 
                  style={{ marginTop:'4px', resize:'none', width:'100%', background:'rgba(255,255,255,0.06)', border:'1px solid var(--glass-border)', borderRadius:'6px', color:'#fff', padding:'8px 12px' }} 
                />
              </div>
            </div>
            <div style={{ display:'flex', gap:'10px', marginTop:'20px', justifyContent:'flex-end' }}>
              <button className="small-btn" onClick={() => { setRefundTarget(null); setRefundAmt(''); setRefundReason(''); }}>Cancel</button>
              <button 
                onClick={handleRefundSubmit} 
                disabled={submittingRefund || !refundAmt || Number(refundAmt) <= 0 || !refundReason.trim()} 
                className="primary-btn" 
                style={{ background:'rgba(255,193,7,0.1)', borderColor:'rgba(255,193,7,0.3)', color: '#FFC107' }}
              >
                {submittingRefund ? 'Processing…' : 'Confirm Refund'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════════
          MODAL: Receipt Picker (Print/Send)
      ══════════════════════════════════════════════════════════════════════ */}
      {receiptTarget && (
        <div id="modal-receipt-picker" style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.65)', backdropFilter:'blur(6px)', zIndex:1500, display:'flex', alignItems:'center', justifyContent:'center' }}>
          <div style={{ background:'var(--bg-panel)', border:'1px solid var(--glass-border)', borderRadius:'16px', padding:'28px 32px', width:'420px', maxWidth:'94vw', textAlign:'center' }}>
            <h3 style={{ marginBottom:'6px', fontSize:'16px' }}>📄 Receipt Actions</h3>
            <p style={{ fontSize:'12px', color:'var(--text-dim)', marginBottom:'20px' }}>
              Reference: <span style={{ fontFamily: 'monospace' }}>{receiptTarget.txRef}</span>
            </p>
            
            <div style={{ display:'flex', flexDirection:'column', gap: '10px' }}>
              <button 
                onClick={() => handlePrintReceipt('a4')} 
                disabled={printingReceipt}
                className="primary-btn"
                style={{ width: '100%', padding: '12px', justifyContent: 'center', background: 'rgba(255,255,255,0.05)', borderColor: 'var(--glass-border)', color: '#fff' }}
              >
                🖨️ Local Print (A4 Portrait)
              </button>
              <button 
                onClick={() => handlePrintReceipt('thermal')} 
                disabled={printingReceipt}
                className="primary-btn"
                style={{ width: '100%', padding: '12px', justifyContent: 'center', background: 'rgba(255,255,255,0.05)', borderColor: 'var(--glass-border)', color: '#fff' }}
              >
                🧾 Local Print (80mm Thermal)
              </button>
              {(receiptTarget.isOnline || allowManualReceipts) ? (
                <button 
                  onClick={handleSendReceiptPdf} 
                  disabled={sendingReceipt || !botLive}
                  className="primary-btn"
                  style={{
                    width: '100%',
                    padding: '12px',
                    justifyContent: 'center',
                    background: botLive ? 'rgba(0,229,255,0.1)' : 'rgba(255,255,255,0.03)',
                    borderColor: botLive ? 'rgba(0,229,255,0.3)' : 'var(--glass-border)',
                    color: botLive ? '#00e5ff' : 'var(--text-dim)',
                    cursor: botLive ? 'pointer' : 'not-allowed',
                    opacity: botLive ? 1 : 0.6
                  }}
                  title={botLive ? 'Dispatch PDF receipt directly to parent WhatsApp' : 'WhatsApp bot is offline — connect Nexus Pulse first'}
                >
                  💬 {sendingReceipt ? 'Sending PDF...' : botLive ? 'Send Branded PDF to Parent (WhatsApp)' : 'WhatsApp Bot Offline'}
                </button>
              ) : (
                <div style={{ padding: '10px 14px', borderRadius: '8px', background: 'rgba(255,255,255,0.02)', border: '1px solid var(--glass-border)', fontSize: '11px', color: 'var(--text-dim)', lineHeight: 1.4 }}>
                  🔒 WhatsApp automation is reserved for online payments via Paystack. Use Local Print above for cash/transfer ledger slips.
                </div>
              )}
            </div>

            <div style={{ marginTop:'20px', display:'flex', justifyContent:'center' }}>
              <button className="small-btn" onClick={() => setReceiptTarget(null)}>Close</button>
            </div>
          </div>
        </div>
      )}


      {/* ══════════════════════════════════════════════════════════════════════
          MODAL: Approve Receipt
      ══════════════════════════════════════════════════════════════════════ */}
      {approveR && (
        <div id="modal-receipt-approve" style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.65)', backdropFilter:'blur(6px)', zIndex:1500, display:'flex', alignItems:'center', justifyContent:'center' }}>
          <div style={{ background:'var(--bg-panel)', border:'1px solid var(--glass-border)', borderRadius:'16px', padding:'28px 32px', width:'500px', maxWidth:'94vw' }}>
            <h3 style={{ marginBottom:'4px', fontSize:'16px' }}>✅ Approve Receipt</h3>
            <p id="receipt-approve-subtitle" style={{ fontSize:'12px', color:'var(--text-dim)', marginBottom:'16px' }}>
              {approveR.student_name} · {approveR.class_name} · via {approveR.submitted_via}
            </p>
            <div style={{ display:'flex', flexDirection:'column', gap:'12px' }}>
              <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'10px' }}>
                <div><label style={{ fontSize:'11px', color:'var(--text-dim)' }}>Amount (₦)</label><input type="number" id="receipt-approve-amount" placeholder="e.g. 25000" value={approveAmt} onChange={e => setApproveAmt(e.target.value)} className="modern-input" style={{ marginTop:'4px', width:'100%' }} /></div>
                <div><label style={{ fontSize:'11px', color:'var(--text-dim)' }}>Payment Method</label><select id="receipt-approve-method" value={approveMethod} onChange={e => setApproveMethod(e.target.value)} className="modern-input" style={{ marginTop:'4px', width:'100%' }}><option value="transfer">Bank Transfer</option><option value="pos">POS</option><option value="cash">Cash</option><option value="bank_teller">Bank Teller</option></select></div>
              </div>
              <div><label style={{ fontSize:'11px', color:'var(--text-dim)' }}>Reference Number</label><input id="receipt-approve-ref" placeholder="e.g. FT25ABC1234567" value={approveRef} onChange={e => setApproveRef(e.target.value)} className="modern-input" style={{ marginTop:'4px', width:'100%' }} /></div>
              <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'10px' }}>
                <div><label style={{ fontSize:'11px', color:'var(--text-dim)' }}>Term</label><select id="receipt-approve-term" value={approveTerm} onChange={e => setApproveTerm(e.target.value)} className="modern-input" style={{ marginTop:'4px', width:'100%' }}>{termsList.map(t => <option key={t} value={t}>{t}</option>)}</select></div>
                <div><label style={{ fontSize:'11px', color:'var(--text-dim)' }}>Session</label><input id="receipt-approve-session" placeholder="e.g. 2024/2025" value={approveSession} onChange={e => setApproveSession(e.target.value)} className="modern-input" style={{ marginTop:'4px', width:'100%' }} /></div>
              </div>
              <div><label style={{ fontSize:'11px', color:'var(--text-dim)' }}>Note (optional)</label><input id="receipt-approve-note" placeholder="e.g. Verified via receipt #12" value={approveNote} onChange={e => setApproveNote(e.target.value)} className="modern-input" style={{ marginTop:'4px', width:'100%' }} /></div>
              {approveR.pdf_raw_text && (
                <div id="receipt-pdf-helper">
                  <label style={{ fontSize:'11px', color:'var(--text-dim)' }}>📋 Extracted Receipt Text (click to copy)</label>
                  <textarea id="receipt-pdf-text" readOnly rows={5} value={approveR.pdf_raw_text} onClick={() => navigator.clipboard.writeText(approveR.pdf_raw_text||'')} className="modern-input" title="Click to copy" style={{ marginTop:'4px', fontSize:'11px', lineHeight:1.5, cursor:'pointer', fontFamily:'monospace', resize:'none', width:'100%' }} />
                </div>
              )}
            </div>
            <div style={{ display:'flex', gap:'10px', marginTop:'20px', justifyContent:'flex-end' }}>
              <button className="small-btn" onClick={() => setApproveR(null)}>Cancel</button>
              <button id="receipt-approve-btn" onClick={handleApproveSubmit} disabled={approvingR} className="primary-btn" style={{ background:'linear-gradient(135deg,rgba(0,229,255,0.13),rgba(0,188,212,0.13))', borderColor:'rgba(0,229,255,0.35)' }}>
                {approvingR ? 'Saving…' : '✅ Approve & Record'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════════
          MODAL: Reject Receipt
      ══════════════════════════════════════════════════════════════════════ */}
      {rejectR && (
        <div id="modal-receipt-reject" style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.65)', backdropFilter:'blur(6px)', zIndex:1500, display:'flex', alignItems:'center', justifyContent:'center' }}>
          <div style={{ background:'var(--bg-panel)', border:'1px solid var(--glass-border)', borderRadius:'16px', padding:'28px 32px', width:'440px', maxWidth:'94vw' }}>
            <h3 style={{ marginBottom:'16px', fontSize:'16px' }}>❌ Reject Receipt</h3>
            <div>
              <label style={{ fontSize:'11px', color:'var(--text-dim)' }}>Reason for rejection</label>
              <textarea id="receipt-reject-reason" rows={3} placeholder="e.g. Receipt is unclear, wrong amount..." value={rejectReason} onChange={e => setRejectReason(e.target.value)} className="modern-input" style={{ marginTop:'4px', resize:'none', width:'100%' }} />
            </div>
            <div style={{ display:'flex', gap:'10px', marginTop:'20px', justifyContent:'flex-end' }}>
              <button className="small-btn" onClick={() => setRejectR(null)}>Cancel</button>
              <button id="receipt-reject-btn" onClick={handleRejectSubmit} disabled={rejectingR} className="primary-btn" style={{ background:'linear-gradient(135deg,rgba(255,68,68,0.13),rgba(204,0,0,0.13))', borderColor:'rgba(255,68,68,0.35)' }}>
                {rejectingR ? 'Saving…' : '❌ Reject'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════════
          LIGHTBOX
      ══════════════════════════════════════════════════════════════════════ */}
      {lightbox && (
        <div id="receipt-lightbox" style={{ display:'flex', position:'fixed', inset:0, background:'rgba(0,0,0,0.85)', zIndex:2000, alignItems:'center', justifyContent:'center' }} onClick={() => setLightbox(null)}>
          <div style={{ maxWidth:'90vw', maxHeight:'90vh', position:'relative' }} onClick={e => e.stopPropagation()}>
            <button onClick={() => setLightbox(null)} style={{ position:'absolute', top:'-36px', right:0, background:'none', border:'none', color:'#fff', fontSize:'24px', cursor:'pointer' }}>✕</button>
            {lightbox.type === 'image'
              ? <img id="receipt-lightbox-img" src={lightbox.src} style={{ maxWidth:'85vw', maxHeight:'85vh', borderRadius:'8px' }} alt="Receipt" />
              : <pre id="receipt-lightbox-text" style={{ maxWidth:'85vw', maxHeight:'85vh', overflow:'auto', background:'#0a0e2e', border:'1px solid var(--glass-border)', borderRadius:'8px', padding:'16px', fontSize:'13px', lineHeight:1.6, color:'#e0e0e0', whiteSpace:'pre-wrap' }}>{lightbox.src}</pre>}
          </div>
        </div>
      )}
      {/* ══════════════════════════════════════════════════════════════════════
          MODAL: Reverse Transaction (Phase 7 Hardening)
      ══════════════════════════════════════════════════════════════════════ */}
      {reversalTarget && (
        <div id="modal-reversal" style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.65)', backdropFilter:'blur(6px)', zIndex:1500, display:'flex', alignItems:'center', justifyContent:'center' }}>
          <div style={{ background:'var(--bg-panel)', border:'1px solid rgba(255,82,82,0.3)', borderRadius:'16px', padding:'28px 32px', width:'440px', maxWidth:'94vw' }}>
            <h3 style={{ marginBottom:'4px', fontSize:'16px', color:'#FF5252' }}>⏪ Reverse Transaction</h3>
            <p style={{ fontSize:'12px', color:'var(--text-dim)', marginBottom:'16px' }}>
              This will post a <strong>negative entry</strong> equal to the original payment amount, reducing the student's total paid.
              {reversalTarget.ref && (
                <> Reference: <span style={{ fontFamily:'monospace', color:'var(--text)' }}>{reversalTarget.ref}</span></>
              )}
            </p>
            <div style={{ background:'rgba(255,82,82,0.06)', border:'1px solid rgba(255,82,82,0.18)', borderRadius:'8px', padding:'12px 14px', marginBottom:'16px', display:'flex', justifyContent:'space-between', alignItems:'center' }}>
              <span style={{ fontSize:'12px', color:'var(--text-dim)' }}>Amount being reversed</span>
              <span style={{ fontSize:'16px', fontWeight:700, fontFamily:'var(--font-mono)', color:'#FF5252' }}>₦{fmt(reversalTarget.amount)}</span>
            </div>
            <div>
              <label style={{ fontSize:'11px', color:'var(--text-dim)' }}>Reason for reversal *</label>
              <textarea
                id="reversal-reason-input"
                rows={3}
                placeholder="e.g. Duplicate payment, wrong student, bank error..."
                value={reversalReason}
                onChange={e => setReversalReason(e.target.value)}
                className="modern-input"
                style={{ marginTop:'4px', resize:'none', width:'100%', background:'rgba(255,255,255,0.06)', border:'1px solid var(--glass-border)', borderRadius:'6px', color:'#fff', padding:'8px 12px' }}
              />
            </div>
            <div style={{ display:'flex', gap:'10px', marginTop:'20px', justifyContent:'flex-end' }}>
              <button className="small-btn" onClick={() => { setReversalTarget(null); setReversalReason(''); }}>Cancel</button>
              <button
                id="btn-reversal-confirm"
                onClick={handleReversalSubmit}
                disabled={reversingTx || !reversalReason.trim()}
                className="primary-btn"
                style={{ background:'rgba(255,82,82,0.12)', borderColor:'rgba(255,82,82,0.35)', color:'#FF5252' }}
              >
                {reversingTx ? 'Reversing…' : '⏪ Confirm Reversal'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════════
          MODAL: Recovery Pulse Preview (Phase 7 Hardening)
      ══════════════════════════════════════════════════════════════════════ */}
      {pulsePreview && (
        <div id="modal-recovery-pulse" style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.65)', backdropFilter:'blur(6px)', zIndex:1500, display:'flex', alignItems:'center', justifyContent:'center' }}>
          <div style={{ background:'var(--bg-panel)', border:'1px solid rgba(0,229,255,0.25)', borderRadius:'16px', padding:'28px 32px', width:'500px', maxWidth:'94vw' }}>
            <h3 style={{ marginBottom:'4px', fontSize:'16px', color:'#00e5ff' }}>🤖 Recovery Pulse — Preview</h3>
            <p style={{ fontSize:'12px', color:'var(--text-dim)', marginBottom:'20px' }}>
              Review the impact before sending. This will dispatch WhatsApp fee reminders.
            </p>

            {/* Stats */}
            <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr 1fr', gap:'12px', marginBottom:'20px' }}>
              {[
                { label:'Unpaid Students', value: pulsePreview.unpaidStudentCount ?? '—', color:'#FF5252' },
                { label:'Unique Parents', value: pulsePreview.uniqueParentCount ?? '—', color:'#FFC107' },
                { label:'Total Outstanding', value: `₦${fmt(pulsePreview.totalOutstanding ?? 0)}`, color:'#00e5ff' },
              ].map(stat => (
                <div key={stat.label} style={{ background:'rgba(255,255,255,0.04)', border:'1px solid rgba(255,255,255,0.1)', borderRadius:'10px', padding:'12px', textAlign:'center' }}>
                  <div style={{ fontSize:'20px', fontWeight:700, color:stat.color, fontFamily:'var(--font-mono)' }}>{stat.value}</div>
                  <div style={{ fontSize:'11px', color:'var(--text-dim)', marginTop:'4px' }}>{stat.label}</div>
                </div>
              ))}
            </div>

            {/* Sample message preview */}
            {pulsePreview.sampleMessage && (
              <div style={{ marginBottom:'20px' }}>
                <label style={{ fontSize:'11px', color:'var(--text-dim)', display:'block', marginBottom:'6px' }}>📱 Sample WhatsApp Message (first parent)</label>
                <pre style={{ background:'rgba(0,0,0,0.3)', border:'1px solid rgba(255,255,255,0.08)', borderRadius:'8px', padding:'12px', fontSize:'11px', color:'#e0e0e0', whiteSpace:'pre-wrap', lineHeight:1.6, maxHeight:'140px', overflowY:'auto', fontFamily:'monospace', margin:0 }}>
                  {pulsePreview.sampleMessage}
                </pre>
              </div>
            )}

            {pulsePreview.uniqueParentCount === 0 && (
              <div style={{ background:'rgba(255,193,7,0.08)', border:'1px solid rgba(255,193,7,0.25)', borderRadius:'8px', padding:'12px', fontSize:'12px', color:'#FFC107', marginBottom:'16px' }}>
                ⚠️ No parents to notify — all students are fully paid or have no WhatsApp number on record.
              </div>
            )}

            <div style={{ display:'flex', gap:'10px', justifyContent:'flex-end' }}>
              <button className="small-btn" onClick={() => setPulsePreview(null)}>Cancel</button>
              <button
                id="btn-pulse-send"
                onClick={handleConfirmPulse}
                disabled={dispatchingPulse || pulsePreview.uniqueParentCount === 0}
                className="primary-btn"
                style={{ background:'rgba(0,229,255,0.1)', borderColor:'rgba(0,229,255,0.3)', color:'#00e5ff' }}
              >
                {dispatchingPulse ? 'Sending…' : `🤖 Send to ${pulsePreview.uniqueParentCount} Parent${pulsePreview.uniqueParentCount !== 1 ? 's' : ''}`}
              </button>
            </div>
          </div>
        </div>
      )}

      <SetupGuardModal
        isOpen={setupGuardOpen}
        onClose={() => setSetupGuardOpen(false)}
        step={setupGuardStep}
        message={setupGuardMessage}
      />
      <CSVReviewModal
        isOpen={csvReviewOpen}
        onClose={() => { setCsvReviewOpen(false); setPendingFeeCSV(null); }}
        result={csvReviewResult}
        onAccept={handleFeeCSVReviewAccept}
      />

    </div>
  );
}
