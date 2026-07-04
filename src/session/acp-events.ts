/**
 * Typed views over the ACP notifications Belay cares about.
 *
 * The wire gives us loosely-typed `session/update` params; this module is the
 * single place that pattern-matches them into narrow shapes. Everything is
 * written defensively: an unknown or malformed update yields `undefined` and
 * is simply not observed — supervision degrades, the proxy never breaks.
 */

import type { JsonRpcMessage, JsonRpcNotification } from '../proxy/wire.js';

export type ToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'other';
export type ToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

export interface DiffContent {
  path: string;
  oldText: string | null;
  newText: string;
}

export interface PlanEntry {
  content: string;
  priority?: string;
  status?: string;
}

export type SessionUpdateView =
  | { kind: 'agentMessageChunk'; text: string }
  | { kind: 'agentThoughtChunk'; text: string }
  | { kind: 'toolCall'; toolCallId: string; title?: string; toolKind?: ToolKind; status?: ToolStatus; diffs: DiffContent[] }
  | { kind: 'toolCallUpdate'; toolCallId: string; status?: ToolStatus; diffs: DiffContent[] }
  | { kind: 'plan'; entries: PlanEntry[] };

export interface SessionUpdateNotification {
  sessionId: string;
  update: SessionUpdateView;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Extract plain text from an ACP content block ({type:"text", text} and friends). */
function contentText(content: unknown): string {
  if (!isRecord(content)) return '';
  if (typeof content.text === 'string') return content.text;
  return '';
}

function extractDiffs(content: unknown): DiffContent[] {
  if (!Array.isArray(content)) return [];
  const diffs: DiffContent[] = [];
  for (const item of content) {
    if (isRecord(item) && item.type === 'diff' && typeof item.path === 'string' && typeof item.newText === 'string') {
      diffs.push({
        path: item.path,
        oldText: typeof item.oldText === 'string' ? item.oldText : null,
        newText: item.newText,
      });
    }
  }
  return diffs;
}

/**
 * View a wire message as a `session/update` notification, or undefined when
 * it is not one (or not a shape Belay understands).
 */
export function asSessionUpdate(message: JsonRpcMessage): SessionUpdateNotification | undefined {
  if (!('method' in message) || message.method !== 'session/update' || 'id' in message) return undefined;
  const params = (message as JsonRpcNotification).params;
  if (!isRecord(params) || typeof params.sessionId !== 'string' || !isRecord(params.update)) return undefined;

  const { sessionId } = params;
  const update = params.update;

  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
      return { sessionId, update: { kind: 'agentMessageChunk', text: contentText(update.content) } };
    case 'agent_thought_chunk':
      return { sessionId, update: { kind: 'agentThoughtChunk', text: contentText(update.content) } };
    case 'tool_call': {
      if (typeof update.toolCallId !== 'string') return undefined;
      return {
        sessionId,
        update: {
          kind: 'toolCall',
          toolCallId: update.toolCallId,
          ...(typeof update.title === 'string' ? { title: update.title } : {}),
          ...(typeof update.kind === 'string' ? { toolKind: update.kind as ToolKind } : {}),
          ...(typeof update.status === 'string' ? { status: update.status as ToolStatus } : {}),
          diffs: extractDiffs(update.content),
        },
      };
    }
    case 'tool_call_update': {
      if (typeof update.toolCallId !== 'string') return undefined;
      return {
        sessionId,
        update: {
          kind: 'toolCallUpdate',
          toolCallId: update.toolCallId,
          ...(typeof update.status === 'string' ? { status: update.status as ToolStatus } : {}),
          diffs: extractDiffs(update.content),
        },
      };
    }
    case 'plan': {
      const entries: PlanEntry[] = [];
      if (Array.isArray(update.entries)) {
        for (const entry of update.entries) {
          if (isRecord(entry) && typeof entry.content === 'string') {
            entries.push({
              content: entry.content,
              ...(typeof entry.priority === 'string' ? { priority: entry.priority } : {}),
              ...(typeof entry.status === 'string' ? { status: entry.status } : {}),
            });
          }
        }
      }
      return { sessionId, update: { kind: 'plan', entries } };
    }
    default:
      return undefined;
  }
}

/** Extract the text of a `session/prompt` request's prompt blocks. */
export function promptText(params: unknown): string {
  if (!isRecord(params) || !Array.isArray(params.prompt)) return '';
  return params.prompt.map((block) => contentText(block)).filter((t) => t.length > 0).join('\n');
}

/** The sessionId of a `session/prompt` request, when present. */
export function promptSessionId(params: unknown): string | undefined {
  if (isRecord(params) && typeof params.sessionId === 'string') return params.sessionId;
  return undefined;
}
