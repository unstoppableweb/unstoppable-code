import { REMOTE_IPC_CHANNELS } from './ipc-channels';
import { ARCHIVE_SCHEDULE_IMPACT_MAX_CHAT_IDS } from '../automations';
import { ListInstalledItemStatusArgsSchema } from '../installed-items';
import { ORG_REPOSITORY_OWNER_URL_MAX_LENGTH } from '../org-projects';
import { REMOTE_PLUGIN_INSTALL_PROVIDERS } from '../plugins/remote-install';
import {
  SlackInterestTermRemoveRequestSchema,
  SlackInterestTermsListRequestSchema,
} from './slack-interest-terms';
import { RemoteSuggestedBotsRequestSchema } from './suggested-bots';
import { RemoteBotTriggersReadRequestSchema } from './bot-triggers-read';
import { RemoteBotSchedulesReadRequestSchema } from './bot-schedules-read';
import { RemoteBotWorkReadRequestSchema } from './bot-work-read';
import { RemoteBotModeReadRequestSchema } from './bot-mode-read';
import { ConfirmedRepositoriesSchema } from './shell/project-deletion-discard-schemas';
import {
  RemoteBotSignInsAnswerRequestSchema,
  RemoteBotSignInsReadRequestSchema,
} from './bot-sign-ins';
import {
  BROWSER_SIGN_IN_MAX_COLUMNS,
  BROWSER_SIGN_IN_MAX_ROWS,
  BROWSER_SIGN_IN_PROVIDERS,
  BROWSER_SIGN_IN_SESSION_ID_MAX_LENGTH,
  isHarnessSignInCodeLine,
} from './harness-setup';

const REPOSITORY_OWNER_LOOKUP_CHANNEL = 'org-projects:find-repository-owner';
const INSTALLED_ITEMS_SET_STATUS_CHANNEL = 'installed-items:set-status';
const INSTALLED_ITEMS_UNINSTALL_CHANNEL = 'installed-items:uninstall';
const PLUGINS_INSTALL_PLUGIN_CHANNEL = 'plugins:install-plugin';
const PLUGINS_INSTALL_BUILT_IN_PLUGIN_CHANNEL =
  'plugins:install-built-in-plugin';

export const BROWSER_PLUGIN_INSTALL_NAME_MAX_LENGTH = 256;
const WORKTREE_DISCARD_DESCRIBE_CHANNEL = 'worktree:discard-describe';
const WORKTREE_RECOVERY_SET_ASIDE_CHANNEL = 'worktree:recovery-set-aside';
const WORKSPACE_DELETE_CHANNEL = 'workspace:delete';
const PROJECT_DELETE_CHANNEL = 'project:delete';

export const BROWSER_REPOSITORY_OWNER_URL_MAX_LENGTH =
  ORG_REPOSITORY_OWNER_URL_MAX_LENGTH;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function browserRepositoryOwnerLookupAllowed(
  args: readonly unknown[],
): boolean {
  if (args.length !== 1) return false;
  const [request] = args;
  if (!isRecord(request)) return false;
  const keys = Object.keys(request);
  if (keys.length !== 1 || keys[0] !== 'remoteUrl') return false;
  const { remoteUrl } = request;
  return (
    typeof remoteUrl === 'string' &&
    remoteUrl.trim().length > 0 &&
    remoteUrl.length <= BROWSER_REPOSITORY_OWNER_URL_MAX_LENGTH
  );
}

function isInstallName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= BROWSER_PLUGIN_INSTALL_NAME_MAX_LENGTH
  );
}

export function browserPluginInstallAllowed(args: readonly unknown[]): boolean {
  if (args.length !== 3) return false;
  const [marketplaceId, pluginName, sourceUrl] = args;
  return (
    isInstallName(marketplaceId) &&
    isInstallName(pluginName) &&
    sourceUrl === ''
  );
}

export function browserBuiltInPluginInstallAllowed(
  args: readonly unknown[],
): boolean {
  if (args.length !== 1) return false;
  const [request] = args;
  if (!isRecord(request)) return false;
  const keys = Object.keys(request).sort();
  if (keys.join(',') !== 'marketplaceId,pluginName,providers') return false;
  const { marketplaceId, pluginName, providers } = request;
  if (!isInstallName(marketplaceId) || !isInstallName(pluginName)) return false;
  if (!Array.isArray(providers) || providers.length === 0) return false;
  const known: readonly unknown[] = REMOTE_PLUGIN_INSTALL_PROVIDERS;
  return (
    providers.every((provider) => known.includes(provider)) &&
    new Set(providers).size === providers.length
  );
}

function someLaterArgumentHasOwnKey(
  args: readonly unknown[],
  key: string,
): boolean {
  return args
    .slice(1)
    .some(
      (arg) => isRecord(arg) && Object.prototype.hasOwnProperty.call(arg, key),
    );
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

const BROWSER_RECOVERY_OPERATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function browserWorktreeRecoverySetAsideAllowed(
  args: readonly unknown[],
): boolean {
  if (args.length !== 1) return false;
  const [request] = args;
  if (!isRecord(request)) return false;
  return (
    Object.keys(request).sort().join(',') ===
      'operationId,revision,workspaceId' &&
    typeof request.workspaceId === 'string' &&
    request.workspaceId.length > 0 &&
    request.workspaceId.length <= 512 &&
    typeof request.operationId === 'string' &&
    BROWSER_RECOVERY_OPERATION_ID_PATTERN.test(request.operationId) &&
    typeof request.revision === 'string' &&
    /^[a-f0-9]{64}$/.test(request.revision)
  );
}

function isBrowserWorktreeRecoveryRequest(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!hasOnlyKeys(value, ['intent', 'expectedCreatedAt', 'operationId']))
    return false;
  const { intent, expectedCreatedAt } = value;
  if (intent !== 'archive' && intent !== 'delete') return false;
  if (!hasOwn(value, 'expectedCreatedAt')) return false;
  if (
    expectedCreatedAt !== null &&
    (typeof expectedCreatedAt !== 'string' || expectedCreatedAt.length === 0)
  )
    return false;
  if (!hasOwn(value, 'operationId')) return true;
  return (
    typeof value.operationId === 'string' &&
    BROWSER_RECOVERY_OPERATION_ID_PATTERN.test(value.operationId)
  );
}

export function browserWorktreeDiscardDescribeAllowed(
  args: readonly unknown[],
): boolean {
  if (someLaterArgumentHasOwnKey(args, 'recovery')) return false;
  const [request] = args;
  if (!isRecord(request) || !hasOwn(request, 'recovery')) return true;
  return isBrowserWorktreeRecoveryRequest(request.recovery);
}

export const BROWSER_PENDING_RECOVERY_MAX_ENTRIES = 256;
export const BROWSER_PENDING_RECOVERY_FIELD_MAX_LENGTH = 256;

function isPendingRecoveryField(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= BROWSER_PENDING_RECOVERY_FIELD_MAX_LENGTH
  );
}

function isBrowserPendingRecovery(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value).sort();
  return (
    keys.join(',') === 'confirmation,operationId' &&
    isPendingRecoveryField(value.operationId) &&
    isPendingRecoveryField(value.confirmation)
  );
}

export function browserWorkspaceDeleteAllowed(
  args: readonly unknown[],
): boolean {
  if (
    someLaterArgumentHasOwnKey(args, 'discardPendingRecovery') ||
    someLaterArgumentHasOwnKey(args, 'confirmedRepositories')
  )
    return false;
  const [request] = args;
  if (!isRecord(request)) return true;
  if (
    hasOwn(request, 'confirmedRepositories') &&
    !ConfirmedRepositoriesSchema.safeParse(request.confirmedRepositories)
      .success
  )
    return false;
  if (!hasOwn(request, 'discardPendingRecovery')) return true;
  const pending = request.discardPendingRecovery;
  return (
    Array.isArray(pending) &&
    pending.length <= BROWSER_PENDING_RECOVERY_MAX_ENTRIES &&
    pending.every(isBrowserPendingRecovery)
  );
}

const CODEX_LOGIN_START_CHANNEL = 'codex-login:start';
const AUTH_TERMINAL_START_CHANNEL = 'auth-terminal:start';
const AUTH_TERMINAL_WRITE_CHANNEL = 'auth-terminal:write';
const AUTH_TERMINAL_STOP_CHANNEL = 'auth-terminal:stop';
const CURSOR_CONNECT_CHANNEL = 'cursor-connection:connect';
const CURSOR_CHANGE_ACCOUNT_CHANNEL = 'cursor-connection:change-account';
const OPENCODE_CONNECT_CHANNEL = 'opencode-connection:connect';
const OPENCODE_CANCEL_CHANNEL = 'opencode-connection:cancel';
const ANTIGRAVITY_INSTALL_CHANNEL = 'antigravity-runtime:install';
const ANTIGRAVITY_CANCEL_CHANNEL = 'antigravity-runtime:cancel';
const PROVIDER_AUTH_STATUS_CHANNELS: readonly string[] = [
  'settings:claude-auth-status',
  'settings:codex-auth-status',
];
const HARNESS_NO_ARGUMENT_CHANNELS: readonly string[] = [
  'antigravity-runtime:status',
  'codex-login:cancel',
  'codex-login:retry-verification',
  'copilot-connection:account',
  'copilot-connection:cancel',
  'copilot-connection:change-account',
  'copilot-connection:connect',
  'copilot-connection:disconnect',
  'copilot-connection:status',
  'cursor-connection:account',
  'cursor-connection:cancel',
  'cursor-connection:disconnect',
  'cursor-connection:status',
  'opencode-connection:disconnect',
  'opencode-connection:status',
];

function isArchiveScheduleScopeId(value: unknown): boolean {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,255}$/.test(value);
}

function isBrowserOperationId(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    BROWSER_RECOVERY_OPERATION_ID_PATTERN.test(value)
  );
}

export function hasExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return (
    actual.length === expected.length &&
    actual.every((key, index) => key === expected[index])
  );
}

function isBoundedInteger(value: unknown, max: number): boolean {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= max
  );
}

function isSignInSessionId(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= BROWSER_SIGN_IN_SESSION_ID_MAX_LENGTH
  );
}

function isCursorSignInClient(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['signInLink']) &&
    value.signInLink === true
  );
}

export function browserCodexLoginStartAllowed(
  args: readonly unknown[],
): boolean {
  if (args.length !== 1) return false;
  const [request] = args;
  return (
    isRecord(request) &&
    hasExactKeys(request, ['confirmPause', 'method']) &&
    typeof request.confirmPause === 'boolean' &&
    request.method === 'chatgptDeviceCode'
  );
}

export function browserSignInStartAllowed(args: readonly unknown[]): boolean {
  if (args.length !== 1) return false;
  const [request] = args;
  if (
    !isRecord(request) ||
    !hasExactKeys(request, ['cols', 'provider', 'rows'])
  )
    return false;
  const providers: readonly unknown[] = BROWSER_SIGN_IN_PROVIDERS;
  return (
    providers.includes(request.provider) &&
    isBoundedInteger(request.cols, BROWSER_SIGN_IN_MAX_COLUMNS) &&
    isBoundedInteger(request.rows, BROWSER_SIGN_IN_MAX_ROWS)
  );
}

export function browserSignInWriteAllowed(args: readonly unknown[]): boolean {
  if (args.length !== 1) return false;
  const [request] = args;
  if (!isRecord(request) || !hasExactKeys(request, ['data', 'sessionId']))
    return false;
  const { data } = request;
  return (
    isSignInSessionId(request.sessionId) &&
    typeof data === 'string' &&
    data.endsWith('\r') &&
    isHarnessSignInCodeLine(data.slice(0, -1))
  );
}

export function browserSignInStopAllowed(args: readonly unknown[]): boolean {
  if (args.length !== 1) return false;
  const [request] = args;
  return (
    isRecord(request) &&
    hasExactKeys(request, ['sessionId']) &&
    isSignInSessionId(request.sessionId)
  );
}

function browserChatCommandAllowed(args: readonly unknown[]): boolean {
  const [envelope] = args;
  const command = isRecord(envelope) ? envelope.command : undefined;
  if (!isRecord(command)) return true;
  const written =
    command.type === 'chat.patch_tab_settings'
      ? command.patch
      : command.type === 'chat.create_tab'
        ? command.seedTab
        : undefined;
  return !(isRecord(written) && 'pendingSystemInstructions' in written);
}

export function browserInvocationAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  switch (channel) {
    case REMOTE_IPC_CHANNELS.chatCommand:
      return browserChatCommandAllowed(args);
    case REPOSITORY_OWNER_LOOKUP_CHANNEL:
      return browserRepositoryOwnerLookupAllowed(args);
    case REMOTE_IPC_CHANNELS.automationsListArchiveImpact: {
      const [target] = args;
      return (
        args.length === 1 &&
        isRecord(target) &&
        isArchiveScheduleScopeId(target.projectId) &&
        isArchiveScheduleScopeId(target.worktreeId) &&
        (hasExactKeys(target, ['projectId', 'worktreeId']) ||
          (hasExactKeys(target, ['projectId', 'worktreeId', 'chatIds']) &&
            Array.isArray(target.chatIds) &&
            target.chatIds.length > 0 &&
            target.chatIds.length <= ARCHIVE_SCHEDULE_IMPACT_MAX_CHAT_IDS &&
            target.chatIds.every(isArchiveScheduleScopeId)))
      );
    }
    case REMOTE_IPC_CHANNELS.organizationSuggestedBotsList:
      return (
        args.length === 1 &&
        RemoteSuggestedBotsRequestSchema.safeParse(args[0]).success
      );
    case REMOTE_IPC_CHANNELS.botsTriggersRead:
      return (
        args.length === 1 &&
        RemoteBotTriggersReadRequestSchema.safeParse(args[0]).success
      );
    case REMOTE_IPC_CHANNELS.botsSchedulesRead:
      return (
        args.length === 1 &&
        RemoteBotSchedulesReadRequestSchema.safeParse(args[0]).success
      );
    case REMOTE_IPC_CHANNELS.botWorkRead:
      return (
        args.length === 1 &&
        RemoteBotWorkReadRequestSchema.safeParse(args[0]).success
      );
    case REMOTE_IPC_CHANNELS.botModeRead:
      return (
        args.length === 1 &&
        RemoteBotModeReadRequestSchema.safeParse(args[0]).success
      );
    case REMOTE_IPC_CHANNELS.botSignInsRead:
      return (
        args.length === 1 &&
        RemoteBotSignInsReadRequestSchema.safeParse(args[0]).success
      );
    case REMOTE_IPC_CHANNELS.botSignInsAnswer:
      return (
        args.length === 1 &&
        RemoteBotSignInsAnswerRequestSchema.safeParse(args[0]).success
      );
    case REMOTE_IPC_CHANNELS.slackInterestListTerms:
      return (
        args.length === 1 &&
        SlackInterestTermsListRequestSchema.safeParse(args[0]).success
      );
    case REMOTE_IPC_CHANNELS.slackInterestRemoveTerm:
      return (
        args.length === 1 &&
        SlackInterestTermRemoveRequestSchema.safeParse(args[0]).success
      );
    case REMOTE_IPC_CHANNELS.activityReadChatWorkflowRun: {
      const [request] = args;
      return (
        args.length === 1 &&
        isRecord(request) &&
        hasExactKeys(request, ['projectId', 'worktreeId', 'chatId', 'runId']) &&
        isArchiveScheduleScopeId(request.projectId) &&
        isArchiveScheduleScopeId(request.worktreeId) &&
        isArchiveScheduleScopeId(request.chatId) &&
        typeof request.runId === 'string' &&
        /^wf_[A-Za-z0-9_-]{1,128}$/.test(request.runId)
      );
    }
    case REMOTE_IPC_CHANNELS.activityReadChatWorkflowAgentTranscript: {
      const [request] = args;
      return (
        args.length === 1 &&
        isRecord(request) &&
        hasExactKeys(request, [
          'projectId',
          'worktreeId',
          'chatId',
          'runId',
          'agentId',
        ]) &&
        isArchiveScheduleScopeId(request.projectId) &&
        isArchiveScheduleScopeId(request.worktreeId) &&
        isArchiveScheduleScopeId(request.chatId) &&
        typeof request.runId === 'string' &&
        /^wf_[A-Za-z0-9_-]{1,128}$/.test(request.runId) &&
        typeof request.agentId === 'string' &&
        /^[A-Za-z0-9_-]{1,128}$/.test(request.agentId)
      );
    }
    case REMOTE_IPC_CHANNELS.installedItemsListStatus:
      return ListInstalledItemStatusArgsSchema.safeParse(args).success;
    case INSTALLED_ITEMS_SET_STATUS_CHANNEL:
    case INSTALLED_ITEMS_UNINSTALL_CHANNEL:
      return args.length === 1;
    case PLUGINS_INSTALL_PLUGIN_CHANNEL:
      return browserPluginInstallAllowed(args);
    case PLUGINS_INSTALL_BUILT_IN_PLUGIN_CHANNEL:
      return browserBuiltInPluginInstallAllowed(args);
    case WORKTREE_DISCARD_DESCRIBE_CHANNEL:
      return browserWorktreeDiscardDescribeAllowed(args);
    case WORKTREE_RECOVERY_SET_ASIDE_CHANNEL:
      return browserWorktreeRecoverySetAsideAllowed(args);
    case WORKSPACE_DELETE_CHANNEL:
    case PROJECT_DELETE_CHANNEL:
      return browserWorkspaceDeleteAllowed(args);
    case CODEX_LOGIN_START_CHANNEL:
      return browserCodexLoginStartAllowed(args);
    case AUTH_TERMINAL_START_CHANNEL:
      return browserSignInStartAllowed(args);
    case AUTH_TERMINAL_WRITE_CHANNEL:
      return browserSignInWriteAllowed(args);
    case AUTH_TERMINAL_STOP_CHANNEL:
      return browserSignInStopAllowed(args);
    case CURSOR_CONNECT_CHANNEL:
      return args.length === 1 && isCursorSignInClient(args[0]);
    case CURSOR_CHANGE_ACCOUNT_CHANNEL:
      return (
        args.length === 2 &&
        (args[0] === 'change' || args[0] === 'sign-in') &&
        isCursorSignInClient(args[1])
      );
    case ANTIGRAVITY_INSTALL_CHANNEL:
    case ANTIGRAVITY_CANCEL_CHANNEL:
      return args.length === 1 && isBrowserOperationId(args[0]);
    case OPENCODE_CONNECT_CHANNEL:
    case OPENCODE_CANCEL_CHANNEL:
      return (
        args.length === 0 ||
        (args.length === 1 && isBrowserOperationId(args[0]))
      );
    default:
      if (HARNESS_NO_ARGUMENT_CHANNELS.includes(channel))
        return args.length === 0;
      if (PROVIDER_AUTH_STATUS_CHANNELS.includes(channel))
        return (
          args.length === 0 ||
          (args.length === 1 &&
            isRecord(args[0]) &&
            hasOnlyKeys(args[0], ['forceRefresh']) &&
            (args[0].forceRefresh === undefined ||
              typeof args[0].forceRefresh === 'boolean'))
        );
      return true;
  }
}
