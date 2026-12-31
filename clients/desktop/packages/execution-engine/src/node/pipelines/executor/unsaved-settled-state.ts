import path from 'node:path';
import type { ExecutionState } from '../../../types/pipeline';
import {
  isExecutionOwnerWriteRefusal,
  loadExecutionStateRevision,
  readExecutionStateRevision,
  saveExecutionStateIfUnchanged,
} from './execution-state';

const FIRST_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 60_000;
const MAX_RETRY_ATTEMPTS = 64;

const pending = new Map<string, () => void>();

function keyOf(executionId: string, executionsDir: string): string {
  return path.join(path.resolve(executionsDir), executionId);
}

export function forgetUnsavedSettledState(
  executionId: string,
  executionsDir: string,
): void {
  pending.get(keyOf(executionId, executionsDir))?.();
}

export function saveSettledStateLater(options: {
  readonly state: ExecutionState;
  readonly executionsDir: string;
  readonly abandoned: () => boolean;
}): void {
  const { state, executionsDir, abandoned } = options;
  const key = keyOf(state.id, executionsDir);
  pending.get(key)?.();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (pending.get(key) === stop) pending.delete(key);
  };
  pending.set(key, stop);
  const over = (): boolean => stopped || abandoned();

  let revision: string | undefined;
  const readRevision = async (): Promise<string | null> => {
    if (revision !== undefined) return revision;
    const loaded = await loadExecutionStateRevision(state.id, executionsDir);
    if (
      loaded === null ||
      !isLive(loaded.state.status) ||
      !hasSameOwner(loaded.state, state)
    )
      return null;
    revision = loaded.revision;
    return revision;
  };

  const attempt = async (): Promise<boolean> => {
    if (over()) return true;
    try {
      const expected = await readRevision();
      if (
        expected === null ||
        (await readExecutionStateRevision(state.id, executionsDir)) !== expected
      )
        return true;
      await saveExecutionStateIfUnchanged(state, executionsDir, expected);
      return true;
    } catch (error) {
      return isExecutionOwnerWriteRefusal(error);
    }
  };
  const schedule = (attempts: number): void => {
    if (over() || attempts >= MAX_RETRY_ATTEMPTS) {
      stop();
      return;
    }
    timer = setTimeout(
      () => {
        timer = undefined;
        void attempt().then((done) => {
          if (done) stop();
          else schedule(attempts + 1);
        });
      },
      Math.min(FIRST_RETRY_DELAY_MS * 2 ** attempts, MAX_RETRY_DELAY_MS),
    );
    timer.unref?.();
  };

  void readRevision()
    .catch(() => undefined)
    .then((read) => {
      if (read === null) stop();
      else schedule(0);
    });
}

function isLive(status: ExecutionState['status']): boolean {
  return status === 'pending' || status === 'running';
}

function hasSameOwner(stored: ExecutionState, state: ExecutionState): boolean {
  return (
    stored.owner_pid === state.owner_pid &&
    stored.owner_start_identity === state.owner_start_identity &&
    stored.owner_lease_epoch === state.owner_lease_epoch
  );
}
