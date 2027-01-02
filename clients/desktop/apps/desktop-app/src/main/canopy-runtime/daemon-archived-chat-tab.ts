import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import type { CanopyQueryParams } from '@canopy/protocol/canopy-core';
import {
  archivedTabForDisplay,
  readChatArchiveOnDaemon,
} from './daemon-chat-archive-route';

export async function readArchivedChatTabOnDaemon(
  params: CanopyQueryParams<'core.chat.archive.get'>,
): Promise<PersistedChatTab> {
  let reply: Awaited<ReturnType<typeof readChatArchiveOnDaemon>>;
  try {
    reply = await readChatArchiveOnDaemon(params);
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.payload.kind === 'not_found'
    )
      throw new Error('Archived chat not found');
    throw error;
  }
  const tab = archivedTabForDisplay(reply.tab);
  if (!tab) throw new Error('Archived chat could not be read');
  return tab;
}
