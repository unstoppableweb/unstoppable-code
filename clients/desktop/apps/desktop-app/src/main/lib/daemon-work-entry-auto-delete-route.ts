import { randomUUID } from 'node:crypto';
import { CanopyClientError, type CanopyClient } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES,
  CORE_WORK_ENTRY_AUTO_DELETE_EXPECTED_MARK_REVISION,
  CORE_WORK_ENTRY_AUTO_DELETE_GRANTS,
  type CORE_WORK_ENTRY_AUTO_DELETE_INSTRUCTION_DEFINITIONS,
  type CORE_WORK_ENTRY_AUTO_DELETE_QUERY_DEFINITIONS,
  WorkEntryAutoDeleteArmSchema,
  type CoreWorkEntryAutoDeleteArchiveOnMergeArmParams,
  type CoreWorkEntryAutoDeleteArchiveOnMergeArmResult,
  type CoreWorkEntryAutoDeleteArchiveOnMergeListArmedResult,
  type CoreWorkEntryAutoDeleteArchiveOnMergeRecords,
  type CoreWorkEntryAutoDeleteArm,
  type CoreWorkEntryAutoDeleteDisarmResult,
  type CoreWorkEntryAutoDeleteExpectedMark,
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
const ARM_ON_MERGE = 'core.workEntry.autoDelete.archiveOnMerge.arm' as const;
const LIST_ARMED_ON_MERGE =
  'core.workEntry.autoDelete.archiveOnMerge.listArmed' as const;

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

interface ExpectedMarkRequest {
  readonly workspaceId: string;
  readonly targetId: string;
  readonly expected: CoreWorkEntryAutoDeleteExpectedMark;
  readonly arm?: CoreWorkEntryAutoDeleteArm;
}

export interface DaemonWorkEntryAutoDeleteSender {
  list(
    workspaceId: string,
    options?: {
      readonly checkBotStorage?: boolean;
      readonly signal?: AbortSignal;
    },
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
  replaceExpected?(
    request: ExpectedMarkRequest,
    signal?: AbortSignal,
  ): Promise<{ readonly storedMarkDiffers?: true }>;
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
  armOnMerge?(
    request: CoreWorkEntryAutoDeleteArchiveOnMergeArmParams,
  ): Promise<CoreWorkEntryAutoDeleteArchiveOnMergeArmResult>;
  listArmedOnMerge?(): Promise<CoreWorkEntryAutoDeleteArchiveOnMergeListArmedResult>;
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

export function setDaemonWorkEntryAutoDeleteSenderForTests(
  next: DaemonWorkEntryAutoDeleteSender | undefined,
): DaemonWorkEntryAutoDeleteSender | undefined {
  const previous = testSender;
  testSender = next;
  return previous;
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

export async function replaceExpectedArmInDaemon(
  workspaceId: string,
  targetId: string,
  arm: WorkEntryAutoDeleteArm | undefined,
  { armedAt, mergedHead }: WorkEntryAutoDeleteArm,
  signal?: AbortSignal,
): Promise<{ readonly storedMarkDiffers?: true } | null> {
  const target = {
    workspaceId,
    targetId,
    expected: { armedAt, ...(mergedHead !== undefined && { mergedHead }) },
  };
  const wireArm = arm && toWireArm(arm);
  if (testSender)
    return (
      (await testSender.replaceExpected?.(
        { ...target, ...(wireArm && { arm: wireArm }) },
        signal,
      )) ?? null
    );
  const operation = wireArm ? SET : DISARM;
  return runCancellableMutation(
    defaultSessions(),
    productionHost,
    operation,
    signal,
    async (session, callOptions, requestId) => {
      if (
        (session.manifest.schemaRevisions?.get(operation) ?? 1) <
        CORE_WORK_ENTRY_AUTO_DELETE_EXPECTED_MARK_REVISION
      )
        return null;
      const request = {
        ...target,
        ...(requestId !== undefined && { requestId }),
      };
      return wireArm
        ? session.instruction(
            SET,
            { ...request, mode: 'upsert', arm: wireArm },
            callOptions,
          )
        : session.instruction(DISARM, request, callOptions);
    },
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

export async function armArchiveOnMergeInDaemon(
  request: CoreWorkEntryAutoDeleteArchiveOnMergeArmParams,
): Promise<CoreWorkEntryAutoDeleteArchiveOnMergeArmResult | null> {
  if (testSender) return (await testSender.armOnMerge?.(request)) ?? null;
  return runOnSessions(
    defaultSessions(),
    productionHost,
    RECORD_MERGE_AND_ARM,
    undefined,
    async (session, callOptions) =>
      session.manifest.has('operations', ARM_ON_MERGE)
        ? await session.instruction(ARM_ON_MERGE, request, callOptions)
        : null,
  );
}

export async function listArmedOnMergeInDaemon(): Promise<
  CoreWorkEntryAutoDeleteArchiveOnMergeListArmedResult['armed']
> {
  if (testSender) return (await testSender.listArmedOnMerge?.())?.armed ?? [];
  return runOnSessions(
    defaultSessions(),
    productionHost,
    LIST,
    undefined,
    async (session, callOptions) =>
      session.manifest.has('operations', LIST_ARMED_ON_MERGE)
        ? (await session.query(LIST_ARMED_ON_MERGE, {}, callOptions)).armed
        : [],
  );
}
