import type { WorktreeChatBadgesSummary } from '@canopy/desktop-shared/types';
import { validateId } from './validation';
import { isWorkEntryWorkspace } from './workspace-registry';
import {
  applyWorktreeListDecision,
  applyWorktreeRowDecision,
} from './worktree-record-decision-port';
import type {
  WorktreeActivityRecordOutcome,
  WorktreeChatBadgesBackfillOutcome,
  WorktreeChatBadgesRecordOutcome,
  WorktreeChatBadgesSource,
} from './worktree-record-decisions';

export {
  CHAT_BADGES_SUMMARY_VERSION,
  chatBadgesSummariesEquivalent,
} from './worktree-record-decision-apply';
export type {
  WorktreeActivityRecordOutcome,
  WorktreeChatBadgesRecordOutcome,
  WorktreeChatBadgesSource,
} from './worktree-record-decisions';

export type WorktreeActivityRecordRequest =
  | {
      source: 'activity_watermark';
      workspaceId: string;
      worktreeId: string;
      touchedAt: string;
    }
  | {
      source: 'auto_delete_baseline';
      workspaceId: string;
      touchedAt: string;
    };

export interface WorktreeChatBadgesRecordRequest {
  source: WorktreeChatBadgesSource;
  workspaceId: string;
  worktreeId: string;
  summary: WorktreeChatBadgesSummary;
}

export type WorktreeObserverRecordRefusal =
  | 'work-entry-workspace'
  | 'invalid-timestamp';

export class WorktreeObserverRecordRefusedError extends Error {
  constructor(
    readonly reason: WorktreeObserverRecordRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'WorktreeObserverRecordRefusedError';
  }
}

function admitWorkspace(workspaceId: string): void {
  validateId(workspaceId, 'workspaceId');
  if (isWorkEntryWorkspace(workspaceId)) {
    throw new WorktreeObserverRecordRefusedError(
      'work-entry-workspace',
      `Project ${workspaceId} has no worktree list.`,
    );
  }
}

function admitTimestamp(touchedAt: string): string {
  const time = Date.parse(touchedAt);
  if (!Number.isFinite(time)) {
    throw new WorktreeObserverRecordRefusedError(
      'invalid-timestamp',
      'Invalid workspace activity timestamp',
    );
  }
  return new Date(time).toISOString();
}

export async function recordWorktreeActivity(
  request: WorktreeActivityRecordRequest,
): Promise<WorktreeActivityRecordOutcome> {
  admitWorkspace(request.workspaceId);
  if (request.source === 'activity_watermark') {
    validateId(request.worktreeId, 'worktreeId');
  }
  const touchedAt = admitTimestamp(request.touchedAt);

  if (request.source === 'auto_delete_baseline') {
    return applyWorktreeListDecision(request.workspaceId, {
      kind: 'activity.auto-delete-baseline',
      touchedAt,
    });
  }
  return applyWorktreeRowDecision(
    { workspaceId: request.workspaceId, worktreeId: request.worktreeId },
    { kind: 'activity.watermark', touchedAt },
  );
}

export async function recordWorktreeChatBadges(
  request: WorktreeChatBadgesRecordRequest,
): Promise<WorktreeChatBadgesRecordOutcome> {
  admitWorkspace(request.workspaceId);
  validateId(request.worktreeId, 'worktreeId');

  return applyWorktreeRowDecision(
    { workspaceId: request.workspaceId, worktreeId: request.worktreeId },
    { kind: 'chatBadges', source: request.source, summary: request.summary },
  );
}

export interface WorktreeChatBadgesBackfillRequest {
  workspaceId: string;
  summaries: Array<{ worktreeId: string; summary: WorktreeChatBadgesSummary }>;
}

export async function recordWorktreeChatBadgesBackfill(
  request: WorktreeChatBadgesBackfillRequest,
): Promise<WorktreeChatBadgesBackfillOutcome> {
  admitWorkspace(request.workspaceId);
  for (const { worktreeId } of request.summaries) {
    validateId(worktreeId, 'worktreeId');
  }
  if (request.summaries.length === 0) return { recordedWorktreeIds: [] };

  return applyWorktreeListDecision(request.workspaceId, {
    kind: 'chatBadges.backfill',
    summaries: request.summaries,
  });
}
