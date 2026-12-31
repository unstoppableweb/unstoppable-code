/**
 * Whether main has read the saved model harness assignments through the
 * daemon (CAN-4706). Main never reads the overrides file itself (q-69), so
 * until a daemon read succeeds a fresh harness pin that an assignment could
 * change is refused (`models/fresh-pin-harness`). `models/model-registry`
 * sets this; it stays a leaf so the chat send path never loads the registry.
 */

/**
 * Read until startup's read begins (`markModelHarnessAssignmentsUnread`):
 * main sends nothing before it, and processes that never start the registry
 * (tests, helpers) keep develop's resolution.
 */
let assignmentsRead = true;
/**
 * The last read failed in a way that retrying won't fix soon: a latched or
 * older daemon, or one that answered an error. The daemon owns its fallbacks
 * (q-73); main only tells the user how to repair it.
 */
let persistentlyUnread = false;
let reader: (() => void) | undefined;
/** Sends waiting for the first read, or for it to fail for good. */
const joiners = new Set<() => void>();

/**
 * How long a composer send waits for the first read (CAN-10446): one read
 * deadline and the lease that precedes it.
 */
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

/** Startup's read began; nothing has been read yet. */
export function markModelHarnessAssignmentsUnread(): void {
  assignmentsRead = false;
  persistentlyUnread = false;
}

/** A daemon read succeeded. */
export function markModelHarnessAssignmentsRead(): void {
  assignmentsRead = true;
  persistentlyUnread = false;
  releaseJoiners();
}

/**
 * A daemon read failed before any succeeded; `persistent` refusals carry the
 * repair step.
 */
export function noteModelHarnessAssignmentsReadFailed(
  persistent: boolean,
): void {
  if (assignmentsRead) return;
  persistentlyUnread = persistent;
  if (persistent) releaseJoiners();
}

/** The registry's rate-limited read request. */
export function setModelHarnessAssignmentsReader(
  read: (() => void) | undefined,
): void {
  reader = read;
}

/** Asks the registry to read again; it decides whether a read may start. */
export function requestModelHarnessAssignmentsRead(): void {
  if (!assignmentsRead) reader?.();
}

/** Whether `joinModelHarnessAssignmentsRead` would wait now. */
export function isModelHarnessAssignmentsReadJoinable(): boolean {
  return !assignmentsRead && !persistentlyUnread && reader !== undefined;
}

export type ModelHarnessAssignmentsJoin =
  | 'no-wait'
  | 'read'
  | 'persistently-unread'
  | 'timed-out';

/**
 * Waits, at most `timeoutMs`, for the first read to succeed or fail for good.
 * No wait once read, while the failure is persistent, or in a process whose
 * registry never registered its reader (tests and helpers).
 */
export function joinModelHarnessAssignmentsRead(
  timeoutMs: number = JOIN_TIMEOUT_MS,
): Promise<ModelHarnessAssignmentsJoin> {
  if (!isModelHarnessAssignmentsReadJoinable())
    return Promise.resolve('no-wait');
  return new Promise((resolve) => {
    const finish = (outcome: ModelHarnessAssignmentsJoin): void => {
      if (!joiners.delete(release)) return;
      clearTimeout(timer);
      resolve(outcome);
    };
    const release = (): void => {
      finish(assignmentsRead ? 'read' : 'persistently-unread');
    };
    const timer = setTimeout(() => finish('timed-out'), timeoutMs);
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
