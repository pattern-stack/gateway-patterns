# Replacing the Bedrock PII scrubber

**Date:** 2026-07-27
**Status:** Analysis — no decision taken, no code written

Work's backend scrubs PII with an AWS Bedrock guardrail (`ma6bqjkw8l8u` v1) applied by a
decorator *above* the Bifrost client. This records whether `@gateway-patterns/core` can take
that job, and what has to be true first.

Everything about the backend here is second-hand — taken from an agent's report on that repo,
not verified directly. The four items marked **verified** were checked against this repo.

## The shape of it

Three problems have been getting discussed as one:

1. **An acute incident** — 2,511 fail-opens in 24h, each sending real customer data to
   OpenAI and Gemini unmasked.
2. **A cost and capability story** — paying for EMAIL+PASSWORD masking; want the full
   recognizer set for less.
3. **A coverage hole** — embeddings, batch, transcription and the Voyage reranker are not
   wrapped at all.

The migration addresses **only #2**. It is being discussed as though it fixes #1, and it does
not touch #3.

## Decisions that block design

Zero engineering. Answer before anyone writes code.

**D1 — What replaces the HATE block?** Presidio does PII, not moderation. After a swap that
control is gone. Accept the regression, keep a content-only Bedrock guardrail, or find
another filter. Not an engineering call: if a compliance narrative or customer commitment
references content filtering, removing it silently is the problem.

**D2 — Fail open or closed?** Today it fails open on infra error by necessity — you cannot
block LLM traffic on an AWS quota. Local Presidio makes fail-closed viable for the first
time, at the cost of a Presidio outage stopping LLM traffic.

**D3 — How much should actually be redacted?** Going from 2 entities to 19 is a large change
to what the model sees, and more redaction is not automatically better. Two findings from
this repo constrain it:

- Models presented with placeholders and no explanation **refuse the task** — observed on
  `claude-haiku-4-5`: *"I don't see the actual name or phone number in your message."*
  The `announce` option exists for this.
- **Surrogate mode is silently wrong.** Models abbreviate "Alan Turner" to "Alan";
  exact-match rehydration then misses and the caller sees a fabricated name presented as
  real. Opaque tokens survive because there is nothing to shorten.

Pick the entity set deliberately. Do not inherit Presidio's defaults.

## Facts worth establishing first

| # | Fact | Why it matters |
| --- | --- | --- |
| **F1** | Is the throttle charged against the **content filter policy** quota? | Potentially migration-cancelling |
| F2 | Throttle denominator — 33% or 24.8%? | It is the headline number in the pitch |
| F3 | Reconcile ~4,138 throttles/day against 2,511 fail-opens/day | "Control is nominal" vs "degrades under burst" |
| F4 | Why 25.5 text units (~25 KB) per call? | Drives both cost model and Presidio latency estimate |
| F5 | Actual monthly spend, from the bill | "The bill goes away" is load-bearing and has no dollar figure |

### F1 in detail

The throttle message names the content filter policy, not the sensitive-information policy
doing the masking:

```
ThrottlingException: Too many requests sent to ApplyGuardrail:
On-demand ApplyGuardrail content filter policy (Standard tier) text
```

If that quota is what is exhausted, the acute incident is caused by the HATE filter — the
control already slated for removal on unrelated grounds — and has a same-day config fix with
no migration at all. The filter would then be costing twice: throttling the PII masking *and*
hard-failing jobs on MEDIUM false positives.

Inferred from the error string and AWS's per-policy-type quota convention. It may simply move
the throttle onto the sensitive-information quota. An hour to test; test it before anything
else.

## Parity against core — verified

| Property the replacement must hold | Status |
| --- | --- |
| Thread-global placeholder numbering | **Holds.** `new Redactor(policy, { seed })`; 11 cases in `packages/core/test/seeding.test.ts` |
| Never guess an unalignable occurrence | **Holds by construction.** `rehydrate` only substitutes tokens present in the mapping; no fuzzy alignment exists to guess wrong |
| Deanonymization walks string leaves **and record keys** | **Gap.** `rehydrateJson` (`packages/core/src/rehydrate.ts:44`) does `out[key] = next` — keys are copied verbatim, never rehydrated |

`reconcilePlaceholders` (~80 lines) exists only because Bedrock restarts `{EMAIL}` numbering
every call. Core never restarts numbering, so that code has nothing to do — the migration
deletes a workaround rather than porting it.

## Remaining gaps

| Gap | Size | Confidence |
| --- | --- | --- |
| `rehydrateJson` does not restore record keys | Small — one function, one test | Verified |
| No `PASSWORD` recognizer in Presidio's default set | Small — custom recognizer | Verified: 19 entities, no PASSWORD |
| `packages/service` has zero tests | Medium | Verified |
| Throughput unproven at ~12.5k invocations/day | Medium | Untested |

Detection breadth is otherwise well ahead: 19 entities against Bedrock's two, plus entity
resolution, which Bedrock does not attempt. But it trades two near-deterministic recognizers
for nineteen probabilistic ones — a bare `416-555-0142` scores **0.4** for `PHONE_NUMBER`,
so under a default 0.5 threshold it passes through silently. Threshold tuning is real work
before cutover, and it is where leaks hide.

## The keystone: shadow mode

Do not tune thresholds against sample transcripts. Implement `PresidioPiiScrubber` against
the existing `IPiiScrubber`, then wrap both in a comparing decorator — Bedrock stays
authoritative, Presidio runs alongside off the critical path, log the diffs. Because Presidio
is local it can be fire-and-forget, so it adds no latency and carries no production risk.

One activity retires four unknowns: detection parity on real traffic, threshold tuning driven
by actual diffs, throughput validation at real volume, and a contract test corpus built from
real disagreements.

This is the pattern ADR-003 records for the Python→TypeScript port — both implementations run
side by side against the same inputs — and it caught two divergences that would otherwise
have shipped.

## Placement: why not a Bifrost plugin

Neither integration path in the README suits the backend. The proxy (ADR-001) puts masking
behind Bifrost, reintroducing exactly what ADR-001 chose the topology to avoid — Bifrost logs
request content to Postgres by default, so the gateway's database becomes a PII sink — and it
silently loses the Gemini cached-content and Voyage paths, which do not traverse Bifrost at
all. The AI SDK middleware is the right *placement* but the wrong framework.

The right vehicle is the third: import `@gateway-patterns/core` and implement `IPiiScrubber`
against it. No web imports, no database imports, no HTTP hop. **ADR-003, not ADR-001, is the
load-bearing decision for this use case.**

## The fork worth deciding

The Bedrock swap is a **cost** story. The embeddings gap is the **risk** story — highest
volume, shipping raw artifact text today, before the swap and after it. Asked "where is
customer data leaving unmasked at volume," the answer is embeddings, not the thing this
migration fixes.

Worth noting the opposite stance here: this repo returns 501 on `/v1/embeddings` rather than
forwarding, on the reasoning that a redaction gateway with a bypass is worse than none.

## Suggested order

1. Test **F1**. If the content filter is what throttles, the incident has a config fix and the
   migration becomes a considered choice rather than a rescue.
2. Answer **D1–D3**. Free, and everything downstream depends on them.
3. Ship **shadow mode**. Low risk, high information.
4. Then decide whether to finish this or go close the embeddings hole — with real parity data
   rather than estimates.
