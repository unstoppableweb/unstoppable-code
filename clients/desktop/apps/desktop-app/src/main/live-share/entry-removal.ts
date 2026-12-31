import type { LiveShareHostShareEndParams } from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';

/*
 * Archiving or deleting a worktree or work entry, or deleting its project,
 * ends the entry's live share (CAN-10455). The archive and delete paths call
 * this beside their Ledger notice, after their commit; live share registers
 * the handler when it composes, on every startup (main's index.ts), so
 * removals made before then are handed over. Kept apart from the live-share
 * composition so those paths load nothing more than this.
 */

type Handler = (params: LiveShareHostShareEndParams) => void;

let handler: Handler | null = null;
/** Removals before live share composed, handed over when it does. */
const early: LiveShareHostShareEndParams[] = [];
const EARLY_LIMIT = 64;

export function setLiveShareEntryRemovalHandler(next: Handler): void {
  handler = next;
  for (const params of early.splice(0)) next(params);
}

/**
 * Ends the removed entry's share, or every share of a deleted project when
 * `entryId` is absent. Returns at once and never throws: an archive never
 * waits on or fails because of live share.
 */
export function endLiveShareOfRemovedEntry(
  params: LiveShareHostShareEndParams,
): void {
  try {
    if (handler) handler(params);
    else if (early.length < EARLY_LIMIT) early.push(params);
    else
      logMainProcessWarn(
        '[live-share] Removal before live share started was not handed over',
      );
  } catch {
    // The handler never throws; a defect must not fail a committed archive.
  }
}
