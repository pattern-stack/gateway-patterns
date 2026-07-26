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
import { doubleMetaphone } from "double-metaphone";
export const HONORIFICS = new Set([
    "mr", "mrs", "ms", "miss", "dr", "prof", "professor", "sir", "madam", "rev",
]);
export const SUFFIXES = new Set([
    "jr", "sr", "ii", "iii", "iv", "phd", "md", "esq",
]);
/**
 * Common English given-name variants. Every member of a row is interchangeable
 * with the others.
 */
const NICKNAMES = [
    ["douglas", "doug", "dougie"], ["robert", "bob", "bobby", "rob", "robbie"],
    ["william", "will", "bill", "billy", "willie"], ["richard", "rick", "dick", "richie", "rich"],
    ["james", "jim", "jimmy", "jamie"], ["john", "jack", "johnny", "jon"],
    ["michael", "mike", "mikey", "mick"], ["christopher", "chris", "topher"],
    ["matthew", "matt"], ["nicholas", "nick", "nicky"], ["anthony", "tony"],
    ["daniel", "dan", "danny"], ["joseph", "joe", "joey"], ["thomas", "tom", "tommy"],
    ["charles", "charlie", "chuck"], ["edward", "ed", "eddie", "ted", "teddy"],
    ["andrew", "andy", "drew"], ["benjamin", "ben", "benny"], ["samuel", "sam", "sammy"],
    ["alexander", "alex", "xander", "sandy"], ["timothy", "tim", "timmy"],
    ["kenneth", "ken", "kenny"], ["stephen", "steve", "steven", "stevie"],
    ["ronald", "ron", "ronnie"], ["donald", "don", "donnie"], ["gregory", "greg"],
    ["jeffrey", "jeff", "geoff", "geoffrey"], ["patrick", "pat", "paddy"],
    ["peter", "pete"], ["frederick", "fred", "freddie"], ["lawrence", "larry", "laurence"],
    ["raymond", "ray"], ["albert", "al", "bert"], ["eugene", "gene"],
    ["elizabeth", "liz", "beth", "betty", "eliza", "lizzie"],
    ["katherine", "kate", "katie", "kathy", "catherine", "cathy", "kat"],
    ["margaret", "maggie", "meg", "peggy", "marge"], ["jennifer", "jen", "jenny"],
    ["patricia", "pat", "patty", "trish"], ["deborah", "deb", "debbie"],
    ["barbara", "barb", "babs"], ["susan", "sue", "susie", "suzy"],
    ["rebecca", "becky", "becca"], ["stephanie", "steph"],
    ["christina", "christine", "chris", "tina"],
    ["samantha", "sam"], ["victoria", "vicky", "vicki", "tori"],
    ["alexandra", "alex", "sasha"], ["nicole", "nikki"], ["danielle", "dani"],
    ["michelle", "shelly"], ["kimberly", "kim"], ["cynthia", "cindy"],
    ["pamela", "pam"], ["theodore", "ted", "teddy"], ["vincent", "vince"],
    ["leonard", "len", "lenny"], ["gerald", "jerry"], ["harold", "harry", "hal"],
    ["walter", "walt"], ["francis", "frank", "frankie"], ["philip", "phil", "phillip"],
    ["holly", "hol"], ["jessica", "jess", "jessie"], ["amanda", "mandy"],
];
/**
 * A diminutive can expand more than one way — "Chris" is Christopher or
 * Christina, "Alex" is Alexander or Alexandra. Record every expansion rather
 * than letting row order silently pick one, and mark such merges as lower
 * confidence.
 */
const NICK_EXPANSIONS = new Map();
for (const row of NICKNAMES) {
    for (const name of row) {
        if (!NICK_EXPANSIONS.has(name))
            NICK_EXPANSIONS.set(name, new Set());
        NICK_EXPANSIONS.get(name).add(row[0]);
    }
}
export const AMBIGUOUS_NICKS = new Set([...NICK_EXPANSIONS].filter(([, e]) => e.size > 1).map(([n]) => n));
export function givenForms(name) {
    const forms = new Set(NICK_EXPANSIONS.get(name) ?? []);
    forms.add(name);
    return forms;
}
function intersects(a, b) {
    for (const v of a)
        if (b.has(v))
            return true;
    return false;
}
/**
 * Slavic surnames inflect for gender — Petrov/Petrova, Kowalski/Kowalska are
 * typically two family members, not one person. Metaphone folds them, so block
 * the merge explicitly.
 */
export function genderedSurnamePair(a, b) {
    if (a === b)
        return false;
    const [lo, hi] = a.length <= b.length ? [a, b] : [b, a];
    if (hi === `${lo}a`)
        return true;
    const skiSka = (lo.endsWith("ski") && hi.endsWith("ska")) || (lo.endsWith("ska") && hi.endsWith("ski"));
    return skiSka && lo.slice(0, -3) === hi.slice(0, -3);
}
const PUNCT = /[^\p{L}\p{N}\s]/gu;
const WS = /\s+/g;
export function stripAccents(text) {
    return text.normalize("NFKD").replace(/\p{M}/gu, "");
}
export function normalize(text) {
    return stripAccents(text)
        .toLowerCase()
        .replace(/'s\b/g, "")
        // Apostrophes bind rather than separate — O'Brien is one name, not two.
        // Every other punctuation mark becomes a space.
        .replace(/['’]/g, "")
        .replace(PUNCT, " ")
        .replace(WS, " ")
        .trim();
}
/** Metaphone collapses MacNeish / McNeish / Macneish onto one key. */
export function phonetic(word) {
    if (!word)
        return "";
    // Mac/Mc is the dominant Anglo-Celtic variant axis and metaphone does not
    // fold it on its own, so normalise the prefix first.
    const w = word.replace(/^mac(?=[a-z]{2})/, "mc");
    const [primary] = doubleMetaphone(w);
    return primary || w;
}
// --------------------------------------------------------------- similarity
function jaro(a, b) {
    if (a === b)
        return 1;
    const la = a.length;
    const lb = b.length;
    if (!la || !lb)
        return 0;
    const window = Math.max(0, Math.floor(Math.max(la, lb) / 2) - 1);
    const aMatched = new Array(la).fill(false);
    const bMatched = new Array(lb).fill(false);
    let matches = 0;
    for (let i = 0; i < la; i++) {
        const lo = Math.max(0, i - window);
        const hi = Math.min(i + window + 1, lb);
        for (let j = lo; j < hi; j++) {
            if (bMatched[j] || a[i] !== b[j])
                continue;
            aMatched[i] = true;
            bMatched[j] = true;
            matches++;
            break;
        }
    }
    if (!matches)
        return 0;
    let transpositions = 0;
    let k = 0;
    for (let i = 0; i < la; i++) {
        if (!aMatched[i])
            continue;
        while (!bMatched[k])
            k++;
        if (a[i] !== b[k])
            transpositions++;
        k++;
    }
    transpositions /= 2;
    return (matches / la + matches / lb + (matches - transpositions) / matches) / 3;
}
/** Jaro-Winkler, with the standard 0.7 boost threshold and 4-char prefix cap. */
export function similarity(a, b) {
    const score = jaro(a, b);
    if (score < 0.7)
        return score;
    let prefix = 0;
    const cap = Math.min(4, a.length, b.length);
    for (let i = 0; i < cap; i++) {
        if (a[i] !== b[i])
            break;
        prefix++;
    }
    return score + prefix * 0.1 * (1 - score);
}
// ------------------------------------------------------------------- people
/** A parsed mention. `given`/`family` are best-effort — transcripts are messy. */
export class PersonName {
    raw;
    parts;
    normalized;
    family;
    given;
    hasFamily;
    familyKey;
    givenKey;
    constructor(raw) {
        this.raw = raw;
        let norm = normalize(raw);
        // "MacNeish, Holly" -> "Holly MacNeish"
        const commaParts = raw.split(",");
        if (commaParts.length === 2) {
            const last = commaParts[0].trim();
            const first = commaParts[1].trim();
            if (first && last)
                norm = normalize(`${first} ${last}`);
        }
        this.parts = norm.split(" ").filter((p) => p && !HONORIFICS.has(p) && !SUFFIXES.has(p));
        this.normalized = this.parts.join(" ");
        this.family = this.parts.at(-1) ?? "";
        this.given = this.parts[0] ?? "";
        this.hasFamily = this.parts.length > 1;
        this.familyKey = phonetic(this.family);
        const expansions = [...givenForms(this.given)].sort();
        this.givenKey = expansions[0] ?? this.given;
    }
    /** A single token — "Holly" with no surname. */
    get isBare() {
        return this.parts.length === 1;
    }
    /**
     * Returns [compatible, qualifier] — the qualifier surfaces weaker merges in
     * the audit rather than hiding them behind a single boolean.
     */
    givenCompatible(other) {
        const a = this.given;
        const b = other.given;
        if (!a || !b)
            return [false, ""];
        if (a === b)
            return [true, ""];
        if (intersects(givenForms(a), givenForms(b))) {
            const weak = AMBIGUOUS_NICKS.has(a) || AMBIGUOUS_NICKS.has(b);
            return [true, weak ? "nickname-ambiguous" : "nickname"];
        }
        // "H." against "Holly"
        if (a.length === 1 || b.length === 1)
            return [a[0] === b[0], "initial"];
        if (similarity(a, b) >= 0.93)
            return [true, "given-fuzzy"];
        return [false, ""];
    }
}
/** Returns the rule name if these are the same person, else null. */
export function matchPerson(candidate, existing) {
    if (!candidate.parts.length || !existing.parts.length)
        return null;
    if (candidate.normalized === existing.normalized)
        return "exact";
    if (candidate.hasFamily && existing.hasFamily) {
        // A gendered inflection of the same root is two people, not one.
        if (genderedSurnamePair(candidate.family, existing.family))
            return null;
        const [ok, qualifier] = candidate.givenCompatible(existing);
        if (!ok)
            return null;
        let base;
        if (candidate.familyKey && candidate.familyKey === existing.familyKey) {
            base = "surname-phonetic";
        }
        else if (similarity(candidate.family, existing.family) >= 0.94) {
            base = "surname-fuzzy";
        }
        else {
            return null;
        }
        return qualifier ? `${base}+${qualifier}` : base;
    }
    // One side is a bare first name. Only safe when unambiguous across the whole
    // document, which the caller checks — here we just report candidacy.
    const bare = candidate.isBare ? candidate : existing;
    const full = candidate.isBare ? existing : candidate;
    if (bare.isBare && full.hasFamily) {
        if (intersects(givenForms(bare.parts[0]), givenForms(full.given)))
            return "bare-given";
    }
    return null;
}
// ------------------------------------------------- propagation of known names
/**
 * Given names that are also ordinary English words. Propagating these blindly
 * turns "the bill" into "<PERSON_3>", so they are only matched when they are
 * not sitting at a sentence start — where capitalisation proves nothing.
 */
export const WORD_NAMES = new Set([
    "bill", "mark", "grace", "holly", "art", "will", "may", "june", "rose",
    "faith", "hope", "dawn", "frank", "rich", "drew", "sunny", "summer", "autumn",
    "jack", "penny", "sue", "guy", "max", "ray", "gene", "van", "chase", "hunter",
    "carol", "joy", "pearl", "ruby", "olive", "wade", "miles", "buck", "earl",
]);
function escapeRegex(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
/**
 * Regexes for every way a resolved name might reappear, plus a flag marking the
 * risky bare-word ones. Multi-token names are safe anywhere; a lone given name
 * needs more care.
 */
export function propagationPatterns(variants) {
    const patterns = [];
    const seen = new Set();
    for (const variant of variants) {
        const norm = normalize(variant);
        const forms = new Set([variant.trim()]);
        const parts = norm.split(" ").filter((p) => p && !HONORIFICS.has(p) && !SUFFIXES.has(p));
        if (parts.length > 1)
            forms.add(parts[0]); // the given name on its own
        for (const form of forms) {
            const key = form.toLowerCase();
            if (!form || form.length < 3 || seen.has(key))
                continue;
            seen.add(key);
            const risky = !form.trim().includes(" ") && WORD_NAMES.has(key);
            patterns.push({
                pattern: new RegExp(`(?<!\\w)${escapeRegex(form)}(?!\\w)`, "gi"),
                risky,
            });
        }
    }
    return patterns;
}
export function sentenceInitial(text, start) {
    const before = text.slice(0, start).trimEnd();
    return !before || ".!?\n".includes(before.at(-1));
}
// --------------------------------------------------- structured identifiers
/**
 * North-American-friendly: compare the last 10 digits, so +1 (416) 555-0142 and
 * 416-555-0142 are one number.
 */
export function phoneKey(raw) {
    const digits = raw.replace(/\D/g, "");
    return digits.length >= 10 ? digits.slice(-10) : digits;
}
export function emailKey(raw) {
    const addr = raw.trim().toLowerCase();
    const at = addr.lastIndexOf("@");
    if (at < 0)
        return addr;
    let local = addr.slice(0, at);
    let domain = addr.slice(at + 1);
    local = local.split("+", 1)[0]; // +tag is the same mailbox everywhere
    if (domain === "gmail.com" || domain === "googlemail.com") {
        local = local.replaceAll(".", ""); // and dots are ignored by gmail
        domain = "gmail.com";
    }
    return `${local}@${domain}`;
}
const KEYERS = {
    PHONE_NUMBER: phoneKey,
    EMAIL_ADDRESS: emailKey,
};
export function genericKey(entityType, raw) {
    const keyer = KEYERS[entityType];
    return keyer ? keyer(raw) : normalize(raw);
}
