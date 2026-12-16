import express from 'express';
import mongoose from 'mongoose';
import Attachment from '../models/Attachment.js';
import { AttachmentRepo } from '../repositories/index.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { isMongoConnected } from '../db/mongo.js';

const router = express.Router();

// All image gallery/history routes strictly require authentication and owner isolation
router.use(requireAuth);

// GET /api/images — Paginated user-scoped generated image history (NO binary bytes, NO GridFS storageRef)
router.get('/', async (req, res) => {
  try {
    if (!isMongoConnected()) {
      return res.status(503).json({ error: 'Database temporarily unavailable.' });
    }
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(50, Number.parseInt(req.query.limit, 10) || 20));
    const skip = (page - 1) * limit;

    const filter = { userId: req.user.id, kind: 'generated_image' };
    const [items, total] = await Promise.all([
      Attachment.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .select('name mimeType size generationMeta createdAt')
        .lean(),
      Attachment.countDocuments(filter)
    ]);

    return res.json({
      images: items.map((doc) => ({
        id: doc._id.toString(),
        name: doc.name,
        mimeType: doc.mimeType,
        size: doc.size,
        previewUrl: `/api/images/${doc._id.toString()}/content`,
        provider: doc.generationMeta?.provider || null,
        model: doc.generationMeta?.model || null,
        fallbackFrom: doc.generationMeta?.fallbackFrom || null,
        promptSummary: doc.generationMeta?.promptSummary || '',
        width: doc.generationMeta?.width || null,
        height: doc.generationMeta?.height || null,
        status: doc.generationMeta?.status || 'completed',
        conversationId: doc.generationMeta?.conversationId ? doc.generationMeta.conversationId.toString() : null,
        createdAt: doc.createdAt
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit))
      }
    });
  } catch {
    return res.status(500).json({ error: 'Failed to load generated image history.' });
  }
});

// GET /api/images/:id/content — Stream generated image bytes strictly to authenticated owner
router.get('/:id/content', async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid image ID.' });
    }
    const att = await AttachmentRepo.findByIdForUser(id, req.user.id);
    if (!att) {
      return res.status(404).json({ error: 'Image not found.' });
    }
    const buffer = await AttachmentRepo.downloadBufferForUser(id, req.user.id);
    if (!buffer) {
      return res.status(404).json({ error: 'Image content not found.' });
    }
    res.setHeader('Content-Type', att.mimeType || 'image/png');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    return res.send(buffer);
  } catch {
    return res.status(500).json({ error: 'Failed to load image content.' });
  }
});

// DELETE /api/images/:id — Delete generated image from Attachment + GridFS strictly for owner
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid image ID.' });
    }
    const deleted = await AttachmentRepo.deleteByIdForUser(id, req.user.id);
    if (!deleted) {
      return res.status(404).json({ error: 'Image not found.' });
    }
    return res.json({ ok: true, id });
  } catch {
    return res.status(500).json({ error: 'Failed to delete image.' });
  }
});

export default router;
