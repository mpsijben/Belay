import { PassThrough } from 'node:stream';
import { ProxyCore, type TapEvent } from '../src/proxy/passthrough.js';

/** A ProxyCore wired to in-memory streams, with capture buffers on both outputs. */
export function makeProxy() {
  const clientIn = new PassThrough();
  const clientOut = new PassThrough();
  const agentIn = new PassThrough();
  const agentOut = new PassThrough();

  const toAgent: Buffer[] = [];
  const toClient: Buffer[] = [];
  agentOut.on('data', (chunk: Buffer) => toAgent.push(chunk));
  clientOut.on('data', (chunk: Buffer) => toClient.push(chunk));

  const events: TapEvent[] = [];
  const proxy = new ProxyCore({ clientIn, clientOut, agentIn, agentOut });
  proxy.tap.on('message', (event) => events.push(event));

  return {
    proxy,
    clientIn,
    clientOut,
    agentIn,
    agentOut,
    events,
    agentReceived: () => Buffer.concat(toAgent).toString('utf8'),
    clientReceived: () => Buffer.concat(toClient).toString('utf8'),
  };
}

/** Wait until the accumulated string output satisfies a predicate. */
export async function waitFor(
  condition: () => boolean,
  { timeoutMs = 2000, label = 'condition' } = {},
): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Yield to the event loop so stream 'data' handlers run. */
export function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
