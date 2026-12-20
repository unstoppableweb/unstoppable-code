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

/** Runs `run` outside any queued turn (long-lived listeners must not hold one). */
export function outsideSkillMutationTurn<T>(run: () => T): T {
  return holder.exit(run);
}

export async function runSkillMutation<T>(work: () => Promise<T>): Promise<T> {
  if (skillMutationHeld())
    throw new Error('Nested runSkillMutation is not allowed.');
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

// CAN-9911: only the owning process recovers saves/uninstalls or migrates v1.
let maintenanceOwner = false;
let onStoreChanged: (() => void) | undefined;
export function claimSkillStoreMaintenance(onChanged?: () => void): void {
  maintenanceOwner = true;
  if (onChanged !== undefined) onStoreChanged = onChanged;
}
export const ownsSkillStoreMaintenance = (): boolean => maintenanceOwner;
export function notifySkillStoreChanged(): void {
  if (!maintenanceOwner) return;
  try {
    onStoreChanged?.();
  } catch {
    // Listener failures must not break store maintenance or writes.
  }
}
export function resetSkillStoreMaintenanceForTests(): void {
  if (process.env.NODE_ENV !== 'test')
    throw new Error('Only tests can reset skill store maintenance.');
  [maintenanceOwner, onStoreChanged] = [false, undefined];
}
