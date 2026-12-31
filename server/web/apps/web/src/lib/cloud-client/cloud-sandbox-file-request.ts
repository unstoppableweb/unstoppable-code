import type { CanopyClient, QueryMap } from '@canopy/app-core';
import {
  classifyCloudFileRootId,
  cloudSandboxRootRelativePath,
  cloudSandboxWorkspacePath,
  innermostCloudSandboxRoot,
} from '@canopy/protocol/cloud-session';
import { parseDeliverableLocator } from './cloud-deliverables';
import { chatlessSandboxError } from '@/lib/canopy-client/cloud-file-errors';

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
