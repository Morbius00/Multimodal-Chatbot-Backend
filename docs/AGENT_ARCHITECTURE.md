# AXORA agent architecture

## Request flow

```
Frontend  --POST /api/chat/stream (SSE)-->  routes/chat.ts
   routes/chat.ts   saves the user message, sets the title, opens the stream
   services/orchestrator.ts   loads the latest history + attachments, builds the prompt
   agent/loop.ts    ReAct loop: model -> tools (parallel) -> model ... -> answer
   services/llm.google.ts   Gemini client: streaming, model fallback chain, stall guard
```

SSE frames are `{type, data}`: `start`, `status`, `tool_start`, `tool_end`, `token`, `sources`, `final`, `error`.
Closing the connection (the Stop button) aborts the model call; the partial answer is saved.

## Tools (`src/agent/tools/`)

| Tool | What it does | Needs |
|---|---|---|
| `web_search` | Tavily (if `TAVILY_API_KEY`), else DuckDuckGo, else Wikipedia | nothing |
| `read_webpage` | Fetches a page/PDF as text, with SSRF protection | nothing |
| `search_documents` | RAG over the user's uploads (hybrid vector + keyword) | embeddings |
| `calculate` | Safe math evaluator (no `eval`) | nothing |
| `get_datetime` | Current time in any timezone | nothing |

Add a tool: create a `Tool` in `src/agent/tools/`, register it in `tools/index.ts`, mention when to use it in `agent/prompt.ts`.

## RAG

Uploads are chunked and stored immediately (keyword search works at once), then embedded in the
background with `gemini-embedding-001` (768 dims, normalised). `search_documents` scans the user's
chunks (scoped by `ownerId`) and blends cosine similarity with keyword overlap. No Atlas vector
index is required. Files attached to the current message are also sent to the model directly.

## Behaviour lives in one place

`src/agent/prompt.ts` holds the core prompt (about 1.2k tokens) plus a short "lens" per agent key.
Replies are sized to the question by principle, not by template.

## Models and API keys (Settings)

`src/config/models.ts` is the catalog: the UI only sees Axora names (Hydrogen, Neon, Carbon = latest
generation; Helium, Lithium, Sodium = previous generation); provider model ids never leave the server.
Each model lists its fallbacks. Neon and Carbon have no free tier, so on the shared key they fall back
automatically (and the reply says which model answered). Users can pick a model and add **their own API
key** under Settings (`/api/settings`): the key is verified with the provider (a model-list call, which costs
no quota), encrypted with AES-256-GCM, never returned by any endpoint, and used for that user's chat,
voice and file indexing. When the shared quota runs out the error carries `code: "quota"` and the UI
offers a button to Settings.

Verified against the provider's deprecation page (Dec 2026): not used are `gemini-4-argon`,
`gemini-2.5-pro`/`flash`, `gemini-3.7-flash`/`3.5-flash` (retired aliases) and `gemini-3-flash-preview`.
`gemini-4-live` is a WebSocket-only audio model, so it can't power the text chat.

## Free-tier resilience

Each model has a fallback chain (see above). A model that returns 429/503/404, or says nothing for
`GEMINI_FIRST_TOKEN_TIMEOUT_MS`, is skipped for a cool-down period and the next model answers; a 429 with
"limit: 0" (not in the free tier) is remembered for hours. A model that returns 429/503/404, or says nothing for
`GEMINI_FIRST_TOKEN_TIMEOUT_MS`, is skipped for a cool-down period and the next model answers.

## Tests

```bash
npm test                      # unit tests (no network, no DB)
npm run e2e:stack &           # MongoDB + mock Gemini + this backend (needs `mongod` installed)
E2E_API_PORT=3001 npm run test:e2e
```
The e2e suite runs the real backend against a mock Gemini server that speaks the real wire protocol.
It keeps state (model cool-downs, rate limits, TTS cache), so restart `e2e:stack` before each run.

## Voice

`POST /api/tts` turns text into natural speech with Gemini TTS (`TTS_MODELS`, `TTS_VOICE`), with a
per-user rate limit, an in-memory cache and a model fallback chain. The frontend falls back to the
browser's best available voice if it is unavailable.

## Location ("near me")

The browser asks the user for permission (pin button, or automatically for messages like "near me"),
rounds the position to about 100 m and sends it with that one message. The backend turns it into an
area name (Nominatim), tells the model the *area*, never the coordinates, and exposes
`find_nearby_places` (OpenStreetMap Overpass, all mirrors queried in parallel, Nominatim search as
fallback). Coordinates are not stored or logged; only a `location: true` tag is saved with the prompt.
Each prompt also stores `{companion, webSearch, location}` so the UI can show small tags under it.

## Companions

`COMPANIONS` in `agent/prompt.ts` is the single source of truth for names and scope. Specialists are
told to decline out-of-scope requests and name the right companion; the general companion has no limits.
