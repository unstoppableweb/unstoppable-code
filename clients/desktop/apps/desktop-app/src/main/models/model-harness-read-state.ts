let assignmentsRead = true;
let persistentlyUnread = false;
let reader: (() => void) | undefined;
const joiners = new Set<() => void>();

const JOIN_TIMEOUT_MS = 5_000;

export function hasReadModelHarnessAssignments(): boolean {
  return assignmentsRead;
}

export function isModelHarnessAssignmentsPersistentlyUnread(): boolean {
  return !assignmentsRead && persistentlyUnread;
}

function releaseJoiners(): void {
  for (const release of [...joiners]) release();
}

export function markModelHarnessAssignmentsUnread(): void {
  assignmentsRead = false;
  persistentlyUnread = false;
}

export function markModelHarnessAssignmentsRead(): void {
  assignmentsRead = true;
  persistentlyUnread = false;
  releaseJoiners();
}

export function noteModelHarnessAssignmentsReadFailed(
  persistent: boolean,
): void {
  if (assignmentsRead) return;
  persistentlyUnread = persistent;
  if (persistent) releaseJoiners();
}

export function setModelHarnessAssignmentsReader(
  read: (() => void) | undefined,
): void {
  reader = read;
}

export function requestModelHarnessAssignmentsRead(): void {
  if (!assignmentsRead) reader?.();
}

export function isModelHarnessAssignmentsReadJoinable(): boolean {
  return !assignmentsRead && !persistentlyUnread && reader !== undefined;
}

export type ModelHarnessAssignmentsJoin =
  | 'no-wait'
  | 'read'
  | 'persistently-unread'
  | 'timed-out';

export function joinModelHarnessAssignmentsRead(
  stop: AbortSignal,
): Promise<ModelHarnessAssignmentsJoin> {
  if (stop.aborted || !isModelHarnessAssignmentsReadJoinable())
    return Promise.resolve('no-wait');
  return new Promise((resolve) => {
    const finish = (outcome: ModelHarnessAssignmentsJoin): void => {
      if (!joiners.delete(release)) return;
      clearTimeout(timer);
      stop.removeEventListener('abort', cancel);
      resolve(outcome);
    };
    const release = (): void => {
      finish(assignmentsRead ? 'read' : 'persistently-unread');
    };
    const cancel = (): void => finish('no-wait');
    const timer = setTimeout(() => finish('timed-out'), JOIN_TIMEOUT_MS);
    stop.addEventListener('abort', cancel, { once: true });
    timer.unref?.();
    joiners.add(release);
    requestModelHarnessAssignmentsRead();
  });
}

export function resetModelHarnessReadStateForTests(): void {
  assignmentsRead = true;
  persistentlyUnread = false;
  reader = undefined;
  releaseJoiners();
}
