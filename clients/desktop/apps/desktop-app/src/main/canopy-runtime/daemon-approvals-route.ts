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
  ApprovalModeSetResponse,
  ApprovalResolvedDefaultRequest,
  ApprovalRule,
  ApprovalRuleAddRequest,
  ApprovalRuleRemoveRequest,
  ApprovalRulesListRequest,
  ApprovalRulesListResponse,
  QueuedHookApprovalStatus,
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
import { isWaitingHookPlaceholder } from '../lib/hook-chat-placeholders';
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

export const DAEMON_APPROVAL_RULES_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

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

export function selectDaemonApprovalRules(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null && DAEMON_APPROVAL_RULES_PLATFORMS[platform] === true
  );
}

export function selectDaemonApprovalMode(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return platform !== null && DAEMON_APPROVAL_MODE_PLATFORMS[platform] === true;
}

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
    return {
      project: result.project.map(fromPortableApprovalRule),
      global: result.global.map(fromPortableApprovalRule),
    };
  } catch (error) {
    handleQueryError(error, session, 'core.approval.rules.list');
  }
}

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
    throw daemonUnavailable('core.approval.rule.add');
  }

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
    throw daemonUnavailable('core.approval.rule.remove');
  }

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

export interface ApprovalModeApplyOptions {
  readonly onQueued?: (
    settlement: Promise<QueuedHookApprovalStatus | undefined>,
  ) => void;
  readonly commitGuard?: () => boolean;
  readonly onPreviousMode?: (mode: ApprovalMode | undefined) => void;
  readonly onAbandoned?: () => void;
}

export type ApprovalModeApplier = (
  req: ApprovalModeSetRequest,
  options?: ApprovalModeApplyOptions,
) => Promise<void>;

const latestSentApprovalModeRequestByChat = new Map<string, number>();
const latestStartedApprovalModeRequestByChat = new Map<string, number>();
const latestLocalRestrictionByChat = new Map<string, number>();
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

function isApprovalModeRequestOvertaken(
  req: ApprovalModeSetRequest,
  requestNumber: number,
): boolean {
  if (isNewerApprovalModeRequestSent(req, requestNumber)) return true;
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

function isNewerApprovalModeRequestStarted(
  req: ApprovalModeSetRequest,
  requestNumber: number,
): boolean {
  const latest = latestStartedApprovalModeRequestByChat.get(
    approvalModeRequestKey(req),
  );
  return latest !== undefined && latest > requestNumber;
}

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
  markSent();
  return result;
}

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

export async function setApprovalModeInDaemon(
  req: ApprovalModeSetRequest,
  sender: object,
  applyLocalMode: ApprovalModeApplier | null,
  sessionProvider: () => Promise<DaemonApprovalRulesSessionClient | null> = trySessionBeforeSend,
): Promise<void | ApprovalModeSetResponse> {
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
    if (isWaitingHookPlaceholder(req)) throw modeChangeNotApplied();
    return;
  }
  let settlement: Promise<QueuedHookApprovalStatus | undefined> | undefined;
  let chatApprovalMode: ApprovalMode | undefined;
  const apply: ApprovalModeApplier = isWaitingHookPlaceholder(req)
    ? (request, options) => {
        settlement = undefined;
        chatApprovalMode = request.mode;
        return applyLocalMode(request, {
          ...options,
          onQueued: (result) => {
            settlement = result;
            chatApprovalMode = undefined;
          },
        });
      }
    : applyLocalMode;
  if (!selectDaemonApprovalMode()) {
    await apply(req, { commitGuard });
    if (settlement) return { queuedHookStatus: await settlement };
    if (chatApprovalMode) return { chatApprovalMode };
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
      apply,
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
  if (settlement) return { queuedHookStatus: await settlement };
  if (chatApprovalMode) return { chatApprovalMode };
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
  const currentAuthorityMode = liveMode;
  const restrictsCurrentAuthority =
    currentAuthorityMode !== undefined &&
    isApprovalModeDowngrade(currentAuthorityMode, req.mode);
  const widensCurrentAuthority =
    currentAuthorityMode !== undefined &&
    isApprovalModeDowngrade(req.mode, currentAuthorityMode);
  const cancelsPendingEscalation =
    pendingMode !== undefined && isApprovalModeDowngrade(pendingMode, req.mode);
  const isLocalDowngrade =
    (currentAuthorityMode === undefined && req.mode === 'ask') ||
    (currentAuthorityMode !== undefined &&
      (restrictsCurrentAuthority ||
        (cancelsPendingEscalation && !widensCurrentAuthority)));
  const mayWidenAuthority =
    (widensCurrentAuthority && currentAuthorityMode !== undefined) ||
    (currentAuthorityMode === undefined && req.mode !== 'ask');

  if (isLocalDowngrade) {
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
    if (isApprovalModeRequestOvertaken(req, requestNumber))
      throw modeChangeNotApplied();
    return;
  }

  if (currentAuthorityMode === undefined && req.mode === 'auto') {
    latestLocalRestrictionByChat.set(
      approvalModeRequestKey(req),
      requestNumber,
    );
    await applyLocalMode({ ...req, mode: 'ask' }, { commitGuard });
    if (isNewerApprovalModeRequestStarted(req, requestNumber))
      throw modeChangeNotApplied();
  }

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
      throw modeChangeNotApplied();
    }
    if (commitGuard !== undefined && !commitGuard()) {
      if (isWaitingHookPlaceholder(req)) throw modeChangeNotApplied();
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
      if (mayWidenAuthority) {
        await rollBackDaemonApprovalMode(
          session,
          req,
          requestNumber,
          daemonRollbackMode(),
        );
      }
      if (isWaitingHookPlaceholder(req)) throw modeChangeNotApplied();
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
