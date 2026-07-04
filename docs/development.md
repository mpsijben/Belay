# Development

## Setup

Requires Node.js ≥ 20.

```sh
npm install
npm run build      # compile to dist/
npm test           # full suite: unit + conformance
npm run typecheck  # tsc --noEmit
```

## Using Belay (M0)

Point your editor's ACP agent command at Belay and put the real agent after `--`:

```sh
belay -- claude-code-acp
belay --trace .belay/trace.jsonl -- claude-code-acp
```

During development, run straight from source:

```sh
npx tsx src/cli.ts --trace /tmp/trace.jsonl -- <agent command>
```

At M0 Belay is a glass pipe: no eyes, no interventions, no config file is read.
`.belay.toml` (see `.belay.example.toml`) becomes meaningful from M1 onward.

### CLI

```
belay [options] -- <agent command> [agent args...]

  --trace <file>   Append a JSONL record of every wire message to <file>
  --version        Print version and exit
  --help           Show usage
```

Exit behavior: Belay mirrors the agent's exit code; `127` when the agent
command could not be started at all; `2` on CLI usage errors.

### Trace format

One JSON object per line, both directions:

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
| `held` | Present (`true`) when a hold point captured the message before forwarding |

## Code layout (implemented)

```
src/
  proxy/
    wire.ts          # ACP framing: newline-delimited JSON-RPC codec, LineDecoder
    passthrough.ts   # ProxyCore: byte-transparent forwarding, tap bus, hold points
    child.ts         # agent process lifecycle: spawn, stderr drain, exit surfacing
  report/
    log.ts           # JSONL writer + trace record shape (backs --trace)
  cli.ts             # arg parsing + composition: belay [--trace f] -- <agent>
```

The rest of the tree from [architecture.md](architecture.md) §3 (session model,
eyes, interventions, policy) arrives with M1–M3.

## How transparency is guaranteed

Two mechanisms, both tested:

1. **Forwarding never re-encodes.** The `LineDecoder` hands out the exact bytes
   of every wire line; `ProxyCore` writes those bytes back out verbatim.
   Parsing happens on a copy, only for the tap bus. Odd whitespace, key order,
   CRLF line endings and non-JSON lines all round-trip untouched
   (`test/unit/passthrough.test.ts`).
2. **Conformance replay.** A recorded editor↔agent ACP session
   (`test/conformance/fixtures/`) is replayed twice: in-process against
   `ProxyCore`, and as a full `belay` process wrapping a scripted agent that
   plays back the recorded agent side and exits non-zero on any deviation.
   Both assert byte equivalence per direction (`test/conformance/`).

New target agents get their own recorded fixture; that is how per-agent
capability differences (M4's conformance matrix) will be pinned in CI.

## Hold points

`ProxyCore.holdResponse(id, { timeoutMs })` is the M1 foundation: it captures
the agent's response to one specific request instead of forwarding it, so exit
review can inspect a finished turn before the editor sees it. Design rule
"never wedge a turn" is enforced in code: every hold auto-releases on its
timeout, `releaseAllHolds()` runs on shutdown, and release is idempotent — a
hold can delay a response, never drop or duplicate it. At M0 nothing registers
holds; the mechanism exists so its guarantees are tested from day one.

## Testing conventions

- Unit tests live in `test/unit/`, one file per source module.
- Conformance tests live in `test/conformance/` and never call model APIs:
  recorded fixtures + the scripted agent keep them deterministic and free.
- The latency budget (< 5 ms p95 added per message, architecture.md §2.1) is
  asserted in `test/unit/passthrough.test.ts`.
- Child-process tests use real subprocesses (including a 1 MB stderr flood to
  prove the drain), because pipe deadlocks do not reproduce with mocks.
