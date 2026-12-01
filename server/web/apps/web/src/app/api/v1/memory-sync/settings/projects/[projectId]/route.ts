import {
  MEMORY_SYNC_LIMITS,
  MemoryProjectSettingRequestSchema,
} from '@canopy/protocol/memory-sync';
import { publishMemoryScopeSignals } from '@/lib/memory-sync/realtime';
import {
  handleMemorySyncRequest,
  readMemorySyncBody,
} from '@/lib/memory-sync/route-support';
import {
  memoryScopeHeads,
  memorySettingProject,
} from '@/lib/memory-sync/scope-service';
import { setProjectMemorySyncMode } from '@/lib/memory-sync/settings-service';
import { v1Route } from '@/lib/observability/api-route';

interface RouteContext {
  params: Promise<{ projectId: string }>;
}

export const PUT = v1Route(
  'memory-sync/settings/projects/[projectId]',
  async (request: Request, { params }: RouteContext): Promise<Response> =>
    handleMemorySyncRequest(request, async ({ user }) => {
      const { projectId } = await params;
      const body = await readMemorySyncBody(
        request,
        MEMORY_SYNC_LIMITS.requestMaxBytes,
        MemoryProjectSettingRequestSchema,
      );
      const trackedWorkspaceId = await memorySettingProject(user.id, projectId);
      await setProjectMemorySyncMode({
        userId: user.id,
        trackedWorkspaceId,
        mode: body.mode,
      });
      await publishMemoryScopeSignals(
        user.id,
        await memoryScopeHeads(user.id, { trackedWorkspaceId }),
        'settings',
      );
      return Response.json({ projectId, mode: body.mode });
    }),
);
