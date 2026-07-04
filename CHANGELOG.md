# Changelog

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
