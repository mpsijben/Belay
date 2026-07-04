/**
 * The intervention pacer — the anti-nag. Ported from Lion's
 * `_InterventionPacer`, the piece Lion got right after iterating on it.
 *
 * Rules (docs/interventions.md §3):
 *  1. The first intervention of a turn is always immediate.
 *  2. After that, a new batch releases only when BOTH a wall-clock cooldown
 *     AND a minimum-progress threshold have passed — time alone is not
 *     enough; a stalled agent that produced nothing should not be corrected
 *     again before it absorbed the last correction.
 *  3. Findings arriving during cooldown accumulate into one batch.
 *  4. Nothing is dropped: whatever is still pending at turn end is drained
 *     and applied at the turn boundary (rung 2).
 */

import type { Finding } from '../eyes/dedup.js';

export interface PacerOptions {
  cooldownMs: number;
  /** Minimum new lines of agent output between interventions. */
  minNewLines: number;
  /** Mid-turn intervention budget; exhausted → poll() returns null forever this turn. */
  maxInterventionsPerTurn: number;
}

export class InterventionPacer {
  private pending: Finding[] = [];
  private interventions = 0;
  private lastInterventionAt = 0;
  private linesAtLastIntervention = 0;

  constructor(private readonly options: PacerOptions) {}

  /** Reset all per-turn state. Call at the start of every turn. */
  startTurn(): void {
    this.pending = [];
    this.interventions = 0;
    this.lastInterventionAt = 0;
    this.linesAtLastIntervention = 0;
  }

  /** Queue findings for the next batch. Dedup happens upstream. */
  add(findings: Finding[]): void {
    this.pending.push(...findings);
  }

  /**
   * Release the pending batch if an intervention is due, recording it.
   * `progressLines` is the turn's total agent-output line count.
   */
  poll(now: number, progressLines: number): Finding[] | null {
    if (this.pending.length === 0) return null;
    if (this.exhausted) return null;

    if (this.interventions > 0) {
      const cooledDown = now - this.lastInterventionAt >= this.options.cooldownMs;
      const progressed = progressLines - this.linesAtLastIntervention >= this.options.minNewLines;
      if (!cooledDown || !progressed) return null;
    }

    const batch = this.pending;
    this.pending = [];
    this.interventions += 1;
    this.lastInterventionAt = now;
    this.linesAtLastIntervention = progressLines;
    return batch;
  }

  /**
   * Everything still batched when the turn ends — applied via rung 2, never
   * discarded. Does not count against the intervention budget.
   */
  drain(): Finding[] {
    const rest = this.pending;
    this.pending = [];
    return rest;
  }

  get interventionsUsed(): number {
    return this.interventions;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  get exhausted(): boolean {
    return this.interventions >= this.options.maxInterventionsPerTurn;
  }
}
