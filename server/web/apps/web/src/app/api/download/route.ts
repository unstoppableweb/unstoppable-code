import { requireBrandForRequest } from '@/lib/brand';
import {
  DesktopDownloadServiceError,
  getConfiguredReleaseStream,
  getInternalReleasesUrl,
  resolveDesktopDownloads,
  type DesktopDownloadResponse,
} from '@/lib/desktop-download-service';
import { isWindowsDownloadEnabledForAnonymous } from '@/lib/feature-flags/windows-download';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { publicRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';

export const GET = publicRoute(
  'download',
  async (request: Request): Promise<Response> => {
    if (getConfiguredReleaseStream() === 'internal') {
      const internal: DesktopDownloadResponse = {
        stream: 'internal',
        releasesUrl: getInternalReleasesUrl(),
      };
      return Response.json(internal);
    }

    const brandOrResponse = await requireBrandForRequest(request);
    if (brandOrResponse instanceof Response) {
      return brandOrResponse;
    }

    const includeWindowsX64 = await isWindowsDownloadEnabledForAnonymous();

    try {
      const { archLinuxX64, ...info } = await resolveDesktopDownloads(
        brandOrResponse,
        { includeWindowsX64 },
      );
      const stable: DesktopDownloadResponse = {
        stream: 'stable',
        ...info,
        ...(archLinuxX64 !== undefined && hasMarketingSurface(brandOrResponse)
          ? { archLinuxX64 }
          : {}),
      };
      return Response.json(stable);
    } catch (error) {
      if (error instanceof DesktopDownloadServiceError) {
        return jsonError(error.status, error.message);
      }

      throw error;
    }
  },
);
