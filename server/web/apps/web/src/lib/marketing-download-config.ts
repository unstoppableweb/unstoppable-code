import {
  resolveMarketingDownloadDestination,
  type MarketingDownloadDestination,
} from './marketing-download-destination';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { isWindowsDownloadEnabledForAnonymous } from '@/lib/feature-flags/windows-download';
import {
  getConfiguredReleaseStream,
  getInternalReleasesUrl,
  resolveDesktopDownloads,
  DesktopDownloadServiceError,
  type DesktopReleaseStream,
  type DesktopDownloadResponse,
  type DesktopDownloadInfo,
} from '@/lib/desktop-download-service';
import { loggerFor } from '@/lib/logger';

const log = loggerFor('marketing-download-config');

export interface MarketingDownloadConfig {
  brandDisplayName: string;
  initialHeroDestination?: MarketingDownloadDestination;
  internalReleasesUrl: string;
  stream: DesktopReleaseStream;
  windowsDownloadAvailable: boolean;
  /** Serializable server result; null when the CDN could not resolve a release. */
  initialDownloads?: DesktopDownloadResponse | null;
  /** Only artifacts actually available in the selected public release. */
  platformDownloads?: DesktopDownloadInfo['platforms'];
}

/** Resolve the same release and Windows gate used by the homepage CTA. */
export async function resolveMarketingDownloadConfig(
  brandDisplayName: string,
  brand?: WebBrandRuntime,
  visitor?: { userAgent: string | null },
): Promise<MarketingDownloadConfig> {
  const windowsDownloadAvailable = await isWindowsDownloadEnabledForAnonymous();
  const stream = getConfiguredReleaseStream();
  const internalReleasesUrl = getInternalReleasesUrl();
  let initialDownloads: DesktopDownloadResponse | null = null;
  if (stream === 'internal') {
    initialDownloads = { stream, releasesUrl: internalReleasesUrl };
  } else {
    const resolvedBrand = brand ?? (await getBrandForCurrentRequest());
    try {
      initialDownloads = {
        stream,
        ...(await resolveDesktopDownloads(resolvedBrand, {
          includeWindowsX64: windowsDownloadAvailable,
        })),
      };
    } catch (error) {
      if (!(error instanceof DesktopDownloadServiceError)) throw error;
      log.warn('Desktop release unavailable', {
        status: error.status,
      });
    }
  }
  const config: MarketingDownloadConfig = {
    brandDisplayName,
    internalReleasesUrl,
    stream,
    windowsDownloadAvailable,
    initialDownloads,
    platformDownloads:
      initialDownloads?.stream === 'stable' ? initialDownloads.platforms : {},
  };
  return visitor
    ? {
        ...config,
        initialHeroDestination: resolveMarketingDownloadDestination(
          config,
          visitor.userAgent,
        ),
      }
    : config;
}
