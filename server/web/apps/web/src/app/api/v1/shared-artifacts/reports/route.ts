import { v1Route } from '@/lib/observability/api-route';
import { handleSharedArtifactReport } from '@/lib/shared-artifacts/routes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'shared-artifacts/reports',
  async (request: Request): Promise<Response> =>
    handleSharedArtifactReport(request),
);
