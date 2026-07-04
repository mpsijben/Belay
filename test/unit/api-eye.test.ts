import { describe, expect, it } from 'vitest';
import { FastEye, MODEL_ALIASES, resolveModel } from '../../src/eyes/providers/api.js';

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function fakeFetch(payload: object, captured: Captured[]): typeof fetch {
  return (async (url: unknown, init?: RequestInit) => {
    captured.push({
      url: String(url),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: JSON.parse(String(init?.body)),
    });
    return new Response(JSON.stringify(payload), { status: 200 });
  }) as typeof fetch;
}

const env = {
  ANTHROPIC_API_KEY: 'ant-key',
  OPENAI_API_KEY: 'oai-key',
  GEMINI_API_KEY: 'gem-key',
};

describe('resolveModel', () => {
  it('maps aliases to provider + pricing', () => {
    expect(resolveModel('claude-haiku')).toEqual(MODEL_ALIASES['claude-haiku']);
    expect(resolveModel('gemini-flash')!.provider).toBe('google');
    expect(resolveModel('gpt-mini')!.provider).toBe('openai');
  });

  it('infers providers from concrete model id prefixes', () => {
    expect(resolveModel('claude-sonnet-5').provider).toBe('anthropic');
    expect(resolveModel('gemini-3-flash').provider).toBe('google');
    expect(resolveModel('gpt-6-nano').provider).toBe('openai');
    expect(resolveModel('o4-mini').provider).toBe('openai');
  });

  it('rejects unknown model families with guidance', () => {
    expect(() => resolveModel('llama-tiny')).toThrow(/cannot infer provider/);
  });
});

describe('FastEye availability', () => {
  it('is unavailable without an API key and names the env var', () => {
    const eye = new FastEye('gemini-flash', { env: {} });
    expect(eye.available).toBe(false);
    expect(eye.missingKeyHint).toContain('GEMINI_API_KEY');
  });

  it('accepts GOOGLE_API_KEY as a fallback for gemini', () => {
    const eye = new FastEye('gemini-flash', { env: { GOOGLE_API_KEY: 'x' } });
    expect(eye.available).toBe(true);
  });
});

describe('FastEye request shapes', () => {
  it('anthropic: /v1/messages with x-api-key and anthropic-version', async () => {
    const captured: Captured[] = [];
    const eye = new FastEye('claude-haiku', {
      env,
      fetchFn: fakeFetch(
        { content: [{ type: 'text', text: 'NONE' }], usage: { input_tokens: 100, output_tokens: 5 } },
        captured,
      ),
    });
    const result = await eye.review('prompt text', { timeoutMs: 1000 });
    expect(captured[0]!.url).toBe('https://api.anthropic.com/v1/messages');
    expect(captured[0]!.headers['x-api-key']).toBe('ant-key');
    expect(captured[0]!.headers['anthropic-version']).toBe('2023-06-01');
    expect(captured[0]!.body.model).toBe('claude-haiku-4-5');
    expect(captured[0]!.body.messages).toEqual([{ role: 'user', content: 'prompt text' }]);
    expect(result.text).toBe('NONE');
    expect(result.inputTokens).toBe(100);
    // $1/MTok in + $5/MTok out
    expect(result.costUsd).toBeCloseTo(100e-6 * 1 + 5e-6 * 5, 10);
  });

  it('openai: /v1/chat/completions with bearer auth', async () => {
    const captured: Captured[] = [];
    const eye = new FastEye('gpt-mini', {
      env,
      fetchFn: fakeFetch(
        { choices: [{ message: { content: '[]' } }], usage: { prompt_tokens: 50, completion_tokens: 2 } },
        captured,
      ),
    });
    const result = await eye.review('p', { timeoutMs: 1000 });
    expect(captured[0]!.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(captured[0]!.headers.authorization).toBe('Bearer oai-key');
    expect(result.text).toBe('[]');
    expect(result.inputTokens).toBe(50);
  });

  it('google: generateContent with x-goog-api-key', async () => {
    const captured: Captured[] = [];
    const eye = new FastEye('gemini-flash', {
      env,
      fetchFn: fakeFetch(
        {
          candidates: [{ content: { parts: [{ text: 'NONE' }] } }],
          usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 3 },
        },
        captured,
      ),
    });
    const result = await eye.review('p', { timeoutMs: 1000 });
    expect(captured[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
    expect(captured[0]!.headers['x-goog-api-key']).toBe('gem-key');
    expect(result.text).toBe('NONE');
    expect(result.outputTokens).toBe(3);
  });

  it('throws with provider and status on HTTP errors', async () => {
    const eye = new FastEye('claude-haiku', {
      env,
      fetchFn: (async () => new Response('rate limited', { status: 429 })) as typeof fetch,
    });
    await expect(eye.review('p', { timeoutMs: 1000 })).rejects.toThrow(/anthropic API 429/);
  });

  it('throws without an API key', async () => {
    const eye = new FastEye('claude-haiku', { env: {} });
    await expect(eye.review('p', { timeoutMs: 1000 })).rejects.toThrow(/no API key/);
  });

  it('aborts on timeout', async () => {
    const eye = new FastEye('claude-haiku', {
      env,
      fetchFn: ((_url: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })) as typeof fetch,
    });
    await expect(eye.review('p', { timeoutMs: 20 })).rejects.toThrow();
  });
});
