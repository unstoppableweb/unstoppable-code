import {
  MEMORY_SYNC_LIMITS,
  MemoryScopeResolveRequestSchema,
} from '@canopy/protocol/memory-sync';
import {
  handleMemorySyncRequest,
  readMemorySyncBody,
  requireMemorySyncWriter,
} from '@/lib/memory-sync/route-support';
import { resolveMemoryScope } from '@/lib/memory-sync/scope-service';
import { v1Route } from '@/lib/observability/api-route';

export const POST = v1Route(
  'memory-sync/scopes/resolve',
  async (request: Request): Promise<Response> =>
    handleMemorySyncRequest(request, async (caller) => {
      const body = await readMemorySyncBody(
        request,
        MEMORY_SYNC_LIMITS.requestMaxBytes,
        MemoryScopeResolveRequestSchema,
      );
      // Creating a scope is a write; finding one is a read.
      if (body.create) await requireMemorySyncWriter(request, caller);
      return Response.json(
        await resolveMemoryScope({
          userId: caller.user.id,
          scope: body.scope,
          create: body.create,
        }),
      );
    }),
);
