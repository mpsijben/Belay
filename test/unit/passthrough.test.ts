import { describe, expect, it } from 'vitest';
import { makeProxy, tick } from '../helpers.js';

const line = (obj: object) => JSON.stringify(obj) + '\n';

describe('ProxyCore pass-through', () => {
  it('forwards client → agent byte-for-byte, including odd chunk boundaries', async () => {
    const p = makeProxy();
    // Deliberately weird formatting: extra spaces, unicode, CRLF. Transparency
    // means none of it may be normalized.
    const input = '{"jsonrpc":"2.0", "id": 1,  "method":"initialize"}\r\n{"jsonrpc":"2.0","method":"noot/é→"}\n';
    for (let i = 0; i < input.length; i += 7) {
      p.clientIn.write(Buffer.from(input.slice(i, i + 7), 'utf8'));
    }
    await tick();
    expect(p.agentReceived()).toBe(input);
    expect(p.clientReceived()).toBe('');
  });

  it('forwards agent → client byte-for-byte', async () => {
    const p = makeProxy();
    const input =
      line({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } }) +
      line({ jsonrpc: '2.0', method: 'session/update', params: { chunk: 'hi' } });
    p.agentIn.write(input);
    await tick();
    expect(p.clientReceived()).toBe(input);
  });

  it('forwards lines that are not valid JSON-RPC untouched', async () => {
    const p = makeProxy();
    p.agentIn.write('this is not json\n{"jsonrpc":"1.0"}\n');
    await tick();
    expect(p.clientReceived()).toBe('this is not json\n{"jsonrpc":"1.0"}\n');
    // Both lines still produce tap events, just without a parsed message.
    expect(p.events).toHaveLength(2);
    expect(p.events[0]!.message).toBeUndefined();
    expect(p.events[0]!.raw).toBe('this is not json');
  });

  it('publishes a tap event per message with direction, seq and parsed message', async () => {
    const p = makeProxy();
    p.clientIn.write(line({ jsonrpc: '2.0', id: 1, method: 'initialize' }));
    p.agentIn.write(line({ jsonrpc: '2.0', id: 1, result: {} }));
    p.clientIn.write(line({ jsonrpc: '2.0', method: 'session/cancel' }));
    await tick();
    expect(p.events.map((e) => e.direction)).toEqual([
      'clientToAgent',
      'agentToClient',
      'clientToAgent',
    ]);
    expect(p.events.map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(p.events[0]!.message).toMatchObject({ method: 'initialize', id: 1 });
    expect(p.events.every((e) => typeof e.timestamp === 'number')).toBe(true);
  });

  it('ends the agent stdin when the client hangs up, flushing a partial line', async () => {
    const p = makeProxy();
    let agentSawEnd = false;
    p.agentOut.on('finish', () => (agentSawEnd = true));
    p.clientIn.write('{"jsonrpc":"2.0","method":"a"}\npartial-without-newline');
    p.clientIn.end();
    await tick();
    expect(p.agentReceived()).toBe('{"jsonrpc":"2.0","method":"a"}\npartial-without-newline');
    expect(agentSawEnd).toBe(true);
  });

  it('tracks pending client requests and clears them on response', async () => {
    const p = makeProxy();
    p.clientIn.write(line({ jsonrpc: '2.0', id: 1, method: 'initialize' }));
    p.clientIn.write(line({ jsonrpc: '2.0', id: 'x', method: 'session/new' }));
    await tick();
    expect(p.proxy.pendingRequestCount).toBe(2);
    p.agentIn.write(line({ jsonrpc: '2.0', id: 1, result: {} }));
    await tick();
    expect(p.proxy.pendingRequestCount).toBe(1);
  });

  it('treats numeric and string ids as distinct (per JSON-RPC spec)', async () => {
    const p = makeProxy();
    p.clientIn.write(line({ jsonrpc: '2.0', id: 1, method: 'a' }));
    p.clientIn.write(line({ jsonrpc: '2.0', id: '1', method: 'b' }));
    await tick();
    expect(p.proxy.pendingRequestCount).toBe(2);
    p.agentIn.write(line({ jsonrpc: '2.0', id: '1', result: {} }));
    await tick();
    expect(p.proxy.pendingRequestCount).toBe(1);
  });

  it('failPendingRequests answers every unanswered request with a JSON-RPC error', async () => {
    const p = makeProxy();
    p.clientIn.write(line({ jsonrpc: '2.0', id: 7, method: 'session/prompt' }));
    p.clientIn.write(line({ jsonrpc: '2.0', id: 8, method: 'session/new' }));
    p.agentIn.write(line({ jsonrpc: '2.0', id: 8, result: {} }));
    await tick();

    const failed = p.proxy.failPendingRequests('agent process exited unexpectedly (code 1)');
    expect(failed).toBe(1);
    const outLines = p.clientReceived().trim().split('\n').map((l) => JSON.parse(l));
    expect(outLines).toHaveLength(2); // the real response for 8, the error for 7
    const error = outLines.find((m) => m.id === 7);
    expect(error.error.code).toBe(-32603);
    expect(error.error.message).toMatch(/agent process exited/);
    expect(p.proxy.pendingRequestCount).toBe(0);
  });

  it('adds well under 5ms per message on the forward path', async () => {
    const p = makeProxy();
    const count = 500;
    const durations: number[] = [];
    for (let i = 0; i < count; i++) {
      const start = process.hrtime.bigint();
      p.clientIn.write(line({ jsonrpc: '2.0', id: i, method: 'session/prompt', params: { i } }));
      durations.push(Number(process.hrtime.bigint() - start) / 1e6);
    }
    await tick();
    expect(p.agentReceived().trim().split('\n')).toHaveLength(count);
    const p95 = durations.sort((a, b) => a - b)[Math.floor(count * 0.95)]!;
    expect(p95).toBeLessThan(5);
  });
});
