# ADR-002 — Stable per-entity tokens rather than flat placeholders

**Status:** Accepted
**Date:** 2026-07-26
**Owner:** dugshub
**Related:** [ADR-005](005-session-token-storage.md), [Redaction pipeline](../guides/redaction-pipeline.md)

## Context

The obvious redaction is to replace each detected entity with a label for its type — every
person becomes `<PERSON>`, every phone number `<PHONE>`. This is what off-the-shelf PII
masking does, including LiteLLM's Presidio guardrail.

It destroys the text. Consider:

> Hi, I'm `<PERSON>` — reach me at `<PHONE>`. My colleague is `<PERSON>` and her number is `<PHONE>`.

Two different people are now indistinguishable, and the binding between each person and
their number is gone. A model asked to extract contacts from that cannot succeed, and a
response referring to `<PERSON>` cannot be resolved back to anyone.

The problem compounds in the target workload — extracting CRM records from email
transcripts, where the same person appears as "Holly MacNeish", "H. McNeish", "Holly
Macneish", and a bare "Holly". Naive tokenisation produces four contacts from one.

## Decision

We will assign a **stable token per resolved entity** — `<PERSON_1>`, `<PERSON_2>` — and keep
a reverse map so real values are restored before the caller sees the response. Redaction is
not destructive.

Entity resolution folds variant spellings onto one token, biased deliberately toward
under-merging.

## Options Considered

### Option A — Flat type placeholders

Simplest, and the commodity behaviour. Rejected: it makes relational extraction impossible
and rehydration meaningless.

### Option B — Encrypt the value into the token

Self-describing and stateless — no map to store. Rejected as the default because opaque
ciphertext is markedly harder for a model to reason over than `<PERSON_1>`, which undercuts
the entire reason for pseudonymising. Retained as an available operator, and revisited in
[ADR-005](005-session-token-storage.md).

### Option C — Consistent surrogate names ("Alan Turner")

Models handle natural names better than bracket tokens for relational work. Shipped as an
opt-in operator rather than the default, because a surrogate can be mistaken for a real
value by anything downstream that isn't expecting it.

## Consequences

The model gets coherent text, and the caller gets real data back. The gateway's logs still
only ever contain tokens.

Resolution must be conservative, because fusing two real people into one record is far
harder to detect after the fact than missing a merge. Three guards exist for this: Slavic
gendered surnames never merge, ambiguous diminutives are flagged, and a bare given name
attaches only when exactly one full name claims it. Every merge reports the rule that caused
it, so a wrong merge is diagnosable rather than mysterious.

Token consistency currently spans a single request. Multi-turn agent loops need it to span a
session — see [ADR-005](005-session-token-storage.md).

Tool-call arguments are rehydrated automatically because rehydration walks the decoded JSON
rather than the raw text. But a model that emits `lookup({"email": "<EMAIL_1>"})` needs that
resolved **before dispatch**, and dispatch happens inside the calling framework. A proxy
structurally cannot cover that boundary.
