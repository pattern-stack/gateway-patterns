/**
 * Entity resolution for redaction tokens.
 *
 * Presidio reports every *mention*. A transcript calls the same person "Holly
 * MacNeish", "Holly McNeish", "H. MacNeish" and "Holly", and naive per-string
 * tokenisation turns one contact into four. Downstream CRM extraction then
 * produces four records.
 *
 * This module decides when two mentions are the same entity. It is deliberately
 * conservative: over-merging silently fuses two real people into one record,
 * which is far harder to detect after the fact than under-merging. Every merge
 * records the rule that caused it so the decision stays auditable.
 */
export declare const HONORIFICS: Set<string>;
export declare const SUFFIXES: Set<string>;
export declare const AMBIGUOUS_NICKS: Set<string>;
export declare function givenForms(name: string): Set<string>;
/**
 * Slavic surnames inflect for gender — Petrov/Petrova, Kowalski/Kowalska are
 * typically two family members, not one person. Metaphone folds them, so block
 * the merge explicitly.
 */
export declare function genderedSurnamePair(a: string, b: string): boolean;
export declare function stripAccents(text: string): string;
export declare function normalize(text: string): string;
/** Metaphone collapses MacNeish / McNeish / Macneish onto one key. */
export declare function phonetic(word: string): string;
/** Jaro-Winkler, with the standard 0.7 boost threshold and 4-char prefix cap. */
export declare function similarity(a: string, b: string): number;
/** A parsed mention. `given`/`family` are best-effort — transcripts are messy. */
export declare class PersonName {
    readonly raw: string;
    readonly parts: string[];
    readonly normalized: string;
    readonly family: string;
    readonly given: string;
    readonly hasFamily: boolean;
    readonly familyKey: string;
    readonly givenKey: string;
    constructor(raw: string);
    /** A single token — "Holly" with no surname. */
    get isBare(): boolean;
    /**
     * Returns [compatible, qualifier] — the qualifier surfaces weaker merges in
     * the audit rather than hiding them behind a single boolean.
     */
    givenCompatible(other: PersonName): [boolean, string];
}
/** Returns the rule name if these are the same person, else null. */
export declare function matchPerson(candidate: PersonName, existing: PersonName): string | null;
/**
 * Given names that are also ordinary English words. Propagating these blindly
 * turns "the bill" into "<PERSON_3>", so they are only matched when they are
 * not sitting at a sentence start — where capitalisation proves nothing.
 */
export declare const WORD_NAMES: Set<string>;
export interface PropagationPattern {
    pattern: RegExp;
    risky: boolean;
}
/**
 * Regexes for every way a resolved name might reappear, plus a flag marking the
 * risky bare-word ones. Multi-token names are safe anywhere; a lone given name
 * needs more care.
 */
export declare function propagationPatterns(variants: readonly string[]): PropagationPattern[];
export declare function sentenceInitial(text: string, start: number): boolean;
/**
 * North-American-friendly: compare the last 10 digits, so +1 (416) 555-0142 and
 * 416-555-0142 are one number.
 */
export declare function phoneKey(raw: string): string;
export declare function emailKey(raw: string): string;
export declare function genericKey(entityType: string, raw: string): string;
