import type { MessagingChannelId } from '@canopy/protocol/messaging-channels';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type { CanopyQueryOptions } from '@canopy/core-runtime';
import { resolveChatModelChangeHarness } from '@canopy/desktop-shared/lib/chat-model-selection';
import { RpcPublicError } from '../transport/rpc-peer';
import {
  getProviderForModel,
  isModelHarness,
  resolveKnownModel,
  type AgentProviderType,
  type ChatCommandExecutionOptions,
  type ChatCommandRequest,
  type ChatCommandResult,
  type ChatStateCommandPort,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  createChatCommandDispatchOptions,
  dispatchTrustedChatCommand,
} from '../../canopy-runtime/core-chat-command-adapter';
import { getActiveDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import {
  createPortalChatOnDaemon,
  isPortalCreateOnDaemon,
} from '../../canopy-runtime/portal-create-dispatch';
import { closeChatForRemoteDevice } from '../../canopy-runtime/remote-chat-close';
import { restoreThreadChatOnDaemon } from '../../canopy-runtime/thread-restore-dispatch';
import { isChatStateConstructionAdmitted } from '../../services/chat-state-construction-gate';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import { respondToChatQuestion } from '../../chat-questions/respond';
import { respondDaemonChatQuestionAsAgent } from '../../canopy-runtime/daemon-chat-live-turns-route';
import { archiveIdleChat } from '../../services/chat-auto-archive';
import { isCoworkWorkspace } from '../../lib/workspace-registry';
import {
  getChatStateCommandPort,
  validateChatCommandRequest,
} from '../../ipc/chat-state';
import {
  remoteCreateTabModelRefusal,
  remoteCreateTabNoModelMessage,
  resolveRemoteCreateTabSeed,
  sendReceiptFields,
} from './remote-chat-create';
import {
  createHostedChatDispatcher,
  type HostedChatAttribution,
} from './hosted-chat-dispatch';
import {
  createHostedOrchestratorDesktop,
  channelChatReadProject,
  readConversationTurnStatus,
  readSlackTurnStatus,
  slackChatReadProject,
  type HostedOrchestratorChatReads,
  type HostedOrchestratorDesktopDeps,
} from './hosted-orchestrator-desktop';
import {
  routeSlackMessageOnDesktop,
  routeTelegramMessageOnDesktop,
} from './slack-agent-routing-desktop';
import { readSlackThreadSourceState } from './slack-agent-thread-source';

function chatPort(): ChatStateCommandPort {
  const port = getChatStateCommandPort();
  if (!port)
    throw new RpcPublicError(
      'The chat state service is temporarily unavailable.',
    );
  return port;
}

export function createOrchestratorChatReads(
  clientInstanceId: string,
): HostedOrchestratorChatReads {
  const options: CanopyQueryOptions = {
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId,
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: ['core.chat.read'],
    },
  };
  return {
    getState: async ({ projectId, worktreeId }) => {
      const { legacyResult } =
        await getActiveDesktopRuntime().queryChatStateForLegacyIpc(
          { scope: { workspaceId: projectId, worktreeId } },
          options,
        );
      return legacyResult;
    },
    transcriptPage: async ({
      projectId,
      worktreeId,
      chatId,
      before,
      view,
      turnId,
      transcriptRevision,
    }) => {
      const { legacyResult } =
        await getActiveDesktopRuntime().queryChatTranscriptPageForLegacyIpc(
          {
            scope: { workspaceId: projectId, worktreeId, chatId },
            before,
            view,
            turnId,
            transcriptRevision,
          },
          options,
        );
      return legacyResult;
    },
    watcherFacts: async ({ projectId, worktreeId, chatId, from, to }) => {
      const { getAppAdvisorWatcherService } =
        await import('../../app-advisor/watchers');
      return getAppAdvisorWatcherService().chatDestinationFacts(
        { projectId, worktreeId, chatId },
        { from, ...(to === undefined ? {} : { to }) },
      );
    },
  };
}

const orchestratorChatReads = createOrchestratorChatReads(
  'hosted-slack-orchestrator',
);

function hostedCaller(
  attribution: HostedChatAttribution,
): CanopyCallerDescriptor {
  return {
    principalId: `remote-device:${attribution.rootDeviceId}`,
    clientInstanceId: `hosted-session:${attribution.sessionDeviceId}`,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.chat.write'],
  };
}

function dispatch(
  request: ChatCommandRequest,
  attribution: HostedChatAttribution,
  options?: ChatCommandExecutionOptions,
): Promise<ChatCommandResult> {
  const canCommit = attribution.canCommit;
  const { command } = request;
  if (command.type === 'chat.archive_tab' && !isChatStateConstructionAdmitted())
    return closeChatForRemoteDevice({
      request: {
        ...request,
        command: { type: 'chat.archive_tab', tabId: command.tabId },
      },
      mayClose: () => canCommit?.() === true,
      repositoriesOnly: true,
      options: createChatCommandDispatchOptions(
        chatPort(),
        getActiveDesktopRuntime(),
        hostedCaller(attribution),
      ),
    });
  const executionOptions: ChatCommandExecutionOptions = {
    ...options,
    remoteInput: true,
    legacyCodexEffort: true,
    ...(canCommit === undefined
      ? {}
      : {
          canCommitSend: canCommit,
          canCommitCreate: canCommit,
          canCommitSettings: canCommit,
        }),
  };
  const dispatchOptions = {
    ...createChatCommandDispatchOptions(
      chatPort(),
      getActiveDesktopRuntime(),
      hostedCaller(attribution),
    ),
    executionOptions,
  };
  return isPortalCreateOnDaemon(request, dispatchOptions)
    ? createPortalChatOnDaemon(request, dispatchOptions)
    : dispatchTrustedChatCommand(request, dispatchOptions);
}

const restoreThread: NonNullable<
  HostedOrchestratorDesktopDeps['restoreThread']
> = (request, chatId, attribution, refusal) => {
  const options = createChatCommandDispatchOptions(
    chatPort(),
    getActiveDesktopRuntime(),
    hostedCaller(attribution),
  );
  return options.daemonOnly === true
    ? restoreThreadChatOnDaemon(request, chatId, {
        canCommit: () => attribution.canCommit?.() === true,
        refusal,
        options,
      })
    : dispatch(request, attribution);
};

export { dispatch as dispatchHostedChatCommand };

const AGENT_PROVIDER_TYPES: Record<AgentProviderType, true> = {
  claude: true,
  codex: true,
  ollama: true,
  cursor: true,
  opencode: true,
  copilot: true,
  antigravity: true,
};

function isAgentProviderType(value: unknown): value is AgentProviderType {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(AGENT_PROVIDER_TYPES, value)
  );
}

const OPENCODE_PROVIDER_REFUSAL =
  'The selected provider does not match the OpenCode harness.';

async function hostedChatTab(target: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): Promise<PersistedChatTab | undefined> {
  const state = await chatPort().getState({
    projectId: target.projectId,
    worktreeId: target.worktreeId,
  });
  return state.tabsFile.tabs.find((tab) => tab.id === target.chatId);
}

function knownModel(model: string): string {
  return resolveKnownModel(model) ?? model;
}

export const dispatchHostedChatCommandOnDesktop = createHostedChatDispatcher({
  validate: (request) => validateChatCommandRequest(request),
  dispatch,
  isWorkEntryScope: (projectId) => isCoworkWorkspace(projectId),
  createSeed: async (projectId, model) => {
    const seed = await resolveRemoteCreateTabSeed(
      projectId,
      model === undefined ? undefined : { model: knownModel(model) },
    ).catch(() => null);
    if (seed === null) {
      return {
        refusal:
          'The default model could not be loaded. Try creating the chat again.',
      };
    }
    return 'noDispatchableModel' in seed
      ? { refusal: remoteCreateTabNoModelMessage(seed.noDispatchableModel) }
      : seed;
  },
  modelRefusal: async (target, model, change) => {
    const resolved = knownModel(model);
    if (change === undefined)
      return remoteCreateTabModelRefusal(target, { model: resolved });
    const harness = resolveChatModelChangeHarness(
      await hostedChatTab(target),
      resolved,
      isModelHarness(change.executionHarness)
        ? change.executionHarness
        : undefined,
    );
    if (harness === 'opencode' && change.providerType !== 'opencode')
      return OPENCODE_PROVIDER_REFUSAL;
    return remoteCreateTabModelRefusal(target, {
      model: resolved,
      executionHarness: harness,
      ...(isAgentProviderType(change.providerType)
        ? { providerType: change.providerType }
        : {}),
    });
  },
  modelProvider: (model) => getProviderForModel(knownModel(model)),
  pendingQuestion: async (scope, chatId, questionId) =>
    (await chatPort().getState(scope)).tabsFile.pendingQuestions?.find(
      (question) =>
        question.requestId === questionId && question.chatId === chatId,
    ),
  answerQuestion: async (request) =>
    (await respondDaemonChatQuestionAsAgent({
      scope: request.scope,
      chatId: request.chatId,
      questionId: request.questionId,
      answers: request.answers,
      commandId: request.commandId,
      agentSent: request.attribution.sender,
      ...(request.attribution.canCommit && {
        canCommit: request.attribution.canCommit,
      }),
      send: (next) => dispatch(next, request.attribution),
    })) ??
    respondToChatQuestion({
      scope: request.scope,
      chatId: request.chatId,
      questionId: request.questionId,
      response: { kind: 'answer', answers: request.answers },
      commandId: request.commandId,
      origin: 'portal',
      port: chatPort(),
      executionOptions: {
        agentSent: request.attribution.sender,
        remoteInput: true,
        ...(request.attribution.canCommit && {
          canCommitSend: request.attribution.canCommit,
        }),
      },
      dispatch: (next, options) => dispatch(next, request.attribution, options),
    }),
  orchestrator: createHostedOrchestratorDesktop({
    chatPort: () => orchestratorChatReads,
    dispatch,
    restoreThread,
    archiveIdleTab: archiveIdleChat,
    slackAgent: (message) =>
      routeSlackMessageOnDesktop(message, undefined, orchestratorChatReads),
    slackThreadSource: readSlackThreadSourceState,
    telegramAgent: (message) =>
      routeTelegramMessageOnDesktop(message, undefined, orchestratorChatReads),
  }),
  sendDelivery: async (target, userMessageId) => {
    const { delivery } = await sendReceiptFields(target, userMessageId);
    return delivery === undefined ? {} : { delivery };
  },
});

function turnStatusRequest(request: unknown): {
  readonly chatId: string;
  readonly userMessageId: string;
} {
  const chatId: unknown = Reflect.get(Object(request), 'chatId');
  const userMessageId: unknown = Reflect.get(Object(request), 'userMessageId');
  if (typeof chatId !== 'string' || typeof userMessageId !== 'string')
    throw new RpcPublicError('The turn status request was not valid.');
  return { chatId, userMessageId };
}

export const hostedSlackOrchestratorReads = {
  readsChat: async (entryId: string, chatId: string): Promise<boolean> =>
    (await slackChatReadProject(entryId, chatId)) !== null,
  readProject: slackChatReadProject,
  turnStatus: async (request: unknown): Promise<unknown> =>
    readSlackTurnStatus(orchestratorChatReads, turnStatusRequest(request)),
};

export function hostedMessagingOrchestratorReads(
  channel: Exclude<MessagingChannelId, 'slack'>,
): {
  readsChat(entryId: string, chatId: string): Promise<boolean>;
  readProject(entryId: string, chatId: string): Promise<string | null>;
  turnStatus(request: unknown): Promise<unknown>;
} {
  return {
    readsChat: async (entryId, chatId) =>
      (await channelChatReadProject(channel, entryId, chatId)) !== null,
    readProject: (entryId, chatId) =>
      channelChatReadProject(channel, entryId, chatId),
    turnStatus: async (request) =>
      readConversationTurnStatus(
        channel,
        orchestratorChatReads,
        turnStatusRequest(request),
      ),
  };
}
