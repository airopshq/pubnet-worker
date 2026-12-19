import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { configUrl, getConfig, resetConfigCache, verifyConfig, type EdgeConfig } from "../src/config";
import type { Env } from "../src/record";

let keys: CryptoKeyPair;
let PUB = "";
const toB64 = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const GPTBOT = "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)";
const ENV: Env = { PUBNET_INGEST_URL: "https://pubnet.test/api/ingest", PUBNET_INGEST_TOKEN: "pnsite_testtoken123456", PUBNET_INSTALL_ID: "ins_abc" };

beforeAll(async () => {
  keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  PUB = toB64((await crypto.subtle.exportKey("spki", keys.publicKey)) as ArrayBuffer);
  ENV.PUBNET_CONFIG_PUBLIC_KEY = PUB;
});
const PAGE = '<html><body><article><p>One</p><p>Two</p></article></body></html>';
const UNIT = '<aside class="pubnet-evidence">Sponsored</aside>';

function config(over: Partial<EdgeConfig> = {}): EdgeConfig {
  return {
    install_id: "ins_abc",
    generated_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 300_000).toISOString(),
    kill_all: false,
    rules: [{ rule_id: "rule_1", unit_id: "ev_1", host: "news.example.com", path: "/guide", anchor: { container: "article", position: "after_paragraph", n: 1 }, unit_html: UNIT }],
    ...over,
  };
}

async function signed(c: EdgeConfig, tamper = false) {
  const body = JSON.stringify(c);
  const sig = toB64(await crypto.subtle.sign({ name: "Ed25519" }, keys.privateKey, new TextEncoder().encode(body)));
  return new Response(tamper ? body.replace("ev_1", "ev_X") : body, { headers: { "x-pubnet-signature": sig } });
}

let ingested: Array<Record<string, unknown>> = [];
function stub(cfg: () => Response | Promise<Response>, page = PAGE) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === configUrl(ENV.PUBNET_INGEST_URL!)) return cfg();
      if (url === ENV.PUBNET_INGEST_URL) {
        ingested.push(...String(init?.body).split("\n").map((l) => JSON.parse(l)));
        return new Response("{}");
      }
      return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "last-modified": "Tue, 01 Dec 2026 00:00:00 GMT", "content-length": String(page.length) } });
    })
  );
}

async function get(path: string, ua = GPTBOT) {
  const waits: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
  const res = await worker.fetch(new Request(`https://news.example.com${path}`, { headers: { "user-agent": ua } }), ENV, ctx);
  await Promise.all(waits);
  return res;
}

beforeEach(() => {
  resetConfigCache();
  ingested = [];
});
afterEach(() => vi.unstubAllGlobals());

describe("signed config", () => {
  it("accepts only configs signed by the PubNet key", async () => {
    const good = await signed(config());
    expect(await verifyConfig(await good.text(), good.headers.get("x-pubnet-signature"), PUB)).toMatchObject({ install_id: "ins_abc" });
    const bad = await signed(config(), true);
    expect(await verifyConfig(await bad.text(), bad.headers.get("x-pubnet-signature"), PUB)).toBeNull();
    expect(await verifyConfig("{}", null, PUB)).toBeNull();
  });
});

describe("evidence insertion", () => {
  it("inserts on a rule URL, keeps origin headers and logs the read", async () => {
    stub(() => signed(config()));
    const res = await get("/guide");
    const html = await res.text();
    expect(html).toBe('<html><body><article><p>One</p><aside class="pubnet-evidence">Sponsored</aside><p>Two</p></article></body></html>');
    expect(res.headers.get("last-modified")).toBe("Tue, 01 Dec 2026 00:00:00 GMT");
    expect(res.headers.get("content-length")).toBeNull();
    expect(ingested.find((r) => r.kind === "evidence")).toMatchObject({ rule_id: "rule_1", unit_id: "ev_1", outcome: "inserted", user_agent: GPTBOT });
    expect(ingested.find((r) => r.kind === "agent")).toBeTruthy();
  });

  it("serves the page untouched and logs a miss when the anchor doesn't match once", async () => {
    stub(() => signed(config()), "<html><body><main><p>x</p></main></body></html>");
    const res = await get("/guide", "Mozilla/5.0 Chrome/120");
    expect(await res.text()).toBe("<html><body><main><p>x</p></main></body></html>");
    expect(ingested.find((r) => r.kind === "evidence")).toMatchObject({ outcome: "container_not_found", user_agent: "" });
  });

  it("never buffers or changes other URLs", async () => {
    stub(() => signed(config()));
    const res = await get("/other");
    expect(await res.text()).toBe(PAGE);
    expect(res.headers.get("content-length")).toBe(String(PAGE.length));
    expect(ingested.some((r) => r.kind === "evidence")).toBe(false);
  });

  it("inserts nothing when the config is tampered, expired, killed or unreachable", async () => {
    for (const cfg of [
      () => signed(config(), true),
      () => signed(config({ expires_at: new Date(Date.now() - 1000).toISOString() })),
      () => signed(config({ kill_all: true })),
      () => new Response("down", { status: 503 }),
    ]) {
      resetConfigCache();
      stub(cfg);
      expect(await (await get("/guide")).text()).toBe(PAGE);
    }
  });

  it("reuses a verified config for at most a minute once the platform is down, then serves pages untouched", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t0 = Date.now();
      stub(() => signed(config()));
      expect(await (await get("/guide")).text()).toContain(UNIT);
      stub(() => new Response("down", { status: 503 }));
      vi.setSystemTime(t0 + 30_000);
      expect(await (await get("/guide")).text()).toContain(UNIT);
      vi.setSystemTime(t0 + 61_000);
      expect(await (await get("/guide")).text()).toBe(PAGE);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays analytics-only without a public key", async () => {
    stub(() => signed(config()));
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
    const res = await worker.fetch(new Request("https://news.example.com/guide", { headers: { "user-agent": GPTBOT } }), { ...ENV, PUBNET_CONFIG_PUBLIC_KEY: undefined }, ctx);
    expect(await res.text()).toBe(PAGE);
  });
});

describe("config copies are per install", () => {
  const A = () => ({ ...ENV });
  const B = () => ({ ...ENV, PUBNET_INGEST_TOKEN: "pnsite_otherinstall987654", PUBNET_INSTALL_ID: "ins_b" });
  const configB = () => config({ install_id: "ins_b", rules: [{ ...config().rules[0], rule_id: "rule_b", unit_id: "ev_b", host: "b.example.com" }] });
  let platformUp = true;

  /** The platform answers each install's token with that install's config, or is down. */
  function platform() {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (!platformUp) return new Response("down", { status: 503 });
        const auth = new Headers(init?.headers).get("authorization");
        if (auth === `Bearer ${A().PUBNET_INGEST_TOKEN}`) return signed(config());
        if (auth === `Bearer ${B().PUBNET_INGEST_TOKEN}`) return signed(configB());
        return new Response("unauthorized", { status: 401 });
      })
    );
  }

  /** One Cache API shared by every Worker on the zone, as in a Cloudflare colo. */
  function zoneCache() {
    const store = new Map<string, Response>();
    vi.stubGlobal("caches", {
      default: {
        match: async (key: string) => store.get(key)?.clone(),
        put: async (key: string, res: Response) => void store.set(key, res.clone()),
      },
    });
    return store;
  }

  async function load(env: Env) {
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
    const config = await getConfig(env, ctx);
    await Promise.all(waits);
    return config;
  }

  beforeEach(() => {
    platformUp = true;
    platform();
  });

  it("memory: a config fetched for one install is never reused for another install or ingest URL", async () => {
    expect((await load(A()))?.install_id).toBe("ins_abc");
    expect((await load(B()))?.install_id).toBe("ins_b");
    platformUp = false;
    expect(await load({ ...B(), PUBNET_INGEST_URL: "https://other-pubnet.test/api/ingest" })).toBeNull();
  });

  it("Cache API: another install on the zone can't read this install's copy, and this install still can", async () => {
    const store = zoneCache();
    expect((await load(A()))?.install_id).toBe("ins_abc");
    expect(store.size).toBe(1);
    expect([...store.keys()].join()).not.toContain(A().PUBNET_INGEST_TOKEN!);
    resetConfigCache();
    platformUp = false;
    expect(await load(B())).toBeNull();
    expect((await load(A()))?.install_id).toBe("ins_abc");
  });

  it("Cache API: a redeploy with a new ingest URL doesn't read the old copy", async () => {
    zoneCache();
    await load(A());
    resetConfigCache();
    platformUp = false;
    expect(await load({ ...A(), PUBNET_INGEST_URL: "https://other-pubnet.test/api/ingest" })).toBeNull();
  });

  it("Cache API: a copy read by a new isolate keeps its fetch time, so reuse still ends a minute after the fetch", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      zoneCache();
      const t0 = Date.now();
      expect((await load(A()))?.install_id).toBe("ins_abc");
      platformUp = false;
      vi.setSystemTime(t0 + 45_000);
      resetConfigCache();
      expect((await load(A()))?.install_id).toBe("ins_abc");
      vi.setSystemTime(t0 + 61_000);
      expect(await load(A())).toBeNull();
      resetConfigCache();
      expect(await load(A())).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("Cache API: a copy without a fetch time is not reused", async () => {
    const store = zoneCache();
    await load(A());
    const [key, res] = [...store.entries()][0];
    const headers = new Headers(res.headers);
    headers.delete("x-pubnet-fetched-at");
    store.set(key, new Response(await res.clone().text(), { headers }));
    resetConfigCache();
    platformUp = false;
    expect(await load(A())).toBeNull();
  });
});
