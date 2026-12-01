import type { CoreUserContextItem } from '@/lib/agentic-core/types';
import { CLOUD_FILE_REFERENCES_MAX_PER_MESSAGE } from './workspace-file-reference';
import { isUuid } from '@/lib/uuid';

export { CLOUD_FILE_REFERENCES_MAX_PER_MESSAGE } from './workspace-file-reference';
export class CloudChatFileReferenceError extends Error {
  readonly status = 400;
}

export function parseWorkspaceFileReferences(
  value: unknown,
): CoreUserContextItem[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length > CLOUD_FILE_REFERENCES_MAX_PER_MESSAGE
  )
    throw new CloudChatFileReferenceError(
      'Mention up to 20 workspace files per message.',
    );
  const ids = new Set<string>();
  for (const ref of value) {
    if (
      typeof ref !== 'object' ||
      ref === null ||
      Object.keys(ref).length !== 2 ||
      !('kind' in ref) ||
      ref.kind !== 'workspace-file' ||
      !('workspaceFileId' in ref) ||
      typeof ref.workspaceFileId !== 'string' ||
      !isUuid(ref.workspaceFileId)
    )
      throw new CloudChatFileReferenceError('Choose a valid workspace file.');
    ids.add(ref.workspaceFileId);
  }
  return ids.size === 0
    ? undefined
    : Array.from(ids, (fileId) => ({
        kind: 'workspace-file',
        workspaceFile: { fileId },
      }));
}
