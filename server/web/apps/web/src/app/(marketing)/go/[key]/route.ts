import { after } from 'next/server';
import { shouldRecordHumanView } from '@/lib/analytics/view-request-filter';
import { downloadFunnel } from '@/hosted/registry';
import { requireBrandForRequest } from '@/lib/brand';
import { isMarketingSiteEnabled } from '@/lib/marketing-site';
import { publicRoute } from '@/lib/observability/api-route';
import { smartLinkSurface } from '@/lib/smart-links/registry';
import { resolveSmartLinkRedirect } from '@/lib/smart-links/smart-link-redirect';

/**
 * Growth smart link (GRO-224): one public URL per campaign destination.
 *
 * `/go/<key>` sends iPhones and Android phones to the brand's store listing,
 * and everyone else (desktop, crawlers, unknown devices) to the key's website
 * path. See `docs/web-smart-links.md` for the registered keys and how Growth
 * tests and measures a link.
 *
 * Campaign capture happens BEFORE this handler: the attribution proxy records
 * the PageVisit (landing path `/go/<key>`), sets the visit and last-touch
 * cookies, and returns the browser here with the campaign still on the URL.
 * The resolver uses those values for the store parameters and keeps them off
 * the website fallback, which would otherwise record the click again.
 *
 * A store-routed human click the proxy captured is also recorded as download
 * intent, after the response, so measurement never delays or fails the
 * redirect. Only a captured click qualifies: the visit cookie can be up to 30
 * days old, and attaching an untagged click's store intent to that earlier
 * visit would misreport the earlier click's routing.
 *
 * Under `CANOPY_WEB_MARKETING_SITE=off` (CAN-7958) every key 404s before a
 * redirect resolves: website fallbacks point at marketing paths.
 *
 * The redirect depends on the user agent and the attribution cookie, so it is
 * never cached. A website location is relative, resolved by the browser
 * against the public origin (the standalone server's `request.url` carries its
 * internal bind address).
 */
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
      after(
        (): Promise<void> =>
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
