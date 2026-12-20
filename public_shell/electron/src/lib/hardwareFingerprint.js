'use strict';

const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const LEGACY_VIRTUAL_NAME_RE = /^(utun|tun|tap|veth|docker|br-|bridge|vbox|vmnet|e1000g|awdl|llw|p2p)/i;
const STRICT_VIRTUAL_NAME_RE = /^(utun|tun|tap|veth|docker|br-|bridge|vbox|vmnet|e1000g|awdl|llw|p2p|ap\d+|anpi\d+|gif\d+|stf\d+)/i;
// Apple T2 / iBridge virtual USB-NCM interface MAC (shared across Macs)
const KNOWN_VIRTUAL_MACS = new Set(['ac:de:48:00:11:22']);

/**
 * Read a persistent OS-level machine UUID that survives Wi-Fi MAC randomization,
 * hotspot/AP interface shifts, VPN tunnels, and USB Ethernet dongles.
 */
function getOsMachineUuid(deps = {}) {
  const platform = deps.platform || process.platform;
  const runExec = deps.execFileSync || execFileSync;
  const fsMod = deps.fs || fs;

  try {
    if (platform === 'darwin') {
      let out = '';
      try {
        out = runExec('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
          encoding: 'utf8',
          timeout: 2000,
        });
      } catch (err) {
        if (!deps.execFileSync && fsMod.existsSync('/usr/sbin/ioreg')) {
          out = runExec('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
            encoding: 'utf8',
            timeout: 2000,
          });
        } else {
          throw err;
        }
      }
      const match = String(out || '').match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/i);
      if (match && match[1]) return match[1].trim().toLowerCase();
    } else if (platform === 'win32') {
      const out = runExec(
        'reg',
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
        { encoding: 'utf8', timeout: 2000 }
      );
      const match = String(out || '').match(/MachineGuid\s+REG_SZ\s+([^\r\n]+)/i);
      if (match && match[1]) return match[1].trim().toLowerCase();
    } else if (platform === 'linux') {
      for (const candidate of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        if (fsMod.existsSync(candidate)) {
          const raw = String(fsMod.readFileSync(candidate, 'utf8') || '').trim().toLowerCase();
          if (raw) return raw;
        }
      }
    }
  } catch (_) {
    // Fall through cleanly to filtered MAC fallback
  }

  return null;
}

/**
 * Legacy pre-v1.2.17 MAC-based hardware fingerprint retained purely so existing
 * desktop installations on the same physical machine do not trigger false lockouts
 * on upgrade from MAC-based binding to OS-UUID binding.
 */
function getLegacyHardwareFingerprint(deps = {}) {
  const osMod = deps.os || os;
  const cpus = osMod.cpus();
  const ifaces = osMod.networkInterfaces();

  const macs = Object.entries(ifaces)
    .filter(([name]) => !LEGACY_VIRTUAL_NAME_RE.test(name))
    .flatMap(([, list]) => list || [])
    .filter((i) => i && !i.internal && i.mac && i.mac !== '00:00:00:00:00:00')
    .map((i) => i.mac.toLowerCase())
    .sort();

  const finalMacs =
    macs.length > 0
      ? macs
      : Object.values(ifaces)
          .flat()
          .filter((i) => i && i.mac && i.mac !== '00:00:00:00:00:00')
          .map((i) => i.mac.toLowerCase())
          .sort();

  return crypto
    .createHash('sha256')
    .update((cpus[0]?.model || '') + finalMacs.join('-'))
    .digest('hex');
}

/**
 * Compute stable hardware fingerprint anchored on the OS machine UUID,
 * falling back to strictly filtered hardware MACs if no OS UUID is available.
 */
function getHardwareFingerprint(deps = {}) {
  const osMod = deps.os || os;
  const cpus = osMod.cpus();
  const cpuModel = cpus[0]?.model || '';

  const machineUuid = getOsMachineUuid(deps);
  if (machineUuid) {
    return crypto
      .createHash('sha256')
      .update(`${cpuModel}::uuid:${machineUuid}`)
      .digest('hex');
  }

  const ifaces = osMod.networkInterfaces();
  const macs = Object.entries(ifaces)
    .filter(([name]) => !STRICT_VIRTUAL_NAME_RE.test(name))
    .flatMap(([, list]) => list || [])
    .filter(
      (i) =>
        i &&
        !i.internal &&
        i.mac &&
        i.mac !== '00:00:00:00:00:00' &&
        !KNOWN_VIRTUAL_MACS.has(i.mac.toLowerCase())
    )
    .map((i) => i.mac.toLowerCase())
    .sort();

  const uniqueMacs = Array.from(new Set(macs));
  const finalMacs =
    uniqueMacs.length > 0
      ? uniqueMacs
      : Object.values(ifaces)
          .flat()
          .filter((i) => i && i.mac && i.mac !== '00:00:00:00:00:00')
          .map((i) => i.mac.toLowerCase())
          .sort();

  return crypto
    .createHash('sha256')
    .update(cpuModel + finalMacs.join('-'))
    .digest('hex');
}

function doesTokenHardwareMatch(tokenHardwareId, deps = {}) {
  const hardwareId = getHardwareFingerprint(deps);
  const legacyHardwareId = getLegacyHardwareFingerprint(deps);

  if (!tokenHardwareId) {
    return { matched: true, hardwareId, legacyHardwareId, matchedViaLegacy: false };
  }
  if (tokenHardwareId === hardwareId) {
    return { matched: true, hardwareId, legacyHardwareId, matchedViaLegacy: false };
  }
  if (tokenHardwareId === legacyHardwareId) {
    return { matched: true, hardwareId, legacyHardwareId, matchedViaLegacy: true };
  }
  return { matched: false, hardwareId, legacyHardwareId, matchedViaLegacy: false };
}

function evaluateDiskLicenseToken(token, verifyTokenFn, toDisplayTierFn, deps = {}) {
  const payload = verifyTokenFn(token);
  if (!payload || !payload.school_id) {
    return { ok: false, reason: 'invalid_payload', payload: null };
  }

  const hwCheck = doesTokenHardwareMatch(payload.hardware_id, deps);
  if (!hwCheck.matched) {
    return {
      ok: false,
      reason: 'hardware_mismatch',
      payload,
      hardwareId: hwCheck.hardwareId,
      legacyHardwareId: hwCheck.legacyHardwareId,
      matchedViaLegacy: false,
    };
  }

  const normalisedTier = (payload.tier || '').toLowerCase();
  const displayTier = typeof toDisplayTierFn === 'function' ? toDisplayTierFn(normalisedTier) : normalisedTier;
  return {
    ok: true,
    payload,
    tier: displayTier,
    normalisedTier,
    hardwareId: hwCheck.hardwareId,
    legacyHardwareId: hwCheck.legacyHardwareId,
    matchedViaLegacy: hwCheck.matchedViaLegacy,
  };
}

module.exports = {
  getOsMachineUuid,
  getLegacyHardwareFingerprint,
  getHardwareFingerprint,
  doesTokenHardwareMatch,
  evaluateDiskLicenseToken,
};
