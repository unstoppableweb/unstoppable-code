import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { requireBrandForRequest } from '@/lib/brand';
import { pipelineCatalogErrorResponse } from '@/lib/curated-pipelines/admin/errors';
import { listCuratedBotTemplates } from '@/lib/curated-bot-templates/catalog-service';
import { isRemoteControlEntitledForBrowserUser } from '@/lib/remote-control-entitlement';
import { getCurrentSessionUser } from '@/lib/session-user';

/**
 * `GET /api/account/bot-template-catalog/templates`: the Portal's read, with
 * the same session and Remote Control checks as the curated pipelines read.
 */
export async function respondCuratedBotTemplates(
  request: Request,
): Promise<Response> {
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!(await isRemoteControlEntitledForBrowserUser(auth.user))) {
    return Response.json(
      { error: `${REMOTE_CONTROL_LABEL} is not available.` },
      { status: 404 },
    );
  }
  try {
    return Response.json(
      await listCuratedBotTemplates(
        brand.id,
        new URL(request.url).searchParams,
      ),
      { headers: { 'Cache-Control': 'private, no-store' } },
    );
  } catch (error) {
    return pipelineCatalogErrorResponse(error);
  }
}
