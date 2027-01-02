import type {
  UsageLockReply,
  UsageLockRequest,
} from '@canopy/protocol/canopy-core';

import { logMainProcessWarn } from '../lib/main-process-logging';
import type { CanopyProxyError } from '@canopy/protocol';
import type { CodexGatewayStreamOutcome } from '@canopy/desktop-shared/node/opencode/gateway-proxy';
import type { AgentProviderType } from '@canopy/desktop-shared/types';

const proxyFailureBySession = new Map<string, CanopyProxyError>();

export function recordSessionProxyFailure(
  sessionKey: string,
  failure: CanopyProxyError,
): void {
  if (!sessionKey) return;
  proxyFailureBySession.set(sessionKey, failure);
}

const streamOutcomeBySession = new Map<string, CodexGatewayStreamOutcome>();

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
