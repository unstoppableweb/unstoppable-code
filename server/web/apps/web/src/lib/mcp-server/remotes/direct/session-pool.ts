import 'server-only';
import type {
  HostedFirstPartyClient,
  RemoteIpcTransport,
} from '@canopy/protocol/remote-control';
import {
  checkHostedRemoteControlAdmission,
  type HostedAdmissionFailureCode,
  type HostedAdmissionUser,
} from '@/lib/device-relay/hosted-token';
import {
  acquireHostedSessionLease,
  HOSTED_SESSION_RENEW_MS,
  releaseHostedSessionLease,
  renewHostedSessionLease,
  type HostedLeaseAdmission,
  type HostedSessionLease,
} from './session-leases';

/** A pooled session idles at most this long before it closes. */
export const HOSTED_POOL_IDLE_MS = 60_000;
/** Calls waiting in this pod for a slot, per account. */
export const HOSTED_POOL_QUEUE_LIMIT = 8;
export const HOSTED_POOL_QUEUE_WAIT_MS = 15_000;
/** No new call starts on a session this close to its delegation expiry. */
export const HOSTED_POOL_EXPIRY_MARGIN_MS = 15_000;

/** One open delegated session to a paired computer. */
export interface HostedDirectSession {
  transport: RemoteIpcTransport;
  /** Delegation expiry, epoch milliseconds. The host closes the session then. */
  expiresAt: number;
  close(): void;
  onClosed(listener: () => void): () => void;
}

/**
 * Opens sessions. The ephemeral identity is created first so its relay device
 * ID can hold an account slot before anything connects.
 */
export interface HostedSessionOpener {
  createIdentity(
    user: HostedAdmissionUser,
    targetDeviceId: string,
    /** Names the first-party caller in a signed v2 delegation (CAN-7604). */
    firstPartyClient?: HostedFirstPartyClient,
  ): Promise<{
    relayDeviceId: string;
    connect(): Promise<HostedDirectSession>;
  }>;
}

export type HostedPoolRefusalCode =
  | HostedAdmissionFailureCode
  | 'hosted_capacity'
  | 'remote_not_paired';

export type HostedSessionCheckout =
  | {
      ok: true;
      transport: RemoteIpcTransport;
      release(): void;
      /**
       * Called once when the pooled session closes (disconnect, expiry,
       * revocation); at once if it already has. Returns an unsubscribe.
       */
      onClosed(listener: () => void): () => void;
    }
  | { ok: false; code: HostedPoolRefusalCode };

export interface HostedLeaseStore {
  acquire(
    userId: number,
    relayDeviceId: string,
    purpose: 'pair' | 'control',
  ): Promise<HostedLeaseAdmission>;
  renew(lease: HostedSessionLease): Promise<boolean>;
  release(lease: HostedSessionLease): Promise<void>;
}

export interface HostedSessionPoolDeps {
  opener: HostedSessionOpener;
  /** Rechecked on every checkout: persisted linkage, reconciled with revocation. */
  isPaired(userId: number, targetDeviceId: string): Promise<boolean>;
  admission?: (
    user: HostedAdmissionUser,
  ) => Promise<HostedAdmissionFailureCode | null>;
  leases?: HostedLeaseStore;
  now?: () => number;
  /**
   * How long a session with no holders stays open, at most; defaults to
   * {@link HOSTED_POOL_IDLE_MS}. `0` closes it as the last holder releases
   * it, so the account's slot frees at once (the Slack worker, CAN-7607).
   */
  idleMs?: number;
}

interface PoolEntry {
  key: string;
  userId: number;
  targetDeviceId: string;
  session: HostedDirectSession;
  lease: HostedSessionLease;
  refs: number;
  draining: boolean;
  closed: boolean;
  timers: Set<ReturnType<typeof setTimeout>>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  renewTimer: ReturnType<typeof setInterval>;
  stopClosedListener: () => void;
}

const DEFAULT_LEASES: HostedLeaseStore = {
  acquire: acquireHostedSessionLease,
  renew: renewHostedSessionLease,
  release: releaseHostedSessionLease,
};

/**
 * A first-party caller's sessions (CAN-7604) are pooled apart from the agents
 * sessions the hosted MCP tools use, so neither ever acts as the other.
 */
function poolKey(
  userId: number,
  targetDeviceId: string,
  firstPartyClient: HostedFirstPartyClient | undefined,
): string {
  return `${userId}\u0000${targetDeviceId}\u0000${firstPartyClient ?? 'agents'}`;
}

/**
 * Pools delegated sessions by account and computer. Each checkout rechecks
 * admission and pairing. Slots are account-wide leases shared by every pod, so
 * idle sessions here count against the same four slots as live ones; a lease
 * that cannot be renewed closes its session.
 */
export function createHostedSessionPool(deps: HostedSessionPoolDeps) {
  const admission = deps.admission ?? checkHostedRemoteControlAdmission;
  const leases = deps.leases ?? DEFAULT_LEASES;
  const now = deps.now ?? Date.now;
  const idleMs = deps.idleMs ?? HOSTED_POOL_IDLE_MS;
  const entries = new Map<string, PoolEntry>();
  const opening = new Map<string, Promise<PoolEntry | HostedPoolRefusalCode>>();
  const waiters = new Map<number, Array<() => void>>();
  /** Lease releases still in flight, for {@link drain}. */
  const releasing = new Set<Promise<void>>();

  function trackRelease(
    lease: HostedSessionLease,
    userId: number,
  ): Promise<void> {
    const settled: Promise<void> = leases
      .release(lease)
      .catch(() => undefined)
      .finally(() => {
        releasing.delete(settled);
        wakeWaiters(userId);
      });
    releasing.add(settled);
    return settled;
  }

  function wakeWaiters(userId: number): void {
    const queue = waiters.get(userId);
    if (!queue) return;
    waiters.delete(userId);
    for (const wake of queue) wake();
  }

  function teardown(entry: PoolEntry): void {
    if (entry.closed) return;
    entry.closed = true;
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
    clearInterval(entry.renewTimer);
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    for (const timer of entry.timers) clearTimeout(timer);
    entry.stopClosedListener();
    entry.session.close();
    void trackRelease(entry.lease, entry.userId);
  }

  function usable(entry: PoolEntry): boolean {
    return (
      !entry.closed &&
      !entry.draining &&
      entry.session.expiresAt - HOSTED_POOL_EXPIRY_MARGIN_MS > now()
    );
  }

  function scheduleIdle(entry: PoolEntry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    const untilExpiry =
      entry.session.expiresAt - HOSTED_POOL_EXPIRY_MARGIN_MS - now();
    entry.idleTimer = setTimeout(
      () => teardown(entry),
      Math.max(0, Math.min(idleMs, untilExpiry)),
    );
  }

  function checkoutEntry(entry: PoolEntry): HostedSessionCheckout {
    entry.refs += 1;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    let released = false;
    return {
      ok: true,
      transport: entry.session.transport,
      onClosed: (listener) => {
        if (entry.closed) {
          listener();
          return () => undefined;
        }
        return entry.session.onClosed(listener);
      },
      release: () => {
        if (released) return;
        released = true;
        entry.refs -= 1;
        if (entry.refs > 0 || entry.closed) return;
        if (entry.draining || idleMs <= 0) teardown(entry);
        else scheduleIdle(entry);
      },
    };
  }

  /** Frees one idle session this pod holds for the account, if any. */
  function evictIdle(userId: number): boolean {
    for (const entry of entries.values()) {
      if (entry.userId === userId && entry.refs === 0) {
        teardown(entry);
        return true;
      }
    }
    return false;
  }

  /**
   * Waits for a local release, or `ms`, whichever is first. False when the
   * account's queue is already full.
   */
  function waitForRelease(userId: number, ms: number): Promise<boolean> {
    const queue = waiters.get(userId) ?? [];
    if (queue.length >= HOSTED_POOL_QUEUE_LIMIT) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const current = waiters.get(userId);
        const index = current?.indexOf(wake) ?? -1;
        if (current && index >= 0) current.splice(index, 1);
        resolve(true);
      }, ms);
      function wake(): void {
        clearTimeout(timer);
        resolve(true);
      }
      queue.push(wake);
      waiters.set(userId, queue);
    });
  }

  async function acquireLease(
    userId: number,
    relayDeviceId: string,
  ): Promise<HostedSessionLease | 'hosted_capacity'> {
    const deadline = now() + HOSTED_POOL_QUEUE_WAIT_MS;
    for (;;) {
      const admitted = await leases.acquire(userId, relayDeviceId, 'control');
      if (admitted.ok) return admitted.lease;
      if (evictIdle(userId)) continue;
      const remaining = deadline - now();
      if (remaining <= 0) return 'hosted_capacity';
      // Slots held by another pod free up without a local wake, and a crashed
      // pod's lease expires on its own, so retry at least every renew period.
      const queued = await waitForRelease(
        userId,
        Math.min(remaining, HOSTED_SESSION_RENEW_MS),
      );
      if (!queued) return 'hosted_capacity';
    }
  }

  async function open(
    user: HostedAdmissionUser,
    targetDeviceId: string,
    key: string,
    firstPartyClient: HostedFirstPartyClient | undefined,
  ): Promise<PoolEntry | HostedPoolRefusalCode> {
    const identity = await deps.opener.createIdentity(
      user,
      targetDeviceId,
      firstPartyClient,
    );
    const lease = await acquireLease(user.id, identity.relayDeviceId);
    if (lease === 'hosted_capacity') return lease;
    let session: HostedDirectSession;
    try {
      session = await identity.connect();
    } catch (error) {
      // Free the slot before the caller sees the error, so a retry fits.
      await trackRelease(lease, user.id);
      throw error;
    }
    const entry: PoolEntry = {
      key,
      userId: user.id,
      targetDeviceId,
      session,
      lease,
      refs: 0,
      draining: false,
      closed: false,
      timers: new Set(),
      idleTimer: null,
      renewTimer: setInterval(() => {
        void leases.renew(lease).then(
          (renewed) => {
            if (!renewed) teardown(entry);
          },
          () => teardown(entry),
        );
      }, HOSTED_SESSION_RENEW_MS),
      stopClosedListener: () => undefined,
    };
    entry.stopClosedListener = session.onClosed(() => teardown(entry));
    // Stop admitting calls near expiry; the host ends the session at expiry.
    const drainTimer = setTimeout(
      () => {
        entry.draining = true;
        if (entry.refs === 0) teardown(entry);
      },
      Math.max(0, session.expiresAt - HOSTED_POOL_EXPIRY_MARGIN_MS - now()),
    );
    const expiryTimer = setTimeout(
      () => teardown(entry),
      Math.max(0, session.expiresAt - now()),
    );
    entry.timers.add(drainTimer);
    entry.timers.add(expiryTimer);
    entries.set(key, entry);
    return entry;
  }

  async function checkout(
    user: HostedAdmissionUser,
    targetDeviceId: string,
    firstPartyClient?: HostedFirstPartyClient,
  ): Promise<HostedSessionCheckout> {
    const refusal = await admission(user);
    if (refusal) return { ok: false, code: refusal };
    if (!(await deps.isPaired(user.id, targetDeviceId))) {
      closeTarget(user.id, targetDeviceId);
      return { ok: false, code: 'remote_not_paired' };
    }
    const key = poolKey(user.id, targetDeviceId, firstPartyClient);
    for (;;) {
      const existing = entries.get(key);
      if (existing && usable(existing)) return checkoutEntry(existing);
      const pending = opening.get(key);
      if (pending) {
        const result = await pending;
        if (typeof result === 'string') return { ok: false, code: result };
        if (usable(result)) return checkoutEntry(result);
        continue;
      }
      const started = open(user, targetDeviceId, key, firstPartyClient).finally(
        () => {
          if (opening.get(key) === started) opening.delete(key);
        },
      );
      opening.set(key, started);
      const result = await started;
      if (typeof result === 'string') return { ok: false, code: result };
      return checkoutEntry(result);
    }
  }

  /** Closes pooled sessions for a removed or revoked computer immediately. */
  function closeTarget(userId: number, targetDeviceId?: string): void {
    for (const entry of [...entries.values()]) {
      if (
        entry.userId === userId &&
        (targetDeviceId === undefined ||
          entry.targetDeviceId === targetDeviceId)
      )
        teardown(entry);
    }
  }

  function closeAll(): void {
    for (const entry of [...entries.values()]) teardown(entry);
  }

  /**
   * Resolves once every lease release started so far has settled, rejected
   * ones included. Shutdown awaits it before closing the database.
   */
  async function drain(): Promise<void> {
    while (releasing.size > 0) await Promise.all([...releasing]);
  }

  return { checkout, closeTarget, closeAll, drain };
}

export type HostedSessionPool = ReturnType<typeof createHostedSessionPool>;
