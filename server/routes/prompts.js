import crypto from 'crypto';
import express from 'express';
import mongoose from 'mongoose';
import Prompt from '../models/Prompt.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { isMongoConnected } from '../db/mongo.js';

const router = express.Router();
router.use(requireAuth);

const MAX_IMPORT_PROMPTS = 100;

export function normalizePromptTags(rawTags) {
  if (!Array.isArray(rawTags)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of rawTags) {
    if (typeof raw !== 'string') continue;
    const tag = raw.trim().toLowerCase().replace(/\s+/g, '-').slice(0, 32);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= 15) break;
  }
  return out;
}

export function computePromptFingerprint({ title = '', content = '' } = {}) {
  const norm = `${String(title).trim().toLowerCase()}\n${String(content).trim()}`;
  return crypto.createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 40);
}

function validatePromptPayload(body, { partial = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Prompt payload must be an object.' };
  }
  const out = {};

  if (!partial || body.title !== undefined) {
    if (typeof body.title !== 'string' || !body.title.trim() || body.title.trim().length > 120) {
      return { ok: false, error: 'title is required and must be 1–120 characters.' };
    }
    out.title = body.title.trim();
  }

  if (!partial || body.content !== undefined) {
    if (typeof body.content !== 'string' || !body.content.trim() || body.content.trim().length > 10000) {
      return { ok: false, error: 'content is required and must be 1–10000 characters.' };
    }
    out.content = body.content.trim();
  }

  if (body.description !== undefined) {
    if (typeof body.description !== 'string' || body.description.length > 400) {
      return { ok: false, error: 'description must be a string up to 400 characters.' };
    }
    out.description = body.description.trim();
  }

  if (body.category !== undefined) {
    if (typeof body.category !== 'string' || body.category.trim().length > 50) {
      return { ok: false, error: 'category must be a string up to 50 characters.' };
    }
    out.category = body.category.trim().toLowerCase() || 'general';
  }

  if (body.tags !== undefined) {
    if (!Array.isArray(body.tags)) {
      return { ok: false, error: 'tags must be an array of strings.' };
    }
    out.tags = normalizePromptTags(body.tags);
  }

  if (body.isFavorite !== undefined) {
    out.isFavorite = Boolean(body.isFavorite);
  }

  return { ok: true, data: out };
}

function serializePrompt(doc) {
  return {
    id: doc._id.toString(),
    title: doc.title,
    content: doc.content,
    description: doc.description || '',
    category: doc.category || 'general',
    tags: Array.isArray(doc.tags) ? doc.tags : [],
    isFavorite: Boolean(doc.isFavorite),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt
  };
}

// GET /api/prompts — Paginated user-scoped prompt listing with search, category, tag, and favorite filters
router.get('/', async (req, res) => {
  try {
    if (!isMongoConnected()) return res.status(503).json({ error: 'Database temporarily unavailable.' });
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(50, Number.parseInt(req.query.limit, 10) || 20));
    const skip = (page - 1) * limit;

    const filter = { userId: req.user.id };
    if (typeof req.query.category === 'string' && req.query.category.trim() && req.query.category !== 'all') {
      filter.category = req.query.category.trim().toLowerCase().slice(0, 50);
    }
    if (typeof req.query.tag === 'string' && req.query.tag.trim()) {
      filter.tags = req.query.tag.trim().toLowerCase().slice(0, 32);
    }
    if (req.query.favorite === 'true') {
      filter.isFavorite = true;
    }
    if (typeof req.query.q === 'string' && req.query.q.trim()) {
      const escaped = req.query.q.trim().slice(0, 120).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(escaped, 'i');
      filter.$or = [{ title: rx }, { content: rx }, { description: rx }, { tags: rx }];
    }

    const [items, total] = await Promise.all([
      Prompt.find(filter).sort({ isFavorite: -1, updatedAt: -1 }).skip(skip).limit(limit).lean(),
      Prompt.countDocuments(filter)
    ]);

    return res.json({
      prompts: items.map(serializePrompt),
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) }
    });
  } catch {
    return res.status(500).json({ error: 'Failed to load prompts.' });
  }
});

// GET /api/prompts/export — Export user's prompts as sanitized JSON
router.get('/export', async (req, res) => {
  try {
    if (!isMongoConnected()) return res.status(503).json({ error: 'Database temporarily unavailable.' });
    const items = await Prompt.find({ userId: req.user.id }).sort({ updatedAt: -1 }).limit(500).lean();
    return res.json({
      version: 1,
      exportedAt: new Date().toISOString(),
      prompts: items.map((p) => ({
        title: p.title,
        content: p.content,
        description: p.description || '',
        category: p.category || 'general',
        tags: p.tags || [],
        isFavorite: Boolean(p.isFavorite)
      }))
    });
  } catch {
    return res.status(500).json({ error: 'Failed to export prompts.' });
  }
});

// POST /api/prompts/migrate & /api/prompts/import — Idempotent batch import (localStorage migration or JSON import)
async function handleBatchImport(req, res) {
  try {
    if (!isMongoConnected()) return res.status(503).json({ error: 'Database temporarily unavailable.' });
    const rawList = Array.isArray(req.body?.prompts) ? req.body.prompts : null;
    if (!rawList) {
      return res.status(400).json({ error: 'Body must contain a "prompts" array.' });
    }
    if (rawList.length > MAX_IMPORT_PROMPTS) {
      return res.status(400).json({ error: `At most ${MAX_IMPORT_PROMPTS} prompts may be imported per request.` });
    }

    let imported = 0;
    let skippedDuplicates = 0;
    let rejected = 0;

    for (const raw of rawList) {
      const checked = validatePromptPayload(raw, { partial: false });
      if (!checked.ok) {
        rejected += 1;
        continue;
      }
      const fp = computePromptFingerprint(checked.data);
      const exists = await Prompt.findOne({ userId: req.user.id, clientFingerprint: fp }).select('_id').lean();
      if (exists) {
        skippedDuplicates += 1;
        continue;
      }
      try {
        await Prompt.create({
          ...checked.data,
          userId: req.user.id,
          clientFingerprint: fp
        });
        imported += 1;
      } catch (err) {
        if (err?.code === 11000) skippedDuplicates += 1;
        else rejected += 1;
      }
    }

    return res.json({
      ok: true,
      imported,
      skippedDuplicates,
      rejected
    });
  } catch {
    return res.status(500).json({ error: 'Failed to import prompts.' });
  }
}

router.post('/migrate', handleBatchImport);
router.post('/import', handleBatchImport);

// GET /api/prompts/:id
router.get('/:id', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid prompt ID.' });
    const doc = await Prompt.findOne({ _id: req.params.id, userId: req.user.id }).lean();
    if (!doc) return res.status(404).json({ error: 'Prompt not found.' });
    return res.json({ prompt: serializePrompt(doc) });
  } catch {
    return res.status(500).json({ error: 'Failed to load prompt.' });
  }
});

// POST /api/prompts
router.post('/', async (req, res) => {
  try {
    if (!isMongoConnected()) return res.status(503).json({ error: 'Database temporarily unavailable.' });
    const checked = validatePromptPayload(req.body, { partial: false });
    if (!checked.ok) return res.status(400).json({ error: checked.error });

    const created = await Prompt.create({
      ...checked.data,
      userId: req.user.id
    });
    return res.status(201).json({ prompt: serializePrompt(created) });
  } catch {
    return res.status(500).json({ error: 'Failed to create prompt.' });
  }
});

// PATCH /api/prompts/:id
router.patch('/:id', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid prompt ID.' });
    const checked = validatePromptPayload(req.body, { partial: true });
    if (!checked.ok) return res.status(400).json({ error: checked.error });
    if (Object.keys(checked.data).length === 0) return res.status(400).json({ error: 'No valid fields to update.' });

    const updated = await Prompt.findOneAndUpdate(
      { _id: req.params.id, userId: req.user.id },
      { $set: checked.data },
      { new: true, runValidators: true }
    ).lean();
    if (!updated) return res.status(404).json({ error: 'Prompt not found.' });
    return res.json({ prompt: serializePrompt(updated) });
  } catch {
    return res.status(500).json({ error: 'Failed to update prompt.' });
  }
});

// DELETE /api/prompts/:id
router.delete('/:id', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid prompt ID.' });
    const deleted = await Prompt.findOneAndDelete({ _id: req.params.id, userId: req.user.id });
    if (!deleted) return res.status(404).json({ error: 'Prompt not found.' });
    return res.json({ ok: true, id: req.params.id });
  } catch {
    return res.status(500).json({ error: 'Failed to delete prompt.' });
  }
});

export default router;
