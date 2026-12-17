// ---------------------------------------------------------------------------
// The browser side of the owner-scoped realtime streams (`sse-core.ts`): one
// subscription to one envelope type, on the shared resilient stream.
//
// The feed, plan, run and credit-pool subscriptions differ only in their URL,
// event type and payload check. Each signal is a hint to refetch over the
// durable read path, so after any interruption the consumer's `onReconnect`
// refetches to cover what a replay cannot.
// ---------------------------------------------------------------------------

import {
  openResilientEventStream,
  type ResilientEventStreamState,
  type StreamEventSourceLike,
  type StreamProbe,
} from './resilient-event-stream';

/**
 * - `connecting`: the first connection is in flight.
 * - `open`: connected and receiving events.
 * - `reconnecting`: the connection dropped and a new one is being opened.
 * - `disabled`: the gateway refused the subscription (streams gated off,
 *   404, or no session or access). Consumers keep a manual refresh.
 */
export type RealtimeSubscriptionState =
  | 'connecting'
  | 'open'
  | 'reconnecting'
  | 'disabled';

/** Test seams for the underlying stream. */
export interface RealtimeStreamTransport {
  /** Replaceable `EventSource` factory so tests can inject a stub. */
  readonly eventSourceFactory?: (url: string) => StreamEventSourceLike;
  /** Replaceable route status probe used before a refused stream reopens. */
  readonly probe?: StreamProbe;
  /** Jitter source for the reopen backoff. */
  readonly random?: () => number;
}

export interface RealtimeSubscription {
  readonly state: RealtimeSubscriptionState;
  /** Close the stream and stop emitting state changes. Idempotent. */
  close(): void;
}

function subscriptionState(
  state: ResilientEventStreamState,
): RealtimeSubscriptionState {
  return state === 'refused' ? 'disabled' : state;
}

/** Add the realtime replay cursor (`?after=`, read by `parseCursor`). */
function urlFrom(url: string, position: string | undefined): string {
  if (position === undefined) return url;
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}after=${encodeURIComponent(position)}`;
}

/**
 * Subscribe to the `eventType` frames of a realtime stream. Each frame whose
 * JSON envelope `readPayload` accepts is passed to `onPayload`; malformed
 * frames are ignored. `onReconnect` runs on every open after an
 * interruption.
 */
export function subscribeRealtimeEnvelopes<TPayload>(
  options: RealtimeStreamTransport & {
    readonly url: string;
    readonly eventType: string;
    readonly readPayload: (envelope: unknown) => TPayload | null;
    readonly onPayload: (payload: TPayload) => void;
    readonly onReconnect?: () => void;
    readonly onStateChange?: (state: RealtimeSubscriptionState) => void;
    /** The refusal's status (401, 403 or 404), before the state turns `disabled`. */
    readonly onRefused?: (status: number) => void;
  },
): RealtimeSubscription {
  const stream = openResilientEventStream({
    url: (position) => urlFrom(options.url, position),
    on: {
      [options.eventType]: (event) => {
        if (typeof event.data !== 'string') return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(event.data);
        } catch {
          return;
        }
        const payload = options.readPayload(parsed);
        if (payload !== null) options.onPayload(payload);
      },
    },
    onOpen: (reopened) => {
      if (reopened) options.onReconnect?.();
    },
    onStateChange: (state) => options.onStateChange?.(subscriptionState(state)),
    ...(options.onRefused === undefined
      ? {}
      : { onRefused: options.onRefused }),
    ...(options.eventSourceFactory === undefined
      ? {}
      : { eventSourceFactory: options.eventSourceFactory }),
    ...(options.probe === undefined ? {} : { probe: options.probe }),
    ...(options.random === undefined ? {} : { random: options.random }),
  });
  return {
    get state() {
      return subscriptionState(stream.state);
    },
    close: () => stream.close(),
  };
}
