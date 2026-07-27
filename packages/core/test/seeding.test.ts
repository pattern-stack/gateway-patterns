/**
 * Token continuity across requests.
 *
 * Within one batch the registry already keeps a person on one token. These
 * cover the harder case: a *separate* request seeded with what an earlier turn
 * minted. Without it, every turn numbers from one and `<PERSON_1>` means a
 * different person each time — which breaks both the model's grasp of the
 * conversation and any attempt to restore values from an earlier reply.
 */

import { describe, expect, it } from "vitest";
import { defaultPolicy, Redactor, type Analyzer, type Finding } from "../src/index.js";

/** Finds fixed spans by string search — no network, fully deterministic. */
function stubAnalyzer(entities: Record<string, string[]>): Analyzer {
  return {
    async analyze(text) {
      const found: Finding[] = [];
      for (const [entity_type, needles] of Object.entries(entities)) {
        for (const needle of needles) {
          let from = 0;
          for (;;) {
            const start = text.indexOf(needle, from);
            if (start < 0) break;
            found.push({ entity_type, start, end: start + needle.length, score: 0.9 });
            from = start + needle.length;
          }
        }
      }
      return found;
    },
    async supportedEntities() {
      return Object.keys(entities);
    },
  };
}

const analyzer = stubAnalyzer({
  PERSON: ["Holly MacNeish", "Holly", "Doug McFarlane", "Priya Raman"],
  EMAIL_ADDRESS: ["holly@acme.com", "Holly@Acme.com"],
});
const policy = defaultPolicy(["PERSON", "EMAIL_ADDRESS"]);

async function redact(text: string, seed?: Record<string, string>) {
  const r = new Redactor(policy, { seed });
  const findings = await r.analyze(analyzer, text);
  const docs = [{ text, findings }];
  r.assign(docs);
  return { r, out: r.splice(text, docs[0]!.findings) };
}

describe("seeded token continuity", () => {
  it("numbers from one when there is no seed", async () => {
    const { out } = await redact("Holly MacNeish met Doug McFarlane.");
    expect(out.text).toBe("<PERSON_1> met <PERSON_2>.");
  });

  it("reuses the token a previous turn bound to the same person", async () => {
    const seed = { "<PERSON_1>": "Holly MacNeish" };
    const { out } = await redact("Holly MacNeish replied.", seed);
    expect(out.text).toBe("<PERSON_1> replied.");
  });

  it("matches a bare given name against the seeded full name", async () => {
    // The seed holds "Holly MacNeish"; this turn only says "Holly".
    const seed = { "<PERSON_1>": "Holly MacNeish" };
    const { out } = await redact("Thanks Holly.", seed);
    expect(out.text).toBe("Thanks <PERSON_1>.");
  });

  it("numbers a new person above the seed rather than colliding", async () => {
    const seed = { "<PERSON_1>": "Holly MacNeish", "<PERSON_2>": "Doug McFarlane" };
    const { out } = await redact("Priya Raman joined.", seed);
    // Not <PERSON_1> — that name is taken by someone this turn never mentions.
    expect(out.text).toBe("<PERSON_3> joined.");
  });

  it("keeps continuity and new numbering in the same request", async () => {
    const seed = { "<PERSON_1>": "Holly MacNeish" };
    const { out } = await redact("Holly MacNeish introduced Priya Raman.", seed);
    expect(out.text).toBe("<PERSON_1> introduced <PERSON_2>.");
  });

  it("applies normalised matching to identifiers, not just names", async () => {
    const seed = { "<EMAIL_1>": "holly@acme.com" };
    const { out } = await redact("Write to Holly@Acme.com today.", seed);
    expect(out.text).toBe("Write to <EMAIL_1> today.");
  });

  it("exposes seeded and freshly minted tokens together", async () => {
    const seed = { "<PERSON_1>": "Holly MacNeish" };
    const { r } = await redact("Priya Raman joined.", seed);
    expect(r.sessionMapping).toMatchObject({
      "<PERSON_1>": "Holly MacNeish",
      "<PERSON_2>": "Priya Raman",
    });
  });
});

/**
 * The leak this guards against was invisible to the stub above, because that
 * analyzer detects a bare "Holly" and real Presidio does not. Found only by
 * running against the live service; keep it covered here.
 */
describe("seeded names the analyzer misses", () => {
  // Detects full names only — the real NER behaviour.
  const fullNamesOnly = stubAnalyzer({
    PERSON: ["Holly MacNeish", "Doug McFarlane"],
  });
  const strictPolicy = defaultPolicy(["PERSON"]);

  async function run(text: string, seed?: Record<string, string>) {
    const r = new Redactor(strictPolicy, { seed });
    const findings = await r.analyze(fullNamesOnly, text);
    const docs = [{ text, findings }];
    r.assign(docs);
    return r.splice(text, docs[0]!.findings);
  }

  it("leaves a bare name alone when nothing in the session knows it", async () => {
    // Not a leak: this name has never been established as a person.
    expect((await run("Thanks Holly.")).text).toBe("Thanks Holly.");
  });

  it("redacts a bare name the session established on an earlier turn", async () => {
    const out = await run("Thanks Holly.", { "<PERSON_1>": "Holly MacNeish" });
    expect(out.text).toBe("Thanks <PERSON_1>.");
  });

  it("does not spend a token on a seeded name absent from this request", async () => {
    const out = await run("Doug McFarlane only.", { "<PERSON_1>": "Holly MacNeish" });
    // Doug is new, so he numbers above Holly rather than taking her token.
    expect(out.text).toBe("<PERSON_2> only.");
    expect(out.entities).toHaveLength(1);
  });

  it("still guards word-names carried in from a seed", async () => {
    const seed = { "<PERSON_1>": "Bill Whitfield" };
    const out = await run("Bill Whitfield sent the bill.", seed);
    expect(out.text).toBe("<PERSON_1> sent the bill.");
  });
});
