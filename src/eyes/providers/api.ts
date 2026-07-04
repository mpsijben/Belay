/**
 * Fast eyes: thin direct-API clients for small, fast models — deliberately
 * raw HTTP (fetch), not provider SDKs. Belay's design rule is "no provider
 * wrappers": three vendors, one uniform call shape, injectable fetch for
 * deterministic tests. Cross-vendor is the point — the highest-value eye
 * runs a different model family than the lead.
 */

export type Provider = 'anthropic' | 'openai' | 'google';

export interface ModelSpec {
  provider: Provider;
  /** Concrete model id sent to the API. */
  id: string;
  /** USD per million tokens; unknown models log tokens with cost 0. */
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
}

/**
 * Friendly aliases for the .belay.toml `model` key. Prices are best-effort
 * constants used for budget enforcement and the session log — Anthropic's
 * from the current price sheet, others approximate.
 */
export const MODEL_ALIASES: Record<string, ModelSpec> = {
  'claude-haiku': { provider: 'anthropic', id: 'claude-haiku-4-5', inputUsdPerMTok: 1, outputUsdPerMTok: 5 },
  'gemini-flash': { provider: 'google', id: 'gemini-2.5-flash', inputUsdPerMTok: 0.3, outputUsdPerMTok: 2.5 },
  'gpt-mini': { provider: 'openai', id: 'gpt-5-mini', inputUsdPerMTok: 0.25, outputUsdPerMTok: 2 },
};

/** Resolve an alias or concrete model id to a provider + pricing spec. */
export function resolveModel(model: string): ModelSpec {
  const alias = MODEL_ALIASES[model];
  if (alias) return alias;
  if (model.startsWith('claude')) return { provider: 'anthropic', id: model, inputUsdPerMTok: 0, outputUsdPerMTok: 0 };
  if (model.startsWith('gemini')) return { provider: 'google', id: model, inputUsdPerMTok: 0, outputUsdPerMTok: 0 };
  if (/^(gpt|o\d)/.test(model)) return { provider: 'openai', id: model, inputUsdPerMTok: 0, outputUsdPerMTok: 0 };
  throw new Error(
    `cannot infer provider for eye model "${model}" — use an alias (${Object.keys(MODEL_ALIASES).join(', ')}) or a model id starting with claude/gemini/gpt`,
  );
}

const API_KEY_ENV: Record<Provider, string[]> = {
  anthropic: ['ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  google: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
};

const DEFAULT_BASE_URL: Record<Provider, string> = {
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com',
  google: 'https://generativelanguage.googleapis.com',
};

export interface EyeCallResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  model: string;
  ms: number;
}

export interface FastEyeOptions {
  /** Injectable for tests; defaults to global fetch. */
  fetchFn?: typeof fetch;
  /** Injectable for tests; defaults to process.env. */
  env?: Record<string, string | undefined>;
  baseUrls?: Partial<Record<Provider, string>>;
  maxOutputTokens?: number;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export class FastEye {
  readonly spec: ModelSpec;
  private readonly fetchFn: typeof fetch;
  private readonly env: Record<string, string | undefined>;
  private readonly baseUrl: string;
  private readonly maxOutputTokens: number;

  constructor(model: string, options: FastEyeOptions = {}) {
    this.spec = resolveModel(model);
    this.fetchFn = options.fetchFn ?? fetch;
    this.env = options.env ?? process.env;
    this.baseUrl = options.baseUrls?.[this.spec.provider] ?? DEFAULT_BASE_URL[this.spec.provider];
    this.maxOutputTokens = options.maxOutputTokens ?? 1024;
  }

  private apiKey(): string | undefined {
    for (const name of API_KEY_ENV[this.spec.provider]) {
      const value = this.env[name];
      if (value) return value;
    }
    return undefined;
  }

  /** False when no API key is configured; the eye then stands down (fail open). */
  get available(): boolean {
    return this.apiKey() !== undefined;
  }

  /** Which env var would make this eye available (for the startup warning). */
  get missingKeyHint(): string {
    return API_KEY_ENV[this.spec.provider].join(' or ');
  }

  async review(prompt: string, options: { timeoutMs: number }): Promise<EyeCallResult> {
    const key = this.apiKey();
    if (key === undefined) {
      throw new Error(`no API key for ${this.spec.provider} eye (set ${this.missingKeyHint})`);
    }
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    try {
      const { url, headers, body } = this.buildRequest(key, prompt);
      const response = await this.fetchFn(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 300);
        throw new Error(`${this.spec.provider} API ${response.status}: ${detail}`);
      }
      const payload = (await response.json()) as Record<string, unknown>;
      const { text, inputTokens, outputTokens } = this.parseResponse(payload);
      return {
        text,
        inputTokens,
        outputTokens,
        costUsd:
          (inputTokens / 1e6) * this.spec.inputUsdPerMTok + (outputTokens / 1e6) * this.spec.outputUsdPerMTok,
        model: this.spec.id,
        ms: Date.now() - started,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private buildRequest(key: string, prompt: string): { url: string; headers: Record<string, string>; body: unknown } {
    switch (this.spec.provider) {
      case 'anthropic':
        return {
          url: `${this.baseUrl}/v1/messages`,
          headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
          body: {
            model: this.spec.id,
            max_tokens: this.maxOutputTokens,
            messages: [{ role: 'user', content: prompt }],
          },
        };
      case 'openai':
        return {
          url: `${this.baseUrl}/v1/chat/completions`,
          headers: { authorization: `Bearer ${key}` },
          body: {
            model: this.spec.id,
            max_completion_tokens: this.maxOutputTokens,
            messages: [{ role: 'user', content: prompt }],
          },
        };
      case 'google':
        return {
          url: `${this.baseUrl}/v1beta/models/${this.spec.id}:generateContent`,
          headers: { 'x-goog-api-key': key },
          body: {
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: { maxOutputTokens: this.maxOutputTokens },
          },
        };
    }
  }

  private parseResponse(payload: Record<string, unknown>): {
    text: string;
    inputTokens: number;
    outputTokens: number;
  } {
    switch (this.spec.provider) {
      case 'anthropic': {
        const content = Array.isArray(payload.content) ? payload.content : [];
        const text = content
          .filter((b): b is { type: string; text: string } => typeof (b as { text?: unknown })?.text === 'string')
          .map((b) => b.text)
          .join('');
        const usage = (payload.usage ?? {}) as Record<string, unknown>;
        return { text, inputTokens: num(usage.input_tokens), outputTokens: num(usage.output_tokens) };
      }
      case 'openai': {
        const choices = Array.isArray(payload.choices) ? payload.choices : [];
        const first = choices[0] as { message?: { content?: unknown } } | undefined;
        const text = typeof first?.message?.content === 'string' ? first.message.content : '';
        const usage = (payload.usage ?? {}) as Record<string, unknown>;
        return { text, inputTokens: num(usage.prompt_tokens), outputTokens: num(usage.completion_tokens) };
      }
      case 'google': {
        const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
        const first = candidates[0] as { content?: { parts?: unknown } } | undefined;
        const parts = Array.isArray(first?.content?.parts) ? first.content.parts : [];
        const text = parts
          .filter((p): p is { text: string } => typeof (p as { text?: unknown })?.text === 'string')
          .map((p) => p.text)
          .join('');
        const usage = (payload.usageMetadata ?? {}) as Record<string, unknown>;
        return { text, inputTokens: num(usage.promptTokenCount), outputTokens: num(usage.candidatesTokenCount) };
      }
    }
  }
}
