import {
  MEMORY_SYNC_LIMITS,
  MemoryPurgeRequestSchema,
} from '@canopy/protocol/memory-sync';
import { purgeMemorySyncAccountFromCloud } from '@/lib/memory-sync/purge-service';
import {
  handleMemorySyncRequest,
  memorySyncNoContent,
  readMemorySyncBody,
} from '@/lib/memory-sync/route-support';
import { v1Route } from '@/lib/observability/api-route';

export const POST = v1Route(
  'memory-sync/purge',
  async (request: Request): Promise<Response> =>
    handleMemorySyncRequest(request, async ({ user }) => {
      await readMemorySyncBody(
        request,
        MEMORY_SYNC_LIMITS.requestMaxBytes,
        MemoryPurgeRequestSchema,
      );
      await purgeMemorySyncAccountFromCloud({ userId: user.id });
      return memorySyncNoContent();
    }),
);
