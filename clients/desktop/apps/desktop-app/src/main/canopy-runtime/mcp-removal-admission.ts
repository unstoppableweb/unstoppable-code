import { AsyncLocalStorage } from 'node:async_hooks';

const removalAdmission = new AsyncLocalStorage<() => Promise<void>>();

export function withMcpRemovalAdmission<T>(
  validateCurrent: () => Promise<void>,
  operation: () => Promise<T>,
): Promise<T> {
  return removalAdmission.run(validateCurrent, operation);
}

export function currentMcpRemovalAdmission():
  | (() => Promise<void>)
  | undefined {
  return removalAdmission.getStore();
}
