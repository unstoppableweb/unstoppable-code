import {
  agentMessagesGetSecrets,
  turnPreparationRefusal,
  usesPersonalTurnHost,
} from '@canopy/core-runtime/node/agent/tools-on-turns';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CoreChatTurnLaunchIntentSchema,
  WORKER_AGENT_HARNESSES,
  type CoreChatCoworkStarter,
  type CoreChatCoworkTurnHost,
  type CoreChatTurnLaunchIntent,
  type WorkerAgentHarness,
  type WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isDaemonProviderHarness } from './agent-provider-turn-harness';
import { isDaemonWorktreeScope } from './agent-turn-approval-authority';
import {
  checksRulesInFullAccess,
  isWorkflowAssistantProject,
} from './chat-host-workflow-scopes';
import {
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptGiven,
} from './chat-host-ports';
import { givenBy } from './chat-turn-given';
import { isCoworkRoot } from './chat-turn-instructions';
import type { DaemonChatTurnAttemptKey } from './chat-turn-launch';
import type { DaemonApprovalRuleTiersReader } from './approvals';
import { isOllamaTurn, runsOnOllama } from './chat-turn-provider';
import {
  needsLentVariables,
  savedClaudeFolder,
  turnMissesVariables,
  turnVariablesUnread,
} from './chat-turn-settings-environment';
import { sentByAutomation } from './chat-turn-starter';
import type { ClaudeSetupCheck } from './claude-setup-check';
import {
  coworkResumeStaysInApp,
  coworkRowGetsSecrets,
  coworkRowStarter,
  coworkStartRefused,
  coworkTurnHost,
  namedCoworkStarter,
  queuedCoworkTurnHost,
} from './cowork-turn-gaps';
import { isWholeTurnAgent } from './whole-turn-agents';
import {
  coworkTurnLeftInApp,
  type CoworkSecretsCheck,
  type CoworkTurnLeft,
} from './cowork-turn-left-in-app';
import {
  isHeldWakeUp,
  isRowHeldToItsBots,
  queuedPayerGap,
  queuedToolsOnReason,
  readQueuedToolsOnUse,
  startedByHook,
  type QueuedToolsOnPorts,
  type QueuedToolsOnSource,
} from './queued-tools-on';
import { namesReadableOwner } from './chat-work-context';

export type ChatTab = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];

type DefaultRoute = CoreChatTurnLaunchIntent['defaultRoute'];

export function harnessOf(
  tab: ChatTab,
  route: DefaultRoute,
  movedFrom: ReadonlySet<string>,
): WorkerAgentHarness | null {
  if (route?.moved === true) return route.provider;
  const provider = route?.provider ?? tab.providerType;
  if (provider === 'ollama')
    return tab.executionHarness === 'claude' || tab.executionHarness === 'codex'
      ? tab.executionHarness
      : null;
  const harness = WORKER_AGENT_HARNESSES.find((known) => known === provider);
  if (!harness) return null;
  return tab.executionHarness === undefined ||
    tab.executionHarness === harness ||
    movedFrom.has(tab.executionHarness)
    ? harness
    : null;
}

type LedgerReader = Partial<
  Pick<ChatStateV2Repository, 'getTurnLaunchAttempts'>
>;

export async function chatMovedFrom(
  repository: LedgerReader,
  key: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent,
): Promise<Set<string>> {
  const view = await repository
    .getTurnLaunchAttempts?.(key.scope)
    .then((read) => new ChatTurnLaunchAttemptsView(read, 0))
    .catch(() => undefined);
  return movedFromAttempts(view, key.chatId, tab, intent);
}

export function movedFromAttempts(
  view: ChatTurnLaunchAttemptsView | undefined,
  chatId: string,
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent,
): Set<string> {
  const stored = tab.providerType;
  const from = new Set<string>();
  const add = (
    claimed: Pick<CoreChatTurnLaunchIntent, 'defaultRoute' | 'harness'>,
  ): void => {
    const named = claimed.harness?.providerType;
    if (
      claimed.defaultRoute?.moved === true &&
      claimed.defaultRoute.provider === stored &&
      named != null &&
      named !== stored
    )
      from.add(named);
  };
  add(intent);
  for (const record of view?.toLedger().records ?? []) {
    if (record.chatId !== chatId || record.claim === undefined) continue;
    const parsed = CoreChatTurnLaunchIntentSchema.safeParse(record.intent);
    if (parsed.success) add(parsed.data);
  }
  return from;
}

export interface DaemonTurnRunMode {
  readonly approvalMode: string | undefined;
  readonly planMode: boolean;
}

export interface DaemonTurnRuleFacts {
  readonly projectId: string;
  readonly model: string | null | undefined;
  readonly scoped?: boolean;
  readonly checksQueuedRules?: boolean;
}

export function ruleFactsOf(
  projectId: string,
  tab: Pick<ChatTab, 'model'>,
  intent: Pick<CoreChatTurnLaunchIntent, 'model'> | undefined,
): DaemonTurnRuleFacts {
  return {
    projectId,
    model: (intent?.model.selectedModelId ?? tab.model)?.trim(),
  };
}

function asksFirst(mode: DaemonTurnRunMode | undefined): boolean {
  return (
    mode !== undefined &&
    (mode.planMode ||
      mode.approvalMode === 'ask' ||
      mode.approvalMode === 'auto')
  );
}

function denies(rules: readonly { readonly behavior: string }[] = []): boolean {
  return rules.some(({ behavior }) => behavior !== 'allow');
}

function needsRulesRead(
  harness: WorkerAgentHarness | null,
  mode: DaemonTurnRunMode | undefined,
  { projectId, model, scoped }: DaemonTurnRuleFacts,
): boolean {
  return (
    harness === 'claude' &&
    isOllamaTurn({ model: model ?? null }) &&
    scoped !== true &&
    !isBotProjectId(projectId) &&
    !checksRulesInFullAccess(projectId) &&
    !asksFirst(mode)
  );
}

function usesChatApprovals(harness: WorkerAgentHarness | null): boolean {
  return (
    (harness === 'cursor' ||
      harness === 'copilot' ||
      harness === 'opencode' ||
      harness === 'antigravity') &&
    isDaemonProviderHarness(harness)
  );
}

export function storesUnappliedRules(
  tab: Pick<ChatTab, 'sessionApprovalRules'>,
  harness: WorkerAgentHarness | null,
  mode: DaemonTurnRunMode | undefined,
  facts: DaemonTurnRuleFacts,
): boolean {
  const rules = tab.sessionApprovalRules;
  if (harness === 'claude') return false;
  if (harness === 'codex')
    return (
      !asksFirst(mode) &&
      denies(rules) &&
      !checksRulesInFullAccess(facts.projectId) &&
      (!facts.checksQueuedRules ||
        rules?.some(
          (rule) => rule.behavior !== 'allow' && rule.behavior !== 'deny',
        ) === true)
    );
  if (usesChatApprovals(harness)) return false;
  return (rules?.length ?? 0) > 0;
}

export async function leavesRulesUnapplied(
  tab: Pick<ChatTab, 'sessionApprovalRules'>,
  harness: WorkerAgentHarness | null,
  mode: DaemonTurnRunMode | undefined,
  facts: DaemonTurnRuleFacts,
  readRules: DaemonApprovalRuleTiersReader | undefined,
): Promise<boolean> {
  if (storesUnappliedRules(tab, harness, mode, facts)) return true;
  if (!needsRulesRead(harness, mode, facts)) return false;
  const tiers = await Promise.resolve()
    .then(() => readRules?.(facts.projectId))
    .catch(() => undefined);
  return !tiers || tiers.unreadable.length > 0;
}

export async function chatRulesUnread(
  repository: LedgerReader,
  key: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
  tab: ChatTab | undefined,
  stored: unknown,
  runMode: (
    tab: ChatTab,
    intent: CoreChatTurnLaunchIntent,
  ) => Promise<DaemonTurnRunMode>,
  readRules: DaemonApprovalRuleTiersReader | undefined,
  scoped = false,
): Promise<boolean> {
  if (!tab || tab.kind === 'file') return false;
  const parsed = CoreChatTurnLaunchIntentSchema.safeParse(stored);
  const intent = parsed.success ? parsed.data : undefined;
  const facts = { ...ruleFactsOf(key.scope.projectId, tab, intent), scoped };
  const local = isOllamaTurn({ model: facts.model ?? null });
  if (!local && !tab.sessionApprovalRules?.length) return false;
  const route = intent?.defaultRoute;
  if ((route?.provider ?? tab.providerType) === undefined) return false;
  const movedFrom = intent
    ? await chatMovedFrom(repository, key, tab, intent)
    : new Set<string>();
  const harness = harnessOf(tab, route, movedFrom);
  const mode =
    (harness === 'codex' || local) && intent
      ? await runMode(tab, intent).catch(() => undefined)
      : undefined;
  return leavesRulesUnapplied(
    tab,
    harness,
    mode,
    {
      ...facts,
      checksQueuedRules: mode?.approvalMode === 'full-access',
    },
    readRules,
  );
}

function namesAnotherAgent(
  tab: Pick<ChatTab, 'providerType' | 'executionHarness'>,
  named: CoreChatTurnLaunchIntent['harness'],
  movedFrom: ReadonlySet<string>,
): boolean {
  if (!named) return false;
  if (
    named.providerType !== null &&
    named.providerType !== tab.providerType &&
    !movedFrom.has(named.providerType)
  )
    return true;
  const harness =
    tab.executionHarness ??
    (named.providerType === null && tab.providerType !== 'ollama'
      ? tab.providerType
      : undefined);
  return (
    harness !== undefined &&
    named.executionHarness !== null &&
    named.executionHarness !== harness &&
    !movedFrom.has(named.executionHarness)
  );
}

type PreviousSession = NonNullable<
  ReturnType<ChatTurnLaunchAttemptsView['sessionBefore']>
>;

export function carriesOwedHistory(
  tab: Pick<ChatTab, 'providerSwitchSeedPending'>,
  harness: WorkerAgentHarness,
): boolean {
  return tab.providerSwitchSeedPending === true && harness === 'antigravity';
}

export function canContinueSession(
  tab: ChatTab,
  harness: WorkerAgentHarness,
): boolean {
  return (
    (tab.providerSwitchSeedPending !== true ||
      carriesOwedHistory(tab, harness)) &&
    tab.staleSessionDetected === undefined
  );
}

export function holdsRetrySession(
  tab: ChatTab,
  agent: 'claude' | 'codex',
  sessionId: string,
): boolean {
  return (
    canContinueSession(tab, agent) &&
    tab.sdkSessionId === sessionId &&
    (agent === 'codex' || tab.claudeForkSessionOnNextSend !== true)
  );
}

export function matchesPreviousSession(
  tab: ChatTab,
  harness: WorkerAgentHarness,
  previous: PreviousSession,
): boolean {
  return (
    previous.session.provider === harness &&
    (tab.sdkSessionId === previous.session.id ||
      tab.claudeForkSessionOnNextSend === true)
  );
}

export function sessionHasPrompt(
  previous: PreviousSession,
  now: ChatTurnLaunchAttemptGiven | undefined,
): boolean {
  return previous.given
    ? [previous.given, ...previous.since].every(
        ({ digest }) => digest === now?.digest,
      )
    : !previous.edited;
}

export function continuesDeliveredPrompt(
  tab: ChatTab,
  messageId: string,
  intent: CoreChatTurnLaunchIntent,
  harness: WorkerAgentHarness | null,
  previous: PreviousSession | undefined,
): boolean {
  if (
    !previous ||
    !harness ||
    intent.defaultRoute?.moved ||
    !canContinueSession(tab, harness) ||
    !matchesPreviousSession(tab, harness, previous)
  )
    return false;
  const message =
    previous.given && tab.messages.find(({ id }) => id === messageId);
  return sessionHasPrompt(
    previous,
    message?.role === 'user' ? givenBy(message) : undefined,
  );
}

export function queuedPlanMode(
  intent: CoreChatTurnLaunchIntent,
  tab: Pick<ChatTab, 'planMode'> | undefined,
): boolean {
  const mode = intent.mode;
  return mode?.planMode === null
    ? tab?.planMode === true
    : mode?.planMode === true;
}

export function keepQueuedCoworkPlan(
  scope: DaemonChatTurnAttemptKey['scope'],
  intent: CoreChatTurnLaunchIntent,
  saved: Pick<ChatTab, 'planMode' | 'proposalMode'>,
): CoreChatTurnLaunchIntent {
  if (
    !intent.mode ||
    !queuedPlanMode(intent, saved) ||
    !isCoworkRoot(scope.projectId, intent.cwdRootId) ||
    !inWorktreeScope(scope)
  )
    return intent;
  return {
    ...intent,
    mode: {
      planMode: true,
      codexProposalMode:
        intent.mode.codexProposalMode ?? saved.proposalMode ?? null,
    },
  };
}

interface QueuedSource extends QueuedToolsOnSource {
  readonly automationRun?: boolean;
  readonly manualResume?: boolean;
}

interface QueuedContinuation {
  readonly previous: PreviousSession;
  readonly messageId: string;
}

const missesVariablesRead = (
  { projectId }: DaemonChatTurnAttemptKey['scope'],
  agent: WorkerAgentHarness | null,
  { agentMayRun }: Pick<QueuedToolsOnSource, 'agentMayRun'>,
): boolean =>
  agentMayRun === true &&
  turnVariablesUnread({ workspaceId: projectId, agent });

export const isKeptFromApp = (
  { projectId }: DaemonChatTurnAttemptKey['scope'],
  intent: CoreChatTurnLaunchIntent | undefined,
  source: QueuedSource,
): boolean =>
  (source.toolsOnUse === 'unread' || source.toolsOnUse === 'secrets_present') &&
  isRowHeldToItsBots(source) &&
  !isCoworkRoot(projectId, intent?.cwdRootId);

export function queuedMainReason(
  scope: DaemonChatTurnAttemptKey['scope'],
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent | undefined,
  view: ChatTurnLaunchAttemptsView | undefined,
  source: QueuedSource,
  answer: boolean,
  continuation?: QueuedContinuation,
):
  | ReturnType<typeof reasonBesidesTools>
  | 'tools'
  | 'environment'
  | 'variables_unread'
  | 'claude_code_setup' {
  if (isWorkflowAssistantProject(scope.projectId)) return undefined;
  if (
    source.toolsOnUse === 'unread' ||
    turnPreparationRefusal(source.toolsOnUse) ||
    isKeptFromApp(scope, intent, source)
  )
    return undefined;
  const reason = reasonBesidesTools(
    scope,
    tab,
    intent,
    view,
    source,
    answer,
    continuation,
  );
  if (reason !== undefined) return reason;
  if (!intent || tab.kind === 'file' || source.manualResume) return undefined;
  if (isBotProjectId(scope.projectId))
    return source.toolsOnUse === 'sign_in_in_app' ? 'tools' : undefined;
  const movedFrom = movedFromAttempts(view, tab.id, tab, intent);
  const agent = harnessOf(tab, intent.defaultRoute, movedFrom);
  if (
    source.toolsOnUse === 'sign_in_in_app' ||
    (usesPersonalTurnHost(agent ?? undefined) &&
      !namesReadableOwner(tab.executionContext))
  )
    return 'tools';
  const missesRead = missesVariablesRead(scope, agent, source);
  const missing = needsMainsTools(scope, tab, intent, source, movedFrom)
    ? missesRead && source.toolsOnUse === 'settings_environment'
      ? 'variables_unread'
      : 'tools'
    : turnMissesVariables({
          workspaceId: scope.projectId,
          agent,
          givenNone: source.scoped === true,
          appLends: source.toolsOnUse === 'ready',
          inNamedFolder: source.toolsOnUse === 'ready',
        })
      ? missesRead
        ? 'variables_unread'
        : 'environment'
      : source.toolsOnUse === 'work_left_in_app' &&
          isCoworkRoot(scope.projectId, intent.cwdRootId)
        ? 'claude_code_setup'
        : undefined;
  if (missing === undefined) return undefined;
  if (namesAnotherAgent(tab, intent.harness, movedFrom)) return undefined;
  return continuation &&
    continuesDeliveredPrompt(
      tab,
      continuation.messageId,
      intent,
      agent,
      continuation.previous,
    )
    ? undefined
    : missing;
}

function inWorktreeScope({
  projectId,
  worktreeId,
}: DaemonChatTurnAttemptKey['scope']): boolean {
  return isDaemonWorktreeScope({ workspaceId: projectId, worktreeId });
}

export const isProjectChatTurn = (
  scope: DaemonChatTurnAttemptKey['scope'],
  model: string | null,
): boolean => inWorktreeScope(scope) && !isOllamaTurn({ model });

export const toolsAreOn = (
  tab: Pick<ChatTab, 'deferredToolsAllowed'>,
  intent: CoreChatTurnLaunchIntent,
): boolean =>
  intent.capabilities?.deferredToolsAllowed !== false &&
  tab.deferredToolsAllowed !== false;

export function uncheckedPlanWaits(
  projectId: string,
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent,
  view: ChatTurnLaunchAttemptsView | undefined,
  toolsOnUse: QueuedSource['toolsOnUse'],
): boolean {
  return (
    toolsOnUse !== 'ready' &&
    !isCoworkRoot(projectId, intent.cwdRootId) &&
    queuedPlanMode(intent, tab) &&
    usesChatApprovals(
      harnessOf(
        tab,
        intent.defaultRoute,
        movedFromAttempts(view, tab.id, tab, intent),
      ),
    )
  );
}

const asksOrDecides = (mode: string | null | undefined): boolean =>
  mode === 'ask' || mode === 'auto';

interface ContinuedCoworkTurn {
  readonly scoped?: true;
  readonly attended: boolean;
  readonly givenNoSecrets?: boolean;
  readonly onUnread?: () => void;
}

function nativeCoworkTurnLeft(
  key: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent,
  agent: 'claude' | 'codex',
  source: ContinuedCoworkTurn,
  ports: QueuedToolsOnPorts,
): Promise<CoworkTurnLeft | undefined> {
  return coworkTurnLeftInApp(
    key,
    {
      mayRunClaude: agent === 'claude',
      startsServers:
        intent.capabilities?.deferredToolsAllowed === true && !source.scoped,
      attended: source.attended,
      givenNoSecrets: source.givenNoSecrets === true,
      fullAccess:
        !asksOrDecides(intent.approval.mode) ||
        tab.approvalMode === 'full-access',
      ...(source.onUnread && { onUnread: source.onUnread }),
    },
    ports,
  );
}

export async function continuedCoworkTurnLeft(
  key: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent,
  view: ChatTurnLaunchAttemptsView,
  source: ContinuedCoworkTurn,
  ports: QueuedToolsOnPorts,
): Promise<CoworkTurnLeft | undefined> {
  if (
    tab.kind === 'file' ||
    isBotProjectId(key.scope.projectId) ||
    !isCoworkRoot(key.scope.projectId, intent.cwdRootId)
  )
    return undefined;
  const agent = harnessOf(
    tab,
    intent.defaultRoute,
    movedFromAttempts(view, tab.id, tab, intent),
  );
  return agent === 'claude' || agent === 'codex'
    ? nativeCoworkTurnLeft(key, tab, intent, agent, source, ports)
    : undefined;
}

async function hidesWithheldSecrets(
  ports: QueuedToolsOnPorts,
  {
    agentMayRun,
    waitsForSecrets,
  }: Pick<QueuedToolsOnSource, 'agentMayRun' | 'waitsForSecrets'>,
): Promise<boolean | 'unread'> {
  const secrets = await ports.secrets(true).catch(() => undefined);
  if (
    (agentMayRun || waitsForSecrets) &&
    (!secrets || secrets.states.includes('unknown'))
  )
    return 'unread';
  return (
    secrets !== undefined &&
    secrets.states.every(
      (state) => state === 'absent' || (state === 'present' && secrets.guarded),
    )
  );
}

const withholdsSecretsFromAgent = (
  agent: WorkerAgentHarness | null,
  source: QueuedSource,
): boolean =>
  agent !== 'copilot' &&
  source.agentMayRun === true &&
  !isRowHeldToItsBots(source) &&
  !agentMessagesGetSecrets();

const readAsAtItsStart = (ports: QueuedToolsOnPorts): QueuedToolsOnPorts => ({
  ...ports,
  secrets: async () => {
    const read = await ports.secrets(false);
    return read?.saved &&
      !read.saved.includes('present') &&
      read.states.includes('present')
      ? { ...read, states: [...read.saved, 'unknown'] }
      : read;
  },
});

const limitedToItsBots = (source: QueuedSource): QueuedSource =>
  isRowHeldToItsBots(source)
    ? {
        ...source,
        ...(isHeldWakeUp(source) && { mayRunLimited: true as const }),
        givenNoSecrets: true,
        waitsForSecrets: true,
      }
    : source;

const inProject = (
  agent: WorkerAgentHarness | null,
  source: QueuedSource,
  ports: QueuedToolsOnPorts,
): { readonly source: QueuedSource; readonly ports: QueuedToolsOnPorts } =>
  withholdsSecretsFromAgent(agent, source)
    ? {
        source: { ...source, givenNoSecrets: true, waitsForSecrets: true },
        ports: readAsAtItsStart(ports),
      }
    : { source: limitedToItsBots(source), ports };

export async function queuedToolsOnUse(
  key: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent | undefined,
  view: ChatTurnLaunchAttemptsView | undefined,
  source: QueuedSource,
  given: QueuedToolsOnPorts,
): Promise<QueuedSource['toolsOnUse']> {
  const { projectId } = key.scope;
  if (!intent || tab.kind === 'file' || isWorkflowAssistantProject(projectId))
    return undefined;
  const agent = harnessOf(
    tab,
    intent.defaultRoute,
    movedFromAttempts(view, tab.id, tab, intent),
  );
  if (agent === 'copilot' && (await given.copilotSignInIsInApp?.()))
    return 'sign_in_in_app';
  if (isBotProjectId(projectId)) return undefined;
  const cowork = isCoworkRoot(projectId, intent.cwdRootId);
  const project = inProject(agent, source, given);
  const projectSource = project.source;
  const ports = cowork ? given : project.ports;
  if (!cowork && projectSource.givenNoSecrets === true) {
    const hides = await hidesWithheldSecrets(ports, projectSource);
    if (hides === 'unread') return hides;
    if (!hides) return 'secrets_present';
  }
  const lent =
    !source.scoped &&
    !runsOnOllama(
      tab.providerType,
      intent.model.selectedModelId ?? tab.model ?? null,
    ) &&
    needsLentVariables({ workspaceId: projectId, agent });
  if (
    !cowork &&
    !toolsAreOn(tab, intent) &&
    !queuedPlanMode(intent, tab) &&
    !source.voiceHandoff &&
    !source.pairedSender &&
    !source.remoteBridge
  ) {
    const inNamedFolder =
      agent === 'claude' &&
      !source.scoped &&
      savedClaudeFolder(projectId) !== undefined;
    if (!lent && !inNamedFolder) return undefined;
    const use = await readQueuedToolsOnUse(
      key,
      tab,
      intent,
      agent,
      projectSource,
      ports,
      true,
    );
    return use === 'ready' ||
      use === 'credits_cannot_pay' ||
      use === 'unread' ||
      use === 'unanswered' ||
      use === 'no_app'
      ? use
      : 'settings_environment';
  }
  if (cowork) {
    if (
      !inWorktreeScope(key.scope) ||
      queuedCoworkTurnHost(tab, agent, source) === 'main'
    )
      return undefined;
    const givenNoSecrets = !coworkRowGetsSecrets(tab, source);
    const hides =
      !givenNoSecrets || (await hidesWithheldSecrets(ports, source));
    if (hides !== true) return hides || 'billing';
    const needsLimit =
      coworkRowStarter(tab, source) !== 'ordinary' && isWholeTurnAgent(agent);
    if (needsLimit && ports.canLimitWholeTurn?.() !== true) return 'billing';
    if (agent !== 'claude' && agent !== 'codex') {
      if (tab.aiCreditsRouting?.active) return 'billing';
      const use = await readQueuedToolsOnUse(
        key,
        tab,
        intent,
        agent,
        {
          ...source,
          ...((givenNoSecrets || source.starter !== 'ordinary') && {
            mayRunLimited: true as const,
            bringsOwedHistory: true as const,
          }),
          givenNoSecrets,
        },
        ports,
      );
      if (
        use === 'unread' ||
        use === 'unanswered' ||
        use === 'no_app' ||
        (use === 'settings_environment' &&
          missesVariablesRead(key.scope, agent, source))
      )
        return use;
      return use === 'ready' &&
        (agent !== 'copilot' || ports.appServesCoworkCopilot?.() === true)
        ? undefined
        : 'billing';
    }
    if (startedByHook(source)) return 'billing';
    const gap = runsOnOllama(
      tab.providerType,
      intent.model.selectedModelId ?? tab.model ?? null,
    )
      ? undefined
      : await queuedPayerGap(
          source,
          ports,
          lent,
          agent === 'claude' && savedClaudeFolder(projectId) !== undefined,
        );
    if (gap !== undefined)
      return gap === 'credits_cannot_pay' || gap === 'unread' ? gap : 'billing';
    const attended =
      !givenNoSecrets &&
      source.automationRun !== true &&
      !sentByAutomation(source.request);
    let unread = false;
    const left = await nativeCoworkTurnLeft(
      key,
      tab,
      intent,
      agent,
      {
        ...(source.scoped && { scoped: source.scoped }),
        attended,
        givenNoSecrets,
        ...(source.agentMayRun && {
          onUnread: (): void => {
            unread = true;
          },
        }),
      },
      ports,
    );
    if (unread) return 'unread';
    if (left !== undefined) return left;
    return lent && !source.voiceHandoff ? 'ready' : undefined;
  }
  return readQueuedToolsOnUse(
    key,
    tab,
    intent,
    agent,
    projectSource,
    ports,
    !toolsAreOn(tab, intent),
  );
}

export async function mainKeepsQueuedRow(
  ...row: Parameters<typeof queuedRowPlace>
): Promise<boolean | 'unread'> {
  const { keptForMain, unread } = await queuedRowPlace(...row);
  return unread ? 'unread' : keptForMain;
}

export async function queuedRowPlace(
  key: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent,
  view: ChatTurnLaunchAttemptsView,
  source: QueuedSource,
  answer: boolean,
  continuation: QueuedContinuation | undefined,
  ports: QueuedToolsOnPorts,
): Promise<{
  readonly keptForMain: boolean;
  readonly keptBy?: string;
  readonly refusal?: string;
  readonly unread?: true;
}> {
  const unchecked: { noteRefusal?: () => void } = {};
  const noted: QueuedSource = {
    ...source,
    onUnchecked: (noteRefusal) => {
      unchecked.noteRefusal = noteRefusal;
    },
  };
  const toolsOnUse = await queuedToolsOnUse(
    key,
    tab,
    intent,
    view,
    noted,
    ports,
  );
  if (isKeptFromApp(key.scope, intent, { ...source, toolsOnUse }))
    return { keptForMain: false };
  const mainReason = queuedMainReason(
    key.scope,
    tab,
    intent,
    view,
    { ...source, toolsOnUse },
    answer,
    continuation,
  );
  if (mainReason !== undefined)
    return {
      keptForMain: true,
      keptBy:
        mainReason === 'tools' && toolsOnUse && toolsOnUse !== 'ready'
          ? toolsOnUse
          : mainReason,
    };
  const agent = harnessOf(
    tab,
    intent.defaultRoute,
    movedFromAttempts(view, tab.id, tab, intent),
  );
  const placed = (
    keptForMain: boolean,
    use: QueuedSource['toolsOnUse'],
  ): Awaited<ReturnType<typeof queuedRowPlace>> => {
    const refusal = turnPreparationRefusal(use, agent ?? undefined);
    if ((use === 'unanswered' || use === 'no_app') && unchecked.noteRefusal)
      source.onUnchecked?.(unchecked.noteRefusal);
    return {
      keptForMain,
      ...(refusal !== undefined && { refusal, ...(use && { keptBy: use }) }),
    };
  };
  if (
    toolsAreOn(tab, intent) ||
    (queuedPlanMode(intent, tab) && !usesChatApprovals(agent)) ||
    isCoworkRoot(key.scope.projectId, intent.cwdRootId)
  )
    return placed(false, toolsOnUse);
  const project = inProject(agent, noted, ports);
  const toolsOff = await readQueuedToolsOnUse(
    key,
    tab,
    intent,
    agent,
    project.source,
    project.ports,
    true,
  );
  return {
    ...placed(toolsOff !== 'ready', toolsOff),
    ...(toolsOff !== undefined && toolsOff !== 'ready' && { keptBy: toolsOff }),
    ...(toolsOff === 'unread' && { unread: true as const }),
  };
}

function needsMainsTools(
  scope: DaemonChatTurnAttemptKey['scope'],
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent,
  source: QueuedSource,
  movedFrom: ReadonlySet<string>,
): boolean {
  if (!isCoworkRoot(scope.projectId, intent.cwdRootId))
    return (
      toolsAreOn(tab, intent) &&
      queuedToolsOnReason(
        tab,
        intent,
        harnessOf(tab, intent.defaultRoute, movedFrom),
        source,
      ) !== undefined
    );
  return (
    !inWorktreeScope(scope) ||
    source.toolsOnUse === 'billing' ||
    source.toolsOnUse === 'secrets_present' ||
    queuedCoworkTurnHost(
      tab,
      harnessOf(tab, intent.defaultRoute, movedFrom),
      source,
    ) === 'main'
  );
}

export function coworkSendStaysInApp(
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent | undefined,
  view: ChatTurnLaunchAttemptsView | undefined,
  resume: object,
  canLimitWholeTurn?: () => boolean,
): boolean {
  const agent =
    intent &&
    harnessOf(
      tab,
      intent.defaultRoute,
      movedFromAttempts(view, tab.id, tab, intent),
    );
  return coworkResumeStaysInApp(tab, agent ?? null, resume, canLimitWholeTurn);
}

export function refusesCoworkStart(
  { projectId }: DaemonChatTurnAttemptKey['scope'],
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent,
  view: ChatTurnLaunchAttemptsView | undefined,
  messageId: string,
  canLimitWholeTurn?: () => boolean,
): boolean {
  return (
    isCoworkRoot(projectId, intent.cwdRootId) &&
    !isBotProjectId(projectId) &&
    !isWorkflowAssistantProject(projectId) &&
    coworkStartRefused(
      tab,
      messageId,
      harnessOf(
        tab,
        intent.defaultRoute,
        movedFromAttempts(view, tab.id, tab, intent),
      ),
      canLimitWholeTurn,
    )
  );
}

interface SentCoworkChecks {
  readonly canLimitWholeTurn?: (() => boolean) | undefined;
  readonly secretsPass?: CoworkSecretsCheck | undefined;
  readonly appServesCoworkCopilot?: (() => boolean) | undefined;
}

export async function sentCoworkTurnHostWithSetup(
  check: ClaudeSetupCheck | undefined,
  { scope, chatId }: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
  tab:
    | Pick<
        ChatTab,
        | 'providerType'
        | 'executionHarness'
        | 'deferredToolsAllowed'
        | 'model'
        | 'approvalMode'
      >
    | undefined,
  agent: string | null,
  {
    startedBy,
    unattended,
    claudeFolder,
  }: {
    readonly startedBy?: CoreChatCoworkStarter;
    readonly unattended?: true;
    readonly claudeFolder?: string | null;
  } = {},
  {
    canLimitWholeTurn,
    secretsPass,
    appServesCoworkCopilot,
  }: SentCoworkChecks = {},
): Promise<CoreChatCoworkTurnHost> {
  const host = sentCoworkTurnHost(scope, tab, agent, startedBy);
  const named = agent ?? tab?.executionHarness ?? tab?.providerType;
  if (startedBy && isWholeTurnAgent(named) && canLimitWholeTurn?.() !== true)
    return 'main';
  if (host === 'worker' && named === 'copilot')
    return appServesCoworkCopilot?.() === true ? 'worker' : 'main';
  if (host === 'main' || (named !== 'claude' && named !== 'codex')) return host;
  const attended = startedBy === undefined && unattended !== true;
  if (
    secretsPass &&
    !(await secretsPass({ scope, chatId }, tab?.model ?? null, !attended))
  )
    return 'main';
  if (named === 'codex') return host;
  if (!tab || !check) return 'main';
  const needsMain = await check(
    { workspaceId: scope.projectId, worktreeId: scope.worktreeId, chatId },
    {
      startsServers: tab.deferredToolsAllowed !== false,
      attended,
      fullAccess: !asksOrDecides(tab.approvalMode),
      ...(claudeFolder !== undefined && { claudeFolder }),
    },
  );
  return needsMain ? 'main' : 'worker';
}

export function sentCoworkTurnHost(
  scope: DaemonChatTurnAttemptKey['scope'],
  tab: Pick<ChatTab, 'providerType' | 'executionHarness'> | undefined,
  agent: string | null,
  startedBy?: CoreChatCoworkStarter,
): CoreChatCoworkTurnHost {
  const named = agent ?? tab?.executionHarness ?? tab?.providerType;
  return inWorktreeScope(scope)
    ? coworkTurnHost({
        agent: WORKER_AGENT_HARNESSES.find((known) => known === named) ?? null,
        ...namedCoworkStarter(startedBy),
      })
    : 'main';
}

function planNeedsMain(
  scope: DaemonChatTurnAttemptKey['scope'],
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent,
  view: ChatTurnLaunchAttemptsView | undefined,
  source: QueuedSource,
): boolean {
  const movedFrom = movedFromAttempts(view, tab.id, tab, intent);
  if (isCoworkRoot(scope.projectId, intent.cwdRootId))
    return needsMainsTools(scope, tab, intent, source, movedFrom);
  const planner = harnessOf(tab, intent.defaultRoute, movedFrom);
  return (
    !inWorktreeScope(scope) ||
    (!usesChatApprovals(planner) &&
      ((planner !== 'claude' && planner !== 'codex') ||
        source.toolsOnUse !== 'ready'))
  );
}

function reasonBesidesTools(
  scope: DaemonChatTurnAttemptKey['scope'],
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent | undefined,
  view: ChatTurnLaunchAttemptsView | undefined,
  source: QueuedSource,
  answer: boolean,
  continuation?: QueuedContinuation,
): 'answer' | 'plan' | 'voice' | 'approval' | undefined {
  if (tab.kind === 'file' || isBotProjectId(scope.projectId)) return undefined;
  if (answer && mainRunsAnswer(scope, tab, intent, view)) return 'answer';
  if (!intent) return undefined;
  const planning = queuedPlanMode(intent, tab);
  if (planning && planNeedsMain(scope, tab, intent, view, source))
    return 'plan';
  if (
    source.voiceHandoff &&
    (isCoworkRoot(scope.projectId, intent.cwdRootId)
      ? source.toolsOnUse !== undefined ||
        needsMainsTools(
          scope,
          tab,
          intent,
          source,
          movedFromAttempts(view, tab.id, tab, intent),
        )
      : source.toolsOnUse !== 'ready') &&
    !(
      continuation &&
      continuesDeliveredPrompt(
        tab,
        continuation.messageId,
        intent,
        harnessOf(
          tab,
          intent.defaultRoute,
          movedFromAttempts(view, tab.id, tab, intent),
        ),
        continuation.previous,
      )
    )
  )
    return 'voice';
  if (!tab.sessionApprovalRules?.length) return undefined;
  if ((intent.defaultRoute?.provider ?? tab.providerType) === undefined)
    return undefined;
  const movedFrom = movedFromAttempts(view, tab.id, tab, intent);
  if (namesAnotherAgent(tab, intent.harness, movedFrom)) return undefined;
  const harness = harnessOf(tab, intent.defaultRoute, movedFrom);
  return storesUnappliedRules(
    tab,
    harness,
    {
      approvalMode: [intent.approval.mode, tab.approvalMode].find(
        (mode) => mode === 'ask' || mode === 'auto',
      ),
      planMode: planning,
    },
    { ...ruleFactsOf(scope.projectId, tab, intent), checksQueuedRules: true },
  )
    ? 'approval'
    : undefined;
}

function mainRunsAnswer(
  scope: DaemonChatTurnAttemptKey['scope'],
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent | undefined,
  view: ChatTurnLaunchAttemptsView | undefined,
): boolean {
  if (!intent || !inWorktreeScope(scope)) return true;
  const route = intent.defaultRoute;
  if ((route?.provider ?? tab.providerType) === undefined) return false;
  const movedFrom = movedFromAttempts(view, tab.id, tab, intent);
  const harness = harnessOf(tab, route, movedFrom);
  return (
    harness !== 'claude' && harness !== 'codex' && !usesChatApprovals(harness)
  );
}

export async function desktopDispatchMatches(
  repository: LedgerReader,
  key: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
  tab: ChatTab | undefined,
  intent: CoreChatTurnLaunchIntent,
  named: Pick<WorkerAgentTurnRunParams, 'providerId' | 'model'>,
): Promise<boolean> {
  if (tab === undefined || tab.kind === 'file') return false;
  const movedFrom = await chatMovedFrom(repository, key, tab, intent);
  return (
    harnessOf(tab, intent.defaultRoute, movedFrom) === named.providerId &&
    (named.model === null ||
      named.model === intent.model.selectedModelId?.trim())
  );
}
