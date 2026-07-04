import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { JsonlWriter, traceRecord } from '../../src/report/log.js';
import type { TapEvent } from '../../src/proxy/passthrough.js';

describe('traceRecord', () => {
  const base: TapEvent = {
    direction: 'clientToAgent',
    seq: 0,
    timestamp: 1750000000000,
    raw: '{"jsonrpc":"2.0","method":"session/cancel"}',
    message: { jsonrpc: '2.0', method: 'session/cancel' },
  };

  it('records parsed messages under msg with a short direction code', () => {
    const record = traceRecord(base);
    expect(record).toEqual({
      ts: new Date(1750000000000).toISOString(),
      seq: 0,
      dir: 'c2a',
      msg: { jsonrpc: '2.0', method: 'session/cancel' },
    });
  });

  it('falls back to raw for unparseable lines', () => {
    const record = traceRecord({ ...base, direction: 'agentToClient', message: undefined, raw: 'garbage' });
    expect(record.dir).toBe('a2c');
    expect(record.raw).toBe('garbage');
    expect('msg' in record).toBe(false);
  });

  it('marks held messages', () => {
    expect(traceRecord({ ...base, held: true }).held).toBe(true);
    expect('held' in traceRecord(base)).toBe(false);
  });
});

describe('JsonlWriter', () => {
  it('creates parent directories and appends one JSON object per line', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'belay-log-'));
    const path = join(dir, 'nested', 'deeper', 'trace.jsonl');
    const writer = new JsonlWriter(path);
    writer.write({ a: 1 });
    writer.write({ b: 'twee' });
    await writer.close();

    const lines = readFileSync(path, 'utf8').trim().split('\n');
    expect(lines.map((l) => JSON.parse(l))).toEqual([{ a: 1 }, { b: 'twee' }]);
  });

  it('appends across writers (flags: a)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'belay-log-'));
    const path = join(dir, 'trace.jsonl');
    const first = new JsonlWriter(path);
    first.write({ session: 1 });
    await first.close();
    const second = new JsonlWriter(path);
    second.write({ session: 2 });
    await second.close();

    const lines = readFileSync(path, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
  });
});
