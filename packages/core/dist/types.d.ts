/** Policy shape and the defaults a fresh deployment starts from. */
export type OperatorType = "replace" | "redact" | "mask" | "hash" | "encrypt" | "keep" | "surrogate";
export interface Operator {
    type: OperatorType;
    new_value?: string;
    masking_char?: string;
    chars_to_mask?: number;
    from_end?: boolean;
    hash_type?: "sha256" | "sha512" | "md5";
    key?: string;
}
export interface EntityRule {
    enabled: boolean;
    /** Detections below this confidence are ignored. */
    threshold: number;
    operator: Operator;
}
export interface Policy {
    enabled: boolean;
    language: string;
    /**
     * Distinguish separate people as <PERSON_1>, <PERSON_2> rather than collapsing
     * every one of them to a single <PERSON>. Without this the model cannot tell
     * two individuals apart, and loses which phone belongs to whom.
     */
    pseudonymize: boolean;
    default_operator: Operator;
    entities: Record<string, EntityRule>;
    /** Reserved: policy scoping by data owner. Unused until per-org lands. */
    org?: string | null;
}
/** A span reported by the analyzer, or recovered by propagation. */
export interface Finding {
    entity_type: string;
    start: number;
    end: number;
    score: number;
    propagated?: boolean;
}
export interface RedactedEntity {
    entity_type: string;
    score: number;
    original: string;
    replacement: string;
}
export interface RedactResult {
    text: string;
    entities: RedactedEntity[];
    redacted: boolean;
}
export interface ResolvedGroup {
    token: string;
    entity_type: string;
    canonical: string;
    variants: string[];
    merged_by: string[];
}
/** Entities that are real identifiers and safe to redact aggressively. */
export declare const HIGH_VALUE: Set<string>;
/**
 * Entities that fire constantly on ordinary prose. Redacting these by default
 * destroys prompt utility for a marginal privacy gain, so they ship off.
 */
export declare const NOISY: Set<string>;
/**
 * Presidio's pattern recognisers score some formats low on their own — a bare
 * "416-555-0142" only reaches 0.4 because no surrounding context corroborates
 * it. For a guard, a missed identifier costs more than a false positive.
 */
export declare const LOW_CONFIDENCE_DEFAULTS: Record<string, number>;
/**
 * Per-entity placeholders, so a redacted prompt still tells the model what kind
 * of thing was removed — "<EMAIL>" leaves far more signal than "<REDACTED>".
 */
export declare const PLACEHOLDERS: Record<string, string>;
/**
 * Surrogate mode swaps real names for consistent fake ones. Models handle
 * natural names far better than bracket tokens when the task is relational
 * extraction — "did Alan Turner approve it" parses; "did <PERSON_1> approve it"
 * strains. Deliberately unremarkable and non-famous.
 */
export declare const SURROGATE_PEOPLE: string[];
export declare function placeholderLabel(entityType: string): string;
export declare function surrogateFor(entityType: string, n: number): string;
/** Seed a policy from whatever the analyzer actually supports. */
export declare function defaultPolicy(supportedEntities: readonly string[]): Policy;
