import { createHash } from 'node:crypto';
import { copyFile, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  damagedCopyPath,
  pruneDamagedCopies,
} from '@canopy/execution-engine/node/lib/damaged-copies';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { VoiceBridgeIdentitySchema } from '@canopy/protocol/canopy-core';
import { app } from 'electron';
import { z } from 'zod';
import { syncDirectory, writeFileAtomically } from '../lib/atomic-file';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isErrnoException } from '../lib/type-guards';

export const MAX_ID_LENGTH = 512;
const id = z.string().min(1).max(MAX_ID_LENGTH);
const owedCancel = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
  messageId: id,
  attemptRef: id.optional(),
  admissionGeneration: z.number().int().positive().optional(),
  queueEntryId: id.optional(),
  textDigest: z.string().regex(/^[0-9a-f]{64}$/),
  revision: z.number().int().nonnegative().optional(),
  missedOnce: z.literal(true).optional(),
  lacks: z.literal(true).optional(),
  localFacts: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  sender: z
    .union([z.literal('this_computer'), VoiceBridgeIdentitySchema])
    .optional(),
});
export type OwedCancel = z.output<typeof owedCancel>;

const lostRow = z.strictObject({
  chatId: z.string(),
  entryId: z.string(),
  messageId: z.string().optional(),
});
export type LostRow = z.output<typeof lostRow>;
const lostIn = z.strictObject({
  projectId: z.string(),
  worktreeId: z.string(),
  rows: z.array(lostRow).optional(),
  ids: z.array(z.string()).optional(),
});
type LostIn = z.output<typeof lostIn>;

const owedCancels = z.strictObject({
  version: z.literal(1),
  owed: z.array(owedCancel),
  lost: z.array(lostIn).optional(),
  lostBefore: z.number().int().nonnegative().optional(),
});
const damagedOwedCancels = z.object({
  version: z.literal(1),
  owed: z.array(z.unknown()),
});
export const MAX_OWED = 512;
const SAVE_AGAIN_MS = 5_000;
const READ_TRIES = 5;
const READ_AGAIN_MS = 200;

let fileForTests: string | undefined;
const filePath = (): string =>
  fileForTests ??
  join(app.getPath('userData'), 'canopy-owed-message-cancels.json');

type MessageOf = Pick<
  OwedCancel,
  'projectId' | 'worktreeId' | 'chatId' | 'messageId'
>;
const keyOf = ({
  projectId,
  worktreeId,
  chatId,
  messageId,
}: MessageOf): string =>
  JSON.stringify([projectId, worktreeId, chatId, messageId]);

type ScopeOf = Pick<OwedCancel, 'projectId' | 'worktreeId'>;
const scopeKeyOf = ({ projectId, worktreeId }: ScopeOf): string =>
  JSON.stringify([projectId, worktreeId]);

export const messageTextDigest = (text: string): string =>
  createHash('sha256').update(text).digest('hex');

interface SavedStop {
  entry: OwedCancel;
  leaving: boolean;
  readonly unfit?: true;
}
interface SavedStops {
  readonly byMessage: Map<string, SavedStop>;
  readonly lost?: Map<string, LostIn>;
}

let loaded: Promise<SavedStops> | undefined;
let current: SavedStops | undefined;
const early = new Map<string, SavedStop>();
const looking = new Map<string, Promise<void>>();
let copied: string | undefined;
let writing: Promise<void> = Promise.resolve();
let retry: ReturnType<typeof setTimeout> | undefined;

export async function readPatiently(
  path: string,
  tries = READ_TRIES,
): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (tries <= 1 || (isErrnoException(error) && error.code === 'ENOENT'))
      throw error;
    await new Promise((resolve) => {
      setTimeout(resolve, READ_AGAIN_MS);
    });
    return readPatiently(path, tries - 1);
  }
}

export class OwedCancelsUnreadError extends Error {
  constructor() {
    super('The saved Stops could not be read.');
    this.name = 'OwedCancelsUnreadError';
  }
}

export async function setAside(path: string): Promise<void> {
  await rename(path, damagedCopyPath(path)).catch(() => undefined);
  await pruneDamagedCopies(path);
}

async function write(
  path: string,
  owed: readonly OwedCancel[],
  lost: SavedStops['lost'],
): Promise<void> {
  if (owed.length === 0 && !lost) {
    await rm(path, { force: true });
    await syncDirectory(dirname(path));
    return;
  }
  await writeFileAtomically(
    path,
    JSON.stringify({
      version: 1,
      owed,
      ...(lost && { lost: [...lost.values()] }),
    }),
    { mode: 0o600, durable: true },
  );
}

const stopsOf = (owed: readonly OwedCancel[]): Map<string, SavedStop> =>
  new Map(owed.map((entry) => [keyOf(entry), { entry, leaving: false }]));

async function salvage(path: string, raw: string): Promise<SavedStops> {
  let owed: OwedCancel[] = [];
  try {
    owed = damagedOwedCancels
      .parse(JSON.parse(raw))
      .owed.flatMap((entry) => owedCancel.safeParse(entry).data ?? []);
  } catch {}
  const lost: SavedStops['lost'] = new Map();
  const content = messageTextDigest(raw);
  if (copied !== content) {
    await copyFile(path, damagedCopyPath(path));
    copied = content;
    await pruneDamagedCopies(path);
  }
  await write(path, owed, lost);
  logMainProcessWarn('[chat] Saved Stops were damaged and are set aside', {
    kept: owed.length,
  });
  return { byMessage: stopsOf(owed), lost };
}

async function read(): Promise<SavedStops> {
  const path = filePath();
  let raw: string;
  try {
    raw = await readPatiently(path);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT')
      return { byMessage: new Map() };
    logMainProcessWarn('[chat] Saved Stops could not be read', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    throw new OwedCancelsUnreadError();
  }
  let parsed: z.output<typeof owedCancels> | undefined;
  try {
    parsed = owedCancels.parse(JSON.parse(raw));
  } catch {}
  if (parsed) {
    const { owed, lostBefore } = parsed;
    const lost = parsed.lost ?? (lostBefore === undefined ? undefined : []);
    return {
      byMessage: stopsOf(owed),
      ...(lost && {
        lost: new Map(lost.map((scope) => [scopeKeyOf(scope), scope])),
      }),
    };
  }
  try {
    return await salvage(path, raw);
  } catch {
    throw new OwedCancelsUnreadError();
  }
}

const load = (): Promise<SavedStops> =>
  (loaded ??= read().then(
    (stops) => {
      for (const [key, stop] of early) stops.byMessage.set(key, stop);
      current = stops;
      if (early.size > 0) void save(stops);
      early.clear();
      return stops;
    },
    (error: unknown) => {
      loaded = undefined;
      throw error;
    },
  ));

export class OwedCancelNotSavedError extends Error {
  constructor() {
    super(
      "This Stop couldn't be saved yet. Canopy keeps trying while it is open.",
    );
    this.name = 'OwedCancelNotSavedError';
    classifyError(this, 'external.service_unavailable');
  }
}

function saveAgain(work: () => Promise<unknown>): void {
  retry ??= setTimeout(() => {
    retry = undefined;
    void work().catch(() => undefined);
  }, SAVE_AGAIN_MS);
  retry.unref();
}

const readAgain = (): void => saveAgain(() => load().catch(readAgain));

function save(stops: SavedStops): Promise<boolean> {
  const { byMessage } = stops;
  const written = writing.then(async () => {
    const over = [...byMessage].filter(([, { leaving }]) => leaving);
    const owed = [...byMessage.values()].flatMap(({ entry, leaving, unfit }) =>
      leaving || unfit ? [] : [entry],
    );
    try {
      await write(filePath(), owed, stops.lost);
    } catch (error) {
      logMainProcessWarn('[chat] A Stop could not be saved', {
        error: error instanceof Error ? error.name : 'unknown',
      });
      saveAgain(() => save(stops));
      return false;
    }
    for (const [key, stop] of over)
      if (stop.leaving && byMessage.get(key) === stop) byMessage.delete(key);
    return true;
  });
  writing = written.then(() => undefined);
  return written;
}

export async function oweCancel(entry: OwedCancel): Promise<void> {
  const key = keyOf(entry);
  const fits = owedCancel.safeParse(entry).success;
  const stop: SavedStop = {
    entry,
    leaving: false,
    ...(!fits && { unfit: true }),
  };
  let stops: SavedStops;
  try {
    stops = await load();
  } catch {
    early.set(key, stop);
    readAgain();
    throw new OwedCancelNotSavedError();
  }
  if (fits || !stops.byMessage.has(key)) stops.byMessage.set(key, stop);
  if (!(await save(stops)) || !fits) throw new OwedCancelNotSavedError();
}

const stopIn = (stops: SavedStops, owed: OwedCancel): SavedStop | undefined => {
  const stop = stops.byMessage.get(keyOf(owed));
  return stop?.entry === owed ? stop : undefined;
};

export async function forgetCancel(owed: OwedCancel): Promise<boolean> {
  const stops = await load();
  const key = keyOf(owed);
  if (!stops.byMessage.has(key)) return true;
  const stop = stopIn(stops, owed);
  if (!stop) return false;
  stop.leaving = true;
  return (await save(stops)) && !stops.byMessage.has(key);
}

export async function restoreCancel(
  instead: OwedCancel,
  earlier: OwedCancel,
): Promise<void> {
  const stops = await load();
  if (!stopIn(stops, instead)) return;
  stops.byMessage.set(keyOf(earlier), {
    entry: earlier,
    leaving: false,
  });
  await save(stops);
}

export async function owedCancelOf(
  message: MessageOf,
): Promise<OwedCancel | undefined> {
  return (await load()).byMessage.get(keyOf(message))?.entry;
}

export function owedCancelNow(message: MessageOf): OwedCancel | undefined {
  return current?.byMessage.get(keyOf(message))?.entry;
}

export function stateOfCancel(owed: OwedCancel): 'holds' | 'leaving' | 'gone' {
  const stop = current && stopIn(current, owed);
  if (!stop) return 'gone';
  return stop.leaving ? 'leaving' : 'holds';
}

export async function allOwedCancels(): Promise<OwedCancel[]> {
  return [...(await load()).byMessage.values()].map(({ entry }) => entry);
}

export type LostName = Pick<LostRow, 'chatId'> &
  ({ readonly entryId: string } | { readonly messageId: string });
const isRow = (row: LostRow, name: LostName): boolean =>
  row.chatId === name.chatId &&
  ('entryId' in name
    ? row.entryId === name.entryId
    : row.messageId === name.messageId);

export async function mayHaveLostStop(
  scope: ScopeOf,
  name: LostName,
  waiting: () => Promise<readonly LostRow[]>,
): Promise<LostRow | boolean> {
  const stops = await load();
  const { lost, byMessage } = stops;
  if (!lost) return false;
  const { projectId, worktreeId } = scope;
  const key = scopeKeyOf(scope);
  const look = async (): Promise<void> => {
    const rows = (await waiting()).filter(
      ({ chatId, messageId }) =>
        messageId === undefined ||
        !byMessage.has(keyOf({ projectId, worktreeId, chatId, messageId })),
    );
    lost.set(key, { projectId, worktreeId, rows });
    if (await save(stops)) return;
    lost.delete(key);
    throw new OwedCancelNotSavedError();
  };
  if (looking.has(key) || !lost.has(key)) {
    const looked =
      looking.get(key) ?? look().finally(() => looking.delete(key));
    looking.set(key, looked);
    await looked;
  }
  const known = lost.get(key);
  const id = 'entryId' in name ? name.entryId : name.messageId;
  return (
    known?.rows?.find((row) => isRow(row, name)) ??
    known?.ids?.includes(id) ??
    false
  );
}

export async function allLostRows(): Promise<(ScopeOf & { row: LostRow })[]> {
  return [...((await load()).lost?.values() ?? [])].flatMap(
    ({ projectId, worktreeId, rows }) =>
      (rows ?? []).map((row) => ({ projectId, worktreeId, row })),
  );
}

export async function forgetLostRow(
  scope: ScopeOf,
  row: LostRow,
): Promise<void> {
  const stops = await load();
  const known = stops.lost?.get(scopeKeyOf(scope));
  if (!known?.rows?.includes(row)) return;
  stops.lost?.set(scopeKeyOf(scope), {
    ...known,
    rows: known.rows.filter((one) => one !== row),
  });
  await save(stops);
}

export async function restartOwedCancelsForTests(file: string): Promise<void> {
  await writing;
  clearTimeout(retry);
  retry = undefined;
  loaded = undefined;
  current = undefined;
  early.clear();
  looking.clear();
  copied = undefined;
  fileForTests = file;
}
