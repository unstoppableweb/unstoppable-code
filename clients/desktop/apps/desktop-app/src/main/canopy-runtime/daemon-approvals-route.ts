import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  fromPortableApprovalRule,
  toPortableApprovalRule,
  unionDenies,
} from '@canopy/core-runtime/node/agent/approvals/approvals-persistence';
import {
  CORE_APPROVAL_GRANTS,
  isConfigDocumentWritesHeld,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import { isApprovalMode } from '@canopy/desktop-shared/lib/approval-engine';
import type {
  ApprovalMode,
  ApprovalModeSetRequest,
  ApprovalResolvedDefaultRequest,
  ApprovalRule,
  ApprovalRuleAddRequest,
  ApprovalRuleRemoveRequest,
  ApprovalRulesListRequest,
  ApprovalRulesListResponse,
} from '@canopy/desktop-shared/types';
import {
  beginApprovalModeTransition,
  boundingApprovalMode,
  clampToLiveApprovalMode,
  endApprovalModeTransition,
  getLiveApprovalMode,
  getPendingApprovalMode,
  isApprovalModeDowngrade,
  isApprovalModeTransitionCurrent,
} from '../approvals/live-approval-modes';
import {
  markGlobalApprovalRulesChanged,
  markPreferencesAuthorityUnconfirmed,
  markWorkspaceFileWriteNarrowing,
  readPreferencesApprovalAuthority,
  trackPreferencesAuthoritySave,
  type PreferencesApprovalAuthority,
} from '../approvals/rule-revisions';
import { guardBotStorage } from '../bots/bot-entry-guard';
import {
  UNRESOLVABLE_TARGET_APPROVAL_MODE,
  approvalDefaultsFromPreferences,
  defaultsKeyForSurface,
  lessPermissiveApprovalMode,
  resolveApprovalProjectId,
  surfaceForChat,
  waitForPendingApprovalDefaultWrites,
} from '../lib/approval-mode-resolution';
import {
  clearUnconfirmedWorkspaceSave,
  getWorkspaceApprovalsFilePath,
  readWorkspaceApprovalsResult,
  recordUnconfirmedWorkspaceSave,
  runWithWorkspaceWriteBarrier,
  type WorkspaceApprovalsReadResult,
} from '../lib/approvals-persistence';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import {
  confirmAuthorityAfterAdopt,
  flushPreferencesWrites,
  invalidateRendererPreferencesCache,
  latchUnsettledDaemonPreferencesWrite,
  readPreferencesFileDetailed,
  retryAdopt,
  runSerializedWithPreferencesWrites,
  type PreferencesAuthorityRead,
} from '../lib/preferences-store';
import { validateId } from '../lib/validation';
import { remoteBridgeCommitGuard } from '../remote-control/host/bridge-window';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';

/**
 * Electron main's approval rules, default-mode resolution and mode transitions
 * over the core daemon (CAN-3166).
 *
 * On macOS, Linux and Windows, all five approval operations route strictly to
 * the daemon over main's own proven peer session (CAN-9909). The daemon is the
 * only writer of `workspace_approvals`: Electron main reads the files and keeps
 * its in-memory save barriers, but has no writer left to fall back to. There is
 * zero silent fallback when the daemon is latched or unreachable (typed
 * `unavailable` failure instead), and rule add/remove on a host whose platform
 * cannot be identified is refused the same way. Remote-control bridge senders
 * check `remoteBridgeCommitGuard` synchronously at IPC entry, again right before
 * daemon dispatch, and on mode escalation again right before applying locally
 * so a revoked or closed bridge commits nothing.
 *
 * Enforcement safety invariants (while Electron main hosts live sessions):
 * - Mode escalations reserve a local transition generation BEFORE awaiting the
 *   daemon and discard any stale escalation superseded by an intervening
 *   downgrade (syncing the daemon back to the superseding mode).
 * - Workspace rule mutations run inside `runWithWorkspaceWriteBarrier` so
 *   Electron's `readWorkspaceApprovalsResult` blocks until every in-flight
 *   daemon mutation settles and latches any unconfirmed-save state.
 * - Global rule mutations serialize on Electron main's `compositeWriteQueue`
 *   and retain per-save file-write narrowing barriers across overlapping
 *   queued saves so concurrent adds never clear an in-flight removal's guard.
 * - Default-mode resolution runs inside `readPreferencesApprovalAuthority` and
 *   clamps against Electron's unconfirmed preferences and workspace authority
 *   latches until a subsequent confirmed save settles.
 * - Any uncertain daemon save outcome (transport drop, `same_idempotency_key`,
 *   or `core.approval.storageOutcomeUnknown`) propagates fail-closed state
 *   (`recordUnconfirmedWorkspaceSave` or `markPreferencesAuthorityUnconfirmed`)
 *   into Electron main enforcement until a subsequent confirmed save settles it.
 */

/**
 * Platform gate for the three approval rule operations (`rules.list`,
 * `rule.add`, `rule.remove`). All five approval operations require the
 * launching desktop's proven peer (CAN-5771 D19 / CAN-6986 on Windows). The
 * daemon's approvals writer retries Windows transient rename failures inside
 * its confinement checks (#14925), and every caller holds both approval grants
 * on the same peer session the mode operations already use, so Windows routes
 * too and Electron main's `workspace_approvals` writer is retired (CAN-9909).
 */
export const DAEMON_APPROVAL_RULES_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/**
 * Platform gate for approval mode operations (`defaultMode.resolve` and
 * `mode.set`). Windows main proves launching-desktop peer identity
 * (CAN-5771 D19 / CAN-6986) and neither operation writes `workspace_approvals`,
 * so both route strictly through the core daemon on macOS, Linux and Windows
 * (CAN-9909).
 */
export const DAEMON_APPROVAL_MODE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const owner = new AbortController();

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/**
 * Whether this host routes approval rule operations (`rules.list`, `rule.add`,
 * `rule.remove`) strictly through the core daemon (macOS, Linux and Windows).
 * Never falls back to Electron main when the daemon is latched or unreachable.
 */
export function selectDaemonApprovalRules(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null && DAEMON_APPROVAL_RULES_PLATFORMS[platform] === true
  );
}

/**
 * Whether this host routes approval default-mode resolution and mode
 * transitions (`defaultMode.resolve`, `mode.set`) strictly through the core
 * daemon (macOS, Linux and Windows). Never falls back to Electron main on
 * selected hosts when the daemon is latched or unreachable.
 */
export function selectDaemonApprovalMode(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return platform !== null && DAEMON_APPROVAL_MODE_PLATFORMS[platform] === true;
}

/**
 * Captures the remote-control bridge commit guard synchronously at IPC entry.
 * Returns `undefined` for local desktop windows.
 */
function captureCommitGuard(sender: object): (() => boolean) | undefined {
  if (!('id' in sender) || typeof sender.id !== 'number') return undefined;
  return remoteBridgeCommitGuard({ id: sender.id });
}

function requireWorkspaceId(workspaceId: string | undefined): string {
  if (!workspaceId) {
    throw new Error('workspaceId is required for project-scope approval rules');
  }
  validateId(workspaceId, 'workspaceId');
  return workspaceId;
}

function payloadOf(error: unknown): CanopyErrorPayload | null {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : null;
}

function daemonUnavailable(operation: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: `Core daemon is unavailable for ${operation}. Approval policy operations require the daemon authority on this platform.`,
    retry: { kind: 'never' },
  });
}

function isUncertainMutationOutcome(
  error: unknown,
  sessionAborted: boolean,
): boolean {
  const payload = payloadOf(error);
  // The preferences write latch refused before the handler ran: nothing was
  // written, though the dispatcher sends keyed refusals as retryable.
  if (
    payload !== null &&
    !sessionAborted &&
    isConfigDocumentWritesHeld(payload)
  )
    return false;
  return (
    payload === null ||
    payload.retry.kind === 'same_idempotency_key' ||
    payload.code === 'core.approval.storageOutcomeUnknown' ||
    sessionAborted
  );
}

function modeChangeNotApplied(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    message:
      'The approval mode change did not apply on this computer: a newer change or an ended pairing overtook it. Check the chat approval mode before trying again.',
    retry: { kind: 'never' },
  });
}

function mayHaveCompleted(idempotencyKey: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      'The approval policy change may have completed. Check your approval rules before trying again.',
    details: { idempotencyKey },
    retry: { kind: 'same_idempotency_key' },
  });
}

export interface DaemonApprovalRulesSessionClient {
  readonly query: ElectronDaemonClient['query'];
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

async function openApprovalRulesSession(): Promise<DaemonApprovalRulesSessionClient | null> {
  getElectronDaemonHealth().setConsumerEnabled('approval_rules', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  // The daemon reports the real path; main keeps the path it was given (on
  // macOS /var is a symlink to /private/var). Only another folder is another
  // authority (CAN-10542).
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    return null;
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:approval-rules',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_APPROVAL_GRANTS.read, CORE_APPROVAL_GRANTS.write],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

async function trySessionBeforeSend(): Promise<DaemonApprovalRulesSessionClient | null> {
  if (getElectronDaemonHealth().isLatched()) {
    return null;
  }
  try {
    return await openApprovalRulesSession();
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('approval_rules', reason);
      return null;
    }
    throw error;
  }
}

async function captureWorkspaceDenies(
  readCurrentForSave: () => Promise<WorkspaceApprovalsReadResult>,
  extraRule?: ApprovalRule,
): Promise<ApprovalRule[]> {
  try {
    const current = await readCurrentForSave();
    return unionDenies(
      current.file.rules,
      extraRule !== undefined ? [extraRule] : [],
    );
  } catch {
    return extraRule !== undefined ? unionDenies([extraRule]) : [];
  }
}

async function capturePreferencesAuthorityBeforeSend(
  readAuthorityDirect: (options?: {
    includeServed?: boolean;
  }) => Promise<PreferencesAuthorityRead>,
  extraRule?: ApprovalRule,
): Promise<PreferencesApprovalAuthority> {
  try {
    const read = await readAuthorityDirect({ includeServed: true });
    const rules =
      read.authority === 'unreadable'
        ? unionDenies(
            read.served?.globalApprovalRules ?? [],
            extraRule !== undefined ? [extraRule] : [],
          )
        : [
            ...read.preferences.globalApprovalRules,
            ...(extraRule !== undefined && extraRule.behavior === 'deny'
              ? [extraRule]
              : []),
          ];
    return {
      globalApprovalRules: rules,
      approvalDefaults: approvalDefaultsFromPreferences(
        read.authority === 'unreadable' ? null : read.preferences,
      ),
    };
  } catch {
    return {
      globalApprovalRules:
        extraRule !== undefined ? unionDenies([extraRule]) : [],
      approvalDefaults: approvalDefaultsFromPreferences(null),
    };
  }
}

function wrapClientError(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

async function requireSession(
  sessionProvider: () => Promise<DaemonApprovalRulesSessionClient | null>,
  operation: string,
): Promise<DaemonApprovalRulesSessionClient> {
  const session = await sessionProvider();
  if (!session || !session.manifest.has('operations', operation)) {
    throw daemonUnavailable(operation);
  }
  return session;
}

/**
 * The last checks before a rule mutation is handed to the transport, after
 * the awaited authority snapshot: a Remote Control pairing that ended during
 * the read commits nothing, and a session that already closed cannot send, so
 * its refusal is certain and queues no replay (CAN-9909).
 */
function mayDispatchRuleMutation(
  session: DaemonApprovalRulesSessionClient,
  commitGuard: (() => boolean) | undefined,
  operation: string,
): boolean {
  if (commitGuard !== undefined && !commitGuard()) return false;
  if (session.signal.aborted) throw daemonUnavailable(operation);
  return true;
}

function handleQueryError(
  error: unknown,
  session: DaemonApprovalRulesSessionClient,
  operation: string,
): never {
  const wrapped =
    session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  const reason = daemonUnreachableReason(wrapped);
  if (reason !== null) {
    getElectronDaemonHealth().noteFallback('approval_rules', reason);
    throw daemonUnavailable(operation);
  }
  throw wrapClientError(wrapped);
}

async function runProjectRuleMutation(options: {
  workspaceId: string;
  operation: 'core.approval.rule.add' | 'core.approval.rule.remove';
  narrowsFileWrites: boolean;
  commitGuard: (() => boolean) | undefined;
  sessionProvider: () => Promise<DaemonApprovalRulesSessionClient | null>;
  extraDenyRule?: ApprovalRule;
  send: (
    session: DaemonApprovalRulesSessionClient,
    idempotencyKey: string,
  ) => Promise<unknown>;
}): Promise<void> {
  const releaseNarrowing = options.narrowsFileWrites
    ? markWorkspaceFileWriteNarrowing(options.workspaceId)
    : undefined;
  try {
    await runWithWorkspaceWriteBarrier(
      options.workspaceId,
      async ({ readCurrentForSave }) => {
        await guardBotStorage(options.workspaceId, [
          getWorkspaceApprovalsFilePath(options.workspaceId),
        ]);
        if (options.commitGuard !== undefined && !options.commitGuard()) return;
        const session = await requireSession(
          options.sessionProvider,
          options.operation,
        );
        if (options.commitGuard !== undefined && !options.commitGuard()) return;
        const retainedDenies = await captureWorkspaceDenies(
          readCurrentForSave,
          options.extraDenyRule,
        );
        if (
          !mayDispatchRuleMutation(
            session,
            options.commitGuard,
            options.operation,
          )
        )
          return;
        const idempotencyKey = randomUUID();
        try {
          await options.send(session, idempotencyKey);
        } catch (error) {
          if (isUncertainMutationOutcome(error, session.signal.aborted)) {
            recordUnconfirmedWorkspaceSave(options.workspaceId, retainedDenies);
            throw mayHaveCompleted(idempotencyKey);
          }
          throw wrapClientError(error);
        }
        clearUnconfirmedWorkspaceSave(options.workspaceId);
      },
    );
  } finally {
    releaseNarrowing?.();
  }
}

async function runGlobalRuleMutation(options: {
  operation: 'core.approval.rule.add' | 'core.approval.rule.remove';
  narrowsFileWrites: boolean;
  /**
   * Whether an uncertain outcome is settled by resending the change. Only a
   * narrowing (a deny added, an allow removed) is resent; a widening the
   * caller was told failed is never installed later by a resend, only
   * adopted if the daemon had already committed it (CAN-9909).
   */
  replaysUncertainOutcome: () => boolean;
  commitGuard: (() => boolean) | undefined;
  sessionProvider: () => Promise<DaemonApprovalRulesSessionClient | null>;
  captureAuthority: (
    readAuthorityDirect: (opts?: {
      includeServed?: boolean;
    }) => Promise<PreferencesAuthorityRead>,
  ) => Promise<PreferencesApprovalAuthority>;
  send: (
    session: DaemonApprovalRulesSessionClient,
    idempotencyKey: string,
  ) => Promise<unknown>;
}): Promise<void> {
  const globalSave = runSerializedWithPreferencesWrites(
    async ({ readAuthorityDirect, adoptCommittedDirect }) => {
      if (options.commitGuard !== undefined && !options.commitGuard()) return;
      const session = await requireSession(
        options.sessionProvider,
        options.operation,
      );
      if (options.commitGuard !== undefined && !options.commitGuard()) return;
      const confirmedBefore =
        await options.captureAuthority(readAuthorityDirect);
      if (
        !mayDispatchRuleMutation(
          session,
          options.commitGuard,
          options.operation,
        )
      )
        return;
      const idempotencyKey = randomUUID();
      try {
        await options.send(session, idempotencyKey);
      } catch (error) {
        if (isUncertainMutationOutcome(error, session.signal.aborted)) {
          markPreferencesAuthorityUnconfirmed(confirmedBefore);
          latchUnsettledDaemonPreferencesWrite({
            idempotencyKey,
            narrowsFileWrites: options.narrowsFileWrites,
            settle: async () => {
              // A Remote Control pairing that has ended replays nothing: the
              // settlement only re-reads what the daemon committed, so a
              // change that never reached it is dropped (CAN-9909).
              if (options.commitGuard !== undefined && !options.commitGuard())
                return;
              if (!options.replaysUncertainOutcome()) return;
              const retrySession = await requireSession(
                options.sessionProvider,
                options.operation,
              );
              if (options.commitGuard !== undefined && !options.commitGuard())
                return;
              await runMutationInstruction(retrySession, idempotencyKey, () =>
                options.send(retrySession, idempotencyKey),
              );
            },
          });
          invalidateRendererPreferencesCache();
          markGlobalApprovalRulesChanged();
          throw mayHaveCompleted(idempotencyKey);
        }
        throw wrapClientError(error);
      }
      // Adopt the daemon's commit before the barrier releases, so approval
      // checks never match a rule this write removed from the cached copy.
      // The write committed either way. If the re-read fails, authority
      // stays unconfirmed (a global allow applies only if the snapshot from
      // before this write holds it) until a committed event or retry re-reads.
      // Saves queued over it keep authority unconfirmed until they drain.
      let adopted: boolean;
      try {
        adopted = await adoptCommittedDirect();
      } catch {
        markPreferencesAuthorityUnconfirmed(confirmedBefore);
        retryAdopt();
        return;
      }
      confirmAuthorityAfterAdopt(adopted);
      invalidateRendererPreferencesCache();
      markGlobalApprovalRulesChanged();
    },
  );
  await trackPreferencesAuthoritySave(globalSave, {
    narrowsFileWrites: options.narrowsFileWrites,
  });
}

async function runMutationInstruction(
  session: DaemonApprovalRulesSessionClient,
  idempotencyKey: string,
  send: () => Promise<unknown>,
): Promise<void> {
  try {
    await send();
  } catch (error) {
    if (isUncertainMutationOutcome(error, session.signal.aborted)) {
      throw mayHaveCompleted(idempotencyKey);
    }
    throw wrapClientError(error);
  }
}

function sendApprovalModeSet(
  session: DaemonApprovalRulesSessionClient,
  req: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  mode: ApprovalMode,
  previousMode: ApprovalMode | undefined,
  idempotencyKey: string,
  markDispatched?: () => void,
): Promise<unknown> {
  return session.instruction(
    'core.approval.mode.set',
    {
      projectId: req.projectId,
      worktreeId: req.worktreeId,
      chatId: req.chatId,
      mode,
      ...(previousMode !== undefined && { previousMode }),
      _meta: { idempotencyKey },
    },
    {
      signal: session.signal,
      ...(markDispatched !== undefined && { markDispatched }),
    },
  );
}

/**
 * `IPC_CHANNELS.approvalRulesList` routed through `core.approval.rules.list`
 * on selected hosts. Selected hosts never fall back to Electron main's reader
 * when the daemon is unavailable; only a host whose platform cannot be
 * identified reads `inProcess` (a read, never a write).
 */
export async function listApprovalRulesInDaemon(
  req: ApprovalRulesListRequest,
  sender: object,
  inProcess: () => Promise<ApprovalRulesListResponse>,
  sessionProvider: () => Promise<DaemonApprovalRulesSessionClient | null> = trySessionBeforeSend,
): Promise<ApprovalRulesListResponse> {
  const workspaceId = req.workspaceId
    ? requireWorkspaceId(req.workspaceId)
    : undefined;
  const commitGuard = captureCommitGuard(sender);
  if (commitGuard !== undefined && !commitGuard()) {
    return { project: [], global: [] };
  }
  if (!selectDaemonApprovalRules()) {
    return inProcess();
  }
  await flushPreferencesWrites();
  const session = await requireSession(
    sessionProvider,
    'core.approval.rules.list',
  );
  try {
    const result = await session.query(
      'core.approval.rules.list',
      workspaceId !== undefined ? { workspaceId } : {},
      { signal: session.signal },
    );
    // Portable targets carry no host paths; project them back here, on the
    // host, for main's callers.
    return {
      project: result.project.map(fromPortableApprovalRule),
      global: result.global.map(fromPortableApprovalRule),
    };
  } catch (error) {
    handleQueryError(error, session, 'core.approval.rules.list');
  }
}

/**
 * `IPC_CHANNELS.approvalResolvedDefault` routed through
 * `core.approval.defaultMode.resolve` on selected hosts. Preserves Electron
 * main's unconfirmed preferences and workspace authority latches so an
 * uncertain save can never widen defaults to a more permissive mode.
 */
export async function resolveApprovalDefaultInDaemon(
  req: ApprovalResolvedDefaultRequest,
  sender: object,
  inProcess: () => Promise<ApprovalMode>,
  sessionProvider: () => Promise<DaemonApprovalRulesSessionClient | null> = trySessionBeforeSend,
): Promise<ApprovalMode> {
  validateId(req.projectId, 'projectId');
  if (req.worktreeId) {
    validateId(req.worktreeId, 'worktreeId');
  }
  const commitGuard = captureCommitGuard(sender);
  if (commitGuard !== undefined && !commitGuard()) {
    return UNRESOLVABLE_TARGET_APPROVAL_MODE;
  }
  if (!selectDaemonApprovalMode()) {
    return inProcess();
  }
  const resolvedProjectId = resolveApprovalProjectId(
    req.projectId,
    req.worktreeId,
  );
  if (!resolvedProjectId) {
    // Unresolvable target is a read failure, not a user default.
    return UNRESOLVABLE_TARGET_APPROVAL_MODE;
  }
  const surface = surfaceForChat(resolvedProjectId);
  await waitForPendingApprovalDefaultWrites(defaultsKeyForSurface(surface));
  await flushPreferencesWrites();
  if (commitGuard !== undefined && !commitGuard()) {
    return UNRESOLVABLE_TARGET_APPROVAL_MODE;
  }

  const session = await sessionProvider();
  if (commitGuard !== undefined && !commitGuard()) {
    return UNRESOLVABLE_TARGET_APPROVAL_MODE;
  }
  if (
    !session ||
    !session.manifest.has('operations', 'core.approval.defaultMode.resolve')
  ) {
    throw daemonUnavailable('core.approval.defaultMode.resolve');
  }
  try {
    const { value, confirmed } = await readPreferencesApprovalAuthority(
      async () => {
        if (commitGuard !== undefined && !commitGuard()) {
          return null;
        }
        const [daemonResult, localPrefs] = await Promise.all([
          session.query(
            'core.approval.defaultMode.resolve',
            {
              projectId: req.projectId,
              ...(req.worktreeId !== undefined && {
                worktreeId: req.worktreeId,
              }),
              ...(resolvedProjectId !== req.projectId && { resolvedProjectId }),
            },
            { signal: session.signal },
          ),
          readPreferencesFileDetailed({ includeServed: true }),
        ]);
        return { daemonResult, localPrefs };
      },
    );
    if (value === null || (commitGuard !== undefined && !commitGuard())) {
      return UNRESOLVABLE_TARGET_APPROVAL_MODE;
    }
    const { daemonResult: result, localPrefs } = value;
    const workspaceApprovals =
      await readWorkspaceApprovalsResult(resolvedProjectId);
    if (
      workspaceApprovals.status === 'unreadable' ||
      (commitGuard !== undefined && !commitGuard())
    ) {
      return UNRESOLVABLE_TARGET_APPROVAL_MODE;
    }
    if (workspaceApprovals.file.defaultMode !== undefined) {
      return result.mode;
    }
    // Preserve Electron's latched failed-recovery authority even when
    // `confirmed` is undefined so a corrupt/unconfirmed recovery never widens
    // new chats to a permissive mode.
    if (localPrefs.authority === 'unreadable') {
      return UNRESOLVABLE_TARGET_APPROVAL_MODE;
    }
    if (confirmed === undefined) {
      return result.mode;
    }
    const effectiveSurface = result.surface ?? surface;
    const confirmedDefault =
      confirmed.approvalDefaults[defaultsKeyForSurface(effectiveSurface)];
    return lessPermissiveApprovalMode(result.mode, confirmedDefault);
  } catch (error) {
    handleQueryError(error, session, 'core.approval.defaultMode.resolve');
  }
}

/**
 * `IPC_CHANNELS.approvalRuleAdd` (and prompt-remembered rule saves from
 * `approval-service.ts`) routed through `core.approval.rule.add` on selected
 * hosts. Registers local save/read-wait and file-write narrowing barriers
 * before sending, serializes global writes on Electron's preferences queue,
 * fails closed with a typed error when the daemon is unavailable (Electron
 * main has no approvals writer), and propagates uncertain outcomes into
 * Electron main enforcement.
 */
export async function addApprovalRuleInDaemon(
  req: ApprovalRuleAddRequest,
  sender: object,
  sessionProvider: () => Promise<DaemonApprovalRulesSessionClient | null> = trySessionBeforeSend,
): Promise<void> {
  validateId(req.rule.id, 'rule.id');
  const workspaceId =
    req.scope === 'project' ? requireWorkspaceId(req.workspaceId) : undefined;
  const commitGuard = captureCommitGuard(sender);
  if (commitGuard !== undefined && !commitGuard()) {
    return;
  }
  if (!selectDaemonApprovalRules()) {
    // Electron main no longer writes approval rules anywhere (CAN-9909).
    throw daemonUnavailable('core.approval.rule.add');
  }

  // The daemon add never replaces a stored rule (a same-id add with different
  // contents is refused), so only a new file-write deny can narrow authority,
  // and its barrier is registered here before the first await.
  const narrowsFileWrites =
    req.rule.behavior === 'deny' && req.rule.target.kind === 'file-write';

  if (workspaceId !== undefined) {
    await runProjectRuleMutation({
      workspaceId,
      operation: 'core.approval.rule.add',
      narrowsFileWrites,
      commitGuard,
      sessionProvider,
      extraDenyRule: req.rule,
      send: (session, idempotencyKey) =>
        session.instruction(
          'core.approval.rule.add',
          {
            scope: 'project',
            workspaceId,
            rule: toPortableApprovalRule(req.rule),
            _meta: { idempotencyKey },
          },
          { signal: session.signal },
        ),
    });
    return;
  }

  await runGlobalRuleMutation({
    operation: 'core.approval.rule.add',
    narrowsFileWrites,
    replaysUncertainOutcome: () => req.rule.behavior === 'deny',
    commitGuard,
    sessionProvider,
    captureAuthority: (readAuthorityDirect) =>
      capturePreferencesAuthorityBeforeSend(readAuthorityDirect, req.rule),
    send: (session, idempotencyKey) =>
      session.instruction(
        'core.approval.rule.add',
        {
          scope: 'global',
          rule: toPortableApprovalRule(req.rule),
          _meta: { idempotencyKey },
        },
        { signal: session.signal },
      ),
  });
}

/**
 * `IPC_CHANNELS.approvalRuleRemove` routed through `core.approval.rule.remove`
 * on selected hosts. Registers local save/read-wait and file-write narrowing
 * barriers synchronously BEFORE awaiting the daemon so active delegated
 * runners and main's policy readers wait until removal settles, fails closed
 * with a typed error when the daemon is unavailable (Electron main has no
 * approvals writer), and propagates uncertain outcomes into Electron main
 * enforcement.
 */
export async function removeApprovalRuleInDaemon(
  req: ApprovalRuleRemoveRequest,
  sender: object,
  sessionProvider: () => Promise<DaemonApprovalRulesSessionClient | null> = trySessionBeforeSend,
): Promise<void> {
  validateId(req.ruleId, 'ruleId');
  const workspaceId =
    req.scope === 'project' ? requireWorkspaceId(req.workspaceId) : undefined;
  const commitGuard = captureCommitGuard(sender);
  if (commitGuard !== undefined && !commitGuard()) {
    return;
  }
  if (!selectDaemonApprovalRules()) {
    // Electron main no longer writes approval rules anywhere (CAN-9909).
    throw daemonUnavailable('core.approval.rule.remove');
  }

  // Removing any rule may revoke a file-write allow; register the narrowing
  // barrier synchronously before any await so main enforcement and delegated
  // runners fail closed during the entire in-flight window.
  if (workspaceId !== undefined) {
    await runProjectRuleMutation({
      workspaceId,
      operation: 'core.approval.rule.remove',
      narrowsFileWrites: true,
      commitGuard,
      sessionProvider,
      send: (session, idempotencyKey) =>
        session.instruction(
          'core.approval.rule.remove',
          {
            scope: 'project',
            workspaceId,
            ruleId: req.ruleId,
            _meta: { idempotencyKey },
          },
          { signal: session.signal },
        ),
    });
    return;
  }

  // Removing a deny widens authority; removing an allow (or a rule this
  // machine cannot see) narrows it.
  let removesDeny = false;
  await runGlobalRuleMutation({
    operation: 'core.approval.rule.remove',
    narrowsFileWrites: true,
    replaysUncertainOutcome: () => !removesDeny,
    commitGuard,
    sessionProvider,
    captureAuthority: async (readAuthorityDirect) => {
      const captured =
        await capturePreferencesAuthorityBeforeSend(readAuthorityDirect);
      removesDeny = captured.globalApprovalRules.some(
        (rule) => rule.id === req.ruleId && rule.behavior === 'deny',
      );
      // If the outcome turns out uncertain, enforcement must already treat the
      // allow being removed as revoked: readers only honor allows present in
      // this snapshot, so drop it here while keeping every deny.
      return {
        ...captured,
        globalApprovalRules: captured.globalApprovalRules.filter(
          (rule) => !(rule.id === req.ruleId && rule.behavior === 'allow'),
        ),
      };
    },
    send: (session, idempotencyKey) =>
      session.instruction(
        'core.approval.rule.remove',
        {
          scope: 'global',
          ruleId: req.ruleId,
          _meta: { idempotencyKey },
        },
        { signal: session.signal },
      ),
  });
}

/**
 * What Electron main's local approval-mode applier receives from the route.
 */
export interface ApprovalModeApplyOptions {
  /**
   * The remote-bridge pairing guard captured at IPC entry. The applier checks
   * it again right before a wider mode is saved or applied, and refuses the
   * change once the pairing is gone.
   */
  readonly commitGuard?: () => boolean;
  /** Receives the chat's mode before this change, as the applier read it. */
  readonly onPreviousMode?: (mode: ApprovalMode | undefined) => void;
  /**
   * Called when the applier returns without leaving this change applied:
   * refused by `commitGuard`, or overtaken by a newer transition.
   */
  readonly onAbandoned?: () => void;
}

export type ApprovalModeApplier = (
  req: ApprovalModeSetRequest,
  options?: ApprovalModeApplyOptions,
) => Promise<void>;

/**
 * Per-chat highest sequence number among `approvals.setMode` requests whose
 * `core.approval.mode.set` write has been accepted by the transport. Sequence
 * numbers are assigned at request creation, so a delayed older request sending
 * late can never overwrite a newer request's marker, while a newer request
 * rejected before transport handoff never blocks an older rollback. A daemon
 * rollback runs only while no newer request for this chat has been sent since
 * `requestNumber` (compare-and-set, CAN-9909).
 */
const latestSentApprovalModeRequestByChat = new Map<string, number>();
/** Per-chat highest sequence number among requests started (CAN-9909). */
const latestStartedApprovalModeRequestByChat = new Map<string, number>();
/**
 * Per-chat highest sequence number among requests that restricted this
 * machine locally, kept after they finish, failed or not (CAN-9909).
 */
const latestLocalRestrictionByChat = new Map<string, number>();
/** Per-chat modes of the requests still in flight, by sequence number. */
const inFlightApprovalModeRequestsByChat = new Map<
  string,
  Map<number, ApprovalMode>
>();
const activeApprovalModeRequestsByChat = new Map<string, number>();
let approvalModeRequestCounter = 0;

function approvalModeRequestKey(req: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): string {
  return `${req.projectId}:${req.worktreeId}:${req.chatId}`;
}

/**
 * Records `requestNumber` once the transport accepts its write, advancing the
 * per-chat marker monotonically so an older request can never become latest
 * over a newer one.
 */
function markApprovalModeRequestSent(
  req: ApprovalModeSetRequest,
  requestNumber: number,
): void {
  const key = approvalModeRequestKey(req);
  const current = latestSentApprovalModeRequestByChat.get(key);
  if (current === undefined || requestNumber > current) {
    latestSentApprovalModeRequestByChat.set(key, requestNumber);
  }
}

/**
 * Whether a newer request for this chat overtook `requestNumber`: one already
 * reached the daemon, one restricted this machine locally, or one still in
 * flight asks for a narrower mode (it restricts before its daemon call). A
 * newer, wider request not yet sent does not: it may still be refused
 * (CAN-9909).
 */
function isApprovalModeRequestOvertaken(
  req: ApprovalModeSetRequest,
  requestNumber: number,
): boolean {
  if (isNewerApprovalModeRequestSent(req, requestNumber)) return true;
  // A newer request already restricted this machine, even if it then
  // failed before reaching the daemon: the chat enforces its mode now.
  const restricted = latestLocalRestrictionByChat.get(
    approvalModeRequestKey(req),
  );
  if (restricted !== undefined && restricted > requestNumber) return true;
  for (const [number, mode] of inFlightApprovalModeRequestsByChat.get(
    approvalModeRequestKey(req),
  ) ?? []) {
    if (number > requestNumber && isApprovalModeDowngrade(req.mode, mode))
      return true;
  }
  return false;
}

/** Whether a request for this chat newer than `requestNumber` has started. */
function isNewerApprovalModeRequestStarted(
  req: ApprovalModeSetRequest,
  requestNumber: number,
): boolean {
  const latest = latestStartedApprovalModeRequestByChat.get(
    approvalModeRequestKey(req),
  );
  return latest !== undefined && latest > requestNumber;
}

/** Whether a request for this chat newer than `requestNumber` was sent. */
function isNewerApprovalModeRequestSent(
  req: ApprovalModeSetRequest,
  requestNumber: number,
): boolean {
  const latest = latestSentApprovalModeRequestByChat.get(
    approvalModeRequestKey(req),
  );
  return latest !== undefined && latest > requestNumber;
}

async function sendTrackedApprovalModeSet(
  session: DaemonApprovalRulesSessionClient,
  req: ApprovalModeSetRequest,
  requestNumber: number,
  mode: ApprovalMode,
  previousMode: ApprovalMode | undefined,
  idempotencyKey: string,
): Promise<unknown> {
  const markSent = (): void => {
    markApprovalModeRequestSent(req, requestNumber);
  };
  const result = await sendApprovalModeSet(
    session,
    req,
    mode,
    previousMode,
    idempotencyKey,
    markSent,
  );
  // Real CanopyClient invokes markDispatched at transport handoff; marking on
  // resolve also covers custom clients that omit the callback.
  markSent();
  return result;
}

/**
 * Best-effort, fail-closed daemon rollback after a widened mode was recorded
 * on the daemon but not kept locally. Sends `rollbackMode` only when no newer
 * request for this chat has been sent to the daemon since `requestNumber`.
 */
async function rollBackDaemonApprovalMode(
  session: DaemonApprovalRulesSessionClient,
  req: ApprovalModeSetRequest,
  requestNumber: number,
  rollbackMode: ApprovalMode,
): Promise<void> {
  if (
    latestSentApprovalModeRequestByChat.get(approvalModeRequestKey(req)) !==
    requestNumber
  ) {
    return;
  }
  await sendApprovalModeSet(
    session,
    req,
    rollbackMode,
    req.mode,
    randomUUID(),
  ).catch(() => undefined);
}

/**
 * `IPC_CHANNELS.approvalModeSet` routed through `core.approval.mode.set` on
 * selected hosts, keeping synchronous remote-bridge commit guard semantics,
 * synchronous transition generation fencing before awaiting the daemon, and
 * fail-closed downgrade ordering against live Electron main sessions.
 */
export async function setApprovalModeInDaemon(
  req: ApprovalModeSetRequest,
  sender: object,
  applyLocalMode: ApprovalModeApplier | null,
  sessionProvider: () => Promise<DaemonApprovalRulesSessionClient | null> = trySessionBeforeSend,
): Promise<void> {
  validateId(req.projectId, 'projectId');
  validateId(req.worktreeId, 'worktreeId');
  validateId(req.chatId, 'chatId');
  if (!isApprovalMode(req.mode)) {
    throw new Error(`Invalid approval mode: ${String(req.mode)}`);
  }
  if (!applyLocalMode) {
    return;
  }
  const commitGuard = captureCommitGuard(sender);
  if (commitGuard !== undefined && !commitGuard()) {
    return;
  }
  if (!selectDaemonApprovalMode()) {
    await applyLocalMode(req, { commitGuard });
    return;
  }

  const requestKey = approvalModeRequestKey(req);
  const requestNumber = ++approvalModeRequestCounter;
  latestStartedApprovalModeRequestByChat.set(requestKey, requestNumber);
  let inFlight = inFlightApprovalModeRequestsByChat.get(requestKey);
  if (!inFlight) {
    inFlight = new Map();
    inFlightApprovalModeRequestsByChat.set(requestKey, inFlight);
  }
  inFlight.set(requestNumber, req.mode);
  activeApprovalModeRequestsByChat.set(
    requestKey,
    (activeApprovalModeRequestsByChat.get(requestKey) ?? 0) + 1,
  );
  try {
    await setApprovalModeOnSelectedHost(
      req,
      applyLocalMode,
      sessionProvider,
      commitGuard,
      requestNumber,
    );
  } finally {
    const requests = inFlightApprovalModeRequestsByChat.get(requestKey);
    requests?.delete(requestNumber);
    if (requests?.size === 0)
      inFlightApprovalModeRequestsByChat.delete(requestKey);
    const remaining =
      (activeApprovalModeRequestsByChat.get(requestKey) ?? 1) - 1;
    if (remaining <= 0) {
      activeApprovalModeRequestsByChat.delete(requestKey);
      latestSentApprovalModeRequestByChat.delete(requestKey);
      latestStartedApprovalModeRequestByChat.delete(requestKey);
      latestLocalRestrictionByChat.delete(requestKey);
    } else {
      activeApprovalModeRequestsByChat.set(requestKey, remaining);
    }
  }
}

async function setApprovalModeOnSelectedHost(
  req: ApprovalModeSetRequest,
  applyLocalMode: ApprovalModeApplier,
  sessionProvider: () => Promise<DaemonApprovalRulesSessionClient | null>,
  commitGuard: (() => boolean) | undefined,
  requestNumber: number,
): Promise<void> {
  const liveMode = getLiveApprovalMode(
    req.projectId,
    req.worktreeId,
    req.chatId,
  );
  const pendingMode = getPendingApprovalMode(
    req.projectId,
    req.worktreeId,
    req.chatId,
  );
  // Classify escalation vs downgrade solely from trusted live state, never
  // caller-supplied `req.previousMode`. When there is no live entry, treat the
  // transition as an escalation so daemon approval runs before `applyLocalMode`.
  const currentAuthorityMode = liveMode;
  const restrictsCurrentAuthority =
    currentAuthorityMode !== undefined &&
    isApprovalModeDowngrade(currentAuthorityMode, req.mode);
  const widensCurrentAuthority =
    currentAuthorityMode !== undefined &&
    isApprovalModeDowngrade(req.mode, currentAuthorityMode);
  const cancelsPendingEscalation =
    pendingMode !== undefined && isApprovalModeDowngrade(pendingMode, req.mode);
  // Ask is the narrowest mode, so a chat with no live entry (a cold chat, or
  // a terminal that holds its own saved mode) is restricted locally first
  // too, and stays restricted while the daemon is unavailable (CAN-9909).
  const isLocalDowngrade =
    (currentAuthorityMode === undefined && req.mode === 'ask') ||
    (currentAuthorityMode !== undefined &&
      (restrictsCurrentAuthority ||
        (cancelsPendingEscalation && !widensCurrentAuthority)));
  const mayWidenAuthority =
    (widensCurrentAuthority && currentAuthorityMode !== undefined) ||
    (currentAuthorityMode === undefined && req.mode !== 'ask');

  if (isLocalDowngrade) {
    // Restrict live local sessions synchronously first so their downgrade
    // prefix claims a newer transition generation (invalidating any in-flight
    // escalation) and restricts active runtimes before any daemon round-trip.
    // The applier reports when it left this restriction unapplied (a chat
    // with no live entry waits for its saved mode, and a newer transition can
    // overtake it there): the request then fails rather than report a
    // restriction this machine does not hold (CAN-9909).
    latestLocalRestrictionByChat.set(
      approvalModeRequestKey(req),
      requestNumber,
    );
    let abandoned = false;
    const localApplied = applyLocalMode(req, {
      commitGuard,
      onAbandoned: () => {
        abandoned = true;
      },
    });
    const localPending = localApplied.then(() => {
      if (abandoned) throw modeChangeNotApplied();
    });
    // Observed below on every path; never an unhandled rejection meanwhile.
    localPending.catch(() => undefined);
    const session = await sessionProvider();
    if (commitGuard !== undefined && !commitGuard()) {
      await localPending;
      return;
    }
    if (
      !session ||
      !session.manifest.has('operations', 'core.approval.mode.set')
    ) {
      await localPending;
      throw daemonUnavailable('core.approval.mode.set');
    }
    if (isNewerApprovalModeRequestSent(req, requestNumber)) {
      // A newer request for this chat already reached the daemon and owns its
      // mode: sending this older downgrade now would overwrite it, and the
      // caller is told it did not take effect (CAN-9909).
      await localPending;
      throw modeChangeNotApplied();
    }
    const idempotencyKey = randomUUID();
    const daemonPending = runMutationInstruction(session, idempotencyKey, () =>
      sendTrackedApprovalModeSet(
        session,
        req,
        requestNumber,
        req.mode,
        currentAuthorityMode,
        idempotencyKey,
      ),
    );
    const [localResult, daemonResult] = await Promise.allSettled([
      localPending,
      daemonPending,
    ]);
    if (localResult.status === 'rejected') throw localResult.reason;
    if (daemonResult.status === 'rejected') throw daemonResult.reason;
    // A newer change for this chat overtook this one while it waited on its
    // reply: the chat's mode is that change's now (CAN-9909).
    if (isApprovalModeRequestOvertaken(req, requestNumber))
      throw modeChangeNotApplied();
    return;
  }

  // A chat with no live entry asking for Auto may be narrowing a saved Full
  // Access (a restored terminal holds its own saved mode), which this machine
  // cannot tell before the daemon answers. Ask is never wider than any saved
  // mode, so the chat is restricted to Ask locally first; Auto applies only
  // once the daemon approves it, and a failure leaves the chat at Ask
  // (CAN-9909).
  if (currentAuthorityMode === undefined && req.mode === 'auto') {
    latestLocalRestrictionByChat.set(
      approvalModeRequestKey(req),
      requestNumber,
    );
    await applyLocalMode({ ...req, mode: 'ask' }, { commitGuard });
    // A newer change started while the restriction saved owns the chat now;
    // this older Auto never takes a fresh generation over it.
    if (isNewerApprovalModeRequestStarted(req, requestNumber))
      throw modeChangeNotApplied();
  }

  // Reserve the transition generation synchronously BEFORE awaiting the daemon
  // so an intervening downgrade supersedes this escalation and prevents a
  // delayed daemon reply from overriding the user's newer restriction.
  const preGen = beginApprovalModeTransition(
    req.projectId,
    req.worktreeId,
    req.chatId,
    req.mode,
  );
  try {
    const session = await sessionProvider();
    if (
      !isApprovalModeTransitionCurrent(
        req.projectId,
        req.worktreeId,
        req.chatId,
        preGen,
      )
    ) {
      // A newer change overtook this one: it never applies, and the caller
      // is told so rather than shown a mode that is not in effect.
      throw modeChangeNotApplied();
    }
    if (commitGuard !== undefined && !commitGuard()) {
      return;
    }
    if (
      !session ||
      !session.manifest.has('operations', 'core.approval.mode.set')
    ) {
      throw daemonUnavailable('core.approval.mode.set');
    }

    const idempotencyKey = randomUUID();
    await runMutationInstruction(session, idempotencyKey, () =>
      sendTrackedApprovalModeSet(
        session,
        req,
        requestNumber,
        req.mode,
        currentAuthorityMode,
        idempotencyKey,
      ),
    );

    if (
      !isApprovalModeTransitionCurrent(
        req.projectId,
        req.worktreeId,
        req.chatId,
        preGen,
      )
    ) {
      // An intervening transition superseded this escalation while the daemon
      // call was in flight: do NOT apply locally, and never carry an
      // uncommitted pending widening (its own pairing check or commit may still
      // fail). Best-effort reconcile the daemon only down to the strictest
      // current committed live or pending mode (falling back to 'ask'), and
      // only while no newer request for this chat has reached the daemon: that
      // request owns the daemon's mode now, and rolls itself back if it is not
      // kept locally (compare-and-set, CAN-9909).
      const liveModeAfterSend = getLiveApprovalMode(
        req.projectId,
        req.worktreeId,
        req.chatId,
      );
      const supersedingMode = boundingApprovalMode(
        req.projectId,
        req.worktreeId,
        req.chatId,
        liveModeAfterSend ?? 'ask',
      );
      if (isApprovalModeDowngrade(req.mode, supersedingMode)) {
        await rollBackDaemonApprovalMode(
          session,
          req,
          requestNumber,
          supersedingMode,
        );
      }
      throw modeChangeNotApplied();
    }

    // The mode the daemon returns to when this widening is not kept locally:
    // the chat's previously saved mode as the local applier read it, else
    // the trusted live mode. Only a chat with no known mode at all falls back
    // to `ask`. Clamped like the local rollback, so the daemon never ends up
    // wider than this machine.
    let reportedPreviousMode: { mode: ApprovalMode | undefined } | undefined;
    const daemonRollbackMode = (): ApprovalMode => {
      const target =
        (reportedPreviousMode !== undefined
          ? reportedPreviousMode.mode
          : (getLiveApprovalMode(req.projectId, req.worktreeId, req.chatId) ??
            currentAuthorityMode)) ?? 'ask';
      return (
        clampToLiveApprovalMode(
          req.projectId,
          req.worktreeId,
          req.chatId,
          target,
        ) ?? target
      );
    };

    if (commitGuard !== undefined && !commitGuard()) {
      // Pairing was revoked while the daemon call was in flight: do NOT apply
      // locally, and best-effort roll back daemon authority if it could widen.
      if (mayWidenAuthority) {
        await rollBackDaemonApprovalMode(
          session,
          req,
          requestNumber,
          daemonRollbackMode(),
        );
      }
      return;
    }

    let abandoned = false;
    try {
      await applyLocalMode(req, {
        commitGuard,
        onPreviousMode: (mode) => {
          reportedPreviousMode = { mode };
        },
        onAbandoned: () => {
          abandoned = true;
        },
      });
    } catch (error) {
      if (mayWidenAuthority) {
        // Best-effort fail-closed rollback on the daemon if local canonical
        // commit or session escalation failed after the daemon recorded it,
        // unless a newer request for this chat has been sent since.
        await rollBackDaemonApprovalMode(
          session,
          req,
          requestNumber,
          daemonRollbackMode(),
        );
      }
      throw error;
    }
    if (abandoned) {
      // The applier refused the widening (pairing revoked) or a newer
      // transition overtook it: the daemon must not keep the wider mode, and
      // the caller is told the change did not apply.
      if (mayWidenAuthority) {
        await rollBackDaemonApprovalMode(
          session,
          req,
          requestNumber,
          daemonRollbackMode(),
        );
      }
      throw modeChangeNotApplied();
    }
  } finally {
    endApprovalModeTransition(
      req.projectId,
      req.worktreeId,
      req.chatId,
      preGen,
    );
  }
}
