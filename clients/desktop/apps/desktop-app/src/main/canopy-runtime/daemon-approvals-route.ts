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
 * On macOS and Linux, approval rules, default-mode resolution, and mode
 * transitions route strictly to the daemon over main's own proven peer session
 * with zero silent fallback to Electron main's legacy writer when the daemon
 * is latched or unreachable (typed `unavailable` failure instead). Remote-
 * control bridge senders check `remoteBridgeCommitGuard` synchronously at IPC
 * entry and again before daemon dispatch so a revoked or closed bridge commits
 * nothing.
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
 * All five operations require the launching desktop's proven peer. Windows
 * can prove that identity too. Its route switches with the follow-up that
 * moves live enforcement and separates attached-reader grants (CAN-9909).
 */
export const DAEMON_APPROVAL_RULES_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: false,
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
 * Whether this host routes approval rules and mode operations strictly through
 * the core daemon (macOS and Linux). Never falls back to Electron main's
 * legacy writer on selected hosts when the daemon is latched or unreachable.
 */
export function selectDaemonApprovalRules(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null && DAEMON_APPROVAL_RULES_PLATFORMS[platform] === true
  );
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
              const retrySession = await requireSession(
                options.sessionProvider,
                options.operation,
              );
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
    { signal: session.signal },
  );
}

/**
 * `IPC_CHANNELS.approvalRulesList` routed through `core.approval.rules.list`
 * on selected hosts. Selected hosts never fall back to Electron main's legacy
 * reader when the daemon is unavailable; only unselected hosts (Windows) run
 * `inProcess`.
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
  if (!selectDaemonApprovalRules()) {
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

  const session = await requireSession(
    sessionProvider,
    'core.approval.defaultMode.resolve',
  );
  try {
    const { value, confirmed } = await readPreferencesApprovalAuthority(
      async () => {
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
    const { daemonResult: result, localPrefs } = value;
    const workspaceApprovals =
      await readWorkspaceApprovalsResult(resolvedProjectId);
    if (workspaceApprovals.status === 'unreadable') {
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
 * fails closed with a typed error when the daemon is unavailable (never
 * falling back to Electron main's legacy writer), and propagates uncertain
 * outcomes into Electron main enforcement.
 */
export async function addApprovalRuleInDaemon(
  req: ApprovalRuleAddRequest,
  sender: object,
  inProcess: () => Promise<void>,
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
    await inProcess();
    return;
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
 * with a typed error when the daemon is unavailable (never falling back to
 * Electron main's legacy writer), and propagates uncertain outcomes into
 * Electron main enforcement.
 */
export async function removeApprovalRuleInDaemon(
  req: ApprovalRuleRemoveRequest,
  sender: object,
  inProcess: () => Promise<void>,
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
    await inProcess();
    return;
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

  await runGlobalRuleMutation({
    operation: 'core.approval.rule.remove',
    narrowsFileWrites: true,
    commitGuard,
    sessionProvider,
    captureAuthority: async (readAuthorityDirect) => {
      const captured =
        await capturePreferencesAuthorityBeforeSend(readAuthorityDirect);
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
 * `IPC_CHANNELS.approvalModeSet` routed through `core.approval.mode.set` on
 * selected hosts, keeping synchronous remote-bridge commit guard semantics,
 * synchronous transition generation fencing before awaiting the daemon, and
 * fail-closed downgrade ordering against live Electron main sessions.
 */
export async function setApprovalModeInDaemon(
  req: ApprovalModeSetRequest,
  sender: object,
  applyLocalMode: ((req: ApprovalModeSetRequest) => Promise<void>) | null,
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
  if (!selectDaemonApprovalRules()) {
    await applyLocalMode(req);
    return;
  }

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
  const currentAuthorityMode = liveMode ?? req.previousMode;
  const restrictsCurrentAuthority =
    currentAuthorityMode !== undefined &&
    isApprovalModeDowngrade(currentAuthorityMode, req.mode);
  const widensCurrentAuthority =
    currentAuthorityMode !== undefined &&
    isApprovalModeDowngrade(req.mode, currentAuthorityMode);
  const cancelsPendingEscalation =
    pendingMode !== undefined && isApprovalModeDowngrade(pendingMode, req.mode);
  const isLocalDowngrade =
    restrictsCurrentAuthority ||
    (cancelsPendingEscalation && !widensCurrentAuthority);

  if (isLocalDowngrade) {
    // Restrict live local sessions synchronously first so their downgrade
    // prefix claims a newer transition generation (invalidating any in-flight
    // escalation) and restricts active runtimes before any daemon round-trip.
    const localPending = applyLocalMode(req);
    const session = await sessionProvider();
    if (
      !session ||
      !session.manifest.has('operations', 'core.approval.mode.set')
    ) {
      await localPending;
      throw daemonUnavailable('core.approval.mode.set');
    }
    const idempotencyKey = randomUUID();
    const daemonPending = runMutationInstruction(session, idempotencyKey, () =>
      sendApprovalModeSet(
        session,
        req,
        req.mode,
        req.previousMode,
        idempotencyKey,
      ),
    );
    const [localResult, daemonResult] = await Promise.allSettled([
      localPending,
      daemonPending,
    ]);
    if (localResult.status === 'rejected') throw localResult.reason;
    if (daemonResult.status === 'rejected') throw daemonResult.reason;
    return;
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
      return;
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
      sendApprovalModeSet(
        session,
        req,
        req.mode,
        req.previousMode,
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
      // An intervening transition (e.g., downgrade to 'ask') superseded this
      // escalation while the daemon call was in flight: do NOT apply locally,
      // and best-effort reconcile the daemon back to the superseding mode.
      const supersedingMode =
        getPendingApprovalMode(req.projectId, req.worktreeId, req.chatId) ??
        getLiveApprovalMode(req.projectId, req.worktreeId, req.chatId) ??
        'ask';
      await sendApprovalModeSet(
        session,
        req,
        supersedingMode,
        req.mode,
        randomUUID(),
      ).catch(() => undefined);
      return;
    }

    try {
      await applyLocalMode(req);
    } catch (error) {
      if (widensCurrentAuthority && currentAuthorityMode !== undefined) {
        // Best-effort fail-closed rollback on the daemon if local canonical
        // commit or session escalation failed after the daemon recorded it.
        await sendApprovalModeSet(
          session,
          req,
          currentAuthorityMode,
          req.mode,
          randomUUID(),
        ).catch(() => undefined);
      }
      throw error;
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
