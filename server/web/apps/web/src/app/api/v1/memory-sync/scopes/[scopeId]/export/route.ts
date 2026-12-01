import { MEMORY_SYNC_LIMITS } from '@canopy/protocol/memory-sync';
import { readMemoryScopeExportPage } from '@/lib/memory-sync/read-service';
import {
  assertMemorySyncEncryptionAvailable,
  handleMemorySyncRequest,
  memorySyncQueryString,
} from '@/lib/memory-sync/route-support';
import { loadMemoryScope } from '@/lib/memory-sync/scope-service';
import { v1Route } from '@/lib/observability/api-route';

interface RouteContext {
  params: Promise<{ scopeId: string }>;
}

export const GET = v1Route(
  'memory-sync/scopes/[scopeId]/export',
  async (request: Request, { params }: RouteContext): Promise<Response> =>
    handleMemorySyncRequest(request, async ({ user }) => {
      const { scopeId } = await params;
      const pageToken = memorySyncQueryString(
        request,
        'pageToken',
        MEMORY_SYNC_LIMITS.pageTokenMaxLength,
      );
      assertMemorySyncEncryptionAvailable();
      const scope = await loadMemoryScope(user.id, scopeId);
      return Response.json(
        await readMemoryScopeExportPage({ scope, pageToken }),
      );
    }),
);
