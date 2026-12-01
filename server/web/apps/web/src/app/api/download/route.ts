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

/**
 * Public desktop download resolver. Unlike the former authed
 * `/api/account/download`, this route performs no session check: the installer
 * artifacts are already public on the CDN, and WS1 guest mode removes the need
 * for a web account, so gating the download was pure top-of-funnel friction.
 * Brand resolution stays host-based (not auth-based).
 */
export const GET = publicRoute(
  'download',
  async (request: Request): Promise<Response> => {
    // Internal release stream (e.g. staging): internal desktop builds ship only
    // as GitHub prereleases, not to the public update CDN, so there is nothing to
    // resolve per-platform. Point developers straight at the releases page and
    // let them pick the build they want.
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

    // Coarse rollout gate for the Windows build. Evaluated with an anonymous
    // context for all callers (including authed dashboard users hitting this
    // shared endpoint) since the public route has no session to target.
    const includeWindowsX64 = await isWindowsDownloadEnabledForAnonymous();

    try {
      const { archLinuxX64, ...info } = await resolveDesktopDownloads(
        brandOrResponse,
        { includeWindowsX64 },
      );
      // The Arch option links to its `/support` guide, which only a brand with
      // a marketing block serves; under `CANOPY_WEB_MARKETING_SITE=off` no
      // served brand has one (CAN-7958), so the option is left out.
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
