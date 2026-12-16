import express from 'express';
import { SUPPORTED_LANGUAGES } from '../services/translationService.js';

const router = express.Router();

/**
 * GET /api/languages — Single source of truth for supported languages (Phase 5).
 */
router.get('/', (_req, res) => {
  const hasDeepL = Boolean(String(process.env.DEEPL_API_KEY || '').trim());
  const hasGoogleCloud = Boolean(String(process.env.GOOGLE_TRANSLATE_API_KEY || '').trim());
  const officialProvider = hasDeepL ? 'deepl' : hasGoogleCloud ? 'google_cloud' : null;

  res.setHeader('Cache-Control', 'public, max-age=300');
  return res.json({
    defaultLanguage: 'en',
    officialTranslationProvider: officialProvider,
    languages: SUPPORTED_LANGUAGES
  });
});

export default router;
