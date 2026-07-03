# The Intervention Ladder

Findings are cheap; interventions are expensive - in latency, in tokens, and in the human's
trust that Belay is not a nag. This document specifies how Belay decides *whether, when, and
how hard* to act. The ladder mechanics in ACP terms live in
[acp-integration.md](acp-integration.md); this is the decision logic.

## 1. The four rungs

From least to most intrusive:

| Rung | Name | Visible to human? | Interrupts agent? | Cost |
|---|---|---|---|---|
| 1 | Annotate | Yes (a note) | No | ~free |
| 2 | Exit review | No (one longer turn) | No (post-turn) | deep-eye + a revision prompt |
| 3 | Belay that | No (one longer turn) | Yes (mid-turn cancel) | cancel + resume, wasted partial work |
| 4 | Gate | Yes (permission prompt) | At the permission point | ~free |

The default posture is conservative: **prefer the lowest rung that addresses the finding.**
A finding is not a command to interrupt; most findings resolve at exit review (Rung 2) with
the human none the wiser.

## 2. Severity → rung mapping

Each lens finding carries a severity the eye assigns. Mapping (configurable):

- **info / suggestion** → Rung 1 (annotate) only. Never interrupts.
- **warning** → batched for Rung 2 (exit review). The agent gets one consolidated correction
  at the turn boundary.
- **critical** (exploitable security, data loss, correctness break) → eligible for Rung 3
  (cancel mid-turn), *subject to the pacer*. Even critical findings batch if one was just
  delivered; what critical buys is priority in the queue and eligibility for mid-turn cancel,
  not a bypass of pacing.
- **any severity on a permission-requiring op** → routed additionally through Rung 4 (gate).

## 3. The pacer (the anti-nag)

Ported from Lion, where it is already implemented and unit-tested. Rules:

1. **First intervention of a turn is immediate.** The whole value proposition is catching
   problems early; the first real finding acts at once.
2. **After an intervention, a cooldown.** No further intervention until both:
   - a wall-clock cooldown has elapsed, AND
   - the agent has produced a minimum amount of new work (so it has had a chance to absorb
     the last correction). Time alone is insufficient - a stalled agent that produced nothing
     should not be corrected again.
3. **Batch during cooldown.** Findings that arrive during a cooldown accumulate and are
   delivered as one batch when the cooldown lifts, not as a queue of separate interrupts.
4. **Nothing is dropped.** Findings still batched when the turn ends are applied at the turn
   boundary via Rung 2, not discarded.

This is the single most important behavioral property of Belay. A supervisor that interrupts
on every finding is worse than no supervisor - it destroys flow and trust. The pacer is what
makes real-time supervision *tolerable*, and it is exactly the piece Lion got right after
iterating on it.

## 4. Budgets and caps

Three independent limits guarantee supervision can never run away:

- **Per-turn intervention budget**: max N interventions per turn (default small). Exhausted →
  remaining findings drop to annotation (Rung 1) only.
- **Exit-review rounds cap**: max N revise-recheck loops at the turn boundary. Reached → release
  the turn with any remaining findings annotated, so the human sees them.
- **Eye budget**: token/cost ceiling (see [eyes.md](eyes.md)). Exhausted → eyes stand down.

Every cap fails *open* toward letting the turn complete. Belay adds latency under load; it
never wedges.

## 5. Gates and policy

The Policy Gate is Rung 4, operating on `session/request_permission`. It is not eye-driven;
it is rule-driven, so it works even with no eyes configured. Example policy:

```toml
# .belay.toml
[policy]
# Force human approval for these even if the editor would auto-approve:
escalate = [
  "shell:rm *",
  "shell:git push*",
  "edit:**/migrations/**",
  "edit:**/.github/workflows/**",
]

# Auto-deny outright, with a reason the agent receives:
deny = [
  "edit:**/*.env",
  "shell:curl * | sh",
]

# When an eye has an open critical finding, escalate ALL permissions this turn:
escalate_on_open_critical = true
```

Enrichment is automatic: whenever the gate escalates a permission to the human, it attaches
the eyes' current findings to the prompt the editor renders, so the human decides with full
context rather than a bare "allow rm?".

## 6. Worked example

Lead is Claude Code building an auth endpoint. Eyes: `security` (Gemini Flash), `data-integrity`
(GPT-mini).

1. Agent emits a `plan`. Both eyes review intent. `security` returns NONE; `data-integrity`
   flags "plan stores session tokens without expiry." Severity: warning → **batched** for exit
   review. (Rung 2, not an interrupt - it is only a plan.)
2. Agent writes `auth.py`. Edit tool-call completes. `security` (Gemini) reviews the diff and
   returns critical: "password compared with `==`, timing-attack + it's plaintext." First
   finding of the turn → **immediate**. Severity critical + agent honors cancel → **Rung 3**:
   Belay cancels, prompts "fix: hash with bcrypt, use constant-time compare," agent resumes.
3. Agent continues, writes `session.py`. `data-integrity` re-flags the token-expiry issue.
   Pacer: an intervention just happened; cooldown active → **batched**.
4. Agent requests permission to run the migration. Policy matches `edit:**/migrations/**` →
   **Rung 4 escalate**, and the pending token-expiry finding is **enriched** onto the prompt.
   Human sees: "Agent wants to run migration. Belay note: session tokens have no expiry — intended?"
5. Turn ends. The still-batched token-expiry finding is applied via **Rung 2**: Belay holds
   the turn, prompts the agent to add expiry, agent revises, eyes re-check clean, turn releases.
6. Reporter: `Belay: 3 findings — 1 fixed mid-turn, 1 fixed at exit, 1 surfaced at a gate.`

The human experienced: one permission prompt with useful context, and one turn that took a
bit longer. No nagging, no noise, and a plaintext-password bug that never reached disk.
