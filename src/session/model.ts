/**
 * The Session Model folds tap-bus events into per-turn state. Everything
 * downstream (eye scheduling, pacing, reporting) reads from this model, never
 * from the raw wire — protocol parsing lives in acp-events.ts and here, once.
 */

import { EventEmitter } from 'node:events';
import type { TapEvent } from '../proxy/passthrough.js';
import { classify, type JsonRpcId, type JsonRpcRequest } from '../proxy/wire.js';
import {
  asSessionUpdate,
  promptSessionId,
  promptText,
  type DiffContent,
  type PlanEntry,
  type ToolKind,
  type ToolStatus,
} from './acp-events.js';

export interface ToolCallState {
  toolCallId: string;
  title?: string;
  kind?: ToolKind;
  status: ToolStatus;
  diffs: DiffContent[];
}

export interface TurnState {
  /** The editor's `session/prompt` request id: the identity of the turn. */
  turnId: JsonRpcId;
  sessionId?: string;
  prompt: string;
  startedAt: number;
  /** True from prompt request until the agent's response is observed. */
  active: boolean;
  /** True when the editor itself sent session/cancel mid-turn. */
  cancelledByClient: boolean;
  outputChars: number;
  /** Newlines seen in agent output: the pacer's progress metric. */
  outputLines: number;
  /** The most recent agent output text (capped), for review context. */
  outputTail: string;
  plan?: PlanEntry[];
  toolCalls: Map<string, ToolCallState>;
}

const OUTPUT_TAIL_CAP = 8000;

interface SessionModelEvents {
  /** A new turn began (editor sent session/prompt). */
  turnStarted: [TurnState];
  /** The agent published or updated its plan. */
  plan: [TurnState, PlanEntry[]];
  /** A file-edit tool call reached `completed` — the best review trigger there is. */
  editCompleted: [TurnState, ToolCallState];
  /** Agent output progressed (message chunk folded in). */
  output: [TurnState];
  /** The editor cancelled the turn itself. */
  clientCancelled: [TurnState];
  /** The agent's response to the turn's prompt was observed (forwarded or held). */
  turnEnded: [TurnState];
}

export class SessionModel extends EventEmitter<SessionModelEvents> {
  private turn: TurnState | null = null;

  /** The current (or most recently ended) turn. */
  get currentTurn(): TurnState | null {
    return this.turn;
  }

  handleTap(event: TapEvent): void {
    const message = event.message;
    if (message === undefined) return;

    if (event.direction === 'clientToAgent') {
      if (classify(message) === 'request' && (message as JsonRpcRequest).method === 'session/prompt') {
        const request = message as JsonRpcRequest;
        const sessionId = promptSessionId(request.params);
        this.turn = {
          turnId: request.id,
          ...(sessionId !== undefined ? { sessionId } : {}),
          prompt: promptText(request.params),
          startedAt: event.timestamp,
          active: true,
          cancelledByClient: false,
          outputChars: 0,
          outputLines: 0,
          outputTail: '',
          toolCalls: new Map(),
        };
        this.emit('turnStarted', this.turn);
        return;
      }
      if (classify(message) === 'notification' && (message as { method: string }).method === 'session/cancel') {
        if (this.turn && this.turn.active) {
          this.turn.cancelledByClient = true;
          this.emit('clientCancelled', this.turn);
        }
        return;
      }
      return;
    }

    // agent → client
    if (classify(message) === 'response') {
      const id = (message as { id: JsonRpcId | null }).id;
      if (this.turn && this.turn.active && id !== null && sameId(id, this.turn.turnId)) {
        this.turn.active = false;
        this.emit('turnEnded', this.turn);
      }
      return;
    }

    const view = asSessionUpdate(message);
    if (!view || !this.turn) return;
    const turn = this.turn;
    if (turn.sessionId !== undefined && view.sessionId !== turn.sessionId) return;

    switch (view.update.kind) {
      case 'agentMessageChunk':
      case 'agentThoughtChunk': {
        const text = view.update.text;
        turn.outputChars += text.length;
        turn.outputLines += countNewlines(text);
        if (view.update.kind === 'agentMessageChunk') {
          turn.outputTail = (turn.outputTail + text).slice(-OUTPUT_TAIL_CAP);
        }
        this.emit('output', turn);
        break;
      }
      case 'plan': {
        turn.plan = view.update.entries;
        this.emit('plan', turn, view.update.entries);
        break;
      }
      case 'toolCall': {
        const call: ToolCallState = {
          toolCallId: view.update.toolCallId,
          ...(view.update.title !== undefined ? { title: view.update.title } : {}),
          ...(view.update.toolKind !== undefined ? { kind: view.update.toolKind } : {}),
          status: view.update.status ?? 'pending',
          diffs: view.update.diffs,
        };
        turn.toolCalls.set(call.toolCallId, call);
        if (call.status === 'completed' && call.kind === 'edit') {
          this.emit('editCompleted', turn, call);
        }
        break;
      }
      case 'toolCallUpdate': {
        const call = turn.toolCalls.get(view.update.toolCallId);
        if (!call) break;
        const wasCompleted = call.status === 'completed';
        if (view.update.status !== undefined) call.status = view.update.status;
        if (view.update.diffs.length > 0) call.diffs.push(...view.update.diffs);
        if (!wasCompleted && call.status === 'completed' && call.kind === 'edit') {
          this.emit('editCompleted', turn, call);
        }
        break;
      }
    }
  }
}

function sameId(a: JsonRpcId, b: JsonRpcId): boolean {
  return typeof a === typeof b && a === b;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++;
  return count;
}
