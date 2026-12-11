import { env } from './env';

/** Trim spaces and trailing slashes so "http://localhost:3000/ " matches a browser's Origin header. */
export const normalizeOrigin = (o: string) => o.trim().replace(/\/+$/, '');

const configured = (process.env.ALLOWED_ORIGINS ?? '')
  .split(',')
  .map(normalizeOrigin)
  .filter(Boolean);
if (configured.length === 0) configured.push('http://localhost:3000');

export const allowedOrigins: readonly string[] = configured;

const isLocalOrigin = (o: string) => /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);

/** Localhost is always allowed outside production so any dev port works. */
export function isAllowedOrigin(origin: string): boolean {
  const o = normalizeOrigin(origin);
  return allowedOrigins.includes(o) || (env.NODE_ENV !== 'production' && isLocalOrigin(o));
}

/**
 * Where links in emails should point. Uses the caller's Origin only if it is an allowed
 * frontend, so an attacker can't get a victim emailed a reset link to a site they control.
 */
export function frontendBaseUrl(requestOrigin?: string): string {
  if (requestOrigin && isAllowedOrigin(requestOrigin)) return normalizeOrigin(requestOrigin);
  if (env.FRONTEND_URL) return normalizeOrigin(env.FRONTEND_URL);
  const publicOrigin = allowedOrigins.find((o) => !isLocalOrigin(o));
  return publicOrigin ?? allowedOrigins[0]!;
}
