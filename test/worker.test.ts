import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { VERIFY_PATH, buildRecord, isSandbox, type Env } from "../src/record";
import { classifyCrawlType, classifyPlatform } from "../src/classify";
import { connectionVars } from "../src/connection";

const connection = (data: Record<string, unknown>) => `pubnet1_${btoa(JSON.stringify(data)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;

const GPTBOT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)";
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const ENV: Env = { PUBNET_INGEST_URL: "https://pubnet.test/api/ingest", PUBNET_INGEST_TOKEN: "pnsite_testtoken123456", PUBNET_INSTALL_ID: "ins_abc" };

function ctx() {
  const waits: Promise<unknown>[] = [];
  return {
    waits,
    ctx: { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: vi.fn(), props: {} } as unknown as ExecutionContext,
  };
}

function htmlOrigin() {
  return new Response("<html><body><p>Hello</p></body></html>", {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "last-modified": "Tue, 01 Dec 2026 00:00:00 GMT" },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("classifier", () => {
  it("matches the AirOps platform and crawl-type rules", () => {
    expect(classifyPlatform(GPTBOT)).toBe("chat_gpt");
    expect(classifyCrawlType(GPTBOT)).toBe("ai_training");
    expect(classifyPlatform("Mozilla/5.0 (compatible; ChatGPT-User/1.0)")).toBe("chat_gpt");
    expect(classifyCrawlType("Mozilla/5.0 (compatible; ChatGPT-User/1.0)")).toBe("user_browse");
    expect(classifyPlatform("meta-externalfetcher/1.1")).toBe("meta");
    expect(classifyCrawlType("meta-externalfetcher/1.1")).toBe("user_browse");
    expect(classifyPlatform("Mozilla/5.0 (compatible; Googlebot/2.1)")).toBe("google");
    expect(classifyCrawlType("Mozilla/5.0 (compatible; Googlebot/2.1)")).toBe("other");
    expect(classifyPlatform("SomeCrawler/1.0")).toBe("other_bot");
    expect(classifyPlatform(CHROME)).toBe("human");
  });
});

describe("worker", () => {
  it("returns the origin response untouched and reports agent requests", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const origin = htmlOrigin();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, init });
      return url.startsWith(ENV.PUBNET_INGEST_URL!) ? new Response("{}") : origin;
    }));
    const { ctx: c, waits } = ctx();
    const res = await worker.fetch(new Request("https://news.example.com/a?x=1", { headers: { "user-agent": GPTBOT } }), ENV, c);
    await Promise.all(waits);

    expect(res).toBe(origin);
    expect(res.headers.get("last-modified")).toBe("Tue, 01 Dec 2026 00:00:00 GMT");
    const ingest = calls.find((x) => x.url === ENV.PUBNET_INGEST_URL)!;
    expect((ingest.init?.headers as Record<string, string>).authorization).toBe(`Bearer ${ENV.PUBNET_INGEST_TOKEN}`);
    const record = JSON.parse(String(ingest.init?.body));
    expect(record).toMatchObject({ kind: "agent", url: "https://news.example.com/a?x=1", user_agent: GPTBOT, status_code: 200, method: "GET" });
  });

  it("keeps serving the page when ingest fails", async () => {
    const origin = htmlOrigin();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(ENV.PUBNET_INGEST_URL!)) throw new Error("network down");
      return origin;
    }));
    const { ctx: c, waits } = ctx();
    const res = await worker.fetch(new Request("https://news.example.com/", { headers: { "user-agent": GPTBOT } }), ENV, c);
    await expect(Promise.all(waits)).resolves.toBeDefined();
    expect(res).toBe(origin);
  });

  it("passes through without reporting when unconfigured", async () => {
    const fetchMock = vi.fn(async () => htmlOrigin());
    vi.stubGlobal("fetch", fetchMock);
    const { ctx: c, waits } = ctx();
    await worker.fetch(new Request("https://news.example.com/", { headers: { "user-agent": GPTBOT } }), {}, c);
    expect(waits).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("serves the verification file", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { ctx: c } = ctx();
    const res = await worker.fetch(new Request(`https://news.example.com${VERIFY_PATH}`), ENV, c);
    expect(await res.text()).toBe("pubnet-install=ins_abc\n");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("marks failure handling as pass-through", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => htmlOrigin()));
    const { ctx: c } = ctx();
    await worker.fetch(new Request("https://news.example.com/"), ENV, c);
    expect(c.passThroughOnException).toHaveBeenCalled();
  });
});

describe("PUBNET_CONNECTION", () => {
  const value = connection({ u: "https://pubnet.test/api/ingest", i: "ins_abc", t: "pnsite_testtoken123456", k: "MCowBQYDK2VwAyEAkey" });

  it("unpacks the settings, and ignores anything malformed", () => {
    expect(connectionVars(value)).toEqual({
      PUBNET_INGEST_URL: "https://pubnet.test/api/ingest",
      PUBNET_INSTALL_ID: "ins_abc",
      PUBNET_INGEST_TOKEN: "pnsite_testtoken123456",
      PUBNET_CONFIG_PUBLIC_KEY: "MCowBQYDK2VwAyEAkey",
    });
    expect(connectionVars(`  ${value}\n`).PUBNET_INSTALL_ID).toBe("ins_abc");
    for (const bad of [undefined, "", "pnsite_testtoken123456", "pubnet1_!!", "pubnet1_e30", connection({ u: "ftp://x", i: "ins_abc", t: "t" }), connection({ u: "https://x", i: "abc", t: "t" })]) {
      expect(connectionVars(bad)).toEqual({});
    }
  });

  it("is all the Worker needs: it verifies and reports with the token inside", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, init });
      return url.startsWith("https://pubnet.test/") ? new Response("{}", { status: 404 }) : htmlOrigin();
    }));
    const only: Env = { PUBNET_CONNECTION: value };
    const verify = await worker.fetch(new Request(`https://news.example.com${VERIFY_PATH}`), only, ctx().ctx);
    expect(await verify.text()).toBe("pubnet-install=ins_abc\n");
    const { ctx: c, waits } = ctx();
    await worker.fetch(new Request("https://news.example.com/a", { headers: { "user-agent": GPTBOT } }), only, c);
    await Promise.all(waits);
    const ingest = calls.find((x) => x.url === "https://pubnet.test/api/ingest")!;
    expect((ingest.init?.headers as Record<string, string>).authorization).toBe("Bearer pnsite_testtoken123456");
  });

  it("wins over the separate variables, which keep working on their own", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const both: Env = { ...ENV, PUBNET_INSTALL_ID: "ins_old", PUBNET_CONNECTION: value };
    const res = await worker.fetch(new Request(`https://news.example.com${VERIFY_PATH}`), both, ctx().ctx);
    expect(await res.text()).toBe("pubnet-install=ins_abc\n");
    const broken: Env = { ...ENV, PUBNET_INSTALL_ID: "ins_old", PUBNET_CONNECTION: "pubnet1_broken" };
    const legacy = await worker.fetch(new Request(`https://news.example.com${VERIFY_PATH}`), broken, ctx().ctx);
    expect(await legacy.text()).toBe("pubnet-install=ins_old\n");
  });
});

describe("records", () => {
  it("strips user agent, query and referer path from human page views", () => {
    const req = new Request("https://news.example.com/best-tools?email=a@b.example&utm_source=chatgpt.com", {
      headers: { "user-agent": CHROME, referer: "https://chatgpt.com/c/123" },
    });
    const record = buildRecord(req, htmlOrigin(), 1, 2);
    expect(record).toEqual({
      event_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      request_start_time: 1,
      request_end_time: 2,
      status_code: 200,
      method: "GET",
      url: "https://news.example.com/best-tools?utm_source=chatgpt.com",
      referer: "https://chatgpt.com",
      user_agent: "",
      kind: "human",
    });
    expect(buildRecord(req, htmlOrigin(), 1, 2)!.event_id).not.toBe(record!.event_id);
  });

  it("skips human requests for assets and errors", () => {
    const css = new Response("body{}", { headers: { "content-type": "text/css" } });
    expect(buildRecord(new Request("https://news.example.com/a.css", { headers: { "user-agent": CHROME } }), css, 1, 2)).toBeNull();
    const notFound = new Response("nope", { status: 404, headers: { "content-type": "text/html" } });
    expect(buildRecord(new Request("https://news.example.com/x", { headers: { "user-agent": CHROME } }), notFound, 1, 2)).toBeNull();
  });

  it("skips PubNet sandbox runs, readers and agents alike", () => {
    for (const ua of [`${CHROME} PubNetSandbox/1.0`, `${GPTBOT} PubNetSandbox/1.0`]) {
      const req = new Request("https://news.example.com/best-tools", { headers: { "user-agent": ua } });
      expect(isSandbox(req)).toBe(true);
      expect(buildRecord(req, htmlOrigin(), 1, 2)).toBeNull();
    }
  });

  it("keeps agent 404s and markdown requests", () => {
    const notFound = new Response("nope", { status: 404, headers: { "content-type": "text/html" } });
    const req = new Request("https://news.example.com/missing", { headers: { "user-agent": GPTBOT, accept: "text/markdown" } });
    expect(buildRecord(req, notFound, 1, 2)).toMatchObject({ kind: "agent", status_code: 404, accept_markdown: true });
  });
});
