/**
 * Keep running for a cloud chat's background work (CAN-5280, security B1):
 * moves the no-user-activity cap Core stops the work at. Core resolves the
 * session from the chat and decides whether anything can be extended.
 */
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import {
  BACKGROUND_WORK_NOT_EXTENDABLE,
  type CloudBackgroundWork,
} from './background-work-wire';
import { CloudNotFoundError } from './cloud-errors';
import type { OwnedChat } from './cloud-service';

export type CloudBackgroundWorkExtendResult =
  | { readonly kind: 'extended'; readonly backgroundWork: CloudBackgroundWork }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'not-extendable' };

type ChatSessionTarget = Pick<
  OwnedChat,
  'accountId' | 'coreAgentSessionId' | 'chatId'
>;

export async function extendChatBackgroundWork(
  chat: ChatSessionTarget,
): Promise<CloudBackgroundWorkExtendResult> {
  if (chat.coreAgentSessionId === '') {
    throw new CloudNotFoundError(`cloud chat ${chat.chatId} has no session`);
  }
  try {
    return {
      kind: 'extended',
      backgroundWork: await getCoreFacade().extendBackgroundWork(
        chat.accountId,
        chat.coreAgentSessionId,
      ),
    };
  } catch (error) {
    if (error instanceof CoreApiError) {
      if (error.status === 404) return { kind: 'not-found' };
      if (error.status === 409 && error.code === BACKGROUND_WORK_NOT_EXTENDABLE)
        return { kind: 'not-extendable' };
    }
    throw error;
  }
}
