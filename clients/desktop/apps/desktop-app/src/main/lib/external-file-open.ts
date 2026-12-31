import { realpath } from 'node:fs/promises';
import type { OpenExternalFileRequest } from '@canopy/desktop-shared/types';
import { assertWorkflowDataPathReadable } from '../pipeline-editor/workflow-scope-access';
import {
  getAuthorizedFileRoots,
  type AuthorizedFileRoots,
} from './authorized-file-open';
import { assertWritableScope } from './read-only-scope';
import { validateAbsolutePath, validateId } from './validation';

export async function assertExternalFileOpenAllowed(
  request: OpenExternalFileRequest,
): Promise<void> {
  if (request.projectId) assertWritableScope(request.projectId);
  validateAbsolutePath(request.absolutePath, 'absolutePath');
  await assertWorkflowDataPathReadable(
    await realpath(request.absolutePath).catch(() => request.absolutePath),
  );
}

export async function authorizeExternalFileRead(
  request: OpenExternalFileRequest,
): Promise<AuthorizedFileRoots | null> {
  await assertExternalFileOpenAllowed(request);
  const { projectId, worktreeId } = request;
  if (projectId === undefined && worktreeId === undefined) return null;
  if (projectId === undefined || worktreeId === undefined) {
    throw new Error(
      'Invalid file scope: projectId and worktreeId must be provided together',
    );
  }
  validateId(projectId, 'projectId');
  validateId(worktreeId, 'worktreeId');
  return getAuthorizedFileRoots({ projectId, worktreeId }, { images: true });
}
