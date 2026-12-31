import {
  getProviderForModel,
  hasAnySelections,
  isAgentModel,
  PIPELINE_EDITOR_PROJECT_ID,
  type ChatModel,
  type ChatQueueTarget,
  type ChatTabPluginSelections,
  type ChatSendMessageRequest,
  type PersistedChatTab,
  type SettingsHeldChange,
} from '@canopy/desktop-shared/types';
import { pluginSelectionsEqual } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { takesSavedPlugins } from '../canopy-runtime/chat-send-wire-fields';
import { orderedSettingsHeldChanges } from '@canopy/protocol/remote-control/shell';
import {
  withChatBillingChoice,
  withCurrentChatBilling,
} from './chat-turn-billing';
import { logMainProcessWarn } from './main-process-logging';
import {
  billedProviderFor,
  effectiveTabAiCreditsRouting,
} from '../agents/effective-ai-credits-routing';
import { resolveGatewayModelEntry } from '@canopy/execution-engine/lib/gateway-model-availability';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  agentSessionHostPort,
  agentSessionRuntime,
  buildSessionKey,
  chatHasNativeBackgroundWork,
  canPreserveSessionCapabilitySnapshot,
  canReuseSession,
  getActiveSessionInfos,
  getSession,
  getSessionAiCreditsRoutedState,
  getSessionDeferredToolsAllowed,
  getSessionExecutionHarness,
  getSessionPluginSelections,
  getSessionProviderType,
  getSessionRecreateReasons,
  getSessionSelectedModel,
  getSessionTurnSettings,
  isSessionAccountProxyRouted,
  isSessionAiCreditsRouted,
  type AgentSessionOptions,
  type SessionRecreateReason,
  type SessionTurnSettings,
} from '@canopy/core-runtime/node/agent/session';

export type TurnSessionReuseDecision =
  | { kind: 'absent' }
  | { kind: 'reuse' }
  | {
      kind: 'recycle';
      changedOptions: readonly string[];
      recreateReasons: readonly SessionRecreateReason[];
    };

export async function decideTurnSessionReuse(
  request: ChatSendMessageRequest,
  options: { deferRecreateMarkers?: boolean } = {},
): Promise<TurnSessionReuseDecision> {
  const { prepareWorktreeTurnSession } = await import('./worktree-chat-turn');
  const prepared = await prepareWorktreeTurnSession(
    {
      ...request,
      planMode: request.planMode ?? false,
      initiationSource: request.initiationSource ?? 'user',
      getWindow: () => null,
      onBeforeChatEvent: () => Promise.resolve(),
    },
    undefined,
    { checkModelAvailability: false },
  );
  if (!getSession(request.projectId, request.worktreeId, request.chatId)) {
    return { kind: 'absent' };
  }
  const recreateReasons = getSessionRecreateReasons(
    request.projectId,
    request.worktreeId,
    request.chatId,
  );
  const recreate = replacesSession(
    request,
    recreateReasons,
    options.deferRecreateMarkers === true,
  );
  if (prepared.existingCodeGraphToolsAdvertised !== undefined) {
    const initialOptions = await withCurrentChatBilling(
      prepared.buildSessionOptions(),
    );
    const canReuse = !recreate && (await canReuseSession(initialOptions));
    if (
      !canReuse &&
      !(await canPreserveSessionCapabilitySnapshot(initialOptions))
    ) {
      prepared.sessionConfiguration =
        await prepared.resolveSessionConfiguration(
          prepared.currentCodeGraphToolsAvailable,
        );
    }
  }
  const { resolveChatTurnApprovalAuthority } =
    await import('./chat-turn-approval-authority');
  const approval = await resolveChatTurnApprovalAuthority(request, {
    checkAdmission: false,
  });
  const sessionOptions = await withCurrentChatBilling({
    ...prepared.buildSessionOptions(),
    approvalMode: approval.approvalMode,
    sessionApprovalRules: approval.sessionApprovalRules,
  });
  if (!recreate && (await canReuseSession(sessionOptions))) {
    return { kind: 'reuse' };
  }
  return {
    kind: 'recycle',
    changedOptions:
      await agentSessionRuntime().getSessionChangedOptions(sessionOptions),
    recreateReasons,
  };
}

function replacesSession(
  {
    projectId,
    worktreeId,
    chatId,
  }: Pick<ChatQueueTarget, 'projectId' | 'worktreeId' | 'chatId'>,
  reasons: readonly SessionRecreateReason[],
  usesLiveSessionSettings: boolean,
): boolean {
  return (
    reasons.length > 0 &&
    !(
      reasons.every((reason) =>
        isRecreateDeferrable(reason, usesLiveSessionSettings),
      ) && chatHasNativeBackgroundWork(projectId, worktreeId, chatId)
    )
  );
}

function isRecreateDeferrable(
  reason: SessionRecreateReason,
  usesLiveSessionSettings: boolean,
): boolean {
  return (
    reason !== 'stop' && (usesLiveSessionSettings || reason === 'approval')
  );
}

export function holdsForBackgroundWork(
  target: ChatQueueTarget,
  decision: TurnSessionReuseDecision,
): boolean {
  return (
    decision.kind === 'recycle' &&
    !decision.recreateReasons.includes('stop') &&
    chatHasNativeBackgroundWork(
      target.projectId,
      target.worktreeId,
      target.chatId,
    )
  );
}

export async function sendStopsBackgroundWork(
  request: ChatSendMessageRequest,
): Promise<boolean> {
  const { projectId, worktreeId, chatId } = request;
  if (!chatHasNativeBackgroundWork(projectId, worktreeId, chatId)) return false;
  try {
    return holdsForBackgroundWork(
      request,
      await decideTurnSessionReuse(request),
    );
  } catch (error) {
    logMainProcessWarn(
      '[chat] Session reuse decision failed before a send:',
      error,
    );
    return true;
  }
}

export async function specialNativeSendHoldsForBackgroundWork(
  request: ChatSendMessageRequest,
): Promise<boolean> {
  const { projectId, worktreeId, chatId } = request;
  if (
    !getSession(projectId, worktreeId, chatId) ||
    !chatHasNativeBackgroundWork(projectId, worktreeId, chatId)
  )
    return false;
  const reasons = getSessionRecreateReasons(projectId, worktreeId, chatId);
  if (reasons.includes('stop')) return false;
  if (reasons.length > 0) return true;
  const changes = <T>(requested: T | undefined, live: T | undefined): boolean =>
    requested !== undefined && live !== undefined && requested !== live;
  if (
    changes(
      request.model,
      getSessionSelectedModel(projectId, worktreeId, chatId),
    ) ||
    changes(
      request.providerType,
      getSessionProviderType(projectId, worktreeId, chatId),
    ) ||
    changes(
      request.executionHarness,
      getSessionExecutionHarness(projectId, worktreeId, chatId),
    ) ||
    (request.deferredToolsAllowed !== undefined &&
      (request.deferredToolsAllowed !== false) !==
        (getSessionDeferredToolsAllowed(projectId, worktreeId, chatId) !==
          false))
  )
    return true;
  if (await savedBillingHoldsForBackgroundWork(request)) return true;
  if (request.pluginSelections === undefined) return false;
  let effective: ChatTabPluginSelections | undefined;
  try {
    effective = await specialNativeSessionPluginSelections(request);
  } catch (error) {
    logMainProcessWarn(
      '[chat] Could not predict a special native session recycle:',
      error,
    );
    return false;
  }
  return !pluginSelectionsEqual(
    normalizePluginSelections(effective ?? NO_PLUGINS),
    normalizePluginSelections(
      getSessionPluginSelections(projectId, worktreeId, chatId) ?? NO_PLUGINS,
    ),
  );
}

export async function savedBillingHoldsForBackgroundWork(
  request: ChatQueueTarget,
): Promise<boolean> {
  const { projectId, worktreeId, chatId } = request;
  if (
    (!isBotProjectId(projectId) && projectId !== PIPELINE_EDITOR_PROJECT_ID) ||
    !chatHasNativeBackgroundWork(projectId, worktreeId, chatId)
  )
    return false;
  const live = getActiveSessionInfos(projectId, worktreeId).find(
    (session) => session.chatId === chatId,
  );
  if (!live) return false;
  try {
    await billingForSessionAcquisition({
      cwd: '',
      projectId,
      worktreeId,
      chatId,
      model: live.model,
      providerType: live.providerType,
      executionHarness: live.executionHarness,
    });
    return false;
  } catch (error) {
    if (isTurnHeldForBackgroundWorkError(error)) return true;
    logMainProcessWarn('[chat] Could not predict a billing session recycle.');
    return false;
  }
}

export function turnRunsOnCredits(
  { projectId, worktreeId, chatId }: ChatQueueTarget,
  turnMessageId: string,
): boolean {
  if (isSessionAccountProxyRouted(projectId, worktreeId, chatId)) return false;
  return (
    getSession(projectId, worktreeId, chatId)?.getTypedSteerAppliedSettings?.(
      turnMessageId,
    )?.aiCreditsRouted ??
    getSessionAiCreditsRoutedState(projectId, worktreeId, chatId) === true
  );
}

export async function turnPaysAsChosen(
  { projectId, worktreeId, chatId }: ChatQueueTarget,
  turnMessageId: string,
  readChosen: () => Promise<
    | Pick<PersistedChatTab, 'aiCreditsRouting' | 'subscriptionBillingOverride'>
    | undefined
  >,
): Promise<boolean> {
  const live = getActiveSessionInfos(projectId, worktreeId).find(
    (session) => session.chatId === chatId,
  );
  if (!live) return true;
  const chosen = await readChosen();
  if (!chosen) return false;
  const next = withChatBillingChoice(
    {
      cwd: '',
      projectId,
      worktreeId,
      chatId,
      model: live.model,
      providerType: live.providerType,
      executionHarness: live.executionHarness,
    },
    chosen,
  );
  if (isSessionAccountProxyRouted(projectId, worktreeId, chatId))
    return next.aiCreditsRouting?.active !== true;
  const changes = await agentSessionRuntime().getSessionChangedOptions(next);
  if (!changes.includes('routing')) return true;
  return (
    next.subscriptionBillingOverride === true &&
    getSessionAiCreditsRoutedState(projectId, worktreeId, chatId) === false &&
    getSession(projectId, worktreeId, chatId)?.getTypedSteerAppliedSettings?.(
      turnMessageId,
    )?.aiCreditsRouted === false
  );
}

async function specialNativeSessionPluginSelections(
  request: ChatSendMessageRequest,
): Promise<ChatTabPluginSelections | undefined> {
  const [
    { withRequiredPipelineEditorSkill },
    { resolveAgentModelRuntime },
    { normalizeAccountMcpSelections },
    { isCoworkWorkspace },
  ] = await Promise.all([
    import('@canopy/desktop-shared/lib/pipeline-editor-tools'),
    import('../agents/agent-model-runtime'),
    import('../mcp/account-catalog'),
    import('./workspace-registry'),
  ]);
  const requested =
    request.projectId === PIPELINE_EDITOR_PROJECT_ID
      ? withRequiredPipelineEditorSkill(request.pluginSelections)
      : request.pluginSelections;
  const merged =
    request.model && isAgentModel(request.model)
      ? (
          await resolveAgentModelRuntime({
            projectId: request.projectId,
            model: request.model,
            pluginSelections: requested,
          })
        ).pluginSelections
      : requested;
  return isCoworkWorkspace(request.projectId)
    ? normalizeAccountMcpSelections(merged)
    : merged;
}

export async function steerChangesLivePlugins(
  request: ChatSendMessageRequest,
): Promise<boolean> {
  const { projectId, worktreeId, chatId, pluginSelections: asked } = request;
  if (
    request.sendWhileRunning !== 'steer' ||
    asked === undefined ||
    !takesSavedPlugins(projectId)
  )
    return false;
  if (!getSession(projectId, worktreeId, chatId))
    return hasAnySelections(asked);
  const same = (
    a: ChatTabPluginSelections | undefined,
    b: ChatTabPluginSelections | undefined,
  ): boolean =>
    pluginSelectionsEqual(
      normalizePluginSelections(a ?? NO_PLUGINS),
      normalizePluginSelections(b ?? NO_PLUGINS),
    );
  const settings = getSessionTurnSettings(projectId, worktreeId, chatId);
  if (settings) return !same(asked, settings.pluginSelections);
  const live = getSessionPluginSelections(projectId, worktreeId, chatId);
  try {
    const { normalizeAccountMcpSelectionsKeepingPins } =
      await import('../mcp/account-catalog');
    return (
      !same(await normalizeAccountMcpSelectionsKeepingPins(asked), live) &&
      !same(await specialNativeSessionPluginSelections(request), live)
    );
  } catch (error) {
    logMainProcessWarn(
      '[chat] Could not compare the plugins of a steered message, so it waits:',
      error,
    );
    return true;
  }
}

const SETTINGS_HELD_CHANGE_BY_CAUSE: Readonly<
  Partial<Record<string, SettingsHeldChange>>
> = {
  model: 'model',
  selectedModel: 'model',
  providerType: 'agent',
  executionHarness: 'agent',
  assistantMode: 'agent',
  plan: 'plan_mode',
  pluginSelections: 'plugins',
  plugins: 'plugins',
  toolProfile: 'tools',
  deferredToolsAllowed: 'tools',
  codeGraphToolsAdvertised: 'tools',
  systemPromptAppend: 'instructions',
  sessionApprovalRules: 'approval_rules',
  managedDelegationMode: 'delegation',
  managed_delegation: 'delegation',
  codex_preferences: 'codex_preferences',
  claude_mods: 'plugins',
  authGeneration: 'account',
  routing: 'account',
  account: 'account',
  workOwner: 'organization',
  executionContext: 'organization',
  organization: 'organization',
};

export function settingsHeldChanges(
  decision: TurnSessionReuseDecision,
): SettingsHeldChange[] {
  if (decision.kind !== 'recycle') return [];
  return orderedSettingsHeldChanges(
    [...decision.changedOptions, ...decision.recreateReasons].flatMap(
      (cause) => SETTINGS_HELD_CHANGE_BY_CAUSE[cause] ?? [],
    ),
  );
}

export class TurnHeldForBackgroundWorkError extends Error {
  readonly code = 'turn_held_for_background_work';

  constructor() {
    super(
      'Sending this message would stop background work that is still running.',
    );
    this.name = 'TurnHeldForBackgroundWorkError';
  }
}

async function billingForSessionAcquisition(
  options: AgentSessionOptions,
  { holdAnyChange = false }: { holdAnyChange?: boolean } = {},
): Promise<AgentSessionOptions> {
  const current = await withCurrentChatBilling(options);
  await holdChangeForBackgroundWork(current, holdAnyChange);
  return current;
}

async function holdChangeForBackgroundWork(
  options: AgentSessionOptions,
  holdAnyChange: boolean,
): Promise<void> {
  const { projectId, worktreeId, chatId } = options;
  if (!chatHasNativeBackgroundWork(projectId, worktreeId, chatId)) return;
  const changes = await agentSessionRuntime().getSessionChangedOptions(options);
  if (
    (holdAnyChange ? changes.length > 0 : changes.includes('routing')) &&
    holdsForBackgroundWork(options, {
      kind: 'recycle',
      changedOptions: changes,
      recreateReasons: getSessionRecreateReasons(projectId, worktreeId, chatId),
    })
  )
    throw new TurnHeldForBackgroundWorkError();
}

export function isTurnHeldForBackgroundWorkError(
  error: unknown,
): error is TurnHeldForBackgroundWorkError {
  return error instanceof TurnHeldForBackgroundWorkError;
}

const NO_PLUGINS = { collectionIds: [], skillRefs: [], pluginRefs: [] };

export function liveSessionSettingsOverlay(
  target: ChatQueueTarget &
    Pick<ChatSendMessageRequest, 'thinkingLevel' | 'modelConfig'>,
):
  | Omit<SessionTurnSettings, 'approvalMode' | 'sessionApprovalRules'>
  | undefined {
  const settings = getSessionTurnSettings(
    target.projectId,
    target.worktreeId,
    target.chatId,
  );
  if (!settings) return undefined;
  const overlay = { ...settings };
  delete overlay.approvalMode;
  delete overlay.sessionApprovalRules;
  const requested = target.modelConfig?.thinkingLevel ?? target.thinkingLevel;
  if (
    (requested === 'persistent') !==
    (settings.thinkingLevel === 'persistent')
  ) {
    overlay.thinkingLevel = requested;
    overlay.modelConfig = { ...overlay.modelConfig, thinkingLevel: requested };
  }
  return overlay;
}

function creditsCanStandInForLogin(model: string | undefined): boolean {
  const route = resolveGatewayModelEntry(model);
  return (
    route !== undefined && !route.gatewayOnly && route.origin !== 'org-gateway'
  );
}

export async function creditsPayNextTurn(
  {
    projectId,
    worktreeId,
    chatId,
  }: Pick<ChatQueueTarget, 'projectId' | 'worktreeId' | 'chatId'>,
  { model, auto }: { readonly model: ChatModel; readonly auto: boolean },
  billing: Parameters<typeof withChatBillingChoice>[1],
): Promise<'chosen' | 'running' | undefined> {
  const provider = billedProviderFor(getProviderForModel(model));
  if (!provider || billing.subscriptionBillingOverride) return undefined;
  const chosen = effectiveTabAiCreditsRouting(
    billing.aiCreditsRouting,
    provider,
  );
  if (!creditsCanStandInForLogin(chosen?.modelId ?? model)) return undefined;
  if (chosen?.active)
    return agentSessionHostPort().accountProxyChatUsesNativeSignIn(
      provider,
      buildSessionKey(projectId, worktreeId, chatId),
    )
      ? undefined
      : 'chosen';
  const live = getActiveSessionInfos(projectId, worktreeId).find(
    (session) => session.chatId === chatId,
  );
  if (
    !live ||
    (!auto && live.providerType !== provider) ||
    !creditsCanStandInForLogin(live.model) ||
    !isSessionAiCreditsRouted(projectId, worktreeId, chatId)
  )
    return undefined;
  const selected = getSessionSelectedModel(projectId, worktreeId, chatId);
  if (
    (!auto && selected !== undefined && selected !== model) ||
    replacesSession(
      { projectId, worktreeId, chatId },
      getSessionRecreateReasons(projectId, worktreeId, chatId),
      false,
    )
  )
    return undefined;
  const changes = await agentSessionRuntime().getSessionChangedOptions(
    withChatBillingChoice(
      {
        cwd: '',
        projectId,
        worktreeId,
        chatId,
        model: live.model,
        providerType: live.providerType,
        executionHarness: live.executionHarness,
      },
      billing,
    ),
  );
  return changes.includes('routing') || changes.includes('authGeneration')
    ? undefined
    : 'running';
}
