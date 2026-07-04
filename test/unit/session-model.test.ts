import { describe, expect, it } from 'vitest';
import { asSessionUpdate } from '../../src/session/acp-events.js';
import { SessionModel, type TurnState } from '../../src/session/model.js';
import { tryParse } from '../../src/proxy/wire.js';
import type { TapEvent } from '../../src/proxy/passthrough.js';

let seq = 0;
function tap(direction: 'clientToAgent' | 'agentToClient', message: object): TapEvent {
  const raw = JSON.stringify(message);
  return { direction, seq: seq++, timestamp: 1000 + seq, raw, message: tryParse(raw)! };
}

const promptRequest = tap('clientToAgent', {
  jsonrpc: '2.0',
  id: 2,
  method: 'session/prompt',
  params: { sessionId: 'sess_1', prompt: [{ type: 'text', text: 'Fix the bug' }] },
});

function update(update: object): TapEvent {
  return tap('agentToClient', {
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 'sess_1', update },
  });
}

describe('asSessionUpdate', () => {
  it('parses message chunks, tool calls, and plans', () => {
    const chunk = asSessionUpdate(
      tryParse(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 's',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } },
          },
        }),
      )!,
    );
    expect(chunk).toEqual({ sessionId: 's', update: { kind: 'agentMessageChunk', text: 'hi' } });
  });

  it('returns undefined for other methods and malformed updates', () => {
    expect(asSessionUpdate(tryParse('{"jsonrpc":"2.0","method":"session/cancel"}')!)).toBeUndefined();
    expect(
      asSessionUpdate(
        tryParse('{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"exotic_thing"}}}')!,
      ),
    ).toBeUndefined();
  });
});

describe('SessionModel', () => {
  it('starts a turn on session/prompt with prompt text and session id', () => {
    const model = new SessionModel();
    const started: TurnState[] = [];
    model.on('turnStarted', (turn) => started.push(turn));
    model.handleTap(promptRequest);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ turnId: 2, sessionId: 'sess_1', prompt: 'Fix the bug', active: true });
  });

  it('accumulates output chars, lines, and tail from message chunks', () => {
    const model = new SessionModel();
    model.handleTap(promptRequest);
    model.handleTap(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'line one\nline two\n' } }));
    model.handleTap(update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking\n' } }));
    const turn = model.currentTurn!;
    expect(turn.outputChars).toBe(27);
    expect(turn.outputLines).toBe(3);
    expect(turn.outputTail).toBe('line one\nline two\n'); // thoughts are not part of the visible tail
  });

  it('emits editCompleted when an edit tool call reaches completed (via update)', () => {
    const model = new SessionModel();
    const completed: string[] = [];
    model.on('editCompleted', (_turn, call) => completed.push(call.toolCallId));
    model.handleTap(promptRequest);
    model.handleTap(
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'c1',
        kind: 'edit',
        status: 'in_progress',
        content: [{ type: 'diff', path: 'a.py', oldText: 'x', newText: 'y' }],
      }),
    );
    expect(completed).toEqual([]);
    model.handleTap(update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' }));
    expect(completed).toEqual(['c1']);
    expect(model.currentTurn!.toolCalls.get('c1')!.diffs).toHaveLength(1);
  });

  it('emits editCompleted for tool calls that arrive already completed', () => {
    const model = new SessionModel();
    const completed: string[] = [];
    model.on('editCompleted', (_turn, call) => completed.push(call.toolCallId));
    model.handleTap(promptRequest);
    model.handleTap(update({ sessionUpdate: 'tool_call', toolCallId: 'c2', kind: 'edit', status: 'completed' }));
    expect(completed).toEqual(['c2']);
  });

  it('does not emit editCompleted for non-edit tools', () => {
    const model = new SessionModel();
    const completed: string[] = [];
    model.on('editCompleted', () => completed.push('x'));
    model.handleTap(promptRequest);
    model.handleTap(update({ sessionUpdate: 'tool_call', toolCallId: 'c3', kind: 'execute', status: 'completed' }));
    expect(completed).toEqual([]);
  });

  it('emits plan and stores entries', () => {
    const model = new SessionModel();
    let entries: unknown;
    model.on('plan', (_turn, e) => (entries = e));
    model.handleTap(promptRequest);
    model.handleTap(update({ sessionUpdate: 'plan', entries: [{ content: 'step 1', priority: 'high' }] }));
    expect(entries).toEqual([{ content: 'step 1', priority: 'high' }]);
  });

  it('ends the turn when the prompt response is observed', () => {
    const model = new SessionModel();
    const ended: TurnState[] = [];
    model.on('turnEnded', (turn) => ended.push(turn));
    model.handleTap(promptRequest);
    model.handleTap(tap('agentToClient', { jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } }));
    expect(ended).toHaveLength(1);
    expect(ended[0]!.active).toBe(false);
  });

  it('marks a turn cancelled when the editor sends session/cancel', () => {
    const model = new SessionModel();
    let cancelled = false;
    model.on('clientCancelled', () => (cancelled = true));
    model.handleTap(promptRequest);
    model.handleTap(tap('clientToAgent', { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'sess_1' } }));
    expect(cancelled).toBe(true);
    expect(model.currentTurn!.cancelledByClient).toBe(true);
  });

  it('ignores updates for other sessions', () => {
    const model = new SessionModel();
    model.handleTap(promptRequest);
    model.handleTap(
      tap('agentToClient', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'other',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'nope' } },
        },
      }),
    );
    expect(model.currentTurn!.outputChars).toBe(0);
  });
});
