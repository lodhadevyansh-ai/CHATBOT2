import express from 'express';
import { requireAuth } from '../middleware/requireAuth.js';
import { aiLimiter } from '../middleware/rateLimit.js';
import { validateBody } from '../middleware/validate.js';
import { codeSandboxService, SANDBOX_LIMITS } from '../services/codeSandboxService.js';

export function createCodeExecutionRouter({ sandbox = codeSandboxService } = {}) {
  const router = express.Router();
  router.use(requireAuth);

  // GET /api/code-execution/languages — Server-allow-listed languages & real sandbox availability
  router.get('/languages', async (_req, res) => {
    try {
      const data = await sandbox.listLanguages();
      return res.json(data);
    } catch {
      return res.status(500).json({ error: 'Failed to check code execution runtime availability.' });
    }
  });

  // POST /api/code-execution/run — Execute user code inside an isolated Docker container
  router.post(
    '/run',
    aiLimiter,
    validateBody({
      language: { type: 'string', required: true, trim: true, maxLength: 32 },
      code: { type: 'string', required: true, maxLength: SANDBOX_LIMITS.maxSourceBytes },
      stdin: { type: 'string', maxLength: SANDBOX_LIMITS.maxStdinBytes }
    }),
    async (req, res) => {
      try {
        const result = await sandbox.executeCode({
          userId: req.user.id,
          language: req.body.language,
          code: req.body.code,
          stdin: req.body.stdin || ''
        });
        return res.json({ execution: result });
      } catch (err) {
        const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
        return res.status(status).json({
          error: status < 500 ? err.message : 'Code execution failed.',
          code: err?.code || 'SANDBOX_ERROR'
        });
      }
    }
  );

  // GET /api/code-execution/:executionId — Owner-scoped execution status
  router.get('/:executionId', (req, res) => {
    const result = sandbox.getExecutionForUser({
      executionId: req.params.executionId,
      userId: req.user.id
    });
    if (!result.ok) {
      return res.status(result.statusCode).json({ error: result.error });
    }
    return res.json({ execution: result.execution });
  });

  // POST /api/code-execution/:executionId/cancel — Owner-scoped cancellation
  router.post('/:executionId/cancel', (req, res) => {
    const result = sandbox.cancelExecutionForUser({
      executionId: req.params.executionId,
      userId: req.user.id
    });
    if (!result.ok) {
      return res.status(result.statusCode).json({ error: result.error });
    }
    return res.json({ ok: true, cancelled: result.cancelled, execution: result.execution });
  });

  return router;
}

export default createCodeExecutionRouter();
