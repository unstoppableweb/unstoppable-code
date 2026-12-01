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

/*
 * The browser-session transport of the web Memory explorer
 * (`/api/account/memory-sync/*`, CAN-5193). It reads and edits the signed-in
 * account's synced memory through the same services the device routes use.
 * A missing session, an inactive account, a guest or a pending two-factor
 * check answer as every account route does; with the rollout flag off the
 * route answers as an unknown route would. Edits also need the content key
 * and count against the rate windows a device's writes do: every edit against the web device's write window, and a note
 * edit against its scope's note-op window too. Every answer is private and
 * never stored.
 */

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

/**
 * Runs a web Memory request for the signed-in account. A
 * `MemorySyncHttpError` becomes its wire error; anything else propagates, so
 * the platform answers 500.
 */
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

/** The scope ID a route's dynamic segment names. */
export async function memorySyncScopeParam(context: {
  readonly params: Promise<{ readonly scopeId: string }>;
}): Promise<string> {
  return (await context.params).scopeId.toLowerCase();
}

/**
 * Counts an edit of a pending note against its scope's note-op window, as a
 * device's push of one note counts. A document edit is a commit, which only
 * the write window limits, and a scope ID that is not a UUID names no scope,
 * which the edit itself answers.
 */
export async function consumeMemorySyncNoteEditWindow(
  user: MemorySyncAccountUser,
  scopeId: string,
  fileKey: string,
): Promise<void> {
  if (isMemoryDocumentPath(fileKey) || !isMemoryUuid(scopeId)) return;
  await consumeRateWindow(user.id, 'SCOPE_NOTE_OPS', scopeId);
}
