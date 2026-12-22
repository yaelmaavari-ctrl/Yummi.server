import { afterEach, describe, expect, it, vi } from 'vitest';

async function loadModel(value: string): Promise<string> {
  vi.resetModules();
  vi.stubEnv('GEMINI_MODEL', value);
  const { env } = await import('../src/config/env');
  return env.ai.model;
}

describe('GEMINI_MODEL resolution', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('defaults to gemini-3.5-flash-lite when unset', async () => {
    expect(await loadModel('')).toBe('gemini-3.5-flash-lite');
  });

  it('accepts Gemini and Gemma model names (with or without "models/")', async () => {
    expect(await loadModel('gemini-2.5-flash')).toBe('gemini-2.5-flash');
    expect(await loadModel('models/gemini-3.5-flash')).toBe('gemini-3.5-flash');
    expect(await loadModel(' gemma-3-27b-it ')).toBe('gemma-3-27b-it');
  });

  it('rejects a leftover OpenAI model and falls back with a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(await loadModel('gpt-4o-mini')).toBe('gemini-3.5-flash-lite');
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('"gpt-4o-mini" is not a Gemini model')
    );
  });

  it('rejects malformed names', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await loadModel('gemini 3.5 flash')).toBe('gemini-3.5-flash-lite');
    expect(await loadModel('llama-3.1-8b-instant')).toBe('gemini-3.5-flash-lite');
  });
});
