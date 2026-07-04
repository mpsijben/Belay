/**
 * The ACP wire format: JSON-RPC 2.0, one message per line, over stdio.
 *
 * This module owns framing and message classification and nothing else.
 * A hard rule for the proxy is byte transparency, so the decoder hands out
 * the *exact* bytes of every line: forwarding re-emits those bytes verbatim
 * and never re-serializes JSON (re-encoding could reorder keys or change
 * whitespace, silently breaking the M0 transparency guarantee).
 */

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: '2.0';
  id: JsonRpcId | null;
  result?: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: JsonRpcId | null;
  error: { code: number; message: string; data?: unknown };
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export type MessageKind = 'request' | 'notification' | 'response';

export function classify(message: JsonRpcMessage): MessageKind {
  if ('method' in message) {
    return 'id' in message ? 'request' : 'notification';
  }
  return 'response';
}

/**
 * Parse a wire line into a JSON-RPC message, or undefined when it is not one.
 * Non-JSON-RPC lines are never an error for the proxy: they are forwarded
 * untouched either way, they just produce no structured tap event.
 */
export function tryParse(raw: string): JsonRpcMessage | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value === 'object' && value !== null && (value as { jsonrpc?: unknown }).jsonrpc === '2.0') {
    return value as JsonRpcMessage;
  }
  return undefined;
}

/** Encode a message Belay originates itself (error surfacing, later: prompts). */
export function encode(message: JsonRpcMessage): string {
  return JSON.stringify(message) + '\n';
}

export function errorResponse(
  id: JsonRpcId | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  const error: JsonRpcErrorResponse['error'] = data === undefined ? { code, message } : { code, message, data };
  return { jsonrpc: '2.0', id, error };
}

/** JSON-RPC "internal error": used when the agent dies with requests in flight. */
export const INTERNAL_ERROR = -32603;

const NEWLINE = 0x0a;

/**
 * Splits a byte stream into newline-terminated lines while preserving the
 * exact bytes of each line (a trailing `\r` from a CRLF writer stays in the
 * line and therefore round-trips). Splitting on the `\n` byte is safe for
 * UTF-8: 0x0A never occurs inside a multi-byte sequence.
 */
export class LineDecoder {
  private pending: Buffer = Buffer.alloc(0);

  /** Feed a chunk; returns every completed line (without its `\n`). */
  push(chunk: Buffer): Buffer[] {
    const data = this.pending.length > 0 ? Buffer.concat([this.pending, chunk]) : chunk;
    const lines: Buffer[] = [];
    let start = 0;
    let newlineAt: number;
    while ((newlineAt = data.indexOf(NEWLINE, start)) !== -1) {
      lines.push(data.subarray(start, newlineAt));
      start = newlineAt + 1;
    }
    this.pending = data.subarray(start);
    return lines;
  }

  /** Bytes left after the stream ended without a trailing newline, or null. */
  flush(): Buffer | null {
    if (this.pending.length === 0) return null;
    const rest = this.pending;
    this.pending = Buffer.alloc(0);
    return rest;
  }
}
