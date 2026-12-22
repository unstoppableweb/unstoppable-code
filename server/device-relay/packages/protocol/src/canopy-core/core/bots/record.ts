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

/**
 * Name limits shared by every host that validates a Bot name. The phone's
 * Rust core keeps a copy for the Orchestrator's name in a hello
 * (packages/mobile-core/crates/cc-domain/src/computers.rs, CAN-10102).
 */
export const BOT_NAME_MAX_LENGTH = 40;
/** One line; a newline is refused rather than trimmed. */
export const BOT_DESCRIPTION_MAX_LENGTH = 200;
/**
 * Longest Bot instructions, in characters: the Bot settings editor's and the
 * New Bot dialog's limit (CAN-7410), so a chat change can't save more, and
 * the limit a shared Bot document carries (CAN-9523).
 */
export const BOT_INSTRUCTIONS_MAX_LENGTH = 200_000;

/**
 * The same rule as `isBotId` in `@canopy/protocol/chat-targets`: the default
 * Bot's ID or `bot_` plus a 26-character lowercase Crockford ULID. Kept as a
 * type-only import of that module: evaluating it from this core module breaks
 * the Electron parallel lane's ESM named imports of `isBotProjectId` (CAN-6351
 * shared module cache). A protocol test keeps both rules in agreement.
 */
const BOT_ID_PATTERN = /^(?:app_advisor|bot_[0-9a-hjkmnp-tv-z]{26})$/;

export const BotIdSchema = z
  .string()
  .refine((value): value is BotId => BOT_ID_PATTERN.test(value), {
    message: 'Expected app_advisor or bot_<lowercase ULID>.',
  });

const IsoTimestampSchema = z.iso.datetime({ offset: true });

/** The theme colors an icon or emoji avatar may use. */
export const BOT_THEME_COLORS = SIDEBAR_ITEM_GROUP_COLORS;

/**
 * User-picked identity color. A custom hex is user data in lowercase
 * `#rrggbb` form (the glyph picker normalizes to it), rendered only through
 * the shared contrast helper; never a CSS expression or host path.
 */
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
/**
 * A small square avatar image (CAN-9943). Every parse runs the one byte
 * check, `isValidBotImageGlyph`; its message never echoes the input.
 */
const ImageGlyphSchema = z
  .strictObject({
    kind: z.literal('image'),
    mediaType: z.enum(BOT_IMAGE_MEDIA_TYPES),
    data: z.string(),
  })
  .refine(isValidBotImageGlyph, {
    message: 'Expected a square PNG or WebP image within the size limits.',
  });

/**
 * Runtime validator for `BotGlyph` (`@canopy/protocol/bot-glyph`). The checks
 * below keep the two in agreement in both directions.
 */
export const BotGlyphSchema = z.discriminatedUnion('kind', [
  DefaultGlyphSchema,
  IconGlyphSchema,
  EmojiGlyphSchema,
  ImageGlyphSchema,
]);

/**
 * The glyphs an agent may propose: never image bytes (CAN-9943). A person
 * sets an image avatar only through the Bot settings and New Bot pickers.
 */
export const BotAgentGlyphSchema = z.discriminatedUnion('kind', [
  DefaultGlyphSchema,
  IconGlyphSchema,
  EmojiGlyphSchema,
]);

/**
 * A stored glyph as a reader takes it (CAN-9943): a valid glyph as it is,
 * and an image glyph this build can't verify as the default mark, so the
 * Bot still loads. Anything else is not a glyph (`null`).
 */
export function readStoredBotGlyph(value: unknown): BotGlyph | null {
  const parsed = BotGlyphSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const image = z.looseObject({ kind: z.literal('image') }).safeParse(value);
  return image.success ? { kind: 'default' } : null;
}

/**
 * A glyph a person or an agent newly brings in: an emoji must be one
 * normalized emoji (`normalizeSingleEmoji`). Refuses, never rewrites, so a
 * retried request keeps its bytes. Only request entry points use it; stored
 * records, journals, proposals and share documents keep `BotGlyphSchema`.
 */
export const BotGlyphWriteSchema = BotGlyphSchema.refine(isWritableBotGlyph, {
  message: 'Use a single emoji.',
});

/** A pin is placement plus context hints, never a permission. */
export const BotPinSchema = z.strictObject({
  /**
   * Saved local project ID. Pins to deleted projects are kept but filtered on
   * read. A pin whose project can't be checked right now is returned.
   */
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

/** Where a custom Bot is in its archive lifecycle (BOTS-56). */
export const BotArchiveStateSchema = z.strictObject({
  state: z.enum(['archiving', 'archived']),
  /** When the Bot entered `state`. */
  since: IsoTimestampSchema,
});

/**
 * How a custom Bot's owner scope was decided (CAN-10681): at creation, by a
 * move (CAN-10680 rule H), or inferred from decisive evidence for a Bot saved
 * before scopes were recorded (rule E). Closed: an unknown basis is refused.
 */
export const BotOwnerScopeBasisSchema = z.enum([
  'created',
  'moved',
  'org-pins',
  'org-audience',
  'org-work',
  'org-plugins',
  'single-org',
]);

/**
 * The one scope a custom Bot belongs to (CAN-10680 rule A): Personal or one
 * organization, by its lower-case UUID. Structurally a `WorkspaceContext`.
 */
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

/**
 * One registry row. The internal project ID is derived from `botId`
 * (`projectIdForBotId`), never stored. Instructions, model, plugins and
 * retention are not part of the record.
 */
export const BotRecordSchema = z.strictObject({
  botId: BotIdSchema,
  kind: z.enum(['default', 'custom']),
  name: BotNameSchema,
  description: BotDescriptionSchema.nullable(),
  glyph: BotGlyphSchema,
  /** Ordered. */
  pins: z.array(BotPinSchema),
  /** Listed in the Bots section; true for a new Bot, pinned or not. */
  showInSidebar: z.boolean(),
  /** Bots section seat, as for Work Entries. */
  pinnedToTop: z.boolean(),
  /**
   * The current Primary chat's tab ID, in the Bot-level chat scope
   * `(projectIdForBotId(botId), 'home')`. Instance state, not definition.
   * Set at creation for a custom Bot. The default Bot's is set once, the
   * first time the host runs with the Bots experiment on (BOTS-20); null
   * before that, and for a custom Bot saved before BOTS-04, which the host
   * repairs on first use.
   */
  primaryChatId: z.string().min(1).nullable(),
  /**
   * Increments each time `primaryChatId` changes (a repair or a handoff), so
   * holders of the `chatId: 'primary'` alias can fence late work. 0 while
   * `primaryChatId` is null; 1 for a new custom Bot's first Primary.
   */
  primaryRevision: z.number().int().nonnegative(),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  /** Optimistic concurrency for every write to this record. */
  revision: z.number().int().nonnegative(),
  /** Tombstone; a deleted Bot is unknown to every read. */
  deletedAt: IsoTimestampSchema.nullable(),
  /**
   * BOTS-56: absent while the Bot is active. `archiving` while the archive
   * stops the Bot's activity (nothing new starts); `archived` once all of it
   * has stopped. Optional so records saved before BOTS-56 stay valid.
   */
  archive: BotArchiveStateSchema.optional(),
  /**
   * CAN-10681: the custom Bot's owner scope. Absent for the default Bot and
   * for a Bot saved before scopes, whose scope is inferred at read time
   * (`resolveBotScope`). Optional so older records stay valid.
   */
  ownerScope: BotOwnerScopeSchema.optional(),
});

export type BotPin = z.output<typeof BotPinSchema>;
export type BotRecord = z.output<typeof BotRecordSchema>;
export type BotKind = BotRecord['kind'];
export type BotArchiveState = z.output<typeof BotArchiveStateSchema>;
export type BotOwnerScope = z.output<typeof BotOwnerScopeSchema>;
export type BotOwnerScopeBasis = z.output<typeof BotOwnerScopeBasisSchema>;

/** Compile-time agreement with the portable glyph types, in both directions. */
type Agrees<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const colorAgrees: Agrees<z.output<typeof BotColorSchema>, BotColor> = true;
const glyphAgrees: Agrees<z.output<typeof BotGlyphSchema>, BotGlyph> = true;
void colorAgrees;
void glyphAgrees;

/**
 * CAN-9953: shared Bot-proposal allow-list for "Always allow Bot changes",
 * so main and core-daemon enforce one closed allow-list. Routine (schedule)
 * changes no longer ask the person at all (headless, 2026-12-11).
 */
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
      /** Null when the host could not tell: the change asks. */
      targetRunsElevatedRoutine: boolean | null;
    }
  /** Wake checks, routine deletes and anything else: always a card. */
  | { kind: 'other' };

export interface BotChangeDecisionContext {
  /** The person's switch, read by main; false whenever it can't be read. */
  alwaysAllow: boolean;
  /** The proposing turn is a routine run or watcher follow-up. */
  unattended: boolean;
}

/** The keys of `value` that hold a value; `undefined` is no field. */
export function definedBotChangeKeys(value: object): string[] {
  return Object.entries(value)
    .filter(([, field]) => field !== undefined)
    .map(([key]) => key);
}

/** Whether a Bot-proposal governed change is on the CAN-9953 closed allow-list. */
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

/** CAN-9969: the parts of a proposed Bot change, in the order they are named. */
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

/** CAN-9969: what a Bot change that was only partly applied did. */
export interface BotProposalSavedPart {
  /** Empty when it isn't known whether anything was. */
  saved: BotProposalPart[];
  /** What the change also set, not saved. */
  rest: BotProposalPart[];
  /** The rest's save never answered, so it may have landed too. */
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

/** The parts the given fields of a Bot change belong to. */
export function botProposalPartsOf(fields: object): BotProposalPart[] {
  const parts = new Set(
    definedBotChangeKeys(fields).map((key) => PART_OF_KEY[key]),
  );
  return BOT_PROPOSAL_PARTS.filter((part) => parts.has(part));
}

/**
 * What a proposal's record says was saved (CAN-9969); null when nothing was,
 * or when all of it was and the proposal is accepted. A record with an empty
 * list was refused after an earlier try whose outcome never came back.
 */
export function botProposalSavedPart(record: {
  readonly state: string;
  readonly acceptStartedAt: string | null;
  readonly saved?: readonly BotProposalPart[];
  readonly change:
    | { readonly kind: 'create'; readonly draft: object }
    | { readonly kind: 'update'; readonly patch: object }
    | { readonly kind: 'instructions' | 'wake_check' };
}): BotProposalSavedPart | null {
  const { change, saved } = record;
  if (record.state === 'accepted' || saved === undefined) return null;
  // A new Bot is saved whole, except its instructions and first message.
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

/** "name", "name and pins", "name, description and pins". */
export function botProposalPartNames(
  parts: readonly BotProposalPart[],
): string {
  const labels = parts.map((part) => PART_LABELS[part]);
  const last = labels[labels.length - 1] ?? '';
  const others = labels.slice(0, -1);
  return others.length === 0 ? last : `${others.join(', ')} and ${last}`;
}

/**
 * The one sentence about a change that was only partly applied (CAN-9969):
 * the card, the chat's notice and the agent's result all show this.
 */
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
  // The first message goes out only once the rest is saved (CAN-9952).
  return `${done}, but ${[
    ...(rest.includes('instructions')
      ? ["its instructions weren't saved"]
      : []),
    ...(rest.includes('brief') ? ["its first message wasn't sent"] : []),
  ].join(' and ')}.`;
}
