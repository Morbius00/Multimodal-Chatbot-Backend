import { env } from './env';

/**
 * The models users can pick. The UI only ever sees the Axora names; provider model ids stay on the server.
 *
 * Verified against the provider's model + deprecation pages (Dec 2026). Not used on purpose:
 *  - gemini-4-argon (deprecated Dec 15 2026), gemini-2.5-pro / gemini-2.5-flash (deprecated, rerouted),
 *    gemini-3.7-flash / gemini-3.5-flash (retired aliases), gemini-3-flash-preview (preview; replaced by 3.6 Flash)
 *  - gemini-4-live: a real-time audio model that only works over WebSocket, so it can't power a text chat
 */
export interface ModelInfo {
  id: string;
  /** Shown in the UI */
  label: string;
  /** 4 = newest generation, 3 = previous generation (still supported, often free and fast) */
  generation: 3 | 4;
  tagline: string;
  description: string;
  /** Underlying provider model id (never sent to the browser) */
  provider: string;
  /**
   * free:    works on the shared free key
   * limited: free, but with a very small daily allowance, so it may fall back to another model
   * own-key: not in the free tier; needs the user's own key with paid quota
   */
  access: 'free' | 'limited' | 'own-key';
  /** What to try next if this one is unavailable for the key in use (provider ids, in order) */
  next: string[];
}

const LITE = 'gemini-3.5-flash-lite';
const LITE_OLD = 'gemini-3.1-flash-lite';
const HYDROGEN = 'gemini-4-hydrogen';
const NEON = 'gemini-4-neon';

export const MODELS: ModelInfo[] = [
  {
    id: 'hydrogen', label: 'Axora Hydrogen', generation: 4, tagline: 'Fast and capable',
    description: 'The best all-rounder: efficient, great for coding and multi-step tasks.',
    provider: HYDROGEN, access: 'free', next: [LITE, LITE_OLD],
  },
  {
    id: 'neon', label: 'Axora Neon', generation: 4, tagline: 'Frontier intelligence',
    description: 'Top-tier intelligence with fast end-to-end completion on complex work.',
    provider: NEON, access: 'own-key', next: [HYDROGEN, LITE, LITE_OLD],
  },
  {
    id: 'carbon', label: 'Axora Carbon', generation: 4, tagline: 'Deepest reasoning',
    description: 'The strongest model for hard problems: engineering, math and science.',
    provider: 'gemini-4-carbon', access: 'own-key', next: [NEON, HYDROGEN, LITE, LITE_OLD],
  },
  {
    id: 'helium', label: 'Axora Helium', generation: 3, tagline: 'Lightning fast',
    description: 'The quickest replies for everyday questions, chat and quick lookups.',
    provider: LITE, access: 'free', next: [LITE_OLD, HYDROGEN],
  },
  {
    id: 'lithium', label: 'Axora Lithium', generation: 3, tagline: 'Light and sharp',
    description: 'Strong quality for its size, quick and dependable for everyday work.',
    provider: LITE_OLD, access: 'free', next: [LITE, HYDROGEN],
  },
  {
    id: 'sodium', label: 'Axora Sodium', generation: 3, tagline: 'Previous-gen flagship',
    description: 'Strong at software engineering and agent tasks. Small free allowance per day.',
    provider: 'gemini-3.8-flash', access: 'limited', next: [LITE, LITE_OLD, HYDROGEN],
  },
];

export const DEFAULT_MODEL_ID = MODELS.some((m) => m.id === env.AXORA_DEFAULT_MODEL) ? env.AXORA_DEFAULT_MODEL : 'hydrogen';

const byId = new Map(MODELS.map((m) => [m.id, m]));
const byProvider = new Map(MODELS.map((m) => [m.provider, m]));

export const isModelId = (id: unknown): id is string => typeof id === 'string' && byId.has(id);
export const getModel = (id: string) => byId.get(id);

/** Friendly info for a provider model id, e.g. what to call the model that actually answered. */
export function infoForProvider(provider: string): { id: string; label: string } {
  const m = byProvider.get(provider);
  if (m) return { id: m.id, label: m.label };
  return { id: 'helium', label: 'Axora Helium' }; // operator-configured extras are all "lite" class fallbacks
}

/** The ordered provider models to try: the user's choice, what it falls back to, then operator extras. */
export function resolveChain(modelId?: string): string[] {
  const chosen = byId.get(modelId ?? '') ?? byId.get(DEFAULT_MODEL_ID)!;
  const extra = env.GEMINI_MODELS.split(',').map((m) => m.trim()).filter(Boolean);
  const chain = [chosen.provider, ...chosen.next, ...extra];
  return chain.filter((m, i) => chain.indexOf(m) === i);
}

/** What the browser is allowed to know about the catalog. */
export function publicCatalog() {
  return MODELS.map(({ id, label, generation, tagline, description, access }) => ({ id, label, generation, tagline, description, access }));
}
