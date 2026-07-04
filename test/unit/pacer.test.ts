import { describe, expect, it } from 'vitest';
import { InterventionPacer } from '../../src/intervene/pacer.js';
import { routeFindings } from '../../src/intervene/ladder.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import type { Finding } from '../../src/eyes/dedup.js';

const finding = (description: string, severity: Finding['severity'] = 'warning'): Finding => ({
  lens: 'security',
  eye: 'test-eye',
  severity,
  description,
});

const options = { cooldownMs: 20_000, minNewLines: 15, maxInterventionsPerTurn: 5 };

describe('InterventionPacer (Lion port)', () => {
  it('releases the first intervention of a turn immediately', () => {
    const pacer = new InterventionPacer(options);
    pacer.startTurn();
    pacer.add([finding('a')]);
    expect(pacer.poll(1000, 0)).toEqual([finding('a')]);
    expect(pacer.interventionsUsed).toBe(1);
  });

  it('returns null with nothing pending', () => {
    const pacer = new InterventionPacer(options);
    pacer.startTurn();
    expect(pacer.poll(1000, 0)).toBeNull();
  });

  it('holds the second batch during cooldown even with plenty of progress', () => {
    const pacer = new InterventionPacer(options);
    pacer.startTurn();
    pacer.add([finding('a')]);
    pacer.poll(1000, 0);
    pacer.add([finding('b')]);
    expect(pacer.poll(1000 + 19_999, 100)).toBeNull();
  });

  it('holds after cooldown when progress is insufficient — time alone is not enough', () => {
    const pacer = new InterventionPacer(options);
    pacer.startTurn();
    pacer.add([finding('a')]);
    pacer.poll(1000, 0);
    pacer.add([finding('b')]);
    expect(pacer.poll(1000 + 60_000, 14)).toBeNull();
  });

  it('releases when BOTH cooldown and progress have passed, as one batch', () => {
    const pacer = new InterventionPacer(options);
    pacer.startTurn();
    pacer.add([finding('a')]);
    pacer.poll(1000, 0);
    pacer.add([finding('b')]);
    pacer.add([finding('c')]);
    const batch = pacer.poll(1000 + 20_000, 15);
    expect(batch).toEqual([finding('b'), finding('c')]);
    expect(pacer.interventionsUsed).toBe(2);
  });

  it('measures cooldown and progress from the LAST intervention', () => {
    const pacer = new InterventionPacer(options);
    pacer.startTurn();
    pacer.add([finding('a')]);
    pacer.poll(1000, 0);
    pacer.add([finding('b')]);
    pacer.poll(21_000, 20); // second intervention at t=21s, 20 lines
    pacer.add([finding('c')]);
    expect(pacer.poll(21_000 + 19_000, 40)).toBeNull(); // cooldown from 21s not passed
    expect(pacer.poll(21_000 + 20_000, 34)).toBeNull(); // only 14 new lines since 20
    expect(pacer.poll(21_000 + 20_000, 35)).toEqual([finding('c')]);
  });

  it('stops releasing at the per-turn intervention budget', () => {
    const pacer = new InterventionPacer({ ...options, cooldownMs: 0, minNewLines: 0, maxInterventionsPerTurn: 2 });
    pacer.startTurn();
    pacer.add([finding('a')]);
    expect(pacer.poll(1, 1)).not.toBeNull();
    pacer.add([finding('b')]);
    expect(pacer.poll(2, 2)).not.toBeNull();
    expect(pacer.exhausted).toBe(true);
    pacer.add([finding('c')]);
    expect(pacer.poll(3, 3)).toBeNull();
    // Nothing dropped: the leftover is drained at turn end.
    expect(pacer.drain()).toEqual([finding('c')]);
  });

  it('drain returns pending findings without counting an intervention', () => {
    const pacer = new InterventionPacer(options);
    pacer.startTurn();
    pacer.add([finding('a')]);
    pacer.poll(1000, 0);
    pacer.add([finding('b')]);
    expect(pacer.drain()).toEqual([finding('b')]);
    expect(pacer.drain()).toEqual([]);
    expect(pacer.interventionsUsed).toBe(1);
  });

  it('startTurn resets everything, restoring first-immediate', () => {
    const pacer = new InterventionPacer(options);
    pacer.startTurn();
    pacer.add([finding('a')]);
    pacer.poll(1000, 0);
    pacer.startTurn();
    pacer.add([finding('b')]);
    expect(pacer.poll(1001, 0)).toEqual([finding('b')]); // immediate again
  });
});

describe('routeFindings (ladder)', () => {
  const severity = DEFAULT_CONFIG.severity; // info→annotate, warning→exit_review, critical→cancel

  it('routes by severity per the configured map', () => {
    const routed = routeFindings(
      [finding('note', 'info'), finding('bug', 'warning'), finding('exploit', 'critical')],
      severity,
      true,
    );
    expect(routed.annotate.map((f) => f.description)).toEqual(['note']);
    expect(routed.exit.map((f) => f.description)).toEqual(['bug']);
    expect(routed.cancel.map((f) => f.description)).toEqual(['exploit']);
  });

  it('degrades cancel to exit review when the agent does not honor cancel', () => {
    const routed = routeFindings([finding('exploit', 'critical')], severity, false);
    expect(routed.cancel).toEqual([]);
    expect(routed.exit.map((f) => f.description)).toEqual(['exploit']);
  });

  it('respects a config that turns cancel off entirely', () => {
    const routed = routeFindings([finding('exploit', 'critical')], { ...severity, critical: 'exit_review' }, true);
    expect(routed.cancel).toEqual([]);
    expect(routed.exit).toHaveLength(1);
  });
});
