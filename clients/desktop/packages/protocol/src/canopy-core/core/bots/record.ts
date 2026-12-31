import { z } from 'zod';

import {
  BOT_IMAGE_MEDIA_TYPES,
  isValidBotImageGlyph,
  isWritableBotGlyph,
  type BotColor,
  type BotGlyph,
} from '../../../bot-glyph';
import type { BotId } from '../../../chat-targets';
import { SIDEBAR_ITEM_GROUP_COLORS } from '../../sidebar-values';

export const BOT_NAME_MAX_LENGTH = 40;
export const BOT_DESCRIPTION_MAX_LENGTH = 200;
export const BOT_INSTRUCTIONS_MAX_LENGTH = 200_000;

const BOT_ID_PATTERN = /^(?:app_advisor|bot_[0-9a-hjkmnp-tv-z]{26})$/;

export const BotIdSchema = z
  .string()
  .refine((value): value is BotId => BOT_ID_PATTERN.test(value), {
    message: 'Expected app_advisor or bot_<lowercase ULID>.',
  });

const IsoTimestampSchema = z.iso.datetime({ offset: true });

export const BOT_THEME_COLORS = SIDEBAR_ITEM_GROUP_COLORS;

export const BotColorSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('theme'),
    key: z.enum(BOT_THEME_COLORS),
  }),
  z.strictObject({
    kind: z.literal('custom'),
    hex: z.string().regex(/^#[0-9a-f]{6}$/),
  }),
]);

const DefaultGlyphSchema = z.strictObject({ kind: z.literal('default') });
const IconGlyphSchema = z.strictObject({
  kind: z.literal('icon'),
  name: z.string().min(1).max(64),
  color: BotColorSchema,
});
const EmojiGlyphSchema = z.strictObject({
  kind: z.literal('emoji'),
  emoji: z.string().min(1).max(32),
  color: BotColorSchema,
});
const ImageGlyphSchema = z
  .strictObject({
    kind: z.literal('image'),
    mediaType: z.enum(BOT_IMAGE_MEDIA_TYPES),
    data: z.string(),
  })
  .refine(isValidBotImageGlyph, {
    message: 'Expected a square PNG or WebP image within the size limits.',
  });

export const BotGlyphSchema = z.discriminatedUnion('kind', [
  DefaultGlyphSchema,
  IconGlyphSchema,
  EmojiGlyphSchema,
  ImageGlyphSchema,
]);

export const BotAgentGlyphSchema = z.discriminatedUnion('kind', [
  DefaultGlyphSchema,
  IconGlyphSchema,
  EmojiGlyphSchema,
]);

export function readStoredBotGlyph(value: unknown): BotGlyph | null {
  const parsed = BotGlyphSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const image = z.looseObject({ kind: z.literal('image') }).safeParse(value);
  return image.success ? { kind: 'default' } : null;
}

export const BotGlyphWriteSchema = BotGlyphSchema.refine(isWritableBotGlyph, {
  message: 'Use a single emoji.',
});

export const BotPinSchema = z.strictObject({
  projectId: z.string().min(1),
  pinnedAt: IsoTimestampSchema,
});

export const BotNameSchema = z.string().trim().min(1).max(BOT_NAME_MAX_LENGTH);

export const BotDescriptionSchema = z
  .string()
  .refine((value) => !/[\r\n]/.test(value), {
    message: 'A Bot description is one line.',
  })
  .transform((value) => value.trim())
  .pipe(z.string().max(BOT_DESCRIPTION_MAX_LENGTH));

export const BotArchiveStateSchema = z.strictObject({
  state: z.enum(['archiving', 'archived']),
  since: IsoTimestampSchema,
});

export const BotOwnerScopeBasisSchema = z.enum([
  'created',
  'moved',
  'org-pins',
  'org-audience',
  'org-work',
  'org-plugins',
  'single-org',
]);

export const BotOwnerScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('personal'),
    basis: BotOwnerScopeBasisSchema,
  }),
  z.strictObject({
    kind: z.literal('organization'),
    organizationId: z
      .string()
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    basis: BotOwnerScopeBasisSchema,
  }),
]);

export const BotRecordSchema = z.strictObject({
  botId: BotIdSchema,
  kind: z.enum(['default', 'custom']),
  name: BotNameSchema,
  description: BotDescriptionSchema.nullable(),
  glyph: BotGlyphSchema,
  pins: z.array(BotPinSchema),
  showInSidebar: z.boolean(),
  pinnedToTop: z.boolean(),
  primaryChatId: z.string().min(1).nullable(),
  primaryRevision: z.number().int().nonnegative(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  revision: z.number().int().nonnegative(),
  deletedAt: IsoTimestampSchema.nullable(),
  archive: BotArchiveStateSchema.optional(),
  ownerScope: BotOwnerScopeSchema.optional(),
});

export type BotPin = z.output<typeof BotPinSchema>;
export type BotRecord = z.output<typeof BotRecordSchema>;
export type BotKind = BotRecord['kind'];
export type BotArchiveState = z.output<typeof BotArchiveStateSchema>;
export type BotOwnerScope = z.output<typeof BotOwnerScopeSchema>;
export type BotOwnerScopeBasis = z.output<typeof BotOwnerScopeBasisSchema>;

type Agrees<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const colorAgrees: Agrees<z.output<typeof BotColorSchema>, BotColor> = true;
const glyphAgrees: Agrees<z.output<typeof BotGlyphSchema>, BotGlyph> = true;
void colorAgrees;
void glyphAgrees;

export const BOT_CREATE_ALWAYS_ALLOW_KEYS: ReadonlySet<string> = new Set([
  'name',
  'description',
  'glyph',
  'showInSidebar',
  'pinnedToTop',
  'instructions',
]);

export const BOT_UPDATE_ALWAYS_ALLOW_KEYS: ReadonlySet<string> = new Set([
  'name',
  'description',
  'glyph',
  'pins',
  'showInSidebar',
  'pinnedToTop',
]);

export type BotProposalGovernedChange =
  | { kind: 'bot_create'; draftKeys: readonly string[] }
  | { kind: 'bot_update'; patchKeys: readonly string[]; addsPins: boolean }
  | {
      kind: 'bot_instructions';
      targetRunsElevatedRoutine: boolean | null;
    }
  | { kind: 'other' };

export interface BotChangeDecisionContext {
  alwaysAllow: boolean;
  unattended: boolean;
}

export function definedBotChangeKeys(value: object): string[] {
  return Object.entries(value)
    .filter(([, field]) => field !== undefined)
    .map(([key]) => key);
}

function botProposalChangeAllowListed(
  change: BotProposalGovernedChange,
): boolean {
  switch (change.kind) {
    case 'bot_create':
      return change.draftKeys.every((key) =>
        BOT_CREATE_ALWAYS_ALLOW_KEYS.has(key),
      );
    case 'bot_update':
      return (
        change.patchKeys.length > 0 &&
        change.patchKeys.every((key) =>
          BOT_UPDATE_ALWAYS_ALLOW_KEYS.has(key),
        ) &&
        !change.addsPins
      );
    case 'bot_instructions':
      return change.targetRunsElevatedRoutine === false;
    default:
      return false;
  }
}

export function botProposalChangeDecision(
  change: BotProposalGovernedChange,
  context: BotChangeDecisionContext,
): 'apply' | 'ask' {
  return context.alwaysAllow === true &&
    context.unattended === false &&
    botProposalChangeAllowListed(change)
    ? 'apply'
    : 'ask';
}

export function botProposalChangeOffersAlwaysAllow(
  change: BotProposalGovernedChange,
): boolean {
  return (
    botProposalChangeDecision(change, {
      alwaysAllow: true,
      unattended: false,
    }) === 'apply'
  );
}

export const BOT_PROPOSAL_PARTS = [
  'bot',
  'name',
  'description',
  'avatar',
  'pins',
  'sidebar',
  'instructions',
  'brief',
] as const;
export type BotProposalPart = (typeof BOT_PROPOSAL_PARTS)[number];

export interface BotProposalSavedPart {
  saved: BotProposalPart[];
  rest: BotProposalPart[];
  restUnknown: boolean;
}

const PART_OF_KEY: Readonly<Record<string, BotProposalPart>> = {
  name: 'name',
  description: 'description',
  glyph: 'avatar',
  pins: 'pins',
  showInSidebar: 'sidebar',
  pinnedToTop: 'sidebar',
  instructions: 'instructions',
  brief: 'brief',
};

export function botProposalPartsOf(fields: object): BotProposalPart[] {
  const parts = new Set(
    definedBotChangeKeys(fields).map((key) => PART_OF_KEY[key]),
  );
  return BOT_PROPOSAL_PARTS.filter((part) => parts.has(part));
}

export function botProposalSavedPart(record: {
  readonly state: string;
  readonly acceptStartedAt: string | null;
  readonly saved?: readonly BotProposalPart[];
  readonly change:
    | { readonly kind: 'create'; readonly draft: object }
    | { readonly kind: 'update'; readonly patch: object }
    | { readonly kind: 'instructions' | 'wake_check' | 'browser_profile' };
}): BotProposalSavedPart | null {
  const { change, saved } = record;
  if (record.state === 'accepted' || saved === undefined) return null;
  const parts =
    change.kind === 'create'
      ? botProposalPartsOf(change.draft).filter(
          (part) => part === 'instructions' || part === 'brief',
        )
      : change.kind === 'update'
        ? botProposalPartsOf(change.patch)
        : [];
  return {
    saved: [...saved],
    rest: parts.filter((part) => !saved.includes(part)),
    restUnknown:
      saved.length === 0 ||
      (record.state === 'open' && record.acceptStartedAt !== null),
  };
}

const PART_LABELS: Readonly<Record<BotProposalPart, string>> = {
  bot: 'Bot',
  name: 'name',
  description: 'description',
  avatar: 'avatar',
  pins: 'pins',
  sidebar: 'sidebar placement',
  instructions: 'instructions',
  brief: 'first message',
};

export function botProposalPartNames(
  parts: readonly BotProposalPart[],
): string {
  const labels = parts.map((part) => PART_LABELS[part]);
  const last = labels[labels.length - 1] ?? '';
  const others = labels.slice(0, -1);
  return others.length === 0 ? last : `${others.join(', ')} and ${last}`;
}

export function botProposalSavedSentence(
  part: BotProposalSavedPart,
  undone = false,
): string {
  const be = (parts: readonly BotProposalPart[]): 'was' | 'were' =>
    parts.length > 1 || parts[0] === 'pins' || parts[0] === 'instructions'
      ? 'were'
      : 'was';
  const { saved, rest, restUnknown } = part;
  if (saved.length === 0) return "It isn't known whether the change was saved.";
  const created = saved.includes('bot');
  const done = created
    ? 'The Bot was created'
    : `The ${botProposalPartNames(saved)} ${be(saved)} saved`;
  if (undone) return `${done}, then undone.`;
  if (rest.length === 0) return `${done}.`;
  if (!created)
    return restUnknown
      ? `${done}, but it isn't known whether the ${botProposalPartNames(rest)} ${be(rest)} changed.`
      : `${done}, but the ${botProposalPartNames(rest)} ${be(rest)}n't changed.`;
  if (restUnknown && rest.includes('instructions'))
    return `${done}, but it isn't known whether its instructions were saved.`;
  return `${done}, but ${[
    ...(rest.includes('instructions')
      ? ["its instructions weren't saved"]
      : []),
    ...(rest.includes('brief') ? ["its first message wasn't sent"] : []),
  ].join(' and ')}.`;
}
