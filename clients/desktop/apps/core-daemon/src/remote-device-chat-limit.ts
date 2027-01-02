import { isDeepStrictEqual } from 'node:util';
import { isRecord } from '@canopy/core-runtime/node/type-guards';

const HOLD_MS = 200;

type Row = Record<string, unknown>;

interface Update {
  readonly frame: Row;
  readonly item: Row;
  readonly changes: readonly Row[];
}

function updateOf(frame: unknown): Update | undefined {
  if (!isRecord(frame) || !isRecord(frame.item)) return undefined;
  const { item } = frame;
  return Array.isArray(item.changes)
    ? { frame, item, changes: item.changes.filter(isRecord) }
    : undefined;
}

function merged(held: Update | undefined, next: Update): Update {
  if (!held) return next;
  const changes = new Map<string, Row>();
  for (const change of [...held.changes, ...next.changes]) {
    const key = JSON.stringify([change.type, change.chatId]);
    const startsOver = changes.get(key)?.reset === true;
    changes.set(key, startsOver ? { ...change, reset: true } : change);
  }
  const { baseRevision } = held.item;
  return {
    frame: next.frame,
    item: { ...next.item, baseRevision },
    changes: [...changes.values()],
  };
}

export function limitChatUpdates(
  send: (frame: unknown) => void,
  signal: AbortSignal,
  params: unknown,
): {
  readonly onFrame: (frame: unknown) => void;
  readonly close: () => void;
} {
  const sentRuntimes = new Map<unknown, Row>();
  const sentLists = new Map<unknown, unknown>();
  const cursor = isRecord(params) ? params.cursor : undefined;
  let sentRevision = isRecord(cursor) ? cursor.sequence : undefined;
  let held: Update | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const mayWait = (change: Row): boolean => {
    if (change.type === 'transcript.updated') {
      const { chatId, transcript } = change;
      if (change.reset === true) sentRuntimes.delete(chatId);
      if (isDeepStrictEqual(transcript, {})) return true;
      const isKnown = isDeepStrictEqual(sentLists.get(chatId), transcript);
      sentLists.set(chatId, transcript);
      return isKnown;
    }
    if (change.type === 'tab.metadata_patched')
      return isDeepStrictEqual(change.patch, {});
    if (change.type !== 'runtime.patched' || !isRecord(change.runtime))
      return false;
    const runtime = { ...change.runtime, lastActivityAt: undefined };
    const seen = { ...change, runtime };
    const isKnown = isDeepStrictEqual(sentRuntimes.get(change.chatId), seen);
    sentRuntimes.set(change.chatId, seen);
    return isKnown;
  };
  const deliver = ({ frame, item, changes }: Update): void => {
    if (signal.aborted) return;
    const baseRevision = sentRevision ?? item.baseRevision;
    sentRevision = item.revision;
    send({ ...frame, item: { ...item, baseRevision, changes } });
  };
  const close = (): void => {
    clearTimeout(timer);
    timer = undefined;
    held = undefined;
  };
  const flush = (): void => {
    const update = held;
    close();
    if (update) deliver(update);
  };
  return {
    close,
    onFrame: (frame) => {
      const update = updateOf(frame);
      if (update?.changes.map(mayWait).every(Boolean)) {
        held = merged(held, update);
        timer ??= setTimeout(flush, HOLD_MS);
        return;
      }
      flush();
      if (update) deliver(update);
      else send(frame);
    },
  };
}
