import { isMemoryDocumentPath } from '@canopy/protocol/memory-sync';
import { isMemorySyncEnabledForBrowserUser } from '@/lib/feature-flags/memory-sync';
import {
  getCurrentSessionUser,
  jsonError,
  type CurrentSessionUserResult,
} from '@/lib/session-user';
import type { MemorySyncRateBucket } from '../../../generated/client';
import { memorySyncError, memorySyncErrorResponse } from './errors';
import { consumeMemorySyncRateWindow } from './rate-window';
import { assertMemorySyncEncryptionAvailable } from './route-support';
import { isMemoryUuid } from './scope-store';
import { webMemoryDevice } from './web-device';

export type MemorySyncAccountUser = Extract<
  CurrentSessionUserResult,
  { ok: true }
>['user'];

const NO_STORE = 'private, no-store';

function noStore(response: Response): Response {
  response.headers.set('Cache-Control', NO_STORE);
  return response;
}

async function consumeRateWindow(
  userId: number,
  bucket: MemorySyncRateBucket,
  subjectId: string,
): Promise<void> {
  const rate = await consumeMemorySyncRateWindow({
    userId,
    bucket,
    subjectId,
  });
  if (rate.limited) {
    throw memorySyncError('memory_rate_limited', {
      retryAfterMs: rate.retryAfterMs,
    });
  }
}

export async function memorySyncAccountRequest(
  request: Request,
  options: { readonly write: boolean },
  handle: (user: MemorySyncAccountUser) => Promise<Response>,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return noStore(auth.response);
  if (!(await isMemorySyncEnabledForBrowserUser(auth.user))) {
    return noStore(jsonError(404, 'Not found'));
  }
  try {
    if (options.write) {
      assertMemorySyncEncryptionAvailable();
      await consumeRateWindow(
        auth.user.id,
        'DEVICE_WRITES',
        webMemoryDevice(auth.user.externalId).deviceId,
      );
    }
    return noStore(await handle(auth.user));
  } catch (error) {
    return memorySyncErrorResponse(error);
  }
}

export async function memorySyncScopeParam(context: {
  readonly params: Promise<{ readonly scopeId: string }>;
}): Promise<string> {
  return (await context.params).scopeId.toLowerCase();
}

export async function consumeMemorySyncNoteEditWindow(
  user: MemorySyncAccountUser,
  scopeId: string,
  fileKey: string,
): Promise<void> {
  if (isMemoryDocumentPath(fileKey) || !isMemoryUuid(scopeId)) return;
  await consumeRateWindow(user.id, 'SCOPE_NOTE_OPS', scopeId);
}
