import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { v1Route } from '@/lib/observability/api-route';
import {
  requirePipelinePackageVersion,
  requiredPipelinePackageClientVersion,
} from '@/lib/pipelines/pipeline-package-auth';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import { preparePipelinePackageUpload } from '@/lib/pipelines/pipeline-package-service';
import {
  RequestBodyTooLargeError,
  readBoundedRequestText,
} from '@/lib/read-bounded-request-text';
import { PIPELINE_PACKAGE_MAX_MANIFEST_BYTES } from '@canopy/protocol/pipelines';

export const POST = v1Route(
  'pipeline-packages/uploads',
  async (request: Request): Promise<Response> => {
    const upgrade = requirePipelinePackageVersion(request);
    if (upgrade) return upgrade;
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok)
      return Response.json({ error: auth.error }, { status: auth.status });
    let bodyText: string;
    try {
      // Stop reading at the cap instead of buffering everything the proxy
      // allows through (sized for 10 MiB pipelines) before checking.
      bodyText = await readBoundedRequestText(
        request,
        PIPELINE_PACKAGE_MAX_MANIFEST_BYTES + 1_024,
      );
    } catch (error) {
      if (!(error instanceof RequestBodyTooLargeError)) throw error;
      return Response.json(
        { error: 'Package upload request is too large' },
        { status: 413 },
      );
    }
    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      return Response.json(
        { error: 'Request body must be valid JSON' },
        { status: 400 },
      );
    }
    try {
      const input =
        typeof body === 'object' && body !== null
          ? (body as Record<string, unknown>)
          : {};
      const featureUpgrade = requirePipelinePackageVersion(
        request,
        requiredPipelinePackageClientVersion(input.manifest),
      );
      if (featureUpgrade) return featureUpgrade;
      return Response.json(
        await preparePipelinePackageUpload(auth.user.id, {
          manifest: input.manifest,
          expectedDigest: input.expectedDigest,
        }),
        { status: 201 },
      );
    } catch (error) {
      const response = pipelinePackageRouteError(error);
      if (response) return response;
      throw error;
    }
  },
);
