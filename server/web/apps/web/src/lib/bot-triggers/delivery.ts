// ---------------------------------------------------------------------------
// Bot trigger delivery (CAN-10230): hands an account's queued trigger events
// to its computer. At least once: a send whose outcome is unknown is resent
// later with the same `dedupeKey`s, and the computer answers a repeat
// `duplicate` (CAN-10220 R9). Nothing here mints a new key on resend.
//
// One pass for one account, per source identity (a Linear user in one
// workspace) with queued events:
// 1. Admission (`admit`, the source's): drop the identity's queue (its
//    install or link is gone, or the account is no longer active), wait
//    (flag off, the link's computer not usable), or send to the computer the
//    identity's current link names, so a relink to another computer keeps
//    the queue.
// 2. The computer must be online in relay presence; otherwise the events
//    wait.
//    Before anything else the account's queue is capped at `queuedCap`
//    (oldest dropped `overflow`), online or not.
// 3. `claim`, under the account's lock: leases up to 20 of the identity's
//    oldest events that are still within retention, unless a lease on that
//    identity's events is still live. The lease is the
//    claim's identity: every settle matches it, so a late settle after the
//    lease lapsed and another pass took the events changes nothing.
// 4. One `bot-triggers:deliver` call. `accepted` and `duplicate` mark the
//    event delivered and clear its content; `refused`, or a computer that
//    can't take the call, keeps it queued and holds it for
//    `refusedBackoffMs`; a computer that wasn't reached frees it at once;
//    an event missing from the answer, a timeout or a dropped session leaves
//    the lease to lapse (unknown outcome). An event whose content can't be
//    opened or doesn't fit the call is dropped `invalid`.
//
// The sweep expires queued events past retention, deletes settled rows
// after `tombstoneMs`, then runs a pass for every account with queued
// events, oldest account id first, until its deadline. Logs carry ids,
// counts and outcomes only, never content.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  BOT_TRIGGER_DELIVERY_BATCH_MAX,
  BotTriggerDeliveryEventSchema,
  type BotTriggerDeliverResult,
  type BotTriggerDeliveryEvent,
} from '@canopy/protocol/bots/bot-trigger-delivery';
import type { BotTriggerSource } from '@canopy/protocol/bots';
import { openBotTriggerEnvelope } from './outbox';

const DAY_MS = 24 * 60 * 60_000;

export const BOT_TRIGGER_DELIVERY_LIMITS = {
  leaseMs: 60_000,
  refusedBackoffMs: 15 * 60_000,
  retentionMs: 7 * DAY_MS,
  /** Settled rows keep their key this long after recording. */
  tombstoneMs: 14 * DAY_MS,
  queuedCap: 500,
  sweepAccountBatch: 50,
  sweepConcurrency: 4,
} as const;

export interface BotTriggerIdentity {
  readonly source: BotTriggerSource;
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

/** How a claim's events end; ids not named keep their lease. */
export interface BotTriggerSettlement {
  readonly delivered: readonly number[];
  readonly invalid: readonly number[];
  /** Kept queued and eligible again at `retryAt`. */
  readonly retry: readonly number[];
  readonly retryAt: Date | null;
}

/** The outbox as delivery reads and changes it; Postgres outside tests. */
export interface BotTriggerDeliveryStore {
  /** The account's identities with queued events. */
  queuedIdentities(userId: number): Promise<readonly BotTriggerIdentity[]>;
  /** Drops the identity's queued events for the account, clearing content. */
  drop(
    userId: number,
    identity: BotTriggerIdentity,
    reason: BotTriggerDeliveryDropReason,
  ): Promise<number>;
  /** Drops the account's oldest queued events past `cap` (`overflow`). */
  capQueued(userId: number, cap: number): Promise<number>;
  /**
   * Under the account's lock: leases up to `limit` of the identity's oldest
   * queued events recorded after `recordedAfter`, counting the attempt.
   * Null while a lease on the identity's queued events is live.
   */
  claim(input: {
    readonly userId: number;
    readonly identity: BotTriggerIdentity;
    readonly now: Date;
    readonly leaseUntil: Date;
    readonly recordedAfter: Date;
    readonly limit: number;
  }): Promise<BotTriggerClaim | null>;
  /** Applies the settlement to rows still queued under this claim's lease. */
  settle(
    claim: BotTriggerClaim,
    settlement: BotTriggerSettlement,
  ): Promise<void>;
  /** Queued events recorded before `before` become `dropped:expired`. */
  expire(before: Date): Promise<number>;
  /** Deletes delivered and dropped rows recorded before `before`. */
  deleteSettled(before: Date): Promise<number>;
  /** Accounts with queued events and an id above `after`, ascending. */
  accountsWithQueued(after: number, limit: number): Promise<readonly number[]>;
}

export type BotTriggerAdmission =
  | { readonly kind: 'send'; readonly relayDeviceId: string }
  | { readonly kind: 'wait'; readonly reason: string }
  | {
      readonly kind: 'drop';
      readonly reason: Exclude<BotTriggerDeliveryDropReason, 'invalid'>;
    };

/** A call that reached no decision on the computer. */
export type BotTriggerSendRefusal = 'unsupported' | 'unreachable';

/** Rejects when the outcome is unknown (timeout, dropped session, bad reply). */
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
  /** Ids, counts and outcomes only. */
  log(event: string, fields: Record<string, string | number>): void;
}

function eventOf(
  source: BotTriggerSource,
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

/** One delivery pass for the account; see the file comment. */
export async function deliverBotTriggers(
  deps: BotTriggerDeliveryDeps,
  userId: number,
): Promise<void> {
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
    if (admission.kind === 'wait') continue;
    if (!(await deps.isOnline(userId, admission.relayDeviceId))) continue;
    const now = deps.now();
    const claim = await deps.store.claim({
      userId,
      identity,
      now,
      leaseUntil: new Date(now.getTime() + limits.leaseMs),
      recordedAfter: new Date(now.getTime() - limits.retentionMs),
      limit: BOT_TRIGGER_DELIVERY_BATCH_MAX,
    });
    if (claim === null || claim.rows.length === 0) continue;
    await sendClaim(deps, admission.relayDeviceId, claim);
  }
}

export interface BotTriggerSweepTotals {
  readonly expired: number;
  readonly deleted: number;
  readonly accounts: number;
  readonly failed: number;
}

/** Retention, then a delivery pass per account until `deadline`. */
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
        await deliverBotTriggers(deps, next).catch((error: unknown) => {
          failed += 1;
          deps.log('bot_trigger.pass_failed', {
            userId: next,
            errorName: error instanceof Error ? error.name : 'unknown',
          });
        });
      }
    };
    await Promise.all(
      Array.from({ length: limits.sweepConcurrency }, () => worker()),
    );
    after = batch[batch.length - 1] ?? after;
  }
  return { expired, deleted, accounts, failed };
}
