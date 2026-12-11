import { User } from '../db/models';
import { DEFAULT_MODEL_ID, isModelId } from '../config/models';
import { decryptSecret, encryptSecret, keyHint } from './secrets';

export interface AiSettings {
  modelId: string;
  /** Decrypted; only ever used server-side to call the AI provider */
  apiKey?: string;
  keyHint?: string;
}

// Chat, voice and uploads all ask for this, so keep it briefly in memory instead of hitting the DB each time.
const TTL_MS = 30_000;
const cache = new Map<string, { at: number; value: AiSettings }>();

export const invalidateAiSettings = (userId: string) => void cache.delete(userId);

export async function getAiSettings(userId: string): Promise<AiSettings> {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;

  const user = await User.findById(userId).select('+aiKeyEnc aiModel aiKeyHint').lean();
  const apiKey = user?.aiKeyEnc ? decryptSecret(user.aiKeyEnc) : undefined;
  const value: AiSettings = {
    modelId: isModelId(user?.aiModel) ? (user!.aiModel as string) : DEFAULT_MODEL_ID,
    ...(apiKey ? { apiKey, keyHint: user?.aiKeyHint ?? keyHint(apiKey) } : {}),
  };
  cache.set(userId, { at: Date.now(), value });
  if (cache.size > 2000) cache.delete(cache.keys().next().value!);
  return value;
}

export async function saveModel(userId: string, modelId: string): Promise<void> {
  await User.updateOne({ _id: userId }, { $set: { aiModel: modelId } });
  invalidateAiSettings(userId);
}

export async function saveApiKey(userId: string, apiKey: string): Promise<void> {
  await User.updateOne({ _id: userId }, { $set: { aiKeyEnc: encryptSecret(apiKey), aiKeyHint: keyHint(apiKey) } });
  invalidateAiSettings(userId);
}

export async function removeApiKey(userId: string): Promise<void> {
  await User.updateOne({ _id: userId }, { $unset: { aiKeyEnc: '', aiKeyHint: '' } });
  invalidateAiSettings(userId);
}
