/** HTTP client for a Presidio analyzer. */
import type { Analyzer } from "./redactor.js";
import type { Finding } from "./types.js";
export declare class PresidioAnalyzer implements Analyzer {
    private readonly baseUrl;
    private readonly fetchImpl;
    constructor(baseUrl?: string, fetchImpl?: typeof fetch);
    analyze(text: string, opts: {
        language: string;
        entities: string[];
        scoreThreshold: number;
    }): Promise<Finding[]>;
    supportedEntities(language?: string): Promise<string[]>;
    healthy(): Promise<boolean>;
}
