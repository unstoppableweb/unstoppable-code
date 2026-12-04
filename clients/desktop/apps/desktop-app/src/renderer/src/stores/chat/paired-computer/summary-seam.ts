import type { WorktreeSummaryData } from '@canopy/desktop-shared/types';
import type { PairedSummaryPush } from './paired-computer-chat-backend';

/**
 * A paired task's summary (CAN-7777) passes between the paired backend and
 * the activity store through this seam rather than an import: the activity
 * store reaches the chat store, which already imports the paired backend.
 */

/** Reads a paired task's summary from its own computer. */
export type PairedSummarySource = (scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}) => Promise<WorktreeSummaryData | null>;

/** Where its pushes and rereads land; the activity store registers on load. */
export interface PairedSummaryHandler {
  readonly push: (push: PairedSummaryPush) => void;
  readonly reread: (deviceIds: ReadonlySet<string>, scope: string) => void;
}

let source: PairedSummarySource | null = null;
let handler: PairedSummaryHandler | null = null;

export function setPairedSummarySource(next: PairedSummarySource | null): void {
  source = next;
}

export function pairedSummarySource(): PairedSummarySource | null {
  return source;
}

export function setPairedSummaryHandler(
  next: PairedSummaryHandler | null,
): void {
  handler = next;
}

export function deliverPairedSummaryPush(push: PairedSummaryPush): void {
  handler?.push(push);
}

/** Reads one followed summary of `deviceId` again. */
export function rereadPairedSummary(deviceId: string, scope: string): void {
  handler?.reread(new Set([deviceId]), scope);
}
