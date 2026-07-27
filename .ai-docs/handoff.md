# Handoff — 2026-07-26

**Branch:** `main` — everything merged, nothing open, box in sync and stamped.
**Last action:** Added `just deploy` after the deployment drifted from `main` three times.
**Next action:** Enable auth on both services, add provider keys via `env.` references
(see below), then author the cross-app admin skill + agent.
**Obstacles:**
- **Neither service has authentication.** Bifrost `auth_config.is_enabled: false`; the
  wrapper has none. Anyone reaching `:8090` can switch redaction off.
- Zero providers configured, so the `/v1` proxy has nothing to forward to.
- ADR-005 (stored map vs encrypted tokens) undecided — no longer blocking, since the
  `TokenStore` seam let the middleware ship without it.

## Notes

Stack runs in **LXC 504 `ai-gateway`** at `10.88.111.51`. `just deploy` is the only way it
should be updated: it refuses a dirty or unpushed tree, packages with `git archive HEAD`,
stamps the commit after a successful rebuild, and asserts behaviour — not just health —
before declaring success. `just deploy-status` reports drift and names the missing commits.

### Adding provider keys — verified, do it this way

Bifrost stores a pasted key **in Postgres in the clear**; confirmed by writing a probe key
and reading it back verbatim from `config_keys`. An `env.` reference stores only the
reference — zero rows contained the raw value.

So: put the secret in `/opt/ai-gateway/.env` (already mode 600, gitignored), then register
the key as a reference rather than a literal.

```bash
# in /opt/ai-gateway/.env
ANTHROPIC_API_KEY=sk-ant-...

# then, against the API
POST /api/providers/anthropic/keys
{"name":"primary","value":"env.ANTHROPIC_API_KEY","models":["*"],"weight":1.0}
```

Restart bifrost after editing `.env` so the process sees the new variable. Keys are a
**separate endpoint** — `POST /api/providers` silently ignores a `keys` array.

**Enable Bifrost admin auth before adding real keys.** The UI is currently open on the LAN.

### Other things worth knowing

- LXC 505 `pii-guard` is **stopped**, not destroyed — the pre-consolidation stack.
- `just` and `yq` live in `~/.local/bin`; SDLC setup silently no-ops without them.
- Decisions are in `docs/adrs/`. **ADR-005 is Draft on purpose.**
- Operational detail and the non-obvious failure modes live in
  `.claude/skills/gateway-stack/` — read that before debugging the stack.

### The pattern that kept biting

Three bugs this session, none caught by the thing meant to catch it: the middleware did not
satisfy `LanguageModelMiddleware` (its test was never typechecked); seeded names leaked (the
stub analyzer detected a bare name real Presidio misses); SSE placeholders fragment across
events. Green tests kept agreeing with broken code. `tsconfig.check.json`, the
full-names-only test analyzer, and `just deploy-verify` are the structural answers.

Remaining exposure: **nothing has been run against a real model.** Presidio is live, but
`wrapGenerate`/`wrapStream` have only seen constructed results.
