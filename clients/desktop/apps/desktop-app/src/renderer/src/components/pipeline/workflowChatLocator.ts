import type { WorkflowChatLocator } from '@canopy/desktop-shared/types';
import { loadPipelineDocument } from '@/lib/pipelineDocument';
import { useChatStore } from '@/stores/chatStore';
import {
  findWorkflowDraftReconciliation,
  workflowEditKey,
  type WorkflowEditTarget,
} from '@/lib/workflows/edit-target';
import { selectedOwnerKey } from './pipelineAssistantScope';

function fnv1a(text: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function itemDraftKey(target: WorkflowEditTarget): string {
  const key = workflowEditKey(target);
  return `edit-${fnv1a(key, 0x811c9dc5)}${fnv1a(key, 0x01000193)}`;
}

export function relativeWorkflowPath(
  cwd: string,
  filePath: string,
): string | null {
  const root = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const file = filePath.replace(/\\/g, '/');
  if (!file.startsWith(`${root}/`)) return null;
  const relative = file.slice(root.length + 1);
  return relative.split('/').every((part) => part !== '' && part !== '..')
    ? relative
    : null;
}

export function workflowChatLocatorForEditTarget(
  target: WorkflowEditTarget | undefined,
): WorkflowChatLocator | null {
  if (!target || target.kind !== 'pipeline') return null;
  if (target.sharedRemoteId)
    return { kind: 'shared', remoteId: target.sharedRemoteId };
  if (target.pipelineId === null)
    return { kind: 'draft', draftKey: target.draftKey ?? itemDraftKey(target) };
  if (target.cwd !== undefined && target.filePath !== undefined) {
    const relativePath = relativeWorkflowPath(target.cwd, target.filePath);
    return target.worktree && relativePath !== null
      ? {
          kind: 'project',
          projectId: target.worktree.projectId,
          worktreeId: target.worktree.worktreeId,
          relativePath,
        }
      : { kind: 'draft', draftKey: itemDraftKey(target) };
  }
  if (target.source === 'bundled' || target.source === 'curated')
    return { kind: target.source, pipelineId: target.pipelineId };
  return { kind: 'user', pipelineId: target.pipelineId };
}

export async function resolveWorkflowChatLocatorForEditTarget(
  target: WorkflowEditTarget | undefined,
): Promise<WorkflowChatLocator | null> {
  const locator = workflowChatLocatorForEditTarget(target);
  if (
    target?.kind === 'pipeline' &&
    target.pipelineId !== null &&
    !target.sharedRemoteId &&
    target.cwd !== undefined &&
    target.filePath !== undefined
  ) {
    const worktree =
      target.worktree ?? useChatStore.getState().selectedWorktree;
    return worktreeRootProjectLocator(worktree, target.filePath);
  }
  if (locator?.kind !== 'user' || target?.kind !== 'pipeline') return locator;
  const ownerKey = selectedOwnerKey();
  if (target.source === undefined) {
    const loaded = await loadPipelineDocument({
      pipelineId: locator.pipelineId,
    });
    const source = loaded.data?.info.source;
    if (source === 'bundled' || source === 'curated')
      return { kind: source, pipelineId: locator.pipelineId };
  }
  const pending = findWorkflowDraftReconciliation(
    ownerKey,
    undefined,
    locator.pipelineId,
  );
  return pending === null
    ? locator
    : { kind: 'draft', draftKey: pending.draftKey };
}

async function worktreeRootProjectLocator(
  worktree: { projectId: string; worktreeId: string } | null,
  filePath: string,
): Promise<WorkflowChatLocator> {
  const fileDraft: WorkflowChatLocator = {
    kind: 'draft',
    draftKey: `file-${fnv1a(filePath, 0x811c9dc5)}${fnv1a(filePath, 0x01000193)}`,
  };
  if (worktree === null) return fileDraft;
  return window.api
    .getWorktreePath({
      projectId: worktree.projectId,
      worktreeId: worktree.worktreeId,
    })
    .then(
      (root): WorkflowChatLocator => {
        const relativePath = relativeWorkflowPath(root, filePath);
        return relativePath === null
          ? fileDraft
          : {
              kind: 'project',
              projectId: worktree.projectId,
              worktreeId: worktree.worktreeId,
              relativePath,
            };
      },
      (): WorkflowChatLocator => fileDraft,
    );
}
