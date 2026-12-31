import {
  isAgentModel,
  PIPELINE_EDITOR_PROJECT_ID,
  type ChatQueueTarget,
  type ChatTabPluginSelections,
  type ChatSendMessageRequest,
  type SettingsHeldChange,
} from '@canopy/desktop-shared/types';
import {
  pluginSelectionsEqual,
  subtractPluginSelections,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { orderedSettingsHeldChanges } from '@canopy/protocol/remote-control/shell';
import { logMainProcessWarn } from './main-process-logging';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  agentSessionRuntime,
  buildSessionKey,
  chatHasNativeBackgroundWork,
  canPreserveSessionCapabilitySnapshot,
  canReuseSession,
  getSession,
  getSessionDeferredToolsAllowed,
  getSessionExecutionHarness,
  getSessionPluginSelections,
  getSessionProviderType,
  getSessionRecreateReasons,
  getSessionSelectedModel,
  getSessionTurnSettings,
  updateSessionModel,
  type SessionRecreateReason,
  type SessionTurnSettings,
} from '@canopy/core-runtime/node/agent/session';

/** What starting a turn for a request would do to the chat's live session. */
export type TurnSessionReuseDecision =
  | { kind: 'absent' }
  | { kind: 'reuse' }
  | {
      kind: 'recycle';
      /** Names of the session options that differ; never their values. */
      changedOptions: readonly string[];
      recreateReasons: readonly SessionRecreateReason[];
    };

/**
 * Decides, before any prompt commit, whether dispatching `request` would reuse
 * or recycle the chat's live session, using the same session preparation and
 * matcher as `dispatchWorktreeChatTurn`. With `deferRecreateMarkers` (a send
 * that runs with the live session's settings), every recreate marker except
 * `stop` waits while native background work lives, as dispatch does.
 */
export async function decideTurnSessionReuse(
  request: ChatSendMessageRequest,
  options: { deferRecreateMarkers?: boolean } = {},
): Promise<TurnSessionReuseDecision> {
  // Keep the dispatch module lazy: queue and settings callers need the cheap
  // helpers below without loading the provider dispatch funnel.
  const { prepareWorktreeTurnSession } = await import('./worktree-chat-turn');
  // Model-less requests retain dispatch's lane-default preference persistence
  // and passive auth observation (which preserves native background work).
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
  const recreate =
    recreateReasons.length > 0 &&
    !(
      recreateReasons.every((reason) =>
        isRecreateDeferrable(reason, options.deferRecreateMarkers === true),
      ) &&
      chatHasNativeBackgroundWork(
        request.projectId,
        request.worktreeId,
        request.chatId,
      )
    );
  if (prepared.existingCodeGraphToolsAdvertised !== undefined) {
    const initialOptions = prepared.buildSessionOptions();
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
  // Dispatch creates the session with the chat's turn approval authority, and
  // a session whose rules differ is replaced; predict with the same rules.
  const { resolveChatTurnApprovalAuthority } =
    await import('./chat-turn-approval-authority');
  const approval = await resolveChatTurnApprovalAuthority(request, {
    checkAdmission: false,
  });
  const sessionOptions = {
    ...prepared.buildSessionOptions(),
    approvalMode: approval.approvalMode,
    sessionApprovalRules: approval.sessionApprovalRules,
  };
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

/**
 * Whether a recreate marker may wait while native background work lives. An
 * aborted query (`stop`) never waits; approval already applies live; a send on
 * the live session's settings defers the rest to a later turn.
 */
export function isRecreateDeferrable(
  reason: SessionRecreateReason,
  usesLiveSessionSettings: boolean,
): boolean {
  return (
    reason !== 'stop' && (usesLiveSessionSettings || reason === 'approval')
  );
}

/**
 * A recycle that would stop live native background work. An aborted session
 * (`stop`) must be recreated and has no live work to protect.
 */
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

/**
 * Whether a send to a Cowork, Bot or Pipeline Editor chat would recycle its
 * live session while native background work runs. Those dispatchers commit
 * the prompt before they acquire a session, so this predicts the recycle up
 * front: a recreate marker, or another model, provider, harness, plugin
 * selection or deferred-tools setting (CAN-8966). Plugins compare as the
 * dispatcher would start the session, through its own transforms; if those
 * fail, the send is not held, as before.
 */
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
  // An aborted session must be recreated and has no live work to protect;
  // these dispatchers replace the session for any other marker.
  if (reasons.includes('stop')) return false;
  if (reasons.length > 0) return true;
  // An unknown live value predicts nothing, so it holds nothing.
  const changes = <T>(requested: T | undefined, live: T | undefined): boolean =>
    requested !== undefined && live !== undefined && requested !== live;
  if (
    // A model set while native work runs isn't applied to the live session,
    // so its next acquisition replaces the session.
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

/** The plugin selection a special native dispatcher starts a session with. */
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

// Session option names and recreate reasons, by what a person would call
// them. Unlisted entries (`stop`, live-applied `approval`, `unspecified`) name
// nothing a held send waits to apply.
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
  // Mods belong to plugins, so a held send names the plugin change.
  claude_mods: 'plugins',
  authGeneration: 'account',
  routing: 'account',
  account: 'account',
  workOwner: 'organization',
  executionContext: 'organization',
  organization: 'organization',
};

/** What a recycle would change, in display order; empty when not a recycle. */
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

/** A pre-commit refusal: the row stays queued until the work ends. */
export class TurnHeldForBackgroundWorkError extends Error {
  readonly code = 'turn_held_for_background_work';

  constructor() {
    super(
      'Sending this message would stop background work that is still running.',
    );
    this.name = 'TurnHeldForBackgroundWorkError';
  }
}

export function isTurnHeldForBackgroundWorkError(
  error: unknown,
): error is TurnHeldForBackgroundWorkError {
  return error instanceof TurnHeldForBackgroundWorkError;
}

/**
 * Returns `request` with its user-editable settings (model, provider, harness,
 * plugins, plan mode, model config) replaced by the ones the chat's live
 * session runs with, so the send cannot restart it. Account, work-owner and
 * routing identity are never rewritten. Without a live session the request is
 * returned unchanged.
 */
export function applyLiveSessionSettings<T extends ChatSendMessageRequest>(
  request: T,
): T {
  const settings = liveSessionSettingsOverlay(request);
  return settings ? { ...request, ...settings } : request;
}

/**
 * Whether a refused ordinary send may run on the live session's captured
 * settings: only when its Plan and proposal restrictions match the live
 * session and the live plugins are within its own, so the fallback never
 * runs a restricted request more broadly.
 */
export function liveSettingsKeepRestrictions(
  request: ChatSendMessageRequest,
): boolean {
  const live = getSessionTurnSettings(
    request.projectId,
    request.worktreeId,
    request.chatId,
  );
  return (
    live !== undefined &&
    (request.planMode === true) === (live.planMode === true) &&
    (request.codexProposalMode === 'required') ===
      (live.codexProposalMode === 'required') &&
    livePluginsWithin(request)
  );
}

const NO_PLUGINS = { collectionIds: [], skillRefs: [], pluginRefs: [] };

/**
 * Whether the live session grants nothing the request lacks: no plugin,
 * connector or deferred tools the chat has since removed (CAN-8630).
 */
export function livePluginsWithin(request: ChatSendMessageRequest): boolean {
  const live = getSessionTurnSettings(
    request.projectId,
    request.worktreeId,
    request.chatId,
  );
  return (
    live !== undefined &&
    pluginSelectionsEqual(
      subtractPluginSelections(
        live.pluginSelections ?? NO_PLUGINS,
        request.pluginSelections ?? NO_PLUGINS,
      ),
      NO_PLUGINS,
    ) &&
    (live.deferredToolsAllowed === false ||
      request.deferredToolsAllowed !== false)
  );
}

/**
 * As `livePluginsWithin`, and the request sets no MCP auth handler the live
 * session lacks: a handler either side sets alone changes how a connector
 * signs in (CAN-8768).
 */
export function liveSettingsWithin(request: ChatSendMessageRequest): boolean {
  const live = getSessionTurnSettings(
    request.projectId,
    request.worktreeId,
    request.chatId,
  );
  return (
    live !== undefined &&
    livePluginsWithin(request) &&
    subtractPluginSelections(
      request.pluginSelections ?? NO_PLUGINS,
      live.pluginSelections ?? NO_PLUGINS,
    ).mcpHttpAuthPreferences === undefined
  );
}

/**
 * The live session's user-editable settings, without approval: approval
 * always follows the live approval registry and is never held.
 */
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

/**
 * Moves the chat's live session to the request's model in place, as the
 * model picker does for an idle session, so a send that runs on the live
 * session's settings still runs on the model the person chose. Only a model
 * change within the live provider and harness qualifies; Agent models need a
 * new session and keep the live model. Returns whether the model changed.
 */
export async function applyRequestModelToLiveSession(
  request: ChatSendMessageRequest,
): Promise<boolean> {
  const { projectId, worktreeId, chatId, model } = request;
  const live = getSessionTurnSettings(projectId, worktreeId, chatId);
  const session = getSession(projectId, worktreeId, chatId);
  if (
    !live?.model ||
    !session ||
    !model ||
    model === live.model ||
    isAgentModel(model) ||
    isAgentModel(live.model) ||
    (request.providerType ?? live.providerType) !== live.providerType ||
    (request.executionHarness ?? live.executionHarness) !==
      live.executionHarness
  )
    return false;
  await session.setModel(model);
  updateSessionModel(buildSessionKey(projectId, worktreeId, chatId), model);
  return true;
}
