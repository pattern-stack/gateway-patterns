/**
 * The HTTP surface: redaction API, OpenAI-compatible front door, policy UI and
 * console. All redaction logic lives in @gateway-patterns/core — this file is
 * transport only, which is what lets the same logic run in-process inside an
 * agent framework instead of over the network.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Hono } from "hono";
import { stream } from "hono/streaming";
import {
  announcementFor,
  escapedMapping,
  PresidioAnalyzer,
  Redactor,
  rehydrate,
  rehydrateJson,
  sseRehydrator,
  type Finding,
  type Policy,
} from "@gateway-patterns/core";
import { config, gatewayAuthHeader, gatewayInferenceHeader } from "./config.js";
import { metrics } from "./metrics.js";
import { ensurePolicy, invalidate, savePolicy } from "./policy.js";
import { consoleStatus } from "./status.js";

const analyzer = new PresidioAnalyzer(config.analyzerUrl);
const STATIC_DIR = new URL("../static/", import.meta.url).pathname;

/**
 * Headers describing *our* request body must not be relayed — the body changes
 * length when redacted, and hop-by-hop headers are not ours to forward.
 */
const STRIP_HEADERS = new Set([
  "host", "content-length", "connection", "transfer-encoding",
  "accept-encoding", "keep-alive", "upgrade",
]);

function forwardHeaders(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  req.headers.forEach((v, k) => {
    if (!STRIP_HEADERS.has(k.toLowerCase())) out[k] = v;
  });
  return out;
}

async function serveStatic(file: string, type = "text/html; charset=utf-8") {
  return new Response(await readFile(join(STATIC_DIR, file), "utf8"), {
    headers: { "content-type": type },
  });
}

export const app = new Hono();

// ------------------------------------------------------------------- health

app.get("/health", async (c) => {
  const policy = await ensurePolicy(analyzer);
  const [analyzerOk, anonymizerOk] = await Promise.all([
    analyzer.healthy(),
    fetch(`${config.anonymizerUrl}/health`, { signal: AbortSignal.timeout(5000) })
      .then((r) => r.ok)
      .catch(() => false),
  ]);
  const entities = Object.values(policy.entities ?? {}).filter((r) => r.enabled).length;
  return c.json({
    status: analyzerOk && anonymizerOk ? "ok" : "degraded",
    analyzer: analyzerOk,
    anonymizer: anonymizerOk,
    policy_enabled: policy.enabled,
    entities_active: entities,
  });
});

// ------------------------------------------------------------------- policy

app.get("/api/entities", async (c) => {
  try {
    return c.json({ supported: await analyzer.supportedEntities("en") });
  } catch (err) {
    return c.json({ error: `analyzer unreachable: ${err}` }, 503);
  }
});

app.get("/api/policy", async (c) => c.json(await ensurePolicy(analyzer)));

app.put("/api/policy", async (c) => {
  const policy = (await c.req.json()) as Policy;
  await savePolicy(policy);
  invalidate();
  const active = Object.values(policy.entities ?? {}).filter((r) => r.enabled).length;
  return c.json({ saved: true, entities_active: active });
});

// ---------------------------------------------------------------- redaction

app.post("/api/redact", async (c) => {
  const { text } = (await c.req.json()) as { text: string };
  const policy = await ensurePolicy(analyzer);
  const redactor = new Redactor(policy);

  // Phases are timed apart so the console can show where the cost is. Detection
  // is a network hop into an NLP model; everything after is local string work,
  // and the ratio between them is the useful signal.
  const started = performance.now();
  let findings: Finding[];
  try {
    findings = await redactor.analyze(analyzer, text);
  } catch (err) {
    return c.json({ error: `presidio error: ${err}` }, 502);
  }
  const detectedAt = performance.now();

  const docs = [{ text, findings }];
  redactor.assign(docs);
  const result = redactor.splice(text, docs[0]!.findings);
  const finished = performance.now();

  metrics.record({
    analyzerMs: detectedAt - started,
    pipelineMs: finished - detectedAt,
    entities: result.entities.length,
  });

  return c.json({
    ...result,
    mapping: redactor.mapping,
    resolved: redactor.resolved,
    elapsed_ms: Math.round((finished - started) * 10) / 10,
  });
});

app.post("/api/redact/messages", async (c) => {
  const { messages } = (await c.req.json()) as { messages: { role?: string; content?: string }[] };
  const policy = await ensurePolicy(analyzer);
  const redactor = new Redactor(policy);

  // One Redactor spans the whole array, so a name in the first message and the
  // same name in the last resolve to the same token. Detection fans out; token
  // assignment stays in message order.
  const started = performance.now();
  let perMessage: Finding[][];
  try {
    perMessage = await Promise.all(messages.map((m) => redactor.analyze(analyzer, m.content ?? "")));
  } catch (err) {
    return c.json({ error: `presidio error: ${err}` }, 502);
  }
  const detectedAt = performance.now();

  const docs = messages.map((m, i) => ({ text: m.content ?? "", findings: perMessage[i]! }));
  redactor.assign(docs);
  const results = docs.map((d) => redactor.splice(d.text, d.findings));

  metrics.record({
    analyzerMs: detectedAt - started,
    pipelineMs: performance.now() - detectedAt,
    entities: results.reduce((a, r) => a + r.entities.length, 0),
  });

  return c.json({
    messages: messages.map((m, i) => ({ role: m.role, content: results[i]!.text })),
    mapping: redactor.mapping,
    resolved: redactor.resolved,
    redacted: results.some((r) => r.redacted),
    entity_count: results.reduce((a, r) => a + r.entities.length, 0),
    elapsed_ms: Math.round((performance.now() - started) * 10) / 10,
  });
});

app.post("/api/rehydrate", async (c) => {
  const { text, mapping } = (await c.req.json()) as { text: string; mapping: Record<string, string> };
  const [out, restored] = rehydrate(text, mapping);
  return c.json({ text: out, restored });
});

app.post("/api/deanonymize", async (c) => {
  const res = await fetch(`${config.anonymizerUrl}/deanonymize`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(await c.req.json()),
  });
  return new Response(await res.text(), {
    status: res.status,
    headers: { "content-type": "application/json" },
  });
});

// ------------------------------------------------- OpenAI-compatible front door

app.post("/v1/chat/completions", async (c) => {
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }

  const policy = await ensurePolicy(analyzer);
  const redactor = new Redactor(policy);
  const messages = (body.messages as { content?: unknown }[] | undefined) ?? [];

  // Only message content is rewritten. Every other field — model, tools,
  // temperature, response_format — is forwarded untouched.
  const contents = messages.map((m) => (typeof m.content === "string" ? m.content : ""));
  const guardStarted = performance.now();
  let found: Finding[][];
  try {
    found = await Promise.all(contents.map((t) => redactor.analyze(analyzer, t)));
  } catch (err) {
    return c.json({ error: `redaction unavailable: ${err}` }, 502);
  }
  const detectedAt = performance.now();

  const docs = contents.map((text, i) => ({ text, findings: found[i]! }));
  redactor.assign(docs);
  const results = docs.map((d) => redactor.splice(d.text, d.findings));
  const analyzerMs = detectedAt - guardStarted;
  const pipelineMs = performance.now() - detectedAt;

  const rewritten = messages.map((m, i) =>
    typeof m.content === "string" ? { ...m, content: results[i]!.text } : m,
  );

  // Prepend the notice only when something was actually redacted — a request
  // with no personal data in it should not carry an explanation of tokens that
  // are not there.
  const notice = results.some((r) => r.redacted) ? announcementFor(policy) : null;
  const outbound = {
    ...body,
    messages: notice ? [{ role: "system", content: notice }, ...rewritten] : rewritten,
  };
  const mapping = redactor.mapping;
  const entityCount = results.reduce((a, r) => a + r.entities.length, 0);
  const headers = forwardHeaders(c.req.raw);
  const target = `${config.gatewayUrl}/v1/chat/completions`;

  if (body.stream) {
    // Tokens are reassembled from *decoded* delta content, so the escaped
    // wire form never appears at the point of replacement.
    const upstream = await fetch(target, {
      method: "POST",
      headers: {
        ...headers,
        ...gatewayAuthHeader(),
        ...gatewayInferenceHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify(outbound),
    });
    c.header("X-PII-Entities-Redacted", String(entityCount));
    c.header("Cache-Control", "no-cache");
    c.header("Content-Type", "text/event-stream");
    return stream(c, async (s) => {
      const feed = sseRehydrator(mapping);
      const reader = upstream.body?.getReader();
      const decoder = new TextDecoder();
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const out = feed(decoder.decode(value, { stream: true }));
          if (out) await s.write(out);
        }
      }
      const tail = feed("", true);
      if (tail) await s.write(tail);
    });
  }

  const upstreamStarted = performance.now();
  const upstream = await fetch(target, {
    method: "POST",
    headers: {
        ...headers,
        ...gatewayAuthHeader(),
        ...gatewayInferenceHeader(),
        "content-type": "application/json",
      },
    body: JSON.stringify(outbound),
  });
  const upstreamMs = performance.now() - upstreamStarted;

  const rehydrateStarted = performance.now();
  let payload = await upstream.text();
  let restored = 0;
  if (Object.keys(mapping).length) {
    try {
      // Walking the decoded structure rather than the serialized text sidesteps
      // Go's HTML escaping upstream, and reaches tool-call arguments for free.
      const [data, n] = rehydrateJson(JSON.parse(payload), mapping);
      payload = JSON.stringify(data);
      restored = n;
    } catch {
      [payload, restored] = rehydrate(payload, escapedMapping(mapping));
    }
  }

  // Rehydration is part of what the guard costs, so it belongs in the same
  // bucket as detection — recorded against the upstream call it wrapped.
  metrics.record({
    analyzerMs,
    pipelineMs: pipelineMs + (performance.now() - rehydrateStarted),
    upstreamMs,
    entities: entityCount,
  });

  return new Response(payload, {
    status: upstream.status,
    headers: {
      "content-type": "application/json",
      "X-PII-Entities-Redacted": String(entityCount),
      "X-PII-Tokens-Restored": String(restored),
    },
  });
});

/** Routes safe to relay verbatim: they carry no user text in either direction. */
const PASSTHROUGH_SAFE = new Set(["models"]);

app.all("/v1/*", async (c) => {
  const path = c.req.path.replace(/^\/v1\//, "");
  const root = path.split("/")[0] ?? "";
  // Allowlist, not catch-all. A redaction gateway with a bypass is worse than
  // none, because callers trust it. Anything carrying user text that we do not
  // yet know how to redact is refused rather than quietly forwarded.
  if (!PASSTHROUGH_SAFE.has(root)) {
    return c.json(
      {
        error:
          `/v1/${path} is not proxied: this gateway only relays endpoints whose ` +
          `PII handling it implements. Supported: /v1/chat/completions, /v1/models. ` +
          `Use the gateway directly at ${config.gatewayUrl} if you have accepted ` +
          `that the request will not be redacted.`,
      },
      501,
    );
  }
  const res = await fetch(`${config.gatewayUrl}/v1/${path}${new URL(c.req.url).search}`, {
    method: c.req.method,
    headers: { ...forwardHeaders(c.req.raw), ...gatewayAuthHeader(), ...gatewayInferenceHeader() },
    body: ["GET", "HEAD"].includes(c.req.method) ? undefined : await c.req.text(),
  });
  return new Response(await res.text(), {
    status: res.status,
    headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
  });
});

// ------------------------------------------------------------------ console

app.get("/api/console/status", async (c) => c.json(await consoleStatus(await ensurePolicy(analyzer))));
app.get("/api/console/metrics", (c) => c.json(metrics.snapshot()));

app.get("/console", () => serveStatic("console.html"));
app.get("/", () => serveStatic("index.html"));
app.get("/static/index.html", () => serveStatic("index.html"));
app.get("/static/console.html", () => serveStatic("console.html"));
