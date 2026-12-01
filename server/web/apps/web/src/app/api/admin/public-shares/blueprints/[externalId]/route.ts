import { adminRoute } from '@/lib/observability/api-route';
import { parseAdminBody, requireAdminApi } from '@/lib/admin/route-support';
import { isUuid } from '@/lib/uuid';
import { updateBlueprintCuration } from '@/lib/workspace-templates/admin/blueprint-admin-service';
import { updateBlueprintCurationBodySchema } from '@/lib/workspace-templates/admin/schemas';
import {
  serializeWorkspaceTemplateError,
  WorkspaceTemplateServiceError,
} from '@/lib/workspace-templates/workspace-template-service';
import { WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER } from '@canopy/protocol';

interface RouteContext {
  params: Promise<{ externalId: string }>;
}

async function readShareExternalId(
  params: RouteContext['params'],
): Promise<string> {
  const externalId = (await params).externalId.trim();
  if (!isUuid(externalId)) {
    throw new WorkspaceTemplateServiceError(
      400,
      `Invalid ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} share id.`,
    );
  }
  return externalId;
}

export const PATCH = adminRoute(
  'public-shares/blueprints/[externalId]',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    const parsed = await parseAdminBody(
      request,
      updateBlueprintCurationBodySchema,
    );
    if (!parsed.ok) return parsed.response;
    try {
      const externalId = await readShareExternalId(params);
      return Response.json(
        await updateBlueprintCuration(externalId, parsed.data.curated),
      );
    } catch (error) {
      const response = serializeWorkspaceTemplateError(error);
      if (response) return response;
      throw error;
    }
  },
);
