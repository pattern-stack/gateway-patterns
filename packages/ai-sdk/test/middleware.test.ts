/**
 * The middleware against the real ai@7 types and a stub model.
 *
 * These are typechecked, not merely executed — `tsconfig.check.json` includes
 * this directory precisely because vitest strips types without checking them,
 * so a type annotation in a test file otherwise proves nothing.
 */

import { wrapLanguageModel, type LanguageModelMiddleware } from "ai";
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4Prompt,
  LanguageModelV4StreamResult,
} from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { defaultPolicy, type Analyzer, type Finding } from "@gateway-patterns/core";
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
const build = (store = new MemoryTokenStore()) => createPiiMiddleware({ analyzer, policy, store });

/** Never dereferenced — the middleware only forwards it. */
const model = null as unknown as LanguageModelV4;

function userPrompt(text: string): LanguageModelV4Prompt {
  return [{ role: "user", content: [{ type: "text", text }] }];
}

function callOptions(
  prompt: LanguageModelV4Prompt,
  extra: Partial<LanguageModelV4CallOptions> = {},
): LanguageModelV4CallOptions {
  return { prompt, ...extra };
}

/** Each hook is optional on the middleware type; unwrap once, loudly. */
function hooks(mw: LanguageModelMiddleware) {
  const { transformParams, wrapGenerate, wrapStream } = mw;
  if (!transformParams || !wrapGenerate || !wrapStream) throw new Error("missing hook");
  const unused = async (): Promise<never> => {
    throw new Error("unused");
  };
  return {
    transform: (params: LanguageModelV4CallOptions) =>
      transformParams({ params, type: "generate", model }),
    generate: (params: LanguageModelV4CallOptions, result: LanguageModelV4GenerateResult) =>
      wrapGenerate({ params, model, doGenerate: async () => result, doStream: unused }),
    stream: (params: LanguageModelV4CallOptions, result: LanguageModelV4StreamResult) =>
      wrapStream({ params, model, doStream: async () => result, doGenerate: unused }),
  };
}

/** Text of the nth message, whichever shape it takes. */
function textOf(prompt: LanguageModelV4Prompt, i = 0): string {
  const message = prompt[i];
  if (!message) return "";
  if (message.role === "system") return message.content;
  const part = message.content[0];
  return part && part.type === "text" ? part.text : "";
}

/** The output of the first tool-result part in the nth message. */
function toolOutput(prompt: LanguageModelV4Prompt, i: number) {
  const message = prompt[i];
  if (!message || message.role !== "tool") return undefined;
  const part = message.content[0];
  return part && part.type === "tool-result" ? part.output : undefined;
}

const generateResult = (content: unknown[]): LanguageModelV4GenerateResult =>
  ({
    content,
    finishReason: { unified: "stop", raw: "stop" },
    usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
    warnings: [],
  }) as unknown as LanguageModelV4GenerateResult;

const streamOf = (parts: unknown[]): LanguageModelV4StreamResult =>
  ({
    stream: new ReadableStream({
      start(c) {
        for (const p of parts) c.enqueue(p);
        c.close();
      },
    }),
  }) as unknown as LanguageModelV4StreamResult;

async function collect(stream: ReadableStream<unknown>) {
  const out: Record<string, unknown>[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out.push(value as Record<string, unknown>);
  }
  return out;
}

describe("type compatibility with ai@7", () => {
  it("satisfies LanguageModelMiddleware", () => {
    // The annotation is the assertion, and it is now actually checked.
    const mw: LanguageModelMiddleware = build();
    expect(mw.transformParams).toBeTypeOf("function");
  });

  it("is accepted by wrapLanguageModel", () => {
    const stub = {
      specificationVersion: "v4",
      provider: "stub",
      modelId: "stub",
    } as unknown as LanguageModelV4;
    expect(wrapLanguageModel({ model: stub, middleware: build() }).modelId).toBe("stub");
  });
});

describe("transformParams", () => {
  it("redacts user text", async () => {
    const out = await hooks(build()).transform(
      callOptions(userPrompt("Call Holly MacNeish about the renewal.")),
    );
    expect(textOf(out.prompt)).toBe("Call <PERSON_1> about the renewal.");
  });

  it("redacts the system message, which is a bare string not parts", async () => {
    const out = await hooks(build()).transform(
      callOptions([
        { role: "system", content: "You assist Doug McFarlane." },
        ...userPrompt("hello"),
      ]),
    );
    expect(textOf(out.prompt)).toBe("You assist <PERSON_1>.");
  });

  it("redacts tool results — where PII enters an agent loop", async () => {
    const out = await hooks(build()).transform(
      callOptions([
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
      ]),
    );
    const output = toolOutput(out.prompt, 1);
    expect(output?.type === "json" ? output.value : null).toEqual({
      contact: "<PERSON_1>",
      tier: 2,
    });
  });

  it("shares one token across message and tool result", async () => {
    const out = await hooks(build()).transform(
      callOptions([
        ...userPrompt("Who is Holly MacNeish?"),
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "c1",
              toolName: "crm",
              output: { type: "text", value: "Holly MacNeish, tier 2" },
            },
          ],
        },
      ]),
    );
    expect(textOf(out.prompt)).toContain("<PERSON_1>");
    const output = toolOutput(out.prompt, 1);
    expect(output?.type === "text" ? output.value : "").toContain("<PERSON_1>");
  });

  it("strips our providerOptions namespace before the provider sees it", async () => {
    const out = await hooks(build()).transform(
      callOptions(userPrompt("Holly MacNeish"), {
        providerOptions: { ...sessionOptions("s1"), anthropic: { keep: "me" } },
      }),
    );
    expect(out.providerOptions).not.toHaveProperty(PROVIDER_OPTIONS_KEY);
    expect(out.providerOptions).toHaveProperty("anthropic");
  });

  it("keeps one person on one token across turns in a session", async () => {
    const h = hooks(build());
    const opts = { providerOptions: sessionOptions("chat-1") };
    await h.transform(callOptions(userPrompt("Holly MacNeish here"), opts));
    const second = await h.transform(
      callOptions(userPrompt("Thanks Holly, and hello Doug McFarlane"), opts),
    );
    const text = textOf(second.prompt);
    expect(text).toContain("<PERSON_1>"); // still Holly
    expect(text).toContain("<PERSON_2>"); // Doug numbers above her
  });

  it("keeps separate sessions apart", async () => {
    const h = hooks(build());
    await h.transform(
      callOptions(userPrompt("Holly MacNeish"), { providerOptions: sessionOptions("a") }),
    );
    const other = await h.transform(
      callOptions(userPrompt("Doug McFarlane"), { providerOptions: sessionOptions("b") }),
    );
    // Session b never saw Holly, so its first person is PERSON_1.
    expect(textOf(other.prompt)).toBe("<PERSON_1>");
  });

  it("fails closed when detection is unavailable", async () => {
    const broken = createPiiMiddleware({
      analyzer: {
        async analyze() {
          throw new Error("analyzer down");
        },
        async supportedEntities() {
          return ["PERSON"];
        },
      },
      policy,
    });
    await expect(hooks(broken).transform(callOptions(userPrompt("Holly MacNeish")))).rejects.toThrow(
      /analyzer down/,
    );
  });
});

describe("wrapGenerate", () => {
  it("restores text and tool-call arguments", async () => {
    const h = hooks(build());
    const params = await h.transform(
      callOptions(userPrompt("Email holly@acme.com about Holly MacNeish")),
    );
    const result = await h.generate(
      params,
      generateResult([
        { type: "text", text: "Emailing <PERSON_1>." },
        // Result-side `input` is a JSON *string*, unlike the prompt side where
        // the same field name holds a parsed object.
        {
          type: "tool-call",
          toolCallId: "c1",
          toolName: "send",
          input: JSON.stringify({ to: "<EMAIL_1>" }),
        },
      ]),
    );

    const text = result.content[0];
    const call = result.content[1];
    expect(text?.type === "text" ? text.text : "").toBe("Emailing Holly MacNeish.");
    expect(JSON.parse(call?.type === "tool-call" ? call.input : "{}").to).toBe("holly@acme.com");
  });
});

describe("wrapStream", () => {
  it("restores a placeholder split across several deltas", async () => {
    const h = hooks(build());
    const params = await h.transform(callOptions(userPrompt("Who is Holly MacNeish?")));
    // The shape a real model produces: one token per delta.
    const fragments = ["It is ", "<", "PERSON", "_1", ">", " indeed."];
    const result = await h.stream(
      params,
      streamOf([
        { type: "text-start", id: "t1" },
        ...fragments.map((delta) => ({ type: "text-delta", id: "t1", delta })),
        { type: "text-end", id: "t1" },
        { type: "finish", finishReason: { unified: "stop" } },
      ]),
    );

    const parts = await collect(result.stream);
    const text = parts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("");
    expect(text).toBe("It is Holly MacNeish indeed.");
    expect(text).not.toContain("PERSON_1");
    expect(parts.at(-1)?.type).toBe("finish");
  });

  it("keeps non-text parts and their ordering", async () => {
    const h = hooks(build());
    const params = await h.transform(callOptions(userPrompt("Holly MacNeish")));
    const result = await h.stream(
      params,
      streamOf([
        { type: "stream-start", warnings: [] },
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "<PERSON_1>" },
        { type: "text-end", id: "t1" },
      ]),
    );
    const parts = await collect(result.stream);
    expect(parts[0]?.type).toBe("stream-start");
    expect(parts.map((p) => p.type)).toContain("text-end");
    expect(
      parts
        .filter((p) => p.type === "text-delta")
        .map((p) => p.delta)
        .join(""),
    ).toBe("Holly MacNeish");
  });
});
