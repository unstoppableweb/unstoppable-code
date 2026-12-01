import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import type { CoreMessage } from '@/lib/agentic-core/types';
import { chatSessionLeftAt, type OwnedChat } from '@/lib/cloud/cloud-service';

/** How long after a move a client may still resend a send it lost. */
const RESEND_WINDOW_MS = 15 * 60 * 1000;

/**
 * For a send to a chat that moved on (a rebuild or a Core continue): Core
 * dedups a request id within one session only, so a resend is first looked up
 * in the session the chat just left (CAN-5481). A lost response's resend
 * follows its send, the newest activity there, so only its newest page is
 * read. A session Core no longer has accepted nothing.
 * A move older than the resend window leaves no read: its sends were answered
 * or given up long ago, and every Core continue moves a chat.
 * shortcut: one session back, within RESEND_WINDOW_MS; a send lost across two
 * moves, or resent later, still runs again; widen if clients retry for longer.
 */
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

/** Core refuses a request id reused for other content; so does its replay. */
export function assertSameResend(accepted: string, resent: string): void {
  if (accepted !== resent)
    throw new CoreApiError(
      409,
      'The clientRequestId was already used for another message',
      'IDEMPOTENCY_CONFLICT',
    );
}

/** The v1 message the session `chat` left accepted under the request id. */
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
