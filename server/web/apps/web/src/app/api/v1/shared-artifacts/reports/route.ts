import { v1Route } from '@/lib/observability/api-route';
import { handleSharedArtifactReport } from '@/lib/shared-artifacts/routes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Files an abuse report for a shared artifact, signed in or not (CAN-8016). */
export const POST = v1Route(
  'shared-artifacts/reports',
  async (request: Request): Promise<Response> =>
    handleSharedArtifactReport(request),
);
