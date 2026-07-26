/** Restoring real values, on both sides of the wire. */

/**
 * Put the real values back. Longest token first, so <PERSON_10> is not
 * corrupted by an earlier match on <PERSON_1>.
 */
export function rehydrate(text: string, mapping: Record<string, string>): [string, number] {
  let restored = 0;
  let out = text;
  for (const token of Object.keys(mapping).sort((a, b) => b.length - a.length)) {
    if (!out.includes(token)) continue;
    restored += out.split(token).length - 1;
    out = out.split(token).join(mapping[token]!);
  }
  return [out, restored];
}

/**
 * Tokens as they appear inside a JSON *string* on the wire.
 *
 * Go's encoding/json HTML-escapes by default, so a Go upstream emits
 * `<PERSON_1>` rather than `<PERSON_1>`. Anything matching against raw
 * response text — SSE chunks especially — has to look for both forms.
 */
export function escapedMapping(mapping: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = { ...mapping };
  for (const [token, value] of Object.entries(mapping)) {
    const esc = token.replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
    if (esc !== token) {
      // The replacement is embedded in JSON too, so it must be re-escaped.
      out[esc] = JSON.stringify(value).slice(1, -1);
    }
  }
  return out;
}

/**
 * Walk a decoded JSON document, restoring every string leaf.
 *
 * Operating on the parsed structure rather than the serialized text sidesteps
 * escaping entirely, and it reaches tool-call arguments — which are strings
 * nested inside the message — without any special handling.
 */
export function rehydrateJson(value: unknown, mapping: Record<string, string>): [unknown, number] {
  if (typeof value === "string") return rehydrate(value, mapping);
  if (Array.isArray(value)) {
    let total = 0;
    const items = value.map((item) => {
      const [next, n] = rehydrateJson(item, mapping);
      total += n;
      return next;
    });
    return [items, total];
  }
  if (value && typeof value === "object") {
    let total = 0;
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      const [next, n] = rehydrateJson(val, mapping);
      out[key] = next;
      total += n;
    }
    return [out, total];
  }
  return [value, 0];
}

/**
 * Rehydrate a Server-Sent Events stream of chat completions.
 *
 * A rolling buffer over the raw text does not work here, and the reason is
 * worth stating: a model emits "<", "PERSON", "_1", ">" as *separate* deltas,
 * so a placeholder arrives fragmented across distinct SSE events with framing
 * between the pieces. The token's characters are never contiguous in the byte
 * stream, so no amount of look-behind on raw text can reassemble it.
 *
 * The fix is to work at the level the tokens actually live at: parse events,
 * accumulate the content deltas into one logical string, and only release the
 * part that cannot still be the prefix of a placeholder. Everything that is not
 * a content delta — role, finish_reason, usage, [DONE] — passes through
 * untouched, after any pending content is flushed so ordering is preserved.
 */
export function sseRehydrator(mapping: Record<string, string>) {
  const longest = Math.max(0, ...Object.keys(mapping).map((t) => t.length));
  const keep = longest + 8;

  let raw = "";       // bytes not yet forming a complete event
  let pending = "";   // content released by the model but not yet by us
  let template: Record<string, unknown> | null = null;

  /** Re-emit accumulated content as an event shaped like the ones we received. */
  function emitContent(text: string): string {
    if (!text || !template) return "";
    const evt = structuredClone(template) as {
      choices?: { delta?: Record<string, unknown> }[];
    };
    const choice = evt.choices?.[0];
    if (!choice?.delta) return "";
    choice.delta = { content: text };
    return `data: ${JSON.stringify(evt)}\n\n`;
  }

  function flush(): string {
    if (!pending) return "";
    const [out] = rehydrate(pending, mapping);
    pending = "";
    return emitContent(out);
  }

  function handle(block: string): string {
    const line = block.split("\n").find((l) => l.startsWith("data:"));
    if (!line) return `${block}\n\n`;
    const payload = line.slice(5).trim();

    if (payload === "[DONE]") return flush() + `${block}\n\n`;

    let evt: { choices?: { delta?: { content?: unknown } }[] };
    try {
      evt = JSON.parse(payload);
    } catch {
      return flush() + `${block}\n\n`; // not ours to interpret
    }

    const delta = evt.choices?.[0]?.delta;
    const content = typeof delta?.content === "string" ? delta.content : null;

    // Anything that is not purely a content delta (finish_reason, usage, a
    // reasoning trace) must not overtake buffered content.
    if (content === null || content === "") {
      const keys = Object.keys(delta ?? {});
      const onlyEmptyContent = keys.length === 1 && keys[0] === "content";
      return onlyEmptyContent ? "" : flush() + `${block}\n\n`;
    }

    template = evt as Record<string, unknown>;
    pending += content;
    if (pending.length <= keep) return "";

    const safe = pending.slice(0, -keep);
    pending = pending.slice(-keep);
    return emitContent(rehydrate(safe, mapping)[0]);
  }

  return function feed(chunk: string, last = false): string {
    raw += chunk;
    let out = "";
    let idx: number;
    while ((idx = raw.indexOf("\n\n")) !== -1) {
      const block = raw.slice(0, idx);
      raw = raw.slice(idx + 2);
      if (block.trim()) out += handle(block);
    }
    if (last) {
      if (raw.trim()) out += handle(raw.trim());
      raw = "";
      out += flush();
    }
    return out;
  };
}

/** @deprecated Raw-text buffering cannot span SSE event boundaries — see sseRehydrator. */
export const streamingRehydrator = sseRehydrator;
