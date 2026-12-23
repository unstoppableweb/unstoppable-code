import {
  CORE_CHAT_DAEMON_SEED_FIELDS,
  CoreChatArchiveParamsSchema,
  CoreChatDeleteParamsSchema,
  CoreChatForkParamsSchema,
  CoreChatCreateParamsSchema,
  CoreChatUpdateParamsSchema,
  daemonChatReplacement,
  isCoreChatDaemonSeedTranscript,
  type CanopyInstructionParams,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PROJECT_ID_PREFIX,
  CODE_REVIEW_CHAT_PROJECT_ID,
  isBotProjectId,
  isLegacyWorkflowArchiveScopeId,
  isReservedProjectId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';

/*
 * CAN-9199 S28 and B2-B: which lifecycle commands the
 * daemon chat host serves whole. Pure policy over the parsed params, kept out
 * of Electron main's route file so the route stays a thin forwarder. The
 * route adds the checks that read main-only state (retired scopes, the
 * workspace registry, a captured in-process command).
 */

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

/** The registered type of a workspace, or null when unknown. */
export type ChatLifecycleWorkspaceType = (projectId: string) => string | null;

/** The update actions routed to the daemon, sorted. */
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

/**
 * The settings fields a routed patch may carry: display state, and (CAN-9199
 * B2-B) the live settings the daemon applies through its live session port.
 */
export const DAEMON_CHAT_LIFECYCLE_ROUTED_PATCH_FIELDS = [
  'attentionDismissedAt',
  'codexFastModeEnabled',
  'customTitle',
  'deferredToolsAllowed',
  'description',
  'fileDiffContext',
  'fileViewMode',
  'interfaceMode',
  'modelConfig',
  'pinned',
  'planMode',
  'pluginSelections',
  'proposalMode',
  'thinkingLevel',
  'title',
  'unread',
] as const;

/** The create fields that keep a `chat.create_tab` in main. */
const MAIN_ONLY_CREATE_FIELDS = [
  'aiCreditsRouting',
  'sidebarItemGroupId',
  'modelSelectionMode',
  'cloudWorktreeId',
] as const;

/** The workspace types whose chat scopes the daemon's workspace port serves. */
export const CHAT_LIFECYCLE_ROUTED_WORKSPACE_TYPES: ReadonlySet<string> =
  new Set(['single-repo', 'multi-repo']);

const ROUTED_UPDATES: ReadonlySet<string> = new Set(
  DAEMON_CHAT_LIFECYCLE_ROUTED_UPDATE_ACTIONS,
);
const ROUTED_PATCH_FIELDS: ReadonlySet<string> = new Set(
  DAEMON_CHAT_LIFECYCLE_ROUTED_PATCH_FIELDS,
);

/**
 * Whether the scope ID alone keeps the command in main: Bot, plan-explore,
 * code-review, standalone and reserved app scopes, pipeline editor, shared
 * container viewer, and workflow assistant or legacy workflow archive scopes.
 */
export function chatLifecycleScopeReserved(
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

/**
 * The parsed command, or undefined when it does not parse, names a web core
 * revision, or comes from another computer (portal origin).
 */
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

/** Whether the daemon serves this command's action whole. */
export function chatLifecycleActionServed(
  routed: DaemonRoutedLifecycle,
): boolean {
  // CAN-9908: closes go to the daemon too, which runs the close hooks main
  // holds (close-block work, secret revocation, session teardown) over its
  // owner channel for every client.
  if (routed.operation === 'core.chat.archive')
    return (
      routed.params.action.type === 'chat.restore_archive' ||
      routed.params.action.type === 'chat.archive_tab'
    );
  if (routed.operation === 'core.chat.delete') {
    const { action } = routed.params;
    if (daemonChatReplacement(action) === false) return false;
    if (action.type === 'chat.close_tab')
      return action.mode !== 'discard' && action.scope === undefined;
    return action.targets.every(({ mode }) => mode !== 'discard');
  }
  if (routed.operation === 'core.chat.fork') {
    const { action } = routed.params;
    return (
      action.cloneMode === undefined &&
      action.destinationCreate === undefined &&
      action.fastMode === undefined &&
      action.sourceSdkSessionId === undefined &&
      action.syncWarning === undefined
    );
  }
  if (routed.operation === 'core.chat.create') {
    const { action } = routed.params;
    if (action.type === 'chat.create_file_tab') return true;
    // A plain seed only: a seeded transcript or session stays in main,
    // except a PR status bar chat's one source banner (CAN-9912 L6).
    const seed: unknown = action.seedTab;
    return (
      MAIN_ONLY_CREATE_FIELDS.every((field) => action[field] === undefined) &&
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
  // CAN-9908: `chat.set_model` routes to core-daemon whole (including
  // settings, executionHarness, notice, auto-routing, and remote guards),
  // with main's live-session and publication hooks over `core:chat-model-change`.
  if (action.type === 'chat.set_model') return true;
  if (action.type !== 'chat.patch_tab_settings') return true;
  const keys = Object.keys(action.patch);
  return (
    keys.length > 0 &&
    keys.every((key) => ROUTED_PATCH_FIELDS.has(key)) &&
    action.fileRef === undefined &&
    action.expectedPendingPlanExitRequestId === undefined &&
    action.expectedTrackedPlanRevision === undefined &&
    action.expectedPluginSelections === undefined
  );
}

/** Product chat projects the registry never types and the daemon never serves. */
const NEVER_SERVED_CHAT_PROJECT_IDS: ReadonlySet<string> = new Set([
  STANDALONE_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
]);

/**
 * CAN-10128: whether the daemon chat scope route has decided this scope.
 * The registry knows workspace types only after Electron main's first
 * complete sidebar read, so before it a user workspace (cowork included) may
 * be served while its type is still unknown. Reserved (Bot and app) and
 * product chat projects and workflow scopes are decided by their ID alone
 * (a Bot's canonical ID is served from CAN-9909 8a-H SC-1, the rest never
 * are), so they are always decided. Known limit: a complete index does not know a workspace
 * created after that read until main registers it.
 */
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

/** A workflow assistant or legacy workflow archive scope, in any letter case. */
export function isWorkflowChatScope(worktreeId: string): boolean {
  const worktree = worktreeId.toLowerCase();
  return (
    isWorkflowAssistantScopeId(worktreeId) ||
    isWorkflowAssistantScopeId(worktree) ||
    isLegacyWorkflowArchiveScopeId(worktreeId) ||
    isLegacyWorkflowArchiveScopeId(worktree)
  );
}
