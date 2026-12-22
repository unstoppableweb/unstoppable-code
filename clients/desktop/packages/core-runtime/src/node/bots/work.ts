import { findSecretSpans } from '@canopy/protocol/secret-redaction';
import { createMemoryUlidFactory } from '@canopy/protocol/memory-sync';
import {
  BOT_WORK_LIMITS,
  BOT_WORK_VERSION,
  isBotWorkOpenStatus,
  type BotWorkActor,
  type BotWorkApplyRefusal,
  type BotWorkChange,
  type BotWorkDeleteChange,
  type BotWorkFile,
  type BotWorkItem,
  type BotWorkLink,
  type BotWorkSetStatusChange,
  type BotWorkStatus,
  type BotWorkTrackChange,
  type BotWorkUpdate,
} from '@canopy/protocol/canopy-core';

/*
 * The rules of a Bot's work record, as pure functions over the record: the
 * store runs one of these under its lock and writes what it returns. Every
 * rule about items lives here; nothing here reads a clock or a file.
 */

const MINUTE_MS = 60_000;

/** The local calendar day of `now`, as `YYYY-MM-DD`. */
export function localBotWorkDate(now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

export function emptyBotWorkRecord(now: Date): BotWorkFile {
  return {
    version: BOT_WORK_VERSION,
    items: [],
    suggestions: [],
    checkIns: {
      lastDeliveredAt: null,
      day: { date: localBotWorkDate(now), count: 0 },
    },
  };
}

export interface BotWorkIds {
  readonly item: () => string;
  readonly update: () => string;
  readonly suggestion: () => string;
}

/** Lowercase ULID-based IDs for items, updates and suggestions. */
export function createBotWorkIds(now: () => Date): BotWorkIds {
  const next = createMemoryUlidFactory({ now: () => now().getTime() });
  return {
    item: () => `work_${next().toLowerCase()}`,
    update: () => `upd_${next().toLowerCase()}`,
    suggestion: () => `sug_${next().toLowerCase()}`,
  };
}

export type BotWorkApplyOutcome =
  | {
      readonly ok: true;
      readonly record: BotWorkFile;
      readonly item: BotWorkItem;
      readonly created: boolean;
      /** False when the change left the record as it was. */
      readonly changed: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: BotWorkApplyRefusal;
      readonly message: string;
    };

function refuse(
  reason: BotWorkApplyRefusal,
  message: string,
): BotWorkApplyOutcome {
  return { ok: false, reason, message };
}

/** Every text a change would store, for the secret screen. */
function changeTexts(change: BotWorkChange): string[] {
  if (change.kind !== 'track') return [];
  const texts: (string | null | undefined)[] = [
    change.title,
    change.summary,
    change.doneWhen,
    change.nextStep,
    change.update?.title,
    change.update?.detail,
  ];
  for (const link of change.links ?? []) {
    texts.push(link.label);
    if (link.kind === 'file') texts.push(link.path);
    if (link.kind === 'url') texts.push(link.url);
  }
  return texts.filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
}

/** Whether any of `texts` holds a known secret signature. */
export function holdsBotWorkSecret(texts: readonly string[]): boolean {
  return texts.some((value) => findSecretSpans(value).length > 0);
}

function addMinutes(now: Date, minutes: number): string {
  return new Date(now.getTime() + minutes * MINUTE_MS).toISOString();
}

/** First update kept, then the newest, up to the cap. */
function capUpdates(updates: readonly BotWorkUpdate[]): BotWorkUpdate[] {
  if (updates.length <= BOT_WORK_LIMITS.updates) return [...updates];
  const [first, ...rest] = updates;
  if (first === undefined) return [];
  return [first, ...rest.slice(rest.length - (BOT_WORK_LIMITS.updates - 1))];
}

function linkKey(link: BotWorkLink): string {
  switch (link.kind) {
    case 'chat':
      return JSON.stringify(['chat', link.address, link.messageId ?? null]);
    case 'file':
      return JSON.stringify(['file', link.path]);
    case 'url':
      return JSON.stringify(['url', link.url]);
  }
}

/**
 * Adds `added` to `links`: a link already there takes its new label and
 * moves to the end, and only the newest links up to the cap are kept.
 */
function mergeLinks(
  links: readonly BotWorkLink[],
  added: readonly BotWorkLink[],
): BotWorkLink[] {
  const byKey = new Map<string, BotWorkLink>();
  for (const link of [...links, ...added]) {
    const key = linkKey(link);
    byKey.delete(key);
    byKey.set(key, link);
  }
  const merged = [...byKey.values()];
  return merged.slice(Math.max(0, merged.length - BOT_WORK_LIMITS.links));
}

/** Whether the person paused or stopped this item, which the Bot can't undo. */
function heldByPerson(item: BotWorkItem): boolean {
  return (
    item.pausedBy === 'person' &&
    (item.status === 'paused' || item.status === 'stopped')
  );
}

/**
 * The next check after the Bot's change: what it asked for, else an hour for
 * active work with a finishing condition, else unchanged unless it cleared
 * it. Closed work has none.
 */
function nextCheckAfterTrack(
  item: Pick<BotWorkItem, 'status' | 'doneWhen' | 'nextCheckAt'>,
  checkAgainInMinutes: number | null | undefined,
  now: Date,
): string | null {
  if (!isBotWorkOpenStatus(item.status)) return null;
  if (typeof checkAgainInMinutes === 'number')
    return addMinutes(now, checkAgainInMinutes);
  if (item.status === 'active' && item.doneWhen !== null)
    return addMinutes(now, BOT_WORK_LIMITS.defaultNextCheckMinutes);
  if (checkAgainInMinutes === null) return null;
  return item.nextCheckAt;
}

function update(
  ids: BotWorkIds,
  now: Date,
  by: BotWorkUpdate['by'],
  title: string,
  detail: string | null = null,
): BotWorkUpdate {
  return { updateId: ids.update(), at: now.toISOString(), by, title, detail };
}

function closedAtFor(
  previous: BotWorkItem | null,
  status: BotWorkStatus,
  now: Date,
): string | null {
  if (isBotWorkOpenStatus(status)) return null;
  if (previous !== null && !isBotWorkOpenStatus(previous.status))
    return previous.closedAt ?? now.toISOString();
  return now.toISOString();
}

/** Makes room for one more item: drops the oldest closed one when full. */
function withRoomForOne(items: readonly BotWorkItem[]): BotWorkItem[] | null {
  if (items.length < BOT_WORK_LIMITS.items) return [...items];
  let oldest: BotWorkItem | null = null;
  for (const item of items) {
    if (isBotWorkOpenStatus(item.status)) continue;
    const at = item.closedAt ?? item.updatedAt;
    if (oldest === null || at < (oldest.closedAt ?? oldest.updatedAt))
      oldest = item;
  }
  if (oldest === null) return null;
  const dropped = oldest;
  return items.filter((item) => item.itemId !== dropped.itemId);
}

function createItem(
  record: BotWorkFile,
  change: BotWorkTrackChange,
  now: Date,
  ids: BotWorkIds,
): BotWorkApplyOutcome {
  if (change.title === undefined)
    return refuse('invalid_change', 'A new item needs a title.');
  const items = withRoomForOne(record.items);
  if (items === null)
    return refuse(
      'item_limit',
      `This Bot already has ${BOT_WORK_LIMITS.items} open items. Close or stop one first.`,
    );
  const status = change.status ?? 'active';
  const at = now.toISOString();
  const updates = [update(ids, now, 'host', 'Started')];
  if (change.update)
    updates.push(
      update(
        ids,
        now,
        'bot',
        change.update.title,
        change.update.detail ?? null,
      ),
    );
  const doneWhen = change.doneWhen ?? null;
  const item: BotWorkItem = {
    itemId: ids.item(),
    title: change.title,
    status,
    summary: change.summary ?? null,
    doneWhen,
    nextStep: change.nextStep ?? null,
    repeats: change.repeats ?? false,
    nextCheckAt: nextCheckAfterTrack(
      { status, doneWhen, nextCheckAt: null },
      change.checkAgainInMinutes,
      now,
    ),
    missedChecks: 0,
    pausedBy: status === 'paused' ? 'bot' : null,
    updates: capUpdates(updates),
    links: mergeLinks([], change.links ?? []),
    origin: change.origin ?? null,
    createdAt: at,
    updatedAt: at,
    closedAt: closedAtFor(null, status, now),
    revision: 1,
  };
  return {
    ok: true,
    record: { ...record, items: [...items, item] },
    item,
    created: true,
    changed: true,
  };
}

function trackItem(
  record: BotWorkFile,
  change: BotWorkTrackChange & { itemId: string },
  now: Date,
  ids: BotWorkIds,
): BotWorkApplyOutcome {
  const previous = record.items.find((item) => item.itemId === change.itemId);
  if (previous === undefined)
    return refuse('item_not_found', 'There is no work item with that ID.');
  if (
    change.status !== undefined &&
    change.status !== previous.status &&
    heldByPerson(previous)
  )
    return refuse(
      'not_allowed',
      `The person ${previous.status === 'paused' ? 'paused' : 'stopped'} this item. You can add updates to it, but not change its status.`,
    );
  const status = change.status ?? previous.status;
  const doneWhen =
    change.doneWhen === undefined ? previous.doneWhen : change.doneWhen;
  const statusChanged = status !== previous.status;
  const updates = change.update
    ? capUpdates([
        ...previous.updates,
        update(
          ids,
          now,
          'bot',
          change.update.title,
          change.update.detail ?? null,
        ),
      ])
    : previous.updates;
  const pausedBy = statusChanged
    ? status === 'paused'
      ? 'bot'
      : null
    : previous.pausedBy;
  const item: BotWorkItem = {
    ...previous,
    title: change.title ?? previous.title,
    status,
    summary: change.summary === undefined ? previous.summary : change.summary,
    doneWhen,
    nextStep:
      change.nextStep === undefined ? previous.nextStep : change.nextStep,
    repeats: change.repeats ?? previous.repeats,
    nextCheckAt: nextCheckAfterTrack(
      { status, doneWhen, nextCheckAt: previous.nextCheckAt },
      change.checkAgainInMinutes,
      now,
    ),
    missedChecks: 0,
    pausedBy,
    updates,
    links: change.links
      ? mergeLinks(previous.links, change.links)
      : previous.links,
    closedAt: closedAtFor(previous, status, now),
    updatedAt: now.toISOString(),
    revision: previous.revision + 1,
  };
  return {
    ok: true,
    record: {
      ...record,
      items: record.items.map((candidate) =>
        candidate.itemId === item.itemId ? item : candidate,
      ),
    },
    item,
    created: false,
    changed: true,
  };
}

const PERSON_STATUS_TITLES: Readonly<
  Record<BotWorkSetStatusChange['status'], string>
> = {
  active: 'Resumed',
  paused: 'Paused',
  done: 'Marked as done',
  stopped: 'Stopped',
};

function setStatus(
  record: BotWorkFile,
  change: BotWorkSetStatusChange,
  now: Date,
  ids: BotWorkIds,
): BotWorkApplyOutcome {
  const previous = record.items.find((item) => item.itemId === change.itemId);
  if (previous === undefined)
    return refuse('item_not_found', 'There is no work item with that ID.');
  if (previous.revision !== change.expectedRevision)
    return refuse('revision_conflict', 'This item changed. Reload it.');
  if (previous.status === change.status)
    return {
      ok: true,
      record,
      item: previous,
      created: false,
      changed: false,
    };
  const status = change.status;
  const nextCheckAt =
    status === 'active'
      ? previous.doneWhen !== null || previous.nextCheckAt !== null
        ? addMinutes(now, BOT_WORK_LIMITS.defaultNextCheckMinutes)
        : null
      : status === 'paused'
        ? previous.nextCheckAt
        : null;
  const item: BotWorkItem = {
    ...previous,
    status,
    // A pause or stop the person made wins over the Bot (see heldByPerson).
    pausedBy: status === 'paused' || status === 'stopped' ? 'person' : null,
    missedChecks: 0,
    nextCheckAt,
    updates: capUpdates([
      ...previous.updates,
      update(ids, now, 'person', PERSON_STATUS_TITLES[status]),
    ]),
    closedAt: closedAtFor(previous, status, now),
    updatedAt: now.toISOString(),
    revision: previous.revision + 1,
  };
  return {
    ok: true,
    record: {
      ...record,
      items: record.items.map((candidate) =>
        candidate.itemId === item.itemId ? item : candidate,
      ),
    },
    item,
    created: false,
    changed: true,
  };
}

function deleteItem(
  record: BotWorkFile,
  change: BotWorkDeleteChange,
): BotWorkApplyOutcome {
  const previous = record.items.find((item) => item.itemId === change.itemId);
  if (previous === undefined)
    return refuse('item_not_found', 'There is no work item with that ID.');
  if (previous.revision !== change.expectedRevision)
    return refuse('revision_conflict', 'This item changed. Reload it.');
  return {
    ok: true,
    record: {
      ...record,
      items: record.items.filter((item) => item.itemId !== change.itemId),
    },
    item: previous,
    created: false,
    changed: true,
  };
}

/**
 * Applies one change to a Bot's record. The Bot only tracks; the person
 * only sets a status or deletes. A refusal leaves the record as it was.
 */
export function applyBotWorkChange(
  record: BotWorkFile,
  request: { readonly actor: BotWorkActor; readonly change: BotWorkChange },
  now: Date,
  ids: BotWorkIds,
): BotWorkApplyOutcome {
  const { actor, change } = request;
  if (holdsBotWorkSecret(changeTexts(change)))
    return refuse(
      'text_secret',
      'That text looks like it holds a secret, so it was not saved.',
    );
  switch (change.kind) {
    case 'track':
      if (actor !== 'bot')
        return refuse('not_allowed', 'Only the Bot tracks work.');
      return change.itemId === undefined
        ? createItem(record, change, now, ids)
        : trackItem(record, { ...change, itemId: change.itemId }, now, ids);
    case 'set_status':
      if (actor !== 'person')
        return refuse(
          'not_allowed',
          'Only the person sets a status this way. Use TrackWork.',
        );
      return setStatus(record, change, now, ids);
    case 'delete':
      if (actor !== 'person')
        return refuse('not_allowed', 'Only the person deletes work.');
      return deleteItem(record, change);
  }
}

/** Items by status filter, the most recently changed first. */
export function filterBotWorkItems(
  items: readonly BotWorkItem[],
  status: 'open' | 'closed' | 'all',
): BotWorkItem[] {
  return items
    .filter((item) =>
      status === 'all'
        ? true
        : status === 'open'
          ? isBotWorkOpenStatus(item.status)
          : !isBotWorkOpenStatus(item.status),
    )
    .sort((left, right) =>
      left.updatedAt === right.updatedAt
        ? right.itemId.localeCompare(left.itemId)
        : right.updatedAt.localeCompare(left.updatedAt),
    );
}
