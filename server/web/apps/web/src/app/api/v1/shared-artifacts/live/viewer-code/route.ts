import { v1Route } from '@/lib/observability/api-route';
import { handleLiveArtifactViewerCode } from '@/lib/shared-artifacts/live-routes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'shared-artifacts/live/viewer-code',
  async (request: Request): Promise<Response> =>
    handleLiveArtifactViewerCode(request),
);
