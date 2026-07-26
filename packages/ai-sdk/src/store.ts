/**
 * Where a session's token map lives.
 *
 * This interface exists to keep the middleware buildable while ADR-005 is still
 * open. That decision — a stored map versus tokens that carry their own value —
 * determines whether this service is stateful at all, and it is a compliance
 * question as much as an engineering one.
 *
 * Rather than prejudge it, the middleware depends on this seam. The default is
 * in-memory, which is correct for the in-process case the package exists to
 * serve: a framework importing this runs one registry per process, and the map
 * never leaves it. Choosing ADR-005 later means writing an implementation, not
 * rewriting the middleware.
 */

export interface TokenStore {
  /** Tokens minted so far for this session, `token -> real value`. */
  get(sessionId: string): Promise<Record<string, string>>;
  /** Fold newly minted tokens into the session. Existing entries win. */
  merge(sessionId: string, mapping: Record<string, string>): Promise<void>;
  /** Forget a session outright — end of conversation, or a deletion request. */
  drop(sessionId: string): Promise<void>;
}

interface Entry {
  mapping: Record<string, string>;
  touched: number;
}

export interface MemoryTokenStoreOptions {
  /**
   * How long a session may sit idle before it is forgotten. The map *is* the
   * personal data, so holding it forever is the thing to avoid; an hour covers
   * any plausible agent loop.
   */
  ttlMs?: number;
  /** Hard cap on tracked sessions, so an unbounded caller cannot exhaust memory. */
  maxSessions?: number;
  /** Injectable clock — tests should not sleep. */
  now?: () => number;
}

export class MemoryTokenStore implements TokenStore {
  private readonly sessions = new Map<string, Entry>();
  private readonly ttlMs: number;
  private readonly maxSessions: number;
  private readonly now: () => number;

  constructor(opts: MemoryTokenStoreOptions = {}) {
    this.ttlMs = opts.ttlMs ?? 60 * 60 * 1000;
    this.maxSessions = opts.maxSessions ?? 1000;
    this.now = opts.now ?? (() => Date.now());
  }

  private sweep(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [id, entry] of this.sessions) {
      if (entry.touched < cutoff) this.sessions.delete(id);
    }
    // Still over cap after expiry: evict least-recently-touched first.
    if (this.sessions.size > this.maxSessions) {
      const ordered = [...this.sessions].sort((a, b) => a[1].touched - b[1].touched);
      for (const [id] of ordered.slice(0, this.sessions.size - this.maxSessions)) {
        this.sessions.delete(id);
      }
    }
  }

  async get(sessionId: string): Promise<Record<string, string>> {
    this.sweep();
    const entry = this.sessions.get(sessionId);
    if (!entry) return {};
    entry.touched = this.now();
    return { ...entry.mapping };
  }

  async merge(sessionId: string, mapping: Record<string, string>): Promise<void> {
    if (!Object.keys(mapping).length) return;
    const entry = this.sessions.get(sessionId);
    if (entry) {
      // A token already bound to a value keeps that binding — reassigning one
      // mid-conversation would silently change who the model is talking about.
      entry.mapping = { ...mapping, ...entry.mapping };
      entry.touched = this.now();
    } else {
      this.sessions.set(sessionId, { mapping: { ...mapping }, touched: this.now() });
    }
    this.sweep();
  }

  async drop(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
  }

  /** Sessions currently held. Diagnostics only. */
  get size(): number {
    this.sweep();
    return this.sessions.size;
  }
}

/**
 * Discards everything. Use when every request is genuinely independent — token
 * consistency then spans one call, which is the pre-session behaviour.
 */
export class NullTokenStore implements TokenStore {
  async get(): Promise<Record<string, string>> {
    return {};
  }
  async merge(): Promise<void> {}
  async drop(): Promise<void> {}
}
