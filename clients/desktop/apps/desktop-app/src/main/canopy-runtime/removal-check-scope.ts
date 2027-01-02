import { AsyncLocalStorage } from 'node:async_hooks';

export type RemovalCheck = () => void;

const scope = new AsyncLocalStorage<RemovalCheck | undefined>();

export function runWithRemovalCheck<T>(
  assertCanRemove: RemovalCheck | undefined,
  run: () => Promise<T>,
): Promise<T> {
  return assertCanRemove ? scope.run(assertCanRemove, run) : run();
}

export function scopedRemovalCheck(): RemovalCheck | undefined {
  return scope.getStore();
}
