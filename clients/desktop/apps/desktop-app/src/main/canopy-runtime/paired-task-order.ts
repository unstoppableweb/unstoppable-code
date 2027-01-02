interface DeviceInTask {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly device: string;
}

export const OPENING_LIMIT_MS = 10_000;

const openings = new Map<string, Set<Promise<void>>>();
const lastHeld = new Map<string, Promise<void>>();
const keyOf = ({ projectId, worktreeId, device }: DeviceInTask): string =>
  JSON.stringify([projectId, worktreeId, device]);

export function asPairedFileTabOpening<T>(
  from: DeviceInTask,
  open: () => Promise<T>,
): Promise<T> {
  const key = keyOf(from);
  const inOrder = openings.get(key) ?? new Set<Promise<void>>();
  openings.set(key, inOrder);
  let end = (): void => undefined;
  const opening = new Promise<void>((resolve) => {
    end = resolve;
  });
  inOrder.add(opening);
  const over = (): void => {
    clearTimeout(limit);
    inOrder.delete(opening);
    if (inOrder.size === 0 && openings.get(key) === inOrder)
      openings.delete(key);
    end();
  };
  const limit = setTimeout(over, OPENING_LIMIT_MS);
  limit.unref();
  return open().finally(over);
}

interface TabInTask {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly tabId: string;
  readonly commandId: string;
}

interface OverduePick {
  readonly commandId: string;
  readonly newer: Set<string>;
}

const overduePicks = new Map<string, Set<OverduePick>>();
const tabKeyOf = ({ projectId, worktreeId, tabId }: TabInTask): string =>
  JSON.stringify([projectId, worktreeId, tabId]);

export async function withinPairedFilePickLimit<T>(
  tab: TabInTask,
  release: () => void,
  pick: (isOvertaken: () => boolean) => Promise<T>,
): Promise<T> {
  const key = tabKeyOf(tab);
  const own: OverduePick = { commandId: tab.commandId, newer: new Set() };
  const limit = setTimeout(() => {
    const overdue = overduePicks.get(key) ?? new Set<OverduePick>();
    overduePicks.set(key, overdue.add(own));
    release();
  }, OPENING_LIMIT_MS);
  limit.unref();
  try {
    return await pick(() => own.newer.size > 0);
  } finally {
    clearTimeout(limit);
    const overdue = overduePicks.get(key);
    overdue?.delete(own);
    if (overdue?.size === 0) overduePicks.delete(key);
  }
}

export function noteTabChange(tab: TabInTask): void {
  for (const pick of overduePicks.get(tabKeyOf(tab)) ?? [])
    if (pick.commandId !== tab.commandId) pick.newer.add(tab.commandId);
}

export function takeBackTabChange(tab: TabInTask): void {
  for (const pick of overduePicks.get(tabKeyOf(tab)) ?? [])
    pick.newer.delete(tab.commandId);
}

export function pairedFileTabsBefore(from: DeviceInTask): () => Promise<void> {
  const key = keyOf(from);
  const before: Promise<void>[] = [...(openings.get(key) ?? [])];
  const earlier = lastHeld.get(key);
  if (earlier) before.push(earlier);
  if (before.length === 0) return () => Promise.resolve();
  const ahead: Promise<void> = Promise.all(before).then(() => {
    if (lastHeld.get(key) === ahead) lastHeld.delete(key);
  });
  lastHeld.set(key, ahead);
  return () => ahead;
}
