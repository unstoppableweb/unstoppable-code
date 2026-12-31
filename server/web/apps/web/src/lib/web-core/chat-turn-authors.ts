import 'server-only';
import { CORE_CHAT_TURN_AUTHOR_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import { isUuid } from '@/lib/uuid';
import {
  defineWebCoreOperation,
  refuse,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';

const get = defineWebCoreOperation(
  'core.chat.turn.authors.get',
  CORE_CHAT_TURN_AUTHOR_QUERY_DEFINITIONS['core.chat.turn.authors.get'],
  async ({ session, params }) => {
    const [{ resolveCloudChatAccess }, { getCloudChatTurnAuthors }] =
      await Promise.all([
        import('@/lib/cloud/cloud-chat-access'),
        import('@/lib/cloud/cloud-chat-turn-authors'),
      ]);
    const access = isUuid(params.chatId)
      ? await resolveCloudChatAccess(session.user, params.chatId)
      : null;
    if (!access?.actor.capabilities.includes('VIEW'))
      throw refuse('not_found', 'The chat was not found.');
    return {
      authors: await getCloudChatTurnAuthors(access.chat.chatId, [
        ...new Set(params.clientRequestIds),
      ]),
    };
  },
);

export const WEB_CORE_CHAT_TURN_AUTHOR_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = { 'core.chat.turn.authors.get': get };
