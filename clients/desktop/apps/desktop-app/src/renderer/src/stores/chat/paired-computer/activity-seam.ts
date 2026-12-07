import type {
  TrackedPlanListWithSkippedResult,
  WorktreeSummaryData,
} from '@canopy/desktop-shared/types';
import type {
  PairedPlansPush,
  PairedSummaryPush,
} from './paired-computer-chat-backend';

/**
 * A paired task's summary and plans (CAN-7777) pass between the paired
 * backend and the activity store through this seam rather than an import: the
 * activity store reaches the chat store, which already imports the paired
 * backend.
 */

interface PairedTaskScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

/** Reads a paired task's summary and plans from its own computer. */
export interface PairedActivitySources {
  readonly summary: (
    scope: PairedTaskScope,
  ) => Promise<WorktreeSummaryData | null>;
  readonly plans: (
    scope: PairedTaskScope,
  ) => Promise<TrackedPlanListWithSkippedResult>;
  /** Asks that computer to regenerate a task's summary (CAN-8903). */
  readonly refreshSummary: (scope: PairedTaskScope) => Promise<void>;
}

/** Where their pushes and rereads land; the activity store registers on load. */
export interface PairedActivityHandler {
  readonly summaryPush: (push: PairedSummaryPush) => void;
  readonly plansPush: (push: PairedPlansPush) => void;
  readonly reread: (deviceIds: ReadonlySet<string>, scope: string) => void;
}

let sources: PairedActivitySources | null = null;
let handler: PairedActivityHandler | null = null;

export function setPairedActivitySources(
  next: PairedActivitySources | null,
): void {
  sources = next;
}

export function pairedActivitySources(): PairedActivitySources | null {
  return sources;
}

export function setPairedActivityHandler(
  next: PairedActivityHandler | null,
): void {
  handler = next;
}

export function deliverPairedSummaryPush(push: PairedSummaryPush): void {
  handler?.summaryPush(push);
}

export function deliverPairedPlansPush(push: PairedPlansPush): void {
  handler?.plansPush(push);
}

/** Reads one followed task of `deviceId` again: its summary and plans. */
export function rereadPairedActivity(deviceId: string, scope: string): void {
  handler?.reread(new Set([deviceId]), scope);
}
