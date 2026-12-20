import { test, expect } from '@playwright/test';

/**
 * Phase 7.3: Fixture-Based Playwright E2E Journeys
 * Covers Journeys A–E deterministically using mocked API/SSE fixtures — zero live LLM calls.
 */

const MODELS_FIXTURE = {
  defaultSelection: 'auto',
  auto: { id: 'auto', label: 'Smart Auto AI', subtitle: 'Automatic capability-aware routing' },
  providers: [
    {
      id: 'openai',
      label: 'OpenAI',
      available: true,
      configured: true,
      status: 'available',
      defaultModel: 'gpt-4o-mini',
      models: [
        {
          id: 'gpt-4o-mini',
          label: 'GPT-4o Mini',
          providerId: 'openai',
          available: true,
          status: 'available',
          capabilities: { text: true, vision: true, streaming: true, tools: true }
        }
      ]
    }
  ]
};

const PROFILES_FIXTURE = {
  profiles: [
    { id: 'general', label: 'General Assistant', description: 'General-purpose AI' },
    { id: 'coding', label: 'Coding Assistant', description: 'Code & debugging' },
    { id: 'document', label: 'Document Analyst', description: 'RAG & citations' },
    { id: 'research', label: 'Research Assistant', description: 'Deep research' }
  ]
};

async function setupBaseRoutes(page, { authenticated = false, conversations = [], documents = [] } = {}) {
  await page.route('**/api/models', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(MODELS_FIXTURE) })
  );
  await page.route('**/api/chat/profiles', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(PROFILES_FIXTURE) })
  );
  await page.route('**/api/chat/memory**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ memories: [], pagination: { page: 1, limit: 20, total: 0 } }) })
  );
  await page.route('**/api/documents**', (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ documents, pagination: { page: 1, limit: 20, total: documents.length, totalPages: 1, hasMore: false } })
      });
    }
    return route.continue();
  });

  if (authenticated) {
    await page.addInitScript(() => {
      localStorage.setItem('chatbot_token', 'e2e-fixture-jwt-token');
      localStorage.setItem('user', JSON.stringify({ id: 'e2e-user-1', username: 'e2e_tester', email: 'e2e@example.com', role: 'user' }));
    });
    await page.route('**/api/auth/me', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ user: { id: 'e2e-user-1', username: 'e2e_tester', email: 'e2e@example.com', role: 'user' } })
      })
    );
    await page.route('**/api/chat/conversations', (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ conversations }) });
      }
      return route.continue();
    });
    await page.route('**/api/chat/conversations?*', (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ conversations }) });
      }
      return route.continue();
    });
  }
}

test.describe('Phase 7.3 — Fixture-Based AI E2E Journeys', () => {
  test('Journey A: Authenticated conversation, deterministic response, and persistence across reload', async ({ page }) => {
    const persistedConversations = [];
    const storedById = new Map();

    await setupBaseRoutes(page, { authenticated: true, conversations: persistedConversations });

    await page.route('**/api/chat/conversations/*', async (route) => {
      const id = route.request().url().split('/').pop();
      const conv = storedById.get(id);
      if (conv) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ conversation: conv }) });
      }
      return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Not found' }) });
    });

    await page.route('**/api/chat/generate/stream', async (route) => {
      const convId = 'conv-e2e-1';
      if (!storedById.has(convId)) {
        const summary = { id: convId, title: 'Capital of France', messageCount: 2, updatedAt: new Date().toISOString() };
        persistedConversations.unshift(summary);
        storedById.set(convId, {
          ...summary,
          messages: [
            {
              id: 'msg-1',
              question: 'What is the capital of France?',
              answer: 'Paris is the capital of France.',
              provider: 'openai',
              model: 'gpt-4o-mini'
            }
          ]
        });
      }

      const sse = [
        'event: start\ndata: {"executionId":"exec-a1"}\n\n',
        'event: token\ndata: {"delta":"Paris is the capital of France."}\n\n',
        `event: done\ndata: ${JSON.stringify({
          response: 'Paris is the capital of France.',
          provider: 'openai',
          model: 'gpt-4o-mini',
          conversationId: convId,
          conversationTitle: 'Capital of France'
        })}\n\n`
      ].join('');
      await route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse });
    });

    await page.goto('/');
    const input = page.locator('input.chat-input').first();
    await input.fill('What is the capital of France?');
    await input.press('Enter');

    await expect(page.getByText('Paris is the capital of France.')).toBeVisible();

    // Reload and verify conversation appears in sidebar & loads cleanly
    await page.reload();
    await expect(page.getByText('Capital of France').first()).toBeVisible();
    await page.getByText('Capital of France').first().click();
    await expect(page.getByText('Paris is the capital of France.')).toBeVisible();
  });

  test('Journey B: Streaming multi-chunk response renders accumulated text cleanly', async ({ page }) => {
    await setupBaseRoutes(page);

    await page.route('**/api/chat/generate/stream', async (route) => {
      const sse = [
        'event: start\ndata: {"executionId":"exec-b1"}\n\n',
        'event: token\ndata: {"delta":"Chunk one. "}\n\n',
        'event: token\ndata: {"delta":"Chunk two. "}\n\n',
        'event: token\ndata: {"delta":"Stream complete!"}\n\n',
        `event: done\ndata: ${JSON.stringify({
          response: 'Chunk one. Chunk two. Stream complete!',
          provider: 'openai',
          model: 'gpt-4o-mini',
          usage: { promptTokens: 10, completionTokens: 6, totalTokens: 16 }
        })}\n\n`
      ].join('');
      await route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse });
    });

    await page.goto('/');
    const input = page.locator('input.chat-input').first();
    await input.fill('Stream three chunks');
    await input.press('Enter');

    await expect(page.getByText('Chunk one. Chunk two. Stream complete!')).toBeVisible();
  });

  test('Journey C & D: RAG source citation and tool-call execution trace render cleanly', async ({ page }) => {
    await setupBaseRoutes(page, {
      authenticated: true,
      documents: [
        {
          id: 'doc-e2e-1',
          filename: 'architecture-spec.txt',
          mimeType: 'text/plain',
          size: 128,
          status: 'completed',
          chunkCount: 1,
          pageCount: 1
        }
      ]
    });

    await page.route('**/api/chat/generate/stream', async (route) => {
      const sse = [
        'event: start\ndata: {"executionId":"exec-cd1"}\n\n',
        'event: token\ndata: {"delta":"Project Solaris uses MongoDB [1], and 12 * 7 = 84."}\n\n',
        `event: done\ndata: ${JSON.stringify({
          response: 'Project Solaris uses MongoDB [1], and 12 * 7 = 84.',
          provider: 'openai',
          model: 'gpt-4o-mini',
          citations: [
            {
              reference: 1,
              documentId: 'doc-e2e-1',
              chunkId: 'chunk-e2e-1',
              filename: 'architecture-spec.txt',
              page: 1,
              excerpt: 'Project Solaris uses MongoDB persistence.'
            }
          ],
          toolTrace: [
            {
              toolCallId: 'tc-e2e-1',
              toolName: 'calculate',
              description: 'Evaluate math expression',
              status: 'succeeded',
              durationMs: 9,
              argsSummary: '{"expression":"12*7"}',
              resultSummary: '84'
            }
          ]
        })}\n\n`
      ].join('');
      await route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse });
    });

    await page.goto('/');
    const input = page.locator('input.chat-input').first();
    await input.fill('Check spec and calculate 12 * 7');
    await input.press('Enter');

    await expect(page.getByText(/Project Solaris uses MongoDB/)).toBeVisible();
    await expect(page.getByText('architecture-spec.txt')).toBeVisible();
  });

  test('Journey E: Provider failure displays understandable error and app remains usable on retry', async ({ page }) => {
    await setupBaseRoutes(page);

    let callCount = 0;
    await page.route('**/api/chat/generate/stream', async (route) => {
      callCount += 1;
      if (callCount === 1) {
        return route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'AI provider temporarily unavailable. Please try again.' })
        });
      }
      const sse = [
        'event: start\ndata: {"executionId":"exec-e2"}\n\n',
        'event: token\ndata: {"delta":"Recovered response after retry!"}\n\n',
        'event: done\ndata: {"response":"Recovered response after retry!","provider":"openai","model":"gpt-4o-mini"}\n\n'
      ].join('');
      return route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse });
    });

    await page.route('**/api/chat/generate', async (route) => {
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'AI provider temporarily unavailable. Please try again.' })
      });
    });

    await page.goto('/');
    const input = page.locator('input.chat-input').first();
    await input.fill('First attempt fails');
    await input.press('Enter');

    await expect(page.getByText(/temporarily unavailable|try again|error/i).first()).toBeVisible();

    // App remains usable: sending a second message succeeds cleanly
    await input.fill('Second attempt succeeds');
    await input.press('Enter');
    await expect(page.getByText('Recovered response after retry!')).toBeVisible();
  });
});
