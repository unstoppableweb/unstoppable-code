import { AsyncLocalStorage } from 'node:async_hooks';

let pending = 0;
let tail = Promise.resolve();
const holder = new AsyncLocalStorage<{ held: boolean }>();

export function skillMutationHeld(): boolean {
  return holder.getStore()?.held === true;
}

export function skillMutationPending(): boolean {
  if (skillMutationHeld()) return false;
  return pending > 0;
}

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
    turn.held = false;
    pending -= 1;
    release();
  }
}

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
  } catch {}
}
export function resetSkillStoreMaintenanceForTests(): void {
  if (process.env.NODE_ENV !== 'test')
    throw new Error('Only tests can reset skill store maintenance.');
  [maintenanceOwner, onStoreChanged] = [false, undefined];
}
