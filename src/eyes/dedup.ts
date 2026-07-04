/**
 * Findings: parsing eye responses, the finding key, dedup, and the
 * non-actionable filter. Ported from Lion's `_merge_findings` / NONE
 * detection — the pieces that keep a slow eye from re-reporting an issue
 * the lead is already fixing, and hedged non-findings out of the ladder.
 */

export type Severity = 'info' | 'warning' | 'critical';

export interface Finding {
  lens: string;
  /** The model that produced it. */
  eye: string;
  severity: Severity;
  description: string;
  file?: string;
}

const SEVERITY_ALIASES: Record<string, Severity> = {
  critical: 'critical',
  high: 'critical',
  blocker: 'critical',
  warning: 'warning',
  warn: 'warning',
  medium: 'warning',
  error: 'warning',
  info: 'info',
  low: 'info',
  suggestion: 'info',
  note: 'info',
};

/**
 * Hedged non-findings that create noisy intervention loops for zero value.
 * A finding must be concrete and actionable to reach the ladder.
 */
export function isNonActionable(description: string): boolean {
  const text = description.trim();
  if (text.length < 10) return true;
  return /\b(would need|need more|cannot (determine|tell|review|assess)|can't (determine|tell)|not enough context|insufficient context|unable to (review|determine)|no (issues|findings|problems|concerns)( found)?|looks? (fine|good|correct)|nothing (to report|stands out)|hard to (say|tell) without)\b/i.test(
    text,
  );
}

function isNoneResponse(text: string): boolean {
  return /^[\s`"'.]*none[\s`"'.!]*$/i.test(text);
}

function stripFences(text: string): string {
  return text.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
}

interface RawFinding {
  severity?: unknown;
  description?: unknown;
  file?: unknown;
}

/**
 * Parse one eye response into findings. Tolerant by design: NONE (with
 * decoration), fenced JSON, a bare array, or `{"findings": [...]}` all work;
 * anything unparseable yields zero findings (an eye that can't follow the
 * contract is treated as having seen nothing — fail open, never wedge).
 */
export function parseEyeResponse(text: string, lens: string, eye: string): Finding[] {
  const trimmed = text.trim();
  if (trimmed.length === 0 || isNoneResponse(trimmed)) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFences(trimmed));
  } catch {
    // Some models wrap the array in prose; salvage the outermost array.
    const start = trimmed.indexOf('[');
    const end = trimmed.lastIndexOf(']');
    if (start === -1 || end <= start) return [];
    try {
      parsed = JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return [];
    }
  }

  const items: unknown[] = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { findings?: unknown }).findings)
      ? ((parsed as { findings: unknown[] }).findings)
      : [];

  const findings: Finding[] = [];
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue;
    const raw = item as RawFinding;
    if (typeof raw.description !== 'string') continue;
    const description = raw.description.trim();
    if (isNonActionable(description)) continue;
    const severity =
      typeof raw.severity === 'string' ? (SEVERITY_ALIASES[raw.severity.toLowerCase()] ?? 'warning') : 'warning';
    findings.push({
      lens,
      eye,
      severity,
      description,
      ...(typeof raw.file === 'string' && raw.file.length > 0 ? { file: raw.file } : {}),
    });
  }
  return findings;
}

/**
 * The dedup key. Two findings are "the same issue" when the same lens
 * describes the same thing — regardless of which eye said it or how it
 * capitalized the sentence.
 */
export function findingKey(finding: Finding): string {
  const normalized = finding.description
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return `${finding.lens}:${finding.file ?? ''}:${normalized}`;
}

/** Keep only findings whose key is not in `seen`; adds the survivors to `seen`. */
export function dedupeFindings(findings: Finding[], seen: Set<string>): Finding[] {
  const fresh: Finding[] = [];
  for (const finding of findings) {
    const key = findingKey(finding);
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push(finding);
  }
  return fresh;
}
