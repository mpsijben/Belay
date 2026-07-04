# Belay

**Real-time supervision for coding agents. Your agent climbs; Belay holds the rope.**

Belay is an [Agent Client Protocol](https://agentclientprotocol.com) (ACP) proxy that sits
between any editor and any coding agent, and adds a layer that does not exist anywhere today:
independent "eyes" that watch the agent's output stream as it works, catch problems in-flight,
and intervene only when it matters.

```
                    ┌─────────────────────────────┐
   Zed / JetBrains  │            BELAY            │   Claude Code / Codex CLI /
   Neovim / Emacs ──┤  observe · judge · belay ───├── Gemini CLI / OpenCode /
   (any ACP client) │                             │   ... (any ACP agent)
                    └──────────┬──────────────────┘
                               │
                        eyes (other LLMs,
                        cross-vendor)
```

## The name

A *belayer* is the climbing partner who manages the rope while the climber climbs. A good
belayer is invisible: they never pull the climber up, never shout instructions at every move,
and act decisively in exactly one situation - when the climber is about to fall. In naval
usage, *"belay that!"* means "cancel that order," which is precisely Belay's strongest
intervention: cancel the agent's current turn and redirect it.

Both meanings describe the product: **do the work yourself, we only catch the falls.**

## Why this, why now

Three shifts happened in 2025-2026:

1. **Coding agents went autonomous.** Agents now run for minutes and edit dozens of files per
   turn. The human review moment moved from "every suggestion" to "after the fact," where a
   wrong assumption at line 5 has already cascaded through 400 lines.
2. **ACP won the interface war.** ~50 agents and every major editor speak one JSON-RPC
   protocol. For the first time, a tool can observe and steer *any* agent through a stable
   contract instead of scraping vendor CLI output.
3. **Nobody supervises the stream.** Orchestration is commoditized (Claude Code workflows,
   subagents, hooks). Post-hoc review is commoditized (CI bots, PR reviewers). But real-time,
   in-flight supervision of a generating agent exists only as safety research ("Large
   Supervisor Models"), not as a developer product. That gap is Belay.

There is one structural reason a platform vendor will not build this: **cross-vendor eyes.**
Anthropic will not ship "let Gemini watch Claude work," and Google will not ship the reverse.
A neutral third party can. Cognitive diversity between watcher and worker is the whole point:
an eye with different training data catches what the lead's own self-review cannot.

## What Belay does

- **Observes** every ACP message between editor and agent: streamed output, tool calls, file
  diffs, plans, permission requests. Pass-through overhead is negligible; observation is async.
- **Judges** with independent eyes: small fast models (via API) check diffs and output as they
  stream, each through a focused *lens* (security, architecture, data integrity, ...). At turn
  boundaries, optionally a full second agent (via ACP) reviews with complete repo context.
- **Intervenes** on an escalation ladder, strictly paced so eyes never pepper the agent:
  1. *Annotate* - render a finding inline in the editor, touch nothing.
  2. *Exit review* - hold the end of the turn, send the agent a correction prompt, release
     the turn only when clean (the editor just sees one slightly longer turn).
  3. *Belay that* - cancel mid-turn, redirect with the batched findings.
  4. *Gate* - intercept a permission request and enrich, escalate, or deny it by policy,
     using the editor's native permission UI.
- **Reports** - one quiet summary line per turn, and a JSONL session log with every finding,
  intervention, and outcome, so the value is measurable instead of claimed.

## What Belay is not

Scope discipline is the product. Belay has:

- **No orchestration.** No pipelines, no agent swarms, no task decomposition. Platforms do
  that natively and better.
- **No UI.** The editor is the UI. Findings are agent messages; gates are permission prompts.
- **No provider wrappers.** ACP only, plus thin direct-API clients for fast eyes. No stdout
  scraping, ever.
- **No deliberation.** Research shows multi-agent debate does not reliably improve code.
  Belay does not make agents argue; it makes one agent work and others watch.

## Relationship to Lion

Belay is the productized extract of [Lion](https://github.com/mpsijben/Lion), a multi-agent
research framework. Lion remains the lab: concepts are prototyped there in Python, and the
ones that prove out graduate into Belay. The battle-tested pieces that port on day one
(intervention pacer, lenses, eye prompts, capability model) are inventoried in
[docs/from-lion.md](docs/from-lion.md).

## Getting started

Requires Node.js ≥ 20. Point your editor's ACP agent command at Belay and put the real
agent after `--`:

```sh
# instead of:  claude-code-acp
belay -- claude-code-acp
```

With no config, Belay is a provably transparent proxy. To open eyes, copy
[.belay.example.toml](.belay.example.toml) to `.belay.toml` in your project, pick your
lenses and models, and export the API key(s) for the fast-eye vendors you chose
(`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`):

```toml
[[eyes]]
lens = "security"
model = "gemini-flash"      # cross-vendor: Gemini watches Claude
tier = "fast"

[[eyes]]
lens = "architecture"
model = "claude-haiku"
tier = "deep"               # a full ACP agent session with repo access
command = ["claude-code-acp"]
```

Every finding, intervention, and outcome lands in a JSONL session log under
`.belay/sessions/`. From a checkout: `npm install && npm run build`, then
`node dist/cli.js -- <agent>`. See [docs/development.md](docs/development.md) for the CLI
reference, config keys, log formats, and test suite.

## Documentation

| Doc | Contents |
|---|---|
| [docs/architecture.md](docs/architecture.md) | System architecture, components, repo layout, tech stack |
| [docs/acp-integration.md](docs/acp-integration.md) | How Belay sits inside ACP: taps, intervention mechanics, degradation |
| [docs/eyes.md](docs/eyes.md) | Eye engine: lenses, scheduling, providers, dedup, cost model |
| [docs/interventions.md](docs/interventions.md) | The intervention ladder, pacing, gates and policy |
| [docs/from-lion.md](docs/from-lion.md) | Exact inventory of what ports from Lion and what stays |
| [docs/roadmap.md](docs/roadmap.md) | Milestones M0-M4 with acceptance criteria |
| [docs/risks.md](docs/risks.md) | Honest risk register with mitigations |
| [docs/development.md](docs/development.md) | Building, testing, CLI reference, trace format |

## Status

**Milestones M0–M2 are implemented** (v0.2.0). Working today:

- **M0 — the glass pipe**: byte-transparent proxying, tap bus, `--trace`, correct child
  lifecycle, crashes surfaced as JSON-RPC errors. Proven by a conformance suite that
  replays a recorded editor↔agent session and asserts byte equivalence.
- **M1 — exit review**: deep eyes (ACP agent sessions Belay owns, read-only, with repo
  access) review each completed turn behind a hold point; a revise-recheck loop with a
  rounds cap corrects the agent before the editor sees anything; one summary line per
  turn; a JSONL session log of every finding, intervention, and outcome.
- **M2 — fast eyes and the ladder**: cross-vendor fast eyes (direct Anthropic / OpenAI /
  Google API calls) triggered on plans, completed edits, and an output budget; the Lion
  intervention pacer (first finding immediate, then cooldown + minimum progress, batching,
  dedup); rungs 1–3 with severity routing, a per-turn intervention and cost budget, and
  silent degrade of mid-turn cancel to exit review when an agent doesn't honor it.

Every milestone's acceptance criteria run in CI against scripted agents — no tokens
burned, fully deterministic. Next up is **M3: the policy gate** on
`session/request_permission` (the `[policy]` config section is parsed and validated today,
but not yet enforced). See [docs/roadmap.md](docs/roadmap.md).

## License

MIT
