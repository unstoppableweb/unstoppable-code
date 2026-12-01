import {
  MEMORY_SYNC_LIMITS,
  MemoryPurgeRequestSchema,
} from '@canopy/protocol/memory-sync';
import { deleteMemoryScopeFromCloud } from '@/lib/memory-sync/purge-service';
import {
  handleMemorySyncRequest,
  memorySyncNoContent,
  readMemorySyncBody,
} from '@/lib/memory-sync/route-support';
import { v1Route } from '@/lib/observability/api-route';

interface RouteContext {
  params: Promise<{ scopeId: string }>;
}

export const DELETE = v1Route(
  'memory-sync/scopes/[scopeId]',
  async (request: Request, { params }: RouteContext): Promise<Response> =>
    handleMemorySyncRequest(request, async ({ user }) => {
      const { scopeId } = await params;
      await readMemorySyncBody(
        request,
        MEMORY_SYNC_LIMITS.requestMaxBytes,
        MemoryPurgeRequestSchema,
      );
      await deleteMemoryScopeFromCloud({ userId: user.id, scopeId });
      return memorySyncNoContent();
    }),
);
