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
 * Rehydrate an SSE stream without buffering the whole response.
 *
 * A token can straddle a chunk boundary — "<PERS" arrives, then "ON_1>" — so a
 * naive per-chunk replace would miss it. Holding back a tail slightly longer
 * than the longest token guarantees any complete token is seen intact, while
 * still emitting the rest immediately.
 */
export function streamingRehydrator(mapping: Record<string, string>) {
  const keep = Math.max(0, ...Object.keys(mapping).map((t) => t.length)) + 8;
  let buf = "";
  return function feed(chunk: string, last = false): string {
    buf += chunk;
    if (last) {
      const [out] = rehydrate(buf, mapping);
      buf = "";
      return out;
    }
    if (buf.length <= keep) return "";
    const emit = buf.slice(0, -keep);
    buf = buf.slice(-keep);
    return rehydrate(emit, mapping)[0];
  };
}
