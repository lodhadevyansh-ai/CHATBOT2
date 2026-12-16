import AnalyticsEvent from '../models/AnalyticsEvent.js';
import { isMongoConnected } from '../db/mongo.js';
import { estimateUsageCost } from '../agents/limits.js';

/**
 * Phase 5 (Stage 6 — P1): Event-Based Analytics Aggregation, Timezone Filtering,
 * Deduplication, Honest Cost Estimation & Formula-Safe CSV Export.
 */

export const MAX_EXPORT_ROWS = 5_000;

export function isValidTimezone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz.trim() }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function formatDateInTimezone(date, timezone = 'UTC') {
  const safeTz = isValidTimezone(timezone) ? timezone.trim() : 'UTC';
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return 'unknown';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(d);
  const y = parts.find((p) => p.type === 'year')?.value || '1970';
  const m = parts.find((p) => p.type === 'month')?.value || '01';
  const day = parts.find((p) => p.type === 'day')?.value || '01';
  return `${y}-${m}-${day}`;
}

/**
 * Resolves UTC [start, end] Date bounds from timeRange + optional custom dates + IANA timezone.
 */
export function resolveAnalyticsDateRange({
  timeRange = '30days',
  startDate = null,
  endDate = null,
  timezone = 'UTC',
  now = new Date()
} = {}) {
  const safeTz = isValidTimezone(timezone) ? timezone.trim() : 'UTC';
  const nowDate = now instanceof Date ? now : new Date(now);

  if (timeRange === 'custom' && startDate) {
    const start = new Date(startDate);
    const end = endDate ? new Date(endDate) : nowDate;
    if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime()) && start <= end) {
      return { start, end, timezone: safeTz, timeRange: 'custom' };
    }
  }

  if (timeRange === 'today') {
    const start = new Date(nowDate.getTime() - 24 * 60 * 60 * 1000);
    // Align to start of current day in requested timezone
    const todayStr = formatDateInTimezone(nowDate, safeTz);
    return { start, end: nowDate, timezone: safeTz, timeRange: 'today', todayKey: todayStr };
  }
  if (timeRange === '7days') {
    return {
      start: new Date(nowDate.getTime() - 7 * 24 * 60 * 60 * 1000),
      end: nowDate,
      timezone: safeTz,
      timeRange: '7days'
    };
  }
  if (timeRange === '30days') {
    return {
      start: new Date(nowDate.getTime() - 30 * 24 * 60 * 60 * 1000),
      end: nowDate,
      timezone: safeTz,
      timeRange: '30days'
    };
  }
  return { start: null, end: nowDate, timezone: safeTz, timeRange: 'all' };
}

/**
 * Deduplicates and computes accurate, fixture-verifiable analytics totals from event records.
 * - Deduplicates generation events by `generationId` so retries/streaming never double-count.
 * - Strictly separates authenticated users vs guest sessions.
 * - Never fabricates missing token counts or unknown model pricing.
 */
export function computeAccurateAnalytics(events = [], { timezone = 'UTC', providerFilter = null, now = new Date() } = {}) {
  const safeTz = isValidTimezone(timezone) ? timezone.trim() : 'UTC';
  const seenGenerationIds = new Set();
  const uniqueAuthUsers = new Set();
  const uniqueGuestSessions = new Set();
  const providerStats = {};
  const modelStats = {};
  const dailyMap = {};

  let totalRequests = 0;
  let successfulRequests = 0;
  let failedRequests = 0;
  let toolCallEvents = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let eventsWithUsage = 0;
  let totalLatencyMs = 0;
  let latencyCount = 0;
  let estimatedCostUsd = 0;
  let eventsWithKnownCost = 0;
  let unknownPricingRequests = 0;

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    if (providerFilter && ev.provider !== providerFilter) continue;

    // Deduplicate message/generation events by generationId
    if (ev.generationId && (ev.type === 'message' || ev.type === 'error')) {
      const dedupeKey = `${ev.generationId}:${ev.status || ev.type}`;
      if (seenGenerationIds.has(ev.generationId) || seenGenerationIds.has(dedupeKey)) {
        continue;
      }
      seenGenerationIds.add(ev.generationId);
      seenGenerationIds.add(dedupeKey);
    }

    const dayKey = formatDateInTimezone(ev.createdAt || now, safeTz);
    if (!dailyMap[dayKey]) {
      dailyMap[dayKey] = {
        date: dayKey,
        requests: 0,
        succeeded: 0,
        failed: 0,
        tokens: 0,
        authUsers: new Set(),
        guestSessions: new Set()
      };
    }

    if (ev.type === 'feature') {
      continue;
    }

    if (ev.requestType === 'tool' || ev.provider === 'tool') {
      toolCallEvents += 1;
    }

    const isError = ev.type === 'error' || ev.status === 'error';
    if (ev.type !== 'message' && ev.type !== 'error') {
      continue;
    }

    totalRequests += 1;
    dailyMap[dayKey].requests += 1;

    if (ev.userId && !ev.isGuest) {
      const uid = String(ev.userId);
      uniqueAuthUsers.add(uid);
      dailyMap[dayKey].authUsers.add(uid);
    } else if (ev.guestSessionId) {
      const gid = String(ev.guestSessionId);
      uniqueGuestSessions.add(gid);
      dailyMap[dayKey].guestSessions.add(gid);
    }

    const prov = ev.provider || 'unknown';
    const mdl = ev.model || 'unknown';

    if (!providerStats[prov]) {
      providerStats[prov] = {
        provider: prov,
        requests: 0,
        succeeded: 0,
        failed: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        latencyTotalMs: 0,
        latencyCount: 0,
        estimatedCostUsd: 0,
        knownCostRequests: 0,
        unknownPricingRequests: 0
      };
    }
    if (!modelStats[mdl]) {
      modelStats[mdl] = {
        model: mdl,
        provider: prov,
        requests: 0,
        succeeded: 0,
        failed: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        knownCostRequests: 0
      };
    }

    providerStats[prov].requests += 1;
    modelStats[mdl].requests += 1;

    if (isError) {
      failedRequests += 1;
      dailyMap[dayKey].failed += 1;
      providerStats[prov].failed += 1;
      modelStats[mdl].failed += 1;
      continue;
    }

    successfulRequests += 1;
    dailyMap[dayKey].succeeded += 1;
    providerStats[prov].succeeded += 1;
    modelStats[mdl].succeeded += 1;

    if (typeof ev.latencyMs === 'number' && Number.isFinite(ev.latencyMs) && ev.latencyMs >= 0) {
      totalLatencyMs += ev.latencyMs;
      latencyCount += 1;
      providerStats[prov].latencyTotalMs += ev.latencyMs;
      providerStats[prov].latencyCount += 1;
    }

    if (ev.usage && typeof ev.usage === 'object') {
      const p = typeof ev.usage.promptTokens === 'number' ? ev.usage.promptTokens : null;
      const c = typeof ev.usage.completionTokens === 'number' ? ev.usage.completionTokens : null;
      const t =
        typeof ev.usage.totalTokens === 'number'
          ? ev.usage.totalTokens
          : p !== null && c !== null
            ? p + c
            : null;
      if (p !== null || c !== null || t !== null) {
        eventsWithUsage += 1;
        if (p !== null) {
          promptTokens += p;
          providerStats[prov].promptTokens += p;
          modelStats[mdl].promptTokens += p;
        }
        if (c !== null) {
          completionTokens += c;
          providerStats[prov].completionTokens += c;
          modelStats[mdl].completionTokens += c;
        }
        if (t !== null) {
          totalTokens += t;
          dailyMap[dayKey].tokens += t;
          providerStats[prov].totalTokens += t;
          modelStats[mdl].totalTokens += t;
        }

        const costEst = estimateUsageCost({ provider: prov, model: mdl, usage: ev.usage });
        if (costEst.known && typeof costEst.estimatedCostUsd === 'number') {
          estimatedCostUsd += costEst.estimatedCostUsd;
          eventsWithKnownCost += 1;
          providerStats[prov].estimatedCostUsd += costEst.estimatedCostUsd;
          providerStats[prov].knownCostRequests += 1;
          modelStats[mdl].estimatedCostUsd += costEst.estimatedCostUsd;
          modelStats[mdl].knownCostRequests += 1;
        } else {
          unknownPricingRequests += 1;
          providerStats[prov].unknownPricingRequests += 1;
        }
      }
    }
  }

  const providers = Object.values(providerStats).map((p) => ({
    provider: p.provider,
    requests: p.requests,
    succeeded: p.succeeded,
    failed: p.failed,
    errorRate: p.requests > 0 ? Number((p.failed / p.requests).toFixed(4)) : 0,
    promptTokens: p.promptTokens,
    completionTokens: p.completionTokens,
    totalTokens: p.totalTokens,
    avgLatencyMs: p.latencyCount > 0 ? Math.round(p.latencyTotalMs / p.latencyCount) : null,
    estimatedCostUsd: p.knownCostRequests > 0 ? Number(p.estimatedCostUsd.toFixed(6)) : null,
    unknownPricingRequests: p.unknownPricingRequests
  }));

  const models = Object.values(modelStats).map((m) => ({
    model: m.model,
    provider: m.provider,
    requests: m.requests,
    succeeded: m.succeeded,
    failed: m.failed,
    promptTokens: m.promptTokens,
    completionTokens: m.completionTokens,
    totalTokens: m.totalTokens,
    estimatedCostUsd: m.knownCostRequests > 0 ? Number(m.estimatedCostUsd.toFixed(6)) : null
  }));

  const daily = Object.values(dailyMap)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({
      date: d.date,
      requests: d.requests,
      succeeded: d.succeeded,
      failed: d.failed,
      tokens: d.tokens,
      uniqueAuthenticatedUsers: d.authUsers.size,
      uniqueGuestSessions: d.guestSessions.size
    }));

  return {
    timezone: safeTz,
    totals: {
      totalRequests,
      successfulRequests,
      failedRequests,
      successRate: totalRequests > 0 ? Number((successfulRequests / totalRequests).toFixed(4)) : 0,
      errorRate: totalRequests > 0 ? Number((failedRequests / totalRequests).toFixed(4)) : 0,
      uniqueAuthenticatedUsers: uniqueAuthUsers.size,
      uniqueGuestSessions: uniqueGuestSessions.size,
      toolCallEvents,
      avgLatencyMs: latencyCount > 0 ? Math.round(totalLatencyMs / latencyCount) : null
    },
    tokens: {
      promptTokens,
      completionTokens,
      totalTokens,
      eventsWithReportedUsage: eventsWithUsage,
      estimatedCostUsd: eventsWithKnownCost > 0 ? Number(estimatedCostUsd.toFixed(6)) : null,
      costIsEstimated: true,
      unknownPricingRequests
    },
    providers,
    models,
    daily
  };
}

/**
 * Queries MongoDB AnalyticsEvent with bounded aggregation/filtering and computes accurate stats.
 */
export async function queryAnalyticsReport({
  timeRange = '30days',
  startDate = null,
  endDate = null,
  timezone = 'UTC',
  provider = null,
  limit = MAX_EXPORT_ROWS
} = {}) {
  const range = resolveAnalyticsDateRange({ timeRange, startDate, endDate, timezone });
  if (!isMongoConnected()) {
    return {
      range,
      ...computeAccurateAnalytics([], { timezone: range.timezone, providerFilter: provider })
    };
  }

  const match = {};
  if (range.start || range.end) {
    match.createdAt = {};
    if (range.start) match.createdAt.$gte = range.start;
    if (range.end) match.createdAt.$lte = range.end;
  }
  if (provider) {
    match.provider = provider;
  }

  const safeLimit = Math.max(1, Math.min(MAX_EXPORT_ROWS, Number(limit) || MAX_EXPORT_ROWS));
  const events = await AnalyticsEvent.aggregate([
    { $match: match },
    { $sort: { createdAt: -1 } },
    { $limit: safeLimit },
    {
      $project: {
        type: 1,
        generationId: 1,
        userId: 1,
        guestSessionId: 1,
        isGuest: 1,
        provider: 1,
        model: 1,
        status: 1,
        requestType: 1,
        latencyMs: 1,
        usage: 1,
        createdAt: 1
      }
    }
  ]);

  return {
    range,
    ...computeAccurateAnalytics(events, { timezone: range.timezone, providerFilter: provider })
  };
}

/**
 * Neutralizes CSV formula injection (Excel/Sheets `=`, `+`, `-`, `@`, tab, CR) and applies RFC 4180 escaping.
 */
export function escapeCsvCell(rawValue) {
  if (rawValue === null || rawValue === undefined) return '';
  let str = String(rawValue);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatAnalyticsCsv(report) {
  const headers = [
    'section',
    'key',
    'provider',
    'requests',
    'succeeded',
    'failed',
    'errorRate',
    'promptTokens',
    'completionTokens',
    'totalTokens',
    'avgLatencyMs',
    'estimatedCostUsd'
  ];

  const rows = [headers.map(escapeCsvCell).join(',')];

  for (const p of report?.providers || []) {
    rows.push(
      [
        'provider',
        p.provider,
        p.provider,
        p.requests,
        p.succeeded,
        p.failed,
        p.errorRate,
        p.promptTokens,
        p.completionTokens,
        p.totalTokens,
        p.avgLatencyMs ?? '',
        p.estimatedCostUsd ?? ''
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }

  for (const m of report?.models || []) {
    rows.push(
      [
        'model',
        m.model,
        m.provider,
        m.requests,
        m.succeeded,
        m.failed,
        '',
        m.promptTokens,
        m.completionTokens,
        m.totalTokens,
        '',
        m.estimatedCostUsd ?? ''
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }

  return rows.join('\r\n');
}
