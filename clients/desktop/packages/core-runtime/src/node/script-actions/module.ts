import {
  CORE_SCRIPT_ACTIONS_GRANTS,
  CORE_SCRIPT_ACTIONS_INSTRUCTION_DEFINITIONS,
  CORE_SCRIPT_ACTIONS_QUERY_DEFINITIONS,
  CORE_SCRIPT_ACTIONS_STREAM_DEFINITIONS,
  type CoreScriptActionsErrorCode,
} from '@canopy/protocol/canopy-core';
import {
  isScriptActionsReviewRequest,
  type ScriptActionsErrorCode,
} from '@canopy/protocol/script-actions';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import type { CanopyHandlerContext } from '../../runtime/types';
import { StorageWriteRefusedError } from '../../storage';
import {
  onScriptActionsRepositoryAdd,
  onScriptActionsTargetClosed,
} from '../workspace/script-actions-lifecycle';
import type { DaemonScriptActionsHost } from './daemon-host';
import {
  ScriptActionsError,
  type ScriptActionsCallOptions,
  type ScriptTerminalShell,
} from './service';

/** Grants issued exclusively to the launching desktop's proven peer. */
export const CORE_SCRIPT_ACTIONS_CALLER_GRANTS = [
  CORE_SCRIPT_ACTIONS_GRANTS.read,
  CORE_SCRIPT_ACTIONS_GRANTS.write,
] as const;

/** All `core.scriptActions.*` operations bound to the caller's client lease. */
export const CORE_SCRIPT_ACTIONS_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_SCRIPT_ACTIONS_QUERY_DEFINITIONS),
  ...Object.keys(CORE_SCRIPT_ACTIONS_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_SCRIPT_ACTIONS_STREAM_DEFINITIONS),
];

const ERROR_CODE_MAP: Readonly<
  Record<
    ScriptActionsErrorCode,
    {
      readonly kind:
        | 'invalid_argument'
        | 'failed_precondition'
        | 'not_found'
        | 'conflict'
        | 'unavailable';
      readonly code: CoreScriptActionsErrorCode;
      readonly retry: 'never' | 'same_request';
    }
  >
> = {
  invalid_payload: {
    kind: 'invalid_argument',
    code: 'core.scriptActions.invalidPayload',
    retry: 'never',
  },
  invalid_target: {
    kind: 'failed_precondition',
    code: 'core.scriptActions.invalidTarget',
    retry: 'never',
  },
  not_found: {
    kind: 'not_found',
    code: 'core.scriptActions.notFound',
    retry: 'never',
  },
  stale_revision: {
    kind: 'conflict',
    code: 'core.scriptActions.staleRevision',
    retry: 'never',
  },
  approval_required: {
    kind: 'failed_precondition',
    code: 'core.scriptActions.approvalRequired',
    retry: 'never',
  },
  shortcut_conflict: {
    kind: 'conflict',
    code: 'core.scriptActions.shortcutConflict',
    retry: 'never',
  },
  storage_error: {
    kind: 'unavailable',
    code: 'core.scriptActions.storageError',
    retry: 'same_request',
  },
  mixed_stores: {
    kind: 'invalid_argument',
    code: 'core.scriptActions.mixedStores',
    retry: 'never',
  },
  unsupported: {
    kind: 'failed_precondition',
    code: 'core.scriptActions.unsupported',
    retry: 'never',
  },
};

function toOperationError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof StorageWriteRefusedError) {
    return new CanopyOperationError(
      {
        kind: 'capability_unavailable',
        message:
          'This host is not an admitted writer for script action storage.',
        retry: { kind: 'never' },
      },
      error,
    );
  }
  if (error instanceof ScriptActionsError) {
    const mapped = ERROR_CODE_MAP[error.code];
    return new CanopyOperationError(
      {
        kind: mapped.kind,
        code: mapped.code,
        message: error.message,
        retry: { kind: mapped.retry },
      },
      error,
    );
  }
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.scriptActions.invalidTarget',
      message: 'Script action target is unavailable.',
      retry: { kind: 'never' },
    },
    error,
  );
}

function assertDesktopPeer(
  context: CanopyHandlerContext,
  grant: (typeof CORE_SCRIPT_ACTIONS_GRANTS)[keyof typeof CORE_SCRIPT_ACTIONS_GRANTS],
): void {
  if (
    !isDesktopPeerCaller(context.caller) ||
    !context.caller.grants.includes(grant)
  ) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Script actions are restricted to the launching desktop peer.',
      retry: { kind: 'never' },
    });
  }
}

function callOptionsOf(
  context: CanopyHandlerContext,
  shell?: ScriptTerminalShell,
): ScriptActionsCallOptions {
  return {
    signal: context.signal,
    ...(context.metadata.deadlineAt !== undefined
      ? { deadlineAt: context.metadata.deadlineAt }
      : {}),
    ...(shell !== undefined ? { shell } : {}),
  };
}

async function runHandler<T>(
  context: CanopyHandlerContext,
  grant: (typeof CORE_SCRIPT_ACTIONS_GRANTS)[keyof typeof CORE_SCRIPT_ACTIONS_GRANTS],
  fn: () => Promise<T>,
): Promise<T> {
  assertDesktopPeer(context, grant);
  try {
    return await fn();
  } catch (error) {
    throw toOperationError(error);
  }
}

/**
 * `core.scriptActions.*` runtime module for `core-daemon` (CAN-9910).
 * Makes `core-daemon` the sole writer and scanner of `<data>/workspaces/{id}/script-actions.json`
 * and `<data>/script-aliases.json`.
 */
export function createCoreScriptActionsModule(
  host: DaemonScriptActionsHost,
): RuntimeModule {
  let removeAdd: (() => void) | undefined;
  let removeClose: (() => void) | undefined;

  return defineRuntimeModule({
    name: 'core.scriptActions',
    plane: 'core',
    services: [
      {
        name: 'core.scriptActions.lifecycle',
        plane: 'core',
        start: (): Promise<void> => {
          removeAdd = onScriptActionsRepositoryAdd((event) => {
            void host.service
              .scanWorkspaceAfterAdd(
                event.projectId,
                event.repoIds,
                event.operationId,
              )
              .catch(() => undefined);
          });
          removeClose = onScriptActionsTargetClosed((context) => {
            host.service.closeTarget(context);
          });
          return Promise.resolve();
        },
        stop: {
          5: async (): Promise<void> => {
            removeAdd?.();
            removeAdd = undefined;
            removeClose?.();
            removeClose = undefined;
            await host.service.dispose();
          },
        },
      },
    ],
    definitions: {
      queries: CORE_SCRIPT_ACTIONS_QUERY_DEFINITIONS,
      instructions: CORE_SCRIPT_ACTIONS_INSTRUCTION_DEFINITIONS,
      streams: CORE_SCRIPT_ACTIONS_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.scriptActions.list': (params, context) =>
          runHandler(context, CORE_SCRIPT_ACTIONS_GRANTS.read, () =>
            host.service.list(
              {
                projectId: params.projectId,
                worktreeId: params.worktreeId,
                ...(params.includeDismissed !== undefined
                  ? { includeDismissed: params.includeDismissed }
                  : {}),
              },
              callOptionsOf(context, params.shell),
            ),
          ),
        'core.scriptActions.receipt': (params, context) =>
          runHandler(context, CORE_SCRIPT_ACTIONS_GRANTS.read, async () => ({
            receipt: await host.service.receipt(params),
          })),
      },
      instructions: {
        'core.scriptActions.rescan': (params, context) =>
          runHandler(context, CORE_SCRIPT_ACTIONS_GRANTS.write, () =>
            host.service.rescan(
              { projectId: params.projectId, worktreeId: params.worktreeId },
              callOptionsOf(context, params.shell),
            ),
          ),
        'core.scriptActions.review': (params, context) =>
          runHandler(context, CORE_SCRIPT_ACTIONS_GRANTS.write, () => {
            const request = {
              projectId: params.projectId,
              worktreeId: params.worktreeId,
              entries: params.entries,
              decision: params.decision,
            };
            if (!isScriptActionsReviewRequest(request)) {
              throw new ScriptActionsError(
                'invalid_payload',
                'Invalid script review request.',
              );
            }
            return host.service.review(
              request,
              callOptionsOf(context, params.shell),
            );
          }),
        'core.scriptActions.setShortcut': (params, context) =>
          runHandler(context, CORE_SCRIPT_ACTIONS_GRANTS.write, () =>
            host.service.setShortcut(
              {
                projectId: params.projectId,
                worktreeId: params.worktreeId,
                id: params.id,
                accelerator: params.accelerator,
              },
              callOptionsOf(context, params.shell),
            ),
          ),
        'core.scriptActions.setPinned': (params, context) =>
          runHandler(context, CORE_SCRIPT_ACTIONS_GRANTS.write, () =>
            host.service.setPinned(
              {
                projectId: params.projectId,
                worktreeId: params.worktreeId,
                id: params.id,
                pinned: params.pinned,
              },
              callOptionsOf(context, params.shell),
            ),
          ),
        'core.scriptActions.enableShellAliasScan': (params, context) =>
          runHandler(context, CORE_SCRIPT_ACTIONS_GRANTS.write, () =>
            host.service.enableShellAliasScan(
              { projectId: params.projectId, worktreeId: params.worktreeId },
              callOptionsOf(context, params.shell),
            ),
          ),
        'core.scriptActions.repositoryAdded': (params, context) =>
          runHandler(context, CORE_SCRIPT_ACTIONS_GRANTS.write, () => {
            host.service.assertWriterAdmitted();
            void host.service
              .scanWorkspaceAfterAdd(
                params.projectId,
                params.repoIds,
                params.operationId,
                params.shell,
              )
              .catch(() => undefined);
            return Promise.resolve({ accepted: true as const });
          }),
        'core.scriptActions.targetClosed': (params, context) =>
          runHandler(context, CORE_SCRIPT_ACTIONS_GRANTS.write, async () => {
            await host.service.closeTargetAndDrain(params);
            return { closed: true as const };
          }),
      },
      streams: {
        'core.scriptActions.events': (_params, context, sink) => {
          assertDesktopPeer(context, CORE_SCRIPT_ACTIONS_GRANTS.read);
          const unsubscribe = host.events.subscribe((event) => {
            if (sink.emit(event) === null) unsubscribe();
          });
          return Promise.resolve(unsubscribe);
        },
      },
    },
  });
}
