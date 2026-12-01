'use client';

// ---------------------------------------------------------------------------
// Browser subscription client for the realtime team-feed SSE gateway (CAN-389).
//
// Consumes the server-side stream shipped by CAN-387
// (`GET /api/account/organizations/[orgId]/stream?teamId=<optional>`). The gateway
// frames each event as `id: <sequence>\nevent: feed.item\ndata: <JSON
// RealtimeFeedEnvelope>\n\n` and advertises `retry: 3000`. The browser resumes
// a dropped connection with `Last-Event-ID`; a reconnect the gateway refuses
// is reopened by `openResilientEventStream`.
//
// This module is intentionally framework-light: `createFeedSubscription` is a
// plain controller that the React `useFeedSubscription` hook drives from a
// primitive-keyed effect (no re-create per render), mirroring the lifecycle
// shape of `../../components/portal/portal-event-poller.ts`.
// ---------------------------------------------------------------------------

import { useEffect, useRef, useState } from 'react';
import type { FeedItem, RealtimeFeedEnvelope } from '@canopy/protocol';
import { backendApiUrl } from '@/lib/backend-api/base';
import {
  subscribeRealtimeEnvelopes,
  type RealtimeStreamTransport,
  type RealtimeSubscription,
  type RealtimeSubscriptionState,
} from './realtime-envelope-stream';
import type { StreamEventSourceLike } from './resilient-event-stream';

/** Connection lifecycle surfaced to the consumer; see `RealtimeSubscriptionState`. */
export type FeedSubscriptionState = RealtimeSubscriptionState;

/** The subset of `EventSource` the controller uses; tests inject a stand-in. */
export type FeedEventSourceLike = StreamEventSourceLike;

export interface FeedSubscriptionOptions extends RealtimeStreamTransport {
  orgId: string;
  /** Optional sub-team scope; omitted for the org-wide feed. */
  teamId?: string;
  /** Invoked with the hydrated `FeedItem` for every `feed.item` frame. */
  onItem: (item: FeedItem) => void;
  /**
   * Invoked on every open after an interruption (not the first open). The consumer
   * should refetch the newest page to fill any gap beyond cursor replay.
   */
  onReconnect?: () => void;
  /** Invoked whenever the connection lifecycle state changes. */
  onStateChange?: (state: FeedSubscriptionState) => void;
  /** Base path for the teams API; overridable for tests. */
  basePath?: string;
}

export type FeedSubscription = RealtimeSubscription;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Lenient guard for a `RealtimeFeedEnvelope` carrying a `FeedItem`. Validates
 * the envelope frame and the feed item's discriminating base fields, trusting
 * the server for the per-type payload (mirrors `isFeedItem` in `team-api.ts`).
 */
function isRealtimeFeedEnvelope(value: unknown): value is RealtimeFeedEnvelope {
  if (!isRecord(value)) {
    return false;
  }
  const payload = value.payload;
  return (
    value.type === 'feed.item' &&
    typeof value.eventId === 'string' &&
    typeof value.occurredAt === 'string' &&
    typeof value.sequence === 'number' &&
    isRecord(payload) &&
    typeof payload.id === 'string' &&
    typeof payload.type === 'string'
  );
}

function buildStreamUrl(
  basePath: string,
  orgId: string,
  teamId?: string,
): string {
  const url = `${basePath}/${encodeURIComponent(orgId)}/stream`;
  return teamId ? `${url}?teamId=${encodeURIComponent(teamId)}` : url;
}

/**
 * Framework-agnostic controller around the realtime stream. Parses `feed.item`
 * frames, tracks the connection lifecycle, and fires `onReconnect` on every
 * open after an interruption, including a stream reopened after the gateway
 * refused a reconnect. Only the gateway's refusal (401, 403, 404) is
 * `disabled`.
 */
export function createFeedSubscription(
  options: FeedSubscriptionOptions,
): FeedSubscription {
  const basePath = options.basePath ?? backendApiUrl('/account/organizations');
  const url = buildStreamUrl(basePath, options.orgId, options.teamId);
  return subscribeRealtimeEnvelopes({
    url,
    eventType: 'feed.item',
    readPayload: (envelope) =>
      isRealtimeFeedEnvelope(envelope) ? envelope.payload : null,
    onPayload: (payload) => options.onItem(payload),
    onReconnect: () => options.onReconnect?.(),
    onStateChange: (state) => options.onStateChange?.(state),
    eventSourceFactory: options.eventSourceFactory,
    probe: options.probe,
    random: options.random,
  });
}

export interface UseFeedSubscriptionParams {
  orgId: string;
  teamId?: string;
  /** When `false`, no connection is opened and the state is `disabled`. */
  enabled?: boolean;
  onItem: (item: FeedItem) => void;
  onReconnect?: () => void;
}

/**
 * React binding for {@link createFeedSubscription}. Re-subscribes only when
 * `orgId`/`teamId`/`enabled` change (primitive deps) — the latest `onItem` /
 * `onReconnect` callbacks are read through refs so re-renders never tear down
 * and re-open the socket.
 */
export function useFeedSubscription(
  params: UseFeedSubscriptionParams,
): FeedSubscriptionState {
  const { orgId, teamId, enabled = true, onItem, onReconnect } = params;
  const [state, setState] = useState<FeedSubscriptionState>('connecting');

  const onItemRef = useRef(onItem);
  const onReconnectRef = useRef(onReconnect);
  useEffect(() => {
    onItemRef.current = onItem;
    onReconnectRef.current = onReconnect;
  }, [onItem, onReconnect]);

  useEffect(() => {
    if (!enabled || typeof EventSource === 'undefined') {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setState('disabled');
      return;
    }

    setState('connecting');
    const subscription = createFeedSubscription({
      orgId,
      teamId,
      onItem: (item) => onItemRef.current(item),
      onReconnect: () => onReconnectRef.current?.(),
      onStateChange: setState,
    });
    return () => subscription.close();
  }, [orgId, teamId, enabled]);

  return state;
}
