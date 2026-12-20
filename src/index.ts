import { getConfig, ruleFor } from "./config";
import { VERIFY_PATH, buildEvidenceRecord, buildRecord, isSandbox, send, type EdgeRecord, type Env } from "./record";
import { applyRule } from "./transform";
import { connectionVars } from "./connection";

/** The entry module may only export handlers; helpers live in other modules. */
export default {
  async fetch(request: Request, rawEnv: Env, ctx: ExecutionContext): Promise<Response> {
    // Any exception below forwards the request to the origin untouched.
    ctx.passThroughOnException();
    const env: Env = { ...rawEnv, ...connectionVars(rawEnv.PUBNET_CONNECTION) };

    const url = new URL(request.url);
    if (url.pathname === VERIFY_PATH && env.PUBNET_INSTALL_ID) {
      return new Response(`pubnet-install=${env.PUBNET_INSTALL_ID}\n`, {
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }

    const startedAt = Date.now();
    const [response, config] = await Promise.all([fetch(request), request.method === "GET" ? getConfig(env, ctx).catch(() => null) : null]);
    const records: EdgeRecord[] = [];
    let served = response;

    // Only URLs with a live rule are buffered; every other page streams through untouched.
    const rule = ruleFor(config, url);
    if (rule && response.status === 200 && (response.headers.get("content-type") ?? "").includes("text/html")) {
      const original = response.clone();
      try {
        const { html, result } = applyRule(await response.text(), rule.anchor, rule.unit_html);
        if (result.ok) {
          const headers = new Headers(original.headers);
          headers.delete("content-length");
          served = new Response(html, { status: original.status, statusText: original.statusText, headers });
        } else {
          served = original;
        }
        if (!isSandbox(request)) records.push(buildEvidenceRecord(request, rule, result.ok ? "inserted" : result.reason, startedAt, Date.now()));
      } catch {
        served = original;
      }
    }

    try {
      const record = buildRecord(request, response, startedAt, Date.now());
      if (record) records.push(record);
      if (records.length && env.PUBNET_INGEST_URL && env.PUBNET_INGEST_TOKEN) {
        ctx.waitUntil(send(env, records).catch(() => undefined));
      }
    } catch {
      // Logging never affects the page.
    }
    return served;
  },
};
