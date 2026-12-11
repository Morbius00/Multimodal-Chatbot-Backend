export interface Source {
  /** Stable id used for de-duplication (URL for web results, file/chunk id for documents). */
  id: string;
  title: string;
  url?: string;
  /**
   * 'always'    - show as a citation whenever the tool returned it (pages actually read, documents searched)
   * 'if-linked' - only show if the final answer links to it (raw search hits the model may not have used)
   */
  cite?: 'always' | 'if-linked';
}

export interface UserLocation {
  lat: number;
  lon: number;
  /** Horizontal accuracy in metres, as reported by the browser. */
  accuracy?: number;
  /** Human-readable area, e.g. "Koregaon Park, Pune, Maharashtra, India". */
  place?: string;
}

export interface ToolContext {
  userId: string;
  conversationId: string;
  signal?: AbortSignal;
  /** The user's own API key, if they set one (used for embeddings in document search) */
  apiKey?: string;
  /** Present only when the user chose to share their location for this message. */
  location?: UserLocation;
}

export interface ToolResult {
  /** JSON-serialisable payload handed back to the model. */
  output: Record<string, unknown>;
  /** Sources to surface to the user as citations. */
  sources?: Source[];
}

export interface Tool {
  name: string;
  /** Written for the model: say *when* to use it, not just what it does. */
  description: string;
  /** JSON Schema for the arguments. */
  parameters: Record<string, unknown>;
  /** Short human-readable status shown in the UI while the tool runs. */
  label(args: Record<string, unknown>): string;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

/** Events streamed to the client while the agent works. */
export type AgentEvent =
  | { type: 'status'; text: string }
  | { type: 'tool_start'; id: string; name: string; label: string }
  | { type: 'tool_end'; id: string; name: string; ok: boolean }
  | { type: 'token'; text: string }
  | { type: 'sources'; sources: Source[] };
