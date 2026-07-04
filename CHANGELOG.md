# Changelog

## 0.2.0 — M1 "exit review" + M2 "fast eyes and the ladder" (2026-07-04)

Belay now supervises. With `[[eyes]]` configured in `.belay.toml`, it watches
the agent work and intervenes on the escalation ladder; without config it
remains the byte-transparent glass pipe of 0.1.0.

### Added — M1: exit review with deep eyes

- **Deep eyes**: full ACP agent sessions Belay spawns and owns as a read-only
  client (`fs/read_text_file` served, writes refused, permission requests
  auto-answered). They review each completed turn behind a hold point with
  full repo access.
- **Exit review loop**: the agent's final response is held; deep eyes review;
  findings become one consolidated correction prompt; the agent revises; eyes
  re-check. Bounded by `exit_review_rounds`; on the cap, remaining findings
  are annotated and the turn releases. To the editor it is one slightly
  longer turn.
- **Per-turn summary**: one line (`Belay: 2 findings — 1 fixed at exit
  review, 1 open.`), injected only when there is something to say.
- **Session log**: JSONL under `.belay/sessions/` recording every eye call
  (with tokens and cost), finding, intervention, outcome, and turn summary.
- **Config**: `.belay.toml` loading with strict validation and exact-key
  error messages (`--config` to override the location).
- **Session model**: per-turn state folded from the tap bus — prompt, output
  progress, tool calls with diffs, plan, cancellation.
- **Nine built-in lenses** (ported from Lion, anti-nitpick severity filters):
  security, data-integrity, architecture, performance, maintainability,
  developer-experience, cost, testability, pragmatic. Projects can add or
  override in `.belay/lenses/`.

### Added — M2: fast eyes and the intervention ladder

- **Fast eyes**: thin direct-API clients (raw fetch, no vendor SDKs) for
  Anthropic, OpenAI, and Google models — cross-vendor watching is the point.
  Missing API keys disable an eye with a warning, never block a run.
- **Event-based scheduling**: eyes review the agent's plan, every completed
  edit (with its diff), and — for prose-only agents — an output budget
  fallback.
- **The pacer** (Lion port, with its test suite): first intervention of a
  turn is immediate; afterwards a batch releases only when BOTH a cooldown
  AND a minimum-progress threshold pass; findings batch during cooldown;
  nothing is dropped — leftovers apply at the turn boundary.
- **Finding dedup + non-actionable filter**: keyed by lens/file/description;
  hedged non-findings ("would need more context") never reach the ladder.
- **The ladder**: severity → rung routing (annotate / exit review / cancel),
  a per-turn intervention budget, and a per-turn eye cost budget
  (`max_eye_cost_usd_per_turn`) — eyes stand down when it is spent.
- **Rung 3 "belay that"**: mid-turn `session/cancel`, a correction prompt,
  and a synthesized final response so the editor sees one clean turn. When an
  agent does not honor cancel, rung 3 silently degrades to rung 2 for the
  rest of the session.
- **Proxy extensions**: Belay-originated requests to the agent (intercepted
  responses, `belay:` id namespace), message injection toward the editor, and
  `discard()` on hold points.

### Tests

146 tests across unit, integration (M1/M2 acceptance criteria against
scripted agents, in-process and full-process), and conformance suites. No
test calls a model API.

## 0.1.0 — M0 "the glass pipe" (2026-07-04)

First implementation milestone: Belay is a provably transparent ACP proxy.
No supervision yet — transparency first, intelligence later (see
[docs/roadmap.md](docs/roadmap.md)).

### Added

- `belay [--trace <file>] -- <agent command>`: spawns the real agent and
  proxies the ACP wire (newline-delimited JSON-RPC over stdio) in both
  directions, byte-for-byte. Forwarding never re-encodes JSON.
- **Tap bus**: every wire message is published (direction, seq, timestamp,
  raw line, parsed message) to in-process subscribers that can never block
  or delay forwarding.
- **`--trace`**: JSONL session log of every message in both directions.
- **Hold points** (foundation for M1 exit review): the proxy can hold the
  agent's response to a specific request id, with a mandatory auto-release
  timeout, idempotent release, and a flush-all shutdown path — a hold can
  delay a turn, never wedge it.
- **Child lifecycle**: agent stderr drained from spawn (piped through to
  Belay's stderr), exit codes mirrored, and an agent crash answered to the
  editor as a JSON-RPC error for every in-flight request instead of a
  silent hang. Spawn failure exits 127 with a clear message.
- **Test suite** (56 tests): unit tests per module plus a conformance layer
  that replays a recorded editor↔agent session through the proxy — in-process
  and as a full subprocess — asserting byte equivalence, ordering, trace
  completeness, and the < 5 ms p95 forwarding budget.
