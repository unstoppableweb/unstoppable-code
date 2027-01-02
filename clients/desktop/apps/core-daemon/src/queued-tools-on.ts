import { daemonProviderOfModel } from './agent-provider-turn-harness';
import type { SecretPresence } from '@canopy/core-runtime/node/agent/secrets';
import {
  gapsWithToolsOff,
  SENT_BY_APP_FIELDS,
  TOOLS_ON_GAPS,
  toolsOnTurnReason,
  turnCapabilityProvider,
  toolsOnUseReason,
  usesPersonalTurnHost,
  type ToolsOnMainReason,
} from '@canopy/core-runtime/node/agent/tools-on-turns';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { chatInheritsProjectDefaults } from '@canopy/protocol/plugins/selections';
import {
  canopyJsonValueSchemaWithin,
  type CanopyJsonValue,
  type CoreChatTurnLaunchIntent,
  type WorkerAgentHarness,
  type WorkerAgentTurnCapabilities,
  type WorkerAgentTurnCredentialRoute,
} from '@canopy/protocol/canopy-core';
import {
  DAEMON_TURN_CAPABILITIES_NO_APP,
  refusedWithUnreadyPicks,
  turnCapabilitiesUnread,
  type DaemonTurnCapabilitiesRequest,
} from './agent-interface-requests';
import {
  agentLeftChat,
  isAgentModelId,
  nativeModelHarness,
  type TurnAgent,
} from './chat-turn-agents';
import { mergeChatPluginSelections } from './chat-repository-port';
import type { TurnMcpTrialCapabilities } from './agent-turn-capabilities';
import { isSendHeldToItsBots } from './bots-turn-origins';
import type { ClaudeSetupCheck } from './claude-setup-check';
import { isWorkflowAssistantProject } from './chat-host-workflow-scopes';
import {
  isScheduleRow,
  onlyAWatcherSent,
  rowIsAgents,
} from './chat-queued-row-sender';
import type { ChatTab } from './chat-turn-dispatch-match';
import type { DaemonCopilotTurnAvailability } from './copilot-turn-availability';
import {
  missesGatewayRead,
  type DaemonGatewayModels,
} from './chat-turn-gateway-models';
import type {
  DaemonChatTurnAttemptFacts,
  DaemonChatTurnAttemptKey,
} from './chat-turn-launch';
import {
  isOllamaTurn,
  runsLocalModel,
  runsOnOllama,
} from './chat-turn-provider';
import {
  needsLentVariables,
  savedClaudeFolder,
  turnMissesVariables,
} from './chat-turn-settings-environment';
import {
  mayUseChatTools,
  requestStarter,
  sentByAutomation,
  startsAsTyped,
  type DaemonTurnStarter,
} from './chat-turn-starter';
import type { PluginRefusalNote, WaitingSender } from './plugin-refusal-note';
import { namesReadableOwner } from './chat-work-context';
import { isOpenCodeModelId } from './opencode-runtime-probe';

export interface QueuedToolsOnSource {
  readonly voiceHandoff?: boolean;
  readonly scoped?: true;
  readonly starter?: DaemonTurnStarter;
  readonly remoteBridge?: unknown;
  readonly pairedSender?: unknown;
  readonly queueEntryId?: string;
  readonly sendWhileRunning?: unknown;
  readonly request?: object;
  readonly toolsOnUse?:
    | ToolsOnMainReason
    | 'ready'
    | 'unread'
    | 'unanswered'
    | 'no_app';
  readonly onUnchecked?: (noteRefusal: () => void) => void;
  readonly mayRunLimited?: true;
  readonly bringsOwedHistory?: true;
  readonly agentMayRun?: true;
  readonly givenNoSecrets?: boolean;
  readonly launchedByService?: boolean;
  readonly waitsForSecrets?: true;
}

const PICKS_MS = 8_000;
const PICKS_MAX = 262_144;
const NO_PICKS = { collectionIds: [], skillRefs: [], pluginRefs: [] };

const field = (value: object, key: string): unknown => Reflect.get(value, key);

function mayRunAsAPersons(request: object): boolean {
  const source = field(request, 'initiationSource');
  const hidden = field(request, 'hiddenContext');
  const woken =
    typeof hidden === 'object' &&
    hidden !== null &&
    field(hidden, 'kind') === 'canopy-watcher-event';
  const byWatcher = field(request, 'watcherFired') !== undefined;
  return (
    (source === undefined || source === 'user') &&
    (!woken || byWatcher) &&
    SENT_BY_APP_FIELDS.every(
      (key) =>
        key === 'watcherFired' ||
        (key === 'watcherDeliveryId' && byWatcher) ||
        field(request, key) === undefined,
    )
  );
}

const NOT_IN_A_HOOKS_ROW = [
  ...SENT_BY_APP_FIELDS,
  'agentSenderProvenance',
  'asyncQuestionId',
  'delegationNoticeBatchId',
  'hiddenContext',
  'nativeAutomationRunInputId',
  'nativeAutomationScheduleId',
  'remoteInput',
] as const;

export function startedByHook({
  request,
  starter,
}: Pick<QueuedToolsOnSource, 'request' | 'starter'>): boolean {
  return (
    request !== undefined &&
    field(request, 'initiationSource') === 'hook' &&
    starter !== undefined &&
    mayUseChatTools(starter) &&
    NOT_IN_A_HOOKS_ROW.every((key) => field(request, key) === undefined)
  );
}

type HeldRow = Pick<
  QueuedToolsOnSource,
  'request' | 'starter' | 'scoped' | 'pairedSender' | 'remoteBridge'
>;

const isSentHere = ({ scoped, pairedSender, remoteBridge }: HeldRow): boolean =>
  scoped === undefined &&
  pairedSender === undefined &&
  remoteBridge === undefined;

export const isHeldWakeUp = (row: HeldRow): boolean =>
  row.request !== undefined &&
  field(row.request, 'watcherFired') !== undefined &&
  mayRunAsAPersons(row.request) &&
  row.starter !== undefined &&
  !mayUseChatTools(row.starter) &&
  isSentHere(row);

export const isRowHeldToItsBots = (row: HeldRow): boolean =>
  isHeldWakeUp(row) ||
  (row.request !== undefined &&
    rowIsAgents(row.request) &&
    row.starter !== undefined &&
    isSendHeldToItsBots(row.request, row.starter) &&
    isSentHere(row));

export const savesItsSender = (request: object): boolean =>
  isRowHeldToItsBots({ request, starter: requestStarter(request) });

function hookNeedsApp(
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent,
  agent: string,
  request: object | undefined,
): boolean {
  return (
    (agent !== 'claude' && agent !== 'codex') ||
    (tab.executionContext != null && tab.executionContext !== 'personal') ||
    (intent.mode?.planMode ?? tab.planMode) === true ||
    ['fileReferences', 'attachmentPaths'].some(
      (key) => request !== undefined && field(request, key) !== undefined,
    )
  );
}

function turnReason(
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent,
  agent: WorkerAgentHarness | null,
  {
    starter,
    remoteBridge,
    pairedSender,
    queueEntryId,
    sendWhileRunning,
    request,
    mayRunLimited,
    bringsOwedHistory,
    agentMayRun,
  }: QueuedToolsOnSource,
  servesGatewayModel: boolean,
  gaps: Parameters<typeof toolsOnTurnReason>[1] = TOOLS_ON_GAPS,
): ToolsOnMainReason | undefined {
  const model = intent.model.selectedModelId ?? tab.model;
  const runsOn =
    model && (nativeModelHarness(model) ?? daemonProviderOfModel(model));
  const scheduled = request !== undefined && isScheduleRow(request);
  const byHook = startedByHook({ request, starter });
  const queued = queueEntryId !== undefined || sendWhileRunning !== undefined;
  const queuedDevice = pairedSender ?? (queued ? remoteBridge : undefined);
  const turn = {
    agent: agent ?? undefined,
    unread: request === undefined,
    personsMessage:
      byHook ||
      mayRunLimited === true ||
      agentMayRun === true ||
      (starter === 'ordinary' &&
        request !== undefined &&
        (mayRunAsAPersons(request) || scheduled)),
    pairedDevice:
      (remoteBridge !== undefined && !queued) ||
      (queuedDevice === undefined &&
        request !== undefined &&
        field(request, 'remoteInput') === true),
    planMode: false,
    modelOnlyInApp: Boolean(
      model &&
      (runsOn && !(agent === 'opencode' && servesGatewayModel)
        ? runsOn !== agent
        : !servesGatewayModel),
    ),
    modelOfAnotherAgent:
      usesPersonalTurnHost(agent ?? undefined) &&
      runsOn !== undefined &&
      runsOn !== agent &&
      !(agent === 'opencode' && (runsOn === 'claude' || runsOn === 'codex')),
    thinkingLevel: intent.model.thinkingLevel,
    owesHistory: tab.providerSwitchSeedPending === true,
  };
  const reason = toolsOnTurnReason(turn, gaps);
  if (reason !== undefined) return reason;
  if (byHook && (!agent || hookNeedsApp(tab, intent, agent, request)))
    return 'not_a_persons_message';
  const notTyped =
    scheduled ||
    byHook ||
    mayRunLimited === true ||
    (request !== undefined && field(request, 'watcherFired') !== undefined);
  if (
    turn.thinkingLevel === 'persistent' &&
    ((notTyped && !scheduled) || intent.model.persistent === undefined)
  )
    return 'persistent_effort';
  const bringsHistory =
    bringsOwedHistory === true && intent.defaultRoute?.moved !== true;
  return tab.staleSessionDetected !== undefined ||
    (notTyped && turn.owesHistory && !bringsHistory)
    ? 'earlier_messages_owed'
    : undefined;
}

export function queuedToolsOnReason(
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent,
  agent: WorkerAgentHarness | null,
  source: QueuedToolsOnSource,
): ToolsOnMainReason | undefined {
  const { toolsOnUse = 'settings_unread' } = source;
  const ready = toolsOnUse === 'ready';
  const reason = turnReason(
    tab,
    intent,
    agent,
    {
      ...source,
      ...(ready && isHeldWakeUp(source) && { mayRunLimited: true }),
    },
    ready,
  );
  if (reason !== undefined) return reason;
  if (
    toolsOnUse === 'unread' ||
    toolsOnUse === 'unanswered' ||
    toolsOnUse === 'no_app'
  )
    return 'settings_unread';
  return ready ? undefined : toolsOnUse;
}

export interface QueuedToolsOnPorts {
  readonly claudeSetupNeedsMain?: ClaudeSetupCheck;
  readonly canCheckTools?: () => boolean;
  readonly canLimitWholeTurn?: () => boolean;
  readonly gatewayModels?: Pick<DaemonGatewayModels, 'resolve'>;
  readonly confirmPayer?: () => Promise<
    | WorkerAgentTurnCredentialRoute
    | 'credits_cannot_pay'
    | 'refused'
    | 'objected'
    | 'unanswered'
    | 'unread'
    | undefined
  >;
  readonly secrets: (givenNone?: boolean) => Promise<
    | {
        states: readonly SecretPresence[];
        saved?: readonly SecretPresence[];
        guarded: boolean;
      }
    | undefined
  >;
  readonly ambientTurn?: (
    givenNone?: boolean,
  ) => Promise<'yes' | 'no' | 'unknown' | undefined>;
  readonly paysOnlyInApp?: DaemonChatTurnAttemptFacts['paysOnlyInApp'];
  readonly copilotSignInIsInApp?: () => Promise<boolean>;
  readonly copilotWaitsForApp?: () => Promise<boolean>;
  readonly copilotTurn?: DaemonCopilotTurnAvailability;
  readonly runsAs?: (model: string) => Promise<TurnAgent | undefined>;
  readonly appServesCoworkCopilot?: () => boolean;
  readonly capabilities?: (
    request: DaemonTurnCapabilitiesRequest,
    signal: AbortSignal,
  ) => Promise<WorkerAgentTurnCapabilities>;
  readonly onRefused?: PluginRefusalNote;
  readonly trialMcpServers?: TurnMcpTrialCapabilities['trialMcpServers'];
  readonly appMayConnect?: () => boolean;
  readonly appConnected?: () => boolean;
}

async function servesGatewayModel(
  { gatewayModels }: QueuedToolsOnPorts,
  scope: DaemonChatTurnAttemptKey['scope'],
  model: string | null,
  agent: WorkerAgentHarness | null,
  executionContext: string | null | undefined,
): Promise<boolean | 'unread'> {
  if (agent === 'opencode' && model) return !isOpenCodeModelId(model.trim());
  if (!gatewayModels || !model || (agent !== 'claude' && agent !== 'codex'))
    return false;
  if (nativeModelHarness(model) || daemonProviderOfModel(model)) return false;
  const read = await gatewayModels
    .resolve(model, { scope, provider: agent, executionContext })
    .catch(() => undefined);
  if (!read || missesGatewayRead(read)) return 'unread';
  return (
    (read.kind === 'organization' || read.kind === 'credits') &&
    read.model === model &&
    read.harness === agent
  );
}

const asJson = (value: unknown): CanopyJsonValue | undefined =>
  value === undefined
    ? undefined
    : canopyJsonValueSchemaWithin(PICKS_MAX).parse(
        JSON.parse(JSON.stringify(value)),
      );

export const isTypedByPerson = ({
  starter,
  request,
}: QueuedToolsOnSource): boolean =>
  starter === 'ordinary' &&
  request !== undefined &&
  mayRunAsAPersons(request) &&
  field(request, 'watcherFired') === undefined;

const sentByDevice = ({
  pairedSender,
  remoteBridge,
  request,
}: QueuedToolsOnSource): boolean =>
  pairedSender !== undefined ||
  remoteBridge !== undefined ||
  (request !== undefined && field(request, 'remoteInput') === true);

const personHereMayGiveSecrets = (source: QueuedToolsOnSource): boolean =>
  isTypedByPerson(source) &&
  source.scoped !== true &&
  !sentByDevice(source) &&
  source.request !== undefined &&
  !rowIsAgents(source.request);

const SENT_BY_OTHERS: ReadonlySet<DaemonTurnStarter | undefined> = new Set([
  'bot',
  'outside_agent',
  'outside_event',
  'outside_event_held',
]);

function waitingSender(source: QueuedToolsOnSource): WaitingSender | undefined {
  const { request, starter, scoped } = source;
  if (request === undefined) return undefined;
  if (
    scoped ||
    rowIsAgents(request) ||
    sentByAutomation(request) ||
    field(request, 'delegationNoticeBatchId') !== undefined
  )
    return 'other';
  if (isTypedByPerson(source)) return 'person';
  const from = field(request, 'initiationSource');
  return from === 'automation' ||
    from === 'hook' ||
    SENT_BY_OTHERS.has(starter) ||
    SENT_BY_APP_FIELDS.some((key) => field(request, key) !== undefined)
    ? 'other'
    : undefined;
}

function mayRunWithSecrets(
  agent: WorkerAgentHarness,
  source: QueuedToolsOnSource,
): boolean {
  if (agent === 'codex') return personHereMayGiveSecrets(source);
  return agent !== 'copilot' || !sentByDevice(source);
}

const mayMissPicks = (request: object | undefined): boolean =>
  request !== undefined &&
  (sentByAutomation(request) ||
    rowIsAgents(request) ||
    field(request, 'watcherFired') !== undefined ||
    field(request, 'watcherDeliveryId') !== undefined);

export async function queuedPayerGap(
  source: QueuedToolsOnSource,
  ports: QueuedToolsOnPorts,
  lent = false,
  inNamedFolder = false,
): Promise<
  | 'billing'
  | 'credits_cannot_pay'
  | 'settings_environment'
  | 'unread'
  | undefined
> {
  const answer = await ports
    .confirmPayer?.()
    .catch(() => 'unanswered' as const);
  const byWatcher =
    source.request !== undefined && onlyAWatcherSent(source.request);
  if (answer === 'unanswered' && (isTypedByPerson(source) || byWatcher))
    return 'unread';
  const payer =
    answer === 'unanswered' || answer === 'objected' ? 'unread' : answer;
  if (source.agentMayRun) {
    if (payer === 'unread') return payer;
    if (payer === 'refused' || payer === 'credits_cannot_pay') return undefined;
  }
  if (payer === 'credits_cannot_pay')
    return isTypedByPerson(source) ? payer : 'billing';
  if (answer === 'unread' && byWatcher && !lent && !inNamedFolder)
    return undefined;
  const unconfirmed =
    payer === undefined || payer === 'refused' || payer === 'unread';
  if (lent && (unconfirmed || payer === 'native'))
    return 'settings_environment';
  return unconfirmed ? 'billing' : undefined;
}

const isPreparedByItsLaunch = (
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent,
  source: QueuedToolsOnSource,
  model: string,
): boolean =>
  source.launchedByService === true &&
  nativeModelHarness(model) === 'claude' &&
  (intent.mode?.planMode ?? tab.planMode) !== true &&
  source.voiceHandoff !== true &&
  source.scoped !== true &&
  !sentByDevice(source) &&
  source.request !== undefined &&
  (personHereMayGiveSecrets(source) || isScheduleRow(source.request));

const UNREAD_USES: ReadonlySet<QueuedToolsOnSource['toolsOnUse']> = new Set([
  'secrets_unread',
  'settings_unread',
  'variables_unread',
]);

export async function readQueuedToolsOnUse(
  ...read: Parameters<typeof readToolsOnUse>
): Promise<QueuedToolsOnSource['toolsOnUse']> {
  const use = await readToolsOnUse(...read);
  const [, , , , source] = read;
  return (source.agentMayRun && UNREAD_USES.has(use)) ||
    (source.waitsForSecrets && use === 'secrets_unread')
    ? 'unread'
    : use;
}

async function readToolsOnUse(
  { scope, chatId }: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent,
  agent: WorkerAgentHarness | null,
  source: QueuedToolsOnSource,
  ports: QueuedToolsOnPorts,
  toolsOff = false,
): Promise<QueuedToolsOnSource['toolsOnUse']> {
  const gaps = toolsOff ? gapsWithToolsOff() : TOOLS_ON_GAPS;
  const named = intent.model.selectedModelId ?? tab.model ?? null;
  const found =
    named !== null && isAgentModelId(named)
      ? await ports.runsAs?.(named).catch(() => undefined)
      : undefined;
  const runs =
    found && !agentLeftChat(found, agent, tab.providerType) ? found : undefined;
  const model = runs?.model ?? named;
  const runsNatively = agent === 'claude' || agent === 'codex';
  const served =
    runs !== undefined ||
    (runsNatively && isOllamaTurn({ model })) ||
    (await servesGatewayModel(
      ports,
      scope,
      model,
      agent,
      tab.executionContext,
    ));
  const waits = served === 'unread' && source.agentMayRun === true;
  const serves = served === true || waits;
  const reason = turnReason(tab, intent, agent, source, serves, gaps);
  if (!agent || reason !== undefined) return reason;
  if (waits) return 'unread';
  if (!runsNatively && !namesReadableOwner(tab.executionContext))
    return 'billing';
  if (!runsNatively && !model) return 'model_only_in_app';
  const somebodyPays = runsNatively && !runsOnOllama(tab.providerType, model);
  if (
    !toolsOff &&
    agent === 'claude' &&
    somebodyPays &&
    !runs &&
    model !== null &&
    isPreparedByItsLaunch(tab, intent, source, model)
  )
    return 'ready';
  const paysOnlyInApp = somebodyPays
    ? ((await ports
        .paysOnlyInApp?.({ scope, chatId }, agent, model)
        .catch(() => undefined)) ?? true)
    : false;
  const chosen = Boolean(
    tab.aiCreditsRouting?.active || tab.subscriptionBillingOverride,
  );
  const secrets = await ports
    .secrets(source.givenNoSecrets)
    .catch(() => undefined);
  const states = secrets?.states;
  const withheld =
    secrets?.guarded === true &&
    (source.givenNoSecrets === true || (runsNatively && runsLocalModel(model)));
  const variablesOf = { workspaceId: scope.projectId, agent };
  const lent =
    !source.scoped &&
    !runsOnOllama(tab.providerType, model) &&
    needsLentVariables(variablesOf);
  const inNamedFolder =
    !source.scoped &&
    agent === 'claude' &&
    !runsOnOllama(tab.providerType, model) &&
    savedClaudeFolder(scope.projectId) !== undefined;
  const kept = toolsOnUseReason(
    agent,
    {
      paidInApp: paysOnlyInApp === true && !source.agentMayRun,
      checksSecrets:
        secrets?.guarded === true && mayRunWithSecrets(agent, source),
      secrets:
        states === undefined
          ? 'unknown'
          : ((['unknown', 'present'] as const).find(
              (state) =>
                states.includes(state) && !(withheld && state === 'present'),
            ) ?? 'absent'),
      settingsVariables: turnMissesVariables({
        ...variablesOf,
        givenNone: source.scoped === true,
        appLends: lent,
        inNamedFolder,
      }),
    },
    gaps,
  );
  const runsUnread = runs !== undefined || isOllamaTurn({ model });
  const byHook = startedByHook(source);
  if (
    kept === 'secrets_unread' &&
    runsUnread &&
    !source.agentMayRun &&
    !source.waitsForSecrets
  )
    return 'model_only_in_app';
  if (kept === 'secrets_unread' && byHook) return 'not_a_persons_message';
  if (kept !== undefined) return kept;
  if (paysOnlyInApp === 'sign_in_unread' && !source.agentMayRun)
    return 'unread';
  const appNamesPayer =
    somebodyPays &&
    (paysOnlyInApp === 'ask_app' ||
      (paysOnlyInApp && source.agentMayRun === true) ||
      chosen ||
      source.voiceHandoff === true);
  if (source.voiceHandoff && !model) return 'billing';
  if (lent || inNamedFolder || appNamesPayer) {
    const gap = await queuedPayerGap(source, ports, lent, inNamedFolder);
    if (gap !== undefined) return gap;
  }
  const provider = turnCapabilityProvider(agent);
  const notReady = byHook ? 'not_a_persons_message' : 'picks_not_ready';
  if (!ports.capabilities || !provider) return notReady;
  const ask = ports.capabilities;
  let askedTheApp = false;
  const read: typeof ask = async (...asked) => {
    askedTheApp ||= ports.appConnected?.() === true;
    const answer = await ask(...asked);
    return mayMissPicks(source.request) && !isBotProjectId(scope.projectId)
      ? answer
      : refusedWithUnreadyPicks(answer);
  };
  const waitingId = source.request && field(source.request, 'userMessageId');
  const noteRefused = (reasons: readonly string[]): void => {
    if (byHook || typeof waitingId !== 'string') return;
    const sender = waitingSender(source);
    ports.onRefused?.({
      scope: {
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
        chatId,
      },
      messageId: waitingId,
      ...(sender && { waitingSender: sender }),
      picks: [
        ...(tab.pluginSelections?.pluginRefs ?? []),
        ...(runs?.picks.pluginRefs ?? []),
      ],
      reasons,
    });
  };
  const planMode = (intent.mode?.planMode ?? tab.planMode) === true;
  const asTyped = source.starter !== undefined && startsAsTyped(source.starter);
  const nobodyLogsIn =
    !isBotProjectId(scope.projectId) &&
    (source.starter === 'outside_agent' ||
      (source.request !== undefined &&
        (rowIsAgents(source.request) ||
          Reflect.get(source.request, 'writtenByPerson') !== true)));
  const capabilitiesFor = async (
    asked: DaemonTurnCapabilitiesRequest['provider'],
    providerId: WorkerAgentHarness,
  ): Promise<WorkerAgentTurnCapabilities> => {
    const request: DaemonTurnCapabilitiesRequest = {
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      chatId,
      provider: asked,
      selections: asJson(
        runs
          ? mergeChatPluginSelections(
              tab.pluginSelections ?? NO_PICKS,
              runs.picks,
            )
          : tab.pluginSelections,
      ),
      turnedOff: asJson(tab.disabledGlobalPluginSelections),
      inheritsProjectDefaults: chatInheritsProjectDefaults(tab),
    };
    const found = await read(request, AbortSignal.timeout(PICKS_MS));
    if (
      toolsOff ||
      byHook ||
      found.unprepared.length === 0 ||
      turnCapabilitiesUnread(found)
    )
      return found;
    const trial = await ports.trialMcpServers?.({
      providerId,
      scope: {
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
        chatId,
      },
      cwdRootId: intent.cwdRootId,
      planMode,
      attended: asTyped && !(source.request && isScheduleRow(source.request)),
    });
    if (!trial) return found;
    try {
      return await read(
        { ...request, mcp: trial.asked },
        AbortSignal.timeout(PICKS_MS),
      );
    } finally {
      trial.end();
    }
  };
  const uncheckedAs = (
    found: WorkerAgentTurnCapabilities,
  ): 'unread' | 'unanswered' | 'no_app' | undefined => {
    if (byHook || !turnCapabilitiesUnread(found)) return undefined;
    if (source.agentMayRun) return 'unread';
    return !askedTheApp &&
      found.unprepared.includes(DAEMON_TURN_CAPABILITIES_NO_APP)
      ? 'no_app'
      : 'unanswered';
  };
  try {
    const own = await capabilitiesFor(provider, agent);
    const unchecked = uncheckedAs(own);
    if (unchecked) {
      if (unchecked !== 'unread')
        source.onUnchecked?.(() => noteRefused(own.unprepared));
      return unchecked;
    }
    const picked =
      own.plugins.length + own.skills.length + (own.mcpServers?.length ?? 0);
    if (byHook && picked > 0) return 'not_a_persons_message';
    const runsWithoutItsServers =
      agent === 'codex' && !asTyped && (own.mcpServers?.length ?? 0) > 0;
    const leavesOutServers =
      runsWithoutItsServers &&
      !isBotProjectId(scope.projectId) &&
      !isWorkflowAssistantProject(scope.projectId) &&
      sentByAutomation(source.request);
    if (source.agentMayRun && runsWithoutItsServers && !leavesOutServers)
      return notReady;
    if (
      planMode &&
      agent === 'codex' &&
      !leavesOutServers &&
      (own.mcpServers?.length ?? 0) > 0
    )
      return 'plan_mode';
    const loggedOut = nobodyLogsIn
      ? (own.skippedPicks ?? []).filter(({ cause }) => cause === 'login')
      : [];
    const refused = [
      ...own.unprepared,
      ...loggedOut.map(({ reason }) => reason),
    ];
    if (refused.length > 0) noteRefused(refused);
    return refused.length > 0 ||
      (toolsOff && own.plugins.length + own.skills.length > 0)
      ? notReady
      : 'ready';
  } catch {
    if (source.agentMayRun) return 'unread';
    if (byHook) return notReady;
    source.onUnchecked?.(() =>
      noteRefused(["The app couldn't check this chat's skills and plugins."]),
    );
    return 'unanswered';
  }
}
