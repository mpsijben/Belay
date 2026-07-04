import { describe, expect, it } from 'vitest';
import { ConfigError, DEFAULT_CONFIG, parseConfig } from '../../src/config.js';

describe('parseConfig', () => {
  it('returns defaults for an empty file', () => {
    const config = parseConfig('');
    expect(config).toEqual(DEFAULT_CONFIG);
    expect(config.eyes).toHaveLength(0);
  });

  it('parses a full config', () => {
    const config = parseConfig(`
lead = "claude-code"

[[eyes]]
lens = "security"
model = "gemini-flash"
tier = "fast"

[[eyes]]
lens = "architecture"
model = "claude-haiku"
tier = "deep"
command = ["claude-code-acp"]

[pacing]
cooldown_seconds = 30
min_new_lines = 20
max_interventions_per_turn = 3
exit_review_rounds = 1

[severity]
critical = "exit_review"

[policy]
deny = ["edit:**/*.env"]
escalate_on_open_critical = false

[budget]
max_eye_cost_usd_per_turn = 0.25

[report]
summary = false
log_path = "logs"

[triggers]
output_review_chars = 500

[timeouts]
cancel_seconds = 5
`);
    expect(config.lead).toBe('claude-code');
    expect(config.eyes).toEqual([
      { lens: 'security', model: 'gemini-flash', tier: 'fast' },
      { lens: 'architecture', model: 'claude-haiku', tier: 'deep', command: ['claude-code-acp'] },
    ]);
    expect(config.pacing).toEqual({
      cooldownSeconds: 30,
      minNewLines: 20,
      maxInterventionsPerTurn: 3,
      exitReviewRounds: 1,
    });
    expect(config.severity).toEqual({ info: 'annotate', warning: 'exit_review', critical: 'exit_review' });
    expect(config.policy.deny).toEqual(['edit:**/*.env']);
    expect(config.policy.escalateOnOpenCritical).toBe(false);
    expect(config.budget.maxEyeCostUsdPerTurn).toBe(0.25);
    expect(config.report).toEqual({ summary: false, logPath: 'logs' });
    expect(config.triggers.outputReviewChars).toBe(500);
    expect(config.timeouts.cancelSeconds).toBe(5);
    expect(config.timeouts.deepEyeSeconds).toBe(DEFAULT_CONFIG.timeouts.deepEyeSeconds);
  });

  it('parses the shipped example config', async () => {
    const { readFileSync } = await import('node:fs');
    const example = readFileSync(new URL('../../.belay.example.toml', import.meta.url), 'utf8');
    const config = parseConfig(example);
    expect(config.eyes.length).toBeGreaterThanOrEqual(2);
  });

  it('rejects a deep eye without a command, naming the key', () => {
    expect(() =>
      parseConfig(`
[[eyes]]
lens = "architecture"
model = "claude-haiku"
tier = "deep"
`),
    ).toThrow(/eyes\[0\]\.command is required for deep eyes/);
  });

  it('rejects invalid severity rungs with a clear message', () => {
    try {
      parseConfig('[severity]\ncritical = "explode"');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).problems.join()).toContain('severity.critical must be one of');
    }
  });

  it('collects multiple problems in one error', () => {
    try {
      parseConfig(`
[[eyes]]
tier = "warp"

[pacing]
cooldown_seconds = -1
`);
      expect.unreachable();
    } catch (err) {
      const problems = (err as ConfigError).problems;
      expect(problems.length).toBeGreaterThanOrEqual(3); // lens missing, model missing, tier invalid, cooldown negative
    }
  });

  it('reports TOML syntax errors as config errors', () => {
    expect(() => parseConfig('this is [not toml')).toThrow(ConfigError);
  });
});
