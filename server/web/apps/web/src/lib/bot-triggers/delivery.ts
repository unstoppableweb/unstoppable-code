import 'server-only';
import {
  BOT_TRIGGER_DELIVERY_BATCH_MAX,
  BotTriggerDeliveryEventSchema,
  type BotTriggerCloudSource,
  type BotTriggerDeliverResult,
  type BotTriggerDeliveryEvent,
} from '@canopy/protocol/bots/bot-trigger-delivery';
import type { ChannelLinkRefusalReason } from '@/lib/messaging-channels/core/link-evaluation';
import { openBotTriggerEnvelope } from './outbox';

const DAY_MS = 24 * 60 * 60_000;

export const BOT_TRIGGER_DELIVERY_LIMITS = {
  leaseMs: 60_000,
  refusedBackoffMs: 15 * 60_000,
  retentionMs: 7 * DAY_MS,
  tombstoneMs: 14 * DAY_MS,
  queuedCap: 500,
  sweepAccountBatch: 50,
  sweepConcurrency: 4,
  reconnectPendingMax: 10_000,
} as const;

export interface BotTriggerIdentity {
  readonly source: BotTriggerCloudSource;
  readonly realm: string;
  readonly externalUserId: string;
}

export type BotTriggerDeliveryDropReason =
  | 'uninstalled'
  | 'unlinked'
  | 'inactive'
  | 'invalid';

export interface ClaimedBotTriggerRow {
  readonly id: number;
  readonly externalId: string;
  readonly kind: string;
  readonly dedupeKey: string;
  readonly itemKey: string;
  readonly occurredAt: Date;
  readonly envelopeEnc: string | null;
  readonly keyVersion: string | null;
}

export interface BotTriggerClaim {
  readonly userId: number;
  readonly identity: BotTriggerIdentity;
  readonly leaseUntil: Date;
  readonly rows: readonly ClaimedBotTriggerRow[];
}

export interface BotTriggerSettlement {
  readonly delivered: readonly number[];
  readonly invalid: readonly number[];
  readonly retry: readonly number[];
  readonly retryAt: Date | null;
}

export interface BotTriggerDeliveryStore {
  queuedIdentities(userId: number): Promise<readonly BotTriggerIdentity[]>;
  drop(
    userId: number,
    identity: BotTriggerIdentity,
    reason: BotTriggerDeliveryDropReason,
  ): Promise<number>;
  capQueued(userId: number, cap: number): Promise<number>;
  claim(input: {
    readonly userId: number;
    readonly identity: BotTriggerIdentity;
    readonly now: Date;
    readonly leaseUntil: Date;
    readonly recordedAfter: Date;
    readonly limit: number;
  }): Promise<BotTriggerClaim | null>;
  settle(
    claim: BotTriggerClaim,
    settlement: BotTriggerSettlement,
  ): Promise<void>;
  expire(before: Date): Promise<number>;
  deleteSettled(before: Date): Promise<number>;
  accountsWithQueued(after: number, limit: number): Promise<readonly number[]>;
  accountsWithQueuedAmong(
    userIds: readonly number[],
  ): Promise<readonly number[]>;
}

export type BotTriggerWaitReason =
  | 'source'
  | 'unconfigured'
  | ChannelLinkRefusalReason;

export type BotTriggerAdmission =
  | { readonly kind: 'send'; readonly relayDeviceId: string }
  | { readonly kind: 'wait'; readonly reason: BotTriggerWaitReason }
  | {
      readonly kind: 'drop';
      readonly reason: Exclude<BotTriggerDeliveryDropReason, 'invalid'>;
    };

export type BotTriggerSendRefusal = 'unsupported' | 'unreachable';

export interface BotTriggerComputerConnector {
  deliver(
    target: { readonly userId: number; readonly relayDeviceId: string },
    events: readonly BotTriggerDeliveryEvent[],
  ): Promise<
    | {
        readonly ok: true;
        readonly results: BotTriggerDeliverResult['results'];
      }
    | { readonly ok: false; readonly reason: BotTriggerSendRefusal }
  >;
}

export interface BotTriggerDeliveryDeps {
  readonly store: BotTriggerDeliveryStore;
  admit(
    userId: number,
    identity: BotTriggerIdentity,
  ): Promise<BotTriggerAdmission>;
  isOnline(userId: number, relayDeviceId: string): Promise<boolean>;
  readonly connector: BotTriggerComputerConnector;
  now(): Date;
  log(event: string, fields: Record<string, string | number>): void;
}

export type BotTriggerPassStop =
  | { readonly stop: 'waiting'; readonly reason: BotTriggerWaitReason }
  | { readonly stop: 'offline' | 'leased' | 'empty' };

export interface BotTriggerStopCounts {
  readonly waiting: number;
  readonly offline: number;
  readonly leased: number;
  readonly empty: number;
}

function countStops(
  stops: readonly BotTriggerPassStop[],
  counts = { waiting: 0, offline: 0, leased: 0, empty: 0 },
): BotTriggerStopCounts {
  for (const { stop } of stops) counts[stop] += 1;
  return counts;
}

function eventOf(
  source: BotTriggerCloudSource,
  row: ClaimedBotTriggerRow,
): BotTriggerDeliveryEvent | null {
  if (row.envelopeEnc === null || row.keyVersion === null) return null;
  try {
    const envelope = openBotTriggerEnvelope({
      externalId: row.externalId,
      dedupeKey: row.dedupeKey,
      envelopeEnc: row.envelopeEnc,
      keyVersion: row.keyVersion,
    });
    const parsed = BotTriggerDeliveryEventSchema.safeParse({
      source,
      kind: row.kind,
      dedupeKey: row.dedupeKey,
      itemKey: row.itemKey,
      occurredAt: row.occurredAt.toISOString(),
      title: envelope.title,
      url: envelope.url,
      body: envelope.text ?? '',
      ...(envelope.labels === undefined ? {} : { labels: envelope.labels }),
    });
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function sendClaim(
  deps: BotTriggerDeliveryDeps,
  relayDeviceId: string,
  claim: BotTriggerClaim,
): Promise<void> {
  const events: BotTriggerDeliveryEvent[] = [];
  const idByKey = new Map<string, number>();
  const invalid: number[] = [];
  for (const row of claim.rows) {
    const event = eventOf(claim.identity.source, row);
    if (event === null) invalid.push(row.id);
    else {
      events.push(event);
      idByKey.set(event.dedupeKey, row.id);
    }
  }
  const fields = { userId: claim.userId, events: events.length };
  if (invalid.length > 0)
    deps.log('bot_trigger.dropped', {
      userId: claim.userId,
      reason: 'invalid',
      count: invalid.length,
    });
  const settle = (settlement: Partial<BotTriggerSettlement>) =>
    deps.store.settle(claim, {
      delivered: [],
      retry: [],
      retryAt: null,
      ...settlement,
      invalid,
    });
  if (events.length === 0) return settle({});
  let sent;
  try {
    sent = await deps.connector.deliver(
      { userId: claim.userId, relayDeviceId },
      events,
    );
  } catch (error) {
    deps.log('bot_trigger.delivery_unknown', {
      ...fields,
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return settle({});
  }
  const later = new Date(
    deps.now().getTime() + BOT_TRIGGER_DELIVERY_LIMITS.refusedBackoffMs,
  );
  if (!sent.ok) {
    deps.log('bot_trigger.delivery_refused', {
      ...fields,
      reason: sent.reason,
    });
    return settle({
      retry: [...idByKey.values()],
      retryAt: sent.reason === 'unsupported' ? later : null,
    });
  }
  const delivered: number[] = [];
  const retry: number[] = [];
  for (const result of sent.results) {
    const id = idByKey.get(result.dedupeKey);
    if (id === undefined) continue;
    idByKey.delete(result.dedupeKey);
    (result.outcome === 'refused' ? retry : delivered).push(id);
  }
  deps.log('bot_trigger.delivered', {
    ...fields,
    delivered: delivered.length,
    refused: retry.length,
    unanswered: idByKey.size,
  });
  return settle({ delivered, retry, retryAt: later });
}

export async function deliverBotTriggers(
  deps: BotTriggerDeliveryDeps,
  userId: number,
): Promise<readonly BotTriggerPassStop[]> {
  const stops: BotTriggerPassStop[] = [];
  const limits = BOT_TRIGGER_DELIVERY_LIMITS;
  const overflow = await deps.store.capQueued(userId, limits.queuedCap);
  if (overflow > 0)
    deps.log('bot_trigger.dropped', {
      userId,
      reason: 'overflow',
      count: overflow,
    });
  for (const identity of await deps.store.queuedIdentities(userId)) {
    const admission = await deps.admit(userId, identity);
    if (admission.kind === 'drop') {
      const count = await deps.store.drop(userId, identity, admission.reason);
      deps.log('bot_trigger.dropped', {
        userId,
        reason: admission.reason,
        count,
      });
      continue;
    }
    if (admission.kind === 'wait') {
      stops.push({ stop: 'waiting', reason: admission.reason });
      continue;
    }
    if (!(await deps.isOnline(userId, admission.relayDeviceId))) {
      stops.push({ stop: 'offline' });
      continue;
    }
    const now = deps.now();
    const claim = await deps.store.claim({
      userId,
      identity,
      now,
      leaseUntil: new Date(now.getTime() + limits.leaseMs),
      recordedAfter: new Date(now.getTime() - limits.retentionMs),
      limit: BOT_TRIGGER_DELIVERY_BATCH_MAX,
    });
    if (claim === null || claim.rows.length === 0) {
      stops.push({ stop: claim === null ? 'leased' : 'empty' });
      continue;
    }
    await sendClaim(deps, admission.relayDeviceId, claim);
  }
  return stops;
}

export async function deliverBotTriggersOnWake(
  deps: BotTriggerDeliveryDeps,
  userId: number,
): Promise<void> {
  const stops = await deliverBotTriggers(deps, userId);
  if (stops.length === 0) return;
  const reasons = new Set<BotTriggerWaitReason>();
  for (const stop of stops)
    if (stop.stop === 'waiting') reasons.add(stop.reason);
  deps.log('bot_trigger.pass_stopped', {
    userId,
    ...countStops(stops),
    ...(reasons.size > 0 ? { reasons: [...reasons].sort().join(',') } : {}),
  });
}

export interface BotTriggerSweepTotals extends BotTriggerStopCounts {
  readonly expired: number;
  readonly deleted: number;
  readonly accounts: number;
  readonly failed: number;
}

export async function sweepBotTriggerOutbox(
  deps: BotTriggerDeliveryDeps,
  deadline: Date,
): Promise<BotTriggerSweepTotals> {
  const limits = BOT_TRIGGER_DELIVERY_LIMITS;
  const now = deps.now().getTime();
  const expired = await deps.store.expire(new Date(now - limits.retentionMs));
  const deleted = await deps.store.deleteSettled(
    new Date(now - limits.tombstoneMs),
  );
  let accounts = 0;
  let failed = 0;
  const stops = { waiting: 0, offline: 0, leased: 0, empty: 0 };
  let after = 0;
  while (deps.now() < deadline) {
    const batch = await deps.store.accountsWithQueued(
      after,
      limits.sweepAccountBatch,
    );
    if (batch.length === 0) break;
    const queue = [...batch];
    const worker = async (): Promise<void> => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        if (deps.now() >= deadline) return;
        accounts += 1;
        await deliverBotTriggers(deps, next).then(
          (stopped) => {
            countStops(stopped, stops);
          },
          (error: unknown) => {
            failed += 1;
            deps.log('bot_trigger.pass_failed', {
              userId: next,
              errorName: error instanceof Error ? error.name : 'unknown',
            });
          },
        );
      }
    };
    await Promise.all(
      Array.from({ length: limits.sweepConcurrency }, () => worker()),
    );
    after = batch[batch.length - 1] ?? after;
  }
  return { expired, deleted, accounts, failed, ...stops };
}

export interface BotTriggerReconnectWakeDeps {
  readonly store: Pick<BotTriggerDeliveryStore, 'accountsWithQueuedAmong'>;
  forgetPresence(userId: number): void;
  run(userId: number): Promise<void>;
  log(event: string, fields: Record<string, string | number>): void;
}

export function createBotTriggerReconnectWake(
  deps: BotTriggerReconnectWakeDeps,
): (userIds: readonly number[]) => Promise<void> {
  const limits = BOT_TRIGGER_DELIVERY_LIMITS;
  const pending = new Set<number>();
  let active = 0;
  let idle: { promise: Promise<void>; resolve: () => void } | null = null;
  const take = (): number | undefined => {
    const [next] = pending;
    if (next !== undefined) pending.delete(next);
    return next;
  };
  const worker = async (): Promise<void> => {
    active += 1;
    try {
      for (let next = take(); next !== undefined; next = take()) {
        const userId = next;
        try {
          deps.forgetPresence(userId);
          await deps.run(userId);
        } catch (error) {
          deps.log('bot_trigger.pass_failed', {
            userId,
            errorName: error instanceof Error ? error.name : 'unknown',
          });
        }
      }
    } finally {
      active -= 1;
      if (active === 0 && idle !== null) {
        const { resolve } = idle;
        idle = null;
        resolve();
      }
    }
  };
  return async (userIds) => {
    const queued = await deps.store.accountsWithQueuedAmong([
      ...new Set(userIds),
    ]);
    let dropped = 0;
    for (const userId of queued) {
      if (pending.has(userId)) continue;
      if (pending.size >= limits.reconnectPendingMax) dropped += 1;
      else pending.add(userId);
    }
    if (queued.length > 0)
      deps.log('bot_trigger.reconnect_woken', {
        noticed: userIds.length,
        queued: queued.length,
        dropped,
      });
    const start = Math.min(limits.sweepConcurrency - active, pending.size);
    for (let n = 0; n < start; n += 1) void worker();
    if (active === 0) return;
    if (idle === null) {
      let resolve = (): void => {};
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      idle = { promise, resolve };
    }
    await idle.promise;
  };
}
