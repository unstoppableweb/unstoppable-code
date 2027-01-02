import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import {
  capLiveBgTasks,
  createCoreActivityBgTasksModule,
  joinLiveBgTaskChatStates,
  type CoreActivityBgTasksHost,
} from '@canopy/core-runtime/node/activity/bg-tasks';
import {
  activityBgTasksHostUnavailableError,
  createCoreActivityBgTasksHostBridge,
} from '@canopy/core-runtime/node/activity/bg-tasks-host-bridge';
import type {
  CoreActivityLiveBgTasksChangesItem,
  CoreActivityLiveBgTasksChatState,
} from '@canopy/protocol/canopy-core';
import {
  daemonClaudeKeptSessions,
  type DaemonClaudeKeptSessions,
} from './agent-claude-kept-sessions';
import {
  readDaemonChatCodexTasks,
  watchDaemonChatCodexTasks,
} from './chat-codex-background-work';

export interface DaemonActivityBgTasksOptions {
  readonly getHost: () => CoreActivityBgTasksHost | undefined;
  readonly os?: PlatformOperatingSystem | null;
  readonly sessions?: () => DaemonClaudeKeptSessions;
}

type LiveChat = Pick<
  CoreActivityLiveBgTasksChangesItem,
  'projectId' | 'worktreeId' | 'chatId'
>;

const chatKey = ({ projectId, worktreeId, chatId }: LiveChat): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

function codexChats(): Map<string, CoreActivityLiveBgTasksChangesItem> {
  const chats = new Map<string, CoreActivityLiveBgTasksChangesItem>();
  for (const { scope, tasks } of readDaemonChatCodexTasks()) {
    const chat = {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
    };
    const state: CoreActivityLiveBgTasksChatState = {
      sessionActive: true,
      liveTasks: capLiveBgTasks(
        tasks.map(({ taskId, kind, toolUseId }) => ({
          taskId,
          ...(toolUseId !== undefined && { toolUseId }),
          taskType: kind === 'agent' ? 'local_agent' : 'local_bash',
          description:
            kind === 'agent' ? 'Background agent' : 'Background terminal',
          status: 'running',
          stoppable: false,
        })),
      ),
    };
    const key = chatKey(chat);
    chats.set(key, {
      ...chat,
      ...joinLiveBgTaskChatStates(chats.get(key), state),
    });
  }
  return chats;
}

const stateOf = ({
  sessionActive,
  liveTasks,
}: CoreActivityLiveBgTasksChatState): CoreActivityLiveBgTasksChatState => ({
  sessionActive,
  liveTasks,
});

export function createDaemonActivityBgTasksModule(
  options: DaemonActivityBgTasksOptions,
): RuntimeModule {
  const sessions = options.sessions ?? daemonClaudeKeptSessions;
  const hostBridge = createCoreActivityBgTasksHostBridge();
  const ownSnapshot = (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }): Record<string, CoreActivityLiveBgTasksChatState> => {
    const chats = { ...sessions().snapshot(scope) };
    for (const item of codexChats().values())
      if (
        item.projectId === scope.projectId &&
        item.worktreeId === scope.worktreeId
      )
        chats[item.chatId] = joinLiveBgTaskChatStates(
          chats[item.chatId],
          stateOf(item),
        );
    return chats;
  };
  const host: CoreActivityBgTasksHost = {
    stopTaskForSession: async (
      projectId,
      worktreeId,
      chatId,
      taskId,
      signal,
    ) => {
      const chat = { projectId, worktreeId, chatId };
      const known = sessions().taskState(chat, taskId);
      if (known === 'running') return sessions().stopTask(chat, taskId);
      if (hostBridge.hasSubscriber()) {
        try {
          const answer = await hostBridge.port.stopTaskForSession(
            projectId,
            worktreeId,
            chatId,
            taskId,
            signal,
          );
          return answer === 'session-ended' &&
            (known === 'ended' || sessions().holds(chat))
            ? 'already-finished'
            : answer;
        } catch (error) {
          if (known === 'ended') return 'already-finished';
          throw error;
        }
      }
      if (known === 'ended') return 'already-finished';
      throw activityBgTasksHostUnavailableError();
    },
    getLiveBackgroundTaskSnapshot: async (projectId, worktreeId, signal) => {
      const own = ownSnapshot({ projectId, worktreeId });
      const held = Object.keys(own).length > 0;
      let desktop: Record<string, CoreActivityLiveBgTasksChatState> = {};
      if (hostBridge.hasSubscriber()) {
        try {
          desktop = await hostBridge.port.getLiveBackgroundTaskSnapshot(
            projectId,
            worktreeId,
            signal,
          );
        } catch (error) {
          if (!held) throw error;
        }
      } else if (!held) throw activityBgTasksHostUnavailableError();
      const chats: Record<string, CoreActivityLiveBgTasksChatState> = {
        ...desktop,
      };
      for (const [chatId, state] of Object.entries(own))
        chats[chatId] = joinLiveBgTaskChatStates(desktop[chatId], state);
      return chats;
    },
    getRecordedTaskOutput: async (
      projectId,
      worktreeId,
      chatId,
      taskId,
      signal,
    ) => {
      const chat = { projectId, worktreeId, chatId };
      const recorded = sessions().recordedOutput(chat, taskId);
      if (recorded) return recorded;
      if (hostBridge.hasSubscriber())
        return hostBridge.port.getRecordedTaskOutput(
          projectId,
          worktreeId,
          chatId,
          taskId,
          signal,
        );
      if (sessions().holds(chat)) return null;
      throw activityBgTasksHostUnavailableError();
    },
  };
  return createCoreActivityBgTasksModule({
    getHost: () => options.getHost() ?? host,
    os: options.os !== undefined ? options.os : hostOperatingSystem(),
    hostBridge,
    liveChanges: {
      subscribe: (listener) => {
        let told = codexChats();
        const stopClaude = sessions().onChange((chat, state) => {
          const codex = codexChats().get(chatKey(chat));
          listener({
            ...chat,
            ...(codex
              ? joinLiveBgTaskChatStates(state, stateOf(codex))
              : state),
          });
        });
        const stopCodex = watchDaemonChatCodexTasks(() => {
          const now = codexChats();
          const before = told;
          told = now;
          for (const [key, item] of new Map([...before, ...now])) {
            if (
              JSON.stringify(before.get(key)) === JSON.stringify(now.get(key))
            )
              continue;
            const { projectId, worktreeId, chatId } = item;
            listener({
              projectId,
              worktreeId,
              chatId,
              ...(ownSnapshot({ projectId, worktreeId })[chatId] ?? {
                sessionActive: false,
                liveTasks: [],
              }),
            });
          }
        });
        return () => {
          stopClaude();
          stopCodex();
        };
      },
      current: () => {
        const items = new Map(
          [...sessions().liveItems(), ...codexChats().values()].map((item) => [
            chatKey(item),
            item,
          ]),
        );
        return [...items.values()].map(({ projectId, worktreeId, chatId }) => ({
          projectId,
          worktreeId,
          chatId,
          ...(ownSnapshot({ projectId, worktreeId })[chatId] ?? {
            sessionActive: false,
            liveTasks: [],
          }),
        }));
      },
    },
  });
}
