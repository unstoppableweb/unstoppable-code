// Heuristics for deciding whether a server-rendered request is a real human
// open. Best-effort by design: router prefetches and link-preview/crawler
// fetches must not count as views. The user agent is only inspected here and
// must never be persisted.

// Substring-matches the generic bot/crawl/spider tokens most self-identifying
// automation embeds (Googlebot, SemrushBot, Baiduspider, …) plus well-known
// unfurlers and HTTP clients that don't. Deliberately unanchored — bot names
// embed the tokens mid-word, and mainstream browser user agents contain none
// of them. An empty user agent is treated as automation too — every mainstream
// browser sends one.
const BOT_USER_AGENT_PATTERN =
  /bot|crawl|spider|preview|scraper|facebookexternalhit|whatsapp|telegram|embedly|pinterest|vkshare|yandex|headlesschrome|curl|wget|python-requests|python-urllib|node-fetch|axios|go-http-client|okhttp|libwww|httpclient/i;

/** True when the request is a router/browser prefetch, not a real open. */
export function isPrefetchRequest(requestHeaders: Headers): boolean {
  return (
    requestHeaders.get('next-router-prefetch') === '1' ||
    requestHeaders.get('purpose') === 'prefetch' ||
    (requestHeaders.get('sec-purpose') ?? '').includes('prefetch')
  );
}

/** True when a user-agent string identifies automation, or is missing. */
export function isLikelyBotUserAgent(userAgent: string | null): boolean {
  if (!userAgent || userAgent.trim() === '') {
    return true;
  }
  return BOT_USER_AGENT_PATTERN.test(userAgent);
}

/** True when the user agent identifies automation (crawlers, unfurlers, CLIs). */
export function isLikelyBotRequest(requestHeaders: Headers): boolean {
  return isLikelyBotUserAgent(requestHeaders.get('user-agent'));
}

/** Gate for recording a human view from a server-rendered request. */
export function shouldRecordHumanView(requestHeaders: Headers): boolean {
  return (
    !isPrefetchRequest(requestHeaders) && !isLikelyBotRequest(requestHeaders)
  );
}
