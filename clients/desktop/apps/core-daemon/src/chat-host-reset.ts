import { basename, dirname, join } from 'node:path';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  buildRevertSummaryMarkdown,
  ChatResetToPointRefusal,
  chatResetMutations,
  matchChatResetTargets,
  planChatReset,
  restoreChatResetTargets,
  revertInfoMessage,
  type ChatResetCheckouts,
} from '@canopy/core-runtime/node/chat/reset-to-point';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  assertPathConfined,
  mkdir,
  writeFile,
} from '@canopy/core-runtime/node/chat/storage/confined-fs';
import type {
  CanopyJsonValue,
  CoreChatResetToPointParams,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { resolveDaemonChatTabsFilePath } from './chat-host-ports';
import type {
  DaemonChatLiveSessions,
  DaemonChatSessionTarget,
} from './chat-host-sessions';

export type DaemonChatResetCheckouts = ChatResetCheckouts;

export type DaemonChatResetCheckoutsSeam =
  | DaemonChatResetCheckouts
  | ((context: CanopyHandlerContext) => DaemonChatResetCheckouts);

export interface DaemonChatResetOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly liveSessions: DaemonChatLiveSessions;
  readonly checkouts?: DaemonChatResetCheckoutsSeam;
  readonly cancelRetry: (
    target: DaemonChatSessionTarget,
    reason: string,
  ) => Promise<boolean>;
  readonly uncomposed: (message: string) => CanopyOperationError;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
}

const REFUSALS: Record<
  ChatResetToPointRefusal['reason'],
  {
    readonly kind: 'not_found' | 'failed_precondition';
    readonly code: `core.${string}.${string}`;
  }
> = {
  unsupported_scope: {
    kind: 'failed_precondition',
    code: 'core.chat.resetToPoint.unsupportedScope',
  },
  chat_not_found: {
    kind: 'not_found',
    code: 'core.chat.resetToPoint.notFound',
  },
  message_not_found: {
    kind: 'not_found',
    code: 'core.chat.resetToPoint.notFound',
  },
  no_snapshot: {
    kind: 'failed_precondition',
    code: 'core.chat.resetToPoint.noSnapshot',
  },
  no_repos: {
    kind: 'failed_precondition',
    code: 'core.chat.resetToPoint.noSnapshot',
  },
  restore_failed: {
    kind: 'failed_precondition',
    code: 'core.chat.resetToPoint.restoreFailed',
  },
};

function typedRefusal(error: unknown): never {
  if (!(error instanceof ChatResetToPointRefusal)) throw error;
  const { kind, code } = REFUSALS[error.reason];
  throw new CanopyOperationError({
    kind,
    code,
    message: error.message,
    ...(error.restored && {
      details: { restored: error.restored.done, total: error.restored.total },
    }),
    retry: { kind: 'never' },
  });
}

function revertArtifactsDirectory(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): string {
  const tabsPath = resolveDaemonChatTabsFilePath(
    scope.projectId,
    scope.worktreeId,
  );
  const parent = dirname(tabsPath);
  const workspaceRoot = basename(parent) === 'chats' ? dirname(parent) : parent;
  return join(
    workspaceRoot,
    'chat-storage-v2',
    basename(tabsPath, '.json'),
    'revert-artifacts',
  );
}

export function createDaemonChatResetHandler(
  options: DaemonChatResetOptions,
): (
  params: CoreChatResetToPointParams,
  target: DaemonChatSessionTarget,
  context: CanopyHandlerContext,
) => Promise<{ tab: Record<string, CanopyJsonValue> }> {
  const now = options.now ?? Date.now;
  return async (params, target, context) => {
    const scope = {
      projectId: target.projectId,
      worktreeId: target.worktreeId,
    };
    try {
      if (isBotProjectId(scope.projectId))
        throw new ChatResetToPointRefusal(
          'unsupported_scope',
          'Revert is only supported for worktree chats.',
        );
      const repository = options.getRepository();
      if (!repository)
        throw options.uncomposed('The chat host is not composed.');
      const state = await repository.getState(scope, {
        chatIds: [target.chatId],
        fullTranscript: true,
      });
      const plan = planChatReset(
        state.tabsFile.tabs.find(({ id }) => id === target.chatId),
        params.userMessageId,
      );
      const listActive = options.liveSessions.listActiveSessions;
      if (!listActive)
        throw options.uncomposed(
          'Live chat turns are not composed on this daemon.',
        );
      const active = await listActive(scope);
      if (
        active.sessions.some(
          (session) =>
            (session as { chatId?: unknown }).chatId === target.chatId &&
            (session as { turnActive?: unknown }).turnActive === true,
        )
      )
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.chat.turnActive',
          message: 'Stop the running turn before reverting.',
          retry: { kind: 'never' },
        });
      const checkouts =
        typeof options.checkouts === 'function'
          ? options.checkouts(context)
          : options.checkouts;
      if (!checkouts)
        throw options.uncomposed(
          'Worktree checkouts are not composed for chat resets on this daemon.',
        );
      const targets = matchChatResetTargets(
        await checkouts.list(scope),
        plan.treeRefs,
      );
      if (context.signal.aborted)
        throw new CanopyOperationError({
          kind: 'cancelled',
          message: 'The revert was cancelled before it started.',
          retry: { kind: 'never' },
        });
      const directory = revertArtifactsDirectory(scope);
      await assertPathConfined(directory);
      await options.cancelRetry(target, 'reset-to-point');
      const changes = await restoreChatResetTargets(
        scope,
        targets,
        checkouts,
        (error) => options.onError?.(error, 'chat-reset:restore'),
      );
      const timestamp = now();
      let attachmentPath: string | undefined;
      try {
        const path = join(
          directory,
          `revert-${new Date(timestamp).toISOString().replace(/[:.]/g, '-')}.md`,
        );
        await mkdir(directory, { recursive: true });
        await writeFile(
          path,
          buildRevertSummaryMarkdown(plan.userMessage, changes),
          'utf8',
        );
        attachmentPath = path;
      } catch (error) {
        options.onError?.(error, 'chat-reset:artifact');
      }
      const message = revertInfoMessage(
        plan,
        changes,
        timestamp,
        attachmentPath,
      );
      await repository.transactWith(
        scope,
        (current) =>
          chatResetMutations(
            current,
            target.chatId,
            plan,
            message,
            attachmentPath,
          ),
        {
          source: 'renderer-command',
          mutationId: message.id,
          chatIds: [target.chatId],
        },
      );
      const after = await repository.getState(scope, {
        chatIds: [target.chatId],
        fullTranscript: true,
      });
      const tab = after.tabsFile.tabs.find(({ id }) => id === target.chatId);
      if (!tab)
        throw new ChatResetToPointRefusal(
          'chat_not_found',
          'Chat no longer exists.',
        );
      return {
        tab: JSON.parse(JSON.stringify(tab)) as Record<string, CanopyJsonValue>,
      };
    } catch (error) {
      typedRefusal(error);
    }
  };
}
