/**
 * Agent process lifecycle: spawn, drain, kill, surface.
 *
 * The one hard-won Lion lesson baked in here: never leave a child pipe
 * undrained. The agent's stderr is piped straight through to Belay's own
 * stderr from the moment of spawn, so a chatty agent can never fill the pipe
 * buffer and deadlock (and the editor still sees the agent's diagnostics,
 * exactly as it would without Belay in between).
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

export interface AgentExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the process could not be spawned at all (e.g. command not found). */
  error?: Error;
}

export interface AgentHandle {
  readonly process: ChildProcessWithoutNullStreams;
  /** agent stdout: the agent→client half of the ACP wire. */
  readonly stdout: Readable;
  /** agent stdin: the client→agent half of the ACP wire. */
  readonly stdin: Writable;
  /** Resolves exactly once, when the process has exited and its stdio closed. */
  readonly exited: Promise<AgentExit>;
  kill(signal?: NodeJS.Signals): void;
}

export interface SpawnAgentOptions {
  /** Where to drain the agent's stderr. Defaults to process.stderr. */
  stderr?: Writable;
  cwd?: string;
}

export function spawnAgent(command: string, args: string[], options: SpawnAgentOptions = {}): AgentHandle {
  const child = spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: options.cwd,
  });

  const stderrSink = options.stderr ?? process.stderr;
  // `end: false` — the agent exiting must not close Belay's own stderr.
  child.stderr.pipe(stderrSink, { end: false });

  const exited = new Promise<AgentExit>((resolve) => {
    let settled = false;
    const settle = (exit: AgentExit) => {
      if (settled) return;
      settled = true;
      resolve(exit);
    };
    // 'close' fires after the stdio streams have closed, so every byte the
    // agent wrote has been seen before callers act on the exit.
    child.on('close', (code, signal) => settle({ code, signal }));
    child.on('error', (error) => settle({ code: null, signal: null, error }));
  });

  return {
    process: child,
    stdout: child.stdout,
    stdin: child.stdin,
    exited,
    kill(signal: NodeJS.Signals = 'SIGTERM') {
      child.kill(signal);
    },
  };
}
