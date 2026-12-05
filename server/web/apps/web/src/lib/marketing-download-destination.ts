import { downloadIntentHref } from './downloads/download-contract';
import type { DownloadPlatformKey } from './download-platforms';
import type { MarketingDownloadConfig } from './marketing-download-config';

export interface MarketingDownloadDestination {
  href: string;
  platform: DownloadPlatformKey | null;
  /**
   * The tracked link for this installer: it records the download
   * server-side and hands the browser the file, with no confirmation page
   * (Daniil, 2026-12-02).
   */
  trackHref?: string;
  /**
   * The desktop platform the user agent reads as when that is not enough to
   * link an installer: a Mac, whose user agent a desktop-mode iPad sends too,
   * or Linux, whose architecture only the browser knows. It is enough to draw
   * that platform's button from the first paint; the link stays the download
   * page until the browser's own detection.
   */
  presumedPlatform?: DownloadPlatformKey;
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
  // The button's look is another matter: presume the Mac for that, so a Mac
  // does not see a generic "Download" turn into "Download for macOS".
  if (!/windows/i.test(userAgent)) {
    if (config.stream !== 'stable') return fallback;
    if (/macintosh|mac os x/i.test(userAgent))
      return { ...fallback, presumedPlatform: 'macArm64' };
    // The hero only names Linux when its build is published, so match that.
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
