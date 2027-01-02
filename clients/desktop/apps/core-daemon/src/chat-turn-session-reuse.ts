import { createHash } from 'node:crypto';
import {
  keepsNoProviderSession,
  sentByPerson,
} from '@canopy/core-runtime/node/agent/worker-turn-surface';
import {
  CoreChatTurnLaunchIntentSchema,
  type CoreChatTurnBilling,
  type CoreChatTurnLaunchIntent,
  type WorkerAgentTurnRoutingRoute,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import { senderOfRequest, type RequestSender } from './agent-message-secrets';
import { limitsProjectTurns } from './bots-turn-origins';
import { mergeChatPluginSelections } from './chat-repository-port';
import { isAgentModelId, type TurnAgent } from './chat-turn-agents';
import { isCoworkRoot } from './chat-turn-instructions';
import {
  daemonTurnLaunchHarness,
  turnLoadsMoreTools,
} from './chat-turn-launch-builder';
import { isOllamaTurn } from './chat-turn-provider';
import type { SettingsHeldChange } from '@canopy/protocol/remote-control/shell';

export type DaemonSessionReuse =
  | { readonly kind: 'reuse' }
  | { readonly kind: 'live'; readonly model?: string }
  | { readonly kind: 'hold'; readonly changes: readonly SettingsHeldChange[] };

export interface DaemonClaudeLiveSettings {
  readonly reusable: boolean;
  readonly cwdRootId: string | null;
  readonly model: string | null;
  readonly thinkingLevel: string | null;
  readonly fullAccess: boolean;
  readonly planMode: boolean;
  readonly deferredToolsAllowed: boolean;
  readonly pluginIds: readonly string[];
  readonly account: string | undefined;
  readonly claudeFolder?: string;
  readonly payer?: DaemonClaudeSessionPayer;
  readonly serviceLogin?: string;
  readonly agent?: string | undefined;
  readonly holdsSecretValues?: true;
  readonly mayUseSecrets?: boolean;
  readonly serverValuesFrom?: 'person' | 'schedule';
  readonly allowedProjectServers?: true;
  readonly forPerson?: boolean;
  readonly staysApartFrom?: (sender: RequestSender) => boolean;
}

const hasOtherSecretAccess = (
  live: Pick<DaemonClaudeLiveSettings, 'mayUseSecrets'>,
  mayUseSecrets: boolean | undefined,
): boolean =>
  mayUseSecrets !== undefined &&
  live.mayUseSecrets !== undefined &&
  mayUseSecrets !== live.mayUseSecrets;

const liveWorkSettings = (
  source: DaemonSessionReuseSource,
  chat: DaemonSessionReuseChat,
): DaemonClaudeLiveSettings | undefined =>
  source.hasLiveWork(chat) ? source.liveSettings(chat) : undefined;

export function workHasOtherSecretAccess(
  source: DaemonSessionReuseSource,
  chat: DaemonSessionReuseChat,
  mayUseSecrets: boolean,
): boolean {
  const live = liveWorkSettings(source, chat);
  return live !== undefined && hasOtherSecretAccess(live, mayUseSecrets);
}

export const workHoldsAllowedServers = (
  source: DaemonSessionReuseSource,
  chat: DaemonSessionReuseChat,
): boolean => liveWorkSettings(source, chat)?.allowedProjectServers === true;

export function usesOthersServerValues(
  { serverValuesFrom }: Pick<DaemonClaudeLiveSettings, 'serverValuesFrom'>,
  {
    projectId,
    cwdRootId,
  }: { readonly projectId: string; readonly cwdRootId: string },
): boolean {
  return (
    !isBotProjectId(projectId) &&
    (serverValuesFrom === 'schedule' ||
      (serverValuesFrom === 'person' && isCoworkRoot(projectId, cwdRootId)))
  );
}

export interface DaemonClaudeSessionPayer {
  readonly route: WorkerAgentTurnRoutingRoute | 'ollama';
  readonly leaseId?: string;
  readonly workContext: string | null;
}

export interface DaemonClaudeWantedSettings {
  readonly cwdRootId: string | null;
  readonly model: string | null;
  readonly thinkingLevel: string | null;
  readonly fullAccess: boolean;
  readonly planMode: boolean;
  readonly proposalRequired: boolean;
  readonly keepPlanSettings?: boolean;
  readonly deferredToolsAllowed: boolean;
  readonly pluginIds: readonly string[];
  readonly account: string | undefined;
  readonly serviceLogin?: string | undefined;
  readonly route?: WorkerAgentTurnRoutingRoute | 'ollama';
  readonly workContext?: string | null;
  readonly startFresh: boolean;
  readonly fromPerson?: boolean | 'unclear';
  readonly otherHarness?: boolean;
  readonly noFallback: boolean;
  readonly agent?: string | undefined;
  readonly withoutSecrets?: true;
  readonly mayUseSecrets?: boolean;
  readonly withoutServerValues?: true;
  readonly startedByOther?: boolean;
  readonly sender?: RequestSender;
}

export function claudePluginId(
  marketplaceId: string,
  pluginName: string,
): string {
  return createHash('sha256')
    .update(JSON.stringify([marketplaceId, pluginName]))
    .digest('hex');
}

const ORDER: readonly SettingsHeldChange[] = [
  'model',
  'agent',
  'plan_mode',
  'plugins',
  'tools',
  'instructions',
  'account',
];

export function decideDaemonSessionReuse(
  live: DaemonClaudeLiveSettings,
  wanted: DaemonClaudeWantedSettings,
  sendNow = false,
): DaemonSessionReuse {
  const changes = new Set<SettingsHeldChange>();
  const identity = new Set<SettingsHeldChange>();
  const route = live.payer?.route ?? 'native_subscription';
  if (
    (wanted.route !== undefined && wanted.route !== route) ||
    (wanted.workContext ?? null) !== (live.payer?.workContext ?? null)
  )
    identity.add('account');
  if (
    route === 'native_subscription' &&
    live.claudeFolder === undefined &&
    wanted.account !== live.account
  )
    identity.add('account');
  if (wanted.serviceLogin !== live.serviceLogin) identity.add('account');
  if (
    !live.reusable ||
    wanted.startFresh ||
    wanted.otherHarness === true ||
    wanted.cwdRootId !== live.cwdRootId
  )
    identity.add('agent');
  if (
    wanted.fromPerson !== undefined &&
    live.forPerson !== undefined &&
    wanted.fromPerson !== live.forPerson
  )
    identity.add('tools');
  if (wanted.agent !== live.agent) identity.add('instructions');
  if (wanted.withoutSecrets && live.holdsSecretValues) identity.add('tools');
  if (hasOtherSecretAccess(live, wanted.mayUseSecrets)) identity.add('tools');
  if (
    wanted.sender &&
    !(sendNow && wanted.sender === 'person') &&
    live.staysApartFrom?.(wanted.sender)
  )
    identity.add('tools');
  if (wanted.withoutServerValues) identity.add('tools');
  if (wanted.startedByOther && live.allowedProjectServers)
    identity.add('tools');
  const model = wanted.model !== live.model;
  if (model && (route === 'ai_credits' || route === 'model_gateway'))
    identity.add('model');
  if (model || wanted.thinkingLevel !== live.thinkingLevel)
    changes.add('model');
  if (wanted.planMode !== live.planMode || wanted.proposalRequired)
    changes.add('plan_mode');
  const removed = live.pluginIds.some((id) => !wanted.pluginIds.includes(id));
  const added = wanted.pluginIds.some((id) => !live.pluginIds.includes(id));
  if (removed || added) changes.add('plugins');
  const toolsRemoved =
    live.deferredToolsAllowed && !wanted.deferredToolsAllowed;
  if (wanted.deferredToolsAllowed !== live.deferredToolsAllowed)
    changes.add('tools');
  const fullAccess = wanted.fullAccess !== live.fullAccess;
  const held = (set: ReadonlySet<SettingsHeldChange>): DaemonSessionReuse => ({
    kind: 'hold',
    changes: ORDER.filter((change) => set.has(change)),
  });
  if (wanted.keepPlanSettings && fullAccess) changes.add('tools');
  if (identity.size > 0 || (wanted.keepPlanSettings && changes.size > 0))
    return held(new Set([...changes, ...identity]));
  if (changes.size === 0)
    return fullAccess ? { kind: 'live' } : { kind: 'reuse' };
  const keepsRestrictions =
    !changes.has('plan_mode') && !removed && !toolsRemoved;
  if (
    (sendNow && !removed && !toolsRemoved) ||
    (keepsRestrictions && !wanted.noFallback)
  )
    return {
      kind: 'live',
      ...(model && wanted.model !== null && { model: wanted.model }),
    };
  return held(changes);
}

function isAutomationsInput(
  request: Readonly<Record<string, unknown>>,
): boolean {
  return (
    request.nativeAutomationRunInputId !== undefined ||
    request.automationDispatch !== undefined ||
    (request.initiationSource === 'automation' &&
      typeof request.automationName === 'string')
  );
}

export function isGeneratedDaemonInput(
  request: Readonly<Record<string, unknown>>,
): boolean {
  return (
    request.watcherFired !== undefined ||
    request.asyncQuestionId !== undefined ||
    request.managedDelegationDeliveryId !== undefined ||
    isAutomationsInput(request)
  );
}

const picksOfList = new WeakMap<object, readonly string[]>();
const agentOfList = new WeakMap<object, string>();
const listsOfPerson = new WeakSet<object>();

export function notePersonsPlugins(list: object): void {
  listsOfPerson.add(list);
}

export function pluginListUserOf(list: unknown): 'person' | 'chat' {
  return typeof list === 'object' && list !== null && listsOfPerson.has(list)
    ? 'person'
    : 'chat';
}

export function notePluginPicks(
  list: object,
  picks: readonly string[],
  agent?: string,
): void {
  picksOfList.set(list, picks);
  if (agent !== undefined) agentOfList.set(list, agent);
}

export function pluginPicksOf(list: unknown): readonly string[] | undefined {
  return typeof list === 'object' && list !== null
    ? picksOfList.get(list)
    : undefined;
}

export function agentVersionOf(list: unknown): string | undefined {
  return typeof list === 'object' && list !== null
    ? agentOfList.get(list)
    : undefined;
}

function otherPicks(selection: unknown): string[] {
  if (typeof selection !== 'object' || selection === null) return [];
  return ['collectionIds', 'skillRefs', 'mcpServerRefs'].flatMap((list) => {
    const refs: unknown = Reflect.get(selection, list);
    return Array.isArray(refs)
      ? refs.map((ref: unknown) =>
          createHash('sha256')
            .update(stableStringify([list, ref]))
            .digest('hex'),
        )
      : [];
  });
}

export function withPackagePick<Tab extends object>(
  tab: Tab,
  packageOverlay: unknown,
): Tab {
  if (packageOverlay === undefined) return tab;
  const { pluginSelections } = tab as { pluginSelections?: object };
  const refs: unknown = Reflect.get(pluginSelections ?? {}, 'pluginRefs');
  const picks: unknown[] = Array.isArray(refs) ? refs : [];
  const pick = {
    marketplaceId: 'pipeline-package',
    pluginName: createHash('sha256')
      .update(stableStringify(packageOverlay))
      .digest('hex'),
  };
  return {
    ...tab,
    pluginSelections: {
      ...pluginSelections,
      pluginRefs: [...picks, pick],
    },
  };
}

export function chatPluginIds(tab: unknown): string[] {
  const selection =
    typeof tab === 'object' && tab !== null
      ? (tab as { pluginSelections?: unknown }).pluginSelections
      : undefined;
  return [...chosenPluginIds(selection), ...otherPicks(selection)];
}

function chosenPluginIds(selection: unknown): string[] {
  const refs =
    typeof selection === 'object' && selection !== null
      ? (selection as { pluginRefs?: unknown }).pluginRefs
      : undefined;
  if (!Array.isArray(refs)) return [];
  return refs.flatMap((ref: unknown) => {
    if (typeof ref !== 'object' || ref === null) return [];
    const { marketplaceId, pluginName } = ref as Record<string, unknown>;
    return typeof marketplaceId === 'string' && typeof pluginName === 'string'
      ? [claudePluginId(marketplaceId, pluginName)]
      : [];
  });
}

const SHOWN_ROUTE = {
  subscription: 'native_subscription',
  ai_credits: 'ai_credits',
  account_proxy: 'account_proxy',
  model_gateway: 'model_gateway',
} as const;

function statedRoute(
  billing: CoreChatTurnBilling | undefined,
): WorkerAgentTurnRoutingRoute | undefined {
  if (!billing) return 'native_subscription';
  if (billing.from === 'no_composer') return undefined;
  if (billing.displayed !== 'pending') return SHOWN_ROUTE[billing.displayed];
  return billing.choice.kind === 'ai_credits' ? 'ai_credits' : undefined;
}

function chatWorkContext(tab: unknown): string | null {
  const context =
    typeof tab === 'object' && tab !== null
      ? (tab as { executionContext?: unknown }).executionContext
      : undefined;
  return typeof context === 'string' && context !== 'personal' ? context : null;
}

export function daemonWantedSettings(
  intent: CoreChatTurnLaunchIntent,
  tab: unknown,
  facts: {
    readonly account: string | undefined;
    readonly serviceLogin?: string | undefined;
    readonly noFallback: boolean;
    readonly projectId?: string;
    readonly agent?: TurnAgent | undefined;
    readonly automation?: boolean;
    readonly givenNoSecrets?: boolean;
  },
): DaemonClaudeWantedSettings {
  const { agent } = facts;
  const planned =
    typeof tab === 'object' && tab !== null
      ? (tab as { planMode?: unknown }).planMode === true
      : false;
  const mode = intent.mode ?? null;
  const model = agent?.model ?? (intent.model.selectedModelId?.trim() || null);
  const route = isOllamaTurn({ model })
    ? 'ollama'
    : statedRoute(intent.billing);
  return {
    cwdRootId: intent.cwdRootId,
    model,
    thinkingLevel: intent.model.thinkingLevel,
    fullAccess: intent.approval.mode === 'full-access',
    planMode: mode === null ? false : (mode.planMode ?? planned),
    proposalRequired: mode?.codexProposalMode === 'required',
    deferredToolsAllowed: turnLoadsMoreTools(intent, tab, facts.projectId),
    pluginIds: agent
      ? chatPluginIds({
          pluginSelections: mergeChatPluginSelections(
            (tab as { pluginSelections?: TurnAgent['picks'] } | null)
              ?.pluginSelections ?? {
              collectionIds: [],
              skillRefs: [],
              pluginRefs: [],
            },
            agent.picks,
          ),
        })
      : chatPluginIds(tab),
    agent: agent?.version,
    account: facts.account,
    serviceLogin: facts.serviceLogin,
    ...(route !== undefined && { route }),
    workContext: chatWorkContext(tab),
    startFresh: intent.startFresh === true,
    otherHarness: launchesOtherHarness(intent, tab),
    noFallback: facts.noFallback,
    ...((facts.automation === true ||
      facts.givenNoSecrets === true ||
      isOllamaTurn({ model }) ||
      (intent.billing?.from === 'no_composer' &&
        intent.billing.sender === 'automation-run')) && {
      withoutSecrets: true as const,
    }),
  };
}

export function launchesOtherHarness(
  intent: Pick<CoreChatTurnLaunchIntent, 'harness'>,
  tab: unknown,
): boolean {
  const stored =
    typeof tab === 'object' && tab !== null
      ? (tab as { providerType?: unknown; executionHarness?: unknown })
      : {};
  const launched = daemonTurnLaunchHarness({
    providerType: stored.providerType as never,
    executionHarness: stored.executionHarness as never,
  });
  const named = intent.harness?.providerType ?? 'claude';
  return (
    launched !== 'claude' ||
    (named !== 'claude' && named !== 'ollama') ||
    (intent.harness?.executionHarness ?? 'claude') !== 'claude'
  );
}

export interface DaemonSessionReuseSource {
  hasLiveWork(chat: DaemonSessionReuseChat): boolean;
  liveSettings(
    chat: DaemonSessionReuseChat,
  ): DaemonClaudeLiveSettings | undefined;
}

export interface DaemonSessionReuseChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

interface MessageRefusedForWork extends DaemonSessionReuseChat {
  readonly messageId: string;
  readonly workRuns: () => boolean;
}

const REFUSED_TURNS_KEPT = 100;
const refusedForWork = new Map<string, MessageRefusedForWork>();
const waitingForWork = new Map<string, () => boolean>();
const waitingKey = (
  { projectId, worktreeId, chatId }: DaemonSessionReuseChat,
  messageId: string,
): string => JSON.stringify([projectId, worktreeId, chatId, messageId]);

export function noteRefusedForWork(
  turnRunId: string,
  refused: MessageRefusedForWork,
): void {
  refusedForWork.set(turnRunId, refused);
  for (const oldest of refusedForWork.keys()) {
    if (refusedForWork.size <= REFUSED_TURNS_KEPT) break;
    refusedForWork.delete(oldest);
  }
}

export type WaitForWork = () => () => void;

export function takeRefusedForWork(turnRunId: string): WaitForWork | undefined {
  const refused = refusedForWork.get(turnRunId);
  refusedForWork.delete(turnRunId);
  return (
    refused &&
    ((): (() => void) => {
      for (const [key, workRuns] of waitingForWork)
        if (!workRuns()) waitingForWork.delete(key);
      const key = waitingKey(refused, refused.messageId);
      waitingForWork.set(key, refused.workRuns);
      return () => {
        if (waitingForWork.get(key) === refused.workRuns)
          waitingForWork.delete(key);
      };
    })
  );
}

function waitsForWork(
  chat: DaemonSessionReuseChat,
  messageId: unknown,
): boolean {
  if (typeof messageId !== 'string') return false;
  const key = waitingKey(chat, messageId);
  const waits = waitingForWork.get(key)?.() === true;
  if (!waits) waitingForWork.delete(key);
  return waits;
}

export function daemonSessionReuseFor(
  source: DaemonSessionReuseSource,
  chat: DaemonSessionReuseChat,
  message: {
    readonly intent: unknown;
    readonly tab: unknown;
    readonly request?: Readonly<Record<string, unknown>>;
    readonly account: string | undefined;
    readonly serviceLogin?: string | undefined;
    readonly sendNow?: boolean;
    readonly automatic?: boolean;
    readonly getsSecrets?: boolean;
    readonly heldToItsBots?: boolean;
    readonly getsServerValues?: boolean;
    readonly automationRun?: boolean;
    readonly manualResume?: boolean;
    readonly startedByOther?: boolean;
    readonly savedAgent?:
      | ((model: string) => TurnAgent | undefined)
      | undefined;
  },
): DaemonSessionReuse | undefined {
  if (!source.hasLiveWork(chat)) return undefined;
  if (waitsForWork(chat, message.request?.userMessageId))
    return { kind: 'hold', changes: ['tools'] };
  const live = source.liveSettings(chat);
  if (!live) return undefined;
  const intent = CoreChatTurnLaunchIntentSchema.safeParse(message.intent);
  if (!intent.success) return undefined;
  const named = intent.data.model.selectedModelId?.trim() ?? '';
  const agent = isAgentModelId(named) ? message.savedAgent?.(named) : undefined;
  if (isAgentModelId(named) && !agent) return undefined;
  const noFallback =
    isBotProjectId(chat.projectId) ||
    keepsNoProviderSession({
      workspaceId: chat.projectId,
      worktreeId: chat.worktreeId,
    }) ||
    (message.request !== undefined && isGeneratedDaemonInput(message.request));
  const automation =
    message.request !== undefined && isAutomationsInput(message.request);
  const cowork = isCoworkRoot(chat.projectId, intent.data.cwdRootId);
  const givenNoSecrets = cowork
    ? message.getsSecrets === false
    : message.heldToItsBots === true;
  const sender =
    cowork ||
    givenNoSecrets ||
    automation ||
    !limitsProjectTurns(chat.projectId)
      ? undefined
      : senderOfRequest(message.tab, message.request ?? {});
  const wanted = daemonWantedSettings(intent.data, message.tab, {
    account: message.account,
    serviceLogin: message.serviceLogin,
    projectId: chat.projectId,
    noFallback,
    agent,
    automation,
    givenNoSecrets,
  });
  const byPerson =
    message.automatic !== true && sentByPerson(message.request ?? {});
  return decideDaemonSessionReuse(
    live,
    {
      ...wanted,
      ...(sender && !isOllamaTurn({ model: wanted.model }) && { sender }),
      ...(!isBotProjectId(chat.projectId) && {
        mayUseSecrets:
          !givenNoSecrets &&
          !isOllamaTurn({ model: wanted.model }) &&
          !(
            (message.automationRun ?? automation) &&
            message.manualResume !== true
          ),
      }),
      ...(message.getsServerValues === false &&
        usesOthersServerValues(live, {
          projectId: chat.projectId,
          cwdRootId: intent.data.cwdRootId,
        }) && { withoutServerValues: true as const }),
      startedByOther: message.startedByOther === true || !byPerson,
      keepPlanSettings:
        wanted.planMode && isCoworkRoot(chat.projectId, intent.data.cwdRootId),
      ...(isBotProjectId(chat.projectId) && {
        fromPerson:
          message.request?.autoResume !== undefined ||
          message.request?.resumesInterruptedTurn !== undefined
            ? ('unclear' as const)
            : byPerson,
      }),
    },
    message.sendNow === true,
  );
}

export class DaemonTurnHeldForBackgroundWorkError extends Error {
  readonly code = 'turn_held_for_background_work';
  override readonly name = 'DaemonTurnHeldForBackgroundWorkError';
  constructor(readonly changes: readonly SettingsHeldChange[]) {
    super(
      'Sending this message would stop background work that is still running.',
    );
  }
}
