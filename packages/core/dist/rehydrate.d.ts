/** Restoring real values, on both sides of the wire. */
/**
 * Put the real values back. Longest token first, so <PERSON_10> is not
 * corrupted by an earlier match on <PERSON_1>.
 */
export declare function rehydrate(text: string, mapping: Record<string, string>): [string, number];
/**
 * Tokens as they appear inside a JSON *string* on the wire.
 *
 * Go's encoding/json HTML-escapes by default, so a Go upstream emits
 * `<PERSON_1>` rather than `<PERSON_1>`. Anything matching against raw
 * response text — SSE chunks especially — has to look for both forms.
 */
export declare function escapedMapping(mapping: Record<string, string>): Record<string, string>;
/**
 * Walk a decoded JSON document, restoring every string leaf.
 *
 * Operating on the parsed structure rather than the serialized text sidesteps
 * escaping entirely, and it reaches tool-call arguments — which are strings
 * nested inside the message — without any special handling.
 */
export declare function rehydrateJson(value: unknown, mapping: Record<string, string>): [unknown, number];
/**
 * Rehydrate an SSE stream without buffering the whole response.
 *
 * A token can straddle a chunk boundary — "<PERS" arrives, then "ON_1>" — so a
 * naive per-chunk replace would miss it. Holding back a tail slightly longer
 * than the longest token guarantees any complete token is seen intact, while
 * still emitting the rest immediately.
 */
export declare function streamingRehydrator(mapping: Record<string, string>): (chunk: string, last?: boolean) => string;
