/**
 * Resolution corpus, ported verbatim from the Python implementation.
 *
 * Written as two lists rather than isolated assertions so the trade-off between
 * missed merges and wrong merges stays visible: adding a case to one side often
 * costs you the other, and that tension is the point.
 */

import { describe, expect, it } from "vitest";
import {
  emailKey,
  genderedSurnamePair,
  matchPerson,
  normalize,
  PersonName,
  phoneKey,
  phonetic,
  propagationPatterns,
  sentenceInitial,
} from "../src/resolve.js";

const match = (a: string, b: string) => matchPerson(new PersonName(a), new PersonName(b));

/** Same human, written differently. */
const SHOULD_MERGE: ReadonlyArray<readonly [string, string]> = [
  ["Holly MacNeish", "Holly McNeish"],
  ["Holly MacNeish", "Macneish, Holly"],
  ["Holly MacNeish", "H. MacNeish"],
  ["Doug McFarlane", "Douglas McFarlane"],
  ["Sarah Connor", "Sara Conner"],
  ["Jose Ramirez", "José Ramírez"],
  ["Bob Whitfield", "Robert Whitfield"],
  ["Kate Lindqvist", "Katherine Lindqvist"],
  ["Chris Jones", "Christina Jones"],
  ["Dr. Priya Raman", "Priya Raman"],
  ["Tom O'Brien", "Thomas OBrien"],
  ["Nils Bergstrom", "Nils Bergström"],
  ["Marcus Bellweather Jr", "Marcus Bellweather"],
];

/** Different humans. Fusing these silently corrupts downstream records. */
const SHOULD_SEPARATE: ReadonlyArray<readonly [string, string]> = [
  ["Holly MacNeish", "Holly Chen"],
  ["John Smith", "Jane Smith"],
  ["Doug McFarlane", "Doug Macfarland"],
  ["Mike Bell", "Mike Bellweather"],
  ["Anna Petrova", "Anna Petrov"],
  ["Jan Kowalski", "Jan Kowalska"],
  ["Peter Okafor", "Peter Okonkwo"],
  ["Grace Lindqvist", "Grace Lindberg"],
];

describe("matchPerson", () => {
  it.each(SHOULD_MERGE)("merges %s with %s", (a, b) => {
    expect(match(a, b)).not.toBeNull();
  });

  it.each(SHOULD_SEPARATE)("keeps %s apart from %s", (a, b) => {
    expect(match(a, b)).toBeNull();
  });

  it("is symmetric", () => {
    for (const [a, b] of [...SHOULD_MERGE, ...SHOULD_SEPARATE]) {
      expect(Boolean(match(a, b))).toBe(Boolean(match(b, a)));
    }
  });

  it("labels weaker merges so they stay auditable", () => {
    expect(match("Chris Jones", "Christina Jones")).toContain("nickname-ambiguous");
    expect(match("Holly MacNeish", "H. MacNeish")).toContain("initial");
    expect(match("Doug McFarlane", "Douglas McFarlane")).toContain("nickname");
  });
});

describe("phonetic", () => {
  it("folds the Mac/Mc axis", () => {
    expect(phonetic("macneish")).toBe(phonetic("mcneish"));
  });

  it("does not fold genuinely different surnames", () => {
    expect(phonetic("mcfarlane")).not.toBe(phonetic("macfarland"));
    expect(phonetic("okafor")).not.toBe(phonetic("okonkwo"));
  });
});

describe("genderedSurnamePair", () => {
  it("catches inflections metaphone would fuse", () => {
    expect(genderedSurnamePair("petrov", "petrova")).toBe(true);
    expect(genderedSurnamePair("kowalski", "kowalska")).toBe(true);
  });

  it("leaves unrelated surnames alone", () => {
    expect(genderedSurnamePair("smith", "smyth")).toBe(false);
    expect(genderedSurnamePair("chen", "chen")).toBe(false);
  });
});

describe("normalize", () => {
  it("strips accents, punctuation and possessives", () => {
    expect(normalize("José  Ramírez's")).toBe("jose ramirez");
    expect(normalize("O'Brien")).toBe("obrien");
  });
});

describe("identifier keys", () => {
  it("treats phone formats as one number", () => {
    const keys = ["416-555-0142", "(416) 555-0142", "+1 416 555 0142", "4165550142"].map(phoneKey);
    expect(new Set(keys).size).toBe(1);
  });

  it("canonicalises gmail dots and plus-tags", () => {
    expect(emailKey("Doug.McFarlane+crm@Gmail.com")).toBe(emailKey("dougmcfarlane@gmail.com"));
  });

  it("leaves non-gmail dots significant", () => {
    expect(emailKey("a.b@corp.com")).toBe("a.b@corp.com");
  });
});

describe("propagation", () => {
  it("flags word-names as risky and ordinary names as safe", () => {
    const risky = propagationPatterns(["Bill Whitfield"]).find((p) => p.risky);
    expect(risky).toBeDefined();
    expect(propagationPatterns(["Priya Raman"]).some((p) => p.risky)).toBe(false);
  });

  it("derives a given-name pattern that catches what the NER missed", () => {
    // Full name first, then the given name alone — the latter is what recovers
    // "Thanks Holly." after Presidio tagged only "Holly MacNeish".
    const patterns = propagationPatterns(["Holly MacNeish"]);
    expect(patterns).toHaveLength(2);
    expect("Thanks Holly.".match(patterns[1]!.pattern)).toBeTruthy();
    expect("cc Holly MacNeish".match(patterns[0]!.pattern)).toBeTruthy();
  });

  it("recognises sentence-initial position", () => {
    const text = "Ask Bill. Bill said the bill is due.";
    expect(sentenceInitial(text, text.indexOf("Bill said"))).toBe(true);
    expect(sentenceInitial(text, text.indexOf("Bill."))).toBe(false);
  });
});
