import { isLikelyBotUserAgent } from '@/lib/analytics/view-request-filter';

/**
 * Where a smart link can route a visitor.
 *
 * Unlike `detectVisitorPlatform` (whose `mac` bucket is a catch-all for the
 * download page's ordering), a smart link needs an honest `unknown`: a crawler,
 * a link unfurler, or a device no rule recognizes must get the safe website
 * destination, never a store it may not be able to open.
 */
export type SmartLinkPlatform = 'ios' | 'android' | 'desktop' | 'unknown';

/**
 * Classify a request's user agent for smart-link routing. Pure, so the server
 * route and the client CTAs share the same rules.
 *
 * Order matters: Android user agents also carry `Linux`, so Android is matched
 * before the desktop tokens. iPadOS Safari in its default desktop mode sends a
 * user agent byte-identical to macOS Safari and no Client Hints, so it is
 * classified `desktop` and lands on the website destination, which carries the
 * store badges. That is the one case a server cannot separate.
 */
export function classifySmartLinkPlatform(
  userAgent: string | null,
): SmartLinkPlatform {
  if (userAgent === null || isLikelyBotUserAgent(userAgent)) {
    return 'unknown';
  }
  if (/android/i.test(userAgent)) {
    return 'android';
  }
  if (/iphone|ipad|ipod/i.test(userAgent)) {
    return 'ios';
  }
  if (/windows|macintosh|cros|x11|linux/i.test(userAgent)) {
    return 'desktop';
  }
  return 'unknown';
}
