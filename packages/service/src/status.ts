/**
 * Console status aggregation.
 *
 * Gathered here rather than in the browser: the other services sit on sibling
 * ports and send no CORS headers, so a page fetching them directly would see
 * opaque failures it could not distinguish from an outage. One same-origin call
 * also keeps the page honest about what "up" means — the answer is whatever
 * this process could actually reach.
 */

import { connect } from "node:net";
import type { Policy } from "@gateway-patterns/core";
import { config, gatewayAuthHeader } from "./config.js";

export type Health = "ok" | "degraded" | "down";

export interface ServiceStatus {
  name: string;
  blurb: string;
  status: Health;
  latency_ms: number | null;
  error: string | null;
  meta: { k: string; v: string; tone?: Health }[];
  addr: string | null;
  ui_port?: number;
  ui_path?: string;
  ui_label?: string;
}

async function timed<T>(fn: () => Promise<T>): Promise<[T | null, number, string | null]> {
  const started = performance.now();
  try {
    const value = await fn();
    return [value, Math.round((performance.now() - started) * 10) / 10, null];
  } catch (err) {
    return [null, Math.round((performance.now() - started) * 10) / 10, String(err)];
  }
}

async function getJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(config.probeTimeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function getText(url: string, headers: Record<string, string> = {}): Promise<string> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(config.probeTimeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function bifrost(): Promise<ServiceStatus> {
  // Bifrost has no /api/health — that path falls through to its SPA and returns
  // HTML with a 200, so it is useless as a signal. Parse /api/config instead.
  const auth = gatewayAuthHeader();
  const [cfg, ms, err] = await timed(() => getJson(`${config.gatewayUrl}/api/config`, auth));
  const base: ServiceStatus = {
    name: "Bifrost gateway",
    blurb: "Provider routing, virtual keys, request logs.",
    status: "down",
    latency_ms: ms,
    error: err,
    meta: [],
    addr: config.gatewayUrl,
    ui_port: 8080,
    ui_path: "/",
    ui_label: "Open gateway UI",
  };
  if (!cfg || typeof cfg !== "object") return base;

  const c = cfg as Record<string, unknown>;
  const [version] = await timed(() => getText(`${config.gatewayUrl}/api/version`, auth));
  const [providers] = await timed(() => getJson(`${config.gatewayUrl}/api/providers`, auth));
  const list = (providers as { providers?: { name: string }[] } | null)?.providers ?? [];
  const dbOk = c.is_db_connected === true;
  const logsOk = c.is_logs_connected === true;

  return {
    ...base,
    // A gateway that cannot reach its database is degraded, not dead.
    status: dbOk && logsOk ? "ok" : "degraded",
    error: null,
    meta: [
      { k: "version", v: (version ?? "unknown").replace(/"/g, "") },
      { k: "providers", v: list.length ? `${list.length} · ${list.map((p) => p.name).join(", ")}` : "none configured" },
      { k: "database", v: dbOk ? "connected" : "disconnected", tone: dbOk ? "ok" : "degraded" },
      { k: "logging", v: logsOk ? "connected" : "disconnected", tone: logsOk ? "ok" : "degraded" },
      { k: "cache", v: c.is_cache_connected === true ? "connected" : "not configured" },
    ],
  };
}

async function wrapper(policy: Policy): Promise<ServiceStatus> {
  const active = Object.values(policy.entities ?? {}).filter((r) => r.enabled).length;
  const total = Object.keys(policy.entities ?? {}).length;
  return {
    name: "PII policy wrapper",
    blurb: "Redaction policy, playground and the redacting /v1 endpoint.",
    // A guard switched off should never render as a clean green light.
    status: policy.enabled ? "ok" : "degraded",
    latency_ms: 0,
    error: null,
    meta: [
      { k: "redaction", v: policy.enabled ? "enabled" : "bypassed", tone: policy.enabled ? "ok" : "degraded" },
      { k: "entities active", v: `${active} of ${total}` },
      { k: "pseudonymise", v: policy.pseudonymize ? "on" : "off" },
      { k: "language", v: policy.language },
    ],
    addr: `http://localhost:${config.port}`,
    ui_port: config.port,
    ui_path: "/",
    ui_label: "Open policy UI",
  };
}

async function presidio(name: string, blurb: string, url: string): Promise<ServiceStatus> {
  const [text, ms, err] = await timed(() => getText(`${url}/health`));
  return {
    name,
    blurb,
    status: text ? "ok" : "down",
    latency_ms: ms,
    error: err,
    meta: text ? [{ k: "health", v: text.trim(), tone: "ok" }] : [],
    addr: url,
  };
}

async function postgres(gatewaySeesDb: boolean): Promise<ServiceStatus> {
  const [, ms, err] = await timed(
    () =>
      new Promise<void>((resolve, reject) => {
        const sock = connect({ host: config.postgresHost, port: config.postgresPort });
        const done = (e?: Error) => {
          sock.destroy();
          e ? reject(e) : resolve();
        };
        sock.setTimeout(config.probeTimeoutMs, () => done(new Error("timeout")));
        sock.once("connect", () => done());
        sock.once("error", done);
      }),
  );
  const listening = err === null;
  return {
    name: "Postgres",
    blurb: "Bifrost config, request logs and governance state.",
    // The socket being open proves nothing about auth or database health, so
    // cross-reference what the gateway itself reports before calling it green.
    status: !listening ? "down" : gatewaySeesDb ? "ok" : "degraded",
    latency_ms: ms,
    error: err,
    meta: [
      { k: "socket", v: listening ? "listening" : "unreachable", tone: listening ? "ok" : "down" },
      { k: "gateway sees", v: gatewaySeesDb ? "connected" : "disconnected", tone: gatewaySeesDb ? "ok" : "degraded" },
    ],
    addr: `${config.postgresHost}:${config.postgresPort}`,
  };
}

export async function consoleStatus(policy: Policy) {
  const started = performance.now();
  const gateway = await bifrost();
  const gatewaySeesDb = gateway.meta.some((m) => m.k === "database" && m.v === "connected");

  const rest = await Promise.all([
    wrapper(policy),
    presidio("Presidio analyzer", "Detects entities in submitted text.", config.analyzerUrl),
    presidio("Presidio anonymizer", "Applies the operator for each detection.", config.anonymizerUrl),
    postgres(gatewaySeesDb),
  ]);

  const services = [gateway, ...rest];
  const overall: Health = services.some((s) => s.status === "down")
    ? "down"
    : services.some((s) => s.status === "degraded")
      ? "degraded"
      : "ok";

  return {
    overall,
    generated_at: new Date().toISOString(),
    elapsed_ms: Math.round((performance.now() - started) * 10) / 10,
    services,
  };
}
