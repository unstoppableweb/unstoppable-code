import { MEMORY_SYNC_LIMITS } from '@canopy/protocol/memory-sync';
import {
  consumeMemorySyncNoteEditWindow,
  memorySyncAccountRequest,
  memorySyncScopeParam,
} from '@/lib/memory-sync/account-route-support';
import { memorySyncError } from '@/lib/memory-sync/errors';
import {
  memorySyncNoContent,
  memorySyncQueryString,
  readMemorySyncBody,
} from '@/lib/memory-sync/route-support';
import {
  WEB_MEMORY_UPDATE_REQUEST_MAX_BYTES,
  WebMemoryDeleteRequestSchema,
  WebMemoryUpdateRequestSchema,
} from '@/lib/memory-sync/web-explorer-contract';
import {
  deleteWebMemoryFile,
  readWebMemoryDocument,
  updateWebMemoryFile,
} from '@/lib/memory-sync/web-explorer-service';
import { accountRoute } from '@/lib/observability/api-route';

interface MemoryScopeRouteContext {
  params: Promise<{ scopeId: string }>;
}

const FILE_KEY_MAX_CHARS = 256;

/** One memory's Markdown and revision, `?fileKey=`. */
export const GET = accountRoute(
  'memory-sync/scopes/[scopeId]/document',
  (request: Request, context: MemoryScopeRouteContext): Promise<Response> =>
    memorySyncAccountRequest(request, { write: false }, async (user) => {
      const fileKey = memorySyncQueryString(
        request,
        'fileKey',
        FILE_KEY_MAX_CHARS,
      );
      if (fileKey === null) {
        throw memorySyncError('memory_invalid_request', {
          message: 'fileKey is required.',
        });
      }
      return Response.json(
        await readWebMemoryDocument(
          user.id,
          await memorySyncScopeParam(context),
          fileKey,
        ),
      );
    }),
);

/** Replaces a memory's Markdown when it has not changed since `revision`. */
export const PUT = accountRoute(
  'memory-sync/scopes/[scopeId]/document',
  (request: Request, context: MemoryScopeRouteContext): Promise<Response> =>
    memorySyncAccountRequest(request, { write: true }, async (user) => {
      const scopeId = await memorySyncScopeParam(context);
      const body = await readMemorySyncBody(
        request,
        WEB_MEMORY_UPDATE_REQUEST_MAX_BYTES,
        WebMemoryUpdateRequestSchema,
      );
      await consumeMemorySyncNoteEditWindow(user, scopeId, body.fileKey);
      return Response.json(
        await updateWebMemoryFile({
          userId: user.id,
          accountExternalId: user.externalId,
          scopeId,
          ...body,
        }),
      );
    }),
);

/** Deletes a memory when it has not changed since `revision`. */
export const DELETE = accountRoute(
  'memory-sync/scopes/[scopeId]/document',
  (request: Request, context: MemoryScopeRouteContext): Promise<Response> =>
    memorySyncAccountRequest(request, { write: true }, async (user) => {
      const scopeId = await memorySyncScopeParam(context);
      const body = await readMemorySyncBody(
        request,
        MEMORY_SYNC_LIMITS.requestMaxBytes,
        WebMemoryDeleteRequestSchema,
      );
      await consumeMemorySyncNoteEditWindow(user, scopeId, body.fileKey);
      await deleteWebMemoryFile({
        userId: user.id,
        accountExternalId: user.externalId,
        scopeId,
        ...body,
      });
      return memorySyncNoContent();
    }),
);
