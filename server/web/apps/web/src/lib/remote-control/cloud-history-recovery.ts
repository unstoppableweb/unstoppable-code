interface RecoveryEntry {
  state: 'needed' | 'loading';
  token: number;
}

const recoveryByStore = new WeakMap<object, Map<string, RecoveryEntry>>();
let nextToken = 1;

function entriesFor(store: object): Map<string, RecoveryEntry> {
  let entries = recoveryByStore.get(store);
  if (!entries) {
    entries = new Map();
    recoveryByStore.set(store, entries);
  }
  return entries;
}

export function markCloudHistoryRecoveryNeeded(
  store: object,
  chatId: string,
): void {
  const entries = entriesFor(store);
  if (!entries.has(chatId)) entries.set(chatId, { state: 'needed', token: 0 });
}

export function beginCloudHistoryRecovery(
  store: object,
  chatId: string,
): number | undefined {
  const entry = entriesFor(store).get(chatId);
  if (entry?.state !== 'needed') return undefined;
  entry.state = 'loading';
  entry.token = nextToken++;
  return entry.token;
}

export function isCloudHistoryRecoveryCurrent(
  store: object,
  chatId: string,
  token: number,
): boolean {
  const entry = entriesFor(store).get(chatId);
  return entry?.state === 'loading' && entry.token === token;
}

export function settleCloudHistoryRecovery(
  store: object,
  chatId: string,
  token: number,
  landed: boolean,
): void {
  if (!isCloudHistoryRecoveryCurrent(store, chatId, token)) return;
  const entries = entriesFor(store);
  if (landed) entries.delete(chatId);
  else entries.set(chatId, { state: 'needed', token: 0 });
}
