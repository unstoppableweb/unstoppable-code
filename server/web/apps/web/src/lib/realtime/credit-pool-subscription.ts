'use client';

// ---------------------------------------------------------------------------
// Browser subscription client for `credit.pool` realtime signals.
//
// Consumes the same owner-scoped org stream as the team feed
// (`GET /api/account/organizations/[orgId]/stream`); the gateway emits every
// event in the owner's buckets, and this controller listens only for the
// `credit.pool` frames (`event: credit.pool\ndata: <JSON
// RealtimeCreditPoolEnvelope>`), ignoring `feed.item`/`plan.detail`. The browser
// resumes a dropped connection with `Last-Event-ID` (the gateway advertises
// `retry: 3000`); a reconnect the gateway refuses is reopened by
// `openResilientEventStream`.
//
// The `credit.pool` payload is a lightweight signal (new `balanceCredits`): the
// consumer reacts by refetching the authoritative `CreditsSummary`/ledger over
// the durable read path. No second sync path is introduced. Modeled directly on
// `feed-subscription.ts` / `plan-subscription.ts`.
// ---------------------------------------------------------------------------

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

/** Connection lifecycle surfaced to the consumer; see `RealtimeSubscriptionState`. */
export type CreditPoolSubscriptionState = RealtimeSubscriptionState;

/** The subset of `EventSource` the controller uses; tests inject a stand-in. */
export type CreditPoolEventSourceLike = StreamEventSourceLike;

/**
 * Path of the personal (USER-scoped) credit-pool SSE route, relative to the
 * backend API base (see `lib/backend-api/base.ts`). The org stream URL is
 * derived from `{ orgId }`; the personal stream is a single fixed path.
 */
export const USER_CREDIT_POOL_STREAM_PATH = '/account/billing/credits/stream';

/**
 * Where the controller should connect. Either an explicit `streamUrl` (personal
 * card) or the org shape it derives an org stream URL from. A discriminated
 * union keeps strict typing happy without an `as` and preserves the existing
 * `{ orgId }` callsite/tests.
 *
 * The `?: never` legs make the two shapes mutually exclusive (XOR): a caller
 * cannot accidentally pass both `streamUrl` and `orgId` and get a silently
 * ambiguous target — union excess-property checking alone would allow it since
 * each key exists in some member.
 */
export type CreditPoolSubscriptionTarget =
  | { streamUrl: string; orgId?: never; basePath?: never }
  | { streamUrl?: never; orgId: string; basePath?: string };

interface CreditPoolSubscriptionCallbacks extends RealtimeStreamTransport {
  /** Account plus auth generation; equal identities share one connection. */
  identityKey?: string;
  /** Invoked with the parsed signal for every `credit.pool` frame. */
  onSignal: (signal: CreditPoolRealtimeSignal) => void;
  /**
   * Invoked on every open after an interruption (not the first open). The consumer
   * should refetch the authoritative balance to fill any gap beyond cursor
   * replay.
   */
  onReconnect?: () => void;
  /** Invoked whenever the connection lifecycle state changes. */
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

/**
 * Lenient guard for a `RealtimeCreditPoolEnvelope`. Validates the envelope frame
 * and the signal's `balanceCredits`, trusting the server for everything else.
 */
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

/**
 * Framework-agnostic controller around the realtime stream. Parses `credit.pool`
 * frames, tracks the connection lifecycle, and fires `onReconnect` on every
 * open after an interruption, including a stream reopened after the gateway
 * refused a reconnect. Only the gateway's refusal (401, 403, 404) is
 * `disabled`.
 */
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
  // Narrow on the value, not `'streamUrl' in options`: the XOR shape carries a
  // `streamUrl?: never` leg on the org member, so the `in` check no longer
  // discriminates. A value check narrows cleanly to `string` on each side.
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
  /** When `false`, no connection is opened and the state is `disabled`. */
  enabled?: boolean;
  onSignal: (signal: CreditPoolRealtimeSignal) => void;
  onReconnect?: () => void;
}

/**
 * React binding for {@link createCreditPoolSubscription}. Re-subscribes only when
 * `orgId`/`enabled` change (primitive deps) — the latest `onSignal` /
 * `onReconnect` callbacks are read through refs so re-renders never tear down and
 * re-open the socket.
 */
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
  /** When `false`, no connection is opened and the state is `disabled`. */
  enabled?: boolean;
  onSignal: (signal: CreditPoolRealtimeSignal) => void;
  onReconnect?: () => void;
}

/**
 * React binding for the personal (USER-scoped) credit-pool stream. Mirrors
 * {@link useCreditPoolSubscription}, but connects to the fixed
 * {@link USER_CREDIT_POOL_STREAM_PATH} rather than an org-derived URL — so the
 * subscribe effect only depends on `enabled`. The latest `onSignal` /
 * `onReconnect` callbacks are read through refs so re-renders never tear down
 * and re-open the socket.
 */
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
