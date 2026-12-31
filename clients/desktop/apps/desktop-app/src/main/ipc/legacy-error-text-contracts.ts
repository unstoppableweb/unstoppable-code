import { isCopilotVaultRefusal } from '@canopy/desktop-shared/lib/copilot-vault-refusals';
import { LEGACY_LINEAR_SEARCH_FAILURE_TEXT } from '@canopy/protocol/issue-trackers';

const COPILOT_REFUSAL_CHANNEL =
  /^(?:copilot-connection:(?:account|change-account|connect|disconnect|models|status)|chat:(?:send-message|resume|continue).*)$/;
const COPILOT_REFUSAL_NAME = 'CopilotVaultUnavailableError: ';

const LINEAR_SEARCH_CHANNEL = /^settings:search-linear-issues$/;
const LINEAR_SEARCH_FAILURES: ReadonlySet<string> = new Set(
  Object.values(LEGACY_LINEAR_SEARCH_FAILURE_TEXT).map(
    (text) => `Error: ${text}`,
  ),
);

const namedContracts: readonly { channel: RegExp; name: RegExp }[] = [
  {
    channel: /^feedback:(?:report-submit|submit)$/,
    name: /^(?:FeedbackOutcomeUnknownError|FeedbackSubmissionConflictError):/,
  },
  {
    channel: /^feedback:diagnostics-prepare$/,
    name: /^FeedbackArchiveSizeLimitError:/,
  },
  {
    channel: /^file:save-content$/,
    name: /^(?:FileSaveConflictError|FileSaveValidationError|FileSaveOperationalError):/,
  },
  {
    channel: /^file:save-content$/,
    name: /^(?:FileNameConflictError|FileSaveUnsupportedError):/,
  },
  { channel: /^workspace:/, name: /^W5CommitRefusedError:/ },
  {
    channel: /^(?:project|workspace):delete$/,
    name: /^(?:WorkspaceDeletionRefusedError|WorktreeArchiveRefusedError):/,
  },
  {
    channel: /^(?:home|github|workspace|worktree):/,
    name: /^GitHubAuthFailureError:/,
  },
  {
    channel: /^copilot-connection:models$/,
    name: /^(?:CopilotPolicyError|CopilotSignInExpiredError):/,
  },
  {
    channel: /^chat:(?:send-message|resume|continue)/,
    name: /^(?:OllamaServerUnavailableError|ResourceGuardError):/,
  },
  {
    channel: /^chat:send-message$/,
    name: /^TurnWorkerUnavailableError:/,
  },
  {
    channel: /^file:read-document-bytes$/,
    name: /^(?:SecretViewUnavailableError|SecretViewHiddenError):/,
  },
  {
    channel: /^browser:/,
    name: /^BrowserReadTargetError\[(?:target_not_found|target_stale|target_ambiguous|frame_unavailable|invalid_locator)\]:/,
  },
];

const plainContracts: readonly { channel: RegExp; text: RegExp }[] = [
  {
    channel:
      /^feedback:(?:report-submit|submit|diagnostics-(?:prepare|read|save))$/,
    text: /^Error: (?:Diagnostics expired or are unavailable\. Prepare a new preview\.|Report context changed\. Prepare a new diagnostics preview\.|Account changed\. (?:Prepare diagnostics again|Reopen the report)\.)$/,
  },
  {
    channel: /^pipelines:(?:retry-matrix-job|cancel-matrix-variant)$/,
    text: /^Error: (?:\[matrix\/[a-z-]+\] |Couldn't confirm whether the workflow run changed\. Check the run, then try again\.$)/,
  },
  {
    channel: /^skills:write-raw$/,
    text: /^Error: Skill unavailable \((?:replacement-unsupported|invalid-replacement|review-required|missing-copy|local-conflict|source-conflict|recovery-required)\)\. /,
  },
  {
    channel: /^mcp-servers:start-oauth-login$/,
    text: /^Error: OAuth delegated endpoints are not trusted for this protected resource\.$/,
  },
  {
    channel: /^/,
    text: /^(?:Error|ResourceContextUnavailableError): (?:resource|workflow|pipeline|skill|agent|automation|collection|plugin) unavailable \([a-z-]+\)\.?$/i,
  },
  {
    channel: /^activity:stop-bg-process$/,
    text: /status:\s*[a-z_]+|no active session|not running|unknown task|no such task/i,
  },
  {
    channel: /^mcp-servers:list-account-upstream-tools$/,
    text: /^Error: mcp_reauth_required$/,
  },
  {
    channel: /^script-actions:/,
    text: /^ScriptActionsError: .*(?:stale|definition changed)/i,
  },
  {
    channel: /^local-memory:(?:update|delete)-(?:item|file)$/,
    text: /^(?:LocalMemory[A-Za-z]*Error: .*(?:too large to sync|conflict|changed|revision)|(?:MemoryRevisionConflictError|CanopyOperationError|Error): Memory changed since you opened it\.)/i,
  },
  {
    channel: /^workspace:add-from-remote$/,
    text: /^Error: (?:This (?:change|request) was saved but did not finish and needs recovery\.|An earlier attempt of this request was interrupted and needs recovery\.)$/,
  },
  {
    channel: /^terminal:(?:spawn|restore)$/,
    text: /^(?:(?:Error|[A-Za-z]+Error): )?Terminal shell unavailable: /,
  },
  { channel: /^skills:update$/, text: /no longer found in source/i },
  { channel: /^repo-rules:apply$/, text: /scan again/i },
  {
    channel: /^(?:skills|collections|agents|automations|pipelines):shared[-:]/,
    text: /(?:\b[45]\d\d\b|econnrefused|enotfound|etimedout|network|fetch failed|timeout|does not support.*-crud-v1)/i,
  },
  {
    channel: /^github:list-user-repos$/,
    text: /rate limit|429|too many requests|auth|token|credential|connect|401|sign in|log in|404|not found|access denied|forbidden/i,
  },
  {
    channel: LINEAR_SEARCH_CHANNEL,
    text: /connect|auth|credential|token/i,
  },
  {
    channel: /^cursor-connection:(?:connect|change-account)$/,
    text: /^Error: Update the app on the computer you are using to sign in to Cursor from it\.$/,
  },
  {
    channel: /^mcp-servers:start-oauth-login$/,
    text: /^Error: (?:This server's address includes credentials; sign in on that computer|This server is already signed in on that computer\. To sign in again, clear its sign-in first or do it on that computer)\.$/,
  },
  {
    channel: /^remote-control:invoke$/,
    text: /^Error: Update that computer to sign in from here\.$/,
  },
  {
    channel:
      /^(?:auth-terminal:start|opencode-connection:(?:connect|disconnect))$/,
    text: /^Error: A sign-in is already running on the computer\.$/,
  },
  {
    channel: /^auth-terminal:start$/,
    text: /^Error: OpenCode setup is already running\.$/,
  },
  {
    channel: /^chat:send-message$/,
    text: /^Error: The agent that sent this message can no longer reach this chat\.$/,
  },
  {
    channel: /^chat:send-message$/,
    text: /^Error: This Bot is still replying\. Send your message when it finishes\.$/,
  },
  {
    channel: /^chat:(?:send-message|resume)/,
    text: /\bno rollout found for thread id\b/i,
  },
  {
    channel: /^voice:(?:start|request-system-access)$/,
    text: /microphone.*(?:denied|refused|not allowed|blocked)|permission denied|not allowed|it needs avx|isn't included in this build|download the speech model/i,
  },
];

export function preservesLegacyErrorText(
  channel: string,
  legacy: string,
): boolean {
  return (
    namedContracts.some(
      (entry): boolean =>
        entry.channel.test(channel) && entry.name.test(legacy),
    ) ||
    plainContracts.some(
      (entry): boolean =>
        entry.channel.test(channel) && entry.text.test(legacy),
    ) ||
    (LINEAR_SEARCH_CHANNEL.test(channel) &&
      LINEAR_SEARCH_FAILURES.has(legacy)) ||
    (COPILOT_REFUSAL_CHANNEL.test(channel) &&
      legacy.startsWith(COPILOT_REFUSAL_NAME) &&
      isCopilotVaultRefusal(legacy.slice(COPILOT_REFUSAL_NAME.length)))
  );
}
