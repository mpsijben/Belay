/**
 * The proxy core: bidirectional pass-through between editor and agent.
 *
 * This is the only component on the hot path, and it obeys the design rules
 * from docs/architecture.md:
 *
 *  - Transparent by default: every line is forwarded byte-for-byte, in order.
 *    Parsing happens on a copy for observation; forwarding never re-encodes.
 *  - Forward first, observe async: tap subscribers are notified after the
 *    bytes are already on their way, and can never block or delay them.
 *  - Hold points are the one deliberate exception to pass-through: the
 *    Intervention Engine (M1+) may hold a specific agent→client *response*
 *    (by request id). Every hold has a timeout with a pass-through fallback,
 *    so a Belay bug can delay a turn but never wedge it.
 */

import { EventEmitter } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import {
  LineDecoder,
  classify,
  encode,
  errorResponse,
  tryParse,
  INTERNAL_ERROR,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcRequest,
} from './wire.js';

/** `clientToAgent` = editor → agent; `agentToClient` = agent → editor. */
export type Direction = 'clientToAgent' | 'agentToClient';

export interface TapEvent {
  direction: Direction;
  /** Monotonic sequence number across both directions. */
  seq: number;
  /** Epoch milliseconds at the moment the line was handled. */
  timestamp: number;
  /** The exact wire line (without its trailing newline). */
  raw: string;
  /** Parsed JSON-RPC message, absent when the line was not valid JSON-RPC. */
  message?: JsonRpcMessage;
  /** True when this message was captured by a hold point instead of being forwarded immediately. */
  held?: boolean;
  /** True when this was the agent's response to a Belay-originated request (consumed, not forwarded). */
  belay?: boolean;
}

export type HoldState = 'waiting' | 'held' | 'released';

/**
 * A registered hold point on the agent's response to a specific request id.
 * Exactly one of `release()` / `cancel()` / `discard()` / the timeout ends
 * the hold. Every path except an explicit `discard()` forwards the response —
 * a hold can delay, never silently drop. `discard()` exists for exactly one
 * choreography (rung 3): the caller consumes the captured response and takes
 * on the obligation to answer the editor's request itself.
 */
export interface HoldHandle {
  readonly id: JsonRpcId;
  readonly state: HoldState;
  /** Resolves with the parsed response the moment the agent sends it. */
  readonly captured: Promise<JsonRpcMessage>;
  /** Forward the held response to the editor now. Idempotent. */
  release(): void;
  /**
   * Stop holding. If the response was already captured it is forwarded now;
   * if it has not arrived yet it will pass through untouched when it does.
   */
  cancel(): void;
  /**
   * End the hold WITHOUT forwarding the captured response. The caller must
   * answer the editor's request another way (e.g. a synthesized response
   * after cancel-and-correct), or the editor hangs.
   */
  discard(): void;
}

export interface ProxyStreams {
  /** editor → belay (typically process.stdin) */
  clientIn: Readable;
  /** belay → editor (typically process.stdout) */
  clientOut: Writable;
  /** agent → belay (the agent's stdout) */
  agentIn: Readable;
  /** belay → agent (the agent's stdin) */
  agentOut: Writable;
}

export interface HoldOptions {
  /** Auto-release deadline, counted from the moment the response is captured. */
  timeoutMs: number;
}

interface ProxyCoreEvents {
  /** The editor closed its side; the agent's stdin has been ended. */
  clientEnd: [];
  /** The agent's stdout ended. */
  agentEnd: [];
}

const NEWLINE_BUF = Buffer.from('\n');

/** Map key for JSON-RPC ids: `1` and `"1"` are distinct ids per spec. */
function idKey(id: JsonRpcId): string {
  return typeof id === 'number' ? `n:${id}` : `s:${id}`;
}

class Hold implements HoldHandle {
  private stateValue: HoldState = 'waiting';
  private rawLine: Buffer | null = null;
  private timer: NodeJS.Timeout | null = null;
  private resolveCaptured!: (message: JsonRpcMessage) => void;
  readonly captured: Promise<JsonRpcMessage>;

  constructor(
    readonly id: JsonRpcId,
    private readonly timeoutMs: number,
    private readonly forward: (raw: Buffer) => void,
    private readonly unregister: () => void,
  ) {
    this.captured = new Promise((resolve) => {
      this.resolveCaptured = resolve;
    });
  }

  get state(): HoldState {
    return this.stateValue;
  }

  /** Called by the proxy when the matching response arrives. */
  capture(raw: Buffer, message: JsonRpcMessage): void {
    this.stateValue = 'held';
    this.rawLine = raw;
    this.timer = setTimeout(() => this.release(), this.timeoutMs);
    this.resolveCaptured(message);
  }

  release(): void {
    if (this.stateValue === 'released') return;
    const wasHeld = this.stateValue === 'held';
    this.stateValue = 'released';
    if (this.timer) clearTimeout(this.timer);
    this.unregister();
    if (wasHeld && this.rawLine) this.forward(this.rawLine);
  }

  cancel(): void {
    this.release();
  }

  discard(): void {
    if (this.stateValue === 'released') return;
    this.stateValue = 'released';
    if (this.timer) clearTimeout(this.timer);
    this.unregister();
    this.rawLine = null;
  }
}

export class ProxyCore extends EventEmitter<ProxyCoreEvents> {
  /** All observation happens here; subscribers can never block forwarding. */
  readonly tap = new EventEmitter<{ message: [TapEvent] }>();

  private seq = 0;
  private belaySeq = 0;
  private readonly holds = new Map<string, Hold>();
  private readonly pendingClientRequests = new Map<string, JsonRpcId>();
  private readonly pendingBelayRequests = new Map<
    string,
    { resolve: (response: JsonRpcMessage) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly clientDecoder = new LineDecoder();
  private readonly agentDecoder = new LineDecoder();

  constructor(private readonly streams: ProxyStreams) {
    super();
    streams.clientIn.on('data', (chunk: Buffer) => {
      for (const line of this.clientDecoder.push(chunk)) {
        this.handleLine('clientToAgent', line);
      }
    });
    streams.clientIn.on('end', () => {
      const rest = this.clientDecoder.flush();
      if (rest) this.streams.agentOut.write(rest);
      this.streams.agentOut.end();
      this.emit('clientEnd');
    });

    streams.agentIn.on('data', (chunk: Buffer) => {
      for (const line of this.agentDecoder.push(chunk)) {
        this.handleLine('agentToClient', line);
      }
    });
    streams.agentIn.on('end', () => {
      const rest = this.agentDecoder.flush();
      if (rest) this.streams.clientOut.write(rest);
      this.emit('agentEnd');
    });
  }

  /**
   * Register a hold point on the agent's response to `id`.
   * Throws if a hold for that id already exists — holds are enumerated and
   * deliberate; a double registration is a bug in the caller.
   */
  holdResponse(id: JsonRpcId, options: HoldOptions): HoldHandle {
    const key = idKey(id);
    if (this.holds.has(key)) {
      throw new Error(`hold already registered for request id ${JSON.stringify(id)}`);
    }
    const hold = new Hold(
      id,
      options.timeoutMs,
      (raw) => this.writeLine(this.streams.clientOut, raw),
      () => this.holds.delete(key),
    );
    this.holds.set(key, hold);
    return hold;
  }

  /** Forward every held response immediately (shutdown path: never wedge). */
  releaseAllHolds(): void {
    for (const hold of [...this.holds.values()]) hold.release();
  }

  /**
   * Answer every editor request the agent never responded to with a JSON-RPC
   * error, so an agent crash surfaces in the editor instead of hanging it.
   */
  failPendingRequests(message: string, code: number = INTERNAL_ERROR): number {
    const pending = [...this.pendingClientRequests.values()];
    this.pendingClientRequests.clear();
    for (const id of pending) {
      this.streams.clientOut.write(encode(errorResponse(id, code, message)));
    }
    return pending.length;
  }

  get pendingRequestCount(): number {
    return this.pendingClientRequests.size;
  }

  /**
   * Send a Belay-originated request to the agent (Belay is a full ACP client
   * toward the agent — this is what makes exit-review and cancel-correct
   * prompts possible). The response is intercepted and never reaches the
   * editor. Ids live in the reserved "belay:N" string namespace.
   */
  sendRequestToAgent(method: string, params: unknown, options: { timeoutMs: number }): Promise<JsonRpcMessage> {
    const id = `belay:${this.belaySeq++}`;
    return new Promise<JsonRpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingBelayRequests.delete(idKey(id));
        reject(new Error(`belay request ${method} (id ${id}) timed out after ${options.timeoutMs}ms`));
      }, options.timeoutMs);
      this.pendingBelayRequests.set(idKey(id), { resolve, reject, timer });
      this.streams.agentOut.write(encode({ jsonrpc: '2.0', id, method, params } as JsonRpcMessage));
    });
  }

  /** Send a Belay-originated notification to the agent (e.g. session/cancel). */
  sendNotificationToAgent(method: string, params: unknown): void {
    this.streams.agentOut.write(encode({ jsonrpc: '2.0', method, params } as JsonRpcMessage));
  }

  /**
   * Inject a Belay-originated message toward the editor: annotation chunks,
   * the per-turn summary, or a synthesized response after cancel-correct.
   * Belay only ever ADDS messages; it never rewrites the agent's words.
   */
  injectToClient(message: JsonRpcMessage): void {
    this.streams.clientOut.write(encode(message));
  }

  /** Reject every in-flight Belay-originated request (shutdown path). */
  abortBelayRequests(reason: string): void {
    const pending = [...this.pendingBelayRequests.values()];
    this.pendingBelayRequests.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
  }

  private handleLine(direction: Direction, rawLine: Buffer): void {
    const raw = rawLine.toString('utf8');
    const message = tryParse(raw);

    let held = false;
    let belay = false;
    if (message !== undefined) {
      if (direction === 'clientToAgent' && classify(message) === 'request') {
        const id = (message as JsonRpcRequest).id;
        this.pendingClientRequests.set(idKey(id), id);
      } else if (direction === 'agentToClient' && classify(message) === 'response') {
        const id = (message as { id: JsonRpcId | null }).id;
        if (id !== null) {
          const belayRequest = this.pendingBelayRequests.get(idKey(id));
          if (belayRequest) {
            // A response to Belay's own request: consume it, never forward.
            this.pendingBelayRequests.delete(idKey(id));
            clearTimeout(belayRequest.timer);
            belayRequest.resolve(message);
            belay = true;
          } else {
            this.pendingClientRequests.delete(idKey(id));
            const hold = this.holds.get(idKey(id));
            if (hold && hold.state === 'waiting') {
              hold.capture(rawLine, message);
              held = true;
            }
          }
        }
      }
    }

    if (!held && !belay) {
      const out = direction === 'clientToAgent' ? this.streams.agentOut : this.streams.clientOut;
      this.writeLine(out, rawLine);
    }

    const event: TapEvent = {
      direction,
      seq: this.seq++,
      timestamp: Date.now(),
      raw,
      ...(message !== undefined ? { message } : {}),
      ...(held ? { held: true } : {}),
      ...(belay ? { belay: true } : {}),
    };
    this.tap.emit('message', event);
  }

  private writeLine(out: Writable, raw: Buffer): void {
    // Single write per line so lines can never interleave.
    out.write(raw.length > 0 ? Buffer.concat([raw, NEWLINE_BUF]) : NEWLINE_BUF);
  }
}
