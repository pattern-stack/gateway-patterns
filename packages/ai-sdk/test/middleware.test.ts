/**
 * The middleware against the real ai@7 types and a stub model.
 *
 * The assignability check at the top is the load-bearing one: our params types
 * are structural, so nothing but the compiler proves we actually satisfy
 * `LanguageModelMiddleware` and that `wrapLanguageModel` will accept us.
 */

import { wrapLanguageModel, type LanguageModelMiddleware } from "ai";
import { describe, expect, it } from "vitest";
import type { Analyzer, Finding } from "@gateway-patterns/core";
import { defaultPolicy } from "@gateway-patterns/core";
import { createPiiMiddleware, sessionOptions, PROVIDER_OPTIONS_KEY } from "../src/middleware.js";
import { MemoryTokenStore } from "../src/store.js";

/** Fixed-span detection — deterministic, no network. */
const analyzer: Analyzer = {
  async analyze(text) {
    const needles: Record<string, string[]> = {
      PERSON: ["Holly MacNeish", "Holly", "Doug McFarlane"],
      EMAIL_ADDRESS: ["holly@acme.com"],
    };
    const found: Finding[] = [];
    for (const [entity_type, list] of Object.entries(needles)) {
      for (const needle of list) {
        let from = 0;
        for (;;) {
          const start = text.indexOf(needle, from);
          if (start < 0) break;
          found.push({ entity_type, start, end: start + needle.length, score: 0.9 });
          from = start + needle.length;
        }
      }
    }
    return found;
  },
  async supportedEntities() {
    return ["PERSON", "EMAIL_ADDRESS"];
  },
};

const policy = defaultPolicy(["PERSON", "EMAIL_ADDRESS"]);
const build = (store = new MemoryTokenStore()) =>
  createPiiMiddleware({ analyzer, policy, store });

function userPrompt(text: string) {
  return [{ role: "user", content: [{ type: "text", text }] }];
}

describe("type compatibility with ai@7", () => {
  it("satisfies LanguageModelMiddleware", () => {
    const mw: LanguageModelMiddleware = build();
    expect(mw.transformParams).toBeTypeOf("function");
  });

  it("is accepted by wrapLanguageModel", () => {
    const model = { specificationVersion: "v4", provider: "stub", modelId: "stub" };
    const wrapped = wrapLanguageModel({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      model: model as any,
      middleware: build() as LanguageModelMiddleware,
    });
    expect(wrapped.modelId).toBe("stub");
  });
});

describe("transformParams", () => {
  it("redacts user text", async () => {
    const out = await build().transformParams({
      params: { prompt: userPrompt("Call Holly MacNeish about the renewal.") },
    });
    expect((out.prompt as any)[0].content[0].text).toBe("Call <PERSON_1> about the renewal.");
  });

  it("redacts the system message, which is a bare string not parts", async () => {
    const out = await build().transformParams({
      params: {
        prompt: [
          { role: "system", content: "You assist Doug McFarlane." },
          ...userPrompt("hello"),
        ],
      },
    });
    expect((out.prompt as any)[0].content).toBe("You assist <PERSON_1>.");
  });

  it("redacts tool results — where PII enters an agent loop", async () => {
    const out = await build().transformParams({
      params: {
        prompt: [
          ...userPrompt("look it up"),
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "c1",
                toolName: "crm",
                output: { type: "json", value: { contact: "Holly MacNeish", tier: 2 } },
              },
            ],
          },
        ],
      },
    });
    const value = (out.prompt as any)[1].content[0].output.value;
    expect(value.contact).toBe("<PERSON_1>");
    expect(value.tier).toBe(2);
  });

  it("shares one token across message and tool result", async () => {
    const out = await build().transformParams({
      params: {
        prompt: [
          ...userPrompt("Who is Holly MacNeish?"),
          {
            role: "tool",
            content: [
              { type: "tool-result", toolCallId: "c1", toolName: "crm",
                output: { type: "text", value: "Holly MacNeish, tier 2" } },
            ],
          },
        ],
      },
    });
    expect((out.prompt as any)[0].content[0].text).toContain("<PERSON_1>");
    expect((out.prompt as any)[1].content[0].output.value).toContain("<PERSON_1>");
  });

  it("strips our providerOptions namespace before the provider sees it", async () => {
    const out = await build().transformParams({
      params: {
        prompt: userPrompt("Holly MacNeish"),
        providerOptions: { ...sessionOptions("s1"), anthropic: { keep: "me" } },
      },
    });
    expect(out.providerOptions).not.toHaveProperty(PROVIDER_OPTIONS_KEY);
    expect(out.providerOptions).toHaveProperty("anthropic");
  });

  it("keeps one person on one token across turns in a session", async () => {
    const mw = build();
    const opts = { providerOptions: sessionOptions("chat-1") };
    await mw.transformParams({ params: { prompt: userPrompt("Holly MacNeish here"), ...opts } });
    const second = await mw.transformParams({
      params: { prompt: userPrompt("Thanks Holly, and hello Doug McFarlane"), ...opts },
    });
    const text = (second.prompt as any)[0].content[0].text;
    expect(text).toContain("<PERSON_1>");   // still Holly
    expect(text).toContain("<PERSON_2>");   // Doug numbers above her
  });

  it("keeps separate sessions apart", async () => {
    const mw = build();
    await mw.transformParams({
      params: { prompt: userPrompt("Holly MacNeish"), providerOptions: sessionOptions("a") },
    });
    const other = await mw.transformParams({
      params: { prompt: userPrompt("Doug McFarlane"), providerOptions: sessionOptions("b") },
    });
    // Session b never saw Holly, so its first person is PERSON_1.
    expect((other.prompt as any)[0].content[0].text).toBe("<PERSON_1>");
  });

  it("fails closed when detection is unavailable", async () => {
    const broken = createPiiMiddleware({
      analyzer: {
        async analyze() { throw new Error("analyzer down"); },
        async supportedEntities() { return ["PERSON"]; },
      },
      policy,
    });
    await expect(
      broken.transformParams({ params: { prompt: userPrompt("Holly MacNeish") } }),
    ).rejects.toThrow(/analyzer down/);
  });
});

describe("wrapGenerate", () => {
  it("restores text and tool-call arguments", async () => {
    const mw = build();
    const params = await mw.transformParams({
      params: { prompt: userPrompt("Email holly@acme.com about Holly MacNeish") },
    });
    const result = await mw.wrapGenerate({
      params,
      doGenerate: async () => ({
        content: [
          { type: "text", text: "Emailing <PERSON_1>." },
          // A tool call the model emits: `input` is a JSON *string* here.
          { type: "tool-call", toolCallId: "c1", toolName: "send",
            input: JSON.stringify({ to: "<EMAIL_1>" }) },
        ],
      }),
    });
    const content = result.content as any[];
    expect(content[0].text).toBe("Emailing Holly MacNeish.");
    expect(JSON.parse(content[1].input).to).toBe("holly@acme.com");
  });
});

describe("wrapStream", () => {
  async function collect(stream: ReadableStream<unknown>) {
    const out: any[] = [];
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out.push(value);
    }
    return out;
  }

  it("restores a placeholder split across several deltas", async () => {
    const mw = build();
    const params = await mw.transformParams({
      params: { prompt: userPrompt("Who is Holly MacNeish?") },
    });
    // The shape a real model produces: one token per delta.
    const fragments = ["It is ", "<", "PERSON", "_1", ">", " indeed."];
    const result = await mw.wrapStream({
      params,
      doStream: async () => ({
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: "text-start", id: "t1" });
            for (const delta of fragments) c.enqueue({ type: "text-delta", id: "t1", delta });
            c.enqueue({ type: "text-end", id: "t1" });
            c.enqueue({ type: "finish", finishReason: { unified: "stop" } });
            c.close();
          },
        }),
      }),
    });

    const parts = await collect(result.stream as ReadableStream<unknown>);
    const text = parts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("");
    expect(text).toBe("It is Holly MacNeish indeed.");
    expect(text).not.toContain("PERSON_1");
    expect(parts.at(-1)?.type).toBe("finish");
  });

  it("keeps non-text parts and their ordering", async () => {
    const mw = build();
    const params = await mw.transformParams({ params: { prompt: userPrompt("Holly MacNeish") } });
    const result = await mw.wrapStream({
      params,
      doStream: async () => ({
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: "stream-start", warnings: [] });
            c.enqueue({ type: "text-start", id: "t1" });
            c.enqueue({ type: "text-delta", id: "t1", delta: "<PERSON_1>" });
            c.enqueue({ type: "text-end", id: "t1" });
            c.close();
          },
        }),
      }),
    });
    const parts = await collect(result.stream as ReadableStream<unknown>);
    expect(parts[0].type).toBe("stream-start");
    expect(parts.map((p) => p.type)).toContain("text-end");
    expect(parts.filter((p) => p.type === "text-delta").map((p) => p.delta).join(""))
      .toBe("Holly MacNeish");
  });
});
