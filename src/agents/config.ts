import { z } from 'zod';
import { buildSystemPrompt, COMPANIONS } from '../agent/prompt';
import { DEFAULT_MODEL_ID, getModel } from '../config/models';

export const AgentConfigSchema = z.object({
  key: z.string(),
  displayName: z.string(),
  /** Full prompt (core behaviour + domain lens). The orchestrator rebuilds it per request to add today's date. */
  systemPrompt: z.string(),
  guardrails: z.object({
    medicalDisclaimer: z.boolean().optional(),
    financialDisclaimer: z.boolean().optional(),
    legalDisclaimer: z.boolean().optional(),
  }),
  enabledTools: z.array(z.string()),
  retrieval: z.object({
    collections: z.array(z.string()),
    topK: z.number(),
  }),
  model: z.object({
    provider: z.literal('google'),
    name: z.string(),
  }),
  temperature: z.number(),
  maxTokens: z.number(),
});

export type AgentConfig = z.infer<typeof AgentConfigSchema>;

const PRIMARY_MODEL = getModel(DEFAULT_MODEL_ID)!.provider;
const TOOLS = ['web_search', 'read_webpage', 'search_documents', 'calculate', 'get_datetime'];

/**
 * Every agent shares the same core behaviour and tools (see agent/prompt.ts);
 * they differ only in display name, a short domain lens, and sampling temperature.
 * Length is controlled by the prompt, not by a low token cap, so token limits are generous.
 */
const DEFINITIONS: Array<{ key: string; temperature: number; maxTokens?: number }> = [
  { key: 'general', temperature: 0.6 },
  { key: 'education', temperature: 0.4 },
  { key: 'finance', temperature: 0.3 },
  { key: 'medical', temperature: 0.3 },
  { key: 'technology', temperature: 0.4 },
  { key: 'legal', temperature: 0.3 },
  { key: 'creative', temperature: 0.9 },
  { key: 'language', temperature: 0.4 },
  { key: 'business', temperature: 0.5 },
  { key: 'coding', temperature: 0.2, maxTokens: 16384 },
];

export const Agents: Record<string, AgentConfig> = Object.fromEntries(
  DEFINITIONS.map((d) => [
    d.key,
    {
      key: d.key,
      displayName: COMPANIONS[d.key]!.displayName,
      systemPrompt: buildSystemPrompt(d.key),
      guardrails: {
        medicalDisclaimer: d.key === 'medical',
        financialDisclaimer: d.key === 'finance',
        legalDisclaimer: d.key === 'legal',
      },
      enabledTools: TOOLS,
      retrieval: { collections: [], topK: 5 },
      model: { provider: 'google' as const, name: PRIMARY_MODEL },
      temperature: d.temperature,
      maxTokens: d.maxTokens ?? 8192,
    } satisfies AgentConfig,
  ])
);

export const getAgentConfig = (key: string): AgentConfig | null => {
  return Agents[key] ?? null;
};

export const getAllAgentConfigs = (): AgentConfig[] => {
  return Object.values(Agents);
};
