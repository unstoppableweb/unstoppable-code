import { v1Route } from '@/lib/observability/api-route';
import { handleSharedArtifactOperation } from '@/lib/shared-artifacts/routes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Serves the browser's and the desktop's `core.sharedArtifact.*` calls
 * in process, signed out included for a public `get` (CAN-8018).
 */
export const POST = v1Route(
  'shared-artifacts/operations',
  async (request: Request): Promise<Response> =>
    handleSharedArtifactOperation(request),
);
