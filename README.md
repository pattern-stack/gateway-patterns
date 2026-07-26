# gateway-patterns

A self-hosted AI gateway with PII redaction that no application has to implement.

Apps point their OpenAI client at this instead of the gateway. Personal data is
detected and replaced with stable tokens before the request leaves the building;
the model and the gateway's own logs only ever see tokens; real values are put
back in the response before the caller sees it.

```
app ──▶ wrapper :8090 ──▶ bifrost :8080 ──▶ provider
        redact               routing            │
        ◀── rehydrate ──────────────────────────┘
```

Built as an open-source alternative to Bedrock Guardrails' sensitive-information
filter, whose cost is linear in text volume forever. Detection is
[Presidio](https://github.com/data-privacy-stack/presidio); routing is
[Bifrost](https://github.com/maximhq/bifrost). This repository is the policy
layer that makes them useful together.

## What it does that off-the-shelf PII masking doesn't

**Distinguishes occurrences.** Two people don't both become `<PERSON>`. They
become `<PERSON_1>` and `<PERSON_2>`, so the model can still tell who owns which
phone number.

**Resolves name variants.** `Holly MacNeish`, `H. McNeish`, `Holly Macneish` and
a bare `Holly` all resolve to one token — one contact downstream, not four.
Metaphone on surnames, nickname and initial matching on given names, with
guards against over-merging: Slavic gendered surnames (`Petrov`/`Petrova`) never
merge, ambiguous diminutives (`Chris` → Christopher *or* Christina) are flagged,
and a bare first name only attaches when exactly one full name claims it.

**Catches what the NER misses.** Presidio reliably tags `Douglas McFarlane` but
drops a bare `Holly` in *"Thanks Holly."* — leaking a real name. Once a name is
known to belong to someone in the document, remaining mentions are found by
propagation, guarded so that *"the bill"* and *"mark the invoice"* stay untouched.

**Puts the values back.** The model works on tokens; the caller gets real data.
Redaction is not destructive.

## Quick start

```bash
cp .env.example .env
sed -i "s/changeme.*/$(openssl rand -hex 24)/" .env
mkdir -p bifrost/data && cp bifrost/config.json bifrost/data/
docker compose up -d --build
```

Then:

- Policy UI — <http://localhost:8090>
- Gateway UI — <http://localhost:8080> (add a provider before use)

```bash
curl -X POST localhost:8090/api/redact -H 'Content-Type: application/json' \
  -d '{"text":"Holly MacNeish, 416-555-0142, holly@acme.com"}'
```

## Using it

Point any OpenAI-compatible client at the wrapper:

```python
client = OpenAI(base_url="http://localhost:8090/v1", api_key="unused")
```

Everything in `messages` is redacted on the way out and restored on the way
back, including tool-call arguments. Two response headers report what happened:
`X-PII-Entities-Redacted` and `X-PII-Tokens-Restored`.

### Direct API

| Endpoint | Purpose |
| --- | --- |
| `POST /api/redact` | one string in, redacted string + reverse map out |
| `POST /api/redact/messages` | a chat array; tokens stay consistent across it |
| `POST /api/rehydrate` | restore real values given text + a map |
| `GET`/`PUT` `/api/policy` | read or replace the active policy |
| `GET /health` | component status |

## Deployment

Five containers, one host. Ports are distinct so host networking works inside a
container runtime that can't publish ports (an unprivileged LXC, for example).

| Service | Port | Notes |
| --- | --- | --- |
| postgres | 5432 | behind the `local-db` profile |
| anonymizer | 5001 | stateless |
| analyzer | 5002 | stateless, ~700 MB of model per worker |
| bifrost | 8080 | gateway API + UI |
| wrapper | 8090 | policy API + UI, OpenAI front door |

**Bring your own database.** Delete `COMPOSE_PROFILES=local-db` from `.env` and
point `PG_*` at RDS, Aurora, or Cloud SQL. Nothing else changes — verified by
`docker compose config --services` returning only the application services.
Postgres must be UTF-8.

**Sizing.** The analyzer is the constraint: each worker holds its own copy of the
spaCy model, so `ANALYZER_WORKERS` is the burst lever, bounded by RAM rather than
replica count. Cold start is ~30 s while the model loads, which is why this tier
wants a warm baseline and never scales to zero.

## Known gaps

- Streaming rehydration parses SSE events and reassembles content deltas,
  because a placeholder arrives fragmented across separate events. Non-content
  deltas are flushed in order. Reasoning traces are passed through untouched.
- `/v1/responses` and `/v1/embeddings` are **refused**, not forwarded. A
  redaction gateway with a bypass is worse than none. Add explicit handling
  before enabling them.
- Organisations are not detected at all — Presidio's default recognisers have no
  `ORGANIZATION`, so company names pass through in the clear.
- Token consistency spans a single request. Multi-turn agent loops need a
  session-scoped registry, which is not built yet.
- Policy has no schema version, so new fields silently take code defaults until
  something writes the file.

## Layout

```
docker-compose.yml           five services, local-db profile
.env.example                 ports, database, worker count
policy.example.json          19 entities with thresholds and operators
bifrost/                     derived image (adds git) + store config
packages/core/               @gateway-patterns/core — no web, no database
  src/resolve.ts             name parsing, metaphone, nicknames, entity keys
  src/redactor.ts            grouping, propagation, splicing
  src/rehydrate.ts           JSON-walking and SSE-aware restoration
  test/resolve.test.ts       34 cases — merges and must-not-merges
packages/service/            @gateway-patterns/service — transport only
  src/server.ts              routes: redaction API, /v1 front door, console
  static/                    policy UI and console
```

The core carries no web or database imports on purpose. That is what lets the
same logic run as this HTTP service *or* be imported in-process by a TypeScript
agent framework, rather than reached over the network.

## Licence

MIT.
