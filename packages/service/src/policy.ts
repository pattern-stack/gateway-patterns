/**
 * File-backed policy store.
 *
 * One document, read on demand and written atomically. There is exactly one
 * policy today; when per-org lands this becomes a lookup rather than a rewrite,
 * which is why nothing above it assumes a singleton.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { defaultPolicy, type Policy, type Analyzer } from "@gateway-patterns/core";
import { config } from "./config.js";

let cached: Policy | null = null;

async function read(): Promise<Policy | null> {
  try {
    return JSON.parse(await readFile(config.policyPath, "utf8")) as Policy;
  } catch {
    // A missing or corrupt file must not wedge the service — fall through and
    // let the caller reseed from the analyzer's own entity list.
    return null;
  }
}

export async function savePolicy(policy: Policy): Promise<void> {
  await mkdir(dirname(config.policyPath), { recursive: true });
  const tmp = `${config.policyPath}.tmp`;
  await writeFile(tmp, `${JSON.stringify(policy, null, 2)}\n`, "utf8");
  await rename(tmp, config.policyPath);
  cached = policy;
}

/** Seed a policy from whatever the analyzer actually supports, once. */
export async function ensurePolicy(analyzer: Analyzer): Promise<Policy> {
  if (cached?.entities && Object.keys(cached.entities).length) return cached;

  const stored = await read();
  if (stored?.entities && Object.keys(stored.entities).length) {
    // Fields added since the file was written take their model defaults rather
    // than arriving as undefined.
    cached = { ...defaultPolicy([]), ...stored };
    return cached;
  }

  try {
    const seeded = defaultPolicy(await analyzer.supportedEntities("en"));
    await savePolicy(seeded);
    return seeded;
  } catch {
    // Analyzer unreachable at boot: serve an empty policy rather than failing.
    // ensurePolicy is called per request, so it will seed once it recovers.
    return defaultPolicy([]);
  }
}

export function invalidate(): void {
  cached = null;
}
