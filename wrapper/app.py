"""PII Guard — a policy layer over Presidio.

Presidio gives you detection and anonymization as two stateless services. What it
does not give you is a place to keep *your* policy: which entities matter, at what
confidence, and how each should be rewritten. That is this wrapper's whole job, so
callers send text and get redacted text back with no per-caller configuration.
"""

import asyncio
import math
from collections import deque
import hashlib
import json
import os
import time
from pathlib import Path

import httpx
import resolve
from fastapi import Body, FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

ANALYZER_URL = os.environ.get("ANALYZER_URL", "http://localhost:5002")
ANONYMIZER_URL = os.environ.get("ANONYMIZER_URL", "http://localhost:5001")
GATEWAY_URL = os.environ.get("GATEWAY_URL", "http://localhost:8080")
POLICY_PATH = Path(os.environ.get("POLICY_PATH", "/data/policy.json"))
STATIC_DIR = Path(__file__).parent / "static"

# Presidio's pattern recognizers score some formats low on their own — a bare
# "416-555-0142" only reaches 0.4 because no surrounding context corroborates it.
# For a guard, a missed identifier costs more than a false positive, so these get
# a lower bar than the 0.5 default.
LOW_CONFIDENCE_DEFAULTS = {"PHONE_NUMBER": 0.4, "US_DRIVER_LICENSE": 0.4, "US_ITIN": 0.4}

# Entities that are real identifiers and safe to redact aggressively.
HIGH_VALUE = {
    "EMAIL_ADDRESS", "CREDIT_CARD", "US_SSN", "PHONE_NUMBER", "IBAN_CODE",
    "CRYPTO", "US_BANK_NUMBER", "US_PASSPORT", "US_DRIVER_LICENSE", "US_ITIN",
    "MEDICAL_LICENSE", "UK_NHS", "IP_ADDRESS", "MAC_ADDRESS", "PERSON",
}
# Entities that fire constantly on ordinary prose. Redacting these by default
# destroys prompt utility for a marginal privacy gain, so they ship off.
NOISY = {"DATE_TIME", "LOCATION", "URL", "NRP"}

# Per-entity placeholders, so a redacted prompt still tells the model what kind of
# thing was removed — "<EMAIL>" leaves far more signal than a blanket "<REDACTED>".
PLACEHOLDERS = {
    "EMAIL_ADDRESS": "<EMAIL>",
    "PHONE_NUMBER": "<PHONE>",
    "PERSON": "<PERSON>",
    "CREDIT_CARD": "<CREDIT_CARD>",
    "US_SSN": "<SSN>",
    "IP_ADDRESS": "<IP>",
    "MAC_ADDRESS": "<MAC>",
    "IBAN_CODE": "<IBAN>",
    "CRYPTO": "<CRYPTO_WALLET>",
    "US_BANK_NUMBER": "<BANK_ACCOUNT>",
    "US_PASSPORT": "<PASSPORT>",
    "US_DRIVER_LICENSE": "<DRIVER_LICENSE>",
    "US_ITIN": "<ITIN>",
    "MEDICAL_LICENSE": "<MEDICAL_LICENSE>",
    "UK_NHS": "<NHS_NUMBER>",
    "LOCATION": "<LOCATION>",
    "DATE_TIME": "<DATE>",
    "URL": "<URL>",
    "NRP": "<NRP>",
}


# Surrogate mode swaps real names for consistent fake ones. Models handle natural
# names far better than bracket tokens when the task is relational extraction —
# "did Alan Turner approve it" parses; "did <PERSON_1> approve it" strains.
# Deliberately unremarkable, non-famous, and unambiguously gendered-neutral-ish.
SURROGATE_PEOPLE = [
    "Alan Turner", "Marisol Vega", "Peter Okafor", "Dana Whitfield", "Ivan Petrov",
    "Grace Lindqvist", "Omar Haddad", "Ruth Castellano", "Nils Bergstrom", "Priya Raman",
    "Ethan Caldwell", "Yuki Tanaka", "Sofia Duarte", "Marcus Bellweather", "Ingrid Solheim",
    "Tomas Alvarez", "Nadia Kovacs", "Bruno Feldman", "Clara Nwosu", "Hugo Marchetti",
]


def surrogate_for(entity_type: str, n: int) -> str:
    if entity_type == "PERSON":
        return SURROGATE_PEOPLE[(n - 1) % len(SURROGATE_PEOPLE)]
    label = PLACEHOLDERS.get(entity_type, f"<{entity_type}>").strip("<>")
    return f"<{label}_{n}>"


class Operator(BaseModel):
    type: str = "replace"
    new_value: str | None = None
    masking_char: str | None = None
    chars_to_mask: int | None = None
    from_end: bool | None = None
    hash_type: str | None = None
    key: str | None = None

    def to_presidio(self) -> dict:
        return {k: v for k, v in self.model_dump().items() if v is not None}


class EntityRule(BaseModel):
    enabled: bool = True
    threshold: float = Field(default=0.5, ge=0.0, le=1.0)
    operator: Operator = Field(default_factory=Operator)


class Policy(BaseModel):
    enabled: bool = True
    language: str = "en"
    # Distinguish separate people/numbers as <PERSON_1>, <PERSON_2> rather than
    # collapsing every one of them to a single <PERSON>. Without this the model
    # cannot tell two individuals apart, and loses which phone belongs to whom.
    pseudonymize: bool = True
    default_operator: Operator = Field(
        default_factory=lambda: Operator(type="replace", new_value="<REDACTED>")
    )
    entities: dict[str, EntityRule] = Field(default_factory=dict)


class RedactRequest(BaseModel):
    text: str


class RehydrateRequest(BaseModel):
    text: str
    mapping: dict[str, str]


class Message(BaseModel):
    role: str | None = None
    content: str | None = None


class MessagesRequest(BaseModel):
    messages: list[Message]


app = FastAPI(title="PII Guard", version="1.0.0")
client = httpx.AsyncClient(timeout=30.0)
_policy_lock = asyncio.Lock()


# ---------------------------------------------------------------- policy store

def load_policy() -> Policy:
    if POLICY_PATH.exists():
        try:
            return Policy(**json.loads(POLICY_PATH.read_text()))
        except Exception:
            pass  # fall through and rebuild from defaults rather than 500 forever
    return Policy()


def save_policy(policy: Policy) -> None:
    POLICY_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = POLICY_PATH.with_suffix(".tmp")
    tmp.write_text(json.dumps(policy.model_dump(), indent=2))
    tmp.replace(POLICY_PATH)


async def supported_entities(language: str = "en") -> list[str]:
    r = await client.get(f"{ANALYZER_URL}/supportedentities", params={"language": language})
    r.raise_for_status()
    return sorted(r.json())


async def ensure_policy() -> Policy:
    """Seed a policy from whatever the analyzer actually supports, once."""
    policy = load_policy()
    if policy.entities:
        return policy
    try:
        entities = await supported_entities(policy.language)
    except Exception:
        return policy
    for name in entities:
        policy.entities[name] = EntityRule(
            enabled=name in HIGH_VALUE and name not in NOISY,
            threshold=LOW_CONFIDENCE_DEFAULTS.get(name, 0.5 if name in HIGH_VALUE else 0.7),
            operator=Operator(type="replace", new_value=PLACEHOLDERS.get(name, f"<{name}>")),
        )
    save_policy(policy)
    return policy


# ------------------------------------------------------------------- core work

def resolve_overlaps(findings: list[dict]) -> list[dict]:
    """Presidio happily reports overlapping spans — an address is both EMAIL_ADDRESS
    and URL. Keep the strongest claim on any given stretch of text: highest score
    first, longest span as the tiebreak."""
    chosen: list[dict] = []
    for f in sorted(findings, key=lambda f: (-f["score"], -(f["end"] - f["start"]))):
        if any(f["start"] < c["end"] and c["start"] < f["end"] for c in chosen):
            continue
        chosen.append(f)
    return sorted(chosen, key=lambda f: f["start"])


class Group:
    """One real-world entity, and every surface form the transcript used for it."""

    def __init__(self, entity_type: str, first_index: int):
        self.entity_type = entity_type
        self.first_index = first_index
        self.variants: list[str] = []
        self.names: list[resolve.PersonName] = []
        self.reasons: list[str] = []
        self.token = ""

    def add(self, raw: str, name=None, reason: str | None = None) -> None:
        if raw not in self.variants:
            self.variants.append(raw)
        if name is not None:
            self.names.append(name)
        if reason and reason not in self.reasons:
            self.reasons.append(reason)

    @property
    def canonical(self) -> str:
        """Rehydrate to the most complete form seen — "Holly MacNeish" beats "Holly"."""
        return max(self.variants, key=len) if self.variants else ""


class Redactor:
    """Rewrites findings, assigning one stable token per resolved entity.

    The registry spans the whole batch, not one string, so a person named in the
    first message keeps the same token in the tenth — and so do the three other
    ways the transcript spelled their name.
    """

    def __init__(self, policy: Policy):
        self.policy = policy
        self.groups: list[Group] = []
        self.mapping: dict[str, str] = {}

    # -------------------------------------------------------------- resolution

    def assign(self, docs: list[tuple[str, list[dict]]]) -> None:
        """Group every mention across every document, then number the groups.

        Runs before any splicing because a bare "Holly" can only be judged
        ambiguous once all the full names in the transcript are known.
        """
        occurrences: list[tuple[dict, str]] = []
        for text, findings in docs:
            for f in findings:
                occurrences.append((f, text[f["start"]:f["end"]]))

        people = [(i, f, raw) for i, (f, raw) in enumerate(occurrences)
                  if f["entity_type"] == "PERSON"]
        parsed = {i: resolve.PersonName(raw) for i, _, raw in people}
        person_groups: list[Group] = []

        def find_matches(pn):
            hits = []
            for g in person_groups:
                for existing in g.names:
                    reason = resolve.match_person(pn, existing)
                    if reason:
                        hits.append((g, reason))
                        break
            return hits

        # Pass 1 — full names anchor the groups.
        for i, f, raw in people:
            pn = parsed[i]
            if not pn.has_family:
                continue
            hits = find_matches(pn)
            if hits:
                group, reason = hits[0]
                group.add(raw, pn, reason)
            else:
                group = Group("PERSON", i)
                group.add(raw, pn, "new")
                person_groups.append(group)
            f["_group"] = group

        # Pass 2 — bare first names attach only when exactly one full name claims
        # them. Two Hollys in a thread means "Holly" stays its own entity rather
        # than being silently folded into the wrong contact.
        for i, f, raw in people:
            pn = parsed[i]
            if pn.has_family:
                continue
            hits = find_matches(pn)
            if len(hits) == 1:
                group, reason = hits[0]
                group.add(raw, pn, reason)
            else:
                group = Group("PERSON", i)
                group.add(raw, pn, "ambiguous-bare" if hits else "new")
                person_groups.append(group)
            f["_group"] = group

        # Everything else keys off a normalised form: phone digits, canonical
        # email, normalised text.
        by_key: dict[tuple[str, str], Group] = {}
        for i, (f, raw) in enumerate(occurrences):
            if f["entity_type"] == "PERSON":
                continue
            key = (f["entity_type"], resolve.generic_key(f["entity_type"], raw))
            group = by_key.get(key)
            if group is None:
                group = Group(f["entity_type"], i)
                group.add(raw, reason="new")
                by_key[key] = group
            else:
                group.add(raw, reason="normalised-match")
            f["_group"] = group

        # Number in order of first appearance, per entity type.
        self.groups = sorted(person_groups + list(by_key.values()),
                             key=lambda g: g.first_index)
        self.propagate(docs, person_groups)
        counts: dict[str, int] = {}
        for group in self.groups:
            counts[group.entity_type] = counts.get(group.entity_type, 0) + 1
            n = counts[group.entity_type]
            rule = self.policy.entities.get(group.entity_type)
            if rule and rule.operator.type == "surrogate":
                group.token = surrogate_for(group.entity_type, n)
            else:
                label = PLACEHOLDERS.get(group.entity_type, f"<{group.entity_type}>").strip("<>")
                group.token = f"<{label}_{n}>"
            self.mapping[group.token] = group.canonical

    def propagate(self, docs: list[tuple[str, list[dict]]], person_groups: list[Group]) -> None:
        """Catch mentions the NER missed.

        Presidio tags "Douglas McFarlane" confidently but drops a bare "Holly" in
        "Thanks Holly." — leaving a real name in the outbound text. Once a name is
        known to belong to a person in this document, every other occurrence of it
        is safe to redact, because the string has already been proven to be a name.
        """
        if not person_groups:
            return
        patterns = [(p, risky, g) for g in person_groups
                    for p, risky in resolve.propagation_patterns(g.variants)]

        for text, findings in docs:
            spans = [(f["start"], f["end"]) for f in findings]
            added = []
            for pattern, risky, group in patterns:
                for m in pattern.finditer(text):
                    if any(m.start() < e and s < m.end() for s, e in spans):
                        continue
                    surface = m.group(0)
                    # A lone lowercase word is not a name mention.
                    if " " not in surface and not surface[0].isupper():
                        continue
                    # An ambiguous word-name at a sentence start proves nothing.
                    if risky and resolve.sentence_initial(text, m.start()):
                        continue
                    finding = {
                        "entity_type": "PERSON",
                        "start": m.start(),
                        "end": m.end(),
                        "score": 1.0,
                        "_group": group,
                        "_propagated": True,
                    }
                    added.append(finding)
                    spans.append((m.start(), m.end()))
                    group.add(surface, reason="propagated")
            if added:
                findings.extend(added)
                findings.sort(key=lambda f: f["start"])

    @property
    def audit(self) -> list[dict]:
        return [
            {
                "token": g.token,
                "entity_type": g.entity_type,
                "canonical": g.canonical,
                "variants": g.variants,
                "merged_by": g.reasons,
            }
            for g in self.groups if len(g.variants) > 1 or g.entity_type == "PERSON"
        ]

    def replacement(self, finding: dict, value: str, rule: EntityRule) -> str:
        op = rule.operator
        entity_type = finding["entity_type"]
        if op.type == "keep":
            return value
        if op.type == "redact":
            return ""
        if op.type == "mask":
            char = op.masking_char or "*"
            n = min(op.chars_to_mask or 12, len(value))
            return value[:-n] + char * n if op.from_end else char * n + value[n:]
        if op.type == "hash":
            algo = op.hash_type or "sha256"
            digest = hashlib.new(algo, value.encode()).hexdigest()[:12]
            return f"<{entity_type}_{digest}>"
        # replace / surrogate — the modes that carry a resolved identity
        group = finding.get("_group")
        if group is not None and (self.policy.pseudonymize or op.type == "surrogate"):
            return group.token
        return op.new_value or self.policy.default_operator.new_value or "<REDACTED>"

    @property
    def active(self) -> dict[str, EntityRule]:
        return {n: r for n, r in self.policy.entities.items() if r.enabled}

    async def analyze(self, text: str) -> list[dict]:
        """Detection only. Split from splicing so a batch can analyze every
        message concurrently but still assign tokens in a deterministic order."""
        active = self.active
        if not self.policy.enabled or not text or not text.strip() or not active:
            return []

        # One round trip at the most permissive threshold in play; each entity's
        # own threshold is then applied locally.
        floor = min(r.threshold for r in active.values())
        resp = await client.post(
            f"{ANALYZER_URL}/analyze",
            json={
                "text": text,
                "language": self.policy.language,
                "entities": list(active),
                "score_threshold": floor,
            },
        )
        resp.raise_for_status()
        return resolve_overlaps([
            f for f in resp.json()
            if f["entity_type"] in active and f["score"] >= active[f["entity_type"]].threshold
        ])

    def splice(self, text: str, findings: list[dict]) -> dict:
        """Walk the spans once, left to right, splicing replacements in. Doing the
        surgery here rather than in Presidio is what allows a per-occurrence token;
        the anonymizer only supports one replacement per entity type."""
        active = self.active
        if not findings:
            return {"text": text, "entities": [], "redacted": False}

        out, cursor, seen = [], 0, []
        for f in findings:
            original = text[f["start"]:f["end"]]
            rule = active[f["entity_type"]]
            new = self.replacement(f, original, rule)
            out.append(text[cursor:f["start"]])
            out.append(new)
            cursor = f["end"]
            seen.append({
                "entity_type": f["entity_type"],
                "score": round(f["score"], 3),
                "original": original,
                "replacement": new,
            })
        out.append(text[cursor:])

        return {"text": "".join(out), "entities": seen, "redacted": True}

    async def run(self, text: str) -> dict:
        findings = await self.analyze(text)
        self.assign([(text, findings)])
        return self.splice(text, findings)


async def redact_text(text: str, policy: Policy) -> dict:
    redactor = Redactor(policy)
    result = await redactor.run(text)
    result["mapping"] = redactor.mapping
    result["resolved"] = redactor.audit
    return result


def rehydrate(text: str, mapping: dict[str, str]) -> tuple[str, int]:
    """Put the real values back. Longest token first, so <PERSON_10> is not
    corrupted by an earlier match on <PERSON_1>."""
    restored = 0
    for token in sorted(mapping, key=len, reverse=True):
        if token in text:
            restored += text.count(token)
            text = text.replace(token, mapping[token])
    return text, restored


def escaped_mapping(mapping: dict[str, str]) -> dict[str, str]:
    """Tokens as they appear inside a JSON *string* on the wire.

    Go's encoding/json HTML-escapes by default, so Bifrost emits
    `\\u003cPERSON_1\\u003e` rather than `<PERSON_1>`. Anything matching against
    raw response text — SSE chunks especially — has to look for both forms.
    """
    out = dict(mapping)
    for token, value in mapping.items():
        esc = token.replace("<", "\\u003c").replace(">", "\\u003e")
        if esc != token:
            # The replacement is embedded in JSON too, so it must be re-escaped.
            out[esc] = json.dumps(value)[1:-1]
    return out


def rehydrate_json(obj, mapping: dict[str, str]) -> tuple[object, int]:
    """Walk a decoded JSON document, restoring every string leaf.

    Operating on the parsed structure rather than the serialized text sidesteps
    escaping entirely, and it reaches tool-call arguments — which are strings
    nested inside the message — without any special handling.
    """
    if isinstance(obj, str):
        return rehydrate(obj, mapping)
    if isinstance(obj, list):
        total = 0
        items = []
        for item in obj:
            new, n = rehydrate_json(item, mapping)
            items.append(new)
            total += n
        return items, total
    if isinstance(obj, dict):
        total = 0
        out = {}
        for key, val in obj.items():
            new, n = rehydrate_json(val, mapping)
            out[key] = new
            total += n
        return out, total
    return obj, 0


# --------------------------------------------------------------------- routes

@app.get("/health")
async def health():
    async def probe(url):
        try:
            r = await client.get(f"{url}/health", timeout=5.0)
            return r.status_code == 200
        except Exception:
            return False

    analyzer, anonymizer = await asyncio.gather(probe(ANALYZER_URL), probe(ANONYMIZER_URL))
    policy = await ensure_policy()
    ok = analyzer and anonymizer
    return {
        "status": "ok" if ok else "degraded",
        "analyzer": analyzer,
        "anonymizer": anonymizer,
        "policy_enabled": policy.enabled,
        "entities_active": sum(1 for r in policy.entities.values() if r.enabled),
    }


@app.get("/api/entities")
async def api_entities():
    policy = await ensure_policy()
    try:
        return {"supported": await supported_entities(policy.language)}
    except Exception as exc:
        raise HTTPException(503, f"analyzer unreachable: {exc}")


@app.get("/api/policy")
async def api_get_policy():
    return (await ensure_policy()).model_dump()


@app.put("/api/policy")
async def api_put_policy(policy: Policy):
    async with _policy_lock:
        save_policy(policy)
    return {"saved": True, "entities_active": sum(1 for r in policy.entities.values() if r.enabled)}


@app.post("/api/redact")
async def api_redact(req: RedactRequest):
    policy = await ensure_policy()
    redactor = Redactor(policy)
    started = time.perf_counter()
    try:
        # Phases are timed apart so the console can show where the cost is.
        # Detection is a network hop into an NLP model; everything after is
        # local string work, and the ratio between them is the useful signal.
        findings = await redactor.analyze(req.text)
        detected_at = time.perf_counter()
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"presidio error: {exc}")

    docs = [(req.text, findings)]
    redactor.assign(docs)
    result = redactor.splice(req.text, findings)
    finished = time.perf_counter()

    METRICS.record(
        analyzer_ms=(detected_at - started) * 1000,
        pipeline_ms=(finished - detected_at) * 1000,
        entities=len(result["entities"]),
    )
    result["mapping"] = redactor.mapping
    result["resolved"] = redactor.audit
    result["elapsed_ms"] = round((finished - started) * 1000, 1)
    return result


@app.post("/api/redact/messages")
async def api_redact_messages(req: MessagesRequest):
    """Redact a chat messages array — the shape a gateway plugin needs.

    One Redactor spans the whole array, so a name in the first message and the
    same name in the last resolve to the same token.
    """
    policy = await ensure_policy()
    started = time.perf_counter()
    redactor = Redactor(policy)
    try:
        # Detection fans out; token assignment stays in message order.
        per_message = await asyncio.gather(
            *(redactor.analyze(m.content or "") for m in req.messages)
        )
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"presidio error: {exc}")

    detected_at = time.perf_counter()
    docs = [(m.content or "", f) for m, f in zip(req.messages, per_message)]
    redactor.assign(docs)
    results = [redactor.splice(text, findings) for text, findings in docs]
    METRICS.record(
        analyzer_ms=(detected_at - started) * 1000,
        pipeline_ms=(time.perf_counter() - detected_at) * 1000,
        entities=sum(len(r["entities"]) for r in results),
    )
    return {
        "messages": [
            {"role": m.role, "content": r["text"]} for m, r in zip(req.messages, results)
        ],
        "mapping": redactor.mapping,
        "resolved": redactor.audit,
        "redacted": any(r["redacted"] for r in results),
        "entity_count": sum(len(r["entities"]) for r in results),
        "elapsed_ms": round((time.perf_counter() - started) * 1000, 1),
    }


@app.post("/api/rehydrate")
async def api_rehydrate(req: RehydrateRequest):
    """Put real values back into a model's reply before the user sees it."""
    text, restored = rehydrate(req.text, req.mapping)
    return {"text": text, "restored": restored}


@app.post("/api/deanonymize")
async def api_deanonymize(payload: dict = Body(...)):
    """Reverse an `encrypt` operator, given the same key."""
    resp = await client.post(f"{ANONYMIZER_URL}/deanonymize", json=payload)
    if resp.status_code != 200:
        raise HTTPException(resp.status_code, resp.text)
    return resp.json()


# ------------------------------------------------- OpenAI-compatible front door

# Headers that describe *our* request body and must not be forwarded verbatim —
# the body changes length when redacted, and hop-by-hop headers aren't ours to relay.
_STRIP_HEADERS = {"host", "content-length", "connection", "transfer-encoding",
                  "accept-encoding", "keep-alive", "upgrade"}


def _forward_headers(request: Request) -> dict:
    return {k: v for k, v in request.headers.items() if k.lower() not in _STRIP_HEADERS}


def rehydrate_streaming(mapping: dict[str, str]):
    """Rehydrate an SSE stream without buffering the whole response.

    A token can straddle a chunk boundary — "<PERS" arrives, then "ON_1>" — so a
    naive per-chunk replace would miss it. Holding back a tail slightly longer
    than the longest token guarantees any complete token is seen intact, while
    still emitting the rest immediately.
    """
    keep = max((len(t) for t in mapping), default=0) + 8
    buf = ""

    def feed(chunk: str, last: bool = False):
        nonlocal buf
        buf += chunk
        if last:
            out, buf = rehydrate(buf, mapping)[0], ""
            return out
        if len(buf) <= keep:
            return ""
        emit, buf = buf[:-keep], buf[-keep:]
        return rehydrate(emit, mapping)[0]

    return feed


@app.post("/v1/chat/completions")
async def openai_chat_completions(request: Request):
    """Drop-in OpenAI endpoint: redact inbound, proxy to the gateway, rehydrate out.

    Apps change their base URL and nothing else; redaction stops being each
    application's problem.
    """
    try:
        body = await request.json()
    except Exception:
        raise HTTPException(400, "invalid JSON body")

    policy = await ensure_policy()
    redactor = Redactor(policy)
    messages = body.get("messages") or []

    # Only the message content is rewritten. Every other field — model, tools,
    # temperature, response_format — is forwarded untouched.
    guard_started = time.perf_counter()
    try:
        contents = [m.get("content") if isinstance(m.get("content"), str) else ""
                    for m in messages]
        found = await asyncio.gather(*(redactor.analyze(c) for c in contents))
        detected_at = time.perf_counter()
        redactor.assign(list(zip(contents, found)))
        results = [redactor.splice(c, f) for c, f in zip(contents, found)]
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"redaction unavailable: {exc}")
    analyzer_ms = (detected_at - guard_started) * 1000
    pipeline_ms = (time.perf_counter() - detected_at) * 1000

    outbound = dict(body)
    outbound["messages"] = [
        {**m, "content": r["text"]} if isinstance(m.get("content"), str) else m
        for m, r in zip(messages, results)
    ]
    mapping = redactor.mapping
    entity_count = sum(len(r["entities"]) for r in results)
    headers = _forward_headers(request)

    if body.get("stream"):
        # SSE chunks are raw text, so match both the literal and JSON-escaped forms.
        wire_mapping = escaped_mapping(mapping)

        async def relay():
            feed = rehydrate_streaming(wire_mapping)
            async with client.stream("POST", f"{GATEWAY_URL}/v1/chat/completions",
                                     json=outbound, headers=headers,
                                     timeout=None) as resp:
                async for chunk in resp.aiter_text():
                    out = feed(chunk)
                    if out:
                        yield out
                tail = feed("", last=True)
                if tail:
                    yield tail

        return StreamingResponse(
            relay(),
            media_type="text/event-stream",
            headers={"X-PII-Entities-Redacted": str(entity_count),
                     "Cache-Control": "no-cache"},
        )

    upstream_started = time.perf_counter()
    resp = await client.post(f"{GATEWAY_URL}/v1/chat/completions",
                             json=outbound, headers=headers, timeout=300.0)
    upstream_ms = (time.perf_counter() - upstream_started) * 1000
    rehydrate_started = time.perf_counter()
    restored = 0
    payload = resp.text
    if mapping:
        try:
            data, restored = rehydrate_json(resp.json(), mapping)
            payload = json.dumps(data)
        except ValueError:
            # Not JSON (an upstream error page, say) — fall back to text, covering
            # both wire forms since we can't tell how it was encoded.
            payload, restored = rehydrate(payload, escaped_mapping(mapping))

    # Rehydration is part of what the guard costs, so it belongs in the same
    # bucket as detection — recorded against the upstream call it wrapped.
    METRICS.record(
        analyzer_ms=analyzer_ms,
        pipeline_ms=pipeline_ms + (time.perf_counter() - rehydrate_started) * 1000,
        upstream_ms=upstream_ms,
        entities=entity_count,
    )

    return Response(
        content=payload,
        status_code=resp.status_code,
        media_type="application/json",
        headers={"X-PII-Entities-Redacted": str(entity_count),
                 "X-PII-Tokens-Restored": str(restored)},
    )


# Routes safe to relay verbatim: they carry no user text in either direction.
PASSTHROUGH_SAFE = {"models"}


@app.api_route("/v1/{path:path}", methods=["GET", "POST", "DELETE"])
async def openai_passthrough(path: str, request: Request):
    """Allowlist, not catch-all.

    A redaction gateway with a bypass is worse than none, because callers trust
    it. Anything carrying user text that we don't yet know how to redact —
    /v1/responses, /v1/embeddings — is refused rather than quietly forwarded.
    """
    root = path.split("/", 1)[0]
    if root not in PASSTHROUGH_SAFE:
        raise HTTPException(
            501,
            f"/v1/{path} is not proxied: this gateway only relays endpoints whose "
            f"PII handling it implements. Supported: /v1/chat/completions, "
            f"/v1/models. Use the gateway directly at {GATEWAY_URL} if you have "
            f"accepted that the request will not be redacted.",
        )
    body = await request.body()
    resp = await client.request(
        request.method, f"{GATEWAY_URL}/v1/{path}",
        content=body or None, headers=_forward_headers(request),
        params=dict(request.query_params), timeout=300.0,
    )
    return Response(content=resp.content, status_code=resp.status_code,
                    media_type=resp.headers.get("content-type"))


# ------------------------------------------------------------------- metrics

class Metrics:
    """A rolling window of what this layer costs.

    Deliberately not persisted. The question it answers is "how is the guard
    behaving right now", and for that a restart-clean slate is correct — a
    durable series belongs in Prometheus or the audit table, not here.

    Two numbers matter and they are different. `guard_ms` is the latency this
    layer adds. `upstream_ms` is what the model call took anyway. Absolute
    milliseconds sound alarming until you see them beside a three-second
    completion, which is why the proxy path records both.
    """

    def __init__(self, size: int = 240):
        self._samples: deque[dict] = deque(maxlen=size)

    def record(self, *, analyzer_ms: float, pipeline_ms: float,
               upstream_ms: float | None = None, entities: int = 0) -> None:
        self._samples.append({
            "analyzer_ms": round(analyzer_ms, 2),
            "pipeline_ms": round(pipeline_ms, 2),
            "guard_ms": round(analyzer_ms + pipeline_ms, 2),
            "upstream_ms": round(upstream_ms, 2) if upstream_ms is not None else None,
            "entities": entities,
        })

    @staticmethod
    def _pct(values: list[float], q: float) -> float:
        if not values:
            return 0.0
        ordered = sorted(values)
        # Nearest-rank: no interpolation between samples we actually measured.
        idx = min(len(ordered) - 1, max(0, math.ceil(q * len(ordered)) - 1))
        return round(ordered[idx], 2)

    def snapshot(self) -> dict:
        samples = list(self._samples)
        if not samples:
            return {"count": 0, "series": [], "guard": {}, "split": {}, "overhead_pct": None}

        guard = [s["guard_ms"] for s in samples]
        analyzer = [s["analyzer_ms"] for s in samples]
        pipeline = [s["pipeline_ms"] for s in samples]
        proxied = [s for s in samples if s["upstream_ms"] is not None]

        overhead_pct = None
        if proxied:
            # Share of wall-clock the guard is responsible for on a real
            # completion — the number that actually answers "what does this cost".
            total = sum(s["guard_ms"] + s["upstream_ms"] for s in proxied)
            if total > 0:
                # Kept at three decimals deliberately: against a multi-second
                # completion the honest answer is a small fraction of a percent,
                # and rounding it to 0.0 here would read as "not measured".
                overhead_pct = round(sum(s["guard_ms"] for s in proxied) / total * 100, 3)

        mean = lambda xs: round(sum(xs) / len(xs), 2) if xs else 0.0
        return {
            "count": len(samples),
            "series": guard[-90:],
            "guard": {
                "p50": self._pct(guard, 0.50),
                "p95": self._pct(guard, 0.95),
                "max": round(max(guard), 2),
            },
            "split": {
                "analyzer_ms": mean(analyzer),
                "pipeline_ms": mean(pipeline),
                # Detection is the cost. Our own resolution and splicing is noise
                # beside it — worth showing so tuning effort goes to the right place.
                "analyzer_share": round(mean(analyzer) / mean(guard) * 100) if mean(guard) else 0,
            },
            "upstream": {
                "count": len(proxied),
                "p50": self._pct([s["upstream_ms"] for s in proxied], 0.50),
            },
            "overhead_pct": overhead_pct,
        }


METRICS = Metrics()


@app.get("/api/console/metrics")
async def api_console_metrics():
    return METRICS.snapshot()


# ------------------------------------------------------------------- console
#
# The console is a read-only landing page for the whole stack. Every probe runs
# here rather than in the browser: the other services sit on sibling ports and
# send no CORS headers, so a page fetching them directly would see opaque
# failures it could not distinguish from an outage. One same-origin call also
# keeps the page honest about what "up" means — the answer is whatever this
# process could actually reach.
#
# Additive only: nothing below is consulted by the redaction path.

CONSOLE_PROBE_TIMEOUT = 4.0
POSTGRES_HOST = os.environ.get("POSTGRES_HOST", "localhost")
POSTGRES_PORT = int(os.environ.get("POSTGRES_PORT", "5432"))


def _service(**kw) -> dict:
    """A console row. ui_path present ⇒ the page renders a link to it."""
    base = {
        "id": "", "name": "", "blurb": "",
        "port": None, "scheme": "http",
        "ui_port": None, "ui_path": None, "ui_label": None,
        "status": "unknown", "latency_ms": None, "error": None, "meta": [],
    }
    base.update(kw)
    return base


def _fact(label: str, value, tone: str = "") -> dict:
    return {"label": label, "value": str(value), "tone": tone}


async def _timed_get(url: str):
    """Returns (response|None, elapsed_ms, error|None). Never raises."""
    started = time.perf_counter()
    try:
        r = await client.get(url, timeout=CONSOLE_PROBE_TIMEOUT)
        return r, round((time.perf_counter() - started) * 1000, 1), None
    except Exception as exc:
        detail = str(exc) or exc.__class__.__name__
        return None, round((time.perf_counter() - started) * 1000, 1), f"{exc.__class__.__name__}: {detail}"


def _json_or_none(resp):
    try:
        return resp.json()
    except Exception:
        return None


async def _probe_gateway() -> dict:
    svc = _service(
        id="bifrost", name="Bifrost gateway",
        blurb="Provider routing, virtual keys, request logs.",
        port=8080, ui_port=8080, ui_path="/", ui_label="Open gateway UI",
    )
    (cfg_r, cfg_ms, cfg_err), (ver_r, _vm, _ve), (prov_r, _pm, _pe) = await asyncio.gather(
        _timed_get(f"{GATEWAY_URL}/api/config"),
        _timed_get(f"{GATEWAY_URL}/api/version"),
        _timed_get(f"{GATEWAY_URL}/api/providers"),
    )
    svc["latency_ms"] = cfg_ms
    if cfg_r is None or cfg_r.status_code != 200:
        svc["status"] = "down"
        svc["error"] = cfg_err or f"/api/config returned HTTP {cfg_r.status_code}"
        return svc

    cfg = _json_or_none(cfg_r) or {}

    version = "unknown"
    if ver_r is not None and ver_r.status_code == 200:
        payload = _json_or_none(ver_r)
        if isinstance(payload, str):
            version = payload
        elif isinstance(payload, dict):
            version = payload.get("version") or payload.get("Version") or "unknown"
        else:
            version = ver_r.text.strip().strip('"') or "unknown"

    providers_note, providers_tone = "unreachable", "degraded"
    if prov_r is not None and prov_r.status_code == 200:
        payload = _json_or_none(prov_r) or {}
        names = [p.get("name", "?") for p in payload.get("providers", []) if isinstance(p, dict)]
        total = payload.get("total", len(names))
        providers_note = f"{total}" + (f" · {', '.join(names[:4])}" if names else " configured")
        providers_tone = "" if total else "degraded"

    db_ok = bool(cfg.get("is_db_connected"))
    logs_ok = bool(cfg.get("is_logs_connected"))
    svc["meta"] = [
        _fact("version", version),
        _fact("providers", providers_note, providers_tone),
        _fact("database", "connected" if db_ok else "disconnected", "ok" if db_ok else "down"),
        _fact("logging", "connected" if logs_ok else "disconnected", "ok" if logs_ok else "degraded"),
        _fact("cache", "connected" if cfg.get("is_cache_connected") else "not configured"),
    ]
    if cfg.get("restart_required", {}).get("required"):
        svc["meta"].append(_fact("restart", "required", "degraded"))
    # A gateway that cannot persist config or logs still serves traffic — that
    # is degraded, not down, and the distinction matters when triaging.
    svc["status"] = "ok" if (db_ok and logs_ok) else "degraded"
    return svc


async def _probe_wrapper() -> dict:
    """Self-report. Reached by definition — the interest is in policy state."""
    svc = _service(
        id="wrapper", name="PII policy wrapper",
        blurb="Redaction policy, playground and the redacting /v1 endpoint.",
        port=8090, ui_path="/", ui_label="Open policy UI",
    )
    started = time.perf_counter()
    try:
        policy = await ensure_policy()
    except Exception as exc:
        svc["status"] = "degraded"
        svc["error"] = f"policy unreadable: {exc.__class__.__name__}: {exc}"
        return svc
    active = sum(1 for r in policy.entities.values() if r.enabled)
    svc["latency_ms"] = round((time.perf_counter() - started) * 1000, 1)
    svc["meta"] = [
        _fact("redaction", "enabled" if policy.enabled else "bypassed",
              "ok" if policy.enabled else "degraded"),
        _fact("entities active", f"{active} of {len(policy.entities)}"),
        _fact("pseudonymise", "on" if policy.pseudonymize else "off"),
        _fact("language", policy.language),
    ]
    # Bypassed redaction is a working service making a deliberate choice, but
    # the console should never render that as a clean green light.
    svc["status"] = "ok" if policy.enabled else "degraded"
    return svc


async def _probe_presidio(sid: str, name: str, blurb: str, url: str, port: int) -> dict:
    svc = _service(id=sid, name=name, blurb=blurb, port=port)
    resp, elapsed, err = await _timed_get(f"{url}/health")
    svc["latency_ms"] = elapsed
    if resp is None:
        svc["status"] = "down"
        svc["error"] = err
        return svc
    if resp.status_code != 200:
        svc["status"] = "down"
        svc["error"] = f"/health returned HTTP {resp.status_code}"
        return svc
    svc["status"] = "ok"
    svc["meta"] = [_fact("health", (resp.text or "").strip()[:80] or "200 OK", "ok")]
    return svc


async def _probe_postgres(db_flag) -> dict:
    svc = _service(
        id="postgres", name="Postgres",
        blurb="Bifrost config, request logs and governance state.",
        port=POSTGRES_PORT, scheme="tcp",
    )
    started = time.perf_counter()
    writer = None
    try:
        _reader, writer = await asyncio.wait_for(
            asyncio.open_connection(POSTGRES_HOST, POSTGRES_PORT),
            timeout=CONSOLE_PROBE_TIMEOUT,
        )
        svc["status"] = "ok"
    except Exception as exc:
        detail = str(exc) or exc.__class__.__name__
        svc["status"] = "down"
        svc["error"] = f"{exc.__class__.__name__}: {detail}"
    finally:
        if writer is not None:
            try:
                writer.close()
            except Exception:
                pass
    svc["latency_ms"] = round((time.perf_counter() - started) * 1000, 1)
    # The TCP probe proves the port is listening, nothing more. Bifrost's own
    # view of the connection is the only evidence here that auth and the
    # database itself are healthy, so it is reported alongside.
    svc["meta"] = [_fact("socket", "listening" if svc["status"] == "ok" else "refused",
                         "ok" if svc["status"] == "ok" else "down")]
    if db_flag is not None:
        svc["meta"].append(_fact("gateway sees", "connected" if db_flag else "disconnected",
                                 "ok" if db_flag else "down"))
        if svc["status"] == "ok" and not db_flag:
            svc["status"] = "degraded"
    return svc


@app.get("/api/console/status")
async def api_console_status():
    """Aggregated stack status. Degrades, never fails — the page depends on it."""
    started = time.perf_counter()
    gateway, wrapper, analyzer, anonymizer = await asyncio.gather(
        _probe_gateway(),
        _probe_wrapper(),
        _probe_presidio("analyzer", "Presidio analyzer",
                        "Detects entities in submitted text.", ANALYZER_URL, 5002),
        _probe_presidio("anonymizer", "Presidio anonymizer",
                        "Applies the operator for each detection.", ANONYMIZER_URL, 5001),
        return_exceptions=True,
    )

    def unwrap(result, sid, name):
        if isinstance(result, BaseException):
            return _service(id=sid, name=name, status="down",
                            error=f"probe failed: {result.__class__.__name__}: {result}")
        return result

    gateway = unwrap(gateway, "bifrost", "Bifrost gateway")
    wrapper = unwrap(wrapper, "wrapper", "PII policy wrapper")
    analyzer = unwrap(analyzer, "analyzer", "Presidio analyzer")
    anonymizer = unwrap(anonymizer, "anonymizer", "Presidio anonymizer")

    db_flag = None
    for fact in gateway.get("meta", []):
        if fact["label"] == "database":
            db_flag = fact["value"] == "connected"
    try:
        postgres = await _probe_postgres(db_flag)
    except Exception as exc:
        postgres = _service(id="postgres", name="Postgres", status="down",
                            error=f"probe failed: {exc.__class__.__name__}: {exc}")

    services = [gateway, wrapper, analyzer, anonymizer, postgres]
    states = {s["status"] for s in services}
    overall = "down" if "down" in states else ("degraded" if "degraded" in states else "ok")
    return {
        "overall": overall,
        "generated_at": time.time(),
        "elapsed_ms": round((time.perf_counter() - started) * 1000, 1),
        "services": services,
    }


app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


@app.get("/")
async def index():
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/console")
async def console():
    return FileResponse(STATIC_DIR / "console.html")
