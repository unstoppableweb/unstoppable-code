import { requireAdminApi } from '@/lib/admin/route-support';
import { AiGatewayCatalogAdminError } from '@/lib/ai-gateway-models/admin/errors';
import {
  deactivateAiGatewayModelFamily,
  getAiGatewayModelFamilyForAdmin,
  updateAiGatewayModelFamily,
} from '@/lib/ai-gateway-models/admin/family-admin-service';
import {
  aiGatewayAdminErrorResponse,
  parseAiGatewayAdminBody,
  readRequiredRevision,
} from '@/lib/ai-gateway-models/admin/route-support';
import {
  aiGatewayModelFamilyKeySchema,
  updateAiGatewayModelFamilyBodySchema,
} from '@/lib/ai-gateway-models/admin/schemas';
import { adminRoute } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';
interface RouteContext {
  params: Promise<{ key: string }>;
}

async function readKey(params: RouteContext['params']): Promise<string> {
  const result = aiGatewayModelFamilyKeySchema.safeParse((await params).key);
  if (!result.success) {
    throw new AiGatewayCatalogAdminError(
      400,
      'Invalid AI Gateway model family key',
    );
  }
  return result.data;
}

export const GET = adminRoute(
  'ai-gateway/families/[key]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      const family = await getAiGatewayModelFamilyForAdmin(
        await readKey(context.params),
      );
      return Response.json(family, {
        headers: { ETag: `"${family.revision}"` },
      });
    } catch (error) {
      return aiGatewayAdminErrorResponse(error);
    }
  },
);

export const PATCH = adminRoute(
  'ai-gateway/families/[key]',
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
      updateAiGatewayModelFamilyBodySchema,
    );
    if (!parsed.ok) return parsed.response;
    try {
      const family = await updateAiGatewayModelFamily(
        await readKey(context.params),
        expectedRevision,
        parsed.data,
        auth.principal.id,
      );
      return Response.json(family, {
        headers: { ETag: `"${family.revision}"` },
      });
    } catch (error) {
      return aiGatewayAdminErrorResponse(error);
    }
  },
);

export const DELETE = adminRoute(
  'ai-gateway/families/[key]',
  async (request: Request, context: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      const family = await deactivateAiGatewayModelFamily(
        await readKey(context.params),
        readRequiredRevision(request),
        auth.principal.id,
      );
      return Response.json(family, {
        headers: { ETag: `"${family.revision}"` },
      });
    } catch (error) {
      return aiGatewayAdminErrorResponse(error);
    }
  },
);
