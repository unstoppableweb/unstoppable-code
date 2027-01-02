import type {
  CanopySchemaInput,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CoreClientLease,
} from '@canopy/protocol/canopy-core';

import {
  deliverCanopy,
  type CanopyDeliveryAttempt,
  type CanopyReplayDirective,
} from './delivery';
import { CanopyClientError, toCanopyClientError } from './errors';
import type { CanopyClient } from './types';

type LeaseInstructions = Pick<
  typeof CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  | 'core.client.lease.acquire'
  | 'core.client.lease.renew'
  | 'core.client.lease.release'
>;
type Params<N extends keyof LeaseInstructions> = CanopySchemaInput<
  LeaseInstructions[N]['params']
>;

export type CanopyLeaseClient = Pick<
  CanopyClient<Record<never, never>, LeaseInstructions, Record<never, never>>,
  'instruction' | 'signal' | 'close'
> &
  Partial<Pick<CanopyClient, 'onLeaseEvicted'>>;
export type CanopyClientLeaseIdentity = Pick<
  Params<'core.client.lease.acquire'>,
  'clientInstanceId' | 'interfaceKind' | 'label'
>;
export type CanopyClientLeasePresence = Pick<
  Params<'core.client.lease.renew'>,
  'interactive' | 'foreground'
>;
export type CanopyClientLeaseReleaseReason =
  Params<'core.client.lease.release'>['reason'];
export type CanopyClientLeaseState =
  | 'idle'
  | 'acquiring'
  | 'active'
  | 'reconnecting'
  | 'released'
  | 'failed';
export type CanopyClientLeaseRegistration<C> = (
  lease: CoreClientLease,
  client: C,
) => void | Promise<void>;

export interface CanopyClientLeaseOptions<C extends CanopyLeaseClient> {
  readonly client: C;
  readonly attach: (attempt: CanopyDeliveryAttempt) => Promise<C>;
  readonly identity: CanopyClientLeaseIdentity;
  readonly renewalIntervalMs: number;
  readonly presence: () => CanopyClientLeasePresence;
  readonly reconnectGraceMs?: number;
  readonly releaseTimeoutMs?: number;
  readonly deliveryTimeoutMs?: number;
  readonly onActive?: () => void;
  readonly onError?: (error: CanopyClientError) => void;
}

export interface CanopyClientLease<C extends CanopyLeaseClient> {
  readonly state: CanopyClientLeaseState;
  readonly lease: CoreClientLease | null;
  readonly client: C;
  acquire(): Promise<CoreClientLease>;
  register(key: string, issue: CanopyClientLeaseRegistration<C>): () => void;
  notifyEvicted(leaseId: string): void;
  checkClock(): void;
  release(reason: CanopyClientLeaseReleaseReason): Promise<void>;
}

const ACQUIRE = 'core.client.lease.acquire';
const RENEW = 'core.client.lease.renew';
const RELEASE = 'core.client.lease.release';
const NOT_FOUND = 'core.client.lease.notFound';
const INVALID_STATE = 'core.client.lease.invalidState';
const REVISION_CONFLICT = 'core.client.lease.revisionConflict';
const DEFAULT_RECONNECT_GRACE_MS = 10_000;
const DEFAULT_RELEASE_TIMEOUT_MS = 5_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

type AcquireParams = Params<'core.client.lease.acquire'>;
type RenewParams = Params<'core.client.lease.renew'>;
type Phase =
  | 'idle'
  | 'acquiring'
  | 'active'
  | 'renewing'
  | 'recovering'
  | 'released';
const TRANSITIONS: Record<Phase, readonly Phase[]> = {
  idle: ['acquiring', 'recovering', 'released'],
  acquiring: ['acquiring', 'active', 'recovering', 'released'],
  active: ['renewing', 'acquiring', 'recovering', 'released'],
  renewing: ['renewing', 'active', 'acquiring', 'recovering', 'released'],
  recovering: ['acquiring', 'released'],
  released: [],
};

type Entry<C> = {
  issue: CanopyClientLeaseRegistration<C>;
  issuedFor?: string;
  tried?: number;
};
type Mark = { readonly mono: number; readonly wall: number };
type Due = Mark & { readonly step: number };
type Intent<C> = {
  readonly params: AcquireParams;
  bound?: Known<C>;
  superseded?: boolean;
};
type Known<C> = {
  readonly lease: CoreClientLease;
  readonly client: C;
  readonly params: AcquireParams;
  dropped?: Mark;
};

const monotonic = (): number => performance.now();
const mark = (afterMs = 0): Mark => ({
  mono: monotonic() + afterMs,
  wall: Date.now() + afterMs,
});
const ignore = (): void => {};
const terminalError = (
  kind: 'cancelled' | 'deadline_exceeded',
  message: string,
): CanopyClientError =>
  new CanopyClientError({ kind, message, retry: { kind: 'never' } });

const recoveredByOwner = (error: CanopyClientError): boolean => {
  const { code, retry } = error.payload;
  if (retry.kind === 'after_refresh') return false;
  return (
    code === NOT_FOUND || code === INVALID_STATE || code === REVISION_CONFLICT
  );
};

class LeaseOwner<C extends CanopyLeaseClient> implements CanopyClientLease<C> {
  client: C;
  private phase: Phase = 'idle';
  private epoch = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = new AbortController();
  private due: Due | null = null;
  private intent: Intent<C> | null = null;
  private known: Known<C> | null = null;
  private readonly owned = new Map<string, Known<C>>();
  private terminal: { error: CanopyClientError; failed: boolean } | null = null;
  private cleanup: Promise<void> | null = null;
  private replaying: number | null = null;
  private readonly pending = new Set<Promise<unknown>>();
  private unlisten: () => void = ignore;
  private ready: Promise<CoreClientLease> | null = null;
  private settle: {
    resolve: (lease: CoreClientLease) => void;
    reject: (error: CanopyClientError) => void;
  } | null = null;
  private readonly entries = new Map<string, Entry<C>>();

  constructor(private readonly options: CanopyClientLeaseOptions<C>) {
    this.client = options.client;
  }

  get state(): CanopyClientLeaseState {
    const { phase, terminal } = this;
    if (terminal) return terminal.failed ? 'failed' : 'released';
    if (phase === 'renewing') return 'active';
    return phase === 'recovering' ? 'reconnecting' : phase;
  }

  get lease(): CoreClientLease | null {
    const live = this.phase === 'active' || this.phase === 'renewing';
    return live ? (this.known?.lease ?? null) : null;
  }

  acquire(): Promise<CoreClientLease> {
    if (this.terminal) return Promise.reject(this.terminal.error);
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve, reject) => {
      this.settle = { resolve, reject };
    });
    this.ready.catch(ignore);
    this.watch(this.client);
    if (this.client.signal.aborted) this.dropped(this.client);
    else this.fresh(null);
    return this.ready;
  }

  register(key: string, issue: CanopyClientLeaseRegistration<C>): () => void {
    const entry: Entry<C> = { issue };
    this.entries.set(key, entry);
    void this.replay();
    return () => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    };
  }

  notifyEvicted(leaseId: string): void {
    const { intent, known } = this;
    if (intent && !intent.bound && intent.params.previousLeaseId === leaseId)
      intent.superseded = true;
    if (known?.lease.leaseId !== leaseId) return;
    this.owned.delete(leaseId);
    const live = this.lease !== null;
    this.known = null;
    if (live) this.fresh(null);
  }

  checkClock(): void {
    const { due } = this;
    if (this.phase !== 'active' || !due) return;
    if (monotonic() >= due.mono || Date.now() >= due.wall) this.renew(false);
    else this.arm();
  }

  release(reason: CanopyClientLeaseReleaseReason): Promise<void> {
    if (this.cleanup) return this.cleanup;
    const { client } = this;
    const pending = Array.from(this.pending);
    const open = this.intent?.bound ? null : this.intent;
    this.end(terminalError('cancelled', 'The client lease was released.'));
    this.cleanup = client.signal.aborted
      ? Promise.resolve()
      : this.clean(reason, client, pending, open);
    return this.cleanup;
  }

  private async clean(
    reason: CanopyClientLeaseReleaseReason,
    client: C,
    pending: Promise<unknown>[],
    open: Intent<C> | null,
  ): Promise<void> {
    const budget = new AbortController();
    const { signal } = budget;
    const timeout = terminalError('deadline_exceeded', 'Release timed out.');
    const ms = this.options.releaseTimeoutMs ?? DEFAULT_RELEASE_TIMEOUT_MS;
    const deadline = monotonic() + ms;
    const live = (): void => {
      if (monotonic() >= deadline) budget.abort(timeout);
      signal.throwIfAborted();
    };
    const expired = new Promise<void>((resolve) =>
      signal.addEventListener('abort', () => resolve(), { once: true }),
    );
    const timer = setTimeout(() => budget.abort(timeout), ms);
    const report = (error: unknown): void => {
      const failure = toCanopyClientError(signal.aborted ? timeout : error);
      if (failure.payload.code !== NOT_FOUND) this.report(failure);
    };
    try {
      await Promise.race([Promise.allSettled(pending), expired]);
      live();
      if (open && !open.bound) {
        try {
          const lease = await client.instruction(ACQUIRE, open.params, {
            signal,
          });
          open.bound = this.learn(lease, client, open.params);
        } catch (error) {
          live();
          report(error);
        }
      }
      live();
      const connected = new Set(
        Array.from(this.owned.values(), (held) => held.client).filter(
          (connection) => connection === client || !connection.signal.aborted,
        ),
      );
      for (const connection of Array.from(connected)) {
        try {
          live();
          await connection.instruction(RELEASE, { reason }, { signal });
          live();
          for (const [id, held] of Array.from(this.owned))
            if (held.client === connection) this.owned.delete(id);
        } catch (error) {
          live();
          report(error);
        }
      }
      for (const held of Array.from(this.owned.values())) {
        if (client.signal.aborted) break;
        if (!held.client.signal.aborted) continue;
        try {
          live();
          const lease = await client.instruction(ACQUIRE, held.params, {
            signal,
          });
          this.learn(lease, client, held.params);
          live();
          await client.instruction(RELEASE, { reason }, { signal });
          live();
          this.owned.delete(lease.leaseId);
        } catch (error) {
          live();
          report(error);
        }
      }
    } catch (error) {
      report(error);
    } finally {
      clearTimeout(timer);
    }
  }

  private fresh(previousLeaseId: string | null): void {
    if (!this.to('acquiring')) return;
    let presence: CanopyClientLeasePresence;
    try {
      presence = this.presence();
    } catch (error) {
      return this.fail(toCanopyClientError(error));
    }
    const { identity, renewalIntervalMs } = this.options;
    this.intent = {
      params: {
        clientInstanceId: identity.clientInstanceId,
        interfaceKind: identity.interfaceKind,
        label: identity.label,
        ...presence,
        renewalIntervalMs,
        ...(previousLeaseId === null ? {} : { previousLeaseId }),
        _meta: { idempotencyKey: crypto.randomUUID() },
      },
    };
    void this.submit(this.intent);
  }

  private async submit(intent: Intent<C>): Promise<void> {
    const { client, epoch } = this;
    const bind = (lease: CoreClientLease): Known<C> =>
      (intent.bound = this.learn(lease, client, intent.params));
    try {
      await this.deliver({
        replay: 'same_idempotency_key',
        client,
        epoch,
        run: () => this.track(client.instruction(ACQUIRE, intent.params)),
        release: bind,
        accept: (lease) => {
          const held = bind(lease);
          if (intent.superseded) return this.fresh(null);
          this.adopt(held);
          this.settle?.resolve(lease);
        },
      });
    } catch (error) {
      if (epoch !== this.epoch || client.signal.aborted) return;
      return this.fail(toCanopyClientError(error));
    }
  }

  private renew(conflictRetried: boolean): void {
    const { known, client } = this;
    if (!known || !this.to('renewing')) return;
    let args: RenewParams;
    try {
      args = { expectedRevision: known.lease.revision, ...this.presence() };
    } catch (error) {
      return this.fail(toCanopyClientError(error));
    }
    const { epoch } = this;
    const learn = (lease: CoreClientLease): Known<C> =>
      this.learn(lease, client, known.params);
    void this.deliver({
      replay: 'same_request',
      client,
      epoch,
      run: () => this.track(client.instruction(RENEW, args)),
      release: learn,
      accept: (lease) => this.adopt(learn(lease)),
      isFinal: recoveredByOwner,
    }).catch((error: unknown) => {
      if (epoch !== this.epoch || client.signal.aborted) return;
      this.renewFailed(toCanopyClientError(error), conflictRetried);
    });
  }

  private renewFailed(
    failure: CanopyClientError,
    conflictRetried: boolean,
  ): void {
    const { code } = failure.payload;
    if (recoveredByOwner(failure)) {
      if (code === NOT_FOUND || code === INVALID_STATE) {
        if (this.known) this.owned.delete(this.known.lease.leaseId);
        this.known = null;
        return this.fresh(null);
      }
      return conflictRetried ? this.fresh(null) : this.renew(true);
    }
    this.fail(failure);
  }

  private learn(
    lease: CoreClientLease,
    client: C,
    params: AcquireParams,
  ): Known<C> {
    const previous = this.owned.get(lease.leaseId);
    if (previous && client.signal.aborted && !previous.client.signal.aborted)
      return previous;
    const held: Known<C> = { lease, client, params };
    this.owned.set(lease.leaseId, held);
    return held;
  }

  private adopt(held: Known<C>): void {
    const acquired = this.phase === 'acquiring';
    if (!this.to('active')) return;
    this.known = held;
    const { lease } = held;
    const { renewAfterMs } = lease;
    const { mono, wall } = mark(renewAfterMs);
    const expires = Date.parse(lease.expiresAt);
    const byExpiry = expires > wall - renewAfterMs ? expires : wall;
    const step = Math.ceil(renewAfterMs / 4);
    this.due = { mono, wall: Math.min(wall, byExpiry), step };
    this.arm();
    void this.replay();
    if (acquired) this.activated();
  }

  private activated(): void {
    try {
      this.options.onActive?.();
    } catch {}
  }

  private arm(): void {
    clearTimeout(this.timer);
    const { due } = this;
    if (!due) return;
    const delay = Math.min(
      due.mono - monotonic(),
      due.wall - Date.now(),
      due.step,
      MAX_TIMER_MS,
    );
    this.timer = setTimeout(() => this.checkClock(), Math.max(0, delay));
  }

  private watch(client: C): void {
    this.unlisten();
    const onAbort = (): void => this.dropped(client);
    const offEvicted = client.onLeaseEvicted?.(({ leaseId }) => {
      if (client === this.client) this.notifyEvicted(leaseId);
    });
    client.signal.addEventListener('abort', onAbort, { once: true });
    this.unlisten = (): void => {
      client.signal.removeEventListener('abort', onAbort);
      offEvicted?.();
    };
  }

  private dropped(client: C): void {
    if (client !== this.client || !this.to('recovering')) return;
    const { known } = this;
    if (known?.client === client) known.dropped ??= mark();
    void this.reconnect(this.epoch);
  }

  private async reconnect(epoch: number): Promise<void> {
    const close = (client: C): void => void client.close().catch(ignore);
    try {
      await this.deliver({
        replay: 'same_request',
        client: this.client,
        epoch,
        run: async (attempt) => {
          const attached = await this.options.attach(attempt);
          if (!attached.signal.aborted) return attached;
          close(attached);
          throw new CanopyClientError({
            kind: 'unavailable',
            message: 'The replacement connection closed before use.',
            retry: { kind: 'same_request' },
          });
        },
        release: close,
        accept: (client) => {
          this.client = client;
          this.watch(client);
          this.resume();
          if (client.signal.aborted) this.dropped(client);
        },
      });
    } catch (error) {
      if (epoch !== this.epoch) return;
      return this.fail(toCanopyClientError(error));
    }
  }

  private resume(): void {
    const { intent, known } = this;
    if (intent && !intent.bound) {
      if (this.to('acquiring')) void this.submit(intent);
      return;
    }
    const dropped = known?.dropped;
    const elapsed = dropped
      ? Math.max(monotonic() - dropped.mono, Date.now() - dropped.wall)
      : Infinity;
    const grace = this.options.reconnectGraceMs ?? DEFAULT_RECONNECT_GRACE_MS;
    this.fresh(known && elapsed <= grace ? known.lease.leaseId : null);
  }

  private async replay(): Promise<void> {
    const { epoch } = this;
    if (this.replaying === epoch) return;
    this.replaying = epoch;
    try {
      while (epoch === this.epoch) {
        const { lease, client } = this;
        if (!lease) return;
        const entry = Array.from(this.entries.values()).find(
          (candidate) =>
            candidate.issuedFor !== lease.leaseId && candidate.tried !== epoch,
        );
        if (!entry) return;
        entry.tried = epoch;
        try {
          await entry.issue(lease, client);
          if (epoch === this.epoch) entry.issuedFor = lease.leaseId;
        } catch (error) {
          this.report(toCanopyClientError(error));
        }
      }
    } finally {
      if (this.replaying === epoch) this.replaying = null;
    }
  }

  private deliver<T>(call: {
    replay: CanopyReplayDirective;
    client: C;
    epoch: number;
    run: (attempt: CanopyDeliveryAttempt) => Promise<T>;
    release: (value: T) => void;
    accept: (value: T) => void;
    isFinal?: (error: CanopyClientError) => boolean;
  }): Promise<T> {
    const { client, epoch, run, ...options } = call;
    const reconnecting = this.phase === 'recovering';
    return deliverCanopy(run, {
      ...options,
      signal: this.stopped.signal,
      timeoutMs: this.options.deliveryTimeoutMs,
      current: () =>
        epoch === this.epoch && (reconnecting || !client.signal.aborted),
      onRetry: (error) => this.report(error),
    });
  }

  private to(next: Phase): boolean {
    if (!TRANSITIONS[this.phase].includes(next)) return false;
    clearTimeout(this.timer);
    if (next !== 'active' && next !== 'renewing') {
      this.epoch += 1;
      this.stopped.abort();
      this.stopped = new AbortController();
      this.due = null;
    }
    this.phase = next;
    return true;
  }

  private fail(error: CanopyClientError): void {
    this.end(error, true);
    this.report(error);
  }

  private end(error: CanopyClientError, failed = false): void {
    if (this.terminal || !this.to('released')) return;
    this.terminal = { error, failed };
    this.unlisten();
    this.unlisten = ignore;
    this.settle?.reject(error);
  }

  private track<T>(request: Promise<T>): Promise<T> {
    this.pending.add(request);
    const clear = (): void => void this.pending.delete(request);
    request.then(clear, clear);
    return request;
  }

  private presence(): CanopyClientLeasePresence {
    const { interactive, foreground } = this.options.presence();
    return { interactive, foreground };
  }

  private report(error: CanopyClientError): void {
    try {
      this.options.onError?.(error);
    } catch {}
  }
}

export function createCanopyClientLease<C extends CanopyLeaseClient>(
  options: CanopyClientLeaseOptions<C>,
): CanopyClientLease<C> {
  return new LeaseOwner(options);
}
