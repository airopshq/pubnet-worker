# PubNet for Vercel

`withPubnet()` serves PubNet's verification file and inserts approved, labelled evidence units for sites served by Vercel. Agent analytics come from a Vercel log drain. Setup, the five environment variables and `isPubnetPass()` are in [Sites on Vercel](../README.md#sites-on-vercel).

Copy `src/` into your site, for example as `lib/pubnet/`. It has no dependencies. `src/transform.ts` and `src/classify.ts` are byte-identical to the Worker's; a test checks it.

```bash
pnpm install
pnpm check:all
```
