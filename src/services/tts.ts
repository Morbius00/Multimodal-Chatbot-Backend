import crypto from 'node:crypto';
import { env } from '../config/env';
import { logger } from '../utils/logger';
import { getLLM } from './llm.google';

export const VOICES = new Set([
  'Zephyr', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Leda', 'Orus', 'Aoede', 'Callirrhoe', 'Autonoe',
  'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina', 'Erinome', 'Algenib', 'Rasalgethi',
  'Laomedeia', 'Achernar', 'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi',
  'Vindemiatrix', 'Sadachbia', 'Sadaltager', 'Sulafat',
]);

export const MAX_TTS_CHARS = 1500;

/** Make markdown pleasant to hear: no symbols read aloud, no code dumps, no URLs spelled out. */
export function cleanForSpeech(text: string): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, ' (code omitted) ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' link ')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/^\s*[-*+•]\s+/gm, '')
    .replace(/^\s*\|?[\s:|-]{3,}\|?\s*$/gm, ' ') // table separator rows
    .replace(/\|/g, ', ')
    .replace(/(\*\*|__|\*|_|~~)/g, '')
    .replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
    .replace(/\s*\n\s*/g, '. ')
    .replace(/\.\s*\./g, '.')
    .replace(/[#>~]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  // Only symbols left (e.g. "** ##"): nothing worth speaking
  return /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : '';
}

/** Gemini returns headerless 16-bit little-endian PCM (24 kHz mono); browsers need a WAV container. */
export function pcmToWav(pcm: Buffer, sampleRate = 24000, channels = 1): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function toWav(data: Buffer, mimeType: string): Buffer {
  if (mimeType.toLowerCase().includes('wav') || data.subarray(0, 4).toString() === 'RIFF') return data;
  const rate = Number(/rate=(\d+)/i.exec(mimeType)?.[1] ?? 24000);
  return pcmToWav(data, rate);
}

const cache = new Map<string, Buffer>();
const CACHE_MAX = 60;
const cooldownUntil = new Map<string, number>();

export class TtsError extends Error {}

export async function synthesize(rawText: string, voice = env.TTS_VOICE, apiKey?: string): Promise<{ wav: Buffer; model: string; cached: boolean }> {
  const text = cleanForSpeech(rawText).slice(0, MAX_TTS_CHARS);
  if (!text) throw new TtsError('Nothing to read aloud');
  const useVoice = VOICES.has(voice) ? voice : env.TTS_VOICE;

  const key = crypto.createHash('sha1').update(`${useVoice}\n${text}`).digest('hex');
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit); // refresh LRU position
    return { wav: hit, model: 'cache', cached: true };
  }

  const models = env.TTS_MODELS.split(',').map((m) => m.trim()).filter(Boolean);
  const now = Date.now();
  const ordered = [...models.filter((m) => (cooldownUntil.get(m) ?? 0) <= now), ...models.filter((m) => (cooldownUntil.get(m) ?? 0) > now)];

  let lastError: unknown;
  for (const model of ordered) {
    try {
      const { data, mimeType } = await getLLM(apiKey).speak(model, text, useVoice);
      const wav = toWav(data, mimeType);
      cache.set(key, wav);
      if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
      return { wav, model, cached: false };
    } catch (error) {
      lastError = error;
      cooldownUntil.set(model, Date.now() + 60_000);
      logger.warn({ model, message: (error as Error).message?.slice(0, 200) }, 'TTS model failed, trying next');
    }
  }
  throw new TtsError(`Text-to-speech is unavailable right now${lastError ? '' : ''}`);
}
