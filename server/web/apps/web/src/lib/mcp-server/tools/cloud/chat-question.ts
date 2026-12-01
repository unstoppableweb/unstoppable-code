import { isCanonicalUuid } from '@/lib/oauth-server/contract';
import { derivedCloudId } from './common';

/** Keep interaction UUIDs intact and project opaque interaction keys safely. */
export function cloudQuestionId(chatId: string, interactionId: string): string {
  return isCanonicalUuid(interactionId)
    ? interactionId
    : derivedCloudId('message', chatId, `question:${interactionId}`);
}
