/**
 * The Supervisor wires everything together: tap bus → session model → eye
 * scheduling → pacing → the intervention ladder → reporting.
 *
 * Design rules enforced here (docs/architecture.md §5):
 *  - Never wedge a turn: every eye call has a deadline, every loop a cap,
 *    every hold a timeout, and every failure path ends in "release".
 *  - Quiet when clean: a clean turn injects nothing.
 *  - Eyes never talk to the agent directly; only the supervisor intervenes.
 */

import type { Writable } from 'node:stream';
import type { BelayConfig } from './config.js';
import { dedupeFindings, findingKey, parseEyeResponse, type Finding } from './eyes/dedup.js';
import { buildEyePrompt, loadLenses, type EyeContext, type Lens } from './eyes/lens.js';
import { AcpEye } from './eyes/providers/acp.js';
import { FastEye } from './eyes/providers/api.js';
import { EyeScheduler } from './eyes/scheduler.js';
import { routeFindings } from './intervene/ladder.js';
import {
  annotationNotification,
  correctionPromptParams,
  summaryNotification,
  synthesizedTurnResponse,
} from './intervene/mechanics.js';
import { InterventionPacer } from './intervene/pacer.js';
import type { HoldHandle, ProxyCore } from './proxy/passthrough.js';
import type { JsonlWriter } from './report/log.js';
import { emptyTurnStats, summaryText, type TurnStats } from './report/summary.js';
import { SessionModel, type TurnState } from './session/model.js';

interface FastEyeEntry {
  lens: Lens;
  model: string;
  eye: FastEye;
}

interface DeepEyeEntry {
  lens: Lens;
  model: string;
  eye: AcpEye;
}

export interface SupervisorOptions {
  proxy: ProxyCore;
  config: BelayConfig;
  /** Injectable for tests; defaults to built-in + project lenses. */
  lenses?: Map<string, Lens>;
  projectDir?: string;
  /** Session log (JSONL); null disables logging. */
  log?: JsonlWriter | null;
  warn?: (message: string) => void;
  now?: () => number;
  fastEyeFactory?: (model: string) => FastEye;
  deepEyeFactory?: (command: string[]) => AcpEye;
  /** Where deep-eye agent stderr drains (kept out of the editor's stderr by default). */
  eyeStderr?: Writable;
}

type Phase = 'idle' | 'streaming' | 'cancelling' | 'exit';

export class Supervisor {
  readonly model = new SessionModel();
  private readonly proxy: ProxyCore;
  private readonly config: BelayConfig;
  private readonly log: JsonlWriter | null;
  private readonly warn: (message: string) => void;
  private readonly now: () => number;
  private readonly pacer: InterventionPacer;
  private readonly fastEyes: FastEyeEntry[] = [];
  private readonly deepEyes: DeepEyeEntry[] = [];

  private phase: Phase = 'idle';
  private hold: HoldHandle | null = null;
  private stats: TurnStats = emptyTurnStats();
  private seenKeys = new Set<string>();
  private exitQueue: Finding[] = [];
  private budgetExhaustedLogged = false;
  /** Sticky per session: once cancel proves unreliable, rung 3 degrades to rung 2. */
  private cancelUnreliable = false;

  constructor(options: SupervisorOptions) {
    this.proxy = options.proxy;
    this.config = options.config;
    this.log = options.log ?? null;
    this.warn = options.warn ?? ((message) => process.stderr.write(`belay: ${message}\n`));
    this.now = options.now ?? Date.now;
    this.pacer = new InterventionPacer({
      cooldownMs: this.config.pacing.cooldownSeconds * 1000,
      minNewLines: this.config.pacing.minNewLines,
      maxInterventionsPerTurn: this.config.pacing.maxInterventionsPerTurn,
    });

    const lenses =
      options.lenses ?? loadLenses(options.projectDir !== undefined ? { projectDir: options.projectDir } : {});
    const makeFast = options.fastEyeFactory ?? ((model: string) => new FastEye(model));
    const makeDeep =
      options.deepEyeFactory ??
      ((command: string[]) => new AcpEye(command, options.eyeStderr ? { stderr: options.eyeStderr } : {}));

    for (const eyeConfig of this.config.eyes) {
      const lens = lenses.get(eyeConfig.lens);
      if (!lens) {
        throw new Error(
          `unknown lens "${eyeConfig.lens}" — available: ${[...lenses.keys()].sort().join(', ')} (project lenses go in .belay/lenses/)`,
        );
      }
      if (eyeConfig.tier === 'fast') {
        const eye = makeFast(eyeConfig.model);
        if (!eye.available) {
          this.warn(`eye ${eyeConfig.lens}/${eyeConfig.model} disabled: no API key (set ${eye.missingKeyHint})`);
          continue;
        }
        this.fastEyes.push({ lens, model: eyeConfig.model, eye });
      } else {
        this.deepEyes.push({ lens, model: eyeConfig.model, eye: makeDeep(eyeConfig.command!) });
      }
    }

    this.proxy.tap.on('message', (event) => this.model.handleTap(event));
    new EyeScheduler(this.model, { outputReviewChars: this.config.triggers.outputReviewChars }, (context, turn) => {
      void this.runFastEyes(context, turn);
    });

    this.model.on('turnStarted', (turn) => this.onTurnStarted(turn));
    this.model.on('turnEnded', (turn) => this.onTurnEnded(turn));
    this.model.on('clientCancelled', () => this.onClientCancelled());
    this.model.on('output', (turn) => this.pollPacer(turn));
  }

  /** True when at least one eye is actually able to run. */
  get active(): boolean {
    return this.fastEyes.length > 0 || this.deepEyes.length > 0;
  }

  dispose(): void {
    for (const entry of this.deepEyes) entry.eye.dispose();
    this.hold?.release();
    this.hold = null;
  }

  // ── turn lifecycle ────────────────────────────────────────────────────────

  private onTurnStarted(turn: TurnState): void {
    this.phase = 'streaming';
    this.stats = emptyTurnStats();
    this.seenKeys = new Set();
    this.exitQueue = [];
    this.budgetExhaustedLogged = false;
    this.pacer.startTurn();
    this.hold?.release();
    this.hold = null;
    if (this.active) {
      try {
        this.hold = this.proxy.holdResponse(turn.turnId, {
          timeoutMs: this.config.timeouts.exitReviewSeconds * 1000,
        });
      } catch (err) {
        this.warn(`could not register hold for turn ${String(turn.turnId)}: ${(err as Error).message}`);
      }
    }
    this.record({ t: 'turn_start', turnId: turn.turnId, prompt: turn.prompt.slice(0, 500) });
  }

  private onClientCancelled(): void {
    // The editor cancelled the turn itself: get out of the way entirely.
    this.hold?.cancel();
    this.hold = null;
    this.phase = 'idle';
  }

  private onTurnEnded(turn: TurnState): void {
    if (this.phase === 'cancelling') return; // rung 3 owns this response
    if (turn.cancelledByClient || !this.active) {
      this.hold?.cancel();
      this.hold = null;
      this.phase = 'idle';
      return;
    }
    this.phase = 'exit';
    void this.runExitFlow(turn, null);
  }

  // ── fast eyes (in-flight) ─────────────────────────────────────────────────

  private budgetLeft(): boolean {
    if (this.stats.eyeCostUsd < this.config.budget.maxEyeCostUsdPerTurn) return true;
    if (!this.budgetExhaustedLogged) {
      this.budgetExhaustedLogged = true;
      this.record({ t: 'budget_exhausted', costUsd: this.stats.eyeCostUsd });
      this.warn(`eye budget exhausted for this turn ($${this.stats.eyeCostUsd.toFixed(4)}); eyes standing down`);
    }
    return false;
  }

  private async runFastEyes(context: EyeContext, turn: TurnState): Promise<void> {
    if (this.fastEyes.length === 0) return;
    await Promise.all(
      this.fastEyes.map(async ({ lens, model, eye }) => {
        if (!this.budgetLeft()) return;
        const prompt = buildEyePrompt(lens, context);
        try {
          const result = await eye.review(prompt, { timeoutMs: this.config.timeouts.fastEyeSeconds * 1000 });
          this.stats.eyeCostUsd += result.costUsd;
          const findings = parseEyeResponse(result.text, lens.name, model);
          this.record({
            t: 'eye_call',
            lens: lens.name,
            model,
            tier: 'fast',
            kind: context.kind,
            ms: result.ms,
            inputTokens: result.inputTokens,
            outputTokens: result.outputTokens,
            costUsd: result.costUsd,
            findings: findings.length,
          });
          this.handleNewFindings(findings, turn);
        } catch (err) {
          this.record({ t: 'eye_error', lens: lens.name, model, error: (err as Error).message });
        }
      }),
    );
  }

  private handleNewFindings(findings: Finding[], turn: TurnState): void {
    const fresh = dedupeFindings(findings, this.seenKeys);
    if (fresh.length === 0) return;
    this.stats.found += fresh.length;
    for (const finding of fresh) this.record({ t: 'finding', ...finding });

    if (this.phase !== 'streaming') {
      // The turn is already at (or past) its boundary; everything rides rung 2.
      this.exitQueue.push(...fresh);
      return;
    }
    const routed = routeFindings(fresh, this.config.severity, this.cancelAllowed);
    this.exitQueue.push(...routed.exit);
    // Interruptive rungs (annotate is visible, cancel interrupts) go through
    // the pacer so eyes can never pepper the agent or the human.
    this.pacer.add([...routed.annotate, ...routed.cancel]);
    this.pollPacer(turn);
  }

  private get cancelAllowed(): boolean {
    return this.config.severity.critical === 'cancel' && !this.cancelUnreliable;
  }

  private pollPacer(turn: TurnState): void {
    if (this.phase !== 'streaming') return;
    const batch = this.pacer.poll(this.now(), turn.outputLines);
    if (!batch) {
      // Mid-turn budget exhausted: notes are still cheap; interrupts are over.
      if (this.pacer.exhausted && this.pacer.pendingCount > 0) {
        const leftovers = this.pacer.drain();
        const routed = routeFindings(leftovers, this.config.severity, false);
        this.annotate(turn, routed.annotate);
        this.exitQueue.push(...routed.exit, ...routed.cancel);
      }
      return;
    }
    const routed = routeFindings(batch, this.config.severity, this.cancelAllowed);
    this.annotate(turn, routed.annotate);
    this.exitQueue.push(...routed.exit);
    if (routed.cancel.length > 0) {
      void this.cancelAndCorrect(turn, routed.cancel);
    }
  }

  private annotate(turn: TurnState, findings: Finding[]): void {
    if (findings.length === 0 || turn.sessionId === undefined) return;
    this.proxy.injectToClient(annotationNotification(turn.sessionId, findings));
    this.stats.annotated += findings.length;
    this.record({ t: 'intervention', rung: 'annotate', findings: findings.length });
  }

  // ── rung 3: belay that ────────────────────────────────────────────────────

  private async cancelAndCorrect(turn: TurnState, findings: Finding[]): Promise<void> {
    if (!this.hold || turn.sessionId === undefined) {
      this.exitQueue.push(...findings);
      return;
    }
    this.phase = 'cancelling';
    this.record({ t: 'intervention', rung: 'cancel', findings: findings.length });

    this.proxy.sendNotificationToAgent('session/cancel', { sessionId: turn.sessionId });
    const cancelled = await Promise.race([
      this.hold.captured.then(() => true),
      delay(this.config.timeouts.cancelSeconds * 1000).then(() => false),
    ]);

    if (!cancelled) {
      // The agent does not honor mid-turn cancel: degrade rung 3 → rung 2 for
      // the rest of the session. Losing a rung costs latency, not correctness.
      this.cancelUnreliable = true;
      this.warn('agent did not honor session/cancel; degrading cancel interventions to exit review');
      this.record({ t: 'cancel_degraded' });
      this.exitQueue.push(...findings);
      this.phase = 'streaming';
      return;
    }

    this.hold.discard(); // the "cancelled" response must not reach the editor
    let correctionResult: unknown = null;
    try {
      const response = await this.proxy.sendRequestToAgent(
        'session/prompt',
        correctionPromptParams(turn.sessionId, findings, 'cancel'),
        { timeoutMs: this.config.timeouts.exitReviewSeconds * 1000 },
      );
      correctionResult = (response as { result?: unknown }).result ?? null;
      this.stats.fixedMidTurn += findings.length;
    } catch (err) {
      this.warn(`cancel-correct prompt failed: ${(err as Error).message}`);
      this.annotate(turn, findings);
    }
    this.phase = 'exit';
    await this.runExitFlow(turn, correctionResult ?? { stopReason: 'end_turn' });
  }

  // ── rung 2: exit review ───────────────────────────────────────────────────

  private async runExitFlow(turn: TurnState, synthesizeFrom: unknown | null): Promise<void> {
    let lastResult: unknown = synthesizeFrom;
    try {
      // Nothing is dropped: findings still batched at turn end ride rung 2.
      const leftovers = routeFindings(this.pacer.drain(), this.config.severity, false);
      this.annotate(turn, leftovers.annotate);
      this.exitQueue.push(...leftovers.exit, ...leftovers.cancel);

      let open = mergeByKey(this.exitQueue, []);
      this.exitQueue = [];
      if (this.deepEyes.length > 0) {
        open = mergeByKey(open, await this.runDeepEyes(turn, open));
      }

      let round = 0;
      while (open.length > 0 && round < this.config.pacing.exitReviewRounds && turn.sessionId !== undefined) {
        round++;
        this.record({ t: 'intervention', rung: 'exit_review', round, findings: open.length });
        try {
          const response = await this.proxy.sendRequestToAgent(
            'session/prompt',
            correctionPromptParams(turn.sessionId, open, 'exit'),
            { timeoutMs: this.config.timeouts.exitReviewSeconds * 1000 },
          );
          lastResult = (response as { result?: unknown }).result ?? lastResult;
        } catch (err) {
          this.warn(`exit review round ${round} failed: ${(err as Error).message}`);
          break;
        }
        if (this.deepEyes.length === 0) {
          // No re-check capability: assume the consolidated correction landed.
          this.stats.fixedAtExit += open.length;
          open = [];
          break;
        }
        const recheck = await this.runDeepEyes(turn, open);
        const stillOpen = new Set(recheck.map(findingKey));
        this.stats.fixedAtExit += open.filter((f) => !stillOpen.has(findingKey(f))).length;
        open = mergeByKey(recheck, []);
      }

      if (open.length > 0) {
        // Rounds cap reached (or correction failed): release with the
        // remaining findings visible to the human. Fail open, never wedge.
        this.annotate(turn, open);
        this.stats.open = open.length;
      }

      if (this.config.report.summary && turn.sessionId !== undefined) {
        const text = summaryText(this.stats);
        if (text !== null) this.proxy.injectToClient(summaryNotification(turn.sessionId, text));
      }
    } catch (err) {
      this.warn(`exit flow error (releasing turn): ${(err as Error).message}`);
    } finally {
      if (synthesizeFrom !== null) {
        // Rung 3 path: the real response was discarded; answer the editor.
        this.proxy.injectToClient(synthesizedTurnResponse(turn.turnId, lastResult));
        this.hold = null;
      } else {
        this.hold?.release();
        this.hold = null;
      }
      this.record({ t: 'turn_summary', ...this.stats });
      this.phase = 'idle';
    }
  }

  private async runDeepEyes(turn: TurnState, openFindings: Finding[]): Promise<Finding[]> {
    const collected: Finding[] = [];
    for (const { lens, model, eye } of this.deepEyes) {
      if (!this.budgetLeft()) break;
      const body = formatExitBody(turn, openFindings);
      const started = this.now();
      try {
        const text = await eye.review(buildEyePrompt(lens, { kind: 'exit', body }), {
          timeoutMs: this.config.timeouts.deepEyeSeconds * 1000,
        });
        const findings = parseEyeResponse(text, lens.name, model);
        this.record({
          t: 'eye_call',
          lens: lens.name,
          model,
          tier: 'deep',
          kind: 'exit',
          ms: this.now() - started,
          findings: findings.length,
        });
        for (const finding of findings) {
          if (!this.seenKeys.has(findingKey(finding))) {
            this.seenKeys.add(findingKey(finding));
            this.stats.found += 1;
            this.record({ t: 'finding', ...finding });
          }
          collected.push(finding);
        }
      } catch (err) {
        this.record({ t: 'eye_error', lens: lens.name, model, error: (err as Error).message });
      }
    }
    return mergeByKey(collected, []);
  }

  private record(entry: Record<string, unknown>): void {
    this.log?.write({ ts: new Date(this.now()).toISOString(), ...entry });
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Merge finding lists, keeping the first occurrence of each key. */
function mergeByKey(...lists: Finding[][]): Finding[] {
  const seen = new Set<string>();
  const merged: Finding[] = [];
  for (const list of lists) {
    for (const finding of list) {
      const key = findingKey(finding);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(finding);
    }
  }
  return merged;
}

const EXIT_DIFF_CAP = 4000;

export function formatExitBody(turn: TurnState, openFindings: Finding[]): string {
  const parts: string[] = [`THE TASK THE AGENT WAS GIVEN:\n${turn.prompt || '(not captured)'}`];

  const touched: string[] = [];
  for (const call of turn.toolCalls.values()) {
    for (const diff of call.diffs) {
      touched.push(
        `FILE: ${diff.path}\n--- before ---\n${(diff.oldText ?? '(new file)').slice(0, EXIT_DIFF_CAP)}\n--- after ---\n${diff.newText.slice(0, EXIT_DIFF_CAP)}`,
      );
    }
  }
  parts.push(touched.length > 0 ? `CHANGES MADE THIS TURN:\n\n${touched.join('\n\n')}` : 'CHANGES MADE THIS TURN: none reported via tool calls.');

  if (turn.outputTail.length > 0) {
    parts.push(`AGENT'S OUTPUT (most recent):\n${turn.outputTail}`);
  }
  if (openFindings.length > 0) {
    const list = openFindings.map((f) => `- [${f.severity}/${f.lens}] ${f.description}${f.file ? ` (${f.file})` : ''}`).join('\n');
    parts.push(
      `PREVIOUSLY REPORTED FINDINGS — verify each one: report it again if still present, omit it if fixed:\n${list}`,
    );
  }
  parts.push('You have repository access: open the touched files and follow imports before judging.');
  return parts.join('\n\n');
}
