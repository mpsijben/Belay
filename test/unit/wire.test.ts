import { describe, expect, it } from 'vitest';
import {
  LineDecoder,
  classify,
  encode,
  errorResponse,
  tryParse,
  type JsonRpcMessage,
} from '../../src/proxy/wire.js';

const lines = (buffers: Buffer[]) => buffers.map((b) => b.toString('utf8'));

describe('LineDecoder', () => {
  it('splits a single chunk with one line', () => {
    const decoder = new LineDecoder();
    expect(lines(decoder.push(Buffer.from('{"a":1}\n')))).toEqual(['{"a":1}']);
    expect(decoder.flush()).toBeNull();
  });

  it('splits multiple lines in one chunk', () => {
    const decoder = new LineDecoder();
    expect(lines(decoder.push(Buffer.from('one\ntwo\nthree\n')))).toEqual(['one', 'two', 'three']);
  });

  it('reassembles a line split across chunks', () => {
    const decoder = new LineDecoder();
    expect(decoder.push(Buffer.from('{"method":'))).toEqual([]);
    expect(lines(decoder.push(Buffer.from('"ping"}\n{"x":')))).toEqual(['{"method":"ping"}']);
    expect(lines(decoder.push(Buffer.from('2}\n')))).toEqual(['{"x":2}']);
  });

  it('preserves a CR from CRLF writers inside the line bytes', () => {
    const decoder = new LineDecoder();
    const [line] = decoder.push(Buffer.from('{"a":1}\r\n'));
    expect(line!.toString('utf8')).toBe('{"a":1}\r');
  });

  it('handles multi-byte UTF-8 split across chunk boundaries', () => {
    const decoder = new LineDecoder();
    const encoded = Buffer.from('{"text":"héllo → wörld"}\n', 'utf8');
    // Feed byte by byte: no multi-byte character may be corrupted.
    const out: Buffer[] = [];
    for (const byte of encoded) out.push(...decoder.push(Buffer.from([byte])));
    expect(lines(out)).toEqual(['{"text":"héllo → wörld"}']);
  });

  it('flush returns trailing bytes without a newline', () => {
    const decoder = new LineDecoder();
    decoder.push(Buffer.from('complete\npartial'));
    expect(decoder.flush()!.toString('utf8')).toBe('partial');
    expect(decoder.flush()).toBeNull();
  });

  it('emits empty lines for consecutive newlines', () => {
    const decoder = new LineDecoder();
    expect(lines(decoder.push(Buffer.from('a\n\nb\n')))).toEqual(['a', '', 'b']);
  });
});

describe('tryParse', () => {
  it('parses a valid JSON-RPC request', () => {
    const msg = tryParse('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}');
    expect(msg).toBeDefined();
    expect(classify(msg!)).toBe('request');
  });

  it('returns undefined for invalid JSON', () => {
    expect(tryParse('not json at all')).toBeUndefined();
  });

  it('returns undefined for JSON that is not JSON-RPC 2.0', () => {
    expect(tryParse('{"hello":"world"}')).toBeUndefined();
    expect(tryParse('42')).toBeUndefined();
    expect(tryParse('null')).toBeUndefined();
  });
});

describe('classify', () => {
  it('distinguishes requests, notifications and responses', () => {
    const request: JsonRpcMessage = { jsonrpc: '2.0', id: 1, method: 'session/prompt' };
    const notification: JsonRpcMessage = { jsonrpc: '2.0', method: 'session/update' };
    const success: JsonRpcMessage = { jsonrpc: '2.0', id: 1, result: {} };
    const failure: JsonRpcMessage = { jsonrpc: '2.0', id: 1, error: { code: -1, message: 'x' } };
    expect(classify(request)).toBe('request');
    expect(classify(notification)).toBe('notification');
    expect(classify(success)).toBe('response');
    expect(classify(failure)).toBe('response');
  });
});

describe('encode / errorResponse', () => {
  it('encodes a message as a single newline-terminated line', () => {
    const line = encode(errorResponse(3, -32603, 'agent exited'));
    expect(line.endsWith('\n')).toBe(true);
    expect(JSON.parse(line)).toEqual({
      jsonrpc: '2.0',
      id: 3,
      error: { code: -32603, message: 'agent exited' },
    });
  });

  it('includes data only when provided', () => {
    const withData = errorResponse('a', -1, 'msg', { detail: true });
    expect(withData.error.data).toEqual({ detail: true });
    const without = errorResponse('a', -1, 'msg');
    expect('data' in without.error).toBe(false);
  });
});
