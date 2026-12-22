import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PASS_HEADER, VERIFY_PATH, isPubnetPass, resetConfigCache, withPubnet, type PubnetEnv } from "../src/index";
import type { EdgeConfig } from "../src/config";

const toB64 = (buf: ArrayBuffer) => Buffer.from(buf).toString("base64");
const GPTBOT = "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)";
const PAGE = "<html><body><article><p>One</p><p>Two</p></article></body></html>";
const UNIT = '<aside class="pubnet-evidence">Sponsored</aside>';
const PASS = "pass-secret-0123456789abcdef";
const ENV: PubnetEnv = { PUBNET_INGEST_URL: "https://pubnet.test/api/ingest", PUBNET_INGEST_TOKEN: "pnsite_testtoken123456", PUBNET_INSTALL_ID: "ins_abc", PUBNET_PASS_SECRET: PASS };
let keys: CryptoKeyPair;

beforeAll(async () => {
  keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  ENV.PUBNET_CONFIG_PUBLIC_KEY = toB64((await crypto.subtle.exportKey("spki", keys.publicKey)) as ArrayBuffer);
});
beforeEach(() => resetConfigCache());

function config(over: Partial<EdgeConfig> = {}): EdgeConfig {
  return {
    install_id: "ins_abc",
    generated_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 300_000).toISOString(),
    kill_all: false,
    rules: [{ rule_id: "rule_1", unit_id: "ev_1", host: "news.example.com", path: "/guide/", anchor: { container: "article", position: "after_paragraph", n: 1 }, unit_html: UNIT }],
    ...over,
  };
}

interface Fake {
  fetch: typeof fetch;
  calls: Array<{ url: string; init?: RequestInit }>;
  reports: Array<Record<string, unknown>>;
}

async function fake(opts: { cfg?: EdgeConfig | "fail" | "badsig"; page?: () => Promise<Response> } = {}): Promise<Fake> {
  const cfg = opts.cfg ?? config();
  const body = typeof cfg === "string" ? "{}" : JSON.stringify(cfg);
  const signature = toB64(await crypto.subtle.sign({ name: "Ed25519" }, keys.privateKey, new TextEncoder().encode(body)));
  const out: Fake = { calls: [], reports: [], fetch: undefined as unknown as typeof fetch };
  out.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    out.calls.push({ url, init });
    if (url.endsWith("/api/edge/config")) {
      if (cfg === "fail") throw new Error("down");
      return new Response(body, { headers: { "x-pubnet-signature": cfg === "badsig" ? toB64(new Uint8Array(64).buffer) : signature } });
    }
    if (url === ENV.PUBNET_INGEST_URL) {
      out.reports.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 202 });
    }
    return opts.page ? opts.page() : new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8", "content-length": String(PAGE.length), "cache-control": "public, max-age=60" } });
  }) as typeof fetch;
  return out;
}

const next = (extra: Record<string, string> = {}) => new Response(null, { headers: { "x-middleware-next": "1", ...extra } });
const req = (p: string, init: RequestInit = {}) => new Request(`https://news.example.com${p}`, { headers: { "user-agent": GPTBOT }, ...init });
const ctx = () => {
  const pending: Promise<unknown>[] = [];
  return { waitUntil: (p: Promise<unknown>) => pending.push(p), pending };
};

describe("withPubnet", () => {
  it("inserts evidence on a ruled URL, keeps the site's headers and reports the outcome", async () => {
    const f = await fake();
    const c = ctx();
    const mw = withPubnet(() => next({ "x-robots-tag": "noindex" }), { env: ENV, fetch: f.fetch });
    const res = (await mw(req("/guide/"), c)) as Response;
    await Promise.all(c.pending);
    expect(await res.text()).toBe(`<html><body><article><p>One</p>${UNIT}<p>Two</p></article></body></html>`);
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    expect(res.headers.get("content-length")).toBeNull();
    expect(res.headers.has("x-middleware-next")).toBe(false);
    const pageCall = f.calls.find((c) => c.url === "https://news.example.com/guide/")!;
    const sent = new Headers(pageCall.init?.headers);
    expect(sent.get(PASS_HEADER)).toBe(PASS);
    expect(sent.get("user-agent")).toBe(`${GPTBOT} PubNetPass/1`);
    expect(f.reports).toEqual([expect.objectContaining({ kind: "evidence", rule_id: "rule_1", unit_id: "ev_1", outcome: "inserted", user_agent: GPTBOT, url: "https://news.example.com/guide/" })]);
  });

  it("inserts for the PubNet sandbox without reporting it as a read", async () => {
    const f = await fake();
    const c = ctx();
    const res = (await withPubnet(undefined, { env: ENV, fetch: f.fetch })(req("/guide/", { headers: { "user-agent": `${GPTBOT} PubNetSandbox/1.0` } }), c)) as Response;
    await Promise.all(c.pending);
    expect(await res.text()).toContain(UNIT);
    expect(f.reports).toEqual([]);
  });

  it("leaves unruled URLs, non-GETs, redirects, rewrites and its own fetch to the site", async () => {
    const f = await fake();
    const mw = withPubnet((r: Request) => (new URL(r.url).pathname === "/old" ? Response.redirect("https://news.example.com/guide/", 308) : next()), { env: ENV, fetch: f.fetch });
    expect(((await mw(req("/other/"), ctx())) as Response).headers.get("x-middleware-next")).toBe("1");
    expect(((await mw(req("/guide/", { method: "POST" }), ctx())) as Response).headers.get("x-middleware-next")).toBe("1");
    expect(((await mw(req("/old"), ctx())) as Response).status).toBe(308);
    expect(((await mw(req("/guide/", { headers: { [PASS_HEADER]: PASS, "user-agent": GPTBOT } }), ctx())) as Response).headers.get("x-middleware-next")).toBe("1");
    const rewrite = withPubnet(() => next({ "x-middleware-rewrite": "https://news.example.com/alt/" }), { env: ENV, fetch: f.fetch });
    expect(((await rewrite(req("/guide/"), ctx())) as Response).headers.get("x-middleware-rewrite")).toBeTruthy();
    expect(f.calls.filter((c) => !c.url.endsWith("/api/edge/config"))).toEqual([]);
  });

  it("works without a site handler (Vercel Routing Middleware) and serves the verification file", async () => {
    const f = await fake();
    const mw = withPubnet(undefined, { env: ENV, fetch: f.fetch });
    expect(await mw(req("/other/"), ctx())).toBeUndefined();
    const verify = (await mw(req(VERIFY_PATH), ctx())) as Response;
    expect(await verify.text()).toBe("pubnet-install=ins_abc\n");
    expect(await ((await mw(req("/guide/"), ctx())) as Response).text()).toContain(UNIT);
  });

  it("fails open: platform down, bad signature, kill switch, missing env, page errors", async () => {
    for (const cfg of ["fail", "badsig", config({ kill_all: true })] as const) {
      resetConfigCache();
      const f = await fake({ cfg });
      const r = await withPubnet(() => next(), { env: ENV, fetch: f.fetch })(req("/guide/"), ctx());
      expect((r as Response).headers.get("x-middleware-next")).toBe("1");
    }
    resetConfigCache();
    const f = await fake();
    expect(await withPubnet(undefined, { env: { PUBNET_INSTALL_ID: "ins_abc" }, fetch: f.fetch })(req("/guide/"), ctx())).toBeUndefined();
    for (const page of [
      async () => new Response("err", { status: 500, headers: { "content-type": "text/html" } }),
      async () => new Response("{}", { headers: { "content-type": "application/json" } }),
      async () => {
        throw new Error("timeout");
      },
    ]) {
      resetConfigCache();
      const g = await fake({ page });
      expect(await withPubnet(undefined, { env: ENV, fetch: g.fetch })(req("/guide/"), ctx())).toBeUndefined();
    }
  });

  it("serves the fetched page untouched and reports the reason when the anchor misses", async () => {
    const html = "<html><body><main><p>Only</p></main></body></html>";
    const f = await fake({ page: async () => new Response(html, { headers: { "content-type": "text/html" } }) });
    const c = ctx();
    const res = (await withPubnet(undefined, { env: ENV, fetch: f.fetch })(req("/guide/", { headers: { "user-agent": "Mozilla/5.0 Chrome/131" } }), c)) as Response;
    await Promise.all(c.pending);
    expect(await res.text()).toBe(html);
    expect(f.reports[0]).toMatchObject({ outcome: "container_not_found", user_agent: "" });
  });

  it("asks the platform for config at most once a minute, even when it is down", async () => {
    const f = await fake({ cfg: "fail" });
    const mw = withPubnet(undefined, { env: ENV, fetch: f.fetch });
    await Promise.all([mw(req("/guide/"), ctx()), mw(req("/guide/"), ctx()), mw(req("/x/"), ctx())]);
    await mw(req("/guide/"), ctx());
    expect(f.calls.filter((c) => c.url.endsWith("/api/edge/config"))).toHaveLength(1);
  });
});

describe("pass secret", () => {
  it("accepts only the configured secret, and nothing when it's missing or short", async () => {
    const withHeader = (v: string) => req("/guide/", { headers: { [PASS_HEADER]: v } });
    expect(await isPubnetPass(withHeader(PASS), ENV)).toBe(true);
    for (const v of ["1", "", PASS.slice(0, -1), `${PASS}x`, PASS.toUpperCase()]) expect(await isPubnetPass(withHeader(v), ENV), v).toBe(false);
    expect(await isPubnetPass(req("/guide/"), ENV)).toBe(false);
    expect(await isPubnetPass(withHeader(PASS), { ...ENV, PUBNET_PASS_SECRET: undefined })).toBe(false);
    expect(await isPubnetPass(withHeader("short"), { ...ENV, PUBNET_PASS_SECRET: "short" })).toBe(false);
  });

  it("treats a guessed pass header as an ordinary request that still gets evidence", async () => {
    const f = await fake();
    const res = (await withPubnet(() => next(), { env: ENV, fetch: f.fetch })(req("/guide/", { headers: { [PASS_HEADER]: "1", "user-agent": GPTBOT } }), ctx())) as Response;
    expect(await res.text()).toContain(UNIT);
  });

  it("inserts nothing without a pass secret, but still serves the verification file", async () => {
    const f = await fake();
    const mw = withPubnet(() => next(), { env: { ...ENV, PUBNET_PASS_SECRET: undefined }, fetch: f.fetch });
    expect(((await mw(req("/guide/"), ctx())) as Response).headers.get("x-middleware-next")).toBe("1");
    expect(await ((await mw(req(VERIFY_PATH), ctx())) as Response).text()).toBe("pubnet-install=ins_abc\n");
    expect(f.calls).toEqual([]);
  });
});

describe("install binding", () => {
  it("fails open when a validly signed config names a different install", async () => {
    const f = await fake({ cfg: config({ install_id: "ins_someone_else" }) });
    const res = (await withPubnet(() => next(), { env: ENV, fetch: f.fetch })(req("/guide/"), ctx())) as Response;
    expect(res.headers.get("x-middleware-next")).toBe("1");
    expect(f.calls.filter((c) => !c.url.endsWith("/api/edge/config"))).toEqual([]);
  });

  it("fetches no config at all without PUBNET_INSTALL_ID", async () => {
    const f = await fake();
    await withPubnet(() => next(), { env: { ...ENV, PUBNET_INSTALL_ID: undefined }, fetch: f.fetch })(req("/guide/"), ctx());
    expect(f.calls).toEqual([]);
  });
});

describe("PUBNET_CONNECTION", () => {
  const connection = (data: Record<string, unknown>) => `pubnet1_${Buffer.from(JSON.stringify(data)).toString("base64url")}`;
  const only = (): PubnetEnv => ({
    PUBNET_CONNECTION: connection({ u: ENV.PUBNET_INGEST_URL, i: "ins_abc", t: ENV.PUBNET_INGEST_TOKEN, k: ENV.PUBNET_CONFIG_PUBLIC_KEY, p: PASS }),
  });

  it("is the only variable a site needs: verification, evidence and the pass secret all work", async () => {
    const f = await fake();
    const mw = withPubnet(() => next(), { env: only(), fetch: f.fetch });
    expect(await ((await mw(req(VERIFY_PATH), ctx())) as Response).text()).toBe("pubnet-install=ins_abc\n");
    const c = ctx();
    expect(await ((await mw(req("/guide/"), c)) as Response).text()).toContain(UNIT);
    await Promise.all(c.pending);
    const config = f.calls.find((x) => x.url.endsWith("/api/edge/config"))!;
    expect((config.init?.headers as Record<string, string>).authorization).toBe(`Bearer ${ENV.PUBNET_INGEST_TOKEN}`);
    expect(await isPubnetPass(req("/guide/", { headers: { [PASS_HEADER]: PASS } }), only())).toBe(true);
  });

  it("wins over separate variables; without it, or when it's malformed, they keep working", async () => {
    const f = await fake();
    const both = withPubnet(undefined, { env: { ...ENV, PUBNET_INSTALL_ID: "ins_old", ...only() }, fetch: f.fetch });
    expect(await ((await both(req(VERIFY_PATH), ctx())) as Response).text()).toBe("pubnet-install=ins_abc\n");
    const legacy = withPubnet(undefined, { env: { ...ENV, PUBNET_INSTALL_ID: "ins_old", PUBNET_CONNECTION: "pubnet1_x" }, fetch: f.fetch });
    expect(await ((await legacy(req(VERIFY_PATH), ctx())) as Response).text()).toBe("pubnet-install=ins_old\n");
  });
});

describe("shared code", () => {
  it("transform.ts, classify.ts and connection.ts are byte-identical to the Worker's", () => {
    for (const file of ["transform.ts", "classify.ts", "connection.ts"]) {
      const here = readFileSync(path.resolve(__dirname, "../src", file), "utf8");
      const edge = readFileSync(path.resolve(__dirname, "../../src", file), "utf8");
      expect(here, file).toBe(edge);
    }
  });
});
