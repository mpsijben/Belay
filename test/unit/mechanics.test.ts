import { describe, expect, it } from 'vitest';
import {
  annotationNotification,
  correctionPromptParams,
  summaryNotification,
  synthesizedTurnResponse,
} from '../../src/intervene/mechanics.js';
import { emptyTurnStats, summaryText } from '../../src/report/summary.js';
import type { Finding } from '../../src/eyes/dedup.js';

const finding: Finding = {
  lens: 'security',
  eye: 'gemini-flash',
  severity: 'critical',
  description: 'password compared with ==',
  file: 'auth.py',
};

describe('mechanics builders', () => {
  it('annotation is a session/update message chunk naming lens and file', () => {
    const msg = annotationNotification('sess', [finding]) as { method: string; params: never };
    expect(msg.method).toBe('session/update');
    const text = (msg.params as { update: { content: { text: string } } }).update.content.text;
    expect(text).toContain('Belay [critical/security] password compared with == (auth.py)');
  });

  it('correction prompt batches findings, numbered, with mode-specific intro', () => {
    const exit = correctionPromptParams('sess', [finding, { ...finding, description: 'other', file: undefined as never }], 'exit') as {
      sessionId: string;
      prompt: { text: string }[];
    };
    expect(exit.sessionId).toBe('sess');
    const text = exit.prompt[0]!.text;
    expect(text).toContain('checked your completed work');
    expect(text).toContain('1. [critical/security] password compared with == (auth.py)');
    expect(text).toContain('2. [critical/security] other');

    const cancel = correctionPromptParams('sess', [finding], 'cancel') as { prompt: { text: string }[] };
    expect(cancel.prompt[0]!.text).toContain('cancelled your turn');
  });

  it('synthesized response reuses the correction result and falls back to end_turn', () => {
    expect(synthesizedTurnResponse(7, { stopReason: 'end_turn', usage: {} })).toEqual({
      jsonrpc: '2.0',
      id: 7,
      result: { stopReason: 'end_turn', usage: {} },
    });
    expect(synthesizedTurnResponse('x', null)).toEqual({ jsonrpc: '2.0', id: 'x', result: { stopReason: 'end_turn' } });
  });

  it('summary notification wraps the text as a chunk', () => {
    const msg = summaryNotification('sess', 'Belay: 1 finding — 1 fixed at exit review, 0 open.') as { params: never };
    const text = (msg.params as { update: { content: { text: string } } }).update.content.text;
    expect(text).toContain('Belay: 1 finding');
  });
});

describe('summaryText', () => {
  it('is silent when clean — the design rule', () => {
    expect(summaryText(emptyTurnStats())).toBeNull();
  });

  it('reports the counts that are non-zero', () => {
    expect(summaryText({ found: 3, fixedMidTurn: 1, fixedAtExit: 1, annotated: 0, open: 1, eyeCostUsd: 0.02 })).toBe(
      'Belay: 3 findings — 1 fixed mid-turn, 1 fixed at exit review, 1 open.',
    );
    expect(summaryText({ found: 1, fixedMidTurn: 0, fixedAtExit: 0, annotated: 1, open: 0, eyeCostUsd: 0 })).toBe(
      'Belay: 1 finding — 1 annotated, 0 open.',
    );
  });
});
