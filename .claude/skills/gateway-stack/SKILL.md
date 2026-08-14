---
# === Platform fields ===
name: gateway-stack
description: Operate and extend the gateway-patterns PII redaction stack — Bifrost gateway, Presidio detection, and the policy service that binds them. Covers architecture, the redaction pipeline, deploy and ops commands, and the non-obvious failures that cost real debugging time. Use when working on any container in the stack, changing redaction policy, adding a provider, diagnosing a leak or a latency change, or extending the core.
when_to_use: >
  "the gateway", "the stack", "pii-wrapper", "bifrost", "presidio", "redaction policy",
  "the guard", "why wasn't this redacted", "add a provider", "the console",
  "deploy the wrapper", "CT 504", "ai-gateway", "session registry", "rehydrate".
allowed-tools: Read, Glob, Grep, Bash
user-invocable: true

# === Project SDLC overlay ===
status: active
topology: none
consumes: [config]
produces: []

primitives:
  required:
    - language          # typescript
  optional:
    - quality_profile
---

# gateway-stack

A PII-redacting AI gateway. Apps point an OpenAI client at the **wrapper**; personal
data is tokenised before the request leaves, and restored before the caller sees the
reply. The model and the gateway's own logs only ever see tokens.

```
app ──▶ wrapper :8090 ──▶ bifrost :8080 ──▶ provider
        redact               routing            │
        ◀── rehydrate ──────────────────────────┘
```

## Where it runs

One LXC, five Docker containers, host networking throughout.

| Service | Port | Stateful | Notes |
|---|---|---|---|
| postgres | 5432 | yes | behind the `local-db` compose profile |
| anonymizer | 5001 | no | Presidio; only used by `/api/deanonymize` |
| analyzer | 5002 | no | Presidio; ~700 MB of spaCy model **per worker** |
| bifrost | 8080 | via postgres | gateway API + UI |
| wrapper | 8090 | policy file | redaction API, `/v1` front door, policy UI, console |
| prometheus | 9090 | tsdb volume | behind the `metrics` profile; scrapes bifrost |
| grafana | 3000 | volume + files | behind the `metrics` profile; dashboards provisioned read-only |

Deployment lives at `/opt/ai-gateway/` on the host; the repo is the source of truth.

```bash
sudo pct exec <ctid> -- bash -c 'cd /opt/ai-gateway && docker compose up -d --build wrapper'
sudo pct exec <ctid> -- docker logs pii-wrapper --tail 40
curl -s http://<host>:8090/api/console/status | jq .      # all five, one call
curl -s http://<host>:8090/api/console/metrics | jq .      # what the guard costs
```

## Metrics

Two different things are called metrics here. The wrapper's
`/api/console/metrics` is a JSON snapshot of what redaction costs. Bifrost's
`:8080/metrics` is Prometheus text covering the half the wrapper cannot see —
tokens, cost, upstream latency, retries, per-key health — because the wrapper
sits in front of routing, not inside it.

Prometheus runs in the same LXC behind the `metrics` compose profile, scraping
`localhost:8080` every 15s. Add `metrics` to `COMPOSE_PROFILES` in `.env` to
enable it; `just deploy` then keeps it running and `just prom-reload` re-reads
the config without a restart.

**`/metrics` is authenticated.** Bifrost applies admin auth to it like any other
API route, and an unauthenticated scrape returns a 401 with a *JSON* body — so
the target fails on content type and Prometheus reports a parse error, never the
word "auth". Prometheus does no environment expansion in its config, so the
credentials live in `prometheus/secrets/gateway_{user,password}`, written from
`.env` on every deploy and owned by uid 65534 (the image's user). If the bifrost
target is down, diff those two files against `.env` first.

The TSDB is a **named volume**, not a bind mount — the image ships `/prometheus`
owned by its unprivileged user, and a fresh bind mount lands root-owned and
fails to open. The lifecycle API stays off: it is unauthenticated, and `/-/quit`
sits behind the same flag as `/-/reload`.

**Prometheus 3 rewrites histogram bucket labels.** Bifrost exports `le="0"`; the
TSDB stores `le="0.0"`, so a selector written from reading the exposition text
matches nothing — and returns an empty result, not an error. Query
`count by (le) (<metric>_bucket)` to see the stored form, and prefer a regex
(`le=~"0(\\.0)?"`) over either literal.

**Grafana** serves the *Bifrost Gateway* dashboard on `:3000`, provisioned from
`grafana/` — datasource, dashboard provider, and the dashboard JSON itself. Both
mounts are read-only, which is deliberate: it makes the repo the only way the box
changes, at the cost that **editing in the browser cannot be saved**. The workflow
is edit → *Export → JSON* → commit over `grafana/dashboards/bifrost-gateway.json`.
Anonymous access is Viewer; editing needs the admin login from `.env`.

Provisioning fails *quietly* — a bad datasource uid or malformed JSON leaves
Grafana up and serving an empty dashboard list rather than erroring. `deploy-verify`
asserts `/api/dashboards/uid/bifrost-gateway` returns a title for that reason;
`docker logs grafana` carries the parse error when it doesn't.

## Why the guard sits in front, not inside

Bifrost supports custom Go plugins, so redaction *could* run inside the gateway. It
deliberately doesn't, for two reasons:

1. **Bifrost logs request content to Postgres.** Redacting inside means the gateway
   receives raw PII and its logging plugin persists it before the redactor runs.
   In front, the gateway's database is clean by construction — verified by querying
   `logs` for real names and getting zero rows.
2. Loading Go plugins requires building Bifrost from source with `DYNAMIC=1`, and the
   plugin ABI is pinned to an exact Go version *and* libc. That is a standing
   maintenance commitment for a latency saving of one loopback hop.

The wrapper never knows who calls it — redaction and rehydration are two independent
HTTP calls. Swapping topology is replacing a thin adapter, not touching redaction.

## What the pipeline actually does

Detection is Presidio. Everything after is ours, and it is the part worth understanding.

**Consistent pseudonymisation.** Two people become `<PERSON_1>` and `<PERSON_2>`, not one
flat `<PERSON>` — otherwise the model cannot tell whose phone number is whose.

**Entity resolution.** `Nadia MacLeod` / `N. McLeod` / `Nadia Macleod` / bare `Nadia`
resolve to one token. Metaphone on surnames, nickname and initial matching on given
names. Guards against over-merging, because fusing two real people is far harder to
detect after the fact than under-merging:

- Slavic gendered surnames (`Petrov`/`Petrova`, `Kowalski`/`Kowalska`) **never** merge —
  metaphone folds them, but they are usually spouses.
- Ambiguous diminutives (`Chris` → Christopher *or* Christina) merge but are tagged
  `nickname-ambiguous` in the audit.
- A bare given name attaches only when exactly one full name claims it.

**Propagation.** Presidio tags `Priya Raman` confidently but drops a bare `Nadia`
in *"Thanks Nadia."* — leaking a real name. Known names are re-scanned for missed
mentions, guarded by capitalisation plus a `WORD_NAMES` list so *"the bill"* and
*"mark the invoice"* survive.

Every merge reports its rule in `resolved[].merged_by`. When a merge looks wrong, read
that first — it names the exact rule that fired.

## Failures that cost real time

**Presidio scores lower than you expect.** A bare `416-555-0142` only reaches **0.4** for
`PHONE_NUMBER` — under a 0.5 threshold it silently passes through. `LOW_CONFIDENCE_DEFAULTS`
exists for this. Context words nearby raise scores substantially: the same SSN is 0.5
alone, 0.85 next to "social security number".

**Some PII is deliberately not detected.** `123-45-6789` and `078-05-1120` are on
Presidio's deny-list of known-invalid SSNs. Not a bug. Test with a realistic value.

**`ORGANIZATION` does not exist.** Presidio's default recognisers have no ORG, so company
names pass through in the clear. Fine for CRM extraction; a leak if account names are
sensitive.

**Bifrost's SPA swallows unknown routes.** Every path returns 200 with HTML. Checking a
status code proves nothing — compare `content-type`. This masks both missing endpoints
and the absence of `/api/health` (use `/api/config` instead).

**Bifrost blocks private-IP providers by default.** A provider on a LAN address fails with
`list_models_failed` and no detail in the logs. Set `network_config.allow_private_network: true`.

**Provider keys are a separate endpoint.** `POST /api/providers` silently ignores a `keys`
array; use `POST /api/providers/{provider}/keys`.

**`PUT /api/config` returns 400 while still applying the change.** Verify by reading the
resulting state, not the status code.

**Docker port publishing fails in an unprivileged LXC** — `net.ipv4.ip_unprivileged_port_start`
is read-only. Hence host networking everywhere, with each service on a distinct port.

**Go escapes JSON.** Bifrost emits `<PERSON_1>`, not `<PERSON_1>`. Rehydration walks
the *decoded* structure rather than raw text, which sidesteps this and reaches tool-call
arguments for free.

**Streaming tokens fragment across SSE events.** A model emits `<`, `PERSON`, `_1`, `>` as
separate events, so a placeholder's characters are never contiguous in the byte stream.
A rolling text buffer cannot reassemble it. `sseRehydrator` parses events and accumulates
content deltas instead.

## Licensing boundary

Bifrost's own guardrails — including its Bedrock PII integration — are **Enterprise-only**
and compiled out of the OSS build (`/api/guardrails` 404s to the SPA fallback). Free
forever: virtual keys, budgets, rate limits, routing, automatic fallbacks. This stack
exists because that half is paywalled.

## Cost of the guard

Roughly **5 ms p50**, of which ~98% is the Presidio call — the resolution and splicing cost
about 0.1 ms. Tuning belongs on `ANALYZER_WORKERS` and model size, never on the pipeline.
Against a real completion the guard is a fraction of a percent of wall clock.

The analyzer is the scaling constraint: each worker holds its own model copy, so RAM bounds
throughput, and a ~30 s cold start means this tier wants a warm baseline and must never
scale to zero.

## Known gaps

- **No session-scoped token registry.** Consistency spans one request, so a multi-turn agent
  loop gets different tokens for the same person across turns. Blocked on a decision:
  stored map (readable tokens, but you run a PII store) versus encrypted tokens (stateless,
  but opaque tokens the model reasons over worse).
- **Tool-call arguments need rehydrating before dispatch**, which happens inside the calling
  framework — a proxy structurally cannot cover it.
- `/v1/responses` and `/v1/embeddings` are **refused**, not forwarded. A redaction gateway
  with a bypass is worse than none.
- Policy has no schema version; new fields take code defaults until something writes the file.
- Neither service has authentication, nor does Prometheus. Anyone who can reach the policy UI
  can switch redaction off; anyone who can reach `:9090` can read every metric.

## Layout

```
packages/core/       @gateway-patterns/core — no web, no database imports
  src/resolve.ts     name parsing, metaphone, nicknames, identifier keys
  src/redactor.ts    grouping, propagation, splicing
  src/rehydrate.ts   JSON-walking and SSE-aware restoration
  test/              34 cases — merges and must-not-merges
packages/service/    @gateway-patterns/service — transport only (Hono)
```

The core carries no web or database imports on purpose: that is what lets the same logic
run as this HTTP service *or* be imported in-process by a TypeScript agent framework.
Keep it that way — it is the reason the topology decisions above stayed cheap to revisit.
