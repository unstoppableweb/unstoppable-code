import { after } from 'next/server';
import { parseDownloadTrackPayload } from '@/lib/downloads/download-contract';
import { recordDownloadDailyCount } from '@/lib/downloads/download-daily-count';
import { handleDownloadRedirect } from '@/lib/downloads/download-redirect';
import { requireBrandForRequest } from '@/lib/brand';
import { publicRoute } from '@/lib/observability/api-route';
import { downloadFunnel } from '@/hosted/registry';

/**
 * Download-intent and first-launch beacon.
 *
 * `GET` is the native-link tracker every desktop download CTA reaches through
 * `/download/started` (see `handleDownloadRedirect`); `POST` accepts the same
 * download payload as a beacon. `/api/download` is deliberately NOT the
 * instrumentation point: it is called on page render to populate button URLs,
 * so counting it would count pageviews rather than intent.
 *
 * Also serves the mobile first-launch beacon (`source: 'app-first-launch'` with
 * an `ios`/`android` platform), which reports an install rather than a click.
 * It shares this route because the contract a mobile beacon needs is identical:
 * unauthenticated, host-side brand resolution, always 204, silent drop on
 * anything unrecognized.
 *
 * Unauthenticated and always 204 by design — a beacon must never surface an
 * error into the download flow. Unrecognized payloads are dropped silently for
 * the same reason. An accepted mobile first launch adds one to its anonymous
 * daily total (`download_daily_counts`, CAN-8394) after the response; download
 * clicks count only through `GET`. Anonymous attribution
 * persistence requires a valid attribution visit cookie and is
 * database-deduplicated to one row per visit, platform, and surface;
 * direct/unknown rows are written only for authenticated users. Missing dedupe
 * configuration fails anonymous persistence closed. The independent Slack
 * signal remains best effort.
 */
export const POST = publicRoute(
  'download/track',
  async (request: Request): Promise<Response> => {
    try {
      const body: unknown = await request.json();
      const payload = parseDownloadTrackPayload(body);
      if (!payload) {
        return new Response(null, { status: 204 });
      }
      // Brand is resolved host-side, exactly like the download resolver, so a
      // client cannot claim a brand it is not browsing.
      const brandOrResponse = await requireBrandForRequest(request);
      if (brandOrResponse instanceof Response) {
        return new Response(null, { status: 204 });
      }
      // The deployment's funnel (CAN-7961): intent persistence and the feed.
      // Never rejects.
      if (payload.kind === 'mobile-install') {
        // Only first launches add to the daily total here: POST has no
        // human or prefetch filter, so download clicks count through GET.
        const brandId = brandOrResponse.id;
        after((): Promise<void> => recordDownloadDailyCount(brandId, payload));
        await downloadFunnel.onMobileInstall({
          platform: payload.platform,
          brandId: brandOrResponse.id,
        });
      } else {
        await downloadFunnel.onDownloadStart(request, {
          platform: payload.platform,
          source: payload.source,
          brandId: brandOrResponse.id,
        });
      }
    } catch {
      // Malformed body, aborted request, or an unexpected feed failure: the
      // beacon stays silent by design.
    }
    return new Response(null, { status: 204 });
  },
);

/** Native link activation, including JS-disabled visitors. */
export const GET = publicRoute('download/track', handleDownloadRedirect);
