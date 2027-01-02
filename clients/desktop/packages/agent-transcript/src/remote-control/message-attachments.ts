import { mediaTypeForAttachmentFilename } from '@canopy/protocol/cloud-attachments';
import type { RemoteControlChatMessageAttachment } from '@canopy/protocol/remote-control/shell';

const FALLBACK_MEDIA_TYPE = 'application/octet-stream';

function fnv1a32(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function basenameOf(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  const separator = Math.max(
    trimmed.lastIndexOf('/'),
    trimmed.lastIndexOf('\\'),
  );
  return separator === -1 ? trimmed : trimmed.slice(separator + 1);
}

export function remoteControlChatAttachmentIdForPath(path: string): string {
  return `path-${fnv1a32(path)}`;
}

export function remoteControlChatMessageAttachmentsFromPaths(
  paths: readonly string[],
): RemoteControlChatMessageAttachment[] {
  return remoteControlChatAttachmentPaths(paths).map((path) => {
    const filename = basenameOf(path) || 'attachment';
    return {
      attachmentId: remoteControlChatAttachmentIdForPath(path),
      filename,
      mediaType:
        mediaTypeForAttachmentFilename(filename) ?? FALLBACK_MEDIA_TYPE,
    };
  });
}

export function remoteControlChatAttachmentPaths(
  paths: readonly string[],
): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const path of paths) {
    if (
      typeof path !== 'string' ||
      path.trim().length === 0 ||
      seen.has(path)
    ) {
      continue;
    }
    seen.add(path);
    normalized.push(path);
  }
  return normalized;
}
