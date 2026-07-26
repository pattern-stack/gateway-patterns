/** HTTP client for a Presidio analyzer. */

import type { Analyzer } from "./redactor.js";
import type { Finding } from "./types.js";

export class PresidioAnalyzer implements Analyzer {
  constructor(
    private readonly baseUrl = "http://localhost:5002",
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async analyze(
    text: string,
    opts: { language: string; entities: string[]; scoreThreshold: number },
  ): Promise<Finding[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/analyze`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text,
        language: opts.language,
        entities: opts.entities,
        score_threshold: opts.scoreThreshold,
      }),
    });
    if (!res.ok) throw new Error(`analyzer ${res.status}: ${await res.text()}`);
    return (await res.json()) as Finding[];
  }

  async supportedEntities(language = "en"): Promise<string[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/supportedentities?language=${language}`);
    if (!res.ok) throw new Error(`analyzer ${res.status}`);
    return ((await res.json()) as string[]).sort();
  }

  async healthy(): Promise<boolean> {
    try {
      return (await this.fetchImpl(`${this.baseUrl}/health`)).ok;
    } catch {
      return false;
    }
  }
}
