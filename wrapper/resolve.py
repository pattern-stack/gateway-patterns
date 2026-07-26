"""Entity resolution for redaction tokens.

Presidio reports every *mention*. A transcript calls the same person "Holly
MacNeish", "Holly McNeish", "H. MacNeish" and "Holly", and naive per-string
tokenisation turns one contact into four. Downstream CRM extraction then
produces four records.

This module decides when two mentions are the same entity. It is deliberately
conservative: over-merging silently fuses two real people into one CRM record,
which is far harder to detect after the fact than under-merging. Every merge
records the rule that caused it so the decision stays auditable.
"""

from __future__ import annotations

import re
import unicodedata

try:
    import jellyfish
except ImportError:  # keeps the module importable in a bare test env
    jellyfish = None

HONORIFICS = {"mr", "mrs", "ms", "miss", "dr", "prof", "professor", "sir", "madam", "rev"}
SUFFIXES = {"jr", "sr", "ii", "iii", "iv", "phd", "md", "esq"}

# Common English given-name variants, collapsed to a shared key. Bidirectional:
# every member of a row resolves to the row's first entry.
NICKNAMES = [
    ("douglas", "doug", "dougie"), ("robert", "bob", "bobby", "rob", "robbie"),
    ("william", "will", "bill", "billy", "willie"), ("richard", "rick", "dick", "richie", "rich"),
    ("james", "jim", "jimmy", "jamie"), ("john", "jack", "johnny", "jon"),
    ("michael", "mike", "mikey", "mick"), ("christopher", "chris", "topher"),
    ("matthew", "matt"), ("nicholas", "nick", "nicky"), ("anthony", "tony"),
    ("daniel", "dan", "danny"), ("joseph", "joe", "joey"), ("thomas", "tom", "tommy"),
    ("charles", "charlie", "chuck"), ("edward", "ed", "eddie", "ted", "teddy"),
    ("andrew", "andy", "drew"), ("benjamin", "ben", "benny"), ("samuel", "sam", "sammy"),
    ("alexander", "alex", "xander", "sandy"), ("timothy", "tim", "timmy"),
    ("kenneth", "ken", "kenny"), ("stephen", "steve", "steven", "stevie"),
    ("ronald", "ron", "ronnie"), ("donald", "don", "donnie"), ("gregory", "greg"),
    ("jeffrey", "jeff", "geoff", "geoffrey"), ("patrick", "pat", "paddy"),
    ("peter", "pete"), ("frederick", "fred", "freddie"), ("lawrence", "larry", "laurence"),
    ("raymond", "ray"), ("albert", "al", "bert"), ("eugene", "gene"),
    ("elizabeth", "liz", "beth", "betty", "eliza", "lizzie"), ("katherine", "kate", "katie", "kathy", "catherine", "cathy", "kat"),
    ("margaret", "maggie", "meg", "peggy", "marge"), ("jennifer", "jen", "jenny"),
    ("patricia", "pat", "patty", "trish"), ("deborah", "deb", "debbie"),
    ("barbara", "barb", "babs"), ("susan", "sue", "susie", "suzy"),
    ("rebecca", "becky", "becca"), ("stephanie", "steph"), ("christina", "christine", "chris", "tina"),
    ("samantha", "sam"), ("victoria", "vicky", "vicki", "tori"), ("alexandra", "alex", "sasha"),
    ("nicole", "nikki"), ("danielle", "dani"), ("michelle", "shelly"),
    ("kimberly", "kim"), ("cynthia", "cindy"), ("pamela", "pam"),
    ("theodore", "ted", "teddy"), ("vincent", "vince"), ("leonard", "len", "lenny"),
    ("gerald", "jerry"), ("harold", "harry", "hal"), ("walter", "walt"),
    ("francis", "frank", "frankie"), ("philip", "phil", "phillip"),
    ("holly", "hol"), ("jessica", "jess", "jessie"), ("amanda", "mandy"),
]
# A diminutive can expand more than one way — "Chris" is Christopher or Christina,
# "Alex" is Alexander or Alexandra. Record every expansion rather than letting row
# order silently pick one, and mark such merges as lower confidence.
NICK_EXPANSIONS: dict[str, set[str]] = {}
for row in NICKNAMES:
    for name in row:
        NICK_EXPANSIONS.setdefault(name, set()).add(row[0])
NICK_MAP: dict[str, str] = {n: sorted(e)[0] for n, e in NICK_EXPANSIONS.items()}
AMBIGUOUS_NICKS = {n for n, e in NICK_EXPANSIONS.items() if len(e) > 1}


def given_forms(name: str) -> set[str]:
    return NICK_EXPANSIONS.get(name, {name}) | {name}


def gendered_surname_pair(a: str, b: str) -> bool:
    """Slavic surnames inflect for gender — Petrov/Petrova, Kowalski/Kowalska are
    typically two family members, not one person. Metaphone folds them, so block
    the merge explicitly."""
    if a == b:
        return False
    lo, hi = sorted((a, b), key=len)
    if hi == lo + "a":
        return True
    if lo.endswith("ski") and hi.endswith("ska") or lo.endswith("ska") and hi.endswith("ski"):
        return lo[:-3] == hi[:-3]
    return False

_PUNCT = re.compile(r"[^\w\s]", re.UNICODE)
_WS = re.compile(r"\s+")


def strip_accents(text: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFKD", text) if not unicodedata.combining(c))


def normalize(text: str) -> str:
    text = strip_accents(text).casefold()
    text = re.sub(r"'s\b", "", text)
    # Apostrophes bind rather than separate — O'Brien is one name, not two.
    # Every other punctuation mark becomes a space.
    text = re.sub(r"['’]", "", text)
    text = _PUNCT.sub(" ", text)
    return _WS.sub(" ", text).strip()


def phonetic(word: str) -> str:
    """Metaphone collapses MacNeish / McNeish / Macneish onto one key."""
    if not word:
        return ""
    # Mac/Mc is the dominant Anglo-Celtic variant axis and metaphone does not fold
    # it on its own, so normalise the prefix first — and keep that normalisation
    # even when jellyfish is unavailable.
    w = re.sub(r"^mac(?=[a-z]{2})", "mc", word)
    if jellyfish is None:
        return w
    try:
        return jellyfish.metaphone(w) or w
    except Exception:
        return w


def similarity(a: str, b: str) -> float:
    if jellyfish is None:
        return 1.0 if a == b else 0.0
    try:
        return jellyfish.jaro_winkler_similarity(a, b)
    except Exception:
        return 1.0 if a == b else 0.0


# --------------------------------------------------------------------- people

class PersonName:
    """A parsed mention. `given`/`family` are best-effort — transcripts are messy."""

    def __init__(self, raw: str):
        self.raw = raw
        norm = normalize(raw)
        # "MacNeish, Holly" -> "Holly MacNeish"
        if "," in raw and len(raw.split(",")) == 2:
            last, first = (p.strip() for p in raw.split(","))
            if first and last:
                norm = normalize(f"{first} {last}")
        parts = [p for p in norm.split() if p not in HONORIFICS and p not in SUFFIXES]
        self.parts = parts
        self.normalized = " ".join(parts)
        self.family = parts[-1] if parts else ""
        self.given = parts[0] if len(parts) > 1 else (parts[0] if parts else "")
        self.has_family = len(parts) > 1
        self.family_key = phonetic(self.family)
        self.given_key = NICK_MAP.get(self.given, self.given)

    @property
    def is_bare(self) -> bool:
        """A single token — "Holly" with no surname."""
        return len(self.parts) == 1

    def given_compatible(self, other: "PersonName") -> tuple[bool, str]:
        """Returns (compatible, qualifier) — the qualifier surfaces weaker merges
        in the audit rather than hiding them behind a single boolean."""
        a, b = self.given, other.given
        if not a or not b:
            return False, ""
        if a == b:
            return True, ""
        if given_forms(a) & given_forms(b):
            weak = a in AMBIGUOUS_NICKS or b in AMBIGUOUS_NICKS
            return True, "nickname-ambiguous" if weak else "nickname"
        # "H." against "Holly"
        if len(a) == 1 or len(b) == 1:
            return (a[0] == b[0]), "initial"
        if similarity(a, b) >= 0.93:
            return True, "given-fuzzy"
        return False, ""


def match_person(candidate: PersonName, existing: PersonName) -> str | None:
    """Return the rule name if these are the same person, else None."""
    if not candidate.parts or not existing.parts:
        return None
    if candidate.normalized == existing.normalized:
        return "exact"

    both_full = candidate.has_family and existing.has_family
    if both_full:
        # A gendered inflection of the same root is two people, not one.
        if gendered_surname_pair(candidate.family, existing.family):
            return None
        # Surname must agree phonetically. This is the guard that stops two
        # different people with the same first name being fused.
        ok, qualifier = candidate.given_compatible(existing)
        if not ok:
            return None
        if candidate.family_key and candidate.family_key == existing.family_key:
            base = "surname-phonetic"
        elif similarity(candidate.family, existing.family) >= 0.94:
            base = "surname-fuzzy"
        else:
            return None
        return f"{base}+{qualifier}" if qualifier else base

    # One side is a bare first name. Only safe when it is unambiguous across the
    # whole document, which the caller checks — here we just report candidacy.
    bare, full = (candidate, existing) if candidate.is_bare else (existing, candidate)
    if bare.is_bare and full.has_family:
        if given_forms(bare.parts[0]) & given_forms(full.given):
            return "bare-given"
    return None


# ------------------------------------------------------- structured identifiers

# Given names that are also ordinary English words. Propagating these blindly
# turns "the bill" into "<PERSON_3>", so they are only matched when they are not
# sitting at a sentence start — where capitalisation proves nothing.
WORD_NAMES = {
    "bill", "mark", "grace", "holly", "art", "will", "may", "june", "rose",
    "faith", "hope", "dawn", "frank", "rich", "drew", "sunny", "summer", "autumn",
    "jack", "penny", "sue", "guy", "max", "ray", "gene", "van", "chase", "hunter",
    "carol", "joy", "pearl", "ruby", "olive", "wade", "miles", "buck", "earl",
}


def propagation_patterns(variants: list[str]) -> list[tuple[re.Pattern, bool]]:
    """Regexes for every way a resolved name might reappear, plus a flag marking
    the risky bare-word ones. Multi-token names are safe anywhere; a lone given
    name needs more care."""
    patterns: list[tuple[re.Pattern, bool]] = []
    seen: set[str] = set()
    for variant in variants:
        norm = normalize(variant)
        forms = {variant.strip()}
        parts = [p for p in norm.split() if p not in HONORIFICS and p not in SUFFIXES]
        if len(parts) > 1:
            forms.add(parts[0])  # the given name on its own
        for form in forms:
            key = form.casefold()
            if not form or len(form) < 3 or key in seen:
                continue
            seen.add(key)
            risky = " " not in form.strip() and key in WORD_NAMES
            patterns.append((
                re.compile(rf"(?<!\w){re.escape(form)}(?!\w)", re.IGNORECASE),
                risky,
            ))
    return patterns


def sentence_initial(text: str, start: int) -> bool:
    before = text[:start].rstrip()
    return not before or before[-1] in ".!?\n"


def phone_key(raw: str) -> str:
    """North-American-friendly: compare the last 10 digits, so +1 (416) 555-0142
    and 416-555-0142 are one number."""
    digits = re.sub(r"\D", "", raw)
    return digits[-10:] if len(digits) >= 10 else digits


def email_key(raw: str) -> str:
    addr = raw.strip().casefold()
    if "@" not in addr:
        return addr
    local, _, domain = addr.rpartition("@")
    local = local.split("+", 1)[0]              # +tag is the same mailbox everywhere
    if domain in {"gmail.com", "googlemail.com"}:
        local = local.replace(".", "")           # and dots are ignored by gmail
        domain = "gmail.com"
    return f"{local}@{domain}"


KEYERS = {"PHONE_NUMBER": phone_key, "EMAIL_ADDRESS": email_key}


def generic_key(entity_type: str, raw: str) -> str:
    keyer = KEYERS.get(entity_type)
    return keyer(raw) if keyer else normalize(raw)
