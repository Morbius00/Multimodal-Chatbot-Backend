import { env } from '../../config/env';
import { logger } from '../../utils/logger';
import type { Tool, Source } from '../types';
import { BROWSER_UA } from './safe-fetch';
import { decodeEntities, stripTags } from './html-text';

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

async function tavily(query: string, n: number, signal?: AbortSignal): Promise<SearchHit[]> {
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.TAVILY_API_KEY}` },
    body: JSON.stringify({ query, max_results: n, search_depth: 'basic', include_answer: false }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Tavily ${res.status}`);
  const data = (await res.json()) as { results?: Array<{ title: string; url: string; content: string }> };
  return (data.results ?? []).map((r) => ({ title: r.title, url: r.url, snippet: r.content.slice(0, 400) }));
}

/** Pull the real target out of DuckDuckGo's redirect link. */
function unwrapDdg(href: string): string {
  const decoded = decodeEntities(href);
  const full = decoded.startsWith('//') ? `https:${decoded}` : decoded;
  try {
    const u = new URL(full);
    const target = u.searchParams.get('uddg');
    return target ? target : full;
  } catch {
    return full;
  }
}

export function parseDdg(html: string): SearchHit[] {
  const hits: SearchHit[] = [];
  for (const block of html.split(/(?=<div class="[^"]*\bresult\b[^"]*")/).slice(1)) {
    if (block.includes('result--ad')) continue;
    const a = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!a) continue;
    const snippet = /<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/i.exec(block)?.[1] ?? '';
    const url = unwrapDdg(a[1]!);
    if (!/^https?:\/\//.test(url)) continue;
    hits.push({ title: stripTags(a[2]!), url, snippet: stripTags(snippet) });
  }
  return hits;
}

async function duckduckgo(query: string, n: number, signal?: AbortSignal): Promise<SearchHit[]> {
  const res = await fetch('https://html.duckduckgo.com/html/', {
    method: 'POST',
    headers: {
      'User-Agent': BROWSER_UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'text/html',
    },
    body: new URLSearchParams({ q: query }).toString(),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`DuckDuckGo ${res.status}`);
  const hits = parseDdg(await res.text());
  if (hits.length === 0) throw new Error('DuckDuckGo returned no parseable results (possibly rate limited)');
  return hits.slice(0, n);
}

async function wikipedia(query: string, n: number, signal?: AbortSignal): Promise<SearchHit[]> {
  const params = new URLSearchParams({
    action: 'query', list: 'search', srsearch: query, format: 'json', srlimit: String(n), utf8: '1',
  });
  const res = await fetch(`https://en.wikipedia.org/w/api.php?${params}`, {
    headers: { 'User-Agent': 'AxoraBot/2.0 (chat assistant)' },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`Wikipedia ${res.status}`);
  const data = (await res.json()) as { query?: { search?: Array<{ title: string; snippet: string }> } };
  return (data.query?.search ?? []).map((r) => ({
    title: r.title,
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(r.title.replace(/ /g, '_'))}`,
    snippet: stripTags(r.snippet),
  }));
}

export async function searchWeb(
  query: string,
  n = 5,
  signal?: AbortSignal
): Promise<{ provider: string; hits: SearchHit[] }> {
  const providers: Array<[string, () => Promise<SearchHit[]>]> = [];
  if (env.TAVILY_API_KEY) providers.push(['tavily', () => tavily(query, n, signal)]);
  providers.push(['duckduckgo', () => duckduckgo(query, n, signal)]);
  providers.push(['wikipedia', () => wikipedia(query, n, signal)]);

  let lastErr: unknown;
  for (const [name, fn] of providers) {
    try {
      const hits = await fn();
      if (hits.length > 0) return { provider: name, hits };
    } catch (err) {
      lastErr = err;
      logger.warn({ provider: name, message: (err as Error).message }, 'Search provider failed, trying next');
    }
  }
  throw new Error(`All search providers failed${lastErr ? `: ${(lastErr as Error).message}` : ''}`);
}

export const webSearchTool: Tool = {
  name: 'web_search',
  description:
    'Search the web. Use for anything recent or changeable (news, prices, releases, sports, scores, weather, ' +
    'laws, "latest"/"current"/"today"), for facts you are not sure about, and for anything after your training ' +
    'data. Do NOT use for greetings, opinions, creative writing, or stable general knowledge you already know. ' +
    'Returns titles, URLs and snippets; call read_webpage on the best result when you need details.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'A focused search query (keywords, not a full sentence).' },
    },
    required: ['query'],
  },
  label: (a) => `Searching the web for "${String(a.query ?? '').slice(0, 60)}"`,
  async run(args, ctx) {
    const query = String(args.query ?? '').trim();
    if (!query) return { output: { error: 'query is required' } };
    try {
      const { provider, hits } = await searchWeb(query, 6, ctx.signal);
      const sources: Source[] = hits.map((h) => ({ id: h.url, title: h.title, url: h.url, cite: 'if-linked' }));
      return { output: { query, provider, results: hits }, sources };
    } catch (err) {
      return { output: { query, error: (err as Error).message } };
    }
  },
};
