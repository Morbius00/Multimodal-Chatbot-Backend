import crypto from 'node:crypto';
import { env } from '../config/env';

/**
 * AES-256-GCM encryption for secrets stored in the database (users' own API keys), so a database leak
 * doesn't expose them. The key is derived from SETTINGS_ENCRYPTION_KEY (preferred) or the JWT secret.
 * Changing that secret makes stored keys unreadable: users simply re-enter them.
 */
const secret = () => crypto.createHash('sha256').update(`axora-settings:${env.SETTINGS_ENCRYPTION_KEY ?? env.JWT_PUBLIC_KEY}`).digest();

export function encryptSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secret(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
}

/** Returns undefined if the value was tampered with or encrypted under a different secret. */
export function decryptSecret(blob: string): string | undefined {
  try {
    const [iv, tag, data] = blob.split('.').map((p) => Buffer.from(p, 'base64url'));
    if (!iv || !tag || !data) return undefined;
    const decipher = crypto.createDecipheriv('aes-256-gcm', secret(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}

/** "AIza…x9Zq": enough to recognise the key, nothing that helps use it. */
export function keyHint(key: string): string {
  return key.length > 8 ? `${key.slice(0, 4)}…${key.slice(-4)}` : '••••';
}
