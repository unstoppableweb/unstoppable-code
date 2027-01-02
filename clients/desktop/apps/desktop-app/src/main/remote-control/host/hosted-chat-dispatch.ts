import {
  isHostedMessagingFirstPartyClient,
  type HostedFirstPartyClient,
} from '@canopy/protocol/remote-control';
import {
  HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS,
  HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS,
  HOSTED_SLACK_AMBIENT_TURN,
  SLACK_ROUTING_UPDATE_REFUSAL,
  isSlackAmbientMessageId,
  parseHostedSlackThread,
  type HostedSlackThread,
  type HostedSlackThreadSource,
} from '@canopy/protocol/remote-control/channels';
import {
  MESSAGING_CHANNELS,
  type MessagingChannelId,
} from '@canopy/protocol/messaging-channels';
import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import type { ExternalAgentSender } from '@canopy/protocol/remote-control/shell';
import {
  isRetiredScopeRefusedCommand,
  retiredChatScopeReason,
} from '../../lib/retired-chat-scope-guard';
import { RpcPublicError } from '../transport/rpc-peer';
import type {
  ChatCommand,
  ChatCommandExecutionOptions,
  ChatCommandRequest,
  ChatCommandResult,
  ChatTabSettingsPatch,
  McpQuestionAnswer,
  PersistedPendingQuestion,
} from '@canopy/desktop-shared/types';
import {
  slackAgentThreadNote,
  withSlackAgentThreadNote,
  type SlackThreadSourceState,
} from './slack-agent-thread-note';
import type { ChatQuestionRespondOutcome } from '../../chat-questions/respond';

type CreateTabCommand = Extract<ChatCommand, { type: 'chat.create_tab' }>;

export type HostedCreateTabSeed =
  | { readonly refusal: string }
  | Omit<CreateTabCommand, 'type' | 'tabId'>;

export interface HostedChatAttribution {
  readonly sender: ExternalAgentSender;
  readonly rootDeviceId: string;
  readonly sessionDeviceId: string;
  readonly firstPartyClient?: HostedFirstPartyClient;
  readonly canCommit?: () => boolean;
}

export interface HostedQuestionAnswerRequest {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly chatId: string;
  readonly questionId: string;
  readonly answers: McpQuestionAnswer[];
  readonly commandId: string;
  readonly attribution: HostedChatAttribution;
}

export type HostedSlackTabOutcome =
  | { readonly status: 'dispatched'; readonly result: ChatCommandResult }
  | { readonly status: 'sent' }
  | { readonly status: 'refused'; readonly reason: string };

export interface HostedSlackAgent {
  readonly botId: string;
  readonly projectId: string;
  readonly entryId?: string;
}

export interface HostedSlackRoutingMessage {
  readonly userMessageId: string;
  readonly chatId: string;
  readonly text: string;
  readonly ambient: boolean;
  readonly startedBy?: string;
}

export type HostedSlackRequestsState = 'on' | 'off' | 'unavailable';

export interface HostedOrchestratorDeps {
  slackRequests(): Promise<HostedSlackRequestsState>;
  slackConversationsEntry(
    chatId: string,
    agent?: HostedSlackAgent,
  ): Promise<string>;
  slackAgent?(
    message: HostedSlackRoutingMessage,
  ): Promise<HostedSlackAgent | null>;
  slackThreadSource?(
    source: HostedSlackThreadSource,
    chatId: string,
  ): Promise<SlackThreadSourceState>;
  openSlackTab(
    target: {
      readonly entryId: string;
      readonly chatId: string;
      readonly userMessageId: string;
      readonly commandId: string;
      readonly agent?: HostedSlackAgent;
    },
    attribution: HostedChatAttribution,
    send: () => Promise<ChatCommandResult>,
  ): Promise<HostedSlackTabOutcome>;
  channels?: HostedMessagingChannelDeps;
}

export interface HostedMessagingChannelDeps {
  requests(channel: MessagingChannelId): Promise<HostedSlackRequestsState>;
  agent?(
    channel: MessagingChannelId,
    message: HostedSlackRoutingMessage,
  ): Promise<HostedSlackAgent | null>;
  conversationsEntry(
    channel: MessagingChannelId,
    agent?: HostedSlackAgent,
  ): Promise<string>;
  openTab(
    channel: MessagingChannelId,
    target: Parameters<HostedOrchestratorDeps['openSlackTab']>[0],
    attribution: HostedChatAttribution,
    send: () => Promise<ChatCommandResult>,
  ): Promise<HostedSlackTabOutcome>;
}

export interface HostedChatDispatchDeps {
  validate(request: unknown): ChatCommandRequest;
  dispatch(
    request: ChatCommandRequest,
    attribution: HostedChatAttribution,
    options?: ChatCommandExecutionOptions,
  ): Promise<ChatCommandResult>;
  createSeed(projectId: string, model?: string): Promise<HostedCreateTabSeed>;
  modelRefusal(
    target: { projectId: string; worktreeId: string; chatId: string },
    model: string,
    change?: { executionHarness?: string; providerType: string },
  ): Promise<string | null>;
  modelProvider(model: string): string | undefined;
  pendingQuestion(
    scope: { projectId: string; worktreeId: string },
    chatId: string,
    questionId: string,
  ): Promise<PersistedPendingQuestion | undefined>;
  answerQuestion(
    request: HostedQuestionAnswerRequest,
  ): Promise<ChatQuestionRespondOutcome>;
  isWorkEntryScope(projectId: string): boolean;
  orchestrator?: HostedOrchestratorDeps;
  sendDelivery?(
    target: { projectId: string; worktreeId: string; chatId: string },
    userMessageId: string,
  ): Promise<{ delivery?: 'accepted' | 'queued' }>;
}

export type HostedChatCommandResult = ChatCommandResult & {
  delivery?: 'accepted' | 'queued';
  worktreeId?: string;
};

export const HOSTED_SECRET_ANSWER_REFUSAL =
  "Agents can't answer a secret question. Answer it on this computer.";

export const HOSTED_MODEL_PROVIDER_REFUSAL =
  "That provider doesn't serve this model. Choose the model's own provider.";

export const HOSTED_CHAT_COMMAND_REFUSAL =
  "Agents can't make this chat change.";

export const HOSTED_WORK_ENTRY_CHAT_ARCHIVE_REFUSAL =
  'Archive the task to close its main chat.';

type TabSettingsPatchCommand = Extract<
  ChatCommand,
  { type: 'chat.patch_tab_settings' }
>;

function hostedTabPatch(
  patch: TabSettingsPatchCommand['patch'],
): ChatTabSettingsPatch | null {
  if (
    patch.modelConfig?.thinkingLevel === 'persistent' ||
    patch.thinkingLevel === 'persistent'
  ) {
    return null;
  }
  const next: ChatTabSettingsPatch = {};
  const config = patch.modelConfig;
  if (config !== undefined && config !== null) {
    const modelConfig: NonNullable<ChatTabSettingsPatch['modelConfig']> = {};
    if (config.thinkingLevel !== undefined)
      modelConfig.thinkingLevel = config.thinkingLevel;
    if (config.fastMode !== undefined) modelConfig.fastMode = config.fastMode;
    if (Object.keys(modelConfig).length > 0) next.modelConfig = modelConfig;
  }
  if (typeof patch.planMode === 'boolean') next.planMode = patch.planMode;
  if (patch.pluginSelections !== undefined && patch.pluginSelections !== null)
    next.pluginSelections = patch.pluginSelections;
  return Object.keys(next).length === 0 ? null : next;
}

function refused(
  request: ChatCommandRequest,
  outcome: 'rejected' | 'not_found' | 'conflict',
  reason?: string,
): ChatCommandResult {
  return {
    commandId: request.commandId,
    revision: 0,
    outcome,
    ...(reason === undefined ? {} : { reason }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface HostedSlackTurn {
  readonly ambient: boolean;
  readonly thread: HostedSlackThread | null;
  readonly valid: boolean;
}

function takeSlackTurn(
  value: unknown,
  attribution: HostedChatAttribution,
): HostedSlackTurn & { readonly value: unknown } {
  if (
    attribution.firstPartyClient !== 'slack' ||
    !isRecord(value) ||
    !isRecord(value.command)
  )
    return { value, ambient: false, thread: null, valid: true };
  const { thread: rawThread, ...threadless } = value.command;
  const { turn, ...turnless } = threadless;
  const ambient = turn === HOSTED_SLACK_AMBIENT_TURN;
  const thread =
    rawThread === undefined ? null : parseHostedSlackThread(rawThread);
  return {
    value: { ...value, command: ambient ? turnless : threadless },
    ambient,
    thread,
    valid:
      rawThread === undefined ||
      (thread !== null && !(ambient && thread.source !== undefined)),
  };
}

export class NewerMessagingRecordError extends Error {}

export function createHostedChatDispatcher(
  deps: HostedChatDispatchDeps,
): (
  request: unknown,
  attribution: HostedChatAttribution,
) => Promise<HostedChatCommandResult> {
  return async (raw, attribution) => {
    const { value, ...turn } = takeSlackTurn(raw, attribution);
    const request = deps.validate(value);
    if (!turn.valid)
      return refused(request, 'rejected', HOSTED_CHAT_COMMAND_REFUSAL);
    if (isBotProjectId(request.projectId)) {
      try {
        return await sendToOrchestrator(deps, request, attribution, turn);
      } catch (error) {
        if (
          attribution.firstPartyClient === 'slack' &&
          error instanceof NewerMessagingRecordError
        )
          return refused(request, 'rejected', SLACK_ROUTING_UPDATE_REFUSAL);
        throw error;
      }
    }
    if (attribution.firstPartyClient !== undefined)
      return refused(request, 'rejected', HOSTED_CHAT_COMMAND_REFUSAL);
    const command = request.command;
    const retired = retiredChatScopeReason(
      request.projectId,
      request.worktreeId,
    );
    if (retired !== null && isRetiredScopeRefusedCommand(command, request))
      return refused(request, 'rejected', retired);
    switch (command.type) {
      case 'chat.create_tab': {
        const target = {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId: command.tabId,
        };
        if (command.model !== undefined) {
          const refusal = await deps.modelRefusal(target, command.model);
          if (refusal !== null) return refused(request, 'rejected', refusal);
        }
        const seed = await deps.createSeed(request.projectId, command.model);
        if ('refusal' in seed)
          return refused(request, 'rejected', seed.refusal);
        return deps.dispatch(
          {
            ...request,
            origin: 'portal',
            command: {
              ...seed,
              type: 'chat.create_tab',
              tabId: command.tabId,
              ...(command.planMode === undefined
                ? {}
                : { planMode: command.planMode }),
              ...(command.pluginSelections === undefined
                ? {}
                : { pluginSelections: command.pluginSelections }),
            },
          },
          attribution,
        );
      }
      case 'chat.send_message': {
        if (command.modelConfig?.thinkingLevel === 'persistent')
          return refused(request, 'rejected', HOSTED_CHAT_COMMAND_REFUSAL);
        if (command.model !== undefined) {
          const refusal = await deps.modelRefusal(
            {
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              chatId: command.chatId,
            },
            command.model,
          );
          if (refusal !== null) return refused(request, 'rejected', refusal);
        }
        const sent = await deps.dispatch(
          {
            ...request,
            origin: 'portal',
            command: { ...command, agentSent: attribution.sender },
          },
          attribution,
        );
        if (
          deps.sendDelivery === undefined ||
          (sent.outcome !== 'applied' && sent.outcome !== 'already_applied')
        )
          return sent;
        return {
          ...sent,
          ...(await deps.sendDelivery(
            {
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              chatId: command.chatId,
            },
            sent.messageId ?? command.userMessageId,
          )),
        };
      }
      case 'chat.answer_question': {
        const scope = {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
        };
        const record = await deps.pendingQuestion(
          scope,
          command.chatId,
          command.questionId,
        );
        if (record?.questions.some((question) => question.secret === true)) {
          return refused(request, 'rejected', HOSTED_SECRET_ANSWER_REFUSAL);
        }
        const outcome = await deps.answerQuestion({
          scope,
          chatId: command.chatId,
          questionId: command.questionId,
          answers: command.answers,
          commandId: request.commandId,
          attribution,
        });
        switch (outcome.status) {
          case 'applied':
          case 'already_settled':
            return outcome.result;
          case 'not_found':
            return refused(request, 'not_found');
          case 'conflict':
            return refused(request, 'conflict');
          case 'cancelled':
            return refused(
              request,
              'rejected',
              'The question is no longer awaiting a response.',
            );
          case 'invalid':
            return refused(request, 'rejected', outcome.message);
          case 'unavailable':
            throw new RpcPublicError(
              'The chat state service is temporarily unavailable.',
            );
        }
        break;
      }
      case 'chat.set_model': {
        const target = {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId: command.tabId,
        };
        const refusal = await deps.modelRefusal(target, command.model, {
          providerType: command.providerType,
          ...(command.executionHarness === undefined
            ? {}
            : { executionHarness: command.executionHarness }),
        });
        if (refusal !== null) return refused(request, 'rejected', refusal);
        const provider = deps.modelProvider(command.model);
        if (provider !== undefined && provider !== command.providerType)
          return refused(request, 'rejected', HOSTED_MODEL_PROVIDER_REFUSAL);
        return deps.dispatch(
          {
            ...request,
            origin: 'portal',
            command: {
              type: 'chat.set_model',
              tabId: command.tabId,
              model: command.model,
              providerType: command.providerType,
              ...(command.executionHarness === undefined
                ? {}
                : { executionHarness: command.executionHarness }),
            },
          },
          attribution,
        );
      }
      case 'chat.patch_tab_settings': {
        const patch = hostedTabPatch(command.patch);
        if (patch === null)
          return refused(request, 'rejected', HOSTED_CHAT_COMMAND_REFUSAL);
        return deps.dispatch(
          {
            ...request,
            origin: 'portal',
            command: {
              type: 'chat.patch_tab_settings',
              tabId: command.tabId,
              patch,
              ...(command.basedOnChatPlugins === undefined
                ? {}
                : { basedOnChatPlugins: command.basedOnChatPlugins }),
            },
          },
          attribution,
          { remoteController: true },
        );
      }
      case 'chat.steer_queued_message':
        return deps.dispatch(
          {
            ...request,
            origin: 'portal',
            command: {
              type: 'chat.steer_queued_message',
              chatId: command.chatId,
              queuedMessageId: command.queuedMessageId,
              ...(command.queuedMessageRevision === undefined
                ? {}
                : { queuedMessageRevision: command.queuedMessageRevision }),
            },
          },
          attribution,
        );
      case 'chat.archive_tab':
        if (deps.isWorkEntryScope(request.projectId))
          return refused(
            request,
            'rejected',
            HOSTED_WORK_ENTRY_CHAT_ARCHIVE_REFUSAL,
          );
        return deps.dispatch(
          {
            ...request,
            origin: 'portal',
            command: { type: 'chat.archive_tab', tabId: command.tabId },
          },
          attribution,
        );
      default:
        break;
    }
    return refused(request, 'rejected', HOSTED_CHAT_COMMAND_REFUSAL);
  };
}

interface OrchestratorRoute {
  requests(): Promise<HostedSlackRequestsState>;
  agent?(message: HostedSlackRoutingMessage): Promise<HostedSlackAgent | null>;
  conversationsEntry(chatId: string, agent?: HostedSlackAgent): Promise<string>;
  openTab: HostedOrchestratorDeps['openSlackTab'];
}

function orchestratorRoute(
  orchestrator: HostedOrchestratorDeps | undefined,
  client: HostedFirstPartyClient | undefined,
): OrchestratorRoute | null {
  if (
    orchestrator === undefined ||
    client === undefined ||
    !isHostedMessagingFirstPartyClient(client)
  )
    return null;
  if (client === 'slack') {
    const slackAgent = orchestrator.slackAgent?.bind(orchestrator);
    return {
      requests: () => orchestrator.slackRequests(),
      ...(slackAgent === undefined ? {} : { agent: slackAgent }),
      conversationsEntry: (chatId, agent) =>
        orchestrator.slackConversationsEntry(chatId, agent),
      openTab: (target, attribution, send) =>
        orchestrator.openSlackTab(target, attribution, send),
    };
  }
  const channels = orchestrator.channels;
  if (channels === undefined) return null;
  const agent = channels.agent?.bind(channels);
  return {
    requests: () => channels.requests(client),
    ...(agent === undefined
      ? {}
      : { agent: (message) => agent(client, message) }),
    conversationsEntry: (_chatId, routed) =>
      channels.conversationsEntry(client, routed),
    openTab: (target, attribution, send) =>
      channels.openTab(client, target, attribution, send),
  };
}

async function sendToOrchestrator(
  deps: HostedChatDispatchDeps,
  request: ChatCommandRequest,
  attribution: HostedChatAttribution,
  { ambient, thread }: HostedSlackTurn,
): Promise<HostedChatCommandResult> {
  const command = request.command;
  const client = attribution.firstPartyClient;
  const route = orchestratorRoute(deps.orchestrator, client);
  if (
    route === null ||
    client === undefined ||
    !isHostedMessagingFirstPartyClient(client) ||
    request.projectId !== APP_ADVISOR_PROJECT_ID ||
    request.worktreeId !== MESSAGING_CHANNELS[client].conversationsTarget ||
    command.type !== 'chat.send_message' ||
    command.model !== undefined ||
    command.planMode !== undefined ||
    ambient !== isSlackAmbientMessageId(command.userMessageId)
  )
    return refused(request, 'rejected', HOSTED_CHAT_COMMAND_REFUSAL);
  const gate = await route.requests();
  if (gate === 'unavailable')
    return refused(
      request,
      'rejected',
      HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS[client],
    );
  if (gate === 'off')
    return refused(
      request,
      'rejected',
      HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS[client],
    );
  const agent =
    route.agent === undefined
      ? null
      : await route.agent({
          chatId: command.chatId,
          userMessageId: command.userMessageId,
          text: command.text,
          ambient,
          ...(thread === null ? {} : { startedBy: thread.botId }),
        });
  const projectId = agent?.projectId ?? APP_ADVISOR_PROJECT_ID;
  const entryId = await route.conversationsEntry(
    command.chatId,
    agent ?? undefined,
  );
  const source = thread?.source;
  const text =
    source === undefined
      ? command.text
      : withSlackAgentThreadNote(
          command.text,
          slackAgentThreadNote(
            source,
            (await deps.orchestrator?.slackThreadSource?.(
              source,
              command.chatId,
            )) ?? 'unconfirmed',
          ),
        );
  const tab = await route.openTab(
    {
      entryId,
      chatId: command.chatId,
      userMessageId: command.userMessageId,
      commandId: request.commandId,
      ...(agent === null ? {} : { agent }),
    },
    attribution,
    () =>
      deps.dispatch(
        {
          schemaVersion: request.schemaVersion,
          commandId: request.commandId,
          projectId,
          worktreeId: entryId,
          origin: 'portal',
          command: {
            type: 'chat.send_message',
            chatId: command.chatId,
            userMessageId: command.userMessageId,
            text,
            agentSent: attribution.sender,
          },
        },
        attribution,
      ),
  );
  if (tab.status === 'refused') return refused(request, 'rejected', tab.reason);
  if (tab.status === 'sent') {
    return {
      commandId: request.commandId,
      revision: 0,
      outcome: 'already_applied',
      entityId: command.chatId,
      messageId: command.userMessageId,
      worktreeId: entryId,
    };
  }
  const sent = tab.result;
  if (sent.outcome !== 'applied' && sent.outcome !== 'already_applied')
    return { ...sent, worktreeId: entryId };
  return {
    ...sent,
    worktreeId: entryId,
    ...(deps.sendDelivery === undefined
      ? {}
      : await deps.sendDelivery(
          {
            projectId,
            worktreeId: entryId,
            chatId: command.chatId,
          },
          sent.messageId ?? command.userMessageId,
        )),
  };
}
