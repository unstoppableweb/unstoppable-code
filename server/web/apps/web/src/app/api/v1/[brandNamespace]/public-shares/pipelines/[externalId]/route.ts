import { v1Route } from '@/lib/observability/api-route';
import { requireBrandForRoute } from '@/lib/brand';
import { getPublicPipelineShare } from '@/lib/pipelines/pipeline-service';
import type { PublicPipelineShareSnapshot } from '@canopy/protocol';
import {
  requirePipelinePackageVersion,
  requiredPipelinePackageClientVersion,
} from '@/lib/pipelines/pipeline-package-auth';

interface PublicShareRouteContext {
  params: Promise<{ brandNamespace: string; externalId: string }>;
}

/**
 * Anonymous pinned-snapshot resolve for the desktop deep-link landing view
 * (CAN-2361) — the pipeline counterpart of the skills route. Serves only the
 * pinned share snapshot; unknown/revoked/tombstoned shares are a uniform 404.
 */
export const GET = v1Route(
  '[brandNamespace]/public-shares/pipelines/[externalId]',
  async (
    request: Request,
    { params }: PublicShareRouteContext,
  ): Promise<Response> => {
    const brandOrResponse = await requireBrandForRoute(request, params);
    if (brandOrResponse instanceof Response) return brandOrResponse;

    const { externalId } = await params;
    const share = await getPublicPipelineShare(externalId);
    if (!share) {
      return Response.json({ error: 'Share not found' }, { status: 404 });
    }

    const searchParams = new URL(request.url).searchParams;
    const expectedContentHash = searchParams.get('expectedPipelineContentHash');
    const expectedMode = searchParams.get('expectedDistributionMode');
    const expectedDigest = searchParams.get('expectedPackageDigest');
    const hasInstallPin =
      expectedContentHash !== null ||
      expectedMode !== null ||
      expectedDigest !== null;

    if (share.distributionMode === 'package') {
      const upgrade = requirePipelinePackageVersion(
        request,
        requiredPipelinePackageClientVersion(share.package),
      );
      if (upgrade) return upgrade;
      if (
        expectedContentHash !== share.pinnedContentHash ||
        expectedMode !== 'package' ||
        expectedDigest !== share.package?.digest
      ) {
        return Response.json(
          {
            error:
              'This shared workflow changed. Refresh the share page to review the updated contents.',
            code: 'pipeline_share_changed',
          },
          { status: 409 },
        );
      }
    } else if (
      hasInstallPin &&
      (expectedContentHash !== share.pinnedContentHash ||
        expectedMode !== 'definition_only' ||
        expectedDigest !== null)
    ) {
      return Response.json(
        {
          error:
            'This shared workflow changed. Refresh the share page to review the updated contents.',
          code: 'pipeline_share_changed',
        },
        { status: 409 },
      );
    }

    const body: PublicPipelineShareSnapshot = {
      entity: 'pipeline',
      externalId: externalId.toLowerCase(),
      name: share.pinnedName,
      description: share.pinnedDescription,
      rawPipeline: share.pinnedRawPipeline,
      contentHash: share.pinnedContentHash,
      distributionMode: share.distributionMode,
      ...(share.package ? { package: share.package } : {}),
      authorUsername: share.authorUsername,
      updatedAt: share.updatedAt,
    };
    return Response.json(body, {
      headers: { 'Cache-Control': 'no-store' },
    });
  },
);
