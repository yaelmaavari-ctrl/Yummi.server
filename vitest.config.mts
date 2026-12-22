import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Placeholders so tests never depend on (or leak) real secrets from .env.
    // dotenv does not override variables that are already set.
    env: {
      NODE_ENV: 'test',
      MONGO_URI: 'mongodb://127.0.0.1:27017/yummi-test',
      JWT_SECRET: 'test-jwt-secret',
      GEMINI_API_KEY: 'AIzaSyTEST_fake_key_0123456789abcdef',
      GEMINI_MODEL: 'gemini-3.5-flash-lite',
      AGENT_MAX_TOOL_ROUNDS: '3',
    },
  },
});
