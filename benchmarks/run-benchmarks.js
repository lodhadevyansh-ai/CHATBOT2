import fs from 'fs';
import http from 'http';
import path from 'path';
import autocannon from 'autocannon';
import mongoose from 'mongoose';

// Deterministic test-only env before importing server config
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'benchmark-only-jwt-secret-key-at-least-32-chars-0123456789';
process.env.MONGO_STARTUP_POLICY = 'fail-fast';
process.env.JSON_READ_FALLBACK = 'false';

const { startMongoMemoryTestDB } = await import('../tests/helpers/mongoMemory.js');
const { createExpressTestApp, signupTestUser } = await import('../tests/helpers/supertestApp.js');
const { default: request } = await import('supertest');
const { default: Conversation } = await import('../server/models/Conversation.js');
const { default: Message } = await import('../server/models/Message.js');
const { default: Attachment } = await import('../server/models/Attachment.js');
const { default: Document } = await import('../server/models/Document.js');
const { default: Memory } = await import('../server/models/Memory.js');

function parseArgs(argv) {
  const out = { label: 'baseline', duration: 3, connections: 10 };
  for (const arg of argv) {
    if (arg.startsWith('--label=')) out.label = arg.slice(8).trim() || 'baseline';
    if (arg.startsWith('--duration=')) out.duration = Math.max(1, Number(arg.slice(11)) || 3);
    if (arg.startsWith('--connections=')) out.connections = Math.max(1, Number(arg.slice(14)) || 10);
  }
  return out;
}

function summarizeExplain(explainResult) {
  const exec = explainResult?.executionStats || {};
  const plan = explainResult?.queryPlanner?.winningPlan || {};

  function findStage(node, predicate) {
    if (!node || typeof node !== 'object') return null;
    if (predicate(node)) return node;
    if (node.inputStage) {
      const found = findStage(node.inputStage, predicate);
      if (found) return found;
    }
    if (Array.isArray(node.inputStages)) {
      for (const child of node.inputStages) {
        const found = findStage(child, predicate);
        if (found) return found;
      }
    }
    return null;
  }

  const ixScan = findStage(plan, (n) => n.stage === 'IXSCAN');
  const collScan = findStage(plan, (n) => n.stage === 'COLLSCAN');
  const sortStage = findStage(plan, (n) => n.stage === 'SORT');

  return {
    scanType: ixScan ? 'IXSCAN' : collScan ? 'COLLSCAN' : plan.stage || 'UNKNOWN',
    indexName: ixScan?.indexName || null,
    hasInMemorySort: Boolean(sortStage),
    nReturned: exec.nReturned ?? null,
    totalKeysExamined: exec.totalKeysExamined ?? null,
    totalDocsExamined: exec.totalDocsExamined ?? null,
    executionTimeMillis: exec.executionTimeMillis ?? null
  };
}

function runAutocannon(opts) {
  return new Promise((resolve, reject) => {
    autocannon(opts, (err, result) => {
      if (err) return reject(err);
      resolve({
        requestsPerSec: Number(result.requests.average.toFixed(2)),
        totalRequests: result.requests.total,
        latencyMs: {
          mean: Number(result.latency.mean.toFixed(2)),
          p50: Number(result.latency.p50.toFixed(2)),
          p90: Number(result.latency.p90.toFixed(2)),
          p95: Number(result.latency.p97_5.toFixed(2)),
          p99: Number(result.latency.p99.toFixed(2)),
          max: Number(result.latency.max.toFixed(2))
        },
        errors: result.errors,
        timeouts: result.timeouts,
        non2xx: result.non2xx
      });
    });
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mongo = await startMongoMemoryTestDB();

  try {
    // Ensure all model indexes are synced before measuring
    await Promise.all([
      Conversation.syncIndexes(),
      Message.syncIndexes(),
      Attachment.syncIndexes(),
      Document.syncIndexes(),
      Memory.syncIndexes()
    ]);

    const app = createExpressTestApp();
    const agent = request(app);

    const userA = await signupTestUser(agent, {
      username: 'bench_user_a',
      email: 'bencha@example.com',
      password: 'BenchPassword123!'
    });
    const userB = await signupTestUser(agent, {
      username: 'bench_user_b',
      email: 'benchb@example.com',
      password: 'BenchPassword123!'
    });

    const userAId = new mongoose.Types.ObjectId(userA.user.id);
    const userBId = new mongoose.Types.ObjectId(userB.user.id);
    const baseTime = Date.now() - 1_000_000;

    // Seed 60 conversations for User A + 20 for User B
    const convDocs = [];
    for (let i = 0; i < 60; i++) {
      convDocs.push({
        userId: userAId,
        title: `Benchmark Conversation ${i + 1}`,
        messageCount: i === 0 ? 120 : 2,
        updatedAt: new Date(baseTime + i * 1000),
        createdAt: new Date(baseTime + i * 1000)
      });
    }
    for (let i = 0; i < 20; i++) {
      convDocs.push({
        userId: userBId,
        title: `Other User Conversation ${i + 1}`,
        messageCount: 2,
        updatedAt: new Date(baseTime + i * 1000),
        createdAt: new Date(baseTime + i * 1000)
      });
    }
    const insertedConvs = await Conversation.insertMany(convDocs);
    const targetConvId = insertedConvs[0]._id;

    // Seed 120 messages in target conversation (text-only, 0 attachments)
    const msgDocs = [];
    for (let i = 0; i < 120; i++) {
      msgDocs.push({
        conversationId: targetConvId,
        userId: userAId,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Benchmark message #${i + 1} with representative conversational payload text.`,
        createdAt: new Date(baseTime + i * 100)
      });
    }
    await Message.insertMany(msgDocs);

    // Seed 150 Attachment records for User A (to expose full-user attachment scan on text-only conv)
    const attDocs = [];
    for (let i = 0; i < 150; i++) {
      attDocs.push({
        userId: userAId,
        name: `file-${i + 1}.txt`,
        mimeType: 'text/plain',
        size: 1024,
        storageRef: new mongoose.Types.ObjectId().toString()
      });
    }
    const insertedAtts = await Attachment.insertMany(attDocs);

    // Seed 40 Document records (20 completed, 20 failed) for User A
    const docRecords = [];
    for (let i = 0; i < 40; i++) {
      docRecords.push({
        userId: userAId,
        attachmentId: insertedAtts[i]._id,
        filename: `spec-${i + 1}.txt`,
        mimeType: 'text/plain',
        size: 1024,
        status: i % 2 === 0 ? 'completed' : 'failed',
        chunkCount: i % 2 === 0 ? 5 : 0
      });
    }
    await Document.insertMany(docRecords);

    // Seed 25 Memory records for User A
    const memDocs = [];
    for (let i = 0; i < 25; i++) {
      memDocs.push({
        userId: userAId,
        key: `pref_${i + 1}`,
        value: `value_${i + 1}`,
        category: 'preference'
      });
    }
    await Memory.insertMany(memDocs);

    // 1. MongoDB explain('executionStats') audit
    const explainPlans = {
      conversationsList: summarizeExplain(
        await Conversation.find({ userId: userAId })
          .sort({ updatedAt: -1, _id: -1 })
          .limit(20)
          .explain('executionStats')
      ),
      messagesByConversation: summarizeExplain(
        await Message.find({ conversationId: targetConvId, userId: userAId })
          .sort({ createdAt: 1, _id: 1 })
          .limit(50)
          .explain('executionStats')
      ),
      documentsByStatus: summarizeExplain(
        await Document.find({ userId: userAId, status: 'completed' })
          .sort({ createdAt: -1, _id: -1 })
          .limit(20)
          .explain('executionStats')
      ),
      memoriesList: summarizeExplain(
        await Memory.find({ userId: userAId })
          .sort({ updatedAt: -1, _id: -1 })
          .limit(20)
          .explain('executionStats')
      )
    };

    // 2. HTTP load benchmarks with autocannon
    const httpServer = http.createServer(app);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const { port } = httpServer.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = { Authorization: `Bearer ${userA.token}` };

    const memBefore = process.memoryUsage();

    const scenarios = {
      health: await runAutocannon({
        url: `${baseUrl}/health`,
        duration: args.duration,
        connections: args.connections
      }),
      ready: await runAutocannon({
        url: `${baseUrl}/ready`,
        duration: args.duration,
        connections: args.connections
      }),
      conversationsList: await runAutocannon({
        url: `${baseUrl}/api/chat/conversations`,
        headers: authHeaders,
        duration: args.duration,
        connections: args.connections
      }),
      conversationDetail: await runAutocannon({
        url: `${baseUrl}/api/chat/conversations/${targetConvId.toString()}`,
        headers: authHeaders,
        duration: args.duration,
        connections: args.connections
      }),
      documentsList: await runAutocannon({
        url: `${baseUrl}/api/documents?status=completed&page=1&limit=20`,
        headers: authHeaders,
        duration: args.duration,
        connections: args.connections
      }),
      memoriesList: await runAutocannon({
        url: `${baseUrl}/api/chat/memory?page=1&limit=20`,
        headers: authHeaders,
        duration: args.duration,
        connections: args.connections
      })
    };

    const memAfter = process.memoryUsage();
    await new Promise((resolve) => httpServer.close(resolve));

    const report = {
      label: args.label,
      timestamp: new Date().toISOString(),
      nodeVersion: process.version,
      profile: { durationSec: args.duration, connections: args.connections },
      memoryMB: {
        beforeRss: Number((memBefore.rss / (1024 * 1024)).toFixed(2)),
        afterRss: Number((memAfter.rss / (1024 * 1024)).toFixed(2)),
        beforeHeapUsed: Number((memBefore.heapUsed / (1024 * 1024)).toFixed(2)),
        afterHeapUsed: Number((memAfter.heapUsed / (1024 * 1024)).toFixed(2))
      },
      explainPlans,
      scenarios
    };

    const outDir = path.resolve(process.cwd(), 'benchmarks/results');
    fs.mkdirSync(outDir, { recursive: true });
    const outFile = path.join(outDir, `${args.label}.json`);
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2));

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await mongo.stop();
  }
}

main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
