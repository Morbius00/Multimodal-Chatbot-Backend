import { z } from 'zod';
import dotenv from 'dotenv';

dotenv.config();

const envSchema = z.object({
  // Server Configuration
  PORT: z.string().default('3001').transform(Number),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),

  // Database
  MONGO_URL: z.string().default('mongodb://localhost:27017/multimodal-chat'),
  REDIS_URL: z.string().default('redis://localhost:6379'),

  // Google GenAI (free tier from https://aistudio.google.com/apikey)
  GOOGLE_GENAI_API_KEY: z.string().default('demo-key'),
  // Extra fallback models (provider ids, comma separated) appended after the built-in chain in
  // config/models.ts. Used when the user's chosen model and the safety net are all unavailable.
  GEMINI_MODELS: z.string().default('gemini-3.6-flash,gemini-flash-lite-latest'),
  // Model preselected for users who haven't chosen one: helium | hydrogen | neon | carbon
  AXORA_DEFAULT_MODEL: z.string().default('hydrogen'),
  // Secret for encrypting users' stored API keys. Falls back to the JWT secret.
  SETTINGS_ENCRYPTION_KEY: z.string().optional(),
  // Override the API endpoint (proxy, or a local mock in tests). Leave empty for Google's.
  GEMINI_BASE_URL: z.string().optional(),
  // If a model produces nothing for this long (and another model is available), give up on it and
  // fall through the chain. Guards against free-tier stalls/overload. 0 disables.
  GEMINI_FIRST_TOKEN_TIMEOUT_MS: z.string().default('8000').transform(Number),
  // Text-to-speech ("read aloud" / voice replies). Natural Gemini voices, free tier.
  // Verified against the deprecation page: the older 3.1 preview and 2.5 preview TTS models shut down Dec 18 2026.
  TTS_MODELS: z.string().default('gemini-3.8-flash-tts,gemini-3.8-flash-lite-tts'),
  TTS_VOICE: z.string().default('Kore'),
  // Max TTS requests per user per 15 minutes (each reply is read in a few short chunks)
  TTS_RATE_LIMIT: z.string().default('150').transform(Number),
  // If an answer that has started goes silent for this long (ms), finish it with what arrived instead of hanging.
  GEMINI_STREAM_IDLE_MS: z.string().default('20000').transform(Number),
  // Multiplies how long a failing model is skipped (1 = normal). The test suite shrinks it.
  GEMINI_COOLDOWN_SCALE: z.string().default('1').transform(Number),
  GEMINI_EMBEDDING_MODEL: z.string().default('gemini-embedding-001'),
  GEMINI_EMBEDDING_DIMS: z.string().default('768').transform(Number),
  // Max reasoning tokens for 2.5-series models (0 = off). Lower = faster.
  GEMINI_THINKING_BUDGET: z.string().default('1024').transform(Number),

  // Agent behaviour
  AGENT_MAX_STEPS: z.string().default('5').transform(Number),
  HISTORY_MAX_MESSAGES: z.string().default('30').transform(Number),
  HISTORY_MAX_CHARS: z.string().default('40000').transform(Number),

  // Optional free web-search upgrade (https://tavily.com - 1000 free searches/month).
  // Without it we fall back to DuckDuckGo, then Wikipedia (no keys needed).
  TAVILY_API_KEY: z.string().optional(),

  // Password-reset emails. Any SMTP works (free: Gmail app password, Brevo, Resend SMTP).
  // Without SMTP_HOST the reset link is printed in the server log instead (development only).
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.string().default('587').transform(Number),
  SMTP_SECURE: z.string().default('false').transform((v) => v === 'true'),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  MAIL_FROM: z.string().default('Axora <no-reply@axora.local>'),
  // Location features (OpenStreetMap, free, no key). Overridable for proxies/tests.
  GEO_NOMINATIM_URL: z.string().default('https://nominatim.openstreetmap.org'),
  GEO_OVERPASS_URLS: z.string().default('https://overpass-api.de/api/interpreter,https://overpass.kumi.systems/api/interpreter,https://overpass.private.coffee/api/interpreter'),
  // Max password-reset requests per IP per 15 minutes
  RESET_RATE_LIMIT: z.string().default('5').transform(Number),
  // Base URL of the web app used in email links when the request's Origin isn't an allowed frontend
  FRONTEND_URL: z.string().optional(),

  // Google OAuth
  GOOGLE_CLIENT_ID: z.string().optional(),

  // Object Storage
  OBJECT_STORE_BUCKET: z.string().default('multimodal-chat-files'),
  OBJECT_STORE_REGION: z.string().default('us-east-1'),
  AWS_ACCESS_KEY_ID: z.string().default('demo-key'),
  AWS_SECRET_ACCESS_KEY: z.string().default('demo-secret'),

  // Cloudinary Configuration
  CLOUDINARY_CLOUD_NAME: z.string().optional(),
  CLOUDINARY_API_KEY: z.string().optional(),
  CLOUDINARY_API_SECRET: z.string().optional(),

  // JWT Configuration
  JWT_PUBLIC_KEY: z.string().default('demo-public-key'),
  JWT_AUDIENCE: z.string().default('assessli-app'),
  JWT_ISSUER: z.string().default('assessli-auth'),

  // Optional
  OPENAI_API_KEY: z.string().optional(),

  // Logging
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
});

export const env = envSchema.parse(process.env);

export type Env = z.infer<typeof envSchema>;
