/**
 * PII redaction as Vercel AI SDK middleware.
 *
 * Wrap a model once and every call through it is redacted — no per-call code,
 * which is the whole point. One middleware covers every provider the framework
 * has, because it sits above the provider layer rather than inside any of them.
 */

import {
  defaultPolicy,
  PresidioAnalyzer,
  Redactor,
  type Analyzer,
  type Finding,
  type Policy,
} from "@gateway-patterns/core";
import type {
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4Middleware,
  LanguageModelV4StreamResult,
} from "@ai-sdk/provider";
import { promptTextSlots } from "./prompt.js";
import { rehydrateContent, rehydrateStream } from "./stream.js";
import { MemoryTokenStore, type TokenStore } from "./store.js";

/** Namespace for our own `providerOptions`, stripped before the call goes out. */
export const PROVIDER_OPTIONS_KEY = "piiRedaction";

export interface PiiMiddlewareOptions {
  /** Detection backend. Defaults to a Presidio analyzer at `analyzerUrl`. */
  analyzer?: Analyzer;
  /** Where the analyzer lives, when one is not supplied. */
  analyzerUrl?: string;
  /**
   * Policy to apply. A function is re-read per call, so policy edits take
   * effect without rebuilding the middleware.
   */
  policy?: Policy | (() => Policy | Promise<Policy>);
  /** Where session token maps live. See ADR-005 — in-memory by default. */
  store?: TokenStore;
  /** Restore real values in the model's output. Off means the caller sees tokens. */
  rehydrate?: boolean;
  /** Called when redaction fails. Throwing here fails the request closed. */
  onError?: (err: unknown) => void;
}

interface CallState {
  mapping: Record<string, string>;
  sessionId: string | null;
}

type Params = LanguageModelV4CallOptions;

function readSessionId(params: Params): string | null {
  const ours = params.providerOptions?.[PROVIDER_OPTIONS_KEY] as
    | { sessionId?: unknown }
    | undefined;
  return typeof ours?.sessionId === "string" ? ours.sessionId : null;
}

/**
 * Our namespace must not reach the provider — `providerOptions` is forwarded
 * verbatim, and an unknown key is at best ignored and at worst rejected.
 */
function stripOurOptions(params: Params): Params {
  if (!params.providerOptions || !(PROVIDER_OPTIONS_KEY in params.providerOptions)) {
    return params;
  }
  const { [PROVIDER_OPTIONS_KEY]: _ours, ...rest } = params.providerOptions;
  return { ...params, providerOptions: rest };
}

export function createPiiMiddleware(options: PiiMiddlewareOptions = {}): LanguageModelV4Middleware {
  const analyzer = options.analyzer ?? new PresidioAnalyzer(options.analyzerUrl);
  const store = options.store ?? new MemoryTokenStore();
  const shouldRehydrate = options.rehydrate ?? true;

  let cachedPolicy: Policy | null = null;
  const resolvePolicy = async (): Promise<Policy> => {
    if (typeof options.policy === "function") return options.policy();
    if (options.policy) return options.policy;
    if (!cachedPolicy) cachedPolicy = defaultPolicy(await analyzer.supportedEntities("en"));
    return cachedPolicy;
  };

  /**
   * `wrapGenerate` and `wrapStream` receive the object `transformParams`
   * returned, so keying on its identity carries the token map between the two
   * without instance state that concurrent calls would trample.
   */
  const stateByParams = new WeakMap<object, CallState>();

  const middleware = {
    specificationVersion: "v4" as const,

    async transformParams({ params }: { params: Params }): Promise<Params> {
      const slots = promptTextSlots(params.prompt);
      const sessionId = readSessionId(params);
      if (!slots.length) return stripOurOptions(params);

      try {
        const policy = await resolvePolicy();
        const seed = sessionId ? await store.get(sessionId) : {};
        const redactor = new Redactor(policy, { seed });

        // One redactor across every slot, so a name in the system prompt and
        // the same name in a tool result share a token.
        const texts = slots.map((s) => s.read());
        const findings: Finding[][] = await Promise.all(
          texts.map((t) => redactor.analyze(analyzer, t)),
        );
        const docs = texts.map((text, i) => ({ text, findings: findings[i]! }));
        redactor.assign(docs);
        docs.forEach((doc, i) => slots[i]!.write(redactor.splice(doc.text, doc.findings).text));

        const mapping = redactor.sessionMapping;
        if (sessionId) await store.merge(sessionId, redactor.mapping);

        const out = stripOurOptions(params);
        stateByParams.set(out as object, { mapping, sessionId });
        return out;
      } catch (err) {
        // Fail closed by default: an unavailable analyzer must not silently
        // become an unredacted request.
        if (options.onError) {
          options.onError(err);
          return stripOurOptions(params);
        }
        throw err;
      }
    },

    async wrapGenerate({
      doGenerate,
      params,
    }: {
      doGenerate: () => PromiseLike<LanguageModelV4GenerateResult>;
      params: Params;
    }): Promise<LanguageModelV4GenerateResult> {
      const result = await doGenerate();
      if (!shouldRehydrate) return result;
      const mapping = await resolveMapping(params);
      if (!Object.keys(mapping).length) return result;
      return {
        ...result,
        content: rehydrateContent(result.content, mapping) as typeof result.content,
      };
    },

    async wrapStream({
      doStream,
      params,
    }: {
      doStream: () => PromiseLike<LanguageModelV4StreamResult>;
      params: Params;
    }): Promise<LanguageModelV4StreamResult> {
      const result = await doStream();
      if (!shouldRehydrate) return result;
      const mapping = await resolveMapping(params);
      if (!Object.keys(mapping).length) return result;
      return {
        ...result,
        stream: result.stream.pipeThrough(
          rehydrateStream(mapping),
        ) as typeof result.stream,
      };
    },
  };

  /** Prefer the map built this call; fall back to the session if we lost it. */
  async function resolveMapping(params: Params): Promise<Record<string, string>> {
    const state = stateByParams.get(params as object);
    if (state) return state.mapping;
    const sessionId = readSessionId(params);
    return sessionId ? store.get(sessionId) : {};
  }

  return middleware;
}

/** Convenience for the common call shape: `{ providerOptions: sessionOptions(id) }`. */
export function sessionOptions(sessionId: string): Record<string, Record<string, string>> {
  return { [PROVIDER_OPTIONS_KEY]: { sessionId } };
}
