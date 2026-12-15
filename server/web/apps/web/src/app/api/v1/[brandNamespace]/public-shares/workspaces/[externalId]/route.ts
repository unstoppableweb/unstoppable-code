import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { getPublicWorkspaceTemplateShare } from '@/lib/workspace-templates/workspace-template-service';
import { readPipelinePackageClientVersion } from '@/lib/pipelines/pipeline-package-auth';
import { workspaceTemplateReaderVersion } from '@/lib/workspace-templates/workspace-template-core';

interface Context {
  params: Promise<{ brandNamespace: string; externalId: string }>;
}

const NO_STORE = { 'Cache-Control': 'private, no-store' };

export const GET = v1Route(
  '[brandNamespace]/public-shares/workspaces/[externalId]',
  async (request: Request, { params }: Context): Promise<Response> => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;
    const { externalId } = await params;
    const share = await getPublicWorkspaceTemplateShare(externalId, {
      clientPackageVersion: readPipelinePackageClientVersion(request),
      readerVersion: workspaceTemplateReaderVersion(request),
    });
    if (!share) {
      return Response.json(
        { error: 'Share not found' },
        { status: 404, headers: NO_STORE },
      );
    }
    const expectedHashes = new URL(request.url).searchParams.getAll(
      'expectedWorkspaceTemplateContentHash',
    );
    if (
      expectedHashes.length > 1 ||
      (expectedHashes[0] !== undefined &&
        expectedHashes[0] !== share.contentHash)
    ) {
      return Response.json(
        {
          error:
            'This shared workspace template changed. Refresh the share page to review the updated contents.',
          code: 'workspace_template_share_changed',
        },
        { status: 409, headers: NO_STORE },
      );
    }
    return Response.json(share, { headers: NO_STORE });
  },
);
