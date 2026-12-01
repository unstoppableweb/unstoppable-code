import { isCloudAgentTasksEnabledForChat } from '@/lib/feature-flags/cloud-agent-tasks';
import { SSE_HEADERS } from '@/lib/realtime/sse-core';
import {
  cloudLatencyContext,
  measureCloudLatency,
} from '@/lib/cloud/cloud-latency';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { resolveCloudChatAccess } from '@/lib/cloud/cloud-chat-access';
import {
  createFinishFrameTee,
  createTrailingDebounce,
} from '@/lib/cloud/cloud-billing';
import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import { runChatTurnEndEffects } from '@/lib/cloud/cloud-turn-end-effects';
import { loggerFor } from '@/lib/logger';
import { createCoreSseMetadataTransform } from '@/lib/cloud/core-sse-metadata';
import { createCloudTurnSenderStreamTransform } from '@/lib/cloud/cloud-turn-provenance-senders';
import {
  createContainerAccessRevalidator,
  createSharedWithMeAccessRevalidator,
} from '@/lib/shared-containers/container-auth';

// SSE must never be statically optimized or buffered by the framework.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const logger = loggerFor('cloud/events-stream');

/** Floor between usage syncs on one stream — a chatty turn must not fan out debits. */
const SYNC_DEBOUNCE_MS = 1000;
const DEFAULT_STREAM_MAX_LIFETIME_MS = 240_000;
const MAX_TIMER_MS = 2_147_483_647;

function streamMaxLifetimeMs(): number {
  const configured = Number(process.env.CLOUD_STREAM_MAX_LIFETIME_MS);
  // Round positive fractions up; out-of-range timers otherwise expire in 1 ms.
  return Number.isFinite(configured) &&
    configured > 0 &&
    configured <= MAX_TIMER_MS
    ? Math.ceil(configured)
    : DEFAULT_STREAM_MAX_LIFETIME_MS;
}

// upstream_end includes failures; it is not a success indicator.
type StreamEndReason =
  | 'access_revoked'
  | 'client_abort'
  | 'lifetime'
  | 'upstream_end';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

/**
 * Streaming proxy of the Core agent-session SSE stream. Cursor comes from
 * `?after=` (or the browser-managed `Last-Event-ID` on EventSource
 * reconnects). Core's framing passes through with one internal `data:` line
 * appended per application frame so the client can distinguish a current
 * `id:` from EventSource's inherited `lastEventId`. The route owns a lifetime
 * cap starting at the Core fetch (240 s by default, below the configured 300 s
 * Gateway timeout). EventSource reconnects with its last seen id; overrides
 * are supported but are not guaranteed to remain below the Gateway timeout.
 */
export const GET = cloudRoute(
  'chats/[chatId]/events/stream',
  async (request: Request, context: RouteContext) => {
    return cloudLatencyContext(request, async () => {
      // Past the cookie cache: a reconnect after the server ended the session
      // is refused, so the browser stops reconnecting (CAN-7895).
      const auth = await measureCloudLatency('auth', {}, () =>
        getCurrentSessionUser(request, {
          allowAnonymous: true,
          disableCookieCache: true,
        }),
      );
      if (!auth.ok) return auth.response;
      const { chatId } = await context.params;
      const access = await measureCloudLatency('ownership', { chatId }, () =>
        resolveCloudChatAccess(auth.user, chatId),
      );
      if (!access?.actor.capabilities.includes('VIEW')) {
        return jsonError(404, 'chat not found');
      }
      const chat = access.chat;
      const agentTasks = await isCloudAgentTasksEnabledForChat(chat);
      // Only an actor who can prompt the chat starts a rename attempt (Core
      // work on the owner's sandbox, FR-2); a viewer's stream still bills.
      const canPrompt =
        access.actor.isOwner || access.actor.capabilities.includes('PROMPT');
      const sessionUser = async (): Promise<{ id: number } | null> => {
        const refreshed = await getCurrentSessionUser(request, {
          allowAnonymous: true,
          disableCookieCache: true,
          // A recheck never extends the session (CAN-7895).
          disableRefresh: true,
        });
        return refreshed.ok ? refreshed.user : null;
      };
      // An owner's stream ends with their session, as a viewer's does with
      // their access (CAN-7895): no frame is sent after a failed check, and
      // the session is reread at most every 20 s.
      const revalidateAccess = access.actor.isOwner
        ? createSharedWithMeAccessRevalidator(access.actor.userId, sessionUser)
        : createContainerAccessRevalidator(
            access.actor.userId,
            access.actor.organizationExternalId,
            access.actor.containerExternalId,
            async () => (await sessionUser())?.id === access.actor.userId,
          );

      // Billing tee: core prices a message only once its turn finishes, so the
      // finish frame is the earliest moment the spend is knowable. Bytes are
      // enqueued untouched (see `createFinishFrameTee`). The turn-end effects
      // (usage sync, pending branch rename, watcher wake) are unawaited and
      // never fail the stream; the server sweep claims the same send marker,
      // so a stream that dies first still gets them (CAN-6105).
      const usageSync = createTrailingDebounce((): void => {
        void runChatTurnEndEffects(chatId, {
          source: 'stream',
          rename: canPrompt,
        });
      }, SYNC_DEBOUNCE_MS);
      const upstreamAbort = new AbortController();
      // EOF settles the fetch lifetime while buffered transformed bytes drain.
      let ended = false;
      let stopped = false;
      let stopBody: (error?: unknown, cancelled?: boolean) => void = () => {};
      const startedAt = Date.now();
      const settle = (reason: StreamEndReason): void => {
        if (ended) return;
        ended = true;
        clearTimeout(lifetimeTimer);
        request.signal.removeEventListener('abort', onClientAbort);
        logger.info('cloud.stream_ended', {
          chatExternalId: chatId,
          durationMs: Date.now() - startedAt,
          reason,
        });
      };
      const abort = (
        reason: 'access_revoked' | 'client_abort' | 'lifetime',
        cancelled = false,
      ): void => {
        if (stopped) return;
        settle(reason);
        stopped = true;
        const error = request.signal.aborted
          ? request.signal.reason
          : undefined;
        stopBody(error, cancelled);
        upstreamAbort.abort(error);
        // Clean EOF keeps the existing debounce window; cancellation must not
        // strand an already-earned trailing bill or wait for its network call.
        usageSync.flush();
      };
      const onClientAbort = (): void => abort('client_abort');
      const lifetimeTimer = setTimeout(
        () => abort('lifetime'),
        streamMaxLifetimeMs(),
      );
      request.signal.addEventListener('abort', onClientAbort, { once: true });
      if (request.signal.aborted) onClientAbort();

      let upstream: Response;
      try {
        const url = new URL(request.url);
        // Forward both cursors: Core gives the reconnect header precedence over
        // the initial attach query, preventing replay of an already-seen turn.
        upstream = await measureCloudLatency(
          'core_stream_connect',
          { chatId, agentSessionId: chat.coreAgentSessionId },
          () =>
            getCoreFacade().streamEvents(
              chat.accountId,
              chat.coreAgentSessionId,
              {
                after: url.searchParams.get('after') ?? undefined,
                lastEventId: request.headers.get('last-event-id') ?? undefined,
                signal: upstreamAbort.signal,
                agentTasks,
              },
            ),
        );
      } catch (error) {
        settle('upstream_end');
        throw error;
      }

      // Deliberately unconditional while cloud chat is pre-production: keeping a
      // legacy SSE shape would add cleanup debt. Test tabs open across a deploy
      // may need a reload; revisit version negotiation before production launch.
      const primer = new TextEncoder().encode(': primer\n\n');
      let body: ReadableStream<Uint8Array> | null = null;
      if (upstream.body === null) {
        settle('upstream_end');
      } else if (ended) {
        // Headers can win the fetch race after an abort has already settled us.
        void upstream.body.cancel().catch(() => {});
      } else {
        const upstreamReader = upstream.body.getReader();
        const tee = createFinishFrameTee((): void => {
          usageSync.trigger();
        });
        // A message an MCP agent sent shows its sender as it streams in, as
        // the snapshot attributes it (REG-3118).
        const senders = createCloudTurnSenderStreamTransform(chat.chatId);
        const metadata = createCoreSseMetadataTransform();
        const reader = metadata.readable.getReader();
        // Upstream failures retain the scheduled trailing debounce. Only local
        // client or lifetime aborts flush it immediately.
        const fail = (error: unknown): void => {
          if (stopped) return;
          settle('upstream_end');
          stopped = true;
          stopBody(error);
          upstreamAbort.abort();
        };
        // Observe EOF and errors independently of a blocked transform write.
        void upstreamReader.closed
          .then(() => settle('upstream_end'))
          .catch(fail);
        const source = new ReadableStream<Uint8Array>(
          {
            async pull(controller): Promise<void> {
              try {
                const chunk = await upstreamReader.read();
                if (stopped) return;
                if (chunk.done) {
                  settle('upstream_end');
                  controller.close();
                } else controller.enqueue(chunk.value);
              } catch (error) {
                fail(error);
              }
            },
            cancel: () => upstreamReader.cancel(),
          },
          { highWaterMark: 0 },
        );

        body = new ReadableStream<Uint8Array>(
          {
            start(controller): void {
              // Keep the primer on the owned stream so lifetime/abort cleanup
              // closes the outward response even if no further pull occurs.
              controller.enqueue(primer);
              stopBody = (error, cancelled): void => {
                if (!cancelled) {
                  if (error === undefined) controller.close();
                  else controller.error(error);
                }
                void upstreamReader.cancel().catch(() => {});
                void reader.cancel().catch(() => {});
              };
            },
            async pull(controller): Promise<void> {
              try {
                if (revalidateAccess && !(await revalidateAccess())) {
                  abort('access_revoked');
                  return;
                }
                const chunk = await reader.read();
                if (stopped) return;
                if (chunk.done) {
                  settle('upstream_end');
                  stopped = true;
                  controller.close();
                } else {
                  if (revalidateAccess && !(await revalidateAccess())) {
                    abort('access_revoked');
                    return;
                  }
                  controller.enqueue(chunk.value);
                }
              } catch (error) {
                fail(error);
              }
            },
            cancel: () => abort('client_abort', true),
          },
          { highWaterMark: 0 },
        );
        // A pull-driven boundary bounds read-ahead and can close even when the
        // consumer stops reading. Every pipe rejection has an owned observer.
        void source
          .pipeTo(tee.writable, { signal: upstreamAbort.signal })
          .catch(fail);
        void tee.readable
          .pipeTo(senders.writable, { signal: upstreamAbort.signal })
          .catch(fail);
        void senders.readable
          .pipeTo(metadata.writable, { signal: upstreamAbort.signal })
          .catch(fail);
      }

      const responseBody =
        body ??
        new ReadableStream<Uint8Array>(
          {
            start(controller): void {
              controller.enqueue(primer);
              controller.close();
            },
          },
          { highWaterMark: 0 },
        );
      return new Response(responseBody, {
        status: 200,
        headers: SSE_HEADERS,
      });
    });
  },
);
