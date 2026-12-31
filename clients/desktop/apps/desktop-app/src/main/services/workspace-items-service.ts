import type { WorkspaceAttachmentItem } from '@canopy/desktop-shared/types';
import { listAttachments as listCoworkAttachments } from '../lib/standalone-workspace-files';

export async function listWorkEntryAttachments(
  projectId: string,
): Promise<WorkspaceAttachmentItem[]> {
  const attachments = await listCoworkAttachments(projectId);
  return attachments
    .map((meta): WorkspaceAttachmentItem => ({
      filename: meta.filename,
      absolutePath: meta.absolutePath,
      sizeBytes: meta.sizeBytes ?? 0,
      createdAt: meta.createdAt,
    }))
    .sort((a, b): number => b.createdAt.localeCompare(a.createdAt));
}
