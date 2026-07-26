/**
 * A rolling window of what this layer costs.
 *
 * Deliberately not persisted. The question it answers is "how is the guard
 * behaving right now", and for that a restart-clean slate is correct — a
 * durable series belongs in Prometheus or an audit table, not here.
 *
 * Two numbers matter and they are different. `guardMs` is the latency this
 * layer adds. `upstreamMs` is what the model call took anyway. Absolute
 * milliseconds sound alarming until you see them beside a three-second
 * completion, which is why the proxy path records both.
 */

interface Sample {
  analyzerMs: number;
  pipelineMs: number;
  guardMs: number;
  upstreamMs: number | null;
  entities: number;
}

export class Metrics {
  private readonly samples: Sample[] = [];

  constructor(private readonly size = 240) {}

  record(s: { analyzerMs: number; pipelineMs: number; upstreamMs?: number; entities?: number }): void {
    const round = (n: number) => Math.round(n * 100) / 100;
    this.samples.push({
      analyzerMs: round(s.analyzerMs),
      pipelineMs: round(s.pipelineMs),
      guardMs: round(s.analyzerMs + s.pipelineMs),
      upstreamMs: s.upstreamMs === undefined ? null : round(s.upstreamMs),
      entities: s.entities ?? 0,
    });
    if (this.samples.length > this.size) this.samples.splice(0, this.samples.length - this.size);
  }

  /** Nearest-rank: no interpolation between samples we actually measured. */
  private static pct(values: number[], q: number): number {
    if (!values.length) return 0;
    const ordered = [...values].sort((a, b) => a - b);
    const idx = Math.min(ordered.length - 1, Math.max(0, Math.ceil(q * ordered.length) - 1));
    return Math.round(ordered[idx]! * 100) / 100;
  }

  snapshot() {
    if (!this.samples.length) {
      return { count: 0, series: [], guard: {}, split: {}, overhead_pct: null };
    }
    const mean = (xs: number[]) =>
      xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100 : 0;

    const guard = this.samples.map((s) => s.guardMs);
    const analyzer = mean(this.samples.map((s) => s.analyzerMs));
    const pipeline = mean(this.samples.map((s) => s.pipelineMs));
    const proxied = this.samples.filter((s) => s.upstreamMs !== null);

    let overheadPct: number | null = null;
    if (proxied.length) {
      // Share of wall-clock the guard is responsible for on a real completion —
      // the number that actually answers "what does this cost".
      const total = proxied.reduce((a, s) => a + s.guardMs + s.upstreamMs!, 0);
      if (total > 0) {
        // Three decimals deliberately: against a multi-second completion the
        // honest answer is a fraction of a percent, and rounding it to 0.0 here
        // would read as "not measured".
        overheadPct = Math.round((proxied.reduce((a, s) => a + s.guardMs, 0) / total) * 1e5) / 1e3;
      }
    }

    const guardMean = mean(guard);
    return {
      count: this.samples.length,
      series: guard.slice(-90),
      guard: { p50: Metrics.pct(guard, 0.5), p95: Metrics.pct(guard, 0.95), max: Math.max(...guard) },
      split: {
        analyzer_ms: analyzer,
        pipeline_ms: pipeline,
        // Detection is the cost. Our own resolution and splicing is noise beside
        // it — worth showing so tuning effort goes to the right place.
        analyzer_share: guardMean ? Math.round((analyzer / guardMean) * 100) : 0,
      },
      upstream: { count: proxied.length, p50: Metrics.pct(proxied.map((s) => s.upstreamMs!), 0.5) },
      overhead_pct: overheadPct,
    };
  }
}

export const metrics = new Metrics();
