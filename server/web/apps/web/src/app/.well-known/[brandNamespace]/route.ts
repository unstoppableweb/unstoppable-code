import { CANOPY_CAPABILITIES } from '@/lib/canopy-account';
import { requireBrandForWellKnownRoute } from '@/lib/brand';
import { publicRoute } from '@/lib/observability/api-route';

export const GET = publicRoute(
  '.well-known/[brandNamespace]',
  async (
    request: Request,
    context: { params: Promise<{ brandNamespace: string }> },
  ): Promise<Response> => {
    const brand = await requireBrandForWellKnownRoute(request, context.params);
    if (brand instanceof Response) return brand;

    return Response.json({
      capabilities: CANOPY_CAPABILITIES,
    });
  },
);
