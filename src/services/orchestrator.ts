import type { Content, Part } from '@google/genai';
import { env } from '../config/env';
import { FileDoc, Message } from '../db/models';
import { getAgentConfig } from '../agents/config';
import { buildSystemPrompt } from '../agent/prompt';
import { runAgent } from '../agent/loop';
import { ToolRegistry } from '../agent/tools';
import type { AgentEvent, Source, UserLocation } from '../agent/types';
import { getLLM, LLMUnavailableError, type LLMClient, type LLMErrorCode } from './llm.google';
import { getAiSettings } from './user-settings';
import { getModel, infoForProvider, resolveChain } from '../config/models';
import { storageService } from './storage';
import { reverseGeocode } from './geo';
import { logger } from '../utils/logger';

export interface ChatRequest {
  conversationId: string;
  agentKey: string;
  text: string;
  attachmentIds?: string[];
  /** "Search the web" toggle: force a web search before answering. */
  webSearch?: boolean;
  /** Shared by the user for this message only. Never persisted or logged. */
  location?: { lat: number; lon: number; accuracy?: number };
  userId: string;
  /** The already-saved user message, so it isn't also loaded as "history". */
  userMessageId?: string;
  signal?: AbortSignal;
  emit?: (event: AgentEvent) => void;
}

export interface ModelNote {
  id: string;
  label: string;
}

export interface ChatResponse {
  success: boolean;
  messageId?: string;
  message?: string;
  sources?: Source[];
  stopped?: boolean;
  error?: string;
  /** Lets the UI offer the right fix, e.g. "add your own API key" for 'quota' */
  errorCode?: LLMErrorCode;
  /** The model that actually answered, and the one the user picked */
  model?: ModelNote;
  requestedModel?: ModelNote;
  fellBack?: boolean;
}

const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_INLINE_PDF_BYTES = 12 * 1024 * 1024;
const MAX_INLINE_TEXT_CHARS = 30_000;

type FileLean = {
  _id: unknown;
  name?: string;
  kind: string;
  mime: string;
  size: number;
  uri: string;
  transcripts?: Array<{ text?: string }>;
};

export class ChatOrchestrator {
  constructor(
    private readonly llm: (apiKey?: string) => LLMClient = getLLM,
    private readonly tools = new ToolRegistry()
  ) {}

  async processChatRequest(request: ChatRequest): Promise<ChatResponse> {
    const started = Date.now();
    const config = getAgentConfig(request.agentKey) ?? getAgentConfig('general')!;
    if (config.key !== request.agentKey) {
      logger.warn({ requested: request.agentKey }, 'Unknown agent key, falling back to general');
    }

    // Streamed text is tracked here too, so a user pressing Stop still keeps what they saw.
    let partial = '';
    const emit = (e: AgentEvent) => {
      if (e.type === 'token') partial += e.text;
      request.emit?.(e);
    };

    try {
      const ai = await getAiSettings(request.userId);
      const requested = getModel(ai.modelId)!;
      const [history, userParts, place] = await Promise.all([
        this.loadHistory(request),
        this.buildUserParts(request),
        request.location ? reverseGeocode(request.location.lat, request.location.lon, request.signal) : Promise.resolve(undefined),
      ]);
      const location: UserLocation | undefined = request.location ? { ...request.location, place } : undefined;

      // A previous turn that failed leaves a dangling user message; fold it into this one.
      let finalParts = userParts;
      const last = history[history.length - 1];
      if (last?.role === 'user') {
        history.pop();
        const prevText = (last.parts ?? []).map((p) => p.text ?? '').join('');
        finalParts = [{ text: `${prevText}\n\n${(userParts[0] as Part).text ?? ''}` }, ...userParts.slice(1)];
      }

      const result = await runAgent({
        llm: this.llm(ai.apiKey),
        models: resolveChain(ai.modelId),
        tools: this.tools,
        systemPrompt: buildSystemPrompt(config.key, { webSearch: request.webSearch, location }),
        forceTool: request.webSearch ? 'web_search' : undefined,
        history,
        userParts: finalParts,
        ctx: { userId: request.userId, conversationId: request.conversationId, signal: request.signal, location, apiKey: ai.apiKey },
        emit,
        maxSteps: env.AGENT_MAX_STEPS,
        temperature: config.temperature,
        maxOutputTokens: config.maxTokens,
      });

      const answered = infoForProvider(result.model ?? requested.provider);
      const fellBack = answered.id !== requested.id;
      const saved = await this.saveAssistantMessage(request.conversationId, result.text, result.sources, {
        model: result.model,
        modelId: answered.id,
        modelLabel: answered.label,
        ...(fellBack ? { requestedModelId: requested.id } : {}),
        ownKey: !!ai.apiKey,
        steps: result.steps,
        toolCalls: result.toolCalls.map(({ name, ok, ms }) => ({ name, ok, ms })),
        totalMs: Date.now() - started,
      });

      logger.info(
        { conversationId: request.conversationId, agent: config.key, steps: result.steps, tools: result.toolCalls.length, totalMs: Date.now() - started },
        'Chat turn complete'
      );
      return {
        success: true,
        messageId: saved,
        message: result.text,
        sources: result.sources,
        model: answered,
        requestedModel: { id: requested.id, label: requested.label },
        fellBack,
      };
    } catch (error) {
      if (request.signal?.aborted) {
        // User pressed Stop: keep whatever was generated.
        const id = partial.trim()
          ? await this.saveAssistantMessage(request.conversationId, partial, [], { stopped: true })
          : undefined;
        return { success: true, messageId: id, message: partial, stopped: true };
      }
      if (error instanceof LLMUnavailableError) {
        logger.error({ cause: (error.cause as Error)?.message }, 'LLM unavailable');
        return { success: false, error: error.message, errorCode: error.code };
      }
      logger.error({ error, conversationId: request.conversationId }, 'Chat orchestration failed');
      return { success: false, error: 'Something went wrong while generating a reply. Please try again.' };
    }
  }

  /* ----------------------------- history ----------------------------- */

  /** Most recent messages (not the oldest), within a count and character budget, as alternating turns. */
  private async loadHistory(request: ChatRequest): Promise<Content[]> {
    const rows = await Message.find({ conversationId: request.conversationId })
      .sort({ createdAt: -1 })
      .limit(env.HISTORY_MAX_MESSAGES + 1)
      .lean();

    const usable = rows
      .filter((m) => String(m._id) !== request.userMessageId)
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && (m.text ?? '').trim().length > 0);

    // Walk newest -> oldest until the character budget is spent.
    const picked: typeof usable = [];
    let chars = 0;
    for (const m of usable) {
      const len = (m.text ?? '').length;
      if (picked.length > 0 && chars + len > env.HISTORY_MAX_CHARS) break;
      picked.push(m);
      chars += len;
    }
    picked.reverse();

    // Name the files attached to earlier user turns so follow-ups like "what did the PDF say?" make sense.
    const fileIds = picked.flatMap((m) => (m.attachments ?? []).map(String));
    const names = new Map<string, string>();
    if (fileIds.length > 0) {
      const files = await FileDoc.find({ _id: { $in: fileIds }, ownerId: request.userId }).select('name kind').lean();
      for (const f of files) names.set(String(f._id), f.name ?? `${f.kind} file`);
    }

    const contents: Content[] = [];
    for (const m of picked) {
      const role = m.role === 'assistant' ? 'model' : 'user';
      let text = m.text ?? '';
      if (role === 'user' && m.attachments?.length) {
        const list = m.attachments.map((a) => names.get(String(a)) ?? 'file').join(', ');
        text += `\n\n[The user attached: ${list}]`;
      }
      const prev = contents[contents.length - 1];
      if (prev && prev.role === role) {
        prev.parts![0]!.text += `\n\n${text}`; // Gemini wants alternating roles
      } else {
        contents.push({ role, parts: [{ text }] });
      }
    }
    while (contents[0]?.role === 'model') contents.shift();
    return contents;
  }

  /* --------------------------- current message --------------------------- */

  private async buildUserParts(request: ChatRequest): Promise<Part[]> {
    const parts: Part[] = [];
    const notes: string[] = [];
    let textPrefix = '';

    const ids = request.attachmentIds ?? [];
    if (ids.length > 0) {
      // ownerId filter: users can only attach their own files.
      const files = (await FileDoc.find({ _id: { $in: ids }, ownerId: request.userId }).lean()) as unknown as FileLean[];

      const resolved = await Promise.all(
        files.map(async (f) => {
          const label = f.name ?? `${f.kind} file`;
          const transcript = (f.transcripts ?? []).map((t) => t.text ?? '').join('\n').trim();
          try {
            if (f.kind === 'image' && f.size <= MAX_INLINE_IMAGE_BYTES) {
              const data = await storageService.downloadFromCloud(f.uri);
              return { note: `${label} (image)`, part: { inlineData: { mimeType: f.mime || 'image/jpeg', data: data.toString('base64') } } as Part };
            }
            if (f.kind === 'pdf' && f.size <= MAX_INLINE_PDF_BYTES) {
              const data = await storageService.downloadFromCloud(f.uri);
              return { note: `${label} (PDF)`, part: { inlineData: { mimeType: 'application/pdf', data: data.toString('base64') } } as Part };
            }
          } catch (error) {
            logger.error({ error, file: f.uri }, 'Failed to load attachment bytes; falling back to extracted text');
          }
          if (transcript && transcript.length <= MAX_INLINE_TEXT_CHARS) {
            return { note: `${label} (text below)`, prefix: `<file name="${label}">\n${transcript}\n</file>\n\n` };
          }
          return {
            note: `${label} (too large to read in full; use search_documents to find relevant passages)`,
          };
        })
      );

      for (const r of resolved) {
        notes.push(r.note);
        if ('part' in r && r.part) parts.push(r.part);
        if ('prefix' in r && r.prefix) textPrefix += r.prefix;
      }
    }

    const header = notes.length > 0 ? `[Attached: ${notes.join('; ')}]\n\n` : '';
    return [{ text: `${textPrefix}${header}${request.text}` }, ...parts];
  }

  /* ------------------------------ persist ------------------------------ */

  private async saveAssistantMessage(
    conversationId: string,
    text: string,
    sources: Source[],
    metadata: Record<string, unknown>
  ): Promise<string> {
    const doc = await new Message({
      conversationId,
      role: 'assistant',
      text,
      citations: sources.map((s) => ({ sourceId: s.id, uri: s.url, label: s.title })),
      metadata,
    }).save();
    return doc._id.toString();
  }
}

export const chatOrchestrator = new ChatOrchestrator();
