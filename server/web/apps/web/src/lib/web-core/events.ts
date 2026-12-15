// ---------------------------------------------------------------------------
// Cloud chat events over the web core (CAN-4157): `core.events.subscribe`
// for the chat family (the account families are in account-events.ts), `core.events.ack` and `core.events.unsubscribe`.
//
// A subscription names one chat and replays Core's own per-session event
// stream: each durable `conversation.changed` frame becomes one item whose cursor sequence
// is Core's global event sequence, so a resume is Core's `after=<sequence>`
// and no second cursor store exists. Live deltas and composite stream
// positions are not items. A cursorless open starts with one resync item this
// host synthesizes at the snapshot position (see `open`). A cursor from another web core epoch, or Core's
// `conversation.recovery_required`, asks the client to read
// `core.chat.snapshot.get` again (`core.events.snapshotRequired`).
// ---------------------------------------------------------------------------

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

/** The one family served: a cloud chat's canonical conversation changes. */
const CHAT_FAMILY = 'core.chat';
/** Not a catalog-registered event name yet (CAN-5466). */
export const CHAT_CONVERSATION_CHANGED = 'core.chat.conversation.changed';
const DEFAULT_MAX_IN_FLIGHT = 256;
const SCOPE = ['workspaceId', 'worktreeId', 'chatId'] as const;

export interface ChatScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

/** One chat's Core event replay, as the caller may read it. */
export interface ChatEventSource {
  /**
   * The chat's current snapshot, read once: Core's durable event position
   * (`eventAfter`, over every event type) and the conversation state and
   * session at it.
   */
  snapshot(): Promise<{
    readonly eventAfter: string;
    readonly stateVersion: string;
    readonly sessionId: string;
  }>;
  /**
   * Core's SSE event stream after the durable `after` sequence, or null
   * while Core is unavailable (the pump resumes later). Typed refusals are
   * terminal.
   */
  events(
    after: string,
    signal: AbortSignal,
  ): Promise<ReadableStream<Uint8Array> | null>;
  /**
   * Whether the caller may still view the chat. A shared chat's access is
   * rechecked at most every 20 s, as the cloud events route does.
   */
  viewable(): Promise<boolean>;
}

export interface WebCoreChatEventSources {
  /**
   * The chat when the caller can view it in `scope` (a typed not_found
   * otherwise), or null for a conversation v1 chat, which has no
   * conversation events.
   */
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

/** One `core.chat.conversation.changed` item at Core's event `sequence`. */
function conversationChanged(
  scope: ChatScope,
  sequence: number,
  payload: Record<string, CanopyJsonValue>,
): Extract<WebCoreStreamFrame, { readonly kind: 'item' }> {
  const cursor = { daemonEpoch: WEB_CORE_CURSOR_EPOCH, sequence };
  const eventId = `core-event:${sequence}`;
  // Core's frame carries no time; this is when the change was relayed.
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
  // From now. The client read its snapshot before this open, so a change in
  // between would be lost; as the daemon replays its latest entry for a null
  // cursor, the stream opens with one resync change at the current snapshot
  // position, carrying its state version, and a client on an older revision
  // reads again. It is synthesized: eventAfter spans every Core event type,
  // so Core's latest event is usually a tool or message event this stream
  // filters out, and Core has no read for its latest conversation change.
  const { eventAfter, stateVersion, sessionId } = await chat.snapshot();
  const sequence = /^\d+$/.test(eventAfter) ? Number(eventAfter) : Number.NaN;
  if (!Number.isSafeInteger(sequence))
    throw refuse('internal', 'The chat has no readable event position.');
  // No Core event yet: nothing can have been missed.
  if (sequence === 0)
    return {
      from: { daemonEpoch: WEB_CORE_CURSOR_EPOCH, sequence },
      acceptedCursor: null,
      maxInFlight,
    };
  return {
    // Just before the resync item, so acknowledging it moves the cursor.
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

/** The frames of an SSE body; comments and data-less frames are skipped. */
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
      // A trailing CR waits for the next chunk: it may begin a CRLF.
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

/** JSON.parse yields JSON values only, so an object is a JSON object. */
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

/** A typed refusal ends the stream; anything else pauses it until a resume. */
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
    // Every (re)connect checks access again and follows the chat to its
    // current session: Core's sequence is global, so `after` still holds.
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
  // The stored opening item first, checked like any item before it is sent.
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
    // Checked per Core frame, and again before an item that waited for room
    // is sent: delivery stops at once.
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
    // Task rows and subagent prompts leave the server masked (CAN-9901).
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
  // Lazy: the store loads Prisma, which the manifest must not.
  const { ackWebCoreSubscription } = await import('@/lib/web-core/streams');
  const acknowledgedCursor = await ackWebCoreSubscription(
    connection,
    params.subscriptionId,
    params.cursor,
  );
  // Any stream of the connection acks here, each in its own cursor epoch
  // (a terminal attach in its daemon's, CAN-4160); a cursor from another
  // epoch moves nothing and is foreign.
  if (
    acknowledgedCursor === null ||
    acknowledgedCursor.daemonEpoch !== params.cursor.daemonEpoch
  )
    throw notFound;
  return { acknowledgedCursor };
}

/** Drops any stream subscription of the connection, whatever its method. */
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

/**
 * A shared chat viewer's access recheck for a stream of the chat, as the
 * cloud events route revalidates it (at most one read per 20 s while it
 * holds); null for the chat's owner.
 */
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
      // A desktop-key connection re-checks its key, as a browser
      // connection re-reads its session (CAN-5989).
      if (session.auth.kind === 'desktop-key')
        return (
          (await desktopKeyHolder(session.auth.userApiKeyId)) === actor.userId
        );
      const refreshed = await getCurrentSessionUser(session.request, {
        allowAnonymous: true,
        disableCookieCache: true,
        // A recheck never extends the session (CAN-7895).
        disableRefresh: true,
      });
      return refreshed.ok && refreshed.user.id === actor.userId;
    },
  );
}

/**
 * Core's replay for a cloud chat the caller can view, with every failure
 * typed or a pause; null for a conversation v1 chat.
 */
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
  // As the cloud client asks: task frames carry the agent task lineage.
  const agentTasks = await isCloudAgentTasksEnabledForChat(chat);
  // The cloud events route's shared-chat revalidation, unchanged.
  const revalidate = await chatViewerRecheck(session, actor);
  return {
    viewable: () => revalidate?.() ?? Promise.resolve(true),
    async snapshot() {
      const { snapshot } = await loadOwnedConversationSnapshot(chat, {
        limit: 1,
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

/** Core's replay for the chat `scope` names, as the caller may view it. */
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
    // The account families (CAN-6113) read the caller's realtime rows; the
    // chat family reads one chat's Core replay.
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
    // Items reach the client only over the connection's push stream.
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
