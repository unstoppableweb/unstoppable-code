import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { isCuratedPluginCatalogEnabled } from '@/lib/feature-flags/curated-plugins';
import { v1Route } from '@/lib/observability/api-route';
import { getActiveCuratedPluginContent } from '@/lib/curated-plugins/catalog-service';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ brandNamespace: string; key: string }>;
}

const KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isValidKey(key: string): boolean {
  return key.length > 0 && key.length <= 64 && KEY_PATTERN.test(key);
}

export const GET = v1Route(
  '[brandNamespace]/plugins/curated/[key]/content',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;

    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) {
      return Response.json({ error: auth.error }, { status: auth.status });
    }

    const { key } = await params;
    if (!isValidKey(key)) {
      return Response.json(
        { error: 'Invalid curated plugin key' },
        { status: 400 },
      );
    }

    // Launch gate: while off, every plugin is "not found" — consistent with
    // the empty catalog the list route serves.
    if (!(await isCuratedPluginCatalogEnabled())) {
      return Response.json(
        { error: 'Curated plugin not found' },
        { status: 404 },
      );
    }

    const content = await getActiveCuratedPluginContent(brand.id, key);
    if (content === null) {
      return Response.json(
        { error: 'Curated plugin not found' },
        { status: 404 },
      );
    }
    return Response.json(content);
  },
);
