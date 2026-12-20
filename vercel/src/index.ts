/**
 * PubNet for sites served by Vercel. Wrap the site's middleware (Next.js `proxy.ts`/`middleware.ts`,
 * or Vercel Routing Middleware) with `withPubnet()`. It serves the verification file and inserts
 * approved evidence on URLs with a live rule, reusing the Worker's transform. Agent analytics come
 * from the Vercel log drain, not from here. Any failure returns the site's own response.
 */
import { classifyPlatform } from "./classify";
import { getConfig, ruleFor, type EdgeRule } from "./config";
import { applyRule } from "./transform";
import { connectionVars } from "./connection";

export { resetConfigCache } from "./config";

export interface PubnetEnv {
  /** Secret: the one value from PubNet Setup that carries all of the settings below (see connection.ts). */
  PUBNET_CONNECTION?: string;
  /** e.g. https://pubnet.example/api/ingest */
  PUBNET_INGEST_URL?: string;
  /** Secret: the pnsite_ token from PubNet Setup. */
  PUBNET_INGEST_TOKEN?: string;
  /** Public install id from PubNet Setup, served for site verification. */
  PUBNET_INSTALL_ID?: string;
  /** Ed25519 public key (SPKI, base64) that signs the evidence config. Without it nothing is inserted. */
  PUBNET_CONFIG_PUBLIC_KEY?: string;
  /** Secret, 16+ characters: marks the wrapper's own page fetch. Without it nothing is inserted. */
  PUBNET_PASS_SECRET?: string;
}

export const VERIFY_PATH = "/.well-known/pubnet-verify.txt";
/** Carries PUBNET_PASS_SECRET on the wrapper's own page fetch, which the wrapper passes straight through. */
export const PASS_HEADER = "x-pubnet-pass";
const MIN_PASS_SECRET = 16;
export const PASS_UA_MARK = "PubNetPass/1";
const PAGE_TIMEOUT_MS = 2500;
const REPORT_TIMEOUT_MS = 3000;

interface WaitUntil {
  waitUntil(promise: Promise<unknown>): void;
}

type Result = Response | null | undefined | void;
type Handler<Req extends Request, Ctx> = (request: Req, context: Ctx) => Result | Promise<Result>;

export interface PubnetOptions {
  env?: PubnetEnv;
  fetch?: typeof fetch;
}

/** Expands PUBNET_CONNECTION into the separate settings; its values win over any set separately. */
export function resolveEnv(env: PubnetEnv): PubnetEnv {
  return { ...env, ...connectionVars(env.PUBNET_CONNECTION) };
}

function readEnv(): PubnetEnv {
  const e: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {};
  return resolveEnv({
    PUBNET_CONNECTION: e.PUBNET_CONNECTION,
    PUBNET_INGEST_URL: e.PUBNET_INGEST_URL,
    PUBNET_INGEST_TOKEN: e.PUBNET_INGEST_TOKEN,
    PUBNET_INSTALL_ID: e.PUBNET_INSTALL_ID,
    PUBNET_CONFIG_PUBLIC_KEY: e.PUBNET_CONFIG_PUBLIC_KEY,
    PUBNET_PASS_SECRET: e.PUBNET_PASS_SECRET,
  });
}

function passSecret(env: PubnetEnv): string | null {
  const s = env.PUBNET_PASS_SECRET ?? "";
  return s.length >= MIN_PASS_SECRET ? s : null;
}

/** Constant-time equality: compares SHA-256 digests, so neither content nor length leaks through timing. */
async function sameSecret(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  const ax = new Uint8Array(x);
  const by = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < ax.length; i++) diff |= ax[i] ^ by[i];
  return diff === 0;
}

/**
 * True only for the wrapper's own page fetch (x-pubnet-pass carries PUBNET_PASS_SECRET). Sites use it
 * to skip their own analytics for that fetch, so a ruled page view is never counted twice.
 */
export async function isPubnetPass(request: Request, env: PubnetEnv = readEnv()): Promise<boolean> {
  const secret = passSecret(resolveEnv(env));
  const given = request.headers.get(PASS_HEADER);
  if (!secret || !given) return false;
  return sameSecret(given, secret);
}

/** True when the site's middleware let the request continue to the page (no redirect, rewrite or own response). */
function continuesToPage(result: Result): boolean {
  return !result || (result.headers.get("x-middleware-next") === "1" && !result.headers.has("x-middleware-rewrite"));
}

const HOP_HEADERS = ["host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade"];

async function fetchPage(request: Request, fetchImpl: typeof fetch, secret: string): Promise<Response | null> {
  const headers = new Headers(request.headers);
  for (const h of HOP_HEADERS) headers.delete(h);
  headers.set(PASS_HEADER, secret);
  headers.set("user-agent", `${request.headers.get("user-agent") ?? ""} ${PASS_UA_MARK}`.trim());
  try {
    return await fetchImpl(request.url, { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
  } catch {
    return null;
  }
}

/** The page's headers plus any the site's middleware added, minus ones that no longer match the body. */
function mergedHeaders(page: Response, result: Result): Headers {
  const headers = new Headers(page.headers);
  for (const h of ["content-length", "content-encoding", "transfer-encoding"]) headers.delete(h);
  if (result) {
    result.headers.forEach((value, key) => {
      if (!key.startsWith("x-middleware-") && key !== "content-length") headers.set(key, value);
    });
  }
  return headers;
}

function report(env: PubnetEnv, request: Request, rule: EdgeRule, outcome: string, start: number, fetchImpl: typeof fetch): Promise<unknown> {
  const ua = request.headers.get("user-agent") ?? "";
  // PubNet's placement sandbox loads pages as a reader would; its runs aren't reads.
  if (ua.includes("PubNetSandbox/")) return Promise.resolve();
  const u = new URL(request.url);
  const record = {
    request_start_time: start,
    request_end_time: Date.now(),
    status_code: 200,
    method: "GET",
    url: `${u.origin}${u.pathname}`,
    user_agent: classifyPlatform(ua) === "human" ? "" : ua.slice(0, 512),
    referer: null,
    kind: "evidence",
    rule_id: rule.rule_id,
    unit_id: rule.unit_id,
    outcome,
  };
  return fetchImpl(env.PUBNET_INGEST_URL!, {
    method: "POST",
    headers: { authorization: `Bearer ${env.PUBNET_INGEST_TOKEN}`, "content-type": "application/x-ndjson" },
    body: JSON.stringify(record),
    signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
  }).catch(() => undefined);
}

export function withPubnet<Req extends Request = Request, Ctx = WaitUntil | undefined>(handler?: Handler<Req, Ctx>, options: PubnetOptions = {}) {
  return async function pubnetMiddleware(request: Req, context: Ctx): Promise<Result> {
    const own = () => (handler ? handler(request, context) : undefined);
    let env: PubnetEnv;
    let url: URL;
    try {
      env = options.env ? resolveEnv(options.env) : readEnv();
      url = new URL(request.url);
      if (await isPubnetPass(request, env)) return own();
      if (url.pathname === VERIFY_PATH && env.PUBNET_INSTALL_ID) {
        return new Response(`pubnet-install=${env.PUBNET_INSTALL_ID}\n`, {
          headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
        });
      }
    } catch {
      return own();
    }

    const result = await own();
    if (request.method !== "GET" || !continuesToPage(result)) return result;

    try {
      const secret = passSecret(env);
      if (!secret) return result;
      const fetchImpl = options.fetch ?? fetch;
      const rule = ruleFor(await getConfig(env, fetchImpl), url);
      if (!rule) return result;
      const start = Date.now();
      const page = await fetchPage(request, fetchImpl, secret);
      if (!page || page.status !== 200 || !(page.headers.get("content-type") ?? "").includes("text/html")) return result;

      const { html, result: match } = applyRule(await page.text(), rule.anchor, rule.unit_html);
      const sent = report(env, request, rule, "reason" in match ? match.reason : "inserted", start, fetchImpl);
      const ctx = context as unknown as Partial<WaitUntil> | undefined;
      if (typeof ctx?.waitUntil === "function") ctx.waitUntil(sent);
      return new Response(html, { status: 200, headers: mergedHeaders(page, result) });
    } catch {
      return result;
    }
  };
}
