// AI Credits on-quota fallback state (CAN-838).
//
// Tracks, per native provider, whether the account has currently reached its
// usage/rate limit. This state is account-wide (a provider quota is not tied to
// one chat), so it lives here as process-global state rather than per-session or
// per-surface. Detection is fed from two places: the common provider event
// streams for chats (claude-session / codex-session `emitEvent`), and workflow
// status reasons for workflow model steps, through
// `pipelines/pipeline-quota-latch.ts` (CAN-7256). The routing decision reads it
// from `resolveAiCreditsRoutingActivation`.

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

interface ProviderQuotaState {
  reachedAt: number;
  /** Soonest quota-window reset (ms since epoch), when the provider reports it. */
  resetsAt?: number;
}

const quotaByProvider = new Map<AgentProviderType, ProviderQuotaState>();

/**
 * Record that a provider has reached its usage/rate limit. `resetsAt` (when
 * known) lets {@link isProviderQuotaReached} auto-expire the state so routing
 * reverts to native auth once the window recharges.
 *
 * `observedAt` is when the limit was observed, for a caller replaying a stored
 * observation (a workflow status reason's `detected_at`). It is clamped to now,
 * because a future `reachedAt` could never be reconciled by a usage read. An
 * older observation never overwrites a newer one, and an identical one is a
 * no-op, so a run rebroadcasting the same reason on every event costs nothing.
 * Live callers omit it and record now.
 */
export function markProviderQuotaReached(
  provider: AgentProviderType,
  resetsAt?: number,
  observedAt?: number,
): void {
  const now = Date.now();
  const reachedAt =
    typeof observedAt === 'number' &&
    Number.isFinite(observedAt) &&
    observedAt > 0
      ? Math.min(observedAt, now)
      : now;
  const nextResetsAt =
    typeof resetsAt === 'number' && Number.isFinite(resetsAt)
      ? resetsAt
      : undefined;
  const existing = quotaByProvider.get(provider);
  // An entry whose window has reset is expired even before a read evicts it,
  // so it must not block a still-valid observation that predates it.
  const existingLive =
    existing !== undefined &&
    !(typeof existing.resetsAt === 'number' && now >= existing.resetsAt);
  if (existing && existingLive) {
    if (existing.reachedAt > reachedAt) return;
    if (
      existing.reachedAt === reachedAt &&
      existing.resetsAt === nextResetsAt
    ) {
      return;
    }
  }
  quotaByProvider.set(provider, {
    reachedAt,
    ...(nextResetsAt !== undefined ? { resetsAt: nextResetsAt } : {}),
  });
}

/**
 * Whether a provider is currently quota-limited. When a `resetsAt` was recorded
 * and has passed, the state is cleared and `false` is returned so on-quota
 * routing reverts to native auth automatically. A provider limit without a
 * reported `resetsAt` stays reached for the process session, or until a native
 * account change clears it (CAN-4200).
 */
export function isProviderQuotaReached(provider: AgentProviderType): boolean {
  const state = quotaByProvider.get(provider);
  if (!state) {
    return false;
  }
  if (typeof state.resetsAt === 'number' && Date.now() >= state.resetsAt) {
    quotaByProvider.delete(provider);
    return false;
  }
  return true;
}

/** Clear a provider's quota-reached state (explicit invalidation). */
export function clearProviderQuotaReached(provider: AgentProviderType): void {
  quotaByProvider.delete(provider);
}

/**
 * A successful usage read only disproves a rejection that predates the read.
 * A provider failure observed while the HTTP request was in flight wins even
 * if the HTTP response is published afterward. Equality fails closed for
 * same-millisecond observations.
 */
export function canReconcileProviderQuotaReached(
  provider: AgentProviderType,
  fetchStartedAt: number,
): boolean {
  if (!Number.isFinite(fetchStartedAt) || fetchStartedAt <= 0) return false;
  const state = quotaByProvider.get(provider);
  return state === undefined || state.reachedAt < fetchStartedAt;
}

/** Clear only an older automatic quota latch, never a newer live rejection. */
export function reconcileProviderQuotaReached(
  provider: AgentProviderType,
  fetchStartedAt: number,
): boolean {
  if (!canReconcileProviderQuotaReached(provider, fetchStartedAt)) return false;
  quotaByProvider.delete(provider);
  return true;
}

/** Reset all quota-reached state (test seam). */
export function clearAllProviderQuotaReached(): void {
  quotaByProvider.clear();
}
