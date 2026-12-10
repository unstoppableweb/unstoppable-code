// ---------------------------------------------------------------------------
// The Slack interest terms the person removed (CAN-9803), kept on this
// computer in `slack-interest-block-list.json`, so they never sync again.
//
// - Each removal keeps its agent and its raw text (`removed`, version 2,
//   CAN-9847), normalized again on every read, so a change to
//   `normalizeSlackInterestText` still blocks every earlier removal.
// - `blocked` keeps each removal's key (`slackInterestTermKey`), as version 1
//   did: version 1 files have only these, and an older app reading a
//   version 2 file still blocks them.
// - A term is blocked by either. The profile leaves a removed text out for
//   every agent, whatever its kind.
// - Electron main is the only writer; writes are serialized and atomic. A
//   missing file reads as empty. An unreadable one fails closed: no profile
//   is shared and no removal is written until it is readable again. A file
//   from a newer version still blocks what it lists, and isn't written.
// ---------------------------------------------------------------------------

import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { writeFileAtomically } from '../lib/atomic-file';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getSlackInterestBlockListFilePath } from '../lib/paths';
import {
  slackInterestAgentLabel,
  slackInterestLabelKey,
  type SlackInterestSource,
} from './interest-terms';

/**
 * The most removed terms kept. Past it a removal is refused, never an
 * earlier one dropped: a profile holds at most 300 terms per sync.
 */
export const SLACK_INTEREST_BLOCK_LIST_MAX = 10_000;

const FILE_VERSION = 2;

const RemovedTermSchema = z.object({
  agent: z.string().min(1).max(256),
  text: z.string().min(1).max(1_024),
});
type RemovedTerm = z.output<typeof RemovedTermSchema>;

const BlockListFileSchema = z.object({
  version: z.number().int(),
  blocked: z.array(z.string().min(1).max(1_024)),
  removed: z.array(RemovedTermSchema).optional(),
});

interface BlockListContents {
  readonly blocked: readonly string[];
  readonly removed: readonly RemovedTerm[];
}

type BlockListRead =
  | ({ readonly kind: 'read' | 'newer' } & BlockListContents)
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
      return { kind: 'read', blocked: [], removed: [] };
    logMainProcessWarn('Slack interest block list unreadable');
    return { kind: 'unreadable' };
  }
  try {
    const parsed = BlockListFileSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      return {
        kind: parsed.data.version > FILE_VERSION ? 'newer' : 'read',
        blocked: parsed.data.blocked,
        removed: parsed.data.removed ?? [],
      };
    }
  } catch {
    // Read as unreadable below.
  }
  logMainProcessWarn('Slack interest block list unreadable');
  return { kind: 'unreadable' };
}

/** Every key a file blocks: its stored keys, and its raw texts normalized now. */
function blockedKeys(contents: BlockListContents): Set<string> {
  const keys = new Set(contents.blocked);
  for (const term of contents.removed)
    keys.add(slackInterestLabelKey(term.agent, term.text));
  return keys;
}

/**
 * The removed terms' keys, or null when the file can't be read: then no
 * profile is shared, so a removed term never syncs by accident.
 */
export async function readSlackInterestBlockList(): Promise<ReadonlySet<string> | null> {
  const read = await readBlockListFile();
  return read.kind === 'unreadable' ? null : blockedKeys(read);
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
  const agent = slackInterestAgentLabel(source);
  const key = slackInterestLabelKey(agent, text);
  const write = writes.then(async () => {
    const read = await readBlockListFile();
    if (read.kind === 'newer')
      throw new Error(
        'The Slack interest block list is from a newer version of this app.',
      );
    if (read.kind === 'unreadable')
      throw new Error("The Slack interest block list can't be read.");
    if (blockedKeys(read).has(key)) return;
    if (
      Math.max(read.blocked.length, read.removed.length) >=
      SLACK_INTEREST_BLOCK_LIST_MAX
    )
      throw new Error('The Slack interest block list is full.');
    await writeFileAtomically(
      getSlackInterestBlockListFilePath(),
      JSON.stringify(
        {
          version: FILE_VERSION,
          blocked: [...read.blocked, key],
          removed: [...read.removed, { agent, text }],
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    for (const listener of listeners) listener();
  });
  writes = write.catch(() => undefined);
  return write;
}
