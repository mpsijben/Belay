/**
 * Event-based eye scheduling: which SessionModel events trigger fast-eye
 * checks, and how the material under review is formatted. Strictly better
 * than Lion's every-N-lines heuristic because ACP tells us when something
 * semantically complete happened (a finished edit, a whole plan).
 *
 * | Trigger                      | Context kind |
 * |------------------------------|--------------|
 * | plan emitted                 | plan         |
 * | edit tool call completes     | diff         |
 * | output budget reached        | output       |
 *
 * Turn-boundary (deep-eye) review is not scheduled here — that is the
 * supervisor's exit-review flow.
 */

import type { EyeContext } from './lens.js';
import type { SessionModel, ToolCallState, TurnState } from '../session/model.js';
import type { PlanEntry } from '../session/acp-events.js';

const DIFF_TEXT_CAP = 6000;

export function formatPlanBody(prompt: string, entries: PlanEntry[]): string {
  const plan = entries.map((e) => `- ${e.content}${e.priority ? ` (priority: ${e.priority})` : ''}`).join('\n');
  return `THE TASK GIVEN TO THE AGENT:\n${prompt || '(not captured)'}\n\nTHE AGENT'S PLAN:\n${plan}`;
}

export function formatDiffBody(prompt: string, call: ToolCallState): string {
  const parts: string[] = [`THE TASK GIVEN TO THE AGENT:\n${prompt || '(not captured)'}`];
  for (const diff of call.diffs) {
    const oldText = (diff.oldText ?? '(new file)').slice(0, DIFF_TEXT_CAP);
    const newText = diff.newText.slice(0, DIFF_TEXT_CAP);
    parts.push(`FILE: ${diff.path}\n--- before ---\n${oldText}\n--- after ---\n${newText}`);
  }
  if (call.diffs.length === 0 && call.title) {
    parts.push(`EDIT (no diff reported): ${call.title}`);
  }
  return parts.join('\n\n');
}

export function formatOutputBody(prompt: string, outputTail: string): string {
  return `THE TASK GIVEN TO THE AGENT:\n${prompt || '(not captured)'}\n\nAGENT OUTPUT (most recent):\n${outputTail}`;
}

export type EyeTrigger = (context: EyeContext, turn: TurnState) => void;

export interface SchedulerOptions {
  /** Fallback trigger threshold: chars of streamed output between reviews. */
  outputReviewChars: number;
}

/**
 * Subscribes to SessionModel events and calls `trigger` with formatted review
 * material. The output-budget trigger resets on any other trigger, so agents
 * that report edits never get redundant prose reviews.
 */
export class EyeScheduler {
  private charsAtLastReview = 0;

  constructor(
    model: SessionModel,
    private readonly options: SchedulerOptions,
    private readonly trigger: EyeTrigger,
  ) {
    model.on('turnStarted', () => {
      this.charsAtLastReview = 0;
    });
    model.on('plan', (turn, entries) => {
      this.charsAtLastReview = turn.outputChars;
      this.trigger({ kind: 'plan', body: formatPlanBody(turn.prompt, entries) }, turn);
    });
    model.on('editCompleted', (turn, call) => {
      // A completed edit is the best trigger in the protocol: semantically
      // complete, and it carries exactly the change to review.
      this.charsAtLastReview = turn.outputChars;
      this.trigger({ kind: 'diff', body: formatDiffBody(turn.prompt, call) }, turn);
    });
    model.on('output', (turn) => {
      if (this.options.outputReviewChars <= 0) return;
      if (turn.outputChars - this.charsAtLastReview < this.options.outputReviewChars) return;
      this.charsAtLastReview = turn.outputChars;
      this.trigger({ kind: 'output', body: formatOutputBody(turn.prompt, turn.outputTail) }, turn);
    });
  }
}
