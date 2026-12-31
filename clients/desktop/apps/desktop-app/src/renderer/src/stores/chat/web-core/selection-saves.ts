const saves = new Map<string, Promise<unknown>>();
const settledListeners = new Map<string, Set<() => void>>();

export function trackSelectionSave(
  chatId: string,
  save: Promise<unknown>,
): void {
  const own = save.then(
    () => undefined,
    () => undefined,
  );
  const settled = Promise.all([saves.get(chatId), own]).then(() => undefined);
  saves.set(chatId, settled);
  void settled.then(() => {
    if (saves.get(chatId) === settled) saves.delete(chatId);
    for (const listener of [...(settledListeners.get(chatId) ?? [])])
      listener();
  });
}

export function onSelectionSaveSettled(
  chatId: string,
  listener: () => void,
): () => void {
  const listeners = settledListeners.get(chatId) ?? new Set();
  listeners.add(listener);
  settledListeners.set(chatId, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && settledListeners.get(chatId) === listeners)
      settledListeners.delete(chatId);
  };
}

export function selectionSaveSettled(chatId: string): Promise<void> {
  const save = saves.get(chatId);
  return save === undefined ? Promise.resolve() : save.then(() => undefined);
}
