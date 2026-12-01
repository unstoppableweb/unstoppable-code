import { v1Route } from '@/lib/observability/api-route';
import { handleSharedArtifactPoster } from '@/lib/shared-artifacts/routes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ artifactId: string }>;
}

/** Serves the latest revision's poster as inert bytes (CAN-8231). */
export const GET = v1Route(
  'shared-artifacts/[artifactId]/poster',
  async (request: Request, context: Context): Promise<Response> => {
    const { artifactId } = await context.params;
    return handleSharedArtifactPoster(request, artifactId);
  },
);
