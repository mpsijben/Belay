import { describe, expect, it } from 'vitest';
import { parseCliArgs, USAGE } from '../../src/cli.js';

describe('parseCliArgs', () => {
  it('parses the minimal form: belay -- <agent>', () => {
    expect(parseCliArgs(['--', 'claude-code-acp'])).toEqual({
      kind: 'run',
      agentCommand: 'claude-code-acp',
      agentArgs: [],
    });
  });

  it('passes agent arguments through, including flags that look like its own', () => {
    expect(parseCliArgs(['--', 'npx', 'some-agent', '--trace', '--help'])).toEqual({
      kind: 'run',
      agentCommand: 'npx',
      agentArgs: ['some-agent', '--trace', '--help'],
    });
  });

  it('parses --trace with a path', () => {
    expect(parseCliArgs(['--trace', '.belay/t.jsonl', '--', 'agent'])).toEqual({
      kind: 'run',
      trace: '.belay/t.jsonl',
      agentCommand: 'agent',
      agentArgs: [],
    });
  });

  it('rejects --trace without a path', () => {
    const parsed = parseCliArgs(['--trace', '--', 'agent']);
    expect(parsed.kind).toBe('error');
  });

  it('rejects a missing agent command', () => {
    expect(parseCliArgs([]).kind).toBe('error');
    expect(parseCliArgs(['--trace', 'x.jsonl']).kind).toBe('error');
    expect(parseCliArgs(['--']).kind).toBe('error');
  });

  it('rejects unknown options with a hint', () => {
    const parsed = parseCliArgs(['--verbose', '--', 'agent']);
    expect(parsed).toMatchObject({ kind: 'error' });
    expect((parsed as { message: string }).message).toContain('--verbose');
  });

  it('recognizes --help and --version', () => {
    expect(parseCliArgs(['--help']).kind).toBe('help');
    expect(parseCliArgs(['-h']).kind).toBe('help');
    expect(parseCliArgs(['--version']).kind).toBe('version');
    expect(parseCliArgs(['-V']).kind).toBe('version');
  });

  it('usage text documents the trace flag and the -- separator', () => {
    expect(USAGE).toContain('--trace');
    expect(USAGE).toContain('-- <agent command>');
  });
});
