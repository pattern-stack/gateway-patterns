# ADR-005 — Session token storage

**Status:** Draft
**Date:** 2026-07-26
**Owner:** dugshub
**Related:** [ADR-002](002-stable-per-entity-tokens.md)

!!! warning "Undecided"
    This ADR records an open fork rather than a decision, so the next session does not have
    to re-derive the trade-off. It blocks the session-scoped token registry, which in turn
    blocks the gateway being useful for multi-turn agent loops.

## Context

[ADR-002](002-stable-per-entity-tokens.md) established stable per-entity tokens with a
reverse map. Today that map lives for the duration of one request: it is returned in the
response and never written down.

That is sufficient for single-shot calls and insufficient for agent loops. Each turn is a
separate request, so `<PERSON_1>` in turn 1 and `<PERSON_1>` in turn 4 may be different
people. The model loses coherence across the conversation, and rehydration of a later
response cannot resolve tokens minted earlier.

Fixing it means the map must survive a request. And that is the whole difficulty: **the map
is the PII.** A system whose purpose is not leaking personal data would begin storing it.

The choice determines whether the service is stateful at all. With per-org policy explicitly
out of scope, and policy itself being a single file, this registry is the only component
that would require a database.

## Options Considered

### Option A — Stored map, encrypted at rest

Keep `<PERSON_1>` readable, persist `session_id → {token → value}` with a TTL.

Preserves the model comprehension that motivated pseudonymisation in the first place.
Costs: a PII store with encryption at rest, a deletion path, an expiry job, and whatever
compliance obligations follow from holding customer data — for a system that currently holds
none.

### Option B — Encrypted tokens, no storage

Encrypt the value into the token itself; decrypt on the way back. Presidio's `encrypt` and
`decrypt` operators already do this.

The service stays stateless: no database, no TTL, no encryption-at-rest design, nothing to
leak. It scales by adding replicas.

Costs: tokens become opaque ciphertext. Models reason measurably worse over
`<a8f3d9e2b1c4…>` than over `<PERSON_1>`, which erodes the benefit ADR-002 was chasing.

### Option C — Hybrid

Readable indexed tokens, with the map encrypted at rest under a per-session key that is
itself discarded on expiry. Retains comprehension and bounds exposure, at the cost of the
most moving parts of the three.

## Recommendation, pending decision

**Option A.** Model comprehension is the entire justification for ADR-002; trading it away to
avoid a small encrypted table with a short TTL inverts the original reasoning. But this is a
compliance surface as much as an engineering one, and the decision belongs to whoever owns
that.

## Consequences to weigh

Whichever is chosen decides whether `packages/service` acquires a database dependency, and
therefore whether the deployment picture in [ADR-004](004-one-deployment-unit.md) still
holds for the wrapper as well as the gateway.

The agent-framework integration also needs the map available at the tool-dispatch boundary,
which sits inside the calling framework. Option B makes that trivial — the token carries its
own value. Option A means the framework must call back to resolve.
