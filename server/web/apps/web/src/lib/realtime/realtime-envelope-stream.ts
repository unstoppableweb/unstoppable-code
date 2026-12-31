import {
  openResilientEventStream,
  type ResilientEventStreamState,
  type StreamEventSourceLike,
  type StreamProbe,
} from './resilient-event-stream';

export type RealtimeSubscriptionState =
  | 'connecting'
  | 'open'
  | 'reconnecting'
  | 'disabled';

export interface RealtimeStreamTransport {
  readonly eventSourceFactory?: (url: string) => StreamEventSourceLike;
  readonly probe?: StreamProbe;
  readonly random?: () => number;
}

export interface RealtimeSubscription {
  readonly state: RealtimeSubscriptionState;
  close(): void;
}

function subscriptionState(
  state: ResilientEventStreamState,
): RealtimeSubscriptionState {
  return state === 'refused' ? 'disabled' : state;
}

function urlFrom(url: string, position: string | undefined): string {
  if (position === undefined) return url;
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}after=${encodeURIComponent(position)}`;
}

export function subscribeRealtimeEnvelopes<TPayload>(
  options: RealtimeStreamTransport & {
    readonly url: string;
    readonly eventType: string;
    readonly readPayload: (envelope: unknown) => TPayload | null;
    readonly onPayload: (payload: TPayload) => void;
    readonly onReconnect?: () => void;
    readonly onStateChange?: (state: RealtimeSubscriptionState) => void;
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
