import 'server-only';
import {
  SHARED_CHAT_LIST_MAX_LIMIT,
  SHARED_WITH_ME_TASK_REVISION,
  SharedByMeChatsListResultSchema,
  SharedWithMeChatsListResultSchema,
} from '@canopy/protocol/canopy-core';
import type { ZodType } from 'zod';
import type { FirstScreenResponder } from '@/lib/first-screen/first-screen-read.server';

function respondSharedChats(
  organizationId: string,
  method: string,
  params: Readonly<Record<string, number>>,
  result: ZodType,
): FirstScreenResponder {
  return async (request) => {
    const [{ resolveWebCoreSession }, { callWebCoreOperation }] =
      await Promise.all([import('./connections'), import('./in-process')]);
    const session = await resolveWebCoreSession(request);
    if (session instanceof Response) return session;
    return Response.json(
      await callWebCoreOperation(
        session,
        method,
        { organizationId, limit: SHARED_CHAT_LIST_MAX_LIMIT, ...params },
        result,
      ),
    );
  };
}

export function respondSharedWithMeChats(
  organizationId: string,
): FirstScreenResponder {
  return respondSharedChats(
    organizationId,
    'core.sharing.chats.sharedWithMe.list',
    { revision: SHARED_WITH_ME_TASK_REVISION },
    SharedWithMeChatsListResultSchema,
  );
}

export function respondSharedByMeChats(
  organizationId: string,
): FirstScreenResponder {
  return respondSharedChats(
    organizationId,
    'core.sharing.chats.sharedByMe.list',
    {},
    SharedByMeChatsListResultSchema,
  );
}
