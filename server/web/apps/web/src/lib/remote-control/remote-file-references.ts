import type { RemoteControlChatFileReference } from '@canopy/protocol/remote-control/shell';
import type { SerializedFileReference } from '@canopy/ui-rich/types';

export function remoteFileReferencesForMessage(
  references: readonly SerializedFileReference[],
): RemoteControlChatFileReference[] {
  return references.map((reference) => ({
    displayPath: reference.displayPath,
    referenceId: reference.absolutePath,
    ...(reference.repoName !== undefined
      ? { repoName: reference.repoName }
      : {}),
    ...(reference.kind !== undefined ? { kind: reference.kind } : {}),
    ...(reference.textStart !== undefined
      ? { textStart: reference.textStart }
      : {}),
  }));
}

export function cloudFileReferencesForMessage(
  references: readonly SerializedFileReference[],
): Array<SerializedFileReference & RemoteControlChatFileReference> {
  return references.map((reference) => ({
    ...reference,
    referenceId: reference.absolutePath,
  }));
}

export function cloudFileReferencesForEditor(
  value: unknown,
): SerializedFileReference[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((reference: unknown): SerializedFileReference[] => {
    if (
      typeof reference !== 'object' ||
      reference === null ||
      !('displayPath' in reference) ||
      typeof reference.displayPath !== 'string'
    )
      return [];
    const absolutePath =
      'absolutePath' in reference && typeof reference.absolutePath === 'string'
        ? reference.absolutePath
        : 'referenceId' in reference &&
            typeof reference.referenceId === 'string'
          ? reference.referenceId
          : undefined;
    if (absolutePath === undefined) return [];
    return [
      {
        displayPath: reference.displayPath,
        absolutePath,
        ...('repoName' in reference && typeof reference.repoName === 'string'
          ? { repoName: reference.repoName }
          : {}),
        ...('kind' in reference && typeof reference.kind === 'string'
          ? { kind: reference.kind }
          : {}),
        ...('textStart' in reference && typeof reference.textStart === 'number'
          ? { textStart: reference.textStart }
          : {}),
      },
    ];
  });
}
