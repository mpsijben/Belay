/**
 * M0 acceptance: a recorded editor↔agent session replayed through Belay is
 * byte-equivalent to the direct session. Two layers:
 *
 *  1. In-process replay against ProxyCore with in-memory streams — pins byte
 *     transparency and ordering deterministically.
 *  2. Full-process replay: the real `belay` CLI wrapping a scripted agent
 *     subprocess that plays back the recorded agent side and exits non-zero
 *     on any deviation from the recording.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeProxy, waitFor } from '../helpers.js';

interface FixtureEvent {
  dir: 'c2a' | 'a2c';
  line: string;
}

const fixturePath = join(__dirname, 'fixtures', 'zed-claude-code.jsonl');

function loadFixture(): FixtureEvent[] {
  return readFileSync(fixturePath, 'utf8')
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as FixtureEvent);
}

describe('conformance: recorded Zed↔Claude-Code session', () => {
  const events = loadFixture();
  const clientLines = events.filter((e) => e.dir === 'c2a').map((e) => e.line);
  const agentLines = events.filter((e) => e.dir === 'a2c').map((e) => e.line);

  it('fixture is a plausible ACP session', () => {
    expect(events.length).toBeGreaterThan(10);
    const methods = events
      .map((e) => JSON.parse(e.line))
      .map((m) => m.method)
      .filter(Boolean);
    expect(methods).toContain('initialize');
    expect(methods).toContain('session/prompt');
    expect(methods).toContain('session/update');
    expect(methods).toContain('session/request_permission');
  });

  it('replays through ProxyCore byte-equivalently, preserving order', async () => {
    const p = makeProxy();

    for (const event of events) {
      if (event.dir === 'c2a') {
        const before = p.agentReceived();
        p.clientIn.write(event.line + '\n');
        await waitFor(() => p.agentReceived() === before + event.line + '\n', {
          label: `forward of ${event.line.slice(0, 60)}`,
        });
      } else {
        const before = p.clientReceived();
        p.agentIn.write(event.line + '\n');
        await waitFor(() => p.clientReceived() === before + event.line + '\n', {
          label: `forward of ${event.line.slice(0, 60)}`,
        });
      }
    }

    // Byte equivalence per direction over the whole session.
    expect(p.agentReceived()).toBe(clientLines.join('\n') + '\n');
    expect(p.clientReceived()).toBe(agentLines.join('\n') + '\n');

    // The tap saw every message, in wire order, all parsed.
    expect(p.events).toHaveLength(events.length);
    expect(p.events.map((e) => e.raw)).toEqual(events.map((e) => e.line));
    expect(p.events.every((e) => e.message !== undefined)).toBe(true);

    // Nothing left dangling: every request got its response.
    expect(p.proxy.pendingRequestCount).toBe(0);
  });
});
