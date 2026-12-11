import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../../src/agent/tools/calculator';
import { isPrivateIp, assertPublicUrl } from '../../src/agent/tools/safe-fetch';
import { htmlToText, decodeEntities } from '../../src/agent/tools/html-text';
import { parseDdg } from '../../src/agent/tools/web-search';
import { datetimeTool } from '../../src/agent/tools/datetime';
import { tokenize, keywordScore, dot } from '../../src/services/retrieval';
import { classifyError, isZeroLimit } from '../../src/services/llm.google';
import { encryptSecret, decryptSecret, keyHint } from '../../src/services/secrets';
import { MODELS, resolveChain, publicCatalog, infoForProvider, isModelId, getModel, DEFAULT_MODEL_ID } from '../../src/config/models';
import { buildSystemPrompt, COMPANIONS } from '../../src/agent/prompt';
import { cleanForSpeech, pcmToWav } from '../../src/services/tts';
import { haversineMeters, parseOverpass, buildOverpassQuery, CATEGORIES } from '../../src/services/geo';

test('calculator: arithmetic, precedence, power, functions', () => {
  assert.equal(evaluate('2+3*4'), 14);
  assert.equal(evaluate('(2+3)*4'), 20);
  assert.equal(evaluate('2^3^2'), 512); // right-associative
  assert.equal(evaluate('2**10'), 1024);
  assert.equal(evaluate('-2^2'), -4);
  assert.equal(evaluate('10 % 4'), 2);
  assert.equal(evaluate('sqrt(16) + abs(-3)'), 7);
  assert.equal(evaluate('max(1, 200, 30)'), 200);
  assert.ok(Math.abs(evaluate('1200 * (1 + 0.07)^10') - 2360.5817) < 1e-3);
  assert.ok(Math.abs(evaluate('pi * 2') - 6.283185307) < 1e-8);
});

test('calculator: rejects bad / dangerous input instead of evaluating it', () => {
  for (const bad of ['', '2+', '(1+2', 'foo(1)', 'process.exit(1)', 'require("fs")', '1/0', '1;2', 'constructor']) {
    assert.throws(() => evaluate(bad), undefined, `should reject ${JSON.stringify(bad)}`);
  }
});

test('isPrivateIp covers loopback, RFC1918, link-local/metadata, CGNAT, v6', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '224.0.0.1']) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '93.184.216.34', '2606:4700:4700::1111']) {
    assert.equal(isPrivateIp(ip), false, ip);
  }
});

test('assertPublicUrl blocks internal targets and odd schemes', async () => {
  for (const u of [
    'http://localhost:3001/health', 'http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/', 'http://10.0.0.5/admin', 'file:///etc/passwd', 'ftp://example.com/',
    'http://user:pass@example.com/', 'http://service.internal/', 'not a url',
  ]) {
    await assert.rejects(() => assertPublicUrl(u), undefined, u);
  }
});

test('htmlToText drops chrome, keeps structure, decodes entities', () => {
  const html = `<html><head><title>My &amp; Page</title><style>.x{}</style></head><body>
    <nav>Menu Home About</nav><script>alert(1)</script>
    <main><h1>Heading</h1><p>First para &mdash; hello.</p><ul><li>One</li><li>Two</li></ul>
    ${'<p>filler text to make main long enough. </p>'.repeat(20)}</main><footer>copyright</footer></body></html>`;
  const { title, text } = htmlToText(html);
  assert.equal(title, 'My & Page');
  assert.match(text, /## Heading/);
  assert.match(text, /First para — hello\./);
  assert.match(text, /- One\n- Two/);
  assert.doesNotMatch(text, /Menu Home|alert|copyright/);
  assert.equal(decodeEntities('&#65;&#x42;&lt;'), 'AB<');
});

test('htmlToText: ">" inside quoted attributes does not leak markup', () => {
  const { text } = htmlToText(`<body><p>Before <span data-mw='{"a":"<ref>x</ref>"}' title="a > b">visible</span> after</p></body>`);
  assert.equal(text, 'Before visible after');
});

test('parseDdg extracts title/url/snippet, unwraps redirects, skips ads', () => {
  const html = `
  <div class="result results_links results_links_deep web-result">
    <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fx%3D1&amp;rut=abc">Example <b>A</b></a>
    <a class="result__snippet" href="x">Snippet &amp; text A</a></div>
  <div class="result results_links result--ad">
    <a class="result__a" href="https://ads.example/">Ad</a><a class="result__snippet">buy</a></div>
  <div class="result results_links">
    <a class="result__a" href="https://example.org/b">Example B</a>
    <a class="result__snippet">Snippet B</a></div>`;
  const hits = parseDdg(html);
  assert.deepEqual(hits, [
    { title: 'Example A', url: 'https://example.com/a?x=1', snippet: 'Snippet & text A' },
    { title: 'Example B', url: 'https://example.org/b', snippet: 'Snippet B' },
  ]);
});

test('datetime tool: valid, invalid, default timezone', async () => {
  const ctx = { userId: 'u', conversationId: 'c' };
  const ist = (await datetimeTool.run({ timezone: 'Asia/Kolkata' }, ctx)).output;
  assert.equal(ist.timezone, 'Asia/Kolkata');
  const bad = (await datetimeTool.run({ timezone: 'Mars/Base' }, ctx)).output;
  assert.equal(bad.timezone, 'UTC');
  assert.ok(bad.note);
  assert.equal(((await datetimeTool.run({}, ctx)).output as any).timezone, 'UTC');
});

test('retrieval helpers: tokenize / keywordScore / dot', () => {
  assert.deepEqual(tokenize('What is the refund policy for the plan?').sort(), ['plan', 'policy', 'refund']);
  assert.equal(keywordScore(['refund', 'policy'], 'Our Refund Policy: 30 days'), 1);
  assert.equal(keywordScore(['refund', 'policy'], 'nothing relevant'), 0);
  assert.equal(keywordScore([], 'x'), 0);
  assert.equal(dot([1, 0, 0], [0.5, 0.5, 0]), 0.5);
});

test('classifyError routes failures to the right fallback behaviour', () => {
  assert.equal(classifyError({ status: 429, message: 'x' }), 'quota');
  assert.equal(classifyError({ message: 'RESOURCE_EXHAUSTED: quota' }), 'quota');
  assert.equal(classifyError({ status: 503 }), 'unavailable');
  assert.equal(classifyError({ status: 404, message: 'model not found' }), 'notfound');
  assert.equal(classifyError({ status: 400, message: 'thinking not supported' }), 'thinking');
  assert.equal(classifyError({ status: 401, message: 'API key not valid' }), 'fatal');
  assert.equal(classifyError(new Error('fetch failed')), 'unavailable');
});

test('system prompt: date injected, lens applied, stays small', () => {
  const p = buildSystemPrompt('coding', { now: new Date('2026-12-11T10:00:00Z') });
  assert.match(p, /2026-12-11/);
  assert.match(p, /software engineering/);
  assert.ok(buildSystemPrompt('general').length < 7000, 'prompt should stay compact');
  assert.doesNotMatch(buildSystemPrompt('general'), /SUPREME|polymath|Quick win/);
});

test('cleanForSpeech: markdown becomes something pleasant to hear', () => {
  const md = '## Title\n\nHere is **bold** and _italic_ with a [link](https://x.com/a) and `code`.\n\n- one\n- two\n\n```js\nconsole.log(1)\n```\n\nSee https://example.com/very/long/url now \u{1F600}';
  const out = cleanForSpeech(md);
  assert.doesNotMatch(out, /[*_#`|]|https?:|\u{1F600}/u);
  assert.match(out, /Title\. Here is bold and italic with a link and code\./);
  assert.match(out, /one\. two/);
  assert.match(out, /\(code omitted\)/);
  assert.match(out, /See link now/);
  assert.equal(cleanForSpeech('| a | b |\n|---|---|\n| 1 | 2 |').includes('---'), false);
});

test('pcmToWav builds a valid 24kHz mono 16-bit header', () => {
  const pcm = Buffer.alloc(4800);
  const wav = pcmToWav(pcm);
  assert.equal(wav.length, 44 + 4800);
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString(), 'WAVE');
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), 4800);
  assert.equal(wav.readUInt32LE(4), 36 + 4800);
});

test('companion prompt: names the active companion, scopes specialists, leaves general open', () => {
  const edu = buildSystemPrompt('education');
  assert.match(edu, /Active companion: Education Companion/);
  assert.match(edu, /Stay in scope/);
  assert.match(edu, /Medical Information Companion/, 'knows where to redirect');
  assert.match(edu, /which companion is active/i);
  const gen = buildSystemPrompt('general');
  assert.match(gen, /Active companion: AXORA Companion/);
  assert.doesNotMatch(gen, /Stay in scope/);
  for (const k of Object.keys(COMPANIONS)) assert.ok(buildSystemPrompt(k).includes(COMPANIONS[k]!.displayName));
});

test('geo: haversine distance, Overpass parsing (dedupe, sort, nameless dropped), query building', () => {
  // Pune station to Koregaon Park is a few km; one degree of latitude is ~111 km
  assert.ok(Math.abs(haversineMeters(0, 0, 1, 0) - 111_195) < 300);
  assert.equal(Math.round(haversineMeters(18.5, 73.8, 18.5, 73.8)), 0);

  const els = [
    { lat: 18.512, lon: 73.8, tags: { name: 'Far', amenity: 'cafe' } },
    { lat: 18.501, lon: 73.8, tags: { name: 'Near', amenity: 'restaurant', cuisine: 'north_indian;chinese', opening_hours: '09-23', 'addr:street': 'MG Road', 'addr:housenumber': '4' } },
    { lat: 18.501, lon: 73.8, tags: { name: 'Near', amenity: 'restaurant' } }, // duplicate
    { lat: 18.5, lon: 73.8, tags: { amenity: 'cafe' } }, // no name
    { center: { lat: 18.505, lon: 73.8 }, tags: { name: 'Way Centre', amenity: 'fast_food' } }, // a building/way
  ];
  const out = parseOverpass(els as any, 18.5, 73.8);
  assert.deepEqual(out.map((p) => p.name), ['Near', 'Way Centre', 'Far']);
  assert.equal(out[0]!.cuisine, 'north indian, chinese');
  assert.equal(out[0]!.address, '4 MG Road');
  assert.match(out[0]!.maps_url, /^https:\/\/www\.google\.com\/maps\/search\//);
  assert.ok(out[0]!.distance_m > 100 && out[0]!.distance_m < 130);

  const q = buildOverpassQuery('pharmacy', 18.5, 73.8, 1500);
  assert.match(q, /around:1500,18\.5,73\.8/);
  assert.match(q, /pharmacy/);
  assert.match(buildOverpassQuery('not-a-category', 1, 2, 500), /restaurant/, 'unknown category falls back to food');
  assert.ok(Object.keys(CATEGORIES).includes('food'));
});

test('prompt: location section only when shared, never contains coordinates', () => {
  const withLoc = buildSystemPrompt('general', { location: { place: 'Koregaon Park, Pune, India', accuracy: 35 } });
  assert.match(withLoc, /shared their location/);
  assert.match(withLoc, /Koregaon Park, Pune, India/);
  assert.match(withLoc, /about 35 m/);
  const without = buildSystemPrompt('general');
  assert.match(without, /do not know where the user is/);
  assert.doesNotMatch(without, /shared their location/);
});

test('secrets: AES-GCM roundtrip, unique ciphertexts, tamper detection, safe hint', () => {
  const key = 'AIzaSyD-fakeKeyForTesting1234567890abcd';
  const a = encryptSecret(key), b = encryptSecret(key);
  assert.notEqual(a, b, 'a fresh random IV each time');
  assert.ok(!a.includes(key) && !a.includes('AIza'), 'ciphertext does not contain the plaintext');
  assert.equal(decryptSecret(a), key);
  const [iv, tag, data] = a.split('.');
  assert.equal(decryptSecret([iv, tag, data!.slice(0, -2) + (data!.endsWith('AA') ? 'BB' : 'AA')].join('.')), undefined, 'modified ciphertext is rejected');
  assert.equal(decryptSecret('garbage'), undefined);
  assert.equal(decryptSecret(''), undefined);
  assert.equal(keyHint(key), 'AIza…abcd');
  assert.ok(!keyHint(key).includes('Testing'), 'the hint reveals nothing usable');
  assert.equal(keyHint('short'), '••••');
});

test('model catalog: Axora names only, never leaks provider ids, sane fallback chains', () => {
  const pub = JSON.stringify(publicCatalog());
  assert.doesNotMatch(pub, /gemini|google/i, 'the browser never sees provider names');
  assert.deepEqual(MODELS.map((m) => m.id), ['hydrogen', 'neon', 'carbon', 'helium', 'lithium', 'sodium']);
  assert.ok(MODELS.every((m) => m.label.startsWith('Axora ')));
  assert.deepEqual(MODELS.filter((m) => m.generation === 4).map((m) => m.id), ['hydrogen', 'neon', 'carbon']);
  for (const m of MODELS) {
    const chain = resolveChain(m.id);
    assert.equal(chain[0], m.provider, `${m.id} is tried first`);
    assert.equal(new Set(chain).size, chain.length, 'no duplicates');
    assert.ok(chain.length >= 3, 'always has fallbacks');
    assert.ok(chain.some((p) => getModel('helium')!.provider === p), 'every chain ends up at a fast free model');
  }
  // paid-only choices fall back to free ones; deprecated/aliased ids never appear
  const all = MODELS.flatMap((m) => resolveChain(m.id)).join(' ');
  for (const dead of ['gemini-4-argon', 'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-3.7-flash', 'gemini-3.5-flash', 'gemini-3-flash-preview', 'live'])
    assert.ok(!new RegExp(`${dead}(?![-.\\w])`).test(all.replace(/gemini-3\.5-flash-lite/g, '')), `${dead} must not be used`);
  assert.deepEqual(resolveChain('nonsense'), resolveChain(DEFAULT_MODEL_ID), 'unknown id => default');
  assert.deepEqual(resolveChain(undefined), resolveChain(DEFAULT_MODEL_ID));
  assert.equal(infoForProvider('gemini-4-neon').label, 'Axora Neon');
  assert.equal(infoForProvider('gemini-3.8-flash').id, 'sodium');
  assert.equal(infoForProvider('some-extra-fallback').id, 'helium');
  assert.equal(isModelId('carbon'), true);
  assert.equal(isModelId('gemini-4-carbon'), false, 'provider ids are not accepted from clients');
  assert.equal(isModelId(undefined), false);
});

test('isZeroLimit recognises paid-only (free limit 0) quota errors but not ordinary rate limits', () => {
  assert.equal(isZeroLimit(new Error('Quota exceeded ... limit: 0, model: gemini-4-neon')), true);
  assert.equal(isZeroLimit(new Error('Quota exceeded ... limit: 20, model: gemini-3.8-flash')), false);
  assert.equal(isZeroLimit(new Error('limit: 100')), false);
  assert.equal(isZeroLimit(new Error('overloaded')), false);
});
