import { createHash, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  canopyCancelledError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { isRecord } from './type-guards';
import {
  PLAN_GRANTS,
  type CanopyCallerDescriptor,
  type DetectedPlanClearParamsSchema,
  type DetectedPlanClearResultSchema,
  type DetectedPlanScanParamsSchema,
  type DetectedPlanScanResultSchema,
  type DetectedPlanUpdateParamsSchema,
  type DetectedPlanUpdateResultSchema,
} from '@canopy/protocol/canopy-core';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonSession } from '../canopy-runtime/electron-daemon-connection';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';

export const DAEMON_PLAN_DETECTED_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

type DetectedPlanWrite =
  | 'core.plan.detected.scan'
  | 'core.plan.detected.update'
  | 'core.plan.detected.clear';
export type PlanWrite =
  | DetectedPlanWrite
  | 'core.plan.create'
  | 'core.plan.update'
  | 'core.plan.delete'
  | 'core.plan.import'
  | 'core.plan.record.write'
  | 'core.plan.comments.save'
  | 'core.plan.comments.refresh'
  | 'core.plan.share'
  | 'core.plan.unshare'
  | 'core.plan.share.sync';

export interface PlanWriteRoute {
  readonly platforms: Readonly<Record<PlatformOperatingSystem, boolean>>;
  unavailable(this: void): CanopyOperationError;
  mayHaveCompleted(this: void): CanopyOperationError;
}
type DetectedPlanScanParams = z.input<typeof DetectedPlanScanParamsSchema>;
type DetectedPlanScanResult = z.output<typeof DetectedPlanScanResultSchema>;
type DetectedPlanUpdateParams = z.input<typeof DetectedPlanUpdateParamsSchema>;
type DetectedPlanUpdateResult = z.output<typeof DetectedPlanUpdateResultSchema>;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function detectedUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "Couldn't update the detected plans because the app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'never' },
  });
}

function detectedMayHaveCompleted(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "Couldn't confirm the detected plans were updated because the app's background service stopped answering. Try again.",
    retry: { kind: 'same_idempotency_key' },
  });
}

export function forwardedDetectedPlanKey(
  operation: PlanWrite,
  principalId: string,
  idempotencyKey: string,
): string {
  return createHash('sha256')
    .update(`${operation}\0`)
    .update(principalId)
    .update('\0')
    .update(idempotencyKey)
    .digest('hex');
}

export const DAEMON_PLAN_DETECTED_WRITE_DEADLINE_MS = 30_000;

export interface DetectedPlanSendOptions {
  readonly metadata: { idempotencyKey: string; deadlineAt: string };
  readonly signal: AbortSignal;
}

const owner = new AbortController();

const REOPEN_INTERVAL_MS = 2_000;
let lastReopenAt = Number.NEGATIVE_INFINITY;
let reopening: Promise<ElectronDaemonSession<ElectronDaemonClient>> | null =
  null;

async function openSession(): Promise<
  ElectronDaemonSession<ElectronDaemonClient>
> {
  getElectronDaemonHealth().setConsumerEnabled('plan_reads', true);
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:plan-detected-writes',
    authorityId,
    interfaceKind: 'desktop',
    grants: [PLAN_GRANTS.write],
  };
  return getElectronDaemonConnections().get(caller, owner.signal);
}

async function reachSession(
  unavailable: () => CanopyOperationError,
): Promise<ElectronDaemonSession<ElectronDaemonClient>> {
  try {
    return await openSession();
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null)
      getElectronDaemonHealth().noteFallback('plan_reads', reason);
    throw unavailable();
  }
}

function offeringClient(
  session: ElectronDaemonSession<ElectronDaemonClient>,
  operation: PlanWrite,
): ElectronDaemonClient | null {
  if (session.signal.aborted) return null;
  try {
    const client = session.client;
    return !client.signal.aborted &&
      client.manifest.has('operations', operation)
      ? client
      : null;
  } catch {
    return null;
  }
}

function lacksWrite(
  session: ElectronDaemonSession<ElectronDaemonClient>,
  operation: PlanWrite,
): boolean {
  if (session.signal.aborted) return false;
  try {
    if (session.lease.state !== 'active') return false;
    const client = session.client;
    return (
      !client.signal.aborted && !client.manifest.has('operations', operation)
    );
  } catch {
    return false;
  }
}

function reopenSession(
  stale: ElectronDaemonSession<ElectronDaemonClient>,
  unavailable: () => CanopyOperationError,
): Promise<ElectronDaemonSession<ElectronDaemonClient>> {
  if (reopening) return reopening;
  lastReopenAt = performance.now();
  const next = (async (): Promise<
    ElectronDaemonSession<ElectronDaemonClient>
  > => {
    await stale.close().catch(() => undefined);
    return reachSession(unavailable);
  })();
  reopening = next;
  const clear = (): void => {
    if (reopening === next) reopening = null;
  };
  next.then(clear, clear);
  return next;
}

export async function sendPlanWriteOnDaemon<T>(
  route: PlanWriteRoute,
  operation: PlanWrite,
  caller: Pick<CanopyCallerDescriptor, 'principalId'>,
  idempotencyKey: string | undefined,
  signal: AbortSignal | undefined,
  callerDeadlineAt: string | undefined,
  send: (
    session: ElectronDaemonClient,
    options: DetectedPlanSendOptions,
  ) => Promise<T>,
): Promise<T> {
  const { unavailable, mayHaveCompleted } = route;
  const platform = hostPlatform();
  if (
    platform === null ||
    route.platforms[platform] !== true ||
    getElectronDaemonHealth().isLatched()
  )
    throw unavailable();
  let opened = reopening ? await reopening : await reachSession(unavailable);
  if (signal?.aborted) throw canopyCancelledError();
  let session = offeringClient(opened, operation);
  if (session === null && reopening !== null) {
    opened = await reopening;
    session = offeringClient(opened, operation);
  } else if (
    session === null &&
    lacksWrite(opened, operation) &&
    performance.now() - lastReopenAt >= REOPEN_INTERVAL_MS
  ) {
    opened = await reopenSession(opened, unavailable);
    session = offeringClient(opened, operation);
  } else if (session === null && opened.signal.aborted) {
    opened = await reachSession(unavailable);
    session = offeringClient(opened, operation);
  }
  if (session === null) throw unavailable();
  if (signal?.aborted) throw canopyCancelledError();
  const key = forwardedDetectedPlanKey(
    operation,
    caller.principalId,
    idempotencyKey ?? randomUUID(),
  );
  const callerDeadline =
    callerDeadlineAt === undefined ? Number.NaN : Date.parse(callerDeadlineAt);
  const deadline = Math.min(
    Date.now() + DAEMON_PLAN_DETECTED_WRITE_DEADLINE_MS,
    Number.isFinite(callerDeadline) ? callerDeadline : Number.POSITIVE_INFINITY,
  );
  if (deadline <= Date.now()) throw unavailable();
  const ended = new AbortController();
  let giveUp = (): void => undefined;
  const abandoned = new Promise<never>((_resolve, reject) => {
    giveUp = (): void => {
      reject(mayHaveCompleted());
      ended.abort();
    };
  });
  abandoned.catch(() => undefined);
  const timer = setTimeout(giveUp, Math.max(0, deadline - Date.now()));
  signal?.addEventListener('abort', giveUp, { once: true });
  try {
    return await Promise.race([
      send(session, {
        metadata: {
          idempotencyKey: key,
          deadlineAt: new Date(deadline).toISOString(),
        },
        signal: ended.signal,
      }),
      abandoned,
    ]);
  } catch (error) {
    if (
      session.signal.aborted ||
      daemonUnreachableReason(error) !== null ||
      !(error instanceof CanopyClientError)
    )
      throw mayHaveCompleted();
    if (error.payload.retry.kind === 'same_idempotency_key')
      throw mayHaveCompleted();
    const isCloudNotFound =
      error.payload.kind === 'not_found' &&
      isRecord(error.payload.details) &&
      typeof error.payload.details['cloudCode'] === 'string';
    if (error.payload.kind === 'not_found' && !isCloudNotFound)
      throw unavailable();
    throw new CanopyOperationError(error.payload, error);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', giveUp);
  }
}

const DETECTED_ROUTE: PlanWriteRoute = {
  platforms: DAEMON_PLAN_DETECTED_WRITE_PLATFORMS,
  unavailable: detectedUnavailable,
  mayHaveCompleted: detectedMayHaveCompleted,
};

export function scanDetectedPlansOnDaemon(
  params: DetectedPlanScanParams,
  caller: CanopyCallerDescriptor,
  idempotencyKey: string | undefined,
  signal?: AbortSignal,
  callerDeadlineAt?: string,
): Promise<DetectedPlanScanResult> {
  return sendPlanWriteOnDaemon(
    DETECTED_ROUTE,
    'core.plan.detected.scan',
    caller,
    idempotencyKey,
    signal,
    callerDeadlineAt,
    (session, options) =>
      session.instruction('core.plan.detected.scan', params, options),
  );
}

export function updateDetectedPlanOnDaemon(
  params: DetectedPlanUpdateParams,
  caller: CanopyCallerDescriptor,
  idempotencyKey: string | undefined,
  signal?: AbortSignal,
  callerDeadlineAt?: string,
): Promise<DetectedPlanUpdateResult> {
  return sendPlanWriteOnDaemon(
    DETECTED_ROUTE,
    'core.plan.detected.update',
    caller,
    idempotencyKey,
    signal,
    callerDeadlineAt,
    (session, options) =>
      session.instruction('core.plan.detected.update', params, options),
  );
}

type DetectedPlanClearParams = z.input<typeof DetectedPlanClearParamsSchema>;
type DetectedPlanClearResult = z.output<typeof DetectedPlanClearResultSchema>;

const DETECTED_CLEAR_ROUTE: PlanWriteRoute = {
  platforms: DAEMON_PLAN_DETECTED_WRITE_PLATFORMS,
  unavailable: () =>
    new CanopyOperationError({
      kind: 'unavailable',
      message:
        "Couldn't remove these detected plans because the app's background service is unavailable. They'll be removed automatically once it's back.",
      retry: { kind: 'never' },
    }),
  mayHaveCompleted: () =>
    new CanopyOperationError({
      kind: 'unavailable',
      message:
        "Couldn't confirm these detected plans were removed because the app's background service stopped answering. If they're still there, they'll be removed automatically once it's back.",
      retry: { kind: 'same_idempotency_key' },
    }),
};

const PLAN_WRITES_BESIDE_CLEAR: Readonly<
  Record<Exclude<PlanWrite, 'core.plan.detected.clear'>, true>
> = {
  'core.plan.detected.scan': true,
  'core.plan.detected.update': true,
  'core.plan.create': true,
  'core.plan.update': true,
  'core.plan.delete': true,
  'core.plan.import': true,
  'core.plan.record.write': true,
  'core.plan.comments.save': true,
  'core.plan.comments.refresh': true,
  'core.plan.share': true,
  'core.plan.unshare': true,
  'core.plan.share.sync': true,
};

async function clearRefusedBeforeSend(): Promise<boolean> {
  const platform = hostPlatform();
  if (
    platform === null ||
    DAEMON_PLAN_DETECTED_WRITE_PLATFORMS[platform] !== true ||
    getElectronDaemonHealth().isLatched()
  )
    return false;
  let opened: ElectronDaemonSession<ElectronDaemonClient>;
  try {
    opened = reopening
      ? await reopening
      : await reachSession(DETECTED_CLEAR_ROUTE.unavailable);
  } catch {
    throw DETECTED_CLEAR_ROUTE.unavailable();
  }
  if (opened.signal.aborted) return false;
  try {
    const { manifest, signal } = opened.client;
    return (
      signal.aborted ||
      (!manifest.has('operations', 'core.plan.detected.clear') &&
        Object.keys(PLAN_WRITES_BESIDE_CLEAR).some((operation) =>
          manifest.has('operations', operation),
        ))
    );
  } catch {
    return true;
  }
}

export async function clearDetectedPlansOnDaemon(
  params: DetectedPlanClearParams,
): Promise<DetectedPlanClearResult> {
  if (await clearRefusedBeforeSend()) throw DETECTED_CLEAR_ROUTE.unavailable();
  return sendPlanWriteOnDaemon(
    DETECTED_CLEAR_ROUTE,
    'core.plan.detected.clear',
    { principalId: 'local-desktop-user' },
    undefined,
    undefined,
    undefined,
    (session, options) =>
      session.instruction('core.plan.detected.clear', params, options),
  );
}
