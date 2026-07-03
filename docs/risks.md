# Risk Register

Honest failure modes, ranked by how likely they are to kill the project, each with the
mitigation baked into the architecture. This document exists because the previous project
(Lion) accumulated exactly the kind of unexamined assumptions that this register is meant to
surface early.

## R1 — In-flight supervision may not beat exit-review-only

**The existential risk.** The whole premise of Rungs 2-3 is that catching a problem *during*
generation is worth more than catching it *after*. It might not be: exit review with full
context could capture nearly all the value with none of the mid-turn intrusiveness.

- **Likelihood:** medium. **Impact:** reshapes the product.
- **Mitigation:** the roadmap is sequenced to test this cheaply. M1 ships exit-review-only;
  M2 adds in-flight; M4 publishes the comparison. If the data favors exit-review-only, Belay
  becomes an exit-review product and Rung 3 is cut - and the architecture survives that
  without a rewrite (M0 transparency + M1 exit review are the foundation; mid-turn is additive).
  This risk is *designed to be answered*, not assumed away.

## R2 — Latency: eyes are slower than the agent

An eye that takes 3s to review a diff the agent produced in 1s means either the agent runs
ahead unsupervised or the turn stalls waiting.

- **Likelihood:** high (it will happen). **Impact:** medium.
- **Mitigation:** fast eyes on sub-second models; the agent is *never* blocked waiting for a
  fast eye (in-flight review is best-effort and catches up at the exit hold point); exit review
  is where completeness is guaranteed, and there latency is affordable because the turn is
  ending anyway. The pacer's min-progress rule also naturally tolerates eyes lagging the stream.

## R3 — ACP capability variance between agents

Not every agent honors mid-turn cancel, reports diffs, or emits plans. A capability Belay
assumes might be absent on a popular agent.

- **Likelihood:** high. **Impact:** low, by design.
- **Mitigation:** the whole ladder degrades gracefully (see
  [acp-integration.md](acp-integration.md) §4). The floor - annotate + exit review - needs
  only baseline ACP. Conformance fixtures (M4) pin actual behavior per agent so degradation is
  known, not discovered in production.

## R4 — Agents that autonomously approve everything

Fully autonomous agents may never emit `session/request_permission`, removing the Gate surface
(Rung 4) entirely.

- **Likelihood:** medium. **Impact:** low.
- **Mitigation:** Gates are one rung, not the product. With no permission requests, Belay
  observes the resulting tool calls and uses Rungs 1-3. The Gate is a bonus where the surface
  exists, never a dependency.

## R5 — File-change signal is incomplete

Belay learns what changed from `tool_call` content. An agent that edits files by shelling out
(`sed`, a script) instead of via a structured edit tool may hide changes from the eyes.

- **Likelihood:** medium. **Impact:** medium.
- **Mitigation:** a filesystem watcher on the workspace as a fallback signal, cross-referenced
  with tool-call content. Deep eyes at exit review read the actual repo state, which catches
  anything the in-flight tool-call tap missed.

## R6 — Cost surprises users

Eyes cost tokens. A user who adds five lenses on a large task could get an unexpected bill.

- **Likelihood:** medium. **Impact:** medium (trust, not technical).
- **Mitigation:** per-turn eye budget hard cap; every eye call's cost in the session log;
  fast/cheap models as the default tier; the summary line surfaces spend. Cost is visible and
  bounded, never a silent meter.

## R7 — The platform ships this natively

Anthropic or an editor could add first-party in-flight review.

- **Likelihood:** low for the *cross-vendor* case, medium for single-vendor.
- **Mitigation:** the moat is precisely the part a vendor structurally won't build -
  cross-vendor eyes (a competitor's model watching theirs). Single-vendor self-review is
  plausible for them to ship; Belay's differentiation is deliberately the thing they can't.
  If a vendor ships single-vendor review, Belay leans harder into heterogeneous eyes and
  editor-agnostic reach.

## R8 — Proxy bug wedges a real work session

Belay sits on the critical path of someone's actual coding. A bug that drops or corrupts a
message breaks their agent.

- **Likelihood:** low if disciplined. **Impact:** high (this is someone's tool).
- **Mitigation:** M0 exists solely to prove transparency, tested against recorded sessions.
  Every hold point has a timeout with pass-through fallback. Every cap fails open toward
  turn completion. The design rule "never wedge a turn" is enforced by construction, not hope.
  A kill switch (`BELAY_BYPASS=1`) turns Belay into a pure pipe instantly.

## R9 — Distribution / adoption

A supervision proxy is worthless without users, and users must reconfigure their editor to
point at Belay.

- **Likelihood:** the realistic hard part. **Impact:** high.
- **Mitigation:** one-line setup (`npx belay -- <their existing agent command>`); ACP registry
  presence; the published outcome dataset (M4) as the credibility hook. This is a
  go-to-market risk more than a technical one, and it is named here so it is not ignored.
