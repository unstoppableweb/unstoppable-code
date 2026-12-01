import {
  MEMORY_SYNC_LIMITS,
  MemoryLeaseRenewRequestSchema,
} from '@canopy/protocol/memory-sync';
import { renewMemoryScopeLease } from '@/lib/memory-sync/lease-service';
import {
  handleMemorySyncRequest,
  readMemorySyncBody,
  requireMemorySyncWriter,
} from '@/lib/memory-sync/route-support';
import {
  assertMemoryScopeWritable,
  loadMemoryScope,
} from '@/lib/memory-sync/scope-service';
import { readMemorySyncSettings } from '@/lib/memory-sync/settings-service';
import { v1Route } from '@/lib/observability/api-route';

interface RouteContext {
  params: Promise<{ scopeId: string }>;
}

export const POST = v1Route(
  'memory-sync/scopes/[scopeId]/lease/renew',
  async (request: Request, { params }: RouteContext): Promise<Response> =>
    handleMemorySyncRequest(request, async (caller) => {
      const { scopeId } = await params;
      const writer = await requireMemorySyncWriter(request, caller);
      const fence = await readMemorySyncBody(
        request,
        MEMORY_SYNC_LIMITS.requestMaxBytes,
        MemoryLeaseRenewRequestSchema,
      );
      const scope = await loadMemoryScope(writer.user.id, scopeId);
      await assertMemoryScopeWritable(
        scope,
        await readMemorySyncSettings(writer.user.id),
      );
      return Response.json(
        await renewMemoryScopeLease({ userId: writer.user.id, scope, fence }),
      );
    }),
);
