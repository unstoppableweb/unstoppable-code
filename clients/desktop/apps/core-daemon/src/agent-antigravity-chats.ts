import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import {
  hostAttachmentFiles,
  messageHostAttachments,
} from './chat-host-attachments';
import type { DaemonChatFileRoots } from './chat-host-file-roots';
import { chatProvider, owedHistorySettled } from './chat-host-owed-history';
import type { ChatTurnLaunchAttemptGiven } from './chat-host-ports';
import type { ChatTab } from './chat-turn-dispatch-match';
import { readDaemonTurnProject } from './chat-turn-instructions';
import { readCodexChatMessages } from './codex-chat-messages';

export interface DaemonAntigravityPlace {
  readonly cowork: boolean;
  readonly repoPaths: readonly string[];
  readonly attachmentsRoot: string | null;
}

export interface DaemonAntigravityChats {
  place(scope: WorkerAgentTurnScope): Promise<DaemonAntigravityPlace>;
  tab(scope: WorkerAgentTurnScope): Promise<ChatTab | undefined>;
  messages(scope: WorkerAgentTurnScope): Promise<ChatTab['messages']>;
  holdsMessage(
    scope: WorkerAgentTurnScope,
    messageId: string,
  ): Promise<boolean>;
  attachments(
    scope: WorkerAgentTurnScope,
    messageId: string,
  ): Promise<{ baseDir: string; paths: readonly string[] } | undefined>;
  promptTaken(
    scope: WorkerAgentTurnScope,
    turnRunId: string,
    sessionId: string,
    given: ChatTurnLaunchAttemptGiven,
  ): Promise<void>;
  historyDelivered(
    scope: WorkerAgentTurnScope,
    turnRunId: string,
  ): Promise<void>;
}

export function createDaemonAntigravityChats(options: {
  readonly dataRoot: string;
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly roots: DaemonChatFileRoots;
}): DaemonAntigravityChats {
  const { roots } = options;
  const repository = (): ChatStateV2Repository => {
    const current = options.getRepository();
    if (!current) throw new Error('The chat repository is not available.');
    return current;
  };
  const keyOf = ({
    workspaceId,
    worktreeId,
  }: WorkerAgentTurnScope): { projectId: string; worktreeId: string } => ({
    projectId: workspaceId,
    worktreeId,
  });
  const messageOf = async (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ): Promise<ChatTab['messages'][number] | undefined> => {
    const { tabsFile } = await repository().getState(keyOf(scope), {
      chatIds: [scope.chatId],
      messageAnchor: { messageId },
    });
    return tabsFile.tabs
      .find(({ id }) => id === scope.chatId)
      ?.messages.find(({ id }) => id === messageId);
  };
  return {
    place: async (scope) => {
      const [project, listed, attachmentsRoot] = await Promise.all([
        readDaemonTurnProject(options.dataRoot, scope.workspaceId).catch(
          () => undefined,
        ),
        roots.listFileRoots?.(keyOf(scope)).catch(() => []) ?? [],
        roots.resolveAttachmentsRoot?.(keyOf(scope)).catch(() => null) ?? null,
      ]);
      return {
        cowork: project?.type === 'cowork',
        repoPaths:
          project?.type === 'multi-repo'
            ? listed
                .filter(({ kind }) => kind === 'git-repo')
                .map(({ absolutePath }) => absolutePath)
            : [],
        attachmentsRoot,
      };
    },
    tab: async (scope) => {
      const { tabsFile } = await repository().getState(keyOf(scope), {
        chatIds: [],
      });
      return tabsFile.tabs.find(({ id }) => id === scope.chatId);
    },
    messages: async (scope) =>
      (await readCodexChatMessages(repository(), scope)).messages,
    holdsMessage: async (scope, messageId) =>
      (await messageOf(scope, messageId)) !== undefined,
    attachments: async (scope, messageId) => {
      const message = await messageOf(scope, messageId);
      const files = message && messageHostAttachments(message);
      return files && hostAttachmentFiles(roots, keyOf(scope), files);
    },
    promptTaken: async (scope, turnRunId, sessionId, given) => {
      await repository().transactWith(
        keyOf(scope),
        (_state, _revision, { turnLaunchAttempts }) => {
          turnLaunchAttempts?.recordSession(
            turnRunId,
            { provider: 'antigravity', id: sessionId },
            given,
          );
          return [];
        },
        { source: 'provider', chatIds: [scope.chatId] },
      );
    },
    historyDelivered: async (scope, turnRunId) => {
      await repository().transactWith(
        keyOf(scope),
        ({ tabsFile }, _revision, { turnLaunchAttempts }) => {
          const tab = tabsFile.tabs.find(({ id }) => id === scope.chatId);
          return tab &&
            tab.kind !== 'file' &&
            tab.providerSwitchSeedPending === true &&
            chatProvider(tab) === 'antigravity' &&
            (tab.executionHarness ?? 'antigravity') === 'antigravity' &&
            turnLaunchAttempts?.runHolding(scope.chatId, turnRunId)
            ? owedHistorySettled(tab)
            : [];
        },
        {
          source: 'provider',
          mutationId: `owed-history-cleared:${turnRunId}`,
          chatIds: [scope.chatId],
        },
      );
    },
  };
}
