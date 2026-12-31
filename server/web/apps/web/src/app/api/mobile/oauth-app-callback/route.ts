import {
  normalizeHost,
  requireBrandForRequest,
  resolveBrandById,
} from '@/lib/brand';
import { resolveAndroidAppLinkBrand } from '@/lib/mobile/androidAppLinks';
import { mobileRoute } from '@/lib/observability/api-route';

export const GET = mobileRoute(
  'oauth-app-callback',
  async (request: Request): Promise<Response> => {
    const requestBrand = await requireBrandForRequest(request);
    const host = normalizeHost(request.headers.get('host'));
    const appLinkBrand = resolveAndroidAppLinkBrand(host);
    const brand = appLinkBrand
      ? resolveBrandById(appLinkBrand.id)
      : requestBrand;
    if (!brand) return new Response('Not found', { status: 404 });
    if (brand instanceof Response) return brand;

    return new Response(
      `${brand.shortName} login is complete. Return to the app to continue.`,
      {
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'text/plain; charset=utf-8',
        },
      },
    );
  },
);
