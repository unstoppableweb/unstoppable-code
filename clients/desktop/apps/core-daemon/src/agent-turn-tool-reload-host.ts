import type { CanopyDispatcher } from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type {
  CanopyJsonValue,
  CanopyQueryDefinitionMap,
  CORE_INSTRUCTION_DEFINITIONS,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import {
  daemonClaudeKeptSessions,
  type KeptClaudeChat,
} from './agent-claude-kept-sessions';
import type {
  DaemonChatToolReloadPorts,
  DaemonChatToolReloads,
} from './agent-turn-tool-reload';
import { createDaemonDeferredToolsCatalog } from './canopy-turn-deferred-tools';
import { limitedToolOperations } from './canopy-turn-tools';

const SAVE_ROW: Readonly<Record<string, readonly string[]>> = {
  'core.chat.update': ['core.chat.write'],
};
const json = (value: object): CanopyJsonValue =>
  JSON.parse(JSON.stringify(value)) as CanopyJsonValue;
type ChatTab = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];

const NO_PICKS = { collectionIds: [], skillRefs: [], pluginRefs: [] };

const chatOf = (scope: WorkerAgentTurnScope): KeptClaudeChat => ({
  projectId: scope.workspaceId,
  worktreeId: scope.worktreeId,
  chatId: scope.chatId,
});

export function daemonChatPicks(options: {
  readonly dispatcher: () => CanopyDispatcher;
  readonly repository: () =>
    | Pick<ChatStateV2Repository, 'getState'>
    | undefined;
  readonly host: {
    readonly clientInstanceId: string;
    readonly authorityId: string;
  };
}): Pick<
  DaemonChatToolReloadPorts,
  'readPicks' | 'savePicks' | 'storedSession'
> {
  const chats = limitedToolOperations<
    CanopyQueryDefinitionMap,
    Pick<typeof CORE_INSTRUCTION_DEFINITIONS, 'core.chat.update'>
  >(SAVE_ROW, options.dispatcher);
  const readTab = async ({
    workspaceId: projectId,
    worktreeId,
    chatId,
  }: WorkerAgentTurnScope): Promise<ChatTab | null> => {
    const state = await options
      .repository()
      ?.getState(
        { projectId, worktreeId },
        { chatIds: [chatId] },
        { initializeIfMissing: false },
      );
    const tab = state?.tabsFile.tabs.find(({ id }) => id === chatId);
    return !tab || tab.kind === 'file' ? null : tab;
  };
  return {
    async storedSession(scope) {
      return (await readTab(scope))?.sdkSessionId ?? null;
    },
    async readPicks(scope) {
      const tab = await readTab(scope);
      return (
        tab && {
          picks: tab.pluginSelections,
          loadsMore: tab.deferredToolsAllowed !== false,
        }
      );
    },
    async savePicks(
      { workspaceId: projectId, worktreeId, chatId },
      { commandId, expected, picks },
    ) {
      const result = await chats.instruction(
        'core.chat.update',
        {
          projectId,
          worktreeId,
          commandId,
          action: {
            type: 'chat.patch_tab_settings',
            tabId: chatId,
            patch: { pluginSelections: json(picks) },
            expectedPluginSelections: json(expected ?? NO_PICKS),
          },
          _meta: { idempotencyKey: commandId },
        },
        {
          caller: {
            principalId: 'desktop-agent-deferred-tools',
            clientInstanceId: options.host.clientInstanceId,
            authorityId: options.host.authorityId,
            interfaceKind: 'mcp',
            grants: ['core.chat.write'],
          },
          metadata: { idempotencyKey: commandId },
        },
      );
      if (result.outcome === 'applied' || result.outcome === 'already_applied')
        return 'saved';
      if (result.outcome === 'conflict') return 'changed';
      throw new Error(result.reason ?? "The chat's tools were not saved.");
    },
  };
}

export function attachDaemonChatToolReloads(
  reloads: Pick<DaemonChatToolReloads, 'attach'>,
  options: {
    readonly authorityId: string;
    readonly dispatcher: () => CanopyDispatcher;
    readonly repository: () =>
      | Pick<ChatStateV2Repository, 'getState'>
      | undefined;
  } & Pick<
    DaemonChatToolReloadPorts,
    'operations' | 'capabilities' | 'onError'
  >,
): void {
  const { dispatcher, repository } = options;
  const host = {
    clientInstanceId: 'core-daemon-tool-reload',
    authorityId: options.authorityId,
  };
  reloads.attach({
    operations: options.operations,
    ownerId: options.authorityId,
    capabilities: options.capabilities,
    ...(options.onError && { onError: options.onError }),
    readCatalog: createDaemonDeferredToolsCatalog({
      dispatcher,
      host,
    }),
    ...daemonChatPicks({ dispatcher, repository, host }),
    endKeptWork: async (scope) => {
      const kept = daemonClaudeKeptSessions();
      const chat = chatOf(scope);
      if (kept.isKept(chat)) await kept.end(chat, 'plugins');
    },
  });
}
