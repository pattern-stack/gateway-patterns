/** Everything the service reads from the environment, in one place. */

export const config = {
  port: Number(process.env.PORT ?? 8090),
  analyzerUrl: process.env.ANALYZER_URL ?? "http://localhost:5002",
  anonymizerUrl: process.env.ANONYMIZER_URL ?? "http://localhost:5001",
  gatewayUrl: process.env.GATEWAY_URL ?? "http://localhost:8080",
  /**
   * Credentials for the gateway's own admin auth. Once Bifrost requires a login
   * every call from here needs one too — including the status probes, which
   * otherwise report the gateway as down.
   */
  gatewayUser: process.env.GATEWAY_USER ?? "",
  gatewayPassword: process.env.GATEWAY_PASSWORD ?? "",
  /**
   * Virtual key for the inference path. With enforce_auth_on_inference set,
   * Bifrost rejects /v1 calls without one — which is the point: the wrapper
   * holds the only sanctioned key, so nothing can reach a provider while
   * bypassing redaction.
   */
  gatewayVirtualKey: process.env.GATEWAY_VIRTUAL_KEY ?? "",
  policyPath: process.env.POLICY_PATH ?? "/data/policy.json",
  postgresHost: process.env.POSTGRES_HOST ?? "localhost",
  postgresPort: Number(process.env.PG_PORT ?? 5432),
  /** Probes are for a status page — they should give up long before a user does. */
  probeTimeoutMs: 4000,
} as const;

/**
 * Authorization header for the upstream gateway, or nothing when it runs open.
 * Applied to the upstream hop only — a client authenticates to *this* service,
 * never to the gateway behind it.
 */
export function gatewayAuthHeader(): Record<string, string> {
  if (!config.gatewayUser && !config.gatewayPassword) return {};
  const encoded = Buffer.from(`${config.gatewayUser}:${config.gatewayPassword}`).toString("base64");
  return { authorization: `Basic ${encoded}` };
}

/** Credential for the inference path. Admin auth does not satisfy it. */
export function gatewayInferenceHeader(): Record<string, string> {
  return config.gatewayVirtualKey ? { "x-bf-vk": config.gatewayVirtualKey } : {};
}
