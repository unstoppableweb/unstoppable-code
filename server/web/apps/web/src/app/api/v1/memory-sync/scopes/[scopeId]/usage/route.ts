import { MemoryUsagePushRequestSchema } from '@canopy/protocol/memory-sync';
import { pushMemoryUsage } from '@/lib/memory-sync/lease-service';
import {
  MEMORY_SYNC_USAGE_REQUEST_MAX_BYTES,
  handleMemorySyncRequest,
  memorySyncNoContent,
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
  'memory-sync/scopes/[scopeId]/usage',
  async (request: Request, { params }: RouteContext): Promise<Response> =>
    handleMemorySyncRequest(request, async (caller) => {
      const { scopeId } = await params;
      const writer = await requireMemorySyncWriter(request, caller);
      const body = await readMemorySyncBody(
        request,
        MEMORY_SYNC_USAGE_REQUEST_MAX_BYTES,
        MemoryUsagePushRequestSchema,
      );
      const scope = await loadMemoryScope(writer.user.id, scopeId);
      await assertMemoryScopeWritable(
        scope,
        await readMemorySyncSettings(writer.user.id),
      );
      await pushMemoryUsage({
        scope,
        session: writer.session,
        deltas: body.deltas,
      });
      return memorySyncNoContent();
    }),
);
