/**
 * Port of the AirOps Agent Analytics classifier (classify_bot_platform and
 * classify_bot_crawl_type). Rules match in order and the first match wins. PubNet
 * re-classifies on ingest and is the source of truth for stored labels.
 */

export type Platform =
  | "chat_gpt" | "claude" | "perplexity" | "google_ai_mode" | "gemini" | "meta" | "google"
  | "apple" | "bing" | "bytedance" | "commoncrawl" | "other_bot" | "human";

export type CrawlType = "ai_search" | "ai_training" | "user_browse" | "other";

const has = (ua: string, needles: string[]) => needles.some((n) => ua.includes(n));
const hasCi = (ua: string, needles: string[]) => {
  const lower = ua.toLowerCase();
  return needles.some((n) => lower.includes(n.toLowerCase()));
};

export function classifyPlatform(ua: string): Platform {
  if (has(ua, ["GPTBot", "OAI-SearchBot", "ChatGPT-User"])) return "chat_gpt";
  if (has(ua, ["ClaudeBot", "Claude-User", "Claude-SearchBot"])) return "claude";
  if (has(ua, ["PerplexityBot", "Perplexity-User"])) return "perplexity";
  if (has(ua, ["Google-Extended"])) return "google_ai_mode";
  if (has(ua, ["Gemini", "Google-Agent", "GoogleAgent"])) return "gemini";
  if (hasCi(ua, ["meta-externalagent", "meta-externalfetcher", "meta-webindexer"])) return "meta";
  if (has(ua, ["Googlebot", "GoogleOther"])) return "google";
  if (has(ua, ["Applebot"])) return "apple";
  if (has(ua, ["bingbot"])) return "bing";
  if (has(ua, ["Bytespider"])) return "bytedance";
  if (has(ua, ["CCBot"])) return "commoncrawl";
  if (hasCi(ua, ["bot", "spider", "crawl"])) return "other_bot";
  return "human";
}

export function classifyCrawlType(ua: string): CrawlType {
  if (has(ua, ["OAI-SearchBot", "Claude-SearchBot", "PerplexityBot", "bingbot", "Gemini-Deep-Research"]) || hasCi(ua, ["meta-webindexer"])) {
    return "ai_search";
  }
  if (has(ua, ["GPTBot", "Google-Extended", "ClaudeBot", "Bytespider", "CCBot", "Applebot-Extended"]) || hasCi(ua, ["meta-externalagent"])) {
    return "ai_training";
  }
  if (
    has(ua, ["ChatGPT-User", "Claude-User", "Perplexity-User", "GeminiiOS", "Google-Agent", "GoogleAgent", "Google-GeminiNotebook"]) ||
    hasCi(ua, ["meta-externalfetcher"])
  ) {
    return "user_browse";
  }
  return "other";
}
