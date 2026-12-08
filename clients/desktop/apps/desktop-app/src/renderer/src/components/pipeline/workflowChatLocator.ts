// Which workflow assistant chat an edit view's item has (phase 01g2).

import type { WorkflowChatLocator } from '@canopy/desktop-shared/types';
import { loadPipelineDocument } from '@/lib/pipelineDocument';
import { useChatStore } from '@/stores/chatStore';
import {
  findWorkflowDraftReconciliation,
  workflowEditKey,
  type WorkflowEditTarget,
} from '@/lib/workflows/edit-target';
import { selectedOwnerKey } from './pipelineAssistantScope';

/** FNV-1a over UTF-16 code units, as 8 lowercase hex digits. */
function fnv1a(text: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * A draft key for an item no other locator can name, stable for the item:
 * lowercase alphanumeric with hyphens, as main requires.
 */
function itemDraftKey(target: WorkflowEditTarget): string {
  const key = workflowEditKey(target);
  return `edit-${fnv1a(key, 0x811c9dc5)}${fnv1a(key, 0x01000193)}`;
}

/** The project-relative path of a file inside `cwd`, or null. */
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

/**
 * The locator of the workflow or draft an edit view shows, or null for an
 * item with no assistant (an automation). A project workflow is one opened by
 * its checkout and file, as its document loads; one whose worktree is not
 * known, or whose file is outside its checkout, gets a draft scope keyed by
 * the item itself. A bare id with no source is a user workflow here; see
 * {@link resolveWorkflowChatLocatorForEditTarget}.
 */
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

/**
 * {@link workflowChatLocatorForEditTarget}, with the source of a stored
 * workflow opened by its bare id (an agent's artifact link, a run's
 * definition link) read as its document is: by the stored catalogs, so a
 * bundled or curated workflow gets its own scope rather than a user one.
 */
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
    // An opener that doesn't know the checkout's worktree (a related-item
    // link, a dialog) opened it from the selected one; the root check below
    // keeps a file outside it on its own file-keyed scope.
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
  // A staged save has a saved document, but its chat still belongs to the
  // draft until main commits promotion. Resolving the user locator early
  // would create a second scope and prevent that promotion.
  const pending = findWorkflowDraftReconciliation(
    ownerKey,
    undefined,
    locator.pipelineId,
  );
  return pending === null
    ? locator
    : { kind: 'draft', draftKey: pending.draftKey };
}

/**
 * A project workflow keyed by its path from the worktree root, not from the
 * repository checkout it opened in: in a multi-repository worktree two
 * repositories can hold a workflow at the same checkout-relative path. A
 * worktree whose root can't be read gets a draft scope keyed by the file.
 */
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
