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
  return keyedParams({
    workspaceId,
    ...(externalId === undefined ? {} : { worktreeId: externalId }),
    ...(sidebarItemGroupId === undefined ? {} : { sidebarItemGroupId }),
    firstChat,
    ...(firstMessage === undefined ? {} : { firstMessage }),
  });
}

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
