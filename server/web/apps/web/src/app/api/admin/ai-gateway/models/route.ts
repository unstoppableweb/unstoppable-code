import { requireAdminApi } from '@/lib/admin/route-support';
import {
  createAiGatewayModel,
  listAiGatewayModelsForAdmin,
} from '@/lib/ai-gateway-models/admin/catalog-admin-service';
import {
  aiGatewayAdminErrorResponse,
  parseAiGatewayAdminBody,
} from '@/lib/ai-gateway-models/admin/route-support';
import { createAiGatewayModelBodySchema } from '@/lib/ai-gateway-models/admin/schemas';
import { adminRoute } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

export const GET = adminRoute(
  'ai-gateway/models',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        await listAiGatewayModelsForAdmin(
          new URL(request.url).searchParams.get('includeInactive') === 'true',
        ),
      );
    } catch (error) {
      return aiGatewayAdminErrorResponse(error);
    }
  },
);

export const POST = adminRoute(
  'ai-gateway/models',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    const parsed = await parseAiGatewayAdminBody(
      request,
      createAiGatewayModelBodySchema,
    );
    if (!parsed.ok) return parsed.response;
    try {
      return Response.json(
        await createAiGatewayModel(parsed.data, auth.principal.id),
        { status: 201 },
      );
    } catch (error) {
      return aiGatewayAdminErrorResponse(error);
    }
  },
);
