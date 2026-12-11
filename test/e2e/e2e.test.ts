/**
 * End-to-end test against a running stack (see stack.ts):
 *   E2E_API_PORT=3101 tsx test/e2e/stack.ts &
 *   E2E_API_PORT=3101 tsx --test test/e2e/e2e.test.ts
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';

const API = `http://127.0.0.1:${process.env.E2E_API_PORT ?? 3001}`;
const MOCK = `http://127.0.0.1:${process.env.E2E_MOCK_PORT ?? 4010}`;
const MONGO = `mongodb://127.0.0.1:${process.env.E2E_MONGO_PORT ?? 27099}/axora-e2e`;
const ORIGIN = 'http://localhost:3000';

// The retrieval service reads env at import time, so set it before the dynamic import below.
Object.assign(process.env, {
  NODE_ENV: 'test', LOG_LEVEL: 'error', MONGO_URL: MONGO, GOOGLE_GENAI_API_KEY: 'test-key',
  GEMINI_BASE_URL: MOCK, JWT_PUBLIC_KEY: 'e2e-secret',
});

interface Frame { type: string; data: any; at: number }

async function stream(token: string, body: object, opts: { abortAfterTokens?: number } = {}) {
  const ac = new AbortController();
  const t0 = Date.now();
  const res = await fetch(`${API}/api/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, Origin: ORIGIN },
    body: JSON.stringify(body),
    signal: ac.signal,
  });
  const frames: Frame[] = [];
  if (!res.ok || !res.body) return { res, frames, t0, text: '' };
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let tokens = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const parts = buf.split('\n\n');
      buf = parts.pop() ?? '';
      for (const p of parts) {
        if (!p.startsWith('data:')) continue;
        const f = JSON.parse(p.slice(5));
        frames.push({ ...f, at: Date.now() - t0 });
        if (f.type === 'token' && ++tokens === opts.abortAfterTokens) ac.abort();
      }
    }
  } catch (e) {
    if (!ac.signal.aborted) throw e;
  }
  const text = frames.filter((f) => f.type === 'token').map((f) => f.data.text).join('');
  return { res, frames, t0, text };
}

const mockLog = async () => (await (await fetch(`${MOCK}/__requests`)).json()) as { requests: any[]; clientClosed: number };
const resetMock = () => fetch(`${MOCK}/__reset`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function json(path: string, token: string | undefined, init: RequestInit = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) },
  });
  return { status: res.status, body: (await res.json()) as any };
}

let token = '';
let userId = '';
let otherToken = '';
let otherUserId = '';
let conv = '';
const newConv = async (t = token) => (await json('/api/conversations', t, { method: 'POST', body: JSON.stringify({ agentKey: 'general' }) })).body;
const convId = (b: any) => (b.conversation ?? b)._id ?? (b.conversation ?? b).id;

before(async () => {
  const email = `e2e-${Date.now()}@example.com`;
  const reg = await json('/api/auth/register', undefined, { method: 'POST', body: JSON.stringify({ email, password: 'Passw0rd!x', name: 'E2E' }) });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  token = reg.body.token;
  userId = reg.body.user.id;
  const reg2 = await json('/api/auth/register', undefined, { method: 'POST', body: JSON.stringify({ email: `o-${email}`, password: 'Passw0rd!x', name: 'Other' }) });
  otherToken = reg2.body.token;
  otherUserId = reg2.body.user.id;
  conv = convId(await newConv());
  assert.ok(conv);
});

after(async () => {
  const mongoose = (await import('mongoose')).default;
  await mongoose.disconnect();
});

test('auth: unauthenticated stream request is rejected with JSON 401 (not a half-open stream)', async () => {
  const res = await fetch(`${API}/api/chat/stream`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 401);
});

test('validation errors are real HTTP 400s, and other users cannot use my conversation', async () => {
  const bad = await stream(token, { conversationId: conv });
  assert.equal(bad.res.status, 400);
  const foreign = await stream(otherToken, { conversationId: conv, text: 'hi' });
  assert.equal(foreign.res.status, 404);
});

test('CORS: credentialed origin is echoed (never "*") on preflight and on the stream', async () => {
  const pre = await fetch(`${API}/api/chat/stream`, {
    method: 'OPTIONS',
    headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' },
  });
  assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(pre.headers.get('access-control-allow-credentials'), 'true');
  const s = await stream(token, { conversationId: conv, text: 'hii' });
  assert.equal(s.res.headers.get('access-control-allow-origin'), ORIGIN);
  assert.match(s.res.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.equal(s.res.headers.get('x-accel-buffering'), 'no');
});

test('greeting: streams incrementally, short, one model call, no tools, system prompt sent properly', async () => {
  await resetMock();
  const c = convId(await newConv());
  const r = await stream(token, { conversationId: c, text: 'hii' });
  const types = r.frames.map((f) => f.type);
  assert.equal(types[0], 'start');
  assert.equal(types.at(-1), 'final');
  const tokenFrames = r.frames.filter((f) => f.type === 'token');
  assert.ok(tokenFrames.length >= 3, 'multiple token frames, not one blob');
  assert.equal(r.text, "Hey! What's on your mind?");
  // Real streaming: first token must arrive well before the last (mock waits 120ms between pieces).
  const spread = tokenFrames.at(-1)!.at - tokenFrames[0]!.at;
  assert.ok(spread >= 150, `tokens should be spread over time, spread=${spread}ms`);
  assert.ok(tokenFrames[0]!.at < r.frames.at(-1)!.at - 150, 'first token precedes final');

  const { requests } = await mockLog();
  assert.equal(requests.length, 1, 'a greeting must cost exactly one model call (no retrieval/embedding pre-step)');
  const q = requests[0];
  assert.equal(q.model, 'gemini-4-hydrogen');
  assert.match(q.systemInstruction, /You are AXORA/);
  assert.ok(q.systemInstruction.length < 7000);
  assert.deepEqual(q.texts, ['hii'], 'system prompt must not be pasted into the user turn');
  assert.deepEqual(q.toolNames.sort(), ['calculate', 'find_nearby_places', 'get_datetime', 'read_webpage', 'search_documents', 'web_search']);
  assert.equal(q.generationConfig.maxOutputTokens, 8192);
  assert.equal(q.generationConfig.thinkingConfig.thinkingLevel, 'LOW');
});

test('agent loop: model calls a tool, backend runs it, model answers; thought signature round-trips', async () => {
  await resetMock();
  const c = convId(await newConv());
  const r = await stream(token, { conversationId: c, text: 'what is 15% of 2400?' });
  const types = r.frames.map((f) => f.type);
  assert.ok(types.indexOf('tool_start') < types.indexOf('tool_end'));
  const ts = r.frames.find((f) => f.type === 'tool_start')!;
  assert.equal(ts.data.name, 'calculate');
  assert.equal(r.frames.find((f) => f.type === 'tool_end')!.data.ok, true);
  assert.match(r.text, /Let me calculate that\.\n\n15% of 2400 is \*\*360\*\*\./);

  const { requests } = await mockLog();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].hasFunctionResponse, true);
  assert.deepEqual(requests[1].functionResponses[0].response, { expression: '0.15 * 2400', result: '360' });
  assert.deepEqual(requests[1].signatures, ['SIG-123'], 'Gemini 3 thought signature must be echoed back unchanged');
  assert.deepEqual(requests[1].roles, ['user', 'model', 'user']);
});

test('persistence: reply is saved once and returned by the messages API', async () => {
  const c = convId(await newConv());
  const r = await stream(token, { conversationId: c, text: 'hii' });
  const finalId = r.frames.at(-1)!.data.messageId;
  const msgs = (await json(`/api/conversations/${c}/messages`, token)).body.messages;
  assert.deepEqual(msgs.map((m: any) => m.role), ['user', 'assistant']);
  assert.equal(msgs[1]._id, finalId);
  assert.equal(msgs[1].text, "Hey! What's on your mind?");
  assert.equal(msgs[1].metadata.model, 'gemini-4-hydrogen');
  assert.equal(msgs[1].metadata.modelId, 'hydrogen');
  assert.equal(msgs[1].metadata.modelLabel, 'Axora Hydrogen');
});

test('history: sends the LATEST turns (not the oldest), current message exactly once, roles alternate', async () => {
  const c = convId(await newConv());
  for (let i = 1; i <= 6; i++) await stream(token, { conversationId: c, text: `question number ${i}` });
  await resetMock();
  await stream(token, { conversationId: c, text: 'final question' });
  const q = (await mockLog()).requests[0];
  // HISTORY_MAX_MESSAGES=6 for this stack: 6 most recent prior messages + the new one.
  assert.equal(q.texts.length, 7);
  assert.equal(q.texts.at(-1), 'final question');
  assert.equal(q.texts.filter((t: string) => t === 'final question').length, 1, 'no duplicate current message');
  assert.equal(q.texts[0], 'question number 4', 'oldest kept turn should be #4, i.e. we dropped the OLD ones');
  assert.deepEqual(q.roles, ['user', 'model', 'user', 'model', 'user', 'model', 'user']);
});

test('stall guard: a model that accepts the request but never answers is abandoned quickly, then skipped', async () => {
  await resetMock();
  const c = convId(await newConv());
  const t0 = Date.now();
  const r = await stream(token, { conversationId: c, text: 'STALL please' });
  const elapsed = Date.now() - t0;
  assert.equal(r.frames.at(-1)!.type, 'final');
  assert.match(r.text, /You said: STALL please/);
  assert.ok(elapsed < 4000, `should fall back after ~1s, not wait for the 8s hang (took ${elapsed}ms)`);
  assert.deepEqual((await mockLog()).requests.map((x) => x.model), ['gemini-4-hydrogen', 'gemini-3.5-flash-lite']);

  await resetMock();
  await stream(token, { conversationId: c, text: 'next message' });
  assert.deepEqual((await mockLog()).requests.map((x) => x.model), ['gemini-3.5-flash-lite'], 'stalled model is cooling down');
});

test('free-tier resilience: 429 falls through the chain to the next model', async () => {
  await resetMock();
  const c = convId(await newConv());
  const r = await stream(token, { conversationId: c, text: 'QUOTA please' });
  assert.equal(r.frames.at(-1)!.type, 'final', JSON.stringify(r.frames.at(-1)));
  assert.match(r.text, /You said: QUOTA please/);
  assert.deepEqual((await mockLog()).requests.map((x) => x.model), ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
});

test('Stop: aborting mid-stream cancels the model call and keeps the partial answer', async () => {
  await resetMock();
  const c = convId(await newConv());
  const r = await stream(token, { conversationId: c, text: 'SLOW please' }, { abortAfterTokens: 3 });
  assert.ok(r.text.startsWith('word0 word1'));
  await sleep(1500);
  const m = await mockLog();
  assert.equal(m.clientClosed, 1, 'backend must hang up on the model when the user stops');
  const msgs = (await json(`/api/conversations/${c}/messages`, token)).body.messages;
  const a = msgs.find((x: any) => x.role === 'assistant');
  assert.ok(a, 'partial answer saved');
  assert.equal(a.metadata.stopped, true);
  assert.ok(a.text.startsWith('word0 word1') && !a.text.includes('word59'));
});

test('RAG: indexed upload is found by search_documents, cited, and invisible to other users', async () => {
  const mongoose = (await import('mongoose')).default;
  await mongoose.connect(MONGO);
  const { retrievalService } = await import('../../src/services/retrieval');
  const { KnowledgeChunk } = await import('../../src/db/models');

  const out = await retrievalService.indexDocument({
    ownerId: userId, docId: 'doc-policy', title: 'policy.pdf', url: 'https://files.example/policy.pdf',
    chunks: [
      'Shipping: orders ship within two business days from our warehouse in Pune.',
      'Refund policy: customers may request a full refund within 30 days of purchase, no questions asked.',
      'Support hours are 9am to 5pm IST, Monday to Friday.',
    ],
  });
  assert.deepEqual(out, { stored: 3, embedded: 3 });
  const stored = await KnowledgeChunk.findOne({ docId: 'doc-policy', chunkIndex: 1 }).lean();
  assert.equal(stored!.embedding.length, 768);
  assert.ok(Math.abs(Math.hypot(...(stored!.embedding as number[])) - 1) < 1e-6, 'stored vectors are normalised');

  await resetMock();
  const c = convId(await newConv());
  const r = await stream(token, { conversationId: c, text: 'According to my document, what is the refund window?' });
  assert.equal(r.frames.find((f) => f.type === 'tool_start')!.data.name, 'search_documents');
  assert.match(r.text, /From policy\.pdf: Refund policy: customers may request a full refund within 30 days/);
  const src = r.frames.find((f) => f.type === 'sources');
  assert.deepEqual(src!.data.sources.map((s: any) => s.title), ['policy.pdf']);
  const msgs = (await json(`/api/conversations/${c}/messages`, token)).body.messages;
  assert.equal(msgs.find((m: any) => m.role === 'assistant').citations[0].label, 'policy.pdf');

  const leak = await retrievalService.searchUserDocuments(otherUserId, 'refund policy days');
  assert.deepEqual(leak, [], "another user's search must not see this user's documents");
});

test('non-streaming /api/chat still works and returns the full reply', async () => {
  const c = convId(await newConv());
  const r = await json('/api/chat', token, { method: 'POST', body: JSON.stringify({ conversationId: c, text: 'hii' }) });
  assert.equal(r.status, 200);
  assert.equal(r.body.message, "Hey! What's on your mind?");
  assert.ok(r.body.messageId);
});

test('Search the web toggle: forces web_search on the first step only, and tells the model so', async () => {
  await resetMock();
  const c = convId(await newConv());
  const r = await stream(token, { conversationId: c, text: 'what is new in node?', webSearch: true });
  assert.equal(r.frames.find((f) => f.type === 'tool_start')!.data.name, 'web_search');
  assert.equal(r.frames.at(-1)!.type, 'final');
  assert.match(r.text, /^Searched the web: /);
  const { requests } = await mockLog();
  assert.equal(requests[0].toolMode, 'ANY');
  assert.deepEqual(requests[0].allowedFunctionNames, ['web_search']);
  assert.match(requests[0].systemInstruction, /Search the web is ON/);
  assert.notEqual(requests[1].toolMode, 'ANY', 'only the first step is forced; later steps are free to answer');

  // toggle off: nothing is forced and the prompt doesn't mention it
  await resetMock();
  await stream(token, { conversationId: c, text: 'hii' });
  const off = (await mockLog()).requests[0];
  assert.notEqual(off.toolMode, 'ANY');
  assert.doesNotMatch(off.systemInstruction, /Search the web is ON/);
});

// ---------------------------------------------------------------------------
// Forgot / reset password (real SMTP delivery into the mock sink)
// ---------------------------------------------------------------------------
const mailFor = async (to: string, minCount = 1) => {
  for (let i = 0; i < 30; i++) {
    const { mail } = (await (await fetch(`${MOCK}/__mail`)).json()) as { mail: Array<{ to: string[]; data: string }> };
    const mine = mail.filter((m) => m.to.includes(to));
    if (mine.length >= minCount) return mine;
    await sleep(100);
  }
  return [];
};
// Undo quoted-printable (soft line breaks and =XX escapes), as a mail client would.
const qpDecode = (data: string) =>
  data.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
const tokenFromMail = (data: string) => {
  const m = /reset_token=([A-Za-z0-9_\-%]+)/.exec(qpDecode(data));
  assert.ok(m, 'mail should contain a reset link');
  return decodeURIComponent(m![1]!);
};
const forgot = (email: string, origin = ORIGIN) =>
  fetch(`${API}/api/auth/forgot-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ email }),
  });

test('forgot password: same answer for known and unknown emails; only the real account is emailed', async () => {
  await fetch(`${MOCK}/__mail_reset`);
  const email = `fp-${Date.now()}@example.com`;
  await json('/api/auth/register', undefined, { method: 'POST', body: JSON.stringify({ email, password: 'OldPassw0rd', name: 'Forgetful' }) });

  const known = await forgot(email);
  const unknown = await forgot(`nobody-${Date.now()}@example.com`);
  assert.equal(known.status, 200);
  assert.equal(unknown.status, 200);
  assert.deepEqual(await known.json(), await unknown.json(), 'responses must be identical (no account enumeration)');

  const mails = await mailFor(email);
  assert.equal(mails.length, 1);
  await sleep(300);
  const all = ((await (await fetch(`${MOCK}/__mail`)).json()) as any).mail;
  assert.equal(all.filter((m: any) => m.to.some((t: string) => t.startsWith('nobody-'))).length, 0, 'no mail for unknown address');
  assert.match(mails[0]!.data, /Subject: Reset your Axora password/);
  assert.match(qpDecode(mails[0]!.data), /https?:\/\/[^\s"]+\/\?reset_token=/);

  const again = await forgot(email);
  assert.equal(again.status, 200);
  await sleep(400);
  assert.equal((await mailFor(email)).length, 1, 'cooldown: a second request within a minute sends no second email');
});

test('forgot password: link never points at an origin that is not an allowed frontend', async () => {
  await fetch(`${MOCK}/__mail_reset`);
  const email = `evil-${Date.now()}@example.com`;
  await json('/api/auth/register', undefined, { method: 'POST', body: JSON.stringify({ email, password: 'OldPassw0rd', name: 'Victim' }) });
  await forgot(email, 'https://evil.example');
  const [mail] = await mailFor(email);
  const body = qpDecode(mail!.data);
  assert.doesNotMatch(body, /evil\.example/, 'attacker-supplied Origin must never reach the email');
  const base = /(https?:\/\/[^\s"]+?)\/\?reset_token=/.exec(body)![1];
  assert.ok([ORIGIN, 'https://axora-bot.vercel.app'].includes(base!), `fell back to a configured frontend, got ${base}`);
});

test('reset password: token works once, old password dies, old sessions are revoked, bad inputs rejected', async () => {
  await fetch(`${MOCK}/__mail_reset`);
  const email = `rp-${Date.now()}@example.com`;
  const reg = await json('/api/auth/register', undefined, { method: 'POST', body: JSON.stringify({ email, password: 'OldPassw0rd', name: 'Reset Me' }) });
  const oldRefresh = reg.body.refreshToken;
  await sleep(1100); // so "issued before the reset" is unambiguous at 1s JWT resolution

  await forgot(email);
  const token = tokenFromMail((await mailFor(email))[0]!.data);
  const reset = (body: object) => json('/api/auth/reset-password', undefined, { method: 'POST', body: JSON.stringify(body) });

  assert.equal((await reset({ token: 'x'.repeat(43), password: 'NewPassw0rd' })).status, 400, 'unknown token');
  assert.equal((await reset({ token, password: '123' })).status, 400, 'too-short password does not burn the token');

  const ok = await reset({ token, password: 'NewPassw0rd' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));

  const replay = await reset({ token, password: 'Hacker1234' });
  assert.equal(replay.status, 400, 'token is single-use');
  assert.match(replay.body.message, /invalid or has expired/i);

  const oldLogin = await json('/api/auth/login', undefined, { method: 'POST', body: JSON.stringify({ email, password: 'OldPassw0rd' }) });
  assert.equal(oldLogin.status, 401);
  const newLogin = await json('/api/auth/login', undefined, { method: 'POST', body: JSON.stringify({ email, password: 'NewPassw0rd' }) });
  assert.equal(newLogin.status, 200);

  const revoked = await json('/api/auth/refresh', undefined, { method: 'POST', body: JSON.stringify({ refreshToken: oldRefresh }) });
  assert.equal(revoked.status, 401, 'refresh token from before the reset must stop working');
  const fresh = await json('/api/auth/refresh', undefined, { method: 'POST', body: JSON.stringify({ refreshToken: newLogin.body.refreshToken }) });
  assert.equal(fresh.status, 200, 'a session started after the reset keeps working');
});

test('reset password: an expired token is refused, and only a hash is stored', async () => {
  await fetch(`${MOCK}/__mail_reset`);
  const email = `ex-${Date.now()}@example.com`;
  await json('/api/auth/register', undefined, { method: 'POST', body: JSON.stringify({ email, password: 'OldPassw0rd', name: 'Slow' }) });
  await forgot(email);
  const token = tokenFromMail((await mailFor(email))[0]!.data);

  const mongoose = (await import('mongoose')).default;
  if (mongoose.connection.readyState !== 1) await mongoose.connect(MONGO);
  const { User } = await import('../../src/db/models');
  const raw = await User.findOne({ email }).select('+passwordResetTokenHash +passwordResetExpires').lean();
  assert.ok(raw!.passwordResetTokenHash);
  assert.notEqual(raw!.passwordResetTokenHash, token, 'the plain token must not be stored');
  assert.equal(raw!.passwordResetTokenHash!.length, 64);

  const attempt = () => json('/api/auth/reset-password', undefined, { method: 'POST', body: JSON.stringify({ token, password: 'NewPassw0rd' }) });
  await User.updateOne({ email }, { $set: { passwordResetExpires: new Date(Date.now() - 1000) } });
  assert.equal((await attempt()).status, 400, 'expired token is refused');
  await User.updateOne({ email }, { $set: { passwordResetExpires: new Date(Date.now() + 60_000) } });
  assert.equal((await attempt()).status, 200, 'the very same token works while unexpired, so expiry was the only blocker');
});

test('forgot password: validation and rate limiting', async () => {
  const bad = await forgot('not-an-email');
  assert.equal(bad.status, 400);
  // [::1] is a different client address than 127.0.0.1, so this has its own rate-limit bucket.
  const statuses: number[] = [];
  for (let i = 0; i < 25; i++) {
    const r = await fetch(API.replace('127.0.0.1', '[::1]') + '/api/auth/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `spam${i}@example.com` }),
    });
    statuses.push(r.status);
  }
  assert.equal(statuses[0], 200);
  assert.equal(statuses.at(-1), 429, 'per-IP limiter kicks in after RESET_RATE_LIMIT requests');
  assert.equal(statuses.filter((s) => s === 200).length, 20);
});

// ---------------------------------------------------------------------------
// Text to speech
// ---------------------------------------------------------------------------
const tts = (body: object, tok: string | undefined = token) =>
  fetch(`${API}/api/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
    body: JSON.stringify(body),
  });
const ttsLog = async () => ((await (await fetch(`${MOCK}/__tts`)).json()) as any).tts as Array<{ model: string; text: string; voice?: string }>;

test('TTS: returns playable WAV, cleans markdown first, caches repeats, requires auth', async () => {
  await resetMock();
  const r = await tts({ text: '## Hello\n\nThis is **bold** and [a link](https://x.com).' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'audio/wav');
  const wav = Buffer.from(await r.arrayBuffer());
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF');
  assert.equal(wav.length, 44 + 4800);
  const sent = (await ttsLog())[0]!;
  assert.equal(sent.model, 'gemini-3.8-flash-tts');
  assert.equal(sent.voice, 'Kore');
  assert.doesNotMatch(sent.text, /[*#\[\]()]|https?:/);
  assert.equal(sent.text, 'Hello. This is bold and a link.', 'the model is given exactly the words to read: no style instruction that could be spoken aloud');

  const again = await tts({ text: '## Hello\n\nThis is **bold** and [a link](https://x.com).' });
  assert.equal(again.headers.get('x-tts-cached'), 'true');
  assert.equal((await ttsLog()).length, 1, 'second identical request is served from cache, no Gemini call');

  assert.equal((await tts({ text: 'hi' }, '')).status, 401);
  assert.equal((await tts({})).status, 400);
  assert.equal((await tts({ text: '** ** ##' })).status, 503, 'nothing speakable once markdown is stripped');
});

test('TTS: falls back to the next model, passes a ready-made WAV through, honours a valid voice only', async () => {
  await resetMock();
  const r = await tts({ text: 'FAILTTS please read this', voice: 'Puck' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-tts-model'), 'gemini-3.8-flash-lite-tts');
  const wav = Buffer.from(await r.arrayBuffer());
  assert.equal(wav.length, 44 + 4800, 'WAV from the model is passed through, not double-wrapped');
  const log = await ttsLog();
  assert.deepEqual(log.map((x) => x.model), ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts']);
  assert.equal(log[0]!.voice, 'Puck');

  await resetMock();
  await tts({ text: 'a different sentence entirely', voice: 'NotARealVoice; drop table' });
  assert.equal((await ttsLog())[0]!.voice, 'Kore', 'unknown voice names fall back to the default');
});

test('companions: the system prompt sent to the model names the companion and its scope', async () => {
  await resetMock();
  const mongoose = (await import('mongoose')).default;
  const c = convId(await newConv());
  await stream(token, { conversationId: c, agentKey: 'education', text: 'which companion are you?' });
  const q = (await mockLog()).requests[0];
  assert.match(q.systemInstruction, /Active companion: Education Companion/);
  assert.match(q.systemInstruction, /Stay in scope/);
  assert.equal(q.generationConfig.temperature, 0.4, 'education uses its own sampling temperature');
  void mongoose;
});

// ---------------------------------------------------------------------------
// Location ("near me") and message tags
// ---------------------------------------------------------------------------
const LOC = { lat: 18.5362, lon: 73.8939, accuracy: 35 };

test('location: invalid coordinates are rejected', async () => {
  const c = convId(await newConv());
  assert.equal((await stream(token, { conversationId: c, text: 'near me', location: { lat: 999, lon: 0 } })).res.status, 400);
  assert.equal((await stream(token, { conversationId: c, text: 'near me', location: { lat: 'x', lon: 0 } })).res.status, 400);
});

test('location: shared position becomes a place name, drives find_nearby_places, and coordinates are never stored', async () => {
  await resetMock();
  const c = convId(await newConv());
  const r = await stream(token, { conversationId: c, text: 'best food place near me', location: LOC });
  assert.equal(r.frames.find((f) => f.type === 'tool_start')!.data.name, 'find_nearby_places');
  assert.match(r.text, /Nearby in Koregaon Park, Pune, Maharashtra, India: Test Cafe \(\d+ m\)/);

  const q = (await mockLog()).requests[0];
  assert.match(q.systemInstruction, /Koregaon Park, Pune, Maharashtra, India/);
  assert.doesNotMatch(q.systemInstruction, /18\.53|73\.89/, 'raw coordinates never reach the model prompt');
  const fr = (await mockLog()).requests[1].functionResponses[0].response;
  assert.deepEqual(fr.places.map((p: any) => p.name), ['Test Cafe', 'Far Bistro'], 'sorted nearest first');
  assert.ok(fr.places[0].distance_m < fr.places[1].distance_m);

  const stored = JSON.stringify((await json(`/api/conversations/${c}/messages`, token)).body.messages);
  assert.doesNotMatch(stored, /18\.53|73\.89/, 'coordinates are not persisted');
  const userMsg = (await json(`/api/conversations/${c}/messages`, token)).body.messages.find((m: any) => m.role === 'user');
  assert.deepEqual(userMsg.metadata, { companion: 'general', webSearch: false, location: true });
});

test('location: when every Overpass mirror fails, Nominatim search is the fallback', async () => {
  await resetMock();
  const c = convId(await newConv());
  const r = await stream(token, { conversationId: c, text: 'a pharmacy near me please', location: LOC });
  assert.match(r.text, /Nearby in Koregaon Park.*Test Pharmacy/);
});

test('location: without sharing it, the model is told it does not know where the user is', async () => {
  await resetMock();
  const c = convId(await newConv());
  await stream(token, { conversationId: c, text: 'best food place near me' });
  const q = (await mockLog()).requests[0];
  assert.match(q.systemInstruction, /do not know where the user is/);
  assert.equal((await mockLog()).requests.length, 1, 'no nearby-search tool call without a location');
});

test('message tags: companion, web search and location are saved with the prompt', async () => {
  const c = convId(await newConv());
  await stream(token, { conversationId: c, agentKey: 'coding', text: 'hello', webSearch: true });
  const msgs = (await json(`/api/conversations/${c}/messages`, token)).body.messages;
  assert.deepEqual(msgs.find((m: any) => m.role === 'user').metadata, { companion: 'coding', webSearch: true, location: false });
});

// ---------------------------------------------------------------------------
// Settings: model switching and bring-your-own API key
// ---------------------------------------------------------------------------
const GOOD_PAID = 'good-paid-key-aaaaaaaaaaaaaaaaaaaaaaaa';
const GOOD_QUOTA = 'good-quota-key-bbbbbbbbbbbbbbbbbbbbbbb';
const settings = (tok: string | undefined, method = 'GET', path = '', body?: object) =>
  json(`/api/settings${path}`, tok, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
const registerFresh = async (label: string) => {
  const r = await json('/api/auth/register', undefined, { method: 'POST', body: JSON.stringify({ email: `${label}-${Date.now()}@example.com`, password: 'Passw0rd!x', name: label }) });
  return { token: r.body.token as string, id: r.body.user.id as string };
};

test('settings: requires auth; defaults to Hydrogen on the shared key; the catalog never reveals provider names', async () => {
  assert.equal((await settings(undefined)).status, 401);
  const { token: t } = await registerFresh('s1');
  const r = await settings(t);
  assert.equal(r.status, 200);
  assert.equal(r.body.model, 'hydrogen');
  assert.equal(r.body.usingOwnKey, false);
  assert.equal(r.body.keyHint, null);
  assert.equal(r.body.models.length, 6);
  assert.doesNotMatch(JSON.stringify(r.body), /gemini|google/i);
  assert.deepEqual(r.body.models.map((m: any) => m.label), ['Axora Hydrogen', 'Axora Neon', 'Axora Carbon', 'Axora Helium', 'Axora Lithium', 'Axora Sodium']);
});

test('settings: switching model changes which model answers; invalid choices (incl. provider ids) are rejected', async () => {
  const { token: t } = await registerFresh('s2');
  assert.equal((await settings(t, 'PUT', '/model', { model: 'gemini-4-carbon' })).status, 400, 'provider ids are not accepted');
  assert.equal((await settings(t, 'PUT', '/model', { model: 'nope' })).status, 400);
  assert.equal((await settings(t, 'PUT', '/model', {})).status, 400);
  const ok = await settings(t, 'PUT', '/model', { model: 'helium' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.model, 'helium');
  assert.equal((await settings(t)).body.model, 'helium', 'persisted');

  await resetMock();
  const c = convId(await newConv(t));
  const r = await stream(t, { conversationId: c, text: 'hii' });
  assert.equal((await mockLog()).requests[0].model, 'gemini-3.5-flash-lite');
  const fin = r.frames.at(-1)!;
  assert.equal(fin.type, 'final');
  assert.deepEqual(fin.data.model, { id: 'helium', label: 'Axora Helium' });
  assert.equal(fin.data.fellBack, false);
});

test('settings: a paid-only model on the shared key falls back automatically and says so', async () => {
  const { token: t } = await registerFresh('s3');
  await settings(t, 'PUT', '/model', { model: 'carbon' });
  await resetMock();
  const c = convId(await newConv(t));
  const r = await stream(t, { conversationId: c, text: 'hello there' });
  const models = (await mockLog()).requests.map((x) => x.model);
  assert.deepEqual(models.slice(0, 3), ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen'], 'tries the chain in order');
  const fin = r.frames.at(-1)!;
  assert.equal(fin.type, 'final');
  assert.equal(fin.data.fellBack, true);
  assert.equal(fin.data.requestedModel.id, 'carbon');
  assert.equal(fin.data.model.id, 'hydrogen');
  assert.doesNotMatch(JSON.stringify(fin.data), /gemini/i);

  // paid-only models (free limit 0) are remembered, so the next message doesn't waste calls on them
  await resetMock();
  await stream(t, { conversationId: c, text: 'again' });
  assert.deepEqual((await mockLog()).requests.map((x) => x.model), ['gemini-4-hydrogen']);
});

test('API key: rejects bad keys, stores a good one encrypted, never returns it, and uses it for chat (even paid-only models)', async () => {
  const { token: t } = await registerFresh('s4');
  assert.equal((await settings(t, 'PUT', '/api-key', { apiKey: 'short' })).status, 400, 'format check');
  assert.equal((await settings(t, 'PUT', '/api-key', { apiKey: 'has spaces and symbols !!!!!!!!!' })).status, 400);
  const bad = await settings(t, 'PUT', '/api-key', { apiKey: 'bad-key-cccccccccccccccccccccccccc' });
  assert.equal(bad.status, 400, 'the provider rejects it');
  assert.match(bad.body.message, /rejected/i);
  assert.equal((await settings(t)).body.usingOwnKey, false, 'a rejected key is not saved');

  const ok = await settings(t, 'PUT', '/api-key', { apiKey: GOOD_PAID });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.usingOwnKey, true);
  assert.equal(ok.body.keyHint, 'good…aaaa');
  assert.ok(!JSON.stringify(ok.body).includes(GOOD_PAID), 'the key is never sent back');
  assert.ok(!JSON.stringify((await settings(t)).body).includes(GOOD_PAID));

  // encrypted at rest
  const mongoose = (await import('mongoose')).default;
  if (mongoose.connection.readyState !== 1) await mongoose.connect(MONGO);
  const { User } = await import('../../src/db/models');
  const { decryptSecret } = await import('../../src/services/secrets');
  const raw = await User.findOne({ email: { $regex: '^s4-' } }).select('+aiKeyEnc').lean();
  assert.ok(raw!.aiKeyEnc && !raw!.aiKeyEnc.includes(GOOD_PAID) && !raw!.aiKeyEnc.includes('good-paid'), 'stored encrypted');
  assert.equal(decryptSecret(raw!.aiKeyEnc!), GOOD_PAID, 'and decryptable by the server');

  // chat goes out on THEIR key, and the paid-only model works for them
  await settings(t, 'PUT', '/model', { model: 'carbon' });
  await resetMock();
  const c = convId(await newConv(t));
  const r = await stream(t, { conversationId: c, text: 'hello' });
  const reqs = (await mockLog()).requests;
  assert.deepEqual(reqs.map((x) => [x.model, x.apiKey]), [['gemini-4-carbon', GOOD_PAID]]);
  assert.equal(r.frames.at(-1)!.data.fellBack, false);
  assert.equal(r.frames.at(-1)!.data.model.id, 'carbon');

  // voice uses their key too
  await resetMock();
  const v = await tts({ text: 'read this with my own key please' }, t);
  assert.equal(v.status, 200);
  assert.equal((await ttsLog())[0]!.apiKey, GOOD_PAID);

  // removing the key goes back to the shared one
  const gone = await settings(t, 'DELETE', '/api-key');
  assert.equal(gone.body.usingOwnKey, false);
  assert.equal(gone.body.keyHint, null);
  await resetMock();
  await stream(t, { conversationId: c, text: 'back to shared' });
  assert.ok((await mockLog()).requests.every((x) => x.apiKey === 'test-key'), 'shared key again');
});

test('quota errors carry a code and a helpful message (shared vs own key), with no provider name', async () => {
  const { token: shared } = await registerFresh('s5');
  const c1 = convId(await newConv(shared));
  const a = await stream(shared, { conversationId: c1, text: 'EXHAUST please' });
  const err = a.frames.at(-1)!;
  assert.equal(err.type, 'error');
  assert.equal(err.data.code, 'quota');
  assert.match(err.data.message, /Settings/);
  assert.match(err.data.message, /shared/i);
  assert.doesNotMatch(err.data.message, /gemini|google/i);

  const { token: own } = await registerFresh('s6');
  await settings(own, 'PUT', '/api-key', { apiKey: GOOD_QUOTA });
  const c2 = convId(await newConv(own));
  const b = await stream(own, { conversationId: c2, text: 'anything' });
  const err2 = b.frames.at(-1)!;
  assert.equal(err2.type, 'error');
  assert.equal(err2.data.code, 'quota');
  assert.match(err2.data.message, /Your API key/);
});

test('API key saving is rate limited', async () => {
  const { token: t } = await registerFresh('s7');
  const codes: number[] = [];
  for (let i = 0; i < 10; i++) codes.push((await settings(t, 'PUT', '/api-key', { apiKey: `bad-key-${i}-ddddddddddddddddddddd` })).status);
  assert.equal(codes[0], 400);
  assert.equal(codes.at(-1), 429);
});

// ---------------------------------------------------------------------------
// Provider streams that never close
// ---------------------------------------------------------------------------
test('a reply is finished as soon as the provider says it is done, even if it never closes the connection', async () => {
  const c = convId(await newConv());
  const t0 = Date.now();
  const r = await stream(token, { conversationId: c, text: 'HANGEND please' });
  assert.equal(r.frames.at(-1)!.type, 'final', JSON.stringify(r.frames.at(-1)));
  assert.ok(Date.now() - t0 < 6000, `final must arrive right after the last token, not after the provider times out (took ${Date.now() - t0}ms)`);
  assert.equal(r.text, 'First part of the answer. Second part.');
  const msgs = (await json(`/api/conversations/${c}/messages`, token)).body.messages;
  assert.equal(msgs.find((m: any) => m.role === 'assistant').text, 'First part of the answer. Second part.');
});

test('a reply that stalls mid-way is finished with what arrived instead of spinning forever', async () => {
  const c = convId(await newConv());
  const t0 = Date.now();
  const r = await stream(token, { conversationId: c, text: 'HANGMID please' });
  assert.equal(r.frames.at(-1)!.type, 'final', JSON.stringify(r.frames.at(-1)));
  assert.ok(Date.now() - t0 < 8000, `took ${Date.now() - t0}ms`);
  assert.match(r.text, /^First part of the answer\. Second part\./);
});
