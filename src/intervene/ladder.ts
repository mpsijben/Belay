/**
 * The escalation ladder's decision logic: which rung each finding earns.
 *
 * The posture is conservative — prefer the lowest rung that addresses the
 * finding (docs/interventions.md §1). Severity → rung is configurable; the
 * one hard rule lives here: when an agent does not (or turns out not to)
 * honor mid-turn cancel, rung 3 silently degrades to rung 2. Losing a rung
 * costs latency, never correctness.
 */

import type { Rung, SeverityConfig } from '../config.js';
import type { Finding } from '../eyes/dedup.js';

export interface RoutedFindings {
  /** Rung 1: render as a note in the editor, touch nothing. */
  annotate: Finding[];
  /** Rung 3: eligible for mid-turn cancel-and-correct (still paced). */
  cancel: Finding[];
  /** Rung 2: fixed at the turn boundary, invisibly. */
  exit: Finding[];
}

export function rungFor(finding: Finding, severity: SeverityConfig, cancelAvailable: boolean): Rung {
  const rung = severity[finding.severity];
  if (rung === 'cancel' && !cancelAvailable) return 'exit_review';
  return rung;
}

export function routeFindings(
  findings: Finding[],
  severity: SeverityConfig,
  cancelAvailable: boolean,
): RoutedFindings {
  const routed: RoutedFindings = { annotate: [], cancel: [], exit: [] };
  for (const finding of findings) {
    switch (rungFor(finding, severity, cancelAvailable)) {
      case 'annotate':
        routed.annotate.push(finding);
        break;
      case 'cancel':
        routed.cancel.push(finding);
        break;
      case 'exit_review':
        routed.exit.push(finding);
        break;
    }
  }
  return routed;
}
