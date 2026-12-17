'use client';

// ---------------------------------------------------------------------------
// Browser subscription client for the realtime shared-plan SSE gateway
// (CAN-394). Modeled directly on `feed-subscription.ts`.
//
// Consumes the per-plan stream shipped alongside this change
// (`GET /api/account/plans/[planId]/stream`). The gateway frames each event as
// `id: <sequence>\nevent: plan.detail\ndata: <JSON RealtimePlanEnvelope>\n\n`
// and advertises `retry: 3000`. The browser resumes a dropped connection with
// `Last-Event-ID`; a reconnect the gateway refuses is reopened by
// `openResilientEventStream`.
//
// The `plan.detail` payload is a lightweight signal (`planId` + `revision`):
// the consumer reacts by refetching the authoritative `SharedPlanDetail` over
// the durable read path. No second sync path is introduced.
// ---------------------------------------------------------------------------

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

/** Connection lifecycle surfaced to the consumer; see `RealtimeSubscriptionState`. */
export type PlanSubscriptionState = RealtimeSubscriptionState;

/** The subset of `EventSource` the controller uses; tests inject a stand-in. */
export type PlanEventSourceLike = StreamEventSourceLike;

export interface PlanSubscriptionOptions extends RealtimeStreamTransport {
  /** External (uuid) id of the shared plan to subscribe to. */
  planId: string;
  /** Invoked with the parsed signal for every `plan.detail` frame. */
  onSignal: (signal: PlanRealtimeSignal) => void;
  /**
   * Invoked on every open after an interruption (not the first open). The consumer
   * should refetch the authoritative detail to fill any gap beyond cursor
   * replay.
   */
  onReconnect?: () => void;
  /**
   * Invoked when the gateway refuses a reconnect after the stream had opened:
   * the plan was deleted or unshared, or the viewer lost access (CAN-10270).
   * It gets the refusal's status: on 401 the viewer is signed out, so the
   * consumer reloads to sign in; otherwise it refetches, so its own not-found
   * handling shows the plan as unavailable.
   */
  onRefused?: (status: number) => void;
  /** Invoked whenever the connection lifecycle state changes. */
  onStateChange?: (state: PlanSubscriptionState) => void;
  /** Base path for the plans API; overridable for tests. */
  basePath?: string;
}

export type PlanSubscription = RealtimeSubscription;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Lenient guard for a `RealtimePlanEnvelope` carrying a `PlanRealtimeSignal`.
 * Validates the envelope frame and the signal's discriminating fields, trusting
 * the server for everything else.
 */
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

/**
 * Framework-agnostic controller around the realtime stream. Parses `plan.detail`
 * frames, tracks the connection lifecycle, and fires `onReconnect` on every
 * open after an interruption, including a stream reopened after the gateway
 * refused a reconnect. Only the gateway's refusal (401, 403, 404) is
 * `disabled`.
 */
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
  /** When `false`, no connection is opened and the state is `disabled`. */
  enabled?: boolean;
  onSignal: (signal: PlanRealtimeSignal) => void;
  onReconnect?: () => void;
  /** See {@link PlanSubscriptionOptions.onRefused}. */
  onRefused?: (status: number) => void;
}

/**
 * React binding for {@link createPlanSubscription}. Re-subscribes only when
 * `planId`/`enabled` change (primitive deps) — the latest `onSignal` /
 * `onReconnect` callbacks are read through refs so re-renders never tear down
 * and re-open the socket.
 */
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
