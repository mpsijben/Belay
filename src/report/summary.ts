/**
 * The per-turn summary: one quiet line, and only when there is something to
 * say. Silence when clean is a design rule — a clean turn adds exactly zero
 * visual noise.
 */

export interface TurnStats {
  found: number;
  fixedMidTurn: number;
  fixedAtExit: number;
  /** Findings surfaced as notes only (info-level or leftover at caps). */
  annotated: number;
  /** Findings still open when the turn released. */
  open: number;
  eyeCostUsd: number;
}

export function emptyTurnStats(): TurnStats {
  return { found: 0, fixedMidTurn: 0, fixedAtExit: 0, annotated: 0, open: 0, eyeCostUsd: 0 };
}

/** Null when there is nothing to say (the clean-turn case). */
export function summaryText(stats: TurnStats): string | null {
  if (stats.found === 0) return null;
  const parts: string[] = [];
  if (stats.fixedMidTurn > 0) parts.push(`${stats.fixedMidTurn} fixed mid-turn`);
  if (stats.fixedAtExit > 0) parts.push(`${stats.fixedAtExit} fixed at exit review`);
  if (stats.annotated > 0) parts.push(`${stats.annotated} annotated`);
  parts.push(`${stats.open} open`);
  const findings = stats.found === 1 ? '1 finding' : `${stats.found} findings`;
  return `Belay: ${findings} — ${parts.join(', ')}.`;
}
