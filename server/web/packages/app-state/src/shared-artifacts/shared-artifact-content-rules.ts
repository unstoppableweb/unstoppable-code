import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import {
  isSharedArtifactMediaTypeForKind,
  type SharedArtifactMediaType,
  SHARED_ARTIFACT_ALL_MEDIA_TYPES,
} from '@canopy/protocol/shared-artifacts';

function isKnownMediaType(value: string): value is SharedArtifactMediaType {
  return SHARED_ARTIFACT_ALL_MEDIA_TYPES.some((type) => type === value);
}

export function resolveSharedArtifactMediaType(
  artifact: Pick<SharedArtifact, 'kind' | 'mediaType'>,
  header: string | null,
): SharedArtifactMediaType {
  if (header === null) return artifact.mediaType;
  const normalized = header.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (
    isKnownMediaType(normalized) &&
    isSharedArtifactMediaTypeForKind(artifact.kind, normalized)
  ) {
    return normalized;
  }
  return artifact.mediaType;
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

export async function sharedArtifactSha256(
  bytes: Uint8Array,
): Promise<string | null> {
  const subtle =
    typeof globalThis.crypto === 'object' ? globalThis.crypto.subtle : null;
  if (!subtle) return null;
  try {
    return toHex(await subtle.digest('SHA-256', new Uint8Array(bytes)));
  } catch {
    return null;
  }
}
