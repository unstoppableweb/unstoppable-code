/**
 * CAN-10221 (Bot triggers S6a): the cloud's queued trigger events, taken on
 * this computer. The host session serves `bot-triggers:deliver` here, to a
 * `bot-triggers` session only. This is the one place a cloud event becomes
 * Bot runs: each Bot it addresses (`linear-trigger-routing`, read against
 * the Bots and triggers as they are now) goes through S2's entry point,
 * which stores it before anything is sent and dedupes a resend. A webhook
 * call (CAN-10218) addresses the one custom Bot whose stored `webhookId`
 * its item names (`webhook:<id>`); none does once the URL was regenerated
 * or removed, and the call is refused so the cloud drops it.
 *
 * One answer per event, in order. `refused` keeps it queued in the cloud:
 * `gate_off` while the release switch or Bots is off, `unsupported` when a
 * Bot's state can't be read or the source isn't served here yet. A resend
 * answers `duplicate` for the Bots already stored. Everything else, a
 * Linear event no Bot answers to included, is `accepted`: there is nothing
 * left to send. An event the cloud held over 20 minutes is caught up: per
 * Bot and item only the latest runs. Mostly the computer slept or the app
 * was closed; an event the cloud held back after a refusal (15 minutes) or
 * Linear retried late counts too. Logs carry counts only, never an event's text or a Bot's
 * name.
 */
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  BotTriggerDeliverRequestSchema,
  type BotTriggerDeliverResult,
  type BotTriggerDeliveryEvent,
} from '@canopy/protocol/bots/bot-trigger-delivery';
import type { BotTriggerEvent } from '@canopy/protocol/bots/bot-triggers';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import type { BotTriggerDeliveryResult } from './bot-trigger-delivery';
import { isBotTriggersEnabled } from './bot-triggers-rollout';
import { isBotsExperimentEnabled } from './gate';
import {
  linearTriggerEvents,
  type LinearRoutingBot,
} from './linear-trigger-routing';

/** Held longer than this in the cloud, an event is caught up. */
export const BOT_TRIGGER_CATCH_UP_AFTER_MS = 20 * 60_000;

type Answer = BotTriggerDeliverResult['results'][number];

/**
 * The person's custom Bots with their triggers as stored now: active, not
 * deleted. `unreadable` when the registry or a Bot's settings can't be
 * read; the Bots read are still routed.
 */
async function readBots(): Promise<{
  readonly bots: readonly LinearRoutingBot[];
  readonly unreadable: boolean;
}> {
  const { botArchiveLifecycle, getBotRegistryStore } =
    await import('./store-runtime');
  const store = getBotRegistryStore();
  try {
    await store.loadForRead();
  } catch (error) {
    logMainProcessWarn('Bot triggers: the Bots could not be read', error);
    return { bots: [], unreadable: true };
  }
  const { readBotSettingsForArchive } = await import('./bot-settings');
  const bots: LinearRoutingBot[] = [];
  const unreadable: string[] = [];
  for (const record of store.snapshot()) {
    if (
      record.botId === APP_ADVISOR_BOT_ID ||
      record.deletedAt !== null ||
      botArchiveLifecycle(record) !== 'active'
    )
      continue;
    try {
      const { triggers } = await readBotSettingsForArchive(record.botId, {
        strictRead: true,
      });
      bots.push({ botId: record.botId, name: record.name, triggers });
    } catch {
      unreadable.push(record.botId);
    }
  }
  if (unreadable.length > 0)
    logMainProcessWarn("Bot triggers: a Bot's triggers could not be read", {
      bots: unreadable,
    });
  return { bots, unreadable: unreadable.length > 0 };
}

type Outcome = 'gate_off' | 'unsupported' | 'duplicate' | 'accepted';

const WEBHOOK_ITEM_PREFIX = 'webhook:';

/** A webhook call for the Bot whose stored webhook id it names, or null. */
function webhookTriggerEvent(
  event: BotTriggerDeliveryEvent,
  bots: readonly LinearRoutingBot[],
): BotTriggerEvent | null {
  if (!event.itemKey.startsWith(WEBHOOK_ITEM_PREFIX)) return null;
  const webhookId = event.itemKey.slice(WEBHOOK_ITEM_PREFIX.length);
  const bot = bots.find(
    (candidate) => candidate.triggers.webhook?.webhookId === webhookId,
  );
  if (bot === undefined || event.kind !== 'call') return null;
  return {
    botId: bot.botId,
    source: 'webhook',
    kind: 'call',
    dedupeKey: event.dedupeKey,
    itemKey: event.itemKey,
    occurredAt: event.occurredAt,
    title: event.title,
    url: event.url,
    body: event.body,
  };
}

function outcomeOf(result: BotTriggerDeliveryResult): Outcome {
  if (result.kind === 'refused')
    return result.reason === 'off'
      ? 'gate_off'
      : result.reason === 'unavailable'
        ? 'unsupported'
        : 'accepted';
  return result.kind === 'duplicate' ? 'duplicate' : 'accepted';
}

/** One event's answer from its Bots' outcomes. */
function answerFor(
  dedupeKey: string,
  outcomes: readonly Outcome[],
  unreadable: boolean,
): Answer {
  if (outcomes.includes('gate_off'))
    return { dedupeKey, outcome: 'refused', reason: 'gate_off' };
  if (unreadable || outcomes.includes('unsupported'))
    return { dedupeKey, outcome: 'refused', reason: 'unsupported' };
  return {
    dedupeKey,
    outcome:
      outcomes.length > 0 && outcomes.every((one) => one === 'duplicate')
        ? 'duplicate'
        : 'accepted',
  };
}

/** `bot-triggers:deliver`: the request was already held to its schema. */
export async function serveBotTriggerDeliverCall(
  request: unknown,
): Promise<BotTriggerDeliverResult> {
  const { events } = BotTriggerDeliverRequestSchema.parse(request);
  const refuseAll = (
    reason: 'gate_off' | 'unsupported',
  ): BotTriggerDeliverResult => ({
    schemaVersion: 1,
    results: events.map(
      (event): Answer => ({
        dedupeKey: event.dedupeKey,
        outcome: 'refused',
        reason,
      }),
    ),
  });
  if (!isBotTriggersEnabled() || !isBotsExperimentEnabled())
    return refuseAll('gate_off');
  const { bots, unreadable } = await readBots();
  const delivery = await import('./bot-trigger-delivery');
  const now = Date.now();
  const outcomes: Outcome[][] = events.map(() => []);
  const caughtUp: {
    readonly index: number;
    readonly event: BotTriggerEvent;
  }[] = [];
  const live: { readonly index: number; readonly event: BotTriggerEvent }[] =
    [];
  events.forEach((event, index) => {
    const held = now - Date.parse(event.occurredAt);
    const matches =
      event.source === 'linear'
        ? linearTriggerEvents(event, bots)
        : event.source === 'webhook'
          ? [webhookTriggerEvent(event, bots)].filter(
              (match): match is BotTriggerEvent => match !== null,
            )
          : [];
    if (event.source !== 'linear' && matches.length === 0) {
      outcomes[index]?.push('unsupported');
      return;
    }
    for (const match of matches)
      (held > BOT_TRIGGER_CATCH_UP_AFTER_MS ? caughtUp : live).push({
        index,
        event: match,
      });
  });
  // CAN-10221: each Linear event's Bots are noted for its reply before S2
  // stores them, and settled by what S2 answered. Webhook calls get none.
  const replies = await import('./bot-trigger-reply');
  const targetsOf = (
    matches: readonly {
      readonly index: number;
      readonly event: BotTriggerEvent;
    }[],
  ): { index: number; botId: string; ledgerKey: string }[] =>
    matches.map(({ index, event }) => ({
      index,
      botId: event.botId,
      ledgerKey: delivery.botTriggerLedgerKey(
        event.botId,
        event.source,
        event.dedupeKey,
      ),
    }));
  const caughtUpTargets = targetsOf(caughtUp);
  const liveTargets = targetsOf(live);
  const allTargets = [...caughtUpTargets, ...liveTargets];
  await replies.noteBotTriggerReplies(
    events.map((event, index) => ({
      dedupeKey: event.dedupeKey,
      targets:
        event.source === 'linear'
          ? allTargets.filter((target) => target.index === index)
          : [],
    })),
  );
  // Every match is stored before any Bot's pass starts sending.
  const stored = await delivery.deliverBotTriggerBatch({
    live: live.map((one) => one.event),
    caughtUp: caughtUp.map((one) => one.event),
  });
  const settled = (
    targets: readonly { index: number; botId: string; ledgerKey: string }[],
    results: readonly BotTriggerDeliveryResult[],
  ): {
    index: number;
    botId: string;
    ledgerKey: string;
    outcome: 'accepted' | 'duplicate' | 'other';
  }[] =>
    targets.map((target, at) => {
      const kind = results[at]?.kind;
      return {
        ...target,
        outcome: kind === 'accepted' || kind === 'duplicate' ? kind : 'other',
      };
    });
  const replyResults = [
    ...settled(caughtUpTargets, stored.caughtUp),
    ...settled(liveTargets, stored.live),
  ];
  await replies.settleBotTriggerReplies(
    events.map((event, index) => ({
      dedupeKey: event.dedupeKey,
      results: replyResults
        .filter((result) => result.index === index)
        .map(({ botId, ledgerKey, outcome }) => ({
          botId,
          ledgerKey,
          outcome,
        })),
    })),
  );
  const record = (
    matches: readonly { readonly index: number }[],
    results: readonly BotTriggerDeliveryResult[],
  ): void =>
    matches.forEach(({ index }, at) => {
      const result = results[at];
      if (result !== undefined) outcomes[index]?.push(outcomeOf(result));
    });
  record(caughtUp, stored.caughtUp);
  record(live, stored.live);
  const results = events.map((event, index) =>
    answerFor(event.dedupeKey, outcomes[index] ?? [], unreadable),
  );
  logMainProcessInfo('Bot triggers: cloud events taken', {
    events: events.length,
    matches: caughtUp.length + live.length,
    refused: results.filter((one) => one.outcome === 'refused').length,
  });
  return { schemaVersion: 1, results };
}
