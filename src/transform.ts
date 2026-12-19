/**
 * Per-URL evidence insertion. PubNet's preview runs a byte-for-byte copy of this file, so both
 * produce the same HTML.
 *
 * The anchor's container must match exactly one element and, for after_paragraph, contain at
 * least n paragraphs; otherwise nothing is inserted and the page is served untouched.
 */

export type Anchor =
  | { container: string; position: "after_paragraph"; n: number }
  | { container: string; position: "append" };

export interface EvidenceFact {
  text: string;
  source_url: string;
  source_name: string;
}

export interface EvidenceUnit {
  id: string;
  brand: string;
  label: string;
  facts: EvidenceFact[];
  variant: "collapsed" | "full";
}

export type MatchResult =
  | { ok: true; index: number; paragraphs: number }
  | { ok: false; reason: "invalid_selector" | "container_not_found" | "container_ambiguous" | "paragraph_missing"; found?: number };

interface SimpleSelector {
  tag?: string;
  id?: string;
  classes: string[];
}

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

export function parseSelector(selector: string): SimpleSelector | null {
  const m = /^([a-z][a-z0-9-]*)?((?:[.#][a-zA-Z0-9_-]+)*)$/.exec(selector.trim());
  if (!m || (!m[1] && !m[2])) return null;
  const sel: SimpleSelector = { tag: m[1]?.toLowerCase(), classes: [] };
  for (const part of m[2].match(/[.#][a-zA-Z0-9_-]+/g) ?? []) {
    if (part[0] === "#") sel.id = part.slice(1);
    else sel.classes.push(part.slice(1));
  }
  return sel;
}

/** Replaces comments, scripts, styles and templates with spaces of equal length, so offsets stay valid. */
function mask(html: string): string {
  return html.replace(/<!--[\s\S]*?-->|<(script|style|template|noscript)\b[\s\S]*?<\/\1\s*>/gi, (m) => " ".repeat(m.length));
}

function attr(attrs: string, name: string): string | null {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(attrs);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : null;
}

function matches(tag: string, attrs: string, sel: SimpleSelector): boolean {
  if (sel.tag && sel.tag !== tag) return false;
  if (sel.id && attr(attrs, "id") !== sel.id) return false;
  if (sel.classes.length) {
    const cls = new Set((attr(attrs, "class") ?? "").split(/\s+/).filter(Boolean));
    if (!sel.classes.every((c) => cls.has(c))) return false;
  }
  return true;
}

interface Tag {
  name: string;
  closing: boolean;
  selfClosing: boolean;
  attrs: string;
  start: number;
  end: number;
}

function tags(html: string): Tag[] {
  const out: Tag[] = [];
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    out.push({ name: m[2].toLowerCase(), closing: m[1] === "/", selfClosing: m[3].trim().endsWith("/"), attrs: m[3], start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/** Where the unit goes, or why it can't go anywhere. */
export function findInsertion(html: string, anchor: Anchor): MatchResult {
  const sel = parseSelector(anchor.container);
  if (!sel) return { ok: false, reason: "invalid_selector" };
  const all = tags(mask(html));
  const opens = all.filter((t) => !t.closing && matches(t.name, t.attrs, sel));
  if (opens.length === 0) return { ok: false, reason: "container_not_found" };
  if (opens.length > 1) return { ok: false, reason: "container_ambiguous", found: opens.length };

  const open = opens[0];
  const startIdx = all.indexOf(open);
  let depth = 0;
  let close: Tag | null = null;
  const paragraphEnds: number[] = [];
  for (let i = startIdx; i < all.length; i++) {
    const t = all[i];
    if (t.name === open.name && !VOID.has(t.name) && !t.selfClosing) {
      depth += t.closing ? -1 : 1;
      if (depth === 0) {
        close = t;
        break;
      }
    }
    if (t.name === "p" && t.closing) paragraphEnds.push(t.end);
  }
  if (!close) return { ok: false, reason: "container_not_found" };

  if (anchor.position === "append") return { ok: true, index: close.start, paragraphs: paragraphEnds.length };
  const n = Math.trunc(anchor.n);
  if (n < 1 || paragraphEnds.length < n) return { ok: false, reason: "paragraph_missing", found: paragraphEnds.length };
  return { ok: true, index: paragraphEnds[n - 1], paragraphs: paragraphEnds.length };
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function safeUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : "#";
  } catch {
    return "#";
  }
}

/**
 * Inline script, the unit's last child. React hydration discards server HTML it didn't render, so on
 * a page that will hydrate (React markers, Next.js scripts) the unit leaves the DOM before hydration
 * starts and goes back in the same spot once React has adopted that spot. If hydration removes it
 * anyway, it is put back for 20 seconds while the URL is unchanged. It only moves the unit, never
 * styles it; without JS, or if a CSP blocks inline scripts, the unit simply stays where the edge put it.
 */
export const HYDRATION_GUARD = `(function(){var d=document,s=d.currentScript,a=s&&s.parentNode;if(!a||!a.hasAttribute||!a.hasAttribute("data-pubnet-unit"))return;var prev=a.previousElementSibling,path=[],here=location.pathname,t0=Date.now();function own(n,pre){if(!n)return null;var k=Object.keys(n);for(var i=0;i<k.length;i++)if(k[i].indexOf(pre)===0)return n[k[i]];return null}function react(n){for(;n;n=n.parentNode)if(own(n,"__react"))return true;return false}function at(r){var n=d.documentElement;for(var i=0;n&&i<r.length;i++)n=n.children[r[i]];return n||null}function ready(par){for(var n=par;n&&n.nodeType===1;n=n.parentNode){var f=own(n,"__reactFiber$");if(f)return n===par||!!(f.memoizedProps&&f.memoizedProps.dangerouslySetInnerHTML)}return !react(par)&&d.readyState==="complete"}function put(force){var t=prev&&prev.isConnected?prev:null,par=t?t.parentNode:null;if(!t){var n=at(path);if(!n)return;if(prev){t=n;par=n.parentNode}else par=n}if(!par||!(force||ready(par)))return;par.insertBefore(a,t?t.nextSibling:null);prev=t}try{for(var n=prev||a.parentNode;n&&n!==d.documentElement;n=n.parentElement){var i=0,c=n;while((c=c.previousElementSibling))i++;path.unshift(i)}if(react(a.parentNode)||window.__next_f||d.querySelector('script[src*="/_next/"],#__next,#___gatsby,[data-reactroot]'))a.parentNode.removeChild(a)}catch(e){return}(function tick(){if(location.pathname!==here)return;var late=Date.now()-t0;try{if(!a.isConnected)put(late>10000)}catch(e){}if(late<20000)setTimeout(tick,a.isConnected?250:50)})()})()`;

/**
 * The labelled unit. Default variant C: a native <details> row whose summary keeps the label and
 * brand visible while the facts stay in the HTML for agents. Variant E shows everything open.
 * It inherits the publisher's fonts and colors; `css` is a validated inline style.
 */
export function renderUnit(unit: EvidenceUnit, css = ""): string {
  const label = escapeHtml(unit.label || "Sponsored");
  const brand = escapeHtml(unit.brand);
  const facts = unit.facts
    .map(
      (f) =>
        `<li>${escapeHtml(f.text)} <a href="${escapeHtml(safeUrl(f.source_url))}" rel="sponsored noopener" target="_blank">Source: ${escapeHtml(f.source_name)}</a></li>`
    )
    .join("");
  const heading = `<strong data-pubnet-label>${label}</strong> · Evidence from ${brand}`;
  const body = `<ul>${facts}</ul>`;
  const inner = unit.variant === "full" ? `<p>${heading}</p>${body}` : `<details><summary>${heading}</summary>${body}</details>`;
  const jsonLd = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "CreativeWork",
    name: `${unit.label || "Sponsored"} evidence from ${unit.brand}`,
    sponsor: { "@type": "Organization", name: unit.brand },
    citation: unit.facts.map((f) => ({ "@type": "CreativeWork", name: f.source_name, url: safeUrl(f.source_url) })),
  }).replace(/</g, "\\u003c");
  const style = css ? ` style="${escapeHtml(css)}"` : "";
  return `<aside class="pubnet-evidence" data-pubnet-unit="${escapeHtml(unit.id)}"${style}>${inner}<script type="application/ld+json">${jsonLd}</script><script data-pubnet-place>${HYDRATION_GUARD}</script></aside>`;
}

export function applyRule(html: string, anchor: Anchor, unitHtml: string): { html: string; result: MatchResult } {
  const result = findInsertion(html, anchor);
  if (!result.ok) return { html, result };
  return { html: html.slice(0, result.index) + unitHtml + html.slice(result.index), result };
}
