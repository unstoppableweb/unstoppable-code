// ---------------------------------------------------------------------------
// A repository project's New task worktree create over the web core
// (CAN-6093).
//
// With `canopy-web-core-client` on, the create the page sends to
// `POST /api/cloud/workspaces/<id>/worktrees` goes as `core.worktree.create`,
// with the same worktree and first-chat claims, defaults and first message,
// and is answered as that route answers: the worktree read back over
// `core.worktree.get` (`{ worktree, creation }`, which the page reads as it
// reads the route's `{ worktree, pending, chat }`), the route's Retry-After
// while it works, and each refusal as the route's error, under its status and
// code. A create whose setup failed is the route's 502.
// ---------------------------------------------------------------------------

import {
  CoreWorktreeCreateParamsSchema,
  CoreWorktreeCreateResultSchema,
} from '@canopy/protocol/canopy-core';
import type { CloudWorktreeErrorCode } from '@/lib/cloud/cloud-worktree-contracts';
import {
  CLOUD_WORKTREE_ERROR_COPY,
  CLOUD_WORKTREE_ERROR_STATUS,
  CLOUD_WORKTREE_PENDING_RETRY_AFTER_SECONDS,
} from '@/lib/cloud/cloud-worktree-errors';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { CloudRequestError } from './cloud-request-error';
import {
  keyedParams,
  requestWorktreeRead,
  webCoreRequest,
  type CloudRouteAnswer,
} from './web-core-requests';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isWorktreeCode = (code: string): code is CloudWorktreeErrorCode =>
  Object.hasOwn(CLOUD_WORKTREE_ERROR_STATUS, code);

/** The route body's fields, renamed to `core.worktree.create`'s params. */
function createParams(
  workspaceId: string,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const {
    externalId,
    chatId,
    sidebarItemGroupId,
    modelDefinitionId,
    modelSelectionMode,
    thinkingLevel,
    fastMode,
    pluginSelections,
    firstMessage,
  } = body;
  const firstChat = Object.fromEntries(
    Object.entries({
      chatId,
      model: modelDefinitionId,
      modelSelectionMode: modelSelectionMode === 'AUTO' ? 'auto' : undefined,
      thinkingLevel,
      fastMode,
      pluginSelections,
    }).filter(([, value]) => value !== undefined),
  );
  // The page sends only a new branch from the project's default base.
  return keyedParams({
    workspaceId,
    ...(externalId === undefined ? {} : { worktreeId: externalId }),
    ...(sidebarItemGroupId === undefined ? {} : { sidebarItemGroupId }),
    firstChat,
    ...(firstMessage === undefined ? {} : { firstMessage }),
  });
}

/**
 * Whether `body` (the route's JSON) fits `core.worktree.create`'s params. A
 * create the catalog bounds tighter than the route (a plugin selection past
 * the 32 KiB JSON value, say) stays on the route, so nothing the route
 * accepts is refused with the flag on.
 */
export function worktreeCreateFitsWebCore(
  workspaceId: string,
  body: string,
): boolean {
  const parsed: unknown = JSON.parse(body);
  return (
    isRecord(parsed) &&
    CoreWorktreeCreateParamsSchema.safeParse(createParams(workspaceId, parsed))
      .success
  );
}

/**
 * A refusal under the route's status for its code: the web core answers a
 * kind (`capability_unavailable` for the route's 403, say), and the page
 * branches on the route's status.
 */
export function asRouteError(error: unknown): unknown {
  if (!(error instanceof CloudRequestError) || error.code === null)
    return error;
  const status = isWorktreeCode(error.code)
    ? CLOUD_WORKTREE_ERROR_STATUS[error.code]
    : error.status;
  return status === error.status
    ? error
    : new CloudRequestError(
        status,
        error.code,
        error.details,
        error.message,
        error.retryAfterSeconds,
      );
}

/** `run`, settling when `signal` aborts, as the route's fetch does. */
function abortable<T>(run: Promise<T>, signal: AbortSignal | null): Promise<T> {
  if (signal === null) return run;
  return Promise.race([
    run,
    new Promise<never>((_, reject) => {
      if (signal.aborted) return reject(signal.reason);
      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      });
    }),
  ]);
}

/**
 * `POST /cloud/workspaces/<workspaceId>/worktrees` with `body` (the route's
 * JSON) as `core.worktree.create`, under a fresh key: the worktree claim in
 * the body makes a repeat the same create, as on the route.
 */
export async function createWorktreeOverWebCore(
  connection: WebCoreConnection,
  workspaceId: string,
  body: string,
  signal: AbortSignal | null,
): Promise<CloudRouteAnswer> {
  const parsed: unknown = JSON.parse(body);
  if (!isRecord(parsed)) throw new Error('A worktree create needs a body.');
  let receipt;
  try {
    receipt = CoreWorktreeCreateResultSchema.parse(
      await abortable(
        webCoreRequest(
          connection,
          'core.worktree.create',
          createParams(workspaceId, parsed),
        ),
        signal,
      ),
    );
  } catch (error) {
    throw asRouteError(error);
  }
  if (receipt.status === 'failed')
    // shortcut: a replayed claim whose row already FAILED answers this too,
    // where the route answers 201 with that row; the page then reads the
    // row as it does after the route's 502. Upgrade if the result says which.
    throw new CloudRequestError(
      CLOUD_WORKTREE_ERROR_STATUS['cloud-worktree-provisioning-failed'],
      'cloud-worktree-provisioning-failed',
      null,
      CLOUD_WORKTREE_ERROR_COPY['cloud-worktree-provisioning-failed'],
    );
  const worktreeId = receipt.worktreeId ?? parsed.externalId;
  if (typeof worktreeId !== 'string')
    throw new Error('The worktree create answered no worktree.');
  return {
    body: await requestWorktreeRead(
      connection,
      worktreeId,
      signal ?? undefined,
    ),
    retryAfterSeconds:
      receipt.status === 'running'
        ? CLOUD_WORKTREE_PENDING_RETRY_AFTER_SECONDS
        : null,
  };
}
