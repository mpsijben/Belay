// Replays the agent side of a recorded ACP session fixture. Used by the
// conformance suite to stand in for a real agent (Claude Code, Codex CLI, ...)
// without burning tokens: it emits the recorded agent lines, in order, each
// time the recorded client line arrives — and exits non-zero on any deviation.
//
// Usage: node scripted-agent.mjs <fixture.jsonl>

import { readFileSync } from 'node:fs';

const fixturePath = process.argv[2];
if (!fixturePath) {
  console.error('scripted-agent: missing fixture path');
  process.exit(2);
}

const events = readFileSync(fixturePath, 'utf8')
  .split('\n')
  .filter((l) => l.length > 0)
  .map((l) => JSON.parse(l));

let cursor = 0;

/** Emit consecutive recorded agent lines, then exit when the tape runs out. */
function playAgentLines() {
  while (cursor < events.length && events[cursor].dir === 'a2c') {
    process.stdout.write(events[cursor].line + '\n');
    cursor++;
  }
  if (cursor >= events.length) {
    process.exit(0);
  }
}

playAgentLines();

let buffered = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffered += chunk;
  let newlineAt;
  while ((newlineAt = buffered.indexOf('\n')) !== -1) {
    const line = buffered.slice(0, newlineAt);
    buffered = buffered.slice(newlineAt + 1);
    const expected = events[cursor];
    if (!expected || expected.dir !== 'c2a' || expected.line !== line) {
      console.error(`scripted-agent: unexpected client line at event ${cursor}: ${line}`);
      process.exit(3);
    }
    cursor++;
    playAgentLines();
  }
});
process.stdin.on('end', () => {
  process.exit(cursor >= events.length ? 0 : 4);
});
