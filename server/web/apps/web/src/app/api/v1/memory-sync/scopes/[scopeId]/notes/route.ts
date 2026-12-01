import {
  MEMORY_SYNC_LIMITS,
  MemoryNotesPushRequestSchema,
} from '@canopy/protocol/memory-sync';
import { memorySyncError } from '@/lib/memory-sync/errors';
import { pushMemoryNotes } from '@/lib/memory-sync/note-push-service';
import { consumeMemorySyncRateWindow } from '@/lib/memory-sync/rate-window';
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
  'memory-sync/scopes/[scopeId]/notes',
  async (request: Request, { params }: RouteContext): Promise<Response> =>
    handleMemorySyncRequest(request, async (caller) => {
      const { scopeId } = await params;
      const writer = await requireMemorySyncWriter(request, caller);
      const body = await readMemorySyncBody(
        request,
        MEMORY_SYNC_LIMITS.pushRequestMaxBytes,
        MemoryNotesPushRequestSchema,
      );
      const scope = await loadMemoryScope(writer.user.id, scopeId);
      await assertMemoryScopeWritable(
        scope,
        await readMemorySyncSettings(writer.user.id),
      );
      const rate = await consumeMemorySyncRateWindow({
        userId: writer.user.id,
        bucket: 'SCOPE_NOTE_OPS',
        subjectId: scope.externalId,
        cost: body.ops.length,
      });
      if (rate.limited) {
        throw memorySyncError('memory_rate_limited', {
          retryAfterMs: rate.retryAfterMs,
        });
      }
      return Response.json(
        await pushMemoryNotes({
          userId: writer.user.id,
          scope,
          session: writer.session,
          request: body,
        }),
      );
    }),
);
