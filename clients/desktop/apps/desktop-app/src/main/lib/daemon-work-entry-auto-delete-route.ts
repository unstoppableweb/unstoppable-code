import { randomUUID } from 'node:crypto';
import { CanopyClientError, type CanopyClient } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES,
  CORE_WORK_ENTRY_AUTO_DELETE_GRANTS,
  type CORE_WORK_ENTRY_AUTO_DELETE_INSTRUCTION_DEFINITIONS,
  type CORE_WORK_ENTRY_AUTO_DELETE_QUERY_DEFINITIONS,
  WorkEntryAutoDeleteArmSchema,
  type CoreWorkEntryAutoDeleteArchiveOnMergeRecords,
  type CoreWorkEntryAutoDeleteArm,
  type CoreWorkEntryAutoDeleteDisarmResult,
  type CoreWorkEntryAutoDeleteRecordMergeAndArmParams,
  type CoreWorkEntryAutoDeleteRecordMergeAndArmResult,
  type CoreWorkEntryAutoDeleteResolveBranchParams,
  type CoreWorkEntryAutoDeleteResolveBranchResult,
} from '@canopy/protocol/canopy-core';
import type { WorkEntryAutoDeleteArm } from '@canopy/protocol/work-entry-auto-delete';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessionOptions,
  type ElectronDaemonRouteSessions,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getDaemonOwnerSession } from '../canopy-runtime/electron-daemon-owner';
import { getDataDir, isSameDataRoot } from './paths';

/*
 * Electron main's route for work entry auto-delete arm and archive-on-merge
 * persistence on core-daemon (CAN-9905):
 * - `core.workEntry.autoDelete.list`
 * - `core.workEntry.autoDelete.set`
 * - `core.workEntry.autoDelete.disarm`
 * - `core.workEntry.autoDelete.resolveBranch`
 * - `core.workEntry.autoDelete.cancel`
 * - `core.workEntry.autoDelete.archiveOnMerge.get`
 * - `core.workEntry.autoDelete.archiveOnMerge.set`
 * - `core.workEntry.autoDelete.recordMergeAndArm`
 *
 * core-daemon is the sole writer of `work-entry-auto-delete.json` and
 * `archive-on-merge.json` on every desktop platform. Calls fail closed when
 * the daemon is unavailable, unoffered, or bound to another data root; main
 * keeps no in-process file writer.
 */

const LIST = 'core.workEntry.autoDelete.list' as const;
const SET = 'core.workEntry.autoDelete.set' as const;
const DISARM = 'core.workEntry.autoDelete.disarm' as const;
const RESOLVE_BRANCH = 'core.workEntry.autoDelete.resolveBranch' as const;
const CANCEL = 'core.workEntry.autoDelete.cancel' as const;
const ARCHIVE_ON_MERGE_GET =
  'core.workEntry.autoDelete.archiveOnMerge.get' as const;
const ARCHIVE_ON_MERGE_SET =
  'core.workEntry.autoDelete.archiveOnMerge.set' as const;
const RECORD_MERGE_AND_ARM =
  'core.workEntry.autoDelete.recordMergeAndArm' as const;

type WorkEntryAutoDeleteOperation =
  | typeof LIST
  | typeof SET
  | typeof DISARM
  | typeof RESOLVE_BRANCH
  | typeof CANCEL
  | typeof ARCHIVE_ON_MERGE_GET
  | typeof ARCHIVE_ON_MERGE_SET
  | typeof RECORD_MERGE_AND_ARM;

type CancellableMutationOperation =
  | typeof SET
  | typeof DISARM
  | typeof RESOLVE_BRANCH;

/** Every desktop platform routes; Windows main is its daemon's proven peer. */
export const DAEMON_WORK_ENTRY_AUTO_DELETE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export function selectDaemonWorkEntryAutoDelete(): boolean {
  try {
    return (
      DAEMON_WORK_ENTRY_AUTO_DELETE_PLATFORMS[hostPlatformOperatingSystem()] ===
      true
    );
  } catch {
    return false;
  }
}

function unavailable(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message:
        "Work entry auto-delete isn't available because the app's background service isn't reachable.",
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    cause,
  );
}

function notOffered(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "The app's background service doesn't offer work entry auto-delete.",
    retry: { kind: 'never' },
  });
}

function combineSignal(
  routeSignal: AbortSignal | undefined,
  callerSignal: AbortSignal | undefined,
): AbortSignal | undefined {
  if (routeSignal && callerSignal)
    return AbortSignal.any([routeSignal, callerSignal]);
  return callerSignal ?? routeSignal;
}

function toWireArm(arm: WorkEntryAutoDeleteArm): CoreWorkEntryAutoDeleteArm {
  return WorkEntryAutoDeleteArmSchema.parse(arm);
}

type WorkEntryAutoDeleteRouteClient = Pick<
  CanopyClient<
    typeof CORE_WORK_ENTRY_AUTO_DELETE_QUERY_DEFINITIONS,
    typeof CORE_WORK_ENTRY_AUTO_DELETE_INSTRUCTION_DEFINITIONS,
    Record<string, never>
  >,
  'identity' | 'signal' | 'close' | 'manifest' | 'query' | 'instruction'
>;

function isWireCancelledError(error: unknown): boolean {
  // Only a daemon-confirmed pre-rename cancellation carries the dedicated
  // `cancelledBeforeCommit` code. Local connection teardown produces an
  // uncoded `cancelled` / `outcomeUnknown` error and must never be translated
  // into `AbortError`, because the rename may already have committed.
  return (
    (error instanceof CanopyClientError ||
      error instanceof CanopyOperationError) &&
    error.payload.kind === 'cancelled' &&
    error.payload.code ===
      CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.cancelledBeforeCommit
  );
}

function resourceExhaustedDelayMs(error: unknown): number | null {
  const candidates =
    error instanceof CanopyOperationError
      ? [error, error.runtimeCause]
      : [error];
  for (const candidate of candidates) {
    if (
      (candidate instanceof CanopyClientError ||
        candidate instanceof CanopyOperationError) &&
      candidate.payload.kind === 'resource_exhausted'
    ) {
      return candidate.payload.retry.kind === 'same_request'
        ? (candidate.payload.retry.delayMs ?? 50)
        : 50;
    }
  }
  return null;
}

type RouteHostOptions<
  C extends WorkEntryAutoDeleteRouteClient = ElectronDaemonClient,
> = Omit<
  ElectronDaemonRouteSessionOptions<C>,
  'operations' | 'clientInstanceId' | 'grants' | 'unavailable' | 'notOffered'
>;

type RouteCallOptions = Parameters<
  Parameters<
    ElectronDaemonRouteSessions<WorkEntryAutoDeleteRouteClient>['run']
  >[1]
>[1];

function createRouteSessions<C extends WorkEntryAutoDeleteRouteClient>(
  host: RouteHostOptions<C>,
): ElectronDaemonRouteSessions<C> {
  return createElectronDaemonRouteSessions<C>({
    ...host,
    operations: [
      LIST,
      SET,
      DISARM,
      RESOLVE_BRANCH,
      CANCEL,
      ARCHIVE_ON_MERGE_GET,
      ARCHIVE_ON_MERGE_SET,
      RECORD_MERGE_AND_ARM,
    ],
    outcomeUnknownOperations: [
      SET,
      DISARM,
      RESOLVE_BRANCH,
      ARCHIVE_ON_MERGE_SET,
      RECORD_MERGE_AND_ARM,
    ],
    deadlineReplyGraceMs: 250,
    clientInstanceId: 'electron-main:work-entry-auto-delete',
    grants: [
      CORE_WORK_ENTRY_AUTO_DELETE_GRANTS.read,
      CORE_WORK_ENTRY_AUTO_DELETE_GRANTS.write,
    ],
    unavailable,
    notOffered,
  });
}

async function runOnSessions<T, C extends WorkEntryAutoDeleteRouteClient>(
  sessions: ElectronDaemonRouteSessions<C>,
  host: RouteHostOptions<C>,
  operation: WorkEntryAutoDeleteOperation,
  callerSignal: AbortSignal | undefined,
  call: (session: C, options: RouteCallOptions) => Promise<T>,
): Promise<T> {
  callerSignal?.throwIfAborted();
  const deadline = AbortSignal.timeout(10_000);
  let acquired = false;
  try {
    for (;;) {
      try {
        return await sessions.run(operation, (session, options) => {
          acquired = true;
          const signal = combineSignal(options.signal, callerSignal);
          return call(session, {
            ...options,
            ...(signal !== undefined ? { signal } : {}),
          });
        });
      } catch (error) {
        callerSignal?.throwIfAborted();
        if (acquired) throw error;
        const busy =
          error instanceof CanopyOperationError ? error.runtimeCause : null;
        if (
          typeof busy !== 'object' ||
          busy === null ||
          !(await host.connections().idle?.(busy, deadline))
        )
          throw error;
      }
    }
  } catch (error) {
    callerSignal?.throwIfAborted();
    throw error;
  }
}

/**
 * Runs a mutating auto-delete instruction with wire-level cancellation.
 *
 * When `callerSignal` aborts after the RPC has been dispatched, this sends
 * `core.workEntry.autoDelete.cancel` for the request's `requestId` and waits
 * for the daemon's real outcome instead of abandoning early. Only when the
 * daemon confirms cancellation before rename does the call reject with
 * `AbortError`; if the rename had already committed, the committed result is
 * returned rather than hiding a persisted arm behind a local abort.
 */
async function runCancellableMutation<
  T,
  C extends WorkEntryAutoDeleteRouteClient,
>(
  sessions: ElectronDaemonRouteSessions<C>,
  host: RouteHostOptions<C>,
  operation: CancellableMutationOperation,
  callerSignal: AbortSignal | undefined,
  call: (
    session: C,
    options: RouteCallOptions,
    requestId: string | undefined,
  ) => Promise<T>,
): Promise<T> {
  callerSignal?.throwIfAborted();
  const deadline = AbortSignal.timeout(10_000);
  let acquired = false;
  for (;;) {
    try {
      return await sessions.run(operation, async (session, options) => {
        acquired = true;
        callerSignal?.throwIfAborted();
        if (!callerSignal) return call(session, options, undefined);
        const requestId = randomUUID();
        let settled = false;
        let retryTimer: ReturnType<typeof setTimeout> | undefined;
        const onAbort = (): void => {
          const sendCancel = (attempt: number): void => {
            if (settled) return;
            void session
              .instruction(CANCEL, { requestId }, options)
              .catch((error: unknown) => {
                if (settled || attempt >= 5) return;
                const delayMs = resourceExhaustedDelayMs(error);
                if (delayMs === null) return;
                retryTimer = setTimeout(() => {
                  retryTimer = undefined;
                  sendCancel(attempt + 1);
                }, delayMs);
                retryTimer.unref?.();
              });
          };
          sendCancel(0);
        };
        callerSignal.addEventListener('abort', onAbort, { once: true });
        if (callerSignal.aborted) onAbort();
        try {
          return await call(session, options, requestId);
        } catch (error) {
          if (callerSignal.aborted && isWireCancelledError(error))
            callerSignal.throwIfAborted();
          throw error;
        } finally {
          settled = true;
          if (retryTimer) clearTimeout(retryTimer);
          callerSignal.removeEventListener('abort', onAbort);
        }
      });
    } catch (error) {
      if (acquired) throw error;
      callerSignal?.throwIfAborted();
      const busy =
        error instanceof CanopyOperationError ? error.runtimeCause : null;
      if (
        typeof busy !== 'object' ||
        busy === null ||
        !(await host.connections().idle?.(busy, deadline))
      )
        throw error;
    }
  }
}

export interface DaemonWorkEntryAutoDeleteSender {
  list(
    workspaceId: string,
    options?: {
      readonly checkBotStorage?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<CoreWorkEntryAutoDeleteArm[]>;
  replaceWorkspace(
    workspaceId: string,
    arms: readonly CoreWorkEntryAutoDeleteArm[],
    signal?: AbortSignal,
  ): Promise<CoreWorkEntryAutoDeleteArm[]>;
  upsert(
    workspaceId: string,
    targetId: string,
    arm: CoreWorkEntryAutoDeleteArm,
    signal?: AbortSignal,
  ): Promise<CoreWorkEntryAutoDeleteArm[]>;
  disarm(
    workspaceId: string,
    targetId: string,
    signal?: AbortSignal,
  ): Promise<CoreWorkEntryAutoDeleteDisarmResult>;
  resolveBranch(
    request: CoreWorkEntryAutoDeleteResolveBranchParams,
    signal?: AbortSignal,
  ): Promise<CoreWorkEntryAutoDeleteResolveBranchResult>;
  getArchiveOnMerge(): Promise<CoreWorkEntryAutoDeleteArchiveOnMergeRecords | null>;
  setArchiveOnMerge(
    since: string,
    handled: readonly string[],
  ): Promise<CoreWorkEntryAutoDeleteArchiveOnMergeRecords>;
  recordMergeAndArm(
    request: CoreWorkEntryAutoDeleteRecordMergeAndArmParams,
  ): Promise<CoreWorkEntryAutoDeleteRecordMergeAndArmResult>;
}

export function workEntryAutoDeleteSender<
  C extends WorkEntryAutoDeleteRouteClient = ElectronDaemonClient,
>(host: RouteHostOptions<C>): DaemonWorkEntryAutoDeleteSender {
  const sessions = createRouteSessions(host);
  return {
    list: async (workspaceId, opts) =>
      (
        await runOnSessions(
          sessions,
          host,
          LIST,
          opts?.signal,
          (session, options) =>
            session.query(
              LIST,
              {
                workspaceId,
                ...(opts?.checkBotStorage ? { checkBotStorage: true } : {}),
              },
              options,
            ),
        )
      ).arms,
    replaceWorkspace: async (workspaceId, arms, signal) =>
      (
        await runCancellableMutation(
          sessions,
          host,
          SET,
          signal,
          (session, options, requestId) =>
            session.instruction(
              SET,
              {
                mode: 'replace-workspace',
                workspaceId,
                arms: [...arms],
                ...(requestId !== undefined ? { requestId } : {}),
              },
              options,
            ),
        )
      ).arms,
    upsert: async (workspaceId, targetId, arm, signal) =>
      (
        await runCancellableMutation(
          sessions,
          host,
          SET,
          signal,
          (session, options, requestId) =>
            session.instruction(
              SET,
              {
                mode: 'upsert',
                workspaceId,
                targetId,
                arm,
                ...(requestId !== undefined ? { requestId } : {}),
              },
              options,
            ),
        )
      ).arms,
    disarm: (workspaceId, targetId, signal) =>
      runCancellableMutation(
        sessions,
        host,
        DISARM,
        signal,
        (session, options, requestId) =>
          session.instruction(
            DISARM,
            {
              workspaceId,
              targetId,
              ...(requestId !== undefined ? { requestId } : {}),
            },
            options,
          ),
      ),
    resolveBranch: (request, signal) =>
      runCancellableMutation(
        sessions,
        host,
        RESOLVE_BRANCH,
        signal,
        (session, options, requestId) =>
          session.instruction(
            RESOLVE_BRANCH,
            {
              ...request,
              ...(requestId !== undefined ? { requestId } : {}),
            },
            options,
          ),
      ),
    getArchiveOnMerge: async () =>
      (
        await runOnSessions(
          sessions,
          host,
          ARCHIVE_ON_MERGE_GET,
          undefined,
          (session, options) =>
            session.query(ARCHIVE_ON_MERGE_GET, {}, options),
        )
      ).records,
    setArchiveOnMerge: async (since, handled) =>
      (
        await runOnSessions(
          sessions,
          host,
          ARCHIVE_ON_MERGE_SET,
          undefined,
          (session, options) =>
            session.instruction(
              ARCHIVE_ON_MERGE_SET,
              { since, handled: [...handled] },
              options,
            ),
        )
      ).records,
    recordMergeAndArm: (request) =>
      runOnSessions(
        sessions,
        host,
        RECORD_MERGE_AND_ARM,
        undefined,
        (session, options) =>
          session.instruction(RECORD_MERGE_AND_ARM, request, options),
      ),
  };
}

const productionHost: RouteHostOptions = {
  selected: selectDaemonWorkEntryAutoDelete,
  connections: getElectronDaemonConnections,
  filesContext: getElectronDaemonFilesContext,
  sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
  health: {
    isLatched: () => getElectronDaemonHealth().isLatched(),
    enableConsumer: () =>
      getElectronDaemonHealth().setConsumerEnabled('workspace_records', true),
    noteFallback: () => undefined,
  },
  onLeaseActive: onElectronDaemonLeaseActive,
  adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
  isAnotherBuild: isAdmittedAnotherBuildDaemon,
};

let productionSessions: ElectronDaemonRouteSessions<ElectronDaemonClient> | null =
  null;
const defaultSessions = (): ElectronDaemonRouteSessions<ElectronDaemonClient> =>
  (productionSessions ??= createRouteSessions(productionHost));

let testSender: DaemonWorkEntryAutoDeleteSender | undefined;

/** Tests only: replaces the daemon sender, or undefined to restore production's. */
export function setDaemonWorkEntryAutoDeleteSenderForTests(
  next: DaemonWorkEntryAutoDeleteSender | undefined,
): void {
  testSender = next;
}

export async function listWorkEntryAutoDeleteArmsInDaemon(
  workspaceId: string,
  options?: {
    readonly checkBotStorage?: boolean;
    readonly signal?: AbortSignal;
  },
): Promise<WorkEntryAutoDeleteArm[]> {
  if (testSender) return testSender.list(workspaceId, options);
  return (
    await runOnSessions(
      defaultSessions(),
      productionHost,
      LIST,
      options?.signal,
      (session, callOptions) =>
        session.query(
          LIST,
          {
            workspaceId,
            ...(options?.checkBotStorage ? { checkBotStorage: true } : {}),
          },
          callOptions,
        ),
    )
  ).arms;
}

export async function setWorkEntryAutoDeleteArmsInDaemon(
  workspaceId: string,
  arms: readonly WorkEntryAutoDeleteArm[],
  signal?: AbortSignal,
): Promise<WorkEntryAutoDeleteArm[]> {
  const wireArms = arms.map(toWireArm);
  if (testSender)
    return testSender.replaceWorkspace(workspaceId, wireArms, signal);
  return (
    await runCancellableMutation(
      defaultSessions(),
      productionHost,
      SET,
      signal,
      (session, callOptions, requestId) =>
        session.instruction(
          SET,
          {
            mode: 'replace-workspace',
            workspaceId,
            arms: wireArms,
            ...(requestId !== undefined ? { requestId } : {}),
          },
          callOptions,
        ),
    )
  ).arms;
}

export async function upsertWorkEntryAutoDeleteArmInDaemon(
  workspaceId: string,
  targetId: string,
  arm: WorkEntryAutoDeleteArm,
  signal?: AbortSignal,
): Promise<WorkEntryAutoDeleteArm[]> {
  const wireArm = toWireArm(arm);
  if (testSender)
    return testSender.upsert(workspaceId, targetId, wireArm, signal);
  return (
    await runCancellableMutation(
      defaultSessions(),
      productionHost,
      SET,
      signal,
      (session, callOptions, requestId) =>
        session.instruction(
          SET,
          {
            mode: 'upsert',
            workspaceId,
            targetId,
            arm: wireArm,
            ...(requestId !== undefined ? { requestId } : {}),
          },
          callOptions,
        ),
    )
  ).arms;
}

export async function disarmWorkEntryAutoDeleteArmInDaemon(
  workspaceId: string,
  targetId: string,
  signal?: AbortSignal,
): Promise<CoreWorkEntryAutoDeleteDisarmResult> {
  if (testSender) return testSender.disarm(workspaceId, targetId, signal);
  return runCancellableMutation(
    defaultSessions(),
    productionHost,
    DISARM,
    signal,
    (session, callOptions, requestId) =>
      session.instruction(
        DISARM,
        {
          workspaceId,
          targetId,
          ...(requestId !== undefined ? { requestId } : {}),
        },
        callOptions,
      ),
  );
}

export async function resolveWorkEntryAutoDeleteBranchInDaemon(
  request: CoreWorkEntryAutoDeleteResolveBranchParams,
  signal?: AbortSignal,
): Promise<CoreWorkEntryAutoDeleteResolveBranchResult> {
  if (testSender) return testSender.resolveBranch(request, signal);
  return runCancellableMutation(
    defaultSessions(),
    productionHost,
    RESOLVE_BRANCH,
    signal,
    (session, callOptions, requestId) =>
      session.instruction(
        RESOLVE_BRANCH,
        {
          ...request,
          ...(requestId !== undefined ? { requestId } : {}),
        },
        callOptions,
      ),
  );
}

export async function readArchiveOnMergeInDaemon(): Promise<CoreWorkEntryAutoDeleteArchiveOnMergeRecords | null> {
  if (testSender) return testSender.getArchiveOnMerge();
  return (
    await runOnSessions(
      defaultSessions(),
      productionHost,
      ARCHIVE_ON_MERGE_GET,
      undefined,
      (session, callOptions) =>
        session.query(ARCHIVE_ON_MERGE_GET, {}, callOptions),
    )
  ).records;
}

export async function writeArchiveOnMergeInDaemon(
  since: string,
  handled: readonly string[],
): Promise<CoreWorkEntryAutoDeleteArchiveOnMergeRecords> {
  if (testSender) return testSender.setArchiveOnMerge(since, handled);
  return (
    await runOnSessions(
      defaultSessions(),
      productionHost,
      ARCHIVE_ON_MERGE_SET,
      undefined,
      (session, callOptions) =>
        session.instruction(
          ARCHIVE_ON_MERGE_SET,
          { since, handled: [...handled] },
          callOptions,
        ),
    )
  ).records;
}

/**
 * Records one "Archive on merge" decision and, with `arm`, its arm in one
 * daemon mutation. Idempotent by `mergeKey`: after a lost reply, repeat the
 * same request rather than reading state back.
 */
export async function recordMergeAndArmInDaemon(
  request: Omit<CoreWorkEntryAutoDeleteRecordMergeAndArmParams, 'arm'> & {
    readonly arm?: WorkEntryAutoDeleteArm;
  },
): Promise<CoreWorkEntryAutoDeleteRecordMergeAndArmResult> {
  const { arm, ...rest } = request;
  const wire: CoreWorkEntryAutoDeleteRecordMergeAndArmParams = {
    ...rest,
    dropHandled: [...rest.dropHandled],
    ...(arm !== undefined ? { arm: toWireArm(arm) } : {}),
  };
  if (testSender) return testSender.recordMergeAndArm(wire);
  return runOnSessions(
    defaultSessions(),
    productionHost,
    RECORD_MERGE_AND_ARM,
    undefined,
    (session, callOptions) =>
      session.instruction(RECORD_MERGE_AND_ARM, wire, callOptions),
  );
}
