# Belay Architecture

## 1. Position in the stack

Belay is a man-in-the-middle on the ACP wire. ACP clients (editors) spawn their agent as a
subprocess and speak JSON-RPC 2.0 over stdio. Belay inserts itself by being *configured as
the agent* in the editor, and spawning the real agent itself:

```
Editor config (Zed, JetBrains, ...):
    agent command:  belay -- claude-code-acp        # instead of: claude-code-acp

Process tree:
    editor
      └── belay                    (ACP server toward the editor,
            └── real agent          ACP client toward the agent)
```

From the editor's perspective, Belay *is* the agent. From the agent's perspective, Belay
*is* the editor. Both sides talk to a fully compliant counterpart; neither needs to know
Belay exists. This is the whole trick: every capability Belay has is built from standard
ACP primitives, so it works with any compliant agent and any compliant client, today and
after their next release.

## 2. Component overview

```
                 ┌───────────────────────────────────────────────────────┐
                 │                        BELAY                          │
                 │                                                       │
   editor ──────┤  ┌─────────┐    ┌──────────────┐    ┌──────────────┐  │────── agent
   (stdio,       │  │  Proxy  │───▶│ Session Model │───▶│  Eye Engine  │  │      (stdio,
    JSON-RPC)    │  │  Core   │    │ (turn state)  │    │ (lens checks)│  │       JSON-RPC)
                 │  └────┬────┘    └──────────────┘    └──────┬───────┘  │
                 │       │                                    │          │
                 │       │         ┌──────────────┐    ┌──────▼───────┐  │
                 │       └────────▶│ Policy Gate  │    │ Intervention │  │
                 │                 │ (permissions)│    │ Engine       │  │
                 │                 └──────────────┘    │ (pacer +     │  │
                 │                                     │  ladder)     │  │
                 │  ┌──────────────┐                   └──────────────┘  │
                 │  │  Reporter    │◀── every event ──────────┘          │
                 │  │ (log + turn  │                                     │
                 │  │  summary)    │                                     │
                 │  └──────────────┘                                     │
                 └───────────────────────────────────────────────────────┘
                                          │
                              eyes: direct API calls (fast)
                                    or ACP agent sessions (deep)
```

### 2.1 Proxy Core

The only component on the hot path. Responsibilities:

- Bidirectional JSON-RPC pass-through over stdio with **line-level framing** and a strict
  latency budget: forward first, observe async. Target: < 1 ms added per message, < 5 ms p95.
- Publish every message to an internal **tap bus** (an in-process event emitter). All other
  components are subscribers; none of them can block or delay the pass-through.
- Own the child process lifecycle of the real agent: spawn, stderr draining via pump threads
  (a hard-won Lion lesson: never leave a pipe undrained), kill-on-exit, crash propagation to
  the editor as a proper JSON-RPC error rather than a silent hang.
- **Hold points.** The one deliberate exception to pass-through: the proxy can *hold* a
  specific response (the agent's final response to `session/prompt`) on instruction from the
  Intervention Engine. This is what makes exit review possible. Hold points are explicit,
  enumerated, and each has a timeout with a pass-through fallback, so a Belay bug can delay
  a turn but never wedge it.

### 2.2 Session Model

Reconstructs what is happening from the tap bus. ACP gives structured events; the Session
Model folds them into per-session, per-turn state:

- current turn id, prompt, elapsed time
- streamed agent output (message chunks, thought chunks) with running counts
- tool calls with status, kind (edit / execute / read), and content (diffs when reported)
- files touched this turn (from tool call content, plus a filesystem-watcher fallback,
  see risks doc)
- the agent's published plan, when it sends one
- permission requests in flight

Everything downstream (eyes, pacing, reporting) reads from this model, never from the raw
wire. That keeps protocol parsing in exactly one place.

### 2.3 Eye Engine

Runs checks against the Session Model. Fully specified in [eyes.md](eyes.md). Summary:

- **Lenses** define what an eye looks for (security, architecture, data integrity, ...),
  with explicit severity filters that suppress nitpicks.
- **Scheduling is event-based**, not line-based: a completed file-edit tool call, a plan
  update, an accumulated output budget, and the pre-release moment of a turn each trigger
  checks. This is strictly better than Lion's every-N-lines heuristic because ACP tells us
  when something semantically complete happened.
- **Two eye tiers**: fast eyes are direct API calls to small models (sub-second, cheap,
  chunk-scale context); deep eyes are full ACP agent sessions with repo access, used at
  turn boundaries only.
- Findings are deduplicated, filtered for non-actionability, and handed to the Intervention
  Engine. Eyes never talk to the agent directly.

### 2.4 Intervention Engine

Decides *whether, when and how* findings reach the agent. Fully specified in
[interventions.md](interventions.md). Summary:

- An escalation ladder: annotate -> exit review -> cancel-and-correct -> gate.
- A pacer (ported from Lion, including its test suite) that batches findings and enforces
  a cooldown plus a minimum-progress requirement between interventions, so the agent is
  never peppered with a correction per finding.
- A per-turn intervention budget and a rounds cap on exit review, so supervision can never
  loop forever.

### 2.5 Policy Gate

Sits on the `session/request_permission` flow, which already passes through the proxy.
Three actions, by configured policy: **enrich** (attach current findings to the permission
prompt the human sees), **escalate** (require human approval for matched operations even
when the editor would auto-approve), **deny** (auto-reject matched operations with a reason
the agent receives). The editor's native permission UI renders all of it; Belay ships no UI.

### 2.6 Reporter

- A per-turn summary, delivered as one final agent message chunk:
  `Belay: 2 findings caught in-flight, 1 fixed at exit review, 0 open.` Silence when clean
  is a design rule: a clean turn adds exactly zero visual noise.
- A JSONL session log: every finding, every intervention, its outcome (fixed, dismissed,
  open), timing data (time-to-first-finding, intervention latency, added turn time). This
  is the dataset that proves or disproves Belay's value; the project's credibility strategy
  is to publish these numbers.

## 3. Repository layout

Files marked ✅ exist as of M2 (v0.2.0); the rest arrives with the milestone noted.

```
belay/
  src/
    proxy/
      wire.ts            # ✅ stdio framing, JSON-RPC codec
      passthrough.ts     # ✅ forwarding + tap bus + hold points + Belay-originated traffic
      child.ts           # ✅ agent process lifecycle (spawn, pumps, kill-on-exit)
    session/
      model.ts           # ✅ turn/session state fold over tap events
      acp-events.ts      # ✅ typed views over ACP notifications
    eyes/
      scheduler.ts       # ✅ event-based check triggers (plan / edit / output budget)
      lens.ts            # ✅ lens loading + eye prompt assembly
      providers/
        api.ts           # ✅ direct API eye (anthropic / openai / google, raw fetch)
        acp.ts           # ✅ ACP-agent eye (deep, turn-boundary, read-only client)
      dedup.ts           # ✅ finding parsing, keys, non-actionable filter
    intervene/
      pacer.ts           # ✅ cooldown + min-progress batcher (Lion port)
      ladder.ts          # ✅ severity → rung routing with cancel degrade
      mechanics.ts       # ✅ the exact ACP messages Belay originates per rung
    policy/
      gate.ts            # M3: permission interception rules
    report/
      log.ts             # ✅ JSONL writer (--trace + the session log)
      summary.ts         # ✅ per-turn summary line
    supervisor.ts        # ✅ orchestration: taps → eyes → pacer → ladder → report
    config.ts            # ✅ .belay.toml loading + validation
    cli.ts               # ✅ `belay [--config <f>] [--trace <f>] -- <agent command>`
  lenses/                # ✅ nine built-in lens definitions (data files, not code)
  test/
    conformance/         # ✅ replay recorded ACP sessions (fixture + scripted agent)
    integration/         # ✅ M1/M2 acceptance: supervisor + full-process CLI runs
    unit/                # ✅ one test file per implemented module
  docs/
```

## 4. Technology choice

**TypeScript / Node, distributed via npm (`npx belay -- <agent>`), single-file bundle.**

Reasoning, honestly weighed:

- The ACP schema and maintained client/agent libraries are TypeScript-first (with Rust as
  the second official target). Riding the official libraries means spec churn becomes a
  dependency bump, not a rewrite.
- The proxy is IO-bound line-oriented JSON; Node's stream model handles this comfortably
  within the latency budget. There is no compute on the hot path.
- Distribution is the real constraint: editor users must be able to type one command. npm
  plus a published binary (via a small wrapper) is the lowest-friction path to both Zed and
  JetBrains audiences.
- Python (Lion's language) was considered and rejected: weaker ACP library story, worse
  cold-start for a spawn-per-session tool, and the Lion code that ports is small enough
  (hundreds of lines, not thousands) that porting cost is trivial next to the benefit.
- Rust is the escape hatch if profiling ever shows proxy overhead mattering. The
  architecture isolates the hot path in `src/proxy/` precisely so that swap stays local.

## 5. Design rules

These are constraints, not aspirations. Violations are bugs.

1. **Transparent by default.** With no eyes configured, a Belay-wrapped session must be
   byte-equivalent in behavior to a direct session. M0 exists to prove this.
2. **Never wedge a turn.** Every hold point has a timeout and a pass-through fallback.
   Every eye has a deadline. Every intervention loop has a rounds cap.
3. **Quiet when clean.** No banner, no per-check chatter, no "Belay is watching" noise.
   One summary line per turn, and only when there is something to say.
4. **Contract, not scraping.** If a capability cannot be built from ACP primitives plus
   documented APIs, it waits until it can. No parsing of vendor CLI text output, ever.
5. **Measured, not claimed.** Every intervention is logged with its outcome. If the data
   says in-flight supervision does not beat exit-review-only, the product follows the data.
