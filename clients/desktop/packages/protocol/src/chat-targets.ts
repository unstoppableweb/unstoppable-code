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

/** The Default Bot's legacy global slot: its project-level chats key here. */
export const APP_ADVISOR_WORKTREE_ID = 'global';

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

/** Whether `projectId` is a user-defined Bot (not the default Bot). */
export function isCustomBotProject(projectId: string): boolean {
  return projectId !== APP_ADVISOR_PROJECT_ID && isBotProjectId(projectId);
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

/**
 * A stored task creator (BOTS-21), or undefined when the stored value is
 * absent or malformed. Readers project only this shape, so a hand-edited row
 * never reaches agents or the sidebar as a creator.
 */
export function readTaskCreator(
  value: unknown,
): { kind: 'bot'; botId: BotId } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const kind: unknown = Reflect.get(value, 'kind');
  const botId: unknown = Reflect.get(value, 'botId');
  return kind === 'bot' && typeof botId === 'string' && isBotId(botId)
    ? { kind: 'bot', botId }
    : undefined;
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
 * Sentinel project id used by the Plan Exploration chat scope. A plan-explore
 * chat reuses the existing worktree-chat machinery: it flows through the same
 * chatStore / IPC / session paths as a normal worktree chat, but with
 * `projectId = PLAN_EXPLORE_CHAT_PROJECT_ID` and `worktreeId = planId`. The
 * main process resolves the sentinel's real working directory and chat-tabs
 * file via a persisted planId → target registry. Lives alongside
 * {@link STANDALONE_CHAT_PROJECT_ID} so storage keyed by
 * `(projectId, worktreeId)` keeps plan-explore sessions isolated.
 */
export const PLAN_EXPLORE_CHAT_PROJECT_ID = 'plan-explore-chat';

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

/**
 * Synthetic worktree id paired with {@link PIPELINE_EDITOR_PROJECT_ID}.
 *
 * MUST be unique and MUST NOT reuse `'global'`. The backend `ipc/chat.ts`
 * routes App Advisor on a *partial* target match
 * (`projectId === APP_ADVISOR_PROJECT_ID || worktreeId === APP_ADVISOR_WORKTREE_ID`)
 * and then throws when the full target does not match. Because
 * {@link APP_ADVISOR_WORKTREE_ID} is `'global'`, a pipeline-editor chat with
 * `worktreeId: 'global'` would satisfy that partial check, enter the App
 * Advisor branch, fail its full-target assertion, and be rejected with
 * "Invalid App Advisor chat target." A distinct `'pipeline-editor'` value
 * avoids the collision entirely. Tab co-location is unaffected —
 * `resolveChatTabsFilePath` keys the directory on the projectId, not the
 * worktree id, so any non-`'global'` value distinct from the other worktree
 * sentinels works.
 */
export const PIPELINE_EDITOR_WORKTREE_ID = 'pipeline-editor';

/**
 * The chat scope kinds a daemon chat host tells apart by project ID alone
 * (CAN-9909 8a-H). `workspace` is any other project: a saved workspace,
 * whose W5 manifest then decides. `bot_alias` is a project ID that is not a
 * Bot's but folds to one, or carries the Bot prefix: on a case-insensitive
 * file system it would name a Bot's folder under a second key. `cowork` is
 * a saved workspace whose W5 manifest type is `cowork` (CAN-9909 8a-H SC-2):
 * no project ID alone names it, so `classifyChatScopeProject` never answers
 * it and the manifest gate does ({@link chatScopeKindOfWorkspaceType}).
 * `code_review_alias` is any other letter case of `code-review-chat`, which
 * would also name one folder under a second key (CAN-9909 8a-H SC-5a).
 * `plan_explore_alias` is the same for `plan-explore-chat` (CAN-9908 G7).
 */
export type ChatScopeKind =
  | 'workspace'
  | 'cowork'
  | 'bot'
  | 'bot_alias'
  | 'standalone'
  | 'plan_explore'
  | 'plan_explore_alias'
  | 'code_review'
  | 'code_review_alias'
  | 'app';

/**
 * The kinds core-daemon serves chat queue and storage for. Grow-only: a slice
 * appends the kind it admits, and an unlisted kind keeps its typed refusal.
 */
export const DAEMON_SERVED_CHAT_SCOPE_KINDS = [
  'workspace',
  'bot',
  'cowork',
  'code_review',
  'plan_explore',
] as const satisfies readonly ChatScopeKind[];

export type DaemonServedChatScopeKind =
  (typeof DAEMON_SERVED_CHAT_SCOPE_KINDS)[number];

/** The typed refusal code of a kind the daemon does not serve. */
export const CHAT_SCOPE_UNSERVED_CODES = {
  cowork: 'cowork_scope_unserved',
  bot: 'bot_scope_unserved',
  bot_alias: 'bot_scope_unserved',
  standalone: 'cowork_scope_unserved',
  plan_explore: 'plan_explore_scope_unserved',
  plan_explore_alias: 'plan_explore_scope_unserved',
  code_review: 'code_review_scope_unserved',
  code_review_alias: 'code_review_scope_unserved',
  app: 'workspace_scope_unverified',
} as const satisfies Record<Exclude<ChatScopeKind, 'workspace'>, string>;

/**
 * The kind of a chat scope's project ID. Only the exact canonical Bot, code
 * review or plan explore ID is `bot`, `code_review` or `plan_explore`; any
 * other casing of a Bot or product ID is its alias or sentinel.
 */
export function classifyChatScopeProject(projectId: string): ChatScopeKind {
  const folded = projectId.toLowerCase();
  if (projectId === CODE_REVIEW_CHAT_PROJECT_ID) return 'code_review';
  if (folded === CODE_REVIEW_CHAT_PROJECT_ID) return 'code_review_alias';
  if (projectId === PLAN_EXPLORE_CHAT_PROJECT_ID) return 'plan_explore';
  if (folded === PLAN_EXPLORE_CHAT_PROJECT_ID) return 'plan_explore_alias';
  if (folded === STANDALONE_CHAT_PROJECT_ID) return 'standalone';
  if (isBotProjectId(projectId)) return 'bot';
  if (isBotProjectId(folded) || folded.startsWith(BOT_PROJECT_ID_PREFIX))
    return 'bot_alias';
  if (
    folded === PIPELINE_EDITOR_PROJECT_ID ||
    isReservedProjectId(projectId) ||
    isReservedProjectId(folded)
  )
    return 'app';
  return 'workspace';
}

/** Whether core-daemon serves chat queue and storage for this kind. */
export function isDaemonServedChatScopeKind(
  kind: ChatScopeKind,
): kind is DaemonServedChatScopeKind {
  return (DAEMON_SERVED_CHAT_SCOPE_KINDS as readonly string[]).includes(kind);
}

/**
 * The kind a W5 manifest `type` gives a `workspace` project (own property
 * only), or null for a type no chat host knows.
 */
export function chatScopeKindOfWorkspaceType(
  type: unknown,
): 'workspace' | 'cowork' | null {
  if (type === 'single-repo' || type === 'multi-repo') return 'workspace';
  return type === 'cowork' ? 'cowork' : null;
}
