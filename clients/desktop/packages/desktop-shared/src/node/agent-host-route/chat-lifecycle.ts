import {
  CORE_CHAT_DAEMON_SEED_FIELDS,
  CoreChatArchiveParamsSchema,
  CoreChatDeleteParamsSchema,
  CoreChatForkParamsSchema,
  CoreChatCreateParamsSchema,
  CoreChatUpdateParamsSchema,
  daemonChatCreateCredits,
  daemonChatReplacement,
  isCoreChatDaemonSeedTranscript,
  type CanopyInstructionParams,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PROJECT_ID_PREFIX,
  classifyChatScopeProject,
  CODE_REVIEW_CHAT_PROJECT_ID,
  isBotProjectId,
  isLegacyWorkflowArchiveScopeId,
  isReadableLegacyWorkflowArchiveScopeId,
  isReservedProjectId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  type ChatScopeKind,
} from '@canopy/protocol/chat-targets';

export type ChatLifecycleInstruction =
  | 'core.chat.create'
  | 'core.chat.update'
  | 'core.chat.fork'
  | 'core.chat.archive'
  | 'core.chat.delete';

export type DaemonRoutedLifecycle = {
  [K in ChatLifecycleInstruction]: {
    readonly operation: K;
    readonly params: CanopyInstructionParams<K>;
  };
}[ChatLifecycleInstruction];

export type ChatLifecycleWorkspaceType = (projectId: string) => string | null;

export const DAEMON_CHAT_LIFECYCLE_ROUTED_UPDATE_ACTIONS = [
  'chat.activate_tab',
  'chat.dismiss_attention',
  'chat.mark_all_archives_read',
  'chat.mark_archive_read',
  'chat.mark_read',
  'chat.mark_unread',
  'chat.patch_tab_settings',
  'chat.reject_plan_implementation_delivery',
  'chat.reorder_tabs',
  'chat.set_approval_mode',
  'chat.set_model',
] as const;

export const DAEMON_CHAT_LIFECYCLE_ROUTED_PATCH_FIELDS = [
  'agentArtifactCarryByTurn',
  'aiCreditsRouting',
  'attentionDismissedAt',
  'autoArchive',
  'billingExplicitlyChosen',
  'codexFastModeEnabled',
  'customTitle',
  'deferredToolsAllowed',
  'description',
  'disabledGlobalPluginSelections',
  'fileDiffContext',
  'fileViewMode',
  'globalInstructionsSnapshot',
  'hasOutstandingProposal',
  'interfaceMode',
  'latestRevisionNumber',
  'model',
  'modelConfig',
  'modelExplicitlyChosen',
  'modelSelectionMode',
  'pendingPlanExit',
  'pendingPlanExitRequestId',
  'pendingRevertAttachmentPath',
  'pendingSystemInstructions',
  'pinned',
  'planMode',
  'pluginSelections',
  'proposalMode',
  'providerType',
  'scheduledSendDraft',
  'sdkSessionId',
  'selectedRepoId',
  'sharedRun',
  'subscriptionBillingOverride',
  'thinkingLevel',
  'title',
  'trackedPlanId',
  'trackedPlanReviewStatus',
  'trackedPlanSource',
  'unread',
] as const;

const THIS_COMPUTER_PATCH_FIELDS: ReadonlySet<string> = new Set([
  'agentArtifactCarryByTurn',
  'aiCreditsRouting',
  'autoArchive',
  'billingExplicitlyChosen',
  'globalInstructionsSnapshot',
  'hasOutstandingProposal',
  'latestRevisionNumber',
  'model',
  'modelExplicitlyChosen',
  'pendingPlanExit',
  'pendingPlanExitRequestId',
  'pendingRevertAttachmentPath',
  'pendingSystemInstructions',
  'providerType',
  'scheduledSendDraft',
  'sdkSessionId',
  'sharedRun',
  'subscriptionBillingOverride',
  'trackedPlanId',
  'trackedPlanReviewStatus',
  'trackedPlanSource',
]);

export function chatLifecycleNeedsThisComputer(
  routed: DaemonRoutedLifecycle,
): boolean {
  if (routed.operation !== 'core.chat.update') return false;
  const { action } = routed.params;
  return (
    action.type === 'chat.patch_tab_settings' &&
    (Object.keys(action.patch).some((key) =>
      THIS_COMPUTER_PATCH_FIELDS.has(key),
    ) ||
      action.fileRef !== undefined ||
      action.expectedPendingPlanExitRequestId !== undefined ||
      action.expectedTrackedPlanRevision !== undefined ||
      action.expectedPluginSelections !== undefined)
  );
}

const MAIN_ONLY_CREATE_FIELDS = [
  'sidebarItemGroupId',
  'modelSelectionMode',
  'cloudWorktreeId',
] as const;

export const CHAT_LIFECYCLE_ROUTED_WORKSPACE_TYPES: ReadonlySet<string> =
  new Set(['single-repo', 'multi-repo']);

const ROUTED_UPDATES: ReadonlySet<string> = new Set(
  DAEMON_CHAT_LIFECYCLE_ROUTED_UPDATE_ACTIONS,
);
const ROUTED_PATCH_FIELDS: ReadonlySet<string> = new Set(
  DAEMON_CHAT_LIFECYCLE_ROUTED_PATCH_FIELDS,
);

const LIFECYCLE_SERVED_KINDS: ReadonlySet<ChatScopeKind> = new Set([
  'bot',
  'code_review',
  'plan_explore',
  'workspace',
]);

export function chatLifecycleScopeReserved(
  projectId: string,
  worktreeId: string,
): boolean {
  return (
    !isDaemonServedWorkflowChatScope(projectId, worktreeId) &&
    (isWorkflowChatScope(worktreeId) ||
      !LIFECYCLE_SERVED_KINDS.has(classifyChatScopeProject(projectId)))
  );
}

export function isDaemonServedWorkflowChatScope(
  projectId: string,
  worktreeId: string,
): boolean {
  return (
    projectId === PIPELINE_EDITOR_PROJECT_ID &&
    (isWorkflowAssistantScopeId(worktreeId) ||
      isReadableLegacyWorkflowArchiveScopeId(worktreeId))
  );
}

function chatScopeDiscardsUsedChats(projectId: string): boolean {
  const kind = classifyChatScopeProject(projectId);
  return kind === 'code_review' || kind === 'plan_explore';
}

export function chatScopeOutsideRepositories(
  projectId: string,
  worktreeId: string,
): boolean {
  const project = projectId.toLowerCase();
  const worktree = worktreeId.toLowerCase();
  return (
    [
      PLAN_EXPLORE_CHAT_PROJECT_ID,
      CODE_REVIEW_CHAT_PROJECT_ID,
      PIPELINE_EDITOR_PROJECT_ID,
      SHARED_CONTAINER_VIEWER_PROJECT_ID,
      STANDALONE_CHAT_PROJECT_ID,
      APP_ADVISOR_PROJECT_ID,
    ].includes(project) ||
    isBotProjectId(projectId) ||
    isBotProjectId(project) ||
    project.startsWith(BOT_PROJECT_ID_PREFIX) ||
    isReservedProjectId(projectId) ||
    isReservedProjectId(project) ||
    [worktreeId, worktree].some(
      (id) =>
        isWorkflowAssistantScopeId(id) || isLegacyWorkflowArchiveScopeId(id),
    )
  );
}

function isLocalLifecycleCommand(
  params: DaemonRoutedLifecycle['params'],
): boolean {
  return (
    (!('revision' in params) || params.revision === undefined) &&
    params.origin !== 'portal'
  );
}

export function parsedChatLifecycle(
  operation: ChatLifecycleInstruction,
  raw: unknown,
): DaemonRoutedLifecycle | undefined {
  if (operation === 'core.chat.fork') {
    const parsed = CoreChatForkParamsSchema.safeParse(raw);
    return parsed.success && isLocalLifecycleCommand(parsed.data)
      ? { operation, params: parsed.data }
      : undefined;
  }
  if (operation === 'core.chat.archive') {
    const parsed = CoreChatArchiveParamsSchema.safeParse(raw);
    return parsed.success && isLocalLifecycleCommand(parsed.data)
      ? { operation, params: parsed.data }
      : undefined;
  }
  if (operation === 'core.chat.delete') {
    const parsed = CoreChatDeleteParamsSchema.safeParse(raw);
    return parsed.success && isLocalLifecycleCommand(parsed.data)
      ? { operation, params: parsed.data }
      : undefined;
  }
  if (operation === 'core.chat.create') {
    const parsed = CoreChatCreateParamsSchema.safeParse(raw);
    if (!parsed.success || !isLocalLifecycleCommand(parsed.data))
      return undefined;
    return { operation, params: parsed.data };
  }
  const parsed = CoreChatUpdateParamsSchema.safeParse(raw);
  if (!parsed.success || !isLocalLifecycleCommand(parsed.data))
    return undefined;
  return { operation, params: parsed.data };
}

export function isHarnessSwitchFork(
  action: CanopyInstructionParams<'core.chat.fork'>['action'],
): boolean {
  const seed: unknown = action.destinationCreate?.seedTab;
  if (
    action.cloneMode !== 'continuation' ||
    action.destinationCreate?.seedFileRef !== undefined ||
    typeof seed !== 'object' ||
    seed === null ||
    !('forkedFrom' in seed)
  )
    return false;
  const { forkedFrom } = seed;
  return (
    typeof forkedFrom === 'object' &&
    forkedFrom !== null &&
    'continuedFromProvider' in forkedFrom &&
    forkedFrom.continuedFromProvider !== undefined
  );
}

export function chatLifecycleActionServed(
  routed: DaemonRoutedLifecycle,
): boolean {
  if (routed.operation === 'core.chat.archive')
    return (
      routed.params.action.type === 'chat.restore_archive' ||
      routed.params.action.type === 'chat.archive_tab'
    );
  if (routed.operation === 'core.chat.delete') {
    const { action } = routed.params;
    if (daemonChatReplacement(action) === false) return false;
    const discards = chatScopeDiscardsUsedChats(routed.params.projectId);
    if (action.type === 'chat.close_tab')
      return (
        (discards || action.mode !== 'discard') && action.scope === undefined
      );
    return discards || action.targets.every(({ mode }) => mode !== 'discard');
  }
  if (routed.operation === 'core.chat.fork') {
    const { action } = routed.params;
    return (
      action.fastMode === undefined &&
      ((action.cloneMode === undefined &&
        action.destinationCreate === undefined) ||
        isHarnessSwitchFork(action))
    );
  }
  if (routed.operation === 'core.chat.create') {
    const { action } = routed.params;
    if (action.type === 'chat.create_file_tab') return true;
    const seed: unknown = action.seedTab;
    return (
      MAIN_ONLY_CREATE_FIELDS.every((field) => action[field] === undefined) &&
      daemonChatCreateCredits(action) !== false &&
      action.modelConfig?.thinkingLevel !== null &&
      (seed === undefined ||
        (typeof seed === 'object' &&
          seed !== null &&
          Object.entries(seed).every(
            ([key, value]) =>
              (CORE_CHAT_DAEMON_SEED_FIELDS as readonly string[]).includes(
                key,
              ) &&
              (key !== 'messages' || isCoreChatDaemonSeedTranscript(value)),
          )))
    );
  }
  const { action } = routed.params;
  if (!ROUTED_UPDATES.has(action.type)) return false;
  if (action.type === 'chat.set_model') return true;
  if (action.type !== 'chat.patch_tab_settings') return true;
  const keys = Object.keys(action.patch);
  return (
    (keys.length > 0 || action.fileRef !== undefined) &&
    keys.every((key) => ROUTED_PATCH_FIELDS.has(key))
  );
}

const NEVER_SERVED_CHAT_PROJECT_IDS: ReadonlySet<string> = new Set([
  STANDALONE_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
]);

export function chatScopeDecided(
  scope: { readonly projectId: string; readonly worktreeId: string },
  workspaceType: ChatLifecycleWorkspaceType,
  registryComplete: () => boolean,
): boolean {
  if (
    isReservedProjectId(scope.projectId) ||
    NEVER_SERVED_CHAT_PROJECT_IDS.has(scope.projectId) ||
    isWorkflowChatScope(scope.worktreeId)
  )
    return true;
  return workspaceType(scope.projectId) !== null || registryComplete();
}

export function isWorkflowChatScope(worktreeId: string): boolean {
  const worktree = worktreeId.toLowerCase();
  return (
    isWorkflowAssistantScopeId(worktreeId) ||
    isWorkflowAssistantScopeId(worktree) ||
    isLegacyWorkflowArchiveScopeId(worktreeId) ||
    isLegacyWorkflowArchiveScopeId(worktree)
  );
}
