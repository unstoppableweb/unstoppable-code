import { chatHasNativeBackgroundWork } from '@canopy/core-runtime/node/agent/session';
import {
  TOOLS_ON_GAPS,
  usesPersonalTurnHost,
} from '@canopy/core-runtime/node/agent/tools-on-turns';
import {
  BOT_MODE_ORIGINS_FLOOR,
  parseBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import { needsGatewayRoute } from '@canopy/execution-engine/lib/gateway-model-availability';
import { isOllamaModel } from '@canopy/execution-engine/model-catalog';
import { chatTurnBillingChoice } from '@canopy/protocol/canopy-core';
import {
  hasAnySelections,
  isTerminalBackedInterfaceMode,
  type ChatSendMessageRequest,
  type ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import { clampToLiveApprovalMode } from '../approvals/live-approval-modes';
import { managedDelegationEnabled } from '../agents/delegation/gate';
import { prepareSessionWorkOwner } from '../agents/work-owner';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  hasOwnDispatcher,
  isMainOnlyChat,
  isMainOnlyChatModel,
  matchesTurnModel,
  PICKED_ROUTE,
  type ChatSendRouteFacts,
} from '../canopy-runtime/chat-send-route-facts';
import { modelPaidFor } from '../canopy-runtime/agent-chat-route';
import { daemonHidesSecretsOfCopilotChat } from '../canopy-runtime/copilot-saved-secrets';
import {
  daemonReadsBillingChoice,
  daemonServesAutomationRuns,
  daemonServesLimitedTurns,
  savedSecretsKeepInMain,
  sendAutomationRunThroughDaemon,
  type AutomationRunSendWatch,
} from '../canopy-runtime/daemon-automation-run-send';
import { checkedWorkOwner } from '../canopy-runtime/daemon-turn-credentials';
import { asOneSend } from '../canopy-runtime/service-overload-repeat';
import { variablesNeedApp } from '../canopy-runtime/settings-agent-variables';
import { resolvePersistedApprovalMode } from '../lib/approval-mode-resolution';
import type { AppSendMainReason } from '../lib/app-sender-gaps';
import { coreDaemonAppliesChatRules } from '../lib/chat-rule-agents';
import { routeNoteOf, takeRouteNote } from '../lib/chat-send-refusals';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { isModelBlockedByStoredPolicy } from '../lib/model-policy-state';
import { readPreferencesFile } from '../lib/preferences-store';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { resolveSendBillingRefusal } from '../lib/send-billing-refusal';
import { assertChatScopeAcceptsTurns } from '../lib/retired-chat-scope-guard';
import { withStoredSendSettings } from '../lib/stored-send-settings';
import {
  leftClaudeTerminalOpen,
  mayBeInClaudeTerminal,
} from '../lib/terminal-driven-chat';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { cancelTransientRetryForChat } from '../lib/transient-error-retry-service';
import {
  assertWorktreeChatSendNotSplitLocked,
  type ChatServiceOptions,
} from '../services/chat-service';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import { readSessionChatScope } from '../services/session-chat-scope-reads';
import {
  saveScheduleChatSettings,
  type ScheduleChatSettings,
} from './schedule-chat-settings';

type AutomationChatRequest = Omit<ChatSendMessageRequest, 'chatId'> & {
  readonly chatId?: string;
  readonly nativeAutomationScheduleId: string;
};

export interface AutomationChatFacts {
  readonly pluginsInUse: ChatTabPluginSelections | undefined;
  readonly changesChatSettings: boolean;
  readonly settingsToSave?: ScheduleChatSettings;
  readonly authorStarterRecorded: boolean;
}

export type AutomationMainReason =
  | AppSendMainReason
  | 'agent_scheduled'
  | 'own_dispatcher'
  | 'starter_not_ordinary'
  | 'main_only_chat'
  | 'terminal_chat'
  | 'changes_chat_settings'
  | 'plugins'
  | 'chat_approval_rules'
  | 'billing_choice'
  | 'agent_or_model'
  | 'tools_on'
  | 'older_core_daemon'
  | 'billing_only_in_main'
  | 'background_work_in_app'
  | 'delegates_while_secrets_saved';

function hasOrdinaryStarter({
  botModeOrigins,
}: Pick<AutomationChatRequest, 'botModeOrigins'>): boolean {
  const starter = parseBotModeOrigins(botModeOrigins);
  return starter.kind === 'set' && starter.origins.length === 0;
}

const agentOf = (
  request: Pick<ChatSendMessageRequest, 'executionHarness' | 'providerType'>,
): string | undefined => request.executionHarness ?? request.providerType;

const isNativeAgent = (
  agent: string | undefined,
): agent is 'claude' | 'codex' => agent === 'claude' || agent === 'codex';

const runsInCoreDaemon = (agent: string | undefined): boolean =>
  isNativeAgent(agent) ||
  (usesPersonalTurnHost(agent) &&
    !TOOLS_ON_GAPS[agent].everyChat.includes('turns_in_core_daemon'));

function appliesChatRules(
  request: AutomationChatRequest,
  agent: string | undefined,
): boolean {
  const { sessionApprovalRules: rules = [], planMode, approvalMode } = request;
  return (
    rules.every(
      ({ behavior }) => behavior === 'allow' || behavior === 'deny',
    ) &&
    (agent !== 'codex' ||
      planMode === true ||
      approvalMode === 'ask' ||
      approvalMode === 'auto' ||
      coreDaemonAppliesChatRules(agent, rules, request))
  );
}

export function automationStaysInMain(
  request: AutomationChatRequest,
  facts: AutomationChatFacts,
): AutomationMainReason | undefined {
  if (request.agentSent || request.agentSenderProvenance)
    return 'agent_scheduled';
  if (hasOwnDispatcher(request)) return 'own_dispatcher';
  if (
    !isCoworkWorkspace(request.projectId) &&
    (!facts.authorStarterRecorded || !hasOrdinaryStarter(request))
  )
    return 'starter_not_ordinary';
  if (isMainOnlyChat({ ...request, [PICKED_ROUTE]: 'daemon' }))
    return 'main_only_chat';
  if (
    isTerminalBackedInterfaceMode(request.interfaceMode) &&
    (facts.changesChatSettings || mayBeInClaudeTerminal(request))
  )
    return 'terminal_chat';
  if (facts.changesChatSettings && !facts.settingsToSave)
    return 'changes_chat_settings';
  const agent = agentOf(request);
  if (
    request.packageOverlay ||
    (request.deferredToolsAllowed === false &&
      [facts.pluginsInUse, request.pluginSelections].some(
        (plugins) => plugins && hasAnySelections(plugins),
      ))
  )
    return 'plugins';
  if (
    !runsInCoreDaemon(agent) ||
    !request.model ||
    isMainOnlyChatModel(request.model) ||
    !matchesTurnModel(agent, request.model)
  )
    return 'agent_or_model';
  if (!appliesChatRules(request, agent)) return 'chat_approval_rules';
  return undefined;
}

function withItsBots(
  { botModeOriginsUnrecorded: _unrecorded, ...request }: AutomationChatRequest,
  { authorStarterRecorded }: AutomationChatFacts,
): AutomationChatRequest {
  void _unrecorded;
  const told = parseBotModeOrigins(request.botModeOrigins);
  return told.kind === 'set' &&
    (told.origins.length > 0 || authorStarterRecorded)
    ? request
    : { ...request, botModeOrigins: BOT_MODE_ORIGINS_FLOOR };
}

function daemonRequest(
  request: AutomationChatRequest,
  chatId: string,
): ChatSendMessageRequest & ChatSendRouteFacts {
  const {
    automationName: _name,
    nativeAutomationRunInputId: _input,
    nativeAutomationScheduleId: _schedule,
    preserveActiveTab: _tab,
    interfaceMode,
    ...sent
  } = request;
  void _name;
  void _input;
  void _schedule;
  void _tab;
  return {
    ...sent,
    ...(interfaceMode &&
      !isTerminalBackedInterfaceMode(interfaceMode) && { interfaceMode }),
    chatId,
    initiationSource: 'automation',
  };
}

async function runOwner(
  { projectId, worktreeId, chatId }: ChatSendMessageRequest,
  executionContext: string,
): Promise<WorkOwner> {
  const run = { projectId, worktreeId, chatId, executionContext };
  return checkedWorkOwner(
    { owner: await prepareSessionWorkOwner(run).owner },
    executionContext,
  );
}

async function paidByMain(
  request: ChatSendMessageRequest,
  executionContext: string,
): Promise<boolean> {
  const provider = agentOf(request);
  if (!request.model) return true;
  if (!isNativeAgent(provider))
    return (
      !usesPersonalTurnHost(provider) ||
      choosesPayer(request) ||
      needsGatewayRoute(request.model)
    );
  const { unservedTurnBilling } =
    await import('../canopy-runtime/electron-daemon-owner');
  const ownerOrRefusedByAssertMayRun = await runOwner(
    request,
    executionContext,
  ).catch(() => undefined);
  const unserved = await unservedTurnBilling(
    provider,
    {
      ...request,
      ...(ownerOrRefusedByAssertMayRun && {
        workOwner: ownerOrRefusedByAssertMayRun,
      }),
    },
    request.model,
  );
  return unserved !== undefined;
}

const choosesPayer = (request: ChatSendMessageRequest): boolean =>
  chatTurnBillingChoice(request, Date.now())?.kind !== 'default';

async function hidesSecrets(send: ChatSendMessageRequest): Promise<boolean> {
  const agent = agentOf(send);
  if (agent === 'copilot') return daemonHidesSecretsOfCopilotChat(send);
  const isHidden = isCoworkWorkspace(send.projectId)
    ? agent !== undefined
    : agent === 'claude';
  if (!isHidden || send.providerType === 'ollama' || isOllamaModel(send.model))
    return false;
  try {
    const { daemonHidesSavedSecrets } =
      await import('../agent-secrets/daemon-guard-feed');
    return await daemonHidesSavedSecrets(send);
  } catch (error) {
    logMainProcessWarn(
      "[automations] Couldn't confirm that core-daemon hides saved secrets, so a schedule stays in the app",
      { error: error instanceof Error ? error.name : 'unknown' },
    );
    return false;
  }
}

async function startsDelegatesInApp(
  send: ChatSendMessageRequest,
): Promise<boolean> {
  const { projectId, worktreeId, chatId } = send;
  try {
    return managedDelegationEnabled({
      projectId,
      worktreeId,
      chatId,
      cwd: resolveWorktreeCwd(projectId, worktreeId, send.selectedRepoId),
      providerType: 'claude',
      managedDelegationSurface: 'worktree-chat',
      managedDelegationMode: (await readPreferencesFile())
        .managedDelegationMode,
    });
  } catch (error) {
    logMainProcessWarn(
      "[automations] Couldn't read whether a schedule may start delegates, so it stays in the app",
      { error: error instanceof Error ? error.name : 'unknown' },
    );
    return true;
  }
}

export async function savedSecretsKeepInApp(
  send: ChatSendMessageRequest,
): Promise<AutomationMainReason | undefined> {
  const secrets = await savedSecretsKeepInMain(send);
  if (secrets !== 'secrets_present') return secrets;
  if (!(await hidesSecrets(send))) return secrets;
  if (
    isCoworkWorkspace(send.projectId) ||
    agentOf(send) === 'copilot' ||
    !(await startsDelegatesInApp(send))
  )
    return undefined;
  const reason = 'delegates_while_secrets_saved';
  logMainProcessInfo(
    '[automations] A schedule stays in the app, because core-daemon starts no delegates while a secret is saved',
    { reason },
  );
  return reason;
}

export async function routedStaysInMain(
  send: ChatSendMessageRequest & ChatSendRouteFacts,
  executionContext: string,
): Promise<AutomationMainReason | undefined> {
  if (send[PICKED_ROUTE] !== 'daemon')
    return routeNoteOf(send)?.picked?.keptBy ?? 'tools_on';
  if (chatHasNativeBackgroundWork(send.projectId, send.worktreeId, send.chatId))
    return 'background_work_in_app';
  const secrets = await savedSecretsKeepInApp(send);
  if (secrets) return secrets;
  if (
    await variablesNeedApp(send.projectId, agentOf(send), {
      ownKeyIsLent:
        send.providerType !== 'ollama' && !isOllamaModel(send.model),
    })
  )
    return 'settings_environment';
  if (!(await daemonServesAutomationRuns())) return 'older_core_daemon';
  if (
    send.deferredToolsAllowed !== false &&
    !(await daemonServesLimitedTurns())
  )
    return 'older_core_daemon';
  if (await paidByMain(send, executionContext)) return 'billing_only_in_main';
  if (choosesPayer(send) && !(await daemonReadsBillingChoice()))
    return 'billing_choice';
  return undefined;
}

function withChatsOwnChoices<T extends ChatSendMessageRequest>(send: T): T {
  const own = { ...send };
  delete own.pluginSelections;
  delete own.aiCreditsRouting;
  delete own.subscriptionBillingOverride;
  return own;
}

async function assertMayRun(
  request: ChatSendMessageRequest,
  executionContext: string,
): Promise<void> {
  const { projectId, worktreeId, model } = request;
  assertChatScopeAcceptsTurns(projectId, worktreeId);
  if (!model) return;
  const owner = await runOwner(request, executionContext);
  const runs = await modelPaidFor(model, projectId);
  if (await isModelBlockedByStoredPolicy(runs, owner))
    throw new Error('This model is blocked by your organization policy.');
  const refusal = await resolveSendBillingRefusal({
    concreteModel: runs,
    credentialScope: { workspaceId: projectId, workOwner: owner },
  });
  if (refusal) throw refusal;
}

async function mayStartOnceSaved(
  request: ChatSendMessageRequest & ChatSendRouteFacts,
  settings: ScheduleChatSettings,
  executionContext: string,
): Promise<boolean> {
  const { projectId, worktreeId, chatId } = request;
  if (settings.switchesAgent) {
    const { tabsFile } = await readSessionChatScope(projectId, worktreeId);
    const tab = tabsFile.tabs.find(({ id }) => id === chatId);
    if (!tab || (tab.transcript?.messageCount ?? tab.messages.length) > 0)
      return false;
  }
  const { pluginSelections: _saved, ...unsaved } = request;
  void _saved;
  const routed = await withStoredSendSettings<
    ChatSendMessageRequest & ChatSendRouteFacts
  >(settings.pluginSelections ? unsaved : request, { sender: 'schedule' });
  const kept = await routedStaysInMain(routed, executionContext);
  takeRouteNote(routed);
  if (kept !== undefined) return false;
  await assertMayRun(routed, executionContext);
  return true;
}

export async function savedScheduleSettings(
  request: AutomationChatRequest & { readonly chatId: string },
  settings: ScheduleChatSettings,
  { executionContext, beforeCommit }: AutomationSendOptions,
): Promise<boolean> {
  const once = daemonRequest(request, request.chatId);
  if (!(await mayStartOnceSaved(once, settings, executionContext)))
    return false;
  await saveScheduleChatSettings(once, settings, beforeCommit);
  return true;
}

export type AutomationSendOptions = ChatServiceOptions & {
  readonly executionContext: string;
  readonly watch?: AutomationRunSendWatch;
};

export function sendAutomationInCoreDaemon(
  ...send: Parameters<typeof sendAutomation>
): ReturnType<typeof sendAutomation> {
  return asOneSend(() => sendAutomation(...send));
}

async function sendAutomation(
  sent: AutomationChatRequest,
  options: AutomationSendOptions,
  facts: AutomationChatFacts,
): Promise<{ chatId: string } | undefined> {
  if (
    isChatStateConstructionAdmitted() ||
    !sent.chatId ||
    automationStaysInMain(sent, facts) !== undefined
  )
    return undefined;
  const { projectId, worktreeId, chatId, interfaceMode } = sent;
  if (
    await leftClaudeTerminalOpen({
      projectId,
      worktreeId,
      chatId,
      interfaceMode,
    })
  )
    return undefined;
  const request = isCoworkWorkspace(projectId)
    ? withItsBots(sent, facts)
    : sent;
  if (facts.settingsToSave) {
    const { settingsToSave, ...known } = facts;
    if (
      !(await savedScheduleSettings(
        { ...request, chatId },
        settingsToSave,
        options,
      ))
    )
      return undefined;
    return sendAutomation(request, options, {
      ...known,
      changesChatSettings: false,
    });
  }
  const routed = await withStoredSendSettings(daemonRequest(request, chatId), {
    sender: 'schedule',
  });
  if (
    (await routedStaysInMain(routed, options.executionContext)) !== undefined
  ) {
    takeRouteNote(routed);
    return undefined;
  }
  const target = { projectId, worktreeId, chatId };
  const place = assertWorktreeChatSendNotSplitLocked(projectId, worktreeId);
  await assertMayRun(routed, options.executionContext);
  const { tabsFile } = await readSessionChatScope(projectId, worktreeId);
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  const savedApprovalMode = await resolvePersistedApprovalMode(
    place.projectId,
    place.worktreeId,
    clampToLiveApprovalMode(projectId, worktreeId, chatId, tab?.approvalMode),
  );
  cancelTransientRetryForChat(target, 'manual-send');
  await sendAutomationRunThroughDaemon({
    request: withChatsOwnChoices(routed),
    run: {
      scheduleId: request.nativeAutomationScheduleId,
      ...(request.automationName?.trim() && {
        automationName: request.automationName.trim(),
      }),
      executionContext: options.executionContext,
    },
    savedApprovalMode,
    beforeCommit: options.beforeCommit,
    watch: options.watch,
  });
  return { chatId };
}
