import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    include: ['tests/vitest/**/*.{test,spec}.{js,jsx}'],
    exclude: ['node_modules', 'dist', 'tests/e2e/**'],
    environment: 'node',
    setupFiles: ['tests/vitest/setupFrontend.js'],
    env: {
      NODE_ENV: 'test',
      JWT_SECRET: 'vitest-only-jwt-secret-key-at-least-32-chars-0123456789',
      ADMIN_EMAILS: 'admin@example.com',
      MONGO_STARTUP_POLICY: 'fail-fast',
      JSON_READ_FALLBACK: 'false',
      GEMINI_API_KEY: '',
      GOOGLE_API_KEY: '',
      OPENAI_API_KEY: '',
      GROQ_API_KEY: '',
      OPENROUTER_API_KEY: '',
      COPILOT_API_KEY: ''
    },
    testTimeout: 20000,
    hookTimeout: 25000,
    maxWorkers: 4,
    clearMocks: true,
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      reportsDirectory: 'coverage',
      reporter: ['text', 'html', 'json-summary', 'lcov'],
      include: ['src/**/*.{js,jsx}', 'server/**/*.js'],
      exclude: [
        'dist/**',
        'coverage/**',
        'tests/**',
        'node_modules/**',
        'server/scripts/**',
        'src/main.jsx'
      ]
    }
  }
});
