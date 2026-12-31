'use client';

import { useEffect, useRef, useState } from 'react';
import type { RealtimeRunEnvelope, RunRealtimeSignal } from '@canopy/protocol';
import { backendApiUrl } from '@/lib/backend-api/base';
import {
  subscribeRealtimeEnvelopes,
  type RealtimeStreamTransport,
  type RealtimeSubscription,
  type RealtimeSubscriptionState,
} from './realtime-envelope-stream';
import type { StreamEventSourceLike } from './resilient-event-stream';

export type RunSubscriptionState = RealtimeSubscriptionState;

export type RunEventSourceLike = StreamEventSourceLike;

export interface RunSubscriptionOptions extends RealtimeStreamTransport {
  runId: string;
  onSignal: (signal: RunRealtimeSignal) => void;
  onReconnect?: () => void;
  onStateChange?: (state: RunSubscriptionState) => void;
  basePath?: string;
}

export type RunSubscription = RealtimeSubscription;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isRealtimeRunEnvelope(value: unknown): value is RealtimeRunEnvelope {
  if (!isRecord(value)) {
    return false;
  }
  const payload = value.payload;
  return (
    value.type === 'run.detail' &&
    typeof value.eventId === 'string' &&
    typeof value.occurredAt === 'string' &&
    typeof value.sequence === 'number' &&
    isRecord(payload) &&
    typeof payload.runId === 'string' &&
    typeof payload.commentRevision === 'number'
  );
}

function buildStreamUrl(basePath: string, runId: string): string {
  return `${basePath}/${encodeURIComponent(runId)}/stream`;
}

export function createRunSubscription(
  options: RunSubscriptionOptions,
): RunSubscription {
  const basePath = options.basePath ?? backendApiUrl('/account/runs');
  const url = buildStreamUrl(basePath, options.runId);
  return subscribeRealtimeEnvelopes({
    url,
    eventType: 'run.detail',
    readPayload: (envelope) =>
      isRealtimeRunEnvelope(envelope) ? envelope.payload : null,
    onPayload: (payload) => options.onSignal(payload),
    onReconnect: () => options.onReconnect?.(),
    onStateChange: (state) => options.onStateChange?.(state),
    eventSourceFactory: options.eventSourceFactory,
    probe: options.probe,
    random: options.random,
  });
}

export interface UseRunSubscriptionParams {
  runId: string;
  enabled?: boolean;
  onSignal: (signal: RunRealtimeSignal) => void;
  onReconnect?: () => void;
}

export function useRunSubscription(
  params: UseRunSubscriptionParams,
): RunSubscriptionState {
  const { runId, enabled = true, onSignal, onReconnect } = params;
  const [state, setState] = useState<RunSubscriptionState>('connecting');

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
    const subscription = createRunSubscription({
      runId,
      onSignal: (signal) => onSignalRef.current(signal),
      onReconnect: () => onReconnectRef.current?.(),
      onStateChange: setState,
    });
    return () => subscription.close();
  }, [runId, enabled]);

  return state;
}
