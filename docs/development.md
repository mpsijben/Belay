# Development

## Setup

Requires Node.js ≥ 20.

```sh
npm install
npm run build      # compile to dist/
npm test           # full suite: unit + integration + conformance
npm run typecheck  # tsc --noEmit
```

## Using Belay

Point your editor's ACP agent command at Belay and put the real agent after `--`:

```sh
belay -- claude-code-acp
belay --trace .belay/trace.jsonl -- claude-code-acp
belay --config path/to/belay.toml -- claude-code-acp
```

During development, run straight from source:

```sh
npx tsx src/cli.ts --trace /tmp/trace.jsonl -- <agent command>
```

### CLI

```
belay [options] -- <agent command> [agent args...]

  --config <file>  Read supervision config from <file> (default: ./.belay.toml)
  --trace <file>   Append a JSONL record of every wire message to <file>
  --version        Print version and exit
  --help           Show usage
```

Exit behavior: Belay mirrors the agent's exit code; `127` when the agent
command could not be started at all; `2` on CLI usage or config errors.

### Configuration

Belay looks for `.belay.toml` in the working directory (override with
`--config`). No file, or a file with no `[[eyes]]`, means glass-pipe mode —
byte-transparent proxying, nothing else. See `.belay.example.toml` for every
key with its default. Highlights:

- `[[eyes]]` — each eye pairs a `lens` with a `model` and a `tier`.
  - `tier = "fast"`: a direct API call (raw fetch, no SDKs). Model aliases:
    `claude-haiku`, `gemini-flash`, `gpt-mini`; any concrete id starting with
    `claude`/`gemini`/`gpt` also works. Needs the vendor's API key in the
    environment (`ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY`);
    a missing key disables that eye with a warning — it never blocks the run.
  - `tier = "deep"`: a full ACP agent session Belay spawns and owns
    (`command = ["claude-code-acp"]` is required). Deep eyes get repo access
    through Belay's read-only client: `fs/read_text_file` is served,
    `fs/write_text_file` is refused, permission requests are auto-answered.
- `[pacing]` — the anti-nag: cooldown, min-progress, per-turn intervention
  budget, and the exit-review rounds cap.
- `[severity]` — maps `info` / `warning` / `critical` to rungs
  (`annotate` / `exit_review` / `cancel`).
- `[budget]` — `max_eye_cost_usd_per_turn`: eyes stand down when spent.
- `[policy]` — parsed and validated today; enforced by the Policy Gate at M3.
- `[triggers]` / `[timeouts]` — output-review threshold and every deadline
  (fast eye, deep eye, exit review, cancel).

Project-specific lenses go in `.belay/lenses/*.toml` (same format as
`lenses/`; same-name lenses override built-ins).

### Trace format (`--trace`)

One JSON object per wire message, both directions:

```json
{"ts":"2026-07-04T07:34:07.837Z","seq":0,"dir":"c2a","msg":{"jsonrpc":"2.0","id":0,"method":"initialize","params":{}}}
```

| Field | Meaning |
|---|---|
| `ts` | ISO-8601 timestamp when the line was handled |
| `seq` | Monotonic sequence number across both directions |
| `dir` | `c2a` = editor → agent, `a2c` = agent → editor |
| `msg` | The parsed JSON-RPC message |
| `raw` | Present instead of `msg` when a line was not valid JSON-RPC |
| `held` | Present when a hold point captured the message before forwarding |
| `belay` | Present when this answered a Belay-originated request (never forwarded) |

### Session log

With eyes configured, each run appends to
`<report.log_path>/session-<timestamp>.jsonl`. Record types (`t` field):

| `t` | Contents |
|---|---|
| `turn_start` | `turnId`, prompt excerpt |
| `eye_call` | lens, model, tier, trigger kind, latency, tokens, `costUsd`, finding count |
| `eye_error` | an eye that failed or timed out (supervision fails open) |
| `finding` | lens, eye, severity, description, file |
| `intervention` | rung (`annotate` / `cancel` / `exit_review`), finding count, round |
| `cancel_degraded` | the agent ignored `session/cancel`; rung 3 → rung 2 for the session |
| `budget_exhausted` | the per-turn eye budget was hit; eyes stood down |
| `turn_summary` | found / fixedMidTurn / fixedAtExit / annotated / open / eyeCostUsd |

This log is the dataset that proves (or disproves) Belay's value — the
project's credibility strategy is to publish these numbers.

## Code layout (implemented)

```
src/
  proxy/         # M0: wire codec, transparent forwarding, tap bus, hold points,
                 #     Belay-originated requests/notifications/injection
  session/       # typed ACP views + the per-turn state fold everything reads from
  eyes/          # lenses, finding parsing/dedup, event-based scheduling,
                 #     fast (API) and deep (ACP) providers
  intervene/     # the pacer (Lion port), severity→rung routing, rung mechanics
  report/        # JSONL writer, per-turn summary line
  supervisor.ts  # orchestration: taps → model → eyes → pacer → ladder → report
  config.ts      # .belay.toml loading + validation
  cli.ts         # composition root
lenses/          # nine built-in lens data files
```

`src/policy/` (the M3 gate) does not exist yet.

## How the guarantees are enforced

**Transparency** (M0): forwarding re-emits the exact bytes of every line and
never re-serializes JSON; a conformance suite replays a recorded
editor↔agent session through the proxy — in-process and as a full `belay`
subprocess — asserting byte equivalence (`test/conformance/`).

**Never wedge a turn**: every hold auto-releases on timeout; every eye call
has a deadline and failures count as "saw nothing"; the exit-review loop has
a rounds cap; every error path in the supervisor ends in "release the turn".
When an agent ignores `session/cancel`, rung 3 silently degrades to rung 2
for the rest of the session.

**Quiet when clean**: a clean turn injects zero messages — asserted in the
M1 integration test.

## Testing conventions

- Unit tests (`test/unit/`): one file per source module. Fast eyes are tested
  with an injectable `fetch`; the deep-eye client against a scripted ACP eye
  agent subprocess (`scripted-eye-agent.mjs`).
- Integration tests (`test/integration/`): the supervisor against a real
  `ProxyCore` with a scriptable in-process lead agent (`fakes.ts`) covering
  the M1 and M2 acceptance criteria — exit review with revise-recheck, pacing
  (first-immediate / batch-under-cooldown / duplicate suppression), rung 3
  cancel-correct with a synthesized response, cancel degrade, budgets, and
  editor-cancel bypass. Plus a full-process CLI run wiring a scripted lead
  and a scripted deep eye through a real `.belay.toml`.
- Conformance tests (`test/conformance/`): recorded-session replay for the
  transparency guarantee.
- No test calls a model API; everything is deterministic and free.
- The latency budget (< 5 ms p95 added per message) is asserted in
  `test/unit/passthrough.test.ts`.
