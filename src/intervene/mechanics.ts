/**
 * The ACP choreography building blocks for each rung: the exact messages
 * Belay originates. Kept as pure builders so every wire shape Belay ever
 * sends is unit-testable without a live agent.
 */

import type { JsonRpcId, JsonRpcMessage } from '../proxy/wire.js';
import type { Finding } from '../eyes/dedup.js';

function findingLine(finding: Finding): string {
  const location = finding.file ? ` (${finding.file})` : '';
  return `[${finding.severity}/${finding.lens}] ${finding.description}${location}`;
}

/** Rung 1: an annotation chunk rendered inline in the editor transcript. */
export function annotationNotification(sessionId: string, findings: Finding[]): JsonRpcMessage {
  const lines = findings.map((f) => `Belay ${findingLine(f)}`).join('\n');
  return {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `\n${lines}\n` },
      },
    },
  };
}

/** The summary chunk, injected just before a turn releases. */
export function summaryNotification(sessionId: string, text: string): JsonRpcMessage {
  return {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `\n${text}\n` },
      },
    },
  };
}

/**
 * Rungs 2 & 3: the correction prompt Belay (as client) sends to the agent.
 * One consolidated batch — never one prompt per finding.
 */
export function correctionPromptParams(sessionId: string, findings: Finding[], mode: 'exit' | 'cancel'): unknown {
  const intro =
    mode === 'cancel'
      ? 'Belay (an independent reviewer watching your work) cancelled your turn because of the critical finding(s) below. Continue from where you were: fix these, then finish the original task.'
      : 'Belay (an independent reviewer watching your work) checked your completed work before it is shown to the user and found the issue(s) below. Fix them now, keeping the rest of your work intact.';
  const list = findings.map((f, i) => `${i + 1}. ${findingLine(f)}`).join('\n');
  const outro =
    'Apply the fixes directly. Do not ask for confirmation. If a finding is factually wrong, state why in one sentence and leave the code unchanged.';
  return {
    sessionId,
    prompt: [{ type: 'text', text: `${intro}\n\n${list}\n\n${outro}` }],
  };
}

/**
 * Rung 3 epilogue: after cancel-and-correct, Belay must answer the editor's
 * original `session/prompt` itself (the agent's real response said
 * "cancelled" and was discarded). The result is copied from the agent's
 * response to Belay's correction prompt so stopReason is truthful.
 */
export function synthesizedTurnResponse(turnId: JsonRpcId, correctionResult: unknown): JsonRpcMessage {
  const result =
    typeof correctionResult === 'object' && correctionResult !== null
      ? correctionResult
      : { stopReason: 'end_turn' };
  return { jsonrpc: '2.0', id: turnId, result };
}
