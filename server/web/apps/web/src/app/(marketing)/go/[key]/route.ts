import { after } from 'next/server';
import { shouldRecordHumanView } from '@/lib/analytics/view-request-filter';
import { downloadFunnel } from '@/hosted/registry';
import { requireBrandForRequest } from '@/lib/brand';
import { isMarketingSiteEnabled } from '@/lib/marketing-site';
import { publicRoute } from '@/lib/observability/api-route';
import { smartLinkSurface } from '@/lib/smart-links/registry';
import { resolveSmartLinkRedirect } from '@/lib/smart-links/smart-link-redirect';

export const GET = publicRoute(
  'go/[key]',
  async (
    request: Request,
    context: { params: Promise<{ key: string }> },
  ): Promise<Response> => {
    if (!isMarketingSiteEnabled()) {
      return new Response('Not found', {
        status: 404,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    const { key } = await context.params;
    const brandOrResponse = await requireBrandForRequest(request);
    const brand = brandOrResponse instanceof Response ? null : brandOrResponse;

    const redirect = resolveSmartLinkRedirect({
      key,
      userAgent: request.headers.get('user-agent'),
      searchParams: new URL(request.url).searchParams,
      lastTouch: await downloadFunnel.readLastTouch(
        request.headers.get('cookie'),
      ),
      brand:
        brand === null
          ? null
          : { id: brand.id, mobileApps: brand.web.mobileApps },
    });

    const routedKey = redirect.key;
    if (
      brand !== null &&
      routedKey !== null &&
      redirect.target !== 'website' &&
      redirect.captured &&
      request.method === 'GET' &&
      shouldRecordHumanView(request.headers)
    ) {
      after((): Promise<void> =>
        downloadFunnel.onSmartLinkStoreClick(request, {
          brandId: brand.id,
          platform: redirect.platform,
          surface: smartLinkSurface(routedKey),
        }),
      );
    }

    return new Response(null, {
      status: 302,
      headers: {
        Location: redirect.location,
        'Cache-Control': 'no-store',
        Vary: 'User-Agent, Cookie',
      },
    });
  },
);
