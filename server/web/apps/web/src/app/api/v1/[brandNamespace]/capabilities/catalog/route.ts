import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { buildCapabilityCatalog } from '@/lib/capabilities/capability-catalog-service';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ brandNamespace: string }>;
}

export const GET = v1Route(
  '[brandNamespace]/capabilities/catalog',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;

    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) {
      return Response.json({ error: auth.error }, { status: auth.status });
    }

    return Response.json(await buildCapabilityCatalog(auth.user, brand.id));
  },
);
