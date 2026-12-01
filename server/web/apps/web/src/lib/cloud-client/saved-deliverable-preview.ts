import type { CanopyClient } from '@canopy/app-core';
import type { RemoteControlFileReadPayload } from '@canopy/protocol/remote-control/shell';
import { cloudExternalIdOf } from './cloud-snapshot';
import {
  fetchChatDeliverableFiles,
  parseDeliverableLocator,
  type CloudDeliverableFile,
} from './cloud-deliverables';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';

/** Resolve the immutable saved identity only after validating the selected scope. */
export async function resolveSavedDeliverableMetadata(
  client: CanopyClient,
  request: RemoteControlFileReadPayload,
  signal: AbortSignal,
  webCore: WebCoreConnection | null = null,
): Promise<CloudDeliverableFile> {
  signal.throwIfAborted();
  const locator = parseDeliverableLocator(request.relativePath);
  if (locator === null) throw new Error('Saved file is unavailable.');
  const snapshot = await client.query('session.snapshot', {
    workspaceLocalId: request.projectId,
    worktreeLocalId: request.worktreeId,
  });
  signal.throwIfAborted();
  const member = snapshot.chatSummaries.some(
    (chat) =>
      cloudExternalIdOf(chat.chatId) === locator.chatId &&
      chat.workspaceLocalId === request.projectId &&
      chat.worktreeLocalId === request.worktreeId,
  );
  if (!member) throw new Error('Saved file is unavailable.');
  const files = await fetchChatDeliverableFiles(locator.chatId, {
    strict: true,
    signal,
    webCore,
  });
  signal.throwIfAborted();
  const file = files.find(
    (candidate) =>
      candidate.chatId === locator.chatId &&
      candidate.deliverableId === locator.deliverableId &&
      candidate.filename === locator.filename,
  );
  if (file === undefined) throw new Error('Saved file is unavailable.');
  return file;
}
