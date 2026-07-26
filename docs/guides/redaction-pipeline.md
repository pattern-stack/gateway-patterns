# Redaction pipeline

What happens between a request arriving and leaving. Detection is Presidio; everything after
it is ours, and that is the part worth understanding.

## Four stages

### 1. Detect

Every message is sent to the Presidio analyzer in one round trip, at the most permissive
threshold any enabled entity uses. Each entity's own threshold is then applied locally — one
network call rather than one per entity type.

Presidio reports overlapping spans (an address is both `EMAIL_ADDRESS` and `URL`), so the
strongest claim on any stretch of text wins: highest score first, longest span as tiebreak.

### 2. Resolve

Presidio reports every *mention*. A transcript calls the same person "Holly MacNeish",
"H. McNeish", "Holly Macneish" and "Holly" — four mentions, one contact. Grouping them is
what stops downstream extraction producing four records.

For people: metaphone on the surname, nickname and initial matching on the given name.
For phone numbers and email addresses: normalised keys, so `(416) 555-0142` and
`416-555-0142` are one entity, as are a Gmail address with and without dots or a `+tag`.

Resolution is deliberately biased toward **under**-merging, because fusing two real people
into one record is far harder to detect after the fact than missing a merge. Three guards:

- **Gendered surnames never merge.** Metaphone folds `Petrov`/`Petrova` and
  `Kowalski`/`Kowalska`, but those are usually two family members.
- **Ambiguous diminutives are flagged.** `Chris` expands to Christopher *or* Christina; the
  merge happens but is tagged `nickname-ambiguous`.
- **A bare given name attaches only when unambiguous.** Two Hollys in a thread means "Holly"
  stays its own entity rather than being folded into the wrong contact.

Every merge reports the rule that caused it in `resolved[].merged_by`. When a merge looks
wrong, read that first — it names the exact rule that fired.

### 3. Propagate

Presidio's NER tags `Douglas McFarlane` confidently and then drops a bare `Holly` in
*"Thanks Holly."* — leaving a real name in the outbound text. This was found by testing, not
by reading docs.

Once a name is known to belong to someone in the document, remaining occurrences are safe to
redact: the string has already been proven to be a name. Guarded so ordinary words that
double as names survive — a match must be capitalised, and a word on the `WORD_NAMES` list
(`bill`, `mark`, `grace`, `will`…) additionally must not sit at a sentence start, where
capitalisation proves nothing:

> `<PERSON_1>` sent the bill. `<PERSON_2>` asked us to mark the invoice paid.

### 4. Splice and restore

Spans are walked once, left to right, splicing replacements in. Doing the surgery here rather
than in Presidio's anonymizer is what allows a token *per entity* — the anonymizer supports
only one replacement per entity *type*.

On the way back, rehydration walks the **decoded JSON** rather than the raw response text.
That sidesteps a Go upstream's HTML escaping (`<PERSON_1>`) and reaches tool-call
arguments without special handling.

Streaming is different again: a model emits `<`, `PERSON`, `_1`, `>` as *separate* SSE
events, so a placeholder's characters are never contiguous in the byte stream. Restoration
parses events and accumulates content deltas, releasing only what cannot still be the prefix
of a token.

## What it costs

Roughly **5 ms p50**, of which ~98% is the Presidio call. Resolution and splicing together
cost about 0.1 ms. Tuning effort belongs on analyzer workers and model size, never on the
pipeline.

## Known gaps

- `ORGANIZATION` is not detected at all — Presidio's default recognisers have none, so
  company names pass through in the clear.
- Token consistency spans one request. See [ADR-005](../adrs/005-session-token-storage.md).
- Tool-call arguments need resolving before dispatch, which happens inside the calling
  framework — a proxy cannot cover that boundary.
