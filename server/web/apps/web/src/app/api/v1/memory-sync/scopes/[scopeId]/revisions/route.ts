import { MEMORY_SYNC_LIMITS } from '@canopy/protocol/memory-sync';
import { listMemoryRevisions } from '@/lib/memory-sync/read-service';
import {
  handleMemorySyncRequest,
  memorySyncQueryInteger,
} from '@/lib/memory-sync/route-support';
import { loadMemoryScope } from '@/lib/memory-sync/scope-service';
import { v1Route } from '@/lib/observability/api-route';

interface RouteContext {
  params: Promise<{ scopeId: string }>;
}

export const GET = v1Route(
  'memory-sync/scopes/[scopeId]/revisions',
  async (request: Request, { params }: RouteContext): Promise<Response> =>
    handleMemorySyncRequest(request, async ({ user }) => {
      const { scopeId } = await params;
      const before = memorySyncQueryInteger(request, 'before', 2_147_483_647);
      const limit = memorySyncQueryInteger(
        request,
        'limit',
        MEMORY_SYNC_LIMITS.historyPageMax,
      );
      const scope = await loadMemoryScope(user.id, scopeId);
      return Response.json(await listMemoryRevisions({ scope, before, limit }));
    }),
);
