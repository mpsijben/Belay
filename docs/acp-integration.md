# ACP Integration

This document is the load-bearing one: Belay's entire feasibility rests on which supervision
moves can be built from standard ACP primitives. Everything here maps a Belay capability to
concrete protocol mechanics, and is explicit about what degrades when an agent lacks a
capability.

## 1. The primitives Belay relies on

ACP is JSON-RPC 2.0 over stdio. The subset Belay uses:

| Direction | Method / notification | Belay uses it to |
|---|---|---|
| client → agent | `initialize` | Learn agent capabilities; negotiate its own. |
| client → agent | `session/new`, `session/load` | Track session identity. |
| client → agent | `session/prompt` | The turn boundary. Belay times interventions around it. |
| agent → client | `session/update` (message/thought chunks) | The output stream fast eyes watch. |
| agent → client | `session/update` (tool_call, tool_call_update) | File edits, commands - the richest review signal. |
| agent → client | `session/update` (plan) | The agent's intent, checkable before code exists. |
| agent → client | `session/request_permission` | The gate Belay's policy engine sits on. |
| client → agent | `session/cancel` | The mechanism behind "belay that." |
| agent → client | response to `session/prompt` | The hold point for exit review. |

Belay negotiates during `initialize`: it forwards the editor's real capabilities but records
what the agent advertises, so the Intervention Engine knows at runtime which rungs of the
ladder are available on this pairing.

## 2. Taps: observation without interference

Every message in both directions is forwarded first, then published to the tap bus. The
Session Model subscribes and folds events into turn state.

The two highest-value taps:

- **Tool-call tap.** `tool_call` / `tool_call_update` notifications carry the kind (edit,
  execute, read, fetch) and, for edits, the content/diff. A completed edit is the single
  best review trigger in the whole protocol: it is semantically complete (unlike a random
  N-line boundary in a text stream) and it carries exactly the change to review. This is a
  structural upgrade over Lion, which had to infer file changes from git snapshots because
  it was scraping stdout.
- **Plan tap.** When an agent emits a `plan`, an eye can review *intent* before a single
  line is written - the cheapest possible place to catch a wrong approach. This is Lion's
  "preflight" idea, but fed by a real structured plan instead of scraped thinking tokens.

## 3. The intervention ladder in ACP terms

### Rung 1 — Annotate (always available)

Belay injects an additional `session/update` message chunk toward the editor, rendering a
finding inline in the transcript. The agent is untouched; the human sees a note. Requires
nothing from the agent. This is the guaranteed-available floor: even against a minimal agent,
Belay can always at least surface what its eyes see.

### Rung 2 — Exit review (requires: hold point; always available structurally)

The strongest *invisible* intervention. Mechanics:

1. Agent finishes its turn and emits the response to `session/prompt`.
2. Proxy **holds** that response instead of forwarding it (the one deliberate non-pass-through).
3. Deep eyes review the complete, final output with full context.
4. If clean → release the held response. The editor saw one normal turn.
5. If findings → the proxy issues a **follow-up** `session/prompt` to the agent itself
   (Belay is the client, so it can prompt), carrying the batched correction. The agent
   revises. Loop from step 1, bounded by a rounds cap.
6. When clean or cap reached → release. To the editor this was a single, slightly longer turn.

This rung needs no special agent capability beyond being a normal ACP agent that accepts
prompts - which is the definition of an ACP agent. It is therefore the **default primary
rung** and the safest bet for M1.

### Rung 3 — Belay that (requires: `session/cancel` honored mid-turn)

The strongest intervention, for when a finding is severe enough that letting the turn finish
wastes work.

1. A fast eye returns a high-severity finding mid-stream.
2. The pacer confirms an intervention is due (cooldown + min-progress passed).
3. Proxy sends `session/cancel` to the agent.
4. Proxy issues a fresh `session/prompt` with the batched findings and a "continue from where
   you were, fix this" instruction.

Not every agent cancels cleanly mid-turn. Capability is probed at `initialize` and confirmed
empirically per agent in the conformance suite. **When cancel is unreliable, Rung 3 silently
degrades to Rung 2** (let the turn finish, correct at exit). The escalation ladder is designed
so that losing a rung costs latency, never correctness.

### Rung 4 — Gate (requires: agent uses `session/request_permission`)

For operations the agent asks permission for (writes, shell commands), the request already
flows through the proxy. Belay's policy engine can:

- **enrich**: append current findings to the permission request before the editor renders it,
  so the human decides with Belay's context in view;
- **escalate**: force a normally auto-approved operation to require explicit human approval;
- **deny**: respond to the permission request with a rejection and a reason the agent reads,
  without ever bothering the human.

Agents that never request permission (fully autonomous mode) simply don't offer this surface;
Belay falls back to observing the resulting tool calls and using Rungs 1-3.

## 4. Capability matrix and degradation

Belay probes each agent and records the achievable ladder. The guiding invariant: **degrade
gracefully, never fail.** Worst case against the most minimal conceivable ACP agent, Belay
still delivers Rung 1 (annotate) and Rung 2 (exit review), because both are built only from
"forward messages" and "send a prompt."

| Agent capability | Ladder available | If absent |
|---|---|---|
| Baseline ACP (accepts prompts) | Rung 1 + Rung 2 | — (this is the floor) |
| Emits `tool_call` content/diffs | + richer, earlier eye triggers | eyes fall back to output-chunk review |
| Honors mid-turn `session/cancel` | + Rung 3 | Rung 3 → Rung 2 |
| Uses `session/request_permission` | + Rung 4 | gate → observe-only |
| Emits `plan` | + intent pre-check | skip plan eye, review code as it arrives |

## 5. What Belay never does on the wire

- Never mutates agent output the human sees, except to *add* annotation chunks and the
  per-turn summary. It does not rewrite the agent's words.
- Never forwards eye traffic through the editor connection. Eyes are Belay's private side
  channel (direct API or a separate ACP client session Belay owns).
- Never blocks the pass-through path on an eye, a network call, or a lock. Holds happen only
  at enumerated hold points, always with a timeout.

## 6. Conformance strategy

ACP compliance varies between agents in practice. Belay's test suite records real ACP
sessions from each target agent (Claude Code, Codex CLI, Gemini CLI, OpenCode) into fixture
files, then replays them through the proxy in CI. This catches the real-world question -
"does *this* agent actually honor mid-turn cancel?" - deterministically, without burning
tokens on every test run, and pins the degradation behavior per agent.
