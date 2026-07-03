# What Ports From Lion

Lion is the lab; Belay is the product. This is the honest inventory of what graduates, what
gets rewritten, and what stays behind. The point is to be precise: Belay is not "Lion v2," it
is a small extraction of Lion's few genuinely novel, genuinely working parts onto a
fundament (ACP) that Lion never had.

## Ports directly (logic is sound, only the surface changes)

| Lion source | Belay home | Notes |
|---|---|---|
| `functions/pair.py` `_InterventionPacer` | `intervene/pacer.ts` | Cooldown + min-progress + dedup batcher. Already unit-tested in Lion; the tests port too. This is the crown jewel. |
| `lenses/__init__.py` (9 lenses) | `lenses/*.toml` | The prompt text is tuned against the nitpick failure mode. Becomes data files. |
| `functions/pair.py` eye prompt builders | `eyes/lens.ts` prompt assembly | `_build_eye_prompt`, non-actionable filter, NONE-detection. |
| `interceptors/base.py` capability model | `session/acp-events.ts` negotiation | The idea of probing per-transport capability maps cleanly onto ACP `initialize`. |
| `functions/pair.py` finding dedup / merge | `eyes/dedup.ts` | `_merge_findings` and the finding key. |
| Lion's stderr-pump lesson | `proxy/child.ts` | Not code but a scar: always drain child pipes on separate threads. Belay bakes this in from line one. |

## Rewritten (the idea survives, the implementation does not)

| Lion concept | Why it changes |
|---|---|
| Stream interceptors (`interceptors/claude_live.py`, `codex_app_server.py`, `gemini_acp.py`) | These were three bespoke per-vendor transports scraping/parsing CLI output. ACP replaces all three with one contract. The *intent* (start/stream/cancel/steer) becomes standard ACP methods. This is the single biggest simplification: three fragile files become zero. |
| Preflight (review thinking tokens) | Belay reviews the agent's structured `plan` instead of scraped thinking text. Same idea, better signal. |
| Eye scheduling (every-N-lines) | Becomes event-based (edit completes, plan emitted). Better because ACP provides semantic events Lion never had. |
| `functions/gate.py` | The idea (human-in-the-loop approval) becomes the Policy Gate riding on `session/request_permission`, using the editor's native UI instead of Lion's `/dev/tty` prompt. |

## Stays in Lion (out of Belay's scope, deliberately)

| Lion part | Why it stays behind |
|---|---|
| Parser, pipeline engine, `->`/`<->`/`^` operators | Orchestration. Commoditized by Claude Code workflows. Not Belay's job. |
| `pride()`, `fuse()`, deliberation | Multi-agent debate does not reliably improve code (the research is clear). Belay watches one agent; it does not convene a committee. |
| `task()`, subtask decomposition, worktrees | Orchestration again. |
| Providers (`claude.py`, `gemini.py`, `codex.py` request/response) | Replaced by ACP for the lead and thin direct-API clients for eyes. No subprocess CLI wrapping. |
| REST API, TUI, REPL, session history | Belay has no UI; the editor is the UI. Lion keeps these as a playground. |
| `audit()`, `cost()`, `migrate()`, `onboard()`, etc. | Standalone pipeline functions. Not supervision. |
| Belief states, context packages, archaeology | Interesting research; belongs in the lab. A publishable idea, not a proxy feature. |

## The size of the extraction

Lion is ~43k lines. What ports to Belay is on the order of a few hundred lines of genuine
logic (the pacer, the lens prompts, the dedup, the eye-prompt assembly), plus the hard-won
operational lessons. Everything else in Belay is new code written against ACP.

That ratio is the whole thesis of this split: Lion's *value* was never the 43k lines of
framework. It was a handful of ideas about how to supervise a generating agent without
nagging it - and those ideas deserve a fundament that does not scrape stdout and does not
compete with the platform's native orchestration.

## Workflow between the two repos

- Prototype risky ideas in Lion (Python, fast to hack, no distribution concerns).
- When an idea proves out and is supervision-shaped, port it to Belay with tests.
- Lion never depends on Belay; Belay never depends on Lion. The only link is this document
  and the shared authorship of the ideas.
