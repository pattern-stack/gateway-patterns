# @gateway-patterns/ai-sdk

PII redaction as [Vercel AI SDK](https://sdk.vercel.ai) middleware. Wrap a model once
and every call through it is redacted — no per-call code.

```ts
import { wrapLanguageModel } from "ai";
import { anthropic } from "@ai-sdk/anthropic";
import { createPiiMiddleware, sessionOptions } from "@gateway-patterns/ai-sdk";

const model = wrapLanguageModel({
  model: anthropic("claude-sonnet-5"),
  middleware: createPiiMiddleware({ analyzerUrl: "http://localhost:5002" }),
});

const { text } = await generateText({
  model,
  prompt: "Email nadia@example.com about the renewal",
  providerOptions: sessionOptions("conversation-42"),
});
```

The model sees `<PERSON_1>` and `<EMAIL_1>`. The caller gets real values back.

## Why middleware rather than a proxy

It sits above the provider layer, so **one middleware covers every provider the
framework has** — Anthropic, OpenAI, Google, Ollama, and any adapter added later —
without a network hop. Verified against `ai@7`: `wrapLanguageModel` accepts V2, V3 and
V4 models while middleware is always V4-shaped, and middleware sits outside the
compatibility proxy. One middleware therefore works across all three model specs.

It also reaches a place an HTTP proxy structurally cannot: **tool-call arguments before
dispatch**. A model that has only ever seen `<EMAIL_1>` will emit it inside a tool call,
and the tool needs the real address. Since dispatch happens inside the framework, only
in-process middleware can restore it in time.

## What gets redacted

Every text slot in the prompt, not just the obvious one:

| Message | Where text hides |
| --- | --- |
| `system` | a bare string, not parts |
| `user` | text parts, plus file parts carrying inline text |
| `assistant` | text, reasoning, and historical tool-call arguments |
| `tool` | tool results — `text`, `json`, `error-*`, and nested `content` |

Tool results matter as much as user messages: in an agent loop a CRM lookup returns raw
customer records straight into context.

One redactor spans the whole prompt, so a name in the system message and the same name
in a tool result share a token.

## Sessions

Without a session id, token consistency spans a single call — `<PERSON_1>` means someone
different on every turn, which breaks both the model's grasp of the conversation and any
attempt to restore values from an earlier reply.

Pass `sessionOptions(id)` and tokens persist: an entity the session already knows reuses
its token, and new ones number above the highest already spent. A bare "Nadia" in turn
four still resolves to the "Nadia MacLeod" recorded in turn one.

`providerOptions` is the carrier because the AI SDK has no first-class conversation id and
forwards this field verbatim through multi-step tool loops. Our namespace is stripped in
`transformParams` before the call reaches the provider.

## Where the session map lives

`TokenStore` is a seam, not an implementation detail. **The map is the PII**, so where it
lives is a compliance decision — see ADR-005, which is deliberately still open.

The default is `MemoryTokenStore`: a TTL, an eviction cap, and the map never leaves the
process. That is correct for the in-process case this package exists to serve. Settling
ADR-005 later means writing a `TokenStore`, not rewriting the middleware. `NullTokenStore`
disables sessions entirely.

## Failure behaviour

**Fails closed by default.** If detection is unavailable, `transformParams` throws and the
request does not go out. A guard that silently degrades to passing PII through is worse
than no guard, because callers trust it.

Pass `onError` to override — that handler receives the error and the request proceeds
unredacted. Only do that deliberately.

## Streaming

The V4 stream carries no complete text parts: text arrives as `text-start` /
`text-delta` / `text-end` correlated by `id`, so a placeholder can be split across
several deltas. Deltas are buffered per id and only the portion that cannot still be a
token prefix is released; the tail flushes when the id ends. Tool-call arguments and
provider-executed tool results are restored too.

## Options

| Option | Default | |
| --- | --- | --- |
| `analyzer` / `analyzerUrl` | Presidio at `localhost:5002` | detection backend |
| `policy` | seeded from the analyzer's entity list | object, or a function re-read per call |
| `store` | `MemoryTokenStore` | session token map |
| `rehydrate` | `true` | restore real values in output |
| `onError` | — | supplying it makes redaction fail **open** |
