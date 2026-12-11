import { Router } from 'express';
import { z } from 'zod';
import { authMiddleware, AuthenticatedRequest } from '../auth/jwt';
import { DEFAULT_MODEL_ID, isModelId, publicCatalog } from '../config/models';
import { logger } from '../utils/logger';
import { verifyApiKey } from '../services/llm.google';
import { getAiSettings, removeApiKey, saveApiKey, saveModel } from '../services/user-settings';

const router = Router();

// Few attempts per user: otherwise "save key" would double as a key-checking oracle.
const attempts = new Map<string, number[]>();
function tooManyKeyAttempts(userId: string): boolean {
  const now = Date.now();
  const recent = (attempts.get(userId) ?? []).filter((t) => now - t < 15 * 60 * 1000);
  recent.push(now);
  attempts.set(userId, recent);
  return recent.length > 8;
}

async function view(userId: string) {
  const s = await getAiSettings(userId);
  return {
    model: s.modelId,
    defaultModel: DEFAULT_MODEL_ID,
    usingOwnKey: !!s.apiKey,
    keyHint: s.keyHint ?? null, // e.g. "AIza…x9Zq". The key itself is never returned.
    models: publicCatalog(),
  };
}

// GET /api/settings
router.get('/', authMiddleware, async (req: AuthenticatedRequest, res) => {
  try {
    res.json(await view(req.user!.sub));
  } catch (error) {
    logger.error({ error }, 'Failed to load settings');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/settings/model  { model }
router.put('/model', authMiddleware, async (req: AuthenticatedRequest, res) => {
  const parsed = z.object({ model: z.string() }).safeParse(req.body);
  if (!parsed.success || !isModelId(parsed.data.model)) {
    res.status(400).json({ error: 'Invalid model', message: 'Please choose one of the available models.' });
    return;
  }
  try {
    await saveModel(req.user!.sub, parsed.data.model);
    res.json(await view(req.user!.sub));
  } catch (error) {
    logger.error({ error }, 'Failed to save model');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/settings/api-key  { apiKey }: verified with the provider, then stored encrypted
router.put('/api-key', authMiddleware, async (req: AuthenticatedRequest, res) => {
  const parsed = z.object({ apiKey: z.string().trim().min(20).max(200).regex(/^[A-Za-z0-9_\-]+$/) }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid key', message: "That doesn't look like an API key. Copy it again from Google AI Studio." });
    return;
  }
  const userId = req.user!.sub;
  if (tooManyKeyAttempts(userId)) {
    res.status(429).json({ error: 'Too many requests', message: 'Too many attempts. Please wait a few minutes and try again.' });
    return;
  }
  try {
    if (!(await verifyApiKey(parsed.data.apiKey))) {
      res.status(400).json({ error: 'Key rejected', message: 'That API key was rejected. Check that you copied it correctly and that it is enabled.' });
      return;
    }
    await saveApiKey(userId, parsed.data.apiKey);
    logger.info({ userId }, 'User saved their own API key'); // never log the key
    res.json(await view(userId));
  } catch (error) {
    logger.error({ message: (error as Error).message }, 'Could not verify API key');
    res.status(503).json({ error: 'Could not verify', message: "We couldn't reach the AI service to check that key. Please try again in a moment." });
  }
});

// DELETE /api/settings/api-key: go back to the shared key
router.delete('/api-key', authMiddleware, async (req: AuthenticatedRequest, res) => {
  try {
    await removeApiKey(req.user!.sub);
    res.json(await view(req.user!.sub));
  } catch (error) {
    logger.error({ error }, 'Failed to remove key');
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
