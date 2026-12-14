import { useState, useEffect, useRef } from 'react';

export interface LicenseStatus {
  tier: 'unified' | 'Unified Suite' | 'Standalone' | 'Silver' | 'Gold' | 'Diamond' | 'INVALID';
  locked: boolean;
  is_activated?: boolean;
  registration_ts?: number;
  payment_hard_locked?: boolean;
  activation_days_left?: number;
  show_activation_warning?: boolean;
  needs_activation?: boolean;
  in_grace?: boolean;
  server_revoked?: boolean;
  expires_at?: number;
  student_count?: number;
  is_demo?: boolean;
  demo_expires_at?: number;
  demo_caps?: Record<string, number>;
  message?: string;
  reason?: 'no_license' | 'expired' | 'tampered' | 'hardware_mismatch' | 'clock_rollback' | 'invalid_tier' | 'server_revoked';
}

export function useLicense() {
  // Fail-closed: locked until the IPC fetch or push-update explicitly confirms
  // a valid status. This prevents ANY render of the app before we know for
  // certain the license is clean — even if the IPC call races or returns null.
  const [license, setLicense] = useState<LicenseStatus>({
    locked: true,
    tier:   'INVALID',
    reason: 'no_license',
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Track whether we've completed at least one fetch so re-fetches and IPC
  // push-updates never flip loading back to true (which would cause the lock
  // screen to unmount and the app to flash through underneath).
  const initialized = useRef(false);

  const fetchLicenseStatus = async () => {
    try {
      if (!initialized.current) setLoading(true);
      if (window.nexusAPI?.getLicenseStatus) {
        const data = await window.nexusAPI.getLicenseStatus();
        if (data) {
          setLicense(data);
        }
        setLoading(false);
        initialized.current = true;
      }
    } catch (err: any) {
      setError(err.message || 'Failed to fetch license status');
      setLoading(false);
      initialized.current = true;
    }
  };

  useEffect(() => {
    fetchLicenseStatus();

    // IPC push-updates (did-finish-load, ui-ready, heartbeat revocation).
    // Always authoritative — update license and release loading.
    if (window.nexusAPI?.onLicenseStatus) {
      window.nexusAPI.onLicenseStatus((status: LicenseStatus) => {
        setLicense(status);
        setLoading(false);
        initialized.current = true;
      });
    }

    // Safety timeout: prevent indefinite dark-screen hang if IPC races or drops
    const safetyTimer = setTimeout(() => {
      if (!initialized.current) {
        setLoading(false);
        initialized.current = true;
      }
    }, 2500);

    return () => clearTimeout(safetyTimer);
  }, []);



  const importLicenseFile = async () => {
    try {
      if (window.nexusAPI?.license?.importFile) {
        const res = await window.nexusAPI.license.importFile();
        return res;
      }
      return { ok: false, reason: 'license.importFile not available' };
    } catch (err: any) {
      return { ok: false, reason: err.message || 'Import error' };
    }
  };

  const activateOnline = async () => {
    try {
      if (window.nexusAPI?.license?.activateOnline) {
        const res = await window.nexusAPI.license.activateOnline();
        return res;
      }
      return { ok: false, reason: 'license.activateOnline not available' };
    } catch (err: any) {
      return { ok: false, reason: err.message || 'Activation error' };
    }
  };

  const refreshQuota = async () => {
    try {
      if (window.nexusAPI?.license?.refresh) {
        const res = await window.nexusAPI.license.refresh();
        if (res?.licenseStatus) {
          setLicense(res.licenseStatus);
        }
        return res;
      }
      return { ok: false, reason: 'license.refresh not available' };
    } catch (err: any) {
      return { ok: false, reason: err.message || 'Refresh error' };
    }
  };

  return { 
    license, 
    loading, 
    error, 
    refreshLicense: fetchLicenseStatus, 
    refreshQuota,
    importLicenseFile, 
    activateOnline 
  };
}
