# Decisions

Architecture Decision Records — the reasoning behind the shape of this system. Each records
what forces were in play, what was chosen, and what it cost.

ADRs are append-only and numbered. A superseded record keeps its body; only its status line
changes. If you disagree with one, write the next number rather than editing it.

| # | Decision | Status |
| --- | --- | --- |
| [001](001-redaction-proxies-the-gateway.md) | Redaction proxies the gateway rather than plugging into it | Accepted |
| [002](002-stable-per-entity-tokens.md) | Stable per-entity tokens rather than flat placeholders | Accepted |
| [003](003-framework-agnostic-core.md) | A framework-agnostic core | Accepted |
| [004](004-one-deployment-unit.md) | One deployment unit, external-capable database | Accepted |
| [005](005-session-token-storage.md) | Session token storage | **Draft — undecided** |

## Why these five

They share a property: each is invisible from reading the code and easy to undo by accident.

Nothing here restates what the code already says. The pipeline's mechanics live in the
[redaction pipeline guide](../guides/redaction-pipeline.md); running and operating the stack
lives in the README and the `gateway-stack` skill.
