/**
 * Bot modes S10 (CAN-10160) R5: the streak card's Not now marks, one per
 * Bot and class: `[botId, actionClass, throughAt]` in origin `localStorage`,
 * the newest 200. `throughAt` is a store time, so a mark is compared only
 * with store times. A garbled value reads as no marks; a failed write keeps
 * the mark in memory for this session. Ids and classes only, never names.
 */
import { useSyncExternalStore } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  parseBotModeNudgeClass,
  type BotModeNudgeMark,
} from '@canopy/protocol/bots/bot-mode-nudge';

export const BOT_MODE_NUDGE_NOT_NOW_KEY = 'canopy:bot-mode-nudge:not-now:v1';
const MAX_MARKS = 200;

/** Marks this session recorded, kept even when storage can't be written. */
let sessionMarks: readonly BotModeNudgeMark[] = [];
let version = 0;
const listeners = new Set<() => void>();

function storageOf(): Storage | null {
  try {
    return window.localStorage;
  } catch (error) {
    if (firstStorageFailure()) reportClientAppError(error);
    return null;
  }
}

function parseMarks(raw: string | null): BotModeNudgeMark[] {
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // A garbled value reads as no marks.
    if (firstStorageFailure()) reportClientAppError(error);
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const marks: BotModeNudgeMark[] = [];
  for (const entry of parsed) {
    if (!Array.isArray(entry) || entry.length !== 3) continue;
    const fields: readonly unknown[] = entry;
    const [botId, actionClass, throughAt] = fields;
    const parsedClass = parseBotModeNudgeClass(actionClass);
    if (
      typeof botId !== 'string' ||
      botId.length === 0 ||
      parsedClass === undefined ||
      typeof throughAt !== 'string' ||
      Number.isNaN(Date.parse(throughAt))
    )
      continue;
    marks.push({ botId, actionClass: parsedClass, throughAt });
  }
  return marks;
}

/**
 * One mark per Bot and class, the later `throughAt` kept (another window may
 * have dismissed a newer streak); `added` last. Writes keep the newest
 * {@link MAX_MARKS}.
 */
function merged(
  marks: readonly BotModeNudgeMark[],
  added: readonly BotModeNudgeMark[],
): BotModeNudgeMark[] {
  const byKey = new Map<string, BotModeNudgeMark>();
  for (const mark of [...marks, ...added]) {
    const key = `${mark.botId}\n${mark.actionClass}`;
    const known = byKey.get(key);
    byKey.delete(key);
    byKey.set(
      key,
      known !== undefined &&
        Date.parse(known.throughAt) > Date.parse(mark.throughAt)
        ? known
        : mark,
    );
  }
  return Array.from(byKey.values());
}

/** Storage failures are reported once: the card reads on every render. */
let storageFailureReported = false;
function firstStorageFailure(): boolean {
  const first = !storageFailureReported;
  storageFailureReported = true;
  return first;
}

/** The last value parsed: the card reads on every render. */
let parsedCache: {
  readonly raw: string | null;
  readonly marks: BotModeNudgeMark[];
} | null = null;

/** The stored marks; `null` when storage couldn't be read. */
function readStored(storage: Storage | null): BotModeNudgeMark[] | null {
  try {
    const raw = storage?.getItem(BOT_MODE_NUDGE_NOT_NOW_KEY) ?? null;
    if (parsedCache?.raw !== raw) parsedCache = { raw, marks: parseMarks(raw) };
    return parsedCache.marks;
  } catch (error) {
    if (firstStorageFailure()) reportClientAppError(error);
    return null;
  }
}

/** The stored marks with this session's on top. */
export function readBotModeNudgeNotNow(
  storage: Storage | null = storageOf(),
): readonly BotModeNudgeMark[] {
  return merged(readStored(storage) ?? [], sessionMarks);
}

/** Not now: records `marks`; a failed write keeps them for the session. */
export function recordBotModeNudgeNotNow(
  marks: readonly BotModeNudgeMark[],
  storage: Storage | null = storageOf(),
): void {
  sessionMarks = merged(sessionMarks, marks).slice(-MAX_MARKS);
  // A read that failed must not replace the stored marks with these alone.
  const stored = readStored(storage);
  try {
    if (stored !== null)
      storage?.setItem(
        BOT_MODE_NUDGE_NOT_NOW_KEY,
        JSON.stringify(
          merged(stored, marks)
            .slice(-MAX_MARKS)
            .map((mark) => [mark.botId, mark.actionClass, mark.throughAt]),
        ),
      );
  } catch (error) {
    // Kept in `sessionMarks` for this session.
    if (firstStorageFailure()) reportClientAppError(error);
  }
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

/** Changes when this window records a mark, so the card re-reads. */
export function useBotModeNudgeNotNowVersion(): number {
  return useSyncExternalStore(subscribe, () => version);
}
