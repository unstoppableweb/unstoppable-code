import {
  CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
  CORE_WORKTREE_RECOVERY_INSTRUCTIONS,
  CORE_WORKTREE_RECOVERY_QUERIES,
  type CanopyCallerDescriptor,
  type WorktreeRecoveryFinishParams,
  type WorktreeRecoveryFinishResult,
  type WorktreeRecoveryListParams,
  type WorktreeRecoveryListResult,
  type WorktreeRecoveryResolveParams,
  type WorktreeRecoveryResolveResult,
  type WorktreeRecoverySetAsideParams,
  type WorktreeRecoverySetAsideResult,
} from '@canopy/protocol/canopy-core';
import {
  isReservedProjectId,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  CanopyOperationError,
  canopyPermissionDeniedError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '../../runtime/errors';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import type { CanopyHandlerContext } from '../../runtime/types';
import { validateId } from '../identifiers';

/*
 * CAN-9912: core-daemon worktree recovery operations
 * (`core.worktree.recovery.list`, `.resolve`, `.finish`, `.setAside`).
 *
 * The production host exposes the query independently. It withholds all
 * instructions until the journal, receipts and quarantine share a writer.
 */

export const CORE_WORKTREE_RECOVERY_QUERY_OPERATIONS = [
  'core.worktree.recovery.list',
] as const;

export const CORE_WORKTREE_RECOVERY_INSTRUCTION_OPERATIONS = [
  'core.worktree.recovery.resolve',
  'core.worktree.recovery.finish',
  'core.worktree.recovery.setAside',
] as const;

export const CORE_WORKTREE_RECOVERY_OPERATIONS: readonly string[] = [
  ...CORE_WORKTREE_RECOVERY_QUERY_OPERATIONS,
  ...CORE_WORKTREE_RECOVERY_INSTRUCTION_OPERATIONS,
];

export const CORE_WORKTREE_RECOVERY_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = ['core.worktree.read', 'core.worktree.write'];

export interface CoreWorktreeRecoveryHost {
  list(
    params: WorktreeRecoveryListParams,
    context: CanopyHandlerContext,
  ): Promise<WorktreeRecoveryListResult>;
  resolve(
    params: WorktreeRecoveryResolveParams,
    context: CanopyHandlerContext,
  ): Promise<WorktreeRecoveryResolveResult>;
  finish(
    params: WorktreeRecoveryFinishParams,
    context: CanopyHandlerContext,
  ): Promise<WorktreeRecoveryFinishResult>;
  setAside(
    params: WorktreeRecoverySetAsideParams,
    context: CanopyHandlerContext,
  ): Promise<WorktreeRecoverySetAsideResult>;
}

export interface CoreWorktreeRecoveryModuleOptions {
  readonly host: CoreWorktreeRecoveryHost;
}

function assertDesktopPeerCaller(
  context: CanopyHandlerContext,
  requiredGrant: 'core.worktree.read' | 'core.worktree.write',
  message: string,
): void {
  if (!context.lease) {
    throw new CanopyOperationError({
      kind: 'not_found',
      message: DAEMON_LEASE_REQUIRED_MESSAGE,
      retry: { kind: 'never' },
    });
  }
  if (
    !isDesktopPeerCaller(context.caller) ||
    context.caller.principalId !== CANOPY_DAEMON_LEASED_PRINCIPAL_ID ||
    context.caller.interfaceKind !== 'desktop' ||
    !context.caller.grants.includes(requiredGrant)
  ) {
    throw canopyPermissionDeniedError(message);
  }
}

function assertRecoveryWorkspaceId(workspaceId: string): void {
  try {
    validateId(workspaceId, 'workspaceId');
  } catch {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'Worktree recovery requires a valid workspace id.',
      retry: { kind: 'never' },
    });
  }
  if (
    workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID ||
    isReservedProjectId(workspaceId)
  ) {
    throw canopyPermissionDeniedError(
      'Worktree recovery is not permitted for this workspace scope.',
    );
  }
}

/**
 * Serializes recovery mutations per workspace so concurrent `resolve`,
 * `setAside`, and `finish` calls against the same workspace never interleave.
 */
function createWorkspaceRecoveryQueue(): <T>(
  workspaceId: string,
  work: () => Promise<T>,
) => Promise<T> {
  const tails = new Map<string, Promise<unknown>>();
  return <T>(workspaceId: string, work: () => Promise<T>): Promise<T> => {
    const previous = tails.get(workspaceId) ?? Promise.resolve();
    const next = previous.then(work, work);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    tails.set(workspaceId, settled);
    void settled.then(() => {
      if (tails.get(workspaceId) === settled) tails.delete(workspaceId);
    });
    return next;
  };
}

/**
 * Composes `core.worktree.recovery.{list,resolve,finish,setAside}` as a
 * core-plane `RuntimeModule`.
 */
export function createCoreWorktreeRecoveryModule(
  options: CoreWorktreeRecoveryModuleOptions,
): RuntimeModule {
  const { host } = options;
  const serializeWorkspace = createWorkspaceRecoveryQueue();

  return defineRuntimeModule({
    name: 'core.worktree.recovery',
    plane: 'core',
    definitions: {
      queries: CORE_WORKTREE_RECOVERY_QUERIES,
      instructions: CORE_WORKTREE_RECOVERY_INSTRUCTIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.worktree.recovery.list': async (params, context) => {
          assertDesktopPeerCaller(
            context,
            'core.worktree.read',
            'Recovery evidence belongs to this desktop.',
          );
          assertRecoveryWorkspaceId(params.workspaceId);
          return host.list(params, context);
        },
      },
      instructions: {
        'core.worktree.recovery.resolve': async (params, context) => {
          assertDesktopPeerCaller(
            context,
            'core.worktree.write',
            'Archive resolution requires a user review.',
          );
          assertRecoveryWorkspaceId(params.workspaceId);
          return serializeWorkspace(params.workspaceId, () =>
            host.resolve(params, context),
          );
        },
        'core.worktree.recovery.finish': async (params, context) => {
          assertDesktopPeerCaller(
            context,
            'core.worktree.write',
            'Archive Finish requires a user review.',
          );
          assertRecoveryWorkspaceId(params.workspaceId);
          return serializeWorkspace(params.workspaceId, () =>
            host.finish(params, context),
          );
        },
        'core.worktree.recovery.setAside': async (params, context) => {
          assertDesktopPeerCaller(
            context,
            'core.worktree.write',
            'Setting an archive record aside requires a user review.',
          );
          assertRecoveryWorkspaceId(params.workspaceId);
          return serializeWorkspace(params.workspaceId, () =>
            host.setAside(params, context),
          );
        },
      },
      streams: {},
    },
  });
}
