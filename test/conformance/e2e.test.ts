/**
 * Full-process conformance: spawn the real `belay` CLI (via tsx) wrapping the
 * scripted agent, drive the editor side over stdin, and verify byte
 * transparency, the trace log, exit propagation, and crash surfacing.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { waitFor } from '../helpers.js';

const projectRoot = resolve(__dirname, '..', '..');
const cliPath = join(projectRoot, 'src', 'cli.ts');
const fixturePath = join(__dirname, 'fixtures', 'zed-claude-code.jsonl');
const scriptedAgent = join(__dirname, 'scripted-agent.mjs');

interface FixtureEvent {
  dir: 'c2a' | 'a2c';
  line: string;
}

const events: FixtureEvent[] = readFileSync(fixturePath, 'utf8')
  .split('\n')
  .filter((l) => l.length > 0)
  .map((l) => JSON.parse(l) as FixtureEvent);

interface RunningBelay {
  child: ChildProcessWithoutNullStreams;
  stdout: () => string;
  stderr: () => string;
  exited: Promise<number | null>;
}

function runBelay(args: string[]): RunningBelay {
  const child = spawn(process.execPath, ['--import', 'tsx', cliPath, ...args], {
    cwd: projectRoot,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on('data', (c: Buffer) => out.push(c));
  child.stderr.on('data', (c: Buffer) => err.push(c));
  return {
    child,
    stdout: () => Buffer.concat(out).toString('utf8'),
    stderr: () => Buffer.concat(err).toString('utf8'),
    exited: new Promise((resolvePromise) => child.on('close', (code) => resolvePromise(code))),
  };
}

describe('belay CLI end-to-end', () => {
  it('replays the recorded session byte-equivalently and writes the trace', async () => {
    const traceDir = mkdtempSync(join(tmpdir(), 'belay-e2e-'));
    const tracePath = join(traceDir, 'trace.jsonl');
    const belay = runBelay(['--trace', tracePath, '--', process.execPath, scriptedAgent, fixturePath]);

    const expectedAgentOutput: string[] = [];
    for (const event of events) {
      if (event.dir === 'c2a') {
        belay.child.stdin.write(event.line + '\n');
      } else {
        expectedAgentOutput.push(event.line);
        await waitFor(() => belay.stdout().includes(event.line), {
          timeoutMs: 15000,
          label: `agent line ${event.line.slice(0, 60)}`,
        });
      }
    }

    // The scripted agent exits 0 after the tape ends; belay mirrors that.
    expect(await belay.exited).toBe(0);

    // Byte equivalence: exactly the recorded agent lines, in order, unmodified.
    expect(belay.stdout()).toBe(expectedAgentOutput.join('\n') + '\n');

    // The trace saw every message in both directions, in wire order.
    const trace = readFileSync(tracePath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(trace).toHaveLength(events.length);
    expect(trace.map((r) => r.dir)).toEqual(events.map((e) => e.dir));
    expect(trace.map((r) => JSON.stringify(r.msg))).toEqual(events.map((e) => e.line));
    expect(trace.map((r) => r.seq)).toEqual(events.map((_, i) => i));
  }, 30000);

  it('surfaces an agent crash as a JSON-RPC error instead of a silent hang', async () => {
    // An "agent" that reads one line and dies without ever responding.
    const belay = runBelay([
      '--',
      process.execPath,
      '-e',
      'process.stdin.once("data", () => process.exit(1))',
    ]);
    belay.child.stdin.write(
      '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":1}}\n',
    );

    expect(await belay.exited).toBe(1);
    const response = JSON.parse(belay.stdout().trim());
    expect(response).toMatchObject({ jsonrpc: '2.0', id: 0 });
    expect(response.error.code).toBe(-32603);
    expect(response.error.message).toMatch(/exited unexpectedly \(code 1\)/);
    expect(belay.stderr()).toMatch(/agent process exited/);
  }, 30000);

  it('exits 127 with a clear message when the agent command does not exist', async () => {
    const belay = runBelay(['--', '/nonexistent/belay-test-agent']);
    expect(await belay.exited).toBe(127);
    expect(belay.stderr()).toMatch(/failed to start/);
  }, 30000);

  it('propagates the agent exit code on clean shutdown (editor EOF)', async () => {
    const belay = runBelay([
      '--',
      process.execPath,
      '-e',
      'process.stdin.on("data",()=>{}); process.stdin.on("end", () => process.exit(0))',
    ]);
    belay.child.stdin.end();
    expect(await belay.exited).toBe(0);
  }, 30000);

  it('prints usage on missing agent command and exits 2', async () => {
    const belay = runBelay([]);
    expect(await belay.exited).toBe(2);
    expect(belay.stderr()).toContain('Usage: belay');
  }, 30000);

  it('forwards agent stderr to its own stderr (diagnostics stay visible)', async () => {
    const belay = runBelay([
      '--',
      process.execPath,
      '-e',
      'process.stderr.write("agent diagnostic line\\n", () => process.exit(0))',
    ]);
    expect(await belay.exited).toBe(0);
    expect(belay.stderr()).toContain('agent diagnostic line');
  }, 30000);
});
