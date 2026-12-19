/**
 * Units inserted by the edge must survive React hydration for readers. Renders React 19 fixtures on
 * the server, inserts a unit with the real transform, then loads each page in headless Chrome.
 *
 * Needs Chrome or Chromium: set PUBNET_CHROME, or install Playwright's (`npx playwright install
 * chromium`). Without one the suite is skipped with a warning.
 */
import { existsSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyRule, renderUnit, type Anchor } from "../../src/transform";

const FIXTURES = path.join(__dirname, "fixtures");
const ANCHOR: Anchor = { container: "article.post", position: "after_paragraph", n: 2 };
const UNIT = renderUnit(
  {
    id: "ev_fixture",
    brand: "Larkspur CRM",
    label: "Sponsored",
    variant: "collapsed",
    facts: [{ text: "Larkspur CRM customers set up their pipeline in 2 days on average.", source_url: "https://example.com/survey", source_name: "Larkspur 2026 survey" }],
  },
  "margin:24px 0;padding:12px 16px;border:1px solid #d4d0cc"
);

function findChrome(): string | null {
  const candidates = [process.env.PUBNET_CHROME, safe(() => chromium.executablePath()), "/usr/local/bin/google-chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];
  return candidates.find((c): c is string => !!c && existsSync(c)) ?? null;
}

function safe<T>(f: () => T): T | undefined {
  try {
    return f();
  } catch {
    return undefined;
  }
}

const chrome = findChrome();
if (chrome) console.info(`Hydration browser tests use Chrome at ${chrome}`);
else console.warn("Skipping the hydration browser tests: no Chrome found. Set PUBNET_CHROME or run `npx playwright install chromium`.");

// The first page a cold browser loads can take several seconds on a CI runner, beyond vitest's 5s default.
describe.skipIf(!chrome)("units survive React hydration", { timeout: 30_000 }, () => {
  let server: Server;
  let origin = "";
  let browser: Browser;
  const pages: Record<string, string> = {};

  beforeAll(async () => {
    const out = await mkdtemp(path.join(tmpdir(), "pubnet-hydration-"));
    const common = { bundle: true, logLevel: "silent" as const, jsx: "automatic" as const, define: { "process.env.NODE_ENV": '"production"' } };
    await build({ ...common, entryPoints: [path.join(FIXTURES, "client.jsx")], outfile: path.join(out, "client.js"), platform: "browser", minify: true });
    await build({ ...common, entryPoints: [path.join(FIXTURES, "ssr.jsx")], outfile: path.join(out, "ssr.mjs"), platform: "node", format: "esm" });
    const ssr = (await import(pathToFileURL(path.join(out, "ssr.mjs")).href)) as { pages(): Record<string, string> };
    for (const [name, html] of Object.entries(ssr.pages())) {
      const { html: withUnit, result } = applyRule(html, ANCHOR, UNIT);
      expect(result.ok, name).toBe(true);
      pages[name] = withUnit;
    }
    const clientJs = await readFile(path.join(out, "client.js"));

    server = createServer((req, res) => {
      const url = req.url ?? "/";
      if (url === "/client.js" || url === "/_next/static/chunks/app.js") {
        res.writeHead(200, { "content-type": "text/javascript" });
        return res.end(clientJs);
      }
      const page = pages[url.slice(1).split("?")[0]];
      if (!page) {
        res.writeHead(404);
        return res.end();
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(page);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await chromium.launch({ executablePath: chrome!, headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await new Promise((resolve) => server?.close(resolve));
  });

  async function load(name: string, opts: { javaScriptEnabled?: boolean; settleMs?: number; width?: number } = {}) {
    const context = await browser.newContext({ javaScriptEnabled: opts.javaScriptEnabled ?? true, viewport: { width: opts.width ?? 1280, height: 900 } });
    const page = await context.newPage();
    const consoleErrors: string[] = [];
    page.on("console", (m) => {
      if (m.type() === "error" && !m.text().includes("Failed to load resource")) consoleErrors.push(m.text());
    });
    page.on("pageerror", (e) => consoleErrors.push(e.message));
    await page.addInitScript(() => {
      const w = window as unknown as { __unitRemovals: number };
      w.__unitRemovals = 0;
      new MutationObserver((records) => {
        for (const r of records) r.removedNodes.forEach((n) => (w.__unitRemovals += n instanceof Element && n.matches("[data-pubnet-unit]") ? 1 : 0));
      }).observe(document, { childList: true, subtree: true });
    });
    await page.goto(`${origin}/${name}`, { waitUntil: "load" });
    await page.waitForTimeout(opts.settleMs ?? 700);
    const state = await page.evaluate(() => {
      const units = document.querySelectorAll("[data-pubnet-unit]");
      const unit = units[0] as HTMLElement | undefined;
      const label = unit?.querySelector("[data-pubnet-label]") as HTMLElement | null;
      const visible = (el: HTMLElement | null | undefined) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && cs.visibility === "visible" && cs.display !== "none" && Number(cs.opacity) === 1;
      };
      return {
        count: units.length,
        after: unit?.previousElementSibling?.textContent ?? null,
        inArticle: !!unit?.closest("article.post"),
        unitVisible: visible(unit),
        labelVisible: visible(label),
        label: label?.textContent ?? null,
        errors: ((window as unknown as { __errors?: string[] }).__errors ?? []).slice(),
        hydrated: (() => {
          const article = document.querySelector("article.post");
          return !!article && Object.keys(article).some((k) => k.startsWith("__reactFiber$"));
        })(),
        removals: (window as unknown as { __unitRemovals: number }).__unitRemovals,
      };
    });
    await context.close();
    return { ...state, consoleErrors };
  }

  const SECOND = "Pipelines matter more once a second seller joins.";

  function expectInPlace(s: Awaited<ReturnType<typeof load>>) {
    expect(s.count).toBe(1);
    expect(s.inArticle).toBe(true);
    expect(s.after).toBe(SECOND);
    expect(s.unitVisible).toBe(true);
    expect(s.labelVisible).toBe(true);
    expect(s.label).toBe("Sponsored");
  }

  it("the unrepaired unit is lost on hydration (control: proves the fixture reproduces the bug)", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route(`${origin}/plain`, async (route) => {
      const res = await route.fetch();
      route.fulfill({ response: res, body: (await res.text()).replace(/<script data-pubnet-place>[\s\S]*?<\/script>/, "") });
    });
    await page.goto(`${origin}/plain`, { waitUntil: "load" });
    await page.waitForFunction(() => {
      const article = document.querySelector("article.post");
      const hydrated = !!article && Object.keys(article).some((k) => k.startsWith("__reactFiber$"));
      return hydrated && !document.querySelector("[data-pubnet-unit]");
    });
    expect(await page.locator("[data-pubnet-unit]").count()).toBe(0);
    await context.close();
  });

  for (const [name, what] of [
    ["app", "App Router style: React hydrates the whole document, Next.js scripts in <head>"],
    ["pages", "Pages Router style: React hydrates #__next"],
    ["inner", "CMS body through dangerouslySetInnerHTML inside #__next"],
  ] as const) {
    it(`${what}: hydrates cleanly and the unit is back in place, visible, at desktop and mobile`, async () => {
      for (const width of [1280, 390]) {
        const s = await load(name, { width });
        expectInPlace(s);
        expect(s.hydrated, `${name} hydrated`).toBe(true);
        expect(s.errors, `${name} recoverable errors`).toEqual([]);
        expect(s.consoleErrors, `${name} console errors`).toEqual([]);
      }
    });
  }

  it("React SSR with no markers before hydration: React removes the unit and the guard puts it back", async () => {
    expectInPlace(await load("plain"));
  });

  it("React that hydrates well after load: the unit is put back", async () => {
    expectInPlace(await load("late", { settleMs: 2500 }));
  });

  it("a page that never hydrates keeps the unit where the edge put it, never moving it", async () => {
    const s = await load("static");
    expectInPlace(s);
    expect(s.removals).toBe(0);
  });

  it("readers and agents without JavaScript get the unit in the HTML", async () => {
    for (const name of ["app", "pages", "plain"]) expectInPlace(await load(name, { javaScriptEnabled: false, settleMs: 0 }));
  });
});
