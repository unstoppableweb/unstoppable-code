import { CanopyClientError } from '@canopy/core-client';
import type { CanopyClientStreamHandle } from '@canopy/core-client';
import {
  isCanopyAnswer,
  isCanopyOutcomeUnknown,
} from '@canopy/core-client/outcome';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  ScriptActionsError,
  type ScriptTerminalShell,
} from '@canopy/core-runtime/node/script-actions/service';
import {
  CORE_SCRIPT_ACTIONS_GRANTS,
  CoreScriptActionsAddReceiptSchema,
  CoreScriptActionsSnapshotSchema,
  type CanopyCallerDescriptor,
  type CoreScriptActionsErrorCode,
  type CoreScriptActionsEventsItem,
  type CoreScriptActionsRepositoryAddedParams,
} from '@canopy/protocol/canopy-core';
import type {
  ScriptActionsAddReceipt,
  ScriptActionsContext,
  ScriptActionsErrorCode,
  ScriptActionsListRequest,
  ScriptActionsPinRequest,
  ScriptActionsReceiptRequest,
  ScriptActionsReviewRequest,
  ScriptActionsShortcutRequest,
  ScriptActionsSnapshot,
} from '@canopy/protocol/script-actions';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import { workerTerminal } from '../terminal/worker-terminal';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from './electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  isElectronDaemonPreForwardRefusal,
  type ElectronDaemonRouteSessionOptions,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { getDaemonOwnerSession } from './electron-daemon-owner';

/*
 * Script actions on core-daemon (CAN-9910):
 * Core-daemon is the sole writer and scanner of `<data>/workspaces/{id}/script-actions.json`
 * and `<data>/script-aliases.json`. Electron main routes all 7 `script-actions:*`
 * IPC channels, App Advisor script-preference actions, repository-add/target-closed
 * lifecycle hooks, and the `core.scriptActions.events` push bridge through this
 * module on main's proven desktop peer sessions. Main retains no local writer or
 * scanner.
 */

const OPERATIONS = [
  'core.scriptActions.list',
  'core.scriptActions.receipt',
  'core.scriptActions.rescan',
  'core.scriptActions.review',
  'core.scriptActions.setShortcut',
  'core.scriptActions.setPinned',
  'core.scriptActions.enableShellAliasScan',
  'core.scriptActions.repositoryAdded',
  'core.scriptActions.targetClosed',
] as const;

/** All hosts: macOS, Linux, and Windows (`win32: true`). */
export const DAEMON_SCRIPT_ACTIONS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

/** Bounded RPC timeout (scans may read up to 31 workspace repositories). */
export const DAEMON_SCRIPT_ACTIONS_TIMEOUT_MS = 30_000;

export type DaemonScriptActionsClient = Pick<
  ElectronDaemonClient,
  | 'query'
  | 'instruction'
  | 'openStream'
  | 'manifest'
  | 'signal'
  | 'identity'
  | 'close'
>;

export interface DaemonScriptActionsRoute {
  list(
    request: ScriptActionsListRequest,
    signal?: AbortSignal,
  ): Promise<ScriptActionsSnapshot>;
  rescan(
    request: ScriptActionsContext,
    signal?: AbortSignal,
  ): Promise<ScriptActionsSnapshot>;
  review(
    request: ScriptActionsReviewRequest,
    signal?: AbortSignal,
  ): Promise<ScriptActionsSnapshot>;
  setShortcut(
    request: ScriptActionsShortcutRequest,
    signal?: AbortSignal,
  ): Promise<ScriptActionsSnapshot>;
  setPinned(
    request: ScriptActionsPinRequest,
    signal?: AbortSignal,
  ): Promise<ScriptActionsSnapshot>;
  enableShellAliasScan(
    request: ScriptActionsContext,
    signal?: AbortSignal,
  ): Promise<ScriptActionsSnapshot>;
  receipt(
    request: ScriptActionsReceiptRequest,
    signal?: AbortSignal,
  ): Promise<ScriptActionsAddReceipt | null>;
  repositoryAdded(
    params: CoreScriptActionsRepositoryAddedParams,
    signal?: AbortSignal,
  ): Promise<void>;
  targetClosed(
    context: ScriptActionsContext,
    signal?: AbortSignal,
  ): Promise<void>;
}

const REVERSE_ERROR_CODE_MAP: Readonly<
  Record<CoreScriptActionsErrorCode, ScriptActionsErrorCode>
> = {
  'core.scriptActions.invalidPayload': 'invalid_payload',
  'core.scriptActions.invalidTarget': 'invalid_target',
  'core.scriptActions.notFound': 'not_found',
  'core.scriptActions.staleRevision': 'stale_revision',
  'core.scriptActions.approvalRequired': 'approval_required',
  'core.scriptActions.shortcutConflict': 'shortcut_conflict',
  'core.scriptActions.storageError': 'storage_error',
  'core.scriptActions.mixedStores': 'mixed_stores',
  'core.scriptActions.unsupported': 'unsupported',
  'core.scriptActions.unavailable': 'storage_error',
};

function isCoreScriptActionsErrorCode(
  value: string | undefined,
): value is CoreScriptActionsErrorCode {
  return (
    value !== undefined &&
    Object.prototype.hasOwnProperty.call(REVERSE_ERROR_CODE_MAP, value)
  );
}

function toScriptActionsError(error: unknown): ScriptActionsError {
  if (error instanceof ScriptActionsError) return error;
  if (
    error instanceof CanopyOperationError ||
    error instanceof CanopyClientError
  ) {
    const code = error.payload.code;
    if (isCoreScriptActionsErrorCode(code)) {
      return new ScriptActionsError(
        REVERSE_ERROR_CODE_MAP[code],
        error.payload.message,
      );
    }
    if (error.payload.kind === 'invalid_argument') {
      return new ScriptActionsError('invalid_payload', error.payload.message);
    }
    if (error.payload.kind === 'not_found') {
      return new ScriptActionsError('not_found', error.payload.message);
    }
    if (error.payload.kind === 'capability_unavailable') {
      return new ScriptActionsError(
        error.payload.retry.kind === 'never' ? 'unsupported' : 'storage_error',
        error.payload.message,
      );
    }
    if (error.payload.kind === 'unavailable') {
      return new ScriptActionsError('storage_error', error.payload.message);
    }
  }
  return new ScriptActionsError(
    'storage_error',
    'The background service is unavailable, so script actions could not be reached.',
  );
}

function unavailable(
  reason: string,
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.scriptActions.unavailable',
      message,
      details: { effects: 'none', reason },
      retry: { kind: 'same_request' },
    },
    cause,
  );
}

function outcomeUnknown(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.scriptActions.unavailable',
      message:
        'The background service stopped answering while handling script actions. Try again in a moment.',
      details: { effects: 'unknown' },
      retry: { kind: 'same_request' },
    },
    cause,
  );
}

function cancelledBeforeSend(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'cancelled',
      message: 'Script action request was cancelled.',
      details: { effects: 'none' },
      retry: { kind: 'never' },
    },
    cause,
  );
}

const LEASE_REQUIRED_MESSAGE =
  'This operation requires a live client lease on this connection.';
const LEASE_EXPIRED_MESSAGE = 'The client lease expired.';
const LEASE_MOVED_MESSAGE = 'The client lease moved to another connection.';

function isPreAdmissionLeaseRequiredRefusal(error: CanopyClientError): boolean {
  return (
    error.payload.kind === 'not_found' &&
    error.payload.code === undefined &&
    error.payload.message === LEASE_REQUIRED_MESSAGE
  );
}

function isPostDispatchLeaseFencedReply(error: CanopyClientError): boolean {
  if (error.payload.code !== undefined) return false;
  return (
    (error.payload.kind === 'not_found' &&
      error.payload.message === LEASE_EXPIRED_MESSAGE) ||
    (error.payload.kind === 'failed_precondition' &&
      error.payload.message === LEASE_MOVED_MESSAGE)
  );
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function parseTerminalShellBasename(
  basename: string,
): ScriptTerminalShell | undefined {
  const normalized = basename
    .trim()
    .toLowerCase()
    .replace(/\.exe$/, '');
  switch (normalized) {
    case 'sh':
    case 'bash':
    case 'zsh':
    case 'fish':
    case 'cmd':
      return normalized;
    case 'pwsh':
    case 'powershell':
      return 'powershell';
    default:
      return undefined;
  }
}

function createAbortWaiter(signal: AbortSignal): {
  readonly promise: Promise<never>;
  readonly dispose: () => void;
} {
  const abortError = (): Error =>
    signal.reason instanceof Error
      ? signal.reason
      : cancelledBeforeSend(signal.reason);
  let onAbort: (() => void) | undefined;
  const promise = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    onAbort = (): void => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return {
    promise,
    dispose: (): void => {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
        onAbort = undefined;
      }
    },
  };
}

function waitForLeaseActiveOrAbort(
  onLeaseActive: ((listener: () => void) => () => void) | undefined,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let stopLease: (() => void) | undefined;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (shouldRetry: boolean): void => {
      if (settled) return;
      settled = true;
      stopLease?.();
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
      signal.removeEventListener('abort', onAbort);
      resolve(shouldRetry);
    };
    const onAbort = (): void => finish(false);
    signal.addEventListener('abort', onAbort, { once: true });
    if (onLeaseActive) {
      stopLease = onLeaseActive(() => finish(true));
    } else {
      fallbackTimer = setTimeout(() => finish(true), 100);
      fallbackTimer.unref();
    }
  });
}

export interface DaemonScriptActionsRouteOptions<
  C extends DaemonScriptActionsClient = ElectronDaemonClient,
> extends Omit<
  ElectronDaemonRouteSessionOptions<C>,
  'operations' | 'clientInstanceId' | 'grants' | 'unavailable' | 'notOffered'
> {
  readonly platform?: PlatformOperatingSystem | null;
  readonly reachable?: () => boolean;
  /** Resolves the desktop terminal's default shell family for daemon scanning. */
  readonly resolveShell?: () => Promise<ScriptTerminalShell | undefined>;
}

export function createDaemonScriptActionsRoute<
  C extends DaemonScriptActionsClient = ElectronDaemonClient,
>(options: DaemonScriptActionsRouteOptions<C>): DaemonScriptActionsRoute {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null && DAEMON_SCRIPT_ACTIONS_PLATFORMS[platform] === true;
  const timeoutMs = options.rpcTimeoutMs ?? DAEMON_SCRIPT_ACTIONS_TIMEOUT_MS;

  const sessions = createElectronDaemonRouteSessions<C>({
    rpcTimeoutMs: timeoutMs,
    ...options,
    operations: OPERATIONS,
    clientInstanceId: 'electron-main:script-actions',
    grants: [CORE_SCRIPT_ACTIONS_GRANTS.read, CORE_SCRIPT_ACTIONS_GRANTS.write],
    unavailable: (cause) =>
      unavailable(
        'unavailable',
        'The background service is unavailable, so script actions could not be reached.',
        cause,
      ),
    notOffered: () =>
      unavailable(
        'unsupported_operation',
        "The background service doesn't serve script actions in this build.",
      ),
  });

  async function resolveShellHint(
    waitSignal: AbortSignal,
    callerSignal?: AbortSignal,
  ): Promise<{ readonly shell: ScriptTerminalShell } | Record<string, never>> {
    if (!options.resolveShell) return {};
    const abortWaiter = createAbortWaiter(waitSignal);
    let shell: ScriptTerminalShell | undefined;
    try {
      const lookup = options.resolveShell();
      void lookup.catch(() => undefined);
      shell = await Promise.race([lookup, abortWaiter.promise]);
    } catch {
      if (waitSignal.aborted) {
        throw toScriptActionsError(
          callerSignal?.aborted
            ? cancelledBeforeSend(callerSignal.reason)
            : unavailable(
                'timeout',
                'The background service is unavailable, so script actions could not be reached.',
              ),
        );
      }
      throw new ScriptActionsError(
        'unsupported',
        'Your desktop terminal shell is not supported for script actions.',
      );
    } finally {
      abortWaiter.dispose();
    }
    if (!shell) {
      throw new ScriptActionsError(
        'unsupported',
        'Your desktop terminal shell is not supported for script actions.',
      );
    }
    return { shell };
  }

  async function invoke<T>(
    operation: (typeof OPERATIONS)[number],
    run: (
      session: C,
      callOptions: {
        readonly metadata: { readonly deadlineAt: string };
        readonly signal: AbortSignal;
      },
      shellHint:
        | { readonly shell: ScriptTerminalShell }
        | Record<string, never>,
    ) => Promise<T>,
    callerSignal?: AbortSignal,
    needsShell = false,
  ): Promise<T> {
    if (!selected) {
      throw new ScriptActionsError(
        'unsupported',
        "This computer can't run script actions here.",
      );
    }
    if (callerSignal?.aborted) {
      throw toScriptActionsError(cancelledBeforeSend(callerSignal.reason));
    }
    if (options.reachable?.() === false) {
      throw toScriptActionsError(
        unavailable(
          'latched',
          'The background service is unavailable, so script actions could not be reached.',
        ),
      );
    }

    const overallDeadlineMs = Date.now() + timeoutMs;
    const deadlineSignal = AbortSignal.timeout(timeoutMs);
    const waitSignal = callerSignal
      ? AbortSignal.any([deadlineSignal, callerSignal])
      : deadlineSignal;

    const shellHint = needsShell
      ? await resolveShellHint(waitSignal, callerSignal)
      : {};

    for (;;) {
      if (waitSignal.aborted) {
        throw toScriptActionsError(
          callerSignal?.aborted
            ? cancelledBeforeSend(callerSignal.reason)
            : unavailable(
                'timeout',
                'The background service is unavailable, so script actions could not be reached.',
              ),
        );
      }
      const state: {
        dispatched: boolean;
        definiteAnswer: CanopyOperationError | null;
        definitePreDispatch: CanopyOperationError | null;
        leaseRefused: boolean;
      } = {
        dispatched: false,
        definiteAnswer: null,
        definitePreDispatch: null,
        leaseRefused: false,
      };
      const abortWaiter = createAbortWaiter(waitSignal);
      try {
        const runPromise = sessions.run<T>(
          operation,
          async (session, callOptions) => {
            if (waitSignal.aborted) {
              const err = callerSignal?.aborted
                ? cancelledBeforeSend(callerSignal.reason)
                : unavailable(
                    'timeout',
                    'The background service is unavailable, so script actions could not be reached.',
                  );
              state.definitePreDispatch = err;
              throw err;
            }
            const effectiveDeadlineMs = Math.min(
              overallDeadlineMs,
              Date.parse(callOptions.metadata.deadlineAt) || overallDeadlineMs,
            );
            const requestSignal = AbortSignal.any([
              callOptions.signal,
              waitSignal,
            ]);
            state.dispatched = true;
            try {
              return await run(
                session,
                {
                  metadata: {
                    deadlineAt: new Date(effectiveDeadlineMs).toISOString(),
                  },
                  signal: requestSignal,
                },
                shellHint,
              );
            } catch (error) {
              if (isElectronDaemonPreForwardRefusal(error)) {
                const err = unavailable(
                  'refused',
                  'The background service is unavailable, so script actions could not be reached.',
                  error,
                );
                state.definitePreDispatch = err;
                throw err;
              }
              if (error instanceof CanopyClientError) {
                if (isPreAdmissionLeaseRequiredRefusal(error)) {
                  state.leaseRefused = true;
                  throw error;
                }
                if (isPostDispatchLeaseFencedReply(error)) {
                  if (error.payload.kind === 'not_found') {
                    throw error;
                  }
                  throw outcomeUnknown(error);
                }
                if (
                  error.payload.kind === 'deadline_exceeded' ||
                  error.payload.kind === 'cancelled' ||
                  isCanopyOutcomeUnknown(error)
                ) {
                  throw outcomeUnknown(error);
                }
                if (
                  isCanopyAnswer(error) ||
                  error.payload.kind === 'invalid_argument'
                ) {
                  const err = new CanopyOperationError(error.payload, error);
                  state.definiteAnswer = err;
                  throw err;
                }
                throw outcomeUnknown(error);
              }
              if (
                callOptions.signal.aborted ||
                waitSignal.aborted ||
                session.signal.aborted
              ) {
                throw outcomeUnknown(error);
              }
              throw error;
            }
          },
        );
        // Suppress unhandled rejection if caller abort / overall deadline wins during acquisition.
        void runPromise.catch(() => undefined);
        return await Promise.race([runPromise, abortWaiter.promise]);
      } catch (error) {
        if (state.definiteAnswer) {
          throw toScriptActionsError(state.definiteAnswer);
        }
        if (state.definitePreDispatch) {
          throw toScriptActionsError(state.definitePreDispatch);
        }
        if (state.leaseRefused && !waitSignal.aborted) {
          const shouldRetry = await waitForLeaseActiveOrAbort(
            options.onLeaseActive,
            waitSignal,
          );
          if (shouldRetry) continue;
        }
        if (state.dispatched) {
          throw toScriptActionsError(outcomeUnknown(error));
        }
        if (callerSignal?.aborted) {
          throw toScriptActionsError(cancelledBeforeSend(callerSignal.reason));
        }
        throw toScriptActionsError(error);
      } finally {
        abortWaiter.dispose();
      }
    }
  }

  function parseSnapshot(value: unknown): ScriptActionsSnapshot {
    const parsed = CoreScriptActionsSnapshotSchema.safeParse(value);
    if (!parsed.success) {
      throw new ScriptActionsError(
        'invalid_payload',
        'Invalid script action response.',
      );
    }
    return parsed.data;
  }

  return {
    async list(request, signal): Promise<ScriptActionsSnapshot> {
      const result = await invoke(
        'core.scriptActions.list',
        (session, opts, shellHint) =>
          session.query(
            'core.scriptActions.list',
            {
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              ...(request.includeDismissed !== undefined
                ? { includeDismissed: request.includeDismissed }
                : {}),
              ...shellHint,
            },
            opts,
          ),
        signal,
        true,
      );
      return parseSnapshot(result);
    },
    async rescan(request, signal): Promise<ScriptActionsSnapshot> {
      const result = await invoke(
        'core.scriptActions.rescan',
        (session, opts, shellHint) =>
          session.instruction(
            'core.scriptActions.rescan',
            {
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              ...shellHint,
            },
            opts,
          ),
        signal,
        true,
      );
      return parseSnapshot(result);
    },
    async review(request, signal): Promise<ScriptActionsSnapshot> {
      const result = await invoke(
        'core.scriptActions.review',
        (session, opts, shellHint) =>
          session.instruction(
            'core.scriptActions.review',
            {
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              entries: request.entries.map((entry) => ({
                id: entry.id,
                revision: entry.revision,
              })),
              decision: request.decision,
              ...shellHint,
            },
            opts,
          ),
        signal,
        true,
      );
      return parseSnapshot(result);
    },
    async setShortcut(request, signal): Promise<ScriptActionsSnapshot> {
      const result = await invoke(
        'core.scriptActions.setShortcut',
        (session, opts, shellHint) =>
          session.instruction(
            'core.scriptActions.setShortcut',
            {
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              id: request.id,
              accelerator: request.accelerator,
              ...shellHint,
            },
            opts,
          ),
        signal,
        true,
      );
      return parseSnapshot(result);
    },
    async setPinned(request, signal): Promise<ScriptActionsSnapshot> {
      const result = await invoke(
        'core.scriptActions.setPinned',
        (session, opts, shellHint) =>
          session.instruction(
            'core.scriptActions.setPinned',
            {
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              id: request.id,
              pinned: request.pinned,
              ...shellHint,
            },
            opts,
          ),
        signal,
        true,
      );
      return parseSnapshot(result);
    },
    async enableShellAliasScan(
      request,
      signal,
    ): Promise<ScriptActionsSnapshot> {
      const result = await invoke(
        'core.scriptActions.enableShellAliasScan',
        (session, opts, shellHint) =>
          session.instruction(
            'core.scriptActions.enableShellAliasScan',
            {
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              ...shellHint,
            },
            opts,
          ),
        signal,
        true,
      );
      return parseSnapshot(result);
    },
    async receipt(request, signal): Promise<ScriptActionsAddReceipt | null> {
      const result = await invoke(
        'core.scriptActions.receipt',
        (session, opts) =>
          session.query(
            'core.scriptActions.receipt',
            {
              projectId: request.projectId,
              ...(request.worktreeId !== undefined
                ? { worktreeId: request.worktreeId }
                : {}),
              operationId: request.operationId,
            },
            opts,
          ),
        signal,
        false,
      );
      if (result.receipt === null) return null;
      const parsed = CoreScriptActionsAddReceiptSchema.safeParse(
        result.receipt,
      );
      if (!parsed.success) {
        throw new ScriptActionsError(
          'invalid_payload',
          'Invalid script action response.',
        );
      }
      return parsed.data;
    },
    async repositoryAdded(params, signal): Promise<void> {
      await invoke(
        'core.scriptActions.repositoryAdded',
        (session, opts, shellHint) =>
          session.instruction(
            'core.scriptActions.repositoryAdded',
            {
              projectId: params.projectId,
              repoIds: [...params.repoIds],
              operationId: params.operationId,
              ...(params.shell !== undefined
                ? { shell: params.shell }
                : shellHint),
            },
            opts,
          ),
        signal,
        params.shell === undefined,
      );
    },
    async targetClosed(context, signal): Promise<void> {
      await invoke(
        'core.scriptActions.targetClosed',
        (session, opts) =>
          session.instruction(
            'core.scriptActions.targetClosed',
            {
              projectId: context.projectId,
              worktreeId: context.worktreeId,
            },
            opts,
          ),
        signal,
        false,
      );
    },
  };
}

let cachedRoute: DaemonScriptActionsRoute | undefined;

export function getDaemonScriptActionsRoute(): DaemonScriptActionsRoute {
  cachedRoute ??= createDaemonScriptActionsRoute({
    selected: () => true,
    reachable: () => !getElectronDaemonHealth().isLatched(),
    connections: getElectronDaemonConnections,
    filesContext: getElectronDaemonFilesContext,
    sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
    health: {
      isLatched: () => getElectronDaemonHealth().isLatched(),
      enableConsumer: () =>
        getElectronDaemonHealth().setConsumerEnabled('scripts', true),
      noteFallback: (reason) =>
        getElectronDaemonHealth().noteFallback('scripts', reason),
    },
    onLeaseActive: onElectronDaemonLeaseActive,
    adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
    isAnotherBuild: isAdmittedAnotherBuildDaemon,
    resolveShell: async () => {
      await workerTerminal.prewarmShell();
      return parseTerminalShellBasename(workerTerminal.defaultShellBasename());
    },
  });
  return cachedRoute;
}

/** Test-only reset of the cached route singleton. */
export function resetDaemonScriptActionsRouteForTesting(): void {
  cachedRoute = undefined;
}

// ---------------------------------------------------------------------------
// Daemon `core.scriptActions.events` stream bridge for window broadcasts
// (`script-actions:changed` and `script-actions:found`).
// ---------------------------------------------------------------------------

interface ScriptActionsEventsClient {
  readonly signal: AbortSignal;
  readonly manifest: {
    has(kind: 'streams', name: string): boolean;
  };
  openStream(
    name: 'core.scriptActions.events',
    params: { cursor: null },
  ): Promise<CanopyClientStreamHandle<CoreScriptActionsEventsItem, unknown>>;
}

export interface DaemonScriptActionsEventsSession {
  readonly client: ScriptActionsEventsClient;
  readonly close?: () => Promise<void> | void;
}

export interface DaemonScriptActionsEventsBridgeOptions {
  readonly acquireSession: (
    signal: AbortSignal,
    replacing?: readonly object[],
  ) => Promise<DaemonScriptActionsEventsSession>;
  readonly adoptOwner?: () => Promise<unknown>;
  readonly onLeaseActive?: (listener: () => void) => () => void;
  readonly isLatched?: () => boolean;
  readonly onChanged: (context: ScriptActionsContext) => void;
  readonly onFound: (receipt: ScriptActionsAddReceipt) => void;
  /** Invoked when the stream reconnects after a drop or post-adoption recovery. */
  readonly onReconnected?: () => void;
  readonly reconnectDelayMs?: number;
}

export function startDaemonScriptActionsEventsBridge(
  options: DaemonScriptActionsEventsBridgeOptions,
): () => void {
  const owner = new AbortController();
  let stopped = false;
  let connecting = false;
  let needsReconciliation = false;
  let closeCurrent: (() => void) | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const reconnectDelayMs = options.reconnectDelayMs ?? 1500;

  const scheduleReconnect = (): void => {
    if (stopped || retryTimer !== undefined || options.isLatched?.()) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      connect();
    }, reconnectDelayMs);
    retryTimer.unref();
  };

  const detach = (): void => {
    needsReconciliation = true;
    const close = closeCurrent;
    closeCurrent = null;
    close?.();
    scheduleReconnect();
  };

  const openAdoptedSession =
    async (): Promise<DaemonScriptActionsEventsSession | null> => {
      const initial = await options.acquireSession(owner.signal);
      if (stopped) return null;
      if (initial.client.signal.aborted) {
        needsReconciliation = true;
        return null;
      }
      if (initial.client.manifest.has('streams', 'core.scriptActions.events')) {
        return initial;
      }
      // A reopened desktop can attach to a surviving daemon before owner handover
      // adopts the peer credential; run bounded owner adoption and replace the
      // pre-adoption session on this lane so it never stays pinned to an
      // unprivileged handshake.
      needsReconciliation = true;
      if (!options.adoptOwner) return null;
      await options.adoptOwner().catch(() => undefined);
      if (stopped) return null;
      await Promise.resolve(initial.close?.()).catch(() => undefined);
      if (stopped) return null;
      const replacement = await options.acquireSession(owner.signal, [initial]);
      if (stopped || replacement.client.signal.aborted) return null;
      if (
        !replacement.client.manifest.has('streams', 'core.scriptActions.events')
      ) {
        return null;
      }
      return replacement;
    };

  const connect = (): void => {
    if (stopped || connecting || closeCurrent !== null || options.isLatched?.())
      return;
    connecting = true;
    void openAdoptedSession()
      .then(async (session) => {
        if (stopped) return;
        if (session === null) {
          scheduleReconnect();
          return;
        }
        const { client } = session;
        const handle = await client.openStream('core.scriptActions.events', {
          cursor: null,
        });
        if (stopped || client.signal.aborted) {
          needsReconciliation = true;
          handle.close();
          if (!stopped) scheduleReconnect();
          return;
        }
        const shouldReconcile = needsReconciliation;
        needsReconciliation = false;
        const onAbort = (): void => detach();
        client.signal.addEventListener('abort', onAbort, { once: true });
        let unsubscribe = (): void => undefined;
        closeCurrent = (): void => {
          client.signal.removeEventListener('abort', onAbort);
          unsubscribe();
          handle.close();
        };
        unsubscribe = handle.onFrame((frame) => {
          if (stopped) return;
          if (frame.kind === 'item') {
            if (frame.item.kind === 'changed') {
              options.onChanged({
                projectId: frame.item.projectId,
                worktreeId: frame.item.worktreeId,
              });
            } else if (frame.item.kind === 'found') {
              options.onFound(frame.item.receipt);
            }
            return;
          }
          detach();
        });
        if (shouldReconcile) {
          options.onReconnected?.();
        }
      })
      .catch(() => {
        needsReconciliation = true;
        scheduleReconnect();
      })
      .finally(() => {
        connecting = false;
      });
  };

  const stopLeaseListener = options.onLeaseActive?.(() => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    connect();
  });

  connect();

  return (): void => {
    stopped = true;
    owner.abort();
    stopLeaseListener?.();
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    const close = closeCurrent;
    closeCurrent = null;
    close?.();
  };
}

export function startProductionDaemonScriptActionsEventsBridge(handlers: {
  readonly onChanged: (context: ScriptActionsContext) => void;
  readonly onFound: (receipt: ScriptActionsAddReceipt) => void;
  readonly onReconnected?: () => void;
}): () => void {
  return startDaemonScriptActionsEventsBridge({
    acquireSession: async (signal, replacing) => {
      const { authorityId, canonicalDataRoot } =
        await getElectronDaemonFilesContext();
      if (!(await isSameDataRoot(canonicalDataRoot, getDataDir()))) {
        throw new Error('Core daemon uses another data folder');
      }
      const caller: CanopyCallerDescriptor = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:script-actions-events',
        authorityId,
        interfaceKind: 'desktop',
        grants: [CORE_SCRIPT_ACTIONS_GRANTS.read],
      };
      return getElectronDaemonConnections().get(
        caller,
        signal,
        replacing ? { replacing } : undefined,
      );
    },
    adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
    onLeaseActive: onElectronDaemonLeaseActive,
    isLatched: () => getElectronDaemonHealth().isLatched(),
    onChanged: handlers.onChanged,
    onFound: handlers.onFound,
    ...(handlers.onReconnected
      ? { onReconnected: handlers.onReconnected }
      : {}),
  });
}
