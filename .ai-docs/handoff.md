# Handoff — 2026-07-26

**Branch:** `chore/sdlc-setup` (PR #4). Also open: PR #3 `feat/typescript-service`.
**Last action:** Rendered `.claude/sdlc.yml` and authored `.claude/skills/gateway-stack/`.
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

**LXC 505 `pii-guard` is stale.** It was the standalone Presidio stack before the
consolidation; its compose is down but the container is still running. Destroy or stop it —
left alone deliberately, since that is the user's call.

The `wrapper/` Python tree was removed in PR #3; `packages/core` + `packages/service` replace
it. Git history keeps the Python if a behavioural reference is ever needed.

Two tools were installed to `~/.local/bin` this session (`just`, `yq`) — the SDLC setup
silently no-ops without them.

Next session's stated goal is a skill **and agent** for cross-app admin settings. Both apps
expose config over HTTP (`/api/config`, `/api/providers/*`, `/api/policy`), so the agent has
a real surface to drive; see the skill for the API gotchas, especially that Bifrost's SPA
returns 200 for routes that do not exist.
