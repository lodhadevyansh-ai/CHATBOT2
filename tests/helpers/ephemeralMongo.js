import fs from 'fs';
import os from 'os';
import path from 'path';
import net from 'net';
import { spawn } from 'child_process';

const CANDIDATE_MONGOD_PATHS = [
  process.env.MONGOD_PATH,
  'C:\\Program Files\\MongoDB\\Server\\8.3\\bin\\mongod.exe',
  'C:\\Program Files\\MongoDB\\Server\\8.0\\bin\\mongod.exe',
  'C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongod.exe',
  'mongod'
].filter(Boolean);

function findMongodBinary() {
  for (const candidate of CANDIDATE_MONGOD_PATHS) {
    if (candidate === 'mongod' || fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

/**
 * Start an isolated ephemeral local mongod instance with a temp dbpath for real integration tests.
 */
export async function startEphemeralMongo() {
  const binary = findMongodBinary();
  if (!binary) {
    throw new Error('mongod binary not found on this machine; cannot run MongoDB integration tests.');
  }

  const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot2-mongod-'));
  const port = await getFreePort();
  const uri = `mongodb://127.0.0.1:${port}/chatbot2_test`;

  const proc = spawn(
    binary,
    ['--dbpath', dbPath, '--port', String(port), '--bind_ip', '127.0.0.1'],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  await new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`Timed out waiting for ephemeral mongod to start. Output: ${output.slice(-300)}`));
    }, 10_000);

    const onData = (chunk) => {
      output += chunk.toString();
      if (output.includes('Waiting for connections')) {
        clearTimeout(timer);
        resolve();
      }
    };

    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`ephemeral mongod exited early with code ${code}. Output: ${output.slice(-300)}`));
    });
  });

  return {
    uri,
    port,
    async stop() {
      if (proc.exitCode === null && !proc.killed) {
        await new Promise((resolve) => {
          proc.once('exit', resolve);
          proc.kill();
          setTimeout(resolve, 2000);
        });
      }
      fs.rmSync(dbPath, { recursive: true, force: true });
    }
  };
}
