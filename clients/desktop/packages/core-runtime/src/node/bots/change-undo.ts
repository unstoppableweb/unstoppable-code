import { stableStringify } from '@canopy/protocol/plans';
import type {
  BotChangeUndo,
  BotChangeUndoEntry,
  BotProposalRecord,
  BotRecord,
  BotRoutineUndoEntry,
  BotUndoFields,
  BotUpdateUndo,
} from '@canopy/protocol/canopy-core';

export const BOT_CHANGE_UNDO_FILE = 'bot-change-undo.json';
export const BOT_CHANGE_UNDO_MS = 24 * 60 * 60 * 1000;
export const BOT_CHANGE_UNDO_MAX = 50;
const ROUTINE_UNDONE_MARKS_MAX = 500;
export const BOT_CHANGE_UNDO_MAX_CHARS = 2_000_000;

const UNDO_FIELDS = [
  'name',
  'description',
  'glyph',
  'showInSidebar',
  'pinnedToTop',
] as const satisfies readonly (keyof BotUndoFields)[];

function same(left: unknown, right: unknown): boolean {
  return stableStringify(left) === stableStringify(right);
}

export function botUpdateUndo(change: {
  patch: BotUndoFields;
  before: BotRecord;
  after: BotRecord;
  pinsBefore: readonly string[];
  pinsAfter: readonly string[];
}): BotUpdateUndo | null {
  const { patch, pinsBefore, pinsAfter } = change;
  const changed = <K extends keyof BotUndoFields>(key: K): boolean =>
    patch[key] !== undefined && !same(change.before[key], change.after[key]);
  const pick = (bot: BotRecord): BotUndoFields => ({
    ...(changed('name') ? { name: bot.name } : {}),
    ...(changed('description') ? { description: bot.description } : {}),
    ...(changed('glyph') ? { glyph: bot.glyph } : {}),
    ...(changed('showInSidebar') ? { showInSidebar: bot.showInSidebar } : {}),
    ...(changed('pinnedToTop') ? { pinnedToTop: bot.pinnedToTop } : {}),
  });
  const before = pick(change.before);
  const pinned = pinsAfter.filter((id) => !pinsBefore.includes(id));
  const unpinned = pinsBefore.flatMap((id, at) =>
    pinsAfter.includes(id) ? [] : [{ projectId: id, at }],
  );
  return Object.keys(before).length === 0 &&
    pinned.length === 0 &&
    unpinned.length === 0
    ? null
    : { kind: 'update', before, after: pick(change.after), pinned, unpinned };
}

export function botProposalOffersUndo(
  record: Pick<BotProposalRecord, 'state' | 'acceptedBy' | 'saved'>,
): boolean {
  return record.state === 'accepted'
    ? record.acceptedBy === 'standing_choice'
    : record.state !== 'open' && (record.saved?.length ?? 0) > 0;
}

export function mergeBotUndo(
  first: BotChangeUndo | null | undefined,
  next: BotChangeUndo,
): BotChangeUndo {
  return first?.kind === 'update' && next.kind === 'update'
    ? {
        ...next,
        before: { ...next.before, ...first.before },
        after: { ...first.after, ...next.after },
      }
    : next;
}

export function planBotUndo(
  undo: BotUpdateUndo,
  bot: BotRecord,
): { projectIds: string[] | null; patch: BotUndoFields | null } | 'changed' {
  const patch: BotUndoFields = { ...undo.before };
  for (const key of UNDO_FIELDS) {
    if (undo.before[key] === undefined) continue;
    if (same(bot[key], undo.before[key])) delete patch[key];
    else if (!same(bot[key], undo.after[key])) return 'changed';
  }
  const current = bot.pins.map((pin) => pin.projectId);
  const projectIds = current.filter((id) => !undo.pinned.includes(id));
  for (const { projectId: id, at } of undo.unpinned)
    if (!projectIds.includes(id)) projectIds.splice(at, 0, id);
  return {
    projectIds: same(projectIds, current) ? null : projectIds,
    patch: Object.keys(patch).length === 0 ? null : patch,
  };
}

export function newerBotChangeOverlaps(
  entries: readonly BotChangeUndoEntry[],
  entry: BotChangeUndoEntry,
): boolean {
  const touched = (undo: BotChangeUndo): string[] =>
    undo.kind === 'instructions'
      ? ['instructions']
      : [
          ...Object.keys(undo.before),
          ...undo.pinned.map((id) => `pin:${id}`),
          ...undo.unpinned.map((pin) => `pin:${pin.projectId}`),
        ];
  if (entry.undo === null) return false;
  const own = new Set(touched(entry.undo));
  return entries
    .slice(entries.indexOf(entry) + 1)
    .some(
      (newer) =>
        newer.botId === entry.botId &&
        newer.botCreatedAt === entry.botCreatedAt &&
        newer.undo !== null &&
        touched(newer.undo).some((field) => own.has(field)),
    );
}

function liveEntries<T extends { appliedAt: string; undo: object | null }>(
  entries: readonly T[],
  keeps: (entry: T) => boolean,
  now: Date,
): T[] {
  let count = 0;
  let chars = 0;
  return [...entries]
    .reverse()
    .filter((entry) => {
      if (!keeps(entry)) return false;
      if (entry.undo === null) return true;
      if (now.getTime() - Date.parse(entry.appliedAt) >= BOT_CHANGE_UNDO_MS)
        return false;
      count += 1;
      chars += JSON.stringify(entry.undo).length;
      return count <= BOT_CHANGE_UNDO_MAX && chars <= BOT_CHANGE_UNDO_MAX_CHARS;
    })
    .reverse();
}

export function liveBotUndoEntries(
  entries: readonly BotChangeUndoEntry[],
  proposalIds: ReadonlySet<string>,
  now: Date,
): BotChangeUndoEntry[] {
  return liveEntries(
    entries,
    (entry) => proposalIds.has(entry.proposalId),
    now,
  );
}

export function liveRoutineUndoEntries(
  entries: readonly BotRoutineUndoEntry[],
  now: Date,
): BotRoutineUndoEntry[] {
  let marks = 0;
  const keeps = ({ undo }: BotRoutineUndoEntry): boolean => {
    if (undo === null) marks += 1;
    return undo !== null || marks <= ROUTINE_UNDONE_MARKS_MAX;
  };
  return liveEntries(entries, keeps, now);
}
