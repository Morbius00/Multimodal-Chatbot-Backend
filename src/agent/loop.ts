import { randomUUID } from 'node:crypto';
import type { Content, Part } from '@google/genai';
import type { LLMClient } from '../services/llm.google';
import { logger } from '../utils/logger';
import type { AgentEvent, Source, ToolContext } from './types';
import type { ToolRegistry } from './tools';

export interface ToolTrace {
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  ms: number;
}

export interface RunAgentInput {
  llm: LLMClient;
  tools: ToolRegistry;
  systemPrompt: string;
  /** Earlier turns, already in Gemini format (alternating user/model). */
  history: Content[];
  /** Parts of the user's new message (text + any inline files). */
  userParts: Part[];
  ctx: ToolContext;
  emit?: (event: AgentEvent) => void;
  maxSteps?: number;
  temperature?: number;
  maxOutputTokens?: number;
  toolTimeoutMs?: number;
  /** Provider models to try, in order (the user's choice first). */
  models?: string[];
  /** Force this tool to be called on the first step (e.g. 'web_search'). */
  forceTool?: string;
}

export interface RunAgentResult {
  text: string;
  sources: Source[];
  toolCalls: ToolTrace[];
  steps: number;
  model?: string;
}

const MAX_TOOL_OUTPUT_CHARS = 30_000;

function clampOutput(output: Record<string, unknown>): Record<string, unknown> {
  const json = JSON.stringify(output);
  if (json.length <= MAX_TOOL_OUTPUT_CHARS) return output;
  return { truncated: true, content: json.slice(0, MAX_TOOL_OUTPUT_CHARS) };
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function normalizeUrl(u: string): string {
  return u.replace(/#.*$/, '').replace(/\/+$/, '');
}

/**
 * The agent loop: ask the model; if it wants tools, run them (in parallel),
 * feed results back, and repeat until it answers. Text is streamed as it arrives.
 */
export async function runAgent(input: RunAgentInput): Promise<RunAgentResult> {
  const {
    llm, tools, systemPrompt, history, userParts, ctx,
    emit = () => undefined,
    maxSteps = 5,
    temperature,
    maxOutputTokens,
    toolTimeoutMs = 20_000,
    forceTool,
    models,
  } = input;

  const contents: Content[] = [...history, { role: 'user', parts: userParts }];
  const declarations = tools.declarations();
  const pool = new Map<string, Source>();
  const traces: ToolTrace[] = [];
  const memo = new Map<string, Record<string, unknown>>();
  let fullText = '';
  let model: string | undefined;
  let steps = 0;

  for (let step = 0; step < maxSteps; step++) {
    if (ctx.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    steps++;
    const lastStep = step === maxSteps - 1;

    // Keep paragraphs apart when text continues after a tool round.
    let stepHasText = false;
    const onToken = (t: string) => {
      if (!stepHasText) {
        stepHasText = true;
        if (fullText && !/\s$/.test(fullText)) {
          fullText += '\n\n';
          emit({ type: 'token', text: '\n\n' });
        }
      }
      fullText += t;
      emit({ type: 'token', text: t });
    };

    const turn = await llm.streamTurn(
      {
        systemInstruction: systemPrompt,
        contents,
        tools: declarations,
        models,
        toolMode: lastStep ? 'none' : 'auto',
        forceTool: step === 0 && !lastStep && forceTool && tools.get(forceTool) ? forceTool : undefined,
        temperature,
        maxOutputTokens,
        signal: ctx.signal,
      },
      onToken
    );
    model = turn.model;

    if (turn.blocked && !turn.text && turn.functionCalls.length === 0) {
      const msg = "I can't help with that one. Happy to help with something related, though.";
      fullText = fullText ? `${fullText}\n\n${msg}` : msg;
      emit({ type: 'token', text: msg });
      break;
    }

    if (turn.functionCalls.length === 0 || lastStep) break;

    contents.push(turn.modelContent);

    const responseParts: Part[] = await Promise.all(
      turn.functionCalls.map(async (fc): Promise<Part> => {
        const callId = randomUUID().slice(0, 8);
        const tool = tools.get(fc.name);
        const started = Date.now();
        let output: Record<string, unknown>;
        let ok = true;

        emit({ type: 'tool_start', id: callId, name: fc.name, label: tool ? tool.label(fc.args) : fc.name });

        if (!tool) {
          output = { error: `Unknown tool "${fc.name}"` };
          ok = false;
        } else {
          const key = `${fc.name}:${JSON.stringify(fc.args)}`;
          const cached = memo.get(key);
          if (cached) {
            output = { ...cached, note: 'Same call already made earlier in this turn; reusing that result.' };
          } else {
            try {
              const result = await withTimeout(tool.run(fc.args, ctx), toolTimeoutMs, fc.name);
              output = clampOutput(result.output);
              for (const s of result.sources ?? []) {
                const prev = pool.get(s.id);
                // 'always' wins over 'if-linked' when the same source shows up twice.
                if (!prev || (s.cite === 'always' && prev.cite !== 'always')) pool.set(s.id, s);
              }
              ok = !('error' in output);
              memo.set(key, output);
            } catch (err) {
              if (ctx.signal?.aborted) throw err;
              output = { error: (err as Error).message };
              ok = false;
            }
          }
        }

        const ms = Date.now() - started;
        traces.push({ name: fc.name, args: fc.args, ok, ms });
        logger.info({ tool: fc.name, ok, ms }, 'Tool executed');
        emit({ type: 'tool_end', id: callId, name: fc.name, ok });

        return { functionResponse: { id: fc.id, name: fc.name, response: output } };
      })
    );

    contents.push({ role: 'user', parts: responseParts });
  }

  if (!fullText.trim()) {
    fullText = "I wasn't able to put together an answer just now. Could you try rephrasing or asking again?";
    emit({ type: 'token', text: fullText });
  }

  const lowered = fullText.toLowerCase();
  const sources = [...pool.values()].filter((s) => {
    if (s.cite === 'always') return true;
    return !!s.url && lowered.includes(normalizeUrl(s.url).toLowerCase());
  });
  if (sources.length > 0) emit({ type: 'sources', sources });

  return { text: fullText, sources, toolCalls: traces, steps, model };
}
