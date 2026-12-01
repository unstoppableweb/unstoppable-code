import type { CanopyClient, QueryMap } from '@canopy/app-core';
import {
  classifyCloudFileRootId,
  cloudSandboxRootRelativePath,
  cloudSandboxWorkspacePath,
  innermostCloudSandboxRoot,
} from '@canopy/protocol/cloud-session';
import { parseDeliverableLocator } from './cloud-deliverables';
import { chatlessSandboxError } from '@/lib/canopy-client/cloud-file-errors';

/**
 * Resolve a retained file request before a document or download transport reads
 * the chat embedded in its root. Only repository roots can change chat without
 * changing sandbox identity; Cowork, attachments and saved locators stay pinned.
 * Listing roots is local and never probes or wakes a sandbox.
 */
export async function resolveCloudSandboxFileRequest<
  T extends QueryMap['file.read']['args'],
>(client: CanopyClient | undefined, request: T): Promise<T> {
  const root = classifyCloudFileRootId(request.fileRootLocalId ?? '');
  const capabilities =
    client?.capabilitiesFor?.(request.worktreeId) ?? client?.capabilities;
  if (
    root?.kind !== 'sandbox' ||
    capabilities?.worktreeIdPresentation !== 'branch' ||
    parseDeliverableLocator(request.relativePath) !== null
  )
    return request;
  if (root.worktreeLocalId !== request.worktreeId)
    throw new Error('cloud: file root worktree mismatch');
  if (client === undefined) return request;
  const roots = await client.query('file.roots', {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
  });
  const sandboxRoots = roots
    .map((candidate) => candidate.fileRootLocalId)
    .filter((rootId) => {
      const parsed = classifyCloudFileRootId(rootId);
      return (
        parsed?.kind === 'sandbox' &&
        parsed.worktreeLocalId === request.worktreeId
      );
    });
  const requestRoot = request.fileRootLocalId ?? '';
  const fileRootId = root.fileRoot?.fileRootId;
  // A repository root (CAN-6093 A2) keeps its own root while it is listed;
  // otherwise the request's workspace path lands on the root that holds it
  // (the one workspace root when the roots fell back).
  const same =
    fileRootId === undefined
      ? undefined
      : sandboxRoots.find(
          (rootId) =>
            classifyCloudFileRootId(rootId)?.fileRoot?.fileRootId ===
            fileRootId,
        );
  const workspacePath = cloudSandboxWorkspacePath(
    requestRoot,
    request.relativePath,
  );
  const holder = same ?? innermostCloudSandboxRoot(sandboxRoots, workspacePath);
  const relativePath =
    same !== undefined
      ? request.relativePath
      : holder === undefined
        ? null
        : cloudSandboxRootRelativePath(holder, workspacePath);
  const resolved =
    holder === undefined ? null : classifyCloudFileRootId(holder);
  if (
    holder === undefined ||
    relativePath === null ||
    resolved?.kind !== 'sandbox' ||
    resolved.chatId === null
  )
    throw chatlessSandboxError();
  return { ...request, fileRootLocalId: holder, relativePath };
}

/**
 * The chat and workspace path the REST download route takes for a resolved
 * sandbox request: a repository root's path sits under its mount (A2).
 */
export function cloudSandboxDownloadTarget(request: {
  readonly fileRootLocalId?: string;
  readonly relativePath: string;
}): { readonly chatId: string; readonly relativePath: string } {
  const rootId = request.fileRootLocalId ?? '';
  const root = classifyCloudFileRootId(rootId);
  if (root?.kind !== 'sandbox' || root.chatId === null)
    throw new Error('Start a chat in this worktree first.');
  return {
    chatId: root.chatId,
    relativePath: cloudSandboxWorkspacePath(rootId, request.relativePath),
  };
}
