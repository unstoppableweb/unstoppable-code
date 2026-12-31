import { mkdir, writeFile } from 'node:fs/promises';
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

/**
 * CAN-9199 B3-E: `core.chat.resetToPoint` on the daemon chat host, Electron
 * main's `chat:reset-to-point` (`lib/chat-reset-to-point.ts`).
 *
 * After the session module's write admission (owner rows, desktop caller,
 * writable and confined scope), the reset reads the chat and its snapshot,
 * then needs two ports before it changes anything:
 *
 * - the live-turn guard, over `DaemonChatLiveSessions.listActiveSessions`
 *   (CAN-9909 8-C C/D): a chat with a running turn refuses
 *   `core.chat.turnActive`; with no live sessions composed the reset refuses
 *   `execution_uncomposed`, so it never resets under a turn it cannot see;
 * - `ChatResetCheckouts`, the worktree's checkouts and Git steps. Without it
 *   the reset refuses `execution_uncomposed`.
 *
 * Then it cancels the chat's transient retry (the B2-B retry seam), restores
 * every snapshot, and commits the `revert_info` row. The revert summary is a
 * daemon-owned `chat_storage_v2` artifact (Ruling 16:28 R3) under the
 * scope's chat storage; the daemon never writes `worktree_attachments`.
 * No refusal carries a host path.
 */

export type DaemonChatResetCheckouts = ChatResetCheckouts;

/** The checkouts, or (CAN-9909 D5c-R) checkouts bound to each reset's context. */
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

/** `<workspace>/chat-storage-v2/<scope>/revert-artifacts`, beside the chat. */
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
      // Bot homes are not project checkouts and no Bot turn is snapshotted
      // (CAN-9132); Cowork is refused by the checkout listing below.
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
        const directory = revertArtifactsDirectory(scope);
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
        // Best effort: the next message just carries no summary file.
        options.onError?.(error, 'chat-reset:artifact');
      }
      const message = revertInfoMessage(
        plan,
        changes,
        timestamp,
        attachmentPath,
      );
      // Git restoration can outlive the read above: commit against the latest
      // state so concurrent rows survive.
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
      return { tab: tab as unknown as Record<string, CanopyJsonValue> };
    } catch (error) {
      typedRefusal(error);
    }
  };
}
