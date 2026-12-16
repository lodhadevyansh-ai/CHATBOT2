import nodeFetch from 'node-fetch';
import { config } from '../config/index.js';
import { fetchWithTimeout } from '../utils/fetchWithTimeout.js';
import { validatePublicUrl } from '../agents/deepResearch/safeFetcher.js';
import { AttachmentRepo } from '../repositories/index.js';
import { isMongoConnected } from '../db/mongo.js';

/**
 * Phase 5 (Stage 4): AI Image Generation Service
 * - Honest pre-generation moderation hook (OpenAI Moderations when configured; transparent `unconfigured` otherwise).
 * - Accurate provider transparency (OpenAI DALL-E 3 vs Pollinations AI, including fallback metadata).
 * - Safe image download validation (MIME + magic bytes + size limit + SSRF URL validation)
 *   and persistence via existing MongoDB Attachment + GridFS storage.
 */

export const MAX_GENERATED_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

const IMAGE_GEN_PATTERNS = [
  /^(?:please\s+)?(?:generate|create|draw|paint|make|render|show)\s+(?:an?\s+)?(?:image|picture|photo|illustration|drawing|artwork|pic)\s+(?:of|about|showing|with)?\s*(.+)$/i,
  /^(?:generate|create|draw|make)\s+(?:an?\s+)?(.+)\s+(?:image|picture|photo|illustration)$/i,
  /^(?:image|picture|photo|drawing|artwork)\s+(?:of|showing)\s+(.+)$/i,
  /^(?:generate|create|draw)\s+image\s+(.+)$/i
];

export function isImageGenerationPrompt(prompt) {
  if (!prompt || typeof prompt !== 'string') return false;
  const lower = prompt.trim().toLowerCase();
  if (
    lower.includes('generate image') ||
    lower.includes('generate an image') ||
    lower.includes('create an image') ||
    lower.includes('create image') ||
    lower.includes('draw an image') ||
    lower.includes('draw a picture') ||
    lower.includes('draw image') ||
    lower.includes('make an image') ||
    lower.includes('make a picture') ||
    lower.includes('generate picture') ||
    (lower.includes('picture of') && /^(?:generate|create|draw|show|make)/.test(lower)) ||
    (lower.includes('image of') && /^(?:generate|create|draw|show|make)/.test(lower))
  ) {
    return true;
  }
  return IMAGE_GEN_PATTERNS.some((pattern) => pattern.test(lower));
}

export function extractImageSubject(prompt) {
  if (!prompt) return 'a majestic pirate ship sailing on a stormy ocean at sunset';
  let cleaned = prompt.trim();
  for (const pattern of IMAGE_GEN_PATTERNS) {
    const match = cleaned.match(pattern);
    if (match && match[1]) {
      cleaned = match[1].trim();
      break;
    }
  }
  cleaned = cleaned
    .replace(/^(?:please|can you|could you)\s+/i, '')
    .replace(/^(?:generate|create|draw|paint|make|render|show)\s+(?:an?\s+)?(?:image|picture|photo|illustration|drawing|artwork|pic)\s+(?:of|about|showing|with)?\s*/i, '')
    .replace(/^(?:image|picture|photo)\s+(?:of|showing)?\s*/i, '')
    .trim();
  return cleaned || prompt.trim();
}

/**
 * Validates image binary signature (PNG, JPEG, WEBP, GIF) and size ceiling.
 */
export function validateImageBuffer(buffer, declaredMime = '') {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    return { valid: false, code: 'INVALID_IMAGE_DATA', message: 'Image data is empty or corrupted.' };
  }
  if (buffer.length > MAX_GENERATED_IMAGE_BYTES) {
    return { valid: false, code: 'IMAGE_TOO_LARGE', message: 'Generated image exceeds maximum allowed size.' };
  }

  let detectedMime = null;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    detectedMime = 'image/png';
  } else if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    detectedMime = 'image/jpeg';
  } else if (
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
    buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) {
    detectedMime = 'image/webp';
  } else if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) {
    detectedMime = 'image/gif';
  }

  if (!detectedMime || !ALLOWED_IMAGE_MIMES.has(detectedMime)) {
    return { valid: false, code: 'INVALID_IMAGE_SIGNATURE', message: 'Downloaded content is not a valid PNG/JPEG/WEBP/GIF image.' };
  }

  const normDeclared = String(declaredMime || '').split(';')[0].trim().toLowerCase();
  if (normDeclared && normDeclared.startsWith('image/') && !ALLOWED_IMAGE_MIMES.has(normDeclared)) {
    return { valid: false, code: 'UNSUPPORTED_IMAGE_MIME', message: `Unsupported image MIME type "${normDeclared}".` };
  }

  return { valid: true, mimeType: detectedMime, size: buffer.length };
}

/**
 * Honest pre-generation moderation hook.
 * Uses OpenAI Moderations API only when explicitly enabled + OPENAI_API_KEY is configured.
 * Otherwise returns `{ configured: false, status: 'unconfigured', allowed: true }`.
 */
export async function runImageModerationHook(
  prompt,
  { env = process.env, fetchImpl = undefined, timeoutMs = 5000 } = {}
) {
  const enabled = String(env.IMAGE_MODERATION_ENABLED || '').trim().toLowerCase() === 'true';
  const apiKey = String(env.OPENAI_API_KEY || config.ai.openaiApiKey || '').trim();

  if (!enabled || !apiKey) {
    return {
      configured: false,
      provider: null,
      status: 'unconfigured',
      allowed: true,
      flaggedCategories: []
    };
  }

  try {
    const reqOpts = {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ model: 'omni-moderation-latest', input: String(prompt || '').slice(0, 2000) })
    };
    const res = fetchImpl
      ? await fetchImpl('https://api.openai.com/v1/moderations', reqOpts)
      : await fetchWithTimeout('https://api.openai.com/v1/moderations', reqOpts, timeoutMs);

    if (!res.ok) {
      return {
        configured: true,
        provider: 'openai-moderation',
        status: 'error',
        allowed: true,
        flaggedCategories: []
      };
    }

    const data = await res.json();
    const first = data?.results?.[0];
    const flagged = Boolean(first?.flagged);
    const flaggedCategories = first?.categories
      ? Object.entries(first.categories)
          .filter(([, v]) => v === true)
          .map(([k]) => k)
      : [];

    return {
      configured: true,
      provider: 'openai-moderation',
      status: flagged ? 'blocked' : 'passed',
      allowed: !flagged,
      flaggedCategories
    };
  } catch {
    return {
      configured: true,
      provider: 'openai-moderation',
      status: 'error',
      allowed: true,
      flaggedCategories: []
    };
  }
}

async function callOpenAIDallE(subject, { fetchImpl = undefined, apiKey = config.ai.openaiApiKey } = {}) {
  if (!apiKey) return null;
  try {
    const reqOpts = {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: 'dall-e-3',
        prompt: subject,
        n: 1,
        size: '1024x1024',
        quality: 'standard'
      })
    };
    const response = fetchImpl
      ? await fetchImpl('https://api.openai.com/v1/images/generations', reqOpts)
      : await nodeFetch('https://api.openai.com/v1/images/generations', {
          ...reqOpts,
          signal: AbortSignal.timeout(20_000)
        });

    if (response.ok) {
      const data = await response.json();
      if (data?.data?.[0]?.url) {
        return {
          url: data.data[0].url,
          provider: 'openai',
          providerLabel: 'OpenAI DALL-E 3',
          model: 'dall-e-3',
          revisedPrompt: data.data[0].revised_prompt || subject,
          width: 1024,
          height: 1024
        };
      }
    }
  } catch (err) {
    console.warn('[DALL-E 3] Image generation call failed:', err.message);
  }
  return null;
}

/**
 * Safely downloads and persists a generated image into MongoDB Attachment + GridFS.
 */
export async function persistGeneratedImage({
  userId,
  imageUrl,
  subject,
  provider,
  model,
  fallbackFrom = null,
  revisedPrompt = null,
  width = 1024,
  height = 1024,
  conversationId = null,
  fetchImpl = undefined,
  attachmentRepo = AttachmentRepo
} = {}) {
  if (!userId || !imageUrl || !isMongoConnected()) {
    return { persisted: false, attachmentId: null, reason: 'unavailable' };
  }

  const urlCheck = validatePublicUrl(imageUrl);
  if (!urlCheck.ok) {
    return { persisted: false, attachmentId: null, reason: 'invalid_image_url' };
  }

  try {
    const reqOpts = { method: 'GET', redirect: 'follow' };
    const res = fetchImpl
      ? await fetchImpl(urlCheck.url, reqOpts)
      : await fetchWithTimeout(urlCheck.url, reqOpts, 12_000);
    if (!res.ok) {
      return { persisted: false, attachmentId: null, reason: `http_${res.status}` };
    }
    const contentType = res.headers?.get?.('content-type') || '';
    const arrayBuf = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    const sigCheck = validateImageBuffer(buffer, contentType);
    if (!sigCheck.valid) {
      return { persisted: false, attachmentId: null, reason: sigCheck.code };
    }

    const ext = sigCheck.mimeType.split('/')[1] || 'png';
    const saved = await attachmentRepo.uploadAndCreate({
      userId,
      name: `generated-${Date.now()}.${ext}`,
      mimeType: sigCheck.mimeType,
      buffer,
      extractedText: ''
    });

    // Attach generation metadata on the Attachment document
    if (saved && saved._id && typeof saved.save === 'function') {
      saved.kind = 'generated_image';
      saved.generationMeta = {
        provider,
        model,
        fallbackFrom,
        promptSummary: String(subject || '').slice(0, 280),
        revisedPrompt: revisedPrompt ? String(revisedPrompt).slice(0, 480) : null,
        width,
        height,
        status: 'completed',
        conversationId: conversationId || null
      };
      await saved.save();
    }

    return {
      persisted: true,
      attachmentId: saved?._id ? saved._id.toString() : null,
      mimeType: sigCheck.mimeType,
      size: sigCheck.size
    };
  } catch {
    return { persisted: false, attachmentId: null, reason: 'download_or_storage_failed' };
  }
}

/**
 * Generates an AI image with moderation hook, accurate provider transparency,
 * and optional GridFS Attachment persistence for authenticated users.
 */
export async function generateAIImageDetailed(
  prompt,
  {
    userId = null,
    conversationId = null,
    persist = true,
    env = process.env,
    fetchImpl = undefined,
    attachmentRepo = AttachmentRepo
  } = {}
) {
  const subject = extractImageSubject(prompt);
  const moderation = await runImageModerationHook(subject, { env, fetchImpl });

  if (!moderation.allowed) {
    const err = new Error('Image prompt was rejected by the configured content moderation policy.');
    err.code = 'MODERATION_BLOCKED';
    err.status = 400;
    err.moderation = moderation;
    throw err;
  }

  let provider = 'pollinations';
  let providerLabel = 'Pollinations AI';
  let model = 'flux-sdxl';
  let fallbackFrom = null;
  let revisedPrompt = subject;
  let imageUrl = '';
  let seed = null;

  const hasOpenAiKey = Boolean(String(env.OPENAI_API_KEY || config.ai.openaiApiKey || '').trim());
  const dallEResult = hasOpenAiKey
    ? await callOpenAIDallE(subject, { fetchImpl, apiKey: String(env.OPENAI_API_KEY || config.ai.openaiApiKey) })
    : null;

  if (dallEResult) {
    provider = dallEResult.provider;
    providerLabel = dallEResult.providerLabel;
    model = dallEResult.model;
    revisedPrompt = dallEResult.revisedPrompt;
    imageUrl = dallEResult.url;
  } else {
    if (hasOpenAiKey) fallbackFrom = 'openai';
    seed = Math.floor(Math.random() * 1_000_000);
    imageUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(subject)}?width=1024&height=1024&seed=${seed}&nologo=true&enhance=true`;
  }

  let persistedInfo = { persisted: false, attachmentId: null };
  if (persist && userId) {
    persistedInfo = await persistGeneratedImage({
      userId,
      imageUrl,
      subject,
      provider,
      model,
      fallbackFrom,
      revisedPrompt,
      conversationId,
      fetchImpl,
      attachmentRepo
    });
  }

  const displayUrl = persistedInfo.persisted && persistedInfo.attachmentId
    ? `/api/images/${persistedInfo.attachmentId}/content`
    : imageUrl;

  const markdown = `🎨 **AI Image Generated Successfully!**

**Prompt**: "${revisedPrompt}"  
**Engine**: ${providerLabel} (${model}, 1024x1024)${fallbackFrom ? ` *(Fallback from ${fallbackFrom})*` : ''}${seed !== null ? `  \n**Seed**: \`${seed}\`` : ''}

![AI Generated Image: ${subject}](${displayUrl})

---
*💡 Tip: Click on the image to view in full resolution, download, or copy URL!*`;

  return {
    response: markdown,
    imageUrl: displayUrl,
    sourceImageUrl: imageUrl,
    provider,
    providerLabel,
    model,
    fallbackFrom,
    revisedPrompt,
    moderation,
    persisted: persistedInfo.persisted,
    attachmentId: persistedInfo.attachmentId
  };
}

/**
 * Backward-compatible wrapper returning formatted Markdown string.
 */
export async function generateAIImage(prompt, options = {}) {
  const res = await generateAIImageDetailed(prompt, options);
  return res.response;
}
