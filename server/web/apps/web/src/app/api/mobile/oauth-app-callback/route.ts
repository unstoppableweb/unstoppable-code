import {
  normalizeHost,
  requireBrandForRequest,
  resolveBrandById,
} from '@/lib/brand';
import { resolveAndroidAppLinkBrand } from '@/lib/mobile/androidAppLinks';
import { mobileRoute } from '@/lib/observability/api-route';

// Android normally intercepts this verified App Link before it reaches the
// server. This fallback keeps a browser that cannot hand the URL back to the
// app from ending on a generic 404 page.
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
      `${brand.shortName} sign-in is complete. Return to the app to continue.`,
      {
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'text/plain; charset=utf-8',
        },
      },
    );
  },
);
