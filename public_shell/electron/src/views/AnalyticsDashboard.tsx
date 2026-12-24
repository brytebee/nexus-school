import React, { useState, useEffect, useCallback } from 'react';
import { MiniSparkline, TrendBarChart, DualLineComparisonChart } from '../components/AnalyticsCharts';

export type AnalyticsSubTab = 'overview' | 'students' | 'teachers' | 'classes' | 'legacy';

interface AnalyticsDashboardProps {
  onOpenHelp?: () => void;
  initialSubTab?: AnalyticsSubTab;
}

const formatNaira = (n: number | undefined | null) =>
  `₦${Math.round(Number(n || 0)).toLocaleString('en-NG')}`;

const formatDate = (iso?: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
};

const statusBadgeStyle = (status?: string | null): React.CSSProperties => {
  const s = String(status || 'active').toLowerCase();
  if (s === 'active') {
    return { background: 'rgba(16,185,129,0.14)', color: '#34d399', border: '1px solid rgba(16,185,129,0.35)' };
  }
  if (s === 'graduated') {
    return { background: 'rgba(56,189,248,0.14)', color: '#38bdf8', border: '1px solid rgba(56,189,248,0.35)' };
  }
  if (s === 'on_leave' || s === 'suspended') {
    return { background: 'rgba(245,158,11,0.14)', color: '#fbbf24', border: '1px solid rgba(245,158,11,0.35)' };
  }
  return { background: 'rgba(244,63,94,0.14)', color: '#fb7185', border: '1px solid rgba(244,63,94,0.35)' };
};

const cardStyle: React.CSSProperties = {
  background: 'rgba(255,255,255,0.03)',
  border: '1px solid var(--glass-border)',
  borderRadius: '14px',
  padding: '16px',
};

const api = () => (window as any).nexusAPI?.analytics;
const archiveApi = () => (window as any).nexusAPI?.archive;

export function AnalyticsDashboard({ onOpenHelp, initialSubTab = 'overview' }: AnalyticsDashboardProps) {
  const [subTab, setSubTab] = useState<AnalyticsSubTab>(initialSubTab);

  useEffect(() => {
    if (initialSubTab) setSubTab(initialSubTab);
  }, [initialSubTab]);

  // Global Session/Term Context
  const [termsList, setTermsList] = useState<any[]>([]);
  const [selectedSession, setSelectedSession] = useState<string>('');
  const [selectedTerm, setSelectedTerm] = useState<string>('');
  const [unarchivedLegacyCount, setUnarchivedLegacyCount] = useState<number>(0);

  // Overview
  const [overview, setOverview] = useState<any>(null);
  const [loadingOverview, setLoadingOverview] = useState(false);

  // Students
  const [studentQuery, setStudentQuery] = useState('');
  const [includeExitedStudents, setIncludeExitedStudents] = useState(true);
  const [studentResults, setStudentResults] = useState<any[]>([]);
  const [selectedStudentId, setSelectedStudentId] = useState<string>('');
  const [studentHistory, setStudentHistory] = useState<any>(null);
  const [loadingStudent, setLoadingStudent] = useState(false);
  const [zoomSubject, setZoomSubject] = useState<string>('');
  const [subjectZoom, setSubjectZoom] = useState<any>(null);

  // Teachers
  const [teacherQuery, setTeacherQuery] = useState('');
  const [includeExitedTeachers, setIncludeExitedTeachers] = useState(true);
  const [teacherResults, setTeacherResults] = useState<any[]>([]);
  const [selectedTeacherId, setSelectedTeacherId] = useState<string>('');
  const [teacherHistory, setTeacherHistory] = useState<any>(null);
  const [loadingTeacher, setLoadingTeacher] = useState(false);

  // Classes
  const [selectedClassKey, setSelectedClassKey] = useState<string>('');
  const [classCohort, setClassCohort] = useState<any>(null);
  const [loadingClass, setLoadingClass] = useState(false);

  // Legacy Archives
  const [legacyTerms, setLegacyTerms] = useState<any[]>([]);
  const [allCalendars, setAllCalendars] = useState<any[]>([]);
  const [backfillDrafts, setBackfillDrafts] = useState<Record<string, { start: string; end: string; next: string; days: string }>>({});
  const [backfillBusyKey, setBackfillBusyKey] = useState<string | null>(null);
  const [archiveFeedback, setArchiveFeedback] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null);

  // Load sessions & terms catalog
  const loadCatalog = useCallback(async () => {
    if (!api()?.listSessionsTerms) return;
    try {
      const res = await api().listSessionsTerms();
      if (res?.ok) {
        setTermsList(res.allTerms || []);
        setUnarchivedLegacyCount(Number(res.unarchivedLegacyCount || 0));
        if (!selectedSession && !selectedTerm) {
          const defSession = res.activeSession || res.allTerms?.[0]?.academic_session || '';
          const defTerm = res.activeTerm || res.allTerms?.[0]?.term || '';
          setSelectedSession(defSession);
          setSelectedTerm(defTerm);
        }
      }
    } catch (err) {
      console.error('[Analytics] listSessionsTerms error:', err);
    }
  }, [selectedSession, selectedTerm]);

  useEffect(() => {
    loadCatalog();
  }, []);

  const currentPeriodMeta =
    termsList.find((t) => t.academic_session === selectedSession && t.term === selectedTerm) || null;

  // Load overview when term changes
  useEffect(() => {
    if (!selectedSession || !selectedTerm || !api()?.getOverview) return;
    let active = true;
    setLoadingOverview(true);
    api()
      .getOverview({ session: selectedSession, term: selectedTerm })
      .then((res: any) => {
        if (active && res?.ok) setOverview(res);
      })
      .finally(() => {
        if (active) setLoadingOverview(false);
      });
    return () => {
      active = false;
    };
  }, [selectedSession, selectedTerm]);

  // Student search
  useEffect(() => {
    if (subTab !== 'students' || !api()?.searchStudents) return;
    const timer = setTimeout(async () => {
      const res = await api().searchStudents({ query: studentQuery, includeExited: includeExitedStudents, limit: 60 });
      if (res?.ok) setStudentResults(res.students || []);
    }, 150);
    return () => clearTimeout(timer);
  }, [subTab, studentQuery, includeExitedStudents]);

  // Student longitudinal history
  const loadStudentHistory = useCallback(async (studentId: string) => {
    if (!studentId || !api()?.getStudentHistory) return;
    setSelectedStudentId(studentId);
    setZoomSubject('');
    setSubjectZoom(null);
    setLoadingStudent(true);
    try {
      const res = await api().getStudentHistory(studentId);
      if (res?.ok) setStudentHistory(res);
    } finally {
      setLoadingStudent(false);
    }
  }, []);

  const loadSubjectZoom = useCallback(async (studentId: string, subject: string) => {
    if (!studentId || !subject || !api()?.getStudentSubjectZoom) return;
    setZoomSubject(subject);
    const res = await api().getStudentSubjectZoom({ studentId, subject });
    if (res?.ok) setSubjectZoom(res);
  }, []);

  // Teacher search
  useEffect(() => {
    if (subTab !== 'teachers' || !api()?.searchTeachers) return;
    const timer = setTimeout(async () => {
      const res = await api().searchTeachers({ query: teacherQuery, includeExited: includeExitedTeachers, limit: 60 });
      if (res?.ok) setTeacherResults(res.teachers || []);
    }, 150);
    return () => clearTimeout(timer);
  }, [subTab, teacherQuery, includeExitedTeachers]);

  const loadTeacherHistory = useCallback(async (teacherId: string) => {
    if (!teacherId || !api()?.getTeacherHistory) return;
    setSelectedTeacherId(teacherId);
    setLoadingTeacher(true);
    try {
      const res = await api().getTeacherHistory(teacherId);
      if (res?.ok) setTeacherHistory(res);
    } finally {
      setLoadingTeacher(false);
    }
  }, []);

  // Class cohort loader
  const loadClassCohort = useCallback(async (session: string, term: string, classKey?: string) => {
    if (!session || !term || !api()?.getClassCohort) return;
    setLoadingClass(true);
    try {
      const [className, classArm] = classKey ? classKey.split('||') : [undefined, ''];
      const res = await api().getClassCohort({ session, term, className, classArm });
      if (res?.ok) {
        setClassCohort(res);
        if (!classKey && res.cohort) {
          setSelectedClassKey(`${res.cohort.class_name}||${res.cohort.class_arm || ''}`);
        }
      } else {
        setClassCohort(res);
      }
    } finally {
      setLoadingClass(false);
    }
  }, []);

  useEffect(() => {
    if (subTab === 'classes' && selectedSession && selectedTerm) {
      loadClassCohort(selectedSession, selectedTerm, selectedClassKey || undefined);
    }
  }, [subTab, selectedSession, selectedTerm, selectedClassKey, loadClassCohort]);

  // Legacy archives loader
  const loadLegacyArchives = useCallback(async () => {
    if (!archiveApi()) return;
    const [legRes, calRes] = await Promise.all([
      archiveApi().discoverLegacy(),
      archiveApi().listTermCalendars(),
    ]);
    if (legRes?.ok) {
      setLegacyTerms(legRes.terms || []);
      setUnarchivedLegacyCount((legRes.terms || []).length);
    }
    if (calRes?.ok) setAllCalendars(calRes.calendars || []);
  }, []);

  useEffect(() => {
    if (subTab === 'legacy') {
      loadLegacyArchives();
    }
  }, [subTab, loadLegacyArchives]);

  const handleBackfillSubmit = async (academic_session: string, term: string) => {
    const key = `${academic_session}||${term}`;
    const draft = backfillDrafts[key] || { start: '', end: '', next: '', days: '' };
    setBackfillBusyKey(key);
    setArchiveFeedback(null);
    try {
      const res = await archiveApi().backfillTerm({
        academic_session,
        term,
        term_start_date: draft.start,
        term_end_date: draft.end,
        next_resumption_date: draft.next,
        school_days_open: Number(draft.days) || 0,
      });
      if (res?.ok) {
        setArchiveFeedback({
          type: 'ok',
          msg: `Locked & archived ${term} (${academic_session}). SHA-256: ${String(res.snapshotHash || '').slice(0, 14)}…`,
        });
        await Promise.all([loadLegacyArchives(), loadCatalog()]);
      } else {
        setArchiveFeedback({ type: 'err', msg: res?.error || 'Failed to backfill term archive.' });
      }
    } catch (err: any) {
      setArchiveFeedback({ type: 'err', msg: err?.message || 'Unexpected error during backfill.' });
    } finally {
      setBackfillBusyKey(null);
    }
  };

  const jumpToStudent = (studentId: string) => {
    setSubTab('students');
    loadStudentHistory(studentId);
  };

  const jumpToClass = (className: string, classArm = '') => {
    setSelectedClassKey(`${className}||${classArm}`);
    setSubTab('classes');
  };

  const subTabs: Array<{ id: AnalyticsSubTab; label: string; icon: string }> = [
    { id: 'overview', label: 'Overview', icon: '📊' },
    { id: 'students', label: 'Students', icon: '🎓' },
    { id: 'teachers', label: 'Teachers', icon: '👩‍🏫' },
    { id: 'classes', label: 'Classes', icon: '🏫' },
    { id: 'legacy', label: unarchivedLegacyCount > 0 ? `Legacy Archives (${unarchivedLegacyCount})` : 'Legacy Archives', icon: '🗄️' },
  ];

  const kpis = overview?.kpis || {};
  const termTrends: any[] = overview?.termTrends || [];

  return (
    <div className="animate-in fade-in duration-300 h-full flex flex-col min-h-0" style={{ gap: '14px' }}>
      {/* Header */}
      <div className="view-header" style={{ marginBottom: 0 }}>
        <div>
          <h2
            className="view-title"
            style={{
              background: 'linear-gradient(135deg, #10b981, #38bdf8)',
              WebkitBackgroundClip: 'text',
              WebkitTextFillColor: 'transparent',
              display: 'inline-block',
            }}
          >
            📈 Analytics &amp; Archive Hub
          </h2>
          <p className="view-sub">
            Longitudinal student trends, teacher career histories, closed-term archives, and cohort reviews.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
          {onOpenHelp && (
            <button
              className="primary-btn"
              onClick={onOpenHelp}
              style={{
                padding: '7px 14px',
                fontSize: '12px',
                background: 'rgba(0,229,255,0.1)',
                border: '1px solid rgba(0,229,255,0.3)',
                color: '#00e5ff',
              }}
            >
              💡 Guide
            </button>
          )}
        </div>
      </div>

      {/* Global Session / Term Context Bar */}
      <div
        style={{
          ...cardStyle,
          padding: '12px 16px',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: '14px',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span style={{ fontSize: '11px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.8px', color: 'var(--text-dim)' }}>
            Period
          </span>
          <select
            value={selectedSession && selectedTerm ? `${selectedSession}||${selectedTerm}` : ''}
            onChange={(e) => {
              const [sess, trm] = e.target.value.split('||');
              setSelectedSession(sess || '');
              setSelectedTerm(trm || '');
              setSelectedClassKey('');
            }}
            style={{
              background: 'rgba(10,14,46,0.9)',
              border: '1px solid var(--glass-border)',
              borderRadius: '8px',
              color: '#fff',
              padding: '6px 10px',
              fontSize: '12px',
              fontWeight: 600,
            }}
          >
            {termsList.length === 0 && <option value="">No terms configured</option>}
            {termsList.map((t) => (
              <option key={`${t.academic_session}||${t.term}`} value={`${t.academic_session}||${t.term}`}>
                {t.academic_session} — {t.term} {t.is_closed ? '(Closed)' : t.is_active ? '(Active)' : '(Unarchived)'}
              </option>
            ))}
          </select>
        </div>

        {currentPeriodMeta && (
          <>
            <span
              style={{
                fontSize: '10px',
                fontWeight: 800,
                padding: '3px 10px',
                borderRadius: '999px',
                ...(currentPeriodMeta.is_closed
                  ? { background: 'rgba(56,189,248,0.14)', color: '#38bdf8', border: '1px solid rgba(56,189,248,0.35)' }
                  : currentPeriodMeta.is_active
                  ? { background: 'rgba(16,185,129,0.14)', color: '#34d399', border: '1px solid rgba(16,185,129,0.35)' }
                  : { background: 'rgba(245,158,11,0.14)', color: '#fbbf24', border: '1px solid rgba(245,158,11,0.35)' }),
              }}
            >
              {currentPeriodMeta.is_closed
                ? '🔒 Immutable Snapshot'
                : currentPeriodMeta.is_active
                ? '● Live Open Term'
                : '⚠ Unarchived Legacy'}
            </span>
            <div style={{ fontSize: '11px', color: 'var(--text-dim)', display: 'flex', flexWrap: 'wrap', gap: '12px' }}>
              <span>Resumed: <strong style={{ color: '#e2e8f0' }}>{currentPeriodMeta.term_start_date || '—'}</strong></span>
              <span>Closed: <strong style={{ color: '#e2e8f0' }}>{currentPeriodMeta.term_end_date || '—'}</strong></span>
              <span>Next Term: <strong style={{ color: '#e2e8f0' }}>{currentPeriodMeta.next_resumption_date || '—'}</strong></span>
              {Number(currentPeriodMeta.school_days_open) > 0 && (
                <span>Days Open: <strong style={{ color: '#e2e8f0' }}>{currentPeriodMeta.school_days_open}</strong></span>
              )}
            </div>
          </>
        )}
      </div>

      {/* Legacy Backfill Alert Banner */}
      {unarchivedLegacyCount > 0 && subTab !== 'legacy' && (
        <div
          style={{
            background: 'rgba(245,158,11,0.08)',
            border: '1px solid rgba(245,158,11,0.3)',
            borderRadius: '12px',
            padding: '10px 14px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            flexShrink: 0,
          }}
        >
          <span style={{ fontSize: '12px', color: '#fde68a' }}>
            🗄️ <strong>{unarchivedLegacyCount}</strong> historical term(s) contain live records without an immutable archive snapshot.
          </span>
          <button
            onClick={() => setSubTab('legacy')}
            className="secondary-btn"
            style={{ fontSize: '11px', padding: '5px 12px', borderColor: 'rgba(245,158,11,0.5)', color: '#fbbf24' }}
          >
            Review &amp; Lock →
          </button>
        </div>
      )}

      {/* Sub-Tabs */}
      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', flexShrink: 0 }}>
        {subTabs.map((t) => {
          const active = subTab === t.id;
          return (
            <button
              key={t.id}
              onClick={() => setSubTab(t.id)}
              style={{
                padding: '7px 14px',
                borderRadius: '10px',
                fontSize: '12px',
                fontWeight: active ? 800 : 600,
                cursor: 'pointer',
                border: active ? '1px solid rgba(16,185,129,0.55)' : '1px solid var(--glass-border)',
                background: active ? 'rgba(16,185,129,0.16)' : 'rgba(255,255,255,0.03)',
                color: active ? '#34d399' : 'var(--text-dim)',
                transition: 'all 0.15s',
              }}
            >
              {t.icon} {t.label}
            </button>
          );
        })}
      </div>

      {/* Main Scrollable Content */}
      <div className="flex-1 overflow-y-auto min-h-0 pr-1" style={{ display: 'flex', flexDirection: 'column', gap: '16px', paddingBottom: '24px' }}>
        {/* ─── OVERVIEW TAB ─────────────────────────────────────────────── */}
        {subTab === 'overview' && (
          <>
            {loadingOverview && !overview ? (
              <div style={{ ...cardStyle, textAlign: 'center', padding: '40px', color: 'var(--text-dim)' }}>Loading analytics overview…</div>
            ) : (
              <>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '12px' }}>
                  {[
                    { label: 'Students', value: kpis.activeStudents ?? 0, sub: `${kpis.exitedStudents ?? 0} archived/exited`, color: '#38bdf8' },
                    { label: 'Teachers', value: kpis.activeTeachers ?? 0, sub: `${kpis.exitedTeachers ?? 0} exited`, color: '#818cf8' },
                    { label: 'School Average', value: `${Number(kpis.schoolAverage || 0).toFixed(1)}%`, sub: `Pass rate ${Number(kpis.passRate || 0).toFixed(1)}%`, color: '#10b981' },
                    { label: 'Attendance', value: `${Number(kpis.avgAttendancePct || 0).toFixed(1)}%`, sub: `${(overview?.attendanceAlerts || []).length} below 85%`, color: '#06b6d4' },
                    { label: 'Fee Collection', value: `${Number(kpis.collectionRate || 0).toFixed(1)}%`, sub: `${formatNaira(kpis.totalCollected)} / ${formatNaira(kpis.totalBilled)}`, color: '#f59e0b' },
                    { label: 'Outstanding Debt', value: formatNaira(kpis.outstandingBalance), sub: `${overview?.feeDefaultersCount || 0} student(s) owing`, color: '#fb7185' },
                    { label: 'CBT Average', value: `${Number(kpis.cbtAvgPct || 0).toFixed(1)}%`, sub: `${kpis.cbtExamsCount || 0} sitting(s)`, color: '#a78bfa' },
                  ].map((item, idx) => (
                    <div key={idx} style={cardStyle}>
                      <div style={{ fontSize: '10px', textTransform: 'uppercase', letterSpacing: '0.8px', color: 'var(--text-dim)', fontWeight: 700 }}>
                        {item.label}
                      </div>
                      <div style={{ fontSize: '22px', fontWeight: 900, color: item.color, margin: '6px 0 2px' }}>
                        {item.value}
                      </div>
                      <div style={{ fontSize: '11px', color: 'var(--text-dim)' }}>{item.sub}</div>
                    </div>
                  ))}
                </div>

                {/* Multi-Term Trend Charts */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '12px' }}>
                  <div style={cardStyle}>
                    <div style={{ fontSize: '12px', fontWeight: 700, color: '#fff', marginBottom: '6px' }}>Academic Average Across Terms</div>
                    <TrendBarChart data={termTrends.map((t) => ({ label: t.label, value: t.school_average }))} color="#10b981" />
                  </div>
                  <div style={cardStyle}>
                    <div style={{ fontSize: '12px', fontWeight: 700, color: '#fff', marginBottom: '6px' }}>Attendance % Across Terms</div>
                    <TrendBarChart data={termTrends.map((t) => ({ label: t.label, value: t.avg_attendance_pct }))} color="#38bdf8" />
                  </div>
                  <div style={cardStyle}>
                    <div style={{ fontSize: '12px', fontWeight: 700, color: '#fff', marginBottom: '6px' }}>Fee Collection % Across Terms</div>
                    <TrendBarChart data={termTrends.map((t) => ({ label: t.label, value: t.collection_rate }))} color="#f59e0b" />
                  </div>
                </div>

                {/* Subject Performance & Class Breakdown */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: '12px' }}>
                  <div style={cardStyle}>
                    <div style={{ fontSize: '13px', fontWeight: 800, color: '#fff', marginBottom: '12px' }}>Subject Performance Rollup</div>
                    {(overview?.subjectPerformance || []).length === 0 ? (
                      <div style={{ fontSize: '12px', color: 'var(--text-dim)' }}>No graded subjects recorded for this term.</div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                        {overview.subjectPerformance.map((s: any) => (
                          <div key={s.subject}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', marginBottom: '3px' }}>
                              <span style={{ color: '#e2e8f0', fontWeight: 600 }}>{s.subject}</span>
                              <span style={{ color: 'var(--text-dim)' }}>
                                {Number(s.mean_score).toFixed(1)}% · Pass {Number(s.pass_rate).toFixed(0)}% ({s.student_count})
                              </span>
                            </div>
                            <div style={{ height: '7px', borderRadius: '99px', background: 'rgba(255,255,255,0.06)', overflow: 'hidden' }}>
                              <div
                                style={{
                                  width: `${Math.min(100, Math.max(0, Number(s.mean_score) || 0))}%`,
                                  height: '100%',
                                  background: Number(s.mean_score) >= 65 ? '#10b981' : Number(s.mean_score) >= 50 ? '#38bdf8' : '#fb7185',
                                }}
                              />
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div style={cardStyle}>
                    <div style={{ fontSize: '13px', fontWeight: 800, color: '#fff', marginBottom: '12px' }}>Class Performance (Click to Inspect)</div>
                    {(overview?.classBreakdown || []).length === 0 ? (
                      <div style={{ fontSize: '12px', color: 'var(--text-dim)' }}>No class snapshots for this term.</div>
                    ) : (
                      <div style={{ overflowX: 'auto' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                          <thead>
                            <tr style={{ color: 'var(--text-dim)', textAlign: 'left', borderBottom: '1px solid var(--glass-border)' }}>
                              <th style={{ padding: '6px 4px' }}>Class</th>
                              <th style={{ padding: '6px 4px' }}>Size</th>
                              <th style={{ padding: '6px 4px' }}>Avg</th>
                              <th style={{ padding: '6px 4px' }}>Att %</th>
                              <th style={{ padding: '6px 4px' }}>Fees %</th>
                            </tr>
                          </thead>
                          <tbody>
                            {overview.classBreakdown.map((c: any) => (
                              <tr
                                key={`${c.class_name}||${c.class_arm}`}
                                onClick={() => jumpToClass(c.class_name, c.class_arm)}
                                style={{ borderBottom: '1px solid rgba(255,255,255,0.04)', cursor: 'pointer' }}
                              >
                                <td style={{ padding: '8px 4px', fontWeight: 700, color: '#38bdf8' }}>{c.label || c.class_name}</td>
                                <td style={{ padding: '8px 4px', color: '#e2e8f0' }}>{c.student_count}</td>
                                <td style={{ padding: '8px 4px', color: '#34d399', fontWeight: 700 }}>{Number(c.class_average).toFixed(1)}%</td>
                                <td style={{ padding: '8px 4px', color: '#e2e8f0' }}>{Number(c.avg_attendance_pct).toFixed(0)}%</td>
                                <td style={{ padding: '8px 4px', color: '#fbbf24' }}>{Number(c.collection_rate).toFixed(0)}%</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </div>

                {/* Attendance Alerts */}
                {(overview?.attendanceAlerts || []).length > 0 && (
                  <div style={cardStyle}>
                    <div style={{ fontSize: '13px', fontWeight: 800, color: '#fb7185', marginBottom: '10px' }}>🚨 Low Attendance Watchlist (&lt; 85%)</div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '8px' }}>
                      {overview.attendanceAlerts.map((a: any) => (
                        <button
                          key={a.student_id}
                          onClick={() => jumpToStudent(a.student_id)}
                          style={{
                            textAlign: 'left',
                            background: 'rgba(244,63,94,0.08)',
                            border: '1px solid rgba(244,63,94,0.25)',
                            borderRadius: '10px',
                            padding: '10px 12px',
                            cursor: 'pointer',
                            color: '#fff',
                          }}
                        >
                          <div style={{ fontWeight: 700, fontSize: '12px' }}>{a.student_name}</div>
                          <div style={{ fontSize: '11px', color: 'var(--text-dim)' }}>
                            {a.class_name} {a.class_arm} · <strong style={{ color: '#fb7185' }}>{a.attendance_pct}%</strong> ({a.days_present}/{a.school_days_open})
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </>
        )}

        {/* ─── STUDENTS TAB ─────────────────────────────────────────────── */}
        {subTab === 'students' && (
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(240px, 290px) 1fr', gap: '14px', minHeight: 0, alignItems: 'start' }}>
            {/* Search & List */}
            <div style={{ ...cardStyle, display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <input
                value={studentQuery}
                onChange={(e) => setStudentQuery(e.target.value)}
                placeholder="Search student name, ID, class…"
                style={{
                  background: 'rgba(0,0,0,0.35)',
                  border: '1px solid var(--glass-border)',
                  borderRadius: '8px',
                  padding: '8px 10px',
                  color: '#fff',
                  fontSize: '12px',
                }}
              />
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px', color: 'var(--text-dim)', cursor: 'pointer' }}>
                <input type="checkbox" checked={includeExitedStudents} onChange={(e) => setIncludeExitedStudents(e.target.checked)} />
                Include exited / graduated
              </label>
              <div style={{ maxHeight: '520px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {studentResults.map((s) => (
                  <button
                    key={s.id}
                    onClick={() => loadStudentHistory(s.id)}
                    style={{
                      textAlign: 'left',
                      padding: '10px',
                      borderRadius: '9px',
                      cursor: 'pointer',
                      border: selectedStudentId === s.id ? '1px solid #38bdf8' : '1px solid var(--glass-border)',
                      background: selectedStudentId === s.id ? 'rgba(56,189,248,0.14)' : 'rgba(255,255,255,0.02)',
                      color: '#fff',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                      <span style={{ fontSize: '12px', fontWeight: 700 }}>{s.name}</span>
                      <span style={{ fontSize: '9px', padding: '2px 6px', borderRadius: '999px', fontWeight: 700, ...statusBadgeStyle(s.enrollment_status) }}>
                        {s.enrollment_status || (s.is_active ? 'active' : 'exited')}
                      </span>
                    </div>
                    <div style={{ fontSize: '10px', color: 'var(--text-dim)', marginTop: '2px' }}>
                      {s.class_name} {s.class_arm} · {s.id}
                    </div>
                  </button>
                ))}
                {studentResults.length === 0 && (
                  <div style={{ fontSize: '12px', color: 'var(--text-dim)', padding: '12px', textAlign: 'center' }}>No matching students.</div>
                )}
              </div>
            </div>

            {/* Detail Panel */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', minWidth: 0 }}>
              {loadingStudent ? (
                <div style={{ ...cardStyle, textAlign: 'center', padding: '40px', color: 'var(--text-dim)' }}>Loading student longitudinal record…</div>
              ) : !studentHistory ? (
                <div style={{ ...cardStyle, textAlign: 'center', padding: '48px', color: 'var(--text-dim)' }}>
                  Select a student on the left (active, graduated, or exited) to inspect multi-term grades, attendance, CBT scores, subject trends, and full financial history.
                </div>
              ) : (
                <>
                  {/* Profile & Tenure Card */}
                  <div style={cardStyle}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px', alignItems: 'flex-start' }}>
                      <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <h3 style={{ margin: 0, fontSize: '18px', fontWeight: 900, color: '#fff' }}>{studentHistory.student.name}</h3>
                          <span style={{ fontSize: '10px', fontWeight: 800, padding: '2px 10px', borderRadius: '999px', textTransform: 'uppercase', ...statusBadgeStyle(studentHistory.student.enrollment_status) }}>
                            {studentHistory.student.enrollment_status}
                          </span>
                        </div>
                        <div style={{ fontSize: '12px', color: 'var(--text-dim)', marginTop: '4px' }}>
                          {studentHistory.student.class_name} {studentHistory.student.class_arm} · ID: <code>{studentHistory.student.id}</code>
                          {studentHistory.student.admission_no ? ` · Adm: ${studentHistory.student.admission_no}` : ''}
                        </div>
                        <div style={{ fontSize: '11px', color: 'var(--text-dim)', marginTop: '4px' }}>
                          Admitted: <strong style={{ color: '#e2e8f0' }}>{studentHistory.tenure.admitted_session || formatDate(studentHistory.tenure.admitted_at)}</strong>
                          {studentHistory.tenure.exited_at && (
                            <> · Exited: <strong style={{ color: '#fb7185' }}>{formatDate(studentHistory.tenure.exited_at)}</strong>{studentHistory.tenure.exit_reason ? ` (${studentHistory.tenure.exit_reason})` : ''}</>
                          )}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                        <div style={{ padding: '8px 12px', borderRadius: '10px', background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.25)' }}>
                          <div style={{ fontSize: '10px', color: 'var(--text-dim)' }}>Cumulative Avg</div>
                          <div style={{ fontSize: '17px', fontWeight: 900, color: '#34d399' }}>{studentHistory.tenure.cumulative_average}%</div>
                        </div>
                        <div style={{ padding: '8px 12px', borderRadius: '10px', background: 'rgba(56,189,248,0.08)', border: '1px solid rgba(56,189,248,0.25)' }}>
                          <div style={{ fontSize: '10px', color: 'var(--text-dim)' }}>Attendance</div>
                          <div style={{ fontSize: '17px', fontWeight: 900, color: '#38bdf8' }}>
                            {studentHistory.tenure.total_days_present}/{studentHistory.tenure.total_school_days_open} ({studentHistory.tenure.cumulative_attendance_pct}%)
                          </div>
                        </div>
                        <div style={{ padding: '8px 12px', borderRadius: '10px', background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.25)' }}>
                          <div style={{ fontSize: '10px', color: 'var(--text-dim)' }}>Debt / Advance</div>
                          <div style={{ fontSize: '14px', fontWeight: 900, color: '#fbbf24' }}>
                            {formatNaira(studentHistory.financialLedger.current_outstanding_debt)}
                            <span style={{ color: '#34d399', fontSize: '11px' }}> / +{formatNaira(studentHistory.financialLedger.advance_balance)}</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Subject Trends Grid + Subject Zoom */}
                  <div style={cardStyle}>
                    <div style={{ fontSize: '13px', fontWeight: 800, color: '#fff', marginBottom: '10px' }}>Subject Performance Trends (Click any subject to zoom)</div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: '8px' }}>
                      {(studentHistory.subjectTrends || []).map((st: any) => {
                        const isSelected = zoomSubject === st.subject;
                        const deltaColor = st.net_delta > 0 ? '#34d399' : st.net_delta < 0 ? '#fb7185' : '#94a3b8';
                        return (
                          <button
                            key={st.subject}
                            onClick={() => loadSubjectZoom(studentHistory.student.id, st.subject)}
                            style={{
                              textAlign: 'left',
                              padding: '10px',
                              borderRadius: '10px',
                              cursor: 'pointer',
                              border: isSelected ? '1px solid #38bdf8' : st.trend === 'declining' ? '1px solid rgba(244,63,94,0.45)' : '1px solid var(--glass-border)',
                              background: isSelected ? 'rgba(56,189,248,0.12)' : 'rgba(255,255,255,0.02)',
                              color: '#fff',
                            }}
                          >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                              <span style={{ fontSize: '12px', fontWeight: 700 }}>{st.subject}</span>
                              <span style={{ fontSize: '11px', fontWeight: 800, color: deltaColor }}>
                                {st.points.length >= 2 ? `${st.net_delta > 0 ? '+' : ''}${st.net_delta}` : st.latest_score}
                              </span>
                            </div>
                            <div style={{ marginTop: '4px' }}>
                              <MiniSparkline
                                id={`subj-${st.subject}`}
                                data={st.points.map((p: any) => ({ label: p.label, value: p.score }))}
                                color={st.trend === 'declining' ? '#fb7185' : st.trend === 'improving' ? '#34d399' : '#38bdf8'}
                                height={34}
                              />
                            </div>
                            <div style={{ fontSize: '10px', color: 'var(--text-dim)' }}>
                              Latest: {st.latest_score}% · Avg: {st.average_score}% ({st.trend.replace('_', ' ')})
                            </div>
                          </button>
                        );
                      })}
                    </div>

                    {subjectZoom && (
                      <div style={{ marginTop: '14px', padding: '14px', borderRadius: '12px', background: 'rgba(10,14,46,0.65)', border: '1px solid rgba(56,189,248,0.35)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
                          <div>
                            <strong style={{ color: '#fff', fontSize: '14px' }}>🔍 {subjectZoom.subject} — Subject Zoom</strong>
                            <div style={{ fontSize: '11px', color: 'var(--text-dim)' }}>
                              Blue solid = Student score · Gray dashed = Class mean
                            </div>
                          </div>
                          {subjectZoom.summary?.decline_flag && (
                            <span style={{ fontSize: '11px', fontWeight: 700, padding: '4px 10px', borderRadius: '999px', background: 'rgba(244,63,94,0.16)', color: '#fb7185', border: '1px solid rgba(244,63,94,0.4)' }}>
                              ⚠ {subjectZoom.summary.decline_reason}
                            </span>
                          )}
                        </div>
                        <DualLineComparisonChart
                          data={(subjectZoom.points || []).map((p: any) => ({
                            label: p.label,
                            studentScore: p.score,
                            classMean: p.class_mean,
                          }))}
                        />
                        <div style={{ overflowX: 'auto', marginTop: '10px' }}>
                          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11px' }}>
                            <thead>
                              <tr style={{ color: 'var(--text-dim)', borderBottom: '1px solid var(--glass-border)', textAlign: 'left' }}>
                                <th style={{ padding: '6px' }}>Term</th>
                                <th style={{ padding: '6px' }}>Class</th>
                                <th style={{ padding: '6px' }}>Score</th>
                                <th style={{ padding: '6px' }}>Class Mean</th>
                                <th style={{ padding: '6px' }}>Delta</th>
                                <th style={{ padding: '6px' }}>Teacher</th>
                                <th style={{ padding: '6px' }}>CBT</th>
                              </tr>
                            </thead>
                            <tbody>
                              {(subjectZoom.points || []).map((p: any, i: number) => (
                                <tr key={i} style={{ borderBottom: '1px solid rgba(255,255,255,0.04)' }}>
                                  <td style={{ padding: '6px', color: '#e2e8f0' }}>{p.label}</td>
                                  <td style={{ padding: '6px', color: 'var(--text-dim)' }}>{p.class_name} {p.class_arm}</td>
                                  <td style={{ padding: '6px', color: '#38bdf8', fontWeight: 700 }}>{p.score ?? '—'}</td>
                                  <td style={{ padding: '6px', color: 'var(--text-dim)' }}>{p.class_mean ?? '—'}</td>
                                  <td style={{ padding: '6px', fontWeight: 700, color: p.delta > 0 ? '#34d399' : p.delta < 0 ? '#fb7185' : 'var(--text-dim)' }}>
                                    {p.delta === null ? '—' : `${p.delta > 0 ? '+' : ''}${p.delta}`}
                                  </td>
                                  <td style={{ padding: '6px', color: '#e2e8f0' }}>{p.teacher_name || p.teacher_id || '—'}</td>
                                  <td style={{ padding: '6px', color: '#a78bfa' }}>
                                    {(p.cbt_scores || []).length > 0
                                      ? p.cbt_scores.map((c: any) => `${c.percentage}%`).join(', ')
                                      : '—'}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Term-by-Term Snapshot Cards */}
                  <div style={cardStyle}>
                    <div style={{ fontSize: '13px', fontWeight: 800, color: '#fff', marginBottom: '10px' }}>Per-Term Historical Snapshots</div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                      {(studentHistory.terms || []).map((t: any) => (
                        <div key={`${t.academic_session}||${t.term}`} style={{ background: 'rgba(255,255,255,0.02)', border: '1px solid var(--glass-border)', borderRadius: '10px', padding: '12px' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', marginBottom: '8px' }}>
                            <div>
                              <strong style={{ color: '#fff', fontSize: '13px' }}>{t.academic_session} — {t.term}</strong>
                              <span style={{ fontSize: '11px', color: 'var(--text-dim)', marginLeft: '8px' }}>
                                {t.class_name} {t.class_arm} · {t.term_start_date || '—'} → {t.term_end_date || '—'}
                              </span>
                            </div>
                            <span style={{ fontSize: '10px', fontWeight: 700, padding: '2px 8px', borderRadius: '999px', background: t.is_closed ? 'rgba(56,189,248,0.14)' : 'rgba(16,185,129,0.14)', color: t.is_closed ? '#38bdf8' : '#34d399' }}>
                              {t.is_closed ? 'Closed Archive' : 'Live Open'}
                            </span>
                          </div>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '16px', fontSize: '11px', color: 'var(--text-dim)' }}>
                            <span>Average: <strong style={{ color: '#34d399' }}>{t.average_score}%</strong> (Pos {t.class_position ?? '—'}/{t.class_size || '—'})</span>
                            <span>Attendance: <strong style={{ color: '#38bdf8' }}>{t.attendance.days_present}/{t.attendance.school_days_open} ({t.attendance.attendance_pct}%)</strong></span>
                            <span>CBT: <strong style={{ color: '#a78bfa' }}>{t.cbt.exams_taken > 0 ? `${t.cbt.avg_pct}% (${t.cbt.exams_taken})` : 'None'}</strong></span>
                            <span>Fees: <strong style={{ color: '#fbbf24' }}>{formatNaira(t.financials.total_paid_at_close)} / {formatNaira(t.financials.total_billed)}</strong> ({t.financials.fee_status_at_close})</span>
                          </div>
                          {Array.isArray(t.ils_summary) && t.ils_summary.length > 0 && (
                            <div style={{ marginTop: '8px', display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                              {t.ils_summary.map((item: any) => (
                                <span key={item.subject} style={{ fontSize: '10px', fontWeight: 700, padding: '2px 8px', borderRadius: '6px', background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.28)', color: '#34d399' }}>
                                  {item.subject}: {item.avg_score}% ({item.pacs_passed ?? item.pacs_count}/{item.pacs_count} PACs)
                                </span>
                              ))}
                            </div>
                          )}
                          {(t.remarks?.teacher_remark || t.remarks?.principal_remark) && (
                            <div style={{ marginTop: '6px', fontSize: '11px', color: 'rgba(226,232,240,0.8)' }}>
                              {t.remarks.teacher_remark && <span><em>Form Master:</em> “{t.remarks.teacher_remark}” </span>}
                              {t.remarks.principal_remark && <span><em>Principal:</em> “{t.remarks.principal_remark}”</span>}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Official Documents Readiness (Website-Only Issuance) */}
                  <div style={{ ...cardStyle, borderColor: 'rgba(16,185,129,0.28)', background: 'rgba(16,185,129,0.04)' }}>
                    {(() => {
                      const terms = studentHistory.terms || [];
                      const missingDates = terms.filter((t: any) => !t.term_start_date || !t.term_end_date).length;
                      const debt = Number(studentHistory.financialLedger?.current_outstanding_debt || 0);
                      const baseWebsite = String(studentHistory.school_website_url || '').replace(/\/+$/, '');
                      const openDoc = (docType: string) => {
                        const target = baseWebsite
                          ? `${baseWebsite}/documents?type=${encodeURIComponent(docType)}&student=${encodeURIComponent(studentHistory.student.id)}`
                          : '';
                        if (!target) {
                          window.alert('No school website URL is synced yet. Connect this school portal first in Sovereign Portal.');
                          return;
                        }
                        const shell = (window as any).nexusAPI?.shell;
                        if (shell?.openExternal) shell.openExternal(target);
                        else window.open(target, '_blank');
                      };
                      return (
                        <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px', alignItems: 'center' }}>
                          <div>
                            <div style={{ fontSize: '13px', fontWeight: 800, color: '#fff' }}>
                              Official Documents — Issue on School Website
                            </div>
                            <div style={{ fontSize: '11px', color: 'var(--text-dim)', marginTop: '3px' }}>
                              {terms.length} term(s) covered ·{' '}
                              {missingDates > 0 ? <span style={{ color: '#fbbf24' }}>{missingDates} missing dates · </span> : null}
                              <strong style={{ color: debt <= 0 ? '#34d399' : '#fbbf24' }}>
                                {debt <= 0 ? 'Fees Cleared' : `Owing ${formatNaira(debt)}`}
                              </strong>{' '}
                              · Paid, dedicated PIN &amp; QR-verified PDF downloads happen exclusively on the website.
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                            {[
                              { id: 'transcript', label: 'Issue Transcript ↗' },
                              { id: 'statement_of_results', label: 'Statement of Results ↗' },
                              { id: 'certificate', label: 'Certificate ↗' },
                            ].map((d) => (
                              <button
                                key={d.id}
                                type="button"
                                onClick={() => openDoc(d.id)}
                                style={{
                                  padding: '7px 12px',
                                  borderRadius: '8px',
                                  fontSize: '11px',
                                  fontWeight: 700,
                                  cursor: 'pointer',
                                  background: 'rgba(16,185,129,0.14)',
                                  color: '#34d399',
                                  border: '1px solid rgba(16,185,129,0.35)',
                                }}
                              >
                                {d.label}
                              </button>
                            ))}
                          </div>
                        </div>
                      );
                    })()}
                    {Array.isArray(studentHistory.documents) && studentHistory.documents.length > 0 && (
                      <div style={{ marginTop: '10px', paddingTop: '10px', borderTop: '1px solid rgba(255,255,255,0.08)' }}>
                        <div style={{ fontSize: '11px', fontWeight: 700, color: '#94a3b8', marginBottom: '6px' }}>
                          Previously Issued Official Documents ({studentHistory.documents.length})
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                          {studentHistory.documents.map((doc: any) => (
                            <div key={doc.doc_id} style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', fontSize: '11px', color: '#e2e8f0' }}>
                              <span>
                                <strong style={{ color: '#34d399', textTransform: 'capitalize' }}>
                                  {String(doc.doc_type || '').replace(/_/g, ' ')}
                                </strong>{' '}
                                · Code: <code>{doc.verify_code}</code> · Scope: {doc.session_range === 'ALL' ? 'Full Tenure' : doc.session_range}
                              </span>
                              <span style={{ color: 'var(--text-dim)' }}>{formatDate(doc.issued_at)}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Full Payment & Arrears Settlement Ledger */}
                  <div style={cardStyle}>
                    <div style={{ fontSize: '13px', fontWeight: 800, color: '#fff', marginBottom: '10px' }}>
                      Payment &amp; Arrears Settlement Ledger ({(studentHistory.financialLedger.all_payments || []).length})
                    </div>
                    {(studentHistory.financialLedger.all_payments || []).length === 0 ? (
                      <div style={{ fontSize: '12px', color: 'var(--text-dim)' }}>No fee transactions recorded.</div>
                    ) : (
                      <div style={{ overflowX: 'auto' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11px' }}>
                          <thead>
                            <tr style={{ color: 'var(--text-dim)', borderBottom: '1px solid var(--glass-border)', textAlign: 'left' }}>
                              <th style={{ padding: '6px' }}>Date</th>
                              <th style={{ padding: '6px' }}>Recorded Term</th>
                              <th style={{ padding: '6px' }}>Type</th>
                              <th style={{ padding: '6px' }}>Amount</th>
                              <th style={{ padding: '6px' }}>Ref / Applies To</th>
                            </tr>
                          </thead>
                          <tbody>
                            {studentHistory.financialLedger.all_payments.map((p: any) => (
                              <tr key={p.id} style={{ borderBottom: '1px solid rgba(255,255,255,0.04)' }}>
                                <td style={{ padding: '6px', color: 'var(--text-dim)' }}>{formatDate(p.created_at)}</td>
                                <td style={{ padding: '6px', color: '#e2e8f0' }}>{p.term} {p.academic_session}</td>
                                <td style={{ padding: '6px' }}>
                                  <span style={{
                                    fontSize: '10px',
                                    fontWeight: 700,
                                    padding: '2px 7px',
                                    borderRadius: '999px',
                                    background: p.entry_type === 'arrears_settlement' ? 'rgba(245,158,11,0.16)' : 'rgba(16,185,129,0.12)',
                                    color: p.entry_type === 'arrears_settlement' ? '#fbbf24' : '#34d399',
                                  }}>
                                    {p.entry_type || 'term_fee'}
                                  </span>
                                </td>
                                <td style={{ padding: '6px', fontWeight: 700, color: '#fff' }}>{formatNaira(p.amount)}</td>
                                <td style={{ padding: '6px', color: 'var(--text-dim)' }}>
                                  {p.reference_number || '—'}
                                  {p.applies_to_term && (
                                    <span style={{ color: '#fbbf24' }}> → settles {p.applies_to_term} {p.applies_to_session}</span>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {/* ─── TEACHERS TAB ─────────────────────────────────────────────── */}
        {subTab === 'teachers' && (
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(240px, 290px) 1fr', gap: '14px', minHeight: 0, alignItems: 'start' }}>
            <div style={{ ...cardStyle, display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <input
                value={teacherQuery}
                onChange={(e) => setTeacherQuery(e.target.value)}
                placeholder="Search teacher name, ID, email…"
                style={{
                  background: 'rgba(0,0,0,0.35)',
                  border: '1px solid var(--glass-border)',
                  borderRadius: '8px',
                  padding: '8px 10px',
                  color: '#fff',
                  fontSize: '12px',
                }}
              />
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px', color: 'var(--text-dim)', cursor: 'pointer' }}>
                <input type="checkbox" checked={includeExitedTeachers} onChange={(e) => setIncludeExitedTeachers(e.target.checked)} />
                Include exited / retired staff
              </label>
              <div style={{ maxHeight: '520px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {teacherResults.map((t) => (
                  <button
                    key={t.id}
                    onClick={() => loadTeacherHistory(t.id)}
                    style={{
                      textAlign: 'left',
                      padding: '10px',
                      borderRadius: '9px',
                      cursor: 'pointer',
                      border: selectedTeacherId === t.id ? '1px solid #818cf8' : '1px solid var(--glass-border)',
                      background: selectedTeacherId === t.id ? 'rgba(129,140,248,0.14)' : 'rgba(255,255,255,0.02)',
                      color: '#fff',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                      <span style={{ fontSize: '12px', fontWeight: 700 }}>{t.name}</span>
                      <span style={{ fontSize: '9px', padding: '2px 6px', borderRadius: '999px', fontWeight: 700, ...statusBadgeStyle(t.employment_status) }}>
                        {t.employment_status || (t.is_active ? 'active' : 'exited')}
                      </span>
                    </div>
                    <div style={{ fontSize: '10px', color: 'var(--text-dim)', marginTop: '2px' }}>{t.id}</div>
                  </button>
                ))}
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', minWidth: 0 }}>
              {loadingTeacher ? (
                <div style={{ ...cardStyle, textAlign: 'center', padding: '40px', color: 'var(--text-dim)' }}>Loading teacher career history…</div>
              ) : !teacherHistory?.teacher ? (
                <div style={{ ...cardStyle, textAlign: 'center', padding: '48px', color: 'var(--text-dim)' }}>
                  Select any active or exited teacher to view their employment span, form-master tenure, subject averages per stint, and full mid-term reassignment history.
                </div>
              ) : (
                <>
                  <div style={cardStyle}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px' }}>
                      <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <h3 style={{ margin: 0, fontSize: '18px', fontWeight: 900, color: '#fff' }}>{teacherHistory.teacher.name}</h3>
                          <span style={{ fontSize: '10px', fontWeight: 800, padding: '2px 10px', borderRadius: '999px', textTransform: 'uppercase', ...statusBadgeStyle(teacherHistory.employment.status) }}>
                            {teacherHistory.employment.status}
                          </span>
                        </div>
                        <div style={{ fontSize: '12px', color: 'var(--text-dim)', marginTop: '4px' }}>
                          ID: <code>{teacherHistory.teacher.id}</code> · Hired: <strong style={{ color: '#e2e8f0' }}>{formatDate(teacherHistory.employment.hired_at)}</strong>
                          {teacherHistory.employment.exited_at && (
                            <> · Exited: <strong style={{ color: '#fb7185' }}>{formatDate(teacherHistory.employment.exited_at)}</strong> ({teacherHistory.employment.exit_reason || 'No reason noted'})</>
                          )}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', fontSize: '11px' }}>
                        <div style={{ padding: '8px 12px', borderRadius: '10px', background: 'rgba(129,140,248,0.1)' }}>
                          Terms Served: <strong style={{ color: '#a5b4fc', fontSize: '15px', marginLeft: '4px' }}>{teacherHistory.employment.terms_served}</strong>
                        </div>
                        <div style={{ padding: '8px 12px', borderRadius: '10px', background: 'rgba(56,189,248,0.1)' }}>
                          Classes: <strong style={{ color: '#38bdf8', fontSize: '15px', marginLeft: '4px' }}>{teacherHistory.employment.distinct_classes_count}</strong>
                        </div>
                        <div style={{ padding: '8px 12px', borderRadius: '10px', background: 'rgba(245,158,11,0.1)' }}>
                          Reassignments: <strong style={{ color: '#fbbf24', fontSize: '15px', marginLeft: '4px' }}>{teacherHistory.employment.reassignments_count}</strong>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Append-Only Assignment & Reassignment Timeline */}
                  <div style={cardStyle}>
                    <div style={{ fontSize: '13px', fontWeight: 800, color: '#fff', marginBottom: '10px' }}>
                      Assignment &amp; Mid-Term Reassignment Timeline (Append-Only)
                    </div>
                    {(teacherHistory.assignments || []).length === 0 ? (
                      <div style={{ fontSize: '12px', color: 'var(--text-dim)' }}>No assignment history recorded yet.</div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        {teacherHistory.assignments.map((a: any, idx: number) => (
                          <div
                            key={a.id || idx}
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              flexWrap: 'wrap',
                              gap: '8px',
                              padding: '10px 12px',
                              borderRadius: '10px',
                              borderLeft: `3px solid ${a.is_current ? '#10b981' : '#f59e0b'}`,
                              background: 'rgba(255,255,255,0.02)',
                            }}
                          >
                            <div>
                              <div style={{ fontSize: '12px', fontWeight: 700, color: '#fff' }}>
                                {a.role === 'form_master' ? '👑 Form Master' : `📘 ${a.subject || 'Subject'}`} — {a.class_label || a.class_name}
                              </div>
                              <div style={{ fontSize: '11px', color: 'var(--text-dim)' }}>
                                {a.term} {a.academic_session} · Reason: <em>{a.change_reason}</em> · {a.assigned_at ? formatDate(a.assigned_at) : '—'} → {a.ended_at ? formatDate(a.ended_at) : 'Present'}
                              </div>
                            </div>
                            <span style={{ fontSize: '10px', fontWeight: 700, padding: '2px 8px', borderRadius: '999px', background: a.is_current ? 'rgba(16,185,129,0.14)' : 'rgba(245,158,11,0.14)', color: a.is_current ? '#34d399' : '#fbbf24' }}>
                              {a.is_current ? 'Current Stint' : 'Reassigned / Closed'}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Form Master Tenure */}
                  {(teacherHistory.formMasterTenure || []).length > 0 && (
                    <div style={cardStyle}>
                      <div style={{ fontSize: '13px', fontWeight: 800, color: '#fff', marginBottom: '10px' }}>Form Master Tenure Outcomes</div>
                      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11px' }}>
                        <thead>
                          <tr style={{ color: 'var(--text-dim)', borderBottom: '1px solid var(--glass-border)', textAlign: 'left' }}>
                            <th style={{ padding: '6px' }}>Term</th>
                            <th style={{ padding: '6px' }}>Class</th>
                            <th style={{ padding: '6px' }}>Size</th>
                            <th style={{ padding: '6px' }}>Class Avg</th>
                            <th style={{ padding: '6px' }}>Pass Rate</th>
                            <th style={{ padding: '6px' }}>Att %</th>
                          </tr>
                        </thead>
                        <tbody>
                          {teacherHistory.formMasterTenure.map((fm: any, i: number) => (
                            <tr key={i} style={{ borderBottom: '1px solid rgba(255,255,255,0.04)' }}>
                              <td style={{ padding: '6px', color: '#e2e8f0' }}>{fm.label}</td>
                              <td style={{ padding: '6px', color: '#38bdf8', fontWeight: 700 }}>{fm.class_label}</td>
                              <td style={{ padding: '6px' }}>{fm.class_student_count}</td>
                              <td style={{ padding: '6px', color: '#34d399', fontWeight: 700 }}>{fm.class_average ?? '—'}%</td>
                              <td style={{ padding: '6px' }}>{fm.class_pass_rate ?? '—'}%</td>
                              <td style={{ padding: '6px' }}>{fm.class_avg_attendance_pct ?? '—'}%</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {/* Subject Teaching Stints Performance */}
                  {(teacherHistory.subjectStintsPerformance || []).length > 0 && (
                    <div style={cardStyle}>
                      <div style={{ fontSize: '13px', fontWeight: 800, color: '#fff', marginBottom: '10px' }}>Subject Performance Averages Per Stint</div>
                      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11px' }}>
                        <thead>
                          <tr style={{ color: 'var(--text-dim)', borderBottom: '1px solid var(--glass-border)', textAlign: 'left' }}>
                            <th style={{ padding: '6px' }}>Term</th>
                            <th style={{ padding: '6px' }}>Class</th>
                            <th style={{ padding: '6px' }}>Subject</th>
                            <th style={{ padding: '6px' }}>Students</th>
                            <th style={{ padding: '6px' }}>Mean</th>
                            <th style={{ padding: '6px' }}>Range</th>
                            <th style={{ padding: '6px' }}>Pass %</th>
                          </tr>
                        </thead>
                        <tbody>
                          {teacherHistory.subjectStintsPerformance.map((st: any, i: number) => (
                            <tr key={i} style={{ borderBottom: '1px solid rgba(255,255,255,0.04)' }}>
                              <td style={{ padding: '6px', color: '#e2e8f0' }}>{st.label}</td>
                              <td style={{ padding: '6px', color: 'var(--text-dim)' }}>{st.class_label}</td>
                              <td style={{ padding: '6px', color: '#fff', fontWeight: 700 }}>{st.subject}</td>
                              <td style={{ padding: '6px' }}>{st.student_count}</td>
                              <td style={{ padding: '6px', color: '#34d399', fontWeight: 700 }}>{st.mean_score ?? '—'}</td>
                              <td style={{ padding: '6px', color: 'var(--text-dim)' }}>{st.min_score ?? '—'} – {st.max_score ?? '—'}</td>
                              <td style={{ padding: '6px' }}>{st.pass_rate ?? '—'}%</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {/* ─── CLASSES TAB ──────────────────────────────────────────────── */}
        {subTab === 'classes' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div style={{ ...cardStyle, display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--text-dim)' }}>Cohort:</span>
              <select
                value={selectedClassKey}
                onChange={(e) => setSelectedClassKey(e.target.value)}
                style={{
                  background: 'rgba(10,14,46,0.9)',
                  border: '1px solid var(--glass-border)',
                  borderRadius: '8px',
                  color: '#fff',
                  padding: '6px 12px',
                  fontSize: '12px',
                }}
              >
                {(classCohort?.availableClasses || []).map((c: any) => (
                  <option key={`${c.class_name}||${c.class_arm || ''}`} value={`${c.class_name}||${c.class_arm || ''}`}>
                    {c.label || c.class_name} ({c.student_count} students)
                  </option>
                ))}
              </select>
              {classCohort?.cohort && (
                <div style={{ fontSize: '12px', color: 'var(--text-dim)', display: 'flex', gap: '14px', flexWrap: 'wrap' }}>
                  <span>Form Master: <strong style={{ color: '#e2e8f0' }}>{classCohort.cohort.form_teacher_name || '—'}</strong></span>
                  <span>Class Avg: <strong style={{ color: '#34d399' }}>{classCohort.cohort.class_average}%</strong></span>
                  <span>Pass Rate: <strong style={{ color: '#38bdf8' }}>{classCohort.cohort.pass_rate}%</strong></span>
                  <span>Attendance: <strong style={{ color: '#06b6d4' }}>{classCohort.cohort.avg_attendance_pct}%</strong></span>
                  <span>Collection: <strong style={{ color: '#fbbf24' }}>{classCohort.cohort.collection_rate}%</strong></span>
                </div>
              )}
            </div>

            {loadingClass ? (
              <div style={{ ...cardStyle, textAlign: 'center', padding: '40px', color: 'var(--text-dim)' }}>Loading class cohort…</div>
            ) : !classCohort?.cohort ? (
              <div style={{ ...cardStyle, textAlign: 'center', padding: '40px', color: 'var(--text-dim)' }}>No class cohorts available for this term.</div>
            ) : (
              <>
                <div style={cardStyle}>
                  <div style={{ fontSize: '13px', fontWeight: 800, color: '#fff', marginBottom: '10px' }}>
                    Ranked Roster ({(classCohort.roster || []).length}) — Click any student for longitudinal profile
                  </div>
                  <div style={{ overflowX: 'auto' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                      <thead>
                        <tr style={{ color: 'var(--text-dim)', borderBottom: '1px solid var(--glass-border)', textAlign: 'left' }}>
                          <th style={{ padding: '6px' }}>Pos</th>
                          <th style={{ padding: '6px' }}>Student</th>
                          <th style={{ padding: '6px' }}>Status</th>
                          <th style={{ padding: '6px' }}>Avg</th>
                          <th style={{ padding: '6px' }}>Att %</th>
                          <th style={{ padding: '6px' }}>CBT</th>
                          <th style={{ padding: '6px' }}>Balance</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(classCohort.roster || []).map((r: any) => (
                          <tr
                            key={r.student_id}
                            onClick={() => jumpToStudent(r.student_id)}
                            style={{ borderBottom: '1px solid rgba(255,255,255,0.04)', cursor: 'pointer' }}
                          >
                            <td style={{ padding: '7px 6px', fontWeight: 800, color: '#fbbf24' }}>{r.class_position ?? '—'}</td>
                            <td style={{ padding: '7px 6px', color: '#38bdf8', fontWeight: 700 }}>{r.name}</td>
                            <td style={{ padding: '7px 6px' }}>
                              <span style={{ fontSize: '9px', fontWeight: 700, padding: '2px 7px', borderRadius: '999px', ...statusBadgeStyle(r.current_enrollment_status) }}>
                                {r.current_enrollment_status}
                              </span>
                            </td>
                            <td style={{ padding: '7px 6px', color: '#34d399', fontWeight: 700 }}>{r.average_score}%</td>
                            <td style={{ padding: '7px 6px' }}>{r.attendance_pct}%</td>
                            <td style={{ padding: '7px 6px', color: '#a78bfa' }}>{r.cbt_exams_taken > 0 ? `${r.cbt_avg_pct}%` : '—'}</td>
                            <td style={{ padding: '7px 6px', color: r.closing_balance > 0 ? '#fb7185' : '#34d399' }}>
                              {formatNaira(r.closing_balance)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {(classCohort.feeStructure || []).length > 0 && (
                  <div style={cardStyle}>
                    <div style={{ fontSize: '13px', fontWeight: 800, color: '#fff', marginBottom: '8px' }}>Frozen Fee Structure Snapshot</div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                      {classCohort.feeStructure.map((f: any, i: number) => (
                        <div key={i} style={{ padding: '8px 12px', borderRadius: '8px', background: 'rgba(255,255,255,0.03)', border: '1px solid var(--glass-border)', fontSize: '11px' }}>
                          <strong style={{ color: '#e2e8f0' }}>{f.item_name}:</strong> <span style={{ color: '#fbbf24', fontWeight: 700 }}>{formatNaira(f.amount)}</span>
                          {f.is_optional ? <span style={{ color: 'var(--text-dim)' }}> (optional)</span> : null}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* ─── LEGACY ARCHIVES TAB ──────────────────────────────────────── */}
        {subTab === 'legacy' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {archiveFeedback && (
              <div
                style={{
                  padding: '10px 14px',
                  borderRadius: '10px',
                  fontSize: '12px',
                  background: archiveFeedback.type === 'ok' ? 'rgba(16,185,129,0.12)' : 'rgba(244,63,94,0.12)',
                  border: `1px solid ${archiveFeedback.type === 'ok' ? 'rgba(16,185,129,0.4)' : 'rgba(244,63,94,0.4)'}`,
                  color: archiveFeedback.type === 'ok' ? '#34d399' : '#fb7185',
                }}
              >
                {archiveFeedback.msg}
              </div>
            )}

            <div style={cardStyle}>
              <div style={{ fontSize: '13px', fontWeight: 800, color: '#fbbf24', marginBottom: '10px' }}>
                Unarchived Legacy Terms ({legacyTerms.length})
              </div>
              {legacyTerms.length === 0 ? (
                <div style={{ fontSize: '12px', color: 'var(--text-dim)' }}>All historical terms with records are cleanly archived!</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                  {legacyTerms.map((lt) => {
                    const key = `${lt.academic_session}||${lt.term}`;
                    const draft = backfillDrafts[key] || { start: '', end: '', next: '', days: '' };
                    const setField = (field: 'start' | 'end' | 'next' | 'days', val: string) =>
                      setBackfillDrafts((prev) => ({ ...prev, [key]: { ...draft, [field]: val } }));
                    return (
                      <div key={key} style={{ padding: '12px', borderRadius: '10px', background: 'rgba(245,158,11,0.05)', border: '1px solid rgba(245,158,11,0.25)' }}>
                        <div style={{ fontSize: '13px', fontWeight: 800, color: '#fff', marginBottom: '6px' }}>
                          {lt.academic_session} — {lt.term}
                        </div>
                        <div style={{ fontSize: '11px', color: 'var(--text-dim)', marginBottom: '10px' }}>
                          Detected rows: {Object.entries(lt.counts || {}).map(([k, v]) => `${k}: ${v}`).join(' · ') || 'none'}
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '8px', alignItems: 'end' }}>
                          <label style={{ fontSize: '10px', color: 'var(--text-dim)' }}>
                            Start Date
                            <input type="date" value={draft.start} onChange={(e) => setField('start', e.target.value)} style={{ display: 'block', width: '100%', marginTop: '3px', padding: '5px', borderRadius: '6px', background: 'rgba(0,0,0,0.35)', border: '1px solid var(--glass-border)', color: '#fff' }} />
                          </label>
                          <label style={{ fontSize: '10px', color: 'var(--text-dim)' }}>
                            End Date
                            <input type="date" value={draft.end} onChange={(e) => setField('end', e.target.value)} style={{ display: 'block', width: '100%', marginTop: '3px', padding: '5px', borderRadius: '6px', background: 'rgba(0,0,0,0.35)', border: '1px solid var(--glass-border)', color: '#fff' }} />
                          </label>
                          <label style={{ fontSize: '10px', color: 'var(--text-dim)' }}>
                            Next Resumption
                            <input type="date" value={draft.next} onChange={(e) => setField('next', e.target.value)} style={{ display: 'block', width: '100%', marginTop: '3px', padding: '5px', borderRadius: '6px', background: 'rgba(0,0,0,0.35)', border: '1px solid var(--glass-border)', color: '#fff' }} />
                          </label>
                          <label style={{ fontSize: '10px', color: 'var(--text-dim)' }}>
                            Days Open
                            <input type="number" min={0} placeholder="auto" value={draft.days} onChange={(e) => setField('days', e.target.value)} style={{ display: 'block', width: '100%', marginTop: '3px', padding: '5px', borderRadius: '6px', background: 'rgba(0,0,0,0.35)', border: '1px solid var(--glass-border)', color: '#fff' }} />
                          </label>
                          <button
                            disabled={backfillBusyKey === key}
                            onClick={() => handleBackfillSubmit(lt.academic_session, lt.term)}
                            className="primary-btn"
                            style={{ padding: '7px 14px', fontSize: '11px' }}
                          >
                            {backfillBusyKey === key ? 'Locking…' : '🔒 Lock & Archive'}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div style={cardStyle}>
              <div style={{ fontSize: '13px', fontWeight: 800, color: '#fff', marginBottom: '10px' }}>
                Term Calendar Registry ({allCalendars.length})
              </div>
              {allCalendars.length === 0 ? (
                <div style={{ fontSize: '12px', color: 'var(--text-dim)' }}>No term calendars registered yet.</div>
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11px' }}>
                    <thead>
                      <tr style={{ color: 'var(--text-dim)', borderBottom: '1px solid var(--glass-border)', textAlign: 'left' }}>
                        <th style={{ padding: '6px' }}>Session</th>
                        <th style={{ padding: '6px' }}>Term</th>
                        <th style={{ padding: '6px' }}>Dates</th>
                        <th style={{ padding: '6px' }}>Next Resumption</th>
                        <th style={{ padding: '6px' }}>Status</th>
                        <th style={{ padding: '6px' }}>SHA-256 Hash</th>
                      </tr>
                    </thead>
                    <tbody>
                      {allCalendars.map((c) => (
                        <tr key={`${c.academic_session}||${c.term}`} style={{ borderBottom: '1px solid rgba(255,255,255,0.04)' }}>
                          <td style={{ padding: '6px', color: '#e2e8f0', fontWeight: 700 }}>{c.academic_session}</td>
                          <td style={{ padding: '6px', color: '#e2e8f0' }}>{c.term}</td>
                          <td style={{ padding: '6px', color: 'var(--text-dim)' }}>{c.term_start_date || '—'} → {c.term_end_date || '—'}</td>
                          <td style={{ padding: '6px', color: 'var(--text-dim)' }}>{c.next_resumption_date || c.resumption_date || '—'}</td>
                          <td style={{ padding: '6px' }}>
                            <span style={{ fontSize: '10px', fontWeight: 700, padding: '2px 7px', borderRadius: '999px', background: c.is_closed === 1 ? 'rgba(56,189,248,0.14)' : 'rgba(16,185,129,0.14)', color: c.is_closed === 1 ? '#38bdf8' : '#34d399' }}>
                              {c.is_closed === 1 ? (c.is_legacy_backfill ? 'Closed (Legacy)' : 'Closed') : 'Open'}
                            </span>
                          </td>
                          <td style={{ padding: '6px', fontFamily: 'monospace', color: 'var(--text-dim)' }}>
                            {c.snapshot_hash ? `${String(c.snapshot_hash).slice(0, 14)}…` : '—'}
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
      </div>
    </div>
  );
}

export default AnalyticsDashboard;
