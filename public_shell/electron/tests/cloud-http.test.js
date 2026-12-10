import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  cloudFetch,
  isTimeoutError,
  isTransientNetworkError,
  postBootstrapWithFallback,
  resolveCloudFetch,
} = require('../cloud-http.js');

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('cloud-http resilient Electron transport', () => {
  it('prefers electron.net.fetch when app.isReady() is true and falls back when unready', async () => {
    const netFetch = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    const readyFetch = resolveCloudFetch({
      electronModule: {
        app: { isReady: () => true },
        net: { fetch: netFetch },
      },
    });

    await readyFetch('https://api.nexusos.com.ng/health');
    expect(netFetch).toHaveBeenCalledTimes(1);

    const unreadyFetch = resolveCloudFetch({
      electronModule: {
        app: { isReady: () => false },
        net: { fetch: netFetch },
      },
    });
    expect(unreadyFetch).toBe(globalThis.fetch);
  });

  it('detects timeout and transient socket errors across Node and Chromium messages', () => {
    const timeoutErr = Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' });
    const resetErr = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } });
    const netChangedErr = new Error('net::ERR_NETWORK_CHANGED');
    const syntaxErr = new SyntaxError('Unexpected token <');

    expect(isTimeoutError(timeoutErr)).toBe(true);
    expect(isTransientNetworkError(timeoutErr)).toBe(true);
    expect(isTransientNetworkError(resetErr)).toBe(true);
    expect(isTransientNetworkError(netChangedErr)).toBe(true);
    expect(isTransientNetworkError(syntaxErr)).toBe(false);
  });

  it('retries once on transient HTTPS timeout and logs each failed attempt', async () => {
    const warnings = [];
    const logger = { warn: (msg) => warnings.push(msg) };
    const signals = [];

    const fetchImpl = vi
      .fn()
      .mockImplementationOnce((_url, opts) => {
        signals.push(opts.signal);
        return Promise.reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
      })
      .mockImplementationOnce((_url, opts) => {
        signals.push(opts.signal);
        return Promise.resolve(jsonResponse({ ok: true, school: { name: 'Dapson' } }));
      });

    const result = await postBootstrapWithFallback(
      { slug: 'dms', email: 'brytebee@gmail.com', isDev: false, action: 'verify', otpCode: '123456' },
      {
        explicitApiUrl: 'https://api.nexusos.com.ng',
        fetchImpl,
        logger,
        sleepFn: () => Promise.resolve(),
        timeoutMs: 20000,
      }
    );

    expect(result.bootstrapData?.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(signals[0]).not.toBe(signals[1]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('[Bootstrap:verify] Attempt 1/2 failed for https://api.nexusos.com.ng/api/sync/bootstrap');
    expect(warnings[0]).toContain('TimeoutError');
  });

  it('returns timeout error shape and preserves diagnostics when all HTTPS retries time out', async () => {
    const warnings = [];
    const logger = { warn: (msg) => warnings.push(msg) };
    const fetchImpl = vi.fn().mockRejectedValue(
      Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    );

    const result = await postBootstrapWithFallback(
      { slug: 'dms', email: 'brytebee@gmail.com', isDev: true, action: 'verify', otpCode: '123456' },
      {
        explicitApiUrl: 'https://api.nexusos.com.ng',
        fetchImpl,
        logger,
        sleepFn: () => Promise.resolve(),
      }
    );

    expect(result.fail).toEqual({
      ok: false,
      reason: 'timeout',
      message: 'Request timed out. Check your internet connection and try again.',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain('Attempt 2/2 failed');
  });

  it('does not retry non-transient errors inside cloudFetch or hard-fail API responses', async () => {
    const warnings = [];
    const fetchImpl = vi.fn().mockRejectedValue(new Error('Malformed TLS certificate'));

    await expect(
      cloudFetch('https://api.nexusos.com.ng/ping', {}, {
        fetchImpl,
        maxAttempts: 2,
        logger: { warn: (m) => warnings.push(m) },
        sleepFn: () => Promise.resolve(),
      })
    ).rejects.toThrow('Malformed TLS certificate');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const hardFailFetch = vi.fn().mockResolvedValue(
      jsonResponse({ ok: false, reason: 'invalid_otp', message: 'Invalid OTP' }, 200)
    );
    const bootstrapRes = await postBootstrapWithFallback(
      { slug: 'dms', email: 'brytebee@gmail.com', isDev: false, action: 'verify', otpCode: '000000' },
      {
        explicitApiUrl: 'https://api.nexusos.com.ng',
        fetchImpl: hardFailFetch,
        logger: { warn: () => {} },
      }
    );
    expect(bootstrapRes.fail).toEqual({
      ok: false,
      reason: 'invalid_otp',
      message: 'Invalid OTP',
    });
    expect(hardFailFetch).toHaveBeenCalledTimes(1);
  });
});
