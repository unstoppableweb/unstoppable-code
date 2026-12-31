import {
  isHostedMessagingFirstPartyClient,
  type HostedFirstPartyClient,
} from '@canopy/protocol/remote-control';
import {
  HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS,
  HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS,
  HOSTED_SLACK_AMBIENT_TURN,
  isSlackAmbientMessageId,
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
import type { ChatQuestionRespondOutcome } from '../../chat-questions/respond';

/**
 * A hosted agent session's `chat:command`, served by this computer itself
 * rather than replayed through the bridge window (CAN-5985). The session's
 * argument policy (`hostedInvocationAllowed`) has already admitted the call:
 * a new chat, a message, an answer to an ordinary question, a chat's model,
 * the reviewed settings patch keys, steering a queued message (CAN-7445), or
 * archiving one chat (CAN-7446). Here the host
 *
 * - stamps the agent attribution it derived from the authenticated session on
 *   every message and answer, as Portal stamps an external agent's command
 *   origin, so the person sees who sent it;
 * - starts a new chat on the same default model Portal's create resolves, so
 *   the first prompt runs, with the agent's plugin selections over the seed's;
 * - runs the create preflight before a model change and refuses a provider
 *   that does not serve the model, since `chat.set_model` itself accepts any
 *   provider;
 * - rebuilds a settings patch from the reviewed keys only, so no other key
 *   reaches the chat even if the policy check is bypassed. The values of
 *   those keys are checked by `validate` (the chat command validation), not
 *   here. Turning plan mode off
 *   while a plan waits for review neither approves nor discards it, as on
 *   Portal; the review only stays hidden until plan mode is back on;
 * - refuses an answer to a secret-input question, which only the person may
 *   give;
 * - archives a chat with only its tab ID, so `keepSession` and `unread` never
 *   reach the chat, and refuses it for any chat in a Work Entry project, whose
 *   main chat closes only with its task (CAN-7446). A busy chat is refused by
 *   the archive itself.
 */

type CreateTabCommand = Extract<ChatCommand, { type: 'chat.create_tab' }>;

/**
 * What Portal's create resolves for a new chat (`resolveRemoteCreateTabSeed`):
 * the starting model and settings, or why no model can run one.
 */
export type HostedCreateTabSeed =
  | { readonly refusal: string }
  | Omit<CreateTabCommand, 'type' | 'tabId'>;

/** Who a hosted session's chat commands are attributed to. */
export interface HostedChatAttribution {
  readonly sender: ExternalAgentSender;
  /** The pinned hosted root the session acts for. */
  readonly rootDeviceId: string;
  /** The delegated session's own device. */
  readonly sessionDeviceId: string;
  /** The first-party caller the session's verified delegation names. */
  readonly firstPartyClient?: HostedFirstPartyClient;
  /**
   * Whether the session still holds its pairing: a send or new chat commits
   * only while it does, so one in flight when it is removed never goes out
   * (CAN-7872). Host-only; never serialized.
   */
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

/** Where a Slack message's tab stands once it has been opened (CAN-7604). */
export type HostedSlackTabOutcome =
  /** The message was sent in its tab; the send's own result. */
  | { readonly status: 'dispatched'; readonly result: ChatCommandResult }
  /** The message was already sent: queued, running or in the transcript. */
  | { readonly status: 'sent' }
  | { readonly status: 'refused'; readonly reason: string };

/**
 * The owner's custom Bot a Slack message was routed to (CAN-9804): its tab
 * lives in that Bot's own Slack conversations entry, in its home, and its
 * turn runs with that Bot's model and permissions.
 */
export interface HostedSlackAgent {
  readonly botId: string;
  /** The Bot's project, where its home and Slack conversations entry are. */
  readonly projectId: string;
}

/** What the routing reads of a Slack message (CAN-9804). */
export interface HostedSlackRoutingMessage {
  readonly chatId: string;
  readonly text: string;
  /** Someone else's untagged message (CAN-9801): never routed by its text. */
  readonly ambient: boolean;
}

/**
 * Whether this computer takes Slack requests: `unavailable` while the
 * feature flag is off (the setting isn't shown), else its Slack gate.
 */
export type HostedSlackRequestsState = 'on' | 'off' | 'unavailable';

/**
 * A Slack session's Orchestrator send (CAN-7604), served on this computer:
 * the gate, the Slack conversations entry and the caller's tab (one per
 * person per Slack thread).
 */
export interface HostedOrchestratorDeps {
  /** This computer's Slack flag and gate, read for every send. */
  slackRequests(): Promise<HostedSlackRequestsState>;
  /**
   * The scope the caller's thread tab `chatId` lives in: the Slack
   * conversations entry, created or recreated when missing, whether Bots
   * are on or off, or `home` beside the Orchestrator's Primary for a thread
   * an earlier build pinned there (CAN-9023).
   */
  slackConversationsEntry(
    chatId: string,
    agent?: HostedSlackAgent,
  ): Promise<string>;
  /**
   * Which agent answers a Slack message (CAN-9804): one of the owner's
   * custom Bots, or null for the Orchestrator. Read after the gate, before
   * the entry. Without it every Slack message goes to the Orchestrator.
   */
  slackAgent?(
    message: HostedSlackRoutingMessage,
  ): Promise<HostedSlackAgent | null>;
  /**
   * Readies the caller's tab in `entryId` for a new message: reuses it,
   * restores it from the entry's history under the same ID, or creates it on
   * the Orchestrator's own model, keeps it open after the turn, and runs
   * `send` there. Never adds a second tab for a thread.
   * The check that the message isn't already sent and the send run under one
   * per-chat lock, so two deliveries of one message start one turn.
   *
   * The tab ID is the caller's `chatId`, which the web's Slack worker derives
   * from the thread and the sender. This computer can't check that
   * derivation: the root-signed Slack delegation is the trust boundary, and
   * the ID only ever names a tab in the Slack conversations entry or, for a
   * thread an earlier build pinned there, beside the Orchestrator's Primary
   * (never the Primary itself, in any scope).
   */
  openSlackTab(
    target: {
      readonly entryId: string;
      readonly chatId: string;
      readonly userMessageId: string;
      readonly commandId: string;
      /** The custom Bot whose home the entry is in; absent for the Orchestrator. */
      readonly agent?: HostedSlackAgent;
    },
    attribution: HostedChatAttribution,
    send: () => Promise<ChatCommandResult>,
  ): Promise<HostedSlackTabOutcome>;
  /**
   * Every later messaging channel's send (CAN-9004), the same three steps
   * as Slack's for the named channel: its own flag and listening preference,
   * its own conversations entry ("Telegram conversations"), and its tab
   * there. Without it every channel but Slack is refused.
   */
  channels?: HostedMessagingChannelDeps;
}

/** One later messaging channel's gate, entry and tab (CAN-9004). */
export interface HostedMessagingChannelDeps {
  requests(channel: MessagingChannelId): Promise<HostedSlackRequestsState>;
  /**
   * Which agent answers the channel's message (CAN-10498), read after the
   * gate, before the entry; null for the Orchestrator. Without it the
   * Orchestrator answers every message.
   */
  agent?(
    channel: MessagingChannelId,
    message: HostedSlackRoutingMessage,
  ): Promise<HostedSlackAgent | null>;
  /** The channel's conversations entry, in `agent`'s home when given. */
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
  /** The chat command validation renderer IPC applies (no main-only fields). */
  validate(request: unknown): ChatCommandRequest;
  /** Main's trusted chat dispatch, as Portal's commands use it. */
  dispatch(
    request: ChatCommandRequest,
    attribution: HostedChatAttribution,
    options?: ChatCommandExecutionOptions,
  ): Promise<ChatCommandResult>;
  /** Portal's create seed for a new chat in `projectId`. */
  createSeed(projectId: string, model?: string): Promise<HostedCreateTabSeed>;
  /**
   * Portal's create preflight for an explicitly chosen model. `change` is a
   * model change on an existing chat: the preflight then checks the harness
   * and provider that change will apply to the chat.
   */
  modelRefusal(
    target: { projectId: string; worktreeId: string; chatId: string },
    model: string,
    change?: { executionHarness?: string; providerType: string },
  ): Promise<string | null>;
  /** The provider this computer knows serves `model`, if it knows one. */
  modelProvider(model: string): string | undefined;
  /** The persisted question a request ID names, if any. */
  pendingQuestion(
    scope: { projectId: string; worktreeId: string },
    chatId: string,
    questionId: string,
  ): Promise<PersistedPendingQuestion | undefined>;
  /** Portal's question settlement (`respondToChatQuestion`). */
  answerQuestion(
    request: HostedQuestionAnswerRequest,
  ): Promise<ChatQuestionRespondOutcome>;
  /**
   * Whether `projectId` is a Work Entry (Cowork) project, whose chats a
   * hosted archive never closes (CAN-7446).
   */
  isWorkEntryScope(projectId: string): boolean;
  /** A Slack session's Orchestrator send; without it every Bot is refused. */
  orchestrator?: HostedOrchestratorDeps;
  /** Whether an accepted send started its turn or waits in the queue. */
  sendDelivery?(
    target: { projectId: string; worktreeId: string; chatId: string },
    userMessageId: string,
  ): Promise<{ delivery?: 'accepted' | 'queued' }>;
}

/** A send's reply also says whether it started or was queued, as Portal's does. */
export type HostedChatCommandResult = ChatCommandResult & {
  delivery?: 'accepted' | 'queued';
  /**
   * The Work Entry an Orchestrator send landed in (CAN-7604), so the caller
   * can read the thread's transcript; the send itself names a reserved target.
   */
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

/**
 * The reviewed patch keys of an already validated patch (CAN-7445): auto
 * model selection, thinking level and speed, plan mode and plugin selections.
 * Every other key is dropped. Null when nothing reviewed is left.
 */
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
  if (patch.modelSelectionMode === 'auto') next.modelSelectionMode = 'auto';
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
  // Refused before anything changed, so no revision was written.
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

/**
 * Takes a Slack send's `turn` off the raw request (CAN-9801), before the
 * chat command validation, which has no such field. Only a Slack session's
 * send may name it, and only as an ambient turn; anything else keeps the
 * field, so the validation refuses it.
 */
function takeSlackTurn(
  value: unknown,
  attribution: HostedChatAttribution,
): { readonly value: unknown; readonly ambient: boolean } {
  if (
    attribution.firstPartyClient !== 'slack' ||
    !isRecord(value) ||
    !isRecord(value.command) ||
    value.command.turn !== HOSTED_SLACK_AMBIENT_TURN
  )
    return { value, ambient: false };
  const { turn: _turn, ...command } = value.command;
  void _turn;
  return { value: { ...value, command }, ambient: true };
}

export function createHostedChatDispatcher(
  deps: HostedChatDispatchDeps,
): (
  request: unknown,
  attribution: HostedChatAttribution,
) => Promise<HostedChatCommandResult> {
  return async (raw, attribution) => {
    const { value, ambient } = takeSlackTurn(raw, attribution);
    const request = deps.validate(value);
    // A Bot is never an ordinary hosted chat (CAN-7604).
    if (isBotProjectId(request.projectId))
      return sendToOrchestrator(deps, request, attribution, ambient);
    // A first-party session only ever reaches the Orchestrator.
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
        // Never a modelless chat, whose first prompt could not run.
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
              // The agent's selection replaces the seed's.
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
            // The answer may or may not have been taken: never a refusal.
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
        // The computer refuses this controller's Auto for a started chat
        // Auto would move to another provider (CAN-7868).
        return deps.dispatch(
          {
            ...request,
            origin: 'portal',
            command: {
              type: 'chat.patch_tab_settings',
              tabId: command.tabId,
              patch,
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

/** One channel's gate, entry and tab, whichever channel the session is. */
interface OrchestratorRoute {
  requests(): Promise<HostedSlackRequestsState>;
  /** Routing to a custom Bot: Slack's (CAN-9804) or a later channel's (CAN-10498). */
  agent?(message: HostedSlackRoutingMessage): Promise<HostedSlackAgent | null>;
  conversationsEntry(chatId: string, agent?: HostedSlackAgent): Promise<string>;
  openTab: HostedOrchestratorDeps['openSlackTab'];
}

/**
 * The route for a first-party session's channel: Slack's own methods, as
 * they shipped, or the later channels' (CAN-9004). Null for any other
 * session, or a channel this computer doesn't serve.
 */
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

/**
 * A Slack session's message to the Orchestrator (CAN-7604). Only the plain
 * send to the reserved Slack conversations target is served, and only while
 * this computer's Slack gate is on. It lands in the caller's tab of the Slack
 * conversations entry (or, for a thread an earlier build pinned there,
 * beside the Primary, CAN-9023), on the
 * Orchestrator's own model and approval mode,
 * attributed to the verified Slack sender. A Slack message routed to one of
 * the owner's custom Bots (CAN-9804) lands in that Bot's own Slack
 * conversations entry instead, on its model and permissions; the caller
 * still names only the reserved target. A Telegram message that addresses
 * one (CAN-10498) lands the same way in that Bot's Telegram conversations
 * entry. Anything else naming a Bot is
 * refused before anything changes.
 */
async function sendToOrchestrator(
  deps: HostedChatDispatchDeps,
  request: ChatCommandRequest,
  attribution: HostedChatAttribution,
  ambient: boolean,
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
    // An ambient turn (CAN-9801) is read from its message ID, which the
    // send's `turn` must agree with either way.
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
  // CAN-9804: the owner's best-suited agent answers, the Orchestrator unless
  // one of their Bots fits. An ambient turn never picks one by its text.
  const agent =
    route.agent === undefined
      ? null
      : await route.agent({
          chatId: command.chatId,
          text: command.text,
          ambient,
        });
  const projectId = agent?.projectId ?? APP_ADVISOR_PROJECT_ID;
  const entryId = await route.conversationsEntry(
    command.chatId,
    agent ?? undefined,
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
            text: command.text,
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
      // Placeholder: nothing was committed, and the tab's revision isn't
      // read. Callers use the outcome, never the revision.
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
