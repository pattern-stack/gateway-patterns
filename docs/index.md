# gateway-patterns

A self-hosted AI gateway with PII redaction that no application has to implement.

Apps point an OpenAI client at the wrapper. Personal data is detected and replaced with
stable tokens before the request leaves; the model and the gateway's own logs only ever see
tokens; real values are restored before the caller sees the response.

```
app ──▶ wrapper :8090 ──▶ bifrost :8080 ──▶ provider
        redact               routing            │
        ◀── rehydrate ──────────────────────────┘
```

## Where to look

| You want | Go to |
| --- | --- |
| Run it, call it, deploy it | [README](https://github.com/pattern-stack/gateway-patterns#readme) |
| How detection and resolution work | [Redaction pipeline](guides/redaction-pipeline.md) |
| Why it is built this way | [Decisions](adrs/index.md) |
| Operating it, and the failures that bite | the `gateway-stack` skill in `.claude/skills/` |

These docs deliberately do **not** restate the README or the operations skill. What lives
here is the reasoning — the decisions that are invisible from reading the code and easy to
undo by accident.

## Building the docs

The pages are plain Markdown and readable as-is on GitHub. To serve the rendered site:

```bash
pip install -r requirements-docs.txt
mkdocs serve
```
