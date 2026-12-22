import dotenv from 'dotenv';
import path from 'path';

// Resolve .env relative to the project root regardless of working directory.
dotenv.config({ path: path.resolve(__dirname, '..', '..', '.env') });

/**
 * Reads a required environment variable, throwing if it is missing.
 */
function required(key: string): string {
  const value = process.env[key];
  if (value === undefined || value === '') {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

/**
 * Reads an optional environment variable with a fallback default.
 */
function optional(key: string, fallback: string): string {
  const value = process.env[key];
  return value === undefined || value === '' ? fallback : value;
}

const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export const env = {
  nodeEnv: optional('NODE_ENV', 'development'),
  port: parseInt(optional('PORT', '5000'), 10),
  mongoUri: required('MONGO_URI'),
  jwt: {
    secret: required('JWT_SECRET'),
    expiresIn: optional('JWT_EXPIRES_IN', '7d'),
  },
  clientUrl: optional('CLIENT_URL', 'http://localhost:4200'),
  /**
   * AI agent configuration (Google Gemini via the official @google/genai SDK).
   * The API key is intentionally optional so the server boots without it;
   * the agent endpoint returns 503 when unset.
   */
  ai: {
    apiKey: (process.env['GEMINI_API_KEY'] ?? '').trim(),
    model: resolveGeminiModel(),
    // Hard cap on tool-calling rounds per request to bound cost and prevent loops.
    maxToolRounds: parseInt(optional('AGENT_MAX_TOOL_ROUNDS', '3'), 10),
    // Per-request provider timeout (ms) so a hung call cannot stall the chat.
    timeoutMs: parseInt(optional('GEMINI_TIMEOUT_MS', '30000'), 10),
  },
};

/**
 * Reads GEMINI_MODEL, rejecting names the Gemini API cannot serve (e.g. a
 * leftover OpenAI model such as `gpt-4o-mini`, which makes every chat 404 →
 * 502). Falls back to the default with a startup warning instead.
 */
function resolveGeminiModel(): string {
  const configured = optional('GEMINI_MODEL', DEFAULT_GEMINI_MODEL)
    .trim()
    .replace(/^models\//, '');
  if (/^(gemini|gemma)-[a-z0-9.-]+$/i.test(configured)) {
    return configured;
  }
  console.warn(
    `[env] GEMINI_MODEL="${configured}" is not a Gemini model; using "${DEFAULT_GEMINI_MODEL}".`
  );
  return DEFAULT_GEMINI_MODEL;
}

export const isProduction = env.nodeEnv === 'production';

/** True only when an AI provider key is configured. */
export const isAiConfigured = env.ai.apiKey !== '';
