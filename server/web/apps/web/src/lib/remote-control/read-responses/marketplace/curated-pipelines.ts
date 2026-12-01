import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { requireBrandForRequest } from '@/lib/brand';
import { pipelineCatalogErrorResponse } from '@/lib/curated-pipelines/admin/errors';
import { listCuratedPipelines } from '@/lib/curated-pipelines/catalog-service';
import { isRemoteControlEntitledForBrowserUser } from '@/lib/remote-control-entitlement';
import { getCurrentSessionUser } from '@/lib/session-user';

/**
 * `GET /api/account/pipeline-catalog/pipelines`. The route handler and the
 * server-rendered first screen share this responder, so the read has one
 * authorization path and one reader.
 */
export async function respondCuratedPipelines(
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
    const result = await listCuratedPipelines(
      brand.id,
      new URL(request.url).searchParams,
    );
    return Response.json(result, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    return pipelineCatalogErrorResponse(error);
  }
}
