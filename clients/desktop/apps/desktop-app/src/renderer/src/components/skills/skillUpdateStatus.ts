import { useSyncExternalStore } from 'react';

interface UpdateStatusEntry {
  available: boolean;
  sequence: number;
  recordedAt: number;
}

interface UpdateStatusState {
  entries: ReadonlyMap<string, UpdateStatusEntry>;
  checkedAt: number | null;
  applying: ReadonlySet<string>;
  applied: ReadonlyMap<string, number>;
}

let sequence = 0;
let state: UpdateStatusState = {
  entries: new Map(),
  checkedAt: null,
  applying: new Set(),
  applied: new Map(),
};
const listeners = new Set<() => void>();

function commit(next: Partial<UpdateStatusState>): void {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
}

export function beginSkillUpdateCheck(): number {
  sequence += 1;
  return sequence;
}

export function recordSkillUpdateCheck(
  updateMap: Record<string, boolean>,
  checkSequence: number,
): void {
  const next = new Map(state.entries);
  for (const [key, available] of Object.entries(updateMap)) {
    const known = next.get(key);
    if (known && known.sequence >= checkSequence) {
      if (checkSequence === 0 && !available && known.available) {
        next.set(key, {
          available: false,
          sequence: known.sequence,
          recordedAt: Date.now(),
        });
      }
      continue;
    }
    next.set(key, {
      available,
      sequence: checkSequence,
      recordedAt: Date.now(),
    });
  }
  commit({ entries: next, checkedAt: Date.now() });
}

export function recordSkillUpdateApplied(key: string): void {
  sequence += 1;
  const next = new Map(state.entries);
  next.set(key, { available: false, sequence, recordedAt: Date.now() });
  const applied = new Map(state.applied);
  applied.set(key, (applied.get(key) ?? 0) + 1);
  commit({ entries: next, applied });
}

export function beginSkillUpdateApply(key: string): boolean {
  if (state.applying.has(key)) return false;
  commit({ applying: new Set(state.applying).add(key) });
  return true;
}

export function endSkillUpdateApply(key: string): void {
  if (!state.applying.has(key)) return;
  const next = new Set(state.applying);
  next.delete(key);
  commit({ applying: next });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

function snapshot(): UpdateStatusState {
  return state;
}

export function useSkillUpdateAvailability(): (
  key: string,
  cached: boolean,
  changedAt?: number,
) => boolean {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  return (key, cached, changedAt) => {
    const known = current.entries.get(key);
    if (!known) return cached;
    if (changedAt !== undefined && changedAt > known.recordedAt) return cached;
    return known.available;
  };
}

export function useSkillUpdateAppliedRevision(key: string): number {
  return (
    useSyncExternalStore(subscribe, snapshot, snapshot).applied.get(key) ?? 0
  );
}

export function useSkillUpdatesApplying(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, snapshot, snapshot).applying;
}

export function useSkillUpdateCheckedAt(): number | null {
  return useSyncExternalStore(subscribe, snapshot, snapshot).checkedAt;
}
