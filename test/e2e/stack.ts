/**
 * Boots a full local stack for end-to-end tests: MongoDB + mock Gemini + the real backend.
 *   tsx test/e2e/stack.ts            (stays running; Ctrl-C / SIGTERM tears everything down)
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockGemini } from './mock-gemini';
import { startMockSmtp } from './mock-smtp';

const MONGO_PORT = Number(process.env.E2E_MONGO_PORT ?? 27099);
const MOCK_PORT = Number(process.env.E2E_MOCK_PORT ?? 4010);
const SMTP_PORT = Number(process.env.E2E_SMTP_PORT ?? 2525);
const API_PORT = Number(process.env.E2E_API_PORT ?? 3001);
// E2E_REAL_GEMINI=1: no mock; use the GOOGLE_GENAI_API_KEY from .env with a throwaway local MongoDB (handy for trying the UI).
const REAL = process.env.E2E_REAL_GEMINI === '1';

const procs: ChildProcess[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(url: string, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch { /* not up yet */ }
    await sleep(500);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function main() {
  const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'axora-e2e-mongo-'));
  procs.push(spawn('mongod', ['--port', String(MONGO_PORT), '--dbpath', dbPath, '--bind_ip', '127.0.0.1'], { stdio: 'ignore' }));
  if (!REAL) {
    await startMockGemini(MOCK_PORT);
    await startMockSmtp(SMTP_PORT);
  }

  const backend = spawn('node_modules/.bin/tsx', ['src/server.ts'], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(API_PORT),
      MONGO_URL: `mongodb://127.0.0.1:${MONGO_PORT}/axora-e2e`,
      ...(REAL
        ? {}
        : {
            GEO_NOMINATIM_URL: `http://127.0.0.1:${MOCK_PORT}`,
            GEO_OVERPASS_URLS: `http://127.0.0.1:${MOCK_PORT}/interpreter`,
            GEMINI_STREAM_IDLE_MS: '1500', // short, so the stalled-stream test is quick
            GEMINI_COOLDOWN_SCALE: '0.01', // model cool-downs last ~1s instead of ~1min, so tests don't affect each other
            RESET_RATE_LIMIT: '20',
            SMTP_HOST: '127.0.0.1',
            SMTP_PORT: String(SMTP_PORT),
            GOOGLE_GENAI_API_KEY: 'test-key',
            GEMINI_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
            JWT_PUBLIC_KEY: 'e2e-secret',
            GEMINI_FIRST_TOKEN_TIMEOUT_MS: '1000', // short, so the stall test is quick
            HISTORY_MAX_MESSAGES: '6', // small on purpose: lets the test prove we send the *latest* turns
          }),
    },
  });
  procs.push(backend);

  await waitFor(`http://127.0.0.1:${API_PORT}/health`);
  console.log(`STACK_READY api=${API_PORT} mock=${MOCK_PORT} mongo=${MONGO_PORT}`);
}

const shutdown = () => {
  for (const p of procs) p.kill('SIGTERM');
  setTimeout(() => process.exit(0), 500);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
main().catch((e) => {
  console.error(e);
  shutdown();
});
