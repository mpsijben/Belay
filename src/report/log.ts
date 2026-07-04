/**
 * JSONL session logging. At M0 this backs the `--trace` flag: one record per
 * wire message, both directions. From M1 on, findings, interventions and
 * outcomes land in the same format — the dataset that proves (or disproves)
 * Belay's value.
 */

import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { dirname } from 'node:path';
import type { TapEvent } from '../proxy/passthrough.js';

export interface TraceRecord {
  /** ISO-8601 timestamp. */
  ts: string;
  seq: number;
  /** "c2a" = editor → agent, "a2c" = agent → editor. */
  dir: 'c2a' | 'a2c';
  /** The parsed JSON-RPC message, when the line was valid JSON-RPC. */
  msg?: unknown;
  /** The raw line, only present when it could not be parsed. */
  raw?: string;
  /** True when the message was captured by a hold point before forwarding. */
  held?: boolean;
}

export function traceRecord(event: TapEvent): TraceRecord {
  return {
    ts: new Date(event.timestamp).toISOString(),
    seq: event.seq,
    dir: event.direction === 'clientToAgent' ? 'c2a' : 'a2c',
    ...(event.message !== undefined ? { msg: event.message } : { raw: event.raw }),
    ...(event.held ? { held: true } : {}),
  };
}

export class JsonlWriter {
  private readonly stream: WriteStream;

  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.stream = createWriteStream(path, { flags: 'a' });
  }

  write(record: object): void {
    this.stream.write(JSON.stringify(record) + '\n');
  }

  /** Flush and close; resolves when everything is on disk. */
  close(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.stream.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
  }
}
