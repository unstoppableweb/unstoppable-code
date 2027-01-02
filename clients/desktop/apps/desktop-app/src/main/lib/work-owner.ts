import { CODE_REVIEW_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import { isRetiredPlanChatScope } from '@canopy/desktop-shared/lib/retired-chat-scopes';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  resolveBackgroundTargetContext,
  resolveBackgroundWorkspaceTarget,
} from '../services/background-execution-context';
import { getCodeReviewTarget } from './code-review-registry';
import { logMainProcessWarn } from './main-process-logging';

export type WorkOwnerOrganization =
  | { kind: 'organization'; organizationId: string }
  | { kind: 'none' }
  | { kind: 'unknown' };

export interface WorkOwnerTarget {
  projectId: string;
  worktreeId: string;
}

async function resolveRealTarget(
  target: WorkOwnerTarget,
): Promise<WorkOwnerTarget | null> {
  if (isRetiredPlanChatScope(target.projectId)) return null;
  if (target.projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
    return getCodeReviewTarget(target.worktreeId);
  }
  return target;
}

export function workOwnerContextForSelection(
  selectedOrganization: string | null,
): () => Promise<WorkspaceContext | null> {
  return () =>
    Promise.resolve(
      selectedOrganization
        ? { kind: 'organization', organizationId: selectedOrganization }
        : null,
    );
}

export const ambientWorkOwnerContext = workOwnerContextForSelection(null);

export async function resolveWorkOwnerOrganization(
  target: WorkOwnerTarget,
  getContext: () => Promise<WorkspaceContext | null>,
): Promise<WorkOwnerOrganization> {
  try {
    if (isBotProjectId(target.projectId)) return { kind: 'none' };
    const resolvedTarget = await resolveRealTarget(target);
    if (!resolvedTarget) return { kind: 'unknown' };
    if (isBotProjectId(resolvedTarget.projectId)) {
      return { kind: 'none' };
    }

    const workspaceTarget = await resolveBackgroundWorkspaceTarget(
      resolvedTarget.projectId,
      resolvedTarget.worktreeId,
    );
    if (workspaceTarget.workspaceOwner.kind === 'organization') {
      return {
        kind: 'organization',
        organizationId: workspaceTarget.workspaceOwner.organizationId,
      };
    }
    if (workspaceTarget.workspaceType === 'cowork') return { kind: 'none' };
    if (!workspaceTarget.linkedPersonalCandidate) return { kind: 'none' };

    const context = await getContext();
    if (context?.kind !== 'organization') return { kind: 'none' };
    const { matches } = await resolveBackgroundTargetContext(
      resolvedTarget,
      context,
      workspaceTarget,
    );
    return matches
      ? { kind: 'organization', organizationId: context.organizationId }
      : { kind: 'none' };
  } catch (error) {
    logMainProcessWarn(
      '[work-owner] owner resolution failed; treating authority as unknown',
      error,
    );
    return { kind: 'unknown' };
  }
}
