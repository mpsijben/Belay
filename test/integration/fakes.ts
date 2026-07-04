/** In-process fakes for supervisor integration tests: a scriptable lead agent
 * on the far side of a real ProxyCore, and scriptable eyes. */

import type { AcpEye } from '../../src/eyes/providers/acp.js';
import type { EyeCallResult, FastEye } from '../../src/eyes/providers/api.js';
import { LineDecoder, encode, type JsonRpcId, type JsonRpcMessage } from '../../src/proxy/wire.js';
import type { makeProxy } from '../helpers.js';

export const SESSION_ID = 'sess_test';

interface PromptRecord {
  id: JsonRpcId;
  text: string;
  isBelay: boolean;
}

/**
 * The lead agent under supervision. Auto-answers initialize and session/new;
 * records prompts and cancels so tests drive the turn explicitly.
 */
export class FakeLead {
  readonly prompts: PromptRecord[] = [];
  readonly cancels: unknown[] = [];
  honorsCancel = true;
  /** Called for every session/prompt; use it to script responses. */
  onPrompt?: (prompt: PromptRecord) => void;
  private activePromptId: JsonRpcId | null = null;
  private readonly decoder = new LineDecoder();

  constructor(private readonly p: ReturnType<typeof makeProxy>) {
    p.agentOut.on('data', (chunk: Buffer) => {
      for (const line of this.decoder.push(chunk)) {
        this.handle(JSON.parse(line.toString('utf8')) as Record<string, unknown>);
      }
    });
  }

  private handle(message: Record<string, unknown>): void {
    const id = message.id as JsonRpcId | undefined;
    switch (message.method) {
      case 'initialize':
        this.respond(id!, { protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
        return;
      case 'session/new':
        this.respond(id!, { sessionId: SESSION_ID });
        return;
      case 'session/prompt': {
        const params = message.params as { prompt?: { text?: string }[] };
        const record: PromptRecord = {
          id: id!,
          text: params.prompt?.map((b) => b.text ?? '').join('\n') ?? '',
          isBelay: typeof id === 'string' && id.startsWith('belay:'),
        };
        this.activePromptId = id!;
        this.prompts.push(record);
        this.onPrompt?.(record);
        return;
      }
      case 'session/cancel':
        this.cancels.push(message.params);
        if (this.honorsCancel && this.activePromptId !== null) {
          this.respond(this.activePromptId, { stopReason: 'cancelled' });
          this.activePromptId = null;
        }
        return;
      default:
        return;
    }
  }

  respond(id: JsonRpcId, result: unknown): void {
    this.p.agentIn.write(encode({ jsonrpc: '2.0', id, result } as JsonRpcMessage));
  }

  /** Stream a session/update notification from the lead. */
  update(update: object): void {
    this.p.agentIn.write(
      encode({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION_ID, update } } as JsonRpcMessage),
    );
  }

  chunk(text: string): void {
    this.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  }

  completedEdit(toolCallId: string, path: string, oldText: string, newText: string): void {
    this.update({
      sessionUpdate: 'tool_call',
      toolCallId,
      kind: 'edit',
      status: 'completed',
      content: [{ type: 'diff', path, oldText, newText }],
    });
  }

  /** Answer the currently active prompt (the editor's turn, or a Belay correction). */
  finishTurn(stopReason = 'end_turn'): void {
    if (this.activePromptId === null) throw new Error('no active prompt to finish');
    this.respond(this.activePromptId, { stopReason });
    this.activePromptId = null;
  }

  get activeId(): JsonRpcId | null {
    return this.activePromptId;
  }
}

/** Scriptable fast eye: responses consumed per call (last one repeats). */
export class FakeFastEye {
  readonly available = true;
  readonly missingKeyHint = 'FAKE_KEY';
  readonly calls: string[] = [];
  costPerCall = 0.001;

  constructor(private readonly responses: string[]) {}

  async review(prompt: string, _options: { timeoutMs: number }): Promise<EyeCallResult> {
    this.calls.push(prompt);
    const text = this.responses[Math.min(this.calls.length - 1, this.responses.length - 1)] ?? 'NONE';
    return { text, inputTokens: 10, outputTokens: 5, costUsd: this.costPerCall, model: 'fake-fast', ms: 1 };
  }

  asFastEye(): FastEye {
    return this as unknown as FastEye;
  }
}

/** Scriptable deep eye: responses consumed per review (last one repeats). */
export class FakeDeepEye {
  readonly calls: string[] = [];
  disposed = false;

  constructor(private readonly responses: string[]) {}

  async review(prompt: string, _options: { timeoutMs: number }): Promise<string> {
    this.calls.push(prompt);
    return this.responses[Math.min(this.calls.length - 1, this.responses.length - 1)] ?? 'NONE';
  }

  dispose(): void {
    this.disposed = true;
  }

  asAcpEye(): AcpEye {
    return this as unknown as AcpEye;
  }
}

/** Drive the editor side of the wire through a full session start. */
export function startSession(p: ReturnType<typeof makeProxy>): void {
  p.clientIn.write(
    JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1 } }) + '\n',
  );
  p.clientIn.write(
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } }) + '\n',
  );
}

export function sendPrompt(p: ReturnType<typeof makeProxy>, id: JsonRpcId, text: string): void {
  p.clientIn.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'session/prompt',
      params: { sessionId: SESSION_ID, prompt: [{ type: 'text', text }] },
    }) + '\n',
  );
}

/** Parse every JSON line the editor received. */
export function clientMessages(p: ReturnType<typeof makeProxy>): Record<string, unknown>[] {
  return p
    .clientReceived()
    .trim()
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}
