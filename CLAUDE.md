# CLAUDE.md

Guidance for Claude Code working in this repository.

## Read this first

**`.claude/skills/gateway-stack/`** carries the architecture, the deploy and ops commands,
and — most usefully — the non-obvious failures that are invisible from reading the code
(Presidio's confidence scores, Bifrost's SPA returning 200 for routes that don't exist,
JSON escaping through a Go upstream, SSE token fragmentation). Read it before debugging
anything in the stack. It auto-triggers on the obvious terms, or invoke `/gateway-stack`.

## Layout

```
packages/core/       @gateway-patterns/core — no web, no database imports
packages/service/    @gateway-patterns/service — Hono transport only
bifrost/             derived gateway image + store config
docker-compose.yml   five services; postgres behind the `local-db` profile
```

**The core stays free of web and database imports.** That is the whole reason the same logic
can run as this HTTP service *or* be imported in-process by a TypeScript agent framework.
Anything that reaches for `fetch`, a route, or a connection belongs in `packages/service`.

## Conventions

- **Never push to `main`.** An SDLC gate blocks it. Branch, then PR.
- `.claude/sdlc.yml` is the config every SDLC agent reads — language, quality profile,
  tracker, gate mode. Don't hardcode those in agents or commands.
- `.claude/sdlc.justfile` is a symlink to a version-pinned plugin path and is gitignored.
  `/sdlc:setup` regenerates it; `just` and `yq` must be installed or setup silently no-ops.
- `.ai-docs/handoff.md` is written by `/sdlc:handoff` and read cold by `/sdlc:prime`.

## Deploying

**`just deploy` is the only way the box should be updated.** It refuses a dirty or unpushed
tree, packages with `git archive HEAD` so only committed content ships, and stamps the
deployed commit *after* a successful rebuild. `just deploy-status` reports drift and names
the commits the box is missing.

The deployment fell behind `main` three times before this existed — once leaving a security
fix merged but not live. If you find yourself building on the box by hand, that is the
failure recurring.

## Testing

`packages/core` carries a 34-case corpus that is the real guard against regressions in
entity resolution — it covers both the merges and the **must-not-merges**. A change that
makes two different people resolve to one token is far harder to detect in production than
one that misses a merge, so treat a newly-passing "should separate" case as a red flag,
not a win.

```bash
npm run test --workspaces      # vitest
npm run typecheck --workspaces # strict, noUncheckedIndexedAccess
just sdlc::verify              # SDLC roster + canvas verifiers
```
