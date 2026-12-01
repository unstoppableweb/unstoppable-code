import { MEMORY_SYNC_LIMITS } from '@canopy/protocol/memory-sync';
import { memorySyncError } from '@/lib/memory-sync/errors';
import { readMemoryRevisionDocumentsPage } from '@/lib/memory-sync/read-service';
import {
  assertMemorySyncEncryptionAvailable,
  handleMemorySyncRequest,
  memorySyncQueryString,
} from '@/lib/memory-sync/route-support';
import { loadMemoryScope } from '@/lib/memory-sync/scope-service';
import { v1Route } from '@/lib/observability/api-route';

interface RouteContext {
  params: Promise<{ scopeId: string; revision: string }>;
}

function revisionParam(value: string): number {
  if (!/^(0|[1-9][0-9]{0,9})$/.test(value) || Number(value) > 2_147_483_647) {
    throw memorySyncError('memory_invalid_request', {
      message: 'The revision must be a non-negative integer.',
    });
  }
  return Number(value);
}

export const GET = v1Route(
  'memory-sync/scopes/[scopeId]/revisions/[revision]/documents',
  async (request: Request, { params }: RouteContext): Promise<Response> =>
    handleMemorySyncRequest(request, async ({ user }) => {
      const { scopeId, revision } = await params;
      const target = revisionParam(revision);
      const pageToken = memorySyncQueryString(
        request,
        'pageToken',
        MEMORY_SYNC_LIMITS.pageTokenMaxLength,
      );
      assertMemorySyncEncryptionAvailable();
      const scope = await loadMemoryScope(user.id, scopeId);
      return Response.json(
        await readMemoryRevisionDocumentsPage({
          scope,
          revision: target,
          pageToken,
        }),
      );
    }),
);
