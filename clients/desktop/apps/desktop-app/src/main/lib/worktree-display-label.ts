import { IPC_CHANNELS, type WorktreeData } from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  canGenerateWorktreeLabel,
  evaluateGeneratedWorktreeLabel,
  type GeneratedWorktreeLabelCandidate,
} from '@canopy/protocol/worktree-display-labels';
import { isDefaultWorktreeBranchName } from '@canopy/desktop-shared/lib/default-worktree-branch';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { sendToAllWindows } from './window-send';
import { readWorkspaceWorktrees } from './workspace-persistence';
import { isCoworkWorkspace } from './workspace-registry';
import { recordGeneratedWorktreeLabel } from './worktree-repair';

export interface WorktreeDisplayLabelContext {
  request?: { provisionalLabel?: string };
  worktreeContext?: string;
}

function describeWorktree(worktree: WorktreeData): string {
  const lines = isDefaultWorktreeBranchName(
    worktree.branchName,
    worktreeNameOf(worktree),
  )
    ? []
    : [`Branch: ${worktree.branchName}`];
  for (const repo of worktree.lastKnownPrStatus?.repos ?? []) {
    if (!repo.status) continue;
    lines.push(
      `Pull request in ${repo.repoName}: #${repo.status.prNumber} ${repo.status.title}`,
    );
  }
  return lines.join('\n');
}

export async function readWorktreeDisplayLabelContext(
  projectId: string,
  worktreeId: string,
): Promise<WorktreeDisplayLabelContext> {
  if (isBotProjectId(projectId) || isCoworkWorkspace(projectId)) {
    return {};
  }
  const worktrees = await readWorkspaceWorktrees(projectId).catch(
    (): WorktreeData[] => [],
  );
  const worktree = worktrees.find((row) => row.uuid === worktreeId);
  if (!worktree) return {};
  const worktreeContext = describeWorktree(worktree);
  const context: WorktreeDisplayLabelContext = worktreeContext
    ? { worktreeContext }
    : {};
  if (!canGenerateWorktreeLabel(worktree)) return context;
  return {
    ...context,
    request:
      worktree.labelSource === 'generated' && worktree.label
        ? { provisionalLabel: worktree.label }
        : {},
  };
}

export interface GeneratedDisplayLabelInput {
  projectId: string;
  worktreeId: string;
  candidate: GeneratedWorktreeLabelCandidate | null;
  evidence: string;
  observabilityTaskKey?: string;
}

export async function applyGeneratedDisplayLabel(
  input: GeneratedDisplayLabelInput,
): Promise<void> {
  if (!input.candidate) return;
  const verdict = evaluateGeneratedWorktreeLabel(
    input.candidate,
    input.evidence,
  );
  if (input.observabilityTaskKey) {
    getExecutionObservabilityIngest().appendTranscriptRecord(
      input.observabilityTaskKey,
      {
        type: 'canopy_helper_diagnostic',
        helper: 'worktree_display_label',
        level: verdict.kind === 'accepted' ? 'info' : 'warning',
        message:
          verdict.kind === 'accepted'
            ? 'Generated display label accepted'
            : `Generated display label rejected: ${verdict.reason}`,
        clarity: input.candidate.clarity,
        timestamp: new Date().toISOString(),
      },
    );
  }
  if (verdict.kind !== 'accepted') return;
  const outcome = await recordGeneratedWorktreeLabel({
    workspaceId: input.projectId,
    worktreeId: input.worktreeId,
    label: verdict.label,
    provisional: verdict.provisional,
  });
  if (outcome.status === 'recorded' && outcome.worktree) {
    sendToAllWindows(IPC_CHANNELS.workspaceWorktreesUpdated, {
      workspaceId: input.projectId,
      worktree: outcome.worktree,
    });
  }
}
