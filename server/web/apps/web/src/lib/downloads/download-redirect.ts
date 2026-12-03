import 'server-only';
import { after } from 'next/server';
import { requireBrandForRequest } from '@/lib/brand';
import { shouldRecordHumanView } from '@/lib/analytics/view-request-filter';
import {
  DesktopDownloadServiceError,
  getConfiguredReleaseStream,
  getInternalReleasesUrl,
  resolveDesktopDownloads,
} from '@/lib/desktop-download-service';
import { isWindowsDownloadEnabledForAnonymous } from '@/lib/feature-flags/windows-download';
import { downloadFunnel } from '@/hosted/registry';
import { parseDownloadTrackPayload } from './download-contract';
import { recordDownloadDailyCount } from './download-daily-count';

/** Native-link counterpart to the beacon. Never accepts a caller-supplied URL. */
export async function handleDownloadRedirect(
  request: Request,
): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const payload = parseDownloadTrackPayload({
    platform: query.get('platform'),
    source: query.get('source'),
  });
  if (
    !payload ||
    payload.kind !== 'download' ||
    query.getAll('platform').length !== 1 ||
    query.getAll('source').length !== 1
  ) {
    return new Response(null, {
      status: 404,
      headers: { 'Cache-Control': 'no-store' },
    });
  }
  const { platform, source } = payload;
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;
  let destination = '/download';
  if (getConfiguredReleaseStream() === 'internal') {
    destination = getInternalReleasesUrl();
  } else {
    try {
      const info = await resolveDesktopDownloads(brand, {
        includeWindowsX64: await isWindowsDownloadEnabledForAnonymous(),
      });
      destination = info.platforms[platform]?.url ?? destination;
    } catch (error) {
      if (!(error instanceof DesktopDownloadServiceError)) throw error;
      // The normal download page preserves Coming soon versus Unavailable.
    }
  }
  if (
    destination !== '/download' &&
    request.method === 'GET' &&
    shouldRecordHumanView(request.headers)
  ) {
    // Observability never blocks the destination; neither call rejects.
    after((): Promise<void> => recordDownloadDailyCount(brand.id, payload));
    after(
      (): Promise<void> =>
        downloadFunnel.onDownloadStart(request, {
          brandId: brand.id,
          platform,
          source,
        }),
    );
  }
  return new Response(null, {
    status: 302,
    headers: {
      Location: destination,
      'Cache-Control': 'no-store',
      Vary: 'Cookie',
    },
  });
}
