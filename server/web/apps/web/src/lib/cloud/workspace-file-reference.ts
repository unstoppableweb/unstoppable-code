import { isUuid } from '@/lib/uuid';

export const WORKSPACE_FILE_REFERENCE_KIND = 'workspace-file';
export const SANDBOX_FILE_REFERENCE_KIND = 'sandbox-file';
export const CLOUD_FILE_REFERENCES_MAX_PER_MESSAGE = 20;

export function workspaceFileReferenceAbsolutePath(fileId: string): string {
  return `workspace-file:${fileId}`;
}

export function parseWorkspaceFileReference(ref: {
  readonly kind?: string;
  readonly absolutePath: string;
}): { fileId: string } | null {
  if (
    ref.kind !== WORKSPACE_FILE_REFERENCE_KIND ||
    !ref.absolutePath.startsWith('workspace-file:')
  )
    return null;
  const fileId = ref.absolutePath.slice('workspace-file:'.length);
  return isUuid(fileId) ? { fileId } : null;
}

/** Preserve first-mentioned order; repeated pills consume only one pin. */
export function workspaceFileReferencesForMessage(
  value: unknown,
): Array<{ kind: 'workspace-file'; workspaceFileId: string }> {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  for (const ref of value) {
    if (
      typeof ref !== 'object' ||
      ref === null ||
      !('absolutePath' in ref) ||
      typeof ref.absolutePath !== 'string'
    )
      continue;
    const parsed = parseWorkspaceFileReference({
      absolutePath: ref.absolutePath,
      ...('kind' in ref && typeof ref.kind === 'string'
        ? { kind: ref.kind }
        : {}),
    });
    if (parsed !== null) ids.add(parsed.fileId);
  }
  if (ids.size > CLOUD_FILE_REFERENCES_MAX_PER_MESSAGE)
    throw new Error('Mention up to 20 workspace files per message.');
  return Array.from(ids, (workspaceFileId) => ({
    kind: WORKSPACE_FILE_REFERENCE_KIND,
    workspaceFileId,
  }));
}
