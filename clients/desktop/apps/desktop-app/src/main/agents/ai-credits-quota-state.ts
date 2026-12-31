import type {
  UsageLockReply,
  UsageLockRequest,
} from '@canopy/protocol/canopy-core';

import { logMainProcessWarn } from '../lib/main-process-logging';
import type { CanopyProxyError } from '@canopy/protocol';
import type { CodexGatewayStreamOutcome } from '@canopy/desktop-shared/node/opencode/gateway-proxy';
import type { AgentProviderType } from '@canopy/desktop-shared/types';
import { isNoBillingSourceFailureEvent } from '@canopy/agent-transcript';

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function detectAiCreditsNoBillingSource(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.type === 'codex') {
    return isNoBillingSourceFailureEvent(value.event, 'codex');
  }
  return isNoBillingSourceFailureEvent(value, 'claude');
}

const proxyFailureBySession = new Map<string, CanopyProxyError>();

export function recordSessionProxyFailure(
  sessionKey: string,
  failure: CanopyProxyError,
): void {
  if (!sessionKey) return;
  proxyFailureBySession.set(sessionKey, failure);
}

export function consumeSessionProxyFailure(
  sessionKey: string,
): CanopyProxyError | undefined {
  const failure = proxyFailureBySession.get(sessionKey);
  proxyFailureBySession.delete(sessionKey);
  return failure;
}

export function clearSessionProxyFailure(sessionKey: string): void {
  proxyFailureBySession.delete(sessionKey);
  streamOutcomeBySession.delete(sessionKey);
}

const streamOutcomeBySession = new Map<string, CodexGatewayStreamOutcome>();

const LOCAL_INTERRUPTION_MAX_AGE_MS = 2 * 60_000;
const LOCAL_INTERRUPTION_MAX_IDLE_MS = 30_000;

export function clearSessionStreamOutcome(sessionKey: string): void {
  streamOutcomeBySession.delete(sessionKey);
}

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
const CODEX_TRANSPORT_ERROR = 'Transport error';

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
  return requestUsageLock(provider, {
    kind: 'reconcile',
    startedAt: read.startedAt,
  }).then(
    (reply) => reply.accepted,
    () => false,
  );
}
