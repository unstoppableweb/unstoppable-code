import type {
  UsageLockReply,
  UsageLockRequest,
} from '@canopy/protocol/canopy-core';

import { logMainProcessWarn } from '../lib/main-process-logging';
import type { CanopyProxyError } from '@canopy/protocol';
import type { CodexGatewayStreamOutcome } from '@canopy/desktop-shared/node/opencode/gateway-proxy';
import type { AgentProviderType } from '@canopy/desktop-shared/types';
import { isNoBillingSourceFailureEvent } from '@canopy/agent-transcript';

// Pure quota-frame detection lives in desktop-shared so the portal projection
// shares the exact same rule (CAN-2601); re-exported for existing importers.
export {
  detectClaudeQuotaReached,
  detectCodexQuotaReached,
  readClaudeQuotaResetsAt,
} from '@canopy/desktop-shared/remote-control/provider-usage-limit';

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Detect the marked hosted 402 in any string buffered inside a failure event.
 *
 * The gate and the recursive scan deliberately live in ONE place —
 * `isNoBillingSourceFailureEvent` in `@canopy/agent-transcript` — rather than
 * being mirrored here. This function is now only the outer-wrapper unwrap: the
 * live main-process signal and the renderer's persisted per-tab flag must agree
 * about the same turn, and two hand-maintained copies of the same
 * `turn.failed | error | result | assistant+error` rule are how they drift
 * (CAN-2413 review). Keep this a thin adapter; change the rule upstream.
 */
export function detectAiCreditsNoBillingSource(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.type === 'codex') {
    return isNoBillingSourceFailureEvent(value.event, 'codex');
  }
  return isNoBillingSourceFailureEvent(value, 'claude');
}

/**
 * Marked hosted refusals, per session key, that no provider event will carry
 * the evidence for.
 *
 * Codex may discard response details and surface only `error.message`. The local proxy DOES see the marked body, and it knows the
 * session key the route belongs to, so it records the parsed failure here and
 * the session layer restores it onto that turn's failure event. Originally
 * only the no-billing-source 402 (CAN-2413); since CAN-3462 any marked 402 or
 * 403 (a refused work owner, a guest model outside the allowlist).
 *
 * Deliberately read-and-CLEAR ({@link consumeSessionProxyFailure}). A latch
 * that merely stayed set would outlive the turn it describes: the user tops up,
 * the next turn succeeds, and the following unrelated failure would inherit a
 * stale verdict and re-raise the recovery banner. Consuming it means one
 * recorded refusal arms exactly one turn, and a genuine repeat failure re-arms
 * it by recording again.
 *
 * Claude calls the hosted route directly and does not use this latch; its
 * session applies a narrow routing-gated fallback when response details are lost.
 *
 * Keyed by session key rather than route id because the route is torn down and
 * re-leased across a session's lifetime while the failure event is attributed
 * to the session.
 */
const proxyFailureBySession = new Map<string, CanopyProxyError>();

/** Record the marked hosted refusal this session's proxy relayed. */
export function recordSessionProxyFailure(
  sessionKey: string,
  failure: CanopyProxyError,
): void {
  if (!sessionKey) return;
  proxyFailureBySession.set(sessionKey, failure);
}

/**
 * Read and clear this session's proxy-observed refusal. Callers MUST only call
 * this once they have confirmed the event is failure-shaped, or they will
 * consume the signal on an unrelated event and lose the notice for the turn
 * that needed it.
 */
export function consumeSessionProxyFailure(
  sessionKey: string,
): CanopyProxyError | undefined {
  const failure = proxyFailureBySession.get(sessionKey);
  proxyFailureBySession.delete(sessionKey);
  return failure;
}

/** Drop a session's pending refusal when the session itself goes away. */
export function clearSessionProxyFailure(sessionKey: string): void {
  proxyFailureBySession.delete(sessionKey);
  streamOutcomeBySession.delete(sessionKey);
}

/**
 * How each session's latest relayed request ended (CAN-9084). Unlike the
 * refusal latch above, every request overwrites it, so a cancelled turn's
 * disconnect is replaced by the next request and can't mislabel a later
 * failure. One outcome per session assumes the turn's failing request is the
 * last to settle; a concurrent request settling after it can only replace it.
 */
const streamOutcomeBySession = new Map<string, CodexGatewayStreamOutcome>();

/** A disconnect only counts as a local cut this soon after it happened. */
const LOCAL_INTERRUPTION_MAX_AGE_MS = 2 * 60_000;
/**
 * And only while the upstream was still sending. A longer silence is a
 * stalled stream that Codex's own idle timeout closed.
 */
const LOCAL_INTERRUPTION_MAX_IDLE_MS = 30_000;

/**
 * Forget the session's latest outcome. A turn the user interrupted ends with
 * Codex closing its request, which must never name a later failure.
 */
export function clearSessionStreamOutcome(sessionKey: string): void {
  streamOutcomeBySession.delete(sessionKey);
}

/**
 * Record how this session's latest relayed request ended. Only a mid-stream
 * client disconnect is kept, the one outcome the consumer can use; any other
 * outcome removes the key. Every gateway-proxy session reports here (Claude,
 * OpenCode, pipelines, helpers with one-off session ids), and most never
 * clear, so keeping only that outcome stops the map growing per request.
 */
export function recordSessionStreamOutcome(
  sessionKey: string,
  outcome: CodexGatewayStreamOutcome,
): void {
  if (!sessionKey) return;
  if (outcome.kind === 'client_disconnected' && outcome.phase === 'streaming') {
    streamOutcomeBySession.set(sessionKey, outcome);
  } else {
    streamOutcomeBySession.delete(sessionKey);
  }
}

/**
 * Read and clear the session's latest outcome, as a local-connection failure
 * when the harness side closed the loopback while the upstream was healthy.
 * Like the refusal latch, call it only for a failure the caller has already
 * matched ({@link isCodexStreamDisconnectFailure}).
 */
export function consumeLocalStreamInterruption(
  sessionKey: string,
  turnStartedAt: number,
  now: number = Date.now(),
): CanopyProxyError | undefined {
  const outcome = streamOutcomeBySession.get(sessionKey);
  streamOutcomeBySession.delete(sessionKey);
  if (
    outcome?.kind !== 'client_disconnected' ||
    outcome.phase !== 'streaming' ||
    // An earlier turn's request, such as one an interrupt cancelled after
    // its clear already ran, never names this turn's failure.
    outcome.at < turnStartedAt ||
    outcome.idleMs >= LOCAL_INTERRUPTION_MAX_IDLE_MS ||
    now - outcome.at > LOCAL_INTERRUPTION_MAX_AGE_MS
  ) {
    return undefined;
  }
  return {
    code: 'local_connection_interrupted',
    message: null,
    correlationId: outcome.correlationId ?? null,
  };
}

const CODEX_STREAM_DISCONNECTED = 'stream disconnected before completion';
// Codex 0.169 words a broken response body as `stream disconnected before
// completion: Transport error: ...` (eventsource-stream's transport variant).
// Its own parse failures, idle timeout and clean early close read
// differently, so they never name a local cut. Recheck on a Codex bump.
const CODEX_TRANSPORT_ERROR = 'Transport error';

/**
 * A Codex turn that failed because its response stream's connection broke,
 * not because Codex itself rejected or gave up on the stream.
 */
export function isCodexStreamDisconnectFailure(data: unknown): boolean {
  if (!isRecord(data) || data.type !== 'codex' || !isRecord(data.event)) {
    return false;
  }
  const { event } = data;
  const texts = [
    event.message,
    isRecord(event.error) ? event.error.message : undefined,
  ];
  return texts.some(
    (text) =>
      typeof text === 'string' &&
      text.includes(CODEX_STREAM_DISCONNECTED) &&
      text.includes(CODEX_TRANSPORT_ERROR),
  );
}

export interface QuotaObservation {
  readonly startedAt: number;
}
export function startQuotaObservation(
  startedAt: number = Date.now(),
): QuotaObservation {
  return { startedAt };
}

// Synchronous routing and scheduling consumers see acknowledged snapshots only.
// Serialize the instructions, never the host probe (which can itself reconcile).
// A check grant and a release event are one-shot replies, never cache them.
type UsageSnapshot = Readonly<
  Pick<
    UsageLockReply,
    | 'latch'
    | 'held'
    | 'checking'
    | 'lastCheckedAt'
    | 'freshUntil'
    | 'publishedAt'
  >
>;
const confirmed = new Map<AgentProviderType, UsageSnapshot>();
type Observer = (provider: AgentProviderType, snapshot: UsageLockReply) => void;
const observers = new Set<Observer>();
let tail = Promise.resolve();
export function whenQuotaSettled(): Promise<void> {
  return tail;
}
export function observeUsageLock(listener: Observer): () => void {
  observers.add(listener);
  return () => {
    observers.delete(listener);
  };
}
export function usageSnapshot(
  provider: AgentProviderType,
): UsageSnapshot | undefined {
  return confirmed.get(provider);
}
export function requestUsageLock(
  provider: AgentProviderType,
  action: UsageLockRequest['action'],
  account?: string,
): Promise<UsageLockReply> {
  const pending = tail.then(async () => {
    const current =
      account ??
      (provider === 'claude' || provider === 'codex'
        ? (await import('./native-account-change')).peekNativeAccountKey?.(
            provider,
          )
        : undefined);
    const { applyUsageLock } = await import('./daemon-usage-lock-route');
    const reply = await applyUsageLock({ provider, action, account: current });
    confirmed.set(
      provider,
      Object.freeze({
        latch: reply.latch && Object.freeze({ ...reply.latch }),
        held: reply.held && Object.freeze({ ...reply.held }),
        checking: reply.checking,
        lastCheckedAt: reply.lastCheckedAt,
        freshUntil: reply.freshUntil,
        publishedAt: reply.publishedAt,
      }),
    );
    for (const listener of observers) {
      try {
        listener(provider, reply);
      } catch {
        logMainProcessWarn('Usage lock observer failed');
      }
    }
    return reply;
  });
  tail = pending.then(
    () => undefined,
    () => {
      logMainProcessWarn('Usage lock service unavailable');
    },
  );
  return pending;
}
export function peekProviderQuotaReached(
  provider: AgentProviderType,
): UsageLockReply['latch'] {
  const latch = confirmed.get(provider)?.latch;
  return latch ? { ...latch } : undefined;
}
export function isProviderQuotaReached(provider: AgentProviderType): boolean {
  const latch = confirmed.get(provider)?.latch;
  // The daemon supplies the routing window. Reading it never releases a slot.
  return (
    latch !== undefined &&
    (latch.resetsAt === undefined || Date.now() < latch.resetsAt)
  );
}
export function markProviderQuotaReached(
  provider: AgentProviderType,
  resetsAt: number | undefined,
  observation: QuotaObservation,
): Promise<void> {
  return requestUsageLock(provider, {
    kind: 'mark',
    startedAt: observation.startedAt,
    resetsAt: Number.isFinite(resetsAt) ? resetsAt : undefined,
  }).then(
    () => undefined,
    () => undefined,
  );
}
export async function seedProviderQuotaRecovery(
  provider: AgentProviderType,
  durable: { subscriptionRestoredAt?: number },
): Promise<void> {
  if (durable.subscriptionRestoredAt !== undefined)
    await requestUsageLock(provider, {
      kind: 'seed',
      recoveredAt: durable.subscriptionRestoredAt,
    });
}
export async function clearProviderQuotaReached(
  provider: AgentProviderType,
): Promise<void> {
  await requestUsageLock(provider, { kind: 'clear' });
}
export async function canReconcileProviderQuotaReached(
  provider: AgentProviderType,
  read: QuotaObservation,
): Promise<boolean> {
  return (
    await requestUsageLock(provider, {
      kind: 'canRelease',
      startedAt: read.startedAt,
    })
  ).accepted;
}
export async function reconcileProviderQuotaReached(
  provider: AgentProviderType,
  read: QuotaObservation,
): Promise<boolean> {
  // A failed commit also rolls back the proposed durable watermark.
  return requestUsageLock(provider, {
    kind: 'reconcile',
    startedAt: read.startedAt,
  }).then(
    (reply) => reply.accepted,
    () => false,
  );
}
