import type { BotsEditRequest } from '@canopy/app-core';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { validateNewBotDraft, type NewBotValidation } from './new-bot-form';

export interface BotIdentityDraft {
  readonly name: string;
  readonly description: string;
  readonly glyph: BotGlyph;
  readonly pins: readonly string[];
}

export type BotIdentityValidation = Pick<
  NewBotValidation,
  'name' | 'description'
>;

export function botIdentityDraft(bot: BotRecord): BotIdentityDraft {
  return {
    name: bot.name,
    description: bot.description ?? '',
    glyph: bot.glyph,
    pins: bot.pins.map((pin) => pin.projectId),
  };
}

export type BotPinEdit = ReadonlyMap<string, boolean>;

export function botPinsAfter(bot: BotRecord, edit: BotPinEdit): string[] {
  const stored = bot.pins.map((pin) => pin.projectId);
  const added = [...edit].flatMap(([id, on]) =>
    on && !stored.includes(id) ? [id] : [],
  );
  return [...stored.filter((id) => edit.get(id) !== false), ...added];
}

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

export function singleLineDescription(text: string): string {
  return text.replace(/[ \t]*[\r\n]+[ \t]*/g, ' ').trim();
}

export function validateBotIdentity(
  bot: BotRecord,
  draft: BotIdentityDraft,
  bots: readonly BotRecord[],
): BotIdentityValidation {
  const validation = validateNewBotDraft(
    {
      templateId: null,
      name: draft.name,
      description: singleLineDescription(draft.description),
      glyph: draft.glyph,
      pins: draft.pins,
      instructions: '',
    },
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

export function botEditRequest(
  bot: BotRecord,
  draft: BotIdentityDraft,
  idempotencyKey: string,
): BotsEditRequest | null {
  const name = draft.name.trim();
  const trimmed = singleLineDescription(draft.description);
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
