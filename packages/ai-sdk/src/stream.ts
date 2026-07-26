/**
 * Restoring real values in a V4 stream.
 *
 * The stream carries no complete text parts — text arrives only as
 * `text-start` / `text-delta` / `text-end`, correlated by `id`. A placeholder
 * like `<PERSON_1>` can therefore be split across several deltas, and a
 * per-chunk replace would never see it whole.
 *
 * So deltas are buffered per `id`, and only the portion that cannot still be
 * the prefix of a token is released. The tail is flushed when that id ends, or
 * when the stream does.
 */

import { rehydrate } from "@gateway-patterns/core";

interface Part {
  type?: string;
  id?: string;
  delta?: string;
  input?: unknown;
  result?: unknown;
  [k: string]: unknown;
}

const DELTA_PARTS = new Set(["text-delta", "reasoning-delta", "tool-input-delta"]);
const END_PARTS: Record<string, string> = {
  "text-end": "text-delta",
  "reasoning-end": "reasoning-delta",
  "tool-input-end": "tool-input-delta",
};

/**
 * Rewrites tool-call arguments in place.
 *
 * On the result side `input` is a *stringified* JSON object, so the whole
 * string is a valid replacement target — no parsing needed, and none wanted:
 * re-serialising would reorder keys and churn the payload the tool receives.
 */
function restoreToolCall(part: Part, mapping: Record<string, string>): void {
  if (typeof part.input === "string") {
    part.input = rehydrate(part.input, mapping)[0];
  }
}

function restoreJsonValue(value: unknown, mapping: Record<string, string>): unknown {
  if (typeof value === "string") return rehydrate(value, mapping)[0];
  if (Array.isArray(value)) return value.map((v) => restoreJsonValue(v, mapping));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = restoreJsonValue(v, mapping);
    return out;
  }
  return value;
}

/**
 * A TransformStream that restores real values as parts flow through.
 *
 * `keep` is the longest token plus slack: hold back at least that much and any
 * complete token is guaranteed to have been seen intact.
 */
export function rehydrateStream(
  mapping: Record<string, string>,
): TransformStream<unknown, unknown> {
  const longest = Math.max(0, ...Object.keys(mapping).map((t) => t.length));
  const keep = longest + 8;
  const pending = new Map<string, string>();

  const emitFor = (
    part: Part,
    controller: TransformStreamDefaultController<unknown>,
    text: string,
  ): void => {
    if (!text) return;
    controller.enqueue({ ...part, delta: rehydrate(text, mapping)[0] });
  };

  return new TransformStream<unknown, unknown>({
    transform(chunk, controller) {
      const part = chunk as Part;

      if (!Object.keys(mapping).length) {
        controller.enqueue(chunk);
        return;
      }

      if (part.type && DELTA_PARTS.has(part.type) && typeof part.delta === "string") {
        const id = part.id ?? "";
        const buffered = (pending.get(id) ?? "") + part.delta;
        if (buffered.length <= keep) {
          // Everything so far could still be the start of a token — hold it.
          pending.set(id, buffered);
          return;
        }
        pending.set(id, buffered.slice(-keep));
        emitFor(part, controller, buffered.slice(0, -keep));
        return;
      }

      // An id is closing: release whatever is still held for it, in order,
      // before the terminator itself goes out.
      if (part.type && part.type in END_PARTS) {
        const id = part.id ?? "";
        const tail = pending.get(id);
        if (tail) {
          pending.delete(id);
          controller.enqueue({
            type: END_PARTS[part.type],
            id,
            delta: rehydrate(tail, mapping)[0],
          });
        }
        controller.enqueue(chunk);
        return;
      }

      if (part.type === "tool-call") {
        restoreToolCall(part, mapping);
        controller.enqueue(part);
        return;
      }

      if (part.type === "tool-result" && part.result !== undefined) {
        controller.enqueue({ ...part, result: restoreJsonValue(part.result, mapping) });
        return;
      }

      controller.enqueue(chunk);
    },

    flush(controller) {
      // A stream that ends without its end-parts still owes the caller its text.
      for (const [id, tail] of pending) {
        if (!tail) continue;
        controller.enqueue({ type: "text-delta", id, delta: rehydrate(tail, mapping)[0] });
      }
      pending.clear();
    },
  });
}

/** Restores real values in a non-streaming result's content array. */
export function rehydrateContent(
  content: unknown,
  mapping: Record<string, string>,
): unknown {
  if (!Array.isArray(content) || !Object.keys(mapping).length) return content;
  return content.map((raw) => {
    const part = { ...(raw as Part) };
    if (part.type === "text" || part.type === "reasoning") {
      if (typeof part.text === "string") part.text = rehydrate(part.text as string, mapping)[0];
    } else if (part.type === "tool-call") {
      restoreToolCall(part, mapping);
    } else if (part.type === "tool-result" && part.result !== undefined) {
      part.result = restoreJsonValue(part.result, mapping);
    }
    return part;
  });
}
