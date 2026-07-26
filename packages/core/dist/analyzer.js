/** HTTP client for a Presidio analyzer. */
export class PresidioAnalyzer {
    baseUrl;
    fetchImpl;
    constructor(baseUrl = "http://localhost:5002", fetchImpl = fetch) {
        this.baseUrl = baseUrl;
        this.fetchImpl = fetchImpl;
    }
    async analyze(text, opts) {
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
        if (!res.ok)
            throw new Error(`analyzer ${res.status}: ${await res.text()}`);
        return (await res.json());
    }
    async supportedEntities(language = "en") {
        const res = await this.fetchImpl(`${this.baseUrl}/supportedentities?language=${language}`);
        if (!res.ok)
            throw new Error(`analyzer ${res.status}`);
        return (await res.json()).sort();
    }
    async healthy() {
        try {
            return (await this.fetchImpl(`${this.baseUrl}/health`)).ok;
        }
        catch {
            return false;
        }
    }
}
