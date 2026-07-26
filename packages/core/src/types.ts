/** Policy shape and the defaults a fresh deployment starts from. */

export type OperatorType =
  | "replace"
  | "redact"
  | "mask"
  | "hash"
  | "encrypt"
  | "keep"
  | "surrogate";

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

// ------------------------------------------------------------------ defaults

/** Entities that are real identifiers and safe to redact aggressively. */
export const HIGH_VALUE = new Set([
  "EMAIL_ADDRESS", "CREDIT_CARD", "US_SSN", "PHONE_NUMBER", "IBAN_CODE",
  "CRYPTO", "US_BANK_NUMBER", "US_PASSPORT", "US_DRIVER_LICENSE", "US_ITIN",
  "MEDICAL_LICENSE", "UK_NHS", "IP_ADDRESS", "MAC_ADDRESS", "PERSON",
]);

/**
 * Entities that fire constantly on ordinary prose. Redacting these by default
 * destroys prompt utility for a marginal privacy gain, so they ship off.
 */
export const NOISY = new Set(["DATE_TIME", "LOCATION", "URL", "NRP"]);

/**
 * Presidio's pattern recognisers score some formats low on their own — a bare
 * "416-555-0142" only reaches 0.4 because no surrounding context corroborates
 * it. For a guard, a missed identifier costs more than a false positive.
 */
export const LOW_CONFIDENCE_DEFAULTS: Record<string, number> = {
  PHONE_NUMBER: 0.4,
  US_DRIVER_LICENSE: 0.4,
  US_ITIN: 0.4,
};

/**
 * Per-entity placeholders, so a redacted prompt still tells the model what kind
 * of thing was removed — "<EMAIL>" leaves far more signal than "<REDACTED>".
 */
export const PLACEHOLDERS: Record<string, string> = {
  EMAIL_ADDRESS: "<EMAIL>",
  PHONE_NUMBER: "<PHONE>",
  PERSON: "<PERSON>",
  CREDIT_CARD: "<CREDIT_CARD>",
  US_SSN: "<SSN>",
  IP_ADDRESS: "<IP>",
  MAC_ADDRESS: "<MAC>",
  IBAN_CODE: "<IBAN>",
  CRYPTO: "<CRYPTO_WALLET>",
  US_BANK_NUMBER: "<BANK_ACCOUNT>",
  US_PASSPORT: "<PASSPORT>",
  US_DRIVER_LICENSE: "<DRIVER_LICENSE>",
  US_ITIN: "<ITIN>",
  MEDICAL_LICENSE: "<MEDICAL_LICENSE>",
  UK_NHS: "<NHS_NUMBER>",
  LOCATION: "<LOCATION>",
  DATE_TIME: "<DATE>",
  URL: "<URL>",
  NRP: "<NRP>",
};

/**
 * Surrogate mode swaps real names for consistent fake ones. Models handle
 * natural names far better than bracket tokens when the task is relational
 * extraction — "did Alan Turner approve it" parses; "did <PERSON_1> approve it"
 * strains. Deliberately unremarkable and non-famous.
 */
export const SURROGATE_PEOPLE = [
  "Alan Turner", "Marisol Vega", "Peter Okafor", "Dana Whitfield", "Ivan Petrov",
  "Grace Lindqvist", "Omar Haddad", "Ruth Castellano", "Nils Bergstrom", "Priya Raman",
  "Ethan Caldwell", "Yuki Tanaka", "Sofia Duarte", "Marcus Bellweather", "Ingrid Solheim",
  "Tomas Alvarez", "Nadia Kovacs", "Bruno Feldman", "Clara Nwosu", "Hugo Marchetti",
];

export function placeholderLabel(entityType: string): string {
  return (PLACEHOLDERS[entityType] ?? `<${entityType}>`).replace(/^<|>$/g, "");
}

export function surrogateFor(entityType: string, n: number): string {
  if (entityType === "PERSON") {
    return SURROGATE_PEOPLE[(n - 1) % SURROGATE_PEOPLE.length]!;
  }
  return `<${placeholderLabel(entityType)}_${n}>`;
}

/** Seed a policy from whatever the analyzer actually supports. */
export function defaultPolicy(supportedEntities: readonly string[]): Policy {
  const entities: Record<string, EntityRule> = {};
  for (const name of supportedEntities) {
    entities[name] = {
      enabled: HIGH_VALUE.has(name) && !NOISY.has(name),
      threshold: LOW_CONFIDENCE_DEFAULTS[name] ?? (HIGH_VALUE.has(name) ? 0.5 : 0.7),
      operator: { type: "replace", new_value: PLACEHOLDERS[name] ?? `<${name}>` },
    };
  }
  return {
    enabled: true,
    language: "en",
    pseudonymize: true,
    default_operator: { type: "replace", new_value: "<REDACTED>" },
    entities,
    org: null,
  };
}
