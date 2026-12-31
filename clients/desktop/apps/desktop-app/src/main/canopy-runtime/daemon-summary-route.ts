import { randomUUID } from 'node:crypto';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  hasActiveChatTurnsForWorktree,
  hasAgentSessionRuntime,
} from '@canopy/core-runtime/node/agent/session';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import type { SummaryCadence } from '@canopy/core-runtime/node/summary';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_SUMMARY_GRANTS,
  isUnknownKeyedWriteOutcome,
  type CanopyCallerDescriptor,
  type CoreSummaryOperationRef,
  type CoreSummaryRegenerateParams,
  type WorkerPipelineHostRequest,
} from '@canopy/protocol/canopy-core';
import {
  ensureDaemonPipelineOwnerSettlement,
  onDaemonPipelineOwnerClosed,
  setDaemonPipelineOwnerScopeHandler,
  type DaemonPipelineOwnerAnswer,
} from '../pipelines/daemon-pipeline-owner';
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
import { isDaemonRoutableWindowCaller } from './daemon-routable-caller';
import { isDaemonWorktreeFolderId } from './daemon-worktree-read-route';
import type { DesktopDomainAdapter } from './desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import {
  asOperationError,
  isLeaseRefusal,
} from './electron-daemon-worktree-access';

/**
 * Electron main's summary write route on core-daemon (CAN-9910):
 * - `core.summary.regenerate` (CAS on `expectedSourceRevision`)
 * - `core.worktree.summary.refresh` (unconditional manual refresh with
 *   revocable CAN-8903 paired admission checks)
 * - `core.worktree.summary.schedule` (automatic turn-triggered scheduling on
 *   the daemon's single schedule)
 * - `core.worktree.summary.cancel` (worktree cleanup cancellation)
 *
 * Routed on macOS, Linux, and Windows to the daemon's `CoreSummarySchedule`,
 * which calls back over `worker.pipeline.hostRequests` (`core:summary`) to
 * verify paired admission, check active turns, and run the generation helper
 * in Electron main.
 *
 * Pre-send unavailability fails closed (`unavailable`, `same_idempotency_key`)
 * without running in process. An older daemon that does not advertise the
 * operation or owner claim falls back in process before send. Once sent, no
 * instruction ever falls back in process.
 */
export const DAEMON_SUMMARY_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const SUMMARY_OWNER_SCOPE = 'core:summary';
const SUMMARY_WRITE_CLIENT_ID = 'electron-main:summary-writes';

const owner = new AbortController();
let ownerHandlerRegistered = false;
const activeDaemonSummaryGenerations = new Map<string, number>();
const activeDaemonSummaryPromises = new Map<string, Set<Promise<unknown>>>();
const activeDaemonSummaryAborters = new Map<string, Set<() => void>>();
/** Active worktree teardown fences blocking concurrent schedule/refresh sends. */
const fencedCleanupScopes = new Map<string, number>();
/** Monotonic cancel generation per scope to drop pre-teardown schedule sends. */
const scopeCancelGeneration = new Map<string, number>();
/** Revocable pairing admission guards registered for in-flight manual refreshes (CAN-8903). */
const pendingRefreshAdmissionChecks = new Map<string, () => void>();
/**
 * Per-scope FIFO queue of idempotency keys from manual refreshes whose
 * post-send outcome was uncertain (`isUnknownKeyedWriteOutcome`). Retaining a
 * queue per scope keeps every overlapping uncertain request's key intact so
 * subsequent retries replay each key instead of admitting a duplicate run.
 */
const pendingUncertainRefreshKeys = new Map<string, string[]>();

function generationScopeKey(workspaceId: string, worktreeId: string): string {
  return `${workspaceId}\u0000${worktreeId}`;
}

/**
 * Fences a worktree scope against new summary schedule/refresh sends while
 * worktree teardown runs, and advances its cancel generation so any send
 * already awaiting setup aborts before reaching core-daemon.
 */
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

/** Whether a daemon-orchestrated summary generation is running in main. */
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

/** Reads only local state: a host the platform table selects. */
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

function namesOtherAuthority(
  scope: { readonly authorityId?: string } | undefined,
): boolean {
  const authorityId = scope?.authorityId;
  return (
    authorityId !== undefined && authorityId !== LOCAL_DESKTOP_AUTHORITY_ID
  );
}

function withDaemonAuthority(
  params: CoreSummaryRegenerateParams,
  daemonAuthorityId: string,
): CoreSummaryRegenerateParams {
  if (params.scope.authorityId !== LOCAL_DESKTOP_AUTHORITY_ID) return params;
  return {
    ...params,
    scope: { ...params.scope, authorityId: daemonAuthorityId },
  };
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
  // If the owner stream drops, a later daemon withdrawal can never arrive;
  // abort immediately so the charged helper does not outlive the daemon's wait.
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
    const active =
      hasAgentSessionRuntime() &&
      hasActiveChatTurnsForWorktree(req.workspaceId, req.worktreeId);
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

/**
 * Registers Electron main's `'core:summary'` owner handler so daemon-owned
 * summary generations (including recovered operations after restart) can run
 * in main. Idempotent.
 */
export function registerDaemonSummaryOwnerHandler(): void {
  if (ownerHandlerRegistered) return;
  setDaemonPipelineOwnerScopeHandler(
    SUMMARY_OWNER_SCOPE,
    handleSummaryOwnerRequest,
  );
  ownerHandlerRegistered = true;
}

/** Unregisters Electron main's `'core:summary'` owner handler on shutdown. */
export function unregisterDaemonSummaryOwnerHandler(): void {
  setDaemonPipelineOwnerScopeHandler(SUMMARY_OWNER_SCOPE, null);
  ownerHandlerRegistered = false;
}

async function ensureDaemonSummaryOwnerReady(): Promise<void> {
  registerDaemonSummaryOwnerHandler();
  await ensureDaemonPipelineOwnerSettlement();
}

type DaemonSummaryOperation =
  | 'core.summary.regenerate'
  | 'core.worktree.summary.refresh'
  | 'core.worktree.summary.schedule'
  | 'core.worktree.summary.cancel';

type DaemonSummarySend<Result> = (
  session: ElectronDaemonClient,
  daemonAuthorityId: string,
) => Promise<Result>;

/**
 * Sends a summary write instruction to core-daemon.
 * Returns `null` ONLY pre-send when the daemon does not advertise the
 * operation or owner claim. Once sent, never falls back in process.
 */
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
    return await send(session, authorityId);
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

/**
 * Canonical `core.summary.regenerate` routed to core-daemon where selected.
 * Sentinels, reserved workspaces, non-local authorities, and unroutable
 * callers keep the in-process adapter.
 */
export function withDaemonSummaryRegenerate(
  adapter: DesktopDomainAdapter,
): DesktopDomainAdapter {
  const inProcess = adapter.instructions?.['core.summary.regenerate'];
  if (!inProcess) return adapter;
  return {
    ...adapter,
    instructions: {
      ...adapter.instructions,
      'core.summary.regenerate': async (
        params: CoreSummaryRegenerateParams,
        context,
      ): Promise<CoreSummaryOperationRef> => {
        const { workspaceId, worktreeId, targetId } = params.scope;
        if (
          !isDaemonRoutableWindowCaller(context?.caller) ||
          namesOtherAuthority(params.scope) ||
          targetId !== undefined ||
          !isDaemonWorktreeFolderId(workspaceId) ||
          !isValidId(worktreeId) ||
          !selectDaemonSummaryWriteHost()
        ) {
          return inProcess(params, context);
        }
        const answer = await sendSummaryInstruction(
          'core.summary.regenerate',
          (session, authorityId) =>
            session.instruction(
              'core.summary.regenerate',
              withDaemonAuthority(params, authorityId),
              context?.signal ? { signal: context.signal } : undefined,
            ),
          { signal: context?.signal },
        );
        if (answer === null) {
          return inProcess(params, context);
        }
        return answer;
      },
    },
  };
}

/**
 * Manual `worktree-summary:refresh` routed to core-daemon's
 * `core.worktree.summary.refresh` instruction where selected.
 *
 * Enforces CAN-8903 both immediately before send AND at the daemon's commit
 * boundary via `owner.summary.checkAdmission` (`authorizationCheckId`), and
 * retains the idempotency key per scope across all unknown keyed-write
 * outcomes (`isUnknownKeyedWriteOutcome`) using compare-and-delete so an
 * overlapping refresh cannot erase another request's retained key.
 */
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

/**
 * Automatic turn-triggered summary scheduling routed to core-daemon's single
 * `CoreSummarySchedule` (`core.worktree.summary.schedule`), preserving the
 * desktop's debounce or Ledger quiet-window cadence and respecting per-scope
 * teardown fences.
 */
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

/**
 * Worktree cleanup cancellation routed to core-daemon's summary schedule
 * (`core.worktree.summary.cancel`). Fences the scope against concurrent
 * schedule/refresh sends, cancels daemon-owned work (propagating failure when
 * the daemon host is active so teardown does not proceed over live work), and
 * awaits any active owner callback helper to settle before returning.
 */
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

/** Tests only: reset active generation tracking, fences, keys, and owner handler state. */
export function resetDaemonSummaryRouteForTests(): void {
  activeDaemonSummaryGenerations.clear();
  activeDaemonSummaryPromises.clear();
  activeDaemonSummaryAborters.clear();
  fencedCleanupScopes.clear();
  scopeCancelGeneration.clear();
  pendingRefreshAdmissionChecks.clear();
  pendingUncertainRefreshKeys.clear();
  unregisterDaemonSummaryOwnerHandler();
}
