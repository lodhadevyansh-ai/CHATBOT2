import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { startEphemeralMongo } from './helpers/ephemeralMongo.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot2-test-data-'));

const testFiles = fs
  .readdirSync(__dirname)
  .filter((file) => file.endsWith('.test.js'))
  .sort()
  .map((file) => path.join('tests', file));

const mongo = await startEphemeralMongo();

const env = {
  ...process.env,
  NODE_ENV: 'test',
  DATA_DIR: tempDataDir,
  MONGODB_URI: mongo.uri,
  MONGO_STARTUP_POLICY: 'fail-fast',
  JSON_READ_FALLBACK: 'false',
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
  const exitCode = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['--test', '--test-concurrency=1', ...testFiles], {
      cwd: projectRoot,
      env,
      stdio: 'inherit'
    });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', () => resolve(1));
  });

  process.exitCode = exitCode;
} finally {
  await mongo.stop();
  fs.rmSync(tempDataDir, { recursive: true, force: true });
}
