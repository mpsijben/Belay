/**
 * `.belay.toml` loading and validation.
 *
 * Config is optional: with no file (or a file with no eyes) Belay stays a
 * glass pipe — the M0 behavior. Validation is strict and errors are worded
 * to name the exact key, because a supervisor that silently misreads its
 * config is worse than one that refuses to start.
 */

import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';

export type EyeTier = 'fast' | 'deep';

export interface EyeConfig {
  /** Lens name: a built-in from lenses/ or a project lens in .belay/lenses/. */
  lens: string;
  /** Model alias ("claude-haiku", "gemini-flash", "gpt-mini") or a concrete model id. */
  model: string;
  tier: EyeTier;
  /** Deep eyes only: the ACP agent command Belay spawns as its reviewer. */
  command?: string[];
}

export type Rung = 'annotate' | 'exit_review' | 'cancel';

export interface PacingConfig {
  cooldownSeconds: number;
  minNewLines: number;
  maxInterventionsPerTurn: number;
  exitReviewRounds: number;
}

export interface SeverityConfig {
  info: Rung;
  warning: Rung;
  critical: Rung;
}

export interface PolicyConfig {
  escalate: string[];
  deny: string[];
  escalateOnOpenCritical: boolean;
}

export interface BudgetConfig {
  maxEyeCostUsdPerTurn: number;
}

export interface ReportConfig {
  summary: boolean;
  logPath: string;
}

export interface TriggerConfig {
  /** Fallback trigger: review after this much streamed output without a tool call. */
  outputReviewChars: number;
}

export interface TimeoutConfig {
  fastEyeSeconds: number;
  deepEyeSeconds: number;
  /** Overall ceiling on one exit review (all rounds); the hold's auto-release. */
  exitReviewSeconds: number;
  /** How long to wait for a cancelled turn before degrading rung 3 → rung 2. */
  cancelSeconds: number;
}

export interface BelayConfig {
  lead?: string;
  eyes: EyeConfig[];
  pacing: PacingConfig;
  severity: SeverityConfig;
  /** Parsed and validated now; enforced by the Policy Gate at M3. */
  policy: PolicyConfig;
  budget: BudgetConfig;
  report: ReportConfig;
  triggers: TriggerConfig;
  timeouts: TimeoutConfig;
}

export const DEFAULT_CONFIG: BelayConfig = {
  eyes: [],
  pacing: {
    cooldownSeconds: 20,
    minNewLines: 15,
    maxInterventionsPerTurn: 5,
    exitReviewRounds: 2,
  },
  severity: {
    info: 'annotate',
    warning: 'exit_review',
    critical: 'cancel',
  },
  policy: {
    escalate: [],
    deny: [],
    escalateOnOpenCritical: true,
  },
  budget: {
    maxEyeCostUsdPerTurn: 0.1,
  },
  report: {
    summary: true,
    logPath: '.belay/sessions',
  },
  triggers: {
    outputReviewChars: 2000,
  },
  timeouts: {
    fastEyeSeconds: 20,
    deepEyeSeconds: 120,
    exitReviewSeconds: 300,
    cancelSeconds: 10,
  },
};

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid .belay.toml:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

const RUNGS: Rung[] = ['annotate', 'exit_review', 'cancel'];
const TIERS: EyeTier[] = ['fast', 'deep'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class Validator {
  readonly problems: string[] = [];

  string(value: unknown, key: string, fallback: string): string {
    if (value === undefined) return fallback;
    if (typeof value !== 'string') {
      this.problems.push(`${key} must be a string`);
      return fallback;
    }
    return value;
  }

  number(value: unknown, key: string, fallback: number): number {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      this.problems.push(`${key} must be a non-negative number`);
      return fallback;
    }
    return value;
  }

  boolean(value: unknown, key: string, fallback: boolean): boolean {
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') {
      this.problems.push(`${key} must be true or false`);
      return fallback;
    }
    return value;
  }

  stringArray(value: unknown, key: string, fallback: string[]): string[] {
    if (value === undefined) return fallback;
    if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
      this.problems.push(`${key} must be an array of strings`);
      return fallback;
    }
    return value as string[];
  }

  oneOf<T extends string>(value: unknown, key: string, allowed: readonly T[], fallback: T): T {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
      this.problems.push(`${key} must be one of: ${allowed.join(', ')}`);
      return fallback;
    }
    return value as T;
  }
}

export function parseConfig(tomlSource: string): BelayConfig {
  let raw: Record<string, unknown>;
  try {
    raw = parseToml(tomlSource);
  } catch (err) {
    throw new ConfigError([`TOML syntax error: ${(err as Error).message}`]);
  }

  const v = new Validator();
  const d = DEFAULT_CONFIG;

  const eyes: EyeConfig[] = [];
  if (raw.eyes !== undefined) {
    if (!Array.isArray(raw.eyes)) {
      v.problems.push('eyes must be an array of [[eyes]] tables');
    } else {
      raw.eyes.forEach((entry, i) => {
        if (!isRecord(entry)) {
          v.problems.push(`eyes[${i}] must be a table`);
          return;
        }
        const lens = v.string(entry.lens, `eyes[${i}].lens`, '');
        const model = v.string(entry.model, `eyes[${i}].model`, '');
        const tier = v.oneOf(entry.tier, `eyes[${i}].tier`, TIERS, 'fast');
        if (!lens) v.problems.push(`eyes[${i}].lens is required`);
        if (!model) v.problems.push(`eyes[${i}].model is required`);
        let command: string[] | undefined;
        if (entry.command !== undefined) {
          command = v.stringArray(entry.command, `eyes[${i}].command`, []);
          if (command.length === 0) command = undefined;
        }
        if (tier === 'deep' && !command) {
          v.problems.push(
            `eyes[${i}].command is required for deep eyes (the ACP agent command Belay spawns, e.g. ["claude-code-acp"])`,
          );
        }
        eyes.push({ lens, model, tier, ...(command ? { command } : {}) });
      });
    }
  }

  const pacing = isRecord(raw.pacing) ? raw.pacing : {};
  const severity = isRecord(raw.severity) ? raw.severity : {};
  const policy = isRecord(raw.policy) ? raw.policy : {};
  const budget = isRecord(raw.budget) ? raw.budget : {};
  const report = isRecord(raw.report) ? raw.report : {};
  const triggers = isRecord(raw.triggers) ? raw.triggers : {};
  const timeouts = isRecord(raw.timeouts) ? raw.timeouts : {};
  for (const key of ['pacing', 'severity', 'policy', 'budget', 'report', 'triggers', 'timeouts']) {
    if (raw[key] !== undefined && !isRecord(raw[key])) {
      v.problems.push(`${key} must be a table`);
    }
  }

  const config: BelayConfig = {
    ...(raw.lead !== undefined ? { lead: v.string(raw.lead, 'lead', '') } : {}),
    eyes,
    pacing: {
      cooldownSeconds: v.number(pacing.cooldown_seconds, 'pacing.cooldown_seconds', d.pacing.cooldownSeconds),
      minNewLines: v.number(pacing.min_new_lines, 'pacing.min_new_lines', d.pacing.minNewLines),
      maxInterventionsPerTurn: v.number(
        pacing.max_interventions_per_turn,
        'pacing.max_interventions_per_turn',
        d.pacing.maxInterventionsPerTurn,
      ),
      exitReviewRounds: v.number(pacing.exit_review_rounds, 'pacing.exit_review_rounds', d.pacing.exitReviewRounds),
    },
    severity: {
      info: v.oneOf(severity.info, 'severity.info', RUNGS, d.severity.info),
      warning: v.oneOf(severity.warning, 'severity.warning', RUNGS, d.severity.warning),
      critical: v.oneOf(severity.critical, 'severity.critical', RUNGS, d.severity.critical),
    },
    policy: {
      escalate: v.stringArray(policy.escalate, 'policy.escalate', d.policy.escalate),
      deny: v.stringArray(policy.deny, 'policy.deny', d.policy.deny),
      escalateOnOpenCritical: v.boolean(
        policy.escalate_on_open_critical,
        'policy.escalate_on_open_critical',
        d.policy.escalateOnOpenCritical,
      ),
    },
    budget: {
      maxEyeCostUsdPerTurn: v.number(
        budget.max_eye_cost_usd_per_turn,
        'budget.max_eye_cost_usd_per_turn',
        d.budget.maxEyeCostUsdPerTurn,
      ),
    },
    report: {
      summary: v.boolean(report.summary, 'report.summary', d.report.summary),
      logPath: v.string(report.log_path, 'report.log_path', d.report.logPath),
    },
    triggers: {
      outputReviewChars: v.number(
        triggers.output_review_chars,
        'triggers.output_review_chars',
        d.triggers.outputReviewChars,
      ),
    },
    timeouts: {
      fastEyeSeconds: v.number(timeouts.fast_eye_seconds, 'timeouts.fast_eye_seconds', d.timeouts.fastEyeSeconds),
      deepEyeSeconds: v.number(timeouts.deep_eye_seconds, 'timeouts.deep_eye_seconds', d.timeouts.deepEyeSeconds),
      exitReviewSeconds: v.number(
        timeouts.exit_review_seconds,
        'timeouts.exit_review_seconds',
        d.timeouts.exitReviewSeconds,
      ),
      cancelSeconds: v.number(timeouts.cancel_seconds, 'timeouts.cancel_seconds', d.timeouts.cancelSeconds),
    },
  };

  if (v.problems.length > 0) throw new ConfigError(v.problems);
  return config;
}

/** Load a config file, or return defaults (glass pipe) when path is null. */
export function loadConfig(path: string | null): BelayConfig {
  if (path === null) return DEFAULT_CONFIG;
  return parseConfig(readFileSync(path, 'utf8'));
}

/** Find .belay.toml in the working directory; null means "no supervision configured". */
export function findConfigFile(cwd: string = process.cwd()): string | null {
  const candidate = join(resolve(cwd), '.belay.toml');
  return existsSync(candidate) ? candidate : null;
}
