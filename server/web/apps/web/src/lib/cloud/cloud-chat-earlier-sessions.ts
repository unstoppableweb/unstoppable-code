import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import type { CoreMessage } from '@/lib/agentic-core/types';
import { chatSessionLeftAt, type OwnedChat } from '@/lib/cloud/cloud-service';

const RESEND_WINDOW_MS = 15 * 60 * 1000;

export async function inReplacedSession<T>(
  chat: OwnedChat,
  find: (replaced: OwnedChat) => Promise<T | null>,
): Promise<T | null> {
  const replaced = chat.continuedFromCoreSessionId;
  if (replaced == null) return null;
  const leftAt = await chatSessionLeftAt(chat, replaced);
  if (leftAt !== null && Date.now() - leftAt.getTime() > RESEND_WINDOW_MS)
    return null;
  try {
    return await find({ ...chat, coreAgentSessionId: replaced });
  } catch (error) {
    if (error instanceof CoreApiError && error.status === 404) return null;
    throw error;
  }
}

export function assertSameResend(accepted: string, resent: string): void {
  if (accepted !== resent)
    throw new CoreApiError(
      409,
      'The clientRequestId was already used for another message',
      'IDEMPOTENCY_CONFLICT',
    );
}

export async function acceptedMessageInEarlierSession(
  chat: OwnedChat,
  clientRequestId: string,
  text: string,
): Promise<CoreMessage | null> {
  const found = await inReplacedSession(
    chat,
    async (replaced) =>
      (
        await getCoreFacade().listMessages(
          replaced.accountId,
          replaced.coreAgentSessionId,
          { direction: 'backward', limit: 100 },
        )
      ).find((message) => message.clientRequestId === clientRequestId) ?? null,
  );
  if (found !== null) assertSameResend(found.text, text);
  return found;
}
