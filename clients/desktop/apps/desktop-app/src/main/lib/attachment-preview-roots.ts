import {
  resolveAttachmentPreviewRoots,
  type AttachmentPreviewRoot,
} from './agent-attachments';
import { getFileBrowserRoots } from './file-browser-roots';

/**
 * The folders a paired phone's attachment preview may read from (PM 262,
 * CAN-8364): a worktree scope's attachments folder, and only while the
 * file-browser roots that its scoped `file:read-content` reads through list
 * it as that scope's attachments root (the same call, with the same
 * visibility rule and workspace config read). So a preview never reaches a
 * folder that read does not. None for a Bot, the Orchestrator or a Cowork
 * Work Entry. A failure to list the roots throws, and the preview refuses.
 */
export async function listAttachmentPreviewRoots(
  projectId: string,
  worktreeId: string,
): Promise<AttachmentPreviewRoot[]> {
  const roots = resolveAttachmentPreviewRoots(projectId, worktreeId);
  if (roots.length === 0) return roots;
  const listed = new Set(
    (await getFileBrowserRoots(projectId, worktreeId)).roots
      .filter((root) => root.rootKind === 'attachments')
      .map((root) => root.absolutePath),
  );
  return roots.filter((root) => listed.has(root.root));
}
