import { z } from 'zod';

import { BotIdSchema } from './record';

/**
 * A Bot's work record: one list per Bot of the work it has taken on, each
 * item with a status, a one-line result, a dated history and links to what
 * it produced. The core daemon is its only writer, one file per Bot
 * (`bot-work/{botId}.json`). The Bot writes through its TrackWork tool and
 * the person through the Work panel; both reach `core.bots.work.apply`.
 */
export const BOT_WORK_VERSION = 1;

/** Every cap on a work record, in one place. */
export const BOT_WORK_LIMITS = Object.freeze({
  /** Items per Bot. A create at the cap removes the oldest closed item. */
  items: 300,
  titleChars: 120,
  summaryChars: 280,
  doneWhenChars: 500,
  nextStepChars: 280,
  /** Updates per item: the first and the newest are kept. */
  updates: 50,
  updateTitleChars: 120,
  updateDetailChars: 500,
  links: 20,
  linkLabelChars: 120,
  linkPathChars: 1024,
  linkUrlChars: 2048,
  /** `checkAgainInMinutes` bounds: 15 minutes to 7 days. */
  checkAgainMinMinutes: 15,
  checkAgainMaxMinutes: 10_080,
  /** The next check an open item with `doneWhen` gets when none is given. */
  defaultNextCheckMinutes: 60,
  /** Granted suggestions kept per Bot, newest first. */
  suggestions: 50,
  suggestionTextChars: 1000,
});

export const BOT_WORK_STATUSES = [
  'active',
  'needs_you',
  'paused',
  'done',
  'failed',
  'stopped',
] as const;
export const BotWorkStatusSchema = z.enum(BOT_WORK_STATUSES);
export type BotWorkStatus = z.infer<typeof BotWorkStatusSchema>;

/** The open statuses; the rest are closed. */
export const BOT_WORK_OPEN_STATUSES: readonly BotWorkStatus[] = Object.freeze([
  'active',
  'needs_you',
  'paused',
]);

export function isBotWorkOpenStatus(status: BotWorkStatus): boolean {
  return BOT_WORK_OPEN_STATUSES.includes(status);
}

/**
 * The `watcherFired.kind` a check-in message carries; the chat titles it
 * "Check-in" on its own.
 */
export const BOT_CHECK_IN_WATCHER_KIND = 'Check-in';

/** The word each status reads as, in the Work panel and in the Bot's turn. */
export const BOT_WORK_STATUS_WORDS: Readonly<Record<BotWorkStatus, string>> = {
  active: 'In progress',
  needs_you: 'Needs you',
  paused: 'Paused',
  done: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
};

/** The statuses the person may set from the Work panel. */
export const BOT_WORK_PERSON_STATUSES = [
  'active',
  'paused',
  'done',
  'stopped',
] as const;
export type BotWorkPersonStatus = (typeof BOT_WORK_PERSON_STATUSES)[number];

const IsoSchema = z.iso.datetime();
const IdSchema = z.string().min(1).max(256);
const text = (max: number): z.ZodString => z.string().min(1).max(max);

export const BotWorkItemIdSchema = z
  .string()
  .regex(/^work_[0-9a-hjkmnp-tv-z]{26}$/);
export const BotWorkUpdateIdSchema = z
  .string()
  .regex(/^upd_[0-9a-hjkmnp-tv-z]{26}$/);
export const BotSuggestionIdSchema = z
  .string()
  .regex(/^sug_[0-9a-hjkmnp-tv-z]{26}$/);

/** A project or Bot chat address. It carries no host path. */
export const BotWorkChatAddressSchema = z.union([
  z.strictObject({ projectId: IdSchema, taskId: IdSchema, chatId: IdSchema }),
  z.strictObject({ botId: BotIdSchema, taskId: IdSchema, chatId: IdSchema }),
]);
export type BotWorkChatAddress = z.infer<typeof BotWorkChatAddressSchema>;

/**
 * A path relative to the Bot's home folder: never absolute, never with a
 * `..` segment, never a Windows drive or a backslash.
 */
export function isBotWorkRelativePath(path: string): boolean {
  if (path.length === 0 || path.includes('\0') || path.includes('\\'))
    return false;
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return false;
  return path.split('/').every((segment) => segment !== '..');
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

const LabelSchema = text(BOT_WORK_LIMITS.linkLabelChars);

export const BotWorkLinkSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('chat'),
    address: BotWorkChatAddressSchema,
    messageId: IdSchema.optional(),
    label: LabelSchema,
  }),
  z.strictObject({
    kind: z.literal('file'),
    path: z
      .string()
      .min(1)
      .max(BOT_WORK_LIMITS.linkPathChars)
      .refine(isBotWorkRelativePath, {
        message: 'A file link is a path relative to the Bot home folder.',
      }),
    label: LabelSchema,
  }),
  z.strictObject({
    kind: z.literal('url'),
    url: z
      .string()
      .min(1)
      .max(BOT_WORK_LIMITS.linkUrlChars)
      .refine(isHttpsUrl, { message: 'A link must be an https URL.' }),
    label: LabelSchema,
  }),
]);
export type BotWorkLink = z.infer<typeof BotWorkLinkSchema>;

export const BotWorkOriginSchema = z.strictObject({
  address: BotWorkChatAddressSchema,
  messageId: IdSchema.nullable(),
});
export type BotWorkOrigin = z.infer<typeof BotWorkOriginSchema>;

export const BotWorkActorSchema = z.enum(['bot', 'person']);
export type BotWorkActor = z.infer<typeof BotWorkActorSchema>;

export const BotWorkUpdateSchema = z.strictObject({
  updateId: BotWorkUpdateIdSchema,
  at: IsoSchema,
  by: z.enum(['bot', 'person', 'host']),
  title: text(BOT_WORK_LIMITS.updateTitleChars),
  detail: text(BOT_WORK_LIMITS.updateDetailChars).nullable(),
});
export type BotWorkUpdate = z.infer<typeof BotWorkUpdateSchema>;

export const BotWorkItemSchema = z.strictObject({
  itemId: BotWorkItemIdSchema,
  title: text(BOT_WORK_LIMITS.titleChars),
  status: BotWorkStatusSchema,
  summary: text(BOT_WORK_LIMITS.summaryChars).nullable(),
  doneWhen: text(BOT_WORK_LIMITS.doneWhenChars).nullable(),
  nextStep: text(BOT_WORK_LIMITS.nextStepChars).nullable(),
  repeats: z.boolean(),
  nextCheckAt: IsoSchema.nullable(),
  /** Check-ins delivered for this item since the Bot last updated it. */
  missedChecks: z.int().min(0),
  pausedBy: z.enum(['person', 'bot', 'host']).nullable(),
  updates: z.array(BotWorkUpdateSchema).min(1).max(BOT_WORK_LIMITS.updates),
  links: z.array(BotWorkLinkSchema).max(BOT_WORK_LIMITS.links),
  origin: BotWorkOriginSchema.nullable(),
  createdAt: IsoSchema,
  updatedAt: IsoSchema,
  closedAt: IsoSchema.nullable(),
  revision: z.int().min(1),
});
export type BotWorkItem = z.infer<typeof BotWorkItemSchema>;

export const BotSuggestionSchema = z.strictObject({
  suggestionId: BotSuggestionIdSchema,
  at: IsoSchema,
  text: text(BOT_WORK_LIMITS.suggestionTextChars),
  itemId: BotWorkItemIdSchema.nullable(),
});
export type BotSuggestion = z.infer<typeof BotSuggestionSchema>;

const LocalDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const BotWorkCheckInStateSchema = z.strictObject({
  lastDeliveredAt: IsoSchema.nullable(),
  /** Check-ins delivered on one local calendar day. */
  day: z.strictObject({ date: LocalDateSchema, count: z.int().min(0) }),
});
export type BotWorkCheckInState = z.infer<typeof BotWorkCheckInStateSchema>;

export const BotWorkFileSchema = z
  .strictObject({
    version: z.literal(BOT_WORK_VERSION),
    items: z.array(BotWorkItemSchema).max(BOT_WORK_LIMITS.items),
    suggestions: z.array(BotSuggestionSchema).max(BOT_WORK_LIMITS.suggestions),
    checkIns: BotWorkCheckInStateSchema,
  })
  .superRefine((file, ctx) => {
    const ids = new Set(file.items.map((item) => item.itemId));
    if (ids.size !== file.items.length)
      ctx.addIssue({ code: 'custom', message: 'duplicate work item id' });
  });
export type BotWorkFile = z.infer<typeof BotWorkFileSchema>;

/*
 * The wire shapes of `core.bots.work.*` and `core.bots.suggestions.claim`.
 */

const CheckAgainSchema = z
  .int()
  .min(BOT_WORK_LIMITS.checkAgainMinMinutes)
  .max(BOT_WORK_LIMITS.checkAgainMaxMinutes);

/** The Bot's change: create an item, or update one. */
export const BotWorkTrackChangeSchema = z.strictObject({
  kind: z.literal('track'),
  itemId: BotWorkItemIdSchema.optional(),
  title: text(BOT_WORK_LIMITS.titleChars).optional(),
  status: BotWorkStatusSchema.optional(),
  summary: text(BOT_WORK_LIMITS.summaryChars).nullable().optional(),
  doneWhen: text(BOT_WORK_LIMITS.doneWhenChars).nullable().optional(),
  nextStep: text(BOT_WORK_LIMITS.nextStepChars).nullable().optional(),
  repeats: z.boolean().optional(),
  checkAgainInMinutes: CheckAgainSchema.nullable().optional(),
  update: z
    .strictObject({
      title: text(BOT_WORK_LIMITS.updateTitleChars),
      detail: text(BOT_WORK_LIMITS.updateDetailChars).nullable().optional(),
    })
    .optional(),
  links: z.array(BotWorkLinkSchema).max(BOT_WORK_LIMITS.links).optional(),
  /** Set by the trusted host adapter on create, never from tool input. */
  origin: BotWorkOriginSchema.optional(),
});
export type BotWorkTrackChange = z.infer<typeof BotWorkTrackChangeSchema>;

/** The person's change of status from the Work panel. */
export const BotWorkSetStatusChangeSchema = z.strictObject({
  kind: z.literal('set_status'),
  itemId: BotWorkItemIdSchema,
  status: z.enum(BOT_WORK_PERSON_STATUSES),
  expectedRevision: z.int().min(1),
});
export type BotWorkSetStatusChange = z.infer<
  typeof BotWorkSetStatusChangeSchema
>;

/** The person's delete from the Work panel. */
export const BotWorkDeleteChangeSchema = z.strictObject({
  kind: z.literal('delete'),
  itemId: BotWorkItemIdSchema,
  expectedRevision: z.int().min(1),
});
export type BotWorkDeleteChange = z.infer<typeof BotWorkDeleteChangeSchema>;

export const BotWorkChangeSchema = z.discriminatedUnion('kind', [
  BotWorkTrackChangeSchema,
  BotWorkSetStatusChangeSchema,
  BotWorkDeleteChangeSchema,
]);
export type BotWorkChange = z.infer<typeof BotWorkChangeSchema>;

const ClockTimeSchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);

function clockMinutes(value: string): number {
  const [hours = '0', minutes = '0'] = value.split(':');
  return Number(hours) * 60 + Number(minutes);
}

/**
 * When a Bot may check in or offer a suggestion: local days (0 is Sunday)
 * and a `HH:MM` window whose end is after its start. Overnight windows are
 * not supported. A null setting means any time.
 */
export const BotActiveHoursSchema = z
  .strictObject({
    days: z.array(z.int().min(0).max(6)).min(1).max(7),
    start: ClockTimeSchema,
    end: ClockTimeSchema,
  })
  .refine(
    (hours) =>
      new Set(hours.days).size === hours.days.length &&
      clockMinutes(hours.end) > clockMinutes(hours.start),
    { message: 'Active hours need distinct days and an end after the start.' },
  );
export type BotActiveHours = z.infer<typeof BotActiveHoursSchema>;

const RequestKeySchema = z.string().min(1).max(256);

export const BotWorkCheckInsSummarySchema = z.strictObject({
  enabled: z.boolean(),
  /** The person chose Not now on the chat's check-in card. */
  offerDismissed: z.boolean(),
  /** When the Bot may check in; null is any time. */
  activeHours: BotActiveHoursSchema.nullable(),
  /** The next time a check-in could pick up an item, or null. */
  nextDueAt: IsoSchema.nullable(),
});

export const BotWorkListParamsSchema = z.strictObject({
  botId: BotIdSchema,
  status: z.enum(['open', 'closed', 'all']).optional(),
});
export const BotWorkListResultSchema = z.strictObject({
  items: z.array(BotWorkItemSchema),
  checkIns: BotWorkCheckInsSummarySchema,
});

export const BotWorkApplyParamsSchema = z.strictObject({
  botId: BotIdSchema,
  /** Set by the trusted host adapter; never from tool input. */
  actor: BotWorkActorSchema,
  requestKey: RequestKeySchema,
  change: BotWorkChangeSchema,
});
export const BotWorkApplyResultSchema = z.strictObject({
  item: BotWorkItemSchema,
  created: z.boolean(),
  checkIns: z.strictObject({
    enabled: z.boolean(),
    offerDismissed: z.boolean(),
  }),
});

/** Why `core.bots.work.apply` refused a change; the error's `details.reason`. */
export const BOT_WORK_APPLY_REFUSALS = [
  'item_not_found',
  'revision_conflict',
  'item_limit',
  'invalid_change',
  'not_allowed',
  'text_secret',
] as const;
export type BotWorkApplyRefusal = (typeof BOT_WORK_APPLY_REFUSALS)[number];

export const BotSuggestionClaimParamsSchema = z.strictObject({
  botId: BotIdSchema,
  requestKey: RequestKeySchema,
  text: text(BOT_WORK_LIMITS.suggestionTextChars),
  itemId: BotWorkItemIdSchema.optional(),
  /**
   * Whether the person sent their own message in the Bot chat after the
   * last granted suggestion. Null: the host could not tell, which counts as
   * not answered. Computed by the host from the transcript, never the model.
   */
  personRepliedSince: z.boolean().nullable(),
});

export const BOT_SUGGESTION_REFUSALS = [
  'off',
  'outside_active_hours',
  'waiting_for_reply',
  'daily_limit',
] as const;
export type BotSuggestionRefusal = (typeof BOT_SUGGESTION_REFUSALS)[number];

export const BotSuggestionClaimResultSchema = z.discriminatedUnion('granted', [
  z.strictObject({
    granted: z.literal(true),
    suggestionId: BotSuggestionIdSchema,
  }),
  z.strictObject({
    granted: z.literal(false),
    reason: z.enum(BOT_SUGGESTION_REFUSALS),
    retryAfter: IsoSchema.nullable(),
  }),
]);

export type BotWorkListParams = z.infer<typeof BotWorkListParamsSchema>;
export type BotWorkListResult = z.infer<typeof BotWorkListResultSchema>;
export type BotWorkApplyParams = z.infer<typeof BotWorkApplyParamsSchema>;
export type BotWorkApplyResult = z.infer<typeof BotWorkApplyResultSchema>;
export type BotSuggestionClaimParams = z.infer<
  typeof BotSuggestionClaimParamsSchema
>;
export type BotSuggestionClaimResult = z.infer<
  typeof BotSuggestionClaimResultSchema
>;

/*
 * A Bot's check-in and suggestion settings, kept in its settings file and
 * served by `core.bots.settings.get` and `core.bots.settings.save`
 * (the active hours schema is above, beside the list summary that reads it).
 */

/**
 * Weekdays, 9:00 AM to 6:00 PM local: the default active hours. Copy it
 * with {@link defaultBotActiveHours} before handing it out.
 */
export const DEFAULT_BOT_ACTIVE_HOURS: Readonly<BotActiveHours> = {
  days: [1, 2, 3, 4, 5],
  start: '09:00',
  end: '18:00',
};

export function defaultBotActiveHours(): BotActiveHours {
  return {
    ...DEFAULT_BOT_ACTIVE_HOURS,
    days: [...DEFAULT_BOT_ACTIVE_HOURS.days],
  };
}

export const BOT_SUGGESTIONS_PER_DAY = [0, 1, 3] as const;
export const BotSuggestionsPerDaySchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(3),
]);
export type BotSuggestionsPerDay = z.infer<typeof BotSuggestionsPerDaySchema>;
export const DEFAULT_BOT_SUGGESTIONS_PER_DAY: BotSuggestionsPerDay = 1;

export const BotCheckInsSettingSchema = z.strictObject({
  enabled: z.boolean(),
  /** When the person chose Not now on the chat's check-in card, or null. */
  offerDismissedAt: IsoSchema.nullable(),
});
export type BotCheckInsSetting = z.infer<typeof BotCheckInsSettingSchema>;

/** Check-ins are off until the person turns them on. */
export const DEFAULT_BOT_CHECK_INS: Readonly<BotCheckInsSetting> = {
  enabled: false,
  offerDismissedAt: null,
};

export function botActiveHoursMinutes(value: string): number {
  return clockMinutes(value);
}
