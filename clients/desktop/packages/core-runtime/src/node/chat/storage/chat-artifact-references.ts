import { join } from 'node:path';
import {
  artifactRefsOf,
  type PersistedArtifactReference,
} from '@canopy/agent-transcript/lib/visual-ref';
import type { PersistedChatBlock } from '@canopy/agent-transcript/types';

export type StoredArtifactFamily = PersistedArtifactReference['family'];

export interface StoredArtifactLocation {
  family: StoredArtifactFamily;
  directory: string;
  extension: string;
}

const STORED_ARTIFACT_FAMILIES: ReadonlySet<StoredArtifactFamily> =
  new Set<StoredArtifactFamily>(['tool-output', 'visual']);

export function storedArtifactRefsOf(
  block: PersistedChatBlock,
): PersistedArtifactReference[] {
  return artifactRefsOf(block).filter((ref) =>
    STORED_ARTIFACT_FAMILIES.has(ref.family),
  );
}

export function artifactIdsOf(
  block: PersistedChatBlock,
  family: StoredArtifactFamily,
): string[] {
  return storedArtifactRefsOf(block).flatMap((ref) =>
    ref.family === family ? [ref.reference.artifactId] : [],
  );
}

export function storedArtifactBytesOf(block: PersistedChatBlock): number {
  let bytes = 0;
  for (const ref of storedArtifactRefsOf(block))
    bytes += ref.reference.byteLength;
  return bytes;
}

const ARTIFACT_LOCATIONS: Readonly<
  Record<StoredArtifactFamily, { directory: string; extension: string }>
> = {
  'tool-output': { directory: 'tool-output', extension: '.txt' },
  visual: { directory: 'visuals', extension: '.html' },
};

export function storedArtifactLocations(): StoredArtifactLocation[] {
  return Array.from(STORED_ARTIFACT_FAMILIES, (family) => ({
    family,
    ...ARTIFACT_LOCATIONS[family],
  }));
}

export function storedArtifactDirectories(): string[] {
  return storedArtifactLocations().map((location) => location.directory);
}

export function artifactRelativePath(
  chatId: string,
  ref: PersistedArtifactReference,
): string {
  const location = ARTIFACT_LOCATIONS[ref.family];
  return join(
    'transcripts',
    location.directory,
    chatId,
    `${ref.reference.artifactId}${location.extension}`,
  );
}
