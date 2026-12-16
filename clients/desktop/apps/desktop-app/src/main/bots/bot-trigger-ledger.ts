/**
 * CAN-10217: a Bot's trigger delivery ledger, read and changed. Pure: the
 * delivery module (`bot-trigger-delivery.ts`) does the file I/O under its
 * per-Bot lock and calls these to decide.
 *
 * One entry per delivered key (`(botId, source, dedupeKey)` hashed by the
 * caller): written before any send, so a repeat is refused, and kept 8
 * days past both its event and its recording. An event older than 7 days,
 * or dated more than a day ahead, is never taken, so a pruned key can't
 * run again.
 */
import { z } from 'zod';
import {
  BOT_TRIGGER_EVENT_KINDS,
  BOT_TRIGGER_SOURCES,
  type BotTriggerEvent,
  type BotTriggerSettings,
} from '@canopy/protocol/bots/bot-triggers';

const DAY_MS = 24 * 60 * 60_000;
/** Events older than this are never taken or sent. */
export const BOT_TRIGGER_WINDOW_MS = 7 * DAY_MS;
/** How far ahead of this computer's clock an event may be dated. */
export const BOT_TRIGGER_FUTURE_MS = DAY_MS;
/** A settled key outlives every resend the window still takes. */
const KEEP_MS = BOT_TRIGGER_WINDOW_MS + BOT_TRIGGER_FUTURE_MS;

export const BOT_TRIGGER_LEDGER_VERSION = 1;

const EntrySchema = z.strictObject({
  source: z.enum(BOT_TRIGGER_SOURCES),
  kind: z.string().min(1).max(64),
  itemKey: z.string().min(1).max(512),
  occurredAt: z.iso.datetime(),
  recordedAt: z.iso.datetime(),
  caughtUp: z.boolean(),
  state: z.enum(['pending', 'delivered', 'dropped']),
  /** Sends started; written with `chatId`, just before each send. */
  attempts: z.number().int().min(1).max(100).optional(),
  /** The chat its last send went to. */
  chatId: z.string().min(1).max(256).optional(),
  /** What a pending entry sends; dropped once it settles. */
  event: z
    .strictObject({
      title: z.string().max(500),
      url: z.string().max(2048).nullable(),
      body: z.string().max(65_536),
    })
    .optional(),
});

const LedgerSchema = z.strictObject({
  version: z.literal(BOT_TRIGGER_LEDGER_VERSION),
  /** The Events tab beside the Primary, named before it is created. */
  eventsTab: z
    .strictObject({
      id: z.string().min(1).max(256),
      createdAt: z.iso.datetime(),
    })
    .nullable(),
  entries: z.record(z.string().regex(/^[0-9a-f]{32}$/), EntrySchema),
});

export type BotTriggerEntry = z.infer<typeof EntrySchema>;
export type BotTriggerLedger = z.infer<typeof LedgerSchema>;

export const EMPTY_BOT_TRIGGER_LEDGER: BotTriggerLedger = {
  version: BOT_TRIGGER_LEDGER_VERSION,
  eventsTab: null,
  entries: {},
};

export type BotTriggerLedgerRead =
  | { readonly kind: 'ok'; readonly ledger: BotTriggerLedger }
  | { readonly kind: 'unreadable' };

/**
 * The stored ledger as read: no file is empty; anything this version did
 * not write (a newer version included) is unreadable, so it is never
 * overwritten.
 */
export function parseBotTriggerLedger(
  text: string | null,
): BotTriggerLedgerRead {
  if (text === null) return { kind: 'ok', ledger: EMPTY_BOT_TRIGGER_LEDGER };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: 'unreadable' };
  }
  const parsed = LedgerSchema.safeParse(value);
  return parsed.success
    ? { kind: 'ok', ledger: parsed.data }
    : { kind: 'unreadable' };
}

/** The file text, with settled entries past the keep window pruned. */
export function serializeBotTriggerLedger(
  ledger: BotTriggerLedger,
  now: number,
): string {
  const entries: Record<string, BotTriggerEntry> = {};
  for (const [key, entry] of Object.entries(ledger.entries)) {
    if (
      entry.state !== 'pending' &&
      Date.parse(entry.occurredAt) < now - KEEP_MS &&
      Date.parse(entry.recordedAt) < now - KEEP_MS
    )
      continue;
    entries[key] = entry;
  }
  return `${JSON.stringify({ ...ledger, entries }, null, 2)}\n`;
}

export function isTooOld(occurredAt: string, now: number): boolean {
  return Date.parse(occurredAt) < now - BOT_TRIGGER_WINDOW_MS;
}

/** Whether the Bot's stored triggers start it on this event now. */
export function isBotTriggerEventOn(
  settings: BotTriggerSettings,
  source: BotTriggerEvent['source'],
  kind: string,
): boolean {
  const stored = settings[source];
  if (stored === null) return false;
  const events: Readonly<Record<string, boolean>> = stored.events;
  return (
    BOT_TRIGGER_EVENT_KINDS[source].some((known) => known === kind) &&
    events[kind] === true
  );
}

function newer(a: BotTriggerEvent, b: BotTriggerEvent): boolean {
  const at = Date.parse(a.occurredAt) - Date.parse(b.occurredAt);
  return at !== 0 ? at > 0 : a.dedupeKey > b.dedupeKey;
}

/**
 * A backlog's events to take: per Bot, source and item, the latest within
 * the window, oldest first.
 */
export function selectCatchUp<T extends { readonly event: BotTriggerEvent }>(
  admitted: readonly T[],
  now: number,
): T[] {
  const latest = new Map<string, T>();
  for (const one of admitted) {
    const { event } = one;
    if (isTooOld(event.occurredAt, now)) continue;
    const item = JSON.stringify([event.botId, event.source, event.itemKey]);
    const current = latest.get(item);
    if (current === undefined || newer(event, current.event))
      latest.set(item, one);
  }
  return [...latest.values()].sort((a, b) =>
    newer(a.event, b.event) ? 1 : -1,
  );
}

/** Whether the ledger holds this item at the same or a later time. */
export function itemHandledSince(
  ledger: BotTriggerLedger,
  event: BotTriggerEvent,
): boolean {
  const at = Date.parse(event.occurredAt);
  return Object.values(ledger.entries).some(
    (entry) =>
      entry.source === event.source &&
      entry.itemKey === event.itemKey &&
      entry.state !== 'dropped' &&
      Date.parse(entry.occurredAt) >= at,
  );
}
