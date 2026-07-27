# ADR-001 — Redaction proxies the gateway rather than plugging into it

**Status:** Accepted
**Date:** 2026-07-26
**Owner:** dugshub
**Related:** [ADR-003](003-framework-agnostic-core.md)

## Context

Bifrost supports custom Go plugins with hooks that can mutate requests and responses, so
redaction *could* run inside the gateway. That is also how Bifrost's own Enterprise
guardrails work, which makes it the obvious-looking choice.

Two facts complicate it.

Bifrost logs request content to its database — `enable_logging: true` and
`disable_content_logging: false` by default. Its logging plugin and any redaction plugin are
both entries in the same plugin chain, so whether the log sees raw or redacted text depends
on registration order. That is a load-bearing correctness property resting on something as
fragile as sequence.

Loading Go plugins also requires building Bifrost from source with `DYNAMIC=1`, because the
shipped binary is statically linked and static binaries cannot load `.so` files. The plugin
ABI is then pinned to an exact Go version *and* an exact libc — a plugin built against musl
will not load into a glibc binary, and an upstream Go bump breaks it until rebuilt.

## Decision

We will run redaction as a **service in front of the gateway**. Callers reach the wrapper;
the wrapper redacts, forwards to Bifrost, and rehydrates the response.

## Options Considered

### Option A — Go plugin inside Bifrost

One fewer network hop, and Bifrost's virtual keys are available as a caller identity. But it
requires abandoning the upstream image for a from-source build with a brittle ABI, and the
"are logs clean?" question becomes a matter of plugin ordering rather than topology.

### Option B — Proxy in front (chosen)

The gateway never receives raw PII, so its logs are clean **by construction** rather than by
configuration. Needs no Bifrost changes at all: the stock image keeps working. Costs one
loopback hop, which is immaterial beside the ~5 ms the detection call already takes.

### Option C — Each application calls the redaction API itself

Maximum control, and exactly the per-application burden the project exists to remove. A
single team forgetting the call is a silent leak.

## Consequences

Verified after cutover: querying Bifrost's `logs` table for real names and phone numbers
returns **zero rows**, while the same requests round-trip real values to the caller.

The wrapper becomes the front door, so it — not Bifrost — is the thing that must be
authenticated and kept available. Neither service currently has authentication; that is
tracked as open work.

Because redaction and rehydration are two independent HTTP calls, the topology stays a
deploy-time choice. Moving to a plugin later means writing a thin adapter over the same two
calls, not rewriting redaction. If the log-ordering question is ever answered definitively,
revisiting this is cheap.

`/v1/responses` and `/v1/embeddings` are refused with 501 rather than forwarded. A redaction
gateway with a bypass is worse than none, because callers trust it.

## Addendum — 2026-07-27

The Consequences above say neither service has authentication. Half of that is no longer
true, and the asymmetry matters, so it is recorded here rather than by editing the body.

The **gateway** is now authenticated on both paths: the wrapper sends HTTP Basic admin
credentials on its upstream hop, and sends a virtual key on `/v1` where Bifrost enforces
auth on inference. Because the wrapper holds the only virtual key, bypassing redaction by
calling the gateway directly stops being possible rather than merely discouraged — which is
what makes the topology in this ADR load-bearing rather than advisory.

The **wrapper** still has none. It is the front door this ADR created, so it is also the
thing that now carries the whole exposure: `PUT /api/policy` can switch redaction off, and
`/v1` will forward for anyone who can reach the port. That remains open work.
