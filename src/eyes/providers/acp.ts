/**
 * Deep eyes: a full ACP agent session that Belay itself owns as the client,
 * with real repo access. Used at turn boundaries only (rung 2), where latency
 * is affordable and completeness matters.
 *
 * This is a deliberately minimal, READ-ONLY ACP client:
 *  - `fs/read_text_file` requests from the eye agent are served from disk;
 *  - `fs/write_text_file` is refused — an eye observes, it never edits;
 *  - permission requests are auto-answered (allow-flavored option) so a
 *    review can never block on a human.
 */

import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import type { Writable } from 'node:stream';
import { spawnAgent, type AgentHandle } from '../../proxy/child.js';
import {
  LineDecoder,
  classify,
  encode,
  errorResponse,
  tryParse,
  type JsonRpcMessage,
  type JsonRpcRequest,
} from '../../proxy/wire.js';

interface PendingRequest {
  resolve: (message: JsonRpcMessage) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface AcpEyeOptions {
  cwd?: string;
  /** Where the eye agent's stderr drains. Defaults to process.stderr. */
  stderr?: Writable;
  /** Deadline for initialize + session/new. */
  startTimeoutMs?: number;
}

export class AcpEye {
  private agent: AgentHandle | null = null;
  private readonly decoder = new LineDecoder();
  private readonly pending = new Map<string, PendingRequest>();
  private nextId = 0;
  private sessionId: string | null = null;
  private reviewText: string[] | null = null;
  private readonly cwd: string;
  private starting: Promise<void> | null = null;

  constructor(
    private readonly command: string[],
    private readonly options: AcpEyeOptions = {},
  ) {
    if (command.length === 0) throw new Error('deep eye needs a non-empty command');
    this.cwd = resolve(options.cwd ?? process.cwd());
  }

  /**
   * Run one review. Spawns and initializes the eye agent lazily on first
   * use; the session is reused across reviews so repo context accumulates.
   * Throws on timeout or agent failure — callers treat that as "the eye saw
   * nothing" and log it (supervision fails open).
   */
  async review(prompt: string, options: { timeoutMs: number }): Promise<string> {
    await this.ensureStarted();
    this.reviewText = [];
    try {
      await this.request(
        'session/prompt',
        { sessionId: this.sessionId, prompt: [{ type: 'text', text: prompt }] },
        options.timeoutMs,
      );
      return this.reviewText.join('');
    } finally {
      this.reviewText = null;
    }
  }

  dispose(): void {
    this.agent?.kill('SIGTERM');
    this.agent = null;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('deep eye disposed'));
    }
    this.pending.clear();
  }

  private ensureStarted(): Promise<void> {
    this.starting ??= this.start();
    return this.starting;
  }

  private async start(): Promise<void> {
    const [command, ...args] = this.command;
    const agent = spawnAgent(command!, args, {
      cwd: this.cwd,
      ...(this.options.stderr ? { stderr: this.options.stderr } : {}),
    });
    this.agent = agent;
    agent.stdout.on('data', (chunk: Buffer) => {
      for (const line of this.decoder.push(chunk)) this.handleLine(line.toString('utf8'));
    });
    void agent.exited.then((exit) => {
      const reason = exit.error ? exit.error.message : `deep eye agent exited (code ${exit.code})`;
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
      this.pending.clear();
    });

    const startTimeout = this.options.startTimeoutMs ?? 30000;
    await this.request(
      'initialize',
      { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: false } } },
      startTimeout,
    );
    const newSession = await this.request('session/new', { cwd: this.cwd, mcpServers: [] }, startTimeout);
    const result = (newSession as { result?: unknown }).result;
    if (!isRecord(result) || typeof result.sessionId !== 'string') {
      throw new Error('deep eye agent returned no sessionId from session/new');
    }
    this.sessionId = result.sessionId;
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<JsonRpcMessage> {
    const agent = this.agent;
    if (!agent) return Promise.reject(new Error('deep eye not started'));
    const id = `eye:${this.nextId++}`;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`deep eye ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject, timer });
      agent.stdin.write(encode({ jsonrpc: '2.0', id, method, params } as JsonRpcMessage));
    });
  }

  private handleLine(raw: string): void {
    const message = tryParse(raw);
    if (!message) return;

    if (classify(message) === 'response') {
      const id = (message as { id: unknown }).id;
      if (typeof id !== 'string') return;
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      if ('error' in message) {
        const error = (message as { error: { message: string } }).error;
        entry.reject(new Error(`deep eye error on request ${id}: ${error.message}`));
      } else {
        entry.resolve(message);
      }
      return;
    }

    if (classify(message) === 'notification') {
      this.handleNotification(message as { method: string; params?: unknown });
      return;
    }

    void this.handleAgentRequest(message as JsonRpcRequest);
  }

  private handleNotification(notification: { method: string; params?: unknown }): void {
    if (notification.method !== 'session/update' || this.reviewText === null) return;
    const params = notification.params;
    if (!isRecord(params) || params.sessionId !== this.sessionId || !isRecord(params.update)) return;
    const update = params.update;
    if (update.sessionUpdate === 'agent_message_chunk' && isRecord(update.content)) {
      const text = update.content.text;
      if (typeof text === 'string') this.reviewText.push(text);
    }
  }

  /** Belay is the eye's client: answer its requests, read-only. */
  private async handleAgentRequest(request: JsonRpcRequest): Promise<void> {
    const agent = this.agent;
    if (!agent) return;
    const respond = (message: JsonRpcMessage) => agent.stdin.write(encode(message));

    switch (request.method) {
      case 'session/request_permission': {
        respond({ jsonrpc: '2.0', id: request.id, result: { outcome: this.pickPermissionOutcome(request.params) } });
        return;
      }
      case 'fs/read_text_file': {
        const params = isRecord(request.params) ? request.params : {};
        const path = typeof params.path === 'string' ? params.path : '';
        try {
          const absolute = isAbsolute(path) ? path : resolve(this.cwd, path);
          const content = await readFile(absolute, 'utf8');
          respond({ jsonrpc: '2.0', id: request.id, result: { content } });
        } catch (err) {
          respond(errorResponse(request.id, -32603, `read failed: ${(err as Error).message}`));
        }
        return;
      }
      case 'fs/write_text_file': {
        respond(errorResponse(request.id, -32600, 'Belay eyes are read-only: writes are not permitted'));
        return;
      }
      default:
        respond(errorResponse(request.id, -32601, `method not supported by Belay eye client: ${request.method}`));
    }
  }

  private pickPermissionOutcome(params: unknown): { outcome: string; optionId?: string } {
    const options =
      isRecord(params) && Array.isArray(params.options)
        ? params.options.filter(isRecord)
        : [];
    const allow =
      options.find((o) => typeof o.kind === 'string' && o.kind.startsWith('allow')) ??
      options.find((o) => typeof o.optionId === 'string' && /allow|yes|approve/i.test(o.optionId)) ??
      options[0];
    if (allow && typeof allow.optionId === 'string') {
      return { outcome: 'selected', optionId: allow.optionId };
    }
    return { outcome: 'cancelled' };
  }
}
