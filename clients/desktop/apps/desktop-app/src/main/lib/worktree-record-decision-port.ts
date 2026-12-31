import type { WorktreeData } from '@canopy/desktop-shared/types';
import {
  updateWorkspaceWorktree,
  updateWorkspaceWorktrees,
} from './workspace-persistence';
import {
  applyWorktreeListDecisionTo,
  applyWorktreeRowDecisionTo,
  planMergedBaseRetarget,
} from './worktree-record-decision-apply';
import type {
  WorktreeActivityRecordOutcome,
  WorktreeActivityWatermarkDecision,
  WorktreeAutoDeleteBaselineDecision,
  WorktreeBaseRetargetOutcome,
  WorktreeChatBadgesBackfillDecision,
  WorktreeChatBadgesBackfillOutcome,
  WorktreeChatBadgesDecision,
  WorktreeChatBadgesRecordOutcome,
  WorktreeListDecision,
  WorktreeListDecisionOutcome,
  WorktreeMergedBaseRetargetDecision,
  WorktreeRecordOutcome,
  WorktreeRecordRowDecision,
  WorktreeRecordTarget,
  WorktreeRowDecision,
  WorktreeRowDecisionOutcome,
} from './worktree-record-decisions';
import { runW5PreEffectUnit } from './w5-pre-effect-retry';

interface RowPass {
  ran: boolean;
  next: WorktreeData | null;
  changed: boolean;
}

function rowOutcome(
  decision: WorktreeRowDecision,
  pass: RowPass,
  found: boolean,
): WorktreeRowDecisionOutcome {
  switch (decision.kind) {
    case 'activity.watermark':
      return {
        worktrees: pass.ran && pass.next ? [pass.next] : [],
        changed: pass.changed,
      };
    case 'chatBadges':
      if (!pass.ran) return { status: 'not-found' };
      return { status: pass.changed ? 'recorded' : 'unchanged' };
    case 'git.branch':
    case 'git.pr-status':
    case 'git.split-child-grouping':
    case 'git.split-original-retarget':
      if (!found) return { status: 'not-found', worktree: null };
      return {
        status: pass.changed ? 'recorded' : 'unchanged',
        worktree: pass.next,
      };
    default:
      if (pass.next === null) return { status: 'not-found', worktree: null };
      return {
        status: pass.changed ? 'recorded' : 'unchanged',
        worktree: pass.next,
      };
  }
}

export async function applyWorktreeRowDecision(
  target: WorktreeRecordTarget,
  decision: WorktreeActivityWatermarkDecision,
): Promise<WorktreeActivityRecordOutcome>;
export async function applyWorktreeRowDecision(
  target: WorktreeRecordTarget,
  decision: WorktreeChatBadgesDecision,
): Promise<WorktreeChatBadgesRecordOutcome>;
export async function applyWorktreeRowDecision(
  target: WorktreeRecordTarget,
  decision: WorktreeRecordRowDecision,
): Promise<WorktreeRecordOutcome>;
export async function applyWorktreeRowDecision(
  target: WorktreeRecordTarget,
  decision: WorktreeRowDecision,
): Promise<WorktreeRowDecisionOutcome>;
export async function applyWorktreeRowDecision(
  target: WorktreeRecordTarget,
  decision: WorktreeRowDecision,
): Promise<WorktreeRowDecisionOutcome> {
  return runW5PreEffectUnit('internal.worktree.record', () =>
    applyRowDecision(target, decision),
  );
}

async function applyRowDecision(
  target: WorktreeRecordTarget,
  decision: WorktreeRowDecision,
): Promise<WorktreeRowDecisionOutcome> {
  const pass: RowPass = { ran: false, next: null, changed: false };
  const found = await updateWorkspaceWorktree(
    target.workspaceId,
    target.worktreeId,
    (current) => {
      const next = applyWorktreeRowDecisionTo(current, decision, {
        now: new Date(),
      });
      pass.ran = true;
      pass.next = next;
      pass.changed = next !== null && next !== current;
      return next ?? current;
    },
  );
  return rowOutcome(decision, pass, found);
}

export async function applyWorktreeListDecision(
  workspaceId: string,
  decision: WorktreeAutoDeleteBaselineDecision,
): Promise<WorktreeActivityRecordOutcome>;
export async function applyWorktreeListDecision(
  workspaceId: string,
  decision: WorktreeMergedBaseRetargetDecision,
): Promise<WorktreeBaseRetargetOutcome>;
export async function applyWorktreeListDecision(
  workspaceId: string,
  decision: WorktreeChatBadgesBackfillDecision,
): Promise<WorktreeChatBadgesBackfillOutcome>;
export async function applyWorktreeListDecision(
  workspaceId: string,
  decision: WorktreeListDecision,
): Promise<WorktreeListDecisionOutcome>;
export async function applyWorktreeListDecision(
  workspaceId: string,
  decision: WorktreeListDecision,
): Promise<WorktreeListDecisionOutcome> {
  return runW5PreEffectUnit('internal.worktree.record', () =>
    applyListDecision(workspaceId, decision),
  );
}

async function applyListDecision(
  workspaceId: string,
  decision: WorktreeListDecision,
): Promise<WorktreeListDecisionOutcome> {
  if (decision.kind === 'git.merged-base-retarget') {
    let updates: WorktreeBaseRetargetOutcome['updates'] = [];
    await updateWorkspaceWorktrees(workspaceId, (current) => {
      const plan = planMergedBaseRetarget(current, decision);
      updates = plan.updates.map((update) => ({
        projectId: workspaceId,
        ...update,
      }));
      return plan.worktrees;
    });
    return {
      status: updates.length > 0 ? 'recorded' : 'unchanged',
      updates,
    };
  }
  if (decision.kind === 'chatBadges.backfill') {
    let recordedWorktreeIds: string[] = [];
    await updateWorkspaceWorktrees(workspaceId, (current) => {
      const next = applyWorktreeListDecisionTo(current, decision);
      recordedWorktreeIds = next
        .filter((worktree, index) => worktree !== current[index])
        .map((worktree) => worktree.uuid);
      return next;
    });
    return { recordedWorktreeIds };
  }
  let changed = false;
  const worktrees = await updateWorkspaceWorktrees(workspaceId, (current) => {
    const next = applyWorktreeListDecisionTo(current, decision);
    changed = next !== current;
    return next;
  });
  return { worktrees, changed };
}
