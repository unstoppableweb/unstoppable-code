import { usesPersonalTurnHost } from '@canopy/core-runtime/node/agent/tools-on-turns';
import {
  appChatSurfaceOf,
  keepsNoProviderSession,
} from '@canopy/core-runtime/node/agent/worker-turn-surface';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ClaudeTurnCapabilities } from '@canopy/core-runtime/node/agent/turns';
import { isAiCreditsRoutingInEffect } from '@canopy/core-runtime/node/chat/state/lib/ai-credits-routing';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  codexCommandsNeedApp,
  readChatSecretPresence,
  type ChatSecretPresence,
  type ChatSecretPresenceReaders,
  type SecretPresence,
} from '@canopy/core-runtime/node/agent/secrets';
import {
  billedTurnRefusal,
  chatCreditsPay,
  chatTurnBillingChoice,
  CoreChatTurnLaunchIntentSchema,
  sameChatTurnBillingChoice,
  WorkerAgentTurnChatRoutingSchema,
  WorkerAgentTurnLaunchSchema,
  type CoreChatTurnBilling,
  type CoreChatTurnBillingChoice,
  type CoreChatTurnLaunchIntent,
  type CoreProviderAuthSnapshot,
  type CoreProviderAuthStatus,
  type WorkerAgentTurnChatRouting,
  type WorkerAgentTurnCredentialRoute,
  type WorkerAgentTurnLaunch,
  type WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { parseOrgGatewayModelId } from '@canopy/protocol/model-gateway/owner-model';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { ChatTurnLaunchAttemptsView } from './chat-host-ports';
import type { HostedClaudeFacts } from './agent-claude-turn-admission';
import type { DaemonSecretGuard } from './agent-secret-guard';
import type {
  ChatBillingChoice,
  DaemonChatTurnAttemptFacts,
  DaemonChatTurnBillingRefusal,
  TurnBillingState,
} from './chat-turn-launch';
import { namesReadableOwner } from './chat-work-context';
import {
  claudeFolderInSettings,
  claudeFolderProblem,
  type DaemonClaudeFolders,
} from './claude-folder';
import {
  attestedRoutingRoute,
  type DaemonCodexKeyRefusal,
  type DaemonTurnCredentialAttestOptions,
  type DaemonTurnCredentialOutcome,
  type DaemonTurnCredentialRefusal,
  type DaemonTurnCredentials,
} from './chat-turn-credentials';
import {
  confirmedAccount,
  registerDaemonClaudeAuthSource,
} from './agent-claude-kept-sessions';
import {
  registerDaemonClaudeOwnKeySource,
  type DaemonClaudeOwnKeySource,
} from './agent-claude-own-key';
import { isDaemonProviderHarness } from './agent-provider-turn-harness';
import { isOpenCodeModelId } from './opencode-runtime-probe';
import { isAgentModelId, type DaemonTurnAgents } from './chat-turn-agents';
import {
  NO_GATEWAY_MODEL,
  type DaemonGatewayModelRead,
  type DaemonGatewayModels,
} from './chat-turn-gateway-models';
import {
  isOllamaTurn,
  runsLocalModel,
  runsOnOllama,
  storedAgent,
  type UnbilledProvider,
} from './chat-turn-provider';
import {
  DISPLAYED_ROUTE,
  type DaemonTurnBillingBlock,
} from './chat-follow-up-billing';
import { namesAgentModel } from './chat-turn-model-default';
import { hasUserSuppliedClaudeCredentialInEnv } from '@canopy/core-runtime/node/agent/provider-auth';
import { isCodexSignInVariable } from '@canopy/core-runtime/user-environment';
import type { UserEnvironmentInjectorPort } from '@canopy/core-runtime/node/vault';
import {
  isPersonsPinnedChoice,
  pinnedAgentRefusal,
  pinnedConnectionOf,
  pinnedLeaseRefusal,
  pinnedRouteRefusal,
} from './chat-turn-pinned-connection';
import {
  expectedPayerRefusal,
  isExpectedAccountRefusal,
} from './chat-turn-expected-account';
import {
  readRetryPayer,
  type CodexLoginReader,
  createTurnStarts,
  folderKeepsAccount,
  readTurnOwnerMark,
  readTurnPayerMark,
  type TurnMarkReaders,
  type TurnPayerNow,
  type TurnStarts,
} from './chat-turn-started-for';
import { readChatUsesOwnClaudeLogin } from '@canopy/core-runtime/node/account-proxy/desktop';
import { createDaemonPreferenceModelFacts } from './preference-model-facts';

export interface DaemonChatTurnFactPreferences {
  readonly claudeModsDisabled?: boolean;
  readonly claudeModAdmissions?: readonly unknown[];
  readonly aiCreditsRoutingMode?: string;
  readonly lastChatBillingFramework?: string;
  readonly accountProxyEnabled?: boolean;
  readonly accountProxyConnection?: unknown;
  readonly accountProxyRouteClaude?: boolean;
  readonly accountProxyRouteCodex?: boolean;
  readonly nativeProviderAccounts?: Partial<
    Record<
      NativeProvider,
      { readonly changedAt?: number; readonly subscriptionRestoredAt?: number }
    >
  >;
}

export interface DaemonChatTurnFactsOptions {
  readonly dataRoot: string;
  readonly environment: () => Readonly<Record<string, string | undefined>>;
  readonly getRepository: () =>
    | (Pick<ChatStateV2Repository, 'getState'> &
        Partial<Pick<ChatStateV2Repository, 'getTurnLaunchAttempts'>>)
    | undefined;
  readonly preferences: () =>
    | Promise<DaemonChatTurnFactPreferences | undefined>
    | undefined;
  readonly providerAuth: () => CoreProviderAuthSnapshot | undefined;
  readonly confirmSignIn?: (
    provider: NativeProvider,
    signal: AbortSignal,
  ) => Promise<CoreProviderAuthStatus>;
  readonly cliMissing?: (provider: NativeProvider) => boolean;
  readonly onError?: (error: unknown, context: string) => void;
  readonly readers?: ChatSecretPresenceReaders;
  readonly credentials?: () => DaemonTurnCredentials | undefined;
  readonly turnAgents?: Pick<DaemonTurnAgents, 'ofTurn'>;
  readonly gatewayModels?: Pick<DaemonGatewayModels, 'resolve'>;
  readonly now?: () => number;
  readonly codexSecrets?: () => boolean;
  readonly codexAmbient?: () => boolean;
  readonly acpSecrets?: () => boolean;
  readonly copilotSecrets?: () => boolean;
  readonly codexSettings?: (
    workspaceId: string,
  ) => Promise<Readonly<Record<string, string>>>;
  readonly ownClaudeKey?: (workspaceId: string) => Promise<boolean>;
  readonly claudeOwnKey?: DaemonClaudeOwnKeySource;
  readonly signInTokenInSettings?: (workspaceId: string) => Promise<boolean>;
  readonly secretGuard?: Pick<
    DaemonSecretGuard,
    'covers' | 'current' | 'valuesToHide'
  >;
  readonly primeProjectEnvironment?: () => Promise<void>;
  readonly usesOnlyItsOwnLogins?: boolean;
  readonly claudeFolders?: Pick<DaemonClaudeFolders, 'statusOf'>;
  readonly claudeFolderSaved?: (
    workspaceId: string,
  ) => Promise<string | undefined>;
  readonly marks?: TurnMarkReaders;
  readonly codexLogin?: CodexLoginReader;
  readonly starts?: TurnStarts;
}

function isGuarded(
  { secretGuard }: DaemonChatTurnFactsOptions,
  scope: ChatKey['scope'],
  own: SecretPresence | undefined,
): boolean {
  return (
    secretGuard?.covers(scope) === true &&
    (secretGuard.current() || own === 'absent')
  );
}

async function projectEnvironmentReady({
  primeProjectEnvironment,
}: DaemonChatTurnFactsOptions): Promise<boolean> {
  if (!primeProjectEnvironment) return true;
  return primeProjectEnvironment().then(
    () => true,
    () => false,
  );
}

type Attempt = Parameters<
  NonNullable<DaemonChatTurnAttemptFacts['noSecrets']>
>[0];

const PROFILE_OVERRIDES = {
  claude: 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
} as const;

type NativeProvider = keyof typeof PROFILE_OVERRIDES;

const SIGN_IN_CHECK_MS = 8_000;

const isNativeProvider = (value: unknown): value is NativeProvider =>
  value === 'claude' || value === 'codex';

const settled = <T>(
  read: () => Promise<T> | T | undefined,
): Promise<T | undefined> =>
  Promise.resolve()
    .then(read)
    .catch(() => undefined);

const timeOf = ({
  now = Date.now,
}: Pick<DaemonChatTurnFactsOptions, 'now'>): number => now();

type ChatKey = Pick<Attempt, 'scope' | 'chatId'>;

interface ChatTab {
  readonly pluginSelections: unknown;
  readonly provider: unknown;
  readonly agent: string | undefined;
  readonly aiCreditsRouting: ChatBillingChoice['aiCreditsRouting'];
  readonly chatRouting?: WorkerAgentTurnChatRouting;
  readonly subscriptionBillingOverride: boolean;
  readonly billingChoice: CoreChatTurnBillingChoice | undefined;
  readonly executionContext: unknown;
  readonly sdkSessionId: string | null;
  readonly model: unknown;
}

async function readTab(
  options: Pick<DaemonChatTurnFactsOptions, 'getRepository' | 'now'>,
  key: ChatKey,
): Promise<ChatTab | undefined> {
  const repository = options.getRepository();
  if (!repository) return undefined;
  const state = await repository.getState(key.scope, {
    chatIds: [key.chatId],
  });
  const tab = state.tabsFile.tabs.find((each) => each.id === key.chatId);
  if (!tab || tab.kind === 'file') return undefined;
  const routing = WorkerAgentTurnChatRoutingSchema.safeParse(
    tab.aiCreditsRouting,
  );
  return {
    pluginSelections: tab.pluginSelections,
    provider: tab.providerType,
    agent: storedAgent(tab),
    aiCreditsRouting: tab.aiCreditsRouting,
    ...(routing.success && { chatRouting: routing.data }),
    subscriptionBillingOverride: tab.subscriptionBillingOverride === true,
    billingChoice: chatTurnBillingChoice(tab, timeOf(options)),
    executionContext: tab.executionContext,
    sdkSessionId: tab.sdkSessionId ?? null,
    model: tab.model,
  };
}

function proxyOff(
  preferences: DaemonChatTurnFactPreferences,
  provider: NativeProvider,
): boolean {
  const routeFlag =
    provider === 'claude'
      ? preferences.accountProxyRouteClaude
      : preferences.accountProxyRouteCodex;
  return !(
    preferences.accountProxyConnection != null &&
    preferences.accountProxyEnabled !== false &&
    routeFlag !== false
  );
}

function chatOnCredits(
  options: Pick<DaemonChatTurnFactsOptions, 'now'>,
  { aiCreditsRouting }: ChatBillingChoice,
  preferences: DaemonChatTurnFactPreferences,
  provider: NativeProvider,
): boolean {
  const account = preferences.nativeProviderAccounts?.[provider];
  return isAiCreditsRoutingInEffect(aiCreditsRouting, {
    now: timeOf(options),
    accountChangedAt: account?.changedAt,
    subscriptionRestoredAt: account?.subscriptionRestoredAt,
  });
}

async function usesOwnLogin(
  options: Pick<DaemonChatTurnFactsOptions, 'dataRoot'>,
  key: ChatKey,
  preferences: DaemonChatTurnFactPreferences,
  provider: NativeProvider,
): Promise<boolean> {
  return (
    provider === 'claude' &&
    !proxyOff(preferences, provider) &&
    (await readChatUsesOwnClaudeLogin(options.dataRoot, {
      projectId: key.scope.projectId,
      worktreeId: key.scope.worktreeId,
      chatId: key.chatId,
    }))
  );
}

interface GatewayModelReader {
  readonly gatewayModels?: DaemonChatTurnFactsOptions['gatewayModels'];
}

async function readGatewayModel(
  { gatewayModels }: GatewayModelReader,
  { scope }: ChatKey,
  tab: ChatTab,
  provider: NativeProvider,
  model: string | null,
): Promise<DaemonGatewayModelRead> {
  if (model === null) return NO_GATEWAY_MODEL;
  if (gatewayModels)
    return gatewayModels.resolve(model, {
      scope,
      provider,
      executionContext: workContextOf(tab) ?? null,
    });
  return parseOrgGatewayModelId(model)
    ? { kind: 'organization', model }
    : NO_GATEWAY_MODEL;
}

function gatewayPayer({
  kind,
}: DaemonGatewayModelRead): 'modelGateway' | 'aiCredits' | undefined {
  if (kind === 'organization') return 'modelGateway';
  return kind === 'credits' ? 'aiCredits' : undefined;
}

const isUnconfirmed = (
  gateway: DaemonGatewayModelRead,
  model: string | null,
): boolean =>
  gateway.kind === 'unconfirmed' ||
  (gateway.kind === 'organization' && gateway.model !== model);

function workContextOf(tab: ChatTab): string | undefined {
  const parsed = WorkerAgentTurnLaunchSchema.shape.executionContext.safeParse(
    tab.executionContext ?? null,
  );
  return parsed.success && parsed.data !== null ? parsed.data : undefined;
}

const uncheckedCodexOrganization = (
  tab: ChatTab | undefined,
  provider: unknown,
): boolean =>
  provider === 'codex' &&
  tab?.executionContext != null &&
  tab.executionContext !== 'personal';

const paidThroughLease = (provider: unknown, model: unknown): boolean =>
  provider === 'opencode' &&
  typeof model === 'string' &&
  !isOpenCodeModelId(model.trim());

function unbilledProvider(
  provider: unknown,
  model: unknown,
  savedProvider = provider,
): UnbilledProvider | undefined {
  if (typeof model === 'string' && runsOnOllama(savedProvider, model.trim()))
    return 'ollama';
  if (paidThroughLease(provider, model)) return undefined;
  return isDaemonProviderHarness(provider) ? provider : undefined;
}

function readBilledRoute(
  options: Pick<DaemonChatTurnFactsOptions, 'providerAuth' | 'now'>,
  chat: ChatBillingChoice,
  preferences: DaemonChatTurnFactPreferences,
  provider: NativeProvider,
  gateway: DaemonGatewayModelRead,
  ownLogin: boolean,
  ownKey: boolean,
): WorkerAgentTurnCredentialRoute {
  const payer = gatewayPayer(gateway);
  if (payer) return payer;
  const choseCredits = chatOnCredits(options, chat, preferences, provider);
  if (
    chatCreditsPay({
      choseCredits,
      choseSubscription: chat.subscriptionBillingOverride === true,
      usesOwnLogin: ownLogin,
      creditsForEveryChat: preferences.aiCreditsRoutingMode === 'on',
    })
  )
    return 'aiCredits';
  if (!ownLogin && !choseCredits && !proxyOff(preferences, provider))
    return 'accountProxy';
  return ownRoute(options, provider, ownKey);
}

export function createOwnClaudeKeyReader(
  environment: () => Readonly<Record<string, string | undefined>>,
  injector: Pick<UserEnvironmentInjectorPort, 'prime' | 'inject'>,
): (workspaceId: string) => Promise<boolean> {
  return async (workspaceId) => {
    await injector.prime();
    return hasUserSuppliedClaudeCredentialInEnv({
      ...environment(),
      ...injector.inject({ runtime: 'agent', workspaceId }),
    });
  };
}

export function createSettingsSignInTokenReader(
  injector: Pick<UserEnvironmentInjectorPort, 'prime' | 'inject'>,
): (workspaceId: string) => Promise<boolean> {
  return async (workspaceId) => {
    await injector.prime();
    const { CLAUDE_CODE_OAUTH_TOKEN: token = '' } = injector.inject({
      runtime: 'agent',
      workspaceId,
    });
    return token.trim() !== '';
  };
}

export function createSettingsClaudeFolderReader(
  injector: Pick<UserEnvironmentInjectorPort, 'prime' | 'inject'>,
): (workspaceId: string) => Promise<string | undefined> {
  return async (workspaceId) => {
    await injector.prime();
    return claudeFolderInSettings(
      injector.inject({ runtime: 'agent', workspaceId }),
    );
  };
}

async function staysInFolder(
  { claudeFolderSaved }: Pick<DaemonChatTurnFactsOptions, 'claudeFolderSaved'>,
  { binding, claudeFolder }: TurnGrant,
): Promise<boolean> {
  if (binding.provider !== 'claude') return true;
  return Promise.resolve(claudeFolderSaved?.(binding.scope.workspaceId))
    .then((saved) => claudeFolderProblem(claudeFolder, saved))
    .then(
      (problem) => problem === undefined,
      () => false,
    );
}

const readOwnKey = async (
  { ownClaudeKey }: Pick<DaemonChatTurnFactsOptions, 'ownClaudeKey'>,
  provider: NativeProvider,
  workspaceId: string,
): Promise<boolean | undefined> =>
  provider === 'claude' && ownClaudeKey
    ? settled(() => ownClaudeKey(workspaceId))
    : false;

async function readConfirmedRoute(
  options: Pick<
    DaemonChatTurnFactsOptions,
    'providerAuth' | 'ownClaudeKey' | 'now'
  > &
    GatewayModelReader,
  key: ChatKey,
  tab: ChatTab,
  preferences: DaemonChatTurnFactPreferences,
  provider: NativeProvider,
  model: string | null,
  ownLogin: boolean,
): Promise<WorkerAgentTurnCredentialRoute | undefined> {
  const gateway = await settled(() =>
    readGatewayModel(options, key, tab, provider, model),
  );
  if (!gateway || isUnconfirmed(gateway, model)) return undefined;
  const ownKey = await readOwnKey(options, provider, key.scope.projectId);
  return ownKey === undefined
    ? undefined
    : readBilledRoute(
        options,
        tab,
        preferences,
        provider,
        gateway,
        ownLogin,
        ownKey,
      );
}

function ownRoute(
  options: Pick<DaemonChatTurnFactsOptions, 'providerAuth'>,
  provider: NativeProvider,
  ownKey: boolean,
): 'apiKey' | 'native' {
  if (provider === 'codex') return 'native';
  if (ownKey) return 'apiKey';
  const status =
    options.providerAuth()?.providers[provider].lastConfirmedStatus;
  return status?.userSuppliedCredential === true ? 'apiKey' : 'native';
}

const pinnedModels = createDaemonPreferenceModelFacts({
  platform: process.platform,
});

function creditsOnlyTheAppReads(
  options: DaemonChatTurnFactsOptions,
  tab: ChatTab,
  preferences: DaemonChatTurnFactPreferences,
  provider: NativeProvider,
  model: string | null,
  read: WorkerAgentTurnCredentialRoute,
  ownLogin: boolean,
): boolean {
  if (
    model === null ||
    ownLogin ||
    tab.subscriptionBillingOverride ||
    tab.billingChoice?.kind === 'ai_credits' ||
    read === 'aiCredits' ||
    read === 'modelGateway'
  )
    return false;
  if (pinnedModels.provider(model) === undefined) return true;
  const status =
    options.providerAuth()?.providers[provider].lastConfirmedStatus;
  return (
    read === 'native' &&
    preferences.aiCreditsRoutingMode === 'on-quota' &&
    status?.authenticated === false &&
    status.probeFailed !== true
  );
}

const watcherAsksApp = (
  { usesOnlyItsOwnLogins }: DaemonChatTurnFactsOptions,
  { scope }: ChatKey,
  billing: CoreChatTurnBilling | undefined,
): boolean =>
  usesOnlyItsOwnLogins !== true &&
  !isBotProjectId(scope.projectId) &&
  billing?.from === 'no_composer' &&
  billing.sender === 'watcher-delivery';

function shownRoute(
  billing: CoreChatTurnBilling | undefined,
  tab: ChatTab,
  read: WorkerAgentTurnCredentialRoute,
  creditsPay: () => boolean,
): 'aiCredits' | 'modelGateway' | undefined {
  if (
    billing?.from !== 'composer' ||
    !sameChatTurnBillingChoice(billing.choice, tab.billingChoice)
  )
    return undefined;
  if (billing.displayed === 'model_gateway')
    return read === 'modelGateway' ? undefined : 'modelGateway';
  return billing.displayed === 'ai_credits' && creditsPay()
    ? 'aiCredits'
    : undefined;
}

const creditsByModeOnly = (
  route: WorkerAgentTurnCredentialRoute,
  gateway: DaemonGatewayModelRead,
  choseCredits: boolean,
): boolean =>
  route === 'aiCredits' && !choseCredits && gateway.kind !== 'credits';

function billingObjection(
  billing: CoreChatTurnBilling | undefined,
  tab: ChatTab,
  route: WorkerAgentTurnCredentialRoute,
  ownLogin: boolean,
): DaemonChatTurnBillingRefusal | undefined {
  const read = route === 'apiKey' ? 'native' : route;
  const native = read === 'native';
  if (!billing) return native ? undefined : 'billing_choice_missing';
  if (billing.from === 'no_composer') return undefined;
  if (!sameChatTurnBillingChoice(billing.choice, tab.billingChoice))
    return 'billing_choice_changed';
  if (billing.displayed === 'pending') {
    const choseCredits = billing.choice.kind === 'ai_credits';
    if (native)
      return choseCredits && !ownLogin ? 'billing_choice_changed' : undefined;
    return read === 'aiCredits' && choseCredits
      ? undefined
      : 'billing_choice_missing';
  }
  if (DISPLAYED_ROUTE[billing.displayed] === read) return undefined;
  return read === 'accountProxy' && billing.displayed === 'subscription'
    ? 'billing_account_proxy_unavailable'
    : 'billing_choice_changed';
}

const BILLED_ROUTE_REFUSALS: Readonly<
  Partial<Record<WorkerAgentTurnCredentialRoute, DaemonChatTurnBillingRefusal>>
> = {
  aiCredits: 'billing_ai_credits_unavailable',
  accountProxy: 'billing_account_proxy_unavailable',
  modelGateway: 'billing_model_gateway_unavailable',
};

function serviceBillingRefusal(
  billing: CoreChatTurnBilling | undefined,
  tab: ChatTab,
  route: WorkerAgentTurnCredentialRoute,
  ownLogin: boolean,
): DaemonChatTurnBillingRefusal | undefined {
  if (billing?.from === 'composer' && billing.displayed === 'pending')
    return 'billing_choice_missing';
  return (
    billingObjection(billing, tab, route, ownLogin) ??
    BILLED_ROUTE_REFUSALS[route]
  );
}

function billingRefusalOf(
  route: WorkerAgentTurnCredentialRoute,
  executionContext: string | undefined,
  outcome: DaemonTurnCredentialOutcome,
): DaemonChatTurnBillingRefusal | undefined {
  if (outcome.ok) return undefined;
  if (outcome.reason === 'usage_limit') return 'billing_usage_limit';
  if (
    outcome.reason !== 'route_unsupported' &&
    outcome.reason !== 'owner_refused' &&
    outcome.reason !== 'credits_unavailable' &&
    outcome.reason !== 'lease_invalid' &&
    outcome.reason !== 'binding_mismatch'
  )
    return undefined;
  const refusal = BILLED_ROUTE_REFUSALS[route];
  return refusal && billedTurnRefusal(refusal, executionContext);
}

function readRoute(
  options: DaemonChatTurnFactsOptions,
  chat: ChatBillingChoice,
  preferences: DaemonChatTurnFactPreferences,
  provider: NativeProvider,
  ownLogin: boolean,
): WorkerAgentTurnCredentialRoute {
  if (chatOnCredits(options, chat, preferences, provider)) return 'aiCredits';
  if (!ownLogin) {
    if (preferences.lastChatBillingFramework === 'ai-credits')
      return 'aiCredits';
    if (!proxyOff(preferences, provider)) return 'accountProxy';
    if (preferences.aiCreditsRoutingMode === 'on') return 'aiCredits';
  }
  const status =
    options.providerAuth()?.providers[provider].lastConfirmedStatus;
  return status?.userSuppliedCredential === true ? 'apiKey' : 'native';
}

type DefaultRoute = CoreChatTurnLaunchIntent['defaultRoute'];

const runProvider = (tab: ChatTab | undefined, route: DefaultRoute): unknown =>
  route?.provider ?? tab?.provider;

function runAgent(
  tab: ChatTab,
  route: DefaultRoute,
  model: string | null,
): unknown {
  const provider = runProvider(tab, route);
  return provider === 'ollama' &&
    runsLocalModel(model) &&
    isNativeProvider(tab.agent)
    ? tab.agent
    : provider;
}

async function readRun(
  options: DaemonChatTurnFactsOptions,
  key: ChatKey,
  turnRunId: string,
): Promise<{
  readonly attemptRef?: string;
  readonly intent?: CoreChatTurnLaunchIntent;
}> {
  const repository = options.getRepository();
  if (!repository?.getTurnLaunchAttempts) return {};
  const view = new ChatTurnLaunchAttemptsView(
    await repository.getTurnLaunchAttempts(key.scope),
    0,
  );
  const record = view
    .toLedger()
    .records.find(
      (each) =>
        each.chatId === key.chatId && each.claim?.turnRunId === turnRunId,
    );
  const intent = CoreChatTurnLaunchIntentSchema.safeParse(record?.intent).data;
  return {
    ...(record && { attemptRef: record.attemptRef }),
    ...(intent && { intent }),
  };
}

const readRunRoute = async (
  ...run: Parameters<typeof readRun>
): Promise<DefaultRoute> => (await readRun(...run)).intent?.defaultRoute;

function codexKeyRefusalOf(
  reason: DaemonTurnCredentialRefusal,
  executionContext: string | undefined,
): DaemonCodexKeyRefusal | undefined {
  if (reason === 'codex_settings_unread' || reason === 'organization_key')
    return reason;
  return reason === 'app_token' && executionContext?.startsWith('org:')
    ? 'organization_key'
    : undefined;
}

function unsureOf({
  reason,
  unsure,
}: Extract<DaemonTurnCredentialOutcome, { readonly ok: false }>): {
  readonly unsure?: 'unanswered' | 'may_clear';
} {
  if (unsure) return { unsure };
  if (
    reason === 'route_unsupported' ||
    reason === 'usage_limit' ||
    isExpectedAccountRefusal(reason) ||
    isPersonsPinnedChoice(reason)
  )
    return {};
  return {
    unsure: reason === 'owner_unavailable' ? 'unanswered' : 'may_clear',
  };
}

function notSignIn({
  reason,
  unsure,
  limitUnread,
}: Extract<DaemonTurnCredentialOutcome, { readonly ok: false }>): {
  readonly notSignIn?:
    | 'route'
    | 'route_unread'
    | 'limit_reached'
    | 'limit_unread';
} {
  if (limitUnread) return { notSignIn: 'limit_unread' };
  if (reason === 'usage_limit') return { notSignIn: 'limit_reached' };
  if (reason !== 'route_unsupported') return {};
  return { notSignIn: unsure ? 'route_unread' : 'route' };
}

async function readCredential(
  options: DaemonChatTurnFactsOptions,
  key: ChatKey,
  route: DefaultRoute = undefined,
): Promise<{
  readonly unread?: true;
  readonly tab: ChatTab | undefined;
  readonly preferences: DaemonChatTurnFactPreferences | undefined;
  readonly ownLogin: boolean | undefined;
  readonly defaultProfile: boolean;
  readonly equivalentCredentials: boolean;
}> {
  const read = await settled(async () => ({
    tab: await readTab(options, key),
  }));
  const tab = read?.tab;
  const preferences = await settled(() => options.preferences());
  const provider = runProvider(tab, route);
  if (!tab || !preferences || !isNativeProvider(provider))
    return {
      ...((!read ||
        !options.getRepository() ||
        (isNativeProvider(provider) && !preferences)) && {
        unread: true as const,
      }),
      tab,
      preferences,
      ownLogin: undefined,
      defaultProfile: false,
      equivalentCredentials: false,
    };
  const { ownLogin, defaultProfile, signedIn, block } = await readOwnSignIn(
    options,
    key,
    tab,
    preferences,
    provider,
  );
  return {
    tab,
    preferences,
    ownLogin,
    defaultProfile,
    equivalentCredentials: signedIn && block === undefined,
  };
}

async function readOwnSignIn(
  options: OwnSignInOptions,
  key: ChatKey,
  tab: Pick<ChatTab, 'aiCreditsRouting'>,
  preferences: DaemonChatTurnFactPreferences,
  provider: NativeProvider,
): Promise<{
  readonly ownLogin: boolean | undefined;
  readonly defaultProfile: boolean;
  readonly signedIn: boolean;
  readonly block: DaemonTurnBillingBlock | undefined;
}> {
  const ownLogin = await settled(() =>
    usesOwnLogin(options, key, preferences, provider),
  );
  const override = options.environment()[PROFILE_OVERRIDES[provider]];
  const status =
    options.providerAuth()?.providers[provider].lastConfirmedStatus;
  return {
    ownLogin,
    defaultProfile: override === undefined || override.trim() === '',
    signedIn:
      status?.authenticated === true &&
      status.accountKind === 'subscription' &&
      status.userSuppliedCredential !== true &&
      status.probeFailed !== true,
    block: billingBlock(
      preferences,
      provider,
      chatOnCredits(options, tab, preferences, provider),
      ownLogin === true,
    ),
  };
}

type OwnSignInOptions = Pick<
  DaemonChatTurnFactsOptions,
  | 'dataRoot'
  | 'environment'
  | 'getRepository'
  | 'preferences'
  | 'providerAuth'
  | 'now'
  | 'ownClaudeKey'
>;

interface PayerNowOptions extends OwnSignInOptions {
  readonly gatewayModels: DaemonChatTurnFactsOptions['gatewayModels'];
}

const ownSignInWorks = ({
  signedIn,
  block,
}: Awaited<ReturnType<typeof readOwnSignIn>>): boolean =>
  signedIn && (block === undefined || block === 'credits_at_limit');

type TurnGrant = NonNullable<ReturnType<DaemonTurnCredentials['forRun']>>;

function grantStillPays(
  options: DaemonChatTurnFactsOptions,
  grant: TurnGrant,
  now: {
    readonly tab: ChatTab;
    readonly preferences: DaemonChatTurnFactPreferences;
    readonly provider: NativeProvider;
    readonly model: string | null;
    readonly ownLogin: boolean;
    readonly gateway: DaemonGatewayModelRead;
    readonly route: WorkerAgentTurnCredentialRoute;
  },
): boolean {
  const { tab, preferences, provider, model, ownLogin, gateway } = now;
  const { route } = grant.binding;
  return (
    now.route === route ||
    (now.route === 'native' && grant.signInToken === true) ||
    (creditsByModeOnly(
      now.route,
      gateway,
      chatOnCredits(options, tab, preferences, provider),
    ) &&
      (route === 'native' || route === 'apiKey') &&
      grant.insteadOfCredits === true) ||
    (grant.shownRoute?.read === now.route &&
      sameChatTurnBillingChoice(grant.shownRoute.choice, tab.billingChoice) &&
      (route === 'modelGateway' ||
        (route === 'aiCredits' &&
          creditsOnlyTheAppReads(
            options,
            tab,
            preferences,
            provider,
            model,
            now.route,
            ownLogin,
          ))))
  );
}

const tokenPaysNow = async (
  options: DaemonChatTurnFactsOptions,
  grant: TurnGrant | undefined,
  workspaceId: string,
): Promise<boolean> =>
  grant?.binding.route === 'native' &&
  (await settled(() => options.signInTokenInSettings?.(workspaceId))) === true;

async function runKeepsPayer(
  options: DaemonChatTurnFactsOptions,
  starts: TurnStarts,
  { turnRunId, ...key }: ChatKey & { readonly turnRunId: string },
): Promise<boolean> {
  const { attemptRef, intent } = await readRun(options, key, turnRunId);
  const { tab, preferences, ownLogin } = await readCredential(
    options,
    key,
    intent?.defaultRoute,
  );
  if (!tab) return false;
  const credentials = options.credentials?.();
  const grant = credentials?.forRun(turnRunId);
  if (!grant) {
    const ran = intent ? chosenModel(tab, intent) : null;
    const next = typeof tab.model === 'string' ? tab.model : ran;
    return runsOnOllama(tab.provider, ran) && runsOnOllama(tab.provider, next);
  }
  const provider = runProvider(tab, intent?.defaultRoute);
  if (
    !preferences ||
    ownLogin === undefined ||
    !isNativeProvider(provider) ||
    grant.binding.provider !== provider
  )
    return false;
  const { projectId } = key.scope;
  const servesBilling = credentials?.servesBilling?.() === true;
  const model = grant.model ?? grant.boundModel ?? null;
  const gateway = servesBilling
    ? await readGatewayModel(options, key, tab, provider, model)
    : NO_GATEWAY_MODEL;
  if (
    isUnconfirmed(gateway, model) ||
    (servesBilling &&
      (grant.executionContext ?? 'personal') !==
        (workContextOf(tab) ?? 'personal')) ||
    (provider === 'claude' &&
      (await tokenPaysNow(options, grant, projectId))) ||
    !(await staysInFolder(options, grant))
  )
    return false;
  const ownKey =
    servesBilling && (await readOwnKey(options, provider, projectId));
  if (ownKey === undefined) return false;
  const route = servesBilling
    ? readBilledRoute(
        options,
        tab,
        preferences,
        provider,
        gateway,
        ownLogin,
        ownKey,
      )
    : readRoute(options, tab, preferences, provider, ownLogin);
  if (
    !grantStillPays(options, grant, {
      tab,
      preferences,
      provider,
      model,
      ownLogin,
      gateway,
      route,
    })
  )
    return false;
  if (grant.binding.route === 'native' && grant.claudeFolder)
    return folderKeepsAccount(options.marks ?? {}, grant.claudeFolder);
  const started = await starts.of(attemptRef ?? grant.binding.attemptRef);
  return (
    started?.payer !== undefined &&
    started.payer ===
      (await readTurnPayerMark(options.marks ?? {}, {
        provider,
        route: grant.binding.route,
        workspaceId: projectId,
        preferences,
      }))
  );
}

const contextOf = ({ executionContext }: ChatTab): string | null =>
  typeof executionContext === 'string' ? executionContext : null;

async function runKeepsOwner(
  options: DaemonChatTurnFactsOptions,
  starts: TurnStarts,
  { turnRunId, ...key }: ChatKey & { readonly turnRunId: string },
): Promise<boolean> {
  const { attemptRef } = await readRun(options, key, turnRunId);
  const started = await starts.of(
    attemptRef ??
      options.credentials?.()?.forRun(turnRunId)?.binding.attemptRef,
  );
  const tab = started?.owner && (await readTab(options, key));
  return (
    !!tab &&
    started?.owner ===
      (await readTurnOwnerMark(options.marks ?? {}, {
        scope: key.scope,
        executionContext: contextOf(tab),
      }))
  );
}

async function payingOwner(
  options: DaemonChatTurnFactsOptions,
  key: ChatKey,
): Promise<string | undefined> {
  const tab = await settled(() => readTab(options, key));
  const owner =
    tab &&
    (await settled(() =>
      options.marks?.workOwner?.({
        scope: key.scope,
        executionContext: contextOf(tab),
      }),
    ));
  return owner && serializeWorkspaceContext(owner);
}

export async function ownSignInPays(
  options: OwnSignInOptions,
  key: ChatKey,
  provider: NativeProvider,
): Promise<boolean> {
  const tab = await settled(() => readTab(options, key));
  const preferences = await settled(() => options.preferences());
  if (!tab || !preferences) return false;
  const read = await readOwnSignIn(options, key, tab, preferences, provider);
  return (provider === 'codex' || read.defaultProfile) && ownSignInWorks(read);
}

export async function ownSignInPaysTurn(
  options: PayerNowOptions,
  key: ChatKey,
  provider: NativeProvider,
  model: string,
): Promise<{
  readonly pays: boolean;
  readonly defaultProfile: boolean;
  readonly unread?: true;
}> {
  const tab = await settled(() => readTab(options, key));
  const preferences = await settled(() => options.preferences());
  if (!tab || !preferences)
    return { pays: false, defaultProfile: false, unread: true };
  const read = await readOwnSignIn(options, key, tab, preferences, provider);
  const status =
    options.providerAuth()?.providers[provider].lastConfirmedStatus;
  const route =
    read.ownLogin === undefined
      ? undefined
      : await readConfirmedRoute(
          options,
          key,
          tab,
          preferences,
          provider,
          model,
          read.ownLogin,
        );
  const unread = route === undefined || !status || status.probeFailed === true;
  return {
    pays: ownSignInWorks(read) && route === 'native',
    defaultProfile: read.defaultProfile,
    ...(unread && { unread }),
  };
}

export interface DaemonDelegatePayerNow {
  readonly route: WorkerAgentTurnCredentialRoute;
  readonly executionContext?: string;
  readonly attest: DaemonTurnCredentialAttestOptions;
}

export async function delegatePayerNow(
  options: PayerNowOptions,
  key: ChatKey,
  provider: NativeProvider,
  model: string,
): Promise<DaemonDelegatePayerNow | undefined> {
  const tab = await settled(() => readTab(options, key));
  const preferences = await settled(() => options.preferences());
  if (!tab || !preferences) return undefined;
  const ownLogin = await settled(() =>
    usesOwnLogin(options, key, preferences, provider),
  );
  const executionContext = workContextOf(tab);
  if (
    ownLogin === undefined ||
    (tab.executionContext != null && executionContext === undefined)
  )
    return undefined;
  const route = await readConfirmedRoute(
    options,
    key,
    tab,
    preferences,
    provider,
    model,
    ownLogin,
  );
  if (route === undefined) return undefined;
  return {
    route,
    ...(executionContext !== undefined && { executionContext }),
    attest: {
      model,
      ...(tab.chatRouting && {
        chatRouting: { ...tab.chatRouting, modelId: model },
      }),
      ...(tab.subscriptionBillingOverride && {
        subscriptionBillingOverride: true,
      }),
      ...(executionContext !== undefined && { executionContext }),
    },
  };
}

function otherLoginMeant(
  attempt: Attempt,
  { claudeLogin }: CoreChatTurnLaunchIntent,
): 'shell' | 'unknown' | undefined {
  if (claudeLogin !== undefined)
    return claudeLogin === 'shell' ? 'shell' : undefined;
  return attempt.queuedOnThisDesktop ? 'unknown' : undefined;
}

function providerCredential(
  { attemptRef }: Attempt,
  intent: CoreChatTurnLaunchIntent,
  { tab }: { readonly tab: ChatTab | undefined },
  now: number,
): Awaited<ReturnType<NonNullable<DaemonChatTurnAttemptFacts['credential']>>> {
  const refuse = (
    billingRefusal?: DaemonChatTurnBillingRefusal,
    unsure?: 'unanswered' | 'keeps_place',
  ): ReturnType<typeof providerCredential> => ({
    attemptRef,
    defaultProfile: false,
    equivalentCredentials: false,
    ...(billingRefusal && { billingRefusal }),
    ...(unsure && { unsure }),
  });
  if (!tab) return refuse(undefined, 'unanswered');
  if (!namesReadableOwner(tab.executionContext))
    return refuse('billing_organization_refused');
  if (isAiCreditsRoutingInEffect(tab.aiCreditsRouting, { now }))
    return refuse('billing_ai_credits_unavailable');
  const objection = billingObjection(intent.billing, tab, 'native', false);
  if (objection) return refuse(objection, 'keeps_place');
  return { attemptRef, defaultProfile: true, equivalentCredentials: true };
}

async function openCodeCredential(
  options: DaemonChatTurnFactsOptions,
  attempt: Attempt,
  intent: CoreChatTurnLaunchIntent,
  tab: ChatTab,
  model: string,
): Promise<
  Awaited<ReturnType<NonNullable<DaemonChatTurnAttemptFacts['credential']>>>
> {
  const { attemptRef } = attempt;
  const unproven = {
    attemptRef,
    defaultProfile: false,
    equivalentCredentials: false,
  };
  const credentials = options.credentials?.();
  if (!credentials?.servesBilling?.())
    return {
      ...unproven,
      ...(credentials && options.usesOnlyItsOwnLogins === true
        ? {
            billingRefusal: 'billing_choice_missing' as const,
            ownLoginsOnly: true as const,
          }
        : { unsure: 'unanswered' as const }),
    };
  const executionContext = workContextOf(tab);
  if (tab.executionContext != null && executionContext === undefined)
    return { ...unproven, billingRefusal: 'billing_organization_refused' };
  const { billing } = intent;
  const shown = billing?.from === 'composer' ? billing : undefined;
  if (shown && !sameChatTurnBillingChoice(shown.choice, tab.billingChoice))
    return {
      ...unproven,
      unsure: 'keeps_place',
      billingRefusal: 'billing_choice_changed',
    };
  const gatewayOnly = parseOrgGatewayModelId(model) !== undefined;
  if (
    shown &&
    shown.displayed !== 'model_gateway' &&
    (gatewayOnly || shown.displayed !== 'ai_credits')
  )
    return {
      ...unproven,
      unsure: 'keeps_place',
      billingRefusal:
        shown.displayed === 'pending'
          ? 'billing_choice_missing'
          : 'billing_choice_changed',
    };
  const routes: readonly WorkerAgentTurnCredentialRoute[] =
    gatewayOnly || shown?.displayed === 'model_gateway'
      ? ['modelGateway']
      : shown?.displayed === 'ai_credits'
        ? ['aiCredits']
        : ['aiCredits', 'modelGateway'];
  let refused: ReturnType<typeof openCodeRefusal> | undefined;
  for (const route of routes) {
    const vouched = await credentials.attest(
      {
        attemptRef,
        admissionGeneration: attempt.admissionGeneration,
        scope: {
          workspaceId: attempt.scope.projectId,
          worktreeId: attempt.scope.worktreeId,
          chatId: attempt.chatId,
        },
        provider: 'opencode',
        route,
      },
      { model, ...(executionContext !== undefined && { executionContext }) },
    );
    if (vouched.ok)
      return {
        attemptRef,
        defaultProfile: true,
        equivalentCredentials: true,
        attestedBilling: {
          route,
          ...(tab.billingChoice && { choice: tab.billingChoice }),
          holds: (chat): Promise<TurnBillingState> =>
            Promise.resolve(
              chat &&
                sameChatTurnBillingChoice(
                  tab.billingChoice,
                  chatTurnBillingChoice(chat, timeOf(options)),
                )
                ? 'holds'
                : 'moved',
            ),
          discard: (): void =>
            credentials.discardUnbound(attemptRef, vouched.attestationId),
        },
      };
    refused ??= openCodeRefusal(route, executionContext, vouched);
    if (vouched.reason !== 'owner_refused') break;
  }
  return { ...unproven, ...refused };
}

function openCodeRefusal(
  route: WorkerAgentTurnCredentialRoute,
  executionContext: string | undefined,
  vouched: Extract<DaemonTurnCredentialOutcome, { readonly ok: false }>,
): {
  readonly unsure?: 'unanswered' | 'may_clear';
  readonly billingRefusal?: DaemonChatTurnBillingRefusal;
} {
  const billingRefusal = billingRefusalOf(route, executionContext, vouched);
  return { ...unsureOf(vouched), ...(billingRefusal && { billingRefusal }) };
}

function billingBlock(
  preferences: DaemonChatTurnFactPreferences,
  provider: NativeProvider,
  onCredits: boolean,
  ownLogin: boolean,
): DaemonTurnBillingBlock | undefined {
  if (onCredits) return 'chat_credits';
  if (ownLogin) return undefined;
  if (preferences.lastChatBillingFramework === 'ai-credits')
    return 'credits_chosen_last';
  if (!proxyOff(preferences, provider)) return 'account_proxy';
  const mode = preferences.aiCreditsRoutingMode;
  if (mode === 'off') return undefined;
  return mode === 'on-quota' ? 'credits_at_limit' : 'credits_on';
}

const AGENT_NAMES = { claude: 'Claude', codex: 'Codex' } as const;

export function createDaemonChatTurnFacts(
  options: DaemonChatTurnFactsOptions,
): Required<DaemonChatTurnAttemptFacts> {
  registerDaemonClaudeOwnKeySource(options.claudeOwnKey);
  registerDaemonClaudeAuthSource((claudeFolder) =>
    claudeFolder === undefined
      ? options.providerAuth()?.providers.claude.lastConfirmedStatus
      : options.claudeFolders?.statusOf(claudeFolder),
  );
  const presence = (attempt: Attempt): Promise<ChatSecretPresence> =>
    readChatSecretPresence({
      dataRoot: options.dataRoot,
      scope: { ...attempt.scope, chatId: attempt.chatId },
      ...(options.readers && { readers: options.readers }),
    });
  const signInsAsked = new Set<NativeProvider>();
  const signInsRead = new Map<NativeProvider, boolean>();
  const readsOwnSignIn = async (
    provider: NativeProvider,
    confirmSignIn: NonNullable<DaemonChatTurnFactsOptions['confirmSignIn']>,
  ): Promise<boolean | undefined> => {
    signInsAsked.add(provider);
    const limit = AbortSignal.timeout(SIGN_IN_CHECK_MS);
    try {
      const read = await confirmSignIn(provider, limit);
      if (read.probeFailed !== true) {
        if (!read.authenticated && read.userSuppliedCredential !== true) {
          signInsRead.delete(provider);
          return true;
        }
        signInsRead.set(
          provider,
          read.authenticated &&
            read.accountKind === 'subscription' &&
            read.userSuppliedCredential !== true,
        );
      }
    } catch (error) {
      if (!limit.aborted) options.onError?.(error, 'sign-in check');
    }
    return signInsRead.get(provider);
  };
  const secretTurnOf = async (
    attempt: Attempt,
    intent: CoreChatTurnLaunchIntent,
    own: SecretPresence,
    givenNone: boolean,
  ): Promise<{
    readonly claude: boolean;
    readonly codex: boolean;
    readonly codexAmbient: boolean;
    readonly copilot: boolean;
    readonly commandsGetNoSecrets: boolean;
    readonly hidesSecrets: boolean;
  }> => {
    const tab = await settled(() => readTab(options, attempt));
    if (!tab)
      return {
        claude: false,
        codex: false,
        codexAmbient: false,
        copilot: false,
        commandsGetNoSecrets: false,
        hidesSecrets: false,
      };
    const bot = isBotProjectId(attempt.scope.projectId);
    const chosen = chosenModel(tab, intent);
    const provider = runAgent(tab, intent.defaultRoute, chosen);
    const claude = provider === 'claude';
    const local = (claude || provider === 'codex') && runsLocalModel(chosen);
    const mayGetOwnSecrets = !bot && !givenNone && !local && own !== 'absent';
    const acp = provider === 'cursor' || provider === 'opencode';
    const copilot = provider === 'copilot';
    const hiding = provider === 'codex' || acp || copilot;
    const google =
      provider === 'antigravity' &&
      !bot &&
      appChatSurfaceOf({
        workspaceId: attempt.scope.projectId,
        worktreeId: attempt.scope.worktreeId,
      }) === null;
    const missesNoSecretTool = hiding && !mayGetOwnSecrets;
    const getsSecretTools =
      hiding &&
      !bot &&
      appChatSurfaceOf({
        workspaceId: attempt.scope.projectId,
        worktreeId: attempt.scope.worktreeId,
      }) === null &&
      (tab.executionContext == null || tab.executionContext === 'personal') &&
      (copilot
        ? options.copilotSecrets
        : acp
          ? options.acpSecrets
          : options.codexSecrets)?.() === true;
    return {
      claude,
      codex: provider === 'codex' && !bot && !local,
      codexAmbient:
        provider === 'codex' &&
        !local &&
        getsSecretTools &&
        options.codexAmbient?.() === true,
      copilot: copilot && !bot,
      commandsGetNoSecrets: acp || google || copilot || local,
      hidesSecrets:
        (claude || google || missesNoSecretTool || getsSecretTools) &&
        (local || !runsOnOllama(tab.provider, chosen)),
    };
  };
  const holdsNameForAppOnly = async (
    attempt: Attempt,
    intent: CoreChatTurnLaunchIntent,
    own: SecretPresence,
    codexAmbient: boolean,
  ): Promise<boolean> => {
    if (
      !codexAmbient ||
      own === 'absent' ||
      intent.approval.mode !== 'full-access'
    )
      return false;
    const { projectId, worktreeId } = attempt.scope;
    const scope = { projectId, worktreeId, chatId: attempt.chatId };
    return codexCommandsNeedApp(
      {
        dataRoot: options.dataRoot,
        scope,
        ...(options.readers && { readers: options.readers }),
      },
      () =>
        options.secretGuard
          ?.valuesToHide(scope)
          .flatMap((group) => Object.keys(group)),
    );
  };

  const starts = options.starts ?? createTurnStarts();
  const noteStart = (
    { attemptRef, scope }: Attempt,
    tab: ChatTab,
    payer?: Pick<TurnPayerNow, 'provider' | 'route' | 'preferences'>,
  ): (() => void) => {
    const marks = options.marks ?? {};
    const started = Promise.all([
      payer &&
        readTurnPayerMark(marks, {
          ...payer,
          workspaceId: scope.projectId,
          recorded:
            options.providerAuth()?.providers[payer.provider]
              .lastConfirmedStatus ?? null,
        }),
      readTurnOwnerMark(marks, { scope, executionContext: contextOf(tab) }),
    ]).then(([paidBy, owner]) => ({ payer: paidBy, owner }));
    return () => starts.note(attemptRef, started);
  };

  const facts: Required<DaemonChatTurnAttemptFacts> = {
    runKeepsPayer: (run) => runKeepsPayer(options, starts, run),
    runKeepsOwner: (run) => runKeepsOwner(options, starts, run),
    payingOwner: (chat) => payingOwner(options, chat),

    claudeBilling: async (chat) => {
      const preferences = await settled(() => options.preferences());
      if (!preferences) return undefined;
      const ownLogin =
        (await settled(() =>
          usesOwnLogin(options, chat, preferences, 'claude'),
        )) === true;
      const servesBilling = options.credentials?.()?.servesBilling?.() === true;
      return (
        routing,
        choseSubscription,
        statesBilling = false,
      ): DaemonTurnBillingBlock | undefined => {
        const onCredits = chatOnCredits(
          options,
          { aiCreditsRouting: routing },
          preferences,
          'claude',
        );
        if (servesBilling) {
          if (statesBilling) return undefined;
          const declined = choseSubscription || ownLogin;
          if (!declined && onCredits) return 'chat_credits';
          if (!declined && preferences.aiCreditsRoutingMode === 'on')
            return 'credits_on';
          return ownLogin || proxyOff(preferences, 'claude')
            ? undefined
            : 'account_proxy';
        }
        const block = billingBlock(preferences, 'claude', onCredits, ownLogin);
        return choseSubscription && block && block !== 'account_proxy'
          ? 'subscription_chosen'
          : block;
      };
    },

    credentialUnused: (attemptRef) => {
      const credentials = options.credentials?.();
      const unused = credentials?.unbound(attemptRef);
      if (!credentials || !unused) return;
      void settled(async () => {
        const repository = options.getRepository();
        if (!repository?.getTurnLaunchAttempts) return;
        const { workspaceId, worktreeId } = unused.scope;
        const state = new ChatTurnLaunchAttemptsView(
          await repository.getTurnLaunchAttempts({
            projectId: workspaceId,
            worktreeId,
          }),
          0,
        ).find(attemptRef)?.state;
        if (state === 'claimed' || state === 'accepted') return;
        credentials.discardUnbound(attemptRef, unused.attestationId);
      });
    },

    turnPayer: async (attempt, intent) => {
      const { tab, preferences, ownLogin } = await readCredential(
        options,
        attempt,
        intent.defaultRoute,
      );
      if (!tab) return undefined;
      const chosen = chosenModel(tab, intent);
      const provider = runProvider(tab, intent.defaultRoute);
      const unbilled = unbilledProvider(provider, chosen, tab.provider);
      if (unbilled) return { unbilledProvider: unbilled };
      if (!preferences || ownLogin === undefined || !isNativeProvider(provider))
        return undefined;
      const model =
        chosen !== null && isAgentModelId(chosen)
          ? await settled(async () =>
              options.turnAgents
                ?.ofTurn(attempt, chosen, {
                  executionContext: workContextOf(tab),
                })
                .then((agent) => agent?.model),
            )
          : chosen;
      if (model === undefined) return undefined;
      return readConfirmedRoute(
        options,
        attempt,
        tab,
        preferences,
        provider,
        model,
        ownLogin,
      );
    },

    wakeUpPayer: async (attempt, intent) => {
      const read = await readCredential(options, attempt, intent.defaultRoute);
      const { tab, preferences } = read;
      const payer = await facts.turnPayer(attempt, intent);
      if (!tab || !payer) return undefined;
      const provider = runProvider(tab, intent.defaultRoute);
      if (typeof payer === 'object' || !isNativeProvider(provider))
        return {
          billed: false,
          onCredits: false,
          creditsAreOff: () => Promise.resolve(true),
        };
      if (!preferences) return undefined;
      const status =
        options.providerAuth()?.providers[provider].lastConfirmedStatus;
      const inOtherFolder =
        provider === 'claude' &&
        (await settled(() =>
          Promise.resolve(
            options.claudeFolderSaved?.(attempt.scope.projectId),
          ).then((folder) => folder !== undefined),
        )) !== false;
      const signIn =
        payer !== 'native' ||
        inOtherFolder ||
        status?.authenticated !== false ||
        status.userSuppliedCredential === true
          ? undefined
          : status.probeFailed === true
            ? ('unread' as const)
            : { signedOutOf: AGENT_NAMES[provider] };
      return {
        billed: true,
        onCredits: chatOnCredits(options, tab, preferences, provider),
        creditsAreOff: async () => {
          const latest = await settled(() => options.preferences());
          return latest && latest.aiCreditsRoutingMode === 'off';
        },
        ...(signIn && { signIn }),
      };
    },

    paysOnlyInApp: async (chat, provider, model) => {
      const [tab, preferences] = await Promise.all([
        settled(() => readTab(options, chat)),
        settled(() => options.preferences()),
      ]);
      const ownLogin =
        preferences &&
        (await settled(() =>
          usesOwnLogin(options, chat, preferences, provider),
        ));
      if (!tab || !preferences || ownLogin === undefined) return true;
      const confirmed = (): CoreProviderAuthStatus | null | undefined =>
        options.providerAuth()?.providers[provider].lastConfirmedStatus;
      const unread = (): true | 'sign_in_unread' => {
        const auth = options.providerAuth()?.providers[provider];
        return !auth ||
          auth.cache?.status.probeRetryable === false ||
          options.cliMissing?.(provider) === true
          ? true
          : 'sign_in_unread';
      };
      if (
        options.confirmSignIn &&
        (signInsAsked.has(provider) || !confirmed())
      ) {
        const own = await readsOwnSignIn(provider, options.confirmSignIn);
        if (own === undefined) return unread();
        if (!own) return true;
      }
      const signedIn = confirmed();
      if (!signedIn) return unread();
      const route = await readConfirmedRoute(
        options,
        chat,
        tab,
        preferences,
        provider,
        model,
        ownLogin,
      );
      if (route === undefined) return true;
      const codexKeySet =
        provider === 'codex' && signedIn.userSuppliedCredential === true;
      return route === 'native' && !codexKeySet ? false : 'ask_app';
    },

    noSecrets: async (attempt, intent, givenNone = false) => {
      const { attemptRef } = attempt;
      const { current, allChats, files, ambient } = await presence(attempt);
      const { claude, codex, codexAmbient, copilot, hidesSecrets } =
        await secretTurnOf(attempt, intent, current, givenNone);
      const read = {
        attemptRef,
        current,
        allChats,
        files,
        ambient,
        ...(codex &&
          !givenNone &&
          current !== 'absent' &&
          intent.approval.mode === 'full-access' && {
            commandsGetValues: true,
          }),
        ...(copilot &&
          !givenNone &&
          current !== 'absent' && { toolsGetValues: true }),
      };
      if (!options.secretGuard) return read;
      if ((claude || hidesSecrets) && !(await projectEnvironmentReady(options)))
        return { ...read, current: 'unknown' };
      if (
        !hidesSecrets ||
        (await holdsNameForAppOnly(attempt, intent, current, codexAmbient))
      )
        return read;
      if (isGuarded(options, attempt.scope, current))
        return { ...read, guarded: true };
      const unsure = (state: SecretPresence): SecretPresence =>
        state === 'absent' ? 'absent' : 'unknown';
      return {
        attemptRef,
        current: unsure(current),
        allChats: unsure(allChats),
        files: unsure(files),
        ambient: unsure(ambient),
      };
    },

    ambient: async (attempt, intent, givenNone = false) => {
      if (intent.approval.mode !== 'full-access')
        return { attemptRef: attempt.attemptRef, ambientTurn: 'no' };
      const read = await presence(attempt);
      const turn = await secretTurnOf(attempt, intent, read.current, givenNone);
      if (
        await holdsNameForAppOnly(
          attempt,
          intent,
          read.current,
          turn.codexAmbient,
        )
      )
        return { attemptRef: attempt.attemptRef, ambientTurn: 'yes' };
      if (
        isGuarded(options, attempt.scope, read.current) &&
        turn.hidesSecrets &&
        (turn.claude ||
          givenNone ||
          turn.commandsGetNoSecrets ||
          (turn.codexAmbient &&
            read.ambient !== 'unknown' &&
            read.current === 'present' &&
            read.currentAmbient === 'present') ||
          read.currentAmbient === 'absent')
      )
        return { attemptRef: attempt.attemptRef, ambientTurn: 'no' };
      const states: readonly SecretPresence[] = [
        read.currentAmbient,
        read.ambient,
      ];
      return {
        attemptRef: attempt.attemptRef,
        ambientTurn: states.includes('unknown')
          ? 'unknown'
          : states.includes('present')
            ? 'yes'
            : 'no',
      };
    },

    credential: async (attempt, intent, expectedUnbilled, signIn) => {
      const route = intent.defaultRoute;
      const read = await readCredential(options, attempt, route);
      const provider = runProvider(read.tab, route);
      const chosenId = read.tab ? chosenModel(read.tab, intent) : null;
      let named = chosenId;
      if (provider === 'opencode' && chosenId && isAgentModelId(chosenId)) {
        const agent = await settled(() =>
          options.turnAgents?.ofTurn(attempt, chosenId),
        );
        if (agent?.harness !== provider || !isOpenCodeModelId(agent.model))
          return {
            attemptRef: attempt.attemptRef,
            defaultProfile: false,
            equivalentCredentials: false,
          };
        named = agent.model;
      }
      const unbilled =
        read.tab && unbilledProvider(provider, named, read.tab.provider);
      if (
        expectedUnbilled &&
        read.tab &&
        (unbilled !== expectedUnbilled ||
          unbilledProvider(read.tab.provider, read.tab.model) !==
            expectedUnbilled)
      )
        return {
          attemptRef: attempt.attemptRef,
          defaultProfile: false,
          equivalentCredentials: false,
          billingRefusal: 'billing_choice_changed',
        };
      const unserved = pinnedAgentRefusal(attempt, provider);
      if (unserved)
        return {
          attemptRef: attempt.attemptRef,
          defaultProfile: false,
          equivalentCredentials: false,
          billingRefusal: unserved,
        };
      const payerChanged = {
        attemptRef: attempt.attemptRef,
        defaultProfile: false,
        equivalentCredentials: false,
        accountRefusal: 'payer_changed' as const,
      };
      const leased = unbilled !== 'ollama' && paidThroughLease(provider, named);
      if ((unbilled || leased) && attempt.expectedAccount !== undefined)
        return payerChanged;
      if (unbilled === 'ollama') {
        if (read.tab) noteStart(attempt, read.tab)();
        return {
          attemptRef: attempt.attemptRef,
          defaultProfile: true,
          equivalentCredentials: true,
        };
      }
      if (intent.serviceLogins && options.usesOnlyItsOwnLogins !== true)
        return {
          attemptRef: attempt.attemptRef,
          defaultProfile: false,
          equivalentCredentials: false,
          loginRefusal: 'unknown',
        };
      if (leased && read.tab && named !== null)
        return openCodeCredential(options, attempt, intent, read.tab, named);
      if (
        usesPersonalTurnHost(unbilled) &&
        options.usesOnlyItsOwnLogins === true &&
        attempt.queuedOnThisDesktop &&
        !intent.serviceLogins
      )
        return {
          attemptRef: attempt.attemptRef,
          defaultProfile: false,
          equivalentCredentials: false,
          loginRefusal: 'unknown',
        };
      if (unbilled)
        return providerCredential(attempt, intent, read, timeOf(options));
      const serviceQueue =
        options.usesOnlyItsOwnLogins === true &&
        attempt.queuedOnThisDesktop === true &&
        !isBotProjectId(attempt.scope.projectId);
      const credentials = options.credentials?.();
      if (!options.credentials && !serviceQueue)
        return {
          attemptRef: attempt.attemptRef,
          defaultProfile: read.defaultProfile,
          equivalentCredentials:
            read.equivalentCredentials &&
            !uncheckedCodexOrganization(read.tab, provider),
          ...(read.unread && { unsure: 'unanswered' as const }),
        };
      const { tab, preferences } = read;
      const unproven = {
        attemptRef: attempt.attemptRef,
        defaultProfile: false,
        equivalentCredentials: false,
      };
      if (!credentials || !tab || !preferences || !isNativeProvider(provider)) {
        if (serviceQueue) return { ...unproven, loginRefusal: 'unknown' };
        return {
          ...unproven,
          ...((read.unread || (!credentials && isNativeProvider(provider))) && {
            unsure: 'unanswered' as const,
          }),
        };
      }
      const codexSettingsRefusePinned = async (): Promise<boolean> => {
        const settings = await settled(() =>
          options.codexSettings?.(attempt.scope.projectId),
        );
        return !settings || Object.keys(settings).some(isCodexSignInVariable);
      };
      if (
        !serviceQueue &&
        provider === 'codex' &&
        attempt.expectedAccount !== undefined &&
        (await codexSettingsRefusePinned())
      )
        return { ...unproven, accountRefusal: 'account_unknown' };
      const servesBilling = credentials.servesBilling?.() === true;
      const pinned = attempt.requiredAccountProxyConnectionId !== undefined;
      if (
        !servesBilling &&
        (pinned ||
          (signIn === undefined &&
            !serviceQueue &&
            (intent.billing?.from === 'composer' ||
              watcherAsksApp(options, attempt, intent.billing))))
      )
        return {
          ...unproven,
          ...(options.usesOnlyItsOwnLogins === true
            ? {
                billingRefusal: 'billing_choice_missing' as const,
                ownLoginsOnly: true as const,
              }
            : { unsure: 'unanswered' as const }),
          ...(pinned && {
            billingRefusal: 'billing_pinned_connection_unavailable' as const,
          }),
        };
      if (serviceQueue && read.ownLogin === undefined)
        return { ...unproven, loginRefusal: 'unknown' };
      if (read.ownLogin === undefined)
        return {
          ...unproven,
          unsure: 'may_clear' as const,
          ...(servesBilling && {
            billingRefusal: pinned
              ? ('billing_pinned_connection_unavailable' as const)
              : ('billing_account_proxy_unavailable' as const),
          }),
        };
      const chosen = chosenModel(tab, intent);
      const agent =
        chosen !== null && isAgentModelId(chosen)
          ? await settled(() =>
              options.turnAgents?.ofTurn(attempt, chosen, {
                executionContext: workContextOf(tab),
              }),
            )
          : null;
      if (agent === undefined)
        return serviceQueue
          ? { ...unproven, loginRefusal: 'unknown' }
          : { ...unproven, unsure: 'unanswered' as const };
      const model = agent?.model ?? chosen;
      const defaultAccount = (): string | null | undefined =>
        confirmedAccount(
          options.providerAuth()?.providers[provider].lastConfirmedStatus,
        );
      const beforeAttestation = defaultAccount();
      const ownKey =
        servesBilling &&
        (await readOwnKey(options, provider, attempt.scope.projectId));
      if (ownKey === undefined) return { ...unproven, unsure: 'unanswered' };
      const gateway = await readGatewayModel(
        options,
        attempt,
        tab,
        provider,
        model,
      );
      const gatewayUnread =
        (gateway.kind === 'unconfirmed' || gateway.kind === 'organization') &&
        gateway.unread === true;
      const choseCredits = chatOnCredits(options, tab, preferences, provider);
      const showsOwn =
        intent.billing?.from === 'composer' &&
        intent.billing.displayed === 'subscription';
      if (isUnconfirmed(gateway, model)) {
        const payer = readBilledRoute(
          options,
          tab,
          preferences,
          provider,
          NO_GATEWAY_MODEL,
          read.ownLogin,
          ownKey,
        );
        if (
          servesBilling &&
          !(
            showsOwn && creditsByModeOnly(payer, NO_GATEWAY_MODEL, choseCredits)
          ) &&
          expectedPayerRefusal(attempt, payer)
        )
          return payerChanged;
        return {
          ...unproven,
          unsure: 'may_clear' as const,
          billingRefusal: 'billing_model_gateway_unavailable' as const,
          ...(gatewayUnread && { gatewayUnread: true as const }),
        };
      }
      const readNow = servesBilling
        ? readBilledRoute(
            options,
            tab,
            preferences,
            provider,
            gateway,
            read.ownLogin,
            ownKey,
          )
        : readRoute(options, tab, preferences, provider, read.ownLogin);
      const pinnedRefusal = pinnedRouteRefusal(attempt, readNow, read.ownLogin);
      if (pinnedRefusal) return { ...unproven, billingRefusal: pinnedRefusal };
      const onlyPayer = gatewayPayer(gateway);
      const modeOnly =
        servesBilling && creditsByModeOnly(readNow, gateway, choseCredits);
      const shownOwn = modeOnly && showsOwn;
      const { ownLogin } = read;
      const shown =
        servesBilling && onlyPayer === undefined
          ? shownRoute(intent.billing, tab, readNow, () =>
              creditsOnlyTheAppReads(
                options,
                tab,
                preferences,
                provider,
                model,
                readNow,
                ownLogin,
              ),
            )
          : undefined;
      const billing =
        shown ?? (shownOwn ? ownRoute(options, provider, ownKey) : readNow);
      if (expectedPayerRefusal(attempt, onlyPayer ?? billing))
        return payerChanged;
      if (onlyPayer !== undefined && readNow !== onlyPayer)
        return {
          ...unproven,
          unsure: 'may_clear' as const,
          billingRefusal: 'billing_model_gateway_unavailable' as const,
        };
      const objection = serviceQueue
        ? serviceBillingRefusal(
            intent.billing,
            tab,
            onlyPayer ?? billing,
            ownLogin,
          )
        : servesBilling
          ? billingObjection(intent.billing, tab, billing, ownLogin)
          : undefined;
      if (objection)
        return {
          ...unproven,
          ...(!serviceQueue && { unsure: 'keeps_place' as const }),
          billingRefusal: objection,
        };
      const loginRefusal =
        options.usesOnlyItsOwnLogins === true &&
        provider === 'claude' &&
        billing === 'native'
          ? otherLoginMeant(attempt, intent)
          : undefined;
      if (loginRefusal) return { ...unproven, loginRefusal };
      if (
        serviceQueue &&
        intent.billing?.from === 'composer' &&
        !intent.serviceLogins
      )
        return { ...unproven, loginRefusal: 'unknown' };
      const executionContext = workContextOf(tab);
      if (
        (servesBilling &&
          tab.executionContext != null &&
          executionContext === undefined) ||
        (!servesBilling && uncheckedCodexOrganization(tab, provider))
      )
        return {
          ...unproven,
          billingRefusal: 'billing_organization_refused' as const,
        };
      if (
        !servesBilling &&
        tab.subscriptionBillingOverride &&
        billing === 'aiCredits'
      )
        return { ...unproven, unsure: 'keeps_place' as const };
      const payerOf = async (
        route: WorkerAgentTurnCredentialRoute,
        recorded?: CoreProviderAuthStatus | null,
      ): Promise<string | undefined> => {
        const latest = await settled(() => options.preferences());
        return (
          latest &&
          readRetryPayer(
            {
              ...options.marks,
              ...(options.codexLogin && { codexLogin: options.codexLogin }),
            },
            {
              provider,
              route,
              workspaceId: attempt.scope.projectId,
              preferences: latest,
              ...(recorded !== undefined && { recorded }),
            },
          )
        );
      };
      let payerAsked: string | undefined;
      const ask = async (
        route: WorkerAgentTurnCredentialRoute,
        insteadOfCredits: boolean,
        signInToken = false,
      ): Promise<DaemonTurnCredentialOutcome> => {
        const keepStart = noteStart(attempt, tab, {
          provider,
          route,
          preferences,
        });
        const payerRecorded = async (): Promise<string | undefined> =>
          provider === 'codex'
            ? payerOf(
                route,
                options.providerAuth()?.providers.codex.lastConfirmedStatus ??
                  null,
              )
            : undefined;
        const payerBefore = await payerRecorded();
        const outcome = await credentials.attest(
          {
            attemptRef: attempt.attemptRef,
            admissionGeneration: attempt.admissionGeneration,
            scope: {
              workspaceId: attempt.scope.projectId,
              worktreeId: attempt.scope.worktreeId,
              chatId: attempt.chatId,
            },
            provider,
            route,
          },
          {
            ...(model !== null && { model }),
            ...(insteadOfCredits && { insteadOfCredits: true as const }),
            ...(signInToken && { signInToken: true as const }),
            ...(signIn !== undefined && { signIn }),
            ...(shown === route && {
              shownRoute: { choice: tab.billingChoice, read: readNow },
            }),
            ...(servesBilling && {
              ...(tab.chatRouting && { chatRouting: tab.chatRouting }),
              ...(tab.subscriptionBillingOverride && {
                subscriptionBillingOverride: true,
              }),
              ...(executionContext !== undefined && { executionContext }),
            }),
            ...pinnedConnectionOf(attempt),
          },
        );
        if (outcome.ok) {
          keepStart();
          payerAsked =
            payerBefore === (await payerRecorded()) ? payerBefore : undefined;
        }
        return outcome;
      };
      const first = await ask(billing, shownOwn);
      if (serviceQueue && !first.ok) {
        if (
          first.reason === 'account_changed' ||
          first.reason === 'account_unknown'
        )
          return { ...unproven, loginRefusal: first.reason };
        if (first.reason === 'payer_changed') return payerChanged;
        if (provider === 'codex') return { ...unproven, loginRefusal: 'codex' };
        if (first.limitUnread || first.reason === 'usage_limit')
          return { ...unproven, ...notSignIn(first) };
        return {
          ...unproven,
          loginRefusal:
            first.reason === 'route_unsupported' ? 'claude_route' : 'claude',
        };
      }
      if (
        serviceQueue &&
        provider === 'codex' &&
        attempt.expectedAccount !== undefined &&
        (await codexSettingsRefusePinned())
      )
        return { ...unproven, accountRefusal: 'account_unknown' };
      const unpaid =
        modeOnly &&
        intent.billing?.from === 'no_composer' &&
        !first.ok &&
        first.reason === 'credits_unavailable' &&
        !(
          isBotProjectId(attempt.scope.projectId) &&
          executionContext?.startsWith('org:')
        );
      const asked = unpaid ? ownRoute(options, provider, ownKey) : billing;
      const answered = unpaid ? await ask(asked, true) : first;
      const keyRefusal = (
        said: DaemonTurnCredentialOutcome | undefined,
      ): DaemonCodexKeyRefusal | undefined =>
        provider === 'codex' && said?.ok === false
          ? codexKeyRefusalOf(said.reason, executionContext)
          : undefined;
      const onToken =
        !answered.ok &&
        answered.reason === 'app_token' &&
        asked === 'native' &&
        !keyRefusal(answered)
          ? await ask('apiKey', unpaid || shownOwn, true)
          : undefined;
      const paidBy = onToken?.ok ? 'apiKey' : asked;
      const vouched = onToken?.ok ? onToken : answered;
      const codexKeyRefusal = keyRefusal(answered) ?? keyRefusal(onToken);
      const claudeFolder = vouched.ok ? vouched.claudeFolder : undefined;
      const accountNow = (): string | null | undefined =>
        claudeFolder === undefined
          ? defaultAccount()
          : confirmedAccount(options.claudeFolders?.statusOf(claudeFolder));
      const account =
        claudeFolder === undefined ? beforeAttestation : accountNow();
      const unshown =
        vouched.ok && vouched.bySelf
          ? billingObjection(intent.billing, tab, paidBy, read.ownLogin)
          : undefined;
      if (vouched.ok && unshown) {
        credentials.discardUnbound(attempt.attemptRef, vouched.attestationId);
        return {
          ...unproven,
          unsure: 'keeps_place' as const,
          billingRefusal: unshown,
        };
      }
      if (
        !vouched.ok &&
        (vouched.reason === 'credits_apply' ||
          (shownOwn &&
            vouched.reason === 'usage_limit' &&
            !vouched.ownSignIn)) &&
        intent.billing?.from === 'composer' &&
        intent.billing.displayed === 'subscription'
      )
        return {
          ...unproven,
          unsure: 'keeps_place' as const,
          billingRefusal: 'billing_choice_changed' as const,
        };
      const billingRefusal =
        pinned && !vouched.ok && !isExpectedAccountRefusal(vouched.reason)
          ? pinnedLeaseRefusal(vouched.reason)
          : servesBilling
            ? billingRefusalOf(
                unpaid ? 'aiCredits' : paidBy,
                executionContext,
                vouched,
              )
            : undefined;
      return {
        attemptRef: attempt.attemptRef,
        defaultProfile: vouched.ok,
        equivalentCredentials: vouched.ok,
        ...(vouched.ok &&
          provider === 'claude' && { claudeFolder: claudeFolder ?? null }),
        ...(vouched.ok && {
          attestedBilling: {
            route: paidBy,
            ...(vouched.leaseId !== undefined && { leaseId: vouched.leaseId }),
            ...(provider === 'codex' && {
              payer: { vouched: payerAsked, now: () => payerOf(paidBy) },
            }),
            ...(vouched.bySelf && { bySelf: true as const }),
            ...((servesBilling || serviceQueue) &&
              tab.billingChoice && { choice: tab.billingChoice }),
            holds: async (
              chat: ChatBillingChoice | undefined,
            ): Promise<TurnBillingState> => {
              const latest = await settled(() => options.preferences());
              if (!chat || !latest) return 'unread';
              const loginNow = await settled(() =>
                usesOwnLogin(options, attempt, latest, provider),
              );
              if (loginNow === undefined) return 'unread';
              const gatewayNow = await settled(() =>
                readGatewayModel(options, attempt, tab, provider, model),
              );
              if (!gatewayNow || isUnconfirmed(gatewayNow, model))
                return 'unread';
              const keyNow =
                servesBilling &&
                (await readOwnKey(options, provider, attempt.scope.projectId));
              if (keyNow === undefined) return 'unread';
              const signedIn = accountNow();
              const sameAccount =
                signedIn === undefined
                  ? account === undefined
                  : signedIn !== null &&
                    (account === undefined || signedIn === account);
              const routeNow = servesBilling
                ? readBilledRoute(
                    options,
                    chat,
                    latest,
                    provider,
                    gatewayNow,
                    loginNow,
                    keyNow,
                  )
                : readRoute(options, chat, latest, provider, loginNow);
              const requiredPayer = gatewayPayer(gatewayNow);
              if (
                (requiredPayer !== undefined && requiredPayer !== paidBy) ||
                pinnedRouteRefusal(attempt, routeNow, loginNow) ||
                expectedPayerRefusal(attempt, paidBy)
              )
                return 'moved';
              const samePayer =
                routeNow === paidBy ||
                (onToken?.ok === true && routeNow === 'native') ||
                ((shownOwn || unpaid) &&
                  creditsByModeOnly(
                    routeNow,
                    gatewayNow,
                    chatOnCredits(options, chat, latest, provider),
                  ) &&
                  ownRoute(options, provider, keyNow) === paidBy) ||
                (shown === paidBy &&
                  routeNow === readNow &&
                  gatewayPayer(gatewayNow) === undefined &&
                  (paidBy === 'modelGateway' ||
                    (paidBy === 'aiCredits' &&
                      creditsOnlyTheAppReads(
                        options,
                        tab,
                        latest,
                        provider,
                        model,
                        routeNow,
                        loginNow,
                      ))));
              const readable =
                !servesBilling ||
                paidBy === 'aiCredits' ||
                chatTurnBillingChoice(chat, timeOf(options)) !== undefined;
              return samePayer &&
                readable &&
                (paidBy !== 'native' || sameAccount) &&
                latest.nativeProviderAccounts?.[provider]?.changedAt ===
                  preferences.nativeProviderAccounts?.[provider]?.changedAt
                ? 'holds'
                : 'moved';
            },
            discard: (): void =>
              credentials.discardUnbound(
                attempt.attemptRef,
                vouched.attestationId,
              ),
          },
        }),
        ...(vouched.ok &&
          vouched.signedInAs !== undefined && {
            signedInAs: vouched.signedInAs,
          }),
        ...(!vouched.ok &&
          isExpectedAccountRefusal(vouched.reason) && {
            accountRefusal: vouched.reason,
          }),
        ...(!vouched.ok &&
          (codexKeyRefusal
            ? { codexKeyRefusal }
            : vouched.reason === 'app_token'
              ? { appTokenPays: true as const }
              : unsureOf(vouched))),
        ...(!vouched.ok && notSignIn(vouched)),
        ...(!vouched.ok &&
          (vouched.reason === 'folder_unread' ||
            vouched.reason === 'folder_signed_out') && {
            loginRefusal: vouched.reason,
          }),
        ...(!vouched.ok &&
          vouched.reason === 'credits_unavailable' &&
          choseCredits && { creditsCannotPay: true as const }),
        ...(billingRefusal && { billingRefusal }),
        ...(!vouched.ok &&
          gatewayUnread &&
          billingRefusal ===
            billedTurnRefusal(
              'billing_model_gateway_unavailable',
              executionContext,
            ) && {
            gatewayUnread: true as const,
          }),
      };
    },
  };
  return facts;
}

function chosenModel(
  tab: ChatTab,
  intent: Pick<CoreChatTurnLaunchIntent, 'model'>,
): string | null {
  const raw = intent.model.selectedModelId ?? tab.model ?? null;
  const model = typeof raw === 'string' ? raw.trim() : '';
  return model === '' ? null : model;
}

function isolatedClaudeCapabilities(
  preferences: DaemonChatTurnFactPreferences,
  tab: ChatTab,
): ClaudeTurnCapabilities {
  const revision = (value: unknown): number =>
    createHash('sha256')
      .update(JSON.stringify(value))
      .digest()
      .readUIntBE(0, 6);
  return {
    preferencesRevision: revision([
      preferences.claudeModsDisabled,
      preferences.claudeModAdmissions,
    ]),
    pluginDefaultsRevision: revision(tab.pluginSelections ?? null),
    plugins: [],
    skills: [],
    mods: [],
    mcpServers: [],
    ambient: 'none',
  };
}

function hostedSecrets(
  secrets: ChatSecretPresence,
  environmentReady: boolean,
  guarded: boolean,
): NonNullable<HostedClaudeFacts['secrets']> {
  return {
    current: environmentReady && (guarded || secrets.current !== 'unknown'),
    allChats: secrets.current === 'present' ? 'present' : secrets.allChats,
    files: secrets.files,
    ambient: secrets.ambient,
    ...(guarded && { guarded }),
  };
}

export function createDaemonHostedClaudeFacts(
  options: DaemonChatTurnFactsOptions & {
    readonly nativeModel: (model: string) => boolean;
  },
): (
  params: WorkerAgentTurnRunParams,
  launch: Pick<WorkerAgentTurnLaunch, 'cwdRootId'>,
) => Promise<HostedClaudeFacts> {
  return async (params, launch) => {
    const { workspaceId, worktreeId, chatId } = params.scope;
    const key: ChatKey = {
      scope: { projectId: workspaceId, worktreeId },
      chatId,
    };
    const secrets = await settled(() =>
      readChatSecretPresence({
        dataRoot: options.dataRoot,
        scope: { ...key.scope, chatId },
        ...(options.readers && { readers: options.readers }),
      }),
    );
    const route = await settled(() =>
      readRunRoute(options, key, params.turnRunId),
    );
    const credential = await readCredential(options, key, route);
    const { tab, preferences } = credential;
    const context = tab?.executionContext;
    const owner = !tab
      ? 'unknown'
      : context === undefined || context === null || context === 'personal'
        ? 'personal'
        : 'organization';
    const claude = tab !== undefined && runProvider(tab, route) === 'claude';
    const runsClaude =
      tab !== undefined && runAgent(tab, route, params.model) === 'claude';
    const guarded =
      runsClaude &&
      (!isOllamaTurn(params) || runsLocalModel(params.model)) &&
      isGuarded(options, key.scope, secrets?.current);
    const environmentReady =
      !runsClaude || (await projectEnvironmentReady(options));
    const grant = options.credentials
      ? options.credentials()?.forRun(params.turnRunId)
      : undefined;
    const vouched =
      grant !== undefined &&
      grant.binding.provider === 'claude' &&
      grant.binding.scope.workspaceId === workspaceId &&
      grant.binding.scope.worktreeId === worktreeId &&
      grant.binding.scope.chatId === chatId;
    const servesBilling = options.credentials?.()?.servesBilling?.() === true;
    const gateway =
      servesBilling && claude && vouched
        ? await readGatewayModel(options, key, tab, 'claude', params.model)
        : NO_GATEWAY_MODEL;
    const ownKey =
      servesBilling && claude && vouched
        ? await readOwnKey(options, 'claude', workspaceId)
        : undefined;
    const routeNow =
      ownKey !== undefined &&
      tab !== undefined &&
      preferences !== undefined &&
      credential.ownLogin !== undefined &&
      !isUnconfirmed(gateway, params.model)
        ? readBilledRoute(
            options,
            tab,
            preferences,
            'claude',
            gateway,
            credential.ownLogin,
            ownKey,
          )
        : undefined;
    const tokenPays = await tokenPaysNow(options, grant, workspaceId);
    const routeHolds =
      !tokenPays &&
      routeNow !== undefined &&
      grant !== undefined &&
      tab !== undefined &&
      preferences !== undefined &&
      grantStillPays(options, grant, {
        tab,
        preferences,
        provider: 'claude',
        model: params.model,
        ownLogin: credential.ownLogin === true,
        gateway,
        route: routeNow,
      });
    const attested = vouched
      ? attestedRoutingRoute(grant.binding.route)
      : undefined;
    const leasedRoute =
      routeHolds &&
      attested !== undefined &&
      attested !== 'native_subscription' &&
      (attested === 'model_gateway' ||
        gateway.kind === 'credits' ||
        (credential.ownLogin === false &&
          (attested === 'account_proxy' ||
            !tab?.subscriptionBillingOverride))) &&
      grant?.env !== undefined
        ? attested
        : undefined;
    const workContext =
      servesBilling && vouched ? grant.executionContext : undefined;
    const ownerVouched =
      owner === 'personal' ||
      (owner === 'organization' &&
        workContext !== undefined &&
        workContext === tab?.executionContext);
    if (isOllamaTurn(params))
      return {
        turnRunId: params.turnRunId,
        scope: params.scope,
        cwdRootId: launch.cwdRootId,
        owner,
        ...(tab &&
          owner === 'organization' && { workContext: workContextOf(tab) }),
        ...(tab &&
          preferences && {
            isolatedCapabilities: isolatedClaudeCapabilities(preferences, tab),
          }),
        nativeBilling: true,
        proxyDisabled: true,
        modelPermitted: tab !== undefined,
        ...(secrets && {
          secrets: hostedSecrets(secrets, environmentReady, guarded),
        }),
        defaultProfile: true,
        equivalentCredentials: true,
        ...(tab?.sdkSessionId != null &&
          !keepsNoProviderSession(params.scope) && {
            providerSessionId: tab.sdkSessionId,
          }),
      };
    const ownLogin =
      claude &&
      credential.ownLogin === true &&
      (!options.credentials || (vouched && attested === 'native_subscription'));
    return {
      turnRunId: params.turnRunId,
      scope: params.scope,
      cwdRootId: launch.cwdRootId,
      owner,
      ...(workContext !== undefined && { workContext }),
      ...(claude &&
        preferences &&
        vouched &&
        (attested === 'native_subscription' || leasedRoute !== undefined) &&
        grant.claudeRouting?.route === attested &&
        isDeepStrictEqual(grant.claudeRouting, params.launch?.routing) && {
          isolatedCapabilities: isolatedClaudeCapabilities(preferences, tab),
        }),
      nativeBilling:
        claude &&
        preferences !== undefined &&
        (servesBilling
          ? routeHolds && attested === 'native_subscription'
          : billingBlock(
              preferences,
              'claude',
              chatOnCredits(options, tab, preferences, 'claude'),
              ownLogin,
            ) === undefined),
      proxyDisabled:
        claude &&
        preferences !== undefined &&
        (ownLogin ||
          proxyOff(preferences, 'claude') ||
          (routeHolds && attested === 'native_subscription')),
      ...(leasedRoute && { leasedRoute }),
      ...(leasedRoute === 'account_proxy' &&
        grant?.accountProxyConnectionId !== undefined && {
          leasedConnectionId: grant.accountProxyConnectionId,
        }),
      modelPermitted:
        ownerVouched &&
        params.model !== null &&
        !namesAgentModel(params.model) &&
        (leasedRoute
          ? grant?.model === params.model
          : options.nativeModel(params.model)),
      ...(secrets && {
        secrets: hostedSecrets(secrets, environmentReady, guarded),
      }),
      defaultProfile: options.credentials ? vouched : credential.defaultProfile,
      equivalentCredentials: options.credentials
        ? vouched
        : credential.equivalentCredentials,
      ...(tab?.sdkSessionId != null &&
        !keepsNoProviderSession(params.scope) &&
        route?.moved !== true && {
          providerSessionId: tab.sdkSessionId,
        }),
    };
  };
}
