import test from 'node:test';
import assert from 'node:assert/strict';
import type { Content } from '@google/genai';
import { runAgent } from '../../src/agent/loop';
import { ToolRegistry } from '../../src/agent/tools';
import type { AgentEvent, Tool } from '../../src/agent/types';
import type { LLMClient, TurnRequest, TurnResult } from '../../src/services/llm.google';

/** A scripted model: each call to streamTurn returns the next scripted turn. */
function fakeLLM(script: Array<Partial<TurnResult> & { text?: string }>) {
  const calls: TurnRequest[] = [];
  const llm: LLMClient = {
    async streamTurn(req, onToken) {
      calls.push({ ...req, contents: structuredClone(req.contents) });
      const t = script[calls.length - 1];
      if (!t) throw new Error('script exhausted');
      const text = t.text ?? '';
      for (const piece of text.match(/.{1,5}/g) ?? []) onToken?.(piece);
      const functionCalls = t.functionCalls ?? [];
      return {
        text,
        functionCalls,
        modelContent: t.modelContent ?? {
          role: 'model',
          parts: [
            ...(text ? [{ text }] : []),
            ...functionCalls.map((f) => ({ functionCall: { name: f.name, args: f.args }, thoughtSignature: 'sig-' + f.name })),
          ],
        },
        model: 'fake',
        blocked: t.blocked,
      };
    },
  };
  return { llm, calls };
}

const ctx = { userId: 'u1', conversationId: 'c1' };
const echoTool = (name: string, run: Tool['run']): Tool => ({
  name, description: name, parameters: { type: 'object', properties: {} }, label: () => `Running ${name}`, run,
});
const base = { systemPrompt: 'sys', history: [] as Content[], userParts: [{ text: 'hi' }], ctx };

test('plain chat: one model call, no tools, tokens streamed in order', async () => {
  const { llm, calls } = fakeLLM([{ text: 'Hey! How can I help?' }]);
  const events: AgentEvent[] = [];
  const r = await runAgent({ ...base, llm, tools: new ToolRegistry([]), emit: (e) => events.push(e) });
  assert.equal(calls.length, 1);
  assert.equal(r.text, 'Hey! How can I help?');
  assert.equal(events.filter((e) => e.type === 'token').map((e: any) => e.text).join(''), r.text);
  assert.equal(r.toolCalls.length, 0);
});

test('tool round-trip: executes tool, returns result to model, preserves raw model turn (thought signatures)', async () => {
  const tool = echoTool('lookup', async (args) => ({ output: { got: args.q }, sources: [{ id: 'https://a.com/x', title: 'A', url: 'https://a.com/x', cite: 'if-linked' }] }));
  const { llm, calls } = fakeLLM([
    { text: 'Let me check.', functionCalls: [{ name: 'lookup', args: { q: 'bitcoin' }, id: 'f1' }] },
    { text: 'It is 42. See [A](https://a.com/x).' },
  ]);
  const events: AgentEvent[] = [];
  const r = await runAgent({ ...base, llm, tools: new ToolRegistry([tool]), emit: (e) => events.push(e) });

  assert.equal(calls.length, 2);
  const second = calls[1]!.contents;
  // user, model(call w/ signature), user(functionResponse)
  assert.equal(second.length, 3);
  assert.equal(second[1]!.role, 'model');
  assert.equal((second[1]!.parts as any[]).find((p) => p.functionCall).thoughtSignature, 'sig-lookup');
  const fr = (second[2]!.parts as any[])[0].functionResponse;
  assert.equal(fr.name, 'lookup');
  assert.deepEqual(fr.id, 'f1');
  assert.deepEqual(fr.response, { got: 'bitcoin' });

  assert.equal(r.text, 'Let me check.\n\nIt is 42. See [A](https://a.com/x).'); // paragraph break between rounds
  assert.deepEqual(events.filter((e) => e.type.startsWith('tool')).map((e) => e.type), ['tool_start', 'tool_end']);
  assert.equal(r.sources.length, 1); // if-linked source is cited because the answer links it
});

test('if-linked sources are dropped when the answer does not link them; "always" are kept', async () => {
  const tool = echoTool('mixed', async () => ({
    output: {},
    sources: [
      { id: 'https://unused.com', title: 'Unused', url: 'https://unused.com', cite: 'if-linked' },
      { id: 'doc1', title: 'report.pdf', cite: 'always' },
    ],
  }));
  const { llm } = fakeLLM([{ functionCalls: [{ name: 'mixed', args: {} }] }, { text: 'Answer without links.' }]);
  const r = await runAgent({ ...base, llm, tools: new ToolRegistry([tool]) });
  assert.deepEqual(r.sources.map((s) => s.id), ['doc1']);
});

test('parallel calls run concurrently; identical call is de-duplicated', async () => {
  let running = 0, peak = 0, executions = 0;
  const slow = echoTool('slow', async () => {
    executions++; running++; peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 30));
    running--;
    return { output: { ok: true } };
  });
  const { llm } = fakeLLM([
    { functionCalls: [{ name: 'slow', args: { n: 1 } }, { name: 'slow', args: { n: 2 } }] },
    { functionCalls: [{ name: 'slow', args: { n: 1 } }] }, // repeat of an earlier call
    { text: 'done' },
  ]);
  const r = await runAgent({ ...base, llm, tools: new ToolRegistry([slow]) });
  assert.equal(peak, 2, 'two calls in one turn should overlap');
  assert.equal(executions, 2, 'the repeated call must reuse the earlier result');
  assert.equal(r.text, 'done');
});

test('tool errors and unknown tools are reported to the model, not thrown', async () => {
  const boom = echoTool('boom', async () => { throw new Error('kaput'); });
  const { llm, calls } = fakeLLM([
    { functionCalls: [{ name: 'boom', args: {} }, { name: 'nope', args: {} }] },
    { text: 'recovered' },
  ]);
  const events: AgentEvent[] = [];
  const r = await runAgent({ ...base, llm, tools: new ToolRegistry([boom]), emit: (e) => events.push(e) });
  const responses = (calls[1]!.contents[2]!.parts as any[]).map((p) => p.functionResponse.response);
  assert.deepEqual(responses[0], { error: 'kaput' });
  assert.match(responses[1].error, /Unknown tool/);
  assert.deepEqual(events.filter((e) => e.type === 'tool_end').map((e: any) => e.ok), [false, false]);
  assert.equal(r.text, 'recovered');
});

test('tool timeout is enforced', async () => {
  const hang = echoTool('hang', () => new Promise(() => undefined));
  const { llm, calls } = fakeLLM([{ functionCalls: [{ name: 'hang', args: {} }] }, { text: 'ok' }]);
  await runAgent({ ...base, llm, tools: new ToolRegistry([hang]), toolTimeoutMs: 50 });
  const resp = (calls[1]!.contents[2]!.parts as any[])[0].functionResponse.response;
  assert.match(resp.error, /timed out/);
});

test('step cap: final step forbids tools so the model must answer', async () => {
  const t = echoTool('t', async () => ({ output: {} }));
  const { llm, calls } = fakeLLM([
    { functionCalls: [{ name: 't', args: { i: 1 } }] },
    { functionCalls: [{ name: 't', args: { i: 2 } }] },
    { text: 'final answer' },
  ]);
  const r = await runAgent({ ...base, llm, tools: new ToolRegistry([t]), maxSteps: 3 });
  assert.deepEqual(calls.map((c) => c.toolMode), ['auto', 'auto', 'none']);
  assert.equal(r.text, 'final answer');
  assert.equal(r.steps, 3);
});

test('safety block yields a short refusal; empty output yields a fallback message', async () => {
  const a = await runAgent({ ...base, llm: fakeLLM([{ blocked: true }]).llm, tools: new ToolRegistry([]) });
  assert.match(a.text, /can't help/i);
  const b = await runAgent({ ...base, llm: fakeLLM([{ text: '' }]).llm, tools: new ToolRegistry([]) });
  assert.match(b.text, /try rephrasing/i);
});

test('abort signal stops the loop', async () => {
  const ac = new AbortController();
  ac.abort();
  const { llm, calls } = fakeLLM([{ text: 'never' }]);
  await assert.rejects(() => runAgent({ ...base, llm, tools: new ToolRegistry([]), ctx: { ...ctx, signal: ac.signal } }), /Abort/);
  assert.equal(calls.length, 0);
});
