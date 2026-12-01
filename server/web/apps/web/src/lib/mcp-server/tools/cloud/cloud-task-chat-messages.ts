import { z } from 'zod';
import { taskChatMessageSchema } from '@canopy/protocol/portable-tasks';
import { parseExternalAgentSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { loadOwnedConversation } from '@/lib/cloud/cloud-conversation-service';
import {
  listChatToolActivity,
  type CloudChatToolActivity,
} from '@/lib/cloud/cloud-service';
import type { ConversationMessage } from '@/lib/cloud/conversation-v2-wire';
import { type ToolServiceOutcome } from '../../define-tool';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import {
  toolError,
  toolSuccessResult,
  type ToolError,
} from '../../tool-errors';
import { MANAGED_HOST_ID } from '../../hosts';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  authorityReadMetadata,
  cloudSafeName,
  derivedCloudId,
  mapCloudReadError,
} from './common';
import { extractCloudText, truncateCloudText } from './task-projection';
import { resolveCloudTaskChat } from './task-identities';
import type { ManagedHostRoute } from '../../host-tool';
import type {
  HostTaskChatMessagesInput,
  HostTaskChatMessagesResult,
} from '../../host-wire/task-chat';

const cursorPayloadSchema = z
  .strictObject({
    historyCursor: z.string().nullable(),
    pendingMessages: z.array(taskChatMessageSchema),
    // When pendingMessages were read, so cached continuations keep it.
    observedAt: z.iso.datetime(),
  })
  .refine(
    ({ historyCursor, pendingMessages }) =>
      (historyCursor === null || historyCursor.length > 0) &&
      (historyCursor !== null || pendingMessages.length > 0),
  );

const CURSOR_PAYLOAD_BYTE_LIMIT = 400_000;

type ToolCallStatus = 'running' | 'complete' | 'failed';

type ToolCallState = {
  name: string | undefined;
  status: ToolCallStatus;
};

type TaskMessage = z.infer<typeof taskChatMessageSchema>;
type TaskToolCall = NonNullable<TaskMessage['toolCall']>;

type AssistantContentBlock =
  | { type: 'text'; text: string }
  | { type: 'reasoning' }
  | { type: 'tool_call'; toolCallId: string; toolName: string };

function assistantContentBlock(value: unknown): AssistantContentBlock | null {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !('type' in value)
  ) {
    return null;
  }

  if (
    value.type === 'text' &&
    'text' in value &&
    typeof value.text === 'string'
  ) {
    return { type: 'text', text: value.text };
  }
  if (value.type === 'reasoning') return { type: 'reasoning' };
  if (
    value.type === 'tool_call' &&
    'toolCallId' in value &&
    typeof value.toolCallId === 'string' &&
    'toolName' in value &&
    typeof value.toolName === 'string'
  ) {
    return {
      type: 'tool_call',
      toolCallId: value.toolCallId,
      toolName: value.toolName,
    };
  }
  return null;
}

function projectedItem(
  message: ConversationMessage,
  chatId: string,
  turnId: string,
  id: string,
  text: string,
  truncated: boolean,
  toolCall: TaskToolCall | null,
): TaskMessage {
  return {
    kind: toolCall === null ? 'message' : 'tool_call',
    messageId: derivedCloudId('message', chatId, id),
    turnId: derivedCloudId('turn', chatId, turnId),
    role: message.role === 'USER' ? 'user' : 'agent',
    text,
    createdAt: isoDateTime(message.createdAt),
    toolCall,
    truncated,
    // Only an external agent is exposed, as in Portal reads; a cloud chat
    // sender is not.
    provenance:
      message.role === 'USER' ? parseExternalAgentSender(message.sender) : null,
  };
}

function projectedToolCall(
  name: string,
  toolCallId: string,
  sourceKey: string | null | undefined,
  states: ReadonlyMap<string, ToolCallState>,
): TaskToolCall {
  return {
    name: truncateCloudText(cloudSafeName(name, 'tool', 128), 128).text,
    status:
      states.get(toolCallStateKey(sourceKey, toolCallId))?.status ?? 'running',
    argumentsSummary: null,
    resultSummary: null,
  };
}

function toolCallStateKey(
  sourceKey: string | null | undefined,
  toolCallId: string,
): string {
  return `${sourceKey ?? ''}\u0000${toolCallId}`;
}

function toolCallStates(
  activities: readonly CloudChatToolActivity[] | undefined,
): ReadonlyMap<string, ToolCallState> {
  const states = new Map<string, ToolCallState>();
  for (const activity of activities ?? []) {
    if (activity.kind === 'call') {
      const id = activity.call.toolCallId;
      if (id === undefined) continue;
      const key = toolCallStateKey(
        activity.sourceKey ?? activity.call.sourceKey,
        id,
      );
      const state: ToolCallState = states.get(key) ?? {
        name: undefined,
        status: 'running',
      };
      state.name = activity.call.toolName;
      states.set(key, state);
      continue;
    }

    const id = activity.result.toolCallId;
    if (id === undefined) continue;
    const key = toolCallStateKey(
      activity.sourceKey ?? activity.result.sourceKey,
      id,
    );
    const state: ToolCallState = states.get(key) ?? {
      name: undefined,
      status: 'running',
    };
    state.status = activity.result.isError ? 'failed' : 'complete';
    states.set(key, state);
  }
  return states;
}

function isoDateTime(value: string): string | null {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function projectMessage(
  message: ConversationMessage,
  chatId: string,
  states: ReadonlyMap<string, ToolCallState>,
): TaskMessage[] | null {
  if (
    message.turnId === null ||
    (message.role !== 'USER' && message.role !== 'ASSISTANT')
  ) {
    return null;
  }
  const turnId = message.turnId;

  // An empty block list carries no structure; project the message content instead.
  if (
    message.role === 'ASSISTANT' &&
    message.contentBlocks !== undefined &&
    message.contentBlocks.length > 0
  ) {
    const projected: TaskMessage[] = [];
    let textParts: string[] = [];
    let textStartIndex = -1;
    let itemCount = 0;
    const nextId = (blockIndex: number): string => {
      const id = itemCount === 0 ? message.id : `${message.id}#${blockIndex}`;
      itemCount += 1;
      return id;
    };
    const flushText = (): void => {
      if (textStartIndex < 0) return;
      const bounded = truncateCloudText(textParts.join(''), 20_000);
      projected.push(
        projectedItem(
          message,
          chatId,
          turnId,
          nextId(textStartIndex),
          bounded.text,
          bounded.truncated,
          null,
        ),
      );
      textParts = [];
      textStartIndex = -1;
    };

    message.contentBlocks.forEach((rawBlock, blockIndex) => {
      const block = assistantContentBlock(rawBlock);
      if (block?.type === 'text') {
        if (textStartIndex < 0) textStartIndex = blockIndex;
        textParts.push(block.text);
        return;
      }
      if (block?.type === 'reasoning') {
        flushText();
        return;
      }
      if (block?.type === 'tool_call') {
        flushText();
        projected.push(
          projectedItem(
            message,
            chatId,
            turnId,
            nextId(blockIndex),
            '',
            false,
            projectedToolCall(
              block.toolName,
              block.toolCallId,
              message.sourceKey,
              states,
            ),
          ),
        );
        return;
      }
      flushText();
    });
    flushText();
    return projected;
  }

  const toolStateKey = toolCallStateKey(
    message.sourceKey,
    message.toolCallId ?? '',
  );
  const toolState =
    message.toolCallId === null || message.toolCallId === undefined
      ? undefined
      : states.get(toolStateKey);
  const isToolCall =
    message.toolCallId !== null && message.toolCallId !== undefined
      ? true
      : message.toolName !== null && message.toolName !== undefined;
  const toolCall = isToolCall
    ? projectedToolCall(
        message.toolName ?? toolState?.name ?? 'tool',
        message.toolCallId ?? '',
        message.sourceKey,
        states,
      )
    : null;
  const boundedText = isToolCall
    ? { text: '', truncated: false }
    : truncateCloudText(extractCloudText(message.content), 20_000);

  return [
    projectedItem(
      message,
      chatId,
      turnId,
      message.id,
      boundedText.text,
      boundedText.truncated,
      toolCall,
    ),
  ];
}

function projectedMessages(
  messages: readonly ConversationMessage[],
  chatId: string,
  activities: readonly CloudChatToolActivity[] | undefined,
): z.infer<typeof taskChatMessageSchema>[] {
  const states = toolCallStates(activities);
  return messages
    .slice()
    .sort((left, right) => left.seq - right.seq)
    .flatMap((message) => {
      const projected = projectMessage(message, chatId, states);
      return projected ?? [];
    });
}

function boundedCursorPayload(
  historyCursor: string | null,
  pendingMessages: z.infer<typeof taskChatMessageSchema>[],
  observedAt: Date,
): {
  historyCursor: string | null;
  pendingMessages: z.infer<typeof taskChatMessageSchema>[];
  observedAt: string;
} {
  const payloadFor = (
    messages: z.infer<typeof taskChatMessageSchema>[],
  ): {
    historyCursor: string | null;
    pendingMessages: typeof messages;
    observedAt: string;
  } => ({
    historyCursor,
    pendingMessages: messages,
    observedAt: observedAt.toISOString(),
  });
  const sizeOf = (payload: ReturnType<typeof payloadFor>): number =>
    Buffer.byteLength(JSON.stringify(payload), 'utf8');

  const originalPayload = payloadFor(pendingMessages);
  if (sizeOf(originalPayload) <= CURSOR_PAYLOAD_BYTE_LIMIT) {
    return originalPayload;
  }

  // Keep the cursor below the database column's 512 KiB cap.
  const smallestPayload = payloadFor(
    pendingMessages.map((message) => {
      const shortened = truncateCloudText(message.text, 0);
      return {
        ...message,
        text: shortened.text,
        truncated: message.truncated || shortened.truncated,
      };
    }),
  );
  if (sizeOf(smallestPayload) > CURSOR_PAYLOAD_BYTE_LIMIT) {
    throw new Error('Pending task messages exceed the cursor storage budget.');
  }

  let low = 1;
  let high = pendingMessages.reduce(
    (largest, message) =>
      Math.max(largest, Buffer.byteLength(message.text, 'utf8')),
    0,
  );
  let bestPayload = smallestPayload;

  while (low <= high) {
    const textByteLimit = Math.floor((low + high) / 2);
    const candidate = payloadFor(
      pendingMessages.map((message) => {
        const shortened = truncateCloudText(message.text, textByteLimit);
        return {
          ...message,
          text: shortened.text,
          truncated: message.truncated || shortened.truncated,
        };
      }),
    );
    const candidateSize = sizeOf(candidate);
    if (candidateSize <= CURSOR_PAYLOAD_BYTE_LIMIT) {
      bestPayload = candidate;
      low = textByteLimit + 1;
    } else {
      high = textByteLimit - 1;
    }
  }

  return bestPayload;
}

function historyCursorFor(
  page: Awaited<ReturnType<typeof loadOwnedConversation>>,
): string | null {
  if (!page.hasMoreHistory) return null;
  if (page.historyCursor === null || page.historyCursor.length === 0) {
    throw new CoreApiError(
      502,
      'Conversation history did not include a continuation cursor.',
      'CORE_CONTRACT_VIOLATION',
    );
  }
  return page.historyCursor;
}

function messagesReadError(error: unknown): ToolError {
  if (
    error instanceof CoreApiError &&
    error.code === 'AGENT_CONVERSATION_PROTOCOL_MISMATCH'
  ) {
    return toolError(
      'failed_precondition',
      "This task uses an older format these tools can't read.",
    );
  }

  try {
    return mapCloudReadError(error, {
      notFound: 'This task was not found.',
      unavailable: 'Chat messages could not be loaded.',
    });
  } catch {
    return toolError('unavailable', 'Chat messages could not be loaded.');
  }
}

type CloudTaskMessagesInput = HostTaskChatMessagesInput;
type CloudTaskMessagesOutput = HostTaskChatMessagesResult;

/** Reads a cloud task transcript, allowing tasks shared with VIEW access. */
async function run(
  input: CloudTaskMessagesInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<CloudTaskMessagesOutput>> {
  try {
    const resolved = await resolveCloudTaskChat(context, input, {
      mode: 'view',
    });
    if (!resolved.ok) return resolved;
    const chat = resolved.chat;
    const binding = {
      host: input.host,
      taskId: input.taskId,
      chatId: input.chatId,
      organizationScope: resolved.organization?.externalId ?? null,
    };

    let pendingMessages: z.infer<typeof taskChatMessageSchema>[] = [];
    let historyCursor: string | null = null;
    let pendingObservedAt: Date | null = null;
    if (input.cursor !== undefined) {
      const parsed = cursorPayloadSchema.safeParse(
        await readToolCursor(context, {
          toolName: 'task_chat_messages',
          cursor: input.cursor,
          binding,
        }),
      );
      if (!parsed.success) {
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'This cursor is invalid or has expired.',
          ),
        };
      }
      pendingMessages = parsed.data.pendingMessages;
      historyCursor = parsed.data.historyCursor;
      pendingObservedAt = new Date(parsed.data.observedAt);
    }

    let items: z.infer<typeof taskChatMessageSchema>[];
    let observedAt: Date;
    if (pendingMessages.length > 0 && pendingObservedAt !== null) {
      observedAt = pendingObservedAt;
      const start = Math.max(0, pendingMessages.length - input.limit);
      items = pendingMessages.slice(start);
      pendingMessages = pendingMessages.slice(0, start);
    } else {
      if (input.cursor !== undefined && historyCursor === null) {
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'This cursor is invalid or has expired.',
          ),
        };
      }
      const [page, toolActivity] = await Promise.all([
        loadOwnedConversation(
          chat,
          input.cursor === undefined
            ? { limit: input.limit }
            : { cursor: historyCursor ?? undefined, limit: input.limit },
        ),
        listChatToolActivity(chat),
      ]);
      observedAt = new Date();
      pendingMessages = projectedMessages(
        page.messages,
        chat.chatId,
        toolActivity,
      );
      historyCursor = historyCursorFor(page);
      const start = Math.max(0, pendingMessages.length - input.limit);
      items = pendingMessages.slice(start);
      pendingMessages = pendingMessages.slice(0, start);
    }

    const metadata = authorityReadMetadata(observedAt);
    // Measured as task_messages returns it, with the host on the page and on
    // each message.
    const fitsPage = (): boolean =>
      !toolSuccessResult(
        {
          host: MANAGED_HOST_ID,
          items: items.map((item) => ({ ...item, host: MANAGED_HOST_ID })),
          nextCursor: '00000000-0000-4000-8000-000000000000',
          ...metadata,
        },
        `Loaded ${items.length} chat messages.`,
      ).isError;
    while (items.length > 1 && !fitsPage()) {
      const message = items.shift();
      if (message !== undefined) pendingMessages.push(message);
    }
    const onlyMessage = items[0];
    if (items.length === 1 && onlyMessage !== undefined) {
      while (!fitsPage() && onlyMessage.text.length > 0) {
        onlyMessage.text = truncateCloudText(
          onlyMessage.text,
          Math.floor(Buffer.byteLength(onlyMessage.text, 'utf8') / 2),
        ).text;
        onlyMessage.truncated = true;
      }
    }
    const nextCursor =
      pendingMessages.length === 0 && historyCursor === null
        ? null
        : await createToolCursor(context, {
            toolName: 'task_chat_messages',
            binding,
            payload: boundedCursorPayload(
              historyCursor,
              pendingMessages,
              observedAt,
            ),
          });
    const output: HostTaskChatMessagesResult = {
      host: 'linux-managed',
      items: items.map((item) => ({ host: 'linux-managed', ...item })),
      nextCursor,
      ...authorityReadMetadata(observedAt),
    };
    return {
      ok: true,
      output,
      text: `Loaded ${items.length} chat messages.`,
    };
  } catch (error) {
    return { ok: false, error: messagesReadError(error) };
  }
}

export const managedTaskChatMessagesRoute: ManagedHostRoute<
  HostTaskChatMessagesInput,
  HostTaskChatMessagesResult
> = { managed: run };
