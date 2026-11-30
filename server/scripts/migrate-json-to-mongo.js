import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { fileURLToPath } from 'url';
import { config } from '../config/index.js';
import { connectDB, disconnectDB, isMongoConnected } from '../db/mongo.js';
import User from '../models/User.js';
import Conversation from '../models/Conversation.js';
import Message from '../models/Message.js';
import Attachment from '../models/Attachment.js';
import Memory from '../models/Memory.js';
import AnalyticsEvent from '../models/AnalyticsEvent.js';
import { AttachmentRepo } from '../repositories/AttachmentRepo.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VALID_MEMORY_CATEGORIES = new Set(['identity', 'preference', 'location', 'fact', 'custom', 'project']);

function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function parseValidDate(val, fallback = new Date()) {
  if (!val) return fallback;
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? fallback : d;
}

function readJsonSafe(filePath, defaultValue) {
  if (!fs.existsSync(filePath)) return defaultValue;
  const raw = fs.readFileSync(filePath, 'utf-8');
  return JSON.parse(raw);
}

/**
 * Verify that backupDir exists and contains byte-identical copies of present source JSON files.
 */
export function verifyBackupDirectory(dataDir, backupDir) {
  if (!backupDir || !fs.existsSync(backupDir)) {
    throw new Error('Backup verification failed: --backup-dir must point to an existing verified backup directory.');
  }

  const candidateSubdir = path.join(backupDir, 'server', 'data');
  const resolvedBackupDir = fs.existsSync(candidateSubdir) ? candidateSubdir : backupDir;

  const checked = [];
  for (const filename of ['db.json', 'analytics.json']) {
    const src = path.join(dataDir, filename);
    if (!fs.existsSync(src)) continue;
    const bak = path.join(resolvedBackupDir, filename);
    if (!fs.existsSync(bak)) {
      throw new Error(`Backup verification failed: missing ${filename} in backup directory.`);
    }
    const srcHash = sha256File(src);
    const bakHash = sha256File(bak);
    if (srcHash !== bakHash) {
      throw new Error(`Backup verification failed: checksum mismatch for ${filename}.`);
    }
    checked.push({ filename, sha256: srcHash });
  }

  if (checked.length === 0) {
    throw new Error('Backup verification failed: no JSON source files found to verify.');
  }

  return { verified: true, backupDir: resolvedBackupDir, files: checked };
}

function decodeAttachmentData(rawData) {
  if (!rawData) return null;
  if (Buffer.isBuffer(rawData)) return rawData;
  if (typeof rawData === 'string') {
    const base64 = rawData.includes(',') ? rawData.split(',')[1] : rawData;
    return Buffer.from(base64, 'base64');
  }
  return null;
}

/**
 * Inspect source JSON files and classify valid/invalid/duplicate/missing-reference records.
 */
function analyzeSourceData(dbData, analyticsData) {
  const users = Array.isArray(dbData.users) ? dbData.users : [];
  const conversations = Array.isArray(dbData.conversations) ? dbData.conversations : [];
  const memories = Array.isArray(dbData.memories) ? dbData.memories : [];
  const dailyStats = analyticsData && typeof analyticsData.dailyStats === 'object' ? analyticsData.dailyStats : {};

  const report = {
    sourceCounts: {
      users: users.length,
      conversations: conversations.length,
      messages: 0,
      attachments: 0,
      memories: memories.length,
      analyticsDays: Object.keys(dailyStats).length,
      analyticsEvents: 0
    },
    invalid: { users: [], conversations: [], memories: [] },
    duplicates: { users: [], memories: [] },
    missingReferences: { conversations: [], memories: [] },
    unmigratable: []
  };

  const seenEmails = new Set();
  const seenUsernames = new Set();
  const validUserIds = new Set();
  const validUsers = [];

  for (const u of users) {
    const email = typeof u?.email === 'string' ? u.email.trim().toLowerCase() : '';
    const username = typeof u?.username === 'string' ? u.username.trim().toLowerCase() : '';
    if (!u || !u.id || username.length < 3 || !EMAIL_REGEX.test(email) || !u.passwordHash) {
      report.invalid.users.push({ id: u?.id || null, reason: 'Missing required fields or invalid email/username' });
      report.unmigratable.push({ type: 'user', id: u?.id || null });
      continue;
    }
    if (seenEmails.has(email) || seenUsernames.has(username)) {
      report.duplicates.users.push({ id: u.id, reason: 'Duplicate normalized email or username in source JSON' });
      continue;
    }
    seenEmails.add(email);
    seenUsernames.add(username);
    validUserIds.add(u.id);
    validUsers.push({
      legacyId: String(u.id),
      username,
      email,
      passwordHash: u.passwordHash,
      role: u.role === 'admin' || config.adminEmails.includes(email) ? 'admin' : 'user',
      tokenVersion: Number.isInteger(u.tokenVersion) ? u.tokenVersion : 0,
      createdAt: parseValidDate(u.createdAt),
      updatedAt: parseValidDate(u.updatedAt || u.createdAt)
    });
  }

  const validConversations = [];
  for (const c of conversations) {
    if (!c || !c.id || !c.userId) {
      report.invalid.conversations.push({ id: c?.id || null, reason: 'Missing conversation id or userId' });
      report.unmigratable.push({ type: 'conversation', id: c?.id || null });
      continue;
    }
    if (!validUserIds.has(c.userId)) {
      report.missingReferences.conversations.push({ id: c.id, missingUserId: c.userId });
      report.unmigratable.push({ type: 'conversation', id: c.id, reason: 'Missing user reference' });
      continue;
    }
    const msgs = Array.isArray(c.messages) ? c.messages : [];
    for (const m of msgs) {
      if (m?.question) report.sourceCounts.messages += 1;
      if (m?.answer) report.sourceCounts.messages += 1;
      if (Array.isArray(m?.attachments)) {
        report.sourceCounts.attachments += m.attachments.length;
      }
    }
    validConversations.push(c);
  }

  const seenMemKeys = new Map();
  const validMemories = [];
  for (const mem of memories) {
    const key = typeof mem?.key === 'string' ? mem.key.trim().toLowerCase() : '';
    const value = typeof mem?.value === 'string' ? mem.value.trim() : '';
    if (!mem || !mem.userId || !key || !value) {
      report.invalid.memories.push({ id: mem?.id || null, reason: 'Missing userId, key, or value' });
      report.unmigratable.push({ type: 'memory', id: mem?.id || null });
      continue;
    }
    if (!validUserIds.has(mem.userId) && mem.userId !== 'default_user') {
      report.missingReferences.memories.push({ id: mem.id || null, missingUserId: mem.userId, key });
    }
    const composite = `${mem.userId}::${key}`;
    const updatedAt = parseValidDate(mem.updatedAt || mem.createdAt);
    const prev = seenMemKeys.get(composite);
    if (prev) {
      report.duplicates.memories.push({ userId: mem.userId, key, resolution: 'keep_newest_updatedAt' });
      if (updatedAt > prev.updatedAt) {
        seenMemKeys.set(composite, { ...mem, key, value, updatedAt });
      }
    } else {
      seenMemKeys.set(composite, { ...mem, key, value, updatedAt });
    }
  }
  for (const v of seenMemKeys.values()) {
    validMemories.push(v);
  }

  // Build deterministic analytics events from dailyStats
  const analyticsEvents = [];
  for (const [dateStr, stats] of Object.entries(dailyStats)) {
    const dayDate = parseValidDate(`${dateStr}T00:00:00.000Z`);
    const models = stats?.models && typeof stats.models === 'object' ? stats.models : {};
    let idx = 0;
    for (const [modelName, count] of Object.entries(models)) {
      const n = Number(count) || 0;
      for (let i = 0; i < n; i++) {
        analyticsEvents.push({
          legacyId: `legacy-daily-${dateStr}-msg-${modelName}-${idx++}`,
          type: 'message',
          model: modelName,
          provider: modelName === 'auto' ? null : modelName,
          status: 'ok',
          createdAt: dayDate
        });
      }
    }
    const signups = Number(stats?.newSignups) || 0;
    for (let i = 0; i < signups; i++) {
      analyticsEvents.push({
        legacyId: `legacy-daily-${dateStr}-signup-${i}`,
        type: 'signup',
        status: 'ok',
        createdAt: dayDate
      });
    }
  }
  report.sourceCounts.analyticsEvents = analyticsEvents.length;

  return { report, validUsers, validConversations, validMemories, analyticsEvents };
}

/**
 * Run migration in one of three modes: 'dry-run' | 'execute' | 'verify'.
 */
export async function runMigration({
  mode = 'dry-run',
  dataDir = config.dataDir,
  mongoUri = config.mongoUri,
  backupDir = null,
  manageConnection = false
} = {}) {
  if (!['dry-run', 'execute', 'verify'].includes(mode)) {
    throw new Error(`Invalid migration mode "${mode}". Expected dry-run, execute, or verify.`);
  }

  if (manageConnection && !isMongoConnected()) {
    await connectDB({ uri: mongoUri, startupPolicy: 'fail-fast' });
  }

  try {
    const dbData = readJsonSafe(path.join(dataDir, 'db.json'), { users: [], conversations: [], memories: [] });
    const analyticsData = readJsonSafe(path.join(dataDir, 'analytics.json'), { dailyStats: {} });

    const { report, validUsers, validConversations, validMemories, analyticsEvents } = analyzeSourceData(
      dbData,
      analyticsData
    );

    const getTargetCounts = async () => ({
      users: await User.countDocuments(),
      conversations: await Conversation.countDocuments(),
      messages: await Message.countDocuments(),
      attachments: await Attachment.countDocuments(),
      memories: await Memory.countDocuments(),
      analyticsEvents: await AnalyticsEvent.countDocuments()
    });

    if (mode === 'dry-run') {
      const targetCounts = isMongoConnected() ? await getTargetCounts() : null;
      return {
        mode: 'dry-run',
        modifiedDatabase: false,
        ...report,
        targetCounts
      };
    }

    if (mode === 'execute') {
      const backupResult = verifyBackupDirectory(dataDir, backupDir);
      const migrated = {
        users: 0,
        conversations: 0,
        messages: 0,
        attachments: 0,
        memories: 0,
        analyticsEvents: 0
      };

      // 1. Migrate Users (idempotent upsert by legacyId / email)
      const userIdMap = new Map();
      for (const u of validUsers) {
        let existing = await User.findOne({ $or: [{ legacyId: u.legacyId }, { email: u.email }] }).lean();
        if (!existing) {
          const created = await User.collection.insertOne({
            username: u.username,
            email: u.email,
            passwordHash: u.passwordHash,
            role: u.role,
            tokenVersion: u.tokenVersion,
            lastLoginAt: null,
            legacyId: u.legacyId,
            createdAt: u.createdAt,
            updatedAt: u.updatedAt
          });
          existing = { _id: created.insertedId };
          migrated.users += 1;
        } else if (!existing.legacyId) {
          await User.updateOne({ _id: existing._id }, { $set: { legacyId: u.legacyId } });
        }
        userIdMap.set(u.legacyId, existing._id);
      }

      // 2. Migrate Conversations, Messages & GridFS Attachments
      for (const c of validConversations) {
        const ownerObjectId = userIdMap.get(String(c.userId));
        if (!ownerObjectId) continue;

        const msgs = Array.isArray(c.messages) ? c.messages : [];
        const convCreatedAt = parseValidDate(c.createdAt);
        const convUpdatedAt = parseValidDate(c.updatedAt || c.createdAt);
        const lastMsgTimestamp = msgs.length > 0
          ? parseValidDate(msgs[msgs.length - 1].timestamp, convUpdatedAt)
          : null;

        let convDoc = await Conversation.findOne({ legacyId: String(c.id) }).lean();
        if (!convDoc) {
          const inserted = await Conversation.collection.insertOne({
            userId: ownerObjectId,
            title: String(c.title || 'New Chat').trim() || 'New Chat',
            messageCount: msgs.reduce((acc, m) => acc + (m?.question ? 1 : 0) + (m?.answer ? 1 : 0), 0),
            lastMessageAt: lastMsgTimestamp,
            legacyId: String(c.id),
            createdAt: convCreatedAt,
            updatedAt: convUpdatedAt
          });
          convDoc = { _id: inserted.insertedId };
          migrated.conversations += 1;
        }

        for (let mIdx = 0; mIdx < msgs.length; mIdx++) {
          const m = msgs[mIdx];
          const baseTime = parseValidDate(m.timestamp, new Date(convCreatedAt.getTime() + mIdx * 2000));
          const msgKeyBase = `${c.id}:${m.id || mIdx}`;

          // Attachments -> GridFS + Attachment metadata
          const attachmentIds = [];
          const atts = Array.isArray(m.attachments) ? m.attachments : [];
          for (let aIdx = 0; aIdx < atts.length; aIdx++) {
            const att = atts[aIdx];
            const attLegacyId = `${msgKeyBase}:att:${aIdx}`;
            let existingAtt = await Attachment.findOne({ legacyId: attLegacyId }).lean();
            if (!existingAtt) {
              const buffer = decodeAttachmentData(att.data) || Buffer.alloc(0);
              const createdAtt = await AttachmentRepo.uploadAndCreate({
                userId: ownerObjectId,
                name: att.name || `attachment-${aIdx}`,
                mimeType: att.mimeType || att.type || 'application/octet-stream',
                buffer,
                extractedText: att.text || ''
              });
              await Attachment.updateOne({ _id: createdAtt._id }, { $set: { legacyId: attLegacyId } });
              existingAtt = createdAtt;
              migrated.attachments += 1;
            }
            attachmentIds.push(existingAtt._id);
          }

          if (m.question !== undefined && m.question !== null && (m.question !== '' || attachmentIds.length > 0)) {
            const qLegacyId = `${msgKeyBase}:q`;
            const existsQ = await Message.findOne({ legacyId: qLegacyId }).lean();
            if (!existsQ) {
              await Message.collection.insertOne({
                conversationId: convDoc._id,
                userId: ownerObjectId,
                role: 'user',
                content: String(m.question || ''),
                attachmentIds,
                provider: null,
                model: null,
                latencyMs: null,
                usage: { prompt: 0, completion: 0 },
                legacyId: qLegacyId,
                createdAt: baseTime,
                updatedAt: baseTime
              });
              migrated.messages += 1;
            }
          }

          if (m.answer !== undefined && m.answer !== null && m.answer !== '') {
            const aLegacyId = `${msgKeyBase}:a`;
            const existsA = await Message.findOne({ legacyId: aLegacyId }).lean();
            if (!existsA) {
              const answerTime = new Date(baseTime.getTime() + 1);
              await Message.collection.insertOne({
                conversationId: convDoc._id,
                userId: ownerObjectId,
                role: 'assistant',
                content: String(m.answer),
                attachmentIds: [],
                provider: m.provider || null,
                model: m.model || null,
                latencyMs: typeof m.latencyMs === 'number' ? m.latencyMs : null,
                usage: { prompt: 0, completion: 0 },
                legacyId: aLegacyId,
                createdAt: answerTime,
                updatedAt: answerTime
              });
              migrated.messages += 1;
            }
          }
        }
      }

      // 3. Migrate Memories with newest-updatedAt deduplication against existing MongoDB records
      for (const mem of validMemories) {
        const mappedUserId = userIdMap.has(String(mem.userId))
          ? userIdMap.get(String(mem.userId)).toString()
          : String(mem.userId);
        const category = VALID_MEMORY_CATEGORIES.has(mem.category) ? mem.category : 'fact';
        const memUpdatedAt = parseValidDate(mem.updatedAt || mem.createdAt);
        const memCreatedAt = parseValidDate(mem.createdAt, memUpdatedAt);

        const existing = await Memory.findOne({ userId: mappedUserId, key: mem.key }).lean();
        if (existing) {
          const existingUpdated = parseValidDate(existing.updatedAt || existing.createdAt, new Date(0));
          if (memUpdatedAt > existingUpdated) {
            await Memory.collection.updateOne(
              { _id: existing._id },
              {
                $set: {
                  value: mem.value,
                  category,
                  rawText: mem.rawText || existing.rawText || '',
                  source: 'migrated',
                  updatedAt: memUpdatedAt
                }
              }
            );
            migrated.memories += 1;
          }
        } else {
          await Memory.collection.insertOne({
            userId: mappedUserId,
            key: mem.key,
            value: mem.value,
            category,
            rawText: mem.rawText || '',
            source: 'migrated',
            confidence: 1,
            lastUsedAt: null,
            createdAt: memCreatedAt,
            updatedAt: memUpdatedAt
          });
          migrated.memories += 1;
        }
      }

      // 4. Migrate Analytics events idempotently
      for (const ev of analyticsEvents) {
        const exists = await AnalyticsEvent.findOne({ legacyId: ev.legacyId }).lean();
        if (!exists) {
          await AnalyticsEvent.collection.insertOne({
            userId: null,
            guestSessionId: null,
            type: ev.type,
            provider: ev.provider || null,
            model: ev.model || null,
            command: null,
            feature: null,
            language: null,
            latencyMs: null,
            status: ev.status,
            legacyId: ev.legacyId,
            createdAt: ev.createdAt,
            updatedAt: ev.createdAt
          });
          migrated.analyticsEvents += 1;
        }
      }

      const targetCounts = await getTargetCounts();
      return {
        mode: 'execute',
        backupVerified: backupResult.verified,
        ...report,
        migrated,
        targetCounts
      };
    }

    // mode === 'verify'
    const targetCounts = await getTargetCounts();
    const diffs = [];

    // Check every valid user exists
    for (const u of validUsers) {
      const found = await User.findOne({ $or: [{ legacyId: u.legacyId }, { email: u.email }] }).lean();
      if (!found) {
        diffs.push({ type: 'missing_user', legacyId: u.legacyId });
      }
    }

    // Check every valid conversation & its messages/attachments exist
    for (const c of validConversations) {
      const foundConv = await Conversation.findOne({ legacyId: String(c.id) }).lean();
      if (!foundConv) {
        diffs.push({ type: 'missing_conversation', legacyId: String(c.id) });
        continue;
      }
      const msgCount = await Message.countDocuments({ conversationId: foundConv._id });
      const expectedMsgs = (c.messages || []).reduce(
        (acc, m) => acc + (m?.question ? 1 : 0) + (m?.answer ? 1 : 0),
        0
      );
      if (msgCount < expectedMsgs) {
        diffs.push({ type: 'message_count_mismatch', legacyId: String(c.id), expected: expectedMsgs, actual: msgCount });
      }
    }

    // Verify all Attachment documents have valid GridFS blobs
    const allAtts = await Attachment.find({}).lean();
    if (allAtts.length > 0 && mongoose.connection.db) {
      const filesCol = mongoose.connection.db.collection('attachments.files');
      for (const att of allAtts) {
        const blobExists = await filesCol.findOne({ _id: new mongoose.Types.ObjectId(att.storageRef) });
        if (!blobExists) {
          diffs.push({ type: 'missing_gridfs_blob', attachmentId: att._id.toString(), storageRef: att.storageRef });
        }
      }
    }

    // Check memories count >= unique valid memories
    if (targetCounts.memories < validMemories.length) {
      diffs.push({ type: 'memory_count_mismatch', expectedAtLeast: validMemories.length, actual: targetCounts.memories });
    }

    // Check analytics events count >= migrated analytics events
    if (targetCounts.analyticsEvents < analyticsEvents.length) {
      diffs.push({
        type: 'analytics_count_mismatch',
        expectedAtLeast: analyticsEvents.length,
        actual: targetCounts.analyticsEvents
      });
    }

    return {
      mode: 'verify',
      verified: diffs.length === 0,
      sourceCounts: report.sourceCounts,
      targetCounts,
      diffs
    };
  } finally {
    if (manageConnection) {
      await disconnectDB();
    }
  }
}

// CLI entrypoint
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const args = process.argv.slice(2);
  const mode = args.includes('--execute')
    ? 'execute'
    : args.includes('--verify')
      ? 'verify'
      : 'dry-run';

  const dataDirArg = args.find((a) => a.startsWith('--data-dir='));
  const backupDirArg = args.find((a) => a.startsWith('--backup-dir='));

  runMigration({
    mode,
    dataDir: dataDirArg ? dataDirArg.slice('--data-dir='.length) : config.dataDir,
    backupDir: backupDirArg ? backupDirArg.slice('--backup-dir='.length) : null,
    manageConnection: true
  })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      if (mode === 'verify' && !result.verified) {
        process.exitCode = 1;
      }
    })
    .catch((err) => {
      console.error('Migration failed:', err.message);
      process.exitCode = 1;
    });
}
