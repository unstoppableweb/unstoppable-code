import type { BotsEditRequest } from '@canopy/app-core';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { validateNewBotDraft, type NewBotValidation } from './new-bot-form';

/**
 * What Bot settings edit of a custom Bot's identity (BOTS-26): its name,
 * description, avatar and pinned projects. Instructions, plugins and
 * retention have their own drafts.
 */
export interface BotIdentityDraft {
  readonly name: string;
  readonly description: string;
  readonly glyph: BotGlyph;
  /** Project ids the Bot is pinned to, in order. */
  readonly pins: readonly string[];
}

export type BotIdentityValidation = Pick<
  NewBotValidation,
  'name' | 'description'
>;

/** The draft a Bot's settings open with: the Bot as it is now. */
export function botIdentityDraft(bot: BotRecord): BotIdentityDraft {
  return {
    name: bot.name,
    description: bot.description ?? '',
    glyph: bot.glyph,
    pins: bot.pins.map((pin) => pin.projectId),
  };
}

/**
 * The pinned projects turned on (true) or off (false) in Bot settings. Held
 * as changes, not a list: a pin can be to a project the picker doesn't offer,
 * such as one of another organization or one that can't be checked now, and
 * saving must keep it (CAN-9970).
 */
export type BotPinEdit = ReadonlyMap<string, boolean>;

/** The Bot's pins as they are now, with `edit` applied: new ones go last. */
export function botPinsAfter(bot: BotRecord, edit: BotPinEdit): string[] {
  const stored = bot.pins.map((pin) => pin.projectId);
  const added = [...edit].flatMap(([id, on]) =>
    on && !stored.includes(id) ? [id] : [],
  );
  return [...stored.filter((id) => edit.get(id) !== false), ...added];
}

/**
 * `edit` after a pick. `picked` speaks only for the projects `offered`. A
 * project back to what the Bot has is no longer an edit.
 */
export function editBotPins(
  bot: BotRecord,
  edit: BotPinEdit,
  picked: readonly string[],
  offered: readonly string[],
): BotPinEdit {
  const shown = botPinsAfter(bot, edit);
  const next = new Map(edit);
  for (const id of offered) {
    const on = picked.includes(id);
    if (on === shown.includes(id)) continue;
    if (on === bot.pins.some((pin) => pin.projectId === id)) next.delete(id);
    else next.set(id, on);
  }
  return next;
}

/**
 * The New Bot rules (BOTS-26): a name of 1–40 characters that no other Bot
 * uses (case-insensitive), and a one-line description. The Bot's own name
 * is never taken.
 */
export function validateBotIdentity(
  bot: BotRecord,
  draft: BotIdentityDraft,
  bots: readonly BotRecord[],
): BotIdentityValidation {
  const validation = validateNewBotDraft(
    {
      templateId: null,
      name: draft.name,
      description: draft.description,
      glyph: draft.glyph,
      pins: draft.pins,
      instructions: '',
    },
    // The Bot itself stays in, so its own names are never taken.
    bots.some((other) => other.botId === bot.botId) ? bots : [...bots, bot],
    bot.botId,
  );
  return { name: validation.name, description: validation.description };
}

export function isBotIdentityValid(validation: BotIdentityValidation): boolean {
  return validation.name === null && validation.description === null;
}

function sameGlyph(left: BotGlyph, right: BotGlyph): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

/**
 * The edit for the parts of `draft` that differ from `bot` as it is now, at
 * its current revision, or null when nothing changed. After a partial save
 * (the name saved, the pins refused) the next request carries only what is
 * left.
 */
export function botEditRequest(
  bot: BotRecord,
  draft: BotIdentityDraft,
  idempotencyKey: string,
): BotsEditRequest | null {
  const name = draft.name.trim();
  const trimmed = draft.description.trim();
  const description = trimmed === '' ? null : trimmed;
  const changes = {
    ...(name === bot.name ? {} : { name }),
    ...(description === bot.description ? {} : { description }),
    ...(sameGlyph(draft.glyph, bot.glyph) ? {} : { glyph: draft.glyph }),
    ...(sameIds(
      draft.pins,
      bot.pins.map((pin) => pin.projectId),
    )
      ? {}
      : { pins: [...draft.pins] }),
  };
  if (Object.keys(changes).length === 0) return null;
  return {
    botId: bot.botId,
    expectedRevision: bot.revision,
    idempotencyKey,
    ...changes,
  };
}
