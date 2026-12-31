import { v1Route } from '@/lib/observability/api-route';
import { handleLiveArtifactPresence } from '@/lib/shared-artifacts/live-routes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'shared-artifacts/live/gateway/presence',
  async (request: Request): Promise<Response> =>
    handleLiveArtifactPresence(request),
);
