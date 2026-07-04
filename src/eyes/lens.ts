/**
 * Lenses: narrow attention instructions for eyes.
 *
 * A lens is a data file, not code — the prompt text is the tuned asset
 * (ported from Lion, where it was iterated against the LLM-reviewer failure
 * mode of burying one real issue under ten nitpicks). Built-ins ship in
 * lenses/; projects can add or override in .belay/lenses/.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseToml } from 'smol-toml';

export interface Lens {
  name: string;
  /** What to look for — and nothing else. */
  focus: string;
  /** The explicit bar a finding must clear; the anti-nitpick clause. */
  severityFilter: string;
}

export interface EyeContext {
  /** What the eye is looking at. */
  kind: 'plan' | 'diff' | 'output' | 'exit';
  /** The material under review, already formatted for the prompt. */
  body: string;
}

const CONTEXT_LABEL: Record<EyeContext['kind'], string> = {
  plan: "the agent's published plan — its intent, before code exists",
  diff: 'a completed file edit (diff) the agent just made',
  output: "a window of the agent's streamed output",
  exit: "the agent's complete turn, about to be shown to the user",
};

/** Directory of the built-in lens data files shipped with the package. */
export function builtinLensDir(): string {
  return fileURLToPath(new URL('../../lenses/', import.meta.url));
}

function loadLensFile(path: string): Lens {
  const raw = parseToml(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const name = raw.name;
  const focus = raw.focus;
  const severityFilter = raw.severity_filter;
  if (typeof name !== 'string' || typeof focus !== 'string' || typeof severityFilter !== 'string') {
    throw new Error(`lens file ${path} must define string fields: name, focus, severity_filter`);
  }
  return { name, focus: focus.trim(), severityFilter: severityFilter.trim() };
}

/**
 * Load built-in lenses, then project lenses from `<projectDir>/.belay/lenses/`
 * (same-name project lenses override built-ins).
 */
export function loadLenses(options: { builtinDir?: string; projectDir?: string } = {}): Map<string, Lens> {
  const lenses = new Map<string, Lens>();
  const dirs = [options.builtinDir ?? builtinLensDir()];
  if (options.projectDir) dirs.push(join(options.projectDir, '.belay', 'lenses'));

  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.toml')).sort()) {
      const lens = loadLensFile(join(dir, file));
      lenses.set(lens.name, lens);
    }
  }
  return lenses;
}

/**
 * Assemble the prompt for one eye call. The response contract (JSON findings
 * or the exact string NONE) lives here so every provider parses one format.
 */
export function buildEyePrompt(lens: Lens, context: EyeContext): string {
  return [
    'You are an independent code reviewer watching a coding agent work. You look through exactly one lens.',
    '',
    'FOCUS — review ONLY for:',
    lens.focus,
    '',
    'SEVERITY BAR — a finding must clear this bar to be reported:',
    lens.severityFilter,
    '',
    `You are reviewing ${CONTEXT_LABEL[context.kind]}:`,
    '',
    context.body,
    '',
    'Respond with EXACTLY one of the following, and nothing else:',
    '- The exact string NONE if nothing clears the severity bar.',
    '- A JSON array of findings, each: {"severity": "info" | "warning" | "critical", "description": "concrete, actionable, one sentence", "file": "path/if/known"}.',
    'Severity meanings: critical = exploitable security hole, data loss, or correctness break; warning = a real defect worth fixing before the turn ends; info = worth a note, never worth an interruption.',
    'No prose. No markdown fences. No hedging findings like "consider" or "might want to".',
  ].join('\n');
}
