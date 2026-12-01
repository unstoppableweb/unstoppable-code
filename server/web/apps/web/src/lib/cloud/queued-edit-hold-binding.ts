import type { OwnedChat } from '@/lib/cloud/cloud-service';
import { readTurnBoundSessionId } from '@/lib/cloud/cloud-worktree-chat-continuation';

export function queuedEditHoldBindingError(
  request: Request,
  chat: OwnedChat,
): Response | undefined {
  const bound = readTurnBoundSessionId(request.headers);
  if (bound === undefined || bound === null)
    return Response.json(
      { error: 'bound conversation session is required' },
      { status: 400 },
    );
  if (bound !== chat.coreAgentSessionId)
    return Response.json(
      {
        error: {
          code: 'conversation_session_rebound',
          message: 'The conversation session changed.',
        },
        sessionRebound: {
          fromSessionId: bound,
          toSessionId: chat.coreAgentSessionId,
        },
      },
      { status: 409 },
    );
  return undefined;
}
