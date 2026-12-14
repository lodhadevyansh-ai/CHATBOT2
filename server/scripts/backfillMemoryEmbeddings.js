import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectDB, disconnectDB } from '../db/mongo.js';
import { MemoryRepo } from '../repositories/MemoryRepo.js';
import {
  embeddingService,
  buildMemoryEmbeddingText,
  hashEmbeddingText
} from '../services/embeddingService.js';

const __filename = fileURLToPath(import.meta.url);

/**
 * Phase 3.4: Bounded, Resumable Memory Embeddings Backfill Script
 *
 * Usage:
 *   node server/scripts/backfillMemoryEmbeddings.js [--dry-run] [--batch-size=20] [--concurrency=2] [--max-retries=2] [--after-id=<objectId>]
 *
 * Guarantees:
 * - Cursor-based batching (_id > afterId); never loads all memories into RAM at once.
 * - Bounded concurrency & bounded retries for transient errors.
 * - Skips records already holding a valid embedding for the configured (provider, model).
 * - Never deletes or modifies memory key/value/category/provenance fields.
 * - Never prints private memory content or API keys to logs.
 */

async function runWithBoundedConcurrency(items, concurrency, workerFn) {
  const safeConc = Math.max(1, Math.min(10, Math.floor(Number(concurrency) || 2)));
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      await workerFn(items[idx]);
    }
  }

  const runners = Array.from({ length: Math.min(safeConc, items.length) }, () => worker());
  await Promise.all(runners);
}

export async function runMemoryEmbeddingBackfill({
  dryRun = false,
  batchSize = 20,
  concurrency = 2,
  maxRetries = 2,
  afterId = null,
  embedSvc = embeddingService,
  memoryRepo = MemoryRepo,
  logger = console
} = {}) {
  const safeBatch = Math.max(1, Math.min(100, Math.floor(Number(batchSize) || 20)));
  const safeRetries = Math.max(0, Math.min(5, Math.floor(Number(maxRetries) || 2)));

  if (!dryRun && typeof embedSvc.isConfigured === 'function' && !embedSvc.isConfigured()) {
    throw new Error(`Embedding provider "${embedSvc.provider}" is not configured.`);
  }

  const stats = {
    provider: embedSvc.provider,
    model: embedSvc.model,
    dryRun: Boolean(dryRun),
    scanned: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    lastProcessedId: afterId || null
  };

  let cursorId = afterId || null;

  while (true) {
    const batch = await memoryRepo.findBatchMissingEmbeddings({
      embeddingProvider: embedSvc.provider,
      embeddingModel: embedSvc.model,
      batchSize: safeBatch,
      afterId: cursorId
    });

    if (!Array.isArray(batch) || batch.length === 0) {
      break;
    }

    cursorId = batch[batch.length - 1]._id.toString();
    stats.lastProcessedId = cursorId;

    await runWithBoundedConcurrency(batch, concurrency, async (doc) => {
      stats.scanned += 1;
      const text = buildMemoryEmbeddingText(doc);
      if (!text) {
        stats.skipped += 1;
        return;
      }

      const textHash = hashEmbeddingText(text);
      const alreadyCurrent =
        doc.embeddingProvider === embedSvc.provider &&
        doc.embeddingModel === embedSvc.model &&
        doc.embeddingTextHash === textHash &&
        Boolean(doc.embeddingUpdatedAt);

      if (alreadyCurrent) {
        stats.skipped += 1;
        return;
      }

      if (dryRun) {
        stats.updated += 1;
        return;
      }

      let lastErr = null;
      for (let attempt = 0; attempt <= safeRetries; attempt++) {
        try {
          const emb = await embedSvc.embedMemory(text);
          await memoryRepo.setEmbeddingForUser(doc.userId, doc._id.toString(), {
            embedding: emb.vector,
            embeddingModel: emb.model,
            embeddingProvider: emb.provider,
            embeddingTextHash: textHash
          });
          stats.updated += 1;
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          const isAuth = err?.code === 'AUTH_ERROR' || err?.status === 401 || err?.status === 403;
          if (isAuth || attempt >= safeRetries) {
            break;
          }
          await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
        }
      }

      if (lastErr) {
        stats.failed += 1;
        logger.warn(
          `[Backfill] Failed memoryId=${doc._id.toString()} code=${lastErr?.code || 'ERROR'}`
        );
      }
    });

    if (batch.length < safeBatch) {
      break;
    }
  }

  return stats;
}

function parseCliArgs(argv) {
  const opts = { dryRun: false, batchSize: 20, concurrency: 2, maxRetries: 2, afterId: null };
  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg.startsWith('--batch-size=')) opts.batchSize = Number(arg.split('=')[1]) || 20;
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Number(arg.split('=')[1]) || 2;
    else if (arg.startsWith('--max-retries=')) opts.maxRetries = Number(arg.split('=')[1]) || 2;
    else if (arg.startsWith('--after-id=')) opts.afterId = arg.split('=')[1] || null;
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  (async () => {
    try {
      await connectDB({ startupPolicy: 'fail-fast' });
      const stats = await runMemoryEmbeddingBackfill(opts);
      console.log('[Backfill Summary]', JSON.stringify(stats, null, 2));
      await disconnectDB();
      process.exit(stats.failed > 0 ? 1 : 0);
    } catch (err) {
      console.error('[Backfill Fatal]', err.message);
      await disconnectDB().catch(() => {});
      process.exit(1);
    }
  })();
}
