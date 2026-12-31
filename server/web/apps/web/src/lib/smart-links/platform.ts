import { isLikelyBotUserAgent } from '@/lib/analytics/view-request-filter';

export type SmartLinkPlatform = 'ios' | 'android' | 'desktop' | 'unknown';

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
