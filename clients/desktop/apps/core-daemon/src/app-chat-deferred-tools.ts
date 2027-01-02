import type { CanopyDispatcher } from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CORE_AGENT_DEFERRED_TOOLS_GRANTS,
  DeferredToolsLoadParamsSchema,
  DeferredToolsReportSchema,
  DeferredToolsSearchParamsSchema,
  type CanopyCallerDescriptor,
  type DeferredToolsSession,
} from '@canopy/protocol/canopy-core';
import type { DaemonAppChat, DaemonAppChatTool } from './app-chat-tools';
import { runWorkflowScopeHostWork } from './chat-host-workflow-scopes';

export interface DaemonAppChatDeferredTools {
  readonly search: Omit<DaemonAppChatTool, 'run'>;
  readonly load: Omit<DaemonAppChatTool, 'run'>;
  readonly assistantMode: NonNullable<DeferredToolsSession['assistantMode']>;
  readonly settings: (chat: DaemonAppChat) => Promise<{
    readonly allowed: boolean;
    readonly pluginSelections?: unknown;
  }>;
  readonly dispatcher: () => Pick<CanopyDispatcher, 'query' | 'instruction'>;
  readonly caller: CanopyCallerDescriptor;
}

const TURNED_OFF = {
  text: 'Deferred tools are not available for this chat. Instruct user to enable using the plugin picker from the chat composer.',
  isError: true,
};
const INVALID = { text: 'Invalid arguments for this tool.', isError: true };
const NO_TURN = {
  text: 'This tool works only while the chat is answering a message.',
  isError: true,
};

export function appChatDeferredTools(
  chat: DaemonAppChat,
  options: DaemonAppChatDeferredTools,
): readonly DaemonAppChatTool[] {
  const caller = {
    ...options.caller,
    grants: Object.values(CORE_AGENT_DEFERRED_TOOLS_GRANTS),
  };
  const { workspaceId, worktreeId, chatId } = chat.scope;
  const recipient = { workspaceId, worktreeId, chatId };
  const call =
    (name: 'search' | 'load'): DaemonAppChatTool['run'] =>
    async (input, { toolUseId, signal }) => {
      if (!chat.turn()) return NO_TURN;
      const { allowed, pluginSelections } = await options.settings(chat);
      if (!allowed) return TURNED_OFF;
      const request = {
        recipient,
        session: {
          providerType: chat.harness,
          interfaceMode: 'canopy',
          assistantMode: options.assistantMode,
          ...(pluginSelections !== undefined && { pluginSelections }),
        },
        input,
      };
      const context = { caller, ...(signal && { signal }) };
      const send = async (): Promise<unknown> => {
        if (name === 'search') {
          const params = DeferredToolsSearchParamsSchema.safeParse(request);
          return params.success
            ? options
                .dispatcher()
                .query('core.agent.deferredTools.search', params.data, context)
            : undefined;
        }
        const params = DeferredToolsLoadParamsSchema.safeParse({
          ...request,
          ...(toolUseId !== undefined && { toolCallId: toolUseId }),
          _meta: {
            idempotencyKey: `turn-tool:${chatId}:${toolUseId ?? 'none'}`,
          },
        });
        return params.success
          ? options
              .dispatcher()
              .instruction(
                'core.agent.deferredTools.load',
                params.data,
                context,
              )
          : undefined;
      };
      const answer = await send();
      if (answer === undefined) return INVALID;
      const { accepted, report } = DeferredToolsReportSchema.parse(answer);
      return { text: report, ...(!accepted && { isError: true }) };
    };
  return [
    { ...options.search, run: call('search') },
    { ...options.load, run: call('load') },
  ];
}

export function createDaemonAppChatToolSettings(
  getRepository: () => Pick<ChatStateV2Repository, 'getState'> | undefined,
): DaemonAppChatDeferredTools['settings'] {
  return async ({ scope }) => {
    const chat = {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
    };
    const state = await runWorkflowScopeHostWork([chat], () =>
      getRepository()?.getState(chat, { chatIds: [scope.chatId] }),
    );
    const tab = state?.tabsFile.tabs.find(({ id }) => id === scope.chatId);
    if (!tab) return { allowed: false };
    const picked = tab.pluginSelections;
    return {
      allowed: tab.deferredToolsAllowed !== false,
      ...(picked && {
        pluginSelections: {
          collectionIds: picked.collectionIds,
          skillRefs: picked.skillRefs,
          pluginRefs: picked.pluginRefs,
          mcpServerRefs: picked.mcpServerRefs ?? [],
        },
      }),
    };
  };
}
