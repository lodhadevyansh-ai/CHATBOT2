import mongoose from 'mongoose';
import { isMongoConnected } from '../db/mongo.js';
import { config } from '../config/index.js';
import { AnalyticsEventRepo, UserRepo } from '../repositories/index.js';
import { readLegacyAnalytics } from '../db/jsonFallback.js';

const serverStartTime = Date.now();

function toValidObjectIdOrNull(id) {
  if (!id) return null;
  if (id instanceof mongoose.Types.ObjectId) return id;
  if (typeof id === 'string' && /^[a-fA-F0-9]{24}$/.test(id)) {
    return new mongoose.Types.ObjectId(id);
  }
  return null;
}

function resolveSinceDate(timeRange = 'all', now = new Date()) {
  if (timeRange === 'today') {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }
  if (timeRange === '7days') {
    return new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  }
  if (timeRange === '30days') {
    return new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  }
  return null;
}

/**
 * Shared aggregation engine over AnalyticsEvent records.
 * - Counts only successful (status !== 'error') message events as successful generations.
 * - Tracks provider-wise and model-wise counts using actual provider/model fields.
 * - Aggregates promptTokens, completionTokens, totalTokens without fabricating missing usage.
 * - Computes average latency and fallback frequency safely across legacy + Phase 2.6 events.
 */
export function aggregateAnalyticsEvents(events = [], now = new Date()) {
  const todayKey = now.toISOString().split('T')[0];
  const commandUsage = {};
  const providerUsage = {};
  const modelUsage = { auto: 0, gemini: 0, openai: 0, groq: 0, copilot: 0 };
  const featureUsage = {};
  const languageUsage = {};
  const latencyBuckets = {};
  const fallbackByOriginalProvider = {};
  const dailyMap = {};
  const guestSessions = new Set();
  const todayActive = new Set();

  let totalGenerations = 0;
  let failedGenerations = 0;
  let todaysMessages = 0;
  let todaysSignups = 0;
  let promptTokensTotal = 0;
  let completionTokensTotal = 0;
  let totalTokensTotal = 0;
  let eventsWithUsage = 0;
  let totalLatencyMs = 0;
  let latencySamples = 0;
  let totalFallbacks = 0;

  for (const ev of events) {
    if (!ev) continue;
    const createdDate = ev.createdAt ? new Date(ev.createdAt) : now;
    const dateStr = Number.isNaN(createdDate.getTime())
      ? todayKey
      : createdDate.toISOString().split('T')[0];

    if (!dailyMap[dateStr]) {
      dailyMap[dateStr] = {
        messages: 0,
        tokens: 0,
        fallbacks: 0,
        activeUsers: new Set(),
        newSignups: 0
      };
    }

    if (ev.type === 'signup') {
      dailyMap[dateStr].newSignups += 1;
      if (dateStr === todayKey) todaysSignups += 1;
      continue;
    }

    if (ev.type === 'feature' && ev.feature) {
      featureUsage[ev.feature] = (featureUsage[ev.feature] || 0) + 1;
      continue;
    }

    if (ev.type === 'error' || (ev.type === 'message' && ev.status === 'error')) {
      failedGenerations += 1;
      continue;
    }

    if (ev.type === 'message') {
      totalGenerations += 1;
      dailyMap[dateStr].messages += 1;
      if (dateStr === todayKey) todaysMessages += 1;

      const actor = ev.userId ? ev.userId.toString() : ev.guestSessionId;
      if (ev.guestSessionId) guestSessions.add(ev.guestSessionId);
      if (actor) {
        dailyMap[dateStr].activeUsers.add(actor);
        if (dateStr === todayKey) todayActive.add(actor);
      }

      if (ev.provider) {
        providerUsage[ev.provider] = (providerUsage[ev.provider] || 0) + 1;
      }

      const mdl = ev.model || 'unknown';
      modelUsage[mdl] = (modelUsage[mdl] || 0) + 1;

      if (ev.fallbackFrom) {
        totalFallbacks += 1;
        dailyMap[dateStr].fallbacks += 1;
        fallbackByOriginalProvider[ev.fallbackFrom] =
          (fallbackByOriginalProvider[ev.fallbackFrom] || 0) + 1;
      }

      if (ev.usage && typeof ev.usage === 'object') {
        const pTok = typeof ev.usage.promptTokens === 'number' ? ev.usage.promptTokens : null;
        const cTok = typeof ev.usage.completionTokens === 'number' ? ev.usage.completionTokens : null;
        const tTok =
          typeof ev.usage.totalTokens === 'number'
            ? ev.usage.totalTokens
            : pTok !== null && cTok !== null
              ? pTok + cTok
              : null;

        if (pTok !== null || cTok !== null || tTok !== null) {
          eventsWithUsage += 1;
          if (pTok !== null) promptTokensTotal += pTok;
          if (cTok !== null) completionTokensTotal += cTok;
          if (tTok !== null) {
            totalTokensTotal += tTok;
            dailyMap[dateStr].tokens += tTok;
          }
        }
      }

      if (ev.command) {
        commandUsage[ev.command] = (commandUsage[ev.command] || 0) + 1;
      }
      if (ev.language) {
        languageUsage[ev.language] = (languageUsage[ev.language] || 0) + 1;
      }
      if (typeof ev.latencyMs === 'number' && Number.isFinite(ev.latencyMs) && ev.latencyMs >= 0) {
        totalLatencyMs += ev.latencyMs;
        latencySamples += 1;
        if (!latencyBuckets[mdl]) {
          latencyBuckets[mdl] = { totalMs: 0, count: 0, minMs: Infinity, maxMs: 0 };
        }
        const b = latencyBuckets[mdl];
        b.totalMs += ev.latencyMs;
        b.count += 1;
        if (ev.latencyMs < b.minMs) b.minMs = ev.latencyMs;
        if (ev.latencyMs > b.maxMs) b.maxMs = ev.latencyMs;
      }
    }
  }

  const latencySummary = {};
  for (const [mdl, b] of Object.entries(latencyBuckets)) {
    latencySummary[mdl] = {
      avgMs: b.count > 0 ? Math.round(b.totalMs / b.count) : 0,
      minMs: b.minMs === Infinity ? 0 : b.minMs,
      maxMs: b.maxMs,
      totalCalls: b.count
    };
  }

  const timeline = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    const dateStr = d.toISOString().split('T')[0];
    const stats = dailyMap[dateStr];
    timeline.push({
      date: dateStr,
      dayLabel: d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }),
      messages: stats ? stats.messages : 0,
      tokens: stats ? stats.tokens : 0,
      fallbacks: stats ? stats.fallbacks : 0,
      activeUsers: stats ? stats.activeUsers.size : 0,
      newSignups: stats ? stats.newSignups : 0
    });
  }

  return {
    totalGenerations,
    failedGenerations,
    todaysMessages,
    todaysSignups,
    guestSessionsCount: guestSessions.size,
    todaysActiveUsers: todayActive.size,
    providerUsage,
    modelUsage,
    tokenUsage: {
      promptTokens: promptTokensTotal,
      completionTokens: completionTokensTotal,
      totalTokens: totalTokensTotal,
      eventsWithUsage
    },
    avgLatencyMs: latencySamples > 0 ? Math.round(totalLatencyMs / latencySamples) : 0,
    fallbackStats: {
      totalFallbacks,
      fallbackRate: totalGenerations > 0 ? Number((totalFallbacks / totalGenerations).toFixed(4)) : 0,
      byOriginalProvider: fallbackByOriginalProvider
    },
    commandUsage,
    featureUsage,
    languageUsage,
    latencyStats: latencySummary,
    timeline
  };
}

export const analyticsService = {
  /**
   * Reliably persists an AI generation analytics event via AnalyticsEventRepo.
   * Safe to await: catches database errors internally so a DB failure never
   * turns a successful AI generation into a failed chat response.
   */
  async trackGeneration({
    generationId = undefined,
    userId = null,
    isGuest = false,
    conversationId = null,
    messageId = null,
    provider = null,
    model = null,
    fallbackFrom = null,
    usage = null,
    latencyMs = null,
    command = null,
    language = 'en',
    requestType = 'chat',
    status = 'ok'
  } = {}) {
    if (!isMongoConnected()) {
      return { recorded: false, reason: 'db_unavailable' };
    }

    const cmdKey = command
      ? (command.startsWith('/') ? command.split(' ')[0].toLowerCase() : `/${command.toLowerCase()}`)
      : null;

    try {
      const event = await AnalyticsEventRepo.record({
        generationId,
        userId: isGuest ? null : toValidObjectIdOrNull(userId),
        guestSessionId: isGuest ? String(userId || 'guest') : null,
        conversationId: toValidObjectIdOrNull(conversationId),
        messageId: toValidObjectIdOrNull(messageId),
        type: 'message',
        requestType,
        provider: provider ? String(provider).toLowerCase() : null,
        model: model ? String(model) : null,
        fallbackFrom: fallbackFrom ? String(fallbackFrom).toLowerCase() : null,
        usage,
        command: cmdKey,
        language: language ? String(language).toLowerCase() : 'en',
        latencyMs: typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs >= 0 ? latencyMs : null,
        status: status === 'error' ? 'error' : 'ok'
      });
      return { recorded: true, event };
    } catch (err) {
      console.warn('Error tracking generation analytics event:', err.message);
      return { recorded: false, error: 'analytics_write_failed' };
    }
  },

  // Backward-compatible wrapper around trackGeneration
  trackMessage: ({
    generationId = undefined,
    userId = null,
    isGuest = false,
    conversationId = null,
    messageId = null,
    provider = null,
    model = null,
    fallbackFrom = null,
    usage = null,
    latencyMs = null,
    command = null,
    language = 'en',
    requestType = 'chat',
    status = 'ok'
  } = {}) => {
    return analyticsService.trackGeneration({
      generationId,
      userId,
      isGuest,
      conversationId,
      messageId,
      provider,
      model,
      fallbackFrom,
      usage,
      latencyMs,
      command,
      language,
      requestType,
      status
    });
  },

  trackSignup: (user = null) => {
    if (!isMongoConnected()) return Promise.resolve({ recorded: false });
    return AnalyticsEventRepo.record({
      userId: toValidObjectIdOrNull(user?._id || user?.id),
      type: 'signup',
      status: 'ok'
    }).catch((err) => {
      console.warn('Error tracking signup analytics event:', err.message);
      return { recorded: false };
    });
  },

  trackFeature: (featureName, model = null, userId = null, provider = null) => {
    if (!isMongoConnected()) return Promise.resolve({ recorded: false });
    return AnalyticsEventRepo.record({
      userId: toValidObjectIdOrNull(userId),
      type: 'feature',
      feature: featureName,
      model: model ? String(model) : null,
      provider: provider ? String(provider).toLowerCase() : null,
      status: 'ok'
    }).catch((err) => {
      console.warn('Error tracking feature analytics event:', err.message);
      return { recorded: false };
    });
  },

  /**
   * Strictly user-scoped usage summary for an authenticated user (User A never sees User B).
   */
  async getUserUsage(userId, timeRange = 'all') {
    if (!isMongoConnected()) {
      throw new Error('Database unavailable: cannot load usage.');
    }
    const validUserId = toValidObjectIdOrNull(userId);
    if (!validUserId) {
      throw new Error('Valid authenticated user ID is required.');
    }

    const now = new Date();
    const since = resolveSinceDate(timeRange, now);
    const events = await AnalyticsEventRepo.queryByUser(validUserId, { since, limit: 5000 });
    const agg = aggregateAnalyticsEvents(events, now);

    return {
      timeRange,
      totalGenerations: agg.totalGenerations,
      failedGenerations: agg.failedGenerations,
      providerUsage: agg.providerUsage,
      modelUsage: agg.modelUsage,
      tokenUsage: agg.tokenUsage,
      avgLatencyMs: agg.avgLatencyMs,
      fallbackStats: agg.fallbackStats,
      latencyStats: agg.latencyStats,
      timeline: agg.timeline
    };
  },

  async getDashboardData(timeRange = 'all', onlineSocketCount = 0) {
    const uptimeSeconds = Math.floor((Date.now() - serverStartTime) / 1000);

    if (!isMongoConnected()) {
      if (config.jsonReadFallback) {
        const legacy = readLegacyAnalytics();
        if (legacy) {
          return {
            timeRange,
            source: 'JSON Read-Only Fallback',
            kpi: {
              totalUsers: legacy.guestCount || 0,
              registeredUsers: 0,
              guestUsers: legacy.guestCount || 0,
              todaysActiveUsers: 0,
              todaysSignups: 0,
              onlineUsersNow: onlineSocketCount,
              totalMessagesSent: legacy.totalMessages || 0,
              totalGenerations: legacy.totalMessages || 0,
              failedGenerations: 0,
              avgLatencyMs: 0,
              todaysMessagesSent: 0,
              serverUptimeSeconds: uptimeSeconds
            },
            providerUsage: {},
            tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, eventsWithUsage: 0 },
            fallbackStats: { totalFallbacks: 0, fallbackRate: 0, byOriginalProvider: {} },
            commandUsage: legacy.commandUsage || {},
            modelUsage: legacy.modelUsage || {},
            featureUsage: legacy.featureUsage || {},
            languageUsage: legacy.languageUsage || {},
            latencyStats: {},
            timeline: [],
            userList: []
          };
        }
      }
      throw new Error('Database unavailable: cannot load analytics.');
    }

    const now = new Date();
    const since = resolveSinceDate(timeRange, now);

    const [events, allUsers] = await Promise.all([
      AnalyticsEventRepo.queryByRange({ since, limit: 10000 }),
      UserRepo.listSummary()
    ]);

    const agg = aggregateAnalyticsEvents(events, now);

    return {
      timeRange,
      kpi: {
        totalUsers: allUsers.length + agg.guestSessionsCount,
        registeredUsers: allUsers.length,
        guestUsers: agg.guestSessionsCount,
        todaysActiveUsers: agg.todaysActiveUsers,
        todaysSignups: agg.todaysSignups,
        onlineUsersNow: onlineSocketCount,
        totalMessagesSent: agg.totalGenerations,
        totalGenerations: agg.totalGenerations,
        failedGenerations: agg.failedGenerations,
        avgLatencyMs: agg.avgLatencyMs,
        todaysMessagesSent: agg.todaysMessages,
        serverUptimeSeconds: uptimeSeconds
      },
      providerUsage: agg.providerUsage,
      modelUsage: agg.modelUsage,
      tokenUsage: agg.tokenUsage,
      fallbackStats: agg.fallbackStats,
      commandUsage: agg.commandUsage,
      featureUsage: agg.featureUsage,
      languageUsage: agg.languageUsage,
      latencyStats: agg.latencyStats,
      timeline: agg.timeline,
      userList: allUsers.map((u) => ({
        id: u._id.toString(),
        username: u.username,
        email: u.email,
        createdAt: u.createdAt || 'N/A'
      }))
    };
  },

  async resetAnalytics() {
    if (!isMongoConnected()) {
      throw new Error('Database unavailable: cannot reset analytics.');
    }
    const deletedCount = await AnalyticsEventRepo.deleteAll();
    return { deletedCount };
  }
};
