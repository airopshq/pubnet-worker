import type { Anchor } from "./transform";

export interface EdgeRule {
  rule_id: string;
  unit_id: string;
  host: string;
  path: string;
  anchor: Anchor;
  unit_html: string;
}

export interface EdgeConfig {
  install_id: string;
  generated_at: string;
  expires_at: string;
  kill_all: boolean;
  rules: EdgeRule[];
}

export interface ConfigEnv {
  PUBNET_INGEST_URL?: string;
  PUBNET_INSTALL_ID?: string;
  PUBNET_INGEST_TOKEN?: string;
  PUBNET_CONFIG_PUBLIC_KEY?: string;
}

/** Memory copy is reused for a minute per instance; the platform's expiry (5 minutes) is never exceeded. */
export const REFRESH_AFTER_MS = 60_000;
const FETCH_TIMEOUT_MS = 1500;

let memory: { config: EdgeConfig | null; fetchedAt: number } | null = null;
let inflight: Promise<EdgeConfig | null> | null = null;

export function resetConfigCache(): void {
  memory = null;
  inflight = null;
}

function b64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Ed25519 check against the public key from PubNet. Any failure means "no config". */
export async function verifyConfig(body: string, signatureB64: string | null, publicKeyB64: string): Promise<EdgeConfig | null> {
  if (!signatureB64) return null;
  try {
    const key = await crypto.subtle.importKey("spki", b64(publicKeyB64), { name: "Ed25519" }, false, ["verify"]);
    const ok = await crypto.subtle.verify({ name: "Ed25519" }, key, b64(signatureB64), new TextEncoder().encode(body));
    return ok ? (JSON.parse(body) as EdgeConfig) : null;
  } catch {
    return null;
  }
}

export function configUrl(ingestUrl: string): string {
  const u = new URL(ingestUrl);
  u.pathname = "/api/edge/config";
  u.search = "";
  return u.href;
}

function usable(config: EdgeConfig | null, now: number): EdgeConfig | null {
  return config && !config.kill_all && Date.parse(config.expires_at) > now ? config : null;
}

async function load(env: ConfigEnv, fetchImpl: typeof fetch): Promise<EdgeConfig | null> {
  try {
    const res = await fetchImpl(configUrl(env.PUBNET_INGEST_URL!), {
      headers: { authorization: `Bearer ${env.PUBNET_INGEST_TOKEN}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const config = await verifyConfig(await res.text(), res.headers.get("x-pubnet-signature"), env.PUBNET_CONFIG_PUBLIC_KEY!);
    // A validly signed config for another install is not ours to apply.
    return config && config.install_id === env.PUBNET_INSTALL_ID ? config : null;
  } catch {
    return null;
  }
}

/**
 * Current config, or null (serve pages untouched). A failed fetch is remembered for the same minute,
 * so an unreachable platform costs one timeout per instance per minute, not one per request.
 */
export async function getConfig(env: ConfigEnv, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<EdgeConfig | null> {
  if (!env.PUBNET_INGEST_URL || !env.PUBNET_INGEST_TOKEN || !env.PUBNET_CONFIG_PUBLIC_KEY || !env.PUBNET_INSTALL_ID) return null;
  if (memory && now - memory.fetchedAt < REFRESH_AFTER_MS) return usable(memory.config, now);
  inflight ??= load(env, fetchImpl).finally(() => {
    inflight = null;
  });
  const config = await inflight;
  memory = { config, fetchedAt: now };
  return usable(config, now);
}

export function ruleFor(config: EdgeConfig | null, url: URL): EdgeRule | undefined {
  if (!config) return undefined;
  const host = url.hostname.toLowerCase();
  return config.rules.find((r) => r.host === host && r.path === url.pathname);
}
