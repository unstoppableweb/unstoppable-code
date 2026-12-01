import { downloadStartedHref } from './downloads/download-contract';
import type { DownloadPlatformKey } from './download-platforms';
import type { MarketingDownloadConfig } from './marketing-download-config';

export interface MarketingDownloadDestination {
  href: string;
  platform: DownloadPlatformKey | null;
  /** Confirmation page that starts this installer; it reports once server-side. */
  startedHref?: string;
}

/** Per-visitor projection AFTER shared release lookup. Safe to serialize for hydration. */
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
  // Desktop-mode iPads send the same Macintosh UA as Macs. Only browser
  // maxTouchPoints can distinguish them; never seed a Mac installer from UA.
  if (!/windows/i.test(userAgent)) return fallback;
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
          startedHref: downloadStartedHref('windowsX64', 'hero'),
        }
      : fallback;
  }
  return fallback;
}
