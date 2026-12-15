import { v1Route } from '@/lib/observability/api-route';
import { handleSharedArtifactGenericCard } from '@/lib/shared-artifacts/routes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The link preview image of a share link that isn't public. */
export const GET = v1Route(
  'shared-artifacts/card',
  async (request: Request): Promise<Response> =>
    handleSharedArtifactGenericCard(request),
);
