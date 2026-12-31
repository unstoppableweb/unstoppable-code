import 'server-only';
import {
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_STREAM_DEFINITIONS,
  type CanopyJsonValue,
  type CanopyStreamCursor,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import { loggerFor } from '@/lib/logger';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import type { CloudChatAccess } from '@/lib/cloud/cloud-chat-access';
import { maskConversationChangedPayload } from '@/lib/cloud/core-row-masking';
import {
  accountEventFrames,
  isAccountSubscription,
  openAccountEvents,
  REALTIME_ACCOUNT_EVENTS,
} from '@/lib/web-core/account-events';
import { desktopKeyHolder } from '@/lib/web-core/connection-owner';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { WEB_CORE_CURSOR_EPOCH } from '@/lib/web-core/identity';
import {
  defineWebCoreOperation,
  defineWebCoreStream,
  refuse,
  unservedScope,
  WebCoreError,
  type WebCoreDomainOperation,
  type WebCoreStreamFrame,
  type WebCoreStreamStart,
} from '@/lib/web-core/operations';

const log = loggerFor('web-core');

const SUBSCRIBE = CORE_TRANSPORT_STREAM_DEFINITIONS['core.events.subscribe'];
const ACK = CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.events.ack'];
const UNSUBSCRIBE =
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.events.unsubscribe'];
type SubscribeParams = z.output<typeof SUBSCRIBE.params>;

const CHAT_FAMILY = 'core.chat';
export const CHAT_CONVERSATION_CHANGED = 'core.chat.conversation.changed';
const DEFAULT_MAX_IN_FLIGHT = 256;
const SCOPE = ['workspaceId', 'worktreeId', 'chatId'] as const;

export interface ChatScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface ChatEventSource {
  snapshot(): Promise<{
    readonly eventAfter: string;
    readonly stateVersion: string;
    readonly sessionId: string;
  }>;
  events(
    after: string,
    signal: AbortSignal,
  ): Promise<ReadableStream<Uint8Array> | null>;
  viewable(): Promise<boolean>;
}

export interface WebCoreChatEventSources {
  chat(
    session: WebCoreSession,
    scope: ChatScope,
  ): Promise<ChatEventSource | null>;
}

const chatNotFound = (): WebCoreError =>
  refuse('not_found', 'The chat was not found.', {
    code: 'core.events.notFound',
  });

const snapshotRequired = (message: string): WebCoreError =>
  refuse('failed_precondition', message, {
    code: 'core.events.snapshotRequired',
    retry: { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
  });

function chatScope(
  session: WebCoreSession,
  scope: SubscribeParams['scope'],
): ChatScope {
  const refusal = unservedScope(session, scope, SCOPE, SCOPE);
  if (refusal) throw refusal;
  const { workspaceId, worktreeId, chatId } = scope ?? {};
  if (!workspaceId || !worktreeId || !chatId)
    throw refuse('invalid_argument', 'The scope needs one chat.');
  return { workspaceId, worktreeId, chatId };
}

const conversationV1 = (): WebCoreError =>
  refuse(
    'capability_unavailable',
    'Conversation v1 chats have no conversation events.',
    { details: { reason: 'conversation_v1' } },
  );

function conversationChanged(
  scope: ChatScope,
  sequence: number,
  payload: Record<string, CanopyJsonValue>,
): Extract<WebCoreStreamFrame, { readonly kind: 'item' }> {
  const cursor = { daemonEpoch: WEB_CORE_CURSOR_EPOCH, sequence };
  const eventId = `core-event:${sequence}`;
  const occurredAt = new Date().toISOString();
  return {
    kind: 'item',
    cursor,
    itemId: eventId,
    occurredAt,
    item: {
      cursor,
      eventId,
      name: CHAT_CONVERSATION_CHANGED,
      scope,
      occurredAt,
      payload,
    },
  };
}

async function open(
  sources: WebCoreChatEventSources,
  session: WebCoreSession,
  params: SubscribeParams,
): Promise<WebCoreStreamStart> {
  const unsupported = params.families.filter(
    (family) => family !== CHAT_FAMILY,
  );
  if (unsupported.length > 0)
    throw refuse(
      'capability_unavailable',
      'This core serves the core.chat family for one chat, or the core.workspace and core.chat.attention families.',
      {
        details: { unsupported },
        retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
      },
    );
  const scope = chatScope(session, params.scope);
  const chat = await sources.chat(session, scope);
  if (chat === null) throw conversationV1();
  const maxInFlight = params.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
  const cursor = params.cursor ?? null;
  if (cursor !== null) {
    if (cursor.daemonEpoch !== WEB_CORE_CURSOR_EPOCH)
      throw snapshotRequired('The cursor is from another core epoch.');
    if (!Number.isSafeInteger(cursor.sequence))
      throw refuse('invalid_argument', 'The cursor sequence is out of range.');
    return { from: cursor, acceptedCursor: cursor, maxInFlight };
  }
  const { eventAfter, stateVersion, sessionId } = await chat.snapshot();
  const sequence = /^\d+$/.test(eventAfter) ? Number(eventAfter) : Number.NaN;
  if (!Number.isSafeInteger(sequence))
    throw refuse('internal', 'The chat has no readable event position.');
  if (sequence === 0)
    return {
      from: { daemonEpoch: WEB_CORE_CURSOR_EPOCH, sequence },
      acceptedCursor: null,
      maxInFlight,
    };
  return {
    from: { daemonEpoch: WEB_CORE_CURSOR_EPOCH, sequence: sequence - 1 },
    acceptedCursor: null,
    maxInFlight,
    first: conversationChanged(scope, sequence, {
      protocolVersion: 2,
      sessionId,
      previousStateVersion: stateVersion,
      stateVersion,
      changes: [],
    }),
  };
}

interface SseFrame {
  readonly id?: string;
  readonly event?: string;
  readonly data: string;
}

export async function* sseFrames(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      buffer = (buffer + decoder.decode(chunk.value, { stream: true })).replace(
        /\r\n|\r(?!$)/g,
        '\n',
      );
      let end: number;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const fields = new Map<string, string[]>();
        for (const line of buffer.slice(0, end).split('\n')) {
          const colon = line.indexOf(':');
          if (colon <= 0) continue;
          const name = line.slice(0, colon);
          fields.set(name, [
            ...(fields.get(name) ?? []),
            line.slice(colon + 1).replace(/^ /, ''),
          ]);
        }
        buffer = buffer.slice(end + 2);
        const data = fields.get('data');
        if (data === undefined) continue;
        yield {
          id: fields.get('id')?.at(-1),
          event: fields.get('event')?.at(-1),
          data: data.join('\n'),
        };
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function isJsonObject(
  value: unknown,
): value is Record<string, CanopyJsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function jsonObject(
  text: string,
): Record<string, CanopyJsonValue> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isJsonObject(value) ? value : null;
  } catch {
    return null;
  }
}

function pauseUnlessRefused(error: unknown): void {
  if (error instanceof WebCoreError) throw error;
  log.warn('web core chat events unavailable', { error });
}

async function* frames(
  sources: WebCoreChatEventSources,
  context: {
    readonly session: WebCoreSession;
    readonly params: unknown;
    readonly from: CanopyStreamCursor;
    readonly signal: AbortSignal;
    readonly first?: Extract<WebCoreStreamFrame, { readonly kind: 'item' }>;
  },
): AsyncGenerator<WebCoreStreamFrame> {
  const stored = SUBSCRIBE.params.safeParse(context.params);
  if (!stored.success)
    throw refuse('internal', 'The subscription params are unreadable.');
  const scope = chatScope(context.session, stored.data.scope);
  let chat: ChatEventSource | null;
  try {
    chat = await sources.chat(context.session, scope);
  } catch (error) {
    pauseUnlessRefused(error);
    return;
  }
  if (chat === null) throw conversationV1();
  const source = chat;
  const stillViewable = async (): Promise<void> => {
    if (!(await source.viewable())) throw chatNotFound();
  };
  if (context.first !== undefined)
    yield { ...context.first, ready: stillViewable };
  let last = context.first?.cursor.sequence ?? context.from.sequence;
  let body: ReadableStream<Uint8Array> | null;
  try {
    body = await source.events(String(last), context.signal);
  } catch (error) {
    pauseUnlessRefused(error);
    return;
  }
  if (body === null) return;
  for await (const frame of sseFrames(body)) {
    if (context.signal.aborted) return;
    await stillViewable();
    if (frame.event === 'conversation.recovery_required') {
      const { payload } = snapshotRequired(
        'The chat history was reset; read the chat snapshot again.',
      );
      yield { kind: 'end', outcome: 'error', error: payload };
      return;
    }
    if (frame.event !== 'conversation.changed' || !/^\d+$/.test(frame.id ?? ''))
      continue;
    const sequence = Number(frame.id);
    if (!Number.isSafeInteger(sequence) || sequence <= last) continue;
    const read = jsonObject(frame.data);
    if (read === null)
      throw refuse('internal', 'Core sent an unreadable chat change.');
    const payload = maskConversationChangedPayload(read);
    last = sequence;
    yield {
      ...conversationChanged(scope, sequence, payload),
      ready: stillViewable,
    };
  }
}

async function ack(
  connection: { readonly id: number; readonly externalId: string } | undefined,
  params: z.output<typeof ACK.params>,
): Promise<{ acknowledgedCursor: CanopyStreamCursor }> {
  if (connection === undefined)
    throw refuse('internal', 'An acknowledgement names a connection.');
  const notFound = refuse('not_found', 'The subscription was not found.', {
    code: 'core.events.notFound',
  });
  const { ackWebCoreSubscription } = await import('@/lib/web-core/streams');
  const acknowledgedCursor = await ackWebCoreSubscription(
    connection,
    params.subscriptionId,
    params.cursor,
  );
  if (
    acknowledgedCursor === null ||
    acknowledgedCursor.daemonEpoch !== params.cursor.daemonEpoch
  )
    throw notFound;
  return { acknowledgedCursor };
}

async function unsubscribe(
  connection: { readonly id: number; readonly externalId: string } | undefined,
  params: z.output<typeof UNSUBSCRIBE.params>,
): Promise<{ unsubscribed: boolean }> {
  if (connection === undefined)
    throw refuse('internal', 'An unsubscribe names a connection.');
  const { unsubscribeWebCoreSubscription } =
    await import('@/lib/web-core/streams');
  return {
    unsubscribed: await unsubscribeWebCoreSubscription(
      connection,
      params.subscriptionId,
    ),
  };
}

export const WEB_CORE_EVENT_HANDLERS = { open, frames, ack, unsubscribe };

export async function chatViewerRecheck(
  session: WebCoreSession,
  actor: CloudChatAccess['actor'],
): Promise<(() => Promise<boolean>) | null> {
  if (actor.isOwner) return null;
  const [{ createContainerAccessRevalidator }, { getCurrentSessionUser }] =
    await Promise.all([
      import('@/lib/shared-containers/container-auth'),
      import('@/lib/session-user'),
    ]);
  return createContainerAccessRevalidator(
    actor.userId,
    actor.organizationExternalId,
    actor.containerExternalId,
    async () => {
      if (session.auth.kind === 'desktop-key')
        return (
          (await desktopKeyHolder(session.auth.userApiKeyId)) === actor.userId
        );
      const refreshed = await getCurrentSessionUser(session.request, {
        allowAnonymous: true,
        disableCookieCache: true,
        disableRefresh: true,
      });
      return refreshed.ok && refreshed.user.id === actor.userId;
    },
  );
}

export async function cloudChatEventSource(
  session: WebCoreSession,
  { chat, actor }: CloudChatAccess,
): Promise<ChatEventSource | null> {
  const [
    { translated },
    { CoreApiError, getCoreFacade },
    { loadOwnedConversationSnapshot },
    { conversationRouteError },
    { isCloudAgentTasksEnabledForChat },
    { createCloudTurnSenderStreamTransform },
  ] = await Promise.all([
    import('@/lib/web-core/chat'),
    import('@/lib/agentic-core/core-facade'),
    import('@/lib/cloud/cloud-conversation-service'),
    import('@/lib/cloud/conversation-route-error'),
    import('@/lib/feature-flags/cloud-agent-tasks'),
    import('@/lib/cloud/cloud-turn-provenance-senders'),
  ]);
  if (chat.protocolVersion !== 2) return null;
  const agentTasks = await isCloudAgentTasksEnabledForChat(chat);
  const revalidate = await chatViewerRecheck(session, actor);
  return {
    viewable: () => revalidate?.() ?? Promise.resolve(true),
    async snapshot() {
      const { snapshot } = await loadOwnedConversationSnapshot(chat, {
        limit: 1,
        activity: false,
      }).catch((error: unknown) =>
        translated(error, false, conversationRouteError),
      );
      const { eventAfter, stateVersion, sessionId } = snapshot;
      return { eventAfter, stateVersion, sessionId };
    },
    async events(after, signal) {
      try {
        const response = await getCoreFacade().streamEvents(
          chat.accountId,
          chat.coreAgentSessionId,
          { after, signal, agentTasks },
        );
        return (
          response.body?.pipeThrough(
            createCloudTurnSenderStreamTransform(chat.chatId),
          ) ?? null
        );
      } catch (error) {
        if (!(error instanceof CoreApiError)) return null;
        if (error.status === 404) throw chatNotFound();
        if (error.status === 429 || error.status >= 500) return null;
        throw refuse('internal', 'The chat event stream was refused.');
      }
    },
  };
}

export const CLOUD_CHAT_EVENTS: WebCoreChatEventSources = {
  async chat(session, scope) {
    const { chatInScope } = await import('@/lib/web-core/chat');
    const access = await chatInScope(session, scope, scope.chatId, 'VIEW');
    return cloudChatEventSource(session, access);
  },
};

export const WEB_CORE_EVENT_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'core.events.subscribe': defineWebCoreStream(
    'core.events.subscribe',
    SUBSCRIBE,
    ({ session, params }) =>
      isAccountSubscription(params.families)
        ? openAccountEvents(REALTIME_ACCOUNT_EVENTS, session, params)
        : open(CLOUD_CHAT_EVENTS, session, params),
    (context) => {
      const stored = SUBSCRIBE.params.safeParse(context.params);
      return stored.success && isAccountSubscription(stored.data.families)
        ? accountEventFrames(REALTIME_ACCOUNT_EVENTS, context)
        : frames(CLOUD_CHAT_EVENTS, context);
    },
    isRealtimeStreamEnabled,
  ),
  'core.events.ack': defineWebCoreOperation(
    'core.events.ack',
    ACK,
    ({ connection, params }) => ack(connection, params),
    isRealtimeStreamEnabled,
  ),
  'core.events.unsubscribe': defineWebCoreOperation(
    'core.events.unsubscribe',
    UNSUBSCRIBE,
    ({ connection, params }) => unsubscribe(connection, params),
    isRealtimeStreamEnabled,
  ),
};
