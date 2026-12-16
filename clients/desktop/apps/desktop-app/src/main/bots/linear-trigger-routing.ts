/**
 * CAN-10221 (Bot triggers S6a): which of the person's Bots a Linear event
 * the cloud delivered starts. Pure: the inbox reads the Bots and their
 * triggers at delivery and hands each match to S2's one entry point.
 *
 * A Bot is addressed only by its own settings, read now:
 * - `assigned` (on): the issue was delegated to the Linear app and carries
 *   the Bot's label.
 * - `labelled` (on): the issue just gained the Bot's label.
 * - `mentioned` (on): the comment has `@<slug of the Bot's name>` as a
 *   whole handle, as the cloud finds handles. A heuristic: a handle in a
 *   code block matches too.
 * The Bot's label is the one saved with its triggers, else `bot:<slug>`
 * from its current name; labels compare case-insensitively, as Linear's
 * names do. Two Bots with the same label or slug both start.
 */
import { BRAND } from '@canopy/brand/current';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  botTriggerSlug,
  defaultBotTriggerLabel,
  type BotTriggerEvent,
  type BotTriggerSettings,
} from '@canopy/protocol/bots/bot-triggers';
import type { BotTriggerDeliveryEvent } from '@canopy/protocol/bots/bot-trigger-delivery';

/** One of the person's custom Bots, as routing reads it. */
export interface LinearRoutingBot {
  readonly botId: BotId;
  readonly name: string;
  readonly triggers: BotTriggerSettings;
}

// The cloud keys a delegation and a label gain by the issue's change
// (CAN-10229 R4). One change that does both runs a Bot once.
const ISSUE_CHANGE_KEY = /^linear:(?:assigned|labelled):(.+)$/;

function botDedupeKey(dedupeKey: string): string {
  const change = ISSUE_CHANGE_KEY.exec(dedupeKey)?.[1];
  return change === undefined ? dedupeKey : `linear:issue-change:${change}`;
}

// A handle as the cloud finds one (CAN-10229): `@` after the start, a space
// or `(`, then letters, digits and dashes.
const HANDLE = /(?:^|[\s(])@([a-z0-9][a-z0-9-]*)/gi;

/** Whether `text` has `@<slug>` as a whole handle (not `@<slug>-more`). */
function mentions(text: string, slug: string): boolean {
  for (const [, handle] of text.matchAll(HANDLE))
    if (handle?.toLowerCase() === slug) return true;
  return false;
}

/** The S2 events `event` makes, one per Bot it addresses. */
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
