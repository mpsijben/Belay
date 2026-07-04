import { describe, expect, it } from 'vitest';
import { EyeScheduler, formatDiffBody, formatPlanBody } from '../../src/eyes/scheduler.js';
import { SessionModel } from '../../src/session/model.js';
import { tryParse } from '../../src/proxy/wire.js';
import type { TapEvent } from '../../src/proxy/passthrough.js';
import type { EyeContext } from '../../src/eyes/lens.js';

let seq = 0;
function feed(model: SessionModel, direction: 'clientToAgent' | 'agentToClient', message: object): void {
  const raw = JSON.stringify(message);
  const event: TapEvent = { direction, seq: seq++, timestamp: 1000, raw, message: tryParse(raw)! };
  model.handleTap(event);
}

function startTurn(model: SessionModel): void {
  feed(model, 'clientToAgent', {
    jsonrpc: '2.0',
    id: 1,
    method: 'session/prompt',
    params: { sessionId: 's', prompt: [{ type: 'text', text: 'build the thing' }] },
  });
}

function chunk(model: SessionModel, text: string): void {
  feed(model, 'agentToClient', {
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
  });
}

describe('EyeScheduler', () => {
  it('triggers on plan with formatted intent', () => {
    const model = new SessionModel();
    const triggers: EyeContext[] = [];
    new EyeScheduler(model, { outputReviewChars: 1000 }, (ctx) => triggers.push(ctx));
    startTurn(model);
    feed(model, 'agentToClient', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's', update: { sessionUpdate: 'plan', entries: [{ content: 'add auth endpoint' }] } },
    });
    expect(triggers).toHaveLength(1);
    expect(triggers[0]!.kind).toBe('plan');
    expect(triggers[0]!.body).toContain('add auth endpoint');
    expect(triggers[0]!.body).toContain('build the thing');
  });

  it('triggers on completed edits with the diff', () => {
    const model = new SessionModel();
    const triggers: EyeContext[] = [];
    new EyeScheduler(model, { outputReviewChars: 1000 }, (ctx) => triggers.push(ctx));
    startTurn(model);
    feed(model, 'agentToClient', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c1',
          kind: 'edit',
          status: 'completed',
          content: [{ type: 'diff', path: 'auth.py', oldText: 'a', newText: 'b' }],
        },
      },
    });
    expect(triggers).toHaveLength(1);
    expect(triggers[0]!.kind).toBe('diff');
    expect(triggers[0]!.body).toContain('FILE: auth.py');
  });

  it('falls back to output-budget reviews for prose-only agents, resetting per review', () => {
    const model = new SessionModel();
    const triggers: EyeContext[] = [];
    new EyeScheduler(model, { outputReviewChars: 100 }, (ctx) => triggers.push(ctx));
    startTurn(model);
    chunk(model, 'x'.repeat(60));
    expect(triggers).toHaveLength(0);
    chunk(model, 'y'.repeat(60)); // 120 chars total → trigger
    expect(triggers).toHaveLength(1);
    expect(triggers[0]!.kind).toBe('output');
    chunk(model, 'z'.repeat(60)); // only 60 since last review
    expect(triggers).toHaveLength(1);
    chunk(model, 'z'.repeat(60));
    expect(triggers).toHaveLength(2);
  });

  it('an edit review resets the output budget (no redundant prose review)', () => {
    const model = new SessionModel();
    const triggers: EyeContext[] = [];
    new EyeScheduler(model, { outputReviewChars: 100 }, (ctx) => triggers.push(ctx));
    startTurn(model);
    chunk(model, 'x'.repeat(90));
    feed(model, 'agentToClient', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 'c1', kind: 'edit', status: 'completed' } },
    });
    expect(triggers.map((t) => t.kind)).toEqual(['diff']);
    chunk(model, 'x'.repeat(20)); // 110 total, but only 20 since the diff review
    expect(triggers.map((t) => t.kind)).toEqual(['diff']);
  });

  it('disables the output trigger when configured to 0', () => {
    const model = new SessionModel();
    const triggers: EyeContext[] = [];
    new EyeScheduler(model, { outputReviewChars: 0 }, (ctx) => triggers.push(ctx));
    startTurn(model);
    chunk(model, 'x'.repeat(10_000));
    expect(triggers).toHaveLength(0);
  });
});

describe('body formatters', () => {
  it('formatPlanBody lists entries with priorities', () => {
    const body = formatPlanBody('task', [{ content: 'step', priority: 'high' }]);
    expect(body).toContain('- step (priority: high)');
  });

  it('formatDiffBody includes before/after and handles missing oldText', () => {
    const body = formatDiffBody('task', {
      toolCallId: 'c',
      status: 'completed',
      diffs: [{ path: 'new.py', oldText: null, newText: 'print(1)' }],
    });
    expect(body).toContain('(new file)');
    expect(body).toContain('print(1)');
  });
});
