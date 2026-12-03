import React, { useState, useEffect, useCallback } from 'react';
import { Combobox } from '../components/Combobox';
import { useClassArms } from '../hooks/useClassArms';
import { useTermConfig } from '../hooks/useTermConfig';

interface ClassComplianceSummary {
  class_name: string;
  base_class: string;
  total_students: number;
  marked_count: number;
  unmarked_count: number;
  present_count: number;
  late_count: number;
  absent_count: number;
  attendance_rate: number;
  status: 'marked' | 'pending';
  assigned_form_teacher: string | null;
  recorded_by: string[];
  sources: string[];
}

interface SubjectComplianceSummary {
  class_name: string;
  subject_name: string;
  marked_count: number;
  present_count: number;
  late_count: number;
  absent_count: number;
  attendance_rate: number;
  recorded_by: string[];
  assigned_teachers: string[];
}

interface DashboardSnapshot {
  date: string;
  summary: {
    total_active_students: number;
    total_marked: number;
    unmarked_students: number;
    present_count: number;
    late_count: number;
    absent_count: number;
    attendance_rate: number;
    classes_marked: number;
    total_classes: number;
    subject_sessions_rendered: number;
    total_allocated_subject_classes: number;
  };
  classSummaries: ClassComplianceSummary[];
  subjectSummaries: SubjectComplianceSummary[];
  settings?: {
    enable_daily_attendance: boolean;
    enable_subject_attendance: boolean;
    teacher_attendance_scope: string;
  };
}

interface MonitoringRow {
  student_id: string;
  student_name: string;
  class_arm: string;
  status: 'Present' | 'Absent' | 'Late' | 'Excused' | null;
  recorded_by?: string | null;
  marked_by?: string | null;
  source?: string | null;
}

interface ClassMonitoringResult {
  ok: boolean;
  taken: boolean;
  class_name: string;
  subject_name?: string;
  date: string;
  assignedFormTeacher?: string | null;
  assignedTeachers?: string[];
  recordedBy: string[];
  sources?: string[];
  summary: {
    totalStudents: number;
    markedCount: number;
    unmarkedCount: number;
    present: number;
    late: number;
    absent: number;
  };
  rows: MonitoringRow[];
}

interface TruancyRow {
  student_id: string;
  student_name: string;
  class_name: string;
  flag_count: number;
  escalation_step: number;
  last_flagged?: string;
}

interface EscalationStep {
  step: number;
  notify: 'form_teacher' | 'principal' | 'parent';
  trigger_after: number;
  channel: 'in-app' | 'whatsapp';
}

const getStatusStyle = (status: string | null) => {
  if (status === 'Present') {
    return {
      color: '#4ADE80',
      bg: 'rgba(74, 222, 128, 0.14)',
      border: 'rgba(74, 222, 128, 0.35)',
    };
  }
  if (status === 'Late') {
    return {
      color: '#FBBF24',
      bg: 'rgba(251, 191, 36, 0.14)',
      border: 'rgba(251, 191, 36, 0.35)',
    };
  }
  if (status === 'Absent') {
    return {
      color: '#F87171',
      bg: 'rgba(248, 113, 113, 0.14)',
      border: 'rgba(248, 113, 113, 0.35)',
    };
  }
  if (status === 'Excused') {
    return {
      color: '#38BDF8',
      bg: 'rgba(56, 189, 248, 0.14)',
      border: 'rgba(56, 189, 248, 0.35)',
    };
  }
  return {
    color: 'var(--text-dim)',
    bg: 'rgba(148, 163, 184, 0.08)',
    border: 'var(--glass-border)',
  };
};

export function Attendance() {
  const { fullList } = useClassArms();
  const termConfig = useTermConfig();
  const todayStr = new Date().toISOString().split('T')[0];

  // Monitoring tabs: 'dashboard' | 'monitor' | 'radar' | 'reports' | 'settings'
  const [activeSubTab, setActiveSubTab] = useState<'dashboard' | 'monitor' | 'radar' | 'reports' | 'settings'>('dashboard');

  // Snapshot Dashboard State
  const [monitorDate, setMonitorDate] = useState(() => todayStr);
  const [dashboardData, setDashboardData] = useState<DashboardSnapshot | null>(null);
  const [loadingDashboard, setLoadingDashboard] = useState(false);
  const [dashboardSearch, setDashboardSearch] = useState('');
  const [dashboardStatusFilter, setDashboardStatusFilter] = useState<'all' | 'marked' | 'pending'>('all');

  // Register Monitor Inspector State (Date + Class + Optional Subject)
  const [availableClasses, setAvailableClasses] = useState<string[]>([]);
  const [subjectsByClass, setSubjectsByClass] = useState<Record<string, string[]>>({});
  const [monitorClass, setMonitorClass] = useState('');
  const [monitorSubject, setMonitorSubject] = useState('');
  const [loadingMonitor, setLoadingMonitor] = useState(false);
  const [monitorData, setMonitorData] = useState<ClassMonitoringResult | null>(null);
  const [monitorSearch, setMonitorSearch] = useState('');
  const [monitorPage, setMonitorPage] = useState(0);
  const pageLimit = 15;

  // Truancy Radar State
  const [truancyRows, setTruancyRows] = useState<TruancyRow[]>([]);
  const [loadingRadar, setLoadingRadar] = useState(false);

  // Settings State
  const [enableDaily, setEnableDaily] = useState(true);
  const [enableSubject, setEnableSubject] = useState(false);
  const [teacherScope, setTeacherScope] = useState<'form_class_only' | 'any_taught_class'>('form_class_only');
  const [savingSettings, setSavingSettings] = useState(false);
  const [escalationFlow, setEscalationFlow] = useState<EscalationStep[]>([]);

  // Edit Escalation State
  const [isEscalationModalOpen, setIsEscalationModalOpen] = useState(false);
  const [editingStepIdx, setEditingStepIdx] = useState<number | null>(null);
  const [stepNotify, setStepNotify] = useState<'form_teacher' | 'principal' | 'parent'>('form_teacher');
  const [stepTriggerAfter, setStepTriggerAfter] = useState(1);

  // Reports Query State
  const [reportClass, setReportClass] = useState('');
  const [reportStudents, setReportStudents] = useState<{ id: string; name: string }[]>([]);
  const [reportStudentId, setReportStudentId] = useState('');
  const [reportSession, setReportSession] = useState('');
  const [reportTerm, setReportTerm] = useState('');
  const [queryLoading, setQueryLoading] = useState(false);
  const [reportStats, setReportStats] = useState<{ present: number; absent: number; late: number; percentage: number } | null>(null);
  const [reportHistory, setReportHistory] = useState<{ date: string; status: string }[]>([]);

  useEffect(() => {
    if (termConfig.session && !reportSession) setReportSession(termConfig.session);
    if (termConfig.term && !reportTerm) setReportTerm(termConfig.term);
  }, [termConfig.session, termConfig.term, reportSession, reportTerm]);

  const loadSettingsAndFilters = useCallback(async () => {
    const api = (window as any).electronAPI;
    if (!api?.attendance) return;
    try {
      const [settingsRes, filtersRes] = await Promise.all([
        api.attendance.getSettings?.(),
        api.attendance.getMonitorFilters?.(),
      ]);

      if (settingsRes?.ok && settingsRes.settings) {
        setEnableDaily(settingsRes.settings.enable_daily_attendance === true || settingsRes.settings.enable_daily_attendance === 'true');
        setEnableSubject(settingsRes.settings.enable_subject_attendance === true || settingsRes.settings.enable_subject_attendance === 'true');
        if (settingsRes.settings.teacher_attendance_scope === 'any_taught_class' || settingsRes.settings.teacher_attendance_scope === 'form_class_only') {
          setTeacherScope(settingsRes.settings.teacher_attendance_scope);
        }
        setEscalationFlow(settingsRes.settings.truancy_escalation_flow || []);
      }

      if (filtersRes?.ok) {
        setAvailableClasses(Array.isArray(filtersRes.classes) ? filtersRes.classes : []);
        setSubjectsByClass(filtersRes.subjectsByClass || {});
      }
    } catch (err) {
      console.error('Failed loading attendance settings/filters:', err);
    }
  }, []);

  useEffect(() => {
    loadSettingsAndFilters();
  }, [loadSettingsAndFilters]);

  const loadDashboard = useCallback(async () => {
    const api = (window as any).electronAPI;
    if (!api?.attendance?.getMonitoringDashboard) return;
    setLoadingDashboard(true);
    try {
      const res = await api.attendance.getMonitoringDashboard({ date: monitorDate });
      if (res?.ok) {
        setDashboardData(res);
      }
    } catch (err) {
      console.error('Error loading monitoring dashboard:', err);
    } finally {
      setLoadingDashboard(false);
    }
  }, [monitorDate]);

  useEffect(() => {
    if (activeSubTab === 'dashboard') {
      loadDashboard();
    }
  }, [activeSubTab, loadDashboard]);

  const loadRegisterMonitor = useCallback(async () => {
    const api = (window as any).electronAPI;
    if (!monitorClass || !monitorDate || !api?.attendance) {
      setMonitorData(null);
      return;
    }
    setLoadingMonitor(true);
    try {
      const res = monitorSubject
        ? await api.attendance.getSubjectAttendanceMonitoring?.({
            class_name: monitorClass,
            subject_name: monitorSubject,
            date: monitorDate,
          })
        : await api.attendance.getClassDailyMonitoring?.({
            class_name: monitorClass,
            date: monitorDate,
          });
      if (res) {
        setMonitorData(res);
        setMonitorPage(0);
      }
    } catch (err) {
      console.error('Error loading attendance monitor:', err);
      setMonitorData(null);
    } finally {
      setLoadingMonitor(false);
    }
  }, [monitorClass, monitorSubject, monitorDate]);

  useEffect(() => {
    if (activeSubTab === 'monitor') {
      loadRegisterMonitor();
    }
  }, [activeSubTab, loadRegisterMonitor]);

  useEffect(() => {
    if (activeSubTab === 'radar') {
      fetchTruancyFlags();
    }
  }, [activeSubTab]);

  const fetchTruancyFlags = async () => {
    const api = (window as any).electronAPI;
    if (!api?.attendance?.getTruancyFlags) return;
    setLoadingRadar(true);
    try {
      const res = await api.attendance.getTruancyFlags();
      if (res?.ok) {
        setTruancyRows(res.rows || []);
      }
    } catch (err) {
      console.error('Error loading truancy radar:', err);
    } finally {
      setLoadingRadar(false);
    }
  };

  useEffect(() => {
    const updateQueryStudents = async () => {
      if (!window.electronAPI) return;
      try {
        const studRes = await window.electronAPI.getAllStudents({ class_name: reportClass, limit: 1000, minimal: true });
        const filtered = studRes?.data || [];
        setReportStudents(filtered.map((s: any) => ({ id: s.id, name: s.name })));
        setReportStudentId('');
      } catch (err) {
        console.error('Error loading students for report:', err);
      }
    };
    updateQueryStudents();
  }, [reportClass]);

  const handleInspectFromDashboard = (className: string, subjectName = '') => {
    setMonitorClass(className);
    setMonitorSubject(subjectName);
    setMonitorSearch('');
    setMonitorPage(0);
    setActiveSubTab('monitor');
  };

  const handleDismissTruancy = async (studentId: string) => {
    const api = (window as any).electronAPI;
    if (!api?.attendance?.dismissTruancyFlag) return;
    try {
      const res = await api.attendance.dismissTruancyFlag({ student_id: studentId });
      if (res.ok) {
        fetchTruancyFlags();
      }
    } catch (err) {
      console.error('Failed dismissing truancy flag:', err);
    }
  };

  const handleSaveSettings = async () => {
    const api = (window as any).electronAPI;
    if (!api?.attendance?.saveSettings) return;
    setSavingSettings(true);
    const Swal = (window as any).Swal;
    try {
      const res = await api.attendance.saveSettings({
        enable_daily_attendance: enableDaily,
        enable_subject_attendance: enableSubject,
        teacher_attendance_scope: teacherScope,
        truancy_escalation_flow: escalationFlow,
      });
      if (res.ok) {
        loadDashboard();
        if (Swal) {
          Swal.fire({ toast: true, position: 'top-end', icon: 'success', title: 'Attendance rules saved', showConfirmButton: false, timer: 2800, background: '#0d1235', color: '#fff' });
        }
      } else if (Swal) {
        Swal.fire({ toast: true, position: 'top-end', icon: 'error', title: 'Failed: ' + res.error, showConfirmButton: false, timer: 3500, background: '#0d1235', color: '#fff' });
      }
    } catch (_err) {
      if (Swal) {
        Swal.fire({ toast: true, position: 'top-end', icon: 'error', title: 'Error saving settings', showConfirmButton: false, timer: 3500, background: '#0d1235', color: '#fff' });
      }
    } finally {
      setSavingSettings(false);
    }
  };

  const handleOpenEscalationModal = (idx: number | null) => {
    setEditingStepIdx(idx);
    if (idx !== null) {
      const step = escalationFlow[idx];
      setStepNotify(step.notify);
      setStepTriggerAfter(step.trigger_after);
    } else {
      setStepNotify('form_teacher');
      setStepTriggerAfter(1);
    }
    setIsEscalationModalOpen(true);
  };

  const handleSaveEscalationStep = () => {
    setEscalationFlow(prev => {
      const copy = [...prev];
      const channel = stepNotify === 'parent' ? 'whatsapp' : 'in-app';
      if (editingStepIdx !== null) {
        copy[editingStepIdx] = {
          step: copy[editingStepIdx].step,
          notify: stepNotify,
          trigger_after: stepTriggerAfter,
          channel,
        };
      } else {
        copy.push({
          step: copy.length + 1,
          notify: stepNotify,
          trigger_after: stepTriggerAfter,
          channel,
        });
      }
      return copy;
    });
    setIsEscalationModalOpen(false);
  };

  const handleRemoveEscalationStep = (idx: number) => {
    setEscalationFlow(prev => prev.filter((_, i) => i !== idx).map((step, i) => ({ ...step, step: i + 1 })));
  };

  const handleQueryReport = async () => {
    if (!reportStudentId || !window.electronAPI?.getStudentAttendanceReport) return;
    setQueryLoading(true);
    try {
      const res = await window.electronAPI.getStudentAttendanceReport({
        student_id: reportStudentId,
      });
      if (res?.ok) {
        const filtered = (res.data || []).filter((r: any) => {
          const sessMatch = !reportSession || String(r.academic_session || '').trim().toLowerCase() === reportSession.trim().toLowerCase();
          const termMatch = !reportTerm || String(r.term || '').trim().toLowerCase() === reportTerm.trim().toLowerCase();
          return sessMatch && termMatch;
        });

        const present = filtered.filter((r: any) => String(r.status || '').toLowerCase() === 'present').length;
        const absent = filtered.filter((r: any) => String(r.status || '').toLowerCase() === 'absent').length;
        const late = filtered.filter((r: any) => String(r.status || '').toLowerCase() === 'late').length;
        const total = filtered.length;
        const percentage = total > 0 ? Math.round(((present + late) / total) * 100) : 0;

        setReportStats({ present, absent, late, percentage });
        setReportHistory(
          filtered
            .sort((a: any, b: any) => (b.date > a.date ? 1 : -1))
            .map((r: any) => ({ date: r.date, status: r.status }))
        );
      }
    } catch (err) {
      console.error('Error fetching student report:', err);
    } finally {
      setQueryLoading(false);
    }
  };

  const classOptions = Array.from(new Set([...availableClasses, ...fullList])).filter(Boolean).sort();
  const classSubjects = monitorClass ? (subjectsByClass[monitorClass] || []) : [];

  const filteredDashboardClasses = (dashboardData?.classSummaries || []).filter((c) => {
    if (dashboardStatusFilter !== 'all' && c.status !== dashboardStatusFilter) return false;
    if (!dashboardSearch.trim()) return true;
    const q = dashboardSearch.toLowerCase();
    return (
      c.class_name.toLowerCase().includes(q) ||
      (c.assigned_form_teacher || '').toLowerCase().includes(q) ||
      c.recorded_by.some((r) => r.toLowerCase().includes(q))
    );
  });

  const monitorRows = (monitorData?.rows || []).filter((r) =>
    (r.student_name || '').toLowerCase().includes(monitorSearch.toLowerCase()) ||
    (r.student_id || '').toLowerCase().includes(monitorSearch.toLowerCase())
  );
  const totalMonitorPages = Math.max(1, Math.ceil(monitorRows.length / pageLimit));
  const paginatedMonitorRows = monitorRows.slice(monitorPage * pageLimit, (monitorPage + 1) * pageLimit);

  return (
    <>
      <div className="fade-in-up" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--grid-gap)' }}>
        {/* Header Bar */}
        <div className="view-header">
          <div>
            <h2 className="view-title">📅 Attendance Compliance &amp; Monitoring</h2>
            <p className="view-sub">
              Read-only staff attendance tracking across LAN, Mobile App, and Web Portal · Truancy Radar &amp; Policy Rules.
            </p>
          </div>
          <div className="view-header-actions" style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <span style={{
              fontSize: '10px',
              fontWeight: 700,
              textTransform: 'uppercase',
              letterSpacing: '0.08em',
              padding: '5px 10px',
              borderRadius: '9999px',
              background: 'rgba(0, 229, 255, 0.1)',
              border: '1px solid rgba(0, 229, 255, 0.25)',
              color: 'var(--accent)',
            }}>
              {teacherScope === 'any_taught_class' ? 'Policy: Any Taught Class' : 'Policy: Form Teacher Only'}
            </span>
            {(activeSubTab === 'dashboard' || activeSubTab === 'monitor') && (
              <button
                onClick={() => {
                  loadSettingsAndFilters();
                  if (activeSubTab === 'dashboard') loadDashboard();
                  else loadRegisterMonitor();
                }}
                className="secondary-btn"
                style={{ padding: '8px 14px', fontSize: '12px', fontWeight: 600 }}
              >
                🔄 Refresh
              </button>
            )}
          </div>
        </div>

        {/* Tab Navigation */}
        <div style={{ display: 'flex', gap: '4px', padding: '0 20px', borderBottom: '1px solid var(--glass-border)', flexShrink: 0, flexWrap: 'wrap' }}>
          <button
            onClick={() => setActiveSubTab('dashboard')}
            className={`fees-tab-btn${activeSubTab === 'dashboard' ? ' active' : ''}`}
          >
            📊 Overview Dashboard
          </button>
          <button
            onClick={() => setActiveSubTab('monitor')}
            className={`fees-tab-btn${activeSubTab === 'monitor' ? ' active' : ''}`}
          >
            🔎 Register Monitor
          </button>
          <button
            onClick={() => setActiveSubTab('radar')}
            className={`fees-tab-btn${activeSubTab === 'radar' ? ' active' : ''}`}
          >
            🚨 Truancy Radar
          </button>
          <button
            onClick={() => setActiveSubTab('reports')}
            className={`fees-tab-btn${activeSubTab === 'reports' ? ' active' : ''}`}
          >
            📑 Student Reports
          </button>
          <button
            onClick={() => setActiveSubTab('settings')}
            className={`fees-tab-btn${activeSubTab === 'settings' ? ' active' : ''}`}
          >
            ⚙️ Rules Setup
          </button>
        </div>

        {/* ════════════════════════════════════════════════════════════════════ */}
        {/* VIEW 1: OVERVIEW DASHBOARD                                         */}
        {/* ════════════════════════════════════════════════════════════════════ */}
        {activeSubTab === 'dashboard' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--grid-gap)' }}>
            {/* Date Control + Staff Notice */}
            <div style={{
              background: 'var(--glass)',
              border: '1px solid var(--glass-border)',
              borderRadius: 'var(--radius-lg)',
              padding: '18px 24px',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '16px',
            }}>
              <div>
                <h3 style={{ fontSize: '14px', fontWeight: 700, color: 'var(--text-main)', margin: 0 }}>
                  Daily &amp; Subject Attendance Snapshot
                </h3>
                <p style={{ fontSize: '12px', color: 'var(--text-dim)', margin: '4px 0 0 0' }}>
                  Staff record attendance via LAN Staff Portal, Mobile App, or Web Portal (default status: Absent). Click any row to inspect details.
                </p>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <label style={{ fontSize: '11px', color: 'var(--text-dim)', fontWeight: 700, textTransform: 'uppercase' }}>
                  Monitor Date
                </label>
                <input
                  type="date"
                  max={todayStr}
                  value={monitorDate}
                  onChange={(e) => setMonitorDate(e.target.value || todayStr)}
                  className="modern-input"
                  style={{ fontFamily: 'var(--font-mono)', width: '170px', cursor: 'pointer' }}
                />
              </div>
            </div>

            {/* Summary KPI Cards */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '14px' }}>
              <div className="stat-card">
                <span className="stat-label">Form Classes Marked</span>
                <span className="stat-value" style={{ color: 'var(--accent)' }}>
                  {loadingDashboard ? '—' : `${dashboardData?.summary.classes_marked ?? 0} / ${dashboardData?.summary.total_classes ?? 0}`}
                </span>
                <span style={{ fontSize: '11px', color: 'var(--text-dim)' }}>
                  {(dashboardData?.summary.total_classes ?? 0) - (dashboardData?.summary.classes_marked ?? 0)} pending submission
                </span>
              </div>

              <div className="stat-card">
                <span className="stat-label">Attendance Rate</span>
                <span className="stat-value" style={{ color: '#4ADE80' }}>
                  {loadingDashboard ? '—' : `${dashboardData?.summary.attendance_rate ?? 0}%`}
                </span>
                <span style={{ fontSize: '11px', color: 'var(--text-dim)' }}>
                  {dashboardData?.summary.total_marked ?? 0} / {dashboardData?.summary.total_active_students ?? 0} students marked
                </span>
              </div>

              <div className="stat-card">
                <span className="stat-label">Present / Late</span>
                <span className="stat-value" style={{ color: '#4ADE80' }}>
                  {loadingDashboard ? '—' : `${dashboardData?.summary.present_count ?? 0}`}
                  <span style={{ fontSize: '14px', color: '#FBBF24', marginLeft: '8px' }}>
                    +{dashboardData?.summary.late_count ?? 0} late
                  </span>
                </span>
                <span style={{ fontSize: '11px', color: 'var(--text-dim)' }}>Attended on {monitorDate}</span>
              </div>

              <div className="stat-card">
                <span className="stat-label">Absent</span>
                <span className="stat-value" style={{ color: '#F87171' }}>
                  {loadingDashboard ? '—' : dashboardData?.summary.absent_count ?? 0}
                </span>
                <span style={{ fontSize: '11px', color: 'var(--text-dim)' }}>
                  {dashboardData?.summary.unmarked_students ?? 0} unmarked students
                </span>
              </div>

              <div className="stat-card">
                <span className="stat-label">Subject Sessions</span>
                <span className="stat-value" style={{ color: '#818CF8' }}>
                  {loadingDashboard ? '—' : dashboardData?.summary.subject_sessions_rendered ?? 0}
                </span>
                <span style={{ fontSize: '11px', color: 'var(--text-dim)' }}>
                  {dashboardData?.summary.total_allocated_subject_classes ?? 0} allocated class-subjects
                </span>
              </div>
            </div>

            {/* Class Compliance Filter + Table */}
            <div style={{
              background: 'var(--glass)',
              border: '1px solid var(--glass-border)',
              borderRadius: 'var(--radius-lg)',
              padding: '20px 24px',
              display: 'flex',
              flexDirection: 'column',
              gap: '16px',
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
                <div>
                  <h4 style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-main)', textTransform: 'uppercase', letterSpacing: '0.08em', margin: 0 }}>
                    Class Form-Teacher Compliance ({monitorDate})
                  </h4>
                  <p style={{ fontSize: '11px', color: 'var(--text-dim)', margin: '2px 0 0 0' }}>
                    Shows which classes have submitted daily roll calls and who recorded them.
                  </p>
                </div>

                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                  {(['all', 'marked', 'pending'] as const).map((f) => (
                    <button
                      key={f}
                      onClick={() => setDashboardStatusFilter(f)}
                      className="small-btn"
                      style={{
                        background: dashboardStatusFilter === f ? 'rgba(0, 229, 255, 0.16)' : 'transparent',
                        borderColor: dashboardStatusFilter === f ? 'var(--accent)' : 'var(--glass-border)',
                        color: dashboardStatusFilter === f ? 'var(--accent)' : 'var(--text-dim)',
                        textTransform: 'capitalize',
                      }}
                    >
                      {f === 'all' ? 'All Classes' : f === 'marked' ? '✅ Taken' : '⏳ Pending'}
                    </button>
                  ))}
                  <input
                    type="text"
                    value={dashboardSearch}
                    onChange={(e) => setDashboardSearch(e.target.value)}
                    placeholder="Filter class or teacher..."
                    className="modern-input"
                    style={{ width: '210px', fontSize: '12px', padding: '7px 12px' }}
                  />
                </div>
              </div>

              <div className="table-container">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th style={{ padding: '10px 16px', textAlign: 'left' }}>Class</th>
                      <th style={{ padding: '10px 16px', textAlign: 'left' }}>Assigned Form Teacher</th>
                      <th style={{ padding: '10px 16px', textAlign: 'left' }}>Submission Status</th>
                      <th style={{ padding: '10px 16px', textAlign: 'center' }}>Present</th>
                      <th style={{ padding: '10px 16px', textAlign: 'center' }}>Late</th>
                      <th style={{ padding: '10px 16px', textAlign: 'center' }}>Absent</th>
                      <th style={{ padding: '10px 16px', textAlign: 'center' }}>Rate</th>
                      <th style={{ padding: '10px 16px', textAlign: 'right' }}>Inspect</th>
                    </tr>
                  </thead>
                  <tbody>
                    {loadingDashboard ? (
                      <tr>
                        <td colSpan={8} style={{ padding: '36px', textAlign: 'center', color: 'var(--text-dim)' }}>
                          Loading school attendance compliance...
                        </td>
                      </tr>
                    ) : filteredDashboardClasses.length === 0 ? (
                      <tr>
                        <td colSpan={8} style={{ padding: '36px', textAlign: 'center', color: 'var(--text-dim)' }}>
                          No matching active classes found.
                        </td>
                      </tr>
                    ) : (
                      filteredDashboardClasses.map((cls) => (
                        <tr key={cls.class_name}>
                          <td style={{ padding: '12px 16px', fontWeight: 700, color: 'var(--text-main)' }}>
                            {cls.class_name}
                            <div style={{ fontSize: '10px', color: 'var(--text-dim)', fontWeight: 400 }}>
                              {cls.total_students} student{cls.total_students === 1 ? '' : 's'}
                            </div>
                          </td>
                          <td style={{ padding: '12px 16px', color: cls.assigned_form_teacher ? 'var(--text-main)' : 'var(--text-dim)', fontSize: '12px' }}>
                            {cls.assigned_form_teacher || 'Unassigned'}
                          </td>
                          <td style={{ padding: '12px 16px' }}>
                            {cls.status === 'marked' ? (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                                <span style={{
                                  display: 'inline-block',
                                  width: 'fit-content',
                                  padding: '3px 9px',
                                  borderRadius: '9999px',
                                  fontSize: '10px',
                                  fontWeight: 700,
                                  background: 'rgba(74, 222, 128, 0.14)',
                                  border: '1px solid rgba(74, 222, 128, 0.35)',
                                  color: '#4ADE80',
                                }}>
                                  ✅ Taken ({cls.marked_count}/{cls.total_students})
                                </span>
                                {cls.recorded_by.length > 0 && (
                                  <span style={{ fontSize: '11px', color: 'var(--text-dim)' }}>
                                    By: {cls.recorded_by.join(', ')}
                                  </span>
                                )}
                              </div>
                            ) : (
                              <span style={{
                                display: 'inline-block',
                                padding: '3px 9px',
                                borderRadius: '9999px',
                                fontSize: '10px',
                                fontWeight: 700,
                                background: 'rgba(251, 191, 36, 0.12)',
                                border: '1px solid rgba(251, 191, 36, 0.3)',
                                color: '#FBBF24',
                              }}>
                                ⏳ No attendance taken yet
                              </span>
                            )}
                          </td>
                          <td style={{ padding: '12px 16px', textAlign: 'center', fontWeight: 700, color: '#4ADE80' }}>{cls.present_count}</td>
                          <td style={{ padding: '12px 16px', textAlign: 'center', fontWeight: 700, color: '#FBBF24' }}>{cls.late_count}</td>
                          <td style={{ padding: '12px 16px', textAlign: 'center', fontWeight: 700, color: '#F87171' }}>{cls.absent_count}</td>
                          <td style={{ padding: '12px 16px', textAlign: 'center', fontFamily: 'var(--font-mono)', fontWeight: 700 }}>
                            {cls.status === 'marked' ? `${cls.attendance_rate}%` : '—'}
                          </td>
                          <td style={{ padding: '12px 16px', textAlign: 'right' }}>
                            <button
                              onClick={() => handleInspectFromDashboard(cls.class_name, '')}
                              className="small-btn"
                              style={{ borderColor: 'rgba(0, 229, 255, 0.35)', color: 'var(--accent)' }}
                            >
                              Inspect →
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Subject Attendance Snapshot */}
            <div style={{
              background: 'var(--glass)',
              border: '1px solid var(--glass-border)',
              borderRadius: 'var(--radius-lg)',
              padding: '20px 24px',
              display: 'flex',
              flexDirection: 'column',
              gap: '14px',
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                <div>
                  <h4 style={{ fontSize: '13px', fontWeight: 700, color: '#818CF8', textTransform: 'uppercase', letterSpacing: '0.08em', margin: 0 }}>
                    📚 Subject Attendance Rendered ({monitorDate})
                  </h4>
                  <p style={{ fontSize: '11px', color: 'var(--text-dim)', margin: '2px 0 0 0' }}>
                    Subject-level roll calls submitted by subject teachers on this date.
                  </p>
                </div>
                <span style={{ fontSize: '11px', color: 'var(--text-dim)', fontFamily: 'var(--font-mono)' }}>
                  {dashboardData?.subjectSummaries?.length ?? 0} rendered
                </span>
              </div>

              {(dashboardData?.subjectSummaries?.length ?? 0) === 0 ? (
                <div style={{
                  padding: '26px',
                  borderRadius: 'var(--radius-md)',
                  border: '1px dashed var(--glass-border)',
                  textAlign: 'center',
                  color: 'var(--text-dim)',
                  fontSize: '12px',
                }}>
                  None rendered for {monitorDate}. Select a Date, Class, and Subject in <strong>Register Monitor</strong> to verify specific subjects.
                </div>
              ) : (
                <div className="table-container">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th style={{ padding: '10px 16px', textAlign: 'left' }}>Class</th>
                        <th style={{ padding: '10px 16px', textAlign: 'left' }}>Subject</th>
                        <th style={{ padding: '10px 16px', textAlign: 'left' }}>Recorded By</th>
                        <th style={{ padding: '10px 16px', textAlign: 'center' }}>Marked</th>
                        <th style={{ padding: '10px 16px', textAlign: 'center' }}>Present / Late / Absent</th>
                        <th style={{ padding: '10px 16px', textAlign: 'right' }}>Inspect</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(dashboardData?.subjectSummaries || []).map((sub) => (
                        <tr key={`${sub.class_name}::${sub.subject_name}`}>
                          <td style={{ padding: '10px 16px', fontWeight: 700 }}>{sub.class_name}</td>
                          <td style={{ padding: '10px 16px', color: '#C7D2FE', fontWeight: 600 }}>{sub.subject_name}</td>
                          <td style={{ padding: '10px 16px', fontSize: '12px', color: 'var(--text-dim)' }}>
                            {sub.recorded_by.length > 0 ? sub.recorded_by.join(', ') : (sub.assigned_teachers.join(', ') || 'Teacher')}
                          </td>
                          <td style={{ padding: '10px 16px', textAlign: 'center', fontFamily: 'var(--font-mono)' }}>{sub.marked_count}</td>
                          <td style={{ padding: '10px 16px', textAlign: 'center', fontSize: '12px' }}>
                            <span style={{ color: '#4ADE80', fontWeight: 700 }}>{sub.present_count}P</span>{' · '}
                            <span style={{ color: '#FBBF24', fontWeight: 700 }}>{sub.late_count}L</span>{' · '}
                            <span style={{ color: '#F87171', fontWeight: 700 }}>{sub.absent_count}A</span>
                          </td>
                          <td style={{ padding: '10px 16px', textAlign: 'right' }}>
                            <button
                              onClick={() => handleInspectFromDashboard(sub.class_name, sub.subject_name)}
                              className="small-btn"
                              style={{ borderColor: 'rgba(129, 140, 248, 0.4)', color: '#C7D2FE' }}
                            >
                              Inspect →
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

        {/* ════════════════════════════════════════════════════════════════════ */}
        {/* VIEW 2: REGISTER MONITOR (DATE + CLASS + OPTIONAL SUBJECT)         */}
        {/* ════════════════════════════════════════════════════════════════════ */}
        {activeSubTab === 'monitor' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--grid-gap)' }}>
            {/* Filter Controls Card */}
            <div style={{ background: 'var(--glass)', border: '1px solid var(--glass-border)', borderRadius: 'var(--radius-lg)', padding: '24px', display: 'flex', flexDirection: 'column', gap: '18px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--glass-border)', paddingBottom: '12px', flexWrap: 'wrap', gap: '10px' }}>
                <div>
                  <h3 style={{ fontSize: 'var(--text-h3)', fontWeight: 600, color: 'var(--text-main)', margin: 0 }}>
                    🔎 Staff Attendance Inspector
                  </h3>
                  <p style={{ fontSize: 'var(--text-body)', color: 'var(--text-dim)', margin: '4px 0 0 0' }}>
                    Select Date &amp; Class for Form Teacher daily attendance, and optionally choose a Subject to view subject attendance.
                  </p>
                </div>
                <span style={{
                  fontSize: '10px',
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  letterSpacing: '0.08em',
                  padding: '4px 10px',
                  borderRadius: '6px',
                  background: 'rgba(148, 163, 184, 0.12)',
                  border: '1px solid var(--glass-border)',
                  color: 'var(--text-dim)',
                }}>
                  👁 Read-Only Monitor
                </span>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '16px' }}>
                <div className="form-group">
                  <label style={{ fontSize: '11px', color: 'var(--text-dim)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: '2px' }}>
                    Roll Date
                  </label>
                  <input
                    type="date"
                    max={todayStr}
                    value={monitorDate}
                    onChange={(e) => setMonitorDate(e.target.value || todayStr)}
                    className="modern-input"
                    style={{ fontFamily: 'var(--font-mono)', cursor: 'pointer' }}
                  />
                </div>

                <div className="form-group">
                  <label style={{ fontSize: '11px', color: 'var(--text-dim)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: '2px' }}>
                    Class Room
                  </label>
                  <Combobox
                    options={classOptions}
                    value={monitorClass}
                    onChange={(val) => {
                      setMonitorClass(val);
                      setMonitorSubject('');
                      setMonitorSearch('');
                    }}
                    placeholder="Select Class..."
                  />
                </div>

                <div className="form-group">
                  <label style={{ fontSize: '11px', color: 'var(--text-dim)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: '2px' }}>
                    Subject (Optional)
                  </label>
                  <select
                    value={monitorSubject}
                    onChange={(e) => {
                      setMonitorSubject(e.target.value);
                      setMonitorSearch('');
                    }}
                    disabled={!monitorClass}
                    className="modern-input"
                  >
                    <option value="">All — Form Teacher Daily Attendance</option>
                    {classSubjects.map((subj) => (
                      <option key={subj} value={subj}>
                        {subj}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>

            {!monitorClass ? (
              <div style={{
                border: '1px dashed var(--glass-border)',
                background: 'rgba(255,255,255,0.02)',
                padding: '64px var(--card-pad)',
                textAlign: 'center',
                borderRadius: 'var(--radius-lg)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: '12px',
              }}>
                <span style={{ fontSize: '32px' }}>🔎</span>
                <h3 style={{ fontSize: 'var(--text-h3)', fontWeight: 700, color: 'var(--text-main)', margin: 0 }}>
                  Select Date &amp; Class
                </h3>
                <p style={{ fontSize: 'var(--text-body)', color: 'var(--text-dim)', maxWidth: '380px', margin: 0 }}>
                  Choose a class above to inspect the Form Teacher&apos;s daily roll call or filter further by Subject.
                </p>
              </div>
            ) : loadingMonitor ? (
              <div style={{ padding: '48px', textAlign: 'center', color: 'var(--text-dim)' }}>
                Loading attendance records for {monitorClass}...
              </div>
            ) : !monitorData?.taken ? (
              <div style={{
                background: monitorSubject ? 'rgba(129, 140, 248, 0.08)' : 'rgba(251, 191, 36, 0.08)',
                border: `1px solid ${monitorSubject ? 'rgba(129, 140, 248, 0.3)' : 'rgba(251, 191, 36, 0.3)'}`,
                borderRadius: 'var(--radius-lg)',
                padding: '44px 28px',
                textAlign: 'center',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: '10px',
              }}>
                <span style={{ fontSize: '34px' }}>{monitorSubject ? '📭' : '⏳'}</span>
                <h3 style={{
                  fontSize: '18px',
                  fontWeight: 800,
                  color: monitorSubject ? '#C7D2FE' : '#FBBF24',
                  margin: 0,
                }}>
                  {monitorSubject ? 'None rendered' : 'No attendance taken yet'}
                </h3>
                <p style={{ fontSize: '13px', color: 'var(--text-main)', maxWidth: '480px', margin: 0, lineHeight: '1.6' }}>
                  {monitorSubject
                    ? `No subject attendance has been rendered for ${monitorSubject} in ${monitorClass} on ${monitorDate}.`
                    : `No form-teacher daily attendance has been taken for ${monitorClass} on ${monitorDate}.`}
                </p>
                <div style={{ fontSize: '12px', color: 'var(--text-dim)', marginTop: '4px' }}>
                  {monitorSubject ? (
                    <>
                      Assigned Subject Teacher(s):{' '}
                      <strong style={{ color: 'var(--text-main)' }}>
                        {monitorData?.assignedTeachers && monitorData.assignedTeachers.length > 0
                          ? monitorData.assignedTeachers.join(', ')
                          : 'Unassigned'}
                      </strong>
                    </>
                  ) : (
                    <>
                      Assigned Form Teacher:{' '}
                      <strong style={{ color: 'var(--text-main)' }}>
                        {monitorData?.assignedFormTeacher || 'Unassigned'}
                      </strong>{' '}
                      · {monitorData?.summary?.totalStudents ?? 0} active students
                    </>
                  )}
                </div>
              </div>
            ) : (
              <>
                {/* Taken Attendance Attribution & Summary Card */}
                <div style={{
                  background: 'rgba(74, 222, 128, 0.06)',
                  border: '1px solid rgba(74, 222, 128, 0.28)',
                  borderRadius: 'var(--radius-lg)',
                  padding: '18px 24px',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: '16px',
                }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '14px', fontWeight: 800, color: '#4ADE80' }}>
                        ✅ {monitorSubject ? `Subject Attendance Rendered — ${monitorSubject}` : `Form Teacher Attendance Taken — ${monitorClass}`}
                      </span>
                      <span style={{ fontSize: '11px', color: 'var(--text-dim)', fontFamily: 'var(--font-mono)' }}>
                        ({monitorDate})
                      </span>
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--text-dim)', marginTop: '6px' }}>
                      Recorded by:{' '}
                      <strong style={{ color: 'var(--text-main)' }}>
                        {monitorData.recordedBy.length > 0 ? monitorData.recordedBy.join(', ') : 'Staff'}
                      </strong>
                      {!monitorSubject && monitorData.assignedFormTeacher && (
                        <> · Form Teacher: <strong style={{ color: 'var(--text-main)' }}>{monitorData.assignedFormTeacher}</strong></>
                      )}
                      {monitorSubject && monitorData.assignedTeachers && monitorData.assignedTeachers.length > 0 && (
                        <> · Assigned Subject Teacher(s): <strong style={{ color: 'var(--text-main)' }}>{monitorData.assignedTeachers.join(', ')}</strong></>
                      )}
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', fontSize: '12px', fontFamily: 'var(--font-mono)' }}>
                    <span style={{ padding: '6px 12px', borderRadius: '8px', background: 'rgba(74,222,128,0.14)', color: '#4ADE80', fontWeight: 700 }}>
                      Present: {monitorData.summary.present}
                    </span>
                    <span style={{ padding: '6px 12px', borderRadius: '8px', background: 'rgba(251,191,36,0.14)', color: '#FBBF24', fontWeight: 700 }}>
                      Late: {monitorData.summary.late}
                    </span>
                    <span style={{ padding: '6px 12px', borderRadius: '8px', background: 'rgba(248,113,113,0.14)', color: '#F87171', fontWeight: 700 }}>
                      Absent: {monitorData.summary.absent}
                    </span>
                    {monitorData.summary.unmarkedCount > 0 && (
                      <span style={{ padding: '6px 12px', borderRadius: '8px', background: 'rgba(148,163,184,0.12)', color: 'var(--text-dim)', fontWeight: 700 }}>
                        Unmarked: {monitorData.summary.unmarkedCount}
                      </span>
                    )}
                  </div>
                </div>

                {/* Filter search bar */}
                <div style={{ width: '100%', display: 'flex', position: 'relative', alignItems: 'center' }}>
                  <span style={{ position: 'absolute', left: '16px', color: 'var(--text-dim)', fontSize: '14px', pointerEvents: 'none' }}>🔍</span>
                  <input
                    type="text"
                    value={monitorSearch}
                    onChange={(e) => {
                      setMonitorSearch(e.target.value);
                      setMonitorPage(0);
                    }}
                    placeholder="Filter rendered register by student name or ID..."
                    className="modern-input"
                    style={{ width: '100%', padding: '12px 16px 12px 42px', fontSize: '13px', borderRadius: 'var(--radius-md)' }}
                  />
                </div>

                {/* Read-Only Register Table */}
                <div className="table-container">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th style={{ padding: '12px 24px', textAlign: 'left' }}>Student</th>
                        <th style={{ padding: '12px 24px', textAlign: 'left' }}>Arm</th>
                        <th style={{ padding: '12px 24px', textAlign: 'left' }}>Recorded By</th>
                        <th style={{ padding: '12px 24px', textAlign: 'center', width: '180px' }}>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {paginatedMonitorRows.length === 0 ? (
                        <tr>
                          <td colSpan={4} style={{ padding: '36px', textAlign: 'center', color: 'var(--text-dim)' }}>
                            No matching students in this register.
                          </td>
                        </tr>
                      ) : (
                        paginatedMonitorRows.map((row) => {
                          const badge = getStatusStyle(row.status);
                          const recorder = row.recorded_by || row.marked_by || '—';
                          return (
                            <tr key={row.student_id}>
                              <td style={{ padding: '12px 24px' }}>
                                <div style={{ fontWeight: 700, color: 'var(--text-main)', fontSize: '13px' }}>{row.student_name}</div>
                                <div style={{ fontSize: '10px', color: 'var(--text-dim)', fontFamily: 'var(--font-mono)', marginTop: '2px' }}>{row.student_id}</div>
                              </td>
                              <td style={{ padding: '12px 24px', fontSize: '12px', color: 'var(--text-dim)' }}>
                                {row.class_arm || 'Main'}
                              </td>
                              <td style={{ padding: '12px 24px', fontSize: '12px', color: 'var(--text-dim)' }}>
                                {row.status ? recorder : '—'}
                              </td>
                              <td style={{ padding: '12px 24px', textAlign: 'center' }}>
                                <span style={{
                                  display: 'inline-block',
                                  minWidth: '90px',
                                  padding: '5px 12px',
                                  borderRadius: '9999px',
                                  fontSize: '11px',
                                  fontWeight: 700,
                                  color: badge.color,
                                  background: badge.bg,
                                  border: `1px solid ${badge.border}`,
                                }}>
                                  {row.status || 'Unmarked'}
                                </span>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>

                {totalMonitorPages > 1 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '12px', color: 'var(--text-dim)' }}>
                    <span>
                      Page {monitorPage + 1} of {totalMonitorPages} ({monitorRows.length} students)
                    </span>
                    <div style={{ display: 'flex', gap: '8px' }}>
                      <button
                        onClick={() => setMonitorPage((p) => Math.max(0, p - 1))}
                        disabled={monitorPage === 0}
                        className="small-btn"
                      >
                        ← Prev
                      </button>
                      <button
                        onClick={() => setMonitorPage((p) => Math.min(totalMonitorPages - 1, p + 1))}
                        disabled={monitorPage >= totalMonitorPages - 1}
                        className="small-btn"
                      >
                        Next →
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* ════════════════════════════════════════════════════════════════════ */}
        {/* VIEW 3: TRUANCY RADAR                                              */}
        {/* ════════════════════════════════════════════════════════════════════ */}
        {activeSubTab === 'radar' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--grid-gap)' }}>
            <div style={{ background: 'var(--glass)', border: '1px solid var(--glass-border)', borderRadius: 'var(--radius-lg)', padding: '22px', display: 'flex', flexDirection: 'column', gap: '18px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--glass-border)', paddingBottom: '12px' }}>
                <div>
                  <h4 style={{ fontSize: '13px', fontWeight: 700, color: 'var(--danger)', display: 'flex', alignItems: 'center', gap: '6px', textTransform: 'uppercase', letterSpacing: '0.08em', margin: 0 }}>
                    🚨 Truancy Radar
                  </h4>
                  <p style={{ fontSize: '10px', color: 'var(--text-dim)', marginTop: '2px', margin: 0 }}>
                    Tracks chronic absences across class registers. Dismissing a flag resets the escalation ladder.
                  </p>
                </div>
                <span style={{ fontSize: '9px', fontWeight: 900, color: 'var(--danger)', background: 'rgba(239, 68, 68, 0.1)', padding: '2px 8px', borderRadius: '9999px', border: '1px solid rgba(239, 68, 68, 0.2)', textTransform: 'uppercase', letterSpacing: '0.08em', flexShrink: 0 }}>
                  Active
                </span>
              </div>
              <div style={{ background: 'rgba(239, 68, 68, 0.05)', border: '1px solid rgba(239, 68, 68, 0.15)', borderRadius: 'var(--radius-lg)', padding: '14px 18px', fontSize: '12px', color: 'var(--danger)', lineHeight: '1.6' }}>
                Students who breach the configured absence threshold automatically escalate through the Guardian Shield flow.
              </div>
            </div>

            <div className="table-container">
              <table className="data-table">
                <thead>
                  <tr>
                    <th style={{ padding: '12px 24px', textAlign: 'left' }}>Student Name</th>
                    <th style={{ padding: '12px 24px', textAlign: 'left' }}>Class</th>
                    <th style={{ padding: '12px 24px', textAlign: 'center' }}>Flag Count</th>
                    <th style={{ padding: '12px 24px', textAlign: 'left' }}>Escalation Status</th>
                    <th style={{ padding: '12px 24px', textAlign: 'left' }}>Last Flagged</th>
                    <th style={{ padding: '12px 24px', textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {loadingRadar ? (
                    <tr>
                      <td colSpan={6} style={{ padding: '48px', textAlign: 'center', color: 'var(--text-dim)', fontStyle: 'italic' }}>
                        Analyzing truancy radar indexes...
                      </td>
                    </tr>
                  ) : truancyRows.length === 0 ? (
                    <tr>
                      <td colSpan={6} style={{ padding: '48px', textAlign: 'center', color: 'var(--text-dim)', fontWeight: 500 }}>
                        ✅ No active truancy thresholds breached. All rosters are currently clean.
                      </td>
                    </tr>
                  ) : (
                    truancyRows.map(row => {
                      const stepColor =
                        row.escalation_step >= 3
                          ? 'var(--danger)'
                          : row.escalation_step >= 2
                            ? 'var(--warning)'
                            : 'var(--accent)';

                      const stepLabels: Record<number, string> = {
                        0: '—',
                        1: '🧑‍🏫 Form Teacher',
                        2: '👤 Principal',
                        3: '📱 Parent Notified',
                      };

                      return (
                        <tr key={row.student_id}>
                          <td style={{ padding: '12px 24px', fontWeight: 'bold', color: 'var(--text-main)' }}>{row.student_name}</td>
                          <td style={{ padding: '12px 24px', color: 'var(--text-dim)' }}>{row.class_name}</td>
                          <td style={{ padding: '12px 24px', textAlign: 'center', fontWeight: 'bold', color: stepColor }}>{row.flag_count}</td>
                          <td style={{ padding: '12px 24px', fontWeight: 600, color: stepColor }}>
                            {stepLabels[row.escalation_step] || row.escalation_step}
                          </td>
                          <td style={{ padding: '12px 24px', color: 'var(--text-dim)', fontSize: '12px' }}>
                            {row.last_flagged || '—'}
                          </td>
                          <td style={{ padding: '12px 24px', textAlign: 'right' }}>
                            <button
                              onClick={() => handleDismissTruancy(row.student_id)}
                              className="secondary-btn"
                              style={{ borderColor: 'rgba(0, 230, 118, 0.4)', color: 'var(--accent-green)', padding: '4px 10px', fontSize: '11px', borderRadius: '4px' }}
                            >
                              Dismiss
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* ════════════════════════════════════════════════════════════════════ */}
        {/* VIEW 4: STUDENT REPORTS                                            */}
        {/* ════════════════════════════════════════════════════════════════════ */}
        {activeSubTab === 'reports' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--grid-gap)' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--grid-gap)', alignItems: 'flex-start' }}>
              <div style={{ flex: '1 1 300px', maxWidth: '100%', background: 'var(--glass)', border: '1px solid var(--glass-border)', borderRadius: 'var(--radius-lg)', padding: '22px', display: 'flex', flexDirection: 'column', gap: '18px', height: 'fit-content' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--glass-border)', paddingBottom: '12px' }}>
                  <div>
                    <h4 style={{ fontSize: '13px', fontWeight: 700, color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: '6px', textTransform: 'uppercase', letterSpacing: '0.08em', margin: 0 }}>
                      📊 Scope Parameters
                    </h4>
                    <p style={{ fontSize: '10px', color: 'var(--text-dim)', marginTop: '2px', margin: 0 }}>
                      Filter by class, student, session and term.
                    </p>
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                  <div className="form-group">
                    <label style={{ fontSize: '11px', color: 'var(--text-dim)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Class Room</label>
                    <Combobox
                      options={['All Classes', ...classOptions]}
                      value={reportClass || 'All Classes'}
                      onChange={(val) => setReportClass(val === 'All Classes' ? '' : val)}
                      placeholder="All Classes"
                    />
                  </div>

                  <div className="form-group">
                    <label style={{ fontSize: '11px', color: 'var(--text-dim)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                      Target Student <span style={{ color: 'var(--accent)' }}>*</span>
                    </label>
                    <select value={reportStudentId} onChange={(e) => setReportStudentId(e.target.value)} className="modern-input">
                      <option value="">Select Student...</option>
                      {reportStudents.map(s => <option key={s.id} value={s.id}>{s.name} ({s.id})</option>)}
                    </select>
                  </div>

                  <div className="form-group">
                    <label style={{ fontSize: '11px', color: 'var(--text-dim)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Academic Period</label>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        <span style={{ fontSize: '10px', color: 'var(--text-dim)' }}>Session</span>
                        <select value={reportSession} onChange={(e) => setReportSession(e.target.value)} className="modern-input">
                          <option value="">All Sessions</option>
                          {termConfig.sessionsList.map((s) => (
                            <option key={s} value={s}>{s}</option>
                          ))}
                        </select>
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        <span style={{ fontSize: '10px', color: 'var(--text-dim)' }}>Term</span>
                        <select value={reportTerm} onChange={(e) => setReportTerm(e.target.value)} className="modern-input">
                          <option value="">All Terms</option>
                          {termConfig.termsList.map((t) => (
                            <option key={t} value={t}>{t}</option>
                          ))}
                        </select>
                      </div>
                    </div>
                  </div>
                </div>

                <button
                  onClick={handleQueryReport}
                  disabled={queryLoading || !reportStudentId}
                  className="primary-btn"
                  style={{ width: '100%', justifyContent: 'center', marginTop: '6px' }}
                >
                  🔍 {queryLoading ? 'Loading records...' : 'Query Records'}
                </button>
              </div>

              <div style={{ flex: '2 2 600px', maxWidth: '100%', display: 'flex', flexDirection: 'column', gap: 'var(--grid-gap)' }}>
                {reportStats ? (
                  <>
                    <div style={{ background: 'var(--glass)', border: '1px solid var(--glass-border)', borderRadius: 'var(--radius-lg)', padding: '22px', display: 'flex', flexDirection: 'column', gap: '18px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--glass-border)', paddingBottom: '12px' }}>
                        <div>
                          <h4 style={{ fontSize: '13px', fontWeight: 700, color: 'var(--accent-gold)', textTransform: 'uppercase', letterSpacing: '0.08em', margin: 0 }}>
                            📊 Active Student Report
                          </h4>
                          <p style={{ fontSize: '10px', color: 'var(--text-dim)', marginTop: '2px', margin: 0 }}>Read-only attendance ledger for selected student.</p>
                        </div>
                      </div>

                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: '12px' }}>
                        <div className="stat-card"><span className="stat-label">Present</span><span className="stat-value" style={{ color: 'var(--success)' }}>{reportStats.present}</span></div>
                        <div className="stat-card"><span className="stat-label">Absent</span><span className="stat-value" style={{ color: 'var(--danger)' }}>{reportStats.absent}</span></div>
                        <div className="stat-card"><span className="stat-label">Late</span><span className="stat-value" style={{ color: 'var(--warning)' }}>{reportStats.late}</span></div>
                        <div className="stat-card"><span className="stat-label">Roll Freq.</span><span className="stat-value">{reportStats.percentage}%</span></div>
                      </div>
                    </div>

                    <div style={{ background: 'var(--glass)', border: '1px solid var(--glass-border)', borderRadius: 'var(--radius-lg)', padding: '22px', display: 'flex', flexDirection: 'column', gap: '18px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--glass-border)', paddingBottom: '12px' }}>
                        <div>
                          <h4 style={{ fontSize: '13px', fontWeight: 700, color: 'var(--accent)', textTransform: 'uppercase', letterSpacing: '0.08em', margin: 0 }}>
                            📅 Term Attendance Timeline
                          </h4>
                        </div>
                        <span style={{ fontSize: '9px', fontWeight: 900, color: 'var(--accent)', background: 'rgba(0,229,255,0.1)', padding: '2px 8px', borderRadius: '9999px' }}>
                          {reportHistory.length} entries
                        </span>
                      </div>
                      <div className="table-container" style={{ maxHeight: '320px' }}>
                        <table className="data-table" style={{ fontSize: '12px' }}>
                          <thead>
                            <tr>
                              <th style={{ padding: '10px 16px', textAlign: 'left' }}>Date</th>
                              <th style={{ padding: '10px 16px', textAlign: 'right' }}>Status</th>
                            </tr>
                          </thead>
                          <tbody>
                            {reportHistory.map((row, idx) => {
                              const statusNorm = String(row.status || '').toLowerCase();
                              const statusColor = statusNorm === 'present' ? 'var(--success)' : statusNorm === 'absent' ? 'var(--danger)' : 'var(--warning)';
                              return (
                                <tr key={idx}>
                                  <td style={{ padding: '10px 16px', fontWeight: 500, color: 'var(--text-main)' }}>{row.date}</td>
                                  <td style={{ padding: '10px 16px', textAlign: 'right', fontWeight: 700, color: statusColor }}>{row.status}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </>
                ) : (
                  <div style={{ border: '1px dashed var(--glass-border)', background: 'rgba(255,255,255,0.02)', padding: '64px var(--card-pad)', textAlign: 'center', borderRadius: 'var(--radius-lg)', flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '12px' }}>
                    <span style={{ fontSize: '36px' }}>📊</span>
                    <h3 style={{ fontSize: 'var(--text-h3)', fontWeight: 700, color: 'var(--text-main)', textTransform: 'uppercase', letterSpacing: '0.08em', margin: 0 }}>No Report Loaded</h3>
                    <p style={{ fontSize: 'var(--text-body)', color: 'var(--text-dim)', maxWidth: '380px', lineHeight: 'var(--lh-body)', margin: 0 }}>
                      Select a student and run the query indexer to fetch attendance statistics and logs.
                    </p>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ════════════════════════════════════════════════════════════════════ */}
        {/* VIEW 5: RULES SETUP                                                */}
        {/* ════════════════════════════════════════════════════════════════════ */}
        {activeSubTab === 'settings' && (
          <div className="attendance-settings-content">
            <div className="settings-column">
              <div style={{ background: 'var(--glass)', border: '1px solid var(--glass-border)', borderRadius: 'var(--radius-lg)', padding: '24px 28px', display: 'flex', flexDirection: 'column', gap: '24px' }}>
                <h3 style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-main)', textTransform: 'uppercase', letterSpacing: '0.12em', margin: 0 }}>
                  Attendance Layer Configuration
                </h3>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '20px' }}>
                    <div>
                      <span style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-main)', display: 'block', marginBottom: '4px' }}>Enable Daily Attendance Roll</span>
                      <span style={{ fontSize: '11px', color: 'var(--text-dim)', lineHeight: '1.55' }}>Activates school-wide daily class roll calls taken by assigned staff (default: Absent).</span>
                    </div>
                    <input
                      type="checkbox"
                      checked={enableDaily}
                      onChange={(e) => setEnableDaily(e.target.checked)}
                      style={{ width: '16px', height: '16px', accentColor: 'var(--accent)', cursor: 'pointer', flexShrink: 0, marginTop: '2px' }}
                    />
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '20px' }}>
                    <div>
                      <span style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-main)', display: 'block', marginBottom: '4px' }}>Enable Period-Level Subject Roll</span>
                      <span style={{ fontSize: '11px', color: 'var(--text-dim)', lineHeight: '1.55' }}>Allows subject teachers to record per-subject attendance across LAN, Mobile App, and Web Portal.</span>
                    </div>
                    <input
                      type="checkbox"
                      checked={enableSubject}
                      onChange={(e) => setEnableSubject(e.target.checked)}
                      style={{ width: '16px', height: '16px', accentColor: 'var(--accent)', cursor: 'pointer', flexShrink: 0, marginTop: '2px' }}
                    />
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '8px', borderTop: '1px solid var(--glass-border)' }}>
                    <span style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-main)' }}>Staff Daily Attendance Scope</span>
                    <span style={{ fontSize: '11px', color: 'var(--text-dim)', lineHeight: '1.5' }}>
                      Controls which teachers can mark the Form Class Daily Roll across LAN, Mobile, and Web.
                    </span>
                    <select
                      value={teacherScope}
                      onChange={(e) => setTeacherScope(e.target.value as 'form_class_only' | 'any_taught_class')}
                      className="modern-input"
                    >
                      <option value="form_class_only">🏫 Form Class Only (Assigned Form Teacher only)</option>
                      <option value="any_taught_class">📚 Any Taught Class (Any teacher allocated to class)</option>
                    </select>
                  </div>
                </div>

                <button
                  onClick={handleSaveSettings}
                  disabled={savingSettings}
                  className="primary-btn"
                  style={{ width: '100%', justifyContent: 'center', marginTop: 'auto', padding: '12px 24px', fontSize: '13px', fontWeight: 700 }}
                >
                  <span>💾</span>
                  <span>{savingSettings ? 'Saving Settings...' : 'Save Settings'}</span>
                </button>
              </div>
            </div>

            <div className="settings-column">
              <div style={{ background: 'var(--glass)', border: '1px solid var(--glass-border)', borderRadius: 'var(--radius-lg)', padding: '24px 28px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <h3 style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-main)', textTransform: 'uppercase', letterSpacing: '0.12em', margin: 0 }}>
                    Guardian Shield Escalation Flow
                  </h3>
                  <span style={{ fontSize: '9px', fontWeight: 900, textTransform: 'uppercase', letterSpacing: '0.1em', padding: '3px 8px', borderRadius: '4px', border: '1px solid rgba(0, 229, 255, 0.35)', color: 'var(--accent)' }}>
                    Active
                  </span>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                  {escalationFlow.map((step, idx) => {
                    const notifyLabels: Record<string, string> = {
                      form_teacher: '🧑‍🏫 Form Teacher',
                      principal: '👤 Principal',
                      parent: '💬 Parent (WhatsApp)',
                    };
                    return (
                      <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                        <span style={{ width: '28px', height: '28px', borderRadius: '50%', background: 'rgba(140, 158, 255, 0.12)', border: '1px solid rgba(140, 158, 255, 0.25)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700, color: 'var(--accent-indigo)', fontSize: '11px', flexShrink: 0 }}>
                          {step.step}
                        </span>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <span style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-main)', display: 'block' }}>
                            {notifyLabels[step.notify] || step.notify}
                          </span>
                          <span style={{ fontSize: '10px', color: 'var(--text-dim)' }}>
                            Triggers after {step.trigger_after} flag{step.trigger_after > 1 ? 's' : ''} · via {step.channel}
                          </span>
                        </div>
                        <button onClick={() => handleOpenEscalationModal(idx)} className="small-btn" style={{ flexShrink: 0 }}>
                          Edit
                        </button>
                        <button
                          onClick={() => handleRemoveEscalationStep(idx)}
                          style={{ background: 'transparent', border: 'none', color: 'var(--danger)', cursor: 'pointer', fontSize: '15px', padding: '2px 4px', lineHeight: 1 }}
                        >
                          ✕
                        </button>
                      </div>
                    );
                  })}

                  {escalationFlow.length === 0 && (
                    <div style={{ textAlign: 'center', padding: '28px', color: 'var(--text-dim)', fontSize: '12px', fontStyle: 'italic', border: '1px dashed var(--glass-border)', borderRadius: 'var(--radius-lg)' }}>
                      No escalation triggers defined yet.
                    </div>
                  )}
                </div>

                <button
                  onClick={() => handleOpenEscalationModal(null)}
                  className="secondary-btn"
                  style={{ width: '100%', justifyContent: 'center', fontSize: '13px' }}
                >
                  + Add Escalation Trigger
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Escalation Step Edit Modal */}
      {isEscalationModalOpen && (
        <div style={{ position: 'fixed', inset: 0, zIndex: 2000, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(0, 0, 0, 0.75)', backdropFilter: 'blur(8px)', userSelect: 'none' }}>
          <div style={{ background: 'var(--bg-dark)', border: '1px solid var(--glass-border)', borderRadius: 'var(--radius-xl)', width: '400px', display: 'flex', flexDirection: 'column', overflow: 'hidden', boxShadow: '0 20px 60px rgba(0, 0, 0, 0.5)' }}>
            <div style={{ padding: '16px 24px', borderBottom: '1px solid var(--glass-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'rgba(0, 0, 0, 0.15)' }}>
              <h3 style={{ fontWeight: 700, color: 'var(--text-main)', fontSize: '14px', margin: 0 }}>
                {editingStepIdx !== null ? `Edit Step ${editingStepIdx + 1}` : 'Add Escalation Step'}
              </h3>
              <button onClick={() => setIsEscalationModalOpen(false)} style={{ background: 'transparent', border: 'none', color: 'var(--text-dim)', cursor: 'pointer', fontSize: '18px' }}>
                ✕
              </button>
            </div>

            <div style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <label style={{ fontSize: '10px', color: 'var(--text-dim)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em' }}>
                  Alert Role Destination
                </label>
                <select value={stepNotify} onChange={(e) => setStepNotify(e.target.value as any)} className="modern-input">
                  <option value="form_teacher">Form Teacher (In-App)</option>
                  <option value="principal">Principal (In-App)</option>
                  <option value="parent">Parent (WhatsApp)</option>
                </select>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <label style={{ fontSize: '10px', color: 'var(--text-dim)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em' }}>
                  Absence Flag Threshold
                </label>
                <input
                  type="number"
                  min="1"
                  value={stepTriggerAfter}
                  onChange={(e) => setStepTriggerAfter(parseInt(e.target.value) || 1)}
                  className="modern-input"
                />
              </div>
            </div>

            <div style={{ padding: '16px 24px', borderTop: '1px solid var(--glass-border)', background: 'rgba(0, 0, 0, 0.15)', display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <button onClick={() => setIsEscalationModalOpen(false)} className="secondary-btn">
                Cancel
              </button>
              <button onClick={handleSaveEscalationStep} className="primary-btn">
                Save Step
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

export default Attendance;
