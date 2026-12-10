'use strict';

/**
 * Resilient HTTP transport for Electron main-process cloud requests.
 *
 * Uses Electron's Chromium-backed `net.fetch` when the app is ready so macOS
 * sleep/wake socket invalidation, OS reachability, and DNS changes are handled
 * cleanly instead of reusing stale Node/undici pooled sockets.
 */

const DEFAULT_HTTPS_TIMEOUT_MS = 20000;
const DEFAULT_LOCAL_TIMEOUT_MS = 2500;
const DEFAULT_RETRY_DELAY_MS = 400;

const HARD_FAIL_REASONS = new Set([
  'slug_mismatch',
  'hardware_mismatch',
  'migration_pending',
  'bad_request',
  'otp_required',
  'invalid_otp',
  'no_active_license',
  'credentials_invalid',
]);

const TRANSIENT_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'ECONNREFUSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
]);

/**
 * Returns true if an error represents a request timeout or abort.
 */
function isTimeoutError(err) {
  if (!err) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  if (err.code === 'ETIMEDOUT' || err.cause?.code === 'ETIMEDOUT') return true;
  if (err.cause?.code === 'UND_ERR_CONNECT_TIMEOUT' || err.cause?.code === 'UND_ERR_HEADERS_TIMEOUT') {
    return true;
  }
  const msg = String(err.message || '');
  return /timed out|ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT/i.test(msg);
}

/**
 * Returns true if an error is a transient transport/network failure worth retrying.
 */
function isTransientNetworkError(err) {
  if (!err) return false;
  if (isTimeoutError(err)) return true;
  const code = err.code || err.cause?.code;
  if (code && TRANSIENT_CODES.has(code)) return true;
  const msg = String(err.message || '');
  return /fetch failed|ECONNRESET|ETIMEDOUT|ERR_NETWORK_CHANGED|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED/i.test(
    msg
  );
}

/**
 * Formats a concise single-line summary of a fetch failure for diagnostic logs.
 */
function formatErrorSummary(err) {
  if (!err) return 'Unknown error';
  const parts = [err.name || 'Error'];
  if (err.message) parts.push(err.message);
  const causeCode = err.code || err.cause?.code;
  if (causeCode) parts.push(`code=${causeCode}`);
  return parts.join(' | ');
}

/**
 * Resolves the best available fetch implementation for the current runtime.
 */
function resolveCloudFetch({ fetchImpl, electronModule } = {}) {
  if (typeof fetchImpl === 'function') return fetchImpl;

  let electronRef = electronModule;
  if (!electronRef) {
    try {
      electronRef = require('electron');
    } catch (_) {
      electronRef = null;
    }
  }

  try {
    const isReady = typeof electronRef?.app?.isReady === 'function' ? electronRef.app.isReady() : false;
    if (isReady && typeof electronRef?.net?.fetch === 'function') {
      return electronRef.net.fetch.bind(electronRef.net);
    }
  } catch (_) {}

  return globalThis.fetch;
}

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

/**
 * Runs an async mapper across items with bounded concurrency.
 */
async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length || 1));

  async function worker() {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await mapper(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

/**
 * Executes a fetch with per-attempt timeout, optional transient retry, and error logging.
 */
async function cloudFetch(url, options = {}, config = {}) {
  const isHttps = String(url).startsWith('https://');
  const timeoutMs = config.timeoutMs ?? (isHttps ? DEFAULT_HTTPS_TIMEOUT_MS : DEFAULT_LOCAL_TIMEOUT_MS);
  const maxAttempts = Math.max(1, config.maxAttempts ?? (isHttps ? 2 : 1));
  const retryDelayMs = config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const label = config.label || 'CloudHTTP';
  const logger = config.logger || console;
  const sleepFn = config.sleepFn || sleep;
  const fetchFn = resolveCloudFetch({
    fetchImpl: config.fetchImpl,
    electronModule: config.electronModule,
  });

  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const startedAt = Date.now();
    try {
      const fetchOptions = {
        ...options,
        signal: AbortSignal.timeout(timeoutMs),
      };
      return await fetchFn(url, fetchOptions);
    } catch (err) {
      lastError = err;
      const elapsedMs = Date.now() - startedAt;
      logger.warn?.(
        `[${label}] Attempt ${attempt}/${maxAttempts} failed for ${url} (${elapsedMs}ms): ${formatErrorSummary(err)}`
      );
      if (attempt < maxAttempts && isTransientNetworkError(err)) {
        await sleepFn(retryDelayMs);
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

/**
 * Downloads a remote student/branding image URL into an offline data URI.
 * Falls back to the original URL if fetching fails so callers stay non-fatal.
 */
async function downloadPhotoAsDataUri(photoUrl, config = {}) {
  if (!photoUrl || typeof photoUrl !== 'string') return null;
  const trimmed = photoUrl.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
    return trimmed;
  }

  try {
    const res = await cloudFetch(trimmed, {}, {
      timeoutMs: config.timeoutMs ?? 6000,
      maxAttempts: config.maxAttempts ?? 2,
      retryDelayMs: config.retryDelayMs ?? 250,
      label: config.label || 'CloudPhoto',
      logger: config.logger,
      sleepFn: config.sleepFn,
      fetchImpl: config.fetchImpl,
      electronModule: config.electronModule,
    });
    if (!res.ok) return trimmed;
    const arrayBuffer = await res.arrayBuffer();
    const mimeType = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
    return `data:${mimeType};base64,${Buffer.from(arrayBuffer).toString('base64')}`;
  } catch (_) {
    return trimmed;
  }
}

/**
 * Calls POST /api/sync/bootstrap across candidate API bases with sleep/wake
 * resilient transport, transient retry on HTTPS, and diagnostic logging.
 */
async function postBootstrapWithFallback(
  { slug, email, hwId, isDev, action = 'verify', otpCode },
  deps = {}
) {
  const explicitApiUrl = String(deps.explicitApiUrl ?? process.env.NEXUS_API_URL ?? '')
    .trim()
    .replace(/\/$/, '');
  const primaryBase =
    explicitApiUrl || (isDev ? 'http://localhost:3001' : 'https://api.nexusos.com.ng');
  const isExplicitHttps = explicitApiUrl.startsWith('https://');
  const candidateBases =
    !isDev || isExplicitHttps
      ? Array.from(new Set([primaryBase, 'https://api.nexusos.com.ng']))
      : Array.from(
          new Set([
            primaryBase,
            'http://localhost:3001',
            'http://127.0.0.1:3001',
            'https://api.nexusos.com.ng',
          ])
        );

  const logger = deps.logger || console;
  let bootstrapData = null;
  let successfulBase = primaryBase;
  let lastFailResponse = null;
  let primaryError = null;
  let lastError = null;

  const payload = {
    slug,
    email,
    action,
    ...(hwId ? { hardware_id: hwId } : {}),
    ...(otpCode ? { otp_code: String(otpCode).trim() } : {}),
  };

  for (let i = 0; i < candidateBases.length; i++) {
    const baseUrl = candidateBases[i];
    const isHttps = baseUrl.startsWith('https://');
    const timeoutMs = deps.timeoutMs ?? (isHttps ? DEFAULT_HTTPS_TIMEOUT_MS : DEFAULT_LOCAL_TIMEOUT_MS);
    const maxAttempts = deps.maxAttempts ?? (isHttps ? 2 : 1);

    try {
      const res = await cloudFetch(
        `${baseUrl}/api/sync/bootstrap`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        {
          timeoutMs,
          maxAttempts,
          retryDelayMs: deps.retryDelayMs,
          label: `Bootstrap:${action}`,
          logger,
          sleepFn: deps.sleepFn,
          fetchImpl: deps.fetchImpl,
          electronModule: deps.electronModule,
        }
      );

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      const rawText = await res.text();
      let data = null;
      if (rawText && (contentType.includes('application/json') || rawText.trim().startsWith('{'))) {
        try {
          data = JSON.parse(rawText);
        } catch (_) {}
      }

      if (!data) {
        throw new Error(`HTTP ${res.status} (non-JSON response from ${baseUrl})`);
      }

      if (!res.ok || !data.ok) {
        if (HARD_FAIL_REASONS.has(data.reason)) {
          return {
            fail: {
              ok: false,
              reason: data.reason,
              message: data.message || `Server returned HTTP ${res.status}`,
            },
          };
        }
        lastFailResponse = {
          ok: false,
          reason: data.reason || 'api_error',
          message: data.message || `Server returned HTTP ${res.status}`,
        };
        continue;
      }

      bootstrapData = data;
      successfulBase = baseUrl;
      break;
    } catch (err) {
      if (i === 0 && !primaryError) primaryError = err;
      lastError = err;
    }
  }

  if (!bootstrapData) {
    if (lastFailResponse) return { fail: lastFailResponse };
    const reportedError = primaryError || lastError;
    const timedOut = isTimeoutError(reportedError);
    return {
      fail: {
        ok: false,
        reason: timedOut ? 'timeout' : 'network_error',
        message: timedOut
          ? 'Request timed out. Check your internet connection and try again.'
          : `Connection failed: ${reportedError?.message || 'Server unreachable'}`,
      },
    };
  }

  return { bootstrapData, successfulBase };
}

module.exports = {
  cloudFetch,
  downloadPhotoAsDataUri,
  formatErrorSummary,
  isTimeoutError,
  isTransientNetworkError,
  mapWithConcurrency,
  postBootstrapWithFallback,
  resolveCloudFetch,
};
