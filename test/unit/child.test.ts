import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { spawnAgent } from '../../src/proxy/child.js';
import { waitFor } from '../helpers.js';

const node = (script: string) => spawnAgent(process.execPath, ['-e', script], { stderr: new PassThrough() });

describe('spawnAgent', () => {
  it('exposes the agent stdio and resolves exited with the exit code', async () => {
    const agent = node('process.stdout.write("hello\\n"); process.exit(3)');
    const chunks: Buffer[] = [];
    agent.stdout.on('data', (c: Buffer) => chunks.push(c));
    const exit = await agent.exited;
    expect(exit).toMatchObject({ code: 3, signal: null });
    expect(Buffer.concat(chunks).toString()).toBe('hello\n');
  });

  it('drains stderr so a chatty agent can never deadlock on a full pipe', async () => {
    // Write far more than the ~64KB pipe buffer to stderr. Without draining,
    // the child would block on write and never exit.
    const sink = new PassThrough();
    let drained = 0;
    sink.on('data', (c: Buffer) => (drained += c.length));
    const agent = spawnAgent(
      process.execPath,
      ['-e', 'const b = "x".repeat(1 << 20); process.stderr.write(b, () => process.exit(0))'],
      { stderr: sink },
    );
    const exit = await agent.exited;
    expect(exit.code).toBe(0);
    await waitFor(() => drained === 1 << 20, { label: 'stderr fully drained' });
  });

  it('resolves exited with an error when the command does not exist', async () => {
    const agent = spawnAgent('/nonexistent/belay-test-agent', []);
    const exit = await agent.exited;
    expect(exit.error).toBeDefined();
    expect(exit.code).toBeNull();
  });

  it('kill() terminates the agent and reports the signal', async () => {
    const agent = node('setInterval(() => {}, 1000)');
    agent.kill('SIGTERM');
    const exit = await agent.exited;
    expect(exit.signal).toBe('SIGTERM');
  });

  it('reports exit only after all stdout bytes are observable', async () => {
    const agent = node('process.stdout.write("last words\\n"); process.exit(0)');
    const chunks: Buffer[] = [];
    agent.stdout.on('data', (c: Buffer) => chunks.push(c));
    await agent.exited;
    expect(Buffer.concat(chunks).toString()).toBe('last words\n');
  });
});
