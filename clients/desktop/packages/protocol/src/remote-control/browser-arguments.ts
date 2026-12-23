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
import {
  BROWSER_SIGN_IN_MAX_COLUMNS,
  BROWSER_SIGN_IN_MAX_ROWS,
  BROWSER_SIGN_IN_PROVIDERS,
  BROWSER_SIGN_IN_SESSION_ID_MAX_LENGTH,
  isHarnessSignInCodeLine,
} from './harness-setup';

/**
 * Argument policies the host applies to browser controllers on top of the
 * channel allowlist. A browser reaches these channels only with the
 * arguments the portable adapter sends; the web golden asserts the adapter
 * never sends anything else.
 *
 * - Repository owner lookup (CAN-7433): exactly `{ remoteUrl }`.
 * - Worktree discard description (CAN-7443, CAN-7444): `recovery` only on
 *   the first argument, as exactly the recovery request the adapter sends.
 * - Archive record Set aside (CAN-7014): exactly one reviewed target with
 *   project ID, operation UUID and revision, without filesystem addressing.
 * - Project and workspace deletion (CAN-7443, CAN-7444):
 *   `discardPendingRecovery` only on the first argument, as a bounded list of
 *   exactly `{ operationId, confirmation }` entries. The computer compares it
 *   with its own fresh description and refuses any difference.
 *
 * Browser arguments must match the named channel's exact shape. Installed
 * item status shares its strict schema with the IPC handler.
 * This module cannot import `channels.ts`, which re-exports it.
 */

const REPOSITORY_OWNER_LOOKUP_CHANNEL = 'org-projects:find-repository-owner';
const INSTALLED_ITEMS_SET_STATUS_CHANNEL = 'installed-items:set-status';
const INSTALLED_ITEMS_UNINSTALL_CHANNEL = 'installed-items:uninstall';
const PLUGINS_INSTALL_PLUGIN_CHANNEL = 'plugins:install-plugin';
const PLUGINS_INSTALL_BUILT_IN_PLUGIN_CHANNEL =
  'plugins:install-built-in-plugin';

/**
 * Longest marketplace or plugin name a browser may send to a plugin install.
 * Both are lookup keys into the computer's own marketplace records.
 */
export const BROWSER_PLUGIN_INSTALL_NAME_MAX_LENGTH = 256;
const WORKTREE_DISCARD_DESCRIBE_CHANNEL = 'worktree:discard-describe';
const WORKTREE_RECOVERY_SET_ASIDE_CHANNEL = 'worktree:recovery-set-aside';
const WORKSPACE_DELETE_CHANNEL = 'workspace:delete';
const PROJECT_DELETE_CHANNEL = 'project:delete';

/**
 * Longest `remoteUrl` a browser may send to the repository owner lookup: the
 * handler's own clone URL limit.
 */
export const BROWSER_REPOSITORY_OWNER_URL_MAX_LENGTH =
  ORG_REPOSITORY_OWNER_URL_MAX_LENGTH;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Exactly one argument, an object whose only own key is `remoteUrl`: a
 * non-blank string of at most {@link BROWSER_REPOSITORY_OWNER_URL_MAX_LENGTH}
 * characters. The handler also accepts `{ path }`, which resolves a host
 * folder and reads its Git origin; a browser never reaches that form.
 */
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

/**
 * Exactly `(marketplaceId, pluginName, '')` (CAN-7442). The empty source URL
 * asks the computer to install from the source it has stored for that
 * plugin; a browser never names a source, so any other URL is refused here.
 */
export function browserPluginInstallAllowed(args: readonly unknown[]): boolean {
  if (args.length !== 3) return false;
  const [marketplaceId, pluginName, sourceUrl] = args;
  return (
    isInstallName(marketplaceId) &&
    isInstallName(pluginName) &&
    sourceUrl === ''
  );
}

/**
 * Exactly one `{ marketplaceId, pluginName, providers }` object with no other
 * key, and one or both known providers, each once (CAN-7442). The handler's
 * own marketplace check refuses anything but the built-in or curated one.
 */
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

/**
 * Whether any argument after the first is a record with `key` as an own key,
 * whatever its value (`undefined` included). Nested objects are not searched;
 * `null`, arrays, strings and numbers never match.
 */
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

/** The UUID form the handler's `operationId` schema accepts. */
const BROWSER_RECOVERY_OPERATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Exactly the reviewed target the adapter sends; no filesystem addressing. */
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

/**
 * A worktree recovery request, key for key: `intent` (`archive` or
 * `delete`) and `expectedCreatedAt` (a non-empty string or `null`) are
 * required, `operationId` is an optional UUID, and no other key appears.
 */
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

/**
 * `worktree:discard-describe` with `recovery` only as an own key of the first
 * argument, and only as exactly the recovery request the adapter sends for a
 * target with settled worktree recovery (CAN-7444). A `recovery` key on any
 * later argument is refused; nested objects are not searched, as the handler
 * reads only the first argument's own `recovery`.
 */
export function browserWorktreeDiscardDescribeAllowed(
  args: readonly unknown[],
): boolean {
  if (someLaterArgumentHasOwnKey(args, 'recovery')) return false;
  const [request] = args;
  if (!isRecord(request) || !hasOwn(request, 'recovery')) return true;
  return isBrowserWorktreeRecoveryRequest(request.recovery);
}

/**
 * Most pending recoveries a browser may confirm discarding in one deletion.
 * The handler has no bound of its own; it compares the list with its fresh
 * description, so a longer list is refused there anyway.
 */
export const BROWSER_PENDING_RECOVERY_MAX_ENTRIES = 256;
/**
 * Longest `operationId` or `confirmation` a browser may send: the computer's
 * own values are a UUID and a SHA-256 hex digest.
 */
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

/**
 * `workspace:delete` and `project:delete` with `discardPendingRecovery` only
 * as an own key of the first argument, and only as an array of at most
 * {@link BROWSER_PENDING_RECOVERY_MAX_ENTRIES} exact
 * `{ operationId, confirmation }` entries (CAN-7444). An empty list is
 * accepted: the handler treats it as confirming no pending recovery, and
 * refuses it when any is pending. The key on a later argument is refused.
 * `supersedeInterruptedDeletion` is accepted.
 */
export function browserWorkspaceDeleteAllowed(
  args: readonly unknown[],
): boolean {
  if (someLaterArgumentHasOwnKey(args, 'discardPendingRecovery')) return false;
  const [request] = args;
  if (!isRecord(request) || !hasOwn(request, 'discardPendingRecovery'))
    return true;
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
/** Harness setup channels a browser calls with no argument at all. */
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

/** Archive targets include local workspace slugs and legacy chat IDs. */
function isArchiveScheduleScopeId(value: unknown): boolean {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,255}$/.test(value);
}

/** A client operation id: what the adapter sends is a UUID. */
function isBrowserOperationId(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    BROWSER_RECOVERY_OPERATION_ID_PATTERN.test(value)
  );
}

/**
 * Whether `value`'s own keys are exactly `keys`. Exported so the browser
 * allowlist golden can pin it: a key containing a comma never stands in for
 * two (CAN-6718 review).
 */
export function hasExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  // Element by element: a joined list would let `{ "cols,provider": … }`
  // stand in for two keys.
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

/**
 * Exactly `{ signInLink: true }`: the browser shows Cursor's sign-in link
 * itself, so the computer never opens its own browser for it.
 */
function isCursorSignInClient(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['signInLink']) &&
    value.signInLink === true
  );
}

/**
 * `codex-login:start` as exactly `{ confirmPause, method:
 * 'chatgptDeviceCode' }`. The browser method runs a callback on the computer
 * and its URL carries the attempt's PKCE state, so a browser never starts it;
 * the host's own owner check refuses it from any bridge too.
 */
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

/**
 * `auth-terminal:start` as exactly `{ provider, cols, rows }`, for one of the
 * {@link BROWSER_SIGN_IN_PROVIDERS} and a bounded size. Each provider maps to
 * one fixed command on the computer; `github` and `codex` are refused.
 */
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

/**
 * `auth-terminal:write` as exactly `{ sessionId, data }`, where `data` is one
 * code line followed by Enter (`\r`): the line itself passes
 * {@link isHarnessSignInCodeLine}, so it carries no escape sequence, no
 * terminal signal such as Ctrl-C and no second line. Keystroke-by-keystroke
 * terminal input is not a browser's to send.
 */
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

/** `auth-terminal:stop` as exactly `{ sessionId }`. */
export function browserSignInStopAllowed(args: readonly unknown[]): boolean {
  if (args.length !== 1) return false;
  const [request] = args;
  return (
    isRecord(request) &&
    hasExactKeys(request, ['sessionId']) &&
    isSignInSessionId(request.sessionId)
  );
}

/**
 * A browser never writes a chat's pending system instructions, in a settings
 * patch or a new tab's seed: another device's send carries only the ones
 * this computer stored (CAN-9188, CAN-9213). Its own web chat never sets them.
 */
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

/**
 * Whether a browser controller may invoke `channel` with `args`, beyond the
 * allowlist. Channels without a policy here pass. The installed-item status
 * read takes no argument, and each installed-item change exactly one request,
 * which the handler parses strictly.
 *
 * Harness setup (gap 1 of CAN-6718): status, connect, cancel, disconnect and
 * account calls take no argument, except Cursor's connect, which takes
 * exactly `{ signInLink: true }`; Cursor's account change takes exactly
 * `'change'` or `'sign-in'`, then `{ signInLink: true }`; the Antigravity install and cancel exactly one
 * operation id, and OpenCode's connect and cancel at most one; the auth
 * status reads at most `{ forceRefresh }`; and the sign-in channels take the
 * exact shapes above.
 */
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
        // A whole task (a bulk removal), or some of its chats (a tab close).
        (hasExactKeys(target, ['projectId', 'worktreeId']) ||
          (hasExactKeys(target, ['projectId', 'worktreeId', 'chatIds']) &&
            Array.isArray(target.chatIds) &&
            target.chatIds.length > 0 &&
            target.chatIds.length <= ARCHIVE_SCHEDULE_IMPACT_MAX_CHAT_IDS &&
            target.chatIds.every(isArchiveScheduleScopeId)))
      );
    }
    case REMOTE_IPC_CHANNELS.organizationSuggestedBotsList:
      // The suggested Bots (CAN-9877): the organization and account only.
      return (
        args.length === 1 &&
        RemoteSuggestedBotsRequestSchema.safeParse(args[0]).success
      );
    case REMOTE_IPC_CHANNELS.botsTriggersRead:
      // A custom Bot's triggers (CAN-10466): the Bot's id only.
      return (
        args.length === 1 &&
        RemoteBotTriggersReadRequestSchema.safeParse(args[0]).success
      );
    case REMOTE_IPC_CHANNELS.botsSchedulesRead:
      // A custom Bot's schedules (CAN-10512): the Bot's id only.
      return (
        args.length === 1 &&
        RemoteBotSchedulesReadRequestSchema.safeParse(args[0]).success
      );
    case REMOTE_IPC_CHANNELS.botWorkRead:
      // A Bot's work record (Bot work): the Bot's id only.
      return (
        args.length === 1 &&
        RemoteBotWorkReadRequestSchema.safeParse(args[0]).success
      );
    case REMOTE_IPC_CHANNELS.slackInterestListTerms:
      // An agent's Slack interest terms (CAN-9847): the agent only.
      return (
        args.length === 1 &&
        SlackInterestTermsListRequestSchema.safeParse(args[0]).success
      );
    case REMOTE_IPC_CHANNELS.slackInterestRemoveTerm:
      // The removal of one listed term: the agent and the term's text.
      return (
        args.length === 1 &&
        SlackInterestTermRemoveRequestSchema.safeParse(args[0]).success
      );
    case REMOTE_IPC_CHANNELS.activityReadChatWorkflowRun: {
      // A chat's workflow run (CAN-9286): the chat's ids and a `wf_` run id,
      // which the host looks up in that chat's own launch receipt.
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
      // An agent's transcript in that run (CAN-9286): the same ids plus the
      // agent's id, never a path.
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
