import { downloadIntentHref } from './downloads/download-contract';
import type { DownloadPlatformKey } from './download-platforms';
import type { MarketingDownloadConfig } from './marketing-download-config';

export interface MarketingDownloadDestination {
  href: string;
  platform: DownloadPlatformKey | null;
  trackHref?: string;
  presumedPlatform?: DownloadPlatformKey;
}

export function resolveMarketingDownloadDestination(
  config: MarketingDownloadConfig,
  userAgent: string | null,
): MarketingDownloadDestination {
  const fallback: MarketingDownloadDestination = {
    href: '/download',
    platform: null,
  };
  if (!userAgent || /android|iphone|ipad|ipod/i.test(userAgent))
    return fallback;
  if (!/windows/i.test(userAgent)) {
    if (config.stream !== 'stable') return fallback;
    if (/macintosh|mac os x/i.test(userAgent))
      return { ...fallback, presumedPlatform: 'macArm64' };
    return /linux/i.test(userAgent) &&
      config.platformDownloads?.linuxX64 !== undefined
      ? { ...fallback, presumedPlatform: 'linuxX64' }
      : fallback;
  }
  if (config.stream === 'internal')
    return { href: config.internalReleasesUrl, platform: null };
  const platforms = config.platformDownloads ?? {};
  if (/windows/i.test(userAgent)) {
    const url = config.windowsDownloadAvailable
      ? platforms.windowsX64?.url
      : undefined;
    return url
      ? {
          href: url,
          platform: 'windowsX64',
          trackHref: downloadIntentHref('windowsX64', 'hero'),
        }
      : fallback;
  }
  return fallback;
}
