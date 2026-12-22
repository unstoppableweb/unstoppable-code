import { randomUUID } from 'node:crypto';
import { mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { WorkerAgentHelperConnectorReadCustody } from '@canopy/protocol/canopy-core';
import { HelperConnectorReadRouteError } from './structured-helper-ports';

type Admission = Pick<
  WorkerAgentHelperConnectorReadCustody,
  'admissionEpoch' | 'admissionGeneration'
>;

function admissionPath(root: string, admission: Admission): string {
  const { admissionEpoch, admissionGeneration } = admission;
  if (
    !/^[0-9a-f-]{36}$/.test(admissionEpoch) ||
    !Number.isSafeInteger(admissionGeneration) ||
    admissionGeneration < 1
  )
    throw new HelperConnectorReadRouteError();
  return join(root, `.connector-read-${admissionEpoch}-${admissionGeneration}`);
}

let generation = 0;

/**
 * Desktop holds a zero-wait SQLite exclusive lock on a fresh, empty file
 * per poll. Only the lock grants admission. Closing the connection revokes
 * it synchronously, independent of RPC delivery, unlink or process exit.
 * Never re-use a path, even after a restart or an overlapping poll.
 */
export function beginConnectorReadAdmission(
  subscribeAccount: (listener: () => void) => () => void,
  subscribeSession: (listener: () => void) => () => void,
): {
  readonly signal: AbortSignal;
  publish(root: string): Promise<Admission>;
  close(): void;
} {
  const controller = new AbortController();
  let retire: (() => void) | undefined;
  const invalidate = (): void => {
    try {
      retire?.();
    } finally {
      controller.abort(new HelperConnectorReadRouteError());
    }
  };
  const stopAccount = subscribeAccount(invalidate);
  const stopSession = subscribeSession(invalidate);
  return {
    signal: controller.signal,
    async publish(root): Promise<Admission> {
      if (controller.signal.aborted || retire)
        throw new HelperConnectorReadRouteError();
      const admission = {
        admissionEpoch: randomUUID(),
        admissionGeneration: ++generation,
      };
      const path = admissionPath(root, admission);
      try {
        // A confirmed signed-out profile can be entirely fresh.
        await mkdir(root, { recursive: true, mode: 0o700 });
        controller.signal.throwIfAborted();
        const handle = await open(path, 'wx', 0o600);
        const remove = (): void => {
          void unlink(path).catch(() => undefined);
        };
        retire = remove;
        await handle.close();
        if (controller.signal.aborted)
          throw new HelperConnectorReadRouteError();
        const lock = new DatabaseSync(path, { timeout: 0 });
        retire = (): void => {
          retire = undefined;
          lock.close();
          remove();
        };
        lock.exec('BEGIN EXCLUSIVE');
        return admission;
      } catch {
        retire?.();
        throw new HelperConnectorReadRouteError();
      }
    },
    close(): void {
      stopAccount();
      stopSession();
      retire?.();
    },
  };
}

/**
 * The daemon only takes shared read locks, so concurrent probes cannot
 * grant each other admission. Only SQLITE_BUSY at the lock probe counts.
 * Missing, unlocked (including crash leftovers) and unreadable files refuse.
 */
export function connectorReadAdmissionCurrent(
  root: string,
  admission: Admission,
): boolean {
  try {
    const probe = new DatabaseSync(admissionPath(root, admission), {
      readOnly: true,
      timeout: 0,
    });
    try {
      probe.prepare('PRAGMA schema_version').get();
      return false;
    } catch (error) {
      return (
        typeof error === 'object' &&
        error !== null &&
        'errcode' in error &&
        error.errcode === 5
      );
    } finally {
      probe.close();
    }
  } catch {
    return false;
  }
}
