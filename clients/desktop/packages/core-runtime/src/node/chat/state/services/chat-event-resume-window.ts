export const CHAT_EVENT_WINDOW_MAX_BYTES = 16 * 1024 * 1024;

const OBJECT_OVERHEAD = 16;
const PROPERTY_OVERHEAD = 8;
const MAX_DEPTH = 64;

const eventSizes = new WeakMap<object, number>();

export function chatEventSize(event: object): number {
  const known = eventSizes.get(event);
  if (known !== undefined) return known;
  const sizeOf = (value: unknown, depth: number): number => {
    if (typeof value === 'string') return value.length;
    if (typeof value !== 'object' || value === null) return PROPERTY_OVERHEAD;
    if (depth > MAX_DEPTH) return OBJECT_OVERHEAD;
    const items: unknown[] = Array.isArray(value)
      ? value
      : Object.values(value);
    let total = OBJECT_OVERHEAD;
    for (const item of items)
      total += PROPERTY_OVERHEAD + sizeOf(item, depth + 1);
    return total;
  };
  const size = sizeOf(event, 0);
  eventSizes.set(event, size);
  return size;
}

export interface ChatEventResumeWindow<Event extends object, Cursor> {
  remember(event: Event): void;
  alias(event: Event, cursor: Cursor, appendUnknown: boolean): void;
  after(matches: (cursor: Cursor) => boolean): Event[] | null;
  clear(): void;
}

export interface ChatEventResumeWindowLimits {
  maxBatches: number;
  maxCursorAliases: number;
  maxBytes: number;
}

interface WindowEntry<Event, Cursor> {
  cursors: Cursor[];
  event: Event | null;
  bytes: number;
  inWindow: boolean;
}

export function createChatEventResumeWindow<Event extends object, Cursor>(
  limits: ChatEventResumeWindowLimits,
): ChatEventResumeWindow<Event, Cursor> {
  let entries: Array<WindowEntry<Event, Cursor>> = [];
  let byEvent = new WeakMap<Event, WindowEntry<Event, Cursor>>();
  let released = 0;
  let bytes = 0;

  const append = (event: Event, cursors: Cursor[]): void => {
    const entry: WindowEntry<Event, Cursor> = {
      cursors,
      event,
      bytes: chatEventSize(event),
      inWindow: true,
    };
    entries.push(entry);
    byEvent.set(event, entry);
    bytes += entry.bytes;
    if (entries.length > limits.maxBatches) {
      const oldest = entries.shift();
      if (oldest) {
        oldest.inWindow = false;
        if (oldest.event === null) released -= 1;
        else {
          bytes -= oldest.bytes;
          byEvent.delete(oldest.event);
        }
      }
    }
    while (bytes > limits.maxBytes && released < entries.length) {
      const oldest = entries[released];
      bytes -= oldest.bytes;
      oldest.bytes = 0;
      oldest.event = null;
      released += 1;
    }
  };

  return {
    remember: (event): void => {
      if (!byEvent.get(event)?.inWindow) append(event, []);
    },
    alias: (event, cursor, appendUnknown): void => {
      const entry = byEvent.get(event);
      if (!entry?.inWindow) {
        if (appendUnknown) append(event, [cursor]);
        return;
      }
      entry.cursors.push(cursor);
      if (entry.cursors.length > limits.maxCursorAliases) entry.cursors.shift();
    },
    after: (matches): Event[] | null => {
      const index = entries.findIndex((entry) => entry.cursors.some(matches));
      if (index < 0) return null;
      const later: Event[] = [];
      for (const entry of entries.slice(index + 1)) {
        if (entry.event === null) return null;
        later.push(entry.event);
      }
      return later;
    },
    clear: (): void => {
      entries = [];
      byEvent = new WeakMap();
      released = 0;
      bytes = 0;
    },
  };
}
