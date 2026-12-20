import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  getOsMachineUuid,
  getLegacyHardwareFingerprint,
  getHardwareFingerprint,
  doesTokenHardwareMatch,
  evaluateDiskLicenseToken,
} = require('../src/lib/hardwareFingerprint.js');

const CPU_STUB = [{ model: 'Apple M2 Pro' }];

function makeMockDeps({
  platform = 'darwin',
  uuidOutput = '"IOPlatformUUID" = "E1A61BC7-57EC-564D-AC7E-C0030F2AB39D"',
  interfaces = {},
  machineId = null,
} = {}) {
  return {
    platform,
    execFileSync: () => {
      if (uuidOutput instanceof Error) throw uuidOutput;
      return uuidOutput;
    },
    os: {
      cpus: () => CPU_STUB,
      networkInterfaces: () => interfaces,
    },
    fs: {
      existsSync: (p) => Boolean(machineId && p === '/etc/machine-id'),
      readFileSync: () => machineId || '',
    },
  };
}

describe('OS-UUID Hardware Fingerprinting & Legacy Upgrade Guard', () => {
  it('stays invariant on macOS when ap1, en6 iBridge, en0 randomized MAC, or USB dongles change', () => {
    const depsA = makeMockDeps({
      interfaces: {
        en0: [{ internal: false, mac: 'd6:96:f6:04:50:dc' }],
        en6: [{ internal: false, mac: 'ac:de:48:00:11:22' }],
        ap1: [{ internal: false, mac: 'de:74:9a:e2:77:3b' }],
      },
    });
    const depsB = makeMockDeps({
      interfaces: {
        en0: [{ internal: false, mac: 'aa:bb:cc:dd:ee:ff' }], // Private Wi-Fi Address rotated
        en7: [{ internal: false, mac: '12:34:56:78:9a:bc' }], // USB-C Ethernet plugged in
      },
    });

    const fpA = getHardwareFingerprint(depsA);
    const fpB = getHardwareFingerprint(depsB);

    expect(fpA).toBe(fpB);
    expect(fpA).not.toBe(getLegacyHardwareFingerprint(depsA));
  });

  it('extracts Windows MachineGuid and Linux /etc/machine-id cleanly', () => {
    const winUuid = getOsMachineUuid(
      makeMockDeps({
        platform: 'win32',
        uuidOutput: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    7b8f9c01-1234-4abc-9def-0123456789ab\r\n',
      })
    );
    expect(winUuid).toBe('7b8f9c01-1234-4abc-9def-0123456789ab');

    const linuxUuid = getOsMachineUuid(
      makeMockDeps({
        platform: 'linux',
        machineId: 'f47ac10b58cc4372a5670e02b2c3d479\n',
      })
    );
    expect(linuxUuid).toBe('f47ac10b58cc4372a5670e02b2c3d479');
  });

  it('excludes ap*, awdl*, llw*, and iBridge ac:de:48:00:11:22 in MAC fallback mode', () => {
    const baseIfaces = {
      en0: [{ internal: false, mac: '00:11:22:33:44:55' }],
      en6: [{ internal: false, mac: 'ac:de:48:00:11:22' }],
      ap1: [{ internal: false, mac: 'de:74:9a:e2:77:3b' }],
    };
    const withoutEphemeral = {
      en0: [{ internal: false, mac: '00:11:22:33:44:55' }],
    };

    const fp1 = getHardwareFingerprint(
      makeMockDeps({ uuidOutput: new Error('ioreg unavailable'), interfaces: baseIfaces })
    );
    const fp2 = getHardwareFingerprint(
      makeMockDeps({ uuidOutput: new Error('ioreg unavailable'), interfaces: withoutEphemeral })
    );
    expect(fp1).toBe(fp2);
  });

  it('allows same-machine v1.2.16 legacy MAC binding while rejecting another device', () => {
    const deps = makeMockDeps({
      interfaces: {
        en0: [{ internal: false, mac: '00:11:22:33:44:55' }],
      },
    });
    const currentId = getHardwareFingerprint(deps);
    const legacyId = getLegacyHardwareFingerprint(deps);

    expect(doesTokenHardwareMatch(currentId, deps)).toEqual({
      matched: true,
      hardwareId: currentId,
      legacyHardwareId: legacyId,
      matchedViaLegacy: false,
    });

    expect(doesTokenHardwareMatch(legacyId, deps)).toEqual({
      matched: true,
      hardwareId: currentId,
      legacyHardwareId: legacyId,
      matchedViaLegacy: true,
    });

    expect(doesTokenHardwareMatch('completely-different-machine-hash', deps)).toEqual({
      matched: false,
      hardwareId: currentId,
      legacyHardwareId: legacyId,
      matchedViaLegacy: false,
    });
  });

  it('blocks mismatched disk tokens in evaluateDiskLicenseToken so Connect Cloud cannot relaunch-loop', () => {
    const deps = makeMockDeps({
      interfaces: { en0: [{ internal: false, mac: '00:11:22:33:44:55' }] },
    });
    const verifyFn = () => ({
      school_id: 'cmwf5revg00004pswg447q9fz',
      tier: 'standalone',
      student_cap: 9999,
      licensed_terms: ['2026/2027-T1'],
      hardware_id: 'stale-old-hwid-from-sqlite',
    });

    const rejected = evaluateDiskLicenseToken('tok', verifyFn, (t) => t, deps);
    expect(rejected.ok).toBe(false);
    expect(rejected.reason).toBe('hardware_mismatch');

    const currentId = getHardwareFingerprint(deps);
    const accepted = evaluateDiskLicenseToken(
      'tok',
      () => ({ ...verifyFn(), hardware_id: currentId }),
      (t) => t.toUpperCase(),
      deps
    );
    expect(accepted.ok).toBe(true);
    expect(accepted.tier).toBe('STANDALONE');
  });
});
