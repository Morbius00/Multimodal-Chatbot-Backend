import { Router } from 'express';
import { z } from 'zod';
import { authMiddleware, AuthenticatedRequest } from '../auth/jwt';
import { env } from '../config/env';
import { logger } from '../utils/logger';
import { MAX_TTS_CHARS, synthesize, TtsError } from '../services/tts';
import { getAiSettings } from '../services/user-settings';

const router = Router();

const TtsSchema = z.object({
  text: z.string().min(1).max(MAX_TTS_CHARS * 2),
  voice: z.string().max(30).optional(),
});

// Per-user sliding window so reading long replies can't burn the shared free quota
const hits = new Map<string, number[]>();
function overLimit(userId: string): boolean {
  const now = Date.now();
  const recent = (hits.get(userId) ?? []).filter((t) => now - t < 15 * 60 * 1000);
  recent.push(now);
  hits.set(userId, recent);
  return recent.length > env.TTS_RATE_LIMIT;
}

// POST /api/tts - returns audio/wav for a short piece of text
router.post('/', authMiddleware, async (req: AuthenticatedRequest, res) => {
  try {
    const { text, voice } = TtsSchema.parse(req.body);
    if (!req.user) {
      res.status(401).json({ error: 'User not authenticated' });
      return;
    }
    if (overLimit(req.user.sub)) {
      res.status(429).json({ error: 'Too many requests', message: 'Voice limit reached for now. Please try again in a few minutes.' });
      return;
    }
    const { apiKey } = await getAiSettings(req.user.sub);
    const { wav, model, cached } = await synthesize(text, voice, apiKey);
    res.set({ 'Content-Type': 'audio/wav', 'Content-Length': String(wav.length), 'Cache-Control': 'private, max-age=3600', 'X-TTS-Model': model, 'X-TTS-Cached': String(cached) });
    res.send(wav);
  } catch (error) {
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: 'Invalid request data', message: 'Text is required.', details: error.errors });
      return;
    }
    if (error instanceof TtsError) {
      res.status(503).json({ error: 'TTS unavailable', message: error.message });
      return;
    }
    logger.error({ error }, 'TTS failed');
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
