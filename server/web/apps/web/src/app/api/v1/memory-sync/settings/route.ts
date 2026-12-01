import {
  MEMORY_SYNC_LIMITS,
  MemorySyncSettingsUpdateRequestSchema,
  type MemoryAccountPolicy,
} from '@canopy/protocol/memory-sync';
import { publishMemoryScopeSignals } from '@/lib/memory-sync/realtime';
import {
  handleMemorySyncRequest,
  readMemorySyncBody,
} from '@/lib/memory-sync/route-support';
import { memoryScopeHeads } from '@/lib/memory-sync/scope-service';
import {
  memoryAccountPolicy,
  readMemorySyncSettings,
  updateMemorySyncSettings,
} from '@/lib/memory-sync/settings-service';
import { v1Route } from '@/lib/observability/api-route';

async function policyFor(
  organizationIds: readonly number[],
): Promise<MemoryAccountPolicy> {
  return memoryAccountPolicy({ organizationIds });
}

export const GET = v1Route(
  'memory-sync/settings',
  async (request: Request): Promise<Response> =>
    handleMemorySyncRequest(request, async ({ user }) =>
      Response.json({
        settings: await readMemorySyncSettings(user.id),
        policy: await policyFor(user.organizationIds),
      }),
    ),
);

export const PUT = v1Route(
  'memory-sync/settings',
  async (request: Request): Promise<Response> =>
    handleMemorySyncRequest(request, async ({ user }) => {
      const update = await readMemorySyncBody(
        request,
        MEMORY_SYNC_LIMITS.requestMaxBytes,
        MemorySyncSettingsUpdateRequestSchema,
      );
      const settings = await updateMemorySyncSettings(user.id, update);
      await publishMemoryScopeSignals(
        user.id,
        await memoryScopeHeads(user.id),
        'settings',
      );
      return Response.json({
        settings,
        policy: await policyFor(user.organizationIds),
      });
    }),
);
