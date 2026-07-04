/** ProxyCore's Belay-originated traffic: own requests, injection, discard. */

import { describe, expect, it } from 'vitest';
import { makeProxy, tick, waitFor } from '../helpers.js';

const line = (obj: object) => JSON.stringify(obj) + '\n';

describe('sendRequestToAgent', () => {
  it('writes a request with a belay: id and resolves with the intercepted response', async () => {
    const p = makeProxy();
    const pending = p.proxy.sendRequestToAgent('session/prompt', { sessionId: 's' }, { timeoutMs: 5000 });
    await tick();

    const sent = JSON.parse(p.agentReceived().trim());
    expect(sent.method).toBe('session/prompt');
    expect(sent.id).toMatch(/^belay:\d+$/);

    p.agentIn.write(line({ jsonrpc: '2.0', id: sent.id, result: { stopReason: 'end_turn' } }));
    const response = await pending;
    expect(response).toMatchObject({ id: sent.id, result: { stopReason: 'end_turn' } });
    // The editor never sees Belay's private traffic.
    expect(p.clientReceived()).toBe('');
    // But the tap does, marked as belay.
    expect(p.events.find((e) => e.belay)).toBeDefined();
  });

  it('does not confuse belay responses with editor request tracking', async () => {
    const p = makeProxy();
    p.clientIn.write(line({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: {} }));
    const pending = p.proxy.sendRequestToAgent('session/prompt', {}, { timeoutMs: 5000 });
    await tick();
    expect(p.proxy.pendingRequestCount).toBe(1);

    const belayId = JSON.parse(p.agentReceived().trim().split('\n')[1]!).id;
    p.agentIn.write(line({ jsonrpc: '2.0', id: belayId, result: {} }));
    await pending;
    expect(p.proxy.pendingRequestCount).toBe(1); // editor's request still pending
  });

  it('rejects on timeout', async () => {
    const p = makeProxy();
    await expect(p.proxy.sendRequestToAgent('session/prompt', {}, { timeoutMs: 30 })).rejects.toThrow(/timed out/);
  });

  it('abortBelayRequests rejects everything in flight', async () => {
    const p = makeProxy();
    const pending = p.proxy.sendRequestToAgent('session/prompt', {}, { timeoutMs: 60_000 });
    p.proxy.abortBelayRequests('agent process exited');
    await expect(pending).rejects.toThrow(/agent process exited/);
  });
});

describe('sendNotificationToAgent / injectToClient', () => {
  it('writes a notification to the agent side only', async () => {
    const p = makeProxy();
    p.proxy.sendNotificationToAgent('session/cancel', { sessionId: 's' });
    await tick();
    expect(JSON.parse(p.agentReceived().trim())).toEqual({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: 's' },
    });
    expect(p.clientReceived()).toBe('');
  });

  it('injects messages to the editor side only', async () => {
    const p = makeProxy();
    p.proxy.injectToClient({ jsonrpc: '2.0', method: 'session/update', params: { note: true } });
    await tick();
    expect(JSON.parse(p.clientReceived().trim()).params).toEqual({ note: true });
    expect(p.agentReceived()).toBe('');
  });
});

describe('hold discard', () => {
  it('discard ends the hold without forwarding, freeing the id for a synthesized answer', async () => {
    const p = makeProxy();
    const hold = p.proxy.holdResponse(2, { timeoutMs: 60_000 });
    p.clientIn.write(line({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: {} }));
    p.agentIn.write(line({ jsonrpc: '2.0', id: 2, result: { stopReason: 'cancelled' } }));
    await waitFor(() => hold.state === 'held');

    hold.discard();
    await tick();
    // Nothing was forwarded...
    expect(p.clientReceived()).toBe('');
    // ...and a synthesized response can take its place.
    p.proxy.injectToClient({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } });
    await tick();
    expect(JSON.parse(p.clientReceived().trim()).result.stopReason).toBe('end_turn');
    // Releasing after discard must not resurrect the discarded bytes.
    hold.release();
    await tick();
    expect(p.clientReceived().trim().split('\n')).toHaveLength(1);
  });
});
