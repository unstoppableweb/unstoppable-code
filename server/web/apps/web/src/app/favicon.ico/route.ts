import { normalizeHost, requireBrandForRequest } from '@/lib/brand';
import { publicRoute } from '@/lib/observability/api-route';
import { faviconRedirectCache } from './favicon-redirect-cache';

export const dynamic = 'force-dynamic';

const FAVICON_REDIRECT_CACHE_CONTROL =
  'public, max-age=86400, stale-while-revalidate=604800';

function isBrandPublicAssetUrl(url: string): boolean {
  return url.startsWith('/brand/');
}

function getFaviconCacheKey(request: Request): string {
  return normalizeHost(request.headers.get('host')) ?? '';
}

async function resolveWebIconPngUrl(
  request: Request,
): Promise<string | Response> {
  const cacheKey = getFaviconCacheKey(request);
  const now = Date.now();
  const cached = faviconRedirectCache.get(cacheKey, now);
  if (cached) return cached;

  const brandOrResponse = await requireBrandForRequest(request);
  if (brandOrResponse instanceof Response) return brandOrResponse;

  const webIconPngUrl = brandOrResponse.assets.webIconPngUrl;
  if (!isBrandPublicAssetUrl(webIconPngUrl)) {
    return new Response('Invalid brand web icon URL', { status: 500 });
  }

  faviconRedirectCache.set(cacheKey, webIconPngUrl, now);
  return webIconPngUrl;
}

export const GET = publicRoute(
  'favicon.ico',
  async (request: Request): Promise<Response> => {
    const webIconPngUrl = await resolveWebIconPngUrl(request);
    if (webIconPngUrl instanceof Response) return webIconPngUrl;

    return new Response(null, {
      status: 307,
      headers: {
        'Cache-Control': FAVICON_REDIRECT_CACHE_CONTROL,
        Location: webIconPngUrl,
        Vary: 'Host',
      },
    });
  },
);

export const HEAD = GET;
