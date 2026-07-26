# ADR-003 — A framework-agnostic core

**Status:** Accepted
**Date:** 2026-07-26
**Owner:** dugshub
**Related:** [ADR-001](001-redaction-proxies-the-gateway.md)

## Context

The redaction logic — entity resolution, propagation, splicing, rehydration — is the
differentiated part of this project. The HTTP surface around it is commodity.

The first implementation was Python, chosen because Presidio is Python. That turned out to
be a non-reason: Presidio runs as a separate HTTP service, so its language is invisible to
anything calling it. The only genuinely Python-specific dependency was `jellyfish`, for
metaphone and Jaro-Winkler.

Meanwhile the intended consumer is a TypeScript agent framework, which would have had to
make an HTTP round trip for every redaction — including inside its own process.

## Decision

We will keep the redaction core in a package (`@gateway-patterns/core`) that imports **no web
framework and no database**, and write it in TypeScript so the agent framework can import it
directly.

Transport lives in a separate package. Anything reaching for `fetch`, a route, or a
connection belongs there.

## Options Considered

### Option A — Keep Python, call it over HTTP from everywhere

Works, and it already existed. Rejected: the team writes TypeScript, and the framework
integration would be permanently stuck behind a network hop it does not need.

### Option B — TypeScript core, two entry points (chosen)

One package, two deployment modes: imported in-process by the agent framework, or served
over HTTP for everything else. Same code either way.

### Option C — Port everything but leave the core coupled to the server

Faster, and it forfeits the reason for porting.

## Consequences

The port was validated two ways rather than assumed: the 21-case resolution corpus moved
across intact (now 34 cases), and both implementations were run **side by side against the
same Presidio and the same policy file**, producing byte-identical output on a four-message
transcript.

Two deliberate divergences emerged. `double-metaphone` replaces jellyfish's metaphone — it
discriminates every corpus pair correctly, and still folds Petrov/Petrova, so the explicit
gendered-surname guard remains load-bearing. And apostrophes are now stripped rather than
split on, so `O'Brien` is one token instead of two; this was applied to the Python reference
too, before it was retired, so the two stayed diffable through the transition.

Jaro-Winkler is implemented inline rather than taken from a package — forty lines, fully
specified, and it avoids a dependency whose tie-breaking would need verifying against the
corpus anyway.

The import boundary is a rule, not an aspiration. If the core ever imports a router, the
in-process mode dies quietly and nobody notices until the framework integration is attempted.
