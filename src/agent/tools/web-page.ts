import pdfParse from 'pdf-parse';
import type { Tool } from '../types';
import { safeFetch } from './safe-fetch';
import { htmlToText } from './html-text';

const DEFAULT_CHARS = 8_000;
const MAX_CHARS = 20_000;

export const readWebpageTool: Tool = {
  name: 'read_webpage',
  description:
    'Fetch a web page or PDF by URL and return its readable text. Use when the user gives you a link, or ' +
    'after web_search when the snippet is not enough. For long pages, use `offset` to continue reading.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Full http(s) URL.' },
      offset: { type: 'integer', description: 'Character offset to start from (for long pages). Default 0.' },
      max_chars: { type: 'integer', description: `Max characters to return (default ${DEFAULT_CHARS}, max ${MAX_CHARS}).` },
    },
    required: ['url'],
  },
  label: (a) => {
    try {
      return `Reading ${new URL(String(a.url)).hostname}`;
    } catch {
      return 'Reading page';
    }
  },
  async run(args, ctx) {
    const url = String(args.url ?? '');
    const offset = Math.max(0, Number(args.offset) || 0);
    const maxChars = Math.min(MAX_CHARS, Math.max(500, Number(args.max_chars) || DEFAULT_CHARS));

    try {
      const res = await safeFetch(url, {
        signal: ctx.signal,
        maxBytes: 5_000_000,
        timeoutMs: 12_000,
      });
      if (res.status >= 400) return { output: { url, error: `The page returned HTTP ${res.status}` } };

      let title = '';
      let text = '';
      const type = res.contentType;
      if (type.includes('application/pdf')) {
        text = (await pdfParse(res.body)).text ?? '';
      } else if (type.includes('html') || type === '') {
        ({ title, text } = htmlToText(res.body.toString('utf8')));
      } else if (type.startsWith('text/') || type.includes('json') || type.includes('xml')) {
        text = res.body.toString('utf8');
      } else {
        return { output: { url, error: `Unsupported content type: ${type}` } };
      }

      text = text.trim();
      if (!text) return { output: { url: res.finalUrl, error: 'No readable text found (the page may need JavaScript).' } };

      const slice = text.slice(offset, offset + maxChars);
      const more = offset + maxChars < text.length;
      return {
        output: {
          url: res.finalUrl,
          title,
          total_chars: text.length,
          offset,
          content: slice,
          ...(more ? { note: `Truncated. Call again with offset=${offset + maxChars} to continue.` } : {}),
        },
        sources: [{ id: res.finalUrl, title: title || new URL(res.finalUrl).hostname, url: res.finalUrl, cite: 'always' }],
      };
    } catch (err) {
      return { output: { url, error: (err as Error).message } };
    }
  },
};
