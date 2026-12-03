import React, { useState, useEffect, useRef } from 'react';
import { useIdentity, SchoolIdentity } from '../hooks/useIdentity';
import { useLicense } from '../hooks/useLicense';
import { useSudoAuth } from '../context/SudoAuthContext';
import { validateUsername, validatePin, validatePhone, validateEmail, validateNonEmpty, validateSecurityAnswer } from '../lib/validators';
import { SYSTEM_ROLES, getRoleConfig } from '../lib/roles';

interface SettingsProps {
  onResetSuccess?: () => void;
  onTabChange?: (tab: string) => void;
}

// ── Phase 5: Section manager item shape returned from IPC ─────────────────────
interface DepartmentManagerItem {
  id?: number;
  section_name: string;
  class_prefixes: string | string[]; // stored as JSON string, may arrive parsed
  manager_title: string;
  manager_name: string;
  sign_base64?: string | null;
  grading_scale?: string | null;
}

interface SectionScoreComponent {
  key: string;
  label: string;
  max: number;
}

const identityTemplateObj = {
  _comment: "School Identity Config Template. Excludes Logo, Signature image and Stamp style.",
  name: "Nexus Academy",
  address: "123 Education Way",
  motto: "Excellence in all things",
  signature: "Principal Name",
  principalPhone: "08012345678",
  portalSlug: "nexusacademy",
  themePrimary: "#1A237E",
  themeSecondary: "#00E5FF"
};

const identityTemplateUri = "data:application/json;charset=utf-8," + encodeURIComponent(JSON.stringify(identityTemplateObj, null, 2));

export function Settings({ onResetSuccess, onTabChange }: SettingsProps) {
  const { identity, saveIdentity } = useIdentity();
  const { license, refreshQuota } = useLicense();
  const { requireSudo } = useSudoAuth();

  // Form states
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [motto, setMotto] = useState('');
  const [signature, setSignature] = useState('');
  const [principalPhone, setPrincipalPhone] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [portalSlug, setPortalSlug] = useState('');
  const [themePrimary, setThemePrimary] = useState('#1A237E');
  const [themeSecondary, setThemeSecondary] = useState('#00E5FF');
  const [stampStyle, setStampStyle] = useState('none');
  const [stampCustomColor, setStampCustomColor] = useState('');
  const [logoBase64, setLogoBase64] = useState<string | undefined>(undefined);
  const [principalSignBase64, setPrincipalSignBase64] = useState<string | undefined>(undefined);
  const [premiumPlan, setPremiumPlan] = useState(false);

  // Admin Profile & Security States
  const [isProfileUnlocked, setIsProfileUnlocked] = useState(false);
  const [profileUsername, setProfileUsername] = useState('');
  const [profilePhone, setProfilePhone] = useState('');
  const [profileRecoveryEmail, setProfileRecoveryEmail] = useState('');
  const [profileAvatar, setProfileAvatar] = useState<string | undefined>(undefined);
  const [profileTotpEnabled, setProfileTotpEnabled] = useState(false);
  const [verificationCode, setVerificationCode] = useState('');

  // 2FA Setup States
  const [isSettingUp2fa, setIsSettingUp2fa] = useState(false);
  const [totpSecret, setTotpSecret] = useState('');
  const [totpQrUrl, setTotpQrUrl] = useState('');
  const [totpVerifyCode, setTotpVerifyCode] = useState('');
  const [isAdminModalOpen, setIsAdminModalOpen] = useState(false);

  // Staff Accounts States
  const [isStaffModalOpen, setIsStaffModalOpen] = useState(false);
  const [staffAccounts, setStaffAccounts] = useState<any[]>([]);
  const [newStaffUsername, setNewStaffUsername] = useState('');
  const [newStaffPin, setNewStaffPin] = useState('');
  const [newStaffAuthType, setNewStaffAuthType] = useState<'pin' | 'password'>('pin'); // Phase 7
  const [newStaffRole, setNewStaffRole] = useState(1);
  const [newStaffPhone, setNewStaffPhone] = useState('');
  const [newStaffQuestion, setNewStaffQuestion] = useState('');
  const [newStaffAnswer, setNewStaffAnswer] = useState('');
  const [currentAdminUser, setCurrentAdminUser] = useState<any>(null);


  // Terminal mode states
  const [terminalMode, setTerminalMode] = useState('master');
  const [masterIp, setMasterIp] = useState('');

  // Teacher Access Controls
  const [teacherAttendanceScope, setTeacherAttendanceScope] = useState<'form_class_only' | 'any_taught_class'>('form_class_only');
  const [scopeSaving, setScopeSaving] = useState(false);

  // Department Managers State (Phase 5)
  // (DepartmentManagerItem defined at module scope above)

  const [deptManagers, setDeptManagers] = useState<DepartmentManagerItem[]>([]);
  const [editingDeptMgr, setEditingDeptMgr] = useState<DepartmentManagerItem | null>(null);
  const [showDeptMgrModal, setShowDeptMgrModal] = useState(false);
  const [deptSectionName, setDeptSectionName] = useState('');
  const [deptClassPrefixes, setDeptClassPrefixes] = useState('');
  const [deptManagerTitle, setDeptManagerTitle] = useState('Principal');
  const [deptManagerName, setDeptManagerName] = useState('');
  const [deptSignBase64, setDeptSignBase64] = useState<string | undefined>(undefined);
  const [deptResultMode, setDeptResultMode] = useState<'inherit' | 'custom'>('inherit');
  const [deptComponents, setDeptComponents] = useState<SectionScoreComponent[]>([
    { key: 'CA1', label: 'C.A. 1', max: 10 },
    { key: 'CA2', label: 'C.A. 2', max: 10 },
    { key: 'Exam', label: 'Exam', max: 80 },
  ]);
  const [deptShowPosition, setDeptShowPosition] = useState<'inherit' | 'show' | 'hide'>('inherit');
  const [deptIncludeAttendance, setDeptIncludeAttendance] = useState<'inherit' | 'include' | 'exclude'>('inherit');
  const [deptAttendanceWeight, setDeptAttendanceWeight] = useState<string>('');
  const [deptPreservedScale, setDeptPreservedScale] = useState<any[] | null>(null);

  const loadDeptManagers = async () => {
    try {
      const api = (window as any).electronAPI;
      const res = api?.listDepartmentManagers ? await api.listDepartmentManagers() : await api?.invoke?.('department-managers:list');
      if (res && res.ok && Array.isArray(res.managers)) {
        setDeptManagers(res.managers);
      }
    } catch (e) {
      console.error('Failed to load department managers:', e);
    }
  };

  useEffect(() => {
    loadDeptManagers();
    // Load teacher attendance scope via IPC (reads SQLite directly)
    (async () => {
      try {
        const api = (window as any).electronAPI;
        const res = await api?.schoolSettings?.getTeacherScope?.();
        if (res?.ok && (res.scope === 'any_taught_class' || res.scope === 'form_class_only')) {
          setTeacherAttendanceScope(res.scope);
        }
      } catch (_) { /* ignore */ }
    })();
  }, []);

  const handleSaveAttendanceScope = async (newScope: 'form_class_only' | 'any_taught_class') => {
    setScopeSaving(true);
    try {
      const api = (window as any).electronAPI;
      const res = await api?.schoolSettings?.setTeacherScope?.(newScope);
      if (res?.ok) {
        setTeacherAttendanceScope(newScope);
      } else {
        alert(res?.error ?? 'Failed to save attendance scope.');
      }
    } catch (e) {
      alert('Error saving attendance scope.');
    } finally {
      setScopeSaving(false);
    }
  };

  const parseDeptGradingScale = (rawScale?: string | null) => {
    if (!rawScale) return { scale: null as any[] | null, components: null as SectionScoreComponent[] | null, showPosition: null as boolean | null, includeAttendanceInGrades: null as boolean | null, attendanceWeight: null as number | null };
    try {
      const parsed = typeof rawScale === 'string' ? JSON.parse(rawScale) : rawScale;
      if (Array.isArray(parsed)) {
        return { scale: parsed, components: null, showPosition: null, includeAttendanceInGrades: null, attendanceWeight: null };
      }
      if (parsed && typeof parsed === 'object') {
        const comps = Array.isArray(parsed.components)
          ? parsed.components.filter((c: any) => c && c.key && Number(c.max) > 0).map((c: any) => ({ key: String(c.key), label: String(c.label || c.key), max: Number(c.max) }))
          : null;
        return {
          scale: Array.isArray(parsed.scale) && parsed.scale.length > 0 ? parsed.scale : null,
          components: comps && comps.length > 0 ? comps : null,
          showPosition: typeof parsed.showPosition === 'boolean' ? parsed.showPosition : null,
          includeAttendanceInGrades: typeof parsed.includeAttendanceInGrades === 'boolean' ? parsed.includeAttendanceInGrades : null,
          attendanceWeight: parsed.attendanceWeight !== undefined && parsed.attendanceWeight !== null && Number.isFinite(Number(parsed.attendanceWeight))
            ? Number(parsed.attendanceWeight)
            : null,
        };
      }
    } catch (_) {}
    return { scale: null, components: null, showPosition: null, includeAttendanceInGrades: null, attendanceWeight: null };
  };

  const handleSaveDeptManager = async () => {
    if (!deptSectionName.trim()) {
      alert('Section name is required (e.g. Secondary, Primary, Nursery).');
      return;
    }
    const validComps = deptComponents
      .map((c) => ({ key: c.key.trim(), label: (c.label || c.key).trim(), max: Number(c.max) || 0 }))
      .filter((c) => c.key.length > 0 && c.max > 0);
    if (deptResultMode === 'custom' && validComps.length === 0) {
      alert('Please configure at least one valid score component (e.g. Exam: 100) for Custom Assessment Mode.');
      return;
    }

    const api = (window as any).electronAPI;
    const prefixes = deptClassPrefixes
      .split(',')
      .map((p) => p.trim())
      .filter((p) => p.length > 0);

    const hasResultOverrides =
      deptResultMode === 'custom' ||
      deptShowPosition !== 'inherit' ||
      deptIncludeAttendance !== 'inherit' ||
      deptAttendanceWeight.trim() !== '';

    let gradingScaleStr: string | null = null;
    if (hasResultOverrides) {
      const obj: Record<string, any> = {};
      if (deptPreservedScale && deptPreservedScale.length > 0) obj.scale = deptPreservedScale;
      if (deptResultMode === 'custom') obj.components = validComps;
      if (deptShowPosition !== 'inherit') obj.showPosition = deptShowPosition === 'show';
      if (deptIncludeAttendance !== 'inherit') obj.includeAttendanceInGrades = deptIncludeAttendance === 'include';
      if (deptAttendanceWeight.trim() !== '' && Number.isFinite(Number(deptAttendanceWeight))) {
        obj.attendanceWeight = Math.max(0, Number(deptAttendanceWeight));
      }
      gradingScaleStr = JSON.stringify(obj);
    } else if (deptPreservedScale && deptPreservedScale.length > 0) {
      gradingScaleStr = JSON.stringify(deptPreservedScale);
    }

    const payload = {
      id: editingDeptMgr?.id,
      section_name: deptSectionName.trim(),
      class_prefixes: prefixes,
      manager_title: deptManagerTitle.trim() || 'Principal',
      manager_name: deptManagerName.trim(),
      sign_base64: deptSignBase64 || null,
      grading_scale: gradingScaleStr,
    };

    const res = api?.saveDepartmentManager ? await api.saveDepartmentManager(payload) : await api?.invoke?.('department-managers:save', payload);
    if (res && res.ok) {
      setShowDeptMgrModal(false);
      setEditingDeptMgr(null);
      setDeptSectionName('');
      setDeptClassPrefixes('');
      setDeptManagerTitle('Principal');
      setDeptManagerName('');
      setDeptSignBase64(undefined);
      setDeptResultMode('inherit');
      setDeptShowPosition('inherit');
      setDeptIncludeAttendance('inherit');
      setDeptAttendanceWeight('');
      setDeptPreservedScale(null);
      loadDeptManagers();
    } else {
      alert(res?.error || 'Failed to save department manager.');
    }
  };

  const handleDeleteDeptManager = async (id: number) => {
    if (!confirm('Are you sure you want to remove this department manager?')) return;
    const api = (window as any).electronAPI;
    const res = api?.deleteDepartmentManager ? await api.deleteDepartmentManager({ id }) : await api?.invoke?.('department-managers:delete', { id });
    if (res && res.ok) {
      loadDeptManagers();
    }
  };

  const openAddDeptMgr = () => {
    setEditingDeptMgr(null);
    setDeptSectionName('');
    setDeptClassPrefixes('');
    setDeptManagerTitle('Principal');
    setDeptManagerName('');
    setDeptSignBase64(undefined);
    setDeptResultMode('inherit');
    setDeptComponents([
      { key: 'CA1', label: 'C.A. 1', max: 10 },
      { key: 'CA2', label: 'C.A. 2', max: 10 },
      { key: 'Exam', label: 'Exam', max: 80 },
    ]);
    setDeptShowPosition('inherit');
    setDeptIncludeAttendance('inherit');
    setDeptAttendanceWeight('');
    setDeptPreservedScale(null);
    setShowDeptMgrModal(true);
  };

  const openEditDeptMgr = (mgr: DepartmentManagerItem) => {
    setEditingDeptMgr(mgr);
    setDeptSectionName(mgr.section_name);
    let prefixes = '';
    try {
      const arr = typeof mgr.class_prefixes === 'string' ? JSON.parse(mgr.class_prefixes) : mgr.class_prefixes;
      if (Array.isArray(arr)) prefixes = arr.join(', ');
    } catch (_) {
      prefixes = String(mgr.class_prefixes || '');
    }
    setDeptClassPrefixes(prefixes);
    setDeptManagerTitle(mgr.manager_title || 'Principal');
    setDeptManagerName(mgr.manager_name || '');
    setDeptSignBase64(mgr.sign_base64 || undefined);
    const parsedCfg = parseDeptGradingScale(mgr.grading_scale);
    setDeptPreservedScale(parsedCfg.scale);
    if (parsedCfg.components && parsedCfg.components.length > 0) {
      setDeptResultMode('custom');
      setDeptComponents(parsedCfg.components);
    } else {
      setDeptResultMode('inherit');
      setDeptComponents([
        { key: 'CA1', label: 'C.A. 1', max: 10 },
        { key: 'CA2', label: 'C.A. 2', max: 10 },
        { key: 'Exam', label: 'Exam', max: 80 },
      ]);
    }
    setDeptShowPosition(parsedCfg.showPosition === true ? 'show' : parsedCfg.showPosition === false ? 'hide' : 'inherit');
    setDeptIncludeAttendance(parsedCfg.includeAttendanceInGrades === true ? 'include' : parsedCfg.includeAttendanceInGrades === false ? 'exclude' : 'inherit');
    setDeptAttendanceWeight(parsedCfg.attendanceWeight !== null ? String(parsedCfg.attendanceWeight) : '');
    setShowDeptMgrModal(true);
  };
  const [showMasterIp, setShowMasterIp] = useState(false);

  // SVG stamp previews cache
  const [stampPreviews, setStampPreviews] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'success' | 'error'>('idle');
  const [identityUploadStatus, setIdentityUploadStatus] = useState<'idle' | 'success' | 'error' | 'wrong_template'>('idle');
  const [isTemplateDrawerOpen, setIsTemplateDrawerOpen] = useState(false);

  // Slug availability check
  type SlugStatus = 'idle' | 'checking' | 'available' | 'taken' | 'offline' | 'error';
  const [slugStatus, setSlugStatus] = useState<SlugStatus>('idle');
  const [slugStatusMsg, setSlugStatusMsg] = useState('');
  const slugDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Seat capacity refresh state
  const [quotaRefreshing, setQuotaRefreshing] = useState(false);
  const [quotaRefreshMsg, setQuotaRefreshMsg] = useState('');

  // Seat capacity quick-access panel
  const [seatCapPanelOpen, setSeatCapPanelOpen] = useState(false);

  // Load identity values when they arrive
  useEffect(() => {
    if (identity) {
      setName(identity.name || '');
      setAddress(identity.address || '');
      setMotto(identity.motto || '');
      setSignature(identity.signature || '');
      setPrincipalPhone(identity.principalPhone || '');
      setPhone((identity as any).phone || '');
      setEmail((identity as any).email || '');
      setPortalSlug(identity.portalSlug || '');
      ThemeColorLoad(identity.themePrimary, identity.themeSecondary);
      setStampStyle(identity.stampStyle || 'none');
      setStampCustomColor(identity.stampCustomColor || '');
      setLogoBase64(identity.logoBase64);
      setPrincipalSignBase64(identity.principalSignBase64);
      setPremiumPlan(!!(identity as any).premiumPlan);
    }
  }, [identity]);

  // Debounced slug availability check — fires 700ms after user stops typing
  useEffect(() => {
    if (!portalSlug || portalSlug.length < 3 || portalSlug.length > 60) {
      setSlugStatus('idle');
      setSlugStatusMsg('');
      return;
    }
    if (slugDebounceRef.current) clearTimeout(slugDebounceRef.current);
    setSlugStatus('checking');
    setSlugStatusMsg('');
    slugDebounceRef.current = setTimeout(async () => {
      try {
        const result = await (window as any).electronAPI?.slug?.checkAvailability(portalSlug);
        if (!result) { setSlugStatus('idle'); return; }
        if (result.offline) {
          setSlugStatus('offline');
          setSlugStatusMsg('⚠️ Offline — slug saved locally without online verification.');
        } else if (result.ok && result.available) {
          setSlugStatus('available');
          setSlugStatusMsg('✅ Available — this slug is not taken.');
        } else if (result.ok && !result.available) {
          setSlugStatus('taken');
          setSlugStatusMsg('❌ Slug already taken by another school.');
        } else {
          setSlugStatus('error');
          setSlugStatusMsg(result.message || 'Could not verify.');
        }
      } catch {
        setSlugStatus('offline');
        setSlugStatusMsg('⚠️ Offline — could not verify online.');
      }
    }, 700);
    return () => { if (slugDebounceRef.current) clearTimeout(slugDebounceRef.current); };
  }, [portalSlug]);

  // On mount: check if this launch was triggered by a user-initiated restore
  useEffect(() => {
    const checkRestore = async () => {
      try {
        const restored = await (window as any).electronAPI?.wasRestored?.();
        if (restored) {
          const Swal = (window as any).Swal;
          if (Swal) {
            Swal.fire({
              title: '✅ Backup Restored',
              text: 'Your database has been successfully restored from the selected backup file.',
              icon: 'success',
              timer: 4000,
              timerProgressBar: true,
              showConfirmButton: false,
              background: '#0d1235',
              color: '#fff',
            });
          }
        }
      } catch (_) {}
    };
    checkRestore();
  }, []);

  // ── Factory Reset Overlay ─────────────────────────────────────────────────
  // When main.js completes the wipe it sends 'app:factory-reset-complete'
  // BEFORE calling app.exit(0) (with a 400ms delay). We show a full-screen
  // resetting screen for that window so the user never sees a broken state.
  const [isResetting, setIsResetting] = useState(false);
  useEffect(() => {
    const api = (window as any).electronAPI;
    if (!api?.onFactoryReset) return;
    api.onFactoryReset(() => setIsResetting(true));
  }, []);
  // Helper — used in handleResetData instead of window.location.reload()
  const triggerResetComplete = () => setIsResetting(true);

  const ThemeColorLoad = (prim?: string, sec?: string) => {
    if (prim) setThemePrimary(prim);
    if (sec) setThemeSecondary(sec);
  };

  // Fetch SVG stamp previews dynamically when style or colors change
  useEffect(() => {
    const fetchPreviews = async () => {
      if (!window.electronAPI?.getStampPreview) return;

      const styles = ['classic_round', 'modern_rect', 'ribbon_endorse', 'minimal_sig'];
      const color = stampCustomColor || themePrimary;
      
      const newPreviews: Record<string, string> = {};
      for (const style of styles) {
        try {
          const preview = await window.electronAPI.getStampPreview({ style, color });
          if (preview) {
            newPreviews[style] = preview;
          }
        } catch (err) {
          console.error(`Failed to fetch stamp preview for ${style}:`, err);
        }
      }
      setStampPreviews(newPreviews);
    };

    fetchPreviews();
  }, [themePrimary, stampCustomColor]);

  // File read helper
  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>, type: 'logo' | 'sig') => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (type === 'logo' && file.type !== 'image/png' && file.type !== 'image/jpeg') {
      alert('PNG or JPEG only for School Crest.');
      return;
    }

    const reader = new FileReader();
    reader.onload = (event) => {
      const base64 = event.target?.result as string;
      if (type === 'logo') {
        setLogoBase64(base64);
      } else {
        setPrincipalSignBase64(base64);
      }
    };
    reader.readAsDataURL(file);
  };

  // Drag and drop crest logo
  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
  };

  const handleDropLogo = (e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (!file) return;

    if (file.type !== 'image/png' && file.type !== 'image/jpeg') {
      alert('PNG or JPEG only for School Crest.');
      return;
    }

    const reader = new FileReader();
    reader.onload = (event) => {
      setLogoBase64(event.target?.result as string);
    };
    reader.readAsDataURL(file);
  };

  // Load Admin Profile Details
  const loadAdminProfile = async () => {
    try {
      const res = await (window as any).electronAPI.auth.getAdminProfile();
      if (res && res.ok && res.profile) {
        setProfileUsername(res.profile.username || '');
        setProfilePhone(res.profile.phone || '');
        setProfileRecoveryEmail(res.profile.recovery_email || '');
        setProfileTotpEnabled(!!res.profile.totp_enabled);
        setProfileAvatar(res.profile.avatar || undefined);
      }
    } catch (err) {
      console.error('Failed to load admin profile:', err);
    }
  };

  // Load admin profile and session on mount
  useEffect(() => {
    loadAdminProfile();
    const fetchSession = async () => {
      try {
        if (window.electronAPI?.invoke) {
          const session = await (window as any).electronAPI.invoke('auth:get-session');
          setCurrentAdminUser(session);
        }
      } catch (err) {
        console.error('Failed to load session on settings mount:', err);
      }
    };
    fetchSession();
  }, []);


  const handleUnlockProfile = () => {
    requireSudo(
      () => {
        setIsProfileUnlocked(true);
        loadAdminProfile();
      },
      'Unlock Admin Profile',
      'Enter your admin PIN to view and modify your profile and security settings.',
      false // non-destructive
    );
  };

  const loadStaffAccounts = async () => {
    try {
      const list = await (window as any).electronAPI.getAdmins();
      setStaffAccounts(list || []);
      
      const session = await (window as any).electronAPI.invoke('auth:get-session');
      setCurrentAdminUser(session);
    } catch (err) {
      console.error('Failed to load staff accounts:', err);
    }
  };

  const handleOpenStaffModal = () => {
    if (!currentAdminUser || currentAdminUser.role_level < 9) {
      const Swal = (window as any).Swal;
      if (Swal) {
        Swal.fire({
          title: 'Access Denied',
          text: 'Superadmin access is required to manage staff accounts.',
          icon: 'error',
          background: '#0d1235',
          color: '#fff',
        });
      } else {
        alert('Superadmin access is required.');
      }
      return;
    }
    requireSudo(
      () => {
        setIsStaffModalOpen(true);
        loadStaffAccounts();
      },
      'Staff Accounts Access',
      'Please enter your admin PIN to manage staff accounts.',
      false // non-destructive
    );
  };

  const handleCreateStaff = async (e: React.FormEvent) => {
    e.preventDefault();
    const Swal = (window as any).Swal;
    const showErr = (msg: string) => {
      if (Swal) {
        Swal.fire({ title: 'Validation Error', text: msg, icon: 'error', background: '#0d1235', color: '#fff' });
      } else {
        alert(msg);
      }
    };

    const uRes = validateUsername(newStaffUsername);
    if (!uRes.ok && uRes.error) return showErr(uRes.error);

    // Phase 7: Branch validation by auth type
    if (newStaffAuthType === 'pin') {
      const pRes = validatePin(newStaffPin, 'pin');
      if (!pRes.ok && pRes.error) return showErr(pRes.error);
    } else {
      if (!newStaffPin.trim() || newStaffPin.trim().length < 6) return showErr('Password must be at least 6 characters.');
    }

    if (newStaffPhone.trim()) {
      const phRes = validatePhone(newStaffPhone);
      if (!phRes.ok && phRes.error) return showErr(phRes.error);
    }

    if (newStaffQuestion.trim() || newStaffAnswer.trim()) {
      if (!newStaffQuestion.trim()) return showErr('Please select a recovery question.');
      const aRes = validateSecurityAnswer(newStaffAnswer);
      if (!aRes.ok && aRes.error) return showErr(aRes.error);
    }

    try {
      const res = await (window as any).electronAPI.createAdmin({
        username: newStaffUsername.trim(),
        pin: newStaffPin.trim(),
        authType: newStaffAuthType,
        roleLevel: newStaffRole,
        phone: newStaffPhone.trim() || undefined,
        question: newStaffQuestion.trim() || undefined,
        answer: newStaffAnswer.trim() || undefined,
      });

      const Swal = (window as any).Swal;
      if (res.ok) {
        if (Swal) {
          Swal.fire({ title: 'Success', text: 'Staff account created successfully.', icon: 'success', background: '#0d1235', color: '#fff', timer: 2000, showConfirmButton: false });
        }
        // Reset form
        setNewStaffUsername('');
        setNewStaffPin('');
        setNewStaffAuthType('pin');
        setNewStaffRole(1);
        setNewStaffPhone('');
        setNewStaffQuestion('');
        setNewStaffAnswer('');
        // Reload list
        loadStaffAccounts();
      } else {
        const errorMsg = res.error || 'Failed to create staff account.';
        if (Swal) {
          Swal.fire({ title: 'Error', text: errorMsg, icon: 'error', background: '#0d1235', color: '#fff' });
        } else {
          alert(errorMsg);
        }
      }
    } catch (err: any) {
      const Swal = (window as any).Swal;
      if (Swal) {
        Swal.fire({ title: 'Error', text: err.message, icon: 'error', background: '#0d1235', color: '#fff' });
      } else {
        alert(err.message);
      }
    }
  };

  const handleDeleteStaff = async (adminId: string, username: string) => {
    const Swal = (window as any).Swal;
    const deleteAction = async () => {
      try {
        const res = await (window as any).electronAPI.deleteAdmin({ adminId });
        if (res.ok) {
          if (Swal) {
            Swal.fire({ title: 'Deleted', text: `Staff account "${username}" deleted.`, icon: 'success', background: '#0d1235', color: '#fff', timer: 2000, showConfirmButton: false });
          }
          loadStaffAccounts();
        } else {
          if (Swal) {
            Swal.fire({ title: 'Error', text: res.error || 'Failed to delete account.', icon: 'error', background: '#0d1235', color: '#fff' });
          }
        }
      } catch (err: any) {
        if (Swal) {
          Swal.fire({ title: 'Error', text: err.message, icon: 'error', background: '#0d1235', color: '#fff' });
        }
      }
    };

    if (Swal) {
      Swal.fire({
        title: 'Delete Staff Account?',
        text: `Are you sure you want to permanently delete the staff login "${username}"?`,
        icon: 'warning',
        showCancelButton: true,
        confirmButtonColor: '#ff4444',
        cancelButtonColor: 'rgba(255,255,255,0.1)',
        confirmButtonText: 'Yes, Delete',
        background: '#0d1235',
        color: '#fff'
      }).then((result: any) => {
        if (result.isConfirmed) {
          deleteAction();
        }
      });
    } else {
      if (confirm(`Are you sure you want to delete "${username}"?`)) {
        deleteAction();
      }
    }
  };

  const handleSaveProfile = async () => {
    if (!profileUsername.trim()) {
      const Swal = (window as any).Swal;
      if (Swal) {
        Swal.fire({
          title: 'Validation Error',
          text: 'Username is required.',
          icon: 'error',
          background: '#0d1235',
          color: '#fff'
        });
      } else {
        alert('Username is required.');
      }
      return;
    }

    if (!verificationCode.trim()) {
      const Swal = (window as any).Swal;
      if (Swal) {
        Swal.fire({
          title: 'Verification Required',
          text: 'Please enter your Admin PIN or TOTP 2FA code to save profile changes.',
          icon: 'warning',
          background: '#0d1235',
          color: '#fff'
        });
      } else {
        alert('Please enter your verification code.');
      }
      return;
    }

    const uRes = validateUsername(profileUsername);
    if (!uRes.ok && uRes.error) {
      const Swal = (window as any).Swal;
      if (Swal) Swal.fire({ title: 'Validation Error', text: uRes.error, icon: 'error', background: '#0d1235', color: '#fff' });
      else alert(uRes.error);
      return;
    }

    if (profilePhone.trim()) {
      const phRes = validatePhone(profilePhone);
      if (!phRes.ok && phRes.error) {
        const Swal = (window as any).Swal;
        if (Swal) Swal.fire({ title: 'Validation Error', text: phRes.error, icon: 'error', background: '#0d1235', color: '#fff' });
        else alert(phRes.error);
        return;
      }
    }

    if (profileRecoveryEmail.trim()) {
      const emRes = validateEmail(profileRecoveryEmail);
      if (!emRes.ok && emRes.error) {
        const Swal = (window as any).Swal;
        if (Swal) Swal.fire({ title: 'Validation Error', text: emRes.error, icon: 'error', background: '#0d1235', color: '#fff' });
        else alert(emRes.error);
        return;
      }
    }

    try {
      const payload: any = {
        username: profileUsername,
        phone: profilePhone || null,
        recovery_email: profileRecoveryEmail,
        avatar: profileAvatar || null
      };

      const cleanCode = verificationCode.trim();
      if (cleanCode.length === 6) {
        payload.totpCode = cleanCode;
      } else {
        payload.pin = cleanCode;
      }

      const res = await (window as any).electronAPI.auth.updateAdminProfile(payload);
      const Swal = (window as any).Swal;
      if (res && res.ok) {
        if (Swal) {
          Swal.fire({
            title: 'Profile Updated',
            text: 'Your administrator profile has been updated successfully.',
            icon: 'success',
            background: '#0d1235',
            color: '#fff',
            timer: 2000,
            showConfirmButton: false
          });
        } else {
          alert('Profile updated successfully.');
        }
        setVerificationCode('');
        loadAdminProfile();
      } else {
        if (Swal) {
          Swal.fire({
            title: 'Update Failed',
            text: res?.error || 'Incorrect authorization code.',
            icon: 'error',
            background: '#0d1235',
            color: '#fff'
          });
        } else {
          alert(res?.error || 'Update failed.');
        }
      }
    } catch (err: any) {
      console.error('Failed to update admin profile:', err);
      const Swal = (window as any).Swal;
      if (Swal) {
        Swal.fire({
          title: 'System Error',
          text: err.message || 'An unexpected error occurred.',
          icon: 'error',
          background: '#0d1235',
          color: '#fff'
        });
      } else {
        alert(err.message || 'System error.');
      }
    }
  };

  const handleStart2faSetup = async () => {
    try {
      const res = await (window as any).electronAPI.auth.setupTotp();
      if (res && res.ok) {
        setTotpSecret(res.secret);
        setTotpQrUrl(res.qrCodeUrl);
        setTotpVerifyCode('');
        setIsSettingUp2fa(true);
      } else {
        const Swal = (window as any).Swal;
        if (Swal) {
          Swal.fire({
            title: 'Setup Failed',
            text: res?.error || 'Could not initialize 2FA setup.',
            icon: 'error',
            background: '#0d1235',
            color: '#fff'
          });
        } else {
          alert(res?.error || 'Failed to start 2FA setup.');
        }
      }
    } catch (err: any) {
      console.error('Failed to setup TOTP:', err);
    }
  };

  const handleVerify2fa = async () => {
    if (!totpVerifyCode || totpVerifyCode.length !== 6) {
      const Swal = (window as any).Swal;
      if (Swal) {
        Swal.fire({
          title: 'Invalid Code',
          text: 'Please enter a 6-digit verification code.',
          icon: 'warning',
          background: '#0d1235',
          color: '#fff'
        });
      } else {
        alert('Please enter a 6-digit code.');
      }
      return;
    }

    try {
      const res = await (window as any).electronAPI.auth.verifyTotp({ code: totpVerifyCode });
      const Swal = (window as any).Swal;
      if (res && res.ok) {
        if (Swal) {
          Swal.fire({
            title: '2FA Enabled',
            text: 'Two-Factor Authentication is now active on your account.',
            icon: 'success',
            background: '#0d1235',
            color: '#fff'
          });
        } else {
          alert('2FA enabled successfully.');
        }
        setIsSettingUp2fa(false);
        setProfileTotpEnabled(true);
        loadAdminProfile();
      } else {
        if (Swal) {
          Swal.fire({
            title: 'Verification Failed',
            text: res?.error || 'Invalid 6-digit code. Please try again.',
            icon: 'error',
            background: '#0d1235',
            color: '#fff'
          });
        } else {
          alert(res?.error || 'Verification failed.');
        }
      }
    } catch (err: any) {
      console.error('Failed to verify TOTP:', err);
    }
  };

  const handleDisable2fa = async () => {
    const Swal = (window as any).Swal;
    if (!verificationCode.trim()) {
      if (Swal) {
        Swal.fire({
          title: 'Verification Required',
          text: 'Please enter your Admin PIN or TOTP 2FA code to disable Two-Factor Authentication.',
          icon: 'warning',
          background: '#0d1235',
          color: '#fff'
        });
      } else {
        alert('Please enter your verification code.');
      }
      return;
    }

    if (Swal) {
      const confirm = await Swal.fire({
        title: 'Disable 2FA?',
        text: 'Are you sure you want to disable Two-Factor Authentication? Your account will be less secure.',
        icon: 'warning',
        showCancelButton: true,
        confirmButtonText: 'Yes, disable it',
        cancelButtonText: 'Cancel',
        background: '#0d1235',
        color: '#fff',
        confirmButtonColor: '#ff4444'
      });
      if (!confirm.isConfirmed) return;
    }

    try {
      const cleanCode = verificationCode.trim();
      const payload: any = {};
      if (cleanCode.length === 6) {
        payload.totpCode = cleanCode;
      } else {
        payload.pin = cleanCode;
      }

      const res = await (window as any).electronAPI.auth.disableTotp(payload);
      if (res && res.ok) {
        if (Swal) {
          Swal.fire({
            title: '2FA Disabled',
            text: 'Two-Factor Authentication has been disabled.',
            icon: 'success',
            background: '#0d1235',
            color: '#fff'
          });
        } else {
          alert('2FA disabled successfully.');
        }
        setProfileTotpEnabled(false);
        setVerificationCode('');
        loadAdminProfile();
      } else {
        if (Swal) {
          Swal.fire({
            title: 'Action Failed',
            text: res?.error || 'Verification failed. Incorrect PIN or TOTP code.',
            icon: 'error',
            background: '#0d1235',
            color: '#fff'
          });
        } else {
          alert(res?.error || 'Action failed.');
        }
      }
    } catch (err: any) {
      console.error('Failed to disable TOTP:', err);
    }
  };

  // Submit form
  const handleSave = async () => {
    const Swal = (window as any).Swal;
    const showErr = (msg: string) => {
      if (Swal) Swal.fire({ title: 'Validation Error', text: msg, icon: 'error', background: '#0d1235', color: '#fff' });
      else alert(msg);
    };

    const nRes = validateNonEmpty(name, 'School Name');
    if (!nRes.ok && nRes.error) return showErr(nRes.error);

    if (phone.trim()) {
      const phRes = validatePhone(phone);
      if (!phRes.ok && phRes.error) return showErr(`School Phone: ${phRes.error}`);
    }

    if (email.trim()) {
      const emRes = validateEmail(email);
      if (!emRes.ok && emRes.error) return showErr(`School Email: ${emRes.error}`);
    }

    if (principalPhone.trim()) {
      const pPhRes = validatePhone(principalPhone);
      if (!pPhRes.ok && pPhRes.error) return showErr(`Principal Phone: ${pPhRes.error}`);
    }

    setSaving(true);
    setSaveStatus('idle');
    try {
      const payload: SchoolIdentity = {
        name,
        address,
        motto,
        signature,
        principalPhone,
        phone,
        email,
        portalSlug: portalSlug.toLowerCase().replace(/[^a-z0-9-]/g, '') || undefined,
        themePrimary,
        themeSecondary,
        stampStyle,
        stampCustomColor: stampCustomColor || undefined,
        logoBase64: logoBase64 || undefined,
        principalSignBase64: principalSignBase64 || undefined,
      };
      (payload as any).premiumPlan = premiumPlan;

      const res = await saveIdentity(payload);
      if (res && res.ok) {
        setSaveStatus('success');
      } else {
        setSaveStatus('error');
      }
    } catch (err) {
      console.error('Save settings failed:', err);
      setSaveStatus('error');
    } finally {
      setSaving(false);
      setTimeout(() => setSaveStatus('idle'), 3000);
    }
  };

  // Reset application
  const handleResetData = async () => {
    if (!window.electronAPI?.resetAppData) {
      alert('Reset function not supported in this terminal.');
      return;
    }

    if (!currentAdminUser || currentAdminUser.role_level < 9) {
      const Swal = (window as any).Swal;
      if (Swal) {
        Swal.fire({
          title: 'Access Denied',
          text: 'Superadmin access is required to reset database.',
          icon: 'error',
          background: '#0d1235',
          color: '#fff',
        });
      } else {
        alert('Superadmin access is required.');
      }
      return;
    }

    const Swal = (window as any).Swal;

    // 1. Request global admin PIN authorization using useSudoAuth
    await requireSudo(
      async () => {
        if (!Swal) {
          // Fallback if Swal is not loaded
          if (window.confirm("Reset all data now? This will delete everything.")) {
            await window.electronAPI.resetAppData();
            alert('System Reset Completed. Reloading...');
            triggerResetComplete();
          }
          return;
        }

        // 2. PIN provided successfully. Now present backup / delete options.
        const result = await Swal.fire({
          title: 'Database Reset Protection',
          html: `
            <p style="color:#ccc;font-size:13px;line-height:1.7;margin:0">
              Would you like to save a local backup of your database before wiping all data?<br/><br/>
              <strong style="color:#00e5ff">Local backup</strong> saves an unencrypted <code>.sqlite</code> copy
              to your computer's Nexus data folder.<br/>
              <span style="color:#888;font-size:11px">For encrypted cloud backup, configure Google Drive in Nexus Pulse.</span>
            </p>`,
          icon: 'warning',
          showCancelButton: true,
          showDenyButton: true,
          confirmButtonText: '💾 Save Local Backup',
          denyButtonText: '🗑 Delete Now',
          cancelButtonText: 'Cancel',
          confirmButtonColor: '#00e5ff',
          denyButtonColor: '#ef4444',
          cancelButtonColor: '#1e293b',
          background: '#0d1235',
          color: '#fff',
        });

        if (result.isConfirmed) {
          // Run backup
          try {
            const backupRes = await (window as any).electronAPI.backupDatabase();
            if (backupRes?.ok) {
              await Swal.fire({
                title: 'Backup Successful',
                text: `Database backup saved successfully at:\n${backupRes.path}`,
                icon: 'success',
                background: '#0d1235',
                color: '#fff',
              });
              
              // Proceed with reset
              const resetRes = await window.electronAPI.resetAppData();
              if ((resetRes as any)?.ok === false) {
                await Swal.fire({
                  title: 'Reset Failed',
                  text: `Could not clear database: ${(resetRes as any).error}`,
                  icon: 'error', background: '#0d1235', color: '#fff',
                });
                return;
              }
              if (onResetSuccess) {
                onResetSuccess();
              }
              triggerResetComplete();
            } else {
              // Backup failed or unconfigured
              const backupPrompt = await Swal.fire({
                title: 'Backup Failed',
                text: 'Could not write a local backup file. Would you like to delete all data anyway, or cancel?',
                icon: 'question',
                showCancelButton: true,
                confirmButtonText: 'Wipe Data Anyway',
                cancelButtonText: 'Cancel — Keep Data',
                confirmButtonColor: '#ef4444',
                cancelButtonColor: '#1e293b',
                background: '#0d1235',
                color: '#fff',
              });

              if (backupPrompt.isConfirmed) {
                // Wipe anyway
                const resetRes2 = await window.electronAPI.resetAppData();
                if ((resetRes2 as any)?.ok === false) {
                  await Swal.fire({
                    title: 'Reset Failed',
                    text: `Could not clear database: ${(resetRes2 as any).error}`,
                    icon: 'error', background: '#0d1235', color: '#fff',
                  });
                  return;
                }
                if (onResetSuccess) {
                  onResetSuccess();
                }
                triggerResetComplete();
              }
              // If cancelled, do nothing — data is safe
            }
          } catch (backupErr: any) {
            Swal.fire({
              title: 'Backup Error',
              text: `Backup failed: ${backupErr.message}. Clear anyway?`,
              icon: 'error',
              showCancelButton: true,
              confirmButtonText: 'Yes, Clear Anyway',
              cancelButtonText: 'Cancel',
              background: '#0d1235',
              color: '#fff',
            }).then(async (innerRes) => {
            if (innerRes.isConfirmed) {
                const resetRes3 = await window.electronAPI.resetAppData();
                if ((resetRes3 as any)?.ok === false) {
                  Swal.fire({
                    title: 'Reset Failed',
                    text: `Could not clear database: ${(resetRes3 as any).error}`,
                    icon: 'error', background: '#0d1235', color: '#fff',
                  });
                  return;
                }
                if (onResetSuccess) {
                  onResetSuccess();
                }
                triggerResetComplete();
              }
            });
          }
        } else if (result.isDenied) {
          // Delete Now
          try {
            const resetRes4 = await window.electronAPI.resetAppData();
            if ((resetRes4 as any)?.ok === false) {
              Swal.fire({
                title: 'Reset Failed',
                text: `Could not clear database: ${(resetRes4 as any).error}`,
                icon: 'error', background: '#0d1235', color: '#fff',
              });
              return;
            }
            if (onResetSuccess) {
              onResetSuccess();
            }
            triggerResetComplete();
          } catch (resetErr: any) {
            Swal.fire({
              title: 'Error',
              text: `Failed to reset application data: ${resetErr.message}`,
              icon: 'error',
              background: '#0d1235',
              color: '#fff',
            });
          }
        }
      },
      'Authorize Destruction',
      'Enter administrator PIN to confirm database reset.',
      true
    );
  };

  const handleIdentityJSONUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // ── Schema fingerprint: these are the ONLY keys this template recognises ──
    const IDENTITY_KEYS = [
      'name', 'address', 'motto', 'signature',
      'principalPhone', 'phone', 'email', 'portalSlug', 'themePrimary', 'themeSecondary',
    ];

    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const text = event.target?.result as string;
        const data = JSON.parse(text);

        // Reject any JSON object that contains zero recognised identity fields
        const matched = IDENTITY_KEYS.filter(k => k in data);
        if (matched.length === 0) {
          console.warn('[Identity] Wrong template — no recognised keys found in uploaded JSON.');
          setIdentityUploadStatus('wrong_template');
          setTimeout(() => setIdentityUploadStatus('idle'), 5000);
          e.target.value = '';
          return;
        }

        if (data.name !== undefined) setName(String(data.name));
        if (data.address !== undefined) setAddress(String(data.address));
        if (data.motto !== undefined) setMotto(String(data.motto));
        if (data.signature !== undefined) setSignature(String(data.signature));
        if (data.principalPhone !== undefined) setPrincipalPhone(String(data.principalPhone));
        if (data.phone !== undefined) setPhone(String(data.phone));
        if (data.email !== undefined) setEmail(String(data.email));
        if (data.portalSlug !== undefined) setPortalSlug(String(data.portalSlug));
        if (data.themePrimary !== undefined) setThemePrimary(String(data.themePrimary));
        if (data.themeSecondary !== undefined) setThemeSecondary(String(data.themeSecondary));

        setIdentityUploadStatus('success');
        setTimeout(() => setIdentityUploadStatus('idle'), 4000);
      } catch (err) {
        console.error(err);
        setIdentityUploadStatus('error');
        setTimeout(() => setIdentityUploadStatus('idle'), 4000);
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  // Apply terminal mode helper
  const handleApplyTerminalMode = () => {
    alert('Terminal architecture mode applied. Please restart the application.');
  };

  // Standalone Database Backup helper (without reset)
  const handleBackupDatabase = async () => {
    if (!currentAdminUser || currentAdminUser.role_level < 9) {
      const Swal = (window as any).Swal;
      if (Swal) {
        Swal.fire({
          title: 'Access Denied',
          text: 'Superadmin access is required to backup database.',
          icon: 'error',
          background: '#0d1235',
          color: '#fff',
        });
      } else {
        alert('Superadmin access is required.');
      }
      return;
    }

    const Swal = (window as any).Swal;
    try {
      const backupRes = await (window as any).electronAPI?.backupDatabase?.();
      if (backupRes?.ok) {
        if (Swal) {
          await Swal.fire({
            title: 'Backup Successful',
            text: `Database backup saved successfully at:\n${backupRes.path}`,
            icon: 'success',
            background: '#0d1235',
            color: '#fff',
          });
        } else {
          alert(`Database backup saved successfully at:\n${backupRes.path}`);
        }
      } else if (backupRes?.reason !== 'cancelled') {
        if (Swal) {
          await Swal.fire({
            title: 'Backup Failed',
            text: `Could not save database backup: ${backupRes?.error || backupRes?.reason || 'Unknown error'}`,
            icon: 'error',
            background: '#0d1235',
            color: '#fff',
          });
        } else {
          alert(`Backup failed: ${backupRes?.error || backupRes?.reason || 'Unknown error'}`);
        }
      }
    } catch (err: any) {
      console.error('Backup error:', err);
      if (Swal) {
        await Swal.fire({
          title: 'Backup Error',
          text: `An unexpected error occurred: ${err.message}`,
          icon: 'error',
          background: '#0d1235',
          color: '#fff',
        });
      } else {
        alert(`An unexpected error occurred: ${err.message}`);
      }
    }
  };

  // Restore Database Backup helper
  const handleRestoreDatabase = async () => {
    if (!currentAdminUser || currentAdminUser.role_level < 9) {
      const Swal = (window as any).Swal;
      if (Swal) {
        Swal.fire({
          title: 'Access Denied',
          text: 'Superadmin access is required to restore database.',
          icon: 'error',
          background: '#0d1235',
          color: '#fff',
        });
      } else {
        alert('Superadmin access is required.');
      }
      return;
    }

    const Swal = (window as any).Swal;
    if (!Swal) {
      if (!confirm('This will completely replace the current database with the selected backup. All existing changes will be lost, and the application will restart. Continue?')) {
        return;
      }
      try {
        const res = await (window as any).electronAPI.restoreDatabase();
        if (!res.ok && res.reason !== 'cancelled') {
          alert('Failed to restore database: ' + (res.error || res.reason));
        }
      } catch (err: any) {
        alert('An unexpected error occurred: ' + err.message);
      }
      return;
    }

    const result = await Swal.fire({
      title: 'Restore Database Backup?',
      text: 'This will completely replace the current database with the selected backup. All existing changes will be lost, and the application will restart.',
      icon: 'warning',
      showCancelButton: true,
      confirmButtonText: 'Yes, Restore Backup',
      cancelButtonText: 'Cancel',
      confirmButtonColor: '#ef4444',
      cancelButtonColor: '#1e293b',
      background: '#0d1235',
      color: '#fff',
    });

    if (!result.isConfirmed) return;

    try {
      const res = await (window as any).electronAPI.restoreDatabase();
      if (!res.ok) {
        if (res.reason === 'cancelled') return;
        await Swal.fire({
          title: 'Restore Failed',
          text: `Failed to restore database: ${res.error || res.reason}`,
          icon: 'error',
          background: '#0d1235',
          color: '#fff',
        });
      }
    } catch (err: any) {
      await Swal.fire({
        title: 'Error',
        text: `An unexpected error occurred: ${err.message}`,
        icon: 'error',
        background: '#0d1235',
        color: '#fff',
      });
    }
  };

  // Stamp Styles config
  const stampStylesList = [
    { id: 'none', label: 'No Stamp', icon: '🚫' },
    { id: 'classic_round', label: 'Classic Seal' },
    { id: 'modern_rect', label: 'Modern Rect' },
    { id: 'ribbon_endorse', label: 'Legal Ribbon' },
    { id: 'minimal_sig', label: 'Signature' },
  ];

  // Stamp custom colors config
  const stampColorSwatches = [
    { id: 'red', color: '#D32F2F' },
    { id: 'primary', color: themePrimary },
    { id: 'blue', color: '#0D47A1' },
  ];

  return (
    <div className="animate-in fade-in duration-300 h-full flex flex-col min-h-0">
      {/* Factory Reset Overlay — shown for the 400ms window between clearData()
          completing and app.exit(0) firing. Prevents the user seeing a
          half-destroyed UI before the process dies and relaunches. */}
      {isResetting && (
        <div style={{
          position: 'fixed', inset: 0, zIndex: 9999,
          background: 'linear-gradient(135deg, #0d1235 0%, #060d24 100%)',
          display: 'flex', flexDirection: 'column',
          alignItems: 'center', justifyContent: 'center', gap: '24px',
        }}>
          <div style={{
            width: 64, height: 64, borderRadius: '50%',
            border: '4px solid #1e293b',
            borderTop: '4px solid #00e5ff',
            animation: 'spin 0.8s linear infinite',
          }} />
          <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
          <div style={{ textAlign: 'center' }}>
            <p style={{ color: '#00e5ff', fontSize: 18, fontWeight: 700, margin: 0 }}>
              Resetting System
            </p>
            <p style={{ color: '#64748b', fontSize: 13, marginTop: 8 }}>
              Clearing all data and relaunching…
            </p>
          </div>
        </div>
      )}
      {/* View Header */}
      <div className="view-header">
        <div>
          <h2 className="view-title">School Identity Forge</h2>
          <p className="view-sub">
            Customize your school's branding and report card metadata.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          <button
            onClick={() => setIsAdminModalOpen(true)}
            id="admin-profile-btn"
            style={{
              background: 'rgba(255,255,255,0.05)',
              border: '1px solid rgba(255,255,255,0.1)',
              borderRadius: '50%',
              width: '34px',
              height: '34px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              overflow: 'hidden',
              padding: 0,
              transition: 'all 0.2s',
              boxShadow: '0 0 10px rgba(0,0,0,0.2)'
            }}
            title="Admin Profile & Security"
            onMouseEnter={(e) => {
              e.currentTarget.style.borderColor = 'rgba(0,229,255,0.4)';
              e.currentTarget.style.boxShadow = '0 0 12px rgba(0,229,255,0.2)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.borderColor = 'rgba(255,255,255,0.1)';
              e.currentTarget.style.boxShadow = '0 0 10px rgba(0,0,0,0.2)';
            }}
          >
            {profileAvatar ? (
              <img src={profileAvatar} alt="Admin" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
            ) : (
              <span style={{ fontSize: '16px', color: '#fff' }}>👤</span>
            )}
          </button>
          {(!currentAdminUser || currentAdminUser.role_level >= 9) && (
            <button
              onClick={handleOpenStaffModal}
              id="staff-accounts-btn"
              style={{
                background: 'rgba(255,255,255,0.05)',
                border: '1px solid rgba(255,255,255,0.1)',
                borderRadius: '50%',
                width: '34px',
                height: '34px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
                transition: 'all 0.2s',
                boxShadow: '0 0 10px rgba(0,0,0,0.2)',
                fontSize: '16px',
                color: '#fff'
              }}
              title="Manage Staff Accounts"
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = 'rgba(0,229,255,0.4)';
                e.currentTarget.style.boxShadow = '0 0 12px rgba(0,229,255,0.2)';
                e.currentTarget.style.background = 'rgba(255,255,255,0.1)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = 'rgba(255,255,255,0.1)';
                e.currentTarget.style.boxShadow = '0 0 10px rgba(0,0,0,0.2)';
                e.currentTarget.style.background = 'rgba(255,255,255,0.05)';
              }}
            >
              👥
            </button>
          )}
          <button
            id="data-templates-btn"
            onClick={() => setIsTemplateDrawerOpen(true)}
            style={{
              background: 'rgba(0,229,255,0.05)',
              border: '1px solid rgba(0,229,255,0.2)',
              borderRadius: '50%',
              width: '34px',
              height: '34px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              transition: 'all 0.2s',
              boxShadow: '0 0 10px rgba(0,0,0,0.2)',
              fontSize: '16px',
              color: '#00e5ff'
            }}
            title="Download Data Templates"
            onMouseEnter={(e) => {
              e.currentTarget.style.borderColor = 'rgba(0,229,255,0.6)';
              e.currentTarget.style.boxShadow = '0 0 12px rgba(0,229,255,0.3)';
              e.currentTarget.style.background = 'rgba(0,229,255,0.15)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.borderColor = 'rgba(0,229,255,0.2)';
              e.currentTarget.style.boxShadow = '0 0 10px rgba(0,0,0,0.2)';
              e.currentTarget.style.background = 'rgba(0,229,255,0.05)';
            }}
          >
            📋
          </button>

          {/* 🎓 Seat Capacity quick-access */}
          <button
            id="seat-capacity-btn"
            onClick={() => setSeatCapPanelOpen(true)}
            title="View Student Seat Capacity"
            style={{
              background: 'rgba(0,229,255,0.05)',
              border: '1px solid rgba(0,229,255,0.2)',
              borderRadius: '50%',
              width: '34px',
              height: '34px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              transition: 'all 0.2s',
              boxShadow: '0 0 10px rgba(0,0,0,0.2)',
              fontSize: '16px',
              color: '#00e5ff',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.borderColor = 'rgba(0,229,255,0.6)';
              e.currentTarget.style.boxShadow = '0 0 12px rgba(0,229,255,0.3)';
              e.currentTarget.style.background = 'rgba(0,229,255,0.15)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.borderColor = 'rgba(0,229,255,0.2)';
              e.currentTarget.style.boxShadow = '0 0 10px rgba(0,0,0,0.2)';
              e.currentTarget.style.background = 'rgba(0,229,255,0.05)';
            }}
          >
            🎓
          </button>

          {/* 💾 Backup Database (without reset) */}
          {(!currentAdminUser || currentAdminUser.role_level >= 9) && (
            <button
              onClick={handleBackupDatabase}
              id="backup-btn"
              style={{
                background: 'rgba(0,229,255,0.05)',
                border: '1px solid rgba(0,229,255,0.2)',
                borderRadius: '50%',
                width: '34px',
                height: '34px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
                transition: 'all 0.2s',
                boxShadow: '0 0 10px rgba(0,0,0,0.2)',
                fontSize: '16px',
                color: '#00e5ff'
              }}
              title="Backup Database (.sqlite)"
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = 'rgba(0,229,255,0.6)';
                e.currentTarget.style.boxShadow = '0 0 12px rgba(0,229,255,0.3)';
                e.currentTarget.style.background = 'rgba(0,229,255,0.15)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = 'rgba(0,229,255,0.2)';
                e.currentTarget.style.boxShadow = '0 0 10px rgba(0,0,0,0.2)';
                e.currentTarget.style.background = 'rgba(0,229,255,0.05)';
              }}
            >
              💾
            </button>
          )}

          {(!currentAdminUser || currentAdminUser.role_level >= 9) && (
            <button
              onClick={handleResetData}
              id="reset-btn"
              style={{
                background: 'rgba(255,68,68,0.05)',
                border: '1px solid rgba(255,68,68,0.2)',
                borderRadius: '50%',
                width: '34px',
                height: '34px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
                transition: 'all 0.2s',
                boxShadow: '0 0 10px rgba(0,0,0,0.2)',
                fontSize: '16px',
                color: '#ff4444'
              }}
              title="Reset System Data"
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = 'rgba(255,68,68,0.6)';
                e.currentTarget.style.boxShadow = '0 0 12px rgba(255,68,68,0.3)';
                e.currentTarget.style.background = 'rgba(255,68,68,0.15)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = 'rgba(255,68,68,0.2)';
                e.currentTarget.style.boxShadow = '0 0 10px rgba(0,0,0,0.2)';
                e.currentTarget.style.background = 'rgba(255,68,68,0.05)';
              }}
            >
              🗑️
            </button>
          )}
        </div>
      </div>

      <div className="settings-content">
        {/* Column 1: Visual Identity & Stamp Studio */}
        <div className="settings-column">
          <h3>Visual Identity</h3>
          
          <div className="form-group">
            <label>School Crest (Logo)</label>
            <div 
              className="logo-uploader" 
              id="logo-dropzone"
              onClick={() => document.getElementById('logo-upload-input')?.click()}
              onDragOver={handleDragOver}
              onDrop={handleDropLogo}
            >
              {logoBase64 ? (
                <img
                  id="logo-preview"
                  src={logoBase64}
                  alt="Logo Preview"
                />
              ) : (
                <div className="uploader-content" id="uploader-content">
                  <span className="upload-icon">﹢</span>
                  <p>Drag &amp; Drop PNG/JPEG</p>
                  <span className="upload-hint">or click to browse</span>
                </div>
              )}
              <input
                type="file"
                id="logo-upload-input"
                accept="image/png, image/jpeg"
                style={{ display: 'none' }}
                onChange={(e) => handleFileChange(e, 'logo')}
              />
            </div>
          </div>

          <div className="color-pickers-group">
            <div className="form-group">
              <label>Primary Theme</label>
              <div className="color-picker-wrapper">
                <input 
                  type="color" 
                  id="theme-primary" 
                  value={themePrimary} 
                  onChange={(e) => setThemePrimary(e.target.value)}
                />
                <span className="color-hex" id="primary-hex">{themePrimary.toUpperCase()}</span>
              </div>
            </div>
            <div className="form-group">
              <label>Accent Color</label>
              <div className="color-picker-wrapper">
                <input 
                  type="color" 
                  id="theme-secondary" 
                  value={themeSecondary} 
                  onChange={(e) => setThemeSecondary(e.target.value)}
                />
                <span className="color-hex" id="secondary-hex">{themeSecondary.toUpperCase()}</span>
              </div>
            </div>
          </div>

          {/* Stamp Studio */}
          <div className="form-group" style={{ marginTop: '14px', paddingTop: '14px', borderTop: '1px solid rgba(255,255,255,0.06)' }}>
            <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
              <span>Stamp Studio <span style={{ fontSize: '10px', color: 'var(--text-dim)', fontWeight: 'normal', marginLeft: '6px' }}>(Auto-generates SVG seals)</span></span>
            </label>

            <div style={{ marginBottom: '12px' }}>
              <p style={{ fontSize: '11px', color: 'var(--text-dim)', marginBottom: '6px', textTransform: 'uppercase', letterSpacing: '1px' }}>1. Select Style</p>
              <div className="stamp-gallery" id="stamp-gallery">
                {stampStylesList.map((style) => {
                  const isActive = stampStyle === style.id;
                  const previewImg = stampPreviews[style.id];
                  
                  return (
                    <div
                      key={style.id}
                      onClick={() => setStampStyle(style.id)}
                      className={`stamp-option ${isActive ? 'active' : ''}`}
                    >
                      {style.id === 'none' ? (
                        <div style={{ height: '60px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '24px' }}>🚫</div>
                      ) : previewImg ? (
                        <img
                          src={previewImg}
                          alt={style.label}
                          className="stamp-template-preview"
                        />
                      ) : (
                        <div style={{ height: '60px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '20px', opacity: 0.4 }}>🖋</div>
                      )}
                      <span className="stamp-option-label">{style.label}</span>
                    </div>
                  );
                })}
              </div>
            </div>

            <div id="stamp-color-section">
              <p style={{ fontSize: '11px', color: 'var(--text-dim)', marginBottom: '6px', textTransform: 'uppercase', letterSpacing: '1px' }}>2. Select Ink Color</p>
              <div id="stamp-color-swatches" className="color-swatch-list">
                {stampColorSwatches.map((swatch) => {
                  const isActive = stampCustomColor === swatch.color || (!stampCustomColor && swatch.id === 'primary');
                  return (
                    <div
                      key={swatch.id}
                      onClick={() => {
                        setStampCustomColor(swatch.color);
                      }}
                      className={`color-swatch ${isActive ? 'active' : ''}`}
                      style={{ backgroundColor: swatch.color }}
                      title={swatch.id}
                    />
                  );
                })}
              </div>
            </div>
          </div>

          {/* ── Teacher Access Controls Card (Underneath Stamp) ── */}
          <div
            className="form-group"
            style={{
              marginTop: '20px',
              padding: '16px',
              borderRadius: '10px',
              background: 'rgba(0,229,255,0.03)',
              border: '1px solid rgba(0,229,255,0.15)',
            }}
          >
            <label style={{ fontSize: '15px', fontWeight: '700', color: '#00e5ff', display: 'block', marginBottom: '6px' }}>
              🎓 Teacher Access Controls
            </label>
            <p style={{ fontSize: '12px', color: 'var(--text-dim)', margin: '0 0 14px 0', lineHeight: 1.6 }}>
              Control which classes a teacher can record attendance for. Changes take effect after the next device sync.
            </p>
            {/* Scope Toggle */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {(['form_class_only', 'any_taught_class'] as const).map((opt) => {
                const active = teacherAttendanceScope === opt;
                return (
                  <div
                    key={opt}
                    onClick={() => !scopeSaving && handleSaveAttendanceScope(opt)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '12px',
                      padding: '10px 14px',
                      borderRadius: '8px',
                      cursor: scopeSaving ? 'not-allowed' : 'pointer',
                      background: active ? 'rgba(0,229,255,0.08)' : 'rgba(255,255,255,0.02)',
                      border: `1px solid ${active ? 'rgba(0,229,255,0.4)' : 'rgba(255,255,255,0.07)'}`,
                      transition: 'all 0.2s',
                      opacity: scopeSaving ? 0.6 : 1,
                    }}
                  >
                    <div style={{
                      width: '16px', height: '16px', borderRadius: '50%',
                      border: `2px solid ${active ? '#00e5ff' : 'rgba(255,255,255,0.3)'}`,
                      background: active ? '#00e5ff' : 'transparent',
                      flexShrink: 0,
                      transition: 'all 0.2s',
                    }} />
                    <div>
                      <div style={{ fontSize: '13px', fontWeight: 600, color: active ? '#fff' : 'var(--text-dim)' }}>
                        {opt === 'form_class_only' ? '🏫 Form Class Only' : '📚 Any Taught Class'}
                      </div>
                      <div style={{ fontSize: '11px', color: 'var(--text-dim)', marginTop: '2px' }}>
                        {opt === 'form_class_only'
                          ? 'Teacher can only take attendance for the class they are form master of.'
                          : 'Teacher can take attendance for any class they have been assigned to teach.'}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
            {scopeSaving && (
              <p style={{ fontSize: '11px', color: '#00e5ff', marginTop: '8px', textAlign: 'center' }}>⌛ Saving…</p>
            )}
          </div>
        </div>

        {/* Column 2: School Metadata */}
        <div className="settings-column">
          <h3>School Metadata</h3>
          
          <div className="form-group">
            <label>School Name</label>
            <input
              type="text"
              id="school-name-input"
              className="modern-input"
              placeholder="e.g. Nexus Academy"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="form-group">
            <label>School Address</label>
            <input
              type="text"
              id="school-address-input"
              className="modern-input"
              placeholder="e.g. 123 Education Way"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
            />
          </div>

          <div className="form-group">
            <label>Motto</label>
            <input
              type="text"
              id="school-motto-input"
              className="modern-input"
              placeholder="e.g. Excellence in all things"
              value={motto}
              onChange={(e) => setMotto(e.target.value)}
            />
          </div>

          <div className="form-group">
            <label>School Phone</label>
            <input
              type="text"
              id="school-phone-input"
              className="modern-input"
              placeholder="e.g. +234..."
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
            />
          </div>

          <div className="form-group">
            <label>School Email</label>
            <input
              type="email"
              id="school-email-input"
              className="modern-input"
              placeholder="e.g. info@school.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>

          <div className="form-group">
            <label>Parent Portal URL Slug</label>
            <input
              type="text"
              id="school-portalslug-input"
              className="modern-input"
              placeholder="e.g. green-valley-high"
              value={portalSlug}
              onChange={(e) => setPortalSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))}
            />
            {portalSlug.length > 0 && portalSlug.length < 3 && (
              <span style={{ fontSize: '10px', color: '#ff4444', display: 'block', marginTop: '4px' }}>
                ❌ Too short (minimum 3 characters)
              </span>
            )}
            {portalSlug.length > 60 && (
              <span style={{ fontSize: '10px', color: '#ff4444', display: 'block', marginTop: '4px' }}>
                ❌ Too long (maximum 60 characters)
              </span>
            )}
            <span style={{ fontSize: '10px', color: 'var(--text-dim)', display: 'block', marginTop: '4px' }}>
              Your portal will be accessible at:{' '}
              <strong>https://sch.nexusos.com.ng/{portalSlug || 'your-slug'}/parent</strong>
            </span>
            {/* Live slug availability indicator */}
            {slugStatus === 'checking' && (
              <span style={{ fontSize: '10px', color: 'var(--text-dim)', display: 'block', marginTop: '6px' }}>🔍 Checking availability…</span>
            )}
            {slugStatus === 'available' && (
              <span style={{ fontSize: '10px', color: '#22c55e', display: 'block', marginTop: '6px', fontWeight: 600 }}>{slugStatusMsg}</span>
            )}
            {slugStatus === 'taken' && (
              <span style={{ fontSize: '10px', color: '#ef4444', display: 'block', marginTop: '6px', fontWeight: 600 }}>{slugStatusMsg}</span>
            )}
            {slugStatus === 'offline' && (
              <span style={{ fontSize: '10px', color: '#fbbf24', display: 'block', marginTop: '6px' }}>{slugStatusMsg}</span>
            )}
            {slugStatus === 'error' && (
              <span style={{ fontSize: '10px', color: '#f97316', display: 'block', marginTop: '6px' }}>{slugStatusMsg}</span>
            )}
            {slugStatus === 'idle' && portalSlug.length >= 3 && (
              <span style={{ fontSize: '10px', color: 'var(--text-dim)', display: 'block', marginTop: '6px' }}>Type to check availability…</span>
            )}
          </div>


          {/* ── Enrolled Students Card ── */}
          {(() => {
            const enrolled = (license as any)?.enrolledCount ?? null;
            return (
              <div style={{
                marginTop: '4px',
                padding: '14px 16px',
                background: 'rgba(0,229,255,0.04)',
                border: '1px solid rgba(0,229,255,0.15)',
                borderRadius: '8px',
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                  <span style={{ fontSize: '12px', fontWeight: 700, color: '#00e5ff' }}>
                    🎓 Enrolled Students
                  </span>
                  <span style={{
                    fontSize: '10px', fontWeight: 700, padding: '2px 8px', borderRadius: '4px',
                    background: 'rgba(0,229,255,0.1)', color: '#00e5ff',
                  }}>
                    {enrolled != null ? enrolled : '—'} students
                  </span>
                </div>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                  <button
                    onClick={async () => {
                      setQuotaRefreshing(true);
                      setQuotaRefreshMsg('');
                      const res = await refreshQuota();
                      setQuotaRefreshing(false);
                      setQuotaRefreshMsg(res?.ok ? '✅ License refreshed' : '⚠️ Could not refresh');
                      setTimeout(() => setQuotaRefreshMsg(''), 3000);
                    }}
                    disabled={quotaRefreshing}
                    style={{
                      fontSize: '10.5px', padding: '5px 10px', borderRadius: '5px', cursor: 'pointer',
                      background: 'rgba(0,229,255,0.08)', border: '1px solid rgba(0,229,255,0.25)',
                      color: '#00e5ff', fontWeight: 600,
                    }}
                  >
                    {quotaRefreshing ? '⌛ Refreshing…' : '↻ Refresh License'}
                  </button>
                  <button
                    onClick={() => (window as any).electronAPI?.shell?.openExternal?.('https://nexusos.com.ng/portal/billing')}
                    style={{
                      fontSize: '10.5px', padding: '5px 10px', borderRadius: '5px', cursor: 'pointer',
                      background: 'rgba(255,193,7,0.1)', border: '1px solid rgba(255,193,7,0.3)',
                      color: '#fbbf24', fontWeight: 600,
                    }}
                  >
                    ↗ Manage Subscription
                  </button>
                  {quotaRefreshMsg && (
                    <span style={{ fontSize: '10px', color: quotaRefreshMsg.startsWith('✅') ? '#22c55e' : '#fbbf24' }}>{quotaRefreshMsg}</span>
                  )}
                </div>
              </div>
            );
          })()}

          <div className="form-group">
            <label>Principal's Name (Digital Signature)</label>
            <input
              type="text"
              id="school-signature-input"
              className="modern-input"
              placeholder="Full Name"
              value={signature}
              onChange={(e) => setSignature(e.target.value)}
            />
          </div>

          <div className="form-group">
            <label>
              Principal's Signature Image{' '}
              <span style={{ fontSize: '10px', color: 'var(--text-dim)' }}>
                (PNG with transparent bg recommended)
              </span>
            </label>
            <div style={{ display: 'flex', gap: '12px', alignItems: 'center', flexWrap: 'wrap' }}>
              <label
                htmlFor="principal-sign-upload"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  background: 'rgba(255,215,0,0.08)',
                  border: '1px dashed rgba(255,215,0,0.35)',
                  borderRadius: '8px',
                  padding: '8px 14px',
                  cursor: 'pointer',
                  fontSize: '12px',
                  color: '#ffd700',
                  transition: 'all 0.2s',
                }}
              >
                📁 Upload Signature (.png)
              </label>
              <input
                type="file"
                id="principal-sign-upload"
                style={{ display: 'none' }}
                accept="image/*"
                onChange={(e) => handleFileChange(e, 'sig')}
              />
              {principalSignBase64 && (
                <div
                  id="principal-sign-preview-wrap"
                  style={{
                    display: 'flex',
                    background: 'rgba(255,255,255,0.05)',
                    border: '1px solid rgba(255,215,0,0.2)',
                    borderRadius: '6px',
                    padding: '6px 10px',
                    alignItems: 'center',
                    gap: '10px',
                  }}
                >
                  <img
                    id="principal-sign-preview-img"
                    style={{ height: '40px', filter: 'brightness(0.9) contrast(1.1)' }}
                    src={principalSignBase64}
                    alt="Principal Signature"
                  />
                  <button
                    onClick={() => setPrincipalSignBase64(undefined)}
                    style={{
                      background: 'none',
                      border: 'none',
                      color: '#ff6b6b',
                      fontSize: '11px',
                      cursor: 'pointer',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    ✕ Remove
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Department Managers Card (Phase 5) */}
          <div
            className="form-group"
            style={{
              marginTop: '20px',
              padding: '16px',
              borderRadius: '10px',
              background: 'var(--bg-card, rgba(255,255,255,0.03))',
              border: '1px solid var(--border-color, rgba(255,255,255,0.1))',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
              <div>
                <label style={{ fontSize: '15px', fontWeight: '700', color: 'var(--text-main)' }}>
                  🏛️ Department Managers & Signatures
                </label>
                <div style={{ fontSize: '12px', color: 'var(--text-dim)', marginTop: '2px' }}>
                  Configure section managers (Headmaster, Nursery Manager, Principal). The correct signature & title will automatically print on report cards based on the student's class.
                </div>
              </div>
              <button
                type="button"
                className="btn-primary"
                onClick={openAddDeptMgr}
                style={{ padding: '6px 12px', fontSize: '12px', whiteSpace: 'nowrap' }}
              >
                ＋ Add Section
              </button>
            </div>

            {deptManagers.length === 0 ? (
              <div style={{ padding: '12px', fontSize: '12px', color: 'var(--text-dim)', fontStyle: 'italic', background: 'rgba(255,255,255,0.02)', borderRadius: '6px' }}>
                No section managers configured yet. All report cards use the default principal signature above.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '10px' }}>
                {deptManagers.map((mgr) => {
                  let prefixesDisplay = '';
                  try {
                    const arr = typeof mgr.class_prefixes === 'string' ? JSON.parse(mgr.class_prefixes) : mgr.class_prefixes;
                    if (Array.isArray(arr)) prefixesDisplay = arr.join(', ');
                  } catch (_) {
                    prefixesDisplay = String(mgr.class_prefixes || '');
                  }
                  return (
                    <div
                      key={mgr.id || mgr.section_name}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '10px 14px',
                        borderRadius: '8px',
                        background: 'rgba(255,255,255,0.04)',
                        border: '1px solid rgba(255,255,255,0.08)',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                        {mgr.sign_base64 ? (
                          <img src={mgr.sign_base64} alt={mgr.manager_title} style={{ height: '32px', maxWidth: '80px', objectFit: 'contain' }} />
                        ) : (
                          <div style={{ width: '32px', height: '32px', borderRadius: '4px', background: 'rgba(255,255,255,0.1)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '14px' }}>✍️</div>
                        )}
                        <div>
                          <div style={{ fontWeight: '700', fontSize: '13px', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                            <span>{mgr.section_name}</span>
                            <span style={{ fontSize: '10px', padding: '2px 6px', borderRadius: '4px', background: 'rgba(0,229,255,0.15)', color: '#00e5ff' }}>
                              {mgr.manager_title}: {mgr.manager_name || '—'}
                            </span>
                            {(() => {
                              const parsed = parseDeptGradingScale(mgr.grading_scale);
                              if (parsed.components && parsed.components.length > 0) {
                                return (
                                  <span style={{ fontSize: '10px', padding: '2px 6px', borderRadius: '4px', background: 'rgba(16,185,129,0.15)', color: '#34d399' }}>
                                    {parsed.components.map((c) => `${c.label || c.key} (${c.max})`).join(' + ')}
                                  </span>
                                );
                              }
                              return null;
                            })()}
                          </div>
                          <div style={{ fontSize: '11px', color: 'var(--text-dim)', marginTop: '2px' }}>
                            Class prefixes: <code>{prefixesDisplay || 'None'}</code>
                          </div>
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <button
                          type="button"
                          onClick={() => openEditDeptMgr(mgr)}
                          style={{ padding: '4px 8px', fontSize: '11px', background: 'rgba(255,255,255,0.1)', border: 'none', borderRadius: '4px', cursor: 'pointer', color: '#fff' }}
                        >
                          ✏️ Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => mgr.id && handleDeleteDeptManager(mgr.id)}
                          style={{ padding: '4px 8px', fontSize: '11px', background: 'rgba(255,107,107,0.2)', border: 'none', borderRadius: '4px', cursor: 'pointer', color: '#ff6b6b' }}
                        >
                          🗑 Delete
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Department Manager Edit/Add Modal */}
          {showDeptMgrModal && (
            <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.7)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10000 }}>
              <div style={{ background: '#1e293b', padding: '24px', borderRadius: '12px', width: '520px', maxWidth: '92%', maxHeight: '88vh', overflowY: 'auto', border: '1px solid rgba(255,255,255,0.1)', boxShadow: '0 20px 25px -5px rgba(0,0,0,0.5)' }}>
                <h3 style={{ margin: '0 0 16px 0', fontSize: '16px', color: '#fff' }}>
                  {editingDeptMgr ? 'Edit Section & Results Config' : 'Add Section & Results Config'}
                </h3>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                  <div>
                    <label style={{ fontSize: '12px', color: 'var(--text-dim)', display: 'block', marginBottom: '4px' }}>Section Name *</label>
                    <input
                      type="text"
                      className="form-control"
                      placeholder="e.g. Primary, Secondary, Nursery"
                      value={deptSectionName}
                      onChange={(e) => setDeptSectionName(e.target.value)}
                      style={{ width: '100%', padding: '8px 12px', background: 'rgba(0,0,0,0.2)', border: '1px solid rgba(255,255,255,0.2)', borderRadius: '6px', color: '#fff' }}
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: '12px', color: 'var(--text-dim)', display: 'block', marginBottom: '4px' }}>Class Prefixes (comma separated) *</label>
                    <input
                      type="text"
                      className="form-control"
                      placeholder="e.g. Nursery, Beginners, Reading Readiness, JSS, SSS"
                      value={deptClassPrefixes}
                      onChange={(e) => setDeptClassPrefixes(e.target.value)}
                      style={{ width: '100%', padding: '8px 12px', background: 'rgba(0,0,0,0.2)', border: '1px solid rgba(255,255,255,0.2)', borderRadius: '6px', color: '#fff' }}
                    />
                    <div style={{ fontSize: '10px', color: 'var(--text-dim)', marginTop: '2px' }}>
                      Classes matching these prefixes inherit this section&apos;s manager signature and result rules.
                    </div>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                    <div>
                      <label style={{ fontSize: '12px', color: 'var(--text-dim)', display: 'block', marginBottom: '4px' }}>Manager Title *</label>
                      <select
                        value={deptManagerTitle}
                        onChange={(e) => setDeptManagerTitle(e.target.value)}
                        style={{ width: '100%', padding: '8px 12px', background: '#0f172a', border: '1px solid rgba(255,255,255,0.2)', borderRadius: '6px', color: '#fff' }}
                      >
                        <option value="Headmaster">Headmaster</option>
                        <option value="Headmistress">Headmistress</option>
                        <option value="Principal">Principal</option>
                        <option value="Nursery Manager">Nursery Manager</option>
                        <option value="Director">Director</option>
                        <option value="Vice Principal">Vice Principal</option>
                      </select>
                    </div>
                    <div>
                      <label style={{ fontSize: '12px', color: 'var(--text-dim)', display: 'block', marginBottom: '4px' }}>Manager Name</label>
                      <input
                        type="text"
                        className="form-control"
                        placeholder="e.g. Dr. A. B. Cole"
                        value={deptManagerName}
                        onChange={(e) => setDeptManagerName(e.target.value)}
                        style={{ width: '100%', padding: '8px 12px', background: 'rgba(0,0,0,0.2)', border: '1px solid rgba(255,255,255,0.2)', borderRadius: '6px', color: '#fff' }}
                      />
                    </div>
                  </div>
                  <div>
                    <label style={{ fontSize: '12px', color: 'var(--text-dim)', display: 'block', marginBottom: '4px' }}>Signature Image (.png)</label>
                    <input
                      type="file"
                      accept="image/*"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) {
                          const reader = new FileReader();
                          reader.onload = (ev) => setDeptSignBase64(ev.target?.result as string);
                          reader.readAsDataURL(file);
                        }
                      }}
                      style={{ fontSize: '11px', color: '#ccc' }}
                    />
                    {deptSignBase64 && (
                      <div style={{ marginTop: '6px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <img src={deptSignBase64} alt="Signature Preview" style={{ height: '30px' }} />
                        <button type="button" onClick={() => setDeptSignBase64(undefined)} style={{ background: 'none', border: 'none', color: '#ff6b6b', fontSize: '10px', cursor: 'pointer' }}>✕ Clear</button>
                      </div>
                    )}
                  </div>

                  {/* Section Assessment & Results Configurator */}
                  <div style={{ marginTop: '6px', padding: '12px', borderRadius: '8px', background: 'rgba(15, 23, 42, 0.7)', border: '1px solid rgba(0, 229, 255, 0.2)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                      <span style={{ fontSize: '12px', fontWeight: 700, color: '#00e5ff' }}>📊 Section Results Structure</span>
                      <select
                        value={deptResultMode}
                        onChange={(e) => setDeptResultMode(e.target.value as 'inherit' | 'custom')}
                        style={{ padding: '4px 8px', fontSize: '11px', background: '#0f172a', border: '1px solid rgba(255,255,255,0.2)', borderRadius: '4px', color: '#fff' }}
                      >
                        <option value="inherit">Inherit School Default</option>
                        <option value="custom">Custom Section Breakdown</option>
                      </select>
                    </div>

                    {deptResultMode === 'custom' && (
                      <>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '10px' }}>
                          <button
                            type="button"
                            onClick={() => {
                              setDeptComponents([{ key: 'Exam', label: 'Exam', max: 100 }]);
                              setDeptIncludeAttendance('exclude');
                              setDeptAttendanceWeight('0');
                            }}
                            style={{ padding: '4px 8px', fontSize: '10px', fontWeight: 700, borderRadius: '4px', background: 'rgba(16,185,129,0.2)', color: '#34d399', border: '1px solid rgba(16,185,129,0.35)', cursor: 'pointer' }}
                          >
                            Preset: Exam Only (100% Nursery)
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setDeptComponents([
                                { key: 'CA1', label: 'C.A. 1', max: 10 },
                                { key: 'CA2', label: 'C.A. 2', max: 10 },
                                { key: 'Exam', label: 'Exam', max: 80 },
                              ]);
                            }}
                            style={{ padding: '4px 8px', fontSize: '10px', fontWeight: 700, borderRadius: '4px', background: 'rgba(0,229,255,0.12)', color: '#00e5ff', border: '1px solid rgba(0,229,255,0.25)', cursor: 'pointer' }}
                          >
                            Preset: 10 / 10 / 80
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setDeptComponents([
                                { key: 'CA1', label: 'CA 1', max: 20 },
                                { key: 'CA2', label: 'CA 2', max: 20 },
                                { key: 'Exam', label: 'Exam', max: 60 },
                              ]);
                            }}
                            style={{ padding: '4px 8px', fontSize: '10px', fontWeight: 700, borderRadius: '4px', background: 'rgba(0,229,255,0.12)', color: '#00e5ff', border: '1px solid rgba(0,229,255,0.25)', cursor: 'pointer' }}
                          >
                            Preset: 20 / 20 / 60
                          </button>
                        </div>

                        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginBottom: '8px' }}>
                          {deptComponents.map((comp, idx) => (
                            <div key={idx} style={{ display: 'grid', gridTemplateColumns: '1fr 1.2fr 70px 28px', gap: '6px', alignItems: 'center' }}>
                              <input
                                type="text"
                                placeholder="Key"
                                value={comp.key}
                                onChange={(e) => setDeptComponents(prev => prev.map((c, i) => i === idx ? { ...c, key: e.target.value } : c))}
                                style={{ padding: '5px 8px', fontSize: '11px', background: 'rgba(0,0,0,0.3)', border: '1px solid rgba(255,255,255,0.15)', borderRadius: '4px', color: '#fff' }}
                              />
                              <input
                                type="text"
                                placeholder="Label"
                                value={comp.label}
                                onChange={(e) => setDeptComponents(prev => prev.map((c, i) => i === idx ? { ...c, label: e.target.value } : c))}
                                style={{ padding: '5px 8px', fontSize: '11px', background: 'rgba(0,0,0,0.3)', border: '1px solid rgba(255,255,255,0.15)', borderRadius: '4px', color: '#fff' }}
                              />
                              <input
                                type="number"
                                min={1}
                                placeholder="Max"
                                value={comp.max}
                                onChange={(e) => setDeptComponents(prev => prev.map((c, i) => i === idx ? { ...c, max: Math.max(0, Number(e.target.value) || 0) } : c))}
                                style={{ padding: '5px 6px', fontSize: '11px', textAlign: 'center', background: 'rgba(0,0,0,0.3)', border: '1px solid rgba(255,255,255,0.15)', borderRadius: '4px', color: '#fff' }}
                              />
                              <button
                                type="button"
                                onClick={() => setDeptComponents(prev => prev.length > 1 ? prev.filter((_, i) => i !== idx) : prev)}
                                style={{ padding: '4px', fontSize: '11px', background: 'rgba(255,107,107,0.15)', color: '#ff6b6b', border: 'none', borderRadius: '4px', cursor: 'pointer' }}
                                title="Remove component"
                              >
                                ✕
                              </button>
                            </div>
                          ))}
                        </div>

                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                          <button
                            type="button"
                            onClick={() => setDeptComponents(prev => [...prev, { key: `Comp${prev.length + 1}`, label: `Component ${prev.length + 1}`, max: 10 }])}
                            style={{ padding: '4px 8px', fontSize: '10px', background: 'rgba(255,255,255,0.08)', border: '1px dashed rgba(255,255,255,0.2)', borderRadius: '4px', color: '#cbd5e1', cursor: 'pointer' }}
                          >
                            + Add Component
                          </button>
                          <span style={{ fontSize: '11px', fontWeight: 700, color: '#94a3b8' }}>
                            Components Total: {deptComponents.reduce((s, c) => s + (Number(c.max) || 0), 0)} marks
                          </span>
                        </div>
                      </>
                    )}

                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginTop: '6px' }}>
                      <div>
                        <label style={{ fontSize: '10px', color: 'var(--text-dim)', display: 'block', marginBottom: '3px' }}>Class Position Ranking</label>
                        <select
                          value={deptShowPosition}
                          onChange={(e) => setDeptShowPosition(e.target.value as 'inherit' | 'show' | 'hide')}
                          style={{ width: '100%', padding: '5px 8px', fontSize: '11px', background: '#0f172a', border: '1px solid rgba(255,255,255,0.15)', borderRadius: '4px', color: '#fff' }}
                        >
                          <option value="inherit">Inherit School Default</option>
                          <option value="show">Show Position</option>
                          <option value="hide">Hide Position (Nursery)</option>
                        </select>
                      </div>
                      <div>
                        <label style={{ fontSize: '10px', color: 'var(--text-dim)', display: 'block', marginBottom: '3px' }}>Attendance in Grades</label>
                        <select
                          value={deptIncludeAttendance}
                          onChange={(e) => {
                            const val = e.target.value as 'inherit' | 'include' | 'exclude';
                            setDeptIncludeAttendance(val);
                            if (val === 'exclude') setDeptAttendanceWeight('0');
                          }}
                          style={{ width: '100%', padding: '5px 8px', fontSize: '11px', background: '#0f172a', border: '1px solid rgba(255,255,255,0.15)', borderRadius: '4px', color: '#fff' }}
                        >
                          <option value="inherit">{deptResultMode === 'custom' ? 'Disabled for Custom Section' : 'Inherit School Default'}</option>
                          <option value="exclude">Exclude from Subject Score</option>
                          <option value="include">Include Attendance Marks</option>
                        </select>
                      </div>
                    </div>

                    {deptIncludeAttendance === 'include' && (
                      <div style={{ marginTop: '8px' }}>
                        <label style={{ fontSize: '10px', color: 'var(--text-dim)', display: 'block', marginBottom: '3px' }}>Attendance Weight Override (Marks)</label>
                        <input
                          type="number"
                          min={0}
                          placeholder="e.g. 5 or 10"
                          value={deptAttendanceWeight}
                          onChange={(e) => setDeptAttendanceWeight(e.target.value)}
                          style={{ width: '120px', padding: '5px 8px', fontSize: '11px', background: 'rgba(0,0,0,0.3)', border: '1px solid rgba(255,255,255,0.15)', borderRadius: '4px', color: '#fff' }}
                        />
                      </div>
                    )}
                  </div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '20px' }}>
                  <button type="button" onClick={() => setShowDeptMgrModal(false)} style={{ padding: '8px 16px', background: 'rgba(255,255,255,0.1)', border: 'none', borderRadius: '6px', color: '#fff', cursor: 'pointer' }}>Cancel</button>
                  <button type="button" onClick={handleSaveDeptManager} style={{ padding: '8px 16px', background: '#00e5ff', border: 'none', borderRadius: '6px', color: '#000', fontWeight: '700', cursor: 'pointer' }}>Save Section</button>
                </div>
              </div>
            </div>
          )}


          <div
            className="form-group"
            style={{
              background: 'rgba(255,215,0,0.05)',
              padding: '12px',
              borderRadius: '8px',
              border: '1px dashed rgba(255,215,0,0.3)',
            }}
          >
            <label style={{ color: '#ffd700' }}>⭐ Nexus Premium Plan</label>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '6px' }}>
              <input
                type="checkbox"
                id="premium-plan-toggle"
                style={{ width: '16px', height: '16px', accentColor: '#ffd700' }}
                checked={premiumPlan}
                onChange={(e) => setPremiumPlan(e.target.checked)}
              />
              <span style={{ fontSize: '12px', color: '#ccc' }}>
                Enable 'Digital Envelope' HTML Exports for WhatsApp
              </span>
            </div>
          </div>

          <button
            onClick={handleSave}
            disabled={saving}
            className="primary-btn"
            style={{
              marginTop: 'auto',
              background: 'var(--accent)',
              color: 'var(--bg-deep)',
              border: 'none',
              padding: '12px 22px',
              borderRadius: '8px',
              fontWeight: 700,
              cursor: 'pointer',
              fontSize: '14px',
              justifyContent: 'center',
              display: 'flex',
              alignItems: 'center',
              boxShadow: '0 4px 14px rgba(0,229,255,0.25)',
            }}
          >
            {saving ? '⌛ Saving...' : saveStatus === 'success' ? '✅ Saved!' : saveStatus === 'error' ? '❌ Error' : 'Save Identity Shard'}
          </button>
        </div>
      </div>

      {/* ── Data Templates Slide-in Drawer (position:fixed, same pattern as FinancialHub) ── */}
      {isTemplateDrawerOpen && (
        <>
          {/* Dim overlay */}
          <div
            style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 99 }}
            onClick={() => setIsTemplateDrawerOpen(false)}
          />
          {/* Drawer panel */}
          <div
            id="templates-drawer-panel"
            style={{
              position: 'fixed', right: 0, top: 0, bottom: 0, width: '400px',
              background: '#0d1235',
              borderLeft: '1px solid var(--glass-border)',
              zIndex: 100,
              display: 'flex', flexDirection: 'column',
              boxShadow: '-10px 0 40px rgba(0,0,0,0.7)',
            }}
          >
          {/* Drawer Header */}
            <div style={{ padding: '20px', borderBottom: '1px solid var(--glass-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexShrink: 0 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '15px' }}>📋 Data Templates</h3>
                <p style={{ margin: '4px 0 0', fontSize: '11px', color: 'var(--text-dim)' }}>Download templates to bulk import your school data correctly.</p>
              </div>
              <button
                id="close-templates-drawer-btn"
                onClick={() => setIsTemplateDrawerOpen(false)}
                style={{
                  background: 'rgba(255,255,255,0.05)',
                  border: 'none',
                  color: 'var(--text-dim)',
                  fontSize: '18px',
                  width: '32px',
                  height: '32px',
                  borderRadius: '50%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                  transition: 'all 0.2s ease',
                  padding: 0,
                  lineHeight: 1
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = 'rgba(255, 68, 68, 0.2)';
                  e.currentTarget.style.color = '#ff4444';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = 'rgba(255,255,255,0.05)';
                  e.currentTarget.style.color = 'var(--text-dim)';
                }}
              >
                ×
              </button>
            </div>

            {/* Scrollable body */}
            <div style={{ padding: '20px', flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '14px' }}>

        {/* Identity JSON */}
        <div
          className="form-group"
          style={{
            background: 'rgba(0, 229, 255, 0.05)',
            padding: '16px',
            borderRadius: '8px',
            border: '1px dashed rgba(0, 229, 255, 0.3)',
            marginBottom: '12px',
          }}
        >
          <label style={{ color: '#00e5ff', fontSize: '13px', marginBottom: '8px', display: 'block' }}>
            ℹ️ School Identity Template
          </label>
          <p style={{ fontSize: '11px', color: '#aaa', marginBottom: '10px' }}>
            Import branding metadata (Name, Motto, Phone, Theme Colors, etc.) via JSON. Excludes binary Logo/Signature images and Stamp style.
          </p>
          <div style={{ display: 'flex', gap: '8px' }}>
            <a
              href={identityTemplateUri}
              download="Nexus_Identity_Template.json"
              className="secondary-btn"
              style={{
                flex: 1,
                textAlign: 'center',
                fontSize: '11px',
                padding: '8px',
                textDecoration: 'none',
                whiteSpace: 'nowrap',
              }}
            >
              📥 Download JSON
            </a>
            <button
              onClick={() => document.getElementById('identity-json-upload-input')?.click()}
              className="secondary-btn"
              style={{
                flex: 1,
                fontSize: '11px',
                padding: '8px',
                whiteSpace: 'nowrap',
                cursor: 'pointer',
              }}
            >
              📤 Upload JSON
            </button>
          </div>
          <input
            type="file"
            id="identity-json-upload-input"
            accept=".json"
            style={{ display: 'none' }}
            onChange={handleIdentityJSONUpload}
          />
          {identityUploadStatus === 'success' && (
            <p style={{ color: '#4caf50', fontSize: '11px', marginTop: '6px', textAlign: 'center' }}>
              ✅ Identity config loaded! Save to persist.
            </p>
          )}
          {identityUploadStatus === 'wrong_template' && (
            <p style={{ color: '#f59e0b', fontSize: '11px', marginTop: '6px', textAlign: 'center' }}>
              ⚠️ Wrong file — no identity fields found. Download the template and fill it in.
            </p>
          )}
          {identityUploadStatus === 'error' && (
            <p style={{ color: '#ff4444', fontSize: '11px', marginTop: '6px', textAlign: 'center' }}>
              ❌ Invalid JSON — file could not be parsed.
            </p>
          )}
        </div>

        {/* Teachers Template */}
        <div
          className="form-group"
          style={{
            background: 'rgba(0, 229, 255, 0.05)',
            padding: '16px',
            borderRadius: '8px',
            border: '1px dashed rgba(0, 229, 255, 0.3)',
            marginBottom: '12px',
          }}
        >
          <label style={{ color: '#00e5ff', fontSize: '13px', marginBottom: '8px', display: 'block' }}>
            🧑‍🏫 Teachers Template
          </label>
          <p style={{ fontSize: '11px', color: '#aaa', marginBottom: '10px' }}>
            Columns: <code>Teacher_ID, Teacher_Name, Teacher_Phone, Class, Subjects, Class_Host</code> — classes and subjects pipe-delimited, Class_Host is TRUE/FALSE or an explicit class arm.
          </p>
          <a
            href="data:text/csv;charset=utf-8,Teacher_ID,Teacher_Name,Teacher_Phone,Class,Subjects,Class_Host%0ATCH-01,John%20Doe,08012345678,JSS%201%20Gold|JSS%201%20Silver,Mathematics|English%20Language,JSS%201%20Gold"
            download="Nexus_Teachers_Template.csv"
            className="secondary-btn"
            style={{
              display: 'block',
              textAlign: 'center',
              width: '100%',
              fontSize: '12px',
              padding: '8px',
              textDecoration: 'none',
            }}
          >
            📥 Download Teachers.csv
          </a>
        </div>

        {/* Students Template */}
        <div
          className="form-group"
          style={{
            background: 'rgba(0, 229, 255, 0.05)',
            padding: '16px',
            borderRadius: '8px',
            border: '1px dashed rgba(0, 229, 255, 0.3)',
            marginBottom: '12px',
          }}
        >
          <label style={{ color: '#00e5ff', fontSize: '13px', marginBottom: '8px', display: 'block' }}>
            🎓 Students Template
          </label>
          <p style={{ fontSize: '11px', color: '#aaa', marginBottom: '10px' }}>
            Columns: <code>Student_ID, First_Name, Last_Name, Class, Subjects, Parent_Name, Parent_Email, Parent_Phone, Gender, DOB, Registration_Number</code> (Optional).
          </p>
          <a
            href="data:text/csv;charset=utf-8,Student_ID,First_Name,Last_Name,Class,Subjects,Parent_Name,Parent_Email,Parent_Phone,Gender,DOB,Registration_Number%0ASTU-001,Jane,Smith,JSS%201,English%20Language|Mathematics|Basic%20Science,John%20Smith,john@example.com,08098765432,Female,2015-05-15,REG-100293"
            download="Nexus_Students_Template.csv"
            className="secondary-btn"
            style={{
              display: 'block',
              textAlign: 'center',
              width: '100%',
              fontSize: '12px',
              padding: '8px',
              textDecoration: 'none',
            }}
          >
            📥 Download Students.csv
          </a>
        </div>

        {/* Terminal Architecture */}
        <div
          className="form-group"
          style={{
            background: 'rgba(255, 215, 0, 0.05)',
            padding: '16px',
            borderRadius: '8px',
            border: '1px dashed rgba(255, 215, 0, 0.3)',
            marginTop: '8px',
          }}
        >
          <label style={{ color: '#ffd700', fontSize: '13px', marginBottom: '8px', display: 'block' }}>
            🖥️ Terminal Architecture
          </label>
          <p style={{ fontSize: '11px', color: '#aaa', marginBottom: '10px' }}>
            Select the role of this PC. Changes require a restart.
          </p>
          <select
            className="modern-input"
            id="terminal-mode-select"
            style={{ fontSize: '12px', marginBottom: '8px' }}
            value={terminalMode}
            onChange={(e) => {
              setTerminalMode(e.target.value);
              setShowMasterIp(e.target.value === 'client');
            }}
          >
            <option value="master">Master Node (Runs Database)</option>
            <option value="client">Client Terminal (Connects via IP)</option>
          </select>
          {showMasterIp && (
            <input
              type="text"
              id="master-ip-input"
              className="modern-input"
              placeholder="Master Node IP (e.g., 192.168.1.5)"
              style={{ fontSize: '12px', marginBottom: '8px' }}
              value={masterIp}
              onChange={(e) => setMasterIp(e.target.value)}
            />
          )}
          <button
            onClick={handleApplyTerminalMode}
            className="primary-btn"
            style={{
              width: '100%',
              fontSize: '11px',
              padding: '6px',
              background: 'linear-gradient(135deg, #b8860b, #ffd700)',
              color: '#000',
              justifyContent: 'center',
              boxShadow: 'none',
            }}
          >
            Apply Mode
          </button>
        </div>

        {/* Database Backup */}
        {(!currentAdminUser || currentAdminUser.role_level >= 9) && (
          <div
            className="form-group"
            style={{
              background: 'rgba(0, 229, 255, 0.05)',
              padding: '16px',
              borderRadius: '8px',
              border: '1px dashed rgba(0, 229, 255, 0.3)',
              marginTop: '8px',
            }}
          >
            <label style={{ color: '#00e5ff', fontSize: '13px', marginBottom: '8px', display: 'block' }}>
              💾 Backup Database
            </label>
            <p style={{ fontSize: '11px', color: '#aaa', marginBottom: '10px' }}>
              Save an unencrypted <code>.sqlite</code> snapshot of your database to your local machine without resetting or altering any data.
            </p>
            <button
              onClick={handleBackupDatabase}
              id="backup-db-drawer-btn"
              className="secondary-btn"
              style={{
                width: '100%',
                fontSize: '12px',
                padding: '8px',
                borderColor: '#00e5ff',
                color: '#00e5ff',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
                background: 'transparent',
                cursor: 'pointer',
                border: '1px solid',
                borderRadius: '6px',
              }}
            >
              💾 Save Database Backup
            </button>
          </div>
        )}

        {/* Database Restore */}
        {(!currentAdminUser || currentAdminUser.role_level >= 9) ? (
          <div
            className="form-group"
            style={{
              background: 'rgba(239, 68, 68, 0.05)',
              padding: '16px',
              borderRadius: '8px',
              border: '1px dashed rgba(239, 68, 68, 0.3)',
              marginTop: '8px',
            }}
          >
            <label style={{ color: '#ef4444', fontSize: '13px', marginBottom: '8px', display: 'block' }}>
              🔄 Restore Database Backup
            </label>
            <p style={{ fontSize: '11px', color: '#aaa', marginBottom: '10px' }}>
              Restore your database from an existing <code>.sqlite</code> copy. This will overwrite all current school records.
            </p>
            <button
              onClick={handleRestoreDatabase}
              id="restore-db-btn"
              className="secondary-btn"
              style={{
                width: '100%',
                fontSize: '12px',
                padding: '8px',
                borderColor: '#ef4444',
                color: '#ef4444',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
                background: 'transparent',
                cursor: 'pointer',
                border: '1px solid',
                borderRadius: '6px',
              }}
            >
              🔄 Select Backup file
            </button>
          </div>
        ) : (
          <div
            className="form-group"
            style={{
              background: 'rgba(255,255,255,0.02)',
              padding: '16px',
              borderRadius: '8px',
              border: '1px solid rgba(255,255,255,0.05)',
              marginTop: '8px',
              opacity: 0.6
            }}
          >
            <label style={{ color: '#aaa', fontSize: '13px', marginBottom: '8px', display: 'block' }}>
              🔒 Database Operations Locked
            </label>
            <p style={{ fontSize: '11px', color: '#777', margin: 0 }}>
              Database backup, restore, and factory reset require Superadmin credentials.
            </p>
          </div>
        )}
      </div>{/* end scrollable body */}
    </div>{/* end drawer panel */}
  </>
)}{/* end isTemplateDrawerOpen */}

      {/* ── Admin Profile & Security Modal ── */}
      {isAdminModalOpen && (
        <>
          {/* Dim overlay */}
          <div
            style={{
              position: 'fixed',
              inset: 0,
              background: 'rgba(0,0,0,0.5)',
              backdropFilter: 'blur(4px)',
              zIndex: 999
            }}
            onClick={() => setIsAdminModalOpen(false)}
          />
          {/* Modal Panel */}
          <div
            id="admin-profile-modal-panel"
            style={{
              position: 'fixed',
              left: '50%',
              top: '50%',
              transform: 'translate(-50%, -50%)',
              width: '420px',
              maxHeight: '90vh',
              background: '#0d1235',
              border: '1px solid var(--glass-border)',
              borderRadius: '16px',
              boxShadow: '0 20px 50px rgba(0,0,0,0.6)',
              zIndex: 1000,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden'
            }}
          >
            {/* Modal Header */}
            <div style={{
              padding: '16px 20px',
              borderBottom: '1px solid var(--glass-border)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center'
            }}>
              <h3 style={{ margin: 0, fontSize: '15px', color: '#fff', display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span>👤</span> Admin Profile &amp; Security
              </h3>
              <button
                id="close-admin-modal-btn"
                onClick={() => setIsAdminModalOpen(false)}
                style={{
                  background: 'rgba(255,255,255,0.05)',
                  border: 'none',
                  color: 'var(--text-dim)',
                  fontSize: '18px',
                  width: '32px',
                  height: '32px',
                  borderRadius: '50%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                  transition: 'all 0.2s ease',
                  padding: 0,
                  lineHeight: 1
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = 'rgba(255, 68, 68, 0.2)';
                  e.currentTarget.style.color = '#ff4444';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = 'rgba(255,255,255,0.05)';
                  e.currentTarget.style.color = 'var(--text-dim)';
                }}
              >
                ×
              </button>
            </div>

            {/* Modal Body */}
            <div style={{
              padding: '20px',
              overflowY: 'auto',
              display: 'flex',
              flexDirection: 'column',
              gap: '16px'
            }}>
              {!isProfileUnlocked ? (
                <div style={{
                  padding: '30px 10px',
                  textAlign: 'center',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '16px'
                }}>
                  <div style={{ fontSize: '32px' }}>🔒</div>
                  <div>
                    <h4 style={{ margin: 0, fontSize: '13px', color: '#fff', fontWeight: 600 }}>Security Settings Locked</h4>
                    <p style={{ margin: '6px 0 0', fontSize: '11px', color: 'var(--text-dim)', lineHeight: 1.5 }}>
                      Please authorize to edit admin profile and security credentials.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleUnlockProfile}
                    style={{
                      background: 'rgba(0,229,255,0.1)',
                      border: '1px solid rgba(0,229,255,0.3)',
                      color: '#00e5ff',
                      padding: '8px 16px',
                      borderRadius: '8px',
                      cursor: 'pointer',
                      fontSize: '12px',
                      fontWeight: 600,
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px'
                    }}
                  >
                    🔓 Unlock Profile
                  </button>
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                  {/* Circular Avatar */}
                  <div className="avatar-uploader-container">
                    <div
                      className="avatar-uploader-circle"
                      onClick={() => document.getElementById('avatar-upload-input')?.click()}
                    >
                      {profileAvatar ? (
                        <img
                          src={profileAvatar}
                          alt="Avatar Preview"
                          style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                        />
                      ) : (
                        <span style={{ fontSize: '28px' }}>👤</span>
                      )}
                      <div className="avatar-uploader-overlay">
                        Change
                      </div>
                    </div>
                    <input
                      type="file"
                      id="avatar-upload-input"
                      accept="image/png, image/jpeg"
                      style={{ display: 'none' }}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (!file) return;
                        const reader = new FileReader();
                        reader.onload = (event) => {
                          setProfileAvatar(event.target?.result as string);
                        };
                        reader.readAsDataURL(file);
                      }}
                    />
                    <span style={{ fontSize: '11px', color: 'var(--text-dim)', marginTop: '4px' }}>Admin Avatar</span>
                  </div>

                  <div className="form-group">
                    <label>Admin Username</label>
                    <input
                      type="text"
                      className="modern-input"
                      placeholder="Username"
                      value={profileUsername}
                      onChange={(e) => setProfileUsername(e.target.value)}
                    />
                  </div>

                  <div className="form-group">
                    <label>Recovery Phone Number</label>
                    <input
                      type="text"
                      className="modern-input"
                      placeholder="e.g. +234..."
                      value={profilePhone}
                      onChange={(e) => setProfilePhone(e.target.value)}
                    />
                  </div>

                  <div className="form-group">
                    <label>Recovery Email</label>
                    <input
                      type="email"
                      className="modern-input"
                      placeholder="e.g. admin@school.com"
                      value={profileRecoveryEmail}
                      onChange={(e) => setProfileRecoveryEmail(e.target.value)}
                    />
                  </div>

                  <div className="form-group">
                    <label>Verification Code (PIN or 2FA Code)</label>
                    <input
                      type="password"
                      className="modern-input"
                      placeholder="Enter 4-digit PIN or 6-digit 2FA code"
                      value={verificationCode}
                      onChange={(e) => setVerificationCode(e.target.value)}
                    />
                  </div>

                  <button
                    type="button"
                    onClick={handleSaveProfile}
                    className="primary-btn"
                    style={{
                      background: 'var(--accent)',
                      color: 'var(--bg-deep)',
                      border: 'none',
                      padding: '10px 18px',
                      borderRadius: '8px',
                      fontWeight: 700,
                      cursor: 'pointer',
                      fontSize: '13px',
                      justifyContent: 'center',
                      display: 'flex',
                      alignItems: 'center',
                      boxShadow: '0 4px 14px rgba(0,229,255,0.2)'
                    }}
                  >
                    Save Profile Shard
                  </button>

                  <div style={{
                    margin: '10px 0 0',
                    borderTop: '1px solid rgba(255,255,255,0.06)',
                    paddingTop: '16px'
                  }}>
                    <h4 style={{ fontSize: '11px', color: 'var(--accent)', textTransform: 'uppercase', letterSpacing: '1px', marginBottom: '10px' }}>
                      Two-Factor Authentication (2FA)
                    </h4>

                    {profileTotpEnabled ? (
                      <div style={{
                        background: 'rgba(34,197,94,0.05)',
                        border: '1px solid rgba(34,197,94,0.2)',
                        borderRadius: '8px',
                        padding: '12px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '10px'
                      }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#22c55e', fontSize: '12px', fontWeight: 600 }}>
                          <span>🛡️</span>
                          <span>TOTP 2FA Status: Enabled</span>
                        </div>
                        <p style={{ fontSize: '10px', color: 'var(--text-dim)', margin: 0, lineHeight: 1.4 }}>
                          Secure verification is active. Use your authenticator app to generate codes.
                        </p>
                        <button
                          type="button"
                          onClick={handleDisable2fa}
                          style={{
                            background: 'transparent',
                            border: '1px solid #ff4444',
                            color: '#ff4444',
                            padding: '6px 10px',
                            borderRadius: '6px',
                            cursor: 'pointer',
                            fontSize: '10px',
                            fontWeight: 600,
                            alignSelf: 'flex-start'
                          }}
                        >
                          Disable 2FA
                        </button>
                      </div>
                    ) : isSettingUp2fa ? (
                      <div style={{
                        background: 'rgba(255,255,255,0.02)',
                        border: '1px solid var(--glass-border)',
                        borderRadius: '8px',
                        padding: '12px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '12px'
                      }}>
                        <p style={{ fontSize: '11px', color: '#fff', fontWeight: 600, margin: 0 }}>Scan this QR Code</p>
                        <div style={{ display: 'flex', justifyContent: 'center', background: '#fff', padding: '6px', borderRadius: '8px', alignSelf: 'center' }}>
                          <img src={totpQrUrl} alt="TOTP QR Code" style={{ width: '130px', height: '130px' }} />
                        </div>
                        <div>
                          <p style={{ fontSize: '10px', color: 'var(--text-dim)', margin: '0 0 4px 0' }}>Manual Entry Key:</p>
                          <code style={{ fontSize: '10px', color: '#00e5ff', background: 'rgba(0,0,0,0.3)', padding: '3px 6px', borderRadius: '4px', wordBreak: 'break-all', display: 'block', textAlign: 'center', fontFamily: 'monospace' }}>
                            {totpSecret}
                          </code>
                        </div>
                        <div className="form-group" style={{ margin: 0 }}>
                          <label style={{ fontSize: '10px' }}>Enter 6-Digit Verification Code</label>
                          <input
                            type="text"
                            maxLength={6}
                            className="modern-input"
                            placeholder="000000"
                            style={{ textAlign: 'center', fontSize: '16px', letterSpacing: '3px' }}
                            value={totpVerifyCode}
                            onChange={(e) => setTotpVerifyCode(e.target.value.replace(/[^0-9]/g, ''))}
                          />
                        </div>
                        <div style={{ display: 'flex', gap: '8px' }}>
                          <button
                            type="button"
                            onClick={() => setIsSettingUp2fa(false)}
                            className="secondary-btn"
                            style={{ flex: 1, padding: '6px', fontSize: '10px' }}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={handleVerify2fa}
                            className="primary-btn"
                            style={{ flex: 1, padding: '6px', fontSize: '10px', background: 'var(--accent)', color: 'var(--bg-deep)' }}
                          >
                            Verify &amp; Enable
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div style={{
                        background: 'rgba(255,255,255,0.02)',
                        border: '1px dashed var(--glass-border)',
                        borderRadius: '8px',
                        padding: '12px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '8px'
                      }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: 'var(--text-dim)', fontSize: '11px' }}>
                          <span>🔓</span>
                          <span>TOTP 2FA Status: Disabled</span>
                        </div>
                        <button
                          type="button"
                          onClick={handleStart2faSetup}
                          style={{
                            background: 'rgba(0,229,255,0.1)',
                            border: '1px solid rgba(0,229,255,0.3)',
                            color: '#00e5ff',
                            padding: '6px 12px',
                            borderRadius: '6px',
                            cursor: 'pointer',
                            fontSize: '10px',
                            fontWeight: 600,
                            alignSelf: 'flex-start'
                          }}
                        >
                          Setup 2FA Authenticator
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* ── Staff Accounts Management Modal ── */}
      {isStaffModalOpen && (
        <>
          {/* Dim overlay */}
          <div
            style={{
              position: 'fixed',
              inset: 0,
              background: 'rgba(0,0,0,0.6)',
              backdropFilter: 'blur(5px)',
              zIndex: 999
            }}
            onClick={() => setIsStaffModalOpen(false)}
          />
          {/* Modal Panel */}
          <div
            id="staff-accounts-modal-panel"
            style={{
              position: 'fixed',
              left: '50%',
              top: '50%',
              transform: 'translate(-50%, -50%)',
              width: '740px',
              maxWidth: '95vw',
              maxHeight: '90vh',
              background: '#0d1235',
              border: '1px solid var(--glass-border)',
              borderRadius: '16px',
              boxShadow: '0 20px 50px rgba(0,0,0,0.6)',
              zIndex: 1000,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden'
            }}
          >
            {/* Modal Header */}
            <div style={{
              padding: '16px 20px',
              borderBottom: '1px solid var(--glass-border)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center'
            }}>
              <h3 style={{ margin: 0, fontSize: '15px', color: '#fff', display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span>👥</span> Staff Accounts Directory
              </h3>
              <button
                id="close-staff-modal-btn"
                onClick={() => setIsStaffModalOpen(false)}
                style={{
                  background: 'rgba(255,255,255,0.05)',
                  border: 'none',
                  color: 'var(--text-dim)',
                  fontSize: '18px',
                  width: '32px',
                  height: '32px',
                  borderRadius: '50%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                  transition: 'all 0.2s ease',
                  padding: 0,
                  lineHeight: 1
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = 'rgba(255, 68, 68, 0.2)';
                  e.currentTarget.style.color = '#ff4444';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = 'rgba(255,255,255,0.05)';
                  e.currentTarget.style.color = 'var(--text-dim)';
                }}
              >
                ×
              </button>
            </div>

            {/* Modal Body */}
            <div style={{
              padding: '20px',
              overflowY: 'auto',
              display: 'flex',
              gap: '24px',
              minHeight: '400px'
            }}>
              {/* Left Column: Active Logins List */}
              <div style={{ flex: '1.2', display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <h4 style={{ margin: '0 0 4px 0', fontSize: '13px', color: '#00e5ff', fontWeight: 600 }}>Active Logins</h4>
                <div style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                  overflowY: 'auto',
                  maxHeight: '450px',
                  paddingRight: '6px'
                }}>
                  {staffAccounts.length === 0 ? (
                    <p style={{ color: 'var(--text-dim)', fontSize: '12px', fontStyle: 'italic' }}>No staff logins found.</p>
                  ) : (
                    staffAccounts.map((account) => {
                      const isCurrentUser = currentAdminUser?.id === account.id;
                      const isOnlySuper = account.role_level === 9 && staffAccounts.filter(a => a.role_level === 9).length <= 1;
                      const canDelete = !isCurrentUser && !isOnlySuper;
                      
                      const roleCfg = getRoleConfig(account.role_level);
                      const roleLabel = roleCfg.shortLabel;
                      const roleColor = roleCfg.color;
                      const roleBorder = roleCfg.border;
                      const roleTextColor = roleCfg.textColor;

                      return (
                        <div
                          key={account.id}
                          style={{
                            background: 'rgba(255,255,255,0.02)',
                            border: '1px solid var(--glass-border)',
                            borderRadius: '8px',
                            padding: '10px 12px',
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            transition: 'background 0.2s'
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                            {account.avatar ? (
                              <img
                                src={account.avatar}
                                alt={account.username}
                                style={{ width: '28px', height: '28px', borderRadius: '50%', objectFit: 'cover' }}
                              />
                            ) : (
                              <div style={{
                                width: '28px',
                                height: '28px',
                                borderRadius: '50%',
                                background: 'rgba(255,255,255,0.1)',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                fontSize: '14px',
                                color: '#fff'
                              }}>
                                👤
                              </div>
                            )}
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                              <span style={{ fontSize: '12px', fontWeight: 600, color: '#fff' }}>
                                {account.username} {isCurrentUser && <span style={{ fontSize: '10px', color: 'var(--text-dim)' }}>(You)</span>}
                              </span>
                              {account.phone && (
                                <span style={{ fontSize: '10px', color: 'var(--text-dim)' }}>📞 {account.phone}</span>
                              )}
                            </div>
                          </div>
                          
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <span style={{
                              fontSize: '9px',
                              fontWeight: 600,
                              textTransform: 'uppercase',
                              padding: '2px 6px',
                              borderRadius: '4px',
                              background: roleColor,
                              border: `1px solid ${roleBorder}`,
                              color: roleTextColor,
                              letterSpacing: '0.5px'
                            }}>
                              {roleLabel}
                            </span>
                            <button
                              onClick={() => canDelete && handleDeleteStaff(account.id, account.username)}
                              disabled={!canDelete}
                              style={{
                                background: 'none',
                                border: 'none',
                                color: canDelete ? '#ff4444' : 'rgba(255,255,255,0.15)',
                                cursor: canDelete ? 'pointer' : 'not-allowed',
                                fontSize: '14px',
                                padding: '4px',
                                transition: 'color 0.2s'
                              }}
                              title={
                                isCurrentUser
                                  ? "You cannot delete your own account"
                                  : isOnlySuper
                                    ? "Cannot delete the last Super Admin"
                                    : "Delete Account"
                              }
                            >
                              🗑️
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Right Column: Create Login Form */}
              <div style={{
                flex: '0.8',
                display: 'flex',
                flexDirection: 'column',
                gap: '12px',
                borderLeft: '1px solid var(--glass-border)',
                paddingLeft: '24px'
              }}>
                <h4 style={{ margin: 0, fontSize: '13px', color: '#00e5ff', fontWeight: 600 }}>Create New Login</h4>
                <div style={{ fontSize: '10px', color: '#888', marginTop: '-4px', fontWeight: 600 }}>
                  Accounts: {staffAccounts.length} / ∞
                </div>
                <form onSubmit={handleCreateStaff} style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <div className="form-group" style={{ margin: 0 }}>
                    <label style={{ fontSize: '11px' }}>Username *</label>
                    <input
                      type="text"
                      className="modern-input"
                      style={{ fontSize: '11px', padding: '6px 10px' }}
                      placeholder="e.g. jdoe"
                      value={newStaffUsername}
                      onChange={(e) => setNewStaffUsername(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''))}
                      required
                    />
                  </div>

                  {/* Phase 7: Auth Type Toggle */}
                  <div className="form-group" style={{ margin: 0 }}>
                    <label style={{ fontSize: '11px' }}>Auth Type *</label>
                    <div style={{ display: 'flex', gap: '8px', marginTop: '4px' }}>
                      <button
                        type="button"
                        onClick={() => { setNewStaffAuthType('pin'); setNewStaffPin(''); }}
                        style={{
                          flex: 1, padding: '6px 10px', fontSize: '11px', borderRadius: 'var(--radius-sm)',
                          background: newStaffAuthType === 'pin' ? 'rgba(0,229,255,0.15)' : 'transparent',
                          border: `1px solid ${newStaffAuthType === 'pin' ? 'rgba(0,229,255,0.5)' : 'var(--glass-border)'}`,
                          color: newStaffAuthType === 'pin' ? '#00e5ff' : 'var(--text-dim)',
                          cursor: 'pointer',
                        }}
                      >
                        🔢 PIN
                      </button>
                      <button
                        type="button"
                        onClick={() => { setNewStaffAuthType('password'); setNewStaffPin(''); }}
                        style={{
                          flex: 1, padding: '6px 10px', fontSize: '11px', borderRadius: 'var(--radius-sm)',
                          background: newStaffAuthType === 'password' ? 'rgba(251,191,36,0.15)' : 'transparent',
                          border: `1px solid ${newStaffAuthType === 'password' ? 'rgba(251,191,36,0.5)' : 'var(--glass-border)'}`,
                          color: newStaffAuthType === 'password' ? '#fbbf24' : 'var(--text-dim)',
                          cursor: 'pointer',
                        }}
                      >
                        🔑 Password
                      </button>
                    </div>
                  </div>

                  <div className="form-group" style={{ margin: 0 }}>
                    <label style={{ fontSize: '11px' }}>{newStaffAuthType === 'pin' ? 'PIN * (numeric, min 4 digits)' : 'Password * (min 6 characters)'}</label>
                    <input
                      type="password"
                      className="modern-input"
                      style={{ fontSize: '11px', padding: '6px 10px' }}
                      placeholder={newStaffAuthType === 'pin' ? '••••' : '••••••'}
                      value={newStaffPin}
                      onChange={(e) => setNewStaffPin(newStaffAuthType === 'pin' ? e.target.value.replace(/[^0-9]/g, '') : e.target.value)}
                      required
                    />
                  </div>

                  <div className="form-group" style={{ margin: 0 }}>
                    <label style={{ fontSize: '11px' }}>Role Level *</label>
                    <select
                      className="modern-input"
                      style={{ fontSize: '11px', padding: '6px 10px', background: '#0d1235' }}
                      value={newStaffRole}
                      onChange={(e) => setNewStaffRole(parseInt(e.target.value))}
                    >
                      {SYSTEM_ROLES.filter((r) => r.level < 9).map((r) => {
                        const maxRole = currentAdminUser?.role_level ?? 7;
                        const isAllowed = r.level <= maxRole;
                        return (
                          <option key={r.level} value={r.level} disabled={!isAllowed}>
                            {r.label} (Level {r.level}){r.level > maxRole ? ' — Higher privilege' : ''}
                          </option>
                        );
                      })}
                    </select>
                  </div>

                  <div className="form-group" style={{ margin: 0 }}>
                    <label style={{ fontSize: '11px' }}>WhatsApp Phone (Optional)</label>
                    <input
                      type="text"
                      className="modern-input"
                      style={{ fontSize: '11px', padding: '6px 10px' }}
                      placeholder="e.g. +234..."
                      value={newStaffPhone}
                      onChange={(e) => setNewStaffPhone(e.target.value)}
                    />
                  </div>

                  <div className="form-group" style={{ margin: 0 }}>
                    <label style={{ fontSize: '11px' }}>Security Question (Optional)</label>
                    <input
                      type="text"
                      className="modern-input"
                      style={{ fontSize: '11px', padding: '6px 10px' }}
                      placeholder="e.g. First pet's name"
                      value={newStaffQuestion}
                      onChange={(e) => setNewStaffQuestion(e.target.value)}
                    />
                  </div>

                  <div className="form-group" style={{ margin: 0 }}>
                    <label style={{ fontSize: '11px' }}>Security Answer (Optional)</label>
                    <input
                      type="password"
                      className="modern-input"
                      style={{ fontSize: '11px', padding: '6px 10px' }}
                      placeholder="Answer"
                      value={newStaffAnswer}
                      onChange={(e) => setNewStaffAnswer(e.target.value)}
                    />
                  </div>

                  <button
                    type="submit"
                    className="primary-btn"
                    style={{
                      marginTop: '10px',
                      padding: '8px',
                      fontSize: '11px',
                      background: 'var(--accent)',
                      color: 'var(--bg-deep)',
                      fontWeight: 600,
                      borderRadius: '6px',
                      cursor: 'pointer',
                      border: 'none'
                    }}
                  >
                    Create Account
                  </button>
                </form>
              </div>
            </div>
          </div>
        </>
      )}

      {/* ── Seat Capacity slide-in panel ───────────────────────────────────── */}
      {seatCapPanelOpen && (
        <>
          {/* Backdrop */}
          <div
            onClick={() => setSeatCapPanelOpen(false)}
            style={{
              position: 'fixed', inset: 0, zIndex: 5000,
              background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(4px)',
            }}
          />
          {/* Panel */}
          <div
            className="slide-in-right"
            style={{
              position: 'fixed', top: 0, right: 0, bottom: 0,
              width: 'min(400px, 92vw)', zIndex: 5001,
              background: 'linear-gradient(160deg, #0d1235 0%, #060d24 100%)',
              borderLeft: '1px solid rgba(0,229,255,0.18)',
              boxShadow: '-20px 0 60px rgba(0,0,0,0.5)',
              display: 'flex', flexDirection: 'column', overflow: 'hidden',
            }}
          >
            {/* Panel header */}
            <div style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '20px 24px 16px',
              borderBottom: '1px solid rgba(255,255,255,0.06)',
            }}>
              <div>
                <p style={{ margin: 0, fontSize: '16px', fontWeight: 700, color: '#fff' }}>
                  🎓 Student Seat Capacity
                </p>
                <p style={{ margin: '4px 0 0', fontSize: '11px', color: 'var(--text-dim)' }}>
                  Monitor enrollment vs license limit
                </p>
              </div>
              <button
                onClick={() => setSeatCapPanelOpen(false)}
                style={{
                  background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.12)',
                  borderRadius: '8px', color: 'var(--text-dim)', cursor: 'pointer',
                  fontSize: '18px', lineHeight: 1, padding: '6px 10px',
                  transition: 'all 0.2s',
                }}
                onMouseEnter={(e) => { e.currentTarget.style.color = '#fff'; e.currentTarget.style.background = 'rgba(255,255,255,0.12)'; }}
                onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--text-dim)'; e.currentTarget.style.background = 'rgba(255,255,255,0.06)'; }}
              >
                ✕
              </button>
            </div>

            {/* Panel body */}
            <div style={{ flex: 1, overflowY: 'auto', padding: '24px' }}>
              {(() => {
                const enrolled = (license as any)?.enrolledCount ?? null;

                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>

                    {/* Enrolled count card */}
                    <div style={{
                      padding: '18px 20px',
                      background: 'rgba(0,229,255,0.05)',
                      border: '1px solid rgba(0,229,255,0.18)',
                      borderRadius: '12px',
                    }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: '4px' }}>
                        <div>
                          <p style={{ margin: 0, fontSize: '11px', color: 'var(--text-dim)', textTransform: 'uppercase', letterSpacing: '0.07em', fontWeight: 600 }}>Enrolled Students</p>
                          <p style={{ margin: '4px 0 0', fontSize: '32px', fontWeight: 800, color: '#00e5ff', lineHeight: 1 }}>
                            {enrolled != null ? enrolled : '—'}
                          </p>
                        </div>
                        <div style={{ textAlign: 'right' }}>
                          <p style={{ margin: 0, fontSize: '11px', color: 'var(--text-dim)', textTransform: 'uppercase', letterSpacing: '0.07em', fontWeight: 600 }}>Student Limit</p>
                          <p style={{ margin: '4px 0 0', fontSize: '32px', fontWeight: 800, color: 'var(--text-dim)', lineHeight: 1 }}>
                            ∞
                          </p>
                        </div>
                      </div>
                      <p style={{ margin: '10px 0 0', fontSize: '11px', color: 'var(--text-dim)' }}>
                        Unlimited students — your subscription tier sets the price, not a student cap.
                      </p>
                    </div>

                    {/* Actions */}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                      <button
                        id="license-refresh-btn"
                        onClick={async () => {
                          setQuotaRefreshing(true);
                          setQuotaRefreshMsg('');
                          const res = await refreshQuota();
                          setQuotaRefreshing(false);
                          setQuotaRefreshMsg(res?.ok ? '✅ License refreshed' : '⚠️ Could not refresh');
                          setTimeout(() => setQuotaRefreshMsg(''), 4000);
                        }}
                        disabled={quotaRefreshing}
                        style={{
                          width: '100%', padding: '12px', borderRadius: '8px', cursor: 'pointer',
                          background: 'rgba(0,229,255,0.08)', border: '1px solid rgba(0,229,255,0.3)',
                          color: '#00e5ff', fontWeight: 700, fontSize: '13px',
                          transition: 'all 0.2s',
                        }}
                        onMouseEnter={(e) => { if (!quotaRefreshing) { e.currentTarget.style.background = 'rgba(0,229,255,0.15)'; e.currentTarget.style.borderColor = 'rgba(0,229,255,0.6)'; } }}
                        onMouseLeave={(e) => { e.currentTarget.style.background = 'rgba(0,229,255,0.08)'; e.currentTarget.style.borderColor = 'rgba(0,229,255,0.3)'; }}
                      >
                        {quotaRefreshing ? '⌛ Refreshing…' : '↻ Refresh License'}
                      </button>

                      <button
                        id="manage-subscription-btn"
                        onClick={() => (window as any).electronAPI?.shell?.openExternal?.('https://nexusos.com.ng/portal/billing')}
                        style={{
                          width: '100%', padding: '12px', borderRadius: '8px', cursor: 'pointer',
                          background: 'rgba(255,193,7,0.08)', border: '1px solid rgba(255,193,7,0.3)',
                          color: '#fbbf24', fontWeight: 700, fontSize: '13px',
                          transition: 'all 0.2s',
                        }}
                        onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(255,193,7,0.15)'; e.currentTarget.style.borderColor = 'rgba(255,193,7,0.6)'; }}
                        onMouseLeave={(e) => { e.currentTarget.style.background = 'rgba(255,193,7,0.08)'; e.currentTarget.style.borderColor = 'rgba(255,193,7,0.3)'; }}
                      >
                        ↗ Manage Subscription
                      </button>

                      {quotaRefreshMsg && (
                        <p style={{ margin: 0, fontSize: '12px', textAlign: 'center', color: quotaRefreshMsg.startsWith('✅') ? '#22c55e' : '#fbbf24', fontWeight: 600 }}>
                          {quotaRefreshMsg}
                        </p>
                      )}
                    </div>

                    {/* Info note */}
                    <div style={{ padding: '12px 14px', background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.07)', borderRadius: '8px', fontSize: '11px', color: 'var(--text-dim)', lineHeight: 1.7 }}>
                      💡 <strong style={{ color: '#fff' }}>How it works:</strong> Your active subscription gives your school unlimited students. Tiers (Silver, Gold, Diamond) determine your flat subscription price. Expiry is enforced — keep your subscription active to retain access.
                    </div>

                  </div>
                );
              })()}
            </div>
          </div>
        </>
      )}

    </div>
  );
}


export default Settings;
