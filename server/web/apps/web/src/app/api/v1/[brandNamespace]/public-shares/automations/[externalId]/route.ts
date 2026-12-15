import { automationReaderVersion } from '@/lib/automations/automation-parser';
import { getPublicAutomationShare } from '@/lib/automations/automation-service';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import {
  requirePipelinePackageVersion,
  requiredPipelinePackageClientVersion,
} from '@/lib/pipelines/pipeline-package-auth';

interface Context {
  params: Promise<{ brandNamespace: string; externalId: string }>;
}

const NO_STORE = { 'Cache-Control': 'private, no-store' };

export const GET = v1Route(
  '[brandNamespace]/public-shares/automations/[externalId]',
  async (request: Request, { params }: Context): Promise<Response> => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;
    const { externalId } = await params;
    const share = await getPublicAutomationShare(
      externalId,
      automationReaderVersion(request),
    );
    if (!share) {
      return Response.json(
        { error: 'Share not found' },
        { status: 404, headers: NO_STORE },
      );
    }
    const expectedHashes = new URL(request.url).searchParams.getAll(
      'expectedAutomationContentHash',
    );
    // Pinless resolution remains permanently lenient: released clients and
    // existing public links predate automation content pins.
    if (
      expectedHashes.length > 1 ||
      (expectedHashes[0] !== undefined &&
        expectedHashes[0] !== share.contentHash)
    ) {
      return Response.json(
        {
          error:
            'This shared workflow changed. Refresh the share page to review the updated contents.',
          code: 'automation_share_changed',
        },
        { status: 409, headers: NO_STORE },
      );
    }
    if (expectedHashes[0] !== undefined) {
      const upgrade = requirePipelinePackageVersion(
        request,
        requiredPipelinePackageClientVersion(share.package),
      );
      if (upgrade) return upgrade;
    }
    return Response.json(share, { headers: NO_STORE });
  },
);
