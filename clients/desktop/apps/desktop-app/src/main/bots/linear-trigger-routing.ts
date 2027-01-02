import { BRAND } from '@canopy/brand/current';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  botTriggerSlug,
  defaultBotTriggerLabel,
  type BotTriggerEvent,
  type BotTriggerSettings,
} from '@canopy/protocol/bots/bot-triggers';
import type { BotTriggerDeliveryEvent } from '@canopy/protocol/bots/bot-trigger-delivery';

export interface LinearRoutingBot {
  readonly botId: BotId;
  readonly name: string;
  readonly triggers: BotTriggerSettings;
}

const ISSUE_CHANGE_KEY = /^linear:(?:assigned|labelled):(.+)$/;

function botDedupeKey(dedupeKey: string): string {
  const change = ISSUE_CHANGE_KEY.exec(dedupeKey)?.[1];
  return change === undefined ? dedupeKey : `linear:issue-change:${change}`;
}

const HANDLE = /(?:^|[\s(])@([a-z0-9][a-z0-9-]*)/gi;

function mentions(text: string, slug: string): boolean {
  for (const [, handle] of text.matchAll(HANDLE))
    if (handle?.toLowerCase() === slug) return true;
  return false;
}

export function linearTriggerEvents(
  event: BotTriggerDeliveryEvent,
  bots: readonly LinearRoutingBot[],
): BotTriggerEvent[] {
  if (event.source !== 'linear') return [];
  const kind = event.kind;
  if (kind !== 'assigned' && kind !== 'labelled' && kind !== 'mentioned')
    return [];
  const labels = new Set(
    (event.labels ?? []).map((label) => label.toLowerCase()),
  );
  const matches: BotTriggerEvent[] = [];
  for (const bot of bots) {
    const linear = bot.triggers.linear;
    if (linear === null || !linear.events[kind]) continue;
    const label = linear.label ?? defaultBotTriggerLabel(bot.name);
    let body: string;
    if (kind === 'mentioned') {
      if (!mentions(event.body, botTriggerSlug(bot.name))) continue;
      body = event.body;
    } else {
      if (!labels.has(label.toLowerCase())) continue;
      body =
        kind === 'assigned'
          ? `Assigned to ${BRAND.shortName} with the ${label} label.`
          : `Labelled ${label}.`;
    }
    matches.push({
      botId: bot.botId,
      source: 'linear',
      kind,
      dedupeKey: botDedupeKey(event.dedupeKey),
      itemKey: event.itemKey,
      occurredAt: event.occurredAt,
      title: event.title,
      url: event.url,
      body,
    });
  }
  return matches;
}
