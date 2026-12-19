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

/** Memory copy is reused for a minute; the platform's expiry (5 minutes) is never exceeded. */
export const REFRESH_AFTER_MS = 60_000;
const FETCH_TIMEOUT_MS = 1500;
const CACHE_KEY_BASE = "https://pubnet-config.invalid/";

let memory: { key: string; config: EdgeConfig; fetchedAt: number } | null = null;

/**
 * Every PubNet Worker on a zone shares the colo's Cache API, and every install's config is signed with
 * the same platform key, so copies are keyed by the config URL and install token. The key holds a hash,
 * never the token.
 */
export async function configCacheKey(env: ConfigEnv): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${configUrl(env.PUBNET_INGEST_URL!)}\n${env.PUBNET_INGEST_TOKEN}`));
  return CACHE_KEY_BASE + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function resetConfigCache(): void {
  memory = null;
}

function b64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Ed25519 check against the public key from PubNet Setup. Any failure means "no config". */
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

export function isUsable(config: EdgeConfig | null, now: number): config is EdgeConfig {
  return !!config && !config.kill_all && Date.parse(config.expires_at) > now;
}

export function configUrl(ingestUrl: string): string {
  const u = new URL(ingestUrl);
  u.pathname = "/api/edge/config";
  u.search = "";
  return u.href;
}

interface ConfigEnv {
  PUBNET_INGEST_URL?: string;
  PUBNET_INGEST_TOKEN?: string;
  PUBNET_CONFIG_PUBLIC_KEY?: string;
}

async function fetchSigned(env: ConfigEnv): Promise<{ body: string; signature: string | null } | null> {
  try {
    const res = await fetch(configUrl(env.PUBNET_INGEST_URL!), {
      headers: { authorization: `Bearer ${env.PUBNET_INGEST_TOKEN}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return { body: await res.text(), signature: res.headers.get("x-pubnet-signature") };
  } catch {
    return null;
  }
}

const FETCHED_AT_HEADER = "x-pubnet-fetched-at";

/**
 * Current config, or null (serve pages untouched). Order: a fresh memory copy, then the colo's
 * Cache API copy, then the platform. Both copies keep the time the platform was last asked, so a
 * config is reused for at most REFRESH_AFTER_MS whichever copy serves it. A copy past its expiry is
 * never used.
 */
export async function getConfig(env: ConfigEnv, ctx: ExecutionContext, now = Date.now()): Promise<EdgeConfig | null> {
  if (!env.PUBNET_INGEST_URL || !env.PUBNET_INGEST_TOKEN || !env.PUBNET_CONFIG_PUBLIC_KEY) return null;
  const key = await configCacheKey(env);
  if (memory && memory.key === key && now - memory.fetchedAt < REFRESH_AFTER_MS && isUsable(memory.config, now)) return memory.config;

  const cache = typeof caches !== "undefined" ? (caches as unknown as { default: Cache }).default : null;
  const cached = cache ? await cache.match(key).catch(() => undefined) : undefined;
  const cachedAt = Number(cached?.headers.get(FETCHED_AT_HEADER));
  if (cached && Number.isFinite(cachedAt) && cachedAt <= now && now - cachedAt < REFRESH_AFTER_MS) {
    const config = await verifyConfig(await cached.text(), cached.headers.get("x-pubnet-signature"), env.PUBNET_CONFIG_PUBLIC_KEY);
    if (config && Date.parse(config.expires_at) > now) {
      memory = { key, config, fetchedAt: cachedAt };
      return isUsable(config, now) ? config : null;
    }
  }

  const fresh = await fetchSigned(env);
  const config = fresh ? await verifyConfig(fresh.body, fresh.signature, env.PUBNET_CONFIG_PUBLIC_KEY) : null;
  if (!config) {
    memory = null;
    return null;
  }
  memory = { key, config, fetchedAt: now };
  if (cache && fresh) {
    ctx.waitUntil(
      cache
        .put(
          key,
          new Response(fresh.body, {
            headers: { "x-pubnet-signature": fresh.signature ?? "", [FETCHED_AT_HEADER]: String(now), "cache-control": `max-age=${REFRESH_AFTER_MS / 1000}` },
          })
        )
        .catch(() => undefined)
    );
  }
  return isUsable(config, now) ? config : null;
}

export function ruleFor(config: EdgeConfig | null, url: URL): EdgeRule | undefined {
  if (!config) return undefined;
  const host = url.hostname.toLowerCase();
  return config.rules.find((r) => r.host === host && r.path === url.pathname);
}
