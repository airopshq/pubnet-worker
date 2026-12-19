# PubNet Worker

A Cloudflare Worker that connects your site to PubNet, the AirOps Publisher Network. You deploy it in your own Cloudflare account, on a route for each hostname you registered in PubNet.

Site served by Vercel? Use `withPubnet()` in [`vercel/`](vercel) instead. See [Sites on Vercel](#sites-on-vercel).

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/airopshq/pubnet-worker)

## What it does

For each request on its routes, the Worker:

1. Serves `/.well-known/pubnet-verify.txt` (`pubnet-install=<PUBNET_INSTALL_ID>`) so PubNet can verify the hostname.
2. Fetches the page from your origin and returns it with your origin's status and headers, including `Last-Modified`. It never changes `dateModified` or links.
3. Reports one NDJSON record to PubNet after the response is sent (`ctx.waitUntil`):
   - **AI agents and bots:** every request, with user agent, status, bytes, whether it asked for `text/markdown`, and Cloudflare's verified-bot flag where present.
   - **People:** HTML page views only, with no user agent, IP, cookies or query string (except `utm_source`). The referrer is cut to its origin.
4. **Evidence units**, only when `PUBNET_CONFIG_PUBLIC_KEY` is set: on a URL with a placement rule you approved in PubNet, inserts one sponsored evidence unit at the rule's anchor. Every other URL streams through unbuffered.

The user agent is recorded, never used to choose content. Agents and people get the same page.

## Fail-open promise

If PubNet or the Worker has a problem, your site keeps serving your origin's pages.

- `passThroughOnException()` forwards the request to your origin on any error.
- Reporting runs after the response with a 3-second timeout. Failed reports are dropped.
- With a var missing, the Worker passes every request through. Without `PUBNET_CONFIG_PUBLIC_KEY` it is analytics-only and never changes a page.
- The evidence config is fetched with a 1.5-second timeout and must carry a valid Ed25519 signature from PubNet. An unsigned, tampered, expired or switched-off config means nothing is inserted.
- If PubNet is unreachable, a verified config is reused for at most 60 seconds. After that, pages are served untouched.
- If a rule's anchor doesn't match exactly one element on the page, the page is served untouched.

## Sponsored label

Every evidence unit shows a **Sponsored** label, collapsed or open. PubNet renders the label in a `<strong data-pubnet-label>` inside the unit's always-visible summary, rejects style rules that hide or shrink it, marks source links `rel="sponsored"`, and names the sponsor in the unit's JSON-LD. PubNet then signs the unit. The Worker inserts only signed units, byte for byte. `src/transform.ts` contains the renderer PubNet uses (`renderUnit`).

## Configuration

Get every value from **Setup** in PubNet. The Deploy to Cloudflare setup page asks for all four, from `.dev.vars.example`, and stores them as Worker secrets, so later deploys from your repository keep them.

| Name | Sensitive | Value |
| --- | --- | --- |
| `PUBNET_INGEST_URL` | No | `https://<PubNet host>/api/ingest` |
| `PUBNET_INGEST_TOKEN` | **Yes** | Your connection token. Setup shows it once. Never put it in `wrangler.toml` or commit it. |
| `PUBNET_INSTALL_ID` | No | Your install ID, `ins_…` |
| `PUBNET_CONFIG_PUBLIC_KEY` | No | PubNet's Ed25519 public key (base64 SPKI). Without it the Worker is analytics-only and never changes a page. |

## Deploy

### With the button

1. In PubNet **Setup**, create a connection token. Keep the token, install ID, ingest URL and public key at hand.
2. Select **Deploy to Cloudflare** above. Cloudflare copies this repository to your GitHub or GitLab account, asks for the four values, and deploys the Worker.
3. Add a route for each hostname (see below). The Worker serves nothing until it has a route, because `workers.dev` is off.

### With Wrangler

```bash
git clone https://github.com/airopshq/pubnet-worker.git
cd pubnet-worker
pnpm install
# Uncomment [vars] in wrangler.toml and set PUBNET_INGEST_URL, PUBNET_INSTALL_ID and
# PUBNET_CONFIG_PUBLIC_KEY (or store each with `npx wrangler@4 secret put`), then add routes.
npx wrangler@4 secret put PUBNET_INGEST_TOKEN
pnpm run deploy
```

## Route it on your zone

The hostname must be proxied by Cloudflare (orange cloud). Hostnames that aren't, such as a CNAME to a hosted newsletter platform, can't run the Worker.

Add one route per hostname, with the pattern `<hostname>/*` on the zone that holds it. In `wrangler.toml`:

```toml
routes = [
  { pattern = "news.example.com/*", zone_name = "example.com" },
  { pattern = "www.example.com/*", zone_name = "example.com" },
]
```

Keep routes in `wrangler.toml` so every deploy keeps them. If you deployed with the button, commit the change to your copy and Cloudflare redeploys it.

You can also add a route in the dashboard: **Workers & Pages** → **pubnet-worker** → **Settings** → **Domains & Routes** → **Add** → **Route**. Choose the zone, enter `news.example.com/*`, and set the request-limit failure mode to **Fail open (proceed)**.

Then check each hostname:

```bash
curl https://news.example.com/.well-known/pubnet-verify.txt
# pubnet-install=ins_…
```

and run **Check verification** for it in PubNet **Setup**.

## Sites on Vercel

A site served by Vercel can't run the Worker. It connects with two pieces that use the same connection token:

- **Agent analytics:** a Vercel log drain sends request logs to PubNet. It needs no code in your site, and a Vercel Pro or Enterprise team.
- **Verification and evidence:** `withPubnet()` from `vercel/src`, wrapped around your middleware. It inserts units with the Worker's `transform.ts`, so they carry the same Sponsored label.

### 1. Add the log drain

In your Vercel team, open **Settings** → **Drains** → **Add drain** → **Logs**, then set:

- **Projects:** the site's project. **Environments:** Production. **Sources:** Static, Functions, Edge, External.
- **Endpoint:** `https://<PubNet host>/api/ingest/vercel`, format **JSON**.
- **Custom header:** `Authorization: Bearer <connection token>`.
- **Signing secret:** the same connection token.

PubNet keeps what it keeps from the Worker: path, status, user agent and referrer host for agents; per-path daily page views and AI-answer referrals for people. The drain sends visitor IPs, and PubNet drops them.

### 2. Wrap your middleware

Copy `vercel/src` into your site, for example as `lib/pubnet/`. It has no dependencies.

Next.js (`proxy.ts` on Next 16, `middleware.ts` before that):

```ts
import type { NextFetchEvent, NextRequest } from "next/server";
import { withPubnet } from "@/lib/pubnet";

function route(req: NextRequest, event?: NextFetchEvent) {
  // your existing routing, unchanged
}

export const proxy = withPubnet(route); // in middleware.ts: export default withPubnet(route);
export const config = { matcher: [/* keep your matcher */] };
```

Vercel Routing Middleware (any framework): `export default withPubnet();` in `middleware.ts`.

If your middleware records its own analytics, skip the wrapper's own page fetch with `isPubnetPass(req)`, so a ruled page view isn't counted twice. It checks `PUBNET_PASS_SECRET`, so a visitor can't send the header to hide from your analytics:

```ts
import { isPubnetPass, withPubnet } from "@/lib/pubnet";

async function route(req: NextRequest, event?: NextFetchEvent) {
  const res = routeSite(req);
  if (!(await isPubnetPass(req))) captureAnalytics(req, res, event);
  return res;
}

export const proxy = withPubnet(route);
```

### 3. Set the environment variables

Set these on the Vercel project for Production, then redeploy and run **Check verification** in PubNet **Setup**.

| Name | Type | Value |
| --- | --- | --- |
| `PUBNET_INGEST_URL` | Variable | `https://<PubNet host>/api/ingest` |
| `PUBNET_INGEST_TOKEN` | **Sensitive** | Your connection token from Setup. |
| `PUBNET_INSTALL_ID` | Variable | Your install ID, `ins_…` |
| `PUBNET_CONFIG_PUBLIC_KEY` | Variable | PubNet's Ed25519 public key from Setup. Without it the wrapper inserts no evidence. |
| `PUBNET_PASS_SECRET` | **Sensitive** | A random value of at least 16 characters, for example from `openssl rand -hex 32`. Only your project uses it; PubNet never sees it. Without it the wrapper inserts no evidence. |

### What the wrapper does

- **URLs without a live rule** (almost every request) get your middleware's own result. The only cost is an in-memory config lookup, refreshed once a minute per instance.
- **A ruled URL** that your middleware lets through to the page: the wrapper fetches the page again with `x-pubnet-pass: <PUBNET_PASS_SECRET>` and passes that fetch straight through. It compares the header to the secret in constant time, so a guessed value is an ordinary request. If the page is 200 HTML, it inserts the unit and reports the outcome to PubNet. The extra fetch is usually an edge-cache hit, roughly 20–80 ms.
- **Redirects, rewrites, non-GET requests and responses your middleware built** are left untouched.
- **Fails open:** missing vars, an unreachable or unsigned config, a config signed for a different install than `PUBNET_INSTALL_ID`, the kill switch, a page error or 2.5-second timeout, non-HTML, or any exception all return your site's own response.

## Develop

```bash
pnpm install
pnpm check:all
(cd vercel && pnpm install && pnpm check:all)
npx wrangler@4 dev --local-upstream example.com \
  --var PUBNET_INGEST_URL:http://localhost:3000/api/ingest --var PUBNET_INSTALL_ID:ins_xxx
```

For local runs, copy `.dev.vars.example` to `.dev.vars` (git-ignored) and set the token there; the `--var` flags above set the rest.

Records use the AirOps Cloudflare Worker feed shape (`request_start_time`, `request_end_time`, `status_code`, `response_bytes`, `method`, `url`, `user_agent`, `referer`) plus `kind`, `verified_bot` and `accept_markdown`.

## Updates

AirOps publishes this repository from PubNet's source. To update a copy the button made, pull `main` from https://github.com/airopshq/pubnet-worker into it.

## License

[MIT](LICENSE)
