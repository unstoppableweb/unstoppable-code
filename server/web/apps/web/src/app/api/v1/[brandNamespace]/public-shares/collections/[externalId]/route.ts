import { requireBrandForRoute } from '@/lib/brand';
import { getPublicCollectionShare } from '@/lib/collections/collection-service';
import { pluginReaderVersion } from '@/lib/plugins/shared-plugin-service';
import { v1Route } from '@/lib/observability/api-route';
import { readPipelinePackageClientVersion } from '@/lib/pipelines/pipeline-package-auth';

interface Context {
  params: Promise<{ brandNamespace: string; externalId: string }>;
}

/** Anonymous by design: possession of the public capability URL is sufficient. */
export const GET = v1Route(
  '[brandNamespace]/public-shares/collections/[externalId]',
  async (request: Request, { params }: Context): Promise<Response> => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;
    const { externalId } = await params;
    const share = await getPublicCollectionShare(externalId, {
      clientPackageVersion: readPipelinePackageClientVersion(request),
      pluginReaderVersion: pluginReaderVersion(request),
    });
    if (!share) {
      return Response.json(
        { error: 'Share not found' },
        { status: 404, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    return Response.json(share, { headers: { 'Cache-Control': 'no-store' } });
  },
);
