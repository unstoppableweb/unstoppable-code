const BOT_USER_AGENT_PATTERN =
  /bot|crawl|spider|preview|scraper|facebookexternalhit|whatsapp|telegram|embedly|pinterest|vkshare|yandex|headlesschrome|curl|wget|python-requests|python-urllib|node-fetch|axios|go-http-client|okhttp|libwww|httpclient/i;

export function isPrefetchRequest(requestHeaders: Headers): boolean {
  return (
    requestHeaders.get('next-router-prefetch') === '1' ||
    requestHeaders.get('purpose') === 'prefetch' ||
    (requestHeaders.get('sec-purpose') ?? '').includes('prefetch')
  );
}

export function isLikelyBotUserAgent(userAgent: string | null): boolean {
  if (!userAgent || userAgent.trim() === '') {
    return true;
  }
  return BOT_USER_AGENT_PATTERN.test(userAgent);
}

export function isLikelyBotRequest(requestHeaders: Headers): boolean {
  return isLikelyBotUserAgent(requestHeaders.get('user-agent'));
}

export function shouldRecordHumanView(requestHeaders: Headers): boolean {
  return (
    !isPrefetchRequest(requestHeaders) && !isLikelyBotRequest(requestHeaders)
  );
}
