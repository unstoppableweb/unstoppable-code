import { unsentPromptErrorId } from '@canopy/core-runtime/node/chat/state/services/chat-unaccepted-turn-ends';
import { readCodexReconstructionSeedItems } from '@canopy/core-runtime/node/agent/providers/codex/reconstruction-seed-items';
import {
  deliveredInstructions,
  isContinuationHandoff,
  waitingContinuationHandoff,
} from '@canopy/core-runtime/node/chat/state/lib/continuation-handoff';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { launchInProcessDaemonAgentHost } from './agent-host-in-process';
import {
  ChatTurnLaunchAttemptsView,
  isUnclaimedAnswerAttempt,
} from './chat-host-ports';
import { guessedOllamaSession } from './chat-ollama-agent';
import { storedAgent } from './chat-turn-provider';
import { readCodexChatMessages } from './codex-chat-messages';

export type CodexThreadHistory = NonNullable<
  Parameters<typeof launchInProcessDaemonAgentHost>[0]['codexHistory']
>;

type ChatTab = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];
type SavedMessages = Awaited<ReturnType<CodexThreadHistory['savedMessages']>>;

function withWaitingSummary(
  tab: ChatTab | undefined,
  saved: SavedMessages,
): SavedMessages {
  const forkedFrom = tab?.forkedFrom;
  const summary = tab ? waitingContinuationHandoff(tab) : null;
  if (forkedFrom?.continuedFromProvider === undefined || summary === null)
    return saved;
  const at = saved.messages.findIndex(
    ({ id }) => id === forkedFrom.atMessageId,
  );
  const last = saved.messages[at];
  if (!last) return saved;
  return {
    messages: [
      {
        id: last.id,
        role: 'user',
        timestamp: last.timestamp,
        blocks: [{ type: 'text', text: summary }],
      },
      ...saved.messages.slice(at + 1),
    ],
    neverSent: new Set([...saved.neverSent].filter((id) => id !== last.id)),
  };
}

export function createDaemonCodexThreadHistory(options: {
  readonly dataRoot: string;
  readonly getRepository: () => ChatStateV2Repository | undefined;
}): CodexThreadHistory {
  const repository = (): ChatStateV2Repository => {
    const current = options.getRepository();
    if (!current) throw new Error('The chat repository is not available.');
    return current;
  };
  return {
    guessedThread: guessedOllamaSession(repository),
    readSeed: (seedId) =>
      readCodexReconstructionSeedItems(options.dataRoot, seedId),
    savedMessages: async (scope) => {
      const read = await readCodexChatMessages(repository(), scope);
      const { tabsFile } = await repository().getState(
        { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
        { chatIds: [scope.chatId] },
      );
      const rows = new Set(read.messages.map(({ id }) => id));
      const unsent = new ChatTurnLaunchAttemptsView(
        await repository().getTurnLaunchAttempts({
          projectId: scope.workspaceId,
          worktreeId: scope.worktreeId,
        }),
        0,
      )
        .toLedger()
        .records.filter(
          (record) =>
            record.chatId === scope.chatId && isUnclaimedAnswerAttempt(record),
        );
      return withWaitingSummary(
        tabsFile.tabs.find(({ id }) => id === scope.chatId),
        {
          messages: read.messages,
          neverSent: new Set([
            ...Object.keys(read.unacceptedTurnEnds),
            ...unsent.map(({ messageId }) => messageId),
            ...read.messages.flatMap(({ id }) =>
              rows.has(unsentPromptErrorId(id)) ? [id] : [],
            ),
          ]),
        },
      );
    },
    adoptThread: async (
      { workspaceId, worktreeId, chatId },
      origin,
      threadId,
      notice,
    ) => {
      let adopted = false;
      await repository().transactWith(
        { projectId: workspaceId, worktreeId },
        ({ tabsFile }) => {
          const tab = tabsFile.tabs.find(({ id }) => id === chatId);
          adopted =
            tab !== undefined &&
            storedAgent(tab) === 'codex' &&
            (origin.kind === 'route_change'
              ? tab.sdkSessionId === origin.threadId
              : tab.sdkSessionId === undefined &&
                (origin.kind === 'fork' ||
                  tab.codexReconstructionSeedId === origin.seedId));
          const taken =
            tab && origin.kind === 'fork'
              ? deliveredInstructions(
                  tab,
                  (tab.pendingSystemInstructions ?? []).filter(
                    isContinuationHandoff,
                  ),
                )
              : undefined;
          return adopted
            ? [
                {
                  type: 'tab.metadata_patched',
                  tabId: chatId,
                  patch: {
                    sdkSessionId: threadId,
                    guessedSdkSessionId: null,
                    globalInstructionsSnapshot: null,
                    ...taken,
                  },
                },
                ...(notice === null
                  ? []
                  : [
                      {
                        type: 'message.upserted' as const,
                        chatId,
                        message: {
                          id: `files-left-out-${threadId}`,
                          role: 'system' as const,
                          timestamp: Date.now(),
                          blocks: [{ type: 'text' as const, text: notice }],
                        },
                      },
                    ]),
              ]
            : [];
        },
        { source: 'provider', chatIds: [chatId] },
      );
      return adopted;
    },
  };
}
