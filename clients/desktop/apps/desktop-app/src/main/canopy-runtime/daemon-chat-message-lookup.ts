import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { CanopyQueryResult } from '@canopy/protocol/canopy-core';
import { onDaemonSession, readChatOnDaemon } from './daemon-chat-route';
import { refuseUnservedChatReader } from './daemon-routable-caller';
import { desktopChatReader } from './desktop-runtime-identity';

export interface ChatMessageTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface ChatLookupLimit {
  readonly signal?: AbortSignal;
  readonly deadlineAt?: string;
}

const BLOCKS_PAGE = 'core.chat.transcript.blocks.page';
const SNAPSHOT = 'core.chat.snapshot.get';

const workflowScopeGuard = async (): Promise<
  Parameters<typeof readChatOnDaemon>[0]
> =>
  (await import('../pipeline-editor/workflow-scope-access'))
    .runWithWorkflowScopeAccess;

export async function daemonChatHoldsMessage(
  { projectId: workspaceId, worktreeId, chatId }: ChatMessageTarget,
  messageId: string,
  { signal = new AbortController().signal, deadlineAt }: ChatLookupLimit = {},
): Promise<boolean> {
  const caller = desktopChatReader('chat-message-lookup');
  refuseUnservedChatReader(BLOCKS_PAGE, caller);
  try {
    await readChatOnDaemon(
      await workflowScopeGuard(),
      BLOCKS_PAGE,
      {
        scope: { workspaceId, worktreeId, chatId },
        messageId,
        limit: 1,
        projection: 'bounded-v1',
      },
      {
        caller,
        requestId: crypto.randomUUID(),
        metadata: { deadlineAt },
        signal,
      },
      onDaemonSession(BLOCKS_PAGE),
    );
    return true;
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.payload.code === `${BLOCKS_PAGE}.notFound`
    )
      return false;
    throw error;
  }
}

export async function listedDaemonChatHoldsMessage(
  target: ChatMessageTarget,
  messageId: string,
  limit: ChatLookupLimit = {},
): Promise<boolean> {
  if (await daemonChatHoldsMessage(target, messageId, limit)) return true;
  const { tabs, archives } = await readScopeSnapshot(target, limit);
  if (
    [...tabs.items, ...archives].some(({ chatId }) => chatId === target.chatId)
  )
    return false;
  throw new CanopyOperationError({
    kind: 'not_found',
    code: 'core.chat.notFound',
    message: 'The chat was not found.',
    retry: { kind: 'never' },
  });
}

async function readScopeSnapshot(
  { projectId: workspaceId, worktreeId }: ChatMessageTarget,
  { signal = new AbortController().signal, deadlineAt }: ChatLookupLimit = {},
): Promise<CanopyQueryResult<typeof SNAPSHOT>> {
  const caller = desktopChatReader('chat-message-lookup');
  refuseUnservedChatReader(SNAPSHOT, caller);
  return readChatOnDaemon(
    await workflowScopeGuard(),
    SNAPSHOT,
    { scope: { workspaceId, worktreeId } },
    {
      caller,
      requestId: crypto.randomUUID(),
      metadata: { deadlineAt },
      signal,
    },
    onDaemonSession(SNAPSHOT),
  );
}

export type AcceptedChatMessage =
  | { readonly kind: 'queued'; readonly queuedMessageId: string }
  | { readonly kind: 'saved' };

export async function findDaemonChatMessage(
  target: ChatMessageTarget,
  userMessageId: string,
): Promise<AcceptedChatMessage | undefined> {
  const { chatId } = target;
  const { tabs, runtimeByChatId } = await readScopeSnapshot(target);
  const runtime = runtimeByChatId[chatId];
  const queued = runtime?.queuedInputs?.find(
    ({ inputId }) => inputId === userMessageId,
  );
  if (queued) return { kind: 'queued', queuedMessageId: queued.queueId };
  if (await daemonChatHoldsMessage(target, userMessageId))
    return { kind: 'saved' };
  const inputs = tabs.items.find((tab) => tab.chatId === chatId)?.facts
    ?.watcherInputs;
  if (
    (runtime?.queuedInputs === undefined &&
      (runtime?.queuedMessageIds.length ?? 0) > 0) ||
    inputs?.rows.some(({ inputId }) => inputId === userMessageId)
  )
    throw new CanopyOperationError({
      kind: 'unavailable',
      message: 'Whether this chat already has the message is not known now.',
      retry: { kind: 'same_request', delayMs: 1_000 },
    });
  return undefined;
}

export async function daemonMessageDelivery(
  target: ChatMessageTarget,
  userMessageId: string,
): Promise<'accepted' | 'queued' | undefined> {
  const { runtimeByChatId } = await readScopeSnapshot(target);
  const runtime = runtimeByChatId[target.chatId];
  if (runtime?.activeTurnId === userMessageId) return 'accepted';
  const row = runtime?.queuedInputs?.find(
    ({ inputId }) => inputId === userMessageId,
  );
  if (row)
    return runtime?.queuedMessageIds.includes(row.queueId)
      ? 'queued'
      : undefined;
  return (await daemonChatHoldsMessage(target, userMessageId))
    ? 'accepted'
    : undefined;
}
