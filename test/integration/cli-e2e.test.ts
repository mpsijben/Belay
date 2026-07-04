/**
 * Full-process supervision: the real `belay` CLI, a real .belay.toml, a
 * scripted lead agent subprocess, and a scripted deep-eye agent subprocess.
 * The complete M1 story over actual pipes.
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { waitFor } from '../helpers.js';

const projectRoot = resolve(__dirname, '..', '..');
const cliPath = join(projectRoot, 'src', 'cli.ts');
const leadAgent = join(__dirname, 'scripted-lead-agent.mjs');
const eyeAgent = join(projectRoot, 'test', 'unit', 'scripted-eye-agent.mjs');

function writeConfig(dir: string): string {
  const path = join(dir, 'belay.toml');
  writeFileSync(
    path,
    `
[[eyes]]
lens = "data-integrity"
model = "scripted-eye"
tier = "deep"
command = ["${process.execPath}", "${eyeAgent}"]

[pacing]
exit_review_rounds = 2

[report]
log_path = "${join(dir, 'sessions')}"

[timeouts]
deep_eye_seconds = 20
exit_review_seconds = 60
`,
  );
  return path;
}

describe('belay CLI end-to-end with supervision', () => {
  it('holds the turn, corrects via the deep eye, and releases one clean turn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'belay-supervised-'));
    const configPath = writeConfig(dir);

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', cliPath, '--config', configPath, '--', process.execPath, leadAgent],
      {
        cwd: projectRoot,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          EYE_RESPONSES: JSON.stringify([
            '[{"severity":"warning","description":"session tokens are stored without any expiry","file":"session.py"}]',
            'NONE',
          ]),
        },
      },
    );
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    const stdout = () => Buffer.concat(out).toString('utf8');

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1 } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: dir, mcpServers: [] } }) + '\n');
    await waitFor(() => stdout().includes('"id":1'), { timeoutMs: 20_000, label: 'session/new response' });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { sessionId: 'sess_e2e', prompt: [{ type: 'text', text: 'Add session handling' }] },
      }) + '\n',
    );

    await waitFor(() => stdout().split('\n').some((l) => l.includes('"id":2') && l.includes('result')), {
      timeoutMs: 30_000,
      label: 'released turn',
    });

    const lines = stdout().trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    const rendered = stdout();

    // The correction happened: the fix edit streamed through to the editor...
    expect(rendered).toContain('TTLCache');
    // ...the summary landed before the single response...
    expect(rendered).toContain('Belay: 1 finding — 1 fixed at exit review, 0 open.');
    const responses = lines.filter((m) => m.id === 2 && 'result' in m);
    expect(responses).toHaveLength(1);
    expect((responses[0]!.result as { stopReason: string }).stopReason).toBe('end_turn');

    // The session log recorded the whole story.
    const logDir = join(dir, 'sessions');
    const logFiles = readdirSync(logDir);
    expect(logFiles.length).toBe(1);
    const log = readFileSync(join(logDir, logFiles[0]!), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(log.map((e) => e.t)).toEqual(
      expect.arrayContaining(['turn_start', 'eye_call', 'finding', 'intervention', 'turn_summary']),
    );

    child.stdin.end();
    await new Promise((resolvePromise) => child.on('close', resolvePromise));
  }, 60_000);

  it('exits 2 with a clear message on an invalid config', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'belay-badconfig-'));
    const configPath = join(dir, 'belay.toml');
    writeFileSync(configPath, '[[eyes]]\nlens = "security"\nmodel = "gemini-flash"\ntier = "warp"\n');

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', cliPath, '--config', configPath, '--', process.execPath, '-e', 'setTimeout(()=>{},10000)'],
      { cwd: projectRoot, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const err: Buffer[] = [];
    child.stderr.on('data', (c: Buffer) => err.push(c));
    const code = await new Promise<number | null>((resolvePromise) => child.on('close', resolvePromise));
    expect(code).toBe(2);
    expect(Buffer.concat(err).toString()).toContain('eyes[0].tier must be one of');
  }, 30_000);

  it('exits 2 when the config names an unknown lens', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'belay-badlens-'));
    const configPath = join(dir, 'belay.toml');
    writeFileSync(configPath, `[[eyes]]\nlens = "vibes"\nmodel = "scripted"\ntier = "deep"\ncommand = ["x"]\n`);

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', cliPath, '--config', configPath, '--', process.execPath, '-e', 'setTimeout(()=>{},10000)'],
      { cwd: projectRoot, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const err: Buffer[] = [];
    child.stderr.on('data', (c: Buffer) => err.push(c));
    const code = await new Promise<number | null>((resolvePromise) => child.on('close', resolvePromise));
    expect(code).toBe(2);
    expect(Buffer.concat(err).toString()).toContain('unknown lens "vibes"');
  }, 30_000);
});
