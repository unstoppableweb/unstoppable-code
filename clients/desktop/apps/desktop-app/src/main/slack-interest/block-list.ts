// ---------------------------------------------------------------------------
// The Slack interest terms the person removed (CAN-9803), kept on this
// computer in `slack-interest-block-list.json`, so they never sync again.
// Keyed by agent and normalized text (`slackInterestTermKey`), whatever the
// term's kind; the profile leaves a removed text out for every agent. Electron main is the only writer; writes are serialized and
// atomic. A missing file reads as empty. An unreadable one fails closed: no
// profile is shared and no removal is written until it is readable again. A
// file from a newer version still blocks the keys it lists, and isn't
// written.
// ---------------------------------------------------------------------------

import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { writeFileAtomically } from '../lib/atomic-file';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getSlackInterestBlockListFilePath } from '../lib/paths';
import {
  slackInterestTermKey,
  type SlackInterestSource,
} from './interest-terms';

/**
 * The most removed terms kept. Past it a removal is refused, never an
 * earlier one dropped: a profile holds at most 300 terms per sync.
 */
export const SLACK_INTEREST_BLOCK_LIST_MAX = 10_000;

const FILE_VERSION = 1;

const BlockListFileSchema = z.object({
  version: z.number().int(),
  blocked: z.array(z.string().min(1).max(1_024)),
});

type BlockListRead =
  | { readonly kind: 'read'; readonly keys: readonly string[] }
  | { readonly kind: 'newer'; readonly keys: readonly string[] }
  | { readonly kind: 'unreadable' };

async function readBlockListFile(): Promise<BlockListRead> {
  let raw: string;
  try {
    raw = await readFile(getSlackInterestBlockListFilePath(), 'utf8');
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      Reflect.get(error, 'code') === 'ENOENT'
    )
      return { kind: 'read', keys: [] };
    logMainProcessWarn('Slack interest block list unreadable');
    return { kind: 'unreadable' };
  }
  try {
    const parsed = BlockListFileSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      return {
        kind: parsed.data.version > FILE_VERSION ? 'newer' : 'read',
        keys: parsed.data.blocked,
      };
    }
  } catch {
    // Read as unreadable below.
  }
  logMainProcessWarn('Slack interest block list unreadable');
  return { kind: 'unreadable' };
}

/**
 * The removed terms' keys, or null when the file can't be read: then no
 * profile is shared, so a removed term never syncs by accident.
 */
export async function readSlackInterestBlockList(): Promise<ReadonlySet<string> | null> {
  const read = await readBlockListFile();
  return read.kind === 'unreadable' ? null : new Set(read.keys);
}

let writes: Promise<unknown> = Promise.resolve();
const listeners = new Set<() => void>();

/** Calls `listener` after each removal commits; returns the unsubscribe. */
export function onSlackInterestBlockListChanged(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Removes a term from the profile for good: it never syncs again. Refused
 * while the file is from a newer version, can't be read (replacing it would
 * let every earlier removal sync again), or is full.
 */
export function blockSlackInterestTerm(
  source: SlackInterestSource,
  text: string,
): Promise<void> {
  const key = slackInterestTermKey(source, text);
  const write = writes.then(async () => {
    const read = await readBlockListFile();
    if (read.kind === 'newer')
      throw new Error(
        'The Slack interest block list is from a newer version of this app.',
      );
    if (read.kind === 'unreadable')
      throw new Error("The Slack interest block list can't be read.");
    if (read.keys.includes(key)) return;
    if (read.keys.length >= SLACK_INTEREST_BLOCK_LIST_MAX)
      throw new Error('The Slack interest block list is full.');
    const blocked = [...read.keys, key];
    await writeFileAtomically(
      getSlackInterestBlockListFilePath(),
      JSON.stringify({ version: FILE_VERSION, blocked }, null, 2),
      { mode: 0o600 },
    );
    for (const listener of listeners) listener();
  });
  writes = write.catch(() => undefined);
  return write;
}
