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

export const BOT_TRIGGER_CATCH_UP_AFTER_MS = 20 * 60_000;

type Answer = BotTriggerDeliverResult['results'][number];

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
    if (record.deletedAt !== null || botArchiveLifecycle(record) !== 'active')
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

export async function serveBotTriggerDeliverCall(
  request: unknown,
): Promise<BotTriggerDeliverResult> {
  const { events } = BotTriggerDeliverRequestSchema.parse(request);
  const refuseAll = (
    reason: 'gate_off' | 'unsupported',
  ): BotTriggerDeliverResult => ({
    schemaVersion: 1,
    results: events.map((event): Answer => ({
      dedupeKey: event.dedupeKey,
      outcome: 'refused',
      reason,
    })),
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
