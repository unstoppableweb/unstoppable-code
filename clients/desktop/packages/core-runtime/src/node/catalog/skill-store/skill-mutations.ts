import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Serialize application-managed custom edits, scoped imports and package writes.
 * Synchronous uninstall/raw writers refuse while asynchronous work is pending
 * outside the caller's own active turn.
 * This protects application writers, not arbitrary external filesystem editors.
 */
let pending = 0;
let tail = Promise.resolve();
// CAN-9911: the queue turn the current async context holds, so a synchronous
// writer called from inside that turn does not refuse its own holder, even
// when followers are already queued behind it (they cannot run until it exits).
const holder = new AsyncLocalStorage<{ held: boolean }>();

/** Whether the caller runs inside the active queued turn. */
export function skillMutationHeld(): boolean {
  return holder.getStore()?.held === true;
}

/**
 * Whether a skill mutation is pending outside the caller's active turn.
 * Always false while the caller holds the active turn: queued followers
 * cannot run until this turn exits.
 */
export function skillMutationPending(): boolean {
  if (skillMutationHeld()) return false;
  return pending > 0;
}

export async function runSkillMutation<T>(work: () => Promise<T>): Promise<T> {
  pending += 1;
  const previous = tail;
  let release = (): void => {};
  tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  const turn = { held: false };
  try {
    await previous;
    turn.held = true;
    return await holder.run(turn, work);
  } finally {
    // Work the turn started but did not await keeps no claim on the queue.
    turn.held = false;
    pending -= 1;
    release();
  }
}
