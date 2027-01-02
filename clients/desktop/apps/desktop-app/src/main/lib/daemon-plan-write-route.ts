import { randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createPlatformEndpointServices,
  hostPlatformOperatingSystem,
  hostPlatformServices,
} from '@canopy/core-platform';
import { planRefreshStage } from '@canopy/core-runtime/node/plans';
import { getDataDir, isSameDataRoot } from './paths';
import { isMissingFileError } from './fs-utils';
import type { z } from 'zod';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  PLAN_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyStreamCursor,
  type PlanCommentsRefreshParamsSchema,
  type PlanCommentsRefreshResultSchema,
  type PlanCommentsSaveParamsSchema,
  type PlanCommentsSaveResultSchema,
  type PlanCreateParamsSchema,
  type PlanDeleteParamsSchema,
  type PlanDeleteResultSchema,
  type PlanImportParamsSchema,
  type PlanImportResultSchema,
  type PlanRecordWriteParamsSchema,
  type PlanRecordWriteResultSchema,
  type PlanShareEvent,
  type PlanShareParamsSchema,
  type PlanShareResultSchema,
  type PlanShareSyncParamsSchema,
  type PlanShareSyncResultSchema,
  type PlanUnshareParamsSchema,
  type PlanUpdateParamsSchema,
  type PlanWriteResultSchema,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  onElectronDaemonConnectionsDisposed,
} from '../canopy-runtime/electron-daemon-access';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  sendPlanWriteOnDaemon,
  type PlanWrite,
  type PlanWriteRoute,
} from './daemon-plan-detected-write-route';
import {
  loadCanopyCloudAccount,
  peekCanopyCloudAccountId,
} from './canopy-cloud-account-store';

export const DAEMON_PLAN_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const ROUTE: PlanWriteRoute = {
  platforms: DAEMON_PLAN_WRITE_PLATFORMS,
  unavailable: () =>
    new CanopyOperationError({
      kind: 'unavailable',
      message:
        "Couldn't save the plan because the app's background service is unavailable. Try again in a moment.",
      retry: { kind: 'never' },
    }),
  mayHaveCompleted: () =>
    new CanopyOperationError({
      kind: 'unavailable',
      message:
        "Couldn't confirm the plan was saved because the app's background service stopped answering. Try again.",
      retry: { kind: 'same_idempotency_key' },
    }),
};

const MAIN = { principalId: 'local-desktop-user' } as const;
const REFRESH_DEADLINE_MS = 15_000;
const PRE_SEND_CLEANUP_WAIT_MS = 250;
let reportedRootMismatch = false;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

async function daemonDataRoot(signal?: AbortSignal): Promise<{
  readonly dataRoot: string;
  readonly platform: PlatformOperatingSystem;
}> {
  const platform = hostPlatform();
  const health = getElectronDaemonHealth();
  if (platform === null || !ROUTE.platforms[platform] || health.isLatched())
    throw ROUTE.unavailable();
  health.setConsumerEnabled('plan_reads', true);
  let canonicalDataRoot: string;
  try {
    ({ canonicalDataRoot } = await getElectronDaemonFilesContext());
  } catch (error) {
    if (!signal?.aborted)
      health.noteFallback(
        'plan_reads',
        daemonUnreachableReason(error) ?? 'host_unavailable',
      );
    throw ROUTE.unavailable();
  }
  if (signal?.aborted) throw ROUTE.unavailable();
  if (
    !isAbsolute(canonicalDataRoot) ||
    !(await isSameDataRoot(canonicalDataRoot, getDataDir()))
  ) {
    if (!signal?.aborted && !reportedRootMismatch) {
      reportedRootMismatch = true;
      health.noteFallback('plan_reads', 'data_folder_mismatch');
    }
    throw ROUTE.unavailable();
  }
  reportedRootMismatch = false;
  return { dataRoot: canonicalDataRoot, platform };
}

async function isOwnerOnlyWindowsPath(
  path: string,
  kind: 'directory' | 'file',
): Promise<boolean> {
  const { secureFiles } = hostPlatformServices(
    createPlatformEndpointServices('win32'),
  );
  const permission = await secureFiles.permissions({
    path,
    kind,
    mode: 'owner-only',
    action: 'verify',
    foreignTrustees: 'refuse',
  });
  return permission.state === 'private' && permission.accepted === undefined;
}

async function withDeadline<T>(
  signal: AbortSignal,
  work: Promise<T>,
  onTimeout: () => CanopyOperationError,
  preSend = false,
): Promise<T> {
  if (signal.aborted) {
    work.catch(() => undefined);
    throw onTimeout();
  }
  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = (): void => reject(onTimeout());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  work.catch(() => undefined);
  try {
    const result = await Promise.race([work, aborted]);
    if (preSend && signal.aborted) throw onTimeout();
    return result;
  } catch (error) {
    if (preSend && !(error instanceof CanopyOperationError)) throw onTimeout();
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function send<P, R>(
  operation: Exclude<PlanWrite, `core.plan.detected.${string}`>,
  params: P,
): Promise<R> {
  await daemonDataRoot();
  return sendPlanWriteOnDaemon(
    ROUTE,
    operation,
    MAIN,
    undefined,
    undefined,
    undefined,
    (session, options) =>
      session.instruction(operation, params as never, options) as Promise<R>,
  );
}

export const createPlanOnDaemon = (
  params: z.input<typeof PlanCreateParamsSchema>,
): Promise<z.output<typeof PlanWriteResultSchema>> =>
  send('core.plan.create', params);

export const updatePlanOnDaemon = (
  params: z.input<typeof PlanUpdateParamsSchema>,
): Promise<z.output<typeof PlanWriteResultSchema>> =>
  send('core.plan.update', params);

export const deletePlanOnDaemon = (
  params: z.input<typeof PlanDeleteParamsSchema>,
): Promise<z.output<typeof PlanDeleteResultSchema>> =>
  send('core.plan.delete', params);

export const importPlanOnDaemon = (
  params: z.input<typeof PlanImportParamsSchema>,
  options?: {
    readonly caller?: Pick<CanopyCallerDescriptor, 'principalId'>;
    readonly idempotencyKey?: string;
    readonly signal?: AbortSignal;
    readonly deadlineAt?: string;
  },
): Promise<z.output<typeof PlanImportResultSchema>> =>
  sendPlanWriteOnDaemon(
    ROUTE,
    'core.plan.import',
    options?.caller ?? MAIN,
    options?.idempotencyKey,
    options?.signal,
    options?.deadlineAt,
    (session, sendOptions) =>
      session.instruction('core.plan.import', params, sendOptions),
  );

async function requireExpectedCloudAccountId(): Promise<string> {
  const peeked = peekCanopyCloudAccountId()?.trim();
  if (peeked) return peeked;
  const loaded = await loadCanopyCloudAccount().catch(() => null);
  const fromStore = loaded?.account?.id?.trim();
  if (fromStore) return fromStore;
  throw new CanopyOperationError({
    kind: 'unauthenticated',
    message: 'Sign in to share plans.',
    details: {
      cloudCode: 'missing-api-key',
      writeSent: false,
      stage: 'access',
    },
    retry: { kind: 'never' },
  });
}

export const sharePlanOnDaemon = async (
  params: z.input<typeof PlanShareParamsSchema>,
): Promise<z.output<typeof PlanShareResultSchema>> => {
  const expectedCloudAccountId = await requireExpectedCloudAccountId();
  return sendPlanWriteOnDaemon(
    ROUTE,
    'core.plan.share',
    MAIN,
    undefined,
    undefined,
    undefined,
    (session, sendOptions) =>
      session.instruction('core.plan.share', params, {
        ...sendOptions,
        metadata: {
          ...sendOptions.metadata,
          expectedCloudAccountId,
        },
      }),
  );
};

export const unsharePlanOnDaemon = async (
  params: z.input<typeof PlanUnshareParamsSchema>,
): Promise<z.output<typeof PlanShareResultSchema>> => {
  const expectedCloudAccountId = await requireExpectedCloudAccountId();
  return sendPlanWriteOnDaemon(
    ROUTE,
    'core.plan.unshare',
    MAIN,
    undefined,
    undefined,
    undefined,
    (session, sendOptions) =>
      session.instruction('core.plan.unshare', params, {
        ...sendOptions,
        metadata: {
          ...sendOptions.metadata,
          expectedCloudAccountId,
        },
      }),
  );
};

export const syncSharedPlanOnDaemon = (
  params: z.input<typeof PlanShareSyncParamsSchema>,
): Promise<z.output<typeof PlanShareSyncResultSchema>> =>
  sendPlanWriteOnDaemon(
    ROUTE,
    'core.plan.share.sync',
    MAIN,
    undefined,
    undefined,
    undefined,
    (session, sendOptions) =>
      session.instruction('core.plan.share.sync', params, sendOptions),
  );

export function subscribePlanShareEventsOnDaemon(
  onEvent: (event: PlanShareEvent) => void,
  options?: {
    readonly onReconnect?: () => void;
  },
): () => void {
  let platform: PlatformOperatingSystem | null = null;
  try {
    platform = hostPlatformOperatingSystem();
  } catch {
    return (): void => undefined;
  }
  if (DAEMON_PLAN_WRITE_PLATFORMS[platform] !== true) {
    return (): void => undefined;
  }
  const controller = new AbortController();
  let activeStream: { close(): void } | null = null;
  const offDisposed =
    typeof onElectronDaemonConnectionsDisposed === 'function'
      ? onElectronDaemonConnectionsDisposed(() => {
          activeStream?.close();
          activeStream = null;
        })
      : (): void => undefined;

  const run = async (): Promise<void> => {
    let retryMs = 1_000;
    let lastCursor: CanopyStreamCursor | null = null;
    let hadConnected = false;
    let needsReconcileOnOpen = false;
    while (!controller.signal.aborted) {
      try {
        if (getElectronDaemonHealth().isLatched()) {
          await delay(5_000, undefined, { signal: controller.signal });
          continue;
        }
        getElectronDaemonHealth().setConsumerEnabled('plan_reads', true);
        const { authorityId } = await getElectronDaemonFilesContext();
        const caller: CanopyCallerDescriptor = {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:plan-share-events',
          authorityId,
          interfaceKind: 'desktop',
          grants: [PLAN_GRANTS.write],
        };
        const session = await getElectronDaemonConnections().get(
          caller,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        const client = session.client;
        if (
          client.signal.aborted ||
          !client.manifest.has('operations', 'core.plan.share.events')
        ) {
          await delay(retryMs, undefined, { signal: controller.signal });
          retryMs = Math.min(retryMs * 2, 15_000);
          continue;
        }
        retryMs = 1_000;
        let ended = (): void => undefined;
        const streamDone = new Promise<void>((resolve) => {
          ended = resolve;
        });
        const openingWithCursor = lastCursor !== null;
        const stream = await client.openStream(
          'core.plan.share.events',
          lastCursor ? { cursor: lastCursor } : {},
          {
            signal: controller.signal,
            onFrame: (frame) => {
              if (controller.signal.aborted) return;
              if (frame.kind === 'item') {
                if (frame.cursor) {
                  lastCursor = frame.cursor;
                }
                onEvent(frame.item);
              } else if (frame.kind === 'end') {
                if (
                  frame.outcome === 'error' &&
                  frame.error?.kind === 'failed_precondition' &&
                  lastCursor !== null
                ) {
                  lastCursor = null;
                  needsReconcileOnOpen = true;
                }
                ended();
              }
            },
          },
        );
        activeStream = stream;
        if (hadConnected && (!openingWithCursor || needsReconcileOnOpen)) {
          needsReconcileOnOpen = false;
          try {
            options?.onReconnect?.();
          } catch {}
        }
        hadConnected = true;
        const onAbort = (): void => {
          stream.close();
          ended();
        };
        const onSessionClosed = (): void => {
          ended();
        };
        if (controller.signal.aborted) {
          onAbort();
          return;
        }
        if (client.signal.aborted) {
          onSessionClosed();
        } else {
          client.signal.addEventListener('abort', onSessionClosed, {
            once: true,
          });
        }
        controller.signal.addEventListener('abort', onAbort, { once: true });
        try {
          await streamDone;
        } finally {
          controller.signal.removeEventListener('abort', onAbort);
          client.signal.removeEventListener('abort', onSessionClosed);
          if (activeStream === stream) activeStream = null;
          stream.close();
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (
          error instanceof CanopyClientError &&
          error.payload.kind === 'failed_precondition' &&
          lastCursor !== null
        ) {
          lastCursor = null;
          needsReconcileOnOpen = true;
          continue;
        }
        try {
          await delay(retryMs, undefined, { signal: controller.signal });
        } catch {
          return;
        }
        retryMs = Math.min(retryMs * 2, 15_000);
      }
    }
  };
  void run();
  return (): void => {
    offDisposed();
    controller.abort();
    activeStream?.close();
    activeStream = null;
  };
}

export const writePlanRecordOnDaemon = (
  params: z.input<typeof PlanRecordWriteParamsSchema>,
): Promise<z.output<typeof PlanRecordWriteResultSchema>> =>
  send('core.plan.record.write', params);

export const saveCommentsOnDaemon = (
  params: z.input<typeof PlanCommentsSaveParamsSchema>,
): Promise<z.output<typeof PlanCommentsSaveResultSchema>> =>
  send('core.plan.comments.save', params);

export const refreshCommentsOnDaemon = async (
  params: z.input<typeof PlanCommentsRefreshParamsSchema>,
  accountId?: string,
  onRelease?: (revoke: () => Promise<void>) => void,
): Promise<z.output<typeof PlanCommentsRefreshResultSchema>> => {
  const expectedCloudAccountId =
    accountId ?? peekCanopyCloudAccountId() ?? undefined;
  const dispatch = (
    commitToken?: string,
    signal?: AbortSignal,
    callerDeadlineAt?: string,
    onBeforeSend?: () => void,
  ): Promise<z.output<typeof PlanCommentsRefreshResultSchema>> =>
    sendPlanWriteOnDaemon(
      ROUTE,
      'core.plan.comments.refresh',
      MAIN,
      undefined,
      signal,
      callerDeadlineAt,
      (session, options) => {
        if (signal?.aborted) throw ROUTE.unavailable();
        onBeforeSend?.();
        return session.instruction(
          'core.plan.comments.refresh',
          { ...params, commitToken },
          {
            ...options,
            metadata: { ...options.metadata, expectedCloudAccountId },
          },
        );
      },
    );
  if (params.prefetch) {
    await daemonDataRoot();
    return dispatch();
  }

  if (!onRelease) throw ROUTE.unavailable();
  const end = new AbortController();
  const deadlineAtMs = Date.now() + REFRESH_DEADLINE_MS;
  const timer = setTimeout(() => end.abort(), REFRESH_DEADLINE_MS);
  const preSend = <T>(work: Promise<T>): Promise<T> =>
    withDeadline(end.signal, work, ROUTE.unavailable, true);
  try {
    const { dataRoot, platform } = await preSend(daemonDataRoot(end.signal));
    if (
      platform === 'win32' &&
      !(await preSend(isOwnerOnlyWindowsPath(dataRoot, 'directory')))
    )
      throw ROUTE.unavailable();
    const token = randomUUID();
    const stage = planRefreshStage(dataRoot, token);
    let stageCreated = false;
    let dispatched = false;
    const createStage = writeFile(stage, '', { flag: 'wx', mode: 0o600 }).then(
      () => {
        stageCreated = true;
        if (end.signal.aborted) void unlinkStage(stage, false);
      },
    );
    try {
      await preSend(createStage);
      if (platform === 'win32') {
        const checkStage = isOwnerOnlyWindowsPath(stage, 'file');
        const drop = (): void => {
          if (end.signal.aborted) void unlinkStage(stage, false);
        };
        checkStage.then(drop, drop);
        if (!(await preSend(checkStage))) throw ROUTE.unavailable();
      }
      if (end.signal.aborted) throw ROUTE.unavailable();
      return await withDeadline(
        end.signal,
        dispatch(
          token,
          end.signal,
          new Date(deadlineAtMs).toISOString(),
          () => {
            dispatched = true;
            onRelease(() => unlinkStage(stage, true));
          },
        ),
        () => (dispatched ? ROUTE.mayHaveCompleted() : ROUTE.unavailable()),
      );
    } catch (error) {
      if (!dispatched) {
        if (stageCreated) await cleanupUnsentStage(stage, deadlineAtMs);
        if (
          !(error instanceof CanopyOperationError) ||
          error.payload.kind === 'cancelled'
        )
          throw ROUTE.unavailable();
      }
      throw error;
    }
  } finally {
    clearTimeout(timer);
  }
};

async function cleanupUnsentStage(
  stage: string,
  deadlineAtMs: number,
): Promise<void> {
  const cleanup = unlinkStage(stage, false);
  cleanup.catch(() => undefined);
  const waitMs = Math.min(PRE_SEND_CLEANUP_WAIT_MS, deadlineAtMs - Date.now());
  if (waitMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      cleanup,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function unlinkStage(stage: string, failClosed: boolean): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await unlink(stage);
      return;
    } catch (error) {
      if (isMissingFileError(error)) return;
      if (attempt >= 5) {
        if (failClosed) throw ROUTE.mayHaveCompleted();
        return;
      }
      await delay(25 * 2 ** attempt);
    }
  }
}
