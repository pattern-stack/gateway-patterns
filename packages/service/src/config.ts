/** Everything the service reads from the environment, in one place. */

export const config = {
  port: Number(process.env.PORT ?? 8090),
  analyzerUrl: process.env.ANALYZER_URL ?? "http://localhost:5002",
  anonymizerUrl: process.env.ANONYMIZER_URL ?? "http://localhost:5001",
  gatewayUrl: process.env.GATEWAY_URL ?? "http://localhost:8080",
  policyPath: process.env.POLICY_PATH ?? "/data/policy.json",
  postgresHost: process.env.POSTGRES_HOST ?? "localhost",
  postgresPort: Number(process.env.PG_PORT ?? 5432),
  /** Probes are for a status page — they should give up long before a user does. */
  probeTimeoutMs: 4000,
} as const;
