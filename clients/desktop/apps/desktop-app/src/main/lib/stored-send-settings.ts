import {
  isRemovedGatewayOnlyModel,
  needsGatewayRoute,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { BackgroundServiceRefusedBeforeSaveError } from '../agent-runs/background-service-refusal';
import type { UnservedTurnBilling } from '../canopy-runtime/electron-daemon-owner';
import type { LocalComposerPress } from '../canopy-runtime/local-composer-press';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { pluginRefusalDetails } from '@canopy/core-runtime/node/agent/plugin-refusal-details';
import {
  readChatSecretPresence,
  type SecretPresence,
} from '@canopy/core-runtime/node/agent/secrets';
import {
  CREDITS_CANNOT_PAY_MESSAGE,
  gapsWithToolsOff,
  SENT_BY_APP_FIELDS,
  TOOLS_ON_GAPS,
  turnPreparationRefusal,
  owedHistoryNeedsBothSides,
  takesOwedHistory,
  toolsOnUseReason,
  turnCapabilityProvider,
  usesPersonalTurnHost,
  type ToolsOnGaps,
  type ToolsOnMainReason,
} from '@canopy/core-runtime/node/agent/tools-on-turns';
import {
  hasAnySelections,
  isAgentModel,
  PIPELINE_EDITOR_PROJECT_ID,
  resolveModelAlias,
  type ChatModel,
  type ChatSendMessageRequest,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  chatInheritsProjectDefaults,
  chatSurfaceUsesGlobalPluginDefaults,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  emptyPluginSelections,
  mergeChatPluginSelections,
  normalizePluginSelections,
} from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  canopyJsonValueSchemaWithin,
  chatTurnBillingChoice,
  CORE_CHAT_HOSTED_TURN_BASE_FIELDS,
  CORE_CHAT_MESSAGE_SEND_PROJECT_STARTERS_REVISION,
  CORE_CHAT_MESSAGE_SEND_SCHEDULE_SERVERS_REVISION,
  sameChatTurnBillingChoice,
  type CanopyJsonValue,
  type CoreChatCoworkStarter,
  type WorkerAgentHarness,
} from '@canopy/protocol/canopy-core';
import { isAntigravityModel } from '@canopy/protocol/models';
import { isOllamaModel } from '@canopy/execution-engine/model-catalog';
import { stableStringify } from '@canopy/protocol/plans';
import { FAILED_TURN_RETRY_PREFIX } from '@canopy/protocol/remote-control';
import { isOwnPick } from '@canopy/protocol/skipped-picks';
import { helperNoBillingSourceMessage } from '@canopy/desktop-shared/helper-no-billing-source-message';
import {
  billedProviderFor,
  effectiveTabAiCreditsRouting,
} from '../agents/effective-ai-credits-routing';
import {
  agentRunsAs,
  type AgentRunsAs,
  type AgentStaysInApp,
} from '../canopy-runtime/agent-chat-route';
import {
  coreDaemonMayRunModel,
  DEFAULT_MOVED,
  GIVEN_NO_SECRETS,
  hasOwnDispatcher,
  isBotHandOff,
  MAY_MISS_PICKS,
  isMainOnlyChat,
  isMainOnlyChatModel,
  matchesTurnModel,
  isPersonsMessage,
  modelPicksRoute,
  OFFERED_SEED,
  PICKED_ROUTE,
  runsLocalModel,
  senderOf,
  STATES_PAYER,
  SENT_AS,
  SENT_BY_DEVICE,
  SENT_UNATTENDED,
  staysInMain,
  toolsOnMainReason,
  type ChatSenderFacts,
  type ChatSendRouteFacts,
  type OfferedSeed,
} from '../canopy-runtime/chat-send-route-facts';
import { copilotHistoryNeedsApp } from '../canopy-runtime/copilot-owed-history';
import { daemonHidesCopilotSecrets } from '../canopy-runtime/copilot-saved-secrets';
import type {
  HostedTurnField,
  HostedTurnSettings,
} from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import {
  isServiceBusy,
  SERVICE_BUSY_SEND_MESSAGE,
} from '../canopy-runtime/service-overload-repeat';
import { withoutForkFields } from '../canopy-runtime/chat-send-wire-fields';
import { keptByServiceLogins } from '../canopy-runtime/daemon-login-kind';
import { chatTabFieldUnread } from '../canopy-runtime/daemon-chat-tab-fields';
import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  carriesHostFacts,
  carriesOnlyWireFields,
} from '../canopy-runtime/chat-send-wire-fields';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import {
  mainHostedServesOwedHistory,
  mainHostedTurnsAvailable,
  mainHostedTurnFor,
  isMainHostedPromptSent,
  runningMainHostedTurn,
  unsentMainHostedPrompt,
} from '../canopy-runtime/daemon-chat-provider-event-route';
import { coreDaemonAppliesChatRules } from './chat-rule-agents';
import {
  atStage,
  chatUnread,
  chatUnreadWhileBusy,
  deviceHandOffRefusal,
  noteRoute,
  refusalFor,
  routeNoteOf,
  takeRouteNote,
  type RefusalStage,
  type RoutePick,
} from './chat-send-refusals';
import {
  namesResumeAccount,
  ownRetryForDaemon,
} from '../canopy-runtime/own-usage-resume';
import {
  daemonSendsOlderThan,
  variablesKeptBy,
} from '../canopy-runtime/settings-agent-variables';
import { logMainProcessWarn } from './main-process-logging';
import {
  APP_SENDER_GAPS,
  coworkStarterOf,
  isHeldToItsBots,
  isKnownStarter,
  leavesPlanToChat,
  projectStarterRevision,
  runsUnattended,
  startChoiceKeptBy,
  statesToolsInCoreDaemon,
  type AppSender,
  type AppSendMainReason,
} from './app-sender-gaps';
import { getDataDir } from './paths';
import { SERVICE_AWAY_KINDS } from './rebase-resolution-launch-error';
import { getWorkspaceType, isCoworkWorkspace } from './workspace-registry';
import { instructionSavesSettled } from './instruction-saves';
import { copilotCreditsRefusal } from './copilot-credits-refusal';
import { copilotTurnUnavailableMessage } from './copilot-turn-unavailable';
import { MessageRefusedBeforeSaveError } from './message-refusal';
import { resolveFreshPinHarness } from '../models/fresh-pin-harness';
import { untilAborted } from './until-aborted';

type StoredSendFields = Pick<
  ChatSendMessageRequest,
  | 'projectId'
  | 'worktreeId'
  | 'chatId'
  | 'providerType'
  | 'executionHarness'
  | 'initiationSource'
  | 'deferredToolsAllowed'
  | 'startFreshSession'
  | 'sdkSessionId'
  | 'globalInstructionsSnapshot'
  | 'codexReconstructionSeedId'
  | 'claudeForkSession'
  | 'claudeForkResumeAt'
  | 'claudeForkStartsFresh'
  | 'claudeForkToolResults'
  | 'pluginSelections'
  | 'selectedRepoId'
  | 'codexProposalMode'
  | 'aiCreditsRouting'
  | 'subscriptionBillingOverride'
  | 'pendingSystemInstructions'
  | 'userMessageId'
  | 'autoResume'
  | 'watcherFired'
  | 'managedDelegationDeliveryId'
> &
  Partial<
    Pick<
      ChatSendMessageRequest,
      | 'remoteInput'
      | 'model'
      | 'hiddenContext'
      | 'agentSent'
      | 'resumesInterruptedTurn'
    >
  > &
  OfferedSeed;
type NewSessionChoice = { startsNewSession?: true };
type ReadSettings = Extract<HostedTurnSettings, { status: 'read' }>;
type RoutedSend = StoredSendFields &
  ChatSendRouteFacts &
  ChatSenderFacts &
  Partial<
    Pick<
      ChatSendMessageRequest,
      | 'planMode'
      | 'activePlan'
      | 'model'
      | 'modelConfig'
      | 'thinkingLevel'
      | 'codexFastModeEnabled'
      | 'interfaceMode'
      | 'attachmentPaths'
      | 'fileReferences'
      | 'billing'
      | 'approvalMode'
      | 'writtenByPerson'
      | 'asyncQuestionId'
    >
  >;

export const SERVICE_ANSWER_WAIT = { everyMs: 500, limitMs: 10_000 };

const SESSION_FIELDS: ReadonlySet<HostedTurnField> = new Set([
  'providerType',
  'sdkSessionId',
  'globalInstructionsSnapshot',
  'codexReconstructionSeedId',
  'providerSwitchSeedPending',
  'forkedFrom',
  'claudeForkSessionOnNextSend',
]);

function sessionUnread(stage: RefusalStage): Error {
  return atStage(
    new CanopyOperationError({
      kind: 'capability_unavailable',
      message:
        "This chat's earlier messages cannot be carried into a new session yet.",
      details: { reason: 'history_owed' },
      retry: { kind: 'never' },
    }),
    stage,
  );
}

function assertToolsPermissionReadable({ unreadable }: ReadSettings): void {
  if (unreadable.includes('deferredToolsAllowed'))
    throw chatTabFieldUnread('deferredToolsAllowed');
}

function sessionRefusal(
  { unreadable }: ReadSettings,
  stage: RefusalStage,
): Error | undefined {
  return unreadable.some((field) => SESSION_FIELDS.has(field))
    ? sessionUnread(stage)
    : undefined;
}

function runsInMultiRepo({ projectId }: StoredSendFields): boolean {
  return getWorkspaceType(projectId) === 'multi-repo';
}

const serviceWasAway = (read: HostedTurnSettings): boolean =>
  read.status === 'unread' && SERVICE_AWAY_KINDS.has(read.kind);

const serviceWasBusy = (read: HostedTurnSettings): boolean =>
  read.status === 'unread' && read.busy === true;

function folderRefusal(
  send: StoredSendFields,
  read: HostedTurnSettings,
  stage: RefusalStage,
): Error | undefined {
  if (send.selectedRepoId !== undefined || read.status === 'missing')
    return undefined;
  return (
    read.status === 'read'
      ? read.unreadable.includes('selectedRepoId')
      : runsInMultiRepo(send)
  )
    ? chatUnread(stage, serviceWasAway(read), serviceWasBusy(read))
    : undefined;
}

const startsAfreshUnread = (send: StoredSendFields): boolean =>
  send.deferredToolsAllowed === false &&
  send.sdkSessionId === undefined &&
  send.codexReconstructionSeedId === undefined &&
  send.claudeForkStartsFresh !== true;

interface AskedFor {
  readonly sender?: AppSender;
  readonly startedBy?: CoreChatCoworkStarter;
}

function askedFor(
  sender: AppSender | undefined,
  send: Parameters<typeof isKnownStarter>[1] & Pick<RoutedSend, 'projectId'>,
): AskedFor {
  const startedBy =
    sender && isCoworkWorkspace(send.projectId)
      ? coworkStarterOf(sender, send)
      : undefined;
  return { ...(sender && { sender }), ...(startedBy && { startedBy }) };
}

async function readStored(
  send: Pick<StoredSendFields, 'projectId' | 'worktreeId' | 'chatId'> &
    Partial<Pick<RoutedSend, 'providerType' | 'executionHarness'>> &
    Pick<ChatSendRouteFacts, typeof GIVEN_NO_SECRETS>,
  { sender, startedBy }: AskedFor = {},
): Promise<HostedTurnSettings> {
  const { readHostedTurnSettings } =
    await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
  const agent = send.executionHarness ?? send.providerType ?? null;
  const mayContinueCopilotChat = agent === null || agent === 'copilot';
  const copilot = mayContinueCopilotChat
    ? { checkCopilotTurn: true as const }
    : undefined;
  if (isCoworkWorkspace(send.projectId))
    return readHostedTurnSettings(send, {
      coworkTurn: {
        agent,
        ...(startedBy && { startedBy }),
        ...((sender === 'schedule' ||
          (!startedBy && isGivenNoSecrets(sender, send))) && {
          unattended: true,
        }),
      },
      ...copilot,
    });
  return copilot
    ? readHostedTurnSettings(send, copilot)
    : readHostedTurnSettings(send);
}

async function readOnceServiceAnswers(
  send: Parameters<typeof readStored>[0],
  asked: AskedFor,
): Promise<HostedTurnSettings> {
  const until = Date.now() + SERVICE_ANSWER_WAIT.limitMs;
  let read = await readStored(send, asked);
  while (serviceWasAway(read) && Date.now() < until) {
    await new Promise((resolve) =>
      setTimeout(resolve, SERVICE_ANSWER_WAIT.everyMs),
    );
    read = await readStored(send, asked);
  }
  return read;
}

export function toolsAllowed(
  send: Pick<StoredSendFields, 'deferredToolsAllowed'>,
  { stored, unreadable }: ReadSettings,
): boolean | undefined {
  return stored.deferredToolsAllowed === false ||
    unreadable.includes('deferredToolsAllowed')
    ? false
    : (send.deferredToolsAllowed ?? stored.deferredToolsAllowed);
}

export function withoutDismissedSession<T extends StoredSendFields>(
  request: T,
): T {
  if (!request.startFreshSession) return request;
  const next = { ...request };
  delete next.sdkSessionId;
  if (
    next[OFFERED_SEED] === undefined ||
    next[OFFERED_SEED] !== next.codexReconstructionSeedId
  )
    delete next.codexReconstructionSeedId;
  delete next.globalInstructionsSnapshot;
  delete next.claudeForkSession;
  delete next.claudeForkResumeAt;
  delete next.claudeForkToolResults;
  return next;
}

function freshHistory(
  send: StoredSendFields & NewSessionChoice,
  { stored, answered, unreadable }: ReadSettings,
): Partial<StoredSendFields> {
  return send.startFreshSession === true &&
    send.startsNewSession !== true &&
    send.claudeForkStartsFresh !== true &&
    send.codexReconstructionSeedId === undefined &&
    stored.codexReconstructionSeedId !== undefined &&
    stored.sdkSessionId === undefined &&
    answered.includes('sdkSessionId') &&
    !unreadable.includes('sdkSessionId')
    ? { codexReconstructionSeedId: stored.codexReconstructionSeedId }
    : {};
}

function storedContinuation(
  send: StoredSendFields & NewSessionChoice,
  read: ReadSettings,
  namedByWindow: boolean,
): Partial<StoredSendFields> {
  const { stored, answered } = read;
  if (
    send.providerType !== undefined &&
    stored.providerType !== undefined &&
    send.providerType !== stored.providerType
  )
    return {};
  if (
    send.startFreshSession === true ||
    send.startsNewSession === true ||
    send.claudeForkStartsFresh === true
  )
    return freshHistory(send, read);
  if (
    read.legacyForkProjection &&
    stored.forkedFrom?.modelContext === 'fresh' &&
    !stored.forkedFrom.continuedFromProvider &&
    stored.sdkSessionId === undefined &&
    !read.unreadable.includes('sdkSessionId') &&
    send.providerType === 'claude' &&
    send.sdkSessionId &&
    send.claudeForkSession &&
    send.claudeForkResumeAt &&
    send.claudeForkToolResults?.length
  )
    return {};
  if (
    send.sdkSessionId !== undefined &&
    send.sdkSessionId !== stored.sdkSessionId &&
    (stored.sdkSessionId !== undefined ||
      (namedByWindow && answered.includes('sdkSessionId')))
  )
    return {
      sdkSessionId: stored.sdkSessionId,
      codexReconstructionSeedId: stored.codexReconstructionSeedId,
      globalInstructionsSnapshot: undefined,
      claudeForkSession: undefined,
      claudeForkResumeAt: undefined,
      claudeForkToolResults: undefined,
    };
  const sdkSessionId = send.sdkSessionId ?? stored.sdkSessionId;
  const codexReconstructionSeedId =
    send.codexReconstructionSeedId ?? stored.codexReconstructionSeedId;
  return {
    ...(sdkSessionId === undefined ? {} : { sdkSessionId }),
    ...(codexReconstructionSeedId === undefined
      ? {}
      : { codexReconstructionSeedId }),
  };
}

function withStoredPlace<T extends StoredSendFields & NewSessionChoice>(
  send: T,
  read: ReadSettings,
  namedByWindow = false,
): T {
  const selectedRepoId = send.selectedRepoId ?? read.stored.selectedRepoId;
  return {
    ...send,
    ...storedContinuation(send, read, namedByWindow),
    ...(selectedRepoId === undefined ? {} : { selectedRepoId }),
  };
}

function withRouteSettings<T extends StoredSendFields & NewSessionChoice>(
  send: T,
  read: ReadSettings,
  namedByWindow = false,
): T {
  const deferredToolsAllowed = toolsAllowed(send, read);
  return {
    ...withStoredPlace(send, read, namedByWindow),
    ...(deferredToolsAllowed === undefined ? {} : { deferredToolsAllowed }),
  };
}

function withWayOut(
  what: string,
  toolsOn = "Turn the chat's tools on, then send again.",
  otherwise?: string,
): string {
  const way = mainHostedTurnsAvailable() ? toolsOn : otherwise;
  return way === undefined ? what : `${what} ${way}`;
}

function historyOwed(canGoBack: boolean): Error {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: canGoBack
      ? 'core.chat.send.historyOwedUntilBack'
      : 'core.chat.send.historyOwed',
    message: withWayOut(
      "This chat's earlier messages cannot be carried to its new agent while its tools are off.",
      canGoBack
        ? 'Turn its tools on, or switch back to the earlier agent.'
        : 'Turn its tools on, then send again.',
      canGoBack
        ? 'Switch back to the earlier agent, then send again.'
        : undefined,
    ),
    details: { reason: 'history_owed', effects: 'none' },
    retry: { kind: 'never' },
  });
}

function toolsOffRefusal(message: string): Error {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason: 'host_state_unwired', effects: 'none' },
    retry: { kind: 'never' },
  });
}

export const persistentEffortRefusal = (): Error =>
  toolsOffRefusal(
    "Persistent effort cannot be used while this chat's tools are off. Choose another effort level, then send again.",
  );

const runsWithWholeChat = (send: ChatSendRouteFacts): boolean =>
  send[SENT_UNATTENDED]?.wholeChat === true;

const appliesChatRules = (
  send: StoredSendFields,
  provider: string | undefined,
  stored: ReadSettings['stored'] | undefined,
): boolean =>
  coreDaemonAppliesChatRules(provider, stored?.sessionApprovalRules ?? [], {
    ...send,
    providerType: send.providerType ?? stored?.providerType,
  });

const daemonBringsHistory = (
  agent: string | undefined,
  read: HostedTurnSettings,
): boolean =>
  takesOwedHistory(agent) &&
  (agent !== 'copilot' || !copilotHistoryNeedsApp(read));

const bringsEarlierMessages = (
  send: Pick<StoredSendFields, 'projectId'> & ChatSendRouteFacts,
  agent: string | undefined,
  read: HostedTurnSettings,
): boolean =>
  daemonBringsHistory(agent, read) &&
  (runsWithWholeChat(send) || isCoworkWorkspace(send.projectId));

function daemonRefusal(
  send: StoredSendFields,
  read: HostedTurnSettings,
  {
    appliesStoredRules = false,
    bot = false,
    allowsHistory = false,
  }: {
    readonly appliesStoredRules?: boolean;
    readonly bot?: boolean;
    readonly allowsHistory?: boolean;
  } = {},
): Error | undefined {
  if (!bot && isMainOnlyChat(send))
    return toolsOffRefusal(
      'This chat cannot run on the background service yet.',
    );
  if (read.status !== 'read') return undefined;
  const { stored, unreadable } = read;
  if (unreadable.includes('providerSwitchSeedPending'))
    return sessionUnread('before_save');
  if (bot && unreadable.includes('sessionApprovalRules')) return chatUnread();
  if (!bot && !allowsHistory && stored.providerSwitchSeedPending === true)
    return historyOwed(read.switchBackSettlesHistory === true);
  if (
    unreadable.includes('sessionApprovalRules') ||
    (!appliesStoredRules && (stored.sessionApprovalRules?.length ?? 0) > 0)
  )
    return toolsOffRefusal(
      withWayOut(
        'This chat has its own approval rules, which cannot be used while its tools are off.',
      ),
    );
  if (send.deferredToolsAllowed === false && !runsWithWholeChat(send)) {
    const plugins = send.pluginSelections ?? stored.pluginSelections;
    if (plugins && hasAnySelections(plugins))
      return toolsOffRefusal(
        withWayOut(
          "This chat's plugins cannot be used while its tools are off.",
        ),
      );
    if (
      send.pluginSelections === undefined &&
      unreadable.includes('pluginSelections')
    )
      return chatUnread();
  }
  return undefined;
}

const isTypedHere = (send: RoutedSend): boolean =>
  isPersonsMessage(send) && !send[SENT_BY_DEVICE] && !send.remoteInput;

const agentOf = (
  send: RoutedSend,
  { stored }: ReadSettings,
): string | undefined =>
  send.executionHarness ?? send.providerType ?? stored.providerType;

function isLocalNativeSend(send: RoutedSend, read: ReadSettings): boolean {
  const agent = agentOf(send, read);
  return (agent === 'claude' || agent === 'codex') && isTypedHere(send);
}

const bringsOwedHistory = (send: RoutedSend, read: ReadSettings): boolean =>
  daemonBringsHistory(agentOf(send, read), read) && isTypedHere(send);

export const cursorForkGetsHistoryTwice = (
  agent: string,
  stored: ReadSettings['stored'] | undefined,
): boolean =>
  agent === 'cursor' &&
  stored?.providerSwitchSeedPending === true &&
  stored.forkedFrom !== undefined &&
  !stored.forkedFrom.continuedFromProvider;

function historyRefusal(
  send: RoutedSend,
  read: HostedTurnSettings,
  route: RoutePick['route'],
): Error | undefined {
  return read.status === 'read' &&
    read.stored.providerSwitchSeedPending === true &&
    (route === 'daemon'
      ? !bringsOwedHistory(send, read) &&
        !bringsEarlierMessages(send, agentOf(send, read), read)
      : !mainHostedServesOwedHistory())
    ? historyOwed(read.switchBackSettlesHistory === true)
    : undefined;
}

function isTypedWithToolsOff(send: RoutedSend): boolean {
  return (
    send.deferredToolsAllowed === false &&
    isPersonsMessage(send) &&
    !hasOwnDispatcher(send) &&
    !isMainOnlyChat(send)
  );
}

function needsDaemonTurn(send: RoutedSend): boolean {
  return isTypedWithToolsOff(send) && !mainHostedTurnsAvailable();
}

interface PicksFaults {
  plugins: readonly string[];
  reasons: readonly string[];
}

async function savedSourceOf(
  { projectId, worktreeId, chatId }: RoutedSend,
  messageId: string,
): Promise<string | undefined> {
  const { readMainHostedChatTail } =
    await import('../services/main-hosted-host-chat');
  const messages = await untilAborted(
    readMainHostedChatTail({ projectId, worktreeId, chatId }),
    AbortSignal.timeout(ROUTE_ROW_READ_MS),
  );
  return messages.find(({ id }) => id === messageId)?.userMessageSource;
}

async function notePicksRefused(
  send: RoutedSend,
  picks: ChatSendMessageRequest['pluginSelections'],
  faults: PicksFaults,
): Promise<void> {
  const { projectId, worktreeId, chatId, userMessageId } = send;
  const { sentBy, resumes } = senderOf(send);
  const resumedSavedAs =
    resumes === undefined
      ? undefined
      : await savedSourceOf(send, resumes).catch(() => 'unread');
  logMainProcessWarn(
    "[chat] A message can't run with its chat's skills or plugins",
    pluginRefusalDetails({
      projectId,
      worktreeId,
      chatId,
      messageId: userMessageId,
      sentBy,
      resumes,
      resumedSavedAs,
      picks: picks?.pluginRefs,
      ...faults,
    }),
  );
}

const TOOLS_ON_PICKS_MS = 8_000;
const TOOLS_ON_PICKS_MAX = 262_144;

async function picksNotReady(
  send: RoutedSend,
  stored: ReadSettings['stored'] | undefined,
  agent: string,
): Promise<ToolsOnMainReason | undefined> {
  const faults: PicksFaults = { plugins: [], reasons: [] };
  const kept = await picksKeptBy(send, stored, agent, faults);
  if (kept === 'picks_not_ready')
    void notePicksRefused(
      send,
      send[SENT_UNATTENDED]?.pluginSelections ??
        send.pluginSelections ??
        stored?.pluginSelections,
      faults,
    );
  return kept;
}

async function picksKeptBy(
  send: RoutedSend,
  stored: ReadSettings['stored'] | undefined,
  agent: string,
  faults: PicksFaults,
): Promise<ToolsOnMainReason | undefined> {
  const provider = turnCapabilityProvider(agent);
  if (!provider) {
    faults.reasons = ["This chat's agent can't be given skills or plugins."];
    return 'picks_not_ready';
  }
  const asJson = (value: unknown): CanopyJsonValue | undefined =>
    value === undefined
      ? undefined
      : canopyJsonValueSchemaWithin(TOOLS_ON_PICKS_MAX).parse(
          JSON.parse(JSON.stringify(value)),
        );
  try {
    const { capabilitiesForDaemonTurn } =
      await import('../canopy-runtime/daemon-turn-capabilities');
    const limit = AbortSignal.timeout(TOOLS_ON_PICKS_MS);
    const firstMessageProvider =
      !stored &&
      agent === 'claude' &&
      send.providerType === 'claude' &&
      (!send.model ||
        (!isOllamaModel(send.model) && !isAntigravityModel(send.model)))
        ? 'claude'
        : undefined;
    const unattended = send[SENT_UNATTENDED];
    const mayMissPicks =
      (send[MAY_MISS_PICKS] ??
        unattended?.provenSchedule ??
        unattended?.leavesOutServers) === true &&
      !isBotProjectId(send.projectId);
    const runsWithoutMissing = async (): Promise<boolean> =>
      mayMissPicks &&
      (
        await import('../canopy-runtime/electron-daemon-owner')
      ).coreDaemonLeavesOutPicks();
    const automation = unattended && {
      ...(unattended.packageOverlay !== undefined && {
        packageOverlay: asJson(unattended.packageOverlay),
      }),
      ...(unattended.sharedConnectionWrites && {
        sharedConnectionWrites: unattended.sharedConnectionWrites,
      }),
    };
    const requestFor = (
      asked: typeof provider,
    ): Parameters<typeof capabilitiesForDaemonTurn>[0] => ({
      kind: 'owner.turn.capabilities',
      projectId: send.projectId,
      worktreeId: send.worktreeId,
      chatId: send.chatId,
      provider: asked,
      selections: asJson(
        unattended?.pluginSelections ??
          send.pluginSelections ??
          stored?.pluginSelections,
      ),
      turnedOff: asJson(stored?.disabledGlobalPluginSelections),
      inheritsProjectDefaults: chatInheritsProjectDefaults(stored),
      ...(automation && Object.keys(automation).length > 0 && { automation }),
    });
    const capabilitiesFor = async (
      asked: typeof provider,
    ): ReturnType<typeof capabilitiesForDaemonTurn> => {
      const noteUnprepared = (plugins: readonly string[]): void => {
        faults.plugins = plugins;
      };
      const found = await untilAborted(
        capabilitiesForDaemonTurn(
          requestFor(asked),
          limit,
          undefined,
          false,
          firstMessageProvider,
          true,
          noteUnprepared,
        ),
        limit,
      );
      if (found.unprepared.length === 0) return found;
      const [{ withTurnMcpCheck }, { resolveWorktreeCwd }] = await Promise.all([
        import('../canopy-runtime/electron-daemon-owner'),
        import('./resolve-worktree'),
      ]);
      const cwd = resolveWorktreeCwd(
        send.projectId,
        send.worktreeId,
        send.selectedRepoId ?? stored?.selectedRepoId,
      );
      faults.plugins = [];
      const leavesOut = await runsWithoutMissing();
      return untilAborted(
        withTurnMcpCheck((leaseId, leases) =>
          capabilitiesForDaemonTurn(
            {
              ...requestFor(asked),
              mcp: { leaseId, cwd, attended: unattended === undefined },
            },
            limit,
            leases,
            false,
            firstMessageProvider,
            true,
            noteUnprepared,
            send.agentSent === undefined &&
              send.watcherFired === undefined &&
              (send.writtenByPerson === true ||
                send.remoteInput === true ||
                send.asyncQuestionId !== undefined ||
                send.userMessageId.startsWith(`${FAILED_TURN_RETRY_PREFIX}-`)),
            leavesOut,
          ),
        ),
        limit,
      );
    };
    const own = await capabilitiesFor(provider);
    const leavesOutServers =
      unattended?.leavesOutServers === true &&
      !isBotProjectId(send.projectId) &&
      send.projectId !== PIPELINE_EDITOR_PROJECT_ID;
    const plans = send.planMode ?? stored?.planMode;
    if (
      agent === 'codex' &&
      unattended &&
      (own.mcpServers?.length ?? 0) > 0 &&
      (leavesOutServers
        ? isCoworkWorkspace(send.projectId) &&
          (await daemonSendsOlderThan(
            CORE_CHAT_MESSAGE_SEND_PROJECT_STARTERS_REVISION,
          ))
        : !unattended.provenSchedule ||
          (await daemonSendsOlderThan(
            CORE_CHAT_MESSAGE_SEND_SCHEDULE_SERVERS_REVISION,
          )))
    ) {
      if (leavesOutServers && plans) return 'plan_mode';
      faults.reasons = [
        "No person sent this message, so Codex can't be given its MCP servers.",
      ];
      return 'picks_not_ready';
    }
    if (
      plans &&
      provider === 'codex' &&
      !leavesOutServers &&
      (own.mcpServers?.length ?? 0) > 0
    )
      return 'plan_mode';
    const { unprepared, skippedPicks = [] } = own;
    const ownMissing =
      unattended !== undefined && !unattended.resumes
        ? skippedPicks.filter(isOwnPick)
        : [];
    const missesGranted =
      ownMissing.length > 0 && (await runsWithoutMissing()) ? [] : ownMissing;
    faults.reasons = [
      ...unprepared,
      ...missesGranted.map(({ reason }) => reason),
    ];
    return faults.reasons.length > 0 ? 'picks_not_ready' : undefined;
  } catch (error) {
    logMainProcessWarn(
      "[chat] Couldn't check whether core-daemon can use a chat's skills and plugins",
      error,
    );
    faults.reasons = ["The app couldn't check this chat's skills and plugins."];
    return 'picks_not_ready';
  }
}

async function secretsForTurn({
  projectId,
  worktreeId,
  chatId,
}: RoutedSend): Promise<SecretPresence> {
  try {
    const { current, allChats, files, ambient } = await untilAborted(
      readChatSecretPresence({
        dataRoot: getDataDir(),
        scope: { projectId, worktreeId, chatId },
      }),
      AbortSignal.timeout(ROUTE_ROW_READ_MS),
    );
    const found = [current, allChats, files, ambient];
    return (
      (['unknown', 'present'] as const).find((each) => found.includes(each)) ??
      'absent'
    );
  } catch (error) {
    logMainProcessWarn(
      "[chat] Couldn't check for saved secrets before a send",
      error,
    );
    return 'unknown';
  }
}

const statesBilling = (send: RoutedSend): boolean =>
  send.billing?.from === 'composer' || send[STATES_PAYER] === true;

async function paysOnlyInApp(
  send: RoutedSend,
  agent: 'claude' | 'codex',
  model: string | undefined,
): Promise<boolean | 'credits_cannot_pay' | 'codex_settings_unread'> {
  const { unservedTurnBilling } =
    await import('../canopy-runtime/electron-daemon-owner');
  const read = (): Promise<UnservedTurnBilling | undefined> =>
    unservedTurnBilling(
      agent,
      { ...send, ownSignInOnly: !statesBilling(send) },
      model ?? '',
    );
  try {
    const unserved = await read().catch(read);
    if (unserved === 'credits_cannot_pay') return unserved;
    return (
      unserved !== undefined ||
      (await appGivesTheTextBackSignedOut(send, agent, model))
    );
  } catch (error) {
    const name = error instanceof Error ? error.name : 'unknown';
    logMainProcessWarn(
      "[chat] Couldn't check who pays for a message, so it stays in the app",
      { error: name },
    );
    return name !== 'CodexSettingsUnreadError' || 'codex_settings_unread';
  }
}

async function appGivesTheTextBackSignedOut(
  send: RoutedSend,
  agent: 'claude' | 'codex',
  model: string | undefined,
): Promise<boolean> {
  if (runsLocalModel(model)) return false;
  const { isNoBillingSourceRefusalCached } =
    await import('../agents/no-billing-source-refusal');
  if (!isNoBillingSourceRefusalCached({ ...send, model }, agent)) return false;
  const { isProviderNativelyAuthenticatedBeforeRefusal } =
    await import('../auth/provider-auth-state');
  return !(await isProviderNativelyAuthenticatedBeforeRefusal(
    agent,
    'chat-send-route',
  ));
}

async function signedOutRefusal(
  send: RoutedSend,
  read: HostedTurnSettings,
): Promise<string | undefined> {
  const agent = agentNamedBy(send, read);
  if (agent !== 'claude' && agent !== 'codex') return undefined;
  const stored = read.status === 'read' ? read.stored : undefined;
  if (send.providerType === 'ollama' || stored?.providerType === 'ollama')
    return undefined;
  const model =
    send.model ?? (await readChatModel(send, read).catch(() => undefined));
  if (model && isOllamaModel(model)) return undefined;
  return (await appGivesTheTextBackSignedOut(
    withStoredPayer(send, stored),
    agent,
    model,
  ))
    ? helperNoBillingSourceMessage(agent)
    : undefined;
}

export async function agentOfChat(
  model: string | undefined,
  provider: string | undefined,
  projectId: string,
): Promise<AgentRunsAs | AgentStaysInApp | undefined> {
  return model && isAgentModel(model)
    ? untilAborted(
        agentRunsAs(model, provider, projectId),
        AbortSignal.timeout(TOOLS_ON_PICKS_MS),
      ).catch(() => 'agent_unavailable' as const)
    : undefined;
}

const choosesCredits = (
  send: RoutedSend,
  stored: ReadSettings['stored'] | undefined,
): boolean =>
  effectiveTabAiCreditsRouting(
    stored?.aiCreditsRouting ?? send.aiCreditsRouting,
    undefined,
  )?.active === true;

function hasTurnBillingChoice(
  stored: ReadSettings['stored'] | undefined,
): boolean {
  return Boolean(
    stored?.aiCreditsRouting?.active || stored?.subscriptionBillingOverride,
  );
}

function withStoredPayer(
  send: RoutedSend,
  stored: ReadSettings['stored'] | undefined,
): RoutedSend {
  return stored?.aiCreditsRouting?.active || stored?.subscriptionBillingOverride
    ? {
        ...send,
        aiCreditsRouting: stored.aiCreditsRouting,
        subscriptionBillingOverride: stored.subscriptionBillingOverride,
      }
    : send;
}

function creditsRefusal(
  send: RoutedSend,
  read: HostedTurnSettings,
): Error | undefined {
  const stored = read.status === 'read' ? read.stored : undefined;
  const windowNamesPayer = send.billing?.from === 'composer';
  return copilotCreditsRefusal(
    send.executionHarness ?? send.providerType ?? stored?.providerType,
    windowNamesPayer
      ? send.aiCreditsRouting
      : (send.aiCreditsRouting ?? stored?.aiCreditsRouting),
  );
}

async function isPaidInApp(
  send: RoutedSend,
  read: HostedTurnSettings,
  agent: string,
  model: string | undefined,
): ReturnType<typeof paysOnlyInApp> {
  const stored = read.status === 'read' ? read.stored : undefined;
  return agent === 'claude' || agent === 'codex'
    ? paysOnlyInApp(withStoredPayer(send, stored), agent, model)
    : ((read.status !== 'read' || read.personalTurn !== true) &&
        choosesCredits(send, stored)) ||
        needsGatewayRoute(model);
}

const mayBorrowClaudeLogin = (
  send: RoutedSend,
  agent: string | undefined,
  model: string | undefined,
  storedProvider: string | undefined,
): boolean =>
  agent === 'claude' &&
  send.providerType !== 'ollama' &&
  storedProvider !== 'ollama' &&
  (!model || !isOllamaModel(model));

async function appHoldsWork({
  projectId,
  worktreeId,
  chatId,
}: RoutedSend): Promise<boolean> {
  const { chatHasNativeBackgroundWork } =
    await import('@canopy/core-runtime/node/agent/session');
  return chatHasNativeBackgroundWork(projectId, worktreeId, chatId);
}

const daemonCheckedCoworkSecrets = (
  send: RoutedSend,
  read: HostedTurnSettings,
): boolean =>
  isCoworkWorkspace(send.projectId) &&
  read.status === 'read' &&
  read.coworkTurnHost === 'worker' &&
  isLocalNativeSend(send, read);

const isGivenNoSecrets = (
  sender: AppSender | undefined,
  {
    projectId,
    [GIVEN_NO_SECRETS]: givenNone,
  }: Pick<RoutedSend, 'projectId' | typeof GIVEN_NO_SECRETS>,
): boolean =>
  givenNone === true ||
  (isCoworkWorkspace(projectId) &&
    (sender === 'watcher' ||
      sender === 'agent_message' ||
      sender === 'schedule'));

interface SecretsOfSend {
  readonly sentByApp?: boolean;
  readonly givenNoSecrets?: boolean;
  readonly startsForDevice?: boolean;
  readonly runsSchedule?: boolean;
  readonly runOwner?: string;
}

type SenderFacts = Parameters<typeof isKnownStarter>[1] &
  Parameters<typeof isGivenNoSecrets>[1];

export const isHeldInProject = (
  sender: AppSender | undefined,
  send: SenderFacts,
): sender is AppSender =>
  sender !== undefined &&
  !isCoworkWorkspace(send.projectId) &&
  isHeldToItsBots(sender, send);

const secretsOfSender = (
  sender: AppSender | undefined,
  send: SenderFacts,
): SecretsOfSend => ({
  sentByApp: sender !== undefined,
  givenNoSecrets:
    isGivenNoSecrets(sender, send) || isHeldInProject(sender, send),
});

const isLocalModelTurn = (agent: string, model: string | undefined): boolean =>
  (agent === 'claude' || agent === 'codex') && runsLocalModel(model);

async function coreDaemonHidesSecrets(
  send: RoutedSend,
  agent: string,
  model: string | undefined,
  read: HostedTurnSettings,
): Promise<boolean> {
  if (model && isOllamaModel(model) && !isLocalModelTurn(agent, model))
    return false;
  if (agent === 'copilot') return daemonHidesCopilotSecrets(send, read);
  try {
    const { daemonHidesSavedSecrets } =
      await import('../agent-secrets/daemon-guard-feed');
    return await daemonHidesSavedSecrets(send);
  } catch (error) {
    logMainProcessWarn(
      "[chat] Couldn't confirm that core-daemon hides saved secrets, so a message stays in the app",
      { error: error instanceof Error ? error.name : 'unknown' },
    );
    return false;
  }
}

const savedModeOf = (
  read: HostedTurnSettings,
): PersistedChatTab['approvalMode'] | 'unread' => {
  if (read.status === 'missing') return undefined;
  return read.status === 'read' &&
    read.answered.includes('approvalMode') &&
    !read.unreadable.includes('approvalMode')
    ? read.stored.approvalMode
    : 'unread';
};

async function coreDaemonTakesSecrets(
  send: RoutedSend,
  agent: string,
  read: HostedTurnSettings,
  executionContext: string | undefined,
): Promise<boolean> {
  if (agent === 'copilot' && !(await daemonHidesCopilotSecrets(send, read)))
    return false;
  try {
    const { daemonTakesTurnWithSecrets } =
      await import('../agent-secrets/daemon-turn-secrets');
    return await daemonTakesTurnWithSecrets(send, {
      agent,
      executionContext,
      askedMode: send.approvalMode,
      savedMode: savedModeOf(read),
    });
  } catch (error) {
    logMainProcessWarn(
      "[chat] Couldn't confirm that core-daemon can run a chat with its saved secrets, so a message stays in the app",
      { error: error instanceof Error ? error.name : 'unknown' },
    );
    return false;
  }
}

async function coworkDeviceGetsSecrets(
  send: RoutedSend,
  agent: string,
  read: HostedTurnSettings,
): Promise<boolean> {
  if (agent !== 'codex' || !isCoworkWorkspace(send.projectId)) return false;
  const { commandsGetSecrets } =
    await import('../agent-secrets/daemon-turn-secrets');
  return commandsGetSecrets(send, {
    askedMode: send.approvalMode,
    savedMode: savedModeOf(read),
  });
}

async function unsavedOllamaAgent(
  send: RoutedSend,
  read: HostedTurnSettings,
): Promise<'claude' | 'codex' | undefined> {
  const named =
    send.executionHarness ??
    send.providerType ??
    (read.status === 'read' ? read.stored.providerType : undefined);
  if (
    (named !== undefined && named !== 'ollama') ||
    read.status !== 'read' ||
    hasOwnDispatcher(send) ||
    isCoworkWorkspace(send.projectId)
  )
    return undefined;
  const agent = await untilAborted(
    readChatRow(send),
    AbortSignal.timeout(ROUTE_ROW_READ_MS),
  )
    .then((row) => {
      const model = send.model ?? row?.model;
      if (
        !row ||
        !model ||
        !isOllamaModel(model) ||
        (row.providerType ?? 'ollama') !== 'ollama'
      )
        return undefined;
      return (
        row.executionHarness ??
        resolveFreshPinHarness(model, { intent: 'send' })
      );
    })
    .catch(() => undefined);
  return agent === 'claude' || agent === 'codex' ? agent : undefined;
}

type PersonalAgent = 'cursor' | 'copilot' | 'opencode' | 'antigravity';

async function defaultTurnOf(
  agent: PersonalAgent | undefined,
  workspaceId: string,
): Promise<{ model: ChatModel; provider: WorkerAgentHarness } | undefined> {
  try {
    const { answerDaemonModelDefault } =
      await import('../canopy-runtime/daemon-model-default');
    const { selection } = await answerDaemonModelDefault({
      kind: 'owner.model.default',
      workspaceId,
      anyProvider: true,
      ...(agent && { provider: agent }),
    });
    return selection ?? undefined;
  } catch (error) {
    logMainProcessWarn("[chat] Couldn't choose a default model", error);
    return undefined;
  }
}

async function defaultModelOf(
  agent: PersonalAgent,
  workspaceId: string,
): Promise<ChatModel | undefined> {
  const found = await defaultTurnOf(agent, workspaceId);
  return found?.provider === agent ? found.model : undefined;
}

function movedByDefault<T extends RoutedSend>(
  send: T,
  found: { model: ChatModel; provider: string },
): T | undefined {
  const { model, provider } = found;
  if (
    (provider !== 'claude' && provider !== 'codex') ||
    isCoworkWorkspace(send.projectId)
  )
    return undefined;
  return {
    ...send,
    model,
    providerType: provider,
    executionHarness: provider,
    [DEFAULT_MOVED]: true,
  };
}

export async function sendAsItRuns<T extends RoutedSend>(
  send: T,
  named = send.executionHarness ?? send.providerType,
): Promise<T> {
  if (send.model || hasOwnDispatcher(send) || !usesPersonalTurnHost(named))
    return send;
  const row = await untilAborted(
    readChatRow(send),
    AbortSignal.timeout(ROUTE_ROW_READ_MS),
  ).catch((error: unknown): never => {
    throw chatUnread('before_save', false, isServiceBusy(error));
  });
  if (row?.model) return send;
  const found = await defaultTurnOf(named, send.projectId);
  return found && found.provider !== named
    ? (movedByDefault(send, found) ?? send)
    : send;
}

const namingRemovedModel = (
  reason: ToolsOnMainReason | undefined,
  agent: string | undefined,
  model: string | null | undefined,
): ToolsOnMainReason | undefined =>
  reason === 'model_only_in_app' &&
  (agent === 'claude' || agent === 'codex') &&
  model &&
  isRemovedGatewayOnlyModel(model)
    ? 'model_removed'
    : reason;

const isOrganizationWork = (owner: string | undefined): boolean =>
  owner !== undefined && owner !== 'personal';

async function keptInAppBy(
  send: RoutedSend,
  read: HostedTurnSettings,
  gaps: Parameters<typeof toolsOnMainReason>[2] = TOOLS_ON_GAPS,
  {
    sentByApp = false,
    givenNoSecrets = false,
    startsForDevice = false,
    runsSchedule = false,
    runOwner,
  }: SecretsOfSend = {},
): Promise<ToolsOnMainReason | undefined> {
  const stored = read.status === 'read' ? read.stored : undefined;
  const agent =
    (await unsavedOllamaAgent(send, read)) ??
    send.executionHarness ??
    send.providerType ??
    stored?.providerType;
  const facts = {
    ...send,
    ...(statesBilling(send) && { [STATES_PAYER]: true as const }),
    thinkingLevel:
      send.thinkingLevel ??
      send.modelConfig?.thinkingLevel ??
      stored?.modelConfig?.thinkingLevel,
  };
  const chat = {
    agent,
    planMode: send.planMode ?? stored?.planMode === true,
    owesHistory: stored?.providerSwitchSeedPending === true,
    unread:
      read.status === 'unread' ||
      (read.status === 'read' && read.unreadable.length > 0),
  };
  const kept = namingRemovedModel(
    toolsOnMainReason(facts, chat, gaps),
    agent,
    send.model,
  );
  if (
    kept === 'agent_unknown' &&
    agent === undefined &&
    read.status === 'read' &&
    read.unreadable.includes('providerType')
  )
    return 'settings_unread';
  if (kept !== undefined || agent === undefined) return kept;
  if (
    agent === 'copilot' &&
    (read.status === 'unread' || read.copilotTurn?.kind !== 'available')
  )
    return 'turns_in_core_daemon';
  if (agent === 'copilot' && copilotHistoryNeedsApp(read))
    return 'earlier_messages_owed';
  let model = send.model ?? undefined;
  let owner: string | undefined;
  try {
    const readRow = (): Promise<PersistedChatTab | undefined> =>
      untilAborted(readChatRow(send), AbortSignal.timeout(ROUTE_ROW_READ_MS));
    const row =
      read.status === 'read'
        ? await readRow().catch((error: unknown) => {
            logMainProcessWarn(
              '[chat] Retrying a chat read before sending',
              error,
            );
            return readRow();
          })
        : undefined;
    if (row?.staleSessionDetected) return 'session_gone';
    model ??= row?.model;
    owner = row?.executionContext;
    if (usesPersonalTurnHost(agent)) {
      if (read.status === 'read' && read.personalTurn === false)
        return 'billing';
      const found = model
        ? undefined
        : await defaultTurnOf(agent, send.projectId);
      if (found && found.provider !== agent) {
        const moved = movedByDefault(send, found);
        if (!moved) return 'model_only_in_app';
        if (chat.owesHistory) return 'earlier_messages_owed';
        if (facts.thinkingLevel === 'persistent') return 'persistent_effort';
        return await keptInAppBy(moved, read, gaps, { givenNoSecrets });
      }
      model ??= found?.model;
      if (!model) return 'model_only_in_app';
    }
  } catch (error) {
    logMainProcessWarn("[chat] Couldn't read a chat before its send", error);
    return 'settings_unread';
  }
  const keptByModel = namingRemovedModel(
    toolsOnMainReason({ ...facts, model }, chat, gaps),
    agent,
    model,
  );
  if (keptByModel !== undefined) return keptByModel;
  if (await appHoldsWork(send)) return 'work_left_in_app';
  const runs = await agentOfChat(model, agent, send.projectId);
  if (runs === 'picks_not_ready')
    void notePicksRefused(send, undefined, {
      plugins: [],
      reasons: ["This chat's Agent uses plugins that can't be used here."],
    });
  if (typeof runs === 'string') return runs;
  if (usesPersonalTurnHost(agent)) {
    const { organizationTurnKeptBy } =
      await import('../canopy-runtime/organization-agent-turn');
    const forOwner = await organizationTurnKeptBy(owner, runs?.model ?? model);
    if (forOwner) return forOwner;
  }
  const unattended = send[SENT_UNATTENDED];
  const turn = {
    ...send,
    model: runs?.model ?? model,
    ...(runs && {
      pluginSelections: mergeChatPluginSelections(
        send.pluginSelections ??
          stored?.pluginSelections ??
          emptyPluginSelections(),
        runs.picks,
      ),
    }),
    ...(runs &&
      unattended?.pluginSelections && {
        [SENT_UNATTENDED]: {
          ...unattended,
          pluginSelections: mergeChatPluginSelections(
            unattended.pluginSelections,
            runs.picks,
          ),
        },
      }),
  };
  const borrowsLogin = mayBorrowClaudeLogin(
    send,
    agent,
    turn.model,
    stored?.providerType,
  );
  const onLocalModel = isLocalModelTurn(agent, turn.model);
  if (
    startsForDevice &&
    !onLocalModel &&
    (await coworkDeviceGetsSecrets(send, agent, read))
  )
    return 'secrets_present';
  const secrets =
    !sentByApp && daemonCheckedCoworkSecrets(send, read)
      ? 'absent'
      : await secretsForTurn(send);
  const onOllama =
    send.providerType === 'ollama' || stored?.providerType === 'ollama';
  const withheld =
    secrets === 'present' &&
    (onLocalModel || (givenNoSecrets && !onOllama)) &&
    (await coreDaemonHidesSecrets(send, agent, turn.model, read));
  return (
    toolsOnUseReason(
      agent,
      {
        paidInApp: await isPaidInApp(
          { ...turn, thinkingLevel: facts.thinkingLevel },
          read,
          agent,
          turn.model,
        ),
        secrets: withheld ? 'absent' : secrets,
        checksSecrets:
          (agent === 'copilot'
            ? !startsForDevice
            : !isCoworkWorkspace(send.projectId)) &&
          !givenNoSecrets &&
          !onOllama &&
          (!turn.model || !isOllamaModel(turn.model)) &&
          (secrets !== 'present' ||
            ((agent !== 'codex' ||
              runsSchedule ||
              !(sentByApp || startsForDevice)) &&
              (await coreDaemonTakesSecrets(
                send,
                agent,
                read,
                [owner, runOwner].find(isOrganizationWork) ?? owner,
              )))),
        settingsVariables:
          (await variablesKeptBy(send.projectId, agent, {
            ownKeyIsLent: borrowsLogin,
          })) ?? false,
      },
      gaps,
    ) ?? picksNotReady(turn, stored, agent)
  );
}

async function toolsOffKeptBy(
  send: RoutedSend,
  read: HostedTurnSettings,
  refuse = false,
  gaps: Parameters<typeof toolsOnMainReason>[2] = gapsWithToolsOff(),
  payer?: ChatPayer,
  appliesRules = false,
  secrets?: SecretsOfSend,
): Promise<ToolsOnMainReason | undefined> {
  const kept = await keptInAppBy(send, read, gaps, secrets);
  if (kept !== undefined) return kept;
  if (read.status === 'unread') return 'settings_unread';
  const limit = AbortSignal.timeout(FALLBACK_CHECK_MS);
  const filled =
    read.status === 'read'
      ? await withSettingsOfItsModel(send, read, limit)
      : send;
  const refusal = filled
    ? await fallbackRefusal(
        await sendAsItRuns(filled, agentNamedBy(filled, read)),
        read,
        false,
        limit,
        payer,
        appliesRules,
        !refuse,
      )
    : chatUnread();
  if (!refusal) return undefined;
  if (refuse) throw refusal;
  return 'refused_in_core_daemon';
}

const agentNamedBy = (
  send: RoutedSend,
  read: HostedTurnSettings,
): RoutedSend['executionHarness'] | RoutedSend['providerType'] =>
  send.executionHarness ??
  send.providerType ??
  (read.status === 'read' ? read.stored.providerType : undefined);

const RUNS_SCHEDULES_WITH_TOOLS_OFF: ToolsOnGaps = {
  everyChat: [],
};

function scheduleToolsOffKeptBy(
  send: RoutedSend,
  read: HostedTurnSettings,
  runOwner: string | undefined,
): Promise<ToolsOnMainReason | undefined> {
  const kept = appChoiceKeptBy(send, read, 'schedule');
  if (kept !== undefined) return Promise.resolve(kept);
  const stored = read.status === 'read' ? read.stored : undefined;
  return toolsOffKeptBy(
    asSentBy('schedule', withoutSender(send)),
    read,
    false,
    {
      ...gapsWithToolsOff(),
      claude: RUNS_SCHEDULES_WITH_TOOLS_OFF,
      codex: RUNS_SCHEDULES_WITH_TOOLS_OFF,
    },
    stored?.aiCreditsRouting?.active || stored?.subscriptionBillingOverride
      ? {
          aiCreditsRouting: stored.aiCreditsRouting,
          subscriptionBillingOverride: stored.subscriptionBillingOverride,
        }
      : undefined,
    true,
    { ...secretsOfSender('schedule', send), runsSchedule: true, runOwner },
  );
}

function scheduleChoicesKeptBy(
  send: RoutedSend,
  read: HostedTurnSettings,
): AppSendMainReason | undefined {
  if (read.status !== 'read') return undefined;
  const { stored } = read;
  if (
    send.pluginSelections !== undefined &&
    stableStringify(normalizePluginSelections(send.pluginSelections)) !==
      stableStringify(normalizePluginSelections(stored.pluginSelections))
  )
    return 'plugins_differ';
  const now = Date.now();
  return (send.aiCreditsRouting !== undefined ||
    send.subscriptionBillingOverride !== undefined) &&
    !sameChatTurnBillingChoice(
      chatTurnBillingChoice(send, now),
      chatTurnBillingChoice(stored, now),
    )
    ? 'billing_choice_differs'
    : undefined;
}

const coworkGaps = (): Record<string, ToolsOnGaps> =>
  Object.fromEntries(
    Object.keys(TOOLS_ON_GAPS).map((agent) => [agent, { everyChat: [] }]),
  );

function asOrdinarySchedule(send: RoutedSend): RoutedSend {
  const typed: RoutedSend & Pick<ChatSendMessageRequest, 'botModeOrigins'> =
    withoutSender(send);
  if (isKnownStarter('schedule', send) || coworkStarterOf('schedule', send))
    delete typed.botModeOrigins;
  return typed;
}

const olderServiceRefusesHistory = (
  send: RoutedSend,
  read: HostedTurnSettings,
): boolean =>
  read.status === 'read' &&
  read.stored.providerSwitchSeedPending === true &&
  read.bringsOwedHistory !== true &&
  owedHistoryNeedsBothSides(agentOf(send, read));

const coworkMayMove = (send: RoutedSend, read: HostedTurnSettings): boolean =>
  read.status !== 'unread' &&
  read.coworkTurnHost === 'worker' &&
  !olderServiceRefusesHistory(send, read) &&
  !mayBeSaved(send) &&
  !runningMainHostedTurn(send, { includePending: true });

const withCoworkRoute = (
  send: RoutedSend,
  read: HostedTurnSettings,
): RoutedSend =>
  isCoworkWorkspace(send.projectId)
    ? {
        ...send,
        [PICKED_ROUTE]: coworkMayMove(send, read) ? 'daemon' : 'main',
      }
    : send;

function daemonTakesCowork(
  send: RoutedSend,
  read: HostedTurnSettings,
  sender?: AppSender,
): boolean {
  if (!isCoworkWorkspace(send.projectId) || !coworkMayMove(send, read))
    return false;
  const { billing, ...sent } =
    sender === 'schedule' ? asOrdinarySchedule(send) : send;
  const plain =
    billing?.from === 'composer'
      ? {
          ...sent,
          aiCreditsRouting: undefined,
          subscriptionBillingOverride: undefined,
        }
      : sent;
  const wire =
    !sender && isTypedHere(send) && send.deferredToolsAllowed === true
      ? { ...plain, pluginSelections: undefined }
      : plain;
  return (
    !carriesHostFacts(plain) && carriesOnlyWireFields(withoutForkFields(wire))
  );
}

const plansIn = (send: RoutedSend, read: HostedTurnSettings): boolean =>
  send.planMode ?? (read.status === 'read' && read.stored.planMode === true);

async function pickRoute(
  send: RoutedSend,
  read: HostedTurnSettings,
  sender?: AppSender,
  startsForDevice = false,
  runOwner?: string,
): Promise<RoutePick> {
  const secrets = {
    ...secretsOfSender(sender, send),
    startsForDevice,
    runsSchedule: sender === 'schedule',
    runOwner,
  };
  const inCowork = isCoworkWorkspace(send.projectId);
  const cowork = daemonTakesCowork(send, read, sender);
  const staysHere = !cowork && inCowork;
  const asked: RoutedSend =
    cowork || staysHere
      ? { ...send, [PICKED_ROUTE]: cowork ? 'daemon' : 'main' }
      : send;
  const toolsOn = cowork || send.deferredToolsAllowed !== false;
  const mainMayTake =
    toolsOn ||
    staysHere ||
    (!needsDaemonTurn(asked) &&
      !hasOwnDispatcher(asked) &&
      !historyRefusal(asked, read, 'main'));
  const senderKept =
    (sender && (toolsOn || isHeldInProject(sender, send))
      ? (senderKeptBy(sender, send) ??
        (await projectStarterKeptBy(sender, send)))
      : undefined) ??
    (sender === 'schedule' ? scheduleChoicesKeptBy(send, read) : undefined);
  const chatKept: ToolsOnMainReason | undefined =
    !mainMayTake || senderKept !== undefined
      ? undefined
      : await keptByServiceLogins(async () =>
          toolsOn
            ? ((sender && appChoiceKeptBy(send, read, sender)) ??
              (cowork && plansIn(asked, read)
                ? 'plan_mode'
                : await keptInAppBy(
                    sender ? asSentBy(sender, withoutSender(asked)) : asked,
                    read,
                    cowork ? coworkGaps() : TOOLS_ON_GAPS,
                    secrets,
                  )))
            : isTypedWithToolsOff(asked)
              ? await toolsOffKeptBy(
                  asked,
                  read,
                  !inCowork,
                  gapsWithToolsOff(),
                  undefined,
                  false,
                  secrets,
                )
              : sender === 'schedule' && !staysHere
                ? await scheduleToolsOffKeptBy(asked, read, runOwner)
                : undefined,
        );
  const keptBy = senderKept ?? chatKept;
  const refusal = turnPreparationRefusal(chatKept, agentNamedBy(asked, read));
  if (
    refusal &&
    (!inCowork || chatKept === 'credits_cannot_pay') &&
    isPersonsMessage(send)
  ) {
    const checkFolderBeforeSave =
      chatKept === 'settings_unread' &&
      (read.status === 'read'
        ? read.unreadable.length === 1 &&
          read.unreadable[0] === 'selectedRepoId'
        : read.status === 'unread' &&
          send.selectedRepoId === undefined &&
          runsInMultiRepo(send));
    if (!checkFolderBeforeSave) throw toolsOffRefusal(refusal);
  }
  if (chatKept === 'billing' && isPersonsMessage(send)) {
    const signedOut = await signedOutRefusal(asked, read);
    if (signedOut) throw toolsOffRefusal(signedOut);
  }
  const main =
    staysHere ||
    keptBy !== undefined ||
    (!toolsOn && mainMayTake && (isMainOnlyChat(asked) || isBotHandOff(asked)));
  return {
    route: main ? 'main' : 'daemon',
    planMode: send.planMode === true,
    model: send.model || undefined,
    ...(keptBy && { keptBy }),
  };
}

const FALLBACK_CHECK_MS = 8_000;
const ROUTE_ROW_READ_MS = 3_000;

async function readChatRow({
  projectId,
  worktreeId,
  chatId,
}: StoredSendFields): Promise<PersistedChatTab | undefined> {
  const { readSessionChatScope } =
    await import('../services/session-chat-scope-reads');
  const { tabsFile } = await readSessionChatScope(projectId, worktreeId);
  return tabsFile.tabs.find(({ id }) => id === chatId);
}

async function readChatModel(
  send: RoutedSend,
  read: HostedTurnSettings,
): Promise<ChatModel | undefined> {
  const { projectId, providerType } = send;
  if (read.status !== 'missing') {
    const model = (await readChatRow(send))?.model;
    if (model) return model;
  }
  const provider =
    (read.status === 'read' ? read.stored.providerType : undefined) ??
    providerType;
  if (usesPersonalTurnHost(provider))
    return defaultModelOf(provider, projectId);
  if (provider !== 'claude' && provider !== 'codex') return undefined;
  const { answerDaemonModelDefault } =
    await import('../canopy-runtime/daemon-model-default');
  const { selection } = await answerDaemonModelDefault({
    kind: 'owner.model.default',
    workspaceId: projectId,
    provider,
  });
  return selection?.model;
}

async function withStoredTurnKind<T extends RoutedSend>(
  send: T,
  read: HostedTurnSettings,
): Promise<T> {
  const persistent =
    (send.thinkingLevel ??
      send.modelConfig?.thinkingLevel ??
      (read.status === 'read'
        ? read.stored.modelConfig?.thinkingLevel
        : undefined)) === 'persistent';
  if (
    persistent &&
    !send.model &&
    read.status === 'read' &&
    isLocalNativeSend(send, read) &&
    !hasOwnDispatcher(send)
  ) {
    const row = await untilAborted(
      readChatRow(send),
      AbortSignal.timeout(ROUTE_ROW_READ_MS),
    );
    if (!row?.model) throw chatUnread();
    send = { ...send, model: row.model };
  }
  if (!modelPicksRoute(send)) return send;
  const plans =
    send.planMode === undefined &&
    read.status === 'read' &&
    read.stored.planMode === true;
  const model = send.model
    ? undefined
    : await readChatModel(send, read).catch(() => undefined);
  return {
    ...send,
    ...(plans && { planMode: true }),
    ...(model &&
      (isAgentModel(model) || isMainOnlyChatModel(model)) && { model }),
  };
}

function withStoredModelSettings<T extends RoutedSend>(
  send: T,
  { stored }: Pick<ReadSettings, 'stored'>,
): T {
  if (
    send.providerType !== undefined &&
    stored.providerType !== undefined &&
    send.providerType !== stored.providerType
  )
    return send;
  const config = stored.modelConfig;
  const sent = send.modelConfig;
  const fastMode = config?.fastMode ?? stored.codexFastModeEnabled;
  const speedNamed =
    sent?.speed !== undefined ||
    sent?.fastMode !== undefined ||
    send.codexFastModeEnabled !== undefined;
  const missing = {
    ...(config?.thinkingLevel !== undefined &&
      send.thinkingLevel === undefined &&
      sent?.thinkingLevel === undefined && {
        thinkingLevel: config.thinkingLevel,
      }),
    ...(config?.contextWindow !== undefined &&
      sent?.contextWindow === undefined && {
        contextWindow: config.contextWindow,
      }),
    ...(!speedNamed &&
      (config?.speed !== undefined
        ? { speed: config.speed }
        : fastMode !== undefined && { fastMode })),
  };
  return Object.keys(missing).length === 0
    ? send
    : { ...send, modelConfig: { ...sent, ...missing } };
}

async function withSettingsOfItsModel<T extends RoutedSend>(
  send: T,
  read: ReadSettings,
  limit: AbortSignal,
): Promise<T | undefined> {
  const filled = withStoredModelSettings(send, read);
  if (filled === send || !send.model) return filled;
  const row = await untilAborted(readChatRow(send), limit).catch(
    () => undefined,
  );
  if (!row) return undefined;
  return row.model &&
    resolveModelAlias(row.model) !== resolveModelAlias(send.model)
    ? send
    : filled;
}

function asCoreDaemonReads<T extends RoutedSend>(
  send: T,
  route: RoutePick['route'],
): T {
  if (route !== 'daemon') return send;
  const own = withoutForkFields(send);
  return send.deferredToolsAllowed === false
    ? own
    : { ...own, deferredToolsAllowed: true };
}

function pickedAsBefore(send: RoutedSend, now: RoutePick): boolean {
  if (send[PICKED_ROUTE] === undefined) return true;
  const before = routeNoteOf(send)?.picked;
  return (
    send[PICKED_ROUTE] === now.route &&
    (!before ||
      (before.planMode === now.planMode && before.model === now.model))
  );
}

function senderKeptBy(
  sender: AppSender,
  send: Parameters<typeof isKnownStarter>[1] & Pick<RoutedSend, 'projectId'>,
): AppSendMainReason | undefined {
  return (
    APP_SENDER_GAPS[sender][0] ??
    (isKnownStarter(sender, send) ||
    askedFor(sender, send).startedBy ||
    (!isCoworkWorkspace(send.projectId) &&
      projectStarterRevision(sender, send) !== 'only_in_app')
      ? undefined
      : 'starter_unknown')
  );
}

async function projectStarterKeptBy(
  sender: AppSender,
  send: SenderFacts,
): Promise<AppSendMainReason | undefined> {
  if (
    sender === 'schedule'
      ? isCoworkWorkspace(send.projectId)
      : !isHeldInProject(sender, send)
  )
    return undefined;
  const revision = projectStarterRevision(sender, send);
  return typeof revision === 'number' && (await daemonSendsOlderThan(revision))
    ? 'starter_unknown'
    : undefined;
}

function appChoiceKeptBy(
  send: RoutedSend,
  read: HostedTurnSettings,
  sender?: AppSender,
): ToolsOnMainReason | undefined {
  const saved = read.status === 'read' ? read.stored : undefined;
  const whole = runsWithWholeChat(send);
  const scheduled = whole || sender === 'schedule';
  const followsChat =
    leavesPlanToChat(sender) && !isCoworkWorkspace(send.projectId);
  if (!scheduled && !followsChat && (send.planMode ?? saved?.planMode))
    return 'plan_mode';
  return startChoiceKeptBy({
    thinkingLevel: scheduled
      ? undefined
      : (send.thinkingLevel ??
        send.modelConfig?.thinkingLevel ??
        saved?.modelConfig?.thinkingLevel),
    owesHistory:
      !whole &&
      saved?.providerSwitchSeedPending === true &&
      !bringsEarlierMessages(
        send,
        send.executionHarness ?? send.providerType ?? saved.providerType,
        read,
      ),
  });
}

function withoutSender(send: RoutedSend): RoutedSend {
  const typed: RoutedSend = {
    ...send,
    initiationSource: 'user',
    hiddenContext: undefined,
    [STATES_PAYER]: true,
    [SENT_AS]: senderOf(send),
  };
  for (const field of SENT_BY_APP_FIELDS) Reflect.deleteProperty(typed, field);
  return typed;
}

function asSentBy(sender: AppSender, send: RoutedSend): RoutedSend {
  return send[SENT_UNATTENDED] === undefined && runsUnattended(sender)
    ? {
        ...send,
        [SENT_UNATTENDED]: {
          ...(sender !== 'schedule'
            ? { resumes: true as const }
            : isKnownStarter(sender, send)
              ? { provenSchedule: true as const }
              : { leavesOutServers: true as const }),
        },
      }
    : send;
}

async function chatKeptBy(
  send: RoutedSend,
  read: HostedTurnSettings,
  secrets?: SecretsOfSend,
  sender?: AppSender,
): Promise<ToolsOnMainReason | undefined> {
  const cowork = isCoworkWorkspace(send.projectId);
  return keptByServiceLogins(
    async () =>
      appChoiceKeptBy(send, read, sender) ??
      (send.deferredToolsAllowed === false && !cowork
        ? toolsOffKeptBy(
            send,
            read,
            false,
            gapsWithToolsOff(),
            undefined,
            false,
            secrets,
          )
        : keptInAppBy(
            send,
            read,
            cowork ? coworkGaps() : TOOLS_ON_GAPS,
            secrets,
          )),
  );
}

export async function chatKeptInApp(
  request: ChatSendMessageRequest,
): Promise<ToolsOnMainReason | undefined> {
  const typed = withoutSender(request);
  const read = await readStored(typed);
  const send = read.status === 'read' ? withRouteSettings(typed, read) : typed;
  return chatKeptBy(send, read, { sentByApp: true });
}

export async function appSendKeptBy(
  sender: AppSender,
  request: ChatSendMessageRequest | undefined,
): Promise<AppSendMainReason | undefined> {
  const gap = APP_SENDER_GAPS[sender][0];
  if (gap !== undefined) return gap;
  if (!request) return 'settings_unread';
  const starter =
    senderKeptBy(sender, request) ??
    (await projectStarterKeptBy(sender, request));
  if (starter !== undefined) return starter;
  if (sender === 'pinned_resume' && request.providerType !== 'claude')
    return 'pinned_agent';
  if (
    sender === 'tool_sign_in_resume' &&
    !namesResumeAccount(request) &&
    !runsLocalModel(request.model)
  )
    return 'account_not_named';
  if (sender === 'automatic_retry') {
    if (!ownRetryForDaemon(request)) return 'account_not_named';
    if (
      request.hiddenContext &&
      request.hiddenContext.kind !== 'canopy-watcher-event'
    )
      return 'refused_in_core_daemon';
  }
  if (
    request.deferredToolsAllowed === undefined &&
    !statesToolsInCoreDaemon(sender)
  )
    return 'tools_not_stated';
  if (sender === 'split_chat') {
    const { aiCreditsRouting: credits } = request;
    if (credits?.active && credits.scope === 'session') return 'billing';
    if (request.pluginSelections && hasAnySelections(request.pluginSelections))
      return 'picks_not_ready';
  }
  const typed = {
    ...asSentBy(sender, withoutSender(request)),
    ...((sender === 'watcher' || sender === 'agent_message') && {
      [MAY_MISS_PICKS]: true as const,
    }),
  };
  const read = await readStored(typed, askedFor(sender, request));
  if (serviceWasBusy(read)) throw chatUnreadWhileBusy();
  if (
    sender === 'split_chat' &&
    (read.status !== 'read' || read.stored.deferredToolsAllowed === false)
  )
    return 'settings_unread';
  const send = withCoworkRoute(
    read.status === 'read' ? withRouteSettings(typed, read) : typed,
    read,
  );
  const keptBy = await chatKeptBy(
    send,
    read,
    secretsOfSender(sender, request),
    leavesPlanToChat(sender) ? sender : undefined,
  );
  if (
    request.userMessageId &&
    (keptBy === 'service_uses_own_login' || keptBy === 'service_kind_unread')
  )
    noteRoute(request, {
      ...routeNoteOf(request),
      picked: {
        route: 'main',
        planMode: send.planMode === true,
        model: send.model || undefined,
        keptBy,
      },
    });
  return (
    keptBy ??
    (appSendRefusal(
      await sendAsItRuns(send, agentNamedBy(send, read)),
      read,
    ) === undefined
      ? undefined
      : 'refused_in_core_daemon')
  );
}

function appSendRefusal(
  send: StoredSendFields,
  read: HostedTurnSettings,
): Error | undefined {
  const stored = read.status === 'read' ? read.stored : undefined;
  const provider =
    send.executionHarness ?? send.providerType ?? stored?.providerType;
  const native = provider === 'claude' || provider === 'codex';
  return daemonRefusal(send, read, {
    appliesStoredRules: native && appliesChatRules(send, provider, stored),
    allowsHistory: bringsEarlierMessages(send, provider, read),
  });
}

export async function assertDaemonRunsAppSend(send: RoutedSend): Promise<void> {
  const read = await readStored(send);
  const refusal =
    read.status === 'unread'
      ? chatUnread('before_save', false, serviceWasBusy(read))
      : appSendRefusal(withCoworkRoute(send, read), read);
  if (refusal) throw refusal;
}

export async function storedRouteFacts(
  send: Pick<StoredSendFields, 'projectId' | 'worktreeId'> &
    Pick<ChatSendRouteFacts, 'deferredToolsAllowed' | typeof PICKED_ROUTE> & {
      readonly chatId?: string | null;
    },
  sender: AppSender | undefined,
  request?: ChatSendMessageRequest,
): Promise<ChatSendRouteFacts> {
  if (isChatStateConstructionAdmitted()) return send;
  const { projectId, worktreeId, chatId } = send;
  let { deferredToolsAllowed } = send;
  if (!hasOwnDispatcher(send)) {
    const route =
      sender === undefined
        ? (send[PICKED_ROUTE] ?? 'main')
        : (await appSendKeptBy(sender, request)) === undefined
          ? 'daemon'
          : 'main';
    return {
      projectId,
      worktreeId,
      deferredToolsAllowed,
      [PICKED_ROUTE]: route,
    };
  }
  const read: HostedTurnSettings = chatId
    ? await readStored({ projectId, worktreeId, chatId })
    : { status: 'missing' };
  if (read.status === 'read')
    deferredToolsAllowed = toolsAllowed(
      { deferredToolsAllowed: deferredToolsAllowed ?? undefined },
      read,
    );
  if (deferredToolsAllowed === false) {
    const { daemonHostSendUnwired } =
      await import('../canopy-runtime/daemon-host-chat-send');
    throw daemonHostSendUnwired(
      'This chat cannot run on the background service yet.',
    );
  }
  return { projectId, worktreeId, deferredToolsAllowed };
}

const MAX_NAMED_INSTRUCTIONS = 100;

export function withPendingInstructions<
  T extends Pick<StoredSendFields, 'pendingSystemInstructions'>,
>(send: T, stored: StoredSendFields['pendingSystemInstructions']): T {
  const named = send.pendingSystemInstructions ?? [];
  const ids = new Set(named.map(({ id }) => id));
  if (named.length > 0 && !stored?.some(({ id }) => ids.has(id))) return send;
  const missing = (stored ?? [])
    .filter(({ id }) => !ids.has(id))
    .slice(0, Math.max(0, MAX_NAMED_INSTRUCTIONS - named.length));
  return missing.length === 0
    ? send
    : { ...send, pendingSystemInstructions: [...missing, ...named] };
}

export async function withStoredInstructions<T extends StoredSendFields>(
  send: T,
): Promise<T> {
  const read = await readStored(send);
  return read.status === 'read'
    ? withPendingInstructions(send, read.stored.pendingSystemInstructions)
    : send;
}

async function defaultAgentOfDraft(
  send: RoutedSend,
  read: HostedTurnSettings,
): Promise<WorkerAgentHarness | undefined> {
  if (
    read.status !== 'read' ||
    read.model !== null ||
    send.model ||
    agentNamedBy(send, read) !== undefined ||
    !answersFor(read, 'providerType') ||
    (send.sdkSessionId ?? read.stored.sdkSessionId) !== undefined ||
    hasOwnDispatcher(send)
  )
    return undefined;
  const row = await untilAborted(
    readChatRow(send),
    AbortSignal.timeout(ROUTE_ROW_READ_MS),
  ).catch((error: unknown) => {
    logMainProcessWarn(
      "[chat] Couldn't read a chat to choose its default agent",
      error,
    );
    return undefined;
  });
  if (!row || row.model || row.executionHarness) return undefined;
  return (await defaultTurnOf(undefined, send.projectId))?.provider;
}

async function onDefaultAgent<T extends RoutedSend>(
  send: T,
  read: HostedTurnSettings,
): Promise<T> {
  if (
    (read.status === 'read' && toolsAllowed(send, read) === false) ||
    !isPersonsMessage(send) ||
    isMainOnlyChat(send)
  )
    return send;
  const providerType = await defaultAgentOfDraft(send, read);
  return providerType ? { ...send, providerType } : send;
}

export async function agentMessageOnDefaultAgent(
  message: ChatSendMessageRequest,
): Promise<ChatSendMessageRequest> {
  if (message.model || message.executionHarness || message.providerType)
    return message;
  const read = await readStored(message);
  if (serviceWasBusy(read)) throw chatUnreadWhileBusy();
  const providerType = await defaultAgentOfDraft(message, read);
  if (!providerType) return message;
  const { codexFastModeEnabled, ...rest } = message;
  return {
    ...rest,
    providerType,
    ...(providerType === 'codex' &&
      codexFastModeEnabled !== undefined && { codexFastModeEnabled }),
  };
}

export async function withStoredSendSettings<T extends RoutedSend>(
  send: T,
  {
    instructions = false,
    askedAgain = false,
    fromDevice = false,
    startsForDevice = false,
    localComposer,
    sender,
    runOwner,
  }: {
    readonly instructions?: boolean;
    readonly askedAgain?: boolean;
    readonly fromDevice?: boolean;
    readonly startsForDevice?: boolean;
    readonly localComposer?: LocalComposerPress;
    readonly sender?: AppSender;
    readonly runOwner?: string;
  } = {},
): Promise<T> {
  if (isChatStateConstructionAdmitted()) return send;
  send = await instructionSavesSettled(withoutDismissedSession(send));
  const waitsForService =
    send[PICKED_ROUTE] === undefined &&
    isPersonsMessage(send) &&
    toolsPermissionRefusal(send) !== undefined;
  const first = await (waitsForService ? readOnceServiceAnswers : readStored)(
    send,
    askedFor(sender, send),
  );
  const retryRead =
    isPersonsMessage(send) &&
    !hasOwnDispatcher(send) &&
    !isMainOnlyChat(send) &&
    !serviceWasBusy(first) &&
    (first.status === 'unread' ||
      (first.status === 'read' && first.unreadable.length > 0));
  const read = retryRead
    ? await readStored(send, askedFor(sender, send))
    : first;
  const toolsUnread =
    read.status === 'unread'
      ? toolsPermissionRefusal(send, serviceWasBusy(read) && !mayBeSaved(send))
      : undefined;
  if (
    toolsUnread &&
    !askedAgain &&
    read.status === 'unread' &&
    read.disconnected
  )
    localComposer?.disconnected();
  if (toolsUnread && !askedAgain)
    throw send[PICKED_ROUTE] === undefined || mayBeSaved(send)
      ? toolsUnread
      : refusalFor(send, toolsUnread);
  if (read.status === 'read') assertToolsPermissionReadable(read);
  if (localComposer && !fromDevice && !sender)
    send = await onDefaultAgent(send, read);
  const settled = await withStoredTurnKind(
    read.status === 'read' ? withRouteSettings(send, read, true) : send,
    read,
  );
  const picked = await pickRoute(
    fromDevice ? { ...settled, [SENT_BY_DEVICE]: true } : settled,
    read,
    sender,
    startsForDevice,
    runOwner,
  ).catch((error: unknown) => {
    throw askedAgain && !fromDevice
      ? refusalFor({ ...settled, [PICKED_ROUTE]: 'daemon' }, error)
      : error;
  });
  if (!pickedAsBefore(settled, picked)) throw chatUnread();
  const { route } = picked;
  const blocked =
    folderRefusal(send, read, 'before_save') ??
    (read.status === 'read'
      ? sessionRefusal(read, 'before_save')
      : undefined) ??
    creditsRefusal(settled, read) ??
    (toolsUnread && atStage(toolsUnread, 'before_save')) ??
    (read.status === 'unread' && route === 'daemon' && startsAfreshUnread(send)
      ? chatUnread('before_save', false, serviceWasBusy(read))
      : undefined);
  const daemon =
    route === 'daemon' ? historyRefusal(settled, read, route) : undefined;
  if (picked.route === 'main' && picked.keptBy)
    logMainProcessWarn(
      `[chat] Message ${settled.userMessageId} of chat ${settled.chatId} can't go to core-daemon: ${picked.keptBy}`,
    );
  noteRoute(settled, {
    picked,
    ...(read.status === 'read' &&
      read.stored.providerSwitchSeedPending && { owesHistory: true as const }),
    ...(blocked && { blocked }),
    ...(daemon && { daemon }),
    ...(read.status === 'unread' && { unread: true as const }),
    ...(read.status === 'unread' &&
      read.disconnected && { disconnected: true as const }),
  });
  const ollamaAgent =
    route === 'daemon' ? await unsavedOllamaAgent(settled, read) : undefined;
  const coworkOnDaemon =
    route === 'daemon' && isCoworkWorkspace(settled.projectId);
  let prepared = settled;
  if (read.status === 'read' && route === 'daemon') {
    const savedPersistent =
      read.stored.modelConfig?.thinkingLevel === 'persistent';
    if (
      coworkOnDaemon ||
      isTypedWithToolsOff(settled) ||
      (savedPersistent && isLocalNativeSend(settled, read))
    ) {
      const filled = await withSettingsOfItsModel(
        settled,
        read,
        AbortSignal.timeout(ROUTE_ROW_READ_MS),
      );
      if (!filled && savedPersistent) throw chatUnread();
      prepared = filled ?? settled;
    }
  }
  const routed = {
    ...prepared,
    ...(ollamaAgent && { executionHarness: ollamaAgent }),
    ...(coworkOnDaemon && {
      deferredToolsAllowed: settled.deferredToolsAllowed ?? true,
    }),
    [PICKED_ROUTE]: route,
  };
  if (send[PICKED_ROUTE] !== undefined && staysInMain(routed)) {
    const { assertMainCanTake } =
      await import('../services/main-hosted-send-checks');
    await assertMainCanTake(routed);
  }
  const sent = asCoreDaemonReads(routed, route);
  return instructions &&
    read.status === 'read' &&
    sent.deferredToolsAllowed === false
    ? withPendingInstructions(sent, read.stored.pendingSystemInstructions)
    : sent;
}

export function assertDaemonOwesNothing(send: StoredSendFields): Promise<void> {
  void send;
  return Promise.resolve();
}

async function inheritedPluginsRefusal(
  send: RoutedSend,
  stored: ReadSettings['stored'] | undefined,
  limit: AbortSignal,
): Promise<Error | undefined> {
  if (
    !chatSurfaceUsesGlobalPluginDefaults(send.projectId) ||
    runsWithWholeChat(send)
  )
    return undefined;
  try {
    const { resolveEffectiveChatPluginSelections } =
      await import('../plugins/global-plugin-overlay');
    const effective = await untilAborted(
      resolveEffectiveChatPluginSelections(
        send.pluginSelections ?? stored?.pluginSelections,
        send,
        {
          chatTombstones: stored?.disabledGlobalPluginSelections ?? {},
          inheritsProjectDefaults: chatInheritsProjectDefaults(stored),
        },
      ),
      limit,
    );
    return hasAnySelections(effective)
      ? toolsOffRefusal(
          "Your default plugins cannot be used while this chat's tools are off. Turn them off for this chat, then send again.",
        )
      : undefined;
  } catch {
    return chatUnread();
  }
}

export type ChatPayer = Pick<
  ChatSendMessageRequest,
  'aiCreditsRouting' | 'subscriptionBillingOverride'
>;

const UNSERVED_WITH_TOOLS_OFF: Readonly<
  Record<Exclude<UnservedTurnBilling, 'app_folder'>, string>
> = {
  own_key: "Your own API key cannot be used while this chat's tools are off.",
  app_token:
    "The Claude sign-in token this app was started with cannot be used while this chat's tools are off.",
  credits_cannot_pay: CREDITS_CANNOT_PAY_MESSAGE,
  billed_route:
    "Couldn't confirm that this chat's AI Credits, gateway or account proxy can pay for this message on the background service, so nothing was sent. Check the chat's billing choice, then send again.",
};

async function billingRefusal(
  send: RoutedSend,
  provider: 'claude' | 'codex',
  model: string,
  limit: AbortSignal,
  payer: ChatPayer | undefined,
  mayStayInApp: boolean,
): Promise<Error | undefined> {
  const { unservedTurnBilling } =
    await import('../canopy-runtime/electron-daemon-owner');
  const unserved = await untilAborted(
    unservedTurnBilling(
      provider,
      {
        ...send,
        ...payer,
        ownSignInOnly: !statesBilling(send),
      },
      model,
      mayStayInApp ? undefined : limit,
    ),
    limit,
  ).catch((error: unknown) => {
    logMainProcessWarn("[chat] Couldn't confirm who pays for this turn", error);
    return 'unread' as const;
  });
  if (unserved === 'unread') return chatUnread();
  if (unserved === undefined || unserved === 'app_folder') return undefined;
  return toolsOffRefusal(UNSERVED_WITH_TOOLS_OFF[unserved]);
}

async function fallbackRefusal(
  send: RoutedSend,
  read: Exclude<HostedTurnSettings, { status: 'unread' }>,
  fromDevice: boolean,
  limit: AbortSignal,
  payer: ChatPayer | undefined,
  appliesRules = false,
  mayStayInApp = false,
): Promise<Error | undefined> {
  const billsChoice = payer !== undefined;
  const stored = read.status === 'read' ? read.stored : undefined;
  const provider =
    send.executionHarness ?? send.providerType ?? stored?.providerType;
  const refusal = daemonRefusal(send, read, {
    appliesStoredRules:
      appliesRules || appliesChatRules(send, provider, stored),
    allowsHistory:
      !fromDevice && read.status === 'read' && bringsOwedHistory(send, read),
  });
  if (refusal) return refusal;
  if (usesPersonalTurnHost(provider) && choosesCredits(send, stored))
    return (
      creditsRefusal(send, read) ??
      toolsOffRefusal(
        'This agent can only use its personal account in the background service. Your billing choice was kept and nothing was sent.',
      )
    );
  if (
    usesPersonalTurnHost(provider) &&
    gapsWithToolsOff()[provider]?.everyChat.length
  )
    return toolsOffRefusal(
      'This chat still needs tools or settings that are only available in the app. Nothing was sent.',
    );
  if (provider === 'copilot' && read.copilotTurn?.kind !== 'available')
    return toolsOffRefusal(copilotTurnUnavailableMessage(read.copilotTurn));
  if (
    provider !== undefined &&
    provider !== 'claude' &&
    provider !== 'codex' &&
    !usesPersonalTurnHost(provider)
  )
    return toolsOffRefusal(
      'This agent cannot run on the background service yet. Choose a Claude or Codex model, then send again.',
    );
  const thinkingLevel = send.thinkingLevel ?? send.modelConfig?.thinkingLevel;
  if (thinkingLevel === 'persistent' && (fromDevice || provider !== 'codex'))
    return persistentEffortRefusal();
  if (
    provider !== 'claude' &&
    provider !== 'codex' &&
    !usesPersonalTurnHost(provider) &&
    (send.planMode ?? stored?.planMode)
  )
    return toolsOffRefusal(
      "Plan mode cannot be used while this chat's tools are off. Turn plan mode off, then send again.",
    );
  if (
    !usesPersonalTurnHost(provider) &&
    hasTurnBillingChoice(stored) &&
    !billsChoice &&
    (fromDevice || !statesBilling(send))
  )
    return toolsOffRefusal(
      "This chat's billing choice cannot be used while its tools are off.",
    );
  const plugins = send.pluginSelections ?? stored?.pluginSelections;
  if (plugins && hasAnySelections(plugins) && !runsWithWholeChat(send))
    return toolsOffRefusal(
      "This chat's plugins cannot be used while its tools are off.",
    );
  if (
    await untilAborted(
      variablesKeptBy(send.projectId, provider, {
        ownKeyIsLent: mayBorrowClaudeLogin(
          send,
          provider,
          send.model ?? undefined,
          stored?.providerType,
        ),
      }),
      limit,
    ).catch(() => true)
  )
    return toolsOffRefusal(
      withWayOut(
        "The environment variables from your Settings cannot be used while this chat's tools are off.",
      ),
    );
  const row =
    read.status === 'read'
      ? await untilAborted(readChatRow(send), limit).catch(() => undefined)
      : undefined;
  if (row?.staleSessionDetected)
    return toolsOffRefusal(
      "This chat's session can no longer be resumed. Continue in a new chat.",
    );
  const model =
    send.model ??
    (await untilAborted(readChatModel(send, read), limit).catch(
      () => undefined,
    ));
  if (
    model &&
    (!coreDaemonMayRunModel(model, billsChoice) ||
      !matchesTurnModel(provider, model))
  )
    return toolsOffRefusal(
      "This model cannot be used while this chat's tools are off. Choose another model, then send again.",
    );
  const runs = await agentOfChat(model, provider, send.projectId);
  if (typeof runs === 'string')
    return toolsOffRefusal(
      "This Agent cannot be used while this chat's tools are off. Choose the Agent again or choose another model, then send again.",
    );
  if (runs && hasAnySelections(runs.picks) && !runsWithWholeChat(send))
    return toolsOffRefusal(
      "This Agent's skills and plugins cannot be used while this chat's tools are off. Edit the Agent or choose another model, then send again.",
    );
  const staysLocal =
    row !== undefined &&
    stored?.providerType === 'ollama' &&
    (row.executionHarness ?? provider) === provider &&
    runsLocalModel(runs?.model ?? model);
  if (
    stored?.providerType &&
    provider !== stored.providerType &&
    !staysLocal &&
    !send[DEFAULT_MOVED]
  )
    return toolsOffRefusal(
      stored.providerType === 'claude' || stored.providerType === 'codex'
        ? `This chat runs on ${stored.providerType === 'claude' ? 'Claude' : 'Codex'}, and it cannot change agents while its tools are off. Choose one of its models, then send again.`
        : "This chat runs on another agent, and it cannot change agents while its tools are off. Choose one of that agent's models, then send again.",
    );
  if (read.status === 'read') {
    if (read.unreadable.length > 0)
      return toolsOffRefusal(
        "One of this chat's saved settings could not be read, so nothing was sent. Try again, or start a new chat.",
      );
    if (
      CORE_CHAT_HOSTED_TURN_BASE_FIELDS.some(
        (field) => !read.answered.includes(field),
      )
    )
      return toolsOffRefusal(
        "The background service is an older version that cannot tell all of this chat's settings, so nothing was sent. Restart the app, then send again.",
      );
  }
  if (
    !model ||
    provider === undefined ||
    (send.providerType &&
      provider !== send.providerType &&
      !(staysLocal && send.providerType === 'ollama'))
  )
    return toolsOffRefusal(
      'This chat cannot run on the background service yet.',
    );
  if (!fromDevice) {
    const [billing, inherited] = await Promise.all([
      usesPersonalTurnHost(provider)
        ? undefined
        : billingRefusal(
            withStoredPayer(send, stored),
            provider,
            model,
            limit,
            payer,
            mayStayInApp,
          ),
      inheritedPluginsRefusal(send, stored, limit),
    ]);
    const personal = billing ?? inherited;
    if (personal) return personal;
  }
  return (stored?.selectedRepoId && send.selectedRepoId === undefined) ||
    (read.status === 'read' &&
      (await withSettingsOfItsModel(send, read, limit)) !== send)
    ? chatUnread()
    : undefined;
}

export async function assertDaemonCanRun(
  send: RoutedSend,
  {
    fromDevice = false,
    localComposer,
    payer,
    statesPayer,
    sender,
  }: {
    readonly fromDevice?: boolean;
    readonly localComposer?: LocalComposerPress;
    readonly payer?: ChatPayer;
    readonly statesPayer?: boolean;
    readonly sender?: AppSender;
  } = {},
): Promise<void> {
  if (isChatStateConstructionAdmitted()) return;
  const note = takeRouteNote(send);
  if (note?.disconnected) localComposer?.disconnected();
  if (note?.unread && hasOwnDispatcher(send) && !isBotProjectId(send.projectId))
    throw toolsOffRefusal(
      'This chat cannot run on the background service yet.',
    );
  if (note?.blocked) throw note.blocked;
  if (sender || payer || statesPayer) send = { ...send, [STATES_PAYER]: true };
  if (send[PICKED_ROUTE] === 'daemon' && needsDaemonTurn(send)) {
    const limit = AbortSignal.timeout(FALLBACK_CHECK_MS);
    const stored = await untilAborted(
      readStored(send, askedFor(sender, send)),
      limit,
    ).catch(() => ({ status: 'unread' }) as const);
    if (
      stored.status === 'unread' &&
      'disconnected' in stored &&
      stored.disconnected
    )
      localComposer?.disconnected();
    if (stored.status === 'unread' || note?.unread)
      throw chatUnread('before_save', false, 'busy' in stored && stored.busy);
    const refusal = await fallbackRefusal(
      await sendAsItRuns(send, agentNamedBy(send, stored)),
      stored,
      fromDevice,
      limit,
      payer,
    );
    if (refusal) throw refusal;
    return;
  }
  const read = await readStored(send, { sender });
  if (read.status === 'unread') {
    if (read.disconnected) localComposer?.disconnected();
    if (!note || note.unread)
      throw chatUnread('before_save', false, serviceWasBusy(read));
    if (note.daemon) throw note.daemon;
    return;
  }
  if (send[PICKED_ROUTE] === undefined) {
    const refusal = daemonRefusal(send, read);
    if (refusal) throw refusal;
    return;
  }
  const refusal = historyRefusal(send, read, send[PICKED_ROUTE]);
  if (refusal) throw refusal;
  const picked = await pickRoute(send, read, sender).catch((error: unknown) => {
    localComposer?.assertFresh();
    throw error;
  });
  if (picked.route === 'daemon') return;
  localComposer?.assertFresh();
  throw chatUnread();
}

export async function assertDaemonRunsBotChat(send: RoutedSend): Promise<void> {
  const read = await readStored(send);
  if (read.status === 'unread')
    throw chatUnread('before_save', false, serviceWasBusy(read));
  const refusal = daemonRefusal({ ...send, deferredToolsAllowed: true }, read, {
    appliesStoredRules: true,
    bot: true,
  });
  if (refusal) throw refusal;
}

function toolsPermissionRefusal(
  send: StoredSendFields,
  serviceBusy = false,
): CanopyOperationError | undefined {
  if (send.deferredToolsAllowed === false) return undefined;
  const project = send.projectId;
  const botOrAdvisor =
    isBotProjectId(project) ||
    isBotProjectId(project.toLowerCase()) ||
    project === APP_ADVISOR_PROJECT_ID ||
    project.toLowerCase() === APP_ADVISOR_PROJECT_ID;
  return botOrAdvisor
    ? chatTabFieldUnread(
        'deferredToolsAllowed',
        serviceBusy ? SERVICE_BUSY_SEND_MESSAGE : undefined,
      )
    : undefined;
}

const mayBeSaved = (send: StoredSendFields): boolean =>
  isMainHostedPromptSent(send) ||
  unsentMainHostedPrompt(send) !== undefined ||
  mainHostedTurnFor(send, send.userMessageId) !== undefined;

const isMainsOwnSend = (send: StoredSendFields): boolean =>
  send.autoResume !== undefined ||
  send.watcherFired !== undefined ||
  send.managedDelegationDeliveryId !== undefined;

const answersFor = (
  read: HostedTurnSettings,
  field: HostedTurnField,
): boolean =>
  read.status === 'read' &&
  read.answered.includes(field) &&
  !read.unreadable.includes(field);

function assertNoUnknownFork(
  send: StoredSendFields,
  read: HostedTurnSettings,
): void {
  if (
    send.sdkSessionId !== undefined &&
    send.claudeForkSession !== true &&
    send.claudeForkStartsFresh !== true
  )
    throw chatUnread('before_save', false, serviceWasBusy(read));
}

export interface CheckedSession {
  readonly live: string | undefined;
  readonly addedLive: boolean;
}

function assertSessionCurrent(
  send: StoredSendFields,
  { stored, answered }: ReadSettings,
  { live, addedLive }: CheckedSession,
): void {
  if (send.sdkSessionId === undefined || send.claudeForkStartsFresh === true)
    return;
  const sameProvider =
    send.providerType === undefined ||
    stored.providerType === undefined ||
    send.providerType === stored.providerType;
  if (
    sameProvider &&
    (stored.sdkSessionId === undefined ||
      (isBotProjectId(send.projectId) &&
        stored.sdkSessionId !== send.sdkSessionId)) &&
    answered.includes('sdkSessionId') &&
    send.sdkSessionId !== live
  )
    throw chatUnread();
  if (
    addedLive &&
    stored.claudeForkSessionOnNextSend === true &&
    isCoworkWorkspace(send.projectId)
  )
    throw chatUnread();
}

const readBeforeSave = new WeakMap<object, ReadSettings>();

export async function checkStoredChat(
  send: StoredSendFields,
  session?: CheckedSession,
  localComposer?: LocalComposerPress,
): Promise<void> {
  if (isChatStateConstructionAdmitted()) return;
  const note = takeRouteNote(send);
  if (note?.blocked && note.disconnected) localComposer?.disconnected();
  if (note?.blocked) throw note.blocked;
  const read = await readStored(send);
  if (read.status === 'unread' && read.disconnected)
    localComposer?.disconnected();
  const refusal =
    folderRefusal(send, read, 'before_save') ??
    (read.status === 'read' ? sessionRefusal(read, 'before_save') : undefined);
  if (refusal) throw refusal;
  if (
    read.status === 'read' &&
    read.unreadable.includes('deferredToolsAllowed')
  )
    throw chatUnread();
  if (
    send.startFreshSession &&
    send.claudeForkStartsFresh !== true &&
    (read.status === 'unread' ||
      (read.status === 'read' &&
        read.stored.claudeForkSessionOnNextSend &&
        read.stored.forkedFrom?.resumePointRequired))
  )
    throw chatUnread('before_save', false, serviceWasBusy(read));
  if (read.status === 'unread') {
    assertNoUnknownFork(send, read);
    if (startsAfreshUnread(send))
      throw chatUnread(
        'before_save',
        serviceWasAway(read),
        serviceWasBusy(read),
      );
  }
  if (read.status !== 'read') return;
  if (session) assertSessionCurrent(send, read, session);
  const turn = mainHostedTurnFor(send, send.userMessageId);
  if (turn) readBeforeSave.set(turn, read);
}

export const CHOICES_UNREAD_MESSAGE =
  "This chat's billing choice, plugins or plan settings couldn't be read, so your message was not sent. Try again.";

const FILLED_IN = Symbol('choices main filled in');
type ChoiceField =
  | 'aiCreditsRouting'
  | 'subscriptionBillingOverride'
  | 'pluginSelections'
  | 'codexProposalMode';

const filledIn = (send: object): readonly string[] =>
  (Reflect.get(send, FILLED_IN) as readonly string[] | undefined) ?? [];

export function asNamedBySender<T extends object>(send: T): T {
  const filled = filledIn(send);
  if (filled.length === 0) return send;
  const named = { ...send };
  Reflect.deleteProperty(named, FILLED_IN);
  for (const field of filled) Reflect.deleteProperty(named, field);
  return named;
}

function usesProposalMode(
  send: StoredSendFields,
  read: HostedTurnSettings,
): boolean {
  const harness =
    send.executionHarness ??
    (send.model &&
      resolveFreshPinHarness(send.model, { intent: 'turn-routing' })) ??
    send.providerType ??
    (read.status === 'read' ? read.stored.providerType : undefined);
  return harness === undefined || harness === 'codex';
}

export function withChoicesOf<T extends StoredSendFields>(
  send: T,
  read: HostedTurnSettings,
): T {
  if (read.status === 'missing') return send;
  const billing =
    send.aiCreditsRouting === undefined &&
    send.subscriptionBillingOverride === undefined;
  const plugins = send.pluginSelections === undefined;
  const proposal =
    send.codexProposalMode === undefined && usesProposalMode(send, read);
  const needed: HostedTurnField[] = [
    ...(billing
      ? (['aiCreditsRouting', 'subscriptionBillingOverride'] as const)
      : []),
    ...(plugins ? (['pluginSelections'] as const) : []),
    ...(proposal ? (['proposalMode'] as const) : []),
  ];
  if (needed.length === 0) return send;
  if (read.status !== 'read' || needed.some((each) => !answersFor(read, each)))
    throw new MessageRefusedBeforeSaveError(
      serviceWasBusy(read) ? SERVICE_BUSY_SEND_MESSAGE : CHOICES_UNREAD_MESSAGE,
    );
  const { stored } = read;
  const choices: Partial<Pick<ChatSendMessageRequest, ChoiceField>> = {
    ...(billing && {
      aiCreditsRouting: effectiveTabAiCreditsRouting(
        stored.aiCreditsRouting,
        billedProviderFor(stored.providerType, send.executionHarness),
      ),
      subscriptionBillingOverride: stored.subscriptionBillingOverride,
    }),
    ...(plugins && { pluginSelections: stored.pluginSelections }),
    ...(proposal && { codexProposalMode: stored.proposalMode }),
  };
  const filled = [
    ...filledIn(send),
    ...Object.entries(choices).flatMap(([field, value]) =>
      value === undefined ? [] : [field],
    ),
  ];
  return {
    ...send,
    ...choices,
    ...(filled.length > 0 && { [FILLED_IN]: filled }),
  };
}

const keepsMainsRule = (send: StoredSendFields): boolean =>
  isMainsOwnSend(send) ||
  send.resumesInterruptedTurn === true ||
  send.initiationSource === 'automation' ||
  send.initiationSource === 'hook' ||
  send.hiddenContext?.kind === 'canopy-watcher-event' ||
  send.agentSent !== undefined;

const needsStoredChoices = (send: StoredSendFields): boolean =>
  (send.remoteInput === true || !keepsMainsRule(send)) &&
  !isBotProjectId(send.projectId) &&
  send.projectId !== PIPELINE_EDITOR_PROJECT_ID &&
  !isChatStateConstructionAdmitted();

export async function withStoredChoices<T extends StoredSendFields>(
  send: T,
  localComposer?: LocalComposerPress,
  requireConnectedChoices = false,
): Promise<T> {
  if (!needsStoredChoices(send)) return send;
  const read = await readStored(send);
  if (read.status === 'unread' && read.disconnected) {
    localComposer?.disconnected();
    if (requireConnectedChoices)
      throw new BackgroundServiceRefusedBeforeSaveError(undefined);
  }
  return withChoicesOf(send, read);
}

export async function withOnlyStoredSession(
  request: ChatSendMessageRequest,
): Promise<ChatSendMessageRequest> {
  const next: ChatSendMessageRequest & ChatSendRouteFacts = {
    ...request,
    [SENT_BY_DEVICE]: true,
  };
  delete next.aiCreditsRouting;
  delete next.subscriptionBillingOverride;
  delete next.sdkSessionId;
  delete next.codexReconstructionSeedId;
  delete next.globalInstructionsSnapshot;
  delete next.claudeForkSession;
  delete next.claudeForkResumeAt;
  delete next.claudeForkStartsFresh;
  delete next.claudeForkToolResults;
  const hosted = mainHostedTurnsAvailable();
  const handOff = deviceHandOffRefusal(next, hosted);
  if (handOff) throw handOff;
  const read = await readStored(request);
  const refusal = folderRefusal(request, read, 'before_save');
  if (refusal) throw refusal;
  if (read.status === 'read') {
    const send = withRouteSettings(next, read);
    const turnedOff = deviceHandOffRefusal(send, hosted);
    if (turnedOff) throw turnedOff;
    return send;
  }
  if (read.status === 'unread' && request.sdkSessionId !== undefined)
    throw chatUnread('before_save', false, serviceWasBusy(read));
  return next;
}
