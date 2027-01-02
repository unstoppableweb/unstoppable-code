import { randomUUID } from 'node:crypto';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import type { SummaryCadence } from '@canopy/core-runtime/node/summary';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_SUMMARY_GRANTS,
  isUnknownKeyedWriteOutcome,
  type CanopyCallerDescriptor,
  type WorkerPipelineHostRequest,
} from '@canopy/protocol/canopy-core';
import {
  ensureDaemonPipelineOwnerSettlement,
  onDaemonPipelineOwnerClosed,
  setDaemonPipelineOwnerScopeHandler,
  type DaemonPipelineOwnerAnswer,
} from '../pipelines/daemon-pipeline-owner';
import { worktreeChatsWork } from './chats-working-port';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  peekElectronDaemonHost,
} from './electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { isDaemonOwnerClaimUnsupported } from './electron-daemon-owner';
import { isDaemonWorktreeFolderId } from './daemon-worktree-read-route';
import {
  asOperationError,
  isLeaseRefusal,
} from './electron-daemon-worktree-access';

export const DAEMON_SUMMARY_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const ACTIVE_TURNS_WAIT_MS = 4_000;
const SUMMARY_OWNER_SCOPE = 'core:summary';
const SUMMARY_WRITE_CLIENT_ID = 'electron-main:summary-writes';

const owner = new AbortController();
let ownerHandlerRegistered = false;
const activeDaemonSummaryGenerations = new Map<string, number>();
const activeDaemonSummaryPromises = new Map<string, Set<Promise<unknown>>>();
const activeDaemonSummaryAborters = new Map<string, Set<() => void>>();
const fencedCleanupScopes = new Map<string, number>();
const scopeCancelGeneration = new Map<string, number>();
const pendingRefreshAdmissionChecks = new Map<string, () => void>();
const pendingUncertainRefreshKeys = new Map<string, string[]>();

function generationScopeKey(workspaceId: string, worktreeId: string): string {
  return `${workspaceId}\u0000${worktreeId}`;
}

function abortActiveScopeCallbacks(key: string): void {
  const aborters = activeDaemonSummaryAborters.get(key);
  if (!aborters) return;
  for (const abort of Array.from(aborters)) {
    abort();
  }
}

export function fenceWorktreeSummaryScope(
  workspaceId: string,
  worktreeId: string,
): () => void {
  const key = generationScopeKey(workspaceId, worktreeId);
  scopeCancelGeneration.set(key, (scopeCancelGeneration.get(key) ?? 0) + 1);
  fencedCleanupScopes.set(key, (fencedCleanupScopes.get(key) ?? 0) + 1);
  abortActiveScopeCallbacks(key);
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    const remaining = (fencedCleanupScopes.get(key) ?? 1) - 1;
    if (remaining <= 0) fencedCleanupScopes.delete(key);
    else fencedCleanupScopes.set(key, remaining);
  };
}

function isScopeFencedOrCancelled(key: string, capturedGen: number): boolean {
  return (
    (fencedCleanupScopes.get(key) ?? 0) > 0 ||
    (scopeCancelGeneration.get(key) ?? 0) !== capturedGen
  );
}

async function drainActiveScopeCallbacks(key: string): Promise<void> {
  while (true) {
    const active = activeDaemonSummaryPromises.get(key);
    if (!active || active.size === 0) return;
    await Promise.allSettled(Array.from(active));
  }
}

export function isDaemonSummaryGenerating(
  workspaceId: string,
  worktreeId: string,
): boolean {
  return (
    (activeDaemonSummaryGenerations.get(
      generationScopeKey(workspaceId, worktreeId),
    ) ?? 0) > 0
  );
}

export function selectDaemonSummaryWriteHost(): boolean {
  try {
    const platform = hostPlatformOperatingSystem();
    return DAEMON_SUMMARY_WRITE_PLATFORMS[platform] === true;
  } catch {
    return false;
  }
}

function daemonSummaryUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_idempotency_key' },
  });
}

function daemonSummaryNotAccepting(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'cancelled',
    message: 'The desktop core is not accepting summary requests.',
    retry: { kind: 'never' },
  });
}

function ownerFailure(message: string): DaemonPipelineOwnerAnswer {
  return {
    result: {
      status: 'failure',
      failureReason: null,
      message,
      outputs: {},
    },
  };
}

function bindOwnerCallbackSignal(
  envelope: WorkerPipelineHostRequest,
  brokerSignal: AbortSignal,
): {
  readonly signal: AbortSignal;
  readonly abort: () => void;
  readonly dispose: () => void;
} | null {
  const deadlineMs = Date.parse(envelope.deadlineAt);
  if (!Number.isFinite(deadlineMs)) return null;
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0 || brokerSignal.aborted || owner.signal.aborted) {
    return null;
  }
  const bound = new AbortController();
  const abort = (): void => {
    if (!bound.signal.aborted) bound.abort();
  };
  brokerSignal.addEventListener('abort', abort, { once: true });
  owner.signal.addEventListener('abort', abort, { once: true });
  const offClosed = onDaemonPipelineOwnerClosed(abort);
  const timer = setTimeout(abort, remainingMs);
  timer.unref?.();
  return {
    signal: bound.signal,
    abort,
    dispose: (): void => {
      clearTimeout(timer);
      offClosed();
      brokerSignal.removeEventListener('abort', abort);
      owner.signal.removeEventListener('abort', abort);
    },
  };
}

async function handleSummaryOwnerRequest(
  envelope: WorkerPipelineHostRequest,
  signal: AbortSignal,
): Promise<DaemonPipelineOwnerAnswer> {
  const req = envelope.request;
  if (req.action === 'owner.summary.checkAdmission') {
    const check = pendingRefreshAdmissionChecks.get(req.authorizationCheckId);
    if (!check || signal.aborted) {
      return {
        result: {
          status: 'owner',
          value: { kind: 'summary.checkAdmission', authorized: false },
        },
      };
    }
    try {
      check();
      return {
        result: {
          status: 'owner',
          value: { kind: 'summary.checkAdmission', authorized: true },
        },
      };
    } catch {
      return {
        result: {
          status: 'owner',
          value: { kind: 'summary.checkAdmission', authorized: false },
        },
      };
    }
  }
  if (req.action === 'owner.summary.hasActiveTurns') {
    if (
      !isDaemonWorktreeFolderId(req.workspaceId) ||
      !isValidId(req.worktreeId)
    ) {
      return ownerFailure('Invalid summary scope.');
    }
    const active = await worktreeChatsWork(
      { projectId: req.workspaceId, worktreeId: req.worktreeId },
      ACTIVE_TURNS_WAIT_MS,
    );
    return {
      result: {
        status: 'owner',
        value: { kind: 'summary.hasActiveTurns', active },
      },
    };
  }
  if (req.action !== 'owner.summary.generate') {
    return ownerFailure(`Unsupported summary owner request ${req.action}.`);
  }
  if (
    !isDaemonWorktreeFolderId(req.workspaceId) ||
    !isValidId(req.worktreeId)
  ) {
    return ownerFailure('Invalid summary scope.');
  }
  const key = generationScopeKey(req.workspaceId, req.worktreeId);
  if ((fencedCleanupScopes.get(key) ?? 0) > 0) {
    return {
      result: {
        status: 'owner',
        value: {
          kind: 'summary.generate',
          result: 'cancelled',
        },
      },
    };
  }
  const bound = bindOwnerCallbackSignal(envelope, signal);
  if (!bound) {
    return {
      result: {
        status: 'owner',
        value: {
          kind: 'summary.generate',
          result: 'cancelled',
        },
      },
    };
  }
  activeDaemonSummaryGenerations.set(
    key,
    (activeDaemonSummaryGenerations.get(key) ?? 0) + 1,
  );
  let scopeAborters = activeDaemonSummaryAborters.get(key);
  if (!scopeAborters) {
    scopeAborters = new Set();
    activeDaemonSummaryAborters.set(key, scopeAborters);
  }
  scopeAborters.add(bound.abort);
  const runPromise = (async (): Promise<DaemonPipelineOwnerAnswer> => {
    try {
      const { generateDesktopWorktreeSummary } =
        await import('../lib/worktree-summary-scheduler');
      const outcome = await generateDesktopWorktreeSummary(
        req.workspaceId,
        req.worktreeId,
        req.mode,
        bound.signal,
      );
      return {
        result: {
          status: 'owner',
          value: {
            kind: 'summary.generate',
            ...outcome,
          },
        },
      };
    } catch {
      return ownerFailure('Summary generation failed.');
    } finally {
      bound.dispose();
      const aborters = activeDaemonSummaryAborters.get(key);
      aborters?.delete(bound.abort);
      if (aborters && aborters.size === 0) {
        activeDaemonSummaryAborters.delete(key);
      }
      const remaining = (activeDaemonSummaryGenerations.get(key) ?? 1) - 1;
      if (remaining <= 0) activeDaemonSummaryGenerations.delete(key);
      else activeDaemonSummaryGenerations.set(key, remaining);
    }
  })();
  let scopeSet = activeDaemonSummaryPromises.get(key);
  if (!scopeSet) {
    scopeSet = new Set();
    activeDaemonSummaryPromises.set(key, scopeSet);
  }
  scopeSet.add(runPromise);
  void runPromise.finally(() => {
    const current = activeDaemonSummaryPromises.get(key);
    current?.delete(runPromise);
    if (current && current.size === 0) activeDaemonSummaryPromises.delete(key);
  });
  return runPromise;
}

export function registerDaemonSummaryOwnerHandler(): void {
  if (ownerHandlerRegistered) return;
  setDaemonPipelineOwnerScopeHandler(
    SUMMARY_OWNER_SCOPE,
    handleSummaryOwnerRequest,
  );
  ownerHandlerRegistered = true;
}

export function unregisterDaemonSummaryOwnerHandler(): void {
  setDaemonPipelineOwnerScopeHandler(SUMMARY_OWNER_SCOPE, null);
  ownerHandlerRegistered = false;
}

async function ensureDaemonSummaryOwnerReady(): Promise<void> {
  registerDaemonSummaryOwnerHandler();
  await ensureDaemonPipelineOwnerSettlement();
}

type DaemonSummaryOperation =
  | 'core.worktree.summary.refresh'
  | 'core.worktree.summary.schedule'
  | 'core.worktree.summary.cancel';

type DaemonSummarySend<Result> = (
  session: ElectronDaemonClient,
) => Promise<Result>;

async function sendSummaryInstruction<Result>(
  operation: DaemonSummaryOperation,
  send: DaemonSummarySend<Result>,
  options?: {
    readonly requireOwner?: boolean;
    readonly beforeSend?: () => void;
    readonly onDispatched?: () => void;
    readonly signal?: AbortSignal;
  },
): Promise<Result | null> {
  if (options?.signal?.aborted) {
    throw new CanopyOperationError({
      kind: 'cancelled',
      message: 'The summary request was cancelled.',
      retry: { kind: 'never' },
    });
  }
  if (getElectronDaemonHealth().isLatched()) {
    throw daemonSummaryUnavailable();
  }
  getElectronDaemonHealth().setConsumerEnabled('worktree_reads', true);

  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    const reason =
      daemonUnreachableReason(markUnreachable(error, 'host_unavailable')) ??
      'host_unavailable';
    getElectronDaemonHealth().noteFallback('worktree_reads', reason);
    throw daemonSummaryUnavailable();
  }

  let session: ElectronDaemonClient;
  try {
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: SUMMARY_WRITE_CLIENT_ID,
      authorityId,
      interfaceKind: 'desktop',
      grants: [CORE_SUMMARY_GRANTS.write],
    };
    session = (await getElectronDaemonConnections().get(caller, owner.signal))
      .client;
  } catch (error) {
    const wrapped =
      owner.signal.aborted || daemonUnreachableReason(error) !== null
        ? error
        : markUnreachable(error, 'connection_lost');
    const reason = daemonUnreachableReason(wrapped);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('worktree_reads', reason);
    }
    throw daemonSummaryUnavailable();
  }

  if (!session.manifest.has('operations', operation)) {
    return null;
  }

  if (options?.requireOwner !== false) {
    try {
      await ensureDaemonSummaryOwnerReady();
    } catch (error) {
      if (isDaemonOwnerClaimUnsupported(error)) {
        return null;
      }
      const reason = daemonUnreachableReason(error);
      if (reason !== null) {
        getElectronDaemonHealth().noteFallback('worktree_reads', reason);
      }
      throw daemonSummaryUnavailable();
    }
  }

  if (options?.signal?.aborted) {
    throw new CanopyOperationError({
      kind: 'cancelled',
      message: 'The summary request was cancelled.',
      retry: { kind: 'never' },
    });
  }
  options?.beforeSend?.();
  options?.onDispatched?.();

  try {
    return await send(session);
  } catch (error) {
    const wrapped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    const reason = daemonUnreachableReason(wrapped);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('worktree_reads', reason);
      throw daemonSummaryUnavailable();
    }
    if (isLeaseRefusal(wrapped)) {
      throw daemonSummaryUnavailable();
    }
    throw asOperationError(wrapped);
  }
}

export async function refreshWorktreeSummaryInDaemon(
  workspaceId: string,
  worktreeId: string,
  beforeAdmit: (() => void) | undefined,
  inProcess: () => Promise<void>,
  isAccepting?: () => boolean,
): Promise<void> {
  if (isAccepting && !isAccepting()) {
    throw daemonSummaryNotAccepting();
  }
  const key = generationScopeKey(workspaceId, worktreeId);
  const cancelGen = scopeCancelGeneration.get(key) ?? 0;
  if (isScopeFencedOrCancelled(key, cancelGen)) {
    throw daemonSummaryNotAccepting();
  }
  beforeAdmit?.();
  if (
    !isDaemonWorktreeFolderId(workspaceId) ||
    !isValidId(worktreeId) ||
    !selectDaemonSummaryWriteHost()
  ) {
    await inProcess();
    return;
  }
  const pendingQueue = pendingUncertainRefreshKeys.get(key);
  const reclaimedKey = pendingQueue?.shift();
  if (pendingQueue && pendingQueue.length === 0) {
    pendingUncertainRefreshKeys.delete(key);
  }
  const idempotencyKey = reclaimedKey ?? randomUUID();
  const returnKeyToFront = (): void => {
    const current = pendingUncertainRefreshKeys.get(key) ?? [];
    current.unshift(idempotencyKey);
    pendingUncertainRefreshKeys.set(key, current);
  };
  const authorizationCheckId = beforeAdmit ? randomUUID() : undefined;
  if (beforeAdmit && authorizationCheckId) {
    pendingRefreshAdmissionChecks.set(authorizationCheckId, beforeAdmit);
  }
  let dispatched = false;
  try {
    const answer = await sendSummaryInstruction(
      'core.worktree.summary.refresh',
      (session) =>
        session.instruction('core.worktree.summary.refresh', {
          workspaceId,
          worktreeId,
          ...(authorizationCheckId ? { authorizationCheckId } : {}),
          _meta: { idempotencyKey },
        }),
      {
        beforeSend: () => {
          if (
            (isAccepting && !isAccepting()) ||
            isScopeFencedOrCancelled(key, cancelGen)
          ) {
            throw daemonSummaryNotAccepting();
          }
          beforeAdmit?.();
        },
        onDispatched: () => {
          dispatched = true;
        },
      },
    );
    if (answer === null) {
      if (reclaimedKey !== undefined) returnKeyToFront();
      if (
        (isAccepting && !isAccepting()) ||
        isScopeFencedOrCancelled(key, cancelGen)
      ) {
        throw daemonSummaryNotAccepting();
      }
      beforeAdmit?.();
      await inProcess();
      return;
    }
  } catch (error) {
    if (!dispatched && reclaimedKey !== undefined) {
      returnKeyToFront();
    } else if (
      dispatched &&
      error instanceof CanopyOperationError &&
      isUnknownKeyedWriteOutcome(error.payload)
    ) {
      if (reclaimedKey !== undefined) {
        returnKeyToFront();
      } else {
        const current = pendingUncertainRefreshKeys.get(key) ?? [];
        current.push(idempotencyKey);
        pendingUncertainRefreshKeys.set(key, current);
      }
    }
    throw error;
  } finally {
    if (authorizationCheckId) {
      pendingRefreshAdmissionChecks.delete(authorizationCheckId);
    }
  }
}

export async function scheduleWorktreeSummaryInDaemon(
  workspaceId: string,
  worktreeId: string,
  cadence: SummaryCadence,
  inProcess: () => Promise<void>,
  isAccepting?: () => boolean,
): Promise<void> {
  if (isAccepting && !isAccepting()) return;
  const key = generationScopeKey(workspaceId, worktreeId);
  const cancelGen = scopeCancelGeneration.get(key) ?? 0;
  if (isScopeFencedOrCancelled(key, cancelGen)) return;
  if (
    !isDaemonWorktreeFolderId(workspaceId) ||
    !isValidId(worktreeId) ||
    !selectDaemonSummaryWriteHost()
  ) {
    await inProcess();
    return;
  }
  const answer = await sendSummaryInstruction(
    'core.worktree.summary.schedule',
    (session) =>
      session.instruction('core.worktree.summary.schedule', {
        workspaceId,
        worktreeId,
        cadence,
      }),
    {
      beforeSend: () => {
        if (
          (isAccepting && !isAccepting()) ||
          isScopeFencedOrCancelled(key, cancelGen)
        ) {
          throw daemonSummaryNotAccepting();
        }
      },
    },
  );
  if (answer === null) {
    if (
      (isAccepting && !isAccepting()) ||
      isScopeFencedOrCancelled(key, cancelGen)
    )
      return;
    await inProcess();
  }
}

export async function cancelWorktreeSummaryInDaemon(
  workspaceId: string,
  worktreeId: string,
): Promise<void> {
  const key = generationScopeKey(workspaceId, worktreeId);
  const releaseFence = fenceWorktreeSummaryScope(workspaceId, worktreeId);
  pendingUncertainRefreshKeys.delete(key);
  let daemonError: Error | undefined;
  try {
    if (
      isDaemonWorktreeFolderId(workspaceId) &&
      isValidId(worktreeId) &&
      selectDaemonSummaryWriteHost() &&
      (peekElectronDaemonHost()?.owner.hasSpawned() === true ||
        activeDaemonSummaryGenerations.has(key))
    ) {
      try {
        await sendSummaryInstruction(
          'core.worktree.summary.cancel',
          (session) =>
            session.instruction('core.worktree.summary.cancel', {
              workspaceId,
              worktreeId,
            }),
          { requireOwner: false },
        );
      } catch (error) {
        daemonError = error instanceof Error ? error : new Error(String(error));
      }
    }
    await drainActiveScopeCallbacks(key);
  } finally {
    releaseFence();
  }
  if (daemonError !== undefined) {
    throw daemonError;
  }
}
