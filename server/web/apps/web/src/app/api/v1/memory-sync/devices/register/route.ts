import {
  MEMORY_SYNC_LIMITS,
  MemoryDeviceRegisterRequestSchema,
} from '@canopy/protocol/memory-sync';
import { registerMemorySyncDeviceForCaller } from '@/lib/memory-sync/device-service';
import {
  handleMemorySyncRequest,
  readMemorySyncBody,
} from '@/lib/memory-sync/route-support';
import { v1Route } from '@/lib/observability/api-route';

export const POST = v1Route(
  'memory-sync/devices/register',
  async (request: Request): Promise<Response> =>
    handleMemorySyncRequest(request, async ({ user }) => {
      const body = await readMemorySyncBody(
        request,
        MEMORY_SYNC_LIMITS.requestMaxBytes,
        MemoryDeviceRegisterRequestSchema,
      );
      return Response.json(
        await registerMemorySyncDeviceForCaller({
          caller: user,
          request: body,
        }),
      );
    }),
);
