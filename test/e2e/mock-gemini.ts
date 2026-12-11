/**
 * A tiny stand-in for the Gemini REST API, used for end-to-end tests without an API key.
 * It speaks the real wire protocol (SSE streamGenerateContent, batchEmbedContents), so the
 * backend exercises the real @google/genai SDK and our real streaming/tool-call handling.
 * Only the model's *words* are scripted. Every request is recorded at GET /__requests.
 */
import http from 'node:http';
import { mailbox } from './mock-smtp';

interface Recorded {
  model: string;
  roles: string[];
  texts: string[]; // text of each content turn, in order
  hasFunctionResponse: boolean;
  functionResponses: unknown[];
  signatures: string[];
  systemInstruction: string;
  toolNames: string[];
  toolMode?: string;
  allowedFunctionNames?: string[];
  generationConfig: Record<string, unknown>;
  apiKey: string;
}

const log: Recorded[] = [];
let clientClosed = 0;
const ttsLog: Array<{ model: string; text: string; voice?: string; apiKey: string }> = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function embed(text: string, dims = 768): number[] {
  const v = new Array<number>(dims).fill(0);
  for (const w of text.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2)) {
    let h = 5381;
    for (const c of w) h = ((h << 5) + h + c.charCodeAt(0)) >>> 0;
    v[h % dims]! += 1;
  }
  return v;
}

const chunk = (parts: unknown[], finish?: string) => ({
  candidates: [{ content: { role: 'model', parts }, ...(finish ? { finishReason: finish } : {}) }],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
});

export function startMockGemini(port: number): Promise<http.Server> {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://localhost:${port}`);
    const body = await new Promise<string>((resolve) => {
      let d = '';
      req.on('data', (c) => (d += c));
      req.on('end', () => resolve(d));
    });

    const apiKey = String(req.headers['x-goog-api-key'] ?? '');

    // key check used by Settings: listing models works only for a valid key
    if (req.method === 'GET' && url.pathname === '/v1beta/models') {
      res.setHeader('Content-Type', 'application/json');
      if (apiKey === 'test-key' || apiKey.startsWith('good-')) return res.end(JSON.stringify({ models: [{ name: 'models/gemini-4-hydrogen' }] }));
      res.statusCode = 403;
      return res.end(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'API key not valid. Please pass a valid API key.' } }));
    }

    if (url.pathname === '/__requests') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ requests: log, clientClosed }));
    }
    if (url.pathname === '/__tts') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ tts: ttsLog }));
    }
    if (url.pathname === '/__mail') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ mail: mailbox }));
    }
    if (url.pathname === '/__mail_reset') {
      mailbox.length = 0;
      return res.end('ok');
    }
    if (url.pathname === '/__reset') {
      log.length = 0;
      ttsLog.length = 0;
      clientClosed = 0;
      return res.end('ok');
    }

    // ---- OpenStreetMap stand-ins (Nominatim reverse/search, Overpass) ----
    if (url.pathname === '/reverse') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ address: { suburb: 'Koregaon Park', city: 'Pune', state: 'Maharashtra', country: 'India' } }));
    }
    if (url.pathname === '/search') {
      res.setHeader('Content-Type', 'application/json');
      const q = url.searchParams.get('q') ?? '';
      const [lon0, lat0] = (url.searchParams.get('viewbox') ?? '0,0').split(',').map(Number);
      return res.end(JSON.stringify([{ lat: String((lat0 ?? 0) - 0.003), lon: String((lon0 ?? 0) + 0.004), name: q === 'pharmacy' ? 'Test Pharmacy' : 'Fallback Diner', type: q, category: 'amenity', address: { road: 'MG Road' }, extratags: { opening_hours: '09:00-21:00' } }]));
    }
    if (url.pathname === '/interpreter') {
      const query = decodeURIComponent(body.replace(/^data=/, '').replace(/\+/g, ' '));
      if (query.includes('pharmacy')) { res.statusCode = 500; return res.end('overloaded (mock)'); }
      res.setHeader('Content-Type', 'application/json');
      const m = /around:\d+,([-\d.]+),([-\d.]+)/.exec(query);
      const [la, lo] = [Number(m?.[1] ?? 0), Number(m?.[2] ?? 0)];
      return res.end(JSON.stringify({ elements: [
        { type: 'node', id: 2, lat: la + 0.006, lon: lo, tags: { name: 'Far Bistro', amenity: 'restaurant', cuisine: 'italian' } },
        { type: 'node', id: 1, lat: la + 0.002, lon: lo + 0.001, tags: { name: 'Test Cafe', amenity: 'restaurant', cuisine: 'indian;street_food', 'addr:street': 'Main Street', opening_hours: 'Mo-Su 08:00-23:00' } },
      ] }));
    }

    // ---- embeddings ----
    if (/:(batchEmbedContents|embedContent)$/.test(url.pathname)) {
      const j = JSON.parse(body);
      const reqs: any[] = j.requests ?? [j];
      const embeddings = reqs.map((r) => ({
        values: embed((r.content?.parts ?? []).map((p: any) => p.text ?? '').join(' '), r.outputDimensionality ?? 768),
      }));
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify(j.requests ? { embeddings } : { embedding: embeddings[0] }));
    }

    // ---- text to speech (non-streaming generateContent with AUDIO output) ----
    const tts = /\/models\/([^/:]+):generateContent$/.exec(url.pathname);
    if (tts) {
      const j = JSON.parse(body);
      const text = (j.contents?.[0]?.parts ?? []).map((p: any) => p.text ?? '').join('');
      const voice = j.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName;
      ttsLog.push({ model: tts[1]!, text, voice, apiKey });
      res.setHeader('Content-Type', 'application/json');
      if (tts[1] === 'gemini-3.8-flash-tts' && text.includes('FAILTTS')) {
        res.statusCode = 503;
        return res.end(JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'overloaded (mock)' } }));
      }
      const pcm = Buffer.alloc(4800); // 0.1s of silence at 24kHz 16-bit mono
      let data = pcm;
      let mimeType = 'audio/L16;codec=pcm;rate=24000';
      if (tts[1] === 'gemini-3.8-flash-lite-tts') {
        // this model returns a ready-made WAV; make sure we pass it through untouched
        const h = Buffer.alloc(44); h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8);
        data = Buffer.concat([h, pcm]); mimeType = 'audio/wav';
      }
      return res.end(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ inlineData: { mimeType, data: data.toString('base64') } }] } }] }));
    }

    // ---- generation ----
    const m = /\/models\/([^/:]+):streamGenerateContent$/.exec(url.pathname);
    if (!m) {
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: { code: 404, message: `no route ${url.pathname}`, status: 'NOT_FOUND' } }));
    }
    const model = m[1]!;
    const j = JSON.parse(body);
    const contents: any[] = j.contents ?? [];
    const textOf = (c: any) => (c.parts ?? []).map((p: any) => p.text ?? '').join('');
    const rec: Recorded = {
      model,
      roles: contents.map((c) => c.role),
      texts: contents.map(textOf),
      hasFunctionResponse: contents.some((c) => (c.parts ?? []).some((p: any) => p.functionResponse)),
      functionResponses: contents.flatMap((c) => (c.parts ?? []).filter((p: any) => p.functionResponse).map((p: any) => p.functionResponse)),
      signatures: contents.flatMap((c) => (c.parts ?? []).filter((p: any) => p.thoughtSignature).map((p: any) => p.thoughtSignature)),
      systemInstruction: (j.systemInstruction?.parts ?? []).map((p: any) => p.text ?? '').join(''),
      toolNames: (j.tools ?? []).flatMap((t: any) => (t.functionDeclarations ?? []).map((f: any) => f.name)),
      toolMode: j.toolConfig?.functionCallingConfig?.mode,
      allowedFunctionNames: j.toolConfig?.functionCallingConfig?.allowedFunctionNames,
      generationConfig: j.generationConfig ?? {},
      apiKey,
    };
    log.push(rec);

    const lastUser = [...contents].reverse().find((c) => c.role === 'user' && (c.parts ?? []).some((p: any) => p.text));
    const prompt = lastUser ? textOf(lastUser) : '';

    // simulate free-tier quota exhaustion on the primary model
    // Paid-only models have a free-tier limit of 0; exhausted keys/quotas return 429 for everything
    const paidOnly = /gemini-4-(neon|carbon)$/.test(model) && !apiKey.startsWith('good-paid');
    if (paidOnly || prompt.includes('EXHAUST') || apiKey.startsWith('good-quota')) {
      res.statusCode = 429;
      res.setHeader('Content-Type', 'application/json');
      const detail = paidOnly ? `Quota exceeded for metric: generate_content_free_tier_requests, limit: 0, model: ${model}` : 'Quota exceeded for metric: generate_content_requests_per_day, limit: 20';
      return res.end(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: `You exceeded your current quota. * ${detail}` } }));
    }

    // simulate an overloaded primary model that accepts the request but never answers
    if (model === 'gemini-4-hydrogen' && prompt.includes('STALL')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.on('close', () => { if (!res.writableFinished) clientClosed++; });
      await sleep(8000);
      return res.end();
    }

    if (['gemini-4-hydrogen', 'gemini-3.5-flash-lite'].includes(model) && prompt.includes('QUOTA')) {
      res.statusCode = 429;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded (mock)' } }));
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    let closed = false;
    res.on('close', () => {
      if (!res.writableFinished) {
        closed = true;
        clientClosed++;
      }
    });
    const send = (parts: unknown[], finish?: string) => res.write(`data: ${JSON.stringify(chunk(parts, finish))}\r\n\r\n`);
    const streamText = async (pieces: string[], delay = 120) => {
      for (let i = 0; i < pieces.length && !closed; i++) {
        send([{ text: pieces[i] }], i === pieces.length - 1 ? 'STOP' : undefined);
        await sleep(delay);
      }
      res.end();
    };

    if (rec.systemInstruction.includes('shared their location') && prompt.includes('near me') && !rec.hasFunctionResponse) {
      send([{ functionCall: { name: 'find_nearby_places', args: { category: prompt.includes('pharmacy') ? 'pharmacy' : 'food' } } }], 'STOP');
      return res.end();
    }
    if (rec.toolMode === 'ANY' && rec.allowedFunctionNames?.includes('web_search') && !rec.hasFunctionResponse) {
      send([{ functionCall: { name: 'web_search', args: { query: 'node lts release' } } }], 'STOP');
      return res.end();
    }
    if (rec.hasFunctionResponse) {
      const fr: any = rec.functionResponses[rec.functionResponses.length - 1];
      if (fr.name === 'calculate') return streamText([`15% of 2400 is `, `**${fr.response.result}**.`]);
      if (fr.name === 'find_nearby_places') return streamText([`Nearby in ${fr.response.area}: `, fr.response.places?.[0]?.name ?? 'nothing', ` (${fr.response.places?.[0]?.distance_m} m)`]);
      if (fr.name === 'web_search') return streamText(['Searched the web: ', `${fr.response.results?.length ?? 0} results.`]);
      if (fr.name === 'search_documents') {
        const top = fr.response.results?.[0];
        return streamText([`From ${top?.file ?? 'your files'}: `, top?.passage ?? 'nothing found']);
      }
      return streamText(['Done.']);
    }
    if (prompt.includes('15%')) {
      send([{ text: 'Let me calculate that.' }]);
      await sleep(50);
      send([{ functionCall: { name: 'calculate', args: { expression: '0.15 * 2400' } }, thoughtSignature: 'SIG-123' }], 'STOP');
      return res.end();
    }
    if (prompt.includes('my document')) {
      send([{ functionCall: { name: 'search_documents', args: { query: 'refund policy days' } } }], 'STOP');
      return res.end();
    }
    // A provider that finishes writing but never closes the connection (HANGEND), or stops mid-answer without
    // ever finishing (HANGMID). The app must not leave the reply spinning forever in either case.
    if (prompt.includes('HANGEND') || prompt.includes('HANGMID')) {
      const end = prompt.includes('HANGEND');
      send([{ text: 'First part of the answer. ' }]);
      await sleep(60);
      send([{ text: 'Second part.' }], end ? 'STOP' : undefined);
      await sleep(40000); // never closes within the test
      return res.end();
    }
    if (prompt.includes('SLOW')) return streamText(Array.from({ length: 60 }, (_, i) => `word${i} `), 150);
    if (/^hii?\b/i.test(prompt)) return streamText(['Hey! ', "What's on ", 'your mind?']);
    return streamText([`You said: ${prompt.slice(0, 60)}`]);
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}
