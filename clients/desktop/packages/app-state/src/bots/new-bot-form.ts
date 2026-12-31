import type {
  BotsClient,
  BotsNewBotRequest,
  BotsSnapshot,
} from '@canopy/app-core';
import {
  renderBotDefaultInstructions,
  renderBotTemplateInstructions,
} from '@canopy/app-core/bots';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import {
  botTemplate,
  type BotTemplateId,
} from '@canopy/protocol/bots/bot-templates';
import { botNameTaken } from '@canopy/protocol/ui-labels';
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  type BotRecord,
} from '@canopy/protocol/canopy-core/core';

/** Longest instructions New Bot sends, in characters. */
export const NEW_BOT_MAX_INSTRUCTIONS_LENGTH = 200_000;

/** The name the instructions preview uses until the person types one. */
const PREVIEW_NAME = 'New Bot';

/** What the New Bot form holds (BOTS-26). */
export interface NewBotDraft {
  /**
   * The built-in template the form was last filled from (CAN-10494); null
   * for a Bot started from scratch. Create names it, and the instructions
   * add its Job section.
   */
  readonly templateId: BotTemplateId | null;
  readonly name: string;
  readonly description: string;
  readonly glyph: BotGlyph;
  /** Project ids to pin the Bot to, in the order picked. */
  readonly pins: readonly string[];
  /**
   * The person's own instructions, or null while they follow the
   * orchestration template (which then tracks the name and description).
   */
  readonly instructions: string | null;
}

export interface NewBotValidation {
  readonly name: 'required' | 'too_long' | 'taken' | null;
  readonly description: 'too_long' | 'one_line' | null;
  readonly instructions: 'too_long' | null;
}

const DEFAULT_GLYPH: BotGlyph = { kind: 'default' };

/**
 * Whether this host offers New Bot now: it has the create route, and the
 * Bots snapshot is ready and writable. Every New Bot entry opens the
 * conversational setup (CAN-10611).
 */
export function newBotAvailable(
  bots: BotsClient | undefined,
  snapshot: BotsSnapshot,
): boolean {
  return (
    bots?.newBot !== undefined &&
    snapshot.status === 'ready' &&
    snapshot.writable
  );
}

/** A blank form, or one filled from a built-in template. */
export function newBotDraft(
  templateId: BotTemplateId | null = null,
): NewBotDraft {
  return applyNewBotTemplate(
    {
      templateId: null,
      name: '',
      description: '',
      glyph: DEFAULT_GLYPH,
      pins: [],
      instructions: null,
    },
    templateId,
  );
}

/**
 * Fills the name, description and avatar from a built-in template (or
 * clears them for a Bot from scratch). Pins and instructions the person
 * wrote are kept.
 */
export function applyNewBotTemplate(
  draft: NewBotDraft,
  templateId: BotTemplateId | null,
): NewBotDraft {
  const template = templateId === null ? undefined : botTemplate(templateId);
  if (template === undefined)
    return {
      ...draft,
      templateId: null,
      name: '',
      description: '',
      glyph: DEFAULT_GLYPH,
    };
  return {
    ...draft,
    templateId: template.id,
    name: template.name,
    description: template.description,
    glyph: template.glyph,
  };
}

function trimmedDescription(draft: NewBotDraft): string | null {
  const description = draft.description.trim();
  return description === '' ? null : description;
}

/**
 * The orchestration template for the form's current name and description,
 * with the built-in template's Job section when the form came from one.
 */
export function newBotTemplateInstructions(draft: NewBotDraft): string {
  const name = draft.name.trim();
  const input = {
    name: name === '' ? PREVIEW_NAME : name,
    description: trimmedDescription(draft),
  };
  const template =
    draft.templateId === null ? undefined : botTemplate(draft.templateId);
  return template === undefined
    ? renderBotDefaultInstructions(input)
    : renderBotTemplateInstructions(template, input);
}

/** The instructions the form shows: the person's, or the template's. */
export function newBotInstructions(draft: NewBotDraft): string {
  return draft.instructions ?? newBotTemplateInstructions(draft);
}

/**
 * `bots` are the Bots whose names count; `botId` is the Bot being edited,
 * when it is among them (its own names are never taken, CAN-10062).
 */
export function validateNewBotDraft(
  draft: NewBotDraft,
  bots: readonly BotRecord[],
  botId?: string,
): NewBotValidation {
  const name = draft.name.trim();
  return {
    name:
      name === ''
        ? 'required'
        : name.length > BOT_NAME_MAX_LENGTH
          ? 'too_long'
          : botNameTaken(name, botId, bots)
            ? 'taken'
            : null,
    description: /[\r\n]/.test(draft.description)
      ? 'one_line'
      : draft.description.trim().length > BOT_DESCRIPTION_MAX_LENGTH
        ? 'too_long'
        : null,
    instructions:
      newBotInstructions(draft).length > NEW_BOT_MAX_INSTRUCTIONS_LENGTH
        ? 'too_long'
        : null,
  };
}

/**
 * `base` made free by `validateNewBotDraft`'s name rule (CAN-9782): `base`
 * itself when free, else the first free "<base> 2", "<base> 3", …, with
 * `base` cut so the name stays within `BOT_NAME_MAX_LENGTH`. A blank base
 * stays blank, which the form shows as required. The `bots.length + 1`
 * suffixed names all differ, so at least one of them is free.
 */
export function freeNewBotName(
  base: string,
  bots: readonly BotRecord[],
): string {
  const name = base.trim().slice(0, BOT_NAME_MAX_LENGTH).trim();
  const isTaken = (candidate: string): boolean =>
    botNameTaken(candidate, undefined, bots);
  if (name === '' || !isTaken(name)) return name;
  for (let n = 2; n <= bots.length + 2; n += 1) {
    const suffix = ` ${n}`;
    const free = `${name.slice(0, BOT_NAME_MAX_LENGTH - suffix.length).trimEnd()}${suffix}`;
    if (!isTaken(free)) return free;
  }
  return name;
}

export function isNewBotDraftValid(validation: NewBotValidation): boolean {
  return (
    validation.name === null &&
    validation.description === null &&
    validation.instructions === null
  );
}

/**
 * The create request. Instructions are sent only when they differ from the
 * orchestration template main writes for this name and description, so an
 * untouched blank form leaves the new Bot's home to the same template. A
 * built-in template's Job section always differs, so it is always sent. The
 * template itself is named by its id and version only (CAN-10494); main
 * checks both against its own list.
 */
export function newBotRequest(
  draft: NewBotDraft,
  idempotencyKey: string,
): BotsNewBotRequest {
  const name = draft.name.trim();
  const description = trimmedDescription(draft);
  const scaffold = renderBotDefaultInstructions({ name, description });
  const shown =
    draft.instructions ??
    newBotTemplateInstructions({
      ...draft,
      name,
      description: description ?? '',
    });
  const instructions = shown === scaffold ? undefined : shown;
  const template =
    draft.templateId === null ? undefined : botTemplate(draft.templateId);
  return {
    idempotencyKey,
    name,
    description,
    ...(draft.glyph.kind === 'default' ? {} : { glyph: draft.glyph }),
    pins: [...draft.pins],
    ...(instructions === undefined ? {} : { instructions }),
    ...(template === undefined
      ? {}
      : { template: { id: template.id, version: template.version } }),
  };
}
