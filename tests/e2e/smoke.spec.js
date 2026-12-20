import { test, expect } from '@playwright/test';

/**
 * Phase 7.1: Deterministic Playwright E2E Smoke Foundation
 * Uses mocked API responses via page.route() — zero paid LLM API calls.
 */
test.describe('CHATBOT2 E2E Smoke Foundation', () => {
  test.beforeEach(async ({ page }) => {
    await page.route('**/api/models', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          defaultSelection: 'auto',
          auto: { id: 'auto', label: 'Smart Auto AI', subtitle: 'Automatic capability-aware routing' },
          providers: [
            {
              id: 'groq',
              label: 'Groq',
              available: true,
              configured: true,
              status: 'available',
              defaultModel: 'llama-3.3-70b-versatile',
              models: [
                {
                  id: 'llama-3.3-70b-versatile',
                  label: 'Llama 3.3 70B Versatile',
                  providerId: 'groq',
                  available: true,
                  status: 'available',
                  capabilities: { text: true, streaming: true, tools: true }
                }
              ]
            }
          ]
        })
      });
    });

    await page.route('**/api/chat/profiles', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ profiles: [] })
      });
    });
  });

  test('loads the application, opens accessible login modal, and sends a deterministic mocked chat message', async ({ page }) => {
    await page.route('**/api/chat/generate/stream', async (route) => {
      const sseBody = [
        'event: start\ndata: {"executionId":"e2e-1"}\n\n',
        'event: token\ndata: {"delta":"Hello from deterministic E2E mock!"}\n\n',
        'event: done\ndata: {"response":"Hello from deterministic E2E mock!","provider":"groq","model":"llama-3.3-70b-versatile"}\n\n'
      ].join('');
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: sseBody
      });
    });

    await page.goto('/');
    await expect(page.getByText("What's on the agenda today?")).toBeVisible();

    // Open Login modal and close via Escape
    await page.getByRole('button', { name: 'Log In' }).first().click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toBeHidden();

    // Send a deterministic chat message
    const input = page.locator('input.chat-input').first();
    await input.fill('Hello E2E');
    await input.press('Enter');
    await expect(page.getByText('Hello from deterministic E2E mock!')).toBeVisible();
  });
});
