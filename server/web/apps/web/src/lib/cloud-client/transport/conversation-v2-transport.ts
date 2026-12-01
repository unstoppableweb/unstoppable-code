import { secretRequestCapabilityHeaders } from '@/lib/cloud-client/agent-secret-requests';
import {
  CLOUD_TURN_BOUND_SESSION_HEADER,
  CLOUD_TURN_DELIVERY_ATTEMPT_HEADER,
  CLOUD_TURN_REQUEST_ID_HEADER,
} from '@/lib/backend-api/request-headers';
import { parseCoreSsePayload } from '@/lib/cloud/core-sse-metadata';
import {
  maybeParseConversationCoreError,
  parseConversationAcceptedTurn,
  parseQueuedTurnEditHoldReceipt,
  parseQueuedTurnEditHoldReleaseReceipt,
  type QueuedTurnEditHoldInput,
  parseConversationChangedEvent,
  parseConversationCommandReceipt,
  parseConversationDiscoveryMetadata,
  parseConversationHistoryPage,
  parseConversationRecoveryRequired,
  parseConversationSnapshot,
  type ConversationAcceptedTurn,
  type ConversationCommandReceipt,
  type ConversationDiscoveryMetadata,
  type ConversationHistoryPage,
  type ConversationCommandInput,
  type ConversationSnapshot,
} from '@/lib/cloud/conversation-v2-wire';
import { backendApiUrl, fetchBackendUrl } from '@/lib/backend-api/base';
import { WEB_CLIENT_SURFACE_HEADERS } from '@/lib/cloud-client/client-surface';
import { classifyCloudSendError } from './send-error';
import {
  type ConversationAdapterKind,
  type ConversationBinding,
  type ConversationResult,
  type ConversationTransportSendInput,
  ConversationTransportError,
  type ConversationRequestBound,
  conversationRequestBound,
  type ConversationStreamSink,
} from './conversation-v2-transport-contract';

export interface ConversationV2TransportOptions {
  /**
   * Receives BACKEND-RELATIVE paths (the path after `/api`). The default
   * resolves them against the backend base — see `lib/backend-api/base.ts`.
   */
  readonly fetch?: typeof fetch;
  readonly eventSource?: ConversationEventSourceConstructor;
}

interface ConversationEventSource {
  readonly readyState: number;
  onerror: ((event: Event) => unknown) | null;
  onopen: ((event: Event) => unknown) | null;
  addEventListener(type: string, listener: EventListener): void;
  close(): void;
}

interface ConversationEventSourceConstructor {
  new (url: string | URL, init?: EventSourceInit): ConversationEventSource;
}

const STREAM_EVENTS = [
  'conversation.changed',
  'conversation.recovery_required',
  'message.start',
  'message.delta',
  'message.reasoning',
  'message.finish',
  'artifact.created',
  'tool.call',
  'tool.result',
  'harness.event',
  'task.upsert',
  'harness.warning',
  // The agent asked a question or for a tool approval, or one settled (CAN-5654).
  'interaction.requested',
  'approval.requested',
  'interaction.resolved',
  'error',
] as const;

async function responseBody(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function responseError(body: unknown): { code?: string; message?: string } {
  if (typeof body !== 'object' || body === null) return {};
  const error = Reflect.get(body, 'error');
  if (typeof error === 'string') return { message: error };
  if (typeof error !== 'object' || error === null) return {};
  const code = Reflect.get(error, 'code');
  const message = Reflect.get(error, 'message');
  return {
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof message === 'string' ? { message } : {}),
  };
}

export function createConversationV2Transport(
  options: ConversationV2TransportOptions = {},
) {
  const fetchImpl = options.fetch ?? fetchBackendUrl;
  let generation = 0;
  let discoverySequence = 0;
  let current: ConversationBinding | undefined;
  const controllers = new Set<AbortController>();
  const attachments = new Set<ConversationEventSource>();

  const isCurrent = (binding: ConversationBinding, chatId?: string): boolean =>
    current?.bindingGeneration === binding.bindingGeneration &&
    current.chatId === binding.chatId &&
    current.sessionId === binding.sessionId &&
    current.protocolVersion === binding.protocolVersion &&
    (chatId === undefined || binding.chatId === chatId);

  const assertCurrent = (
    binding: ConversationBinding,
    chatId?: string,
  ): void => {
    if (!isCurrent(binding, chatId)) {
      throw new ConversationTransportError(
        'Conversation binding was replaced',
        {
          stale: true,
        },
      );
    }
  };

  const bind = (
    chatId: string,
    metadata: ConversationDiscoveryMetadata & {
      adapter: ConversationAdapterKind;
    },
  ): ConversationBinding => {
    if (
      (metadata.protocolVersion === 2) !==
      (metadata.adapter === 'conversation-v2')
    ) {
      throw new ConversationTransportError(
        'Conversation adapter does not match its durable protocol',
      );
    }
    discoverySequence += 1;
    for (const controller of controllers) controller.abort();
    controllers.clear();
    for (const attachment of attachments) attachment.close();
    attachments.clear();
    current = { ...metadata, chatId, bindingGeneration: ++generation };
    return current;
  };

  const request = async <
    T extends { readonly protocolVersion: 1 | 2; readonly sessionId: string },
  >(
    url: string,
    binding: ConversationBinding,
    parser: (value: unknown) => T,
    init: RequestInit & Partial<ConversationRequestBound> = {},
    uncertain?: { clientRequestId: string },
    /** Whether a value names the session the server moved the chat to. */
    reboundTo?: (value: T) => boolean,
  ): Promise<ConversationResult<T>> => {
    assertCurrent(binding, binding.chatId);
    const controller = new AbortController();
    const { timeoutMs, timeoutNotice, ...fetchInit } = init;
    // Only this request's own deadline reads as a timeout; binding
    // replacement and other aborts keep their own outcomes.
    let timedOut = false;
    const timeout =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs);
    controllers.add(controller);
    try {
      const response = await fetchImpl(url, {
        ...fetchInit,
        signal: controller.signal,
      });
      const body = await responseBody(response);
      assertCurrent(binding);
      if (timedOut) throw new Error('Conversation request timed out');
      if (!response.ok) {
        const coreError = maybeParseConversationCoreError(body);
        const failure = responseError(body);
        const classified = classifyCloudSendError(
          response.status,
          body,
          response.headers,
        );
        throw new ConversationTransportError(
          failure.message ??
            `Conversation request failed with status ${response.status}`,
          {
            status: response.status,
            retryable:
              classified.kind === 'retryable' ||
              coreError?.code === 'AGENT_SESSION_QUEUE_CAPACITY_EXCEEDED',
            uncertain:
              uncertain !== undefined &&
              (response.status >= 500 || response.status === 408),
            coreError,
            code: failure.code ?? coreError?.code,
            clientRequestId: uncertain?.clientRequestId,
            retryAfterMs: classified.retryAfterMs,
          },
        );
      }
      try {
        const value = parser(body);
        assertCurrent(binding);
        if (
          value.protocolVersion === binding.protocolVersion &&
          reboundTo?.(value) === true
        ) {
          // A worktree rebuild continued the chat on a fresh session at this
          // turn, server-side (REG-3022 C3), and the server says so: Core
          // accepted the turn there. Delivered; the binding must follow.
          return { binding, value, rebound: true };
        }
        if (
          value.sessionId !== binding.sessionId ||
          value.protocolVersion !== binding.protocolVersion
        ) {
          throw new ConversationTransportError(
            'Conversation response does not match its binding',
            { stale: true, uncertain: uncertain !== undefined },
          );
        }
        return { binding, value };
      } catch (error) {
        if (error instanceof ConversationTransportError) throw error;
        throw new ConversationTransportError(
          error instanceof Error
            ? error.message
            : 'Unreadable conversation response',
          {
            status: response.status,
            retryable: true,
            uncertain: uncertain !== undefined,
            clientRequestId: uncertain?.clientRequestId,
          },
        );
      }
    } catch (error) {
      if (!isCurrent(binding)) {
        throw new ConversationTransportError(
          'Conversation binding was replaced',
          {
            stale: true,
          },
        );
      }
      if (timedOut) {
        throw new ConversationTransportError(
          timeoutNotice ?? 'Conversation request timed out',
          {
            retryable: true,
            uncertain: uncertain !== undefined,
            clientRequestId: uncertain?.clientRequestId,
          },
        );
      }
      if (error instanceof ConversationTransportError) throw error;
      throw new ConversationTransportError(
        error instanceof Error ? error.message : 'Conversation request failed',
        {
          retryable: true,
          uncertain: uncertain !== undefined,
          clientRequestId: uncertain?.clientRequestId,
        },
      );
    } finally {
      clearTimeout(timeout);
      controllers.delete(controller);
    }
  };

  return {
    bind,

    /**
     * Binds a v2 session the chat's web core thread named (CAN-6509), with no
     * REST discovery: the next generation fences every REST request after it.
     */
    adopt(
      chatId: string,
      metadata: { readonly sessionId: string; readonly protocolVersion: 2 },
    ): ConversationBinding {
      return bind(chatId, { ...metadata, adapter: 'conversation-v2' });
    },

    async discover(
      chatId: string,
      beforeBind?: (metadata: ConversationDiscoveryMetadata) => Promise<void>,
      discoverOptions?: { readonly priority?: RequestPriority },
    ): Promise<ConversationBinding> {
      const attempt = ++discoverySequence;
      const controller = new AbortController();
      controllers.add(controller);
      let metadata: ConversationDiscoveryMetadata;
      try {
        const response = await fetchImpl(
          `/cloud/chats/${encodeURIComponent(chatId)}/conversation/discovery`,
          {
            signal: controller.signal,
            ...(discoverOptions?.priority === undefined
              ? {}
              : { priority: discoverOptions.priority }),
          },
        );
        const body = await responseBody(response);
        if (attempt !== discoverySequence) {
          throw new ConversationTransportError(
            'Conversation discovery was replaced',
            { stale: true },
          );
        }
        if (!response.ok) {
          throw new ConversationTransportError(
            `Conversation discovery failed with status ${response.status}`,
            {
              status: response.status,
              retryable: response.status === 429 || response.status >= 500,
            },
          );
        }
        try {
          const discoveryBody =
            typeof body === 'object' &&
            body !== null &&
            !Array.isArray(body) &&
            !Object.hasOwn(body, 'protocolVersion') &&
            typeof Reflect.get(body, 'sessionId') === 'string'
              ? { ...body, protocolVersion: 1 }
              : body;
          metadata = parseConversationDiscoveryMetadata(discoveryBody);
        } catch (error) {
          throw new ConversationTransportError(
            error instanceof Error
              ? error.message
              : 'Unreadable conversation discovery',
            { status: response.status, retryable: true },
          );
        }
      } catch (error) {
        if (attempt !== discoverySequence) {
          throw new ConversationTransportError(
            'Conversation discovery was replaced',
            { stale: true },
          );
        }
        if (error instanceof ConversationTransportError) throw error;
        throw new ConversationTransportError(
          error instanceof Error
            ? error.message
            : 'Conversation discovery failed',
          { retryable: true },
        );
      } finally {
        controllers.delete(controller);
      }
      // Runs before bind() tears down the current binding, so a rejection
      // leaves the current binding and its streams live.
      await beforeBind?.(metadata);
      if (attempt !== discoverySequence) {
        throw new ConversationTransportError(
          'Conversation discovery was replaced',
          { stale: true },
        );
      }
      return bind(chatId, {
        ...metadata,
        adapter: metadata.protocolVersion === 2 ? 'conversation-v2' : 'legacy',
      });
    },

    snapshot(
      chatId: string,
      binding: ConversationBinding,
      cursor?: string,
      limit?: number,
    ): Promise<
      ConversationResult<ConversationSnapshot | ConversationHistoryPage>
    > {
      const query = new URLSearchParams();
      if (cursor !== undefined) query.set('cursor', cursor);
      if (limit !== undefined) query.set('limit', String(limit));
      const suffix = query.size > 0 ? `?${query.toString()}` : '';
      assertCurrent(binding, chatId);
      return request(
        `/cloud/chats/${encodeURIComponent(chatId)}/conversation${suffix}`,
        binding,
        (value): ConversationSnapshot | ConversationHistoryPage =>
          cursor === undefined
            ? parseConversationSnapshot(value)
            : parseConversationHistoryPage(value),
      );
    },

    send(
      chatId: string,
      binding: ConversationBinding,
      input: ConversationTransportSendInput,
    ): Promise<ConversationResult<ConversationAcceptedTurn>> {
      assertCurrent(binding, chatId);
      const { requestId, deliveryRetry, ...body } = input;
      return request(
        `/cloud/chats/${encodeURIComponent(chatId)}/conversation/turns`,
        binding,
        parseConversationAcceptedTurn,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...WEB_CLIENT_SURFACE_HEADERS,
            // This browser can answer the agent's secret requests.
            ...secretRequestCapabilityHeaders(),
            [CLOUD_TURN_DELIVERY_ATTEMPT_HEADER]:
              deliveryRetry === true ? 'retry' : 'initial',
            ...(requestId === undefined
              ? {}
              : { [CLOUD_TURN_REQUEST_ID_HEADER]: requestId }),
            // The session this binding is on: the server declares a rebind an
            // earlier request made from it (REG-3022 FS-I1).
            [CLOUD_TURN_BOUND_SESSION_HEADER]: binding.sessionId,
          },
          body: JSON.stringify(body),
        },
        { clientRequestId: input.clientRequestId },
        (value) =>
          value.sessionRebound?.fromSessionId === binding.sessionId &&
          value.sessionRebound.toSessionId === value.sessionId,
      );
    },

    command(
      chatId: string,
      binding: ConversationBinding,
      turnId: string,
      operation: 'edit' | 'cancel' | 'promote',
      input: ConversationCommandInput,
    ): Promise<ConversationResult<ConversationCommandReceipt>> {
      assertCurrent(binding, chatId);
      return request(
        `/cloud/chats/${encodeURIComponent(chatId)}/conversation/turns/${encodeURIComponent(turnId)}/${operation}`,
        binding,
        (body) => {
          const receipt = parseConversationCommandReceipt(body);
          if (
            receipt.commandId !== input.commandId ||
            (operation === 'edit' &&
              (receipt.kind !== 'edited' || receipt.turn.turnId !== turnId)) ||
            (operation === 'cancel' &&
              (receipt.kind !== 'cancelled' ||
                receipt.turn.turnId !== turnId)) ||
            (operation === 'promote' && receipt.kind !== 'promoted')
          ) {
            throw new Error(
              'Conversation command receipt does not match its request',
            );
          }
          return receipt;
        },
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [CLOUD_TURN_BOUND_SESSION_HEADER]: binding.sessionId,
          },
          body: JSON.stringify(input),
          ...conversationRequestBound(operation),
        },
        { clientRequestId: input.commandId },
      );
    },

    async editHold(
      chatId: string,
      binding: ConversationBinding,
      turnId: string,
      input: QueuedTurnEditHoldInput,
    ) {
      assertCurrent(binding, chatId);
      const body =
        input.operation === 'acquire'
          ? { clientKey: input.clientKey }
          : { holdId: input.holdId };
      return request(
        `/cloud/chats/${encodeURIComponent(chatId)}/conversation/turns/${encodeURIComponent(turnId)}/hold/${input.operation}`,
        binding,
        (value) => {
          const receipt =
            input.operation === 'release'
              ? parseQueuedTurnEditHoldReleaseReceipt(value)
              : parseQueuedTurnEditHoldReceipt(value);
          if (
            receipt.turnId !== turnId ||
            (input.operation === 'renew' &&
              (!('holdId' in receipt) || receipt.holdId !== input.holdId))
          ) {
            throw new Error(
              'Queued edit hold receipt does not match its request',
            );
          }
          return receipt;
        },
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [CLOUD_TURN_BOUND_SESSION_HEADER]: binding.sessionId,
          },
          body: JSON.stringify(body),
          ...conversationRequestBound('hold'),
        },
      );
    },

    // Only teardown uses this captured binding, and only while its account
    // generation remains authorized. Normal requests still require isCurrent.
    async releaseCapturedEditHold(
      binding: ConversationBinding,
      turnId: string,
      holdId: string,
      authorized: () => boolean,
    ): Promise<void> {
      if (!authorized()) return;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5_000);
      try {
        const response = await fetchImpl(
          `/cloud/chats/${encodeURIComponent(binding.chatId)}/conversation/turns/${encodeURIComponent(turnId)}/hold/release`,
          {
            method: 'POST',
            signal: controller.signal,
            keepalive: true,
            headers: {
              'Content-Type': 'application/json',
              [CLOUD_TURN_BOUND_SESSION_HEADER]: binding.sessionId,
            },
            body: JSON.stringify({ holdId }),
          },
        );
        if (!authorized()) return;
        if (!response.ok)
          throw new Error('Queued edit hold cleanup was refused');
        const receipt = parseQueuedTurnEditHoldReleaseReceipt(
          await responseBody(response),
        );
        if (
          receipt.sessionId !== binding.sessionId ||
          receipt.turnId !== turnId
        )
          throw new Error(
            'Queued edit hold cleanup does not match its request',
          );
      } finally {
        clearTimeout(timeout);
      }
    },

    attach(
      chatId: string,
      binding: ConversationBinding,
      streamResume: string,
      sink: ConversationStreamSink,
    ): () => void {
      assertCurrent(binding, chatId);
      let active = true;
      const EventSourceImpl = options.eventSource ?? globalThis.EventSource;
      if (EventSourceImpl === undefined) {
        throw new ConversationTransportError('EventSource is unavailable');
      }
      // `withCredentials` is load-bearing cross-origin: without it the browser
      // omits the session cookie and the stream silently 401s.
      const source = new EventSourceImpl(
        backendApiUrl(
          `/cloud/chats/${encodeURIComponent(chatId)}/events/stream?after=${encodeURIComponent(streamResume)}`,
        ),
        { withCredentials: true },
      );
      attachments.add(source);
      // Not delivering until the first open, however long the handshake takes.
      sink.onOpenChange?.(false);
      for (const event of STREAM_EVENTS) {
        source.addEventListener(event, (raw): void => {
          if (!active || !isCurrent(binding)) return;
          if (!(raw instanceof MessageEvent)) return;
          try {
            const parsed = parseCoreSsePayload(raw.data);
            const payload: unknown = JSON.parse(parsed.data);
            const streamToken =
              parsed.hasOwnEventId === false || raw.lastEventId.length === 0
                ? undefined
                : raw.lastEventId;
            if (event === 'conversation.recovery_required') {
              const value = parseConversationRecoveryRequired(payload);
              if (
                value.sessionId !== binding.sessionId ||
                value.protocolVersion !== binding.protocolVersion
              )
                return;
              sink.onRecoveryRequired({ binding, value });
              return;
            }
            const changed =
              event === 'conversation.changed'
                ? parseConversationChangedEvent(payload)
                : undefined;
            if (
              changed !== undefined &&
              (changed.sessionId !== binding.sessionId ||
                changed.protocolVersion !== binding.protocolVersion)
            )
              return;
            sink.onFrame({
              binding,
              event,
              ...(streamToken === undefined ? {} : { streamToken }),
              payload,
              ...(changed === undefined ? {} : { changed }),
            });
          } catch (error) {
            sink.onError(
              error instanceof Error
                ? error
                : new Error('Unreadable stream frame'),
            );
          }
        });
      }
      source.onerror = (): void => {
        if (!active || !isCurrent(binding)) return;
        if (source.readyState === 2)
          sink.onError(new Error('Conversation event stream failed'));
        else if (source.readyState === 0) sink.onOpenChange?.(false);
      };
      source.onopen = (): void => {
        if (active && isCurrent(binding)) sink.onOpenChange?.(true);
      };
      return (): void => {
        active = false;
        attachments.delete(source);
        source.close();
      };
    },

    invalidate(): void {
      discoverySequence += 1;
      for (const controller of controllers) controller.abort();
      controllers.clear();
      for (const attachment of attachments) attachment.close();
      attachments.clear();
      current = undefined;
      generation += 1;
    },
  };
}

export type ConversationV2Transport = ReturnType<
  typeof createConversationV2Transport
>;
