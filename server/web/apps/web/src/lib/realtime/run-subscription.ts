'use client';

// ---------------------------------------------------------------------------
// Browser subscription client for the realtime shared-run SSE gateway
// (CAN-397). Modeled directly on `plan-subscription.ts`.
//
// Consumes the per-run stream shipped alongside this change
// (`GET /api/account/runs/[runId]/stream`). The gateway frames each event as
// `id: <sequence>\nevent: run.detail\ndata: <JSON RealtimeRunEnvelope>\n\n`
// and advertises `retry: 3000`. The browser resumes a dropped connection with
// `Last-Event-ID`; a reconnect the gateway refuses is reopened by
// `openResilientEventStream`.
//
// The `run.detail` payload is a lightweight signal (`runId` + `commentRevision`):
// the consumer reacts by refetching the authoritative `SharedRunDetail` over the
// durable read path. No second sync path is introduced.
//
// NOTE: the realtime gate ships dark until CAN-486, so `disabled` is the normal
// terminal state today and every consumer must keep a manual refresh fallback.
// ---------------------------------------------------------------------------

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

/** Connection lifecycle surfaced to the consumer; see `RealtimeSubscriptionState`. */
export type RunSubscriptionState = RealtimeSubscriptionState;

/** The subset of `EventSource` the controller uses; tests inject a stand-in. */
export type RunEventSourceLike = StreamEventSourceLike;

export interface RunSubscriptionOptions extends RealtimeStreamTransport {
  /** External (uuid) id of the shared run to subscribe to. */
  runId: string;
  /** Invoked with the parsed signal for every `run.detail` frame. */
  onSignal: (signal: RunRealtimeSignal) => void;
  /**
   * Invoked on every open after an interruption (not the first open). The consumer
   * should refetch the authoritative detail to fill any gap beyond cursor
   * replay.
   */
  onReconnect?: () => void;
  /** Invoked whenever the connection lifecycle state changes. */
  onStateChange?: (state: RunSubscriptionState) => void;
  /** Base path for the runs API; overridable for tests. */
  basePath?: string;
}

export type RunSubscription = RealtimeSubscription;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Lenient guard for a `RealtimeRunEnvelope` carrying a `RunRealtimeSignal`.
 * Validates the envelope frame and the signal's discriminating fields, trusting
 * the server for everything else.
 */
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

/**
 * Framework-agnostic controller around the realtime stream. Parses `run.detail`
 * frames, tracks the connection lifecycle, and fires `onReconnect` on every
 * open after an interruption, including a stream reopened after the gateway
 * refused a reconnect. Only the gateway's refusal (401, 403, 404) is
 * `disabled`.
 */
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
  /** When `false`, no connection is opened and the state is `disabled`. */
  enabled?: boolean;
  onSignal: (signal: RunRealtimeSignal) => void;
  onReconnect?: () => void;
}

/**
 * React binding for {@link createRunSubscription}. Re-subscribes only when
 * `runId`/`enabled` change (primitive deps) — the latest `onSignal` /
 * `onReconnect` callbacks are read through refs so re-renders never tear down
 * and re-open the socket.
 */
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
