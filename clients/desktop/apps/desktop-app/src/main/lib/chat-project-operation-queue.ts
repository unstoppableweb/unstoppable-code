import { classifyError } from '@canopy/protocol/app-errors/classification';
import { ownsW5RepositoryLock } from './w5-repository-locks';
import { AsyncLocalStorage } from 'node:async_hooks';

export const DEFAULT_WORKSPACE_MUTATION_QUEUE_DEADLINE_MS = 15_000;
export const WORKSPACE_MUTATION_BUSY_ERROR_CODE = 'busy' as const;
const MAX_QUEUE_DEADLINE_MS = 2_147_483_647;

export class WorkspaceMutationBusyError extends Error {
  readonly code = WORKSPACE_MUTATION_BUSY_ERROR_CODE;
  readonly retryable = true;

  constructor(
    readonly deadlineMs: number,
    message = 'Another workspace operation is still in progress. Try again in a moment.',
  ) {
    super(message);
    this.name = 'WorkspaceMutationBusyError';
    classifyError(this, 'external.service_unavailable');
  }
}

export function isWorkspaceMutationBusyError(
  error: unknown,
): error is WorkspaceMutationBusyError {
  return error instanceof WorkspaceMutationBusyError;
}

export interface WorkspaceMutationCancellation {
  signal: AbortSignal;
  error: () => Error;
}

export interface WorkspaceMutationQueueOptions {
  /** Cancellation signal for callers waiting in the queue. */
  cancellation?: WorkspaceMutationCancellation;
  /**
   * Maximum time in milliseconds a queued mutation waits for its turn before
   * rejecting with {@link WorkspaceMutationBusyError}. Defaults to `Infinity`
   * in {@link serializeWorkspaceMutation} (so post-effect and background steps
   * never abort mid-workflow) and
   * {@link DEFAULT_WORKSPACE_MUTATION_QUEUE_DEADLINE_MS} in
   * {@link serializeChatProjectOperation}. Pass `Infinity` to wait without a
   * deadline.
   */
  deadlineMs?: number;
}

type QueueOutcome<T> = { status: 'ran'; value: T } | { status: 'abandoned' };

const workspaceMutationTails = new Map<string, Promise<void>>();
// Shared services can be called from an already serialized IPC operation.
// Preserve that operation's queue ownership so nested service boundaries do
// not enqueue behind themselves and deadlock.
const activeWorkspaceMutation = new AsyncLocalStorage<boolean>();

function resolveQueueOptions(
  optionsOrCancellation?:
    | WorkspaceMutationCancellation
    | WorkspaceMutationQueueOptions,
): {
  cancellation?: WorkspaceMutationCancellation;
  deadlineMs: number;
} {
  const isCancellation =
    optionsOrCancellation !== undefined && 'signal' in optionsOrCancellation;
  const cancellation = isCancellation
    ? optionsOrCancellation
    : optionsOrCancellation?.cancellation;
  const deadlineMs = isCancellation
    ? Number.POSITIVE_INFINITY
    : (optionsOrCancellation?.deadlineMs ?? Number.POSITIVE_INFINITY);
  if (
    Number.isNaN(deadlineMs) ||
    deadlineMs < 0 ||
    (Number.isFinite(deadlineMs) && deadlineMs > MAX_QUEUE_DEADLINE_MS)
  ) {
    throw new RangeError(
      `deadlineMs must be Infinity or a number between 0 and ${MAX_QUEUE_DEADLINE_MS}`,
    );
  }
  return { cancellation, deadlineMs };
}

/** Whether the caller runs inside `serializeWorkspaceMutation`. */
export function ownsWorkspaceMutation(): boolean {
  return activeWorkspaceMutation.getStore() === true;
}

export async function serializeWorkspaceMutation<T>(
  operation: () => Promise<T>,
  optionsOrCancellation?:
    | WorkspaceMutationCancellation
    | WorkspaceMutationQueueOptions,
): Promise<T> {
  const { cancellation, deadlineMs } = resolveQueueOptions(
    optionsOrCancellation,
  );
  const checkCancelled = (): void => {
    if (cancellation?.signal.aborted) throw cancellation.error();
  };
  checkCancelled();
  if (activeWorkspaceMutation.getStore() === true) {
    return operation();
  }
  if (ownsW5RepositoryLock()) {
    throw new Error('Workspace serialization must precede W5 repository locks');
  }
  const key = 'all-workspace-mutations';
  const previous = workspaceMutationTails.get(key);
  if (previous !== undefined && deadlineMs === 0) {
    throw new WorkspaceMutationBusyError(deadlineMs);
  }

  let abandoned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const cleanup = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (cancellation && onAbort) {
      cancellation.signal.removeEventListener('abort', onAbort);
    }
  };

  const outcome: Promise<QueueOutcome<T>> = (previous ?? Promise.resolve())
    .catch(() => undefined)
    .then(async (): Promise<QueueOutcome<T>> => {
      cleanup();
      if (abandoned) {
        return { status: 'abandoned' };
      }
      checkCancelled();
      const value = await activeWorkspaceMutation.run(true, operation);
      return { status: 'ran', value };
    });
  const removeTail = (): void => {
    if (workspaceMutationTails.get(key) === tail)
      workspaceMutationTails.delete(key);
  };
  // Cancellation and deadline expiry release only the waiting caller. Keep its
  // queue position until the predecessor settles and the abandoned callback is
  // skipped so write ordering and recovery stay intact.
  const tail = outcome.then(removeTail, removeTail);
  workspaceMutationTails.set(key, tail);

  const needsWaitGuard =
    cancellation !== undefined ||
    (previous !== undefined && Number.isFinite(deadlineMs));
  if (!needsWaitGuard) {
    return outcome.then((entry) => {
      if (entry.status !== 'ran') {
        throw new WorkspaceMutationBusyError(deadlineMs);
      }
      return entry.value;
    });
  }

  const waitGuard = new Promise<never>((_resolve, reject) => {
    onAbort = (): void => {
      if (!cancellation) return;
      abandoned = true;
      cleanup();
      try {
        reject(cancellation.error());
      } catch (thrown) {
        reject(thrown instanceof Error ? thrown : new Error(String(thrown)));
      }
    };

    if (cancellation) {
      cancellation.signal.addEventListener('abort', onAbort, { once: true });
      if (cancellation.signal.aborted) {
        onAbort();
        return;
      }
    }

    if (previous !== undefined && Number.isFinite(deadlineMs)) {
      timer = setTimeout(() => {
        abandoned = true;
        cleanup();
        reject(new WorkspaceMutationBusyError(deadlineMs));
      }, deadlineMs);
    }
  });

  const ranOutcome = outcome.then((entry) => {
    if (entry.status !== 'ran') {
      throw new WorkspaceMutationBusyError(deadlineMs);
    }
    return entry.value;
  });

  return Promise.race([ranOutcome, waitGuard]).finally(cleanup);
}

export async function serializeChatProjectOperation<T>(
  operation: () => Promise<T>,
  options?: WorkspaceMutationQueueOptions,
): Promise<T> {
  return serializeWorkspaceMutation(operation, {
    ...options,
    deadlineMs:
      options?.deadlineMs ?? DEFAULT_WORKSPACE_MUTATION_QUEUE_DEADLINE_MS,
  });
}
