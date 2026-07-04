#!/usr/bin/env node
/**
 * `belay [--trace <file>] -- <agent command> [args...]`
 *
 * Configure your editor to launch this instead of the agent; Belay spawns the
 * real agent itself and proxies the ACP wire in both directions. At M0 the
 * proxy is a glass pipe: byte-transparent, with an optional JSONL trace.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ConfigError, findConfigFile, loadConfig } from './config.js';
import { spawnAgent } from './proxy/child.js';
import { ProxyCore } from './proxy/passthrough.js';
import { JsonlWriter, traceRecord } from './report/log.js';
import { Supervisor } from './supervisor.js';

export interface CliOptions {
  kind: 'run';
  trace?: string;
  config?: string;
  agentCommand: string;
  agentArgs: string[];
}

export interface CliHelp {
  kind: 'help';
}

export interface CliVersion {
  kind: 'version';
}

export interface CliError {
  kind: 'error';
  message: string;
}

export type ParsedCli = CliOptions | CliHelp | CliVersion | CliError;

export const USAGE = `Usage: belay [options] -- <agent command> [agent args...]

Belay wraps an ACP agent: point your editor at this command instead of the
agent. With no .belay.toml (or no eyes configured) Belay is a transparent
proxy; with eyes configured it supervises the agent's work in-flight and at
turn boundaries.

Options:
  --config <file>  Read supervision config from <file> (default: ./.belay.toml)
  --trace <file>   Append a JSONL record of every wire message to <file>
  --version        Print version and exit
  --help           Show this help

Example (Zed settings, agent command):
  belay --trace .belay/trace.jsonl -- claude-code-acp
`;

/** Pure argv parser (no side effects) so it can be unit-tested directly. */
export function parseCliArgs(argv: string[]): ParsedCli {
  let trace: string | undefined;
  let config: string | undefined;
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === '--') {
      const command = argv.slice(i + 1);
      if (command.length === 0) {
        return { kind: 'error', message: 'no agent command after "--"' };
      }
      return {
        kind: 'run',
        ...(trace !== undefined ? { trace } : {}),
        ...(config !== undefined ? { config } : {}),
        agentCommand: command[0]!,
        agentArgs: command.slice(1),
      };
    }
    if (arg === '--help' || arg === '-h') return { kind: 'help' };
    if (arg === '--version' || arg === '-V') return { kind: 'version' };
    if (arg === '--trace' || arg === '--config') {
      const value = argv[i + 1];
      if (value === undefined || value === '--') {
        return { kind: 'error', message: `${arg} requires a file path` };
      }
      if (arg === '--trace') trace = value;
      else config = value;
      i += 2;
      continue;
    }
    return { kind: 'error', message: `unknown option "${arg}" (agent command goes after "--")` };
  }
  return { kind: 'error', message: 'missing agent command: belay [options] -- <agent command>' };
}

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  };
  return pkg.version;
}

export function main(argv: string[] = process.argv.slice(2)): void {
  const parsed = parseCliArgs(argv);

  if (parsed.kind === 'help') {
    process.stdout.write(USAGE);
    return;
  }
  if (parsed.kind === 'version') {
    process.stdout.write(version() + '\n');
    return;
  }
  if (parsed.kind === 'error') {
    process.stderr.write(`belay: ${parsed.message}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  let config;
  try {
    config = loadConfig(parsed.config ?? findConfigFile());
  } catch (err) {
    const message = err instanceof ConfigError ? err.message : `could not read config: ${(err as Error).message}`;
    process.stderr.write(`belay: ${message}\n`);
    process.exitCode = 2;
    return;
  }

  const agent = spawnAgent(parsed.agentCommand, parsed.agentArgs);
  const proxy = new ProxyCore({
    clientIn: process.stdin,
    clientOut: process.stdout,
    agentIn: agent.stdout,
    agentOut: agent.stdin,
  });

  const trace = parsed.trace !== undefined ? new JsonlWriter(parsed.trace) : undefined;
  if (trace) {
    proxy.tap.on('message', (event) => trace.write(traceRecord(event)));
  }

  // Supervision only spins up when eyes are configured; otherwise Belay is
  // the byte-transparent glass pipe of M0.
  let supervisor: Supervisor | undefined;
  let sessionLog: JsonlWriter | undefined;
  if (config.eyes.length > 0) {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      sessionLog = new JsonlWriter(join(config.report.logPath, `session-${stamp}.jsonl`));
      supervisor = new Supervisor({ proxy, config, log: sessionLog, projectDir: process.cwd() });
      if (!supervisor.active) {
        process.stderr.write('belay: all configured eyes are disabled; running as a transparent proxy\n');
      }
    } catch (err) {
      process.stderr.write(`belay: ${(err as Error).message}\n`);
      agent.kill('SIGTERM');
      process.exit(2);
    }
  }

  // The editor hanging up is the normal shutdown path: EOF flows through to
  // the agent's stdin (ProxyCore ends it) and the agent exits on its own.
  // The escalation below covers agents that ignore EOF.
  let clientGone = false;
  proxy.on('clientEnd', () => {
    clientGone = true;
    setTimeout(() => agent.kill('SIGTERM'), 2000).unref();
  });

  // If the editor's pipe breaks (editor crashed), there is nobody left to
  // serve: take the agent down and exit.
  process.stdout.on('error', () => {
    agent.kill('SIGTERM');
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      agent.kill(signal);
    });
  }

  void agent.exited.then(async (exit) => {
    // Never wedge: flush any held responses, then answer every request the
    // agent left dangling with a proper JSON-RPC error instead of silence.
    supervisor?.dispose();
    proxy.abortBelayRequests('agent process exited');
    proxy.releaseAllHolds();
    if (!clientGone) {
      const reason = exit.error
        ? `agent process failed to start: ${exit.error.message}`
        : exit.signal !== null
          ? `agent process was killed by ${exit.signal}`
          : `agent process exited unexpectedly (code ${exit.code})`;
      const failed = proxy.failPendingRequests(reason);
      if (exit.error || (exit.code !== null && exit.code !== 0) || failed > 0) {
        process.stderr.write(`belay: ${reason}\n`);
      }
    }
    if (trace) await trace.close().catch(() => undefined);
    if (sessionLog) await sessionLog.close().catch(() => undefined);
    process.exit(exit.error ? 127 : (exit.code ?? 1));
  });
}

const isMain =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main();
