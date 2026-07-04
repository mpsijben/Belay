import { describe, expect, it } from 'vitest';
import {
  dedupeFindings,
  findingKey,
  isNonActionable,
  parseEyeResponse,
  type Finding,
} from '../../src/eyes/dedup.js';
import { buildEyePrompt, loadLenses } from '../../src/eyes/lens.js';

describe('parseEyeResponse', () => {
  it('parses a JSON array of findings', () => {
    const findings = parseEyeResponse(
      '[{"severity":"critical","description":"password compared with ==, timing attack","file":"auth.py"}]',
      'security',
      'gemini-flash',
    );
    expect(findings).toEqual([
      {
        lens: 'security',
        eye: 'gemini-flash',
        severity: 'critical',
        description: 'password compared with ==, timing attack',
        file: 'auth.py',
      },
    ]);
  });

  it('treats NONE (with decoration) as no findings', () => {
    for (const text of ['NONE', 'none', ' None. ', '`NONE`', '"NONE"']) {
      expect(parseEyeResponse(text, 'l', 'e')).toEqual([]);
    }
  });

  it('handles fenced JSON and {"findings": [...]} wrappers', () => {
    const fenced = '```json\n[{"severity":"warning","description":"tokens never expire in session store"}]\n```';
    expect(parseEyeResponse(fenced, 'l', 'e')).toHaveLength(1);
    const wrapped = '{"findings":[{"severity":"info","description":"magic number 86400 lacks a named constant"}]}';
    expect(parseEyeResponse(wrapped, 'l', 'e')).toHaveLength(1);
  });

  it('salvages an array embedded in prose', () => {
    const text = 'Here are my findings:\n[{"severity":"warning","description":"missing rollback on partial write"}]\nHope this helps!';
    expect(parseEyeResponse(text, 'l', 'e')).toHaveLength(1);
  });

  it('maps severity aliases and defaults unknown severities to warning', () => {
    const findings = parseEyeResponse(
      JSON.stringify([
        { severity: 'high', description: 'exploitable injection in query builder' },
        { severity: 'low', description: 'name shadowing makes the loop hard to follow' },
        { severity: 'bizarre', description: 'unclassifiable but concrete defect here' },
      ]),
      'l',
      'e',
    );
    expect(findings.map((f) => f.severity)).toEqual(['critical', 'info', 'warning']);
  });

  it('returns no findings for garbage (fail open, never wedge)', () => {
    expect(parseEyeResponse('I think everything looks pretty good overall!', 'l', 'e')).toEqual([]);
    expect(parseEyeResponse('{broken json', 'l', 'e')).toEqual([]);
    expect(parseEyeResponse('', 'l', 'e')).toEqual([]);
  });

  it('drops non-actionable findings', () => {
    const findings = parseEyeResponse(
      JSON.stringify([
        { severity: 'warning', description: 'I would need more context to review this properly' },
        { severity: 'warning', description: 'unbounded retry loop has no backoff cap' },
      ]),
      'l',
      'e',
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]!.description).toContain('unbounded retry');
  });
});

describe('isNonActionable', () => {
  it('flags hedges and non-findings', () => {
    expect(isNonActionable('No issues found')).toBe(true);
    expect(isNonActionable('Cannot determine without seeing the full file')).toBe(true);
    expect(isNonActionable('Looks good to me')).toBe(true);
    expect(isNonActionable('ok')).toBe(true);
  });

  it('passes concrete findings', () => {
    expect(isNonActionable('SQL query is built by string concatenation from user input')).toBe(false);
  });
});

describe('findingKey / dedupeFindings', () => {
  const finding = (description: string, overrides: Partial<Finding> = {}): Finding => ({
    lens: 'security',
    eye: 'gemini-flash',
    severity: 'warning',
    description,
    ...overrides,
  });

  it('keys on lens + file + normalized description, not on the eye', () => {
    const a = finding('Password compared with == (timing attack)');
    const b = finding('password compared with ==  timing attack!', { eye: 'gpt-mini', severity: 'critical' });
    expect(findingKey(a)).toBe(findingKey(b));
    expect(findingKey(a)).not.toBe(findingKey(finding('some other issue entirely')));
    expect(findingKey(a)).not.toBe(findingKey({ ...a, lens: 'data-integrity' }));
  });

  it('drops findings already surfaced — the slow-eye re-report killer', () => {
    const seen = new Set<string>();
    const first = dedupeFindings([finding('tokens never expire')], seen);
    expect(first).toHaveLength(1);
    const again = dedupeFindings([finding('Tokens never expire!'), finding('a brand new issue appears')], seen);
    expect(again).toHaveLength(1);
    expect(again[0]!.description).toContain('brand new');
  });
});

describe('lenses', () => {
  it('loads all nine built-in lenses', () => {
    const lenses = loadLenses();
    expect([...lenses.keys()].sort()).toEqual([
      'architecture',
      'cost',
      'data-integrity',
      'developer-experience',
      'maintainability',
      'performance',
      'pragmatic',
      'security',
      'testability',
    ]);
    for (const lens of lenses.values()) {
      expect(lens.focus.length).toBeGreaterThan(50);
      expect(lens.severityFilter).toContain('NONE');
    }
  });

  it('builds an eye prompt with focus, severity bar, material, and response contract', () => {
    const lens = loadLenses().get('security')!;
    const prompt = buildEyePrompt(lens, { kind: 'diff', body: 'FILE: auth.py\n--- before ---\nx\n--- after ---\ny' });
    expect(prompt).toContain(lens.focus);
    expect(prompt).toContain(lens.severityFilter);
    expect(prompt).toContain('completed file edit');
    expect(prompt).toContain('FILE: auth.py');
    expect(prompt).toContain('NONE');
    expect(prompt).toContain('"severity"');
  });
});
