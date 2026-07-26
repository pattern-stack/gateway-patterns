# Handoff — 2026-07-26

**Branch:** `main` — all five PRs merged, nothing open.
**Last action:** Stood up `docs/` with mkdocs; five ADRs recording the decisions, 005 left Draft.
**Next action:** Enable auth on both services, then author a skill + agent for managing
admin settings across Bifrost and the wrapper. Start by reading the `gateway-stack` skill.
**Obstacles:**
- Neither service has authentication. Bifrost `auth_config.is_enabled: false`; the wrapper
  has none at all, so anyone who can reach `:8090` can switch redaction off.
- Bifrost has **zero providers** — the throwaway Ollama entry was dropped, so the `/v1`
  proxy path has nothing to forward to. Adding one is a prerequisite for testing.
- Stored map vs encrypted tokens is undecided, and it blocks the session registry, which
  blocks the middleware being useful for multi-turn agent loops.

## Notes

Stack runs in **LXC 504 `ai-gateway`** at `10.88.111.51` — five containers, host
networking. `/opt/ai-gateway/` on the box; this repo is the source of truth.

**LXC 505 `pii-guard` is stopped**, not destroyed. It was the standalone Presidio stack
before consolidation. Destroying it is the user's call; stopping was reversible.

`main` now matches what is deployed — the Python `wrapper/` tree is gone, replaced by
`packages/core` + `packages/service`.

Decisions are written down in `docs/adrs/`. **ADR-005 (session token storage) is Draft on
purpose** — it is the fork blocking the session registry, and it should be settled early.

Two tools were installed to `~/.local/bin` this session (`just`, `yq`) — the SDLC setup
silently no-ops without them.

Next session's stated goal is a skill **and agent** for cross-app admin settings. Both apps
expose config over HTTP (`/api/config`, `/api/providers/*`, `/api/policy`), so the agent has
a real surface to drive; see the skill for the API gotchas, especially that Bifrost's SPA
returns 200 for routes that do not exist.
