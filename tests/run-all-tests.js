import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const isCi = process.argv.includes('--ci');

function runCommand(command, args, envOverrides = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: projectRoot,
      env: { ...process.env, ...envOverrides },
      stdio: 'inherit',
      shell: process.platform === 'win32'
    });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', () => resolve(1));
  });
}

// 1. Run Vitest consolidated suite (with coverage in --ci mode)
const vitestArgs = isCi ? ['vitest', 'run', '--coverage'] : ['vitest', 'run'];
const vitestCode = await runCommand('npx', vitestArgs, { NODE_ENV: 'test' });
if (vitestCode !== 0) {
  process.exit(vitestCode);
}

// 2. Run all preserved Phase 1-6 node:test suites
const legacyCode = await runCommand(process.execPath, ['tests/run-tests.js'], { NODE_ENV: 'test' });
process.exit(legacyCode);
