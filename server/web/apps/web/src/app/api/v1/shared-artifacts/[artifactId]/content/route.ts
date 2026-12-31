import { v1Route } from '@/lib/observability/api-route';
import { handleSharedArtifactContent } from '@/lib/shared-artifacts/routes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ artifactId: string }>;
}

export const GET = v1Route(
  'shared-artifacts/[artifactId]/content',
  async (request: Request, context: Context): Promise<Response> => {
    const { artifactId } = await context.params;
    return handleSharedArtifactContent(request, artifactId);
  },
);
