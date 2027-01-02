import { getConfiguredClaudeWorkerConcurrencyLimit } from './claude-tui-workers';
import { readPreferencesFile } from './preferences-store';

const SLOT_POLL_MS = 250;

let active = 0;

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error
    ? reason
    : new DOMException('This operation was aborted', 'AbortError');
}

export async function acquireDaemonClaudeWorkerSlot(
  signal?: AbortSignal,
): Promise<() => void> {
  for (;;) {
    if (signal?.aborted) throw abortError(signal);
    const limit = getConfiguredClaudeWorkerConcurrencyLimit(
      await readPreferencesFile().catch(() => null),
    );
    if (signal?.aborted) throw abortError(signal);
    if (active < limit) break;
    await new Promise<void>((resolveWait) => {
      const timer = setTimeout(done, SLOT_POLL_MS);
      function done(): void {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolveWait();
      }
      signal?.addEventListener('abort', done, { once: true });
    });
  }
  active += 1;
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    active -= 1;
  };
}
