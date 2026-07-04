/**
 * Supervisor integration tests against a real ProxyCore with a scriptable
 * lead agent. Covers the M1 and M2 acceptance criteria from docs/roadmap.md.
 */

import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, type BelayConfig } from '../../src/config.js';
import { Supervisor } from '../../src/supervisor.js';
import { makeProxy, waitFor } from '../helpers.js';
import {
  FakeDeepEye,
  FakeFastEye,
  FakeLead,
  SESSION_ID,
  clientMessages,
  sendPrompt,
  startSession,
} from './fakes.js';

const FINDING_TOKEN_EXPIRY = JSON.stringify([
  { severity: 'warning', description: 'session tokens are stored without any expiry', file: 'session.py' },
]);
const FINDING_PLAINTEXT_CRITICAL = JSON.stringify([
  { severity: 'critical', description: 'password compared with == and stored in plaintext', file: 'auth.py' },
]);
const FINDING_NOTE = JSON.stringify([
  { severity: 'info', description: 'magic number 86400 deserves a named constant', file: 'auth.py' },
]);
const FINDING_NOTE_2 = JSON.stringify([
  { severity: 'info', description: 'helper name shadows the module-level function', file: 'auth.py' },
]);

interface Harness {
  p: ReturnType<typeof makeProxy>;
  lead: FakeLead;
  supervisor: Supervisor;
  warnings: string[];
  logs: Record<string, unknown>[];
}

function harness(configOverrides: Partial<BelayConfig> & { eyes: BelayConfig['eyes'] }, deps: {
  fast?: FakeFastEye;
  deep?: FakeDeepEye;
  now?: () => number;
}): Harness {
  const p = makeProxy();
  const lead = new FakeLead(p);
  const warnings: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const config: BelayConfig = {
    ...DEFAULT_CONFIG,
    ...configOverrides,
    pacing: { ...DEFAULT_CONFIG.pacing, ...configOverrides.pacing },
    timeouts: { ...DEFAULT_CONFIG.timeouts, exitReviewSeconds: 5, cancelSeconds: 1, ...configOverrides.timeouts },
  };
  const supervisor = new Supervisor({
    proxy: p.proxy,
    config,
    log: { write: (record: object) => logs.push(record as Record<string, unknown>) } as never,
    warn: (message) => warnings.push(message),
    ...(deps.now ? { now: deps.now } : {}),
    fastEyeFactory: () => deps.fast!.asFastEye(),
    deepEyeFactory: () => deps.deep!.asAcpEye(),
  });
  return { p, lead, supervisor, warnings, logs };
}

const DEEP_EYE = { lens: 'security', model: 'fake-deep', tier: 'deep' as const, command: ['fake'] };
const FAST_EYE = { lens: 'security', model: 'fake-fast', tier: 'fast' as const };

function responsesFor(h: Harness, id: number) {
  return clientMessages(h.p).filter((m) => m.id === id && 'result' in m);
}

describe('M1 — exit review with one deep eye', () => {
  it('catches a seeded bug at exit review; the released turn contains the fix', async () => {
    const deep = new FakeDeepEye([FINDING_TOKEN_EXPIRY, 'NONE']);
    const h = harness({ eyes: [DEEP_EYE] }, { deep });
    h.lead.onPrompt = (prompt) => {
      if (prompt.isBelay) {
        // The agent "applies the fix" and finishes the correction prompt.
        h.lead.completedEdit('fix1', 'session.py', 'no expiry', 'expiry added');
        h.lead.finishTurn();
      }
    };

    startSession(h.p);
    sendPrompt(h.p, 2, 'Add session handling');
    await waitFor(() => h.lead.activeId === 2, { label: 'turn started' });
    h.lead.chunk('Writing session.py now.\n');
    h.lead.completedEdit('edit1', 'session.py', '', 'tokens = {}  # no expiry');
    h.lead.finishTurn(); // agent believes it is done — Belay holds this

    await waitFor(() => responsesFor(h, 2).length > 0, { label: 'turn released' });

    // The deep eye reviewed twice: initial + re-check after the correction.
    expect(deep.calls).toHaveLength(2);
    expect(deep.calls[0]).toContain('session.py');
    expect(deep.calls[1]).toContain('PREVIOUSLY REPORTED FINDINGS');

    // Exactly one Belay correction prompt, carrying the finding.
    const corrections = h.lead.prompts.filter((pr) => pr.isBelay);
    expect(corrections).toHaveLength(1);
    expect(corrections[0]!.text).toContain('session tokens are stored without any expiry');
    expect(corrections[0]!.text).toContain('checked your completed work');

    // The editor saw ONE turn: summary chunk before the (single) response.
    const messages = clientMessages(h.p);
    const summaryIndex = messages.findIndex((m) =>
      JSON.stringify(m).includes('Belay: 1 finding — 1 fixed at exit review, 0 open.'),
    );
    const responseIndex = messages.findIndex((m) => m.id === 2 && 'result' in m);
    expect(summaryIndex).toBeGreaterThan(-1);
    expect(responseIndex).toBeGreaterThan(summaryIndex);
    expect(responsesFor(h, 2)).toHaveLength(1);
  });

  it('passes a clean task through with no revision and no noise', async () => {
    const deep = new FakeDeepEye(['NONE']);
    const h = harness({ eyes: [DEEP_EYE] }, { deep });

    startSession(h.p);
    sendPrompt(h.p, 2, 'Rename a variable');
    await waitFor(() => h.lead.activeId === 2, { label: 'turn started' });
    h.lead.completedEdit('edit1', 'util.py', 'x', 'renamed');
    h.lead.finishTurn();

    await waitFor(() => responsesFor(h, 2).length > 0, { label: 'turn released' });
    expect(deep.calls).toHaveLength(1);
    expect(h.lead.prompts.filter((pr) => pr.isBelay)).toHaveLength(0);
    // Quiet when clean: nothing injected beyond the lead's own messages.
    expect(JSON.stringify(clientMessages(h.p))).not.toContain('Belay:');
  });

  it('stops at the rounds cap and releases with remaining findings annotated', async () => {
    // The eye keeps finding the same issue; the agent never really fixes it.
    const deep = new FakeDeepEye([FINDING_TOKEN_EXPIRY]);
    const h = harness({ eyes: [DEEP_EYE], pacing: { ...DEFAULT_CONFIG.pacing, exitReviewRounds: 2 } }, { deep });
    h.lead.onPrompt = (prompt) => {
      if (prompt.isBelay) h.lead.finishTurn();
    };

    startSession(h.p);
    sendPrompt(h.p, 2, 'Add sessions');
    await waitFor(() => h.lead.activeId === 2, { label: 'turn started' });
    h.lead.finishTurn();

    await waitFor(() => responsesFor(h, 2).length > 0, { label: 'turn released despite open finding' });
    expect(h.lead.prompts.filter((pr) => pr.isBelay)).toHaveLength(2); // rounds cap
    const rendered = JSON.stringify(clientMessages(h.p));
    expect(rendered).toContain('1 open');
    expect(rendered).toContain('session tokens are stored without any expiry');
  });
});

describe('M2 — fast eyes, the pacer, and the ladder', () => {
  it('first finding acts immediately; later findings batch under cooldown; duplicates never re-trigger', async () => {
    // The roadmap acceptance scenario, driven by a scripted eye sequence.
    let nowMs = 100_000;
    const fast = new FakeFastEye([FINDING_NOTE, FINDING_NOTE_2, FINDING_NOTE, 'NONE']);
    const h = harness(
      { eyes: [FAST_EYE], pacing: { cooldownSeconds: 20, minNewLines: 5, maxInterventionsPerTurn: 5, exitReviewRounds: 2 } },
      { fast, now: () => nowMs },
    );

    startSession(h.p);
    sendPrompt(h.p, 2, 'Build auth');
    await waitFor(() => h.lead.activeId === 2, { label: 'turn started' });

    // Edit 1 → finding A (info) → first intervention is immediate.
    h.lead.completedEdit('e1', 'auth.py', '', 'v1');
    await waitFor(() => fast.calls.length === 1, { label: 'eye call 1' });
    await waitFor(() => JSON.stringify(clientMessages(h.p)).includes('magic number 86400'), { label: 'annotation A' });

    // Edit 2 → finding B — cooldown active → batched, not annotated yet.
    h.lead.completedEdit('e2', 'auth.py', 'v1', 'v2');
    await waitFor(() => fast.calls.length === 2, { label: 'eye call 2' });
    expect(JSON.stringify(clientMessages(h.p))).not.toContain('helper name shadows');

    // Edit 3 → duplicate of A from a "slow eye" — dropped by dedup, forever.
    h.lead.completedEdit('e3', 'auth.py', 'v2', 'v3');
    await waitFor(() => fast.calls.length === 3, { label: 'eye call 3' });

    // Cooldown passes AND the agent makes progress → the batch releases as ONE annotation.
    nowMs += 21_000;
    h.lead.chunk('progress\n'.repeat(6));
    await waitFor(() => JSON.stringify(clientMessages(h.p)).includes('helper name shadows'), { label: 'batched annotation' });

    // Finding A was annotated exactly once, despite the duplicate report.
    const annotations = clientMessages(h.p).filter((m) => JSON.stringify(m).includes('magic number 86400'));
    expect(annotations).toHaveLength(1);

    h.lead.finishTurn();
    await waitFor(() => responsesFor(h, 2).length > 0, { label: 'turn released' });
    expect(JSON.stringify(clientMessages(h.p))).toContain('Belay: 2 findings — 2 annotated, 0 open.');
  });

  it('rung 3: a critical finding cancels mid-turn, corrects, and synthesizes one clean turn', async () => {
    const fast = new FakeFastEye([FINDING_PLAINTEXT_CRITICAL, 'NONE']);
    const h = harness({ eyes: [FAST_EYE] }, { fast });
    h.lead.onPrompt = (prompt) => {
      if (prompt.isBelay) {
        h.lead.completedEdit('fix', 'auth.py', 'plaintext', 'bcrypt + constant-time compare');
        h.lead.finishTurn();
      }
    };

    startSession(h.p);
    sendPrompt(h.p, 2, 'Build the auth endpoint');
    await waitFor(() => h.lead.activeId === 2, { label: 'turn started' });
    h.lead.completedEdit('e1', 'auth.py', '', 'if password == stored: ...');

    await waitFor(() => responsesFor(h, 2).length > 0, { timeoutMs: 5000, label: 'synthesized release' });

    // The agent was cancelled and corrected.
    expect(h.lead.cancels).toHaveLength(1);
    const corrections = h.lead.prompts.filter((pr) => pr.isBelay);
    expect(corrections).toHaveLength(1);
    expect(corrections[0]!.text).toContain('cancelled your turn');
    expect(corrections[0]!.text).toContain('password compared with ==');

    // The editor saw one turn ending end_turn — never the "cancelled" response.
    const responses = responsesFor(h, 2);
    expect(responses).toHaveLength(1);
    expect((responses[0]!.result as { stopReason: string }).stopReason).toBe('end_turn');
    expect(JSON.stringify(clientMessages(h.p))).toContain('1 fixed mid-turn');
  });

  it('degrades rung 3 to exit review when the agent ignores session/cancel', async () => {
    const fast = new FakeFastEye([FINDING_PLAINTEXT_CRITICAL, 'NONE']);
    const h = harness(
      { eyes: [FAST_EYE], timeouts: { ...DEFAULT_CONFIG.timeouts, exitReviewSeconds: 5, cancelSeconds: 0.1 } },
      { fast },
    );
    h.lead.honorsCancel = false;
    h.lead.onPrompt = (prompt) => {
      if (prompt.isBelay) h.lead.finishTurn();
    };

    startSession(h.p);
    sendPrompt(h.p, 2, 'Build auth');
    await waitFor(() => h.lead.activeId === 2, { label: 'turn started' });
    h.lead.completedEdit('e1', 'auth.py', '', 'if password == stored: ...');

    await waitFor(() => h.warnings.some((w) => w.includes('did not honor session/cancel')), {
      label: 'degrade warning',
    });

    // The turn finishes normally; the finding is applied at exit review instead.
    h.lead.finishTurn();
    await waitFor(() => responsesFor(h, 2).length > 0, { label: 'turn released' });
    const corrections = h.lead.prompts.filter((pr) => pr.isBelay);
    expect(corrections).toHaveLength(1);
    expect(corrections[0]!.text).toContain('checked your completed work'); // exit mode, not cancel mode
    expect(JSON.stringify(clientMessages(h.p))).toContain('1 fixed at exit review');
  });

  it('eyes stand down when the per-turn budget is exhausted; the turn continues', async () => {
    const fast = new FakeFastEye(['NONE']);
    fast.costPerCall = 0.2; // one call blows the default $0.10 budget
    const h = harness({ eyes: [FAST_EYE] }, { fast });

    startSession(h.p);
    sendPrompt(h.p, 2, 'Work');
    await waitFor(() => h.lead.activeId === 2, { label: 'turn started' });
    h.lead.completedEdit('e1', 'a.py', '', 'v1');
    await waitFor(() => fast.calls.length === 1, { label: 'first eye call' });
    h.lead.completedEdit('e2', 'a.py', 'v1', 'v2');
    h.lead.completedEdit('e3', 'a.py', 'v2', 'v3');
    h.lead.finishTurn();
    await waitFor(() => responsesFor(h, 2).length > 0, { label: 'turn released' });

    expect(fast.calls).toHaveLength(1); // stood down after the budget was spent
    expect(h.warnings.some((w) => w.includes('budget exhausted'))).toBe(true);
    expect(h.logs.some((l) => l.t === 'budget_exhausted')).toBe(true);
  });

  it('gets out of the way when the editor cancels the turn itself', async () => {
    const fast = new FakeFastEye(['NONE']);
    const h = harness({ eyes: [FAST_EYE] }, { fast });

    startSession(h.p);
    sendPrompt(h.p, 2, 'Work');
    await waitFor(() => h.lead.activeId === 2, { label: 'turn started' });
    h.p.clientIn.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: SESSION_ID } }) + '\n',
    );
    await waitFor(() => h.lead.cancels.length === 1, { label: 'cancel forwarded' });
    // FakeLead honors the (forwarded) editor cancel and responds cancelled.
    await waitFor(() => responsesFor(h, 2).length > 0, { label: 'cancelled response passes through' });
    expect((responsesFor(h, 2)[0]!.result as { stopReason: string }).stopReason).toBe('cancelled');
    expect(h.lead.prompts.filter((pr) => pr.isBelay)).toHaveLength(0);
  });
});

describe('session log', () => {
  it('records findings, interventions, and the turn summary — the measurability contract', async () => {
    const deep = new FakeDeepEye([FINDING_TOKEN_EXPIRY, 'NONE']);
    const h = harness({ eyes: [DEEP_EYE] }, { deep });
    h.lead.onPrompt = (prompt) => {
      if (prompt.isBelay) h.lead.finishTurn();
    };

    startSession(h.p);
    sendPrompt(h.p, 2, 'Add sessions');
    await waitFor(() => h.lead.activeId === 2, { label: 'turn started' });
    h.lead.finishTurn();
    await waitFor(() => responsesFor(h, 2).length > 0, { label: 'turn released' });

    const types = h.logs.map((l) => l.t);
    expect(types).toContain('turn_start');
    expect(types).toContain('eye_call');
    expect(types).toContain('finding');
    expect(types).toContain('intervention');
    expect(types).toContain('turn_summary');
    const summary = h.logs.find((l) => l.t === 'turn_summary')!;
    expect(summary).toMatchObject({ found: 1, fixedAtExit: 1, open: 0 });
  });
});
