import { isMongoConnected } from '../db/mongo.js';

const DEFAULT_HTTP_BUCKETS = Object.freeze([0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]);
const DEFAULT_AI_BUCKETS = Object.freeze([0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60]);

const KNOWN_ROUTE_PREFIXES = Object.freeze([
  '/health',
  '/ready',
  '/metrics',
  '/api/health',
  '/api/ready',
  '/api/metrics',
  '/api/auth',
  '/api/chat',
  '/api/documents',
  '/api/models',
  '/api/analytics',
  '/api/images',
  '/api/languages',
  '/api/prompts',
  '/api/search',
  '/api/code-execution',
  '/api/voice'
]);

const ALLOWED_PROVIDERS = new Set(['gemini', 'openai', 'groq', 'openrouter', 'unknown']);

function escapeLabelValue(val) {
  return String(val ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/"/g, '\\"');
}

function formatLabels(labels) {
  const entries = Object.entries(labels || {});
  if (entries.length === 0) return '';
  return `{${entries.map(([k, v]) => `${k}="${escapeLabelValue(v)}"`).join(',')}}`;
}

function labelKey(labels) {
  return Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('|');
}

/**
 * Normalizes an Express request path into a bounded, low-cardinality route label.
 * Never embeds ObjectIds, UUIDs, numeric IDs, query params, or arbitrary user paths.
 */
export function normalizeMetricRoute(req) {
  if (req?.route?.path) {
    const base = typeof req.baseUrl === 'string' ? req.baseUrl : '';
    const routePath = typeof req.route.path === 'string' ? req.route.path : '';
    const combined = `${base}${routePath}`.replace(/\/+/g, '/').replace(/\/$/, '') || '/';
    return combined;
  }

  const rawUrl = String(req?.originalUrl || req?.url || '/');
  const qIdx = rawUrl.indexOf('?');
  const pathOnly = (qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl).replace(/\/+/g, '/');

  const matchesKnown = KNOWN_ROUTE_PREFIXES.some(
    (prefix) => pathOnly === prefix || pathOnly.startsWith(`${prefix}/`)
  );
  if (!matchesKnown) {
    return '/unmatched';
  }

  return pathOnly
    .replace(/\/[0-9a-fA-F]{24}(?=\/|$)/g, '/:id')
    .replace(/\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?=\/|$)/g, '/:uuid')
    .replace(/\/\d+(?=\/|$)/g, '/:num')
    .replace(/\/$/, '') || '/';
}

function sanitizeProvider(provider) {
  const norm = typeof provider === 'string' ? provider.trim().toLowerCase() : 'unknown';
  return ALLOWED_PROVIDERS.has(norm) ? norm : 'unknown';
}

function statusClass(code) {
  const n = Number(code);
  if (!Number.isFinite(n) || n < 100 || n >= 600) return 'other';
  return `${Math.floor(n / 100)}xx`;
}

/**
 * Lightweight, bounded-cardinality Prometheus-compatible metrics registry.
 */
export function createMetricsRegistry({ getDbConnected = isMongoConnected } = {}) {
  const httpRequests = new Map();
  const httpErrors = new Map();
  const httpDuration = new Map();
  const aiRequests = new Map();
  const aiDuration = new Map();
  const aiRetries = new Map();
  const aiTimeouts = new Map();
  const aiFallbacks = new Map();
  const aiTokens = new Map();

  let activeHttpRequests = 0;
  let dbErrorsTotal = 0;

  function incMap(map, labels, amount = 1) {
    const key = labelKey(labels);
    const existing = map.get(key);
    if (existing) {
      existing.value += amount;
    } else {
      map.set(key, { labels, value: amount });
    }
  }

  function observeHistogram(map, buckets, labels, valueSeconds) {
    if (!Number.isFinite(valueSeconds) || valueSeconds < 0) return;
    const key = labelKey(labels);
    let entry = map.get(key);
    if (!entry) {
      entry = {
        labels,
        bucketCounts: new Array(buckets.length).fill(0),
        count: 0,
        sum: 0
      };
      map.set(key, entry);
    }
    for (let i = 0; i < buckets.length; i += 1) {
      if (valueSeconds <= buckets[i]) {
        entry.bucketCounts[i] += 1;
      }
    }
    entry.count += 1;
    entry.sum += valueSeconds;
  }

  function recordHttpRequest({ method = 'GET', route = '/', statusCode = 200, durationSeconds = 0 }) {
    const normMethod = String(method || 'GET').toUpperCase().slice(0, 10);
    const cls = statusClass(statusCode);
    const labels = { method: normMethod, route, status_class: cls };
    incMap(httpRequests, labels, 1);
    if (statusCode >= 400) {
      incMap(httpErrors, labels, 1);
    }
    observeHistogram(httpDuration, DEFAULT_HTTP_BUCKETS, { method: normMethod, route }, durationSeconds);
  }

  function recordAIRequest({
    provider,
    success,
    stream = false,
    durationMs = 0,
    errorCode = null,
    usage = null
  }) {
    const p = sanitizeProvider(provider);
    incMap(aiRequests, { provider: p, status: success ? 'success' : 'error', stream: stream ? 'true' : 'false' }, 1);
    observeHistogram(aiDuration, DEFAULT_AI_BUCKETS, { provider: p }, Math.max(0, durationMs) / 1000);
    if (!success && (errorCode === 'TIMEOUT' || errorCode === 'ETIMEDOUT')) {
      incMap(aiTimeouts, { provider: p }, 1);
    }
    if (success && usage && typeof usage === 'object') {
      const promptTokens = Number(usage.promptTokens ?? usage.prompt);
      const completionTokens = Number(usage.completionTokens ?? usage.completion);
      if (Number.isFinite(promptTokens) && promptTokens > 0) {
        incMap(aiTokens, { provider: p, type: 'prompt' }, promptTokens);
      }
      if (Number.isFinite(completionTokens) && completionTokens > 0) {
        incMap(aiTokens, { provider: p, type: 'completion' }, completionTokens);
      }
    }
  }

  function recordAIRetry(provider) {
    incMap(aiRetries, { provider: sanitizeProvider(provider) }, 1);
  }

  function recordAIFallback(fromProvider, toProvider) {
    incMap(
      aiFallbacks,
      { from_provider: sanitizeProvider(fromProvider), to_provider: sanitizeProvider(toProvider) },
      1
    );
  }

  function recordDBError() {
    dbErrorsTotal += 1;
  }

  function createHttpMetricsMiddleware() {
    return function httpMetricsMiddleware(req, res, next) {
      const startNs = process.hrtime.bigint();
      let recorded = false;
      activeHttpRequests += 1;

      const finalize = () => {
        if (recorded) return;
        recorded = true;
        activeHttpRequests = Math.max(0, activeHttpRequests - 1);
        const durationSeconds = Number(process.hrtime.bigint() - startNs) / 1e9;
        recordHttpRequest({
          method: req.method,
          route: normalizeMetricRoute(req),
          statusCode: res.statusCode,
          durationSeconds
        });
      };

      res.on('finish', finalize);
      res.on('close', finalize);
      return next();
    };
  }

  function renderCounter(lines, name, help, map) {
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} counter`);
    for (const { labels, value } of map.values()) {
      lines.push(`${name}${formatLabels(labels)} ${value}`);
    }
  }

  function renderHistogram(lines, name, help, buckets, map) {
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} histogram`);
    for (const entry of map.values()) {
      for (let i = 0; i < buckets.length; i += 1) {
        lines.push(`${name}_bucket${formatLabels({ ...entry.labels, le: String(buckets[i]) })} ${entry.bucketCounts[i]}`);
      }
      lines.push(`${name}_bucket${formatLabels({ ...entry.labels, le: '+Inf' })} ${entry.count}`);
      lines.push(`${name}_sum${formatLabels(entry.labels)} ${Number(entry.sum.toFixed(6))}`);
      lines.push(`${name}_count${formatLabels(entry.labels)} ${entry.count}`);
    }
  }

  function renderPrometheusText() {
    const lines = [];
    const mem = process.memoryUsage();

    renderCounter(lines, 'chatbot_http_requests_total', 'Total HTTP requests processed', httpRequests);
    renderCounter(lines, 'chatbot_http_request_errors_total', 'Total HTTP 4xx/5xx error responses', httpErrors);
    lines.push('# HELP chatbot_http_active_requests Current in-flight HTTP requests');
    lines.push('# TYPE chatbot_http_active_requests gauge');
    lines.push(`chatbot_http_active_requests ${activeHttpRequests}`);
    renderHistogram(lines, 'chatbot_http_request_duration_seconds', 'HTTP request latency in seconds', DEFAULT_HTTP_BUCKETS, httpDuration);

    renderCounter(lines, 'chatbot_ai_requests_total', 'Total AI provider generation attempts', aiRequests);
    renderCounter(lines, 'chatbot_ai_retries_total', 'Total AI provider retry attempts', aiRetries);
    renderCounter(lines, 'chatbot_ai_timeouts_total', 'Total AI provider timeouts', aiTimeouts);
    renderCounter(lines, 'chatbot_ai_fallbacks_total', 'Total AI provider fallback transitions', aiFallbacks);
    renderCounter(lines, 'chatbot_ai_tokens_total', 'Total AI tokens reported by providers', aiTokens);
    renderHistogram(lines, 'chatbot_ai_request_duration_seconds', 'AI provider response latency in seconds', DEFAULT_AI_BUCKETS, aiDuration);

    lines.push('# HELP chatbot_db_connected MongoDB connection status (1=connected, 0=disconnected)');
    lines.push('# TYPE chatbot_db_connected gauge');
    lines.push(`chatbot_db_connected ${getDbConnected() ? 1 : 0}`);
    lines.push('# HELP chatbot_db_errors_total Total MongoDB connection/driver errors');
    lines.push('# TYPE chatbot_db_errors_total counter');
    lines.push(`chatbot_db_errors_total ${dbErrorsTotal}`);

    lines.push('# HELP chatbot_process_uptime_seconds Process uptime in seconds');
    lines.push('# TYPE chatbot_process_uptime_seconds gauge');
    lines.push(`chatbot_process_uptime_seconds ${Number(process.uptime().toFixed(2))}`);
    lines.push('# HELP chatbot_process_memory_rss_bytes Resident set size memory in bytes');
    lines.push('# TYPE chatbot_process_memory_rss_bytes gauge');
    lines.push(`chatbot_process_memory_rss_bytes ${mem.rss}`);
    lines.push('# HELP chatbot_process_heap_used_bytes V8 heap used in bytes');
    lines.push('# TYPE chatbot_process_heap_used_bytes gauge');
    lines.push(`chatbot_process_heap_used_bytes ${mem.heapUsed}`);
    lines.push('# HELP chatbot_process_heap_total_bytes V8 heap total in bytes');
    lines.push('# TYPE chatbot_process_heap_total_bytes gauge');
    lines.push(`chatbot_process_heap_total_bytes ${mem.heapTotal}`);

    return `${lines.join('\n')}\n`;
  }

  function reset() {
    httpRequests.clear();
    httpErrors.clear();
    httpDuration.clear();
    aiRequests.clear();
    aiDuration.clear();
    aiRetries.clear();
    aiTimeouts.clear();
    aiFallbacks.clear();
    aiTokens.clear();
    activeHttpRequests = 0;
    dbErrorsTotal = 0;
  }

  return {
    recordHttpRequest,
    recordAIRequest,
    recordAIRetry,
    recordAIFallback,
    recordDBError,
    createHttpMetricsMiddleware,
    renderPrometheusText,
    reset
  };
}

export const metrics = createMetricsRegistry();

export default metrics;
