import {
  MEMORY_SYNC_LIMITS,
  MemoryLeaseReleaseRequestSchema,
} from '@canopy/protocol/memory-sync';
import { releaseMemoryScopeLease } from '@/lib/memory-sync/lease-service';
import {
  handleMemorySyncRequest,
  memorySyncNoContent,
  readMemorySyncBody,
  requireMemorySyncWriter,
} from '@/lib/memory-sync/route-support';
import { loadMemoryScope } from '@/lib/memory-sync/scope-service';
import { v1Route } from '@/lib/observability/api-route';

interface RouteContext {
  params: Promise<{ scopeId: string }>;
}

export const POST = v1Route(
  'memory-sync/scopes/[scopeId]/lease/release',
  async (request: Request, { params }: RouteContext): Promise<Response> =>
    handleMemorySyncRequest(request, async (caller) => {
      const { scopeId } = await params;
      const writer = await requireMemorySyncWriter(request, caller);
      const body = await readMemorySyncBody(
        request,
        MEMORY_SYNC_LIMITS.requestMaxBytes,
        MemoryLeaseReleaseRequestSchema,
      );
      const scope = await loadMemoryScope(writer.user.id, scopeId);
      await releaseMemoryScopeLease({
        userId: writer.user.id,
        scope,
        fence: { leaseId: body.leaseId, epoch: body.epoch },
        outcome: body.outcome,
      });
      return memorySyncNoContent();
    }),
);
