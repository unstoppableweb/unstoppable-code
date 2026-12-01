import { Buffer } from 'node:buffer';
import { z } from 'zod';
import type { ManagedHostRoute } from '../../host-tool';
import {
  hostTaskChatDeliverableListResultSchema,
  type HostTaskChatDeliverableListInput,
  type HostTaskChatDeliverableListResult,
} from '../../host-wire/task-chat';
import { CLOUD_CHAT_CAPABILITIES } from '@/lib/canopy-client/cloud-capabilities';
import { listCloudChatDeliverables } from '@/lib/cloud/cloud-chat-deliverables';
import { type ToolServiceOutcome } from '../../define-tool';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { TOOL_RESULT_MAX_BYTES, toolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { authorityReadMetadata } from './common';
import { resolveCloudTaskChat } from './task-identities';
import { projectContentMetadata } from '../../host-wire/content';
import {
  deliverableMediaTypeForList,
  deliverableReadError,
  safeDeliverableFilename,
} from './deliverable-helpers';

const canonicalUuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);

const deliverableSchema = z.strictObject({
  deliverableId: canonicalUuidSchema,
  filename: z.string().min(1).max(255),
  mediaType: z.string().min(1).max(255),
  sizeBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  contentSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  createdAt: z.iso.datetime(),
});

const cursorPayloadSchema = z.strictObject({
  coreCursor: z.string().max(8192).nullable(),
  remainingItems: z.array(deliverableSchema).max(100),
  observedAt: z.iso.datetime(),
});

type DeliverableSummary = z.infer<typeof deliverableSchema>;
const NEXT_CURSOR_PLACEHOLDER = '00000000-0000-4000-8000-000000000000';

function projectDeliverables(
  deliverables: Awaited<
    ReturnType<typeof listCloudChatDeliverables>
  >['deliverables'],
): DeliverableSummary[] {
  return deliverables.map((deliverable) => ({
    deliverableId: deliverable.deliverableId.toLowerCase(),
    filename:
      safeDeliverableFilename(deliverable.filename, 'deliverable') ??
      'deliverable',
    mediaType: deliverableMediaTypeForList(deliverable.mediaType),
    sizeBytes: deliverable.sizeBytes,
    contentSha256: deliverable.contentSha256,
    createdAt: new Date(deliverable.createdAt).toISOString(),
  }));
}

function fitsSerializedResult(
  items: readonly DeliverableSummary[],
  observedAt: Date,
  hasMore: boolean,
  host: string,
): boolean {
  const metadata = authorityReadMetadata(observedAt);
  const output = hostTaskChatDeliverableListResultSchema.parse({
    host,
    items: items.map((item) => ({ host, ...item })),
    nextCursor: hasMore ? NEXT_CURSOR_PLACEHOLDER : null,
    ...projectContentMetadata(metadata),
  });
  const result = {
    content: [{ type: 'text', text: `Loaded ${items.length} deliverables.` }],
    structuredContent: output,
    isError: false,
  };
  return (
    Buffer.byteLength(JSON.stringify(result), 'utf8') <= TOOL_RESULT_MAX_BYTES
  );
}

async function run(
  input: HostTaskChatDeliverableListInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostTaskChatDeliverableListResult>> {
  const host = 'linux-managed';
  const toolName = 'task_chat_deliverable_list';
  if (CLOUD_CHAT_CAPABILITIES.chatDeliverables !== true) {
    return {
      ok: false,
      error: toolError('capability_missing', 'Deliverables are not available.'),
    };
  }

  try {
    const task = await resolveCloudTaskChat(context, input);
    if (!task.ok) return task;

    const binding = {
      host,
      taskId: input.taskId,
      chatId: input.chatId,
      effectiveOrganizationId: task.organization?.externalId ?? null,
    };
    let sourceCursor: string | undefined;
    let sourceExhausted = false;
    let pendingItems: DeliverableSummary[] = [];
    let pendingIndex = 0;
    let observedAt: Date | undefined;
    if (input.cursor !== undefined) {
      const payload = cursorPayloadSchema.safeParse(
        await readToolCursor(context, {
          toolName,
          cursor: input.cursor,
          binding,
        }),
      );
      if (!payload.success) {
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'This cursor is invalid or has expired.',
          ),
        };
      }
      sourceCursor = payload.data.coreCursor ?? undefined;
      sourceExhausted = payload.data.coreCursor === null;
      pendingItems = payload.data.remainingItems;
      observedAt = new Date(payload.data.observedAt);
    }

    const items: DeliverableSummary[] = [];
    let reachedEmptyCorePage = false;
    while (items.length < input.limit) {
      if (pendingIndex >= pendingItems.length) {
        pendingItems = [];
        pendingIndex = 0;
        if (sourceExhausted || reachedEmptyCorePage) break;

        const page = await listCloudChatDeliverables({
          userId: context.user.id,
          chatId: task.chat.chatId,
          limit: input.limit,
          ...(sourceCursor === undefined ? {} : { cursor: sourceCursor }),
        });
        observedAt = new Date();
        pendingItems = projectDeliverables(page.deliverables);
        sourceCursor = page.nextCursor ?? undefined;
        sourceExhausted = page.nextCursor === null;
        if (pendingItems.length === 0) {
          reachedEmptyCorePage = true;
          break;
        }
      }

      const nextItem = pendingItems[pendingIndex];
      if (nextItem === undefined) break;
      const remainingItems = pendingItems.slice(pendingIndex + 1);
      const sourceObservedAt = observedAt ?? context.now;
      const hasMore = remainingItems.length > 0 || !sourceExhausted;
      if (
        !fitsSerializedResult(
          [...items, nextItem],
          sourceObservedAt,
          hasMore,
          host,
        )
      ) {
        if (items.length === 0) {
          return {
            ok: false,
            error: toolError(
              'resource_exhausted',
              'The deliverable metadata is too large to return safely.',
            ),
          };
        }
        break;
      }

      items.push(nextItem);
      pendingIndex += 1;
    }

    const remainingItems = pendingItems.slice(pendingIndex);
    const sourceObservedAt = observedAt ?? context.now;
    const hasMore = remainingItems.length > 0 || !sourceExhausted;
    const nextCursor = hasMore
      ? await createToolCursor(context, {
          toolName,
          binding,
          payload: {
            coreCursor: sourceCursor ?? null,
            remainingItems,
            observedAt: sourceObservedAt.toISOString(),
          },
        })
      : null;
    const metadata = authorityReadMetadata(sourceObservedAt);
    const output = hostTaskChatDeliverableListResultSchema.parse({
      host,
      items: items.map((item) => ({ host, ...item })),
      nextCursor,
      ...projectContentMetadata(metadata),
    });
    return {
      ok: true,
      output,
      text: `Loaded ${items.length} deliverables.`,
    };
  } catch (error) {
    return { ok: false, error: deliverableReadError(error) };
  }
}

export const managedTaskChatDeliverableListRoute: ManagedHostRoute<
  HostTaskChatDeliverableListInput,
  HostTaskChatDeliverableListResult
> = { managed: run };
