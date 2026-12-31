import { AsyncLocalStorage } from 'node:async_hooks';
import { logMainProcessWarn } from './main-process-logging';

export const BROWSER_RETIREMENT_DEADLINE_MS = 5_000;

export class BrowserRetirementTimeoutError extends Error {
  readonly code = 'timeout';

  constructor() {
    super('Browser profile metadata did not respond in time.');
    this.name = 'BrowserRetirementTimeoutError';
  }
}

interface BrowserRetirementDeadlineScope {
  abandoned: Promise<unknown> | null;
}

const deadlineScope = new AsyncLocalStorage<BrowserRetirementDeadlineScope>();

function lateFailureCode(error: unknown): string {
  return error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : 'other';
}

export function runWithBrowserRetirementDeadlineScope<T>(
  operation: () => Promise<T>,
): Promise<T> {
  return deadlineScope.run({ abandoned: null }, operation);
}

export function hasBrowserRetirementDeadlineExpired(): boolean {
  return Boolean(deadlineScope.getStore()?.abandoned);
}

export async function withBrowserRetirementDeadline<T>(
  call: () => Promise<T>,
  settleLate?: (value: T) => Promise<void>,
): Promise<T> {
  const scope = deadlineScope.getStore();
  if (scope?.abandoned) throw new BrowserRetirementTimeoutError();
  const expired = new BrowserRetirementTimeoutError();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = call();
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(expired);
        }, BROWSER_RETIREMENT_DEADLINE_MS);
      }),
    ]);
  } catch (error) {
    if (error === expired) {
      if (scope) {
        scope.abandoned = pending;
        const answered = (): void => {
          if (scope.abandoned === pending) scope.abandoned = null;
        };
        void pending.then(answered, answered);
      }
      void pending
        .then((value) => settleLate?.(value))
        .catch((lateError: unknown) => {
          logMainProcessWarn(
            'Browser profile retirement failed after its deadline',
            {
              operation: 'browser_retirement_deadline',
              code: lateFailureCode(lateError),
            },
          );
        });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
