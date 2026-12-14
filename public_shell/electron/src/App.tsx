import React, { useState, useEffect } from "react";
import { NavSidebar } from "./components/NavSidebar";
import { HelpDrawer } from "./components/HelpDrawer";
import { SetupGuideDrawer } from "./components/SetupGuideDrawer";
import { LicenseLockScreen, LockReason } from "./components/LicenseLockScreen";
import { useLicense } from "./hooks/useLicense";
import { useIdentity } from "./hooks/useIdentity";
import { FinancialHub } from "./views/FinancialHub";
import { ExamClearance } from "./views/ExamClearance";
import { CbtArena } from "./views/CbtArena";
import { NexusPulse } from "./views/NexusPulse";
import { NexusScholar } from "./views/NexusScholar";
import { About } from "./views/About";
import { Settings } from "./views/Settings";
import { Dashboard } from "./views/Dashboard";
import { Teachers } from "./views/Teachers";
import { Students } from "./views/Students";
import Classes from "./views/Classes";
import { Attendance } from "./views/Attendance";
import { SyncHub } from "./views/SyncHub";
import { PrintHub } from "./views/PrintHub";
import { ResultStudio } from "./views/ResultStudio";
import { SovereignPortal } from "./views/SovereignPortal";
import { PortalContent } from "./views/PortalContent";
import { LiveQuiz } from "./views/LiveQuiz";
import { AnalyticsDashboard } from "./views/AnalyticsDashboard";
import { NotesMarketplace } from "./views/NotesMarketplace";
import { SkillMastery } from "./views/SkillMastery";
import UpdateBanner from "./components/UpdateBanner";
import FeePulseBanner from "./components/FeePulseBanner";
import { VersionUpdateModal, type VersionUpdateInfo } from "./components/VersionUpdateModal";

class ViewErrorBoundary extends React.Component<
  { children: React.ReactNode; onReset: () => void },
  { hasError: boolean; error: Error | null }
> {
  constructor(props: any) {
    super(props);
    this.state = { hasError: false, error: null };
  }
  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error };
  }
  componentDidCatch(error: Error, errorInfo: any) {
    console.error("[ViewErrorBoundary] View caught an error:", error, errorInfo);
  }
  render() {
    if (this.state.hasError) {
      return (
        <div style={{
          padding: '40px',
          color: '#ff6b6b',
          textAlign: 'center',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100%'
        }}>
          <div style={{ fontSize: '48px', marginBottom: '16px' }}>⚠️</div>
          <h2 style={{ fontSize: '20px', fontWeight: 800, color: '#fff', marginBottom: '8px' }}>
            View Error
          </h2>
          <p style={{ color: '#94a3b8', fontSize: '13px', maxWidth: '500px', marginBottom: '20px' }}>
            {this.state.error?.message || 'An unexpected error occurred while loading this view.'}
          </p>
          <button
            onClick={() => {
              this.setState({ hasError: false, error: null });
              this.props.onReset();
            }}
            className="primary-btn"
            style={{ padding: '8px 20px', fontSize: '12px' }}
          >
            ← Return to Dashboard
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function App() {
  const [activeTab, setActiveTab] = useState<string>(() => {
    return localStorage.getItem("nexus_nav_activeTab") || "dashboard";
  });
  const [tabHistory, setTabHistory] = useState<string[]>(["dashboard"]);
  const [historyIndex, setHistoryIndex] = useState<number>(0);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState<boolean>(() => {
    return localStorage.getItem("nexus_nav_collapsed") === "true";
  });
  const [isHelpOpen, setIsHelpOpen] = useState<boolean>(false);
  const [isGuideOpen, setIsGuideOpen] = useState<boolean>(false);
  const [guideModule, setGuideModule] = useState<string>("");

  // ── Version Update Notification State ─────────────────────────────────────
  const [availableUpdate, setAvailableUpdate] = useState<VersionUpdateInfo | null>(null);

  React.useEffect(() => {
    const checkUpdate = async () => {
      try {
        const snoozedUntil = parseInt(localStorage.getItem('nexus_update_snoozed_until') || '0', 10);
        if (Date.now() < snoozedUntil) {
          return;
        }

        if ((window as any).electronAPI?.invoke) {
          const updateRes = await (window as any).electronAPI.invoke('system:check-version-update');
          if (updateRes && updateRes.has_update) {
            setAvailableUpdate(updateRes);
          }
        }
      } catch (err) {
        console.warn('[VersionUpdate] Check failed on mount:', err);
      }
    };
    const timer = setTimeout(checkUpdate, 2500);
    return () => clearTimeout(timer);
  }, []);

  const [platform, setPlatform] = useState<string>('darwin');
  const [showActivationBanner, setShowActivationBanner] = useState<boolean>(true);
  const [showGraceBanner, setShowGraceBanner] = useState<boolean>(true);

  React.useEffect(() => {
    if (window.nexusAPI?.getPlatform) {
      window.nexusAPI.getPlatform().then((p: string) => {
        setPlatform(p);
      });
    }
  }, []);

  const [quotaStatus, setQuotaStatus] = useState<any>(null);
  const [enforcementModalData, setEnforcementModalData] = useState<any>(null);

  const fetchQuota = async () => {
    try {
      if ((window as any).nexusAPI?.getQuotaStatus) {
        const res = await (window as any).nexusAPI.getQuotaStatus();
        setQuotaStatus(res);
      }
    } catch (_) {}
  };

  React.useEffect(() => {
    fetchQuota();
  }, []);

  React.useEffect(() => {
    if (window.nexusAPI?.onShowUpgradeModal) {
      window.nexusAPI.onShowUpgradeModal((data: any) => {
        setEnforcementModalData(data);
      });
    }
  }, []);

  // ── License enforcement ───────────────────────────────────────────────────
  const { license, loading: licenseLoading, refreshLicense } = useLicense();
  const isLicenseLocked = license?.locked === true;
  const lockReason: LockReason =
    (license?.server_revoked ? 'server_revoked' : license?.reason) as LockReason
    ?? 'tampered';

  React.useEffect(() => {
    (window as any).showModuleSetupGuide = (moduleName: string) => {
      setGuideModule(moduleName);
      setIsGuideOpen(true);
    };
  }, []);

  const { identity } = useIdentity();
  const schoolName = identity?.name || "Nexus School OS";

  // ── Signal to main process that the React app is fully mounted ────────────
  // This must fire AFTER licenseLoading is false (app shell is rendering) so
  // that any IPC events sent in response (e.g. auto-start bot sendStatus)
  // are received by a mounted renderer with active listeners.
  const uiReadySent = React.useRef(false);
  React.useEffect(() => {
    if (!licenseLoading && !uiReadySent.current) {
      uiReadySent.current = true;
      if ((window as any).electronAPI?.uiReady) {
        (window as any).electronAPI.uiReady();
      }
    }
  }, [licenseLoading]);

  // ── Focus recovery hook for Windows Electron input freeze ───────────────
  React.useEffect(() => {
    const handleFocusRecovery = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        if ((window as any).nexusAPI?.ensureFocus) {
          (window as any).nexusAPI.ensureFocus();
        } else if ((window as any).electronAPI?.ensureFocus) {
          (window as any).electronAPI.ensureFocus();
        }
      }
    };

    const handleWindowFocus = () => {
      if ((window as any).nexusAPI?.ensureFocus) {
        (window as any).nexusAPI.ensureFocus();
      } else if ((window as any).electronAPI?.ensureFocus) {
        (window as any).electronAPI.ensureFocus();
      }
    };

    document.addEventListener('focusin', handleFocusRecovery, true);
    document.addEventListener('click', handleFocusRecovery, true);
    window.addEventListener('focus', handleWindowFocus);
    return () => {
      document.removeEventListener('focusin', handleFocusRecovery, true);
      document.removeEventListener('click', handleFocusRecovery, true);
      window.removeEventListener('focus', handleWindowFocus);
    };
  }, []);

  React.useEffect(() => {
    const handleNav = (e: any) => {
      if (e.detail?.tab) {
        navigateTo(e.detail.tab);
      }
    };
    window.addEventListener('nexus:navigate-tab', handleNav);
    return () => window.removeEventListener('nexus:navigate-tab', handleNav);
  }, []);

  const navigateTo = (tab: string, pushToHistory = true) => {
    setActiveTab(tab);
    localStorage.setItem("nexus_nav_activeTab", tab);
    fetchQuota();

    if (pushToHistory) {
      const newHistory = tabHistory.slice(0, historyIndex + 1);
      newHistory.push(tab);
      setTabHistory(newHistory);
      setHistoryIndex(newHistory.length - 1);
    }
  };
  React.useEffect(() => {
    const handleNav = (e: Event) => {
      const customEvent = e as CustomEvent;
      if (customEvent.detail) {
        navigateTo(customEvent.detail, true);
      }
    };
    window.addEventListener('nexus-nav', handleNav);
    return () => window.removeEventListener('nexus-nav', handleNav);
  }, [tabHistory, historyIndex]);
  const navigateBack = () => {
    if (historyIndex > 0) {
      const idx = historyIndex - 1;
      setHistoryIndex(idx);
      setActiveTab(tabHistory[idx]);
      localStorage.setItem("nexus_nav_activeTab", tabHistory[idx]);
    }
  };

  const navigateForward = () => {
    if (historyIndex < tabHistory.length - 1) {
      const idx = historyIndex + 1;
      setHistoryIndex(idx);
      setActiveTab(tabHistory[idx]);
      localStorage.setItem("nexus_nav_activeTab", tabHistory[idx]);
    }
  };

  const renderActiveView = () => {
    switch (activeTab) {
      case "dashboard":
        return <Dashboard onTabChange={(tab) => navigateTo(tab, true)} />;
      case "teachers":
        return <Teachers />;
      case "students":
        return <Students />;
      case "classes":
        return <Classes />;
      case "attendance":
        return <Attendance />;
      case "sync":
        return <SyncHub />;
      case "printhub":
        return <PrintHub onTabChange={(tab) => navigateTo(tab, true)} />;
      case "result-studio":
        return <ResultStudio />;
      case "portal":
        return <SovereignPortal />;
      case "portal-content":
        return <PortalContent />;
      case "fees":
        return <FinancialHub />;
      case "cbt":
        return <CbtArena onOpenHelp={() => setIsHelpOpen(true)} />;
      case "pulse":
        return <NexusPulse />;
      case "scholar":
        return <NexusScholar />;
      case "about":
        return <About onTabChange={(tab) => navigateTo(tab, true)} />;
      case "settings":
        return <Settings onTabChange={(tab) => navigateTo(tab, true)} />;
      case "live-quiz":
        return <LiveQuiz />;
      case "analytics":
        return <AnalyticsDashboard onOpenHelp={() => setIsHelpOpen(true)} />;
      case "notes-marketplace":
        return <NotesMarketplace />;
      case "skill-mastery":
        return <SkillMastery />;
      default:
        return (
          <div className="flex-1 flex flex-col items-center justify-center text-center p-8 border border-dashed border-nexus-border rounded-2xl bg-nexus-panel/40 animate-in fade-in duration-300">
            <span className="text-4xl mb-4">🏗️</span>
            <h2 className="text-2xl font-bold text-white mb-2 uppercase tracking-wide">
              {activeTab} Page
            </h2>
            <p className="text-nexus-text-dim max-w-md text-sm leading-relaxed">
              This component is part of the Phase 2 view migration backlog. It
              will be loaded natively from the legacy template interface until
              fully ported to React.
            </p>
          </div>
        );
    }
  };

  // ── Three mutually exclusive render paths ────────────────────────────────
  // The app shell is NEVER in the DOM while loading or locked.
  // This eliminates any flash regardless of IPC timing or React batching.

  // 1. Loading — dark screen matching the BrowserWindow backgroundColor
  if (licenseLoading) {
    return (
      <div style={{
        position: 'fixed', inset: 0,
        background: '#0A0E2E',
        zIndex: 99999,
      }} />
    );
  }

  // 2. Locked — only the lock screen, nothing else in the DOM
  if (isLicenseLocked) {
    return (
      <LicenseLockScreen
        reason={lockReason}
        message={license?.message}
      />
    );
  }

  const showBanner = ((license?.in_grace || license?.server_revoked) && showGraceBanner);
  const showInstallmentBanner = Boolean(
    (license as any)?.installment_in_grace ||
    (identity as any)?.contractStatus === 'MATURED_IN_GRACE' ||
    (identity as any)?.contract_status === 'MATURED_IN_GRACE'
  );

  // 3. Valid license — full app
  return (
    <>
      <div className="background-glow"></div>

      {/* Activation Banner removed — enforcement suspended in v1.0.78 */}

      {/* ── Marketer Demo Mode Banner ── */}
      {license?.is_demo && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, zIndex: 9100,
          background: 'linear-gradient(90deg, #7f1d1d, #991b1b)',
          borderBottom: '1px solid rgba(252, 165, 165, 0.35)',
          padding: '6px 20px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '12px',
          height: '32px', boxSizing: 'border-box', fontSize: '11px', color: '#fee2e2', fontWeight: 700, letterSpacing: '0.03em'
        }}>
          <span>🧪 MARKETER DEMO BUILD — MAX 15 STUDENTS · 5 TEACHERS · 2 MOBILE DEVICES · PDFS WATERMARKED</span>
          {license.demo_expires_at && (
            <span style={{ opacity: 0.85, fontWeight: 500 }}>
              (Expires {new Date(license.demo_expires_at).toLocaleDateString()})
            </span>
          )}
        </div>
      )}

      {/* ── Grace Period / Revocation Warning Banner ── */}
      {!license?.needs_activation && (license?.in_grace || license?.server_revoked) && showGraceBanner && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, zIndex: 9000,
          background: 'linear-gradient(90deg, #3d2900, #1f1500)',
          borderBottom: '1px solid rgba(255, 179, 0, 0.3)',
          padding: '10px 20px', display: 'flex', alignItems: 'center', gap: '12px',
          height: '40px', boxSizing: 'border-box'
        }}>
          <span style={{ fontSize: '15px' }}>⚠️</span>
          <p style={{ color: '#ffe0a0', fontSize: '12px', margin: 0, flex: 1 }}>
            {license?.server_revoked ? (
              <><strong>Server Warning</strong> — Your license has been flagged by the server. Please contact support.</>
            ) : (
              <><strong>Grace period active</strong> — Your current term has ended. Please renew before the grace window expires.</>
            )}
          </p>
          {!license?.server_revoked && (
            <button
              onClick={async () => {
                const res = await window.nexusAPI?.license?.activateOnline?.();
                if (res && res.ok) {
                  window.location.reload();
                }
              }}
              style={{
                background: '#FFB300', color: '#1a0e00', border: 'none',
                borderRadius: '6px', padding: '4px 12px', cursor: 'pointer',
                fontSize: '11px', fontWeight: 700, whiteSpace: 'nowrap'
              }}
            >
              Renew Now →
            </button>
          )}
          <button
            onClick={() => setShowGraceBanner(false)}
            style={{ background: 'transparent', border: 'none', color: 'rgba(255, 255, 255, 0.4)', cursor: 'pointer', fontSize: '18px', padding: '0 4px', lineHeight: 1 }}
          >
            ×
          </button>
        </div>
      )}

      {/* ── Installment Balance Grace Period Warning Banner ── */}
      {showInstallmentBanner && (
        <div style={{
          position: 'fixed',
          top: showBanner ? '40px' : '0px',
          left: 0, right: 0, zIndex: 9000,
          background: 'linear-gradient(90deg, #3d2500, #1f1200)',
          borderBottom: '1px solid rgba(245, 158, 11, 0.4)',
          padding: '10px 20px', display: 'flex', alignItems: 'center', gap: '12px',
          height: '40px', boxSizing: 'border-box'
        }}>
          <span style={{ fontSize: '15px' }}>⚠️</span>
          <p style={{ color: '#fbbf24', fontSize: '12px', margin: 0, flex: 1 }}>
            <strong>Installment Balance Due</strong> — Cloud sync will be suspended upon grace period expiration.
          </p>
          <button
            onClick={() => {
              const slug = (identity as any)?.portalSlug || (identity as any)?.slug;
              const url = slug
                ? `https://${slug}.nexusos.com.ng/admin/billing/settle-balance`
                : 'https://crestmont.nexusos.com.ng/admin/billing/settle-balance';
              if (window.nexusAPI?.openExternal) {
                window.nexusAPI.openExternal(url);
              } else {
                window.open(url, '_blank');
              }
            }}
            style={{
              background: '#f59e0b', color: '#000', border: 'none',
              borderRadius: '6px', padding: '4px 12px', cursor: 'pointer',
              fontSize: '11px', fontWeight: 700, whiteSpace: 'nowrap'
            }}
          >
            Pay Balance Online →
          </button>
        </div>
      )}

      {/* Unactivated Warning Banner removed — enforcement suspended in v1.0.78 */}

      {/* ── Quota Warning Banner ── */}
      {quotaStatus && quotaStatus.overQuota && (
        <div style={{
          position: 'fixed',
          top: `${((showBanner ? 1 : 0) + (showInstallmentBanner ? 1 : 0)) * 40}px`,
          left: 0, right: 0, zIndex: 9000,
          background: quotaStatus.quotaEnforced
            ? 'linear-gradient(90deg, #8b0000, #4a0000)'
            : 'linear-gradient(90deg, #b8860b, #996515)',
          borderBottom: quotaStatus.quotaEnforced
            ? '1px solid rgba(255, 68, 68, 0.4)'
            : '1px solid rgba(255, 170, 0, 0.4)',
          padding: '10px 20px', display: 'flex', alignItems: 'center', gap: '12px',
          height: '40px', boxSizing: 'border-box'
        }}>
          <span style={{ fontSize: '15px' }}>{quotaStatus.quotaEnforced ? '🚫' : '⚠️'}</span>
          <p style={{ color: '#fff', fontSize: '12px', margin: 0, flex: 1 }}>
            {quotaStatus.quotaEnforced ? (
              <><strong>Quota Exceeded</strong> — Your license covers {quotaStatus.cap} students but {quotaStatus.enrolled} are enrolled. Gated features are paused.</>
            ) : (
              <><strong>License Quota Warning</strong> — {quotaStatus.enrolled} students enrolled vs {quotaStatus.cap} licensed. New student registration is paused. Grace period ends in {quotaStatus.graceDays - quotaStatus.daysSinceGrace} days.</>
            )}
          </p>
          <button
            onClick={() => {
              if (window.nexusAPI?.openExternal) {
                window.nexusAPI.openExternal('https://nexusos.com.ng/portal');
              } else {
                window.open('https://nexusos.com.ng/portal', '_blank');
              }
            }}
            style={{
              background: '#fff', color: quotaStatus.quotaEnforced ? '#8b0000' : '#8b5e3c', border: 'none',
              borderRadius: '6px', padding: '4px 12px', cursor: 'pointer',
              fontSize: '11px', fontWeight: 700, whiteSpace: 'nowrap'
            }}
          >
            Upgrade Quota →
          </button>
        </div>
      )}

      <div
        className={`app-shell ${isSidebarCollapsed ? "sidebar-collapsed" : ""} flex h-screen w-screen overflow-hidden text-nexus-text font-inter select-none`}
        style={{ paddingTop: `${((showBanner ? 1 : 0) + (showInstallmentBanner ? 1 : 0) + (quotaStatus && quotaStatus.overQuota ? 1 : 0)) * 40}px` }}
      >
        {/* Sidebar Layout */}
        <NavSidebar
          activeTab={activeTab}
          onTabChange={(tab) => navigateTo(tab, true)}
          isCollapsed={isSidebarCollapsed}
          onOpenHelp={() => setIsHelpOpen(true)}
        />

        {/* Main Content Area */}
        <main className="main-content">
          {/* Custom titlebar: toggle | school name | drag | nav arrows | win controls */}
          <div className="main-titlebar" id="main-titlebar">
            {/* Sidebar collapse toggle */}
            <button
              className="sidebar-toggle-btn"
              id="sidebar-toggle-btn"
              title="Toggle Sidebar"
              onClick={() => setIsSidebarCollapsed(!isSidebarCollapsed)}
            >
              {isSidebarCollapsed ? (
                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                  <path d="M6 3l5 5-5 5" stroke="currentColor" strokeWidth="1.8"
                    fill="none" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                  <rect x="1" y="3" width="14" height="1.5" rx="0.75" />
                  <rect x="1" y="7.25" width="14" height="1.5" rx="0.75" />
                  <rect x="1" y="11.5" width="14" height="1.5" rx="0.75" />
                </svg>
              )}
            </button>

            {/* School Name */}
            <span className="titlebar-school-name" id="titlebar-school-name">
              {schoolName}
            </span>

            {/* Drag region fills remaining space */}
            <div className="titlebar-drag-region" />

            {/* Back/Forward Nav */}
            <div className="titlebar-nav">
              <button className="titlebar-nav-btn" id="btn-back" title="Go Back"
                disabled={historyIndex <= 0} onClick={navigateBack}>←</button>
              <button className="titlebar-nav-btn" id="btn-forward" title="Go Forward"
                disabled={historyIndex >= tabHistory.length - 1} onClick={navigateForward}>→</button>
            </div>

            {/* Win/Linux custom window controls */}
            {platform !== 'darwin' && (
              <div className="win-controls" id="win-controls">
                <button
                  type="button"
                  className="win-btn win-minimize"
                  onClick={() => window.nexusAPI?.winMinimize?.()}
                  title="Minimize"
                >
                  &#8722;
                </button>
                <button
                  type="button"
                  className="win-btn win-maximize"
                  onClick={() => window.nexusAPI?.winMaximize?.()}
                  title="Maximize"
                >
                  &#9633;
                </button>
                <button
                  type="button"
                  className="win-btn win-close"
                  onClick={() => window.nexusAPI?.winClose?.()}
                  title="Close"
                >
                  &#10005;
                </button>
              </div>
            )}
          </div>

          {/* View container */}
          <div className="view active">
            <ViewErrorBoundary key={activeTab} onReset={() => navigateTo('dashboard', true)}>
              {renderActiveView()}
            </ViewErrorBoundary>
          </div>
        </main>
      </div>

      {/* Reusable right slide-in Help Drawer */}
      <HelpDrawer isOpen={isHelpOpen} onClose={() => setIsHelpOpen(false)} activeTab={activeTab} />

      {/* Reusable right slide-in Setup Guide Drawer */}
      <SetupGuideDrawer isOpen={isGuideOpen} onClose={() => setIsGuideOpen(false)} moduleName={guideModule} />

      {/* OTA Update Banner */}
      <UpdateBanner />

      {/* Fee Pulse Real-time Progress & Audit Banner */}
      <FeePulseBanner onNavigateToReports={() => navigateTo('fees')} />

      {/* Version Update Modal Overlay */}
      {availableUpdate && (
        <VersionUpdateModal
          update={availableUpdate}
          onClose={() => setAvailableUpdate(null)}
        />
      )}

      {/* Quota Enforcement Modal Overlay */}
      {enforcementModalData && (
        <QuotaEnforcementModal
          data={enforcementModalData}
          onClose={() => setEnforcementModalData(null)}
          onImportSuccess={async () => {
            await refreshLicense();
            await fetchQuota();
            setEnforcementModalData(null);
          }}
        />
      )}
    </>
  );
}

interface QuotaEnforcementModalProps {
  data: {
    enrolled: number;
    cap: number;
    daysSinceGrace: number;
  };
  onClose: () => void;
  onImportSuccess: () => void;
}

export function QuotaEnforcementModal({ data, onClose, onImportSuccess }: QuotaEnforcementModalProps) {
  const [importing, setImporting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const handleImport = async () => {
    setImporting(true);
    setErrorMsg('');
    try {
      const res = await (window.nexusAPI as any)?.license?.importFile?.();
      if (res?.ok) {
        onImportSuccess();
      } else if (res?.reason !== 'cancelled') {
        setErrorMsg(res?.reason || 'Import failed.');
      }
    } catch (err: any) {
      setErrorMsg(err.message || 'Unexpected error.');
    } finally {
      setImporting(false);
    }
  };

  return (
    <div style={{
      position: 'fixed', inset: 0,
      background: 'rgba(5, 7, 18, 0.95)',
      backdropFilter: 'blur(24px)', WebkitBackdropFilter: 'blur(24px)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      zIndex: 10000, padding: '24px',
      fontFamily: "'Inter', sans-serif"
    }}>
      <div style={{
        width: '100%', maxWidth: '520px',
        background: 'rgba(15, 23, 42, 0.65)',
        border: '1px solid rgba(239, 68, 68, 0.3)',
        borderRadius: '24px', padding: '36px',
        boxShadow: '0 24px 64px rgba(0,0,0,0.8), 0 0 40px rgba(239, 68, 68, 0.08)',
        color: '#fff', textAlign: 'center',
        margin: 'auto'
      }}>
        <div style={{ fontSize: '56px', marginBottom: '20px' }}>🔒</div>
        <h3 style={{ fontSize: '22px', fontWeight: 800, margin: '0 0 12px', color: '#ff6b6b' }}>
          Feature Paused — Quota Exceeded
        </h3>
        <p style={{ fontSize: '13.5px', color: '#94a3b8', lineHeight: '1.65', margin: '0 0 24px' }}>
          This feature is currently locked because your database contains <strong>{data.enrolled}</strong> enrolled students, but your active license quota is limited to <strong>{data.cap}</strong>. 
          <br /><br />
          Quota has been exceeded for <strong>{data.daysSinceGrace} days</strong>. All existing school records remain completely safe and viewable, but transactional actions are paused.
        </p>

        {errorMsg && (
          <div style={{
            background: 'rgba(239, 68, 68, 0.1)', border: '1px solid rgba(239, 68, 68, 0.3)',
            borderRadius: '8px', padding: '10px', fontSize: '12px', color: '#f87171',
            marginBottom: '16px'
          }}>
            ⚠️ {errorMsg}
          </div>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <button
            onClick={() => {
              if (window.nexusAPI?.openExternal) {
                window.nexusAPI.openExternal('https://nexusos.com.ng/portal');
              } else {
                window.open('https://nexusos.com.ng/portal', '_blank');
              }
            }}
            style={{
              background: 'linear-gradient(135deg, #ff6b6b 0%, #ee5253 100%)',
              color: '#fff', border: 'none', borderRadius: '12px',
              padding: '12px 24px', fontSize: '13px', fontWeight: 700,
              cursor: 'pointer', boxShadow: '0 4px 12px rgba(239, 107, 107, 0.25)'
            }}
          >
            🚀 Request Quota Upgrade →
          </button>
          
          <button
            onClick={handleImport}
            disabled={importing}
            style={{
              background: 'rgba(255,255,255,0.06)',
              border: '1px solid rgba(255,255,255,0.12)',
              color: '#c8d0e0', borderRadius: '12px',
              padding: '12px 24px', fontSize: '13px', fontWeight: 600,
              cursor: 'pointer'
            }}
          >
            {importing ? '⏳ Importing...' : '📁 Import New License File'}
          </button>

          <button
            onClick={onClose}
            style={{
              background: 'transparent', border: 'none', color: '#64748b',
              fontSize: '12px', cursor: 'pointer', marginTop: '8px',
              textDecoration: 'underline'
            }}
          >
            Close Dialog
          </button>
        </div>
      </div>
    </div>
  );
}

export default App;
