import { AsyncLocalStorage } from 'node:async_hooks';

export class LocalFenceHolder {
  active = true;
  private readonly cleanups: Array<() => void> = [];

  onRelease(cleanup: () => void): boolean {
    if (!this.active) return false;
    this.cleanups.push(cleanup);
    return true;
  }

  release(): void {
    this.active = false;
    while (this.cleanups.length > 0) {
      const cleanup = this.cleanups.pop();
      try {
        cleanup?.();
      } catch {}
    }
  }
}

const UNSCOPED_HOLDER = new LocalFenceHolder();
const holderContext = new AsyncLocalStorage<LocalFenceHolder>();

export async function runAsLocalFenceHolder<T>(
  operation: () => Promise<T>,
): Promise<T> {
  if (holderContext.getStore()?.active) return operation();
  const holder = new LocalFenceHolder();
  try {
    return await holderContext.run(holder, operation);
  } finally {
    holder.release();
  }
}

export function runInLocalFenceHolder<T>(
  holder: LocalFenceHolder,
  operation: () => Promise<T>,
): Promise<T> {
  return holderContext.run(holder, operation);
}

export function deferUntilLocalFenceHolderEnds(cleanup: () => void): boolean {
  const holder = holderContext.getStore();
  if (!holder || !holder.active) return false;
  return holder.onRelease(cleanup);
}

export function currentLocalFenceHolder(): LocalFenceHolder {
  return holderContext.getStore() ?? UNSCOPED_HOLDER;
}
