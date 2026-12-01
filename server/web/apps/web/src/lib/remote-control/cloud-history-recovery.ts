/**
 * Evicted cloud chats whose newest history has not been read back yet, kept
 * per chat store so it outlives the pane that started a read. Each read gets
 * a token; only the current read may settle the recovery, and only a read
 * that lands clears it. Anything else leaves it needed for the next pane.
 */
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

/** Record that an evicted chat needs its newest history read back. */
export function markCloudHistoryRecoveryNeeded(
  store: object,
  chatId: string,
): void {
  const entries = entriesFor(store);
  if (!entries.has(chatId)) entries.set(chatId, { state: 'needed', token: 0 });
}

/** Start a read when one is needed and none is in flight; returns its token. */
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

/** Whether `token` is still the chat's read in flight. */
export function isCloudHistoryRecoveryCurrent(
  store: object,
  chatId: string,
  token: number,
): boolean {
  const entry = entriesFor(store).get(chatId);
  return entry?.state === 'loading' && entry.token === token;
}

/**
 * End the read `token` started. A landed read clears the recovery; a failed,
 * stale or abandoned one leaves it needed. A read no longer current is a no-op.
 */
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
