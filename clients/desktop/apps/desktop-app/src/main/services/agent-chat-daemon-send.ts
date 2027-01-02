import { setTimeout as delay } from 'node:timers/promises';
import type {
  ChatSendMessageRequest,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  hasLostGatewayRoute,
  needsGatewayRoute,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { hasAnySelections } from '@canopy/desktop-shared/types';
import {
  chatInheritsProjectDefaults,
  chatSurfaceUsesGlobalPluginDefaults,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { narrowApprovalMode } from '@canopy/desktop-shared/lib/send-approval-narrowing';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { chatHasNativeBackgroundWork } from '@canopy/core-runtime/node/agent/session';
import { readChatSecretPresence } from '@canopy/core-runtime/node/agent/secrets';
import {
  agentMessagesGetSecrets,
  usesPersonalTurnHost,
} from '@canopy/core-runtime/node/agent/tools-on-turns';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_CHAT_MESSAGE_SEND_PROJECT_STARTERS_REVISION,
  CORE_CHAT_TURN_LAUNCH_AGENT_TURN_REVISION,
  chatTurnBillingChoice,
  sameChatTurnBillingChoice,
  type CanopyCallerDescriptor,
  type CoreChatTurnLaunchResult,
} from '@canopy/protocol/canopy-core';
import { resolvePersistedApprovalMode } from '../approvals/approval-rule-sources';
import { clampToLiveApprovalMode } from '../approvals/live-approval-modes';
import {
  revalidateAgentSenderRequest,
  withAgentSenderAuthority,
} from '../agent-messaging/sender-context';
import {
  AgentSendWithdrawnError,
  AgentTurnNotStartedError,
  AgentTurnUnconfirmedError,
  namesNoBots,
  sendingAutomationId,
  servesAutomationMessages,
  type AgentChatSendAttempt,
} from '../canopy-runtime/agent-chat-send-attempt';
import { agentSendOnWire } from '../canopy-runtime/agent-send-wire';
import {
  GIVEN_NO_SECRETS,
  MAY_MISS_PICKS,
  SENT_UNATTENDED,
  STATES_PAYER,
  type ChatSendRouteFacts,
} from '../canopy-runtime/chat-send-route-facts';
import { carriesOnlyWireFields } from '../canopy-runtime/chat-send-wire-fields';
import { copilotHistoryNeedsApp } from '../canopy-runtime/copilot-owed-history';
import { daemonHidesSecretsOfCopilotChat } from '../canopy-runtime/copilot-saved-secrets';
import { readHostedTurnSettings } from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import { resolveChatSendRoute } from '../canopy-runtime/daemon-chat-messaging-route';
import {
  routeChatSendToDaemon,
  withoutAgentSenderFacts,
  type DaemonAgentTurn,
  refusedClaimRan,
} from '../canopy-runtime/daemon-chat-send-launch';
import { typedChatDaemonError } from '../canopy-runtime/daemon-chat-session';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  isBusyRefusal,
  sendRepeatingWhileBusy,
  whileSendIsWanted,
} from '../canopy-runtime/service-overload-repeat';
import {
  DAEMON_SCHEDULE_AGENTS,
  type AppSendMainReason,
} from '../lib/app-sender-gaps';
import {
  chatUnreadWhileBusy,
  saysServiceBusy,
} from '../lib/chat-send-refusals';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir } from '../lib/paths';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { assertNotSplitLocked } from './split-lock-service';
import {
  endAgentSend,
  forgetAgentSend,
  settleLeftAgentSends,
  settlesAgentSend,
  type UnconfirmedAgentSend,
} from './unconfirmed-agent-sends';

export type AgentSendInMainReason =
  | AppSendMainReason
  | 'route'
  | 'secrets'
  | 'background_work'
  | 'no_connection'
  | 'automation_starter'
  | 'automation_follow_up_work'
  | 'automation_details'
  | 'automation_owner'
  | 'agent_message_owner'
  | 'turn_override'
  | 'billing_choice'
  | 'copilot'
  | 'provider'
  | 'model'
  | 'plugins'
  | 'chat_settings'
  | 'billing_route'
  | 'older_service';

const AGENT_SEND_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'desktop-main:agent-message',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.chat.write'],
};

export type AgentSendConnection = Pick<
  ElectronDaemonClient,
  'instruction' | 'manifest' | 'runtime'
>;
let connectAgentSends: (() => Promise<AgentSendConnection>) | undefined;

export function serveAgentSends(
  connect: (() => Promise<AgentSendConnection>) | undefined,
): void {
  connectAgentSends = connect;
}

export type AgentSendLink = typeof connectAgentSends;

export const agentSendLink = (): AgentSendLink => connectAgentSends;

function agentSession(
  connect = connectAgentSends,
): Promise<AgentSendConnection> {
  if (!connect)
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'This chat cannot run on the background service yet.',
      details: { reason: 'agent_send_unserved' },
      retry: { kind: 'never' },
    });
  return connect();
}

const START_RETRY_MS = [250, 1_000, 4_000] as const;

function startUnanswered(error: unknown): boolean {
  const typed = typedChatDaemonError(error);
  return (
    typed instanceof CanopyOutcomeUnknownError ||
    (typed instanceof CanopyOperationError &&
      typed.payload.kind === 'unavailable' &&
      typed.payload.retry?.kind !== 'never')
  );
}

type StartState = 'started' | 'not_started' | 'unknown';

function startStateOf(
  { disposition }: CoreChatTurnLaunchResult,
  queued: boolean,
): StartState {
  switch (disposition) {
    case 'parked':
      return queued ? 'started' : 'unknown';
    case 'accepted':
    case 'accept_failed':
      return 'started';
    case 'rejected':
    case 'stopped':
      return 'not_started';
    default:
      return 'unknown';
  }
}

function refusedStartState(error: unknown, before: StartState): StartState {
  const typed = typedChatDaemonError(error);
  const details: unknown =
    typed instanceof CanopyOperationError ? typed.payload.details : undefined;
  const field = (name: string): unknown => Reflect.get(Object(details), name);
  if (field('claimState') === undefined)
    return field('reason') === 'receipt_spent' || before === 'unknown'
      ? 'unknown'
      : 'not_started';
  try {
    return refusedClaimRan(typed) ? 'started' : 'not_started';
  } catch {
    return 'unknown';
  }
}

export function runsAppBackgroundWork({
  projectId,
  worktreeId,
  chatId,
}: ChatSendMessageRequest): boolean {
  return chatHasNativeBackgroundWork(projectId, worktreeId, chatId);
}

function daemonRequest(
  message: ChatSendMessageRequest,
): ChatSendMessageRequest {
  const {
    admittedApproval,
    agentSendSetup: _setup,
    automationDispatch: automation,
    automationName: _name,
    packageOverlay: _overlay,
    preserveActiveTab: _tab,
    turnOverride,
    aiCreditsRouting: _credits,
    subscriptionBillingOverride: _subscription,
    ...request
  } = withoutAgentSenderFacts(message);
  void _setup;
  void _name;
  void _overlay;
  void _tab;
  void _credits;
  void _subscription;
  if (automation || request.deferredToolsAllowed === true)
    delete request.pluginSelections;
  return {
    ...request,
    ...(automation
      ? { initiationSource: 'user' as const }
      : turnOverride && { turnOverride }),
    ...(admittedApproval && { approvalMode: admittedApproval.approvalMode }),
  };
}

const isUnserved = (error: unknown): boolean =>
  error instanceof CanopyOperationError &&
  error.payload.kind === 'capability_unavailable';

async function daemonHidesSecretsOfChat(
  message: ChatSendMessageRequest,
  { approvalMode }: PersistedChatTab,
): Promise<boolean> {
  const { projectId, worktreeId, chatId, turnOverride } = message;
  if (!chatId) return false;
  const { readChatAuthorizationFacts } =
    await import('./chat-authorization-facts');
  const recorded = await readChatAuthorizationFacts(
    projectId,
    worktreeId,
    chatId,
  );
  if (!recorded) return false;
  const { executionContext } = recorded;
  const agent = message.executionHarness ?? message.providerType ?? 'codex';
  const chat = { projectId, worktreeId, chatId };
  const [{ daemonHidesSavedSecrets }, { daemonTakesTurnWithSecrets }] =
    await Promise.all([
      import('../agent-secrets/daemon-guard-feed'),
      import('../agent-secrets/daemon-turn-secrets'),
    ]);
  return (
    (await (agent === 'copilot'
      ? daemonHidesSecretsOfCopilotChat(chat)
      : daemonHidesSavedSecrets(chat))) &&
    (await daemonTakesTurnWithSecrets(chat, {
      agent,
      ...(executionContext !== undefined && { executionContext }),
      ...(turnOverride?.approvalMode && {
        askedMode: turnOverride.approvalMode,
      }),
      savedMode: approvalMode,
    }))
  );
}

async function secretsKeepProjectSend(
  message: ChatSendMessageRequest,
  tab: PersistedChatTab,
): Promise<boolean> {
  const { projectId, worktreeId, chatId } = message;
  try {
    const { current, allChats, files, ambient } = await readChatSecretPresence({
      dataRoot: getDataDir(),
      scope: { projectId, worktreeId, chatId },
    });
    const found = [current, allChats, files, ambient];
    if (found.every((state) => state === 'absent')) return false;
    return (
      found.includes('unknown') ||
      !(await daemonHidesSecretsOfChat(message, tab))
    );
  } catch (error) {
    if (saysServiceBusy(error)) throw error;
    logMainProcessWarn(
      `[agent-send] Could not check for saved secrets before a message to chat ${chatId}`,
      error,
    );
    return true;
  }
}

async function secretsKeepInApp(
  message: ChatSendMessageRequest,
  tab: PersistedChatTab,
): Promise<boolean> {
  if (!isCoworkWorkspace(message.projectId))
    return secretsKeepProjectSend(message, tab);
  if (!message.automationDispatch) return false;
  const { savedSecretsKeepInApp } =
    await import('../automations/automation-chat-send');
  try {
    return (await savedSecretsKeepInApp(message)) !== undefined;
  } catch (error) {
    logMainProcessWarn(
      `[agent-send] Could not check for saved secrets before an automation's message to chat ${message.chatId}`,
      error,
    );
    return true;
  }
}

async function usesDefaultPlugins(
  message: ChatSendMessageRequest,
  tab: PersistedChatTab,
): Promise<boolean> {
  if (!chatSurfaceUsesGlobalPluginDefaults(message.projectId)) return false;
  const { resolveEffectiveChatPluginSelections } =
    await import('../plugins/global-plugin-overlay');
  return hasAnySelections(
    await resolveEffectiveChatPluginSelections(
      message.pluginSelections,
      message,
      {
        chatTombstones: tab.disabledGlobalPluginSelections ?? {},
        inheritsProjectDefaults: chatInheritsProjectDefaults(tab),
      },
    ),
  );
}

export function unconfirmedSend(
  { projectId, worktreeId, chatId, userMessageId }: ChatSendMessageRequest,
  commandId: string,
): UnconfirmedAgentSend {
  return { projectId, worktreeId, chatId, userMessageId, commandId };
}

type RoutedMessage = ChatSendMessageRequest & ChatSendRouteFacts;

async function pickedForDaemon(
  request: RoutedMessage,
  givenNoSecrets: boolean,
): Promise<RoutedMessage | 'route' | 'chat_settings'> {
  const { assertDaemonCanRun, withStoredSendSettings } =
    await import('../lib/stored-send-settings');
  try {
    const picked = await withStoredSendSettings({
      ...request,
      [STATES_PAYER]: true,
      [MAY_MISS_PICKS]: true,
      ...(givenNoSecrets && { [GIVEN_NO_SECRETS]: true as const }),
    });
    if (resolveChatSendRoute()(picked) !== 'daemon') return 'route';
    await assertDaemonCanRun(picked);
    return picked;
  } catch (error) {
    if (isUnserved(error) && !saysServiceBusy(error)) return 'chat_settings';
    throw error;
  }
}

const coreDaemonChecksEachTool = (
  { projectId }: ChatSendMessageRequest,
  provider: string | undefined,
): boolean => provider === 'claude' && !isCoworkWorkspace(projectId);

async function ownerKeepsInApp(
  {
    projectId,
    worktreeId,
    chatId = '',
    automationDispatch,
  }: ChatSendMessageRequest,
  model: string | undefined,
): Promise<boolean> {
  try {
    const [
      { readChatAuthorizationFacts },
      { resolveBackgroundWorkspaceContext },
      { organizationTurnKeptBy },
      { readHostedTurnSettings },
    ] = await Promise.all([
      import('./chat-authorization-facts'),
      import('./background-execution-context'),
      import('../canopy-runtime/organization-agent-turn'),
      import('../canopy-runtime/daemon-chat-hosted-turn-settings'),
    ]);
    const chat = await readChatAuthorizationFacts(
      projectId,
      worktreeId,
      chatId,
    );
    if (!chat) return true;
    const owner =
      chat.executionContext ??
      (await resolveBackgroundWorkspaceContext(projectId, worktreeId));
    const owners = [owner, automationDispatch?.executionContext].filter(
      (context) => context !== undefined && context !== 'personal',
    );
    if (owners.length === 0) return false;
    const read = await readHostedTurnSettings({
      projectId,
      worktreeId,
      chatId,
    });
    if (read.status === 'unread' && read.busy) throw chatUnreadWhileBusy();
    if (read.status !== 'read' || read.personalTurn !== true) return true;
    const kept = await Promise.all(
      owners.map((each) => organizationTurnKeptBy(each, model ?? chat.model)),
    );
    return kept.some((reason) => reason !== undefined);
  } catch (error) {
    if (saysServiceBusy(error)) throw error;
    logMainProcessWarn(
      `[agent-send] Could not read whose work chat ${chatId} is`,
      error,
    );
    return true;
  }
}

async function hasProvenAuthor(
  message: ChatSendMessageRequest,
): Promise<boolean> {
  const { isProvenNow } = await import('./schedule-message-daemon-send');
  const automationId = sendingAutomationId(message);
  return (
    automationId !== undefined &&
    (await isProvenNow(automationId, message).catch((error: unknown) => {
      logMainProcessWarn(
        `[agent-send] Could not read the automation behind a message to chat ${message.chatId}`,
        error,
      );
      return false;
    }))
  );
}

function toldToCoreDaemon(
  message: ChatSendMessageRequest,
  request: RoutedMessage,
): ChatSendMessageRequest {
  const { agentSenderProvenance } = message;
  if (!request[SENT_UNATTENDED]?.starterUnread || !agentSenderProvenance)
    return message;
  const { botModeOrigins: _unproven, ...provenance } = agentSenderProvenance;
  void _unproven;
  return { ...message, agentSenderProvenance: provenance };
}

async function automationInMainReason(
  message: ChatSendMessageRequest,
  provider: string | undefined,
  proven: boolean,
): Promise<AgentSendInMainReason | undefined> {
  if (!message.automationDispatch) return undefined;
  if (!agentSendOnWire(message, true).success) return 'automation_details';
  if (
    !proven &&
    !isCoworkWorkspace(message.projectId) &&
    (namesNoBots(message) || !coreDaemonChecksEachTool(message, provider))
  )
    return 'automation_starter';
  const { losesFollowUpWorkInCoreDaemon } =
    await import('../canopy-runtime/daemon-turn-tool-check');
  if (
    coreDaemonChecksEachTool(message, provider) &&
    (await losesFollowUpWorkInCoreDaemon(message))
  )
    return 'automation_follow_up_work';
  return undefined;
}

async function withinChatApprovals(
  request: ChatSendMessageRequest,
  { turnOverride }: ChatSendMessageRequest,
  tab: PersistedChatTab,
): Promise<ChatSendMessageRequest> {
  const asked = turnOverride?.approvalMode;
  if (asked === undefined) return request;
  const { projectId, worktreeId, chatId } = request;
  const saved = await resolvePersistedApprovalMode(
    projectId,
    worktreeId,
    clampToLiveApprovalMode(projectId, worktreeId, chatId, tab.approvalMode),
  );
  return { ...request, approvalMode: narrowApprovalMode(saved, asked) };
}

function asUnattended(
  request: ChatSendMessageRequest,
  message: ChatSendMessageRequest,
  starterUnread: boolean,
): RoutedMessage {
  const { automationDispatch: dispatch, turnOverride } = message;
  if (!dispatch) return request;
  const { packageOverlay, sharedConnectionWrites } = dispatch;
  return {
    ...request,
    [SENT_UNATTENDED]: {
      wholeChat: true,
      ...(starterUnread && { starterUnread }),
      ...(!starterUnread && namesNoBots(message)
        ? { provenSchedule: true as const }
        : sendingAutomationId(message) !== undefined && {
            leavesOutServers: true as const,
          }),
      ...(turnOverride?.pluginSelections && {
        pluginSelections: turnOverride.pluginSelections,
      }),
      ...(packageOverlay && { packageOverlay }),
      ...(sharedConnectionWrites && { sharedConnectionWrites }),
    },
  };
}

function choosesAnotherPayer(
  message: ChatSendMessageRequest,
  tab: PersistedChatTab,
): boolean {
  if (!message.aiCreditsRouting && !message.subscriptionBillingOverride)
    return false;
  const now = Date.now();
  return !sameChatTurnBillingChoice(
    chatTurnBillingChoice(message, now),
    chatTurnBillingChoice(tab, now),
  );
}

const servesAgentTurns = (provider: string | undefined): boolean =>
  provider === 'claude' ||
  provider === 'codex' ||
  usesPersonalTurnHost(provider);

async function daemonRunsCopilot({
  projectId,
  worktreeId,
  chatId,
}: ChatSendMessageRequest): Promise<boolean> {
  if (!chatId) return false;
  const read = await readHostedTurnSettings(
    { projectId, worktreeId, chatId },
    { checkCopilotTurn: true },
  );
  if (read.status === 'unread' && read.busy) throw chatUnreadWhileBusy();
  return (
    read.status !== 'unread' &&
    read.copilotTurn?.kind === 'available' &&
    !copilotHistoryNeedsApp(read)
  );
}

export async function agentSendForDaemon(
  sent: ChatSendMessageRequest,
  tab: PersistedChatTab,
  link = connectAgentSends,
): Promise<RoutedMessage | AgentSendInMainReason> {
  if (!link) return 'no_connection';
  await settleLeftAgentSends();
  if (runsAppBackgroundWork(sent)) return 'background_work';
  const {
    agentMessageOnDefaultAgent,
    agentOfChat,
    appSendKeptBy,
    isHeldInProject,
    sendAsItRuns,
  } = await import('../lib/stored-send-settings');
  const automation = sent.automationDispatch !== undefined;
  const sender = automation ? 'schedule' : 'agent_message';
  const held = isHeldInProject(sender, {
    ...sent,
    botModeOrigins: sent.agentSenderProvenance?.botModeOrigins,
  });
  if (!held && (await secretsKeepInApp(sent, tab))) return 'secrets';
  const message = await agentMessageOnDefaultAgent(sent);
  if (message.turnOverride && !automation) return 'turn_override';
  if (automation && choosesAnotherPayer(message, tab)) return 'billing_choice';
  const runs = await sendAsItRuns(message);
  const provider = runs.executionHarness ?? runs.providerType;
  if (!servesAgentTurns(provider)) return 'provider';
  if (provider === 'copilot' && !(await daemonRunsCopilot(message)))
    return 'copilot';
  const proven = automation && (await hasProvenAuthor(message));
  const keptForAutomation = await automationInMainReason(
    message,
    provider,
    proven,
  );
  const needsProjectStarter =
    keptForAutomation === 'automation_starter' ||
    (keptForAutomation === 'automation_follow_up_work' &&
      !namesNoBots(message));
  if (
    keptForAutomation &&
    (!needsProjectStarter ||
      sendingAutomationId(message) === undefined ||
      !DAEMON_SCHEDULE_AGENTS.has(provider))
  )
    return keptForAutomation;
  const agent = await agentOfChat(message.model, provider, message.projectId);
  if (typeof agent === 'string') return agent;
  const model = agent?.model ?? message.model;
  if (usesPersonalTurnHost(provider) && (await ownerKeepsInApp(message, model)))
    return automation ? 'automation_owner' : 'agent_message_owner';
  const needsApp = automation ? needsGatewayRoute : hasLostGatewayRoute;
  if (needsApp(model)) return 'model';
  const request = asUnattended(
    await withinChatApprovals(daemonRequest(message), message, tab),
    message,
    !proven && namesNoBots(message),
  );
  const told = toldToCoreDaemon(message, request);
  if (
    !carriesOnlyWireFields(request) ||
    (!automation &&
      message.deferredToolsAllowed === false &&
      (await usesDefaultPlugins(message, tab)))
  )
    return 'plugins';
  const { unservedTurnBilling } =
    await import('../canopy-runtime/electron-daemon-owner');
  if (
    provider === 'claude' || provider === 'codex'
      ? await unservedTurnBilling(provider, message, model ?? runs.model ?? '')
      : message.aiCreditsRouting?.active
  )
    return 'billing_route';
  const givenNoSecrets =
    held || isCoworkWorkspace(message.projectId) || !agentMessagesGetSecrets();
  const kept = await appSendKeptBy(sender, {
    ...request,
    ...(givenNoSecrets && { [GIVEN_NO_SECRETS]: true as const }),
    botModeOrigins:
      automation && coreDaemonChecksEachTool(message, provider)
        ? []
        : told.agentSenderProvenance?.botModeOrigins,
  });
  if (kept !== undefined) return kept;
  const routed = await pickedForDaemon(request, givenNoSecrets);
  if (typeof routed === 'string') return routed;
  const picked =
    automation || isCoworkWorkspace(message.projectId)
      ? routed
      : { ...routed, planMode: undefined };
  const { manifest } = await agentSession(link);
  return (manifest.schemaRevisions?.get('core.chat.turn.launch') ?? 1) <
    CORE_CHAT_TURN_LAUNCH_AGENT_TURN_REVISION ||
    (needsProjectStarter &&
      (manifest.schemaRevisions?.get('core.chat.message.send') ?? 1) <
        CORE_CHAT_MESSAGE_SEND_PROJECT_STARTERS_REVISION) ||
    (automation && !servesAutomationMessages(manifest, told))
    ? 'older_service'
    : picked;
}

export function createAgentDaemonSend(
  message: ChatSendMessageRequest,
  request: RoutedMessage,
  attempt: AgentChatSendAttempt,
  {
    commandId,
    beforeSave = (): void => undefined,
    link: connect = connectAgentSends,
  }: {
    readonly commandId: string;
    readonly link?: AgentSendLink;
    readonly beforeSave?: () => void;
  },
): () => Promise<void> {
  const told = toldToCoreDaemon(message, request);
  const agent: DaemonAgentTurn = {
    attempt,
    message: told,
    beforeSave,
    beforeStart: () => revalidateAgentSenderRequest(message),
  };
  const sendOnce = async (): Promise<void> => {
    const turn: { start: StartState } = { start: 'not_started' };
    assertNotSplitLocked(
      message.projectId,
      message.worktreeId,
      'sending a chat message',
    );
    const [
      { findWorkerRoot },
      { chatTurnApprovalRevision, chatTurnPolicyTierRevision },
      { resolveCommittedChatApprovalMode },
    ] = await Promise.all([
      import('../agent-runs/turn-runs'),
      import('../agent-runs/turn-approval-revision'),
      import('../lib/chat-turn-approval-authority'),
    ]);
    const client = await agentSession(connect).catch((error: unknown) => {
      throw typedChatDaemonError(error);
    });
    agent.service = client;
    let failure: unknown;
    const sent = await routeChatSendToDaemon(request, {
      agent,
      caller: () => AGENT_SEND_CALLER,
      send: async (params, options) => {
        try {
          return await sendRepeatingWhileBusy(
            { chatId: params.chatId, messageId: params.messageId },
            () =>
              client.instruction('core.chat.message.send', params, {
                metadata: options.metadata,
              }),
          );
        } catch (error) {
          throw typedChatDaemonError(error);
        }
      },
      writes: {
        launch: async (params, write, signal, metadata) => {
          const ask = async (): Promise<CoreChatTurnLaunchResult> => {
            const session = await agentSession(connect);
            write.markReached();
            write.markDispatched();
            return session.instruction(
              'core.chat.turn.launch',
              {
                ...params,
                revision: CORE_CHAT_TURN_LAUNCH_AGENT_TURN_REVISION,
              },
              { signal, metadata },
            );
          };
          for (const waitMs of [...START_RETRY_MS, undefined])
            try {
              const answer = await ask();
              turn.start = startStateOf(
                answer,
                attempt.acceptance?.disposition === 'queued',
              );
              if (answer.disposition !== 'pending' || waitMs === undefined)
                return answer;
              await delay(waitMs);
            } catch (error) {
              if (!startUnanswered(error)) {
                turn.start = refusedStartState(error, turn.start);
                throw turn.start === 'unknown' && isBusyRefusal(error)
                  ? new CanopyOutcomeUnknownError()
                  : error;
              }
              turn.start = 'unknown';
              if (waitMs === undefined) throw error;
              await delay(waitMs);
              if (attempt.cancelled) throw error;
            }
          throw new CanopyOutcomeUnknownError();
        },
      },
      findWorkerRoot,
      resolveCwd: resolveWorktreeCwd,
      approvalRevision: chatTurnApprovalRevision,
      policyTierRevision: chatTurnPolicyTierRevision,
      committedApprovalMode: resolveCommittedChatApprovalMode,
      unnamedTakesCommittedMode: true,
      onStopped: () => {
        agent.stopPressed = true;
      },
      onPromptHandedOff: (handedOff) => {
        void nameChat(handedOff);
      },
    }).catch((error: unknown) => {
      if (attempt.reached !== 'saved') throw error;
      failure = error;
      return null;
    });
    if (sent === undefined)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'This chat cannot run on the background service yet.',
        details: { reason: 'host_state_unwired' },
        retry: { kind: 'never' },
      });
    if (sent?.withdrawn) {
      await forgetAgentSend(commandId);
      throw new AgentSendWithdrawnError();
    }
    if (sent?.agentSendAcceptance?.disposition === 'queued') {
      attempt.handedOff = true;
      await forgetAgentSend(commandId);
      return;
    }
    if (turn.start === 'started') await forgetAgentSend(commandId);
    else {
      const end = await endAgentSend(unconfirmedSend(message, commandId));
      if (end === 'ended') turn.start = 'not_started';
      if (settlesAgentSend(end)) await forgetAgentSend(commandId);
    }
    if (turn.start === 'not_started')
      throw new AgentTurnNotStartedError(failure);
    if (turn.start === 'unknown') throw new AgentTurnUnconfirmedError(failure);
  };
  return () =>
    whileSendIsWanted(
      {
        assertWanted: () => {
          attempt.assertCurrent();
          beforeSave();
        },
        recheck: () => attempt.recheck(),
      },
      () => withAgentSenderAuthority(told, sendOnce),
    );
}

async function nameChat(request: ChatSendMessageRequest): Promise<void> {
  try {
    const [
      { scheduleDaemonChatTitle },
      { scheduleChatSummary },
      { getRegisteredAppAdvisorSurfaces },
      { resolveInvocationWorkOwner },
      { isCoworkWorkspace },
    ] = await Promise.all([
      import('../canopy-runtime/daemon-chat-initial-title'),
      import('../lib/worktree-chat-turn'),
      import('./chat-service'),
      import('../agents/work-owner'),
      import('../lib/workspace-registry'),
    ]);
    const { projectId, worktreeId } = request;
    scheduleDaemonChatTitle(request, {
      schedule: scheduleChatSummary,
      getWindow: () =>
        getRegisteredAppAdvisorSurfaces()?.getMainWindow() ?? null,
      resolveCwd: resolveWorktreeCwd,
      isCowork: isCoworkWorkspace,
      workOwner: resolveInvocationWorkOwner({ projectId, worktreeId }),
    });
  } catch (error) {
    logMainProcessWarn(
      `[agent-send] Could not name chat ${request.chatId} after its first message`,
      error,
    );
  }
}
