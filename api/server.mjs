import http from 'node:http';
import fs from 'node:fs';

const PORT = Number(process.env.PORT || 3005);
const HOST = process.env.HOST || '0.0.0.0';
const API_BASE = process.env.WEBSHARE_API_BASE || 'https://proxy.webshare.io';
const KEY_FILE = process.env.WEBSHARE_API_KEY_FILE || '';
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 180_000);
const STALE_MAX_AGE_MS = Number(process.env.STALE_MAX_AGE_MS || 1_800_000);
const REFRESH_TIMEOUT_MS = Number(process.env.REFRESH_TIMEOUT_MS || 6_500);
const MAX_UPSTREAM_BYTES = 262_144;
const ALLOWED_BYTES_PER_GB = new Set([1_000_000_000, 1_073_741_824]);

const BYTES_PER_GB = Number(process.env.BYTES_PER_GB || 1_000_000_000);
if (!ALLOWED_BYTES_PER_GB.has(BYTES_PER_GB)) {
  console.error(`Invalid BYTES_PER_GB=${process.env.BYTES_PER_GB}; must be 1000000000 or 1073741824`);
  process.exit(1);
}
const UNIT_BASIS = BYTES_PER_GB === 1_073_741_824 ? 'binary_gib' : 'decimal_gb';

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function requireNonNegFinite(v, field) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    throw new Error(`Invalid numeric field: ${field}`);
  }
  return v;
}

function requireSafeNonNegInt(v, field) {
  if (!Number.isSafeInteger(v) || v < 0) {
    throw new Error(`Invalid integer field: ${field}`);
  }
  return v;
}

function readApiKey(keyFile = KEY_FILE, envKey = process.env.WEBSHARE_API_KEY || '') {
  let raw = '';
  if (keyFile) {
    try {
      raw = fs.readFileSync(keyFile, 'utf8');
    } catch {
      raw = '';
    }
  } else {
    raw = envKey;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'CHANGE_ME' || trimmed.startsWith('#')) {
    return '';
  }
  return trimmed;
}

function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (!headerValue) return 0;
  const trimmed = String(headerValue).trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return 0;
}

async function fetchJson(url, apiKey, signal, fetchImpl = fetch) {
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: {
      Authorization: `Token ${apiKey}`,
      Accept: 'application/json',
    },
    redirect: 'error',
    signal,
  });

  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch {
      // ignore cancel errors
    }
    const err = new Error(`Upstream HTTP ${res.status}`);
    err.status = res.status;
    err.retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
    throw err;
  }

  const reader = res.body?.getReader?.();
  let text = '';
  if (reader) {
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_UPSTREAM_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        throw new Error('Upstream response exceeded size limit');
      }
      chunks.push(value);
    }
    text = Buffer.concat(chunks).toString('utf8');
  } else {
    text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_UPSTREAM_BYTES) {
      throw new Error('Upstream response exceeded size limit');
    }
  }

  const parsed = JSON.parse(text);
  if (!isPlainObject(parsed)) {
    throw new Error('Upstream payload must be a JSON object');
  }
  return parsed;
}

export function createQuotaService(options = {}) {
  const apiBase = options.apiBase || API_BASE;
  const keyFile = options.keyFile !== undefined ? options.keyFile : KEY_FILE;
  const envKey = options.envKey !== undefined ? options.envKey : (process.env.WEBSHARE_API_KEY || '');
  const bytesPerGb = options.bytesPerGb || BYTES_PER_GB;
  const unitBasis = bytesPerGb === 1_073_741_824 ? 'binary_gib' : 'decimal_gb';
  const cacheTtlMs = options.cacheTtlMs ?? CACHE_TTL_MS;
  const staleMaxAgeMs = options.staleMaxAgeMs ?? STALE_MAX_AGE_MS;
  const refreshTimeoutMs = options.refreshTimeoutMs ?? REFRESH_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl || fetch;
  const nowFn = options.nowFn || (() => Date.now());

  let cache = null; // { data, completedAt, cycleEndMs }
  let inFlight = null;
  let backoffUntil = 0;
  let consecutiveFailures = 0;

  async function fetchFreshQuota(apiKey) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Refresh timeout')), refreshTimeoutMs);

    try {
      // Step 1: subscription
      const sub = await fetchJson(`${apiBase}/api/v2/subscription/`, apiKey, controller.signal, fetchImpl);
      const planId = requireSafeNonNegInt(sub.plan, 'plan');
      if (planId <= 0) throw new Error('Invalid plan id');
      if (typeof sub.start_date !== 'string' || typeof sub.end_date !== 'string') {
        throw new Error('Missing start_date or end_date');
      }
      const startMs = Date.parse(sub.start_date);
      const endMs = Date.parse(sub.end_date);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs) {
        throw new Error('Invalid billing cycle dates');
      }

      // Guard Webshare 90-day stats lookback limit (clamp to 89 days if needed)
      const now = nowFn();
      const minAllowedMs = now - 89 * 86_400_000;
      let windowClamped = false;
      let effectiveStart = sub.start_date;
      if (startMs < minAllowedMs) {
        windowClamped = true;
        effectiveStart = new Date(minAllowedMs).toISOString();
      }

      // Step 2 & Step 3 in parallel
      const statsParams = new URLSearchParams({
        plan_id: String(planId),
        timestamp__gte: effectiveStart,
        timestamp__lte: sub.end_date,
      });
      const planUrl = `${apiBase}/api/v2/subscription/plan/${planId}/`;
      const statsUrl = `${apiBase}/api/v2/stats/aggregate/?${statsParams.toString()}`;

      const [planData, statsData] = await Promise.all([
        fetchJson(planUrl, apiKey, controller.signal, fetchImpl),
        fetchJson(statsUrl, apiKey, controller.signal, fetchImpl),
      ]);

      const bandwidthLimit = requireNonNegFinite(planData.bandwidth_limit, 'bandwidth_limit');
      const isUnlimited = bandwidthLimit === 0;
      const replacementsTotal = requireSafeNonNegInt(planData.proxy_replacements_total, 'proxy_replacements_total');
      const replacementsUsed = requireSafeNonNegInt(planData.proxy_replacements_used, 'proxy_replacements_used');
      const replacementsAvailable = requireSafeNonNegInt(planData.proxy_replacements_available, 'proxy_replacements_available');

      const bandwidthTotalBytes = requireNonNegFinite(statsData.bandwidth_total, 'bandwidth_total');
      const bandwidthProjectedBytes =
        statsData.bandwidth_projected === null || statsData.bandwidth_projected === undefined
          ? null
          : requireNonNegFinite(statsData.bandwidth_projected, 'bandwidth_projected');

      const rawUsedGb = bandwidthTotalBytes / bytesPerGb;
      const usedGb = round2(rawUsedGb);
      const totalGb = isUnlimited ? null : round2(bandwidthLimit);

      let remainingGb = null;
      let usagePercent = null;
      if (!isUnlimited && !windowClamped) {
        remainingGb = round2(Math.max(0, bandwidthLimit - rawUsedGb));
        usagePercent = round2((rawUsedGb / bandwidthLimit) * 100);
      }

      const rawProjectedGb =
        !windowClamped && bandwidthProjectedBytes !== null ? bandwidthProjectedBytes / bytesPerGb : null;
      const projectedGb = rawProjectedGb !== null ? round2(rawProjectedGb) : null;
      const projectedOverLimit = !isUnlimited && rawProjectedGb !== null ? rawProjectedGb > bandwidthLimit : false;

      const completedAt = nowFn();
      const snapshot = {
        ok: true,
        used_gb: usedGb,
        total_gb: totalGb,
        remaining_gb: remainingGb,
        usage_percent: usagePercent,
        is_unlimited: isUnlimited,
        window_clamped: windowClamped,
        projected_gb: projectedGb,
        projected_over_limit: projectedOverLimit,
        replacements_used: replacementsUsed,
        replacements_total: replacementsTotal,
        replacements_available: replacementsAvailable,
        cycle_start: sub.start_date,
        cycle_end: sub.end_date,
        updated_at: new Date(completedAt).toISOString(),
        unit_basis: unitBasis,
      };

      cache = { data: snapshot, completedAt, cycleEndMs: endMs };
      consecutiveFailures = 0;
      backoffUntil = 0;
      return snapshot;
    } catch (err) {
      consecutiveFailures += 1;
      const now = nowFn();
      if (err.status === 429) {
        backoffUntil = now + Math.max(60_000, err.retryAfterMs || 0);
      } else if (err.status === 401 || err.status === 403) {
        backoffUntil = now + 60_000;
      } else {
        const delay = Math.min(60_000, 15_000 * 2 ** (consecutiveFailures - 1));
        backoffUntil = now + delay;
      }
      console.error(`[webshare-api] refresh failed: ${err.message}`);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  function formatResponse(entry, now, { cached, stale }) {
    return {
      ...entry.data,
      cached,
      stale,
      previous_cycle: now >= entry.cycleEndMs,
      server_now: new Date(now).toISOString(),
    };
  }

  async function getQuota() {
    const apiKey = readApiKey(keyFile, envKey);
    if (!apiKey) {
      return { status: 503, body: { ok: false, error: 'not_configured' } };
    }

    const now = nowFn();
    if (cache && now - cache.completedAt < cacheTtlMs && now < cache.cycleEndMs) {
      return { status: 200, body: formatResponse(cache, now, { cached: true, stale: false }) };
    }

    if (now < backoffUntil) {
      if (cache && now - cache.completedAt <= staleMaxAgeMs) {
        return { status: 200, body: formatResponse(cache, now, { cached: true, stale: true }) };
      }
      return { status: 503, body: { ok: false, error: 'unavailable' } };
    }

    if (!inFlight) {
      inFlight = fetchFreshQuota(apiKey).finally(() => {
        inFlight = null;
      });
    }

    try {
      await inFlight;
      const doneNow = nowFn();
      return { status: 200, body: formatResponse(cache, doneNow, { cached: false, stale: false }) };
    } catch {
      const failNow = nowFn();
      if (cache && failNow - cache.completedAt <= staleMaxAgeMs) {
        return { status: 200, body: formatResponse(cache, failNow, { cached: true, stale: true }) };
      }
      return { status: 503, body: { ok: false, error: 'unavailable' } };
    }
  }

  return { getQuota };
}

export function createServer(options = {}) {
  const service = createQuotaService(options);

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    const sendJson = (status, payload, extraHeaders = {}) => {
      const body = JSON.stringify(payload);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        ...extraHeaders,
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(body);
      }
    };

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(405, { ok: false, error: 'method_not_allowed' }, { Allow: 'GET, HEAD' });
      return;
    }

    if (req.headers['content-length'] !== undefined || req.headers['transfer-encoding'] !== undefined) {
      sendJson(413, { ok: false, error: 'payload_too_large' }, { Connection: 'close' });
      return;
    }

    if (urlPath === '/health') {
      sendJson(200, { ok: true });
      return;
    }

    if (urlPath === '/api/webshare/quota') {
      const result = await service.getQuota();
      sendJson(result.status, result.body);
      return;
    }

    sendJson(404, { ok: false, error: 'not_found' });
  });

  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = 64;
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = createServer();
  server.listen(PORT, HOST, () => {
    const hasKey = Boolean(readApiKey());
    console.log(`[webshare-api] listening on ${HOST}:${PORT} (unit=${UNIT_BASIS}, key_loaded=${hasKey})`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => {
      server.closeAllConnections?.();
      process.exit(0);
    }, 5_000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

