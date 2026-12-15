import { v1Route } from '@/lib/observability/api-route';
import { handleSharedArtifactCard } from '@/lib/shared-artifacts/routes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ artifactId: string }>;
}

/** A public artifact's link preview image. */
export const GET = v1Route(
  'shared-artifacts/[artifactId]/card',
  async (request: Request, context: Context): Promise<Response> => {
    const { artifactId } = await context.params;
    return handleSharedArtifactCard(request, artifactId);
  },
);
