import express from 'express';
import Conversation from '../models/Conversation.js';
import Message from '../models/Message.js';
import Document from '../models/Document.js';
import DocumentChunk from '../models/DocumentChunk.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { isMongoConnected } from '../db/mongo.js';

/**
 * Phase 5 (Stage 8): Indexed, Paginated, Filtered Global Search API
 *
 * Searches strictly within the authenticated user's own:
 * - Conversations (title)
 * - Messages (content)
 * - Documents (filename)
 * - Extracted DocumentChunks (text, returning page numbers & bounded snippets — never GridFS bytes)
 */

const router = express.Router();
router.use(requireAuth);

const VALID_TYPES = new Set(['conversations', 'messages', 'documents', 'document_content']);

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildSnippet(text, query, maxLen = 180) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const idx = clean.toLowerCase().indexOf(String(query || '').toLowerCase());
  if (idx === -1) return `${clean.slice(0, maxLen - 1)}…`;
  const start = Math.max(0, idx - 50);
  const slice = clean.slice(start, start + maxLen);
  return `${start > 0 ? '…' : ''}${slice}${start + maxLen < clean.length ? '…' : ''}`;
}

router.get('/', async (req, res) => {
  try {
    if (!isMongoConnected()) {
      return res.status(503).json({ error: 'Database temporarily unavailable.' });
    }

    const rawQ = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!rawQ || rawQ.length > 200) {
      return res.status(400).json({ error: 'Query parameter "q" is required (1–200 characters).' });
    }

    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(50, Number.parseInt(req.query.limit, 10) || 20));
    const perSourceCap = Math.min(50, page * limit);

    // Parse requested types filter safely
    const rawTypes = typeof req.query.types === 'string'
      ? req.query.types.split(',').map((t) => t.trim().toLowerCase()).filter((t) => VALID_TYPES.has(t))
      : Array.from(VALID_TYPES);
    const activeTypes = new Set(rawTypes.length > 0 ? rawTypes : Array.from(VALID_TYPES));

    // Optional date range filter
    const dateFilter = {};
    if (typeof req.query.startDate === 'string' && req.query.startDate.trim()) {
      const sd = new Date(req.query.startDate.trim());
      if (Number.isNaN(sd.getTime())) return res.status(400).json({ error: 'Invalid startDate.' });
      dateFilter.$gte = sd;
    }
    if (typeof req.query.endDate === 'string' && req.query.endDate.trim()) {
      const ed = new Date(req.query.endDate.trim());
      if (Number.isNaN(ed.getTime())) return res.status(400).json({ error: 'Invalid endDate.' });
      dateFilter.$lte = ed;
    }
    const createdClause = Object.keys(dateFilter).length > 0 ? { createdAt: dateFilter } : {};

    const safeRx = new RegExp(escapeRegex(rawQ), 'i');
    const userId = req.user.id;
    const combined = [];

    const tasks = [];

    if (activeTypes.has('conversations')) {
      tasks.push(
        Conversation.find({ userId, title: safeRx, ...createdClause })
          .sort({ updatedAt: -1 })
          .limit(perSourceCap)
          .select('title updatedAt createdAt messageCount')
          .lean()
          .then((docs) => {
            for (const c of docs) {
              combined.push({
                type: 'conversation',
                id: c._id.toString(),
                conversationId: c._id.toString(),
                title: c.title || 'Untitled Chat',
                snippet: `${c.messageCount || 0} messages`,
                createdAt: c.updatedAt || c.createdAt
              });
            }
          })
      );
    }

    if (activeTypes.has('messages')) {
      tasks.push(
        Message.find({ userId, content: safeRx, ...createdClause })
          .sort({ createdAt: -1 })
          .limit(perSourceCap)
          .select('conversationId role content createdAt')
          .lean()
          .then((docs) => {
            for (const m of docs) {
              combined.push({
                type: 'message',
                id: m._id.toString(),
                conversationId: m.conversationId ? m.conversationId.toString() : null,
                role: m.role,
                title: m.role === 'user' ? 'Your message' : 'Assistant reply',
                snippet: buildSnippet(m.content, rawQ),
                createdAt: m.createdAt
              });
            }
          })
      );
    }

    if (activeTypes.has('documents')) {
      tasks.push(
        Document.find({ userId, filename: safeRx, ...createdClause })
          .sort({ createdAt: -1 })
          .limit(perSourceCap)
          .select('filename mimeType pageCount status summary.text createdAt')
          .lean()
          .then((docs) => {
            for (const d of docs) {
              combined.push({
                type: 'document',
                id: d._id.toString(),
                documentId: d._id.toString(),
                title: d.filename,
                snippet: d.summary?.text ? buildSnippet(d.summary.text, rawQ) : `${d.pageCount || 1} page(s) · ${d.status}`,
                createdAt: d.createdAt
              });
            }
          })
      );
    }

    if (activeTypes.has('document_content')) {
      tasks.push(
        DocumentChunk.find({ userId, text: safeRx, ...createdClause })
          .sort({ createdAt: -1 })
          .limit(perSourceCap)
          .select('documentId filename page chunkIndex text createdAt')
          .lean()
          .then((chunks) => {
            // Deduplicate multiple chunk matches per document+page
            const seenDocPages = new Set();
            for (const ch of chunks) {
              const docId = ch.documentId ? ch.documentId.toString() : '';
              const key = `${docId}:${ch.page || 0}`;
              if (seenDocPages.has(key)) continue;
              seenDocPages.add(key);
              combined.push({
                type: 'document_content',
                id: ch._id.toString(),
                documentId: docId,
                title: ch.filename || 'Document',
                page: ch.page ?? null,
                snippet: buildSnippet(ch.text, rawQ),
                createdAt: ch.createdAt
              });
            }
          })
      );
    }

    await Promise.all(tasks);

    combined.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

    const total = combined.length;
    const start = (page - 1) * limit;
    const paged = combined.slice(start, start + limit);

    return res.json({
      query: rawQ,
      results: paged,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit))
      }
    });
  } catch {
    return res.status(500).json({ error: 'Global search failed.' });
  }
});

export default router;
