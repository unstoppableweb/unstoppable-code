import { isCanonicalUuid } from '@/lib/oauth-server/contract';
import { derivedCloudId } from './common';

export function cloudQuestionId(chatId: string, interactionId: string): string {
  return isCanonicalUuid(interactionId)
    ? interactionId
    : derivedCloudId('message', chatId, `question:${interactionId}`);
}
