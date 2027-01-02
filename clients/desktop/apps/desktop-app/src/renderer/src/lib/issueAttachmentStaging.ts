import type { AttachmentMeta } from '@canopy/desktop-shared/types';
import {
  buildIssueSnapshotMarkdown,
  issueSnapshotFilename,
  issueSnapshotPromptKind,
  type IssueTrackerIssueSummary,
} from '@canopy/protocol/issue-trackers';
import {
  importChatAttachments,
  type AttachmentImportTarget,
} from '@/lib/chatAttachments';

export async function stageIssueAttachment(
  target: AttachmentImportTarget,
  issue: IssueTrackerIssueSummary,
  addPending: (attachments: AttachmentMeta[]) => void | Promise<void>,
): Promise<readonly string[]> {
  const imported = await importChatAttachments(
    target,
    [],
    [
      {
        filename: issueSnapshotFilename(issue),
        data: new TextEncoder().encode(buildIssueSnapshotMarkdown(issue)),
      },
    ],
  );
  const promptKind = issueSnapshotPromptKind(issue.providerId);
  await addPending(
    imported.map((attachment) => ({ ...attachment, promptKind })),
  );
  return imported.map((attachment) => attachment.absolutePath);
}
