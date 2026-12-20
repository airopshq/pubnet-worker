import { classifyPlatform } from "./classify";

export interface Env {
  /** Secret: the one value from PubNet Setup that carries all of the settings below (see connection.ts). */
  PUBNET_CONNECTION?: string;
  /** e.g. https://pubnet.example/api/ingest */
  PUBNET_INGEST_URL?: string;
  /** Secret: the pnsite_ token from PubNet Setup. */
  PUBNET_INGEST_TOKEN?: string;
  /** Public install id from PubNet Setup, served for site verification. */
  PUBNET_INSTALL_ID?: string;
  /** Ed25519 public key (SPKI, base64) that signs the evidence config. Without it the Worker is analytics-only. */
  PUBNET_CONFIG_PUBLIC_KEY?: string;
}

/** Same shape as the AirOps Cloudflare Worker NDJSON feed, plus `kind` and `verified_bot`. */
export interface EdgeRecord {
  request_start_time: number;
  request_end_time: number;
  status_code: number;
  response_bytes?: number;
  method: string;
  url: string;
  user_agent: string;
  referer: string | null;
  kind: "agent" | "human" | "evidence";
  verified_bot?: boolean;
  accept_markdown?: boolean;
  rule_id?: string;
  unit_id?: string;
  outcome?: string;
  /** Lets PubNet count a redelivered record once. */
  event_id?: string;
}

export const VERIFY_PATH = "/.well-known/pubnet-verify.txt";

/** PubNet's placement sandbox loads pages as a reader would; its runs are neither reads nor page views. */
export function isSandbox(request: Request): boolean {
  return (request.headers.get("user-agent") ?? "").includes("PubNetSandbox/");
}
const INGEST_TIMEOUT_MS = 3000;


/**
 * Agents: every request, with the user agent. Humans: HTML page views only, with no user
 * agent, IP or cookies; PubNet keeps per-path daily counts and AI-answer referrals.
 */
export function buildRecord(request: Request, response: Response, start: number, end: number): EdgeRecord | null {
  if (isSandbox(request)) return null;
  const ua = request.headers.get("user-agent") ?? "";
  const isAgent = classifyPlatform(ua) !== "human";
  const base = {
    event_id: crypto.randomUUID(),
    request_start_time: start,
    request_end_time: end,
    status_code: response.status,
    method: request.method,
    url: request.url,
    referer: request.headers.get("referer"),
  };
  const length = Number(response.headers.get("content-length"));

  if (isAgent) {
    const cf = (request as Request & { cf?: { verifiedBotCategory?: string; botManagement?: { verifiedBot?: boolean } } }).cf;
    const verified = cf?.botManagement?.verifiedBot ?? (cf?.verifiedBotCategory ? true : undefined);
    return {
      ...base,
      user_agent: ua.slice(0, 512),
      kind: "agent",
      ...(Number.isFinite(length) && length > 0 ? { response_bytes: length } : {}),
      ...(verified !== undefined ? { verified_bot: verified } : {}),
      accept_markdown: (request.headers.get("accept") ?? "").includes("text/markdown"),
    };
  }

  const isPageView =
    request.method === "GET" && response.status < 400 && (response.headers.get("content-type") ?? "").includes("text/html");
  if (!isPageView) return null;
  return { ...base, url: humanUrl(request.url), referer: originOf(base.referer), user_agent: "", kind: "human" };
}

/** Drops the query string, except utm_source, which marks clicks from AI answers. */
function humanUrl(raw: string): string {
  const u = new URL(raw);
  const source = u.searchParams.get("utm_source");
  return `${u.origin}${u.pathname}${source ? `?utm_source=${encodeURIComponent(source)}` : ""}`;
}

function originOf(referer: string | null): string | null {
  if (!referer) return null;
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

/** One evidence outcome on a rule URL: "inserted" or the miss reason. Agents keep their user agent; humans don't. */
export function buildEvidenceRecord(request: Request, rule: { rule_id: string; unit_id: string }, outcome: string, start: number, end: number): EdgeRecord {
  const ua = request.headers.get("user-agent") ?? "";
  const u = new URL(request.url);
  return {
    event_id: crypto.randomUUID(),
    request_start_time: start,
    request_end_time: end,
    status_code: 200,
    method: request.method,
    url: `${u.origin}${u.pathname}`,
    user_agent: classifyPlatform(ua) === "human" ? "" : ua.slice(0, 512),
    referer: null,
    kind: "evidence",
    rule_id: rule.rule_id,
    unit_id: rule.unit_id,
    outcome,
  };
}

export async function send(env: Env, records: EdgeRecord[]): Promise<void> {
  await fetch(env.PUBNET_INGEST_URL!, {
    method: "POST",
    headers: { authorization: `Bearer ${env.PUBNET_INGEST_TOKEN}`, "content-type": "application/x-ndjson" },
    body: records.map((r) => JSON.stringify(r)).join("\n"),
    signal: AbortSignal.timeout(INGEST_TIMEOUT_MS),
  });
}
