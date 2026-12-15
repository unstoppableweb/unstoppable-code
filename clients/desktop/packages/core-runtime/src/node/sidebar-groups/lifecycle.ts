import {
  CoreSidebarGroupAssignResultSchema,
  type CoreSidebarGroupAssignParams,
  type CoreSidebarGroupAssignResult,
  CoreSidebarGroupCreateResultSchema,
  type CoreSidebarGroupCreateParams,
  type CoreSidebarGroupCreateResult,
  type CoreSidebarGroupItemMoveParams,
  type CoreSidebarGroupMoveParams,
  type CoreSidebarGroupUngroupParams,
  type CoreSidebarGroupUpdateParams,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { CoreKeyedReplay } from '../operations/keyed-replay';

/*
 * The `core.sidebar.group` writes the desktop dispatcher serves (CAN-4727
 * L7c): create, update, ungroup, item.move and, in its own leg, group.move.
 * Handlers own keyed replay and typed errors; the host binds the existing
 * sidebar group service, which stays the writer.
 */

/** A typed refusal the host raised. */
export type SidebarGroupRefusal =
  | 'readOnlyScope'
  | 'workspaceUnavailable'
  | 'unappliedChange'
  | 'unsupportedVersion'
  | 'callerRefused'
  | 'groupNotFound'
  | 'itemNotGroupable'
  | 'invalidAnchor'
  | 'groupNameRequired'
  | 'groupLimitReached';

/**
 * Thrown by the host for a typed refusal. Each is raised before the first
 * file is installed, so the handler releases the key, except
 * `unsupportedVersion` (see `RECORDED_REFUSALS`). Any other host failure is
 * recorded for its key.
 */
export class SidebarGroupRefusedError extends Error {
  public constructor(
    public readonly refusal: SidebarGroupRefusal,
    public readonly hostError: Error,
  ) {
    super(hostError.message);
  }
}

export interface SidebarGroupLifecycleHost {
  /** The created group as the service stored it; checked against the result schema. */
  create(params: CoreSidebarGroupCreateParams): Promise<unknown>;
  update(params: CoreSidebarGroupUpdateParams): Promise<void>;
  ungroup(params: CoreSidebarGroupUngroupParams): Promise<void>;
  moveItem(params: CoreSidebarGroupItemMoveParams): Promise<void>;
  moveGroup(params: CoreSidebarGroupMoveParams): Promise<void>;
}

const NEVER = { kind: 'never' } as const;
const SAME_KEY = { kind: 'same_idempotency_key' } as const;
const REFUSALS: Record<
  SidebarGroupRefusal,
  Omit<ConstructorParameters<typeof CanopyOperationError>[0], 'message'>
> = {
  readOnlyScope: {
    kind: 'failed_precondition',
    code: 'core.sidebar.readOnlyScope',
    retry: NEVER,
  },
  workspaceUnavailable: {
    kind: 'unavailable',
    code: 'core.sidebar.workspaceUnavailable',
    retry: SAME_KEY,
  },
  unappliedChange: {
    kind: 'unavailable',
    code: 'core.sidebar.unappliedChange',
    retry: SAME_KEY,
  },
  unsupportedVersion: {
    kind: 'failed_precondition',
    code: 'core.sidebar.unsupportedVersion',
    retry: NEVER,
  },
  callerRefused: {
    kind: 'permission_denied',
    code: 'core.sidebar.callerRefused',
    retry: NEVER,
  },
  groupNotFound: {
    kind: 'not_found',
    code: 'core.sidebar.groupNotFound',
    retry: NEVER,
  },
  itemNotGroupable: {
    kind: 'failed_precondition',
    code: 'core.sidebar.itemNotGroupable',
    retry: NEVER,
  },
  invalidAnchor: {
    kind: 'conflict',
    code: 'core.sidebar.invalidAnchor',
    retry: { kind: 'after_refresh', resource: 'core.sidebar' },
  },
  groupNameRequired: {
    kind: 'failed_precondition',
    code: 'core.sidebar.groupNameRequired',
    retry: NEVER,
  },
  groupLimitReached: {
    kind: 'failed_precondition',
    code: 'core.sidebar.groupLimitReached',
    retry: NEVER,
  },
};

/**
 * A Work Entry project's registry order is installed before its group file,
 * and the group file write re-reads the file first: a version installed in
 * between refuses after the registry write. Its retry is `never`, so the
 * refusal is recorded for its key wherever it was raised.
 */
const RECORDED_REFUSALS: ReadonlySet<SidebarGroupRefusal> = new Set([
  'unsupportedVersion',
]);

/**
 * Runs one write: a typed refusal the host raised before any install
 * releases the key; any other failure may follow an install (a code
 * project's group file lands before its worktree list), so it is recorded
 * for the key and reaches the caller untyped, as `internal`.
 */
function attempt<T>(
  run: () => Promise<T>,
): (markPersisted: () => void) => Promise<T> {
  return async (markPersisted) => {
    try {
      return await run();
    } catch (error) {
      if (error instanceof SidebarGroupRefusedError) {
        if (RECORDED_REFUSALS.has(error.refusal)) markPersisted();
        throw new CanopyOperationError(
          { ...REFUSALS[error.refusal], message: error.message },
          error.hostError,
        );
      }
      markPersisted();
      throw error;
    }
  };
}

// Assignment is daemon-only. Do not add a sixth desktop dispatcher handler.
export function createSidebarGroupAssignHandler(
  assign: (params: CoreSidebarGroupAssignParams) => Promise<unknown>,
): (
  params: CoreSidebarGroupAssignParams,
  context: CanopyHandlerContext,
) => Promise<CoreSidebarGroupAssignResult> {
  const replay = new CoreKeyedReplay<CoreSidebarGroupAssignResult>(
    'core.sidebar',
  );
  return (params, context) =>
    replay.run(
      context,
      params,
      attempt(async () =>
        CoreSidebarGroupAssignResultSchema.parse(await assign(params)),
      ),
    );
}

export function createSidebarGroupLifecycleHandlers(
  host: SidebarGroupLifecycleHost,
): {
  'core.sidebar.group.create': (
    params: CoreSidebarGroupCreateParams,
    context: CanopyHandlerContext,
  ) => Promise<CoreSidebarGroupCreateResult>;
  'core.sidebar.group.update': (
    params: CoreSidebarGroupUpdateParams,
    context: CanopyHandlerContext,
  ) => Promise<Record<string, never>>;
  'core.sidebar.group.ungroup': (
    params: CoreSidebarGroupUngroupParams,
    context: CanopyHandlerContext,
  ) => Promise<Record<string, never>>;
  'core.sidebar.group.item.move': (
    params: CoreSidebarGroupItemMoveParams,
    context: CanopyHandlerContext,
  ) => Promise<Record<string, never>>;
  'core.sidebar.group.move': (
    params: CoreSidebarGroupMoveParams,
    context: CanopyHandlerContext,
  ) => Promise<Record<string, never>>;
} {
  const createReplay = new CoreKeyedReplay<CoreSidebarGroupCreateResult>(
    'core.sidebar',
  );
  const updateReplay = new CoreKeyedReplay<Record<string, never>>(
    'core.sidebar',
  );
  const ungroupReplay = new CoreKeyedReplay<Record<string, never>>(
    'core.sidebar',
  );
  const moveReplay = new CoreKeyedReplay<Record<string, never>>('core.sidebar');
  const groupMoveReplay = new CoreKeyedReplay<Record<string, never>>(
    'core.sidebar',
  );
  return {
    'core.sidebar.group.create': (params, context) =>
      createReplay.run(
        context,
        params,
        attempt(async () =>
          CoreSidebarGroupCreateResultSchema.parse({
            group: await host.create(params),
          }),
        ),
      ),
    'core.sidebar.group.update': (params, context) =>
      updateReplay.run(
        context,
        params,
        attempt(async () => {
          await host.update(params);
          return {};
        }),
      ),
    'core.sidebar.group.ungroup': (params, context) =>
      ungroupReplay.run(
        context,
        params,
        attempt(async () => {
          await host.ungroup(params);
          return {};
        }),
      ),
    'core.sidebar.group.item.move': (params, context) =>
      moveReplay.run(
        context,
        params,
        attempt(async () => {
          await host.moveItem(params);
          return {};
        }),
      ),
    'core.sidebar.group.move': (params, context) =>
      groupMoveReplay.run(
        context,
        params,
        attempt(async () => {
          await host.moveGroup(params);
          return {};
        }),
      ),
  };
}
