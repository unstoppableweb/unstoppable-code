import 'server-only';
import { CORE_MEMORY_QUERY_DEFINITIONS as Q } from '@canopy/protocol/canopy-core';
import {
  CLOUD_CHAT_HISTORY_REFUSAL,
  searchCloudChats,
  readCloudChatExcerpt,
} from '@/lib/memory-sync/cloud-chat-history';
import { defineWebCoreOperation, refuse, WebCoreError } from './operations';

async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof WebCoreError) throw error;
    throw refuse('unavailable', 'Cloud chat history is unavailable.', {
      code: 'core.memory.policyUnavailable',
    });
  }
}
// No availability predicate: the standing refusal withholds both operations
// from every session, and the dispatchers answer it before any predicate, the
// memory read admission included, can read the calling chat (CAN-5640).
export const WEB_CORE_CHAT_HISTORY_OPERATIONS = {
  'core.memory.chats.search': defineWebCoreOperation(
    'core.memory.chats.search',
    Q['core.memory.chats.search'],
    ({ session, params }) => guarded(() => searchCloudChats(session, params)),
    undefined,
    { refusal: CLOUD_CHAT_HISTORY_REFUSAL },
  ),
  'core.memory.chats.excerpt': defineWebCoreOperation(
    'core.memory.chats.excerpt',
    Q['core.memory.chats.excerpt'],
    ({ session, params }) =>
      guarded(() =>
        readCloudChatExcerpt(session, params.scope, params.matchId),
      ),
    undefined,
    { refusal: CLOUD_CHAT_HISTORY_REFUSAL },
  ),
};
