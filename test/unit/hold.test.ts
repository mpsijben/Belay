import { describe, expect, it } from 'vitest';
import { makeProxy, tick, waitFor } from '../helpers.js';

const line = (obj: object) => JSON.stringify(obj) + '\n';

describe('hold points', () => {
  it('captures the matching response instead of forwarding it', async () => {
    const p = makeProxy();
    const hold = p.proxy.holdResponse(2, { timeoutMs: 5000 });

    p.agentIn.write(line({ jsonrpc: '2.0', method: 'session/update', params: {} }));
    p.agentIn.write(line({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } }));
    await tick();

    // The notification flowed; the response did not.
    expect(p.clientReceived()).toBe(line({ jsonrpc: '2.0', method: 'session/update', params: {} }));
    expect(hold.state).toBe('held');
    const captured = await hold.captured;
    expect(captured).toMatchObject({ id: 2, result: { stopReason: 'end_turn' } });

    // The tap still sees the held message, marked as held.
    const heldEvent = p.events.find((e) => e.held);
    expect(heldEvent?.message).toMatchObject({ id: 2 });
  });

  it('release() forwards the exact original bytes', async () => {
    const p = makeProxy();
    const hold = p.proxy.holdResponse('t-1', { timeoutMs: 5000 });
    const rawResponse = '{"jsonrpc":"2.0",  "id":"t-1", "result":{"k":"é→"}}\n'; // odd spacing on purpose
    p.agentIn.write(rawResponse);
    await tick();
    expect(p.clientReceived()).toBe('');

    hold.release();
    expect(p.clientReceived()).toBe(rawResponse);
    expect(hold.state).toBe('released');

    // Idempotent: releasing again must not duplicate the message.
    hold.release();
    expect(p.clientReceived()).toBe(rawResponse);
  });

  it('does not touch responses for other ids', async () => {
    const p = makeProxy();
    p.proxy.holdResponse(2, { timeoutMs: 5000 });
    p.agentIn.write(line({ jsonrpc: '2.0', id: 3, result: {} }));
    await tick();
    expect(p.clientReceived()).toBe(line({ jsonrpc: '2.0', id: 3, result: {} }));
  });

  it('auto-releases on timeout: a hold can delay a turn, never wedge it', async () => {
    const p = makeProxy();
    p.proxy.holdResponse(9, { timeoutMs: 50 });
    p.agentIn.write(line({ jsonrpc: '2.0', id: 9, result: {} }));
    await tick();
    expect(p.clientReceived()).toBe('');
    await waitFor(() => p.clientReceived().length > 0, { label: 'timeout auto-release' });
    expect(JSON.parse(p.clientReceived())).toMatchObject({ id: 9 });
  });

  it('cancel() before capture lets the response pass through untouched', async () => {
    const p = makeProxy();
    const hold = p.proxy.holdResponse(4, { timeoutMs: 5000 });
    hold.cancel();
    p.agentIn.write(line({ jsonrpc: '2.0', id: 4, result: {} }));
    await tick();
    expect(p.clientReceived()).toBe(line({ jsonrpc: '2.0', id: 4, result: {} }));
  });

  it('rejects a duplicate hold for the same request id', () => {
    const p = makeProxy();
    p.proxy.holdResponse(1, { timeoutMs: 1000 });
    expect(() => p.proxy.holdResponse(1, { timeoutMs: 1000 })).toThrow(/already registered/);
  });

  it('allows a new hold for the same id after the previous one released', async () => {
    const p = makeProxy();
    const first = p.proxy.holdResponse(1, { timeoutMs: 5000 });
    p.agentIn.write(line({ jsonrpc: '2.0', id: 1, result: { round: 1 } }));
    await tick();
    first.release();
    const second = p.proxy.holdResponse(1, { timeoutMs: 5000 });
    p.agentIn.write(line({ jsonrpc: '2.0', id: 1, result: { round: 2 } }));
    await tick();
    expect(second.state).toBe('held');
    second.release();
    const responses = p.clientReceived().trim().split('\n').map((l) => JSON.parse(l));
    expect(responses.map((r) => r.result.round)).toEqual([1, 2]);
  });

  it('releaseAllHolds flushes every held response (shutdown path)', async () => {
    const p = makeProxy();
    p.proxy.holdResponse(1, { timeoutMs: 60000 });
    p.proxy.holdResponse(2, { timeoutMs: 60000 });
    p.agentIn.write(line({ jsonrpc: '2.0', id: 1, result: {} }));
    p.agentIn.write(line({ jsonrpc: '2.0', id: 2, result: {} }));
    await tick();
    expect(p.clientReceived()).toBe('');
    p.proxy.releaseAllHolds();
    const ids = p.clientReceived().trim().split('\n').map((l) => JSON.parse(l).id);
    expect(ids.sort()).toEqual([1, 2]);
  });
});
