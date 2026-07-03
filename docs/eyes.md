# The Eye Engine

An *eye* is an independent model that reviews the lead agent's work through a focused lens,
while the lead is still working. Eyes are Belay's reason to exist: they are the part that no
platform vendor will build, because the highest-value eye is one running a *different vendor's
model* than the lead.

## 1. Lenses, not personas

A lens is not "you are a senior security engineer." Research and Lion's own experience both
show vague personas add ~nothing. A lens is a narrow attention instruction plus an explicit
severity filter that suppresses the failure mode of LLM reviewers: burying the one real issue
under ten stylistic nitpicks.

A lens is a data file, not code:

```toml
# lenses/security.toml
name = "security"
focus = """
Review ONLY for: injection (SQL/command/path), authentication and authorization bypass,
secret exposure, unsafe deserialization, missing input validation on trust boundaries.
"""
severity_filter = """
Report a finding ONLY if it is exploitable as written. A theoretical concern that requires
an already-compromised system is NOT a finding. Do not report style, naming, or
'consider using' suggestions. If nothing is exploitable, respond exactly: NONE.
"""
best_eye_models = ["claude-haiku", "gemini-flash"]
default_tier = "fast"
```

The built-in set carries over from Lion's nine (security, architecture, performance,
maintainability, developer-experience, data-integrity, cost, testability, pragmatic), whose
prompt text is already tuned against the nitpick failure mode. Projects add their own in
`.belay/lenses/`.

## 2. Two tiers

### Fast eyes

Direct API calls to small, cheap, fast models (Haiku, Flash, and equivalents). Context is
chunk-scale: a completed diff, a plan, a bounded window of output. Sub-second target latency.
These run *during* the turn and feed Rungs 1-3. Cross-vendor by default: if the lead is
Claude, the security eye can be Gemini Flash, so the watcher's blind spots differ from the
worker's.

### Deep eyes

Full ACP agent sessions that Belay itself spawns as a client, with real repo access. Context
is the whole change plus the files it touches. These run *at turn boundaries* only (Rung 2),
where latency is affordable and completeness matters. A deep eye can open files, follow
imports, and reason about the change in situ - the things a chunk-scale fast eye structurally
cannot.

## 3. Scheduling: event-based, not line-based

Lion checked eyes every N lines of streamed text. Belay does better because ACP hands it
semantic events. Triggers:

| Trigger | Eyes run | Rationale |
|---|---|---|
| `plan` emitted | all lenses, fast | Cheapest catch: wrong intent before code exists. |
| edit `tool_call` completes | lenses matching the file/change, fast | A complete, reviewable unit with its diff attached. |
| output budget reached (fallback) | active lenses, fast | For agents that stream prose without tool calls. |
| turn about to end (hold point) | all lenses, deep | Full-context final review before the human sees anything. |

Event triggers mean an eye reviews a *complete thing* (a finished edit, a whole plan) instead
of an arbitrary mid-token snapshot, which was the root of Lion's "stale eye reviews half-written
code" problem.

## 4. Pacing and dedup (ported from Lion, with its tests)

Eyes produce findings continuously; the agent must not be interrupted continuously. Two
mechanisms, lifted directly from Lion's `_InterventionPacer` (a rare piece of Lion that is
already correct and unit-tested, so it ports with its test suite intact):

- **Dedup.** A finding is keyed by (lens, eye, description). Anything already surfaced -
  applied or pending - is dropped. This kills the "a slow eye re-reports an issue the lead is
  already fixing" loop.
- **Batching + cooldown.** New findings accumulate. A batch is released to the Intervention
  Engine only when both a time cooldown *and* a minimum-progress threshold (the lead produced
  enough new work to have absorbed the previous correction) have passed. The first
  intervention of a turn is always immediate, preserving the "caught at line 5" promise.

## 5. Non-actionable filtering

Eyes sometimes respond with "I'd need to see more context" or hedged non-findings. These
create noisy intervention loops for zero value. The engine classifies and drops them (Lion
already has this heuristic; it ports). A finding must be concrete and actionable to reach the
ladder.

## 6. Cost model

The honest economics, because eyes cost money and tokens:

- Fast eyes on small models are cheap per call but fire often; the pacer's batching also
  bounds *review* frequency, not just intervention frequency (a batched cooldown means eyes
  need not re-run on every micro-event).
- Deep eyes are expensive but fire at most a few times per turn (rounds cap).
- Every eye call's tokens and cost land in the session log, so a user can see exactly what
  supervision cost them and tune lens count and tiers accordingly.
- A configured per-turn eye budget hard-caps spend; when exhausted, eyes stand down and the
  turn proceeds unsupervised rather than blocking. Supervision degrades to zero cost, never
  to a stalled turn.

## 7. Why cross-vendor is the moat

The single most valuable configuration is a lead and an eye from *different* model families,
because their training data, and therefore their blind spots, differ. A vendor cannot ship
this: it means shipping "our competitor's model reviews ours." Belay, as a neutral proxy,
makes it a one-line config:

```toml
# .belay.toml
lead = "claude-code"            # whatever the editor already uses

[[eyes]]
lens = "security"
model = "gemini-flash"          # a different family watches

[[eyes]]
lens = "data-integrity"
model = "gpt-mini"              # a third family watches
```
