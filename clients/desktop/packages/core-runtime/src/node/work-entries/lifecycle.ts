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

/*
 * The `core.workEntry` writes (CAN-4727 L7b). Handlers own validation, keyed
 * replay, the revision compare-and-swap and typed errors; the host binds the
 * repository and resolves workspaces through its existing functions.
 */

/** Why a host refused a Work Entry workspace before any registry read. */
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

/** Why a host refused to remove a Work Entry. */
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

/**
 * The host refused an update before writing anything: the entry is being
 * archived or automatically deleted.
 */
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
  /**
   * The registry workspace a call addresses; throws
   * {@link WorkEntryWorkspaceRefusedError} for a refused one.
   */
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
  /**
   * Refuses a read-only scope before anything else, for every caller
   * (CAN-7446); throws {@link WorkEntryRemovalRefusedError}.
   */
  assertWritableScope(workspaceId: string): Promise<void>;
  /**
   * Removes the entry through the host's existing deletion path, which keeps
   * its own rollback. `onArchiveCommitted` runs once the archive capture
   * commits; throws {@link WorkEntryRemovalRefusedError} for a refusal.
   */
  delete(
    workspaceId: string,
    entryId: string,
    options: {
      lockAfterArchive: boolean;
      expectedCreatedAt?: string;
      onArchiveCommitted: () => void;
    },
  ): Promise<CoreWorkEntryDeleteResult>;
  /**
   * Applies the patch in one registry write and answers whether it wrote the
   * row; throws {@link WorkEntryUpdateRefusedError} for a refusal raised
   * before that write.
   */
  update(
    workspaceId: string,
    entryId: string,
    patch: WorkEntryUpdatePatch,
    /** The call: its signal (aborted at a deadline or cancel) and deadline. */
    call?: { signal: AbortSignal; deadlineAt?: string },
  ): Promise<boolean>;
  /** True once the workspace was deleted and its registry retired. */
  isRetired(workspaceId: string): Promise<boolean>;
  /** Signals the list after a write; a failure never fails the write. */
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

/** Keyed replay for the `core.workEntry` writes. */
export class WorkEntryKeyedReplay<T> extends CoreKeyedReplay<T> {
  public constructor() {
    super('core.workEntry');
  }
}

function typedReorderError(error: unknown, retired: boolean): unknown {
  // A workspace deleted while the call waited wins over every other refusal,
  // including a revision conflict its deletion caused.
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
  // A read-only scope is refused before the workspace resolves, so nothing
  // else can win over it.
  if (
    error instanceof WorkEntryRemovalRefusedError &&
    error.refusal === 'readOnlyScope'
  )
    return workEntryError(
      { ...REMOVAL_REFUSALS.readOnlyScope, message: error.message },
      error.hostError,
    );
  // The workspace refusals and the deletion-wins rule are reorder's.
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
            // A Bot registry must not exist before its first Task commits.
            ifPresent: isBotProjectId(params.workspaceId),
            onInstalled: markPersisted,
          });
          if (outcome.written) host.onListChanged(workspaceId);
          return outcome;
        } catch (error) {
          throw typedReorderError(error, await host.isRetired(workspaceId));
        }
      }),
    // The key is consumed at the archive capture: a failure before it rolls
    // back in the host and frees the key; from the capture on, a failure is
    // the key's recorded outcome, and recovery is a delete under a new key.
    // Success is recorded when the host's deletion returns.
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
    // The host can't see the update's one registry install, so only the
    // refusals raised before it free the key; any other failure is the key's
    // recorded outcome.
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
