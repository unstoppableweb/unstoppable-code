import type { ClosureGate } from './closure-gate';
import type { DaemonDirectoryInputs } from './directory-inputs';
import type { DaemonW5Host } from './w5-host';

const SEAL_TIMEOUT_MS = 5_000;

export async function sealClosure(
  gate: ClosureGate,
  directory: DaemonDirectoryInputs | undefined,
  w5?: DaemonW5Host,
  beforeSeal?: (signal: AbortSignal) => Promise<boolean | void>,
): Promise<boolean> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), SEAL_TIMEOUT_MS);
  const expired = new Promise<'expired'>((resolve) =>
    deadline.signal.addEventListener('abort', () => resolve('expired'), {
      once: true,
    }),
  );
  try {
    const disposed = await Promise.race([
      beforeSeal
        ? beforeSeal(deadline.signal)
            .then(
              (confirmed) => confirmed !== false && !deadline.signal.aborted,
            )
            .catch(() => false)
        : true,
      expired,
    ]);
    if (disposed === true) gate.seal();
    const closed = Promise.all([
      directory
        ? directory.close(deadline.signal).then((state) => state === 'stopped')
        : true,
      w5 ? w5.stop().then((state) => state === 'stopped') : true,
    ])
      .then((states) => states.every(Boolean))
      .catch(() => false);
    const stopped = await Promise.race([closed, expired]);
    return disposed === true && stopped === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
