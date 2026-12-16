import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import type {
  CoreWorktreeRecoveryJournalWriteParams,
  CoreWorktreeRecoveryJournalWriteResult,
} from '@canopy/protocol/canopy-core';

/*
 * Electron main's only way to write the destructive lifecycle journal
 * (CAN-9912 D3-3a): the core-daemon owns the writer, and main asks it over
 * the proven owner session. There is no in-process fallback (rule 9882): if
 * the daemon cannot be reached or refuses, the change is not saved and the
 * caller fails before the step's effect runs.
 */

const WRITE = 'core.worktree.recovery.journal.write';
/**
 * How long one attempt waits for its reply. A save is a few milliseconds; past
 * this the outcome is unknown, so the attempt is retried with the same write
 * id, and a second timeout counts as not saved. A late reply can only leave
 * the intent saved with no effect run, which recovery already accepts.
 */
export const DESTRUCTIVE_JOURNAL_ATTEMPT_TIMEOUT_MS = 15_000;

/** The journal change was not saved; the step that needed it must not run. */
export class DestructiveJournalUnavailableError extends Error {
  public readonly code = 'journal-unavailable';
  public constructor(public readonly underlying: unknown) {
    super('The worktree recovery journal could not be saved.');
    this.name = 'DestructiveJournalUnavailableError';
  }
}

/** The owner-session call; jest and the unreachable suite replace `write`. */
export const destructiveJournalTransport = {
  async write(
    params: CoreWorktreeRecoveryJournalWriteParams,
  ): Promise<CoreWorktreeRecoveryJournalWriteResult> {
    // Loaded on use: the recovery module is imported across main.
    const { getDaemonOwnerSession } = await import('./electron-daemon-owner');
    const session = await getDaemonOwnerSession().catch((error: unknown) => {
      throw new DestructiveJournalUnavailableError(error);
    });
    return session.client.instruction(WRITE, params);
  },
};

/** A refusal: retrying the same change cannot succeed. */
function refused(error: unknown, moving: boolean): boolean {
  return (
    error instanceof CanopyClientError &&
    [
      // A moved or expired lease can race a running move.
      ...(moving ? [] : ['failed_precondition', 'not_found']),
      'invalid_argument',
      'permission_denied',
      'capability_unavailable',
    ].includes(error.payload.kind)
  );
}

async function current(path: string): Promise<string | null> {
  try {
    const bytes = await readFile(path);
    return createHash('sha256').update(bytes).digest('hex');
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return null;
    throw new DestructiveJournalUnavailableError(error);
  }
}

async function change(
  path: string,
  next: CoreWorktreeRecoveryJournalWriteParams['change'],
): Promise<void> {
  await send({
    name: basename(path),
    expected: await current(path),
    writeId: randomUUID(),
    change: next,
  });
}

/** Unreadable files, links and directories bind by reviewed identity, never a read of their contents. */
export function moveJournalEntry(
  name: string,
  identity: string,
): Promise<CoreWorktreeRecoveryJournalWriteResult> {
  return send({
    name,
    expected: null,
    writeId: randomUUID(),
    change: { kind: 'moveAside', identity },
  });
}

// Main guards this state with exclusive access. After a lost connection
// no direct scan or main writer can enter until the daemon drains the move.
let pendingMove: CoreWorktreeRecoveryJournalWriteParams | undefined;
export async function settleJournalMove(): Promise<void> {
  const pending = pendingMove;
  if (!pending) return;
  await destructiveJournalTransport.write(pending);
  if (pendingMove === pending) pendingMove = undefined;
}

async function send(
  params: CoreWorktreeRecoveryJournalWriteParams,
): Promise<CoreWorktreeRecoveryJournalWriteResult> {
  let failure: unknown;
  // One retry with the same write id covers a lost reply (CAN-10006 I3/I4);
  // an outcome still unknown after it counts as not saved.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        destructiveJournalTransport.write(params),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('The journal save did not answer in time.')),
            DESTRUCTIVE_JOURNAL_ATTEMPT_TIMEOUT_MS,
          );
        }),
      ]);
      const uncertain = pendingMove;
      if (params.change.kind === 'moveAside') pendingMove = undefined;
      // A retry after daemon restart can see a missing entry after the first
      // attempt moved it. Never claim a definite refusal after a lost reply.
      if (uncertain && result.refusal) break;
      return result;
    } catch (error) {
      failure = error;
      if (refused(error, params.change.kind === 'moveAside')) break;
      if (error instanceof DestructiveJournalUnavailableError) continue;
      if (params.change.kind === 'moveAside')
        pendingMove = {
          ...params,
          change: { ...params.change, settleOnly: true },
        };
    } finally {
      clearTimeout(timer);
    }
  }
  throw new DestructiveJournalUnavailableError(failure);
}

/** Saves `bytes` at `path`, a journal entry; throws when not saved. */
export function writeDestructiveJournalEntry(
  path: string,
  bytes: string,
): Promise<void> {
  return change(path, { kind: 'put', bytes });
}

/** Removes the journal entry at `path`, if any; throws when not removed. */
export function removeDestructiveJournalEntry(path: string): Promise<void> {
  return change(path, { kind: 'remove' });
}
