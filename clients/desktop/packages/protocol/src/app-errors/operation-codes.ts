import type { AppErrorCode } from './catalog';
import type { IpcOperationFailure } from './ipc-rejection';
import type { CanopyErrorKind } from '../canopy-core/errors';
import type { McpRefRewriteCode } from '../canopy-core/core/catalog-mcp-ref-rewrite';

export interface OperationCodePresentation {
  readonly status: CanopyErrorKind;
  readonly effects: 'none' | 'unknown';
  readonly retry:
    | 'never'
    | 'same_request'
    | 'same_idempotency_key'
    | 'after_refresh';
  readonly appErrorCode: AppErrorCode;
}

type McpRefRewriteOperationCode = `core.catalog.mcpServer.${McpRefRewriteCode}`;

const MCP_REF_REWRITE_PRESENTATIONS: Readonly<
  Record<McpRefRewriteOperationCode, OperationCodePresentation>
> = Object.freeze({
  'core.catalog.mcpServer.invalidRef': {
    status: 'invalid_argument',
    effects: 'none',
    retry: 'never',
    appErrorCode: 'app.unexpected',
  },
  'core.catalog.mcpServer.retireNotRewritten': {
    status: 'invalid_argument',
    effects: 'none',
    retry: 'never',
    appErrorCode: 'app.unexpected',
  },
  'core.catalog.mcpServer.removalRefused': {
    status: 'invalid_argument',
    effects: 'none',
    retry: 'never',
    appErrorCode: 'external.mcp_server_removal_refused',
  },
  'core.catalog.mcpServer.rewriteIncomplete': {
    status: 'unavailable',
    effects: 'unknown',
    retry: 'never',
    appErrorCode: 'external.mcp_refs_move_incomplete',
  },
  'core.catalog.mcpServer.rewriteFailed': {
    status: 'unavailable',
    effects: 'unknown',
    retry: 'never',
    appErrorCode: 'external.mcp_refs_move_incomplete',
  },
  'core.catalog.mcpServer.retirementFailed': {
    status: 'unavailable',
    effects: 'unknown',
    retry: 'never',
    appErrorCode: 'external.mcp_server_retirement_incomplete',
  },
  'core.catalog.mcpServer.deleteIncomplete': {
    status: 'unavailable',
    effects: 'unknown',
    retry: 'never',
    appErrorCode: 'external.mcp_server_delete_incomplete',
  },
  'core.catalog.mcpServer.signInNotCleared': {
    status: 'unavailable',
    effects: 'unknown',
    retry: 'never',
    appErrorCode: 'external.mcp_server_sign_in_not_cleared',
  },
});

const ANNOTATION_PRESENTATIONS: Readonly<
  Record<'core.annotation.hostFile', OperationCodePresentation>
> = Object.freeze({
  'core.annotation.hostFile': {
    status: 'failed_precondition',
    effects: 'unknown',
    retry: 'never',
    appErrorCode: 'external.file_comment_unchangeable',
  },
});

const MCP_ACCOUNT_PROBE_PRESENTATIONS: Readonly<
  Record<
    'core.catalog.mcpServer.accountSignInRequired',
    OperationCodePresentation
  >
> = Object.freeze({
  'core.catalog.mcpServer.accountSignInRequired': {
    status: 'failed_precondition',
    effects: 'unknown',
    retry: 'never',
    appErrorCode: 'external.sign_in_required',
  },
});

const MCP_SERVER_SECRETS_PRESENTATION: OperationCodePresentation = {
  status: 'unavailable',
  effects: 'unknown',
  retry: 'never',
  appErrorCode: 'external.credential_store_unavailable',
};
const MCP_SERVER_SECRETS_PRESENTATIONS: Readonly<
  Record<
    | 'core.catalog.mcpServer.serverSecretsUnavailable'
    | 'core.integration.mcpOAuth.serverSecretsUnavailable',
    OperationCodePresentation
  >
> = Object.freeze({
  'core.catalog.mcpServer.serverSecretsUnavailable':
    MCP_SERVER_SECRETS_PRESENTATION,
  'core.integration.mcpOAuth.serverSecretsUnavailable':
    MCP_SERVER_SECRETS_PRESENTATION,
});

const MCP_SIGN_IN_TOKEN_STORE_PRESENTATIONS: Readonly<
  Record<
    'core.integration.mcpOAuth.tokenStoreUnavailable',
    OperationCodePresentation
  >
> = Object.freeze({
  'core.integration.mcpOAuth.tokenStoreUnavailable': {
    status: 'unavailable',
    effects: 'unknown',
    retry: 'same_request',
    appErrorCode: 'external.service_unavailable',
  },
});

const daemonOutage = (
  retry: OperationCodePresentation['retry'],
  effects: OperationCodePresentation['effects'] = 'none',
): OperationCodePresentation => ({
  status: 'unavailable',
  effects,
  retry,
  appErrorCode: 'external.background_service_unavailable',
});

const DAEMON_OUTAGE_PRESENTATIONS: Readonly<
  Record<
    | 'core.worktree.branchRename.daemonUnavailable'
    | 'core.worktree.create.daemonUnavailable'
    | 'core.worktree.repair.daemonUnavailable'
    | 'core.workspace.metadata.daemonUnavailable'
    | 'core.panelLayout.daemonUnavailable'
    | 'core.scriptActions.unavailable'
    | 'core.worktree.settings.daemonUnavailable'
    | 'worker.terminal.daemonUnavailable'
    | 'worker.terminal.daemonOutcomeUnknown'
    | 'worker.pipeline.daemonUnavailable'
    | 'worker.filesystem.daemonUnavailable'
    | 'core.pullRequest.write.daemonUnavailable'
    | 'core.pullRequest.lifecycleWrite.daemonUnavailable'
    | 'worker.script.read.daemonUnavailable'
    | 'core.script.definition.daemonUnavailable'
    | 'worker.agent.providerUsage.daemonUnavailable'
    | 'worker.agent.providerUsageUnavailable'
    | 'worker.agent.providerUsageStale',
    OperationCodePresentation
  >
> = Object.freeze({
  'core.worktree.branchRename.daemonUnavailable': daemonOutage(
    'same_idempotency_key',
  ),
  'core.worktree.create.daemonUnavailable': daemonOutage(
    'same_idempotency_key',
  ),
  'core.worktree.repair.daemonUnavailable': daemonOutage('same_request'),
  'core.workspace.metadata.daemonUnavailable': daemonOutage(
    'same_idempotency_key',
  ),
  'core.panelLayout.daemonUnavailable': daemonOutage('same_request', 'unknown'),
  'core.scriptActions.unavailable': daemonOutage('same_request', 'unknown'),
  'core.worktree.settings.daemonUnavailable': daemonOutage('same_request'),
  'worker.terminal.daemonUnavailable': daemonOutage('same_request'),
  'worker.terminal.daemonOutcomeUnknown': daemonOutage('never', 'unknown'),
  'worker.pipeline.daemonUnavailable': daemonOutage('same_request'),
  'worker.filesystem.daemonUnavailable': daemonOutage('same_request'),
  'core.pullRequest.write.daemonUnavailable': daemonOutage('same_request'),
  'core.pullRequest.lifecycleWrite.daemonUnavailable': daemonOutage(
    'same_idempotency_key',
  ),
  'worker.script.read.daemonUnavailable': daemonOutage(
    'same_request',
    'unknown',
  ),
  'core.script.definition.daemonUnavailable': daemonOutage(
    'same_request',
    'unknown',
  ),
  'worker.agent.providerUsage.daemonUnavailable': daemonOutage(
    'same_request',
    'unknown',
  ),
  'worker.agent.providerUsageUnavailable': daemonOutage('never', 'unknown'),
  'worker.agent.providerUsageStale': daemonOutage('never', 'unknown'),
});

export const OPERATION_CODE_PRESENTATIONS: ReadonlyMap<
  string,
  OperationCodePresentation
> = new Map([
  ...Object.entries(MCP_REF_REWRITE_PRESENTATIONS),
  ...Object.entries(ANNOTATION_PRESENTATIONS),
  ...Object.entries(MCP_ACCOUNT_PROBE_PRESENTATIONS),
  ...Object.entries(MCP_SERVER_SECRETS_PRESENTATIONS),
  ...Object.entries(MCP_SIGN_IN_TOKEN_STORE_PRESENTATIONS),
  ...Object.entries(DAEMON_OUTAGE_PRESENTATIONS),
  [
    'core.workspace.metadata.outcomeUnknown',
    {
      status: 'unavailable',
      effects: 'unknown',
      retry: 'after_refresh',
      appErrorCode: 'external.project_change_maybe_saved',
    },
  ],
  [
    'core.workspace.outcomeExpired',
    {
      status: 'failed_precondition',
      effects: 'unknown',
      retry: 'after_refresh',
      appErrorCode: 'external.project_change_maybe_saved',
    },
  ],
  [
    'core.worktree.branchRename.outcomeUnknown',
    {
      status: 'unavailable',
      effects: 'unknown',
      retry: 'same_idempotency_key',
      appErrorCode: 'external.worktree_branch_rename_maybe_done',
    },
  ],
  [
    'core.worktree.create.outcomeUnknown',
    {
      status: 'unavailable',
      effects: 'unknown',
      retry: 'same_idempotency_key',
      appErrorCode: 'external.project_change_maybe_saved',
    },
  ],
  [
    'core.worktree.repair.outcomeUnknown',
    {
      status: 'unavailable',
      effects: 'unknown',
      retry: 'after_refresh',
      appErrorCode: 'external.project_change_maybe_saved',
    },
  ],
  [
    'core.worktree.originUnchecked',
    {
      status: 'failed_precondition',
      effects: 'unknown',
      retry: 'never',
      appErrorCode: 'external.worktree_origin_unchecked',
    },
  ],
  [
    'core.workspace.metadata.daemonUnserved',
    {
      status: 'capability_unavailable',
      effects: 'none',
      retry: 'never',
      appErrorCode: 'external.background_service_unavailable',
    },
  ],
  [
    'core.workspace.combine.chatsUnserved',
    {
      status: 'capability_unavailable',
      effects: 'none',
      retry: 'never',
      appErrorCode: 'external.worktree_combine_unavailable',
    },
  ],
  [
    'core.chat.settings.unread',
    {
      status: 'capability_unavailable',
      effects: 'unknown',
      retry: 'never',
      appErrorCode: 'external.chat_unread',
    },
  ],
  [
    'core.chat.send.historyOwed',
    {
      status: 'capability_unavailable',
      effects: 'none',
      retry: 'never',
      appErrorCode: 'external.chat_history_owed',
    },
  ],
  [
    'core.chat.send.historyOwedUntilBack',
    {
      status: 'capability_unavailable',
      effects: 'none',
      retry: 'never',
      appErrorCode: 'external.chat_history_owed_until_back',
    },
  ],
  [
    'core.chat.plugins.unread',
    {
      status: 'capability_unavailable',
      effects: 'none',
      retry: 'never',
      appErrorCode: 'external.chat_plugins_unread',
    },
  ],
  [
    'core.workspace.combine.messageQueued',
    {
      status: 'failed_precondition',
      effects: 'unknown',
      retry: 'never',
      appErrorCode: 'external.worktree_message_queued',
    },
  ],
  [
    'core.workspace.worktree.chatsUnchecked',
    {
      status: 'unavailable',
      effects: 'unknown',
      retry: 'never',
      appErrorCode: 'external.worktree_chats_unchecked',
    },
  ],
  [
    'core.workspace.split.messageQueued',
    {
      status: 'failed_precondition',
      effects: 'unknown',
      retry: 'never',
      appErrorCode: 'external.worktree_message_queued',
    },
  ],
  [
    'core.config.conditionalSaveUnsent',
    {
      status: 'unavailable',
      effects: 'none',
      retry: 'never',
      appErrorCode: 'external.preference_change_unsent',
    },
  ],
  [
    'worker.git.daemonUnavailable',
    {
      status: 'unavailable',
      effects: 'none',
      retry: 'same_request',
      appErrorCode: 'external.service_unavailable',
    },
  ],
  ['worker.git.write.daemonUnavailable', daemonOutage('same_request')],
  ['core.config.gitExecutable.daemonUnavailable', daemonOutage('same_request')],
  [
    'core.config.gitExecutable.daemonOutcomeUnknown',
    daemonOutage('same_request', 'unknown'),
  ],
  [
    'core.config.gitExecutable.unavailable',
    {
      status: 'unavailable',
      effects: 'unknown',
      retry: 'same_request',
      appErrorCode: 'external.service_unavailable',
    },
  ],
  [
    'core.config.providerCarryover.daemonUnavailable',
    daemonOutage('same_request'),
  ],
  ['core.config.providerCarryover.unavailable', daemonOutage('same_request')],
  [
    'worker.git.keyedWrite.daemonUnavailable',
    daemonOutage('same_idempotency_key'),
  ],
  ['worker.git.checkoutWrite.restoreUnserved', daemonOutage('never')],
  [
    'core.workspace.localRepository.daemonUnavailable',
    {
      status: 'unavailable',
      effects: 'none',
      retry: 'same_request',
      appErrorCode: 'external.service_unavailable',
    },
  ],
  [
    'core.workspace.localRepository.checkFailed',
    {
      status: 'unavailable',
      effects: 'none',
      retry: 'same_request',
      appErrorCode: 'external.service_unavailable',
    },
  ],
  [
    'worker.git.checkoutWrite.callerRefused',
    {
      status: 'permission_denied',
      effects: 'unknown',
      retry: 'never',
      appErrorCode: 'input.remote_sidebar_change_refused',
    },
  ],
  [
    'worker.filesystem.write.callerRefused',
    {
      status: 'permission_denied',
      effects: 'unknown',
      retry: 'never',
      appErrorCode: 'input.remote_sidebar_change_refused',
    },
  ],
  [
    'core.agentSharing.hostServiceUnavailable',
    {
      status: 'unavailable',
      effects: 'none',
      retry: 'same_request',
      appErrorCode: 'external.service_unavailable',
    },
  ],
  [
    'core.agentSharing.hostServiceUnavailableNotRetried',
    {
      status: 'unavailable',
      effects: 'none',
      retry: 'never',
      appErrorCode: 'external.service_unavailable',
    },
  ],
  [
    'core.agentSharing.hostServiceNotOffered',
    {
      status: 'capability_unavailable',
      effects: 'none',
      retry: 'never',
      appErrorCode: 'external.background_service_unavailable',
    },
  ],
  [
    'core.integration.notAuthenticated',
    {
      status: 'failed_precondition',
      effects: 'unknown',
      retry: 'never',
      appErrorCode: 'external.sign_in_required',
    },
  ],
  [
    'core.integration.issueTracker.unauthorized',
    {
      status: 'permission_denied',
      effects: 'unknown',
      retry: 'never',
      appErrorCode: 'external.sign_in_required',
    },
  ],
  [
    'core.integration.issueTracker.unreachable',
    {
      status: 'unavailable',
      effects: 'unknown',
      retry: 'same_request',
      appErrorCode: 'external.service_unavailable',
    },
  ],
  [
    'core.integration.issueTracker.rateLimited',
    {
      status: 'unavailable',
      effects: 'unknown',
      retry: 'same_request',
      appErrorCode: 'external.rate_limited',
    },
  ],
  [
    'core.workspace.localRepository.checkTimedOut',
    {
      status: 'deadline_exceeded',
      effects: 'none',
      retry: 'same_request',
      appErrorCode: 'external.service_unavailable',
    },
  ],
]);

export function operationFailurePresentation(
  failure: Pick<IpcOperationFailure, 'status' | 'code' | 'retry' | 'effects'>,
): OperationCodePresentation | undefined {
  if (failure.code === undefined) return undefined;
  const entry = OPERATION_CODE_PRESENTATIONS.get(failure.code);
  if (
    entry === undefined ||
    entry.status !== failure.status ||
    entry.retry !== failure.retry.kind ||
    (entry.effects === 'none' && failure.effects !== 'none')
  )
    return undefined;
  return entry;
}
