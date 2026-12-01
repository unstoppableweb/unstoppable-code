import { createHash } from 'node:crypto';
import { requireBrandForRoute } from '@/lib/brand';
import { getActiveAiGatewayModelCatalog } from '@/lib/ai-gateway-models/catalog-service';
import { negotiateAiGatewayModelCatalogVersion } from '@/lib/ai-gateway-models/catalog-version';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';
const CACHE_CONTROL = 'public, max-age=60, stale-while-revalidate=900';

interface RouteContext {
  params: Promise<{ brandNamespace?: string }>;
}

export const GET = v1Route(
  '[brandNamespace]/ai-gateway/models',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const brand = await requireBrandForRoute(request, context.params);
    if (brand instanceof Response) return brand;

    // Serve the highest shape this route supports that the client can still
    // parse. Matching the current constant exactly would break the previous
    // client generation on every bump: a shipped v2 client asking for 2 once
    // the constant is 3 would silently receive v1, reject it, and fall back to
    // package-only models. Anything absent, unparseable, or older than the
    // oldest supported shape stays on version 1.
    const requestedVersion = negotiateAiGatewayModelCatalogVersion(
      new URL(request.url).searchParams.get('catalogVersion'),
    );
    const body = JSON.stringify(
      await getActiveAiGatewayModelCatalog(requestedVersion),
    );
    const etag = `"${createHash('sha256').update(body).digest('base64url')}"`;
    const headers = {
      'Cache-Control': CACHE_CONTROL,
      ETag: etag,
    };
    if (request.headers.get('if-none-match') === etag) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(body, {
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
  },
);
