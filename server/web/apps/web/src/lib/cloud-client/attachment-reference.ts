import type { RemoteControlChatCloudAttachmentRef } from '@canopy/protocol/remote-control/shell';
import { isUuid } from '@/lib/uuid';
import { listCloudAttachments } from './cloud-attachments';

export const CLOUD_ATTACHMENT_REFERENCE_KIND = 'cloud-attachment';

export function cloudAttachmentReferenceAbsolutePath(
  attachmentId: string,
): string {
  return `cloud-attachment:${attachmentId}`;
}

function attachmentIdForReference(ref: unknown): string | null {
  const prefix = 'cloud-attachment:';
  if (
    typeof ref !== 'object' ||
    ref === null ||
    !('kind' in ref) ||
    ref.kind !== CLOUD_ATTACHMENT_REFERENCE_KIND ||
    !('absolutePath' in ref) ||
    typeof ref.absolutePath !== 'string' ||
    !ref.absolutePath.startsWith(prefix)
  )
    return null;
  const id = ref.absolutePath.slice(prefix.length);
  return isUuid(id) ? id : null;
}

/** Unfinished uploads reserve a slot; ready uploads and mentions share one ID set. */
export function countComposerCloudAttachments(
  pending: readonly { readonly uploaded?: { readonly attachmentId: string } }[],
  references: readonly unknown[],
): number {
  const ids = new Set<string>();
  for (const reference of references) {
    const id = attachmentIdForReference(reference);
    if (id !== null) ids.add(id);
  }
  let unfinished = 0;
  for (const attachment of pending) {
    if (attachment.uploaded === undefined) unfinished += 1;
    else ids.add(attachment.uploaded.attachmentId);
  }
  return ids.size + unfinished;
}

/** Resolve persisted mention pills against this chat's current attachment inventory. */
export async function resolveCloudAttachmentReferences(
  chatId: string,
  value: unknown,
): Promise<readonly RemoteControlChatCloudAttachmentRef[]> {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  const references: readonly unknown[] = value;
  for (const ref of references) {
    if (
      typeof ref !== 'object' ||
      ref === null ||
      !('kind' in ref) ||
      ref.kind !== CLOUD_ATTACHMENT_REFERENCE_KIND
    )
      continue;
    const id = attachmentIdForReference(ref);
    if (id === null)
      throw new Error(
        "Couldn't use this attachment mention. Remove it and mention the attachment again.",
      );
    ids.add(id);
  }
  if (ids.size === 0) return [];
  const rows = await listCloudAttachments({ chatId });
  const byId = new Map(rows.map((row) => [row.attachmentId, row]));
  return Array.from(ids, (id) => {
    const row = byId.get(id);
    if (row === undefined)
      throw new Error(
        "Couldn't find a mentioned attachment. Remove its mention or attach the file again.",
      );
    return row;
  });
}
