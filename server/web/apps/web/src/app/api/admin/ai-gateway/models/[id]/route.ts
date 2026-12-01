import { requireAdminApi } from '@/lib/admin/route-support';
import {
  deactivateAiGatewayModel,
  getAiGatewayModelForAdmin,
  updateAiGatewayModel,
} from '@/lib/ai-gateway-models/admin/catalog-admin-service';
import { AiGatewayCatalogAdminError } from '@/lib/ai-gateway-models/admin/errors';
import {
  aiGatewayAdminErrorResponse,
  parseAiGatewayAdminBody,
  readRequiredRevision,
} from '@/lib/ai-gateway-models/admin/route-support';
import {
  aiGatewayClientModelIdSchema,
  updateAiGatewayModelBodySchema,
} from '@/lib/ai-gateway-models/admin/schemas';
import { adminRoute } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';
interface RouteContext {
  params: Promise<{ id: string }>;
}

async function readId(params: RouteContext['params']): Promise<string> {
  const result = aiGatewayClientModelIdSchema.safeParse((await params).id);
  if (!result.success) {
    throw new AiGatewayCatalogAdminError(400, 'Invalid AI Gateway model ID');
  }
  return result.data;
}

export const GET = adminRoute(
  'ai-gateway/models/[id]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      const model = await getAiGatewayModelForAdmin(
        await readId(context.params),
      );
      return Response.json(model, { headers: { ETag: `"${model.revision}"` } });
    } catch (error) {
      return aiGatewayAdminErrorResponse(error);
    }
  },
);

export const PATCH = adminRoute(
  'ai-gateway/models/[id]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    let expectedRevision: number;
    try {
      expectedRevision = readRequiredRevision(request);
    } catch (error) {
      return aiGatewayAdminErrorResponse(error);
    }
    const parsed = await parseAiGatewayAdminBody(
      request,
      updateAiGatewayModelBodySchema,
    );
    if (!parsed.ok) return parsed.response;
    try {
      const model = await updateAiGatewayModel(
        await readId(context.params),
        expectedRevision,
        parsed.data,
        auth.principal.id,
      );
      return Response.json(model, { headers: { ETag: `"${model.revision}"` } });
    } catch (error) {
      return aiGatewayAdminErrorResponse(error);
    }
  },
);

export const DELETE = adminRoute(
  'ai-gateway/models/[id]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      const model = await deactivateAiGatewayModel(
        await readId(context.params),
        readRequiredRevision(request),
        auth.principal.id,
      );
      return Response.json(model, { headers: { ETag: `"${model.revision}"` } });
    } catch (error) {
      return aiGatewayAdminErrorResponse(error);
    }
  },
);
