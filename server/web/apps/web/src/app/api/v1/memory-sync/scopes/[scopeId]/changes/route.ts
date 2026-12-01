import { MEMORY_SYNC_LIMITS } from '@canopy/protocol/memory-sync';
import { memorySyncError } from '@/lib/memory-sync/errors';
import { readMemoryChanges } from '@/lib/memory-sync/read-service';
import {
  assertMemorySyncEncryptionAvailable,
  handleMemorySyncRequest,
  memorySyncQueryInteger,
  memorySyncQueryString,
} from '@/lib/memory-sync/route-support';
import { v1Route } from '@/lib/observability/api-route';

interface RouteContext {
  params: Promise<{ scopeId: string }>;
}

export const GET = v1Route(
  'memory-sync/scopes/[scopeId]/changes',
  async (request: Request, { params }: RouteContext): Promise<Response> =>
    handleMemorySyncRequest(request, async ({ user }) => {
      const { scopeId } = await params;
      const cursor = memorySyncQueryString(
        request,
        'cursor',
        MEMORY_SYNC_LIMITS.cursorMaxLength,
      );
      if (cursor === null) {
        throw memorySyncError('memory_invalid_request', {
          message: 'cursor is required.',
        });
      }
      const limit = memorySyncQueryInteger(
        request,
        'limit',
        MEMORY_SYNC_LIMITS.changesPageMax,
      );
      assertMemorySyncEncryptionAvailable();
      return Response.json(
        await readMemoryChanges({ userId: user.id, scopeId, cursor, limit }),
      );
    }),
);
