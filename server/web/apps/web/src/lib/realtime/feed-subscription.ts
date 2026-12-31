'use client';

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

export type FeedSubscriptionState = RealtimeSubscriptionState;

export type FeedEventSourceLike = StreamEventSourceLike;

export interface FeedSubscriptionOptions extends RealtimeStreamTransport {
  orgId: string;
  teamId?: string;
  onItem: (item: FeedItem) => void;
  onReconnect?: () => void;
  onStateChange?: (state: FeedSubscriptionState) => void;
  basePath?: string;
}

export type FeedSubscription = RealtimeSubscription;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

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
  enabled?: boolean;
  onItem: (item: FeedItem) => void;
  onReconnect?: () => void;
}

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
