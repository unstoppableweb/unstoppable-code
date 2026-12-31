'use client';

import { useEffect, useRef, useState } from 'react';
import type {
  CreditPoolRealtimeSignal,
  RealtimeCreditPoolEnvelope,
} from '@canopy/protocol';
import { backendApiUrl } from '@/lib/backend-api/base';
import {
  subscribeRealtimeEnvelopes,
  type RealtimeStreamTransport,
  type RealtimeSubscription,
  type RealtimeSubscriptionState,
} from './realtime-envelope-stream';
import type { StreamEventSourceLike } from './resilient-event-stream';

export type CreditPoolSubscriptionState = RealtimeSubscriptionState;

export type CreditPoolEventSourceLike = StreamEventSourceLike;

export const USER_CREDIT_POOL_STREAM_PATH = '/account/billing/credits/stream';

export type CreditPoolSubscriptionTarget =
  | { streamUrl: string; orgId?: never; basePath?: never }
  | { streamUrl?: never; orgId: string; basePath?: string };

interface CreditPoolSubscriptionCallbacks extends RealtimeStreamTransport {
  identityKey?: string;
  onSignal: (signal: CreditPoolRealtimeSignal) => void;
  onReconnect?: () => void;
  onStateChange?: (state: CreditPoolSubscriptionState) => void;
}

export type CreditPoolSubscriptionOptions = CreditPoolSubscriptionTarget &
  CreditPoolSubscriptionCallbacks;

interface SharedCreditPoolStream {
  readonly subscription: CreditPoolSubscription;
  readonly listeners: Set<CreditPoolSubscriptionOptions>;
}

const sharedStreams = new Map<string, SharedCreditPoolStream>();

export type CreditPoolSubscription = RealtimeSubscription;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isRealtimeCreditPoolEnvelope(
  value: unknown,
): value is RealtimeCreditPoolEnvelope {
  if (!isRecord(value)) {
    return false;
  }
  const payload = value.payload;
  return (
    value.type === 'credit.pool' &&
    typeof value.eventId === 'string' &&
    typeof value.occurredAt === 'string' &&
    typeof value.sequence === 'number' &&
    isRecord(payload) &&
    typeof payload.balanceCredits === 'number'
  );
}

function buildStreamUrl(basePath: string, orgId: string): string {
  return `${basePath}/${encodeURIComponent(orgId)}/stream`;
}

export function createCreditPoolSubscription(
  options: CreditPoolSubscriptionOptions,
): CreditPoolSubscription {
  if (options.identityKey === undefined)
    return openCreditPoolSubscription(options);
  const key = JSON.stringify([
    options.identityKey,
    options.streamUrl ??
      options.basePath ??
      backendApiUrl('/account/organizations'),
    options.orgId ?? '',
  ]);
  const listener = { ...options };
  let entry = sharedStreams.get(key);
  if (!entry) {
    const listeners = new Set([listener]);
    const subscription = openCreditPoolSubscription({
      ...options,
      onSignal: (signal) =>
        listeners.forEach((listener) => listener.onSignal(signal)),
      onReconnect: () =>
        listeners.forEach((listener) => listener.onReconnect?.()),
      onStateChange: (state) =>
        listeners.forEach((listener) => listener.onStateChange?.(state)),
    });
    entry = { listeners, subscription };
    sharedStreams.set(key, entry);
  } else {
    entry.listeners.add(listener);
    options.onStateChange?.(entry.subscription.state);
  }
  const current = entry;
  let closed = false;
  return {
    get state() {
      return current.subscription.state;
    },
    close(): void {
      if (closed) return;
      closed = true;
      current.listeners.delete(listener);
      if (current.listeners.size === 0) {
        current.subscription.close();
        sharedStreams.delete(key);
      }
    },
  };
}

function openCreditPoolSubscription(
  options: CreditPoolSubscriptionOptions,
): CreditPoolSubscription {
  const url =
    options.streamUrl !== undefined
      ? options.streamUrl
      : buildStreamUrl(
          options.basePath ?? backendApiUrl('/account/organizations'),
          options.orgId,
        );
  return subscribeRealtimeEnvelopes({
    url,
    eventType: 'credit.pool',
    readPayload: (envelope) =>
      isRealtimeCreditPoolEnvelope(envelope) ? envelope.payload : null,
    onPayload: (payload) => options.onSignal(payload),
    onReconnect: () => options.onReconnect?.(),
    onStateChange: (state) => options.onStateChange?.(state),
    eventSourceFactory: options.eventSourceFactory,
    probe: options.probe,
    random: options.random,
  });
}

export interface UseCreditPoolSubscriptionParams {
  identityKey?: string;
  orgId: string;
  enabled?: boolean;
  onSignal: (signal: CreditPoolRealtimeSignal) => void;
  onReconnect?: () => void;
}

export function useCreditPoolSubscription(
  params: UseCreditPoolSubscriptionParams,
): CreditPoolSubscriptionState {
  const { orgId, identityKey, enabled = true, onSignal, onReconnect } = params;
  const [state, setState] = useState<CreditPoolSubscriptionState>('connecting');

  const onSignalRef = useRef(onSignal);
  const onReconnectRef = useRef(onReconnect);
  useEffect(() => {
    onSignalRef.current = onSignal;
    onReconnectRef.current = onReconnect;
  }, [onSignal, onReconnect]);

  useEffect(() => {
    if (!enabled || typeof EventSource === 'undefined') {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setState('disabled');
      return;
    }

    setState('connecting');
    const subscription = createCreditPoolSubscription({
      orgId,
      onSignal: (signal) => onSignalRef.current(signal),
      onReconnect: () => onReconnectRef.current?.(),
      onStateChange: setState,
    });
    return () => subscription.close();
  }, [orgId, enabled, identityKey]);

  return state;
}

export interface UseUserCreditPoolSubscriptionParams {
  identityKey?: string;
  enabled?: boolean;
  onSignal: (signal: CreditPoolRealtimeSignal) => void;
  onReconnect?: () => void;
}

export function useUserCreditPoolSubscription(
  params: UseUserCreditPoolSubscriptionParams,
): CreditPoolSubscriptionState {
  const { identityKey, enabled = true, onSignal, onReconnect } = params;
  const [state, setState] = useState<CreditPoolSubscriptionState>('connecting');

  const onSignalRef = useRef(onSignal);
  const onReconnectRef = useRef(onReconnect);
  useEffect(() => {
    onSignalRef.current = onSignal;
    onReconnectRef.current = onReconnect;
  }, [onSignal, onReconnect]);

  useEffect(() => {
    if (!enabled || typeof EventSource === 'undefined') {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setState('disabled');
      return;
    }

    setState('connecting');
    const subscription = createCreditPoolSubscription({
      streamUrl: backendApiUrl(USER_CREDIT_POOL_STREAM_PATH),
      identityKey,
      onSignal: (signal) => onSignalRef.current(signal),
      onReconnect: () => onReconnectRef.current?.(),
      onStateChange: setState,
    });
    return () => subscription.close();
  }, [enabled, identityKey]);

  return state;
}
