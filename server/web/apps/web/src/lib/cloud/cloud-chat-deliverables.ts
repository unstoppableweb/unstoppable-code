import {
  CoreApiError,
  getCoreFacade,
  type CoreFacade,
} from '@/lib/agentic-core/core-facade';
import type { CoreDeliverablePage } from '@/lib/agentic-core/types';
import { getOwnedChat } from '@/lib/cloud/cloud-service';

export class CloudChatDeliverableError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'CloudChatDeliverableError';
  }
}

export async function listCloudChatDeliverables(args: {
  userId: number;
  chatId: string;
  limit?: number;
  cursor?: string;
  signal?: AbortSignal;
  core?: CoreFacade;
}): Promise<CoreDeliverablePage> {
  const chat = await getOwnedChat(args.userId, args.chatId);
  if (chat === null) throw new CloudChatDeliverableError(404, 'chat not found');
  return (args.core ?? getCoreFacade()).listSessionDeliverables(
    chat.accountId,
    chat.coreAgentSessionId,
    {
      ...(args.limit === undefined ? {} : { limit: args.limit }),
      ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
      ...(args.signal === undefined ? {} : { signal: args.signal }),
    },
  );
}

export async function downloadCloudChatDeliverable(args: {
  userId: number;
  chatId: string;
  deliverableId: string;
  signal?: AbortSignal;
  core?: CoreFacade;
}): Promise<Response> {
  const chat = await getOwnedChat(args.userId, args.chatId);
  if (chat === null) throw new CloudChatDeliverableError(404, 'chat not found');
  return (args.core ?? getCoreFacade()).downloadSessionDeliverable(
    chat.accountId,
    chat.coreAgentSessionId,
    args.deliverableId,
    args.signal,
  );
}

export function deliverableErrorResponse(error: unknown): Response {
  if (error instanceof CloudChatDeliverableError) {
    return Response.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof CoreApiError && error.status < 500) {
    return Response.json(
      typeof error.body === 'object' && error.body !== null
        ? error.body
        : { error: error.message },
      { status: error.status },
    );
  }
  throw error;
}
