import type { Tool } from '../types';
import { retrievalService } from '../../services/retrieval';

export const searchDocumentsTool: Tool = {
  name: 'search_documents',
  description:
    "Search the user's own uploaded files (PDFs, text files, notes). Use when the user refers to 'my document', " +
    "'the file/PDF I uploaded', 'the report', or asks something their uploads might answer. Returns the most " +
    'relevant passages with the file name. Do not use for general knowledge questions.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What to look for, phrased as keywords or a short question.' },
      top_k: { type: 'integer', description: 'Number of passages to return (default 5, max 8).' },
    },
    required: ['query'],
  },
  label: () => 'Searching your documents',
  async run(args, ctx) {
    const query = String(args.query ?? '').trim();
    if (!query) return { output: { error: 'query is required' } };
    const topK = Math.min(8, Math.max(1, Number(args.top_k) || 5));

    const results = await retrievalService.searchUserDocuments(ctx.userId, query, {
      conversationId: ctx.conversationId,
      topK,
      apiKey: ctx.apiKey,
    });
    if (results.length === 0) {
      return { output: { query, results: [], note: 'The user has no indexed documents yet.' } };
    }
    return {
      output: {
        query,
        results: results.map((r) => ({
          file: r.title ?? 'document',
          score: r.score,
          passage: r.chunk,
        })),
      },
      sources: Array.from(new Map(results.map((r) => [r.sourceId, r])).values()).map((r) => ({
        id: r.sourceId,
        title: r.title ?? 'Uploaded document',
        url: r.url,
        cite: 'always' as const,
      })),
    };
  },
};
