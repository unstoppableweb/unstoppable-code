import type { TelemetryOwnerType } from '../../../generated/client';
import type { TelemetryRollupScope } from '@/lib/telemetry/telemetry-rollup';
import {
  ensureRealtimeListener,
  setRealtimeNotificationHandler,
} from './pg-listener';

const DEFAULT_MAX_SUBSCRIBERS_PER_SCOPE = 1000;

export interface RealtimeSubscriber {
  readonly scopeKey: string;
  wake(): void;
}

export interface RealtimeNotifyPayload {
  id: number;
  ownerType: TelemetryOwnerType;
  ownerUserId?: number | null;
  ownerOrganizationTeamId?: number | null;
  ownerOrganizationId?: number | null;
}

interface RegistryState {
  subscribers: Map<string, Set<RealtimeSubscriber>>;
  handlerBound: boolean;
}

const globalForRegistry = globalThis as unknown as {
  __canopyRealtimeRegistry?: RegistryState;
};

export class RealtimeScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RealtimeScopeError';
  }
}

export class RealtimeSubscriberLimitError extends Error {
  constructor(
    readonly scopeKey: string,
    readonly limit: number,
  ) {
    super(`Realtime subscriber limit reached for ${scopeKey}`);
    this.name = 'RealtimeSubscriberLimitError';
  }
}

function getState(): RegistryState {
  if (!globalForRegistry.__canopyRealtimeRegistry) {
    globalForRegistry.__canopyRealtimeRegistry = {
      subscribers: new Map(),
      handlerBound: false,
    };
  }
  return globalForRegistry.__canopyRealtimeRegistry;
}

function maxSubscribersPerScope(): number {
  const raw = process.env.CANOPY_REALTIME_MAX_SUBSCRIBERS_PER_SCOPE;
  if (!raw) {
    return DEFAULT_MAX_SUBSCRIBERS_PER_SCOPE;
  }

  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_MAX_SUBSCRIBERS_PER_SCOPE;
}

function requireResolvedOwnerId(
  value: number | null | undefined,
  ownerType: TelemetryOwnerType,
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new RealtimeScopeError(
      `Realtime ${ownerType} scope is missing a resolved integer owner id`,
    );
  }
  return value;
}

export function scopeKey(scope: TelemetryRollupScope): string {
  if (scope.kind === 'user-global') {
    return `USER_GLOBAL:${scope.createdByUserId}`;
  }
  if (scope.kind === 'team-members') {
    return `TEAM_MEMBERS:${requireResolvedOwnerId(
      scope.ownerOrganizationId,
      'ORGANIZATION',
    )}:${requireResolvedOwnerId(scope.ownerOrganizationTeamId, 'TEAM')}`;
  }
  switch (scope.ownerType) {
    case 'USER':
      return `USER:${requireResolvedOwnerId(scope.ownerUserId, 'USER')}`;
    case 'TEAM':
      return `TEAM:${requireResolvedOwnerId(
        scope.ownerOrganizationTeamId,
        'TEAM',
      )}`;
    case 'ORGANIZATION':
      return `ORG:${requireResolvedOwnerId(
        scope.ownerOrganizationId,
        'ORGANIZATION',
      )}`;
  }
}

export function scopeKeyForNotify(
  payload: RealtimeNotifyPayload,
): string | null {
  switch (payload.ownerType) {
    case 'USER':
      return Number.isSafeInteger(payload.ownerUserId)
        ? `USER:${payload.ownerUserId}`
        : null;
    case 'TEAM':
      return Number.isSafeInteger(payload.ownerOrganizationTeamId)
        ? `TEAM:${payload.ownerOrganizationTeamId}`
        : null;
    case 'ORGANIZATION':
      return Number.isSafeInteger(payload.ownerOrganizationId)
        ? `ORG:${payload.ownerOrganizationId}`
        : null;
  }
}

function isOptionalOwnerId(value: unknown): value is number | null | undefined {
  return (
    value === null ||
    value === undefined ||
    (typeof value === 'number' && Number.isSafeInteger(value))
  );
}

function parseNotifyPayload(raw: string): RealtimeNotifyPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }

  const candidate = parsed as Record<string, unknown>;
  const id = candidate.id;
  const ownerType = candidate.ownerType;

  if (
    typeof id !== 'number' ||
    !Number.isInteger(id) ||
    (ownerType !== 'USER' &&
      ownerType !== 'TEAM' &&
      ownerType !== 'ORGANIZATION')
  ) {
    return null;
  }

  if (
    !isOptionalOwnerId(candidate.ownerUserId) ||
    !isOptionalOwnerId(candidate.ownerOrganizationTeamId) ||
    !isOptionalOwnerId(candidate.ownerOrganizationId)
  ) {
    return null;
  }

  return {
    id,
    ownerType,
    ownerUserId: candidate.ownerUserId ?? null,
    ownerOrganizationTeamId: candidate.ownerOrganizationTeamId ?? null,
    ownerOrganizationId: candidate.ownerOrganizationId ?? null,
  };
}

export function relayRealtimeNotification(raw: string): void {
  const payload = parseNotifyPayload(raw);
  if (!payload) {
    return;
  }

  const key = scopeKeyForNotify(payload);
  if (!key) {
    return;
  }
  const bucket = getState().subscribers.get(key);
  if (!bucket) {
    return;
  }

  for (const subscriber of bucket) {
    subscriber.wake();
  }
}

function ensureHandlerBound(state: RegistryState): void {
  if (state.handlerBound) {
    return;
  }
  state.handlerBound = true;
  setRealtimeNotificationHandler(relayRealtimeNotification);
}

export function assertSubscriberCapacity(key: string): void {
  const bucket = getState().subscribers.get(key);
  const limit = maxSubscribersPerScope();
  if (bucket && bucket.size >= limit) {
    throw new RealtimeSubscriberLimitError(key, limit);
  }
}

export async function registerSubscriber(
  subscriber: RealtimeSubscriber,
): Promise<void> {
  const state = getState();
  ensureHandlerBound(state);

  let bucket = state.subscribers.get(subscriber.scopeKey);
  if (!bucket) {
    bucket = new Set();
    state.subscribers.set(subscriber.scopeKey, bucket);
  }
  if (!bucket.has(subscriber) && bucket.size >= maxSubscribersPerScope()) {
    throw new RealtimeSubscriberLimitError(
      subscriber.scopeKey,
      maxSubscribersPerScope(),
    );
  }
  bucket.add(subscriber);

  await ensureRealtimeListener();
}

export function deregisterSubscriber(subscriber: RealtimeSubscriber): void {
  const state = getState();
  const bucket = state.subscribers.get(subscriber.scopeKey);
  if (!bucket) {
    return;
  }
  bucket.delete(subscriber);
  if (bucket.size === 0) {
    state.subscribers.delete(subscriber.scopeKey);
  }
}
