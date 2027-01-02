import { createHash, randomUUID } from 'node:crypto';
import { uptime } from 'node:os';
import { performance } from 'node:perf_hooks';
import type {
  CanopyErrorPayload,
  CanopySchemaOutput,
  CoreClientLease,
  CoreClientLeaseAcquireParamsSchema,
  CoreClientLeaseRenewParamsSchema,
} from '@canopy/protocol/canopy-core';

import { CanopyOperationError } from '../../runtime/errors';

export interface CanopySleepClock {
  elapsed(): number;
  cpu(): number;
}

export interface CanopyDaemonClock {
  now(): number;
  setTimer(callback: () => void, delayMs: number): { cancel(): void };
  readonly sleep?: CanopySleepClock;
}

function createSystemSleepClock(): CanopySleepClock {
  const monotonic = performance.now.bind(performance);
  const ahead = (): number => uptime() * 1_000 - monotonic();
  let start: number | undefined;
  let gained = 0;
  return {
    elapsed: (): number => {
      start ??= ahead();
      gained = Math.max(gained, ahead() - start);
      return monotonic() + gained;
    },
    cpu: (): number => {
      const { user, system } = process.threadCpuUsage();
      return (user + system) / 1_000;
    },
  };
}

export const CANOPY_SYSTEM_CLOCK: CanopyDaemonClock = {
  sleep: createSystemSleepClock(),
  now: () => Date.now(),
  setTimer: (callback, delayMs) => {
    const timer = setTimeout(callback, delayMs);
    timer.unref();
    return { cancel: () => clearTimeout(timer) };
  },
};

export interface CanopyLeaseOptions {
  readonly minRenewalIntervalMs?: number;
  readonly maxRenewalIntervalMs?: number;
  readonly missedRenewals?: number;
  readonly reconnectGraceMs?: number;
}

type AcquireParams = CanopySchemaOutput<
  typeof CoreClientLeaseAcquireParamsSchema
>;
type RenewParams = CanopySchemaOutput<typeof CoreClientLeaseRenewParamsSchema>;

export interface CanopyClientLeaseView extends CoreClientLease {
  readonly interfaceKind: AcquireParams['interfaceKind'];
  readonly label: string;
  readonly interactive: boolean;
  readonly foreground: boolean;
}

export type CanopyLeaseEnd = 'released' | 'evicted';

export interface CanopyLeaseRegistry {
  readonly size: number;
  lease(connectionId: string): CanopyClientLeaseView | null;
  holder(leaseId: string): string | null;
  some(matches: (lease: CanopyClientLeaseView) => boolean): boolean;
  acquire(connectionId: string, params: AcquireParams): CanopyClientLeaseView;
  renew(connectionId: string, params: RenewParams): CanopyClientLeaseView;
  release(connectionId: string): boolean;
  detach(connectionId: string): void;
  onEnd(
    listener: (lease: CanopyClientLeaseView, end: CanopyLeaseEnd) => void,
  ): () => void;
  onChange(listener: () => void): () => void;
  close(): void;
}

interface LeaseRecord {
  view: CanopyClientLeaseView;
  connectionId: string | null;
  timer: { cancel(): void } | null;
  deadline: number;
}

const HEARTBEAT_MS = 5_000;
const LATE_MS = 5_000;

const MAX_REPLAYS = 4_096;
const MAX_LEASE_ID_LENGTH = 512;

function leaseError(
  kind: CanopyErrorPayload['kind'],
  code:
    | 'core.client.lease.notFound'
    | 'core.client.lease.invalidState'
    | 'core.client.lease.revisionConflict',
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    code,
    message,
    retry:
      code === 'core.client.lease.revisionConflict'
        ? { kind: 'after_refresh', resource: 'core.client.lease' }
        : { kind: 'never' },
  });
}

function positive(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new RangeError(`${name} must be a positive integer.`);
  return value;
}

export function createCanopyLeaseRegistry(
  options: CanopyLeaseOptions = {},
  clock: CanopyDaemonClock = CANOPY_SYSTEM_CLOCK,
): CanopyLeaseRegistry {
  const minInterval = positive(
    'minRenewalIntervalMs',
    options.minRenewalIntervalMs ?? 5_000,
  );
  const maxInterval = positive(
    'maxRenewalIntervalMs',
    options.maxRenewalIntervalMs ?? 60_000,
  );
  if (minInterval > maxInterval)
    throw new RangeError('minRenewalIntervalMs exceeds maxRenewalIntervalMs.');
  const missedRenewals = positive(
    'missedRenewals',
    options.missedRenewals ?? 4,
  );
  const graceMs = positive(
    'reconnectGraceMs',
    options.reconnectGraceMs ?? 10_000,
  );
  const leases = new Map<string, LeaseRecord>();
  const byConnection = new Map<string, LeaseRecord>();
  const replays = new Map<string, { args: string; leaseId: string }>();
  const endListeners = new Set<
    (lease: CanopyClientLeaseView, end: CanopyLeaseEnd) => void
  >();
  const changeListeners = new Set<() => void>();
  let closed = false;
  const { sleep } = clock;
  const elapsed = (): number => sleep?.elapsed() ?? clock.now();
  let heartbeat: {
    at: number;
    cpu: number;
    timer: { cancel(): void };
  } | null = null;

  const changed = (): void => changeListeners.forEach((listener) => listener());
  const remember = (key: string, args: string, leaseId: string): void => {
    if (!replays.has(key) && replays.size >= MAX_REPLAYS) {
      const oldest = replays.keys().next();
      if (!oldest.done) replays.delete(oldest.value);
    }
    replays.set(key, { args, leaseId });
  };
  const schedule = (
    record: LeaseRecord,
    delayMs: number,
    end: CanopyLeaseEnd,
  ): void => {
    record.timer?.cancel();
    record.deadline = elapsed() + delayMs;
    const timer = clock.setTimer(() => {
      noticeSleep();
      if (record.timer === timer) finish(record, end);
    }, delayMs);
    record.timer = timer;
  };
  const beat = (): void => {
    if (!sleep || closed) return;
    heartbeat = {
      at: sleep.elapsed(),
      cpu: sleep.cpu(),
      timer: clock.setTimer(() => {
        noticeSleep();
        heartbeat = null;
        if (byConnection.size > 0) beat();
      }, HEARTBEAT_MS),
    };
  };
  const live = (record: LeaseRecord | undefined): LeaseRecord | undefined => {
    noticeSleep();
    if (record && record.deadline <= elapsed()) finish(record, 'evicted');
    return record && leases.get(record.view.leaseId) === record
      ? record
      : undefined;
  };
  const expireIn = (record: LeaseRecord, ttlMs: number): void => {
    record.view = {
      ...record.view,
      expiresAt: new Date(clock.now() + ttlMs).toISOString(),
    };
    schedule(record, ttlMs, 'evicted');
  };
  const refresh = (record: LeaseRecord): void =>
    expireIn(record, record.view.renewAfterMs * missedRenewals);
  const bind = (record: LeaseRecord, connectionId: string): void => {
    if (record.connectionId !== null) byConnection.delete(record.connectionId);
    record.connectionId = connectionId;
    byConnection.set(connectionId, record);
    refresh(record);
    if (!heartbeat) beat();
  };
  function noticeSleep(): void {
    if (!sleep || !heartbeat) return;
    const last = heartbeat.at;
    const now = sleep.elapsed();
    const lateMs = now - last - HEARTBEAT_MS;
    if (lateMs < LATE_MS) return;
    const cpu = sleep.cpu();
    const busy = (cpu - heartbeat.cpu) * 2 >= lateMs;
    heartbeat.at = now;
    heartbeat.cpu = cpu;
    if (busy) return;
    byConnection.forEach((record) => {
      if (record.deadline <= last) return;
      expireIn(
        record,
        Math.max(record.deadline - now, record.view.renewAfterMs),
      );
    });
  }
  function finish(record: LeaseRecord, end: CanopyLeaseEnd): void {
    if (leases.get(record.view.leaseId) !== record) return;
    record.timer?.cancel();
    leases.delete(record.view.leaseId);
    if (
      record.connectionId !== null &&
      byConnection.get(record.connectionId) === record
    )
      byConnection.delete(record.connectionId);
    endListeners.forEach((listener) => listener(record.view, end));
    changed();
  }

  return {
    get size(): number {
      return leases.size;
    },
    lease: (connectionId) => live(byConnection.get(connectionId))?.view ?? null,
    holder: (leaseId) => live(leases.get(leaseId))?.connectionId ?? null,
    some: (matches) =>
      [...leases.values()].some((record) => {
        const held = live(record);
        return held !== undefined && matches(held.view);
      }),
    acquire(connectionId, params): CanopyClientLeaseView {
      if (closed)
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: 'The control plane is closed.',
          retry: { kind: 'never' },
        });
      const { _meta, previousLeaseId, renewalIntervalMs, ...args } = params;
      if ((previousLeaseId?.length ?? 0) > MAX_LEASE_ID_LENGTH)
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'previousLeaseId is not a lease id.',
          retry: { kind: 'never' },
        });
      const replayKey = `${args.clientInstanceId}\0${_meta.idempotencyKey}`;
      const fingerprint = createHash('sha256')
        .update(JSON.stringify({ ...args, renewalIntervalMs, previousLeaseId }))
        .digest('base64url');
      const held = live(byConnection.get(connectionId));
      const replay = replays.get(replayKey);
      if (replay && replay.args !== fingerprint)
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'The idempotency key was used with different arguments.',
          retry: { kind: 'never' },
        });
      const targetId = replay?.leaseId ?? previousLeaseId ?? null;
      const target = targetId === null ? undefined : live(leases.get(targetId));
      if (replay && !target)
        throw leaseError(
          'not_found',
          'core.client.lease.notFound',
          'The lease this acquire bound has ended.',
        );
      if (held) {
        if (
          held.view.clientInstanceId !== params.clientInstanceId ||
          (target !== undefined && target !== held)
        )
          throw leaseError(
            'failed_precondition',
            'core.client.lease.invalidState',
            'This connection already holds another client lease.',
          );
        if (!target) {
          remember(replayKey, fingerprint, held.view.leaseId);
          return held.view;
        }
      }
      const renewAfterMs = Math.min(
        maxInterval,
        Math.max(minInterval, renewalIntervalMs),
      );
      let record: LeaseRecord;
      if (target && target.view.clientInstanceId === params.clientInstanceId) {
        record = target;
        if (!replay)
          record.view = {
            ...record.view,
            ...args,
            renewAfterMs,
            revision: record.view.revision + 1,
          };
      } else {
        record = {
          view: {
            ...args,
            leaseId: randomUUID(),
            expiresAt: new Date(clock.now()).toISOString(),
            renewAfterMs,
            revision: 0,
          },
          connectionId: null,
          timer: null,
          deadline: Number.POSITIVE_INFINITY,
        };
        leases.set(record.view.leaseId, record);
      }
      bind(record, connectionId);
      remember(replayKey, fingerprint, record.view.leaseId);
      changed();
      return record.view;
    },
    renew(connectionId, params): CanopyClientLeaseView {
      const record = live(byConnection.get(connectionId));
      if (!record)
        throw leaseError(
          'not_found',
          'core.client.lease.notFound',
          'This connection holds no client lease.',
        );
      if (record.view.revision !== params.expectedRevision)
        throw leaseError(
          'conflict',
          'core.client.lease.revisionConflict',
          'The lease revision changed.',
        );
      record.view = {
        ...record.view,
        interactive: params.interactive,
        foreground: params.foreground,
        revision: record.view.revision + 1,
      };
      refresh(record);
      return record.view;
    },
    release(connectionId): boolean {
      const record = live(byConnection.get(connectionId));
      if (!record) return false;
      finish(record, 'released');
      return true;
    },
    detach(connectionId): void {
      const record = live(byConnection.get(connectionId));
      if (!record) return;
      byConnection.delete(connectionId);
      record.connectionId = null;
      schedule(record, graceMs, 'evicted');
      changed();
    },
    onEnd(listener): () => void {
      endListeners.add(listener);
      return () => void endListeners.delete(listener);
    },
    onChange(listener): () => void {
      changeListeners.add(listener);
      return () => void changeListeners.delete(listener);
    },
    close(): void {
      closed = true;
      heartbeat?.timer.cancel();
      heartbeat = null;
      leases.forEach((record) => record.timer?.cancel());
      leases.clear();
      byConnection.clear();
      replays.clear();
      endListeners.clear();
      changeListeners.clear();
    },
  };
}

export interface CanopyObligationRegistry {
  readonly size: number;
  count(reason: string): number;
  hold(reason: string): () => void;
  onChange(listener: () => void): () => void;
}

export function createCanopyObligationRegistry(): CanopyObligationRegistry {
  const held = new Map<object, string>();
  const listeners = new Set<() => void>();
  const changed = (): void => listeners.forEach((listener) => listener());
  return {
    get size(): number {
      return held.size;
    },
    count: (reason): number =>
      Array.from(held.values()).filter((value) => value === reason).length,
    hold(reason): () => void {
      const token = {};
      held.set(token, reason);
      changed();
      return () => {
        if (held.delete(token)) changed();
      };
    },
    onChange(listener): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export interface CanopyIdleGraceOptions {
  readonly graceMs?: number;
  readonly replaced?: () => boolean;
}

export function startCanopyIdleGrace(
  leases: Pick<CanopyLeaseRegistry, 'size' | 'onChange'>,
  obligations: Pick<CanopyObligationRegistry, 'size' | 'onChange'>,
  onIdle: () => void,
  options: CanopyIdleGraceOptions = {},
  clock: CanopyDaemonClock = CANOPY_SYSTEM_CLOCK,
): { close(): void } {
  const graceMs = positive('graceMs', options.graceMs ?? 30_000);
  const { replaced } = options;
  const stepMs = replaced ? Math.ceil(graceMs / 10) : graceMs;
  let timer: { cancel(): void } | null = null;
  let done = false;
  const wait = (leftMs: number): { cancel(): void } => {
    const nextMs = Math.min(stepMs, leftMs);
    return clock.setTimer(() => {
      if (leftMs > nextMs && !replaced?.()) {
        timer = wait(leftMs - nextMs);
        return;
      }
      done = true;
      stop();
      onIdle();
    }, nextMs);
  };
  const update = (): void => {
    if (done) return;
    if (leases.size + obligations.size > 0) {
      timer?.cancel();
      timer = null;
    } else timer ??= wait(graceMs);
  };
  const unsubscribe = [leases.onChange(update), obligations.onChange(update)];
  const stop = (): void => {
    timer?.cancel();
    unsubscribe.forEach((off) => off());
  };
  update();
  return {
    close: (): void => {
      done = true;
      stop();
    },
  };
}
