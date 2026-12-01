import type { RemoteControlChatPart } from '@canopy/protocol/remote-control/shell';
import type { CloudCoreArtifact } from '@/lib/cloud/core-wire';
import { isUuid } from '@/lib/uuid';

/**
 * Fold one core artifact (SSE frame or message-embedded DTO — both already
 * resolved by the wire boundary) into an `attachment` chat part. Shared with
 * the snapshot projection so live and hydrated artifacts render identically.
 */
export function coreArtifactToAttachmentPart(
  artifact: CloudCoreArtifact,
): RemoteControlChatPart {
  const { name, content } = artifact.file;
  const header =
    artifact.label === name ? artifact.label : `${artifact.label} (${name})`;
  return {
    kind: 'attachment',
    data: {
      // `text` is what the shared ChatPartView renders in its collapsible
      // block; keep the resolved artifact alongside for richer consumers.
      text: content ? `${header}\n\n${content}` : header,
      label: artifact.label,
      artifact,
      ...(deliverableMetadata(artifact) === undefined
        ? {}
        : { deliverable: deliverableMetadata(artifact) }),
    },
  };
}

interface DeliverableMetadata {
  readonly deliverableId: string;
  readonly filename: string;
  readonly sizeBytes: number;
  readonly mediaType: string;
  readonly contentSha256: string;
}

function deliverableMetadata(
  artifact: CloudCoreArtifact,
): DeliverableMetadata | undefined {
  if (artifact.kind !== 'deliverable' || artifact.metadata === undefined) {
    return undefined;
  }
  const { deliverableId, filename, sizeBytes, mediaType, contentSha256 } =
    artifact.metadata;
  if (
    typeof deliverableId !== 'string' ||
    !isUuid(deliverableId) ||
    typeof filename !== 'string' ||
    filename.length === 0 ||
    typeof sizeBytes !== 'number' ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 0 ||
    typeof mediaType !== 'string' ||
    mediaType.length === 0 ||
    typeof contentSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(contentSha256)
  ) {
    return undefined;
  }
  return { deliverableId, filename, sizeBytes, mediaType, contentSha256 };
}
