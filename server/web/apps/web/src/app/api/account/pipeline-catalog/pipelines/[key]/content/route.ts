import { getCurrentSessionUser } from '@/lib/session-user';
import { requireBrandForRequest } from '@/lib/brand';
import { accountRoute } from '@/lib/observability/api-route';
import { getCuratedPipelineContent } from '@/lib/curated-pipelines/catalog-service';
import { pipelineCatalogErrorResponse } from '@/lib/curated-pipelines/admin/errors';
import { isRemoteControlEntitledForBrowserUser } from '@/lib/remote-control-entitlement';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
export const dynamic = 'force-dynamic';
export const GET = accountRoute(
  'account/pipeline-catalog/pipelines/[key]/content',
  async (
    request: Request,
    { params }: { params: Promise<{ key: string }> },
  ) => {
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
      const result = await getCuratedPipelineContent(
        brand.id,
        (await params).key,
      );
      return Response.json(result, {
        headers: { 'Cache-Control': 'private, no-store' },
      });
    } catch (error) {
      return pipelineCatalogErrorResponse(error);
    }
  },
);
