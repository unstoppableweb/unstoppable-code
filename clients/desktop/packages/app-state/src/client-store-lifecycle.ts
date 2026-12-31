import type { StoreApi, UseBoundStore } from 'zustand';

export const CLIENT_STORE_ACTIVATE = Symbol('client-store-activate');
export const CLIENT_STORE_DISPOSE = Symbol('client-store-dispose');

export type ClientStore<TState> = UseBoundStore<StoreApi<TState>> & {
  [CLIENT_STORE_ACTIVATE]?: () => void;
  [CLIENT_STORE_DISPOSE]?: () => void;
};

export type StorePersistenceErrorIdentifier =
  | 'chat-settings-persist'
  | 'terminal-save';

export type StorePersistenceErrorReporter = (
  identifier: StorePersistenceErrorIdentifier,
  error: unknown,
) => void;

const persistenceReporters: Array<{
  readonly report: StorePersistenceErrorReporter;
}> = [];

export function setStorePersistenceErrorReporter(
  report: StorePersistenceErrorReporter,
): () => void {
  const own = { report };
  persistenceReporters.push(own);
  return (): void => {
    const index = persistenceReporters.indexOf(own);
    if (index >= 0) persistenceReporters.splice(index, 1);
  };
}

export function isPersistenceCancellation(error: unknown): boolean {
  if (error instanceof Error) {
    return error.name === 'AbortError' || error.name === 'AppCancellation';
  }
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'type') === 'app_cancellation'
  );
}

export function reportStorePersistenceError(
  identifier: StorePersistenceErrorIdentifier,
  error: unknown,
): void {
  try {
    persistenceReporters[persistenceReporters.length - 1]?.report(
      identifier,
      error,
    );
  } catch {}
}
