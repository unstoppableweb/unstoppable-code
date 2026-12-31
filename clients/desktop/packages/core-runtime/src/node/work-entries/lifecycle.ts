import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type {
  CoreWorkEntryDeleteParams,
  CoreWorkEntryDeleteResult,
  CoreWorkEntryReorderParams,
  CoreWorkEntryReorderResult,
  CoreWorkEntryUpdateParams,
  CoreWorkEntryUpdateResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { CoreKeyedReplay } from '../operations/keyed-replay';
import {
  WorkEntryRegistryRevisionConflictError,
  WorkEntryReorderMismatchError,
} from './registry';
import type { WorkEntryReorderOutcome } from './repository';

export type WorkEntryWorkspaceRefusal =
  | 'notWorkEntryWorkspace'
  | 'workspaceUnavailable';

export class WorkEntryWorkspaceRefusedError extends Error {
  public constructor(
    public readonly refusal: WorkEntryWorkspaceRefusal,
    public readonly hostError: Error,
  ) {
    super(hostError.message);
  }
}

export type WorkEntryRemovalRefusal =
  | 'readOnlyScope'
  | 'protected'
  | 'notFound'
  | 'activeWork'
  | 'incarnationChanged';

export class WorkEntryRemovalRefusedError extends Error {
  public constructor(
    public readonly refusal: WorkEntryRemovalRefusal,
    public readonly hostError: Error,
  ) {
    super(hostError.message);
  }
}

export class WorkEntryUpdateRefusedError extends Error {
  public constructor(
    public readonly refusal: 'removalInProgress',
    public readonly hostError: Error,
  ) {
    super(hostError.message);
  }
}

export interface WorkEntryUpdatePatch {
  title?: string | null;
  status?: 'active' | 'done';
  pinned?: boolean;
}

export interface WorkEntryLifecycleHost {
  resolveWorkspace(workspaceId: string): Promise<string>;
  reorder(
    workspaceId: string,
    entryIds: readonly string[],
    options: {
      expectedRevision?: string;
      ifPresent: boolean;
      onInstalled: () => void;
    },
  ): Promise<WorkEntryReorderOutcome>;
  assertWritableScope(workspaceId: string): Promise<void>;
  delete(
    workspaceId: string,
    entryId: string,
    options: {
      lockAfterArchive: boolean;
      expectedCreatedAt?: string;
      onArchiveCommitted: () => void;
    },
  ): Promise<CoreWorkEntryDeleteResult>;
  update(
    workspaceId: string,
    entryId: string,
    patch: WorkEntryUpdatePatch,
    call?: { signal: AbortSignal; deadlineAt?: string },
  ): Promise<boolean>;
  isRetired(workspaceId: string): Promise<boolean>;
  onListChanged(workspaceId: string): void;
}

const AFTER_REFRESH = {
  kind: 'after_refresh',
  resource: 'core.workEntry',
} as const;

function workEntryError(
  payload: ConstructorParameters<typeof CanopyOperationError>[0],
  cause: unknown,
): CanopyOperationError {
  return new CanopyOperationError(payload, cause);
}

export class WorkEntryKeyedReplay<T> extends CoreKeyedReplay<T> {
  public constructor() {
    super('core.workEntry');
  }
}

function typedReorderError(error: unknown, retired: boolean): unknown {
  if (error instanceof Error && retired)
    return workEntryError(
      {
        kind: 'not_found',
        code: 'core.workEntry.workspaceNotFound',
        message: error.message,
        retry: { kind: 'never' },
      },
      error,
    );
  if (error instanceof WorkEntryWorkspaceRefusedError)
    return workEntryError(
      error.refusal === 'notWorkEntryWorkspace'
        ? {
            kind: 'failed_precondition',
            code: 'core.workEntry.notWorkEntryWorkspace',
            message: error.message,
            retry: { kind: 'never' },
          }
        : {
            kind: 'unavailable',
            code: 'core.workEntry.workspaceUnavailable',
            message: error.message,
            retry: { kind: 'same_idempotency_key' },
          },
      error.hostError,
    );
  if (error instanceof WorkEntryReorderMismatchError)
    return workEntryError(
      {
        kind: 'conflict',
        code: 'core.workEntry.reorderMismatch',
        message: error.message,
        retry: AFTER_REFRESH,
      },
      error,
    );
  if (error instanceof WorkEntryRegistryRevisionConflictError)
    return workEntryError(
      {
        kind: 'conflict',
        code: 'core.workEntry.revisionConflict',
        message: error.message,
        retry: AFTER_REFRESH,
        details: { currentRevision: error.current },
      },
      error,
    );
  return error;
}

const REMOVAL_REFUSALS: Record<
  WorkEntryRemovalRefusal,
  Omit<ConstructorParameters<typeof CanopyOperationError>[0], 'message'>
> = {
  readOnlyScope: {
    kind: 'failed_precondition',
    code: 'core.workEntry.readOnlyScope',
    retry: { kind: 'never' },
  },
  protected: {
    kind: 'failed_precondition',
    code: 'core.workEntry.protected',
    retry: { kind: 'never' },
  },
  notFound: {
    kind: 'not_found',
    code: 'core.workEntry.notFound',
    retry: { kind: 'never' },
  },
  activeWork: {
    kind: 'failed_precondition',
    code: 'core.workEntry.activeWork',
    retry: { kind: 'never' },
  },
  incarnationChanged: {
    kind: 'conflict',
    code: 'core.workEntry.incarnationChanged',
    retry: AFTER_REFRESH,
  },
};

function typedDeleteError(error: unknown, retired: boolean): unknown {
  if (
    error instanceof WorkEntryRemovalRefusedError &&
    error.refusal === 'readOnlyScope'
  )
    return workEntryError(
      { ...REMOVAL_REFUSALS.readOnlyScope, message: error.message },
      error.hostError,
    );
  if (retired || error instanceof WorkEntryWorkspaceRefusedError)
    return typedReorderError(error, retired);
  if (error instanceof WorkEntryRemovalRefusedError)
    return workEntryError(
      { ...REMOVAL_REFUSALS[error.refusal], message: error.message },
      error.hostError,
    );
  return error;
}

function typedUpdateError(error: unknown, retired: boolean): unknown {
  if (retired || error instanceof WorkEntryWorkspaceRefusedError)
    return typedReorderError(error, retired);
  if (error instanceof WorkEntryUpdateRefusedError)
    return workEntryError(
      {
        kind: 'unavailable',
        code: 'core.workEntry.removalInProgress',
        message: error.message,
        retry: { kind: 'same_idempotency_key' },
      },
      error.hostError,
    );
  return error;
}

export function createWorkEntryLifecycleHandlers(
  host: WorkEntryLifecycleHost,
): {
  'core.workEntry.reorder': (
    params: CoreWorkEntryReorderParams,
    context: CanopyHandlerContext,
  ) => Promise<CoreWorkEntryReorderResult>;
  'core.workEntry.delete': (
    params: CoreWorkEntryDeleteParams,
    context: CanopyHandlerContext,
  ) => Promise<CoreWorkEntryDeleteResult>;
  'core.workEntry.update': (
    params: CoreWorkEntryUpdateParams,
    context: CanopyHandlerContext,
  ) => Promise<CoreWorkEntryUpdateResult>;
} {
  const reorderReplay = new WorkEntryKeyedReplay<CoreWorkEntryReorderResult>();
  const deleteReplay = new WorkEntryKeyedReplay<CoreWorkEntryDeleteResult>();
  const updateReplay = new WorkEntryKeyedReplay<CoreWorkEntryUpdateResult>();
  return {
    'core.workEntry.reorder': (params, context) =>
      reorderReplay.run(context, params, async (markPersisted) => {
        let workspaceId = params.workspaceId;
        try {
          workspaceId = await host.resolveWorkspace(params.workspaceId);
          const outcome = await host.reorder(workspaceId, params.entryIds, {
            ...(params.expectedRevision === undefined
              ? {}
              : { expectedRevision: params.expectedRevision }),
            ifPresent: isBotProjectId(params.workspaceId),
            onInstalled: markPersisted,
          });
          if (outcome.written) host.onListChanged(workspaceId);
          return outcome;
        } catch (error) {
          throw typedReorderError(error, await host.isRetired(workspaceId));
        }
      }),
    'core.workEntry.delete': (params, context) =>
      deleteReplay.run(context, params, async (markPersisted) => {
        let workspaceId = params.workspaceId;
        try {
          await host.assertWritableScope(params.workspaceId);
          workspaceId = await host.resolveWorkspace(params.workspaceId);
          return await host.delete(workspaceId, params.entryId, {
            lockAfterArchive: params.lockAfterArchive === true,
            ...(params.expectedCreatedAt !== undefined && {
              expectedCreatedAt: params.expectedCreatedAt,
            }),
            onArchiveCommitted: markPersisted,
          });
        } catch (error) {
          throw typedDeleteError(error, await host.isRetired(workspaceId));
        }
      }),
    'core.workEntry.update': (params, context) =>
      updateReplay.run(context, params, async (markPersisted) => {
        let workspaceId = params.workspaceId;
        try {
          workspaceId = await host.resolveWorkspace(params.workspaceId);
          const updated = await host.update(
            workspaceId,
            params.entryId,
            {
              ...(params.title !== undefined ? { title: params.title } : {}),
              ...(params.status !== undefined ? { status: params.status } : {}),
              ...(params.pinned !== undefined ? { pinned: params.pinned } : {}),
            },
            {
              signal: context.signal,
              ...(context.metadata.deadlineAt !== undefined && {
                deadlineAt: context.metadata.deadlineAt,
              }),
            },
          );
          return { updated };
        } catch (error) {
          if (
            !(error instanceof WorkEntryWorkspaceRefusedError) &&
            !(error instanceof WorkEntryUpdateRefusedError)
          )
            markPersisted();
          throw typedUpdateError(error, await host.isRetired(workspaceId));
        }
      }),
  };
}
