import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import type { ManagedHostRoute } from '../../host-tool';
import type {
  HostTaskChatListInput,
  HostTaskChatListResult,
  HostChatSummary,
} from '../../host-wire/task-chat';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { toolError, toolSuccessResult } from '../../tool-errors';
import { resolveCloudTask } from './task-identities';
import { readManagedChat, taskChatMembership } from './task-read';
const position = z.object({ createdAt: z.iso.datetime(), chatId: z.uuid() });
export const managedTaskChatListRoute: ManagedHostRoute<
  HostTaskChatListInput,
  HostTaskChatListResult
> = {
  managed: async (input, context) => {
    try {
      const target = await resolveCloudTask(context, input, {
        includeArchived: true,
      });
      if (!target.ok) return target;
      const binding = {
        host: input.host,
        taskId: input.taskId,
        lifecycle: input.lifecycle ?? 'active',
      };
      const cursor =
        input.cursor === undefined
          ? null
          : position.safeParse(
              await readToolCursor(context, {
                toolName: 'task_chat_list',
                cursor: input.cursor,
                binding,
              }),
            );
      if (cursor !== null && !cursor.success)
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'This cursor is invalid or has expired.',
          ),
        };
      const after = cursor?.success ? cursor.data : null;
      const rows = await (context.db ?? prisma).cloudChat.findMany({
        where: {
          ...taskChatMembership(target),
          purgedAt: null,
          provisioningState: 'READY',
          delegationClaimedAt: null,
          archivedAt: input.lifecycle === 'archived' ? { not: null } : null,
          ...(after === null
            ? {}
            : {
                AND: [
                  {
                    OR: [
                      { createdAt: { lt: new Date(after.createdAt) } },
                      {
                        createdAt: new Date(after.createdAt),
                        externalId: { lt: after.chatId },
                      },
                    ],
                  },
                ],
              }),
        },
        select: { externalId: true, createdAt: true },
        orderBy: [{ createdAt: 'desc' }, { externalId: 'desc' }],
        take: input.limit + 1,
      });
      const page = rows.slice(0, input.limit);
      const items: HostChatSummary[] = [];
      for (const row of page)
        items.push(
          (await readManagedChat(context, target, row.externalId)).chat,
        );
      let cropped = false;
      while (
        items.length > 1 &&
        toolSuccessResult(
          {
            host: 'linux-managed',
            items,
            nextCursor: '00000000-0000-4000-8000-000000000000',
          },
          'Loaded chats.',
        ).isError
      ) {
        items.pop();
        cropped = true;
      }
      const last = cropped
        ? page.find((row) => row.externalId === items.at(-1)?.chatId)
        : page.at(-1);
      const nextCursor =
        (cropped || rows.length > input.limit) && last !== undefined
          ? await createToolCursor(context, {
              toolName: 'task_chat_list',
              binding,
              payload: {
                createdAt: last.createdAt.toISOString(),
                chatId: last.externalId,
              },
            })
          : null;
      return {
        ok: true,
        output: { host: 'linux-managed', items, nextCursor },
        text: `Loaded ${items.length} chats.`,
      };
    } catch {
      return {
        ok: false,
        error: toolError('unavailable', 'Chats could not be loaded.'),
      };
    }
  },
};
