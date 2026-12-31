'use client';

import { useEffect, useRef, useState } from 'react';
import type {
  PlanRealtimeSignal,
  RealtimePlanEnvelope,
} from '@canopy/protocol';
import { backendApiUrl } from '@/lib/backend-api/base';
import {
  subscribeRealtimeEnvelopes,
  type RealtimeStreamTransport,
  type RealtimeSubscription,
  type RealtimeSubscriptionState,
} from './realtime-envelope-stream';
import type { StreamEventSourceLike } from './resilient-event-stream';

export type PlanSubscriptionState = RealtimeSubscriptionState;

export type PlanEventSourceLike = StreamEventSourceLike;

export interface PlanSubscriptionOptions extends RealtimeStreamTransport {
  planId: string;
  onSignal: (signal: PlanRealtimeSignal) => void;
  onReconnect?: () => void;
  onRefused?: (status: number) => void;
  onStateChange?: (state: PlanSubscriptionState) => void;
  basePath?: string;
}

export type PlanSubscription = RealtimeSubscription;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isRealtimePlanEnvelope(value: unknown): value is RealtimePlanEnvelope {
  if (!isRecord(value)) {
    return false;
  }
  const payload = value.payload;
  return (
    value.type === 'plan.detail' &&
    typeof value.eventId === 'string' &&
    typeof value.occurredAt === 'string' &&
    typeof value.sequence === 'number' &&
    isRecord(payload) &&
    typeof payload.planId === 'string' &&
    typeof payload.revision === 'number'
  );
}

function buildStreamUrl(basePath: string, planId: string): string {
  return `${basePath}/${encodeURIComponent(planId)}/stream`;
}

export function createPlanSubscription(
  options: PlanSubscriptionOptions,
): PlanSubscription {
  const basePath = options.basePath ?? backendApiUrl('/account/plans');
  const url = buildStreamUrl(basePath, options.planId);
  let opened = false;
  return subscribeRealtimeEnvelopes({
    url,
    eventType: 'plan.detail',
    readPayload: (envelope) =>
      isRealtimePlanEnvelope(envelope) ? envelope.payload : null,
    onPayload: (payload) => options.onSignal(payload),
    onReconnect: () => options.onReconnect?.(),
    onRefused: (status) => {
      if (!opened) return;
      opened = false;
      options.onRefused?.(status);
    },
    onStateChange: (state) => {
      if (state === 'open') opened = true;
      options.onStateChange?.(state);
    },
    eventSourceFactory: options.eventSourceFactory,
    probe: options.probe,
    random: options.random,
  });
}

export interface UsePlanSubscriptionParams {
  planId: string;
  enabled?: boolean;
  onSignal: (signal: PlanRealtimeSignal) => void;
  onReconnect?: () => void;
  onRefused?: (status: number) => void;
}

export function usePlanSubscription(
  params: UsePlanSubscriptionParams,
): PlanSubscriptionState {
  const { planId, enabled = true, onSignal, onReconnect, onRefused } = params;
  const [state, setState] = useState<PlanSubscriptionState>('connecting');

  const onSignalRef = useRef(onSignal);
  const onReconnectRef = useRef(onReconnect);
  const onRefusedRef = useRef(onRefused);
  useEffect(() => {
    onSignalRef.current = onSignal;
    onReconnectRef.current = onReconnect;
    onRefusedRef.current = onRefused;
  }, [onSignal, onReconnect, onRefused]);

  useEffect(() => {
    if (!enabled || typeof EventSource === 'undefined') {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setState('disabled');
      return;
    }

    setState('connecting');
    const subscription = createPlanSubscription({
      planId,
      onSignal: (signal) => onSignalRef.current(signal),
      onReconnect: () => onReconnectRef.current?.(),
      onRefused: (status) => onRefusedRef.current?.(status),
      onStateChange: setState,
    });
    return () => subscription.close();
  }, [planId, enabled]);

  return state;
}
