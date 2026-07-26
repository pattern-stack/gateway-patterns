/**
 * The redaction pipeline: detect, resolve, splice.
 *
 * Detection is delegated to a Presidio analyzer over HTTP. Everything after
 * that — grouping mentions into entities, recovering missed ones, and rewriting
 * the text — happens here, because Presidio's anonymizer can only apply one
 * replacement per entity *type*, and we need one per *entity*.
 */
import { PersonName } from "./resolve.js";
import { type EntityRule, type Finding, type Policy, type RedactResult, type ResolvedGroup } from "./types.js";
/** Detects PII spans. Any implementation returning Findings will do. */
export interface Analyzer {
    analyze(text: string, opts: {
        language: string;
        entities: string[];
        scoreThreshold: number;
    }): Promise<Finding[]>;
    supportedEntities(language: string): Promise<string[]>;
}
/**
 * Presidio happily reports overlapping spans — an address is both EMAIL_ADDRESS
 * and URL. Keep the strongest claim on any given stretch of text: highest score
 * first, longest span as the tiebreak.
 */
export declare function resolveOverlaps(findings: Finding[]): Finding[];
/** One real-world entity, and every surface form the text used for it. */
export declare class Group {
    readonly entityType: string;
    readonly firstIndex: number;
    readonly variants: string[];
    readonly names: PersonName[];
    readonly reasons: string[];
    token: string;
    constructor(entityType: string, firstIndex: number);
    add(raw: string, name?: PersonName, reason?: string): void;
    /** Rehydrate to the most complete form seen — "Holly MacNeish" beats "Holly". */
    get canonical(): string;
}
type Doc = {
    text: string;
    findings: Finding[];
};
/**
 * Rewrites findings, assigning one stable token per resolved entity.
 *
 * The registry spans the whole batch, not one string, so a person named in the
 * first message keeps the same token in the tenth — and so do the three other
 * ways the text spelled their name.
 */
export declare class Redactor {
    readonly policy: Policy;
    groups: Group[];
    mapping: Record<string, string>;
    private readonly owner;
    constructor(policy: Policy);
    get active(): Record<string, EntityRule>;
    /**
     * Detection only. Split from splicing so a batch can analyze every message
     * concurrently but still assign tokens in a deterministic order.
     */
    analyze(analyzer: Analyzer, text: string): Promise<Finding[]>;
    /**
     * Group every mention across every document, then number the groups.
     *
     * Runs before any splicing because a bare "Holly" can only be judged
     * ambiguous once all the full names in the text are known.
     */
    assign(docs: Doc[]): void;
    /**
     * Catch mentions the NER missed.
     *
     * Presidio tags "Douglas McFarlane" confidently but drops a bare "Holly" in
     * "Thanks Holly." — leaving a real name in the outbound text. Once a name is
     * known to belong to someone in this document, every other occurrence of it
     * is safe to redact, because the string has already been proven to be a name.
     */
    private propagate;
    private replacement;
    /**
     * Walk the spans once, left to right, splicing replacements in. Doing the
     * surgery here rather than in Presidio is what allows a per-occurrence token;
     * the anonymizer only supports one replacement per entity type.
     */
    splice(text: string, findings: Finding[]): RedactResult;
    /** Groups worth showing: anything merged, plus every person. */
    get resolved(): ResolvedGroup[];
    /** Convenience for the single-string case. */
    run(analyzer: Analyzer, text: string): Promise<RedactResult>;
}
export {};
