# ADR-004 — One deployment unit, external-capable database

**Status:** Accepted
**Date:** 2026-07-26
**Owner:** dugshub
**Related:** [ADR-001](001-redaction-proxies-the-gateway.md)

## Context

The stack is five processes: a gateway, two Presidio services, a policy service, and
Postgres. They have genuinely different resource profiles — the Presidio analyzer holds
~700 MB of model per worker and is CPU-bound, while the gateway is a Go binary that spends
its life waiting on network I/O at around 50 MB resident.

That difference argues for splitting them across hosts. An initial deployment did exactly
that, and it was wrong: the services form one system with one purpose, and splitting them
meant a restart of one taking out the other's database.

Separately, the packaged artifact needs to work for organisations that already run a managed
database. Shipping a mandatory Postgres container would make it unusable for them.

## Decision

We will ship **one deployment unit** containing all five services, with Postgres behind an
opt-out Compose profile.

## Options Considered

### Option A — One host per service

Correct if the services scaled independently. They do not, at any volume this system will
see; the analyzer absorbs roughly 30× current peak on one box. Rejected as solving a problem
that does not exist yet.

### Option B — One unit, bundled database only

Simple, and unusable for anyone with an existing managed database.

### Option C — One unit, database behind a profile (chosen)

`COMPOSE_PROFILES=local-db` runs the bundled Postgres. Drop that line, point `PG_*` at
Aurora or RDS, and the same file runs with no database container — verified by
`docker compose config --services` returning only the application services.

## Consequences

Postgres must be UTF-8; Bifrost requires it. There is deliberately **no `depends_on`** for
the database: Compose auto-starts a profiled service that something depends on, which would
defeat the opt-out entirely. The restart policy covers cold-boot ordering instead.

Host networking is used throughout, so each service owns a distinct port. That is a
concession to running inside an unprivileged container runtime, where Docker's port
publishing fails on a read-only `net.ipv4.ip_unprivileged_port_start`. It is a one-line
change anywhere that constraint does not apply.

Because the gateway becomes stateless once the database is external, running more than one
behind a load balancer is a configuration change rather than an architectural one.

The analyzer sets the scaling shape: worker count is bounded by RAM, and a ~30 s cold start
while the model loads means this tier wants a warm baseline and must never scale to zero.
Any autoscaling design has to respect that, which rules out serverless for the detection tier.
