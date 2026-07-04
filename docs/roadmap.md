# Roadmap

Each milestone has a single headline capability and hard acceptance criteria. A milestone is
not done until its criteria pass in CI against a real recorded ACP session. The ordering is
deliberate: **prove transparency before adding intelligence.** A supervisor you cannot trust
to be invisible when idle is a non-starter, so M0 ships nothing but a provably transparent pipe.

## M0 — The glass pipe ✅ (v0.1.0)

**Goal:** Belay is a byte-transparent ACP proxy. Zero supervision, zero behavior change.

**Status: implemented.** All criteria below are covered by the test suite
(`test/unit/`, `test/conformance/`); see [development.md](development.md) for how the
transparency guarantee is tested. Hold points shipped early (tested, unused at M0) as the
foundation for M1.

- `belay -- <agent>` spawns the agent and proxies stdio in both directions.
- Every JSON-RPC message forwarded with < 5 ms p95 added latency.
- Child process lifecycle correct: stderr drained, killed on exit, crash surfaced to the
  editor as a JSON-RPC error (no silent hang).
- Tap bus publishes every message; a `--trace` flag dumps the JSONL session log.

**Acceptance:** A recorded Zed↔Claude-Code session replayed through Belay is byte-equivalent
in agent behavior to the direct session. This is the transparency guarantee, tested.

## M1 — Exit review with one eye ✅ (v0.2.0)

**Goal:** The first real supervision - a single deep eye reviewing complete turns.

**Status: implemented.** The acceptance scenario runs in CI twice: in-process
(`test/integration/supervisor.test.ts`) and over real subprocesses through the CLI with a
scripted lead agent and a scripted deep-eye agent (`test/integration/cli-e2e.test.ts`).

- One configurable deep eye (ACP agent session Belay owns) with one lens.
- Hold point on the `session/prompt` response; review; revise-loop with rounds cap; release.
- Per-turn summary chunk. JSONL log with findings and outcomes.
- Rung 2 only. No mid-turn anything yet.

**Acceptance:** On a seeded buggy task, Belay catches the bug at exit review and the released
turn contains the fix, while a clean task passes through with only a "0 findings" summary and
no added revision.

## M2 — Fast eyes and the ladder ✅ (v0.2.0)

**Goal:** In-flight supervision with proper pacing.

**Status: implemented.** The worked-example acceptance scenario (first finding immediate,
batching under cooldown, duplicate suppression) plus rung 3 with graceful degrade are
verified with scripted eye sequences in `test/integration/supervisor.test.ts`. Fast eyes
call vendor APIs directly (Anthropic / OpenAI / Google) with per-turn cost accounting.

- Fast eyes (direct API, cross-vendor) triggered on edit tool-calls and plan events.
- The pacer (ported from Lion, with its tests): batching, cooldown, min-progress, dedup.
- Rungs 1 (annotate) and 3 (belay-that / cancel-correct), with graceful degrade to Rung 2
  when an agent doesn't honor mid-turn cancel.
- Severity → rung mapping; per-turn intervention budget.

**Acceptance:** The worked example in [interventions.md](interventions.md) runs end-to-end:
first finding acts immediately, subsequent findings batch under cooldown, a duplicate from a
slow eye never triggers a second intervention. Verified with a scripted eye sequence.

## M3 — Gates and policy

**Goal:** Rule-driven interception of permissions.

- Policy Gate on `session/request_permission`: enrich / escalate / deny by glob rules.
- `escalate_on_open_critical`. Finding enrichment onto permission prompts.
- `.belay.toml` policy schema with validation and clear errors.

**Acceptance:** Configured deny/escalate rules fire against a recorded session that requests
matching permissions; the editor receives the enriched/escalated/denied response and the
agent receives deny reasons.

## M4 — Conformance and polish

**Goal:** Trustworthy across the real agent field.

- Recorded conformance fixtures for Claude Code, Codex CLI, Gemini CLI, OpenCode; per-agent
  capability matrix (does cancel work? are diffs reported?) pinned in CI.
- Cost reporting surfaced (per-turn eye spend in the summary).
- `npx belay` distribution; setup docs for Zed and JetBrains.
- Publish the first supervision-outcome dataset from real usage.

**Acceptance:** Belay runs against all four agents with the correct degraded ladder per agent,
and the published dataset shows the time-to-first-finding and intervention-outcome numbers
that either validate in-flight supervision or honestly show its limits.

## Explicitly out of scope (all milestones)

Orchestration, deliberation, a UI, provider CLI wrapping, and anything that can be done as a
post-hoc PR bot. If a proposed feature could live as a Claude Code hook or a CI check, it does
not belong in Belay.

## The one bet to validate first

Everything after M2 assumes in-flight supervision beats exit-review-only enough to justify the
added complexity and latency. M1 and M2 are sequenced so that the M4 dataset can answer that
honestly. If the data says exit review captures 95% of the value at 10% of the intrusiveness,
Belay becomes an exit-review product and Rung 3 is cut. The architecture is built to survive
that outcome without a rewrite - which is why M0's transparency and M1's exit review come
first.
