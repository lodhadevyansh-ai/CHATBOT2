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

export const analyticsService = {
  // Record message event asynchronously to MongoDB (zero JSON writes)
  trackMessage: ({ userId = null, isGuest = false, model = 'auto', latencyMs = 0, command = null, language = 'en' }) => {
    if (!isMongoConnected()) return;
    const normalizedModel = (model || 'auto').toLowerCase();
    const cmdKey = command
      ? (command.startsWith('/') ? command.split(' ')[0].toLowerCase() : `/${command.toLowerCase()}`)
      : null;

    AnalyticsEventRepo.record({
      userId: isGuest ? null : toValidObjectIdOrNull(userId),
      guestSessionId: isGuest ? String(userId || 'guest') : null,
      type: 'message',
      provider: normalizedModel === 'auto' ? null : normalizedModel,
      model: normalizedModel,
      command: cmdKey,
      language: language ? language.toLowerCase() : 'en',
      latencyMs: latencyMs > 0 ? latencyMs : null,
      status: 'ok'
    }).catch((err) => {
      console.warn('Error tracking message analytics event:', err.message);
    });
  },

  trackSignup: (user = null) => {
    if (!isMongoConnected()) return;
    AnalyticsEventRepo.record({
      userId: toValidObjectIdOrNull(user?._id || user?.id),
      type: 'signup',
      status: 'ok'
    }).catch((err) => {
      console.warn('Error tracking signup analytics event:', err.message);
    });
  },

  trackFeature: (featureName, model = 'auto', userId = null) => {
    if (!isMongoConnected()) return;
    const normalizedModel = (model || 'auto').toLowerCase();
    AnalyticsEventRepo.record({
      userId: toValidObjectIdOrNull(userId),
      type: 'feature',
      feature: featureName,
      model: normalizedModel,
      provider: normalizedModel === 'auto' ? null : normalizedModel,
      status: 'ok'
    }).catch((err) => {
      console.warn('Error tracking feature analytics event:', err.message);
    });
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
              todaysMessagesSent: 0,
              serverUptimeSeconds: uptimeSeconds
            },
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
    let since = null;
    if (timeRange === 'today') {
      since = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    } else if (timeRange === '7days') {
      since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    } else if (timeRange === '30days') {
      since = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    }

    const [events, allUsers] = await Promise.all([
      AnalyticsEventRepo.queryByRange({ since, limit: 10000 }),
      UserRepo.listSummary()
    ]);

    const todayKey = now.toISOString().split('T')[0];
    const commandUsage = {};
    const modelUsage = { auto: 0, gemini: 0, openai: 0, groq: 0, copilot: 0 };
    const featureUsage = {};
    const languageUsage = {};
    const latencyBuckets = {};
    const dailyMap = {};
    const guestSessions = new Set();
    const todayActive = new Set();
    let totalMessages = 0;
    let todaysMessages = 0;
    let todaysSignups = 0;

    for (const ev of events) {
      const dateStr = new Date(ev.createdAt).toISOString().split('T')[0];
      if (!dailyMap[dateStr]) {
        dailyMap[dateStr] = { messages: 0, activeUsers: new Set(), newSignups: 0 };
      }

      if (ev.type === 'signup') {
        dailyMap[dateStr].newSignups += 1;
        if (dateStr === todayKey) todaysSignups += 1;
      } else if (ev.type === 'feature' && ev.feature) {
        featureUsage[ev.feature] = (featureUsage[ev.feature] || 0) + 1;
      } else if (ev.type === 'message') {
        totalMessages += 1;
        dailyMap[dateStr].messages += 1;
        if (dateStr === todayKey) todaysMessages += 1;

        const actor = ev.userId ? ev.userId.toString() : ev.guestSessionId;
        if (ev.guestSessionId) guestSessions.add(ev.guestSessionId);
        if (actor) {
          dailyMap[dateStr].activeUsers.add(actor);
          if (dateStr === todayKey) todayActive.add(actor);
        }

        const mdl = ev.model || 'auto';
        modelUsage[mdl] = (modelUsage[mdl] || 0) + 1;

        if (ev.command) {
          commandUsage[ev.command] = (commandUsage[ev.command] || 0) + 1;
        }
        if (ev.language) {
          languageUsage[ev.language] = (languageUsage[ev.language] || 0) + 1;
        }
        if (typeof ev.latencyMs === 'number' && ev.latencyMs > 0) {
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
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dateStr = d.toISOString().split('T')[0];
      const stats = dailyMap[dateStr];
      timeline.push({
        date: dateStr,
        dayLabel: d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }),
        messages: stats ? stats.messages : 0,
        activeUsers: stats ? stats.activeUsers.size : 0,
        newSignups: stats ? stats.newSignups : 0
      });
    }

    return {
      timeRange,
      kpi: {
        totalUsers: allUsers.length + guestSessions.size,
        registeredUsers: allUsers.length,
        guestUsers: guestSessions.size,
        todaysActiveUsers: todayActive.size,
        todaysSignups,
        onlineUsersNow: onlineSocketCount,
        totalMessagesSent: totalMessages,
        todaysMessagesSent: todaysMessages,
        serverUptimeSeconds: uptimeSeconds
      },
      commandUsage,
      modelUsage,
      featureUsage,
      languageUsage,
      latencyStats: latencySummary,
      timeline,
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
