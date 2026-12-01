import { z } from 'zod';
import { type ChatSummary } from '@canopy/protocol/portable-tasks';
import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostChatSummary,
  HostTaskChatListInput,
  HostTaskChatListResult,
} from '../../host-wire/task-chat';
import { hostChatSummarySchema } from '../../host-wire/task-chat';
import { connectedOrganizationError } from './connected-organization';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ResolvedRemote } from '../../remotes/types';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { toolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  loadConnectedTask,
  remoteNotFound,
  selectedRemoteProjectIds,
} from './projection';
import { fitReadPage } from '../hosts/read-result-budget';
import { remoteAgentReads } from './target';

const MAX_CURSOR_ITEMS = 10_000;
const chatCursorPayloadSchema = z.strictObject({
  items: z.array(hostChatSummarySchema).max(MAX_CURSOR_ITEMS),
  offset: z.number().int().min(1),
});

type ChatListBinding = {
  host: HostTaskChatListInput['host'];
  remoteId: string;
  remoteIdentityId: number;
  remoteSessionId: number;
  taskId: string;
  lifecycle: string | null;
  selectedProjectIds: string[] | null;
  policy: ServerAuthorizedToolContext['policy'];
};

function cursorBinding(
  input: HostTaskChatListInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): ChatListBinding {
  const selectedProjectIds = selectedRemoteProjectIds(context, remote);
  return {
    host: input.host,
    remoteId: remote.remoteId,
    remoteIdentityId: remote.identityId,
    remoteSessionId: remote.sessionId,
    taskId: input.taskId,
    lifecycle: input.lifecycle ?? null,
    selectedProjectIds:
      selectedProjectIds === null ? null : [...selectedProjectIds].sort(),
    policy: context.policy,
  };
}

function invalidCursor(): { ok: false; error: ReturnType<typeof toolError> } {
  return {
    ok: false,
    error: toolError(
      'invalid_argument',
      'This cursor is invalid or has expired.',
    ),
  };
}

async function runChatList(
  input: HostTaskChatListInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<HostTaskChatListResult>> {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) {
    return { ok: false, error: organizationError };
  }
  // Closed chats leave the live projection, and archive entries are not read
  // yet, so an archived filter would always return an empty page.
  if (input.lifecycle === 'archived') {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'Listing archived chats is not available for this host yet.',
      ),
    };
  }
  try {
    const binding = cursorBinding(input, context, remote);
    const loaded = await loadConnectedTask(
      context,
      remote,
      remoteAgentReads(remote),
      input.taskId,
      false,
    );
    if (!loaded.ok) return loaded;
    if (loaded.value.task.taskId !== input.taskId) return remoteNotFound();

    const visibleChats = loaded.value.chats
      .filter(
        (chat: ChatSummary) =>
          input.lifecycle === undefined || chat.lifecycle === input.lifecycle,
      )
      .map(
        (chat: ChatSummary): HostChatSummary => ({
          ...chat,
          host: input.host,
        }),
      );

    if (input.cursor !== undefined) {
      const parsed = chatCursorPayloadSchema.safeParse(
        await readToolCursor(context, {
          toolName: 'task_chat_list',
          cursor: input.cursor,
          binding,
        }),
      );
      const visibleIds = new Set(visibleChats.map((chat) => chat.chatId));
      if (
        !parsed.success ||
        parsed.data.offset >= parsed.data.items.length ||
        parsed.data.items.some(
          (chat) =>
            chat.host !== input.host ||
            chat.taskId !== input.taskId ||
            !visibleIds.has(chat.chatId),
        )
      ) {
        return invalidCursor();
      }
      const page = parsed.data.items.slice(
        parsed.data.offset,
        parsed.data.offset + input.limit,
      );
      const fitted = fitReadPage(page, (candidate) => ({
        structuredContent: {
          host: input.host,
          items: candidate,
          nextCursor:
            parsed.data.offset + candidate.length < parsed.data.items.length
              ? '00000000-0000-4000-8000-000000000000'
              : null,
        },
        text: `Loaded ${candidate.length} chats.`,
      }));
      if (fitted === null) {
        return {
          ok: false,
          error: toolError(
            'resource_exhausted',
            'The result is larger than this server returns in one call.',
          ),
        };
      }
      const nextOffset = parsed.data.offset + fitted.items.length;
      const nextCursor =
        nextOffset < parsed.data.items.length
          ? await createToolCursor(context, {
              toolName: 'task_chat_list',
              binding,
              payload: { ...parsed.data, offset: nextOffset },
            })
          : null;
      return {
        ok: true,
        output: { host: input.host, items: fitted.items, nextCursor },
        text: `Loaded ${fitted.items.length} chats.`,
      };
    }

    const firstPage = visibleChats.slice(0, input.limit);
    const fitted = fitReadPage(firstPage, (candidate) => ({
      structuredContent: {
        host: input.host,
        items: candidate,
        nextCursor:
          candidate.length < visibleChats.length
            ? '00000000-0000-4000-8000-000000000000'
            : null,
      },
      text: `Loaded ${candidate.length} chats.`,
    }));
    if (fitted === null) {
      return {
        ok: false,
        error: toolError(
          'resource_exhausted',
          'The result is larger than this server returns in one call.',
        ),
      };
    }
    const nextCursor =
      fitted.items.length < visibleChats.length
        ? await createToolCursor(context, {
            toolName: 'task_chat_list',
            binding,
            payload: { items: visibleChats, offset: fitted.items.length },
          })
        : null;
    return {
      ok: true,
      output: { host: input.host, items: fitted.items, nextCursor },
      text: `Loaded ${fitted.items.length} chats.`,
    };
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'Chats could not be loaded.'),
    };
  }
}

export const connectedTaskChatListRoute: ConnectedHostRoute<
  HostTaskChatListInput,
  HostTaskChatListResult
> = {
  connected: runChatList,
};
