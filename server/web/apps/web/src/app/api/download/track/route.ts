import { after } from 'next/server';
import { parseDownloadTrackPayload } from '@/lib/downloads/download-contract';
import { recordDownloadDailyCount } from '@/lib/downloads/download-daily-count';
import { handleDownloadRedirect } from '@/lib/downloads/download-redirect';
import { requireBrandForRequest } from '@/lib/brand';
import { publicRoute } from '@/lib/observability/api-route';
import { downloadFunnel } from '@/hosted/registry';

export const POST = publicRoute(
  'download/track',
  async (request: Request): Promise<Response> => {
    try {
      const body: unknown = await request.json();
      const payload = parseDownloadTrackPayload(body);
      if (!payload) {
        return new Response(null, { status: 204 });
      }
      const brandOrResponse = await requireBrandForRequest(request);
      if (brandOrResponse instanceof Response) {
        return new Response(null, { status: 204 });
      }
      if (payload.kind === 'mobile-install') {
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
    } catch {}
    return new Response(null, { status: 204 });
  },
);

export const GET = publicRoute('download/track', handleDownloadRedirect);
