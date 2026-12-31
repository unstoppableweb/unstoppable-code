export const STANDALONE_CHAT_PROJECT_ID = 'standalone-chat';

export const COWORK_HOME_WORKTREE_ID = 'home';

export const APP_ADVISOR_PROJECT_ID = 'app-advisor';

export const APP_ADVISOR_WORKTREE_ID = 'global';

export const APP_ADVISOR_BOT_ID = 'app_advisor';

export type BotId = typeof APP_ADVISOR_BOT_ID | `bot_${string}`;

export const BOT_PROJECT_ID_PREFIX = 'bot--';

const BOT_ID_PREFIX = 'bot_';

const BOT_SUFFIX = /^[0-9a-hjkmnp-tv-z]{26}$/;
const BOT_SUFFIX_LENGTH = 26;

function hasBotSuffix(value: string, prefix: string): boolean {
  return (
    value.length === prefix.length + BOT_SUFFIX_LENGTH &&
    value.startsWith(prefix) &&
    BOT_SUFFIX.test(value.slice(prefix.length))
  );
}

export function isBotProjectId(projectId: string): boolean {
  return (
    projectId === APP_ADVISOR_PROJECT_ID ||
    hasBotSuffix(projectId, BOT_PROJECT_ID_PREFIX)
  );
}

export function isCustomBotProject(projectId: string): boolean {
  return projectId !== APP_ADVISOR_PROJECT_ID && isBotProjectId(projectId);
}

export const APP_SCOPE_PROJECT_IDS = {
  remotePreview: 'remote-preview',
  appOAuth: 'app-oauth',
  sharedContainerViewer: 'shared-container-viewer',
} as const;

const APP_SCOPE_PROJECT_ID_SET: ReadonlySet<string> = new Set(
  Object.values(APP_SCOPE_PROJECT_IDS),
);

export function isReservedProjectId(projectId: string): boolean {
  return isBotProjectId(projectId) || APP_SCOPE_PROJECT_ID_SET.has(projectId);
}

export function isBotId(value: string): value is BotId {
  return value === APP_ADVISOR_BOT_ID || hasBotSuffix(value, BOT_ID_PREFIX);
}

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

export function botIdForProjectId(projectId: string): BotId | null {
  if (projectId === APP_ADVISOR_PROJECT_ID) return APP_ADVISOR_BOT_ID;
  if (!hasBotSuffix(projectId, BOT_PROJECT_ID_PREFIX)) return null;
  const botId: BotId = `bot_${projectId.slice(BOT_PROJECT_ID_PREFIX.length)}`;
  return botId;
}

export function projectIdForBotId(botId: BotId): string {
  if (botId === APP_ADVISOR_BOT_ID) return APP_ADVISOR_PROJECT_ID;
  return projectIdForCustomBotId(botId);
}

export function projectIdForCustomBotId(botId: BotId): string {
  if (botId === APP_ADVISOR_BOT_ID)
    throw new Error('The default Bot is not a custom Bot');
  if (!isBotId(botId)) throw new Error('Malformed Bot ID');
  return `${BOT_PROJECT_ID_PREFIX}${botId.slice(BOT_ID_PREFIX.length)}`;
}

export const BOT_PRIMARY_SCOPE_ID = COWORK_HOME_WORKTREE_ID;

export const BOT_PRIMARY_CHAT_ALIAS = 'primary';

export const PRIMARY_CHAT_PROTECTED_CODE = 'primary_chat_protected';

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

export interface PrimaryChatRefusal {
  readonly code: typeof PRIMARY_CHAT_PROTECTED_CODE;
  readonly operation: PrimaryChatProtectedOperation;
}

export const WORKFLOW_ASSISTANT_CHAT_ROOT_NAME = 'workflow-assistant-chats-v1';

export const WORKFLOW_ASSISTANT_HOMES_DIR_NAME = 'workflow-assistant-homes-v1';

export const WORKFLOW_ASSISTANT_HOME_ROOT_ID_PREFIX =
  'app-managed:workflow-assistant-home:';

const LOWERCASE_UUID =
  '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const WORKFLOW_ASSISTANT_SCOPE_ID = new RegExp(`^wf-${LOWERCASE_UUID}$`);
const LEGACY_WORKFLOW_ARCHIVE_SCOPE_ID = new RegExp(
  `^wf-legacy-${LOWERCASE_UUID}$`,
);

export const LEGACY_WORKFLOW_QUARANTINE_SCOPE_ID = 'wf-legacy-quarantine-v1';

export const WORKFLOW_ASSISTANT_MODELS_MESSAGE =
  'Workflow Assistant runs on Claude and Codex models only. Choose one of those models and send again.';

export const WORKFLOW_ASSISTANT_APP_TOKEN_MESSAGE =
  "This message wasn't sent, because the app's environment has a sign-in token or a Claude key that the Workflow Assistant can't use. Remove it, sign in from the app's settings, then restart the app and send again.";

export function isWorkflowAssistantScopeId(worktreeId: string): boolean {
  return WORKFLOW_ASSISTANT_SCOPE_ID.test(worktreeId);
}

export function isReadableLegacyWorkflowArchiveScopeId(
  worktreeId: string,
): boolean {
  return LEGACY_WORKFLOW_ARCHIVE_SCOPE_ID.test(worktreeId);
}

export function isLegacyWorkflowArchiveScopeId(worktreeId: string): boolean {
  return (
    worktreeId === LEGACY_WORKFLOW_QUARANTINE_SCOPE_ID ||
    isReadableLegacyWorkflowArchiveScopeId(worktreeId)
  );
}

export const PLAN_EXPLORE_CHAT_PROJECT_ID = 'plan-explore-chat';

export const CODE_REVIEW_CHAT_PROJECT_ID = 'code-review-chat';

export const SHARED_CONTAINER_VIEWER_PROJECT_ID =
  'shared-container-viewer' satisfies typeof APP_SCOPE_PROJECT_IDS.sharedContainerViewer;

export const PIPELINE_EDITOR_PROJECT_ID = 'pipeline-editor';

export const PIPELINE_EDITOR_WORKTREE_ID = 'pipeline-editor';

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

export const DAEMON_SERVED_CHAT_SCOPE_KINDS = [
  'workspace',
  'bot',
  'cowork',
  'code_review',
  'plan_explore',
] as const satisfies readonly ChatScopeKind[];

export type DaemonServedChatScopeKind =
  (typeof DAEMON_SERVED_CHAT_SCOPE_KINDS)[number];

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

export function isDaemonServedChatScopeKind(
  kind: ChatScopeKind,
): kind is DaemonServedChatScopeKind {
  return (DAEMON_SERVED_CHAT_SCOPE_KINDS as readonly string[]).includes(kind);
}

export function chatScopeKindOfWorkspaceType(
  type: unknown,
): 'workspace' | 'cowork' | null {
  if (type === 'single-repo' || type === 'multi-repo') return 'workspace';
  return type === 'cowork' ? 'cowork' : null;
}
