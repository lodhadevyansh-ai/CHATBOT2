import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot2-test-data-'));

const testFiles = fs
  .readdirSync(__dirname)
  .filter((file) => file.endsWith('.test.js'))
  .sort()
  .map((file) => path.join('tests', file));

const env = {
  ...process.env,
  NODE_ENV: 'test',
  DATA_DIR: tempDataDir,
  JWT_SECRET: 'test-only-jwt-secret-key-at-least-32-chars-0123456789',
  ADMIN_EMAILS: 'admin@example.com',
  GEMINI_API_KEY: '',
  GOOGLE_API_KEY: '',
  OPENAI_API_KEY: '',
  GROQ_API_KEY: '',
  OPENROUTER_API_KEY: '',
  COPILOT_API_KEY: ''
};

try {
  const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...testFiles], {
    cwd: projectRoot,
    env,
    stdio: 'inherit'
  });

  process.exitCode = result.status ?? 1;
} finally {
  fs.rmSync(tempDataDir, { recursive: true, force: true });
}
