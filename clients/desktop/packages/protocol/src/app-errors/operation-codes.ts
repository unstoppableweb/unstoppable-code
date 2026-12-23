/**
 * Daemon operation codes that present as a catalog entry (CAN-8603). Copy
 * stays in the catalog; this table only routes a wire code to it, as
 * `createCanopyProxyAppError` does for proxy codes. Wire codes keep their
 * names. Imported by Electron main only, so the renderer never loads it.
 */
import type { AppErrorCode } from './catalog';
import type { IpcOperationFailure } from './ipc-rejection';
import type { CanopyErrorKind } from '../canopy-core/errors';
import type { McpRefRewriteCode } from '../canopy-core/core/catalog-mcp-ref-rewrite';

export interface OperationCodePresentation {
  /** The payload status the code is emitted with. */
  readonly status: CanopyErrorKind;
  /** `none` only when the code proves nothing changed; the failure must claim it too. */
  readonly effects: 'none' | 'unknown';
  /** The directive the code is emitted with; a failure carrying another one misses. */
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
  // Only our renderer builds the request, so its code alone is not evidence
  // of user-correctable input.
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
  // ENOSPC also folds in here rather than into disk-full copy: the move is
  // what the person must check.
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

// A file comment write refused once the daemon owns comments (CAN-9927): the
// window named a file outside the project's folders, which only main resolves.
// Its other refusal, core.annotation.daemonOwned, keeps the generic copy.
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

// An account MCP probe or tools discovery the daemon refused for D1
// (CAN-10372): no usable Cloud custody, another account's, or an unbound
// caller. Nothing was sent; signing in is the recovery.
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

const daemonOutage = (
  retry: OperationCodePresentation['retry'],
  effects: OperationCodePresentation['effects'] = 'none',
): OperationCodePresentation => ({
  status: 'unavailable',
  effects,
  retry,
  appErrorCode: 'external.background_service_unavailable',
});

// Electron main's own refusals of a window's request while the daemon is
// latched or unreachable: a branch rename before the send (CAN-9913 PR 7.11e),
// worktree settings or archive retention writes before the send (PR 7.11ah),
// a terminal instead of opening it in process (PR 7.11f), a Files read on
// its legacy IPC rejection only (PR 7.11i), pull request writes on their
// IPC marker only (PR 7.11bg), and a script run or definition read on its IPC
// marker only. A project's metadata save (`core.workspace.update` or
// `.reorder`) before the send, keyed by main (CAN-10226).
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
  // A window's worktree repair that never reached the daemon (CAN-10428):
  // nothing ran, so the same repair can simply be tried again.
  'core.worktree.repair.daemonUnavailable': daemonOutage('same_request'),
  'core.workspace.metadata.daemonUnavailable': daemonOutage(
    'same_idempotency_key',
  ),
  'core.panelLayout.daemonUnavailable': daemonOutage('same_request', 'unknown'),
  'core.scriptActions.unavailable': daemonOutage('same_request', 'unknown'),
  'core.worktree.settings.daemonUnavailable': daemonOutage('same_request'),
  'worker.terminal.daemonUnavailable': daemonOutage('same_request'),
  // A terminal start sent before the connection was lost (CAN-10135): the
  // daemon may still start it. Restarting runs the orphan sweep.
  'worker.terminal.daemonOutcomeUnknown': daemonOutage('never', 'unknown'),
  // A local workflow start refused while the daemon is latched or
  // unreachable (CAN-9910 P1): nothing ran, in the daemon or in process.
  'worker.pipeline.daemonUnavailable': daemonOutage('same_request'),
  'worker.filesystem.daemonUnavailable': daemonOutage('same_request'),
  'core.pullRequest.write.daemonUnavailable': daemonOutage('same_request'),
  'core.pullRequest.lifecycleWrite.daemonUnavailable': daemonOutage(
    'same_idempotency_key',
  ),
  // A read the daemon may have taken before its session dropped claims
  // unknown effects, so either claim matches.
  'worker.script.read.daemonUnavailable': daemonOutage(
    'same_request',
    'unknown',
  ),
  'core.script.definition.daemonUnavailable': daemonOutage(
    'same_request',
    'unknown',
  ),
  // provider-usage:load (CAN-9909): main's refusal while the daemon is latched
  // or unreachable, and the daemon's answer that it holds no current snapshot
  // of this run even after main sent its facts again. A read changes nothing.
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
  ...Object.entries(DAEMON_OUTAGE_PRESENTATIONS),
  // A window's or bridge's project metadata save main sent without a definite
  // answer, or a save whose later part failed after an earlier one committed
  // (CAN-10226): refresh before deciding again.
  [
    'core.workspace.metadata.outcomeUnknown',
    {
      status: 'unavailable',
      effects: 'unknown',
      retry: 'after_refresh',
      appErrorCode: 'external.project_change_maybe_saved',
    },
  ],
  // A project creation whose unresolved attempt aged past its local TTL
  // (CAN-9912 L6 S2): refresh before deciding again so a committed project
  // is never duplicated.
  [
    'core.workspace.outcomeExpired',
    {
      status: 'failed_precondition',
      effects: 'unknown',
      retry: 'after_refresh',
      appErrorCode: 'external.project_change_maybe_saved',
    },
  ],
  // A branch rename main sent to the daemon without a definite answer
  // (CAN-10399): the daemon may have renamed it, and the same key asks it
  // again, so check the branch first.
  [
    'core.worktree.branchRename.outcomeUnknown',
    {
      status: 'unavailable',
      effects: 'unknown',
      retry: 'same_idempotency_key',
      appErrorCode: 'external.worktree_branch_rename_maybe_done',
    },
  ],
  // A worktree create main sent to the daemon without a definite answer
  // (CAN-9912): check worktrees first; retrying the same submission replays
  // its held daemon key rather than creating a second worktree.
  [
    'core.worktree.create.outcomeUnknown',
    {
      status: 'unavailable',
      effects: 'unknown',
      retry: 'same_idempotency_key',
      appErrorCode: 'external.project_change_maybe_saved',
    },
  ],
  // A window's worktree repair main sent to the daemon without a definite
  // answer (CAN-10428): it may have landed, and main keeps no key, so the
  // person checks the worktree before repairing again.
  [
    'core.worktree.repair.outcomeUnknown',
    {
      status: 'unavailable',
      effects: 'unknown',
      retry: 'after_refresh',
      appErrorCode: 'external.project_change_maybe_saved',
    },
  ],
  // The same save refused before the send because the attached daemon
  // doesn't serve it, or not at the revision it needs, such as an older
  // daemon after an update (CAN-10226): nothing sent, never retried.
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
  // Electron main's refusal of a window's Git write before the send while the
  // daemon is latched or unreachable, on its IPC marker only (PR 7.11af).
  ['worker.git.write.daemonUnavailable', daemonOutage('same_request')],
  // Electron main's refusal of Settings' Browse for Git while the daemon is
  // latched or unreachable, before the send (CAN-9912), and the same Browse
  // whose connection dropped after the send: the daemon may have saved it,
  // and saving the same path again is harmless.
  ['core.config.gitExecutable.daemonUnavailable', daemonOutage('same_request')],
  [
    'core.config.gitExecutable.daemonOutcomeUnknown',
    daemonOutage('same_request', 'unknown'),
  ],
  // The daemon could not check Git or save preferences right now (CAN-9912):
  // retryable, never a defect.
  [
    'core.config.gitExecutable.unavailable',
    {
      status: 'unavailable',
      effects: 'unknown',
      retry: 'same_request',
      appErrorCode: 'external.service_unavailable',
    },
  ],
  // Electron main's refusals of Settings' provider carry-over summary
  // (CAN-9909): no daemon answered, or this host or daemon serves none.
  // Nothing is read in process; a read, so asking again is always safe.
  [
    'core.config.providerCarryover.daemonUnavailable',
    daemonOutage('same_request'),
  ],
  ['core.config.providerCarryover.unavailable', daemonOutage('same_request')],
  [
    'worker.git.keyedWrite.daemonUnavailable',
    daemonOutage('same_idempotency_key'),
  ],
  // Electron main's refusal of a chat reset-to-point restore the daemon does
  // not take (CAN-9912 L6, Ruling 13:51 Q3): nothing restored, never retried.
  ['worker.git.checkoutWrite.restoreUnserved', daemonOutage('never')],
  // Electron main's refusal of a picked or typed folder's repository check
  // while the daemon is latched or unreachable (CAN-9912): a transient
  // reconnect, so the retry copy, as worker.git, never a restart.
  [
    'core.workspace.localRepository.daemonUnavailable',
    {
      status: 'unavailable',
      effects: 'none',
      retry: 'same_request',
      appErrorCode: 'external.service_unavailable',
    },
  ],
  // Daemon refusals of a picked or typed folder's Git check when checking
  // fails or runs out of time (CAN-9912): read-only, retryable, never a
  // defect/reload prompt.
  [
    'core.workspace.localRepository.checkFailed',
    {
      status: 'unavailable',
      effects: 'none',
      retry: 'same_request',
      appErrorCode: 'external.service_unavailable',
    },
  ],
  // A paired controller's file revert refused before any effect (CAN-9912):
  // by main when it cannot send it to the daemon, or by the daemon's origin
  // admission. Both read permission_denied, retry never. It reuses the
  // pairing-authorization copy a paired controller may already show
  // (REMOTE_DISPLAY_APP_ERROR_CODES), so the controller gets that rather than
  // the host's raw text; a new catalog code would widen the controller shapes.
  [
    'worker.git.checkoutWrite.callerRefused',
    {
      status: 'permission_denied',
      effects: 'unknown',
      retry: 'never',
      appErrorCode: 'input.remote_sidebar_change_refused',
    },
  ],
  // A paired controller's save or file-tree create refused before any effect
  // (CAN-9912), by main or by the daemon's origin admission, exactly as the
  // file revert's code above: the same pairing-authorization copy.
  [
    'worker.filesystem.write.callerRefused',
    {
      status: 'permission_denied',
      effects: 'unknown',
      retry: 'never',
      appErrorCode: 'input.remote_sidebar_change_refused',
    },
  ],
  // A desktop host step of Agent sharing refused by an outage, or by a
  // background service that doesn't offer it (CAN-10577), as main's own
  // seam refusals present: the outage as Try again, not offered as Restart.
  // The daemon claims no effects; each code carries one retry directive.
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
    'core.workspace.localRepository.checkTimedOut',
    {
      status: 'deadline_exceeded',
      effects: 'none',
      retry: 'same_request',
      appErrorCode: 'external.service_unavailable',
    },
  ],
]);

/**
 * The catalog entry for a daemon failure, decided by its operation code,
 * status, retry directive and effects claim only: never its message or kind
 * alone. A miss leaves the caller's default (`app.unexpected`).
 */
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
