# Handoff — 2026-07-27

**Branch:** `docs/production-readiness-pass` — 2 commits ahead of `main`, unpushed, no PR yet.
**Last action:** Shipped `announce` (tell the model redaction happened), then a docs pass:
illustrative names everywhere, the wrapper's auth exposure stated in the README's Known gaps,
and a dated ADR-001 addendum. Then reviewed replacing work's Bedrock PII scrubber with core.
**Next action:** PR and merge this branch. Separately, for the migration: test **F1** in
`.ai-docs/research/bedrock-migration.md` — whether `ApplyGuardrail` throttling is charged
against the *content filter* quota, which would fix the incident without any migration.
**Obstacles:**
- **The wrapper has no auth.** Bifrost is now closed on both admin and inference, so `:8090`
  is the last open door — anyone on the LAN can switch redaction off there.
- Gemini is configured but **out of credit**, so that provider is unverified end to end.
- ADR-005 (stored map vs encrypted tokens) still undecided.
- A second session was editing this working tree concurrently on 2026-07-27. Check
  `git status` before assuming the tree is yours.

## Notes

**The stack works end to end against a real model.** Real PII in, tokens to Claude, real
values back, and Bifrost's own `logs` table contains zero rows with real PII.

Access is now genuinely closed on the gateway. `enforce_auth_on_inference` is on, which
requires a **virtual key** via `x-bf-vk` — admin credentials do not satisfy it. The wrapper
holds the only key (`GATEWAY_VIRTUAL_KEY` in `/opt/ai-gateway/.env`), which is what makes
"you cannot bypass redaction" true rather than merely intended. The key is scoped to cheap
models only: Haiku, the OpenAI mini tier, Gemini Flash.

Provider keys are stored as `env.` **references** — zero literals in the database, verified.

### The surrogate finding, which is counter-intuitive

Three-way test on `claude-haiku-4-5`, asked to greet a contact and state their number:

| mode | result |
| --- | --- |
| tokens, no notice | **refuses** — "you've provided placeholders" |
| tokens + notice | correct |
| surrogate names, no notice | **silently wrong** — wrote "Hi Alan", rehydration missed |

Surrogate mode avoids the refusal but breaks the round trip: models abbreviate "Alan Turner"
to "Alan", and exact-match rehydration then fails, so the user sees a *fabricated* name
presented as real. Opaque tokens survive because there is nothing to shorten. Do not make
surrogate the default while rehydration depends on exact matching.

### Bedrock migration

`.ai-docs/research/bedrock-migration.md` holds the full analysis. The short version: core is
ahead of Bedrock on breadth and already has thread-global numbering natively, but three
questions block design (content filtering after the swap, fail open vs closed, and which of
the 19 entities you actually want redacted) and one cheap test — F1 — may remove the urgency
entirely. Shadow mode is the recommended de-risking step.

Verified gaps against the backend's contract: `rehydrateJson` does not rehydrate **record
keys**, and Presidio's default set has **no PASSWORD recognizer** — one of the two things
Bedrock masks today.

### Docs review — outstanding

Landed: names, auth in Known gaps, ADR-001 addendum, `packages/ai-sdk` surfaced from the
README. Still open:

- Provider-key procedure (`env.` references, separate endpoint, restart) lives only in this
  file; it belongs in `docs/`.
- `docs/index.md` points humans at `.claude/skills/` for operations.
- ADR-005's warning box says it blocks the session registry; it shipped behind `TokenStore`.
- The 5 ms p50 figures in the README and the guide carry no measurement method, and are about
  to be quoted in a production decision.
- `packages/service` has no tests, so `npm run test --workspaces` exits non-zero.

### Housekeeping

- `.claude/settings.local.json` is **tracked** and should not be — it is per-machine
  permission grants. Gitignore and `git rm --cached` it.
- A local `~/projects/gateway-patterns/.env` exists with a `PG_PASSWORD` that differs from
  the container's. Copying that file to the box wholesale would lock the stack out of its
  own database. Only the three provider keys and `GATEWAY_PASSWORD` were synced.
- Deploy **only** via `just deploy`; `just deploy-status` reports drift.
