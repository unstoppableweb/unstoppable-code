import { SqliteStoreError } from './errors';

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

  public setGrantErrorObserver(
    observer: ImageGrantErrorObserver | undefined,
  ): void {
    this.onGrantError = observer;
  }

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

  public release(worker: object, id: number): void {
    if (this.holder?.worker !== worker || this.holder.id !== id) return;
    this.holder = undefined;
    this.next();
  }

  public retire(worker: object): void {
    this.retiredWorkers.add(worker);
    this.retiredCalls.delete(worker);
    for (let index = this.waiters.length - 1; index >= 0; index -= 1) {
      if (this.waiters[index]?.worker === worker) {
        this.waiters.splice(index, 1);
      }
    }
  }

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

  public workerExited(worker: object): void {
    this.retire(worker);
    if (this.holder?.worker !== worker) return;
    this.holder = undefined;
    this.next();
  }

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
        } catch {}
      }
    }
  }
}

export const imageGrants = new ImageGrantOwner();

export function refuseImageGrant(): Promise<() => void> {
  return Promise.reject(
    new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
      step: 'copy_route_refused',
    }),
  );
}

export function heldImageGrant(): Promise<() => void> {
  return Promise.resolve((): void => undefined);
}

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
