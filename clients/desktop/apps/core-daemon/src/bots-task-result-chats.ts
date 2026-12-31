import type { LabsBotsGateState } from '@canopy/core-runtime/node/bots/labs-gate';
import type { CoreBotsTaskResultHost } from '@canopy/core-runtime/node/bots/monitors-proposals-module';
import {
  BotTaskResultHostUnavailableError,
  type AppendOutcome,
  type ChatStorage,
  type TaskChatRef,
} from '@canopy/core-runtime/node/bots/task-result-delivery';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  provisionalTurnIds,
  turnMessages,
} from '@canopy/core-runtime/node/chat/state/services/chat-unaccepted-turn-ends';
import { chatDisplayLabel } from '@canopy/protocol';
import type { ChatAgentSentInfo } from '@canopy/protocol/remote-control/shell';
import type { DaemonAgentHost } from './agent-host';
import { assertDerivedChatStorageConfined } from './chat-host-reads';
import { readWorkspaceIndexEntryFromDataRoot } from './telemetry-sync/data-root-readers';

export interface DaemonBotTaskResultChatsOptions {
  readonly dataRoot: string;
  readonly chatHost: () => DaemonAgentHost | undefined;
  readonly readBotsSwitch: () => Promise<LabsBotsGateState>;
  readonly onPaused: () => void;
  readonly markRead: (chat: ChatStorage) => Promise<BotTaskResultReadAccess>;
}

export type BotTaskResultReadAccess = 'allowed' | 'refused' | 'unknown';

class BotTaskResultReadNotMarkedError extends Error {
  constructor(access: Exclude<BotTaskResultReadAccess, 'allowed'>) {
    super(
      access === 'refused'
        ? "The desktop app refused a Bot this task's answer."
        : "The desktop app could not record where this task's answer goes.",
    );
    this.name = 'BotTaskResultReadNotMarkedError';
  }
}

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedChatMessage =
  ChatState['tabsFile']['tabs'][number]['messages'][number];

function messageText(message: PersistedChatMessage): string {
  return message.blocks
    .map((block) => (block.type === 'text' ? block.text : ''))
    .filter((value) => value.length > 0)
    .join('\n\n')
    .trim();
}

function isBusy(
  runtime: ChatState['runtimeByChatId'][string] | undefined,
): boolean {
  return (
    runtime !== undefined &&
    (runtime.activeTurn !== undefined ||
      runtime.queuedMessageIds.length > 0 ||
      runtime.status === 'queued' ||
      runtime.status === 'starting' ||
      runtime.status === 'streaming' ||
      runtime.status === 'awaiting_input' ||
      runtime.status === 'completing')
  );
}

export function createDaemonBotTaskResultChats(
  options: DaemonBotTaskResultChatsOptions,
): CoreBotsTaskResultHost {
  const open = async (
    storage: ChatStorage,
  ): Promise<{
    readonly host: DaemonAgentHost;
    readonly repository: ChatStateV2Repository;
    readonly scope: { readonly projectId: string; readonly worktreeId: string };
  }> => {
    const host = options.chatHost();
    const repository = host?.repository?.();
    if (!host || !repository) {
      options.onPaused();
      throw new BotTaskResultHostUnavailableError(
        'The daemon chat host is not ready for Bot task-result delivery.',
      );
    }
    const { projectId, worktreeId } = storage;
    await assertDerivedChatStorageConfined(options.dataRoot, {
      workspaceId: projectId,
      worktreeId,
    });
    return { host, repository, scope: { projectId, worktreeId } };
  };

  const readBotsEnabled = async (): Promise<boolean> => {
    const state = await options.readBotsSwitch();
    if (state === 'unavailable') {
      options.onPaused();
      throw new BotTaskResultHostUnavailableError(
        'The Bots switch could not be read for Bot task-result delivery.',
      );
    }
    return state === 'enabled';
  };

  const senderDisplay = async (
    task: TaskChatRef,
    source: ChatStorage,
  ): Promise<ChatAgentSentInfo> => {
    let chatTitle = 'Task';
    try {
      const { repository, scope } = await open(source);
      const { tabsFile } = await repository.getState(scope, {
        chatIds: [source.chatId],
        pageOnly: true,
      });
      const tab = tabsFile.tabs.find(({ id }) => id === source.chatId);
      if (tab)
        chatTitle = chatDisplayLabel({
          customTitle: tab.customTitle,
          description: tab.description,
          title: tab.title,
          liveTitle: tab.title,
          fallback: 'Task',
        }).slice(0, 256);
    } catch {}
    if (task.kind === 'bot')
      return {
        sender: {
          kind: 'bot',
          botId: task.botId,
          taskId: task.taskId,
          chatId: task.chatId,
        },
        chatTitle,
        projectLabel: '',
      };
    const workspace = await readWorkspaceIndexEntryFromDataRoot(
      options.dataRoot,
      task.projectId,
    ).catch(() => null);
    return {
      sender: {
        kind: 'project',
        projectType: workspace?.type === 'cowork' ? 'cowork' : 'code',
        projectId: task.projectId,
        taskId: task.taskId,
        chatId: task.chatId,
      },
      chatTitle,
      projectLabel: workspace?.name.trim().slice(0, 256) ?? '',
    };
  };

  return {
    keepsUndelivered: () => true,
    readBotsEnabled,

    readTurn: async (source, userMessageId) => {
      const { host, repository, scope } = await open(source);
      if (!(await readBotsEnabled())) return null;
      const access = await options.markRead(source);
      if (access === 'refused') return null;
      if (access !== 'allowed')
        throw new BotTaskResultReadNotMarkedError(access);
      const { chatId } = source;
      const opens = (message: PersistedChatMessage): boolean =>
        message.role === 'user' && message.id === userMessageId;
      const { value: provisional, messages } =
        await repository.readTranscriptTail(
          scope,
          chatId,
          { chatIds: [chatId], pageOnly: true },
          {
            fromState: (state) =>
              provisionalTurnIds(
                state,
                chatId,
                host.dispatchingUserMessageId?.({ ...scope, chatId }),
              ),
            reachedStart: (_ids, page) => page.some(opens),
          },
        );
      const opening = messages.filter(opens).pop();
      const replies =
        opening && turnMessages(messages, opening.id, provisional);
      if (!opening || !replies) return null;
      return {
        opening: {
          id: opening.id,
          role: opening.role,
          blocks: [],
          ...(opening.agentSent && { agentSent: opening.agentSent }),
        },
        replies: replies.map((reply) => ({
          id: reply.id,
          role: reply.role,
          blocks: [{ type: 'text', text: messageText(reply) }],
          ...(reply.parentToolUseId && {
            parentToolUseId: reply.parentToolUseId,
          }),
          ...(reply.parentBlockId && { parentBlockId: reply.parentBlockId }),
          ...(reply.silent !== undefined && { silent: reply.silent }),
          hasStoredText: reply.blocks.some(
            (block) => block.type === 'text' && block.textRef !== undefined,
          ),
        })),
      };
    },

    readReplyText: async (source, replyId) => {
      const { repository, scope } = await open(source);
      if (!(await readBotsEnabled()))
        throw new Error(
          "Bots were turned off before a task's answer was read for its Bot.",
        );
      const access = await options.markRead(source);
      if (access !== 'allowed')
        throw new BotTaskResultReadNotMarkedError(access);
      const reply = await repository.consumeTranscript(
        scope,
        source.chatId,
        true,
        async (rows) => {
          let found: PersistedChatMessage | null = null;
          for await (const row of rows) if (row.id === replyId) found = row;
          return found;
        },
      );
      return reply ? messageText(reply) : '';
    },

    appendPayload: async (input) => {
      if (!(await readBotsEnabled())) return 'missing';
      const agentSent = await senderDisplay(input.task, input.source);
      const { host, repository, scope } = await open(input.destination);
      const { chatId } = input.destination;
      const message: PersistedChatMessage = {
        id: input.messageId,
        role: 'user',
        timestamp: input.timestamp,
        blocks: [{ type: 'text', text: input.text }],
        agentSent,
        userMessageSource: 'agent',
      };
      const append = async (): Promise<AppendOutcome> => {
        let outcome: AppendOutcome = 'missing';
        await repository.transactWith(
          scope,
          async (current, _revision, context) => {
            outcome = 'missing';
            if (!(await readBotsEnabled())) return [];
            const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
            if (!tab || tab.kind === 'file' || tab.readOnly) return [];
            if (
              tab.messages.some(({ id }) => id === message.id) ||
              context.hasRemovedMessage(message.id, chatId)
            ) {
              outcome = 'exists';
              return [];
            }
            if (isBusy(current.runtimeByChatId[chatId])) {
              outcome = 'busy';
              return [];
            }
            outcome = 'written';
            return [{ type: 'message.upserted', chatId, message }];
          },
          {
            source: 'automation',
            chatIds: [chatId],
            messageAnchor: { messageId: message.id },
          },
        );
        return outcome;
      };
      return host.admitScopeWrite
        ? host.admitScopeWrite(scope, append)
        : append();
    },
  };
}
