import { StoreReadRunner } from './store-read-runner';

export async function withStoreRunner<T>(
  injected: StoreReadRunner | undefined,
  fn: (runner: StoreReadRunner) => Promise<T>,
): Promise<T> {
  const runner = injected ?? new StoreReadRunner();
  try {
    return await fn(runner);
  } finally {
    if (!injected) await runner.close();
  }
}
