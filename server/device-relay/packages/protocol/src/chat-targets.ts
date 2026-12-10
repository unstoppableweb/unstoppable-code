/**
 * Chat routing ids shared by the desktop, the portable CanopyClient adapter
 * and the web clients, so none of them keeps its own copy.
 */

/**
 * Synthetic project id that namespaces standalone chat IPC requests (chats
 * outside any workspace).
 */
export const STANDALONE_CHAT_PROJECT_ID = 'standalone-chat';

/**
 * LEGACY worktreeId slot for cowork workspaces from before Work Entries.
 * Cowork chats now key as (projectId = workspaceId, worktreeId = workEntryId)
 * — each Work Entry is a worktree-like multi-chat container — so chat tabs,
 * worktree-data, cleanup, and observability reuse the code workspace
 * (projectId, worktreeId) plumbing unchanged. `'home'` survives only as the
 * pre-entry data location (migration source, legacy `chat-archives/home.json`
 * reads, sentinel-branch fallback) and as the keying for the shared cowork
 * attachment bucket (cowork attachments physically live in the workspace's
 * managed dir regardless of entry). Do not write new per-entry data under it.
 */
export const COWORK_HOME_WORKTREE_ID = 'home';

/**
 * Synthetic project id of the Orchestrator (App Advisor): its Work Entries and
 * chats key as (projectId = this, worktreeId = workEntryId).
 */
export const APP_ADVISOR_PROJECT_ID = 'app-advisor';

/** Public bot ID of the Orchestrator, the default Bot. */
export const APP_ADVISOR_BOT_ID = 'app_advisor';

/**
 * Public, opaque Bot ID: the default Bot's {@link APP_ADVISOR_BOT_ID} or
 * `bot_<lowercase ULID>`. Its internal project ID is derived (see
 * {@link projectIdForBotId}) and never stored or exposed.
 */
export type BotId = typeof APP_ADVISOR_BOT_ID | `bot_${string}`;

/**
 * Prefix of every non-default Bot's internal project ID
 * (`bot--<lowercase ULID>`). The double dash keeps Bot project IDs apart from
 * every saved project ID: project IDs are name slugs, and slug allocation
 * collapses separator runs, so it never writes `--` after a leading word
 * (a name "Bot helper" is `bot-helper`), yet `--` passes the lowercase
 * project ID validation like `app-advisor` does.
 */
export const BOT_PROJECT_ID_PREFIX = 'bot--';

const BOT_ID_PREFIX = 'bot_';

/**
 * A ULID in lowercase Crockford base32: exactly 26 of `[0-9a-hjkmnp-tv-z]`.
 * Lowercase, so a Bot project ID passes the same lowercase ID validation as
 * every saved project ID. Matching is case-sensitive: never case-fold an ID
 * before testing it. Project ID allocation and project creation also refuse
 * the exact shape (`allocateSafeWorkspaceId`, `reserveWorkspaceCreation`).
 */
const BOT_SUFFIX = /^[0-9a-hjkmnp-tv-z]{26}$/;
const BOT_SUFFIX_LENGTH = 26;

/** `prefix` followed by a lowercase ULID; the length check skips the regex for most IDs. */
function hasBotSuffix(value: string, prefix: string): boolean {
  return (
    value.length === prefix.length + BOT_SUFFIX_LENGTH &&
    value.startsWith(prefix) &&
    BOT_SUFFIX.test(value.slice(prefix.length))
  );
}

/**
 * Whether `projectId` is any Bot's internal project ID: the default Bot's
 * `app-advisor` or a non-default Bot's `bot--<lowercase ULID>`. Use this where a code
 * path means "any Bot"; compare with `APP_ADVISOR_PROJECT_ID` only where it
 * means the default Bot specifically.
 */
export function isBotProjectId(projectId: string): boolean {
  return (
    projectId === APP_ADVISOR_PROJECT_ID ||
    hasBotSuffix(projectId, BOT_PROJECT_ID_PREFIX)
  );
}

/**
 * Project IDs of the app's own scopes, which no saved project may take: a
 * paired computer's preview tabs, app sign-in views, and the shared-container
 * viewer. The scopes' definitions use these values.
 */
export const APP_SCOPE_PROJECT_IDS = {
  remotePreview: 'remote-preview',
  appOAuth: 'app-oauth',
  sharedContainerViewer: 'shared-container-viewer',
} as const;

const APP_SCOPE_PROJECT_ID_SET: ReadonlySet<string> = new Set(
  Object.values(APP_SCOPE_PROJECT_IDS),
);

/**
 * Whether project ID allocation must skip `projectId`: a Bot's project ID
 * ({@link isBotProjectId}) or one of {@link APP_SCOPE_PROJECT_IDS}.
 */
export function isReservedProjectId(projectId: string): boolean {
  return isBotProjectId(projectId) || APP_SCOPE_PROJECT_ID_SET.has(projectId);
}

/** Whether `value` is a well-formed {@link BotId}. */
export function isBotId(value: string): value is BotId {
  return value === APP_ADVISOR_BOT_ID || hasBotSuffix(value, BOT_ID_PREFIX);
}

/** The Bot ID behind a Bot project ID, or `null` for any other project ID. */
export function botIdForProjectId(projectId: string): BotId | null {
  if (projectId === APP_ADVISOR_PROJECT_ID) return APP_ADVISOR_BOT_ID;
  if (!hasBotSuffix(projectId, BOT_PROJECT_ID_PREFIX)) return null;
  const botId: BotId = `bot_${projectId.slice(BOT_PROJECT_ID_PREFIX.length)}`;
  return botId;
}

/**
 * The internal project ID of a Bot. Throws for a malformed ID (a value typed
 * `bot_${string}` that {@link isBotId} rejects), so no caller can mint a
 * project ID that {@link isBotProjectId} would not recognize.
 */
export function projectIdForBotId(botId: BotId): string {
  if (botId === APP_ADVISOR_BOT_ID) return APP_ADVISOR_PROJECT_ID;
  return projectIdForCustomBotId(botId);
}

/**
 * The internal project ID of a custom Bot. Throws for the default Bot and for
 * a malformed ID, so a custom Bot's paths never resolve to the Orchestrator's.
 */
export function projectIdForCustomBotId(botId: BotId): string {
  if (botId === APP_ADVISOR_BOT_ID)
    throw new Error('The default Bot is not a custom Bot');
  if (!isBotId(botId)) throw new Error('Malformed Bot ID');
  return `${BOT_PROJECT_ID_PREFIX}${botId.slice(BOT_ID_PREFIX.length)}`;
}

/**
 * The Bot-level chat scope of a non-default Bot: `(projectIdForBotId(botId),
 * BOT_PRIMARY_SCOPE_ID)` holds its Primary chat. It is never a Work Entry and
 * never a Task (owner decision D15): every Work Entry of the Bot shows the
 * same Primary. Concrete Primary addresses use it as their `taskId`.
 */
export const BOT_PRIMARY_SCOPE_ID = COWORK_HOME_WORKTREE_ID;

/**
 * Host-resolved alias for a Bot's current Primary chat in `bots.*` addresses
 * and watcher targets: `{ botId, taskId, chatId: 'primary' }`. The host
 * resolves it on every call from the Bot record's `primaryChatId`, so a
 * holder never keeps a stale chat ID across a Primary change.
 */
export const BOT_PRIMARY_CHAT_ALIAS = 'primary';

/** Typed refusal code for an operation the Primary chat never allows. */
export const PRIMARY_CHAT_PROTECTED_CODE = 'primary_chat_protected';

/** The operations a Primary chat refuses at the backend (07-primary-chat.md). */
export const PRIMARY_CHAT_PROTECTED_OPERATIONS = [
  'delete',
  'archive',
  'fork',
  'close',
  'move',
  'auto_archive',
] as const;

export type PrimaryChatProtectedOperation =
  (typeof PRIMARY_CHAT_PROTECTED_OPERATIONS)[number];

/** The typed reason a refused Primary chat operation carries. */
export interface PrimaryChatRefusal {
  readonly code: typeof PRIMARY_CHAT_PROTECTED_CODE;
  readonly operation: PrimaryChatProtectedOperation;
}

export const WORKFLOW_ASSISTANT_CHAT_ROOT_NAME = 'workflow-assistant-chats-v1';

const LOWERCASE_UUID =
  '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const WORKFLOW_ASSISTANT_SCOPE_ID = new RegExp(`^wf-${LOWERCASE_UUID}$`);
const LEGACY_WORKFLOW_ARCHIVE_SCOPE_ID = new RegExp(
  `^wf-legacy-${LOWERCASE_UUID}$`,
);

/**
 * Quarantine slot for pre-upgrade workflow assistant chats whose owner can't
 * be proven. Never readable as an ordinary archive.
 */
export const LEGACY_WORKFLOW_QUARANTINE_SCOPE_ID = 'wf-legacy-quarantine-v1';

/**
 * A per-workflow assistant chat scope, `wf-<uuid>`, paired with
 * {@link PIPELINE_EDITOR_PROJECT_ID}. The id is opaque: the workflow it belongs
 * to and its pinned owner live only in main's sealed workflow chat registry.
 */
export function isWorkflowAssistantScopeId(worktreeId: string): boolean {
  return WORKFLOW_ASSISTANT_SCOPE_ID.test(worktreeId);
}

/** One owner's archive of pre-upgrade workflow assistant chats, `wf-legacy-<uuid>`. */
export function isReadableLegacyWorkflowArchiveScopeId(
  worktreeId: string,
): boolean {
  return LEGACY_WORKFLOW_ARCHIVE_SCOPE_ID.test(worktreeId);
}

/** Any legacy workflow archive slot, quarantine included. */
export function isLegacyWorkflowArchiveScopeId(worktreeId: string): boolean {
  return (
    worktreeId === LEGACY_WORKFLOW_QUARANTINE_SCOPE_ID ||
    isReadableLegacyWorkflowArchiveScopeId(worktreeId)
  );
}

/**
 * Sentinel project id used by the Code Review chat scope. A code-review chat
 * reuses the existing worktree-chat machinery with
 * `projectId = CODE_REVIEW_CHAT_PROJECT_ID` and `worktreeId = <real
 * worktreeId>`. The main process resolves the sentinel's real working
 * directory and chat-tabs file via a persisted worktreeId → project registry,
 * mirroring {@link PLAN_EXPLORE_CHAT_PROJECT_ID}.
 */
export const CODE_REVIEW_CHAT_PROJECT_ID = 'code-review-chat';

/**
 * Reserved app-managed workspace id used to key view state (panel layout and
 * other worktree-scoped renderer state) for the shared-container recipient
 * surface, with the containerId in the `worktreeId` slot — the same shape App
 * Advisor uses. It is NOT a user workspace and must never appear in
 * `workspaces/index.json`; `paths.ts` routes it to
 * `app-workspaces/shared-container-viewer/` so nothing is written under the
 * user workspace root. Sealed replica content stays at
 * `shared-containers/{containerId}/revisions/{revisionId}/`, so purging a
 * revision never rewrites view state.
 */
// A literal, so the storage ownership census can resolve the paths keyed by
// it; `satisfies` keeps it equal to the reserved ID.
export const SHARED_CONTAINER_VIEWER_PROJECT_ID =
  'shared-container-viewer' satisfies typeof APP_SCOPE_PROJECT_IDS.sharedContainerViewer;

/**
 * Synthetic project id used by the embedded Pipeline-Editor chat drawer (the
 * AI assistant that edits the mounted pipeline YAML live and auto-saves). Lives
 * alongside the other chat-scope sentinels so storage keyed by
 * `(projectId, worktreeId)` keeps pipeline-editor sessions isolated from real
 * projects and from the App Advisor. Co-located chat tabs are keyed on this
 * projectId by `resolveChatTabsFilePath`.
 */
export const PIPELINE_EDITOR_PROJECT_ID = 'pipeline-editor';
