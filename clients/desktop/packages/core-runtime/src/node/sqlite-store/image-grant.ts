import { SqliteStoreError } from './errors';

/**
 * The image grant: ONE grant owner for the whole process, not per host or
 * per worker. A worker asks for the grant for the call it serves; the owner
 * grants one image at a time, in FIFO order. A granted slot stays held
 * through a timeout or shutdown of that call, until the worker confirms the
 * release or its exit is observed.
 */
interface ImageGrantWaiter {
  readonly worker: object;
  readonly id: number;
  readonly grant: () => void;
  readonly live: () => boolean;
}

export type ImageGrantErrorObserver = (
  worker: object,
  id: number,
  error: unknown,
) => void;

export class ImageGrantOwner {
  private holder: { readonly worker: object; readonly id: number } | undefined;
  private readonly waiters: ImageGrantWaiter[] = [];
  private readonly retiredWorkers = new WeakSet<object>();
  private readonly retiredCalls = new WeakMap<object, Set<number>>();
  private onGrantError: ImageGrantErrorObserver | undefined;

  public constructor(onGrantError?: ImageGrantErrorObserver) {
    this.onGrantError = onGrantError;
  }

  /**
   * Registers or clears the supervisor observer notified when a grant callback
   * throws.
   */
  public setGrantErrorObserver(
    observer: ImageGrantErrorObserver | undefined,
  ): void {
    this.onGrantError = observer;
  }

  /**
   * Queues the request; the first in line is granted when the slot is free.
   * Requests for an already-retired worker, retired `(worker, id)` call, or
   * duplicate active/queued `(worker, id)` pair are dropped immediately before
   * enqueueing.
   */
  public request(
    worker: object,
    id: number,
    grant: () => void,
    live: () => boolean = (): boolean => true,
  ): void {
    if (
      this.retiredWorkers.has(worker) ||
      this.retiredCalls.get(worker)?.has(id) === true ||
      (this.holder?.worker === worker && this.holder.id === id) ||
      this.waiters.some(
        (waiter) => waiter.worker === worker && waiter.id === id,
      )
    ) {
      return;
    }
    this.waiters.push({ worker, id, grant, live });
    this.next();
  }

  /** The holder's confirmed release. Any other release frees nothing. */
  public release(worker: object, id: number): void {
    if (this.holder?.worker !== worker || this.holder.id !== id) return;
    this.holder = undefined;
    this.next();
  }

  /**
   * A retired worker (its call failed or timed out): its requests that are
   * not granted yet are dropped and future requests from it are ignored so the
   * slot is never handed to it. A slot it already holds stays until its release
   * or its exit.
   */
  public retire(worker: object): void {
    this.retiredWorkers.add(worker);
    this.retiredCalls.delete(worker);
    for (let index = this.waiters.length - 1; index >= 0; index -= 1) {
      if (this.waiters[index]?.worker === worker) {
        this.waiters.splice(index, 1);
      }
    }
  }

  /**
   * A call retired while its worker lives on: its requests that are not
   * granted yet are dropped and any delayed request for the same `(worker, id)`
   * is ignored. A slot it holds stays until its release or its worker's exit.
   */
  public retireCall(worker: object, id: number): void {
    if (!this.retiredWorkers.has(worker)) {
      let calls = this.retiredCalls.get(worker);
      if (calls === undefined) {
        calls = new Set<number>();
        this.retiredCalls.set(worker, calls);
      }
      calls.add(id);
    }
    for (let index = this.waiters.length - 1; index >= 0; index -= 1) {
      const waiter = this.waiters[index];
      if (waiter?.worker === worker && waiter.id === id) {
        this.waiters.splice(index, 1);
      }
    }
  }

  /** A worker's exit: its waiters are dropped and its grant is released. */
  public workerExited(worker: object): void {
    this.retire(worker);
    if (this.holder?.worker !== worker) return;
    this.holder = undefined;
    this.next();
  }

  /**
   * Grant callbacks should not throw; a throw is treated as an unknown
   * delivery. Keep the holder reserved and notify the error observer without
   * promoting the next waiter until confirmed release or worker exit.
   */
  private next(): void {
    while (this.holder === undefined) {
      const first = this.waiters.shift();
      if (first === undefined) return;
      try {
        if (!first.live()) continue;
        this.holder = { worker: first.worker, id: first.id };
        first.grant();
      } catch (error) {
        try {
          this.onGrantError?.(first.worker, first.id, error);
        } catch {
          // Never allow an error observer to break grant dispatch.
        }
      }
    }
  }
}

/** The process's one image grant owner. */
export const imageGrants = new ImageGrantOwner();

/** Refuses the copy route when no image grant is supplied (fail closed). */
export function refuseImageGrant(): Promise<() => void> {
  return Promise.reject(
    new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
      step: 'copy_route_refused',
    }),
  );
}

/**
 * Grant adapter for a nested step whose caller already holds the single
 * process image grant (avoids self-deadlock while letting the caller release).
 */
export function heldImageGrant(): Promise<() => void> {
  return Promise.resolve((): void => undefined);
}

/**
 * Runs `work` while holding the process's image grant and confirms release
 * when `work` settles on every path.
 */
export async function withImageGrant<T>(
  take: () => Promise<() => void>,
  work: () => Promise<T>,
): Promise<T> {
  const release = await take();
  try {
    return await work();
  } finally {
    release();
  }
}
