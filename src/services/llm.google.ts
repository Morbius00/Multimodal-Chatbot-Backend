import {
  FunctionCallingConfigMode,
  GoogleGenAI,
  ThinkingLevel,
  type Content,
  type FunctionDeclaration,
  type Part,
} from '@google/genai';
import { env } from '../config/env';
import { resolveChain } from '../config/models';
import { logger } from '../utils/logger';

/* -------------------------------------------------------------------------- */
/*  Public types                                                              */
/* -------------------------------------------------------------------------- */

export interface ModelFunctionCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

export interface TurnRequest {
  systemInstruction: string;
  contents: Content[];
  tools?: FunctionDeclaration[];
  /** Provider models to try, in order (the user's choice first). Defaults to the client's own chain. */
  models?: string[];
  /** 'none' keeps tools declared (so history stays valid) but forbids calling them: used to force a final answer. */
  toolMode?: 'auto' | 'none';
  /** Require the model to call this tool on this turn (used by the "Search the web" toggle). */
  forceTool?: string;
  temperature?: number;
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

export interface TurnResult {
  /** Visible text produced in this turn (thoughts excluded). */
  text: string;
  functionCalls: ModelFunctionCall[];
  /**
   * The model's raw turn. It MUST be appended to the conversation unchanged
   * before sending tool results back (it carries Gemini 3 "thought signatures").
   */
  modelContent: Content;
  model: string;
  /** True when the provider refused to answer (safety block). */
  blocked?: boolean;
}

/** Minimal surface the agent loop needs. Lets tests plug in a scripted fake. */
export interface LLMClient {
  streamTurn(req: TurnRequest, onToken?: (text: string) => void): Promise<TurnResult>;
}

/** Why the AI could not answer. The UI uses it to offer the right fix (e.g. "add your own API key"). */
export type LLMErrorCode = 'quota' | 'busy' | 'no_models' | 'bad_key';

export class LLMUnavailableError extends Error {
  constructor(message: string, public override readonly cause?: unknown, public readonly code: LLMErrorCode = 'busy') {
    super(message);
    this.name = 'LLMUnavailableError';
  }
}

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                   */
/* -------------------------------------------------------------------------- */

type ErrorClass = 'quota' | 'unavailable' | 'stall' | 'notfound' | 'thinking' | 'empty' | 'fatal';

class EmptyModelResponse extends Error {
  constructor(public readonly model: string) {
    super(`Model ${model} returned an empty response`);
  }
}

class StallTimeout extends Error {
  constructor(public readonly model: string, ms: number) {
    super(`Model ${model} produced nothing for ${ms}ms`);
  }
}

function errorStatus(err: any): number | undefined {
  const raw = err?.status ?? err?.code ?? err?.error?.code;
  const n = typeof raw === 'string' ? parseInt(raw, 10) : raw;
  return Number.isFinite(n) ? n : undefined;
}

/** A 429 with "limit: 0" means this model isn't in the key's free tier at all, so retrying is pointless. */
export function isZeroLimit(err: unknown): boolean {
  return /limit:\s*0\b/.test(String((err as Error)?.message ?? ''));
}

export function classifyError(err: unknown): ErrorClass {
  if (err instanceof EmptyModelResponse) return 'empty';
  if (err instanceof StallTimeout) return 'stall';
  const e = err as any;
  const status = errorStatus(e);
  const msg = String(e?.message ?? '').toLowerCase();
  if (status === 429 || msg.includes('resource_exhausted') || msg.includes('quota')) return 'quota';
  if (status === 404 || (msg.includes('not found') && msg.includes('model'))) return 'notfound';
  if (status === 400 && msg.includes('thinking')) return 'thinking';
  if (
    (status && status >= 500) ||
    msg.includes('unavailable') ||
    msg.includes('overloaded') ||
    msg.includes('fetch failed') ||
    msg.includes('econnreset') ||
    msg.includes('timeout')
  ) {
    return 'unavailable';
  }
  return 'fatal';
}

function thinkingConfigFor(model: string): Record<string, unknown> | undefined {
  const budget = env.GEMINI_THINKING_BUDGET;
  // 2.5 series: token budget.
  if (/gemini-2\.5-flash-lite/.test(model)) return { thinkingBudget: 0 };
  if (/gemini-2\.5-pro/.test(model)) return { thinkingBudget: Math.max(128, budget) };
  if (/gemini-2\.5/.test(model)) return { thinkingBudget: budget };
  // 3.x and newer, and the rolling "-latest" aliases: thinking level. If a model rejects it we
  // retry once without it and remember (see streamTurn), so a wrong guess costs one request.
  if (/gemini-[3-9]|-latest$/.test(model)) return { thinkingLevel: ThinkingLevel.LOW };
  return undefined;
}

/** Merge neighbouring plain-text parts, but never touch parts that carry signatures/calls. */
function compactParts(parts: Part[]): Part[] {
  const out: Part[] = [];
  for (const part of parts) {
    const prev = out[out.length - 1];
    const plain = (p: Part) =>
      typeof p.text === 'string' && !p.thought && !p.thoughtSignature && !p.functionCall;
    if (prev && plain(prev) && plain(part)) {
      prev.text = (prev.text ?? '') + (part.text ?? '');
    } else {
      out.push({ ...part });
    }
  }
  return out;
}

const BLOCK_REASONS = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'IMAGE_SAFETY']);

/* -------------------------------------------------------------------------- */
/*  Gemini client (free tier friendly: model fallback chain + cooldowns)      */
/* -------------------------------------------------------------------------- */

export class GeminiClient implements LLMClient {
  private readonly ai: GoogleGenAI;
  private readonly models: string[];
  private readonly cooldownUntil = new Map<string, number>();
  private readonly noThinking = new Set<string>();

  constructor(apiKey = env.GOOGLE_GENAI_API_KEY, private readonly ownKey = false, models: string[] = resolveChain()) {
    // v1beta: preview models and newer features (thinking levels, tool use) are not served on v1.
    this.ai = new GoogleGenAI({
      apiKey,
      httpOptions: { apiVersion: 'v1beta', ...(env.GEMINI_BASE_URL ? { baseUrl: env.GEMINI_BASE_URL } : {}) },
    });
    this.models = models;
    if (this.models.length === 0) throw new Error('At least one model is required');
  }

  /** Models to try, in order. Skips ones cooling down unless all of them are. */
  private chain(models: string[] = this.models): string[] {
    const now = Date.now();
    const available = models.filter((m) => (this.cooldownUntil.get(m) ?? 0) <= now);
    return available.length > 0 ? available : models;
  }

  private cool(model: string, ms: number) {
    this.cooldownUntil.set(model, Date.now() + ms * env.GEMINI_COOLDOWN_SCALE);
  }

  async streamTurn(req: TurnRequest, onToken?: (text: string) => void): Promise<TurnResult> {
    let lastError: unknown;
    const kinds: ErrorClass[] = [];

    const wanted = req.models ?? this.models;
    const chain = this.chain(wanted);
    for (const [idx, model] of chain.entries()) {
      const canFallback = idx < chain.length - 1;
      let emitted = false;
      const track = (t: string) => {
        emitted = true;
        onToken?.(t);
      };

      let useThinking = !this.noThinking.has(model);
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return await this.runOnce(model, req, track, useThinking, canFallback);
        } catch (err) {
          if (req.signal?.aborted) throw err;
          const kind = classifyError(err);

          // Some models reject a thinking config; retry the same model without it.
          if (kind === 'thinking' && useThinking) {
            useThinking = false;
            this.noThinking.add(model);
            continue;
          }
          // Once the user has seen text we can't silently switch models.
          if (emitted) throw err;
          if (kind === 'fatal') throw this.explainFatal(err);

          lastError = err;
          kinds.push(kind);
          if (kind === 'quota') this.cool(model, isZeroLimit(err) ? 6 * 3600_000 : 60_000);
          else if (kind === 'unavailable') this.cool(model, 45_000);
          else if (kind === 'stall') this.cool(model, 120_000);
          else if (kind === 'notfound') this.cool(model, 30 * 60_000);
          logger.warn({ model, kind, message: (err as Error)?.message }, 'Model failed, trying next in chain');
          break;
        }
      }
    }

    if (kinds.length > 0 && kinds.every((k) => k === 'notfound')) {
      throw new LLMUnavailableError('None of the AI models are available right now. Please try again later.', lastError, 'no_models');
    }
    if (kinds.length > 0 && kinds.every((k) => k === 'quota')) {
      throw new LLMUnavailableError(
        this.ownKey
          ? "Your API key has reached its usage limit for now. Try again later, or switch to a different key in Settings."
          : "Axora's shared free AI quota is used up right now. Add your own free API key in Settings to keep going, or try again in a little while.",
        lastError,
        'quota'
      );
    }
    throw new LLMUnavailableError('The AI service is busy right now. Please try again in a moment.', lastError, 'busy');
  }

  /** Turn opaque 400/401/403 failures into something the user can act on. */
  private explainFatal(err: unknown): unknown {
    const status = errorStatus(err);
    const msg = String((err as Error)?.message ?? '').toLowerCase();
    if (status === 401 || status === 403 || status === 400 && msg.includes('api key') || msg.includes('permission')) {
      return new LLMUnavailableError(
        this.ownKey
          ? 'Your API key was rejected. Check it in Settings, or remove it to use the shared key.'
          : "The shared AI key isn't working. Add your own API key in Settings to keep chatting.",
        err,
        'bad_key'
      );
    }
    return err;
  }

  private async runOnce(
    model: string,
    req: TurnRequest,
    onToken: (t: string) => void,
    useThinking: boolean,
    canFallback: boolean
  ): Promise<TurnResult> {
    const started = Date.now();

    // Stall guard: only when there is somewhere else to go.
    const stallMs = env.GEMINI_FIRST_TOKEN_TIMEOUT_MS;
    const stall = new AbortController();
    let stalled = false;
    let stallTimer: NodeJS.Timeout | undefined;
    if (canFallback && stallMs > 0) {
      stallTimer = setTimeout(() => {
        stalled = true;
        stall.abort();
      }, stallMs);
    }
    const signal = req.signal ? AbortSignal.any([req.signal, stall.signal]) : stall.signal;

    // Idle watchdog: once the answer has started, silence for too long means the provider stopped talking.
    let idleTimer: NodeJS.Timeout | undefined;
    let idled = false;
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (env.GEMINI_STREAM_IDLE_MS > 0) {
        idleTimer = setTimeout(() => {
          idled = true;
          stall.abort();
        }, env.GEMINI_STREAM_IDLE_MS);
      }
    };

    const config: Record<string, unknown> = {
      systemInstruction: req.systemInstruction,
      temperature: req.temperature,
      maxOutputTokens: req.maxOutputTokens,
      abortSignal: signal,
    };
    if (req.tools && req.tools.length > 0) {
      config.tools = [{ functionDeclarations: req.tools }];
      if (req.toolMode === 'none') {
        config.toolConfig = { functionCallingConfig: { mode: FunctionCallingConfigMode.NONE } };
      } else if (req.forceTool) {
        config.toolConfig = {
          functionCallingConfig: { mode: FunctionCallingConfigMode.ANY, allowedFunctionNames: [req.forceTool] },
        };
      }
    }
    const thinking = useThinking ? thinkingConfigFor(model) : undefined;
    if (thinking) config.thinkingConfig = thinking;

    let text = '';
    let firstTokenMs: number | undefined;
    const rawParts: Part[] = [];
    const functionCalls: ModelFunctionCall[] = [];
    let finishReason: string | undefined;
    let blockReason: string | undefined;

    try {
      const stream = await this.ai.models.generateContentStream({
        model,
        contents: req.contents,
        config,
      });

      for await (const chunk of stream) {
        armIdle();
        blockReason = chunk.promptFeedback?.blockReason ?? blockReason;
        const candidate = chunk.candidates?.[0];
        finishReason = (candidate?.finishReason as string | undefined) ?? finishReason;

        if ((candidate?.content?.parts ?? []).length > 0 && stallTimer) {
          clearTimeout(stallTimer);
          stallTimer = undefined;
        }
        for (const part of candidate?.content?.parts ?? []) {
          rawParts.push(part);
          if (part.functionCall?.name) {
            functionCalls.push({
              id: part.functionCall.id,
              name: part.functionCall.name,
              args: (part.functionCall.args as Record<string, unknown>) ?? {},
            });
          } else if (typeof part.text === 'string' && part.text && !part.thought) {
            text += part.text;
            firstTokenMs ??= Date.now() - started;
            onToken(part.text);
          }
        }
        // The provider says this answer is complete: don't wait for it to close the connection (it sometimes never does)
        if (finishReason && finishReason !== 'FINISH_REASON_UNSPECIFIED') break;
      }
    } catch (err) {
      if (idled && !req.signal?.aborted && (text || functionCalls.length > 0)) {
        logger.warn({ model, chars: text.length }, 'Provider stream went silent mid-answer; finishing with what arrived');
      } else {
        if (stalled && !req.signal?.aborted) throw new StallTimeout(model, stallMs);
        throw err;
      }
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      if (idleTimer) clearTimeout(idleTimer);
    }

    const blocked = !!blockReason || (!!finishReason && BLOCK_REASONS.has(finishReason));
    if (!text && functionCalls.length === 0 && !blocked) throw new EmptyModelResponse(model);

    logger.info(
      { model, firstTokenMs, totalMs: Date.now() - started, chars: text.length, toolCalls: functionCalls.length, finishReason },
      'LLM turn complete'
    );

    return {
      text,
      functionCalls,
      modelContent: { role: 'model', parts: compactParts(rawParts) },
      model,
      blocked,
    };
  }

  /** Text to speech. Returns raw audio bytes plus the mime type Gemini reported. */
  async speak(model: string, text: string, voice: string): Promise<{ data: Buffer; mimeType: string }> {
    const res = await this.ai.models.generateContent({
      model,
      // Only the text to read. Do NOT add a style instruction ("say warmly..."): the current TTS models speak it
      // aloud (it added ~5s of spoken instructions to every reply), and they don't accept a separate system prompt.
      contents: [{ role: 'user', parts: [{ text }] }],
      config: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
      },
    });
    const part = res.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
    if (!part?.inlineData?.data) throw new EmptyModelResponse(model);
    return { data: Buffer.from(part.inlineData.data, 'base64'), mimeType: part.inlineData.mimeType ?? 'audio/L16;rate=24000' };
  }

  /* ---------------------------- embeddings ---------------------------- */

  async embed(texts: string[], taskType: 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY'): Promise<number[][]> {
    const out: number[][] = [];
    const dims = env.GEMINI_EMBEDDING_DIMS;
    for (let i = 0; i < texts.length; i += 100) {
      const batch = texts.slice(i, i + 100);
      const res = await this.ai.models.embedContent({
        model: env.GEMINI_EMBEDDING_MODEL,
        contents: batch,
        config: { taskType, outputDimensionality: dims },
      });
      for (const e of res.embeddings ?? []) {
        out.push(normalize(e.values ?? []));
      }
    }
    if (out.length !== texts.length) {
      throw new Error(`Embedding count mismatch: expected ${texts.length}, got ${out.length}`);
    }
    return out;
  }
}

/** Embeddings truncated below the native size must be re-normalised for cosine similarity. */
function normalize(v: number[]): number[] {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum) || 1;
  return v.map((x) => x / norm);
}

/* -------------------------------------------------------------------------- */
/*  Singleton + convenience wrappers                                          */
/* -------------------------------------------------------------------------- */

const clients = new Map<string, GeminiClient>();

/**
 * A client for the user's own API key when they set one in Settings, otherwise for the shared key.
 * Clients are cached per key so each keeps its own model cool-down state.
 */
export function getLLM(userKey?: string): GeminiClient {
  const key = userKey || env.GOOGLE_GENAI_API_KEY;
  let client = clients.get(key);
  if (!client) {
    client = new GeminiClient(key, !!userKey);
    clients.set(key, client);
    if (clients.size > 200) clients.delete(clients.keys().next().value!);
  }
  return client;
}

export async function embedDocuments(texts: string[], userKey?: string): Promise<number[][]> {
  return getLLM(userKey).embed(texts, 'RETRIEVAL_DOCUMENT');
}

export async function embedQuery(text: string, userKey?: string): Promise<number[]> {
  const [v] = await getLLM(userKey).embed([text], 'RETRIEVAL_QUERY');
  return v ?? [];
}

/** Kept for existing callers (admin knowledge routes, seed scripts). */
export async function generateEmbedding(text: string): Promise<number[]> {
  const [v] = await getLLM().embed([text], 'RETRIEVAL_DOCUMENT');
  return v ?? [];
}

/** Checks a key without spending generation quota: listing models needs a valid key and nothing else. */
export async function verifyApiKey(apiKey: string): Promise<boolean> {
  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { apiVersion: 'v1beta', ...(env.GEMINI_BASE_URL ? { baseUrl: env.GEMINI_BASE_URL } : {}) },
    });
    const pager = await ai.models.list({ config: { pageSize: 1 } });
    for await (const _ of pager) break;
    return true;
  } catch (error) {
    const status = errorStatus(error);
    if (status === 400 || status === 401 || status === 403) return false;
    throw error; // network trouble etc.: not the key's fault
  }
}
