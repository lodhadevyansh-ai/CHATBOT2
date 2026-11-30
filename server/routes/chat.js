import express from 'express';
import { db } from '../db.js';
import { config } from '../config/index.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { optionalAuth } from '../middleware/optionalAuth.js';
import { aiLimiter, guestGenerateLimiter } from '../middleware/rateLimit.js';
import { validateBody, validateQuery } from '../middleware/validate.js';
import { generateAIResponse, processCodeAssistantTask } from '../services/aiService.js';
import { generateAIImage } from '../services/imageService.js';
import { translateText } from '../services/translationService.js';
import { getUserMemories, saveMemory, deleteMemory, clearUserMemories } from '../services/memoryService.js';
import { getMongoStatus } from '../db/mongo.js';
import { analyticsService } from '../services/analyticsService.js';
import { getUserRoom } from '../socket/index.js';

const router = express.Router();

const uploadBodyParser = express.json({ limit: config.uploadLimit });

function generateRateLimit(req, res, next) {
  if (req.isGuest) {
    return guestGenerateLimiter(req, res, next);
  }
  return aiLimiter(req, res, next);
}

// POST /api/chat/translate - On-The-Fly Translation Endpoint (authenticated + rate-limited)
router.post(
  '/translate',
  requireAuth,
  aiLimiter,
  validateBody({
    text: {
      type: 'string',
      required: true,
      trim: true,
      maxLength: 20000,
      requiredMessage: 'Text content is required for translation.'
    },
    targetLanguage: { type: 'string', maxLength: 32 }
  }),
  async (req, res) => {
    try {
      const { text, targetLanguage } = req.body;
      const translated = await translateText(text, targetLanguage || 'en');
      analyticsService.trackFeature('translation');
      res.json({ translatedText: translated, targetLanguage: targetLanguage || 'en' });
    } catch (err) {
      console.error('Error in translation endpoint:', err);
      res.status(500).json({ error: 'Failed to complete translation.' });
    }
  }
);

// POST /api/chat/generate-image - AI Image Generation Endpoint (authenticated + rate-limited)
router.post(
  '/generate-image',
  requireAuth,
  aiLimiter,
  validateBody({
    prompt: {
      type: 'string',
      required: true,
      trim: true,
      maxLength: 2000,
      requiredMessage: 'Image prompt is required.'
    }
  }),
  async (req, res) => {
    try {
      const { prompt } = req.body;
      const response = await generateAIImage(prompt);
      analyticsService.trackFeature('image_generation');
      analyticsService.trackMessage({ userId: req.user.id, model: 'gemini', command: '/image' });
      res.json({ response });
    } catch (err) {
      console.error('Error generating image:', err);
      res.status(500).json({ error: 'Failed to generate image.' });
    }
  }
);

// POST /api/chat/code-assistant - Code Assistant (authenticated + rate-limited)
router.post(
  '/code-assistant',
  requireAuth,
  aiLimiter,
  validateBody({
    code: {
      type: 'string',
      required: true,
      trim: true,
      maxLength: 50000,
      requiredMessage: 'Code content is required.'
    },
    language: { type: 'string', maxLength: 32 },
    mode: { type: 'string', enum: ['full', 'explain', 'bugs', 'optimize', 'complexity'] },
    model: { type: 'string', maxLength: 32 }
  }),
  async (req, res) => {
    try {
      const { code, language, mode, model } = req.body;
      const analysis = await processCodeAssistantTask(
        code,
        language || 'auto',
        mode || 'full',
        model || 'auto'
      );
      analyticsService.trackFeature('code_assistant', model || 'auto');
      analyticsService.trackMessage({ userId: req.user.id, model: model || 'auto', command: '/code' });

      res.json({ analysis });
    } catch (err) {
      console.error('Error in code assistant endpoint:', err);
      res.status(500).json({ error: 'Failed to complete code assistant analysis.' });
    }
  }
);

// POST /api/chat/generate - Generate AI response (authenticated or rate-limited guest with no persistence)
router.post(
  '/generate',
  uploadBodyParser,
  optionalAuth,
  generateRateLimit,
  validateBody({
    prompt: { type: 'string', maxLength: 50000 },
    history: { type: 'array', maxItems: 100 },
    attachments: { type: 'array', maxItems: 10 },
    model: { type: 'string', maxLength: 32 },
    targetLanguage: { type: 'string', maxLength: 32 },
    language: { type: 'string', maxLength: 32 }
  }),
  async (req, res) => {
    const io = req.app.get('io');
    const startTime = Date.now();
    try {
      const { prompt, history, attachments, model, targetLanguage, language } = req.body;
      if (!prompt && (!attachments || attachments.length === 0)) {
        return res.status(400).json({ error: 'Prompt or attachment is required.' });
      }

      // Authenticated users get their verified userId; guests pass null so no memory is persisted or shared
      const persistenceUserId = req.isGuest ? null : req.user.id;
      const analyticsUserId = req.isGuest ? req.guestId : req.user.id;
      const userRoom = !req.isGuest && req.user?.id ? getUserRoom(req.user.id) : null;
      const chosenLang = targetLanguage || language || 'en';

      if (io && userRoom) {
        io.to(userRoom).emit('bot_typing_start', { model: model || 'auto' });
      }

      const result = await generateAIResponse(
        prompt || '',
        history || [],
        attachments || [],
        model || 'auto',
        persistenceUserId,
        chosenLang
      );

      const latencyMs = Date.now() - startTime;
      const aiResponse = typeof result === 'string' ? result : result.response;
      const newMemories = req.isGuest ? [] : (result.newMemories || []);
      const userMemories = req.isGuest ? [] : (result.userMemories || []);

      const detectedCmd = (prompt && prompt.trim().startsWith('/')) ? prompt.trim().split(' ')[0] : null;
      analyticsService.trackMessage({
        userId: analyticsUserId,
        isGuest: req.isGuest,
        model: model || 'auto',
        latencyMs,
        command: detectedCmd,
        language: chosenLang
      });

      if (io && userRoom) {
        io.to(userRoom).emit('bot_typing_stop');
        io.to(userRoom).emit('instant_message_received', {
          type: 'ai_response',
          response: aiResponse,
          model: model || 'auto',
          timestamp: new Date().toISOString(),
          newMemories: newMemories
        });
      }

      res.json({
        response: aiResponse,
        newMemories: newMemories,
        totalMemoriesCount: userMemories.length
      });
    } catch (err) {
      const userRoom = !req.isGuest && req.user?.id ? getUserRoom(req.user.id) : null;
      if (io && userRoom) {
        io.to(userRoom).emit('bot_typing_stop');
        io.to(userRoom).emit('ai_error', { error: 'Failed to generate AI response.' });
      }
      console.error('Error generating AI response:', err);
      res.status(500).json({ error: 'Failed to generate AI response.' });
    }
  }
);

// --- AI Memory CRUD Endpoints (strictly authenticated; identity derived from JWT only) ---

// GET /api/chat/memory - Retrieve all memories & MongoDB status for authenticated user
router.get('/memory', requireAuth, async (req, res) => {
  try {
    const memories = await getUserMemories(req.user.id);
    const mongoStatus = getMongoStatus();
    res.json({ memories, mongoStatus });
  } catch (err) {
    console.error('Error fetching AI memories:', err);
    res.status(500).json({ error: 'Failed to fetch AI memories.' });
  }
});

// POST /api/chat/memory - Manually store or update a memory for authenticated user
router.post(
  '/memory',
  requireAuth,
  validateBody({
    key: {
      type: 'string',
      required: true,
      trim: true,
      maxLength: 100,
      requiredMessage: 'Key and value are required.'
    },
    value: {
      type: 'string',
      required: true,
      trim: true,
      maxLength: 500,
      requiredMessage: 'Key and value are required.'
    },
    category: {
      type: 'string',
      enum: ['identity', 'preference', 'location', 'fact', 'custom', 'project']
    },
    rawText: { type: 'string', maxLength: 1000 }
  }),
  async (req, res) => {
    try {
      const { key, value, category, rawText } = req.body;
      const memory = await saveMemory(req.user.id, key, value, rawText || '', category || 'fact');
      const mongoStatus = getMongoStatus();
      res.status(201).json({ memory, mongoStatus });
    } catch (err) {
      console.error('Error saving AI memory:', err);
      res.status(500).json({ error: 'Failed to save AI memory.' });
    }
  }
);

// DELETE /api/chat/memory/:id - Delete a specific memory item for authenticated user
router.delete('/memory/:id', requireAuth, async (req, res) => {
  try {
    const success = await deleteMemory(req.user.id, req.params.id);
    if (!success) {
      return res.status(404).json({ error: 'Memory item not found or already deleted.' });
    }
    res.json({ message: 'Memory item deleted successfully.' });
  } catch (err) {
    console.error('Error deleting AI memory:', err);
    res.status(500).json({ error: 'Failed to delete AI memory.' });
  }
});

// DELETE /api/chat/memory - Clear all memories for authenticated user
router.delete('/memory', requireAuth, async (req, res) => {
  try {
    await clearUserMemories(req.user.id);
    res.json({ message: 'All memories cleared successfully.' });
  } catch (err) {
    console.error('Error clearing AI memories:', err);
    res.status(500).json({ error: 'Failed to clear AI memories.' });
  }
});

// GET /api/chat/search - Universal Multi-Category Search Endpoint (authenticated only)
router.get(
  '/search',
  requireAuth,
  validateQuery({
    q: { type: 'string', maxLength: 200 }
  }),
  async (req, res) => {
    try {
      const userId = req.user.id;
      const query = (req.query.q || '').trim().toLowerCase();

      const AVAILABLE_COMMANDS = [
        { command: '/image', name: 'AI Image Generator', desc: 'Generate high-resolution AI artwork and illustrations', icon: '🎨' },
        { command: '/code', name: 'Code AI Assistant', desc: 'Debug, explain, optimize code & analyze complexity (Phase 12)', icon: '💻' },
        { command: '/web', name: 'Web Search & Intelligence', desc: 'Search the live web for real-time answers and facts', icon: '🌐' },
        { command: '/translate', name: 'Multi-Language Translator', desc: 'Translate text between 16+ international languages (Phase 14)', icon: '🌐' },
        { command: '/memory', name: 'MongoDB AI Memory Manager', desc: 'View, store, and manage AI user memories', icon: '🧠' },
        { command: '/voice', name: 'Voice Assistant Settings', desc: 'Speech-to-text recognition and text-to-speech controls', icon: '🎙️' },
        { command: '/prompt', name: 'Prompt Library & Starters', desc: 'Browse curated prompt templates (Phase 11)', icon: '📚' },
        { command: '/analytics', name: 'Analytics Dashboard & Admin Panel', desc: 'Real-time metrics, API usage & admin directory (Phase 15)', icon: '📊' },
        { command: '/clear', name: 'Clear Current Conversation', desc: 'Clear messages in active chat window', icon: '🧹' },
        { command: '/help', name: 'Command Center & System Guide', desc: 'View help documentation and feature guides', icon: '❓' }
      ];

      const ALL_PROMPT_EXAMPLES = [
        { id: 'ex-1', title: 'Explain DSA', category: 'Algorithms', icon: '💡', prompt: 'Explain Data Structures & Algorithms (DSA) from scratch with key concepts and time complexity examples.' },
        { id: 'ex-2', title: 'Generate Resume', category: 'Career', icon: '📄', prompt: 'Generate a clean, modern professional resume template for a Full Stack Software Engineer.' },
        { id: 'ex-3', title: 'Write Email', category: 'Writing', icon: '✉️', prompt: 'Write a professional follow-up email regarding a project update, outlining status and deliverables.' },
        { id: 'ex-4', title: 'SQL Query', category: 'Database', icon: '🗄️', prompt: 'Write an optimized SQL query joining users and orders tables with aggregations and GROUP BY.' },
        { id: 'ex-5', title: 'React Code', category: 'Frontend', icon: '⚛️', prompt: 'Create a clean, modern React functional component using useState, useEffect, and CSS.' },
        { id: 'ex-6', title: 'Debug C++', category: 'Systems', icon: '🛠️', prompt: 'Debug a C++ code snippet with smart pointers, memory leak prevention, and segmentation fault analysis.' },
        { id: 'ex-7', title: 'Generate Image', category: 'AI Image', icon: '🎨', prompt: 'Generate an image of a majestic pirate ship sailing on a stormy ocean at sunset with dramatic lighting.' }
      ];

      const userConvs = db.getConversationsByUser ? db.getConversationsByUser(userId, '') : [];
      const memories = await getUserMemories(userId);

      const results = {
        chats: [],
        files: [],
        prompts: [],
        commands: [],
        memories: []
      };

      userConvs.forEach(conv => {
        const titleMatch = conv.title && conv.title.toLowerCase().includes(query);
        const matchingMsgs = Array.isArray(conv.messages) ? conv.messages.filter(m =>
          (m.question && m.question.toLowerCase().includes(query)) ||
          (m.answer && m.answer.toLowerCase().includes(query))
        ) : [];

        if (titleMatch || matchingMsgs.length > 0) {
          results.chats.push({
            id: conv.id,
            title: conv.title || 'Untitled Chat',
            updatedAt: conv.updatedAt || conv.createdAt,
            messageCount: conv.messages ? conv.messages.length : 0,
            matchingSnippet: matchingMsgs.length > 0
              ? (matchingMsgs[0].question || matchingMsgs[0].answer).substring(0, 120) + '...'
              : 'Conversation title match'
          });
        }

        if (Array.isArray(conv.messages)) {
          conv.messages.forEach(m => {
            if (Array.isArray(m.attachments)) {
              m.attachments.forEach(att => {
                const nameMatch = att.name && att.name.toLowerCase().includes(query);
                const textMatch = att.text && att.text.toLowerCase().includes(query);
                const typeMatch = att.type && att.type.toLowerCase().includes(query);

                if (nameMatch || textMatch || typeMatch || !query) {
                  if (!results.files.some(f => f.name === att.name && f.convId === conv.id)) {
                    results.files.push({
                      id: att.id || `${conv.id}-${att.name}`,
                      name: att.name,
                      type: att.type || 'file',
                      convId: conv.id,
                      convTitle: conv.title,
                      matchedInText: Boolean(textMatch)
                    });
                  }
                }
              });
            }
          });
        }
      });

      ALL_PROMPT_EXAMPLES.forEach(p => {
        if (!query || p.title.toLowerCase().includes(query) || p.category.toLowerCase().includes(query) || p.prompt.toLowerCase().includes(query)) {
          results.prompts.push(p);
        }
      });

      AVAILABLE_COMMANDS.forEach(cmd => {
        if (!query || cmd.command.toLowerCase().includes(query) || cmd.name.toLowerCase().includes(query) || cmd.desc.toLowerCase().includes(query)) {
          results.commands.push(cmd);
        }
      });

      memories.forEach(mem => {
        const keyMatch = mem.key && mem.key.toLowerCase().includes(query);
        const valMatch = mem.value && mem.value.toLowerCase().includes(query);
        const catMatch = mem.category && mem.category.toLowerCase().includes(query);

        if (!query || keyMatch || valMatch || catMatch) {
          results.memories.push(mem);
        }
      });

      res.json({
        success: true,
        query,
        resultsCount: results.chats.length + results.files.length + results.prompts.length + results.commands.length + results.memories.length,
        results
      });
    } catch (err) {
      console.error('Error executing universal search:', err);
      res.status(500).json({ error: 'Failed to perform search query.' });
    }
  }
);

// --- Conversations Management ---

// GET /api/chat/conversations - List all conversations for authenticated user
router.get(
  '/conversations',
  requireAuth,
  validateQuery({
    search: { type: 'string', maxLength: 200 }
  }),
  (req, res) => {
    try {
      const searchQuery = req.query.search || '';
      const conversations = db.getConversationsByUser(req.user.id, searchQuery);
      res.json({ conversations });
    } catch (err) {
      console.error('Error fetching conversations:', err);
      res.status(500).json({ error: 'Failed to fetch conversations.' });
    }
  }
);

// POST /api/chat/conversations - Create a new conversation
router.post(
  '/conversations',
  requireAuth,
  validateBody({
    title: { type: 'string', maxLength: 200 }
  }),
  (req, res) => {
    try {
      const { title } = req.body;
      const conversation = db.createConversation(req.user.id, title || 'New Chat');
      res.status(201).json({ conversation });
    } catch (err) {
      console.error('Error creating conversation:', err);
      res.status(500).json({ error: 'Failed to create conversation.' });
    }
  }
);

// GET /api/chat/conversations/:id - Get a specific conversation
router.get('/conversations/:id', requireAuth, (req, res) => {
  try {
    const conversation = db.getConversationById(req.params.id, req.user.id);
    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found.' });
    }
    res.json({ conversation });
  } catch (err) {
    console.error('Error fetching conversation:', err);
    res.status(500).json({ error: 'Failed to fetch conversation.' });
  }
});

// POST /api/chat/conversations/:id/messages - Add Q&A message to conversation
router.post(
  '/conversations/:id/messages',
  uploadBodyParser,
  requireAuth,
  validateBody({
    question: { type: 'string', maxLength: 50000 },
    answer: { type: 'string', maxLength: 100000 },
    attachments: { type: 'array', maxItems: 10 }
  }),
  (req, res) => {
    try {
      const { question, answer, attachments } = req.body;
      if (!question && (!attachments || attachments.length === 0)) {
        return res.status(400).json({ error: 'Question or attachment is required.' });
      }

      const result = db.addMessageToConversation(req.params.id, req.user.id, {
        question: question || '',
        answer: answer || '',
        attachments: attachments || []
      });
      res.status(201).json(result);
    } catch (err) {
      console.error('Error saving message:', err);
      res.status(500).json({ error: 'Failed to save message to conversation.' });
    }
  }
);

// PATCH /api/chat/conversations/:id - Rename conversation
router.patch(
  '/conversations/:id',
  requireAuth,
  validateBody({
    title: {
      type: 'string',
      required: true,
      trim: true,
      maxLength: 200,
      requiredMessage: 'New conversation title is required.'
    }
  }),
  (req, res) => {
    try {
      const { title } = req.body;
      const updated = db.renameConversation(req.params.id, req.user.id, title);
      if (!updated) {
        return res.status(404).json({ error: 'Conversation not found.' });
      }

      res.json({ message: 'Conversation renamed successfully.', conversation: updated });
    } catch (err) {
      console.error('Error renaming conversation:', err);
      res.status(500).json({ error: 'Failed to rename conversation.' });
    }
  }
);

// DELETE /api/chat/conversations/:id - Delete single conversation
router.delete('/conversations/:id', requireAuth, (req, res) => {
  try {
    const deleted = db.deleteConversation(req.params.id, req.user.id);
    if (!deleted) {
      return res.status(404).json({ error: 'Conversation not found.' });
    }

    res.json({ message: 'Conversation deleted successfully.' });
  } catch (err) {
    console.error('Error deleting conversation:', err);
    res.status(500).json({ error: 'Failed to delete conversation.' });
  }
});

// DELETE /api/chat/conversations - Clear ALL conversations for user
router.delete('/conversations', requireAuth, (req, res) => {
  try {
    db.clearAllConversationsByUser(req.user.id);
    res.json({ message: 'All conversations cleared successfully.' });
  } catch (err) {
    console.error('Error clearing all conversations:', err);
    res.status(500).json({ error: 'Failed to clear conversations.' });
  }
});

// --- Legacy / Backwards Compatible Endpoints ---

// GET /api/chat/history - Get legacy flat chat history
router.get('/history', requireAuth, (req, res) => {
  const history = db.getChatHistory(req.user.id);
  res.json({ history });
});

// POST /api/chat/history - Save legacy flat chat history
router.post(
  '/history',
  requireAuth,
  validateBody({
    messages: { type: 'array', required: true, maxItems: 500, requiredMessage: 'Messages must be an array.' }
  }),
  (req, res) => {
    const { messages } = req.body;
    const saved = db.saveChatHistory(req.user.id, messages);
    res.json({ message: 'History saved successfully.', history: saved });
  }
);

export default router;
