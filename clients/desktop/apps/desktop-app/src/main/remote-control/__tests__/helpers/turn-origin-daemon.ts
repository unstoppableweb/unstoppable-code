import { createCanopyDispatcher } from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { withRemoteTurnLatch } from '@canopy/core-runtime/node/chat/state/lib/remote-turn-input';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_TERMINAL_PROMPT_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_TURN_ORIGIN_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { createDaemonChatRemoteAnswerModule } from '../../../../../../core-daemon/src/chat-host-remote-answer';
import { createDaemonChatTurnOriginModule } from '../../../../../../core-daemon/src/chat-host-turn-origin';

interface SavedTab {
  id: string;
  remoteTurnLatch?: string;
  inputDelivery?: unknown;
}

export interface TurnOriginDaemon {
  reachable: boolean;
  live: SavedTab[];
  archived: SavedTab[];
  runtimes: Record<string, unknown>;
  readonly scope: { projectId: string; worktreeId: string };
  latchOf(chatId: string): string | undefined;
  open(
    clientInstanceId: string,
    grants: CanopyCallerDescriptor['grants'],
  ): Promise<{
    query(operation: string, params: unknown): Promise<unknown>;
    instruction(operation: string, params: unknown): Promise<unknown>;
  }>;
}

type LatchArguments = Parameters<typeof withRemoteTurnLatch>;

export function createTurnOriginDaemon(
  scope: {
    projectId: string;
    worktreeId: string;
  },
  ownership: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
  repository?: ChatStateV2Repository,
): TurnOriginDaemon {
  const stateOf = (asked: {
    projectId: string;
    worktreeId: string;
  }): LatchArguments[0] => {
    const held =
      asked.projectId === scope.projectId &&
      asked.worktreeId === scope.worktreeId;
    return {
      tabsFile: { version: 1, activeTabId: '', tabs: held ? daemon.live : [] },
      archivesFile: {
        version: 1,
        archived: held ? daemon.archived.map((tab) => ({ tab })) : [],
      },
      runtimeByChatId: held ? daemon.runtimes : {},
    } as unknown as LatchArguments[0];
  };
  const getRepository = (): ChatStateV2Repository =>
    repository ??
    ({
      getState: (asked: typeof scope) => Promise.resolve(stateOf(asked)),
      getDiagnostics: () => [],
      transactWith: (
        asked: typeof scope,
        build: (current: LatchArguments[0]) => LatchArguments[1],
        options: { terminalPrompt?: LatchArguments[2] },
      ): Promise<void> => {
        const current = stateOf(asked);
        const mutations = withRemoteTurnLatch(
          current,
          build(current),
          options.terminalPrompt,
        );
        for (const mutation of mutations)
          if (mutation.type === 'tab.metadata_patched')
            daemon.live = daemon.live.map((tab) =>
              tab.id === mutation.tabId
                ? {
                    ...tab,
                    remoteTurnLatch:
                      mutation.patch.remoteTurnLatch ?? undefined,
                  }
                : tab,
            );
        return Promise.resolve();
      },
    } as never);
  const module = createDaemonChatTurnOriginModule({
    dataRoot: '/unused',
    ownership,
    confine: () => Promise.resolve(),
    getRepository,
  });
  const answers = createDaemonChatRemoteAnswerModule({
    dataRoot: '/unused',
    ownership,
    getRepository,
  });
  const dispatcher = createCanopyDispatcher({
    profile: 'core',
    definitions: {
      queries: CORE_CHAT_TURN_ORIGIN_QUERY_DEFINITIONS,
      instructions: {
        ...CORE_CHAT_TERMINAL_PROMPT_INSTRUCTION_DEFINITIONS,
        'core.chat.remoteAnswer.record':
          CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS[
            'core.chat.remoteAnswer.record'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: module.handlers.queries,
      instructions: {
        ...module.handlers.instructions,
        ...answers.handlers.instructions,
      },
      streams: {},
    },
  });
  const daemon: TurnOriginDaemon = {
    reachable: true,
    live: [],
    archived: [],
    runtimes: {},
    scope,
    latchOf: (chatId) =>
      daemon.live.find(({ id }) => id === chatId)?.remoteTurnLatch,
    open: (clientInstanceId, grants) => {
      if (!daemon.reachable) return Promise.reject(new Error('unreachable'));
      const caller = {
        principalId: 'local-desktop-user',
        clientInstanceId,
        authorityId: 'daemon',
        interfaceKind: 'desktop' as const,
        grants,
      };
      return Promise.resolve({
        query: (operation, params) =>
          dispatcher.query(operation as never, params as never, { caller }),
        instruction: (operation, params) =>
          dispatcher.instruction(operation as never, params as never, {
            caller,
            metadata: (params as { _meta: object })._meta,
          }),
      });
    },
  };
  return daemon;
}
