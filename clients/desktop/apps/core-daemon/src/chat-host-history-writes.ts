import { realpath } from 'node:fs/promises';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  openHistoryWriter,
  withHistoryWorkspaceQueue,
} from '@canopy/core-runtime/node/chat/history-writes';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_HISTORY_OWN_WRITE_DEFINITIONS,
  type ChatHistoryMigration,
  type ChatHistorySelection,
  type ChatHistoryWorkspace,
} from '@canopy/protocol/canopy-core';
import { COWORK_HOME_WORKTREE_ID } from '@canopy/protocol/chat-targets';
import type { AdmitHistoryWrite } from './chat-host-history-transcript';
import { assertNoSymlinkChain } from './chat-host-reads';

type Writer = ReturnType<typeof openHistoryWriter>;

const isUnavailable = (error: unknown): error is CanopyOperationError =>
  error instanceof CanopyOperationError && error.payload.kind === 'unavailable';

function writeFailure(error: unknown): CanopyOperationError {
  if (isUnavailable(error)) {
    const { kind, message, details, retry } = error.payload;
    return new CanopyOperationError(
      {
        kind,
        message,
        ...(details !== undefined && { details }),
        retry:
          retry.kind === 'same_request'
            ? { ...retry, kind: 'same_idempotency_key' }
            : retry,
      },
      error,
    );
  }
  if (
    error instanceof CanopyOperationError &&
    error.payload.code?.startsWith('core.chat.scope.')
  ) {
    const { kind, message, retry } = error.payload;
    return new CanopyOperationError({ kind, message, retry }, error);
  }
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.chat.history.writeFailed',
      message: 'Archived chat history could not be updated.',
      retry: { kind: 'never' },
    },
    error,
  );
}

export function createDaemonChatHistoryWritesModule(options: {
  readonly dataRoot: string;
  readonly admitScopeWrite: AdmitHistoryWrite;
  readonly ownershipRows?: readonly StorageOwnershipRow[] | undefined;
}): RuntimeModule {
  const {
    dataRoot,
    admitScopeWrite,
    ownershipRows = STORAGE_OWNERSHIP,
  } = options;

  function operation<P extends ChatHistoryWorkspace, R>(
    apply: (writer: Writer, params: P) => Promise<R>,
  ): (params: P, context: CanopyHandlerContext) => Promise<R> {
    const outcomes = new KeyedOutcomes<R>({
      forget: isUnavailable,
      reusedError: (): CanopyOperationError =>
        new CanopyOperationError({
          kind: 'invalid_argument',
          code: 'core.chat.history.idempotencyKeyReused',
          message:
            'A history request key was reused with different parameters.',
          retry: { kind: 'never' },
        }),
    });
    return async (params, context) => {
      if (!isDesktopPeerCaller(context.caller))
        throw new CanopyOperationError({
          kind: 'permission_denied',
          message: 'Only the launching desktop can change archived history.',
          retry: { kind: 'never' },
        });
      return outcomes.run(context, params, async () => {
        const { workspaceId } = params;
        try {
          return await admitScopeWrite(
            { projectId: workspaceId, worktreeId: COWORK_HOME_WORKTREE_ID },
            () =>
              withHistoryWorkspaceQueue(dataRoot, workspaceId, async () => {
                const root = await realpath(dataRoot);
                const writer = openHistoryWriter(
                  dataRoot,
                  workspaceId,
                  ownershipRows,
                  (parts, kind) =>
                    assertNoSymlinkChain(dataRoot, parts, kind, root),
                  flushDirectory,
                );
                return apply(writer, params);
              }),
          );
        } catch (error) {
          throw writeFailure(error);
        }
      });
    };
  }

  return defineRuntimeModule({
    name: 'core.daemon.chat-history-writes',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_CHAT_HISTORY_OWN_WRITE_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.history.scaffold': operation((writer) => writer.scaffold()),
        'core.chat.history.prune': operation((writer) => writer.prune()),
        'core.chat.history.migrate': operation(
          (writer, params: ChatHistoryMigration) => writer.migrate(params),
        ),
        'core.chat.history.selections.prune': operation(
          (writer, params: ChatHistorySelection) =>
            writer.pruneSelections(params),
        ),
      },
      streams: {},
    },
  });
}
