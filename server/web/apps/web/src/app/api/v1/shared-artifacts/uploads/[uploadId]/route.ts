import { v1Route } from '@/lib/observability/api-route';
import { handleSharedArtifactUpload } from '@/lib/shared-artifacts/routes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ uploadId: string }>;
}

/** Accepts a staged shared artifact upload's bytes (CAN-8016). */
export const PUT = v1Route(
  'shared-artifacts/uploads/[uploadId]',
  async (request: Request, context: Context): Promise<Response> => {
    const { uploadId } = await context.params;
    return handleSharedArtifactUpload(request, uploadId);
  },
);
