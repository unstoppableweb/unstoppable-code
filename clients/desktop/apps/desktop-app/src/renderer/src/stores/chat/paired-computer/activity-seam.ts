import type {
  TrackedPlanListWithSkippedResult,
  WorktreeSummaryData,
} from '@canopy/desktop-shared/types';
import type {
  PairedPlansPush,
  PairedSummaryPush,
} from './paired-computer-chat-backend';

interface PairedTaskScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface PairedActivitySources {
  readonly summary: (
    scope: PairedTaskScope,
  ) => Promise<WorktreeSummaryData | null>;
  readonly plans: (
    scope: PairedTaskScope,
  ) => Promise<TrackedPlanListWithSkippedResult>;
  readonly refreshSummary: (scope: PairedTaskScope) => Promise<void>;
}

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

export function rereadPairedActivity(deviceId: string, scope: string): void {
  handler?.reread(new Set([deviceId]), scope);
}
