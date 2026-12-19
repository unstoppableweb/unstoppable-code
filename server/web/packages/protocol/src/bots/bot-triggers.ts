/**
 * Bot triggers (CAN-9823): what starts a Bot from Linear, GitHub, a webhook
 * or new Gmail mail (CAN-10488). This module is the one shared contract (CAN-10216): the sources
 * and their event kinds, a Bot's trigger settings with the parser that reads
 * them as stored, the one way they change, and the event a source produces.
 * Settings, delivery and every source slice import it. Pure: no I/O.
 */
import { z } from 'zod';

export const BOT_TRIGGER_SOURCES = [
  'linear',
  'github',
  'webhook',
  'gmail',
] as const;

export type BotTriggerSource = (typeof BOT_TRIGGER_SOURCES)[number];

/** The events each source can start a Bot with, in the order shown. */
export const BOT_TRIGGER_EVENT_KINDS = {
  linear: ['assigned', 'mentioned', 'labelled'],
  github: ['ci_failed', 'pr_merged', 'review_requested'],
  webhook: ['call'],
  gmail: ['new_mail'],
} as const satisfies Record<BotTriggerSource, readonly string[]>;

export type BotTriggerEventKind<S extends BotTriggerSource = BotTriggerSource> =
  (typeof BOT_TRIGGER_EVENT_KINDS)[S][number];

/**
 * The stored shape's version: 1 without Gmail, 2 once Gmail is set up
 * (CAN-10501), so an app without Gmail keeps reading every other Bot's
 * triggers. A newer one is never read or overwritten.
 */
export const BOT_TRIGGER_SETTINGS_VERSION = 2;
const BOT_TRIGGER_SETTINGS_VERSION_WITHOUT_GMAIL = 1;

export const BOT_TRIGGER_LABEL_MAX_LENGTH = 80;

const WEBHOOK_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
// eslint-disable-next-line no-control-regex -- control characters are what it rejects
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** A Linear label as saved: trimmed, 1-80 characters, no control characters. */
export function isBotTriggerLabel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= BOT_TRIGGER_LABEL_MAX_LENGTH &&
    value.trim() === value &&
    !CONTROL_CHARACTERS.test(value)
  );
}

const BOT_GMAIL_FROM_MAX = 20;
const BOT_GMAIL_SUBJECT_WORDS_MAX = 10;
const GMAIL_FROM_MAX_LENGTH = 254;
const GMAIL_SUBJECT_WORD_MAX_LENGTH = 80;
// `local@domain` or `@domain` in lowercase, from characters that can't change
// a Gmail search (no quotes, brackets, braces or spaces).
const GMAIL_FROM_PATTERN = /^[a-z0-9._%+-]*@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

/** A Gmail From entry as saved: an address or `@domain`, in lowercase. */
function isBotGmailFrom(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= GMAIL_FROM_MAX_LENGTH &&
    GMAIL_FROM_PATTERN.test(value)
  );
}

/** One Gmail Subject word as saved: 1-80 characters, no whitespace. */
function isBotGmailSubjectWord(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= GMAIL_SUBJECT_WORD_MAX_LENGTH &&
    !/\s/.test(value) &&
    !CONTROL_CHARACTERS.test(value)
  );
}

/** A Gmail label name as saved: a trigger label with no `"` (it is quoted in the search). */
export function isBotGmailLabel(value: unknown): value is string {
  return isBotTriggerLabel(value) && !value.includes('"');
}

/**
 * A Gmail filter field as typed in the Triggers tab (CAN-10507), read with
 * the same rules as the stored settings, so the tab never saves what the
 * reader would refuse. `too_many`: over the field's limit.
 */
export type BotGmailFilterInput<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: 'invalid' | 'too_many' };

function readTypedList(
  entries: readonly string[],
  max: number,
  isEntry: (entry: unknown) => entry is string,
): BotGmailFilterInput<string[]> {
  const value = [...new Set(entries.filter((entry) => entry !== ''))];
  if (!value.every(isEntry)) return { ok: false, error: 'invalid' };
  if (value.length > max) return { ok: false, error: 'too_many' };
  return { ok: true, value };
}

/** From: addresses or `@domain`, separated by commas or spaces, in lowercase. */
export function parseBotGmailFromInput(
  text: string,
): BotGmailFilterInput<string[]> {
  return readTypedList(
    text.toLowerCase().split(/[\s,]+/),
    BOT_GMAIL_FROM_MAX,
    isBotGmailFrom,
  );
}

/** Subject has: words separated by spaces. */
export function parseBotGmailSubjectInput(
  text: string,
): BotGmailFilterInput<string[]> {
  return readTypedList(
    text.split(/\s+/),
    BOT_GMAIL_SUBJECT_WORDS_MAX,
    isBotGmailSubjectWord,
  );
}

/** Label: one Gmail label name, or none when empty. */
export function parseBotGmailLabelInput(
  text: string,
): BotGmailFilterInput<string | null> {
  const label = text.trim();
  if (label === '') return { ok: true, value: null };
  return isBotGmailLabel(label)
    ? { ok: true, value: label }
    : { ok: false, error: 'invalid' };
}

function isIsoTime(value: unknown): value is string {
  return typeof value === 'string' && z.iso.datetime().safeParse(value).success;
}

export type BotTriggerEvents<S extends BotTriggerSource> = Readonly<
  Record<BotTriggerEventKind<S>, boolean>
>;

export interface BotLinearTriggerSettings {
  readonly events: BotTriggerEvents<'linear'>;
  /**
   * The label that hands an issue to the Bot, saved when Linear was set up
   * so renaming the Bot keeps it. `null` (never saved, or unreadable) means
   * the default from the Bot's current name.
   */
  readonly label: string | null;
}

export interface BotGitHubTriggerSettings {
  readonly events: BotTriggerEvents<'github'>;
}

export interface BotWebhookTriggerSettings {
  readonly events: BotTriggerEvents<'webhook'>;
  /** The Bot's webhook, once one exists (CAN-9823 S3); `null` until then. */
  readonly webhookId: string | null;
}

/**
 * New Gmail mail (CAN-10501). Every filter that is set must match; none set
 * means every new email in the Inbox. From narrows what fires and proves
 * nothing about the sender.
 */
export interface BotGmailTriggerSettings {
  readonly events: BotTriggerEvents<'gmail'>;
  readonly from: string[];
  readonly subject: string[];
  readonly label: string | null;
  /**
   * When Gmail was set up, stamped by the settings writer's clock: only mail
   * dated after it starts the Bot, so mail already there never does.
   */
  readonly since: string;
}

/** A Bot's triggers. A source is `null` until it is set up. */
export interface BotTriggerSettings {
  readonly linear: BotLinearTriggerSettings | null;
  readonly github: BotGitHubTriggerSettings | null;
  readonly webhook: BotWebhookTriggerSettings | null;
  readonly gmail: BotGmailTriggerSettings | null;
}

/** Gmail as the Triggers tab shows it: `since` stays with the writer. */
export type BotGmailTriggerShown = Omit<BotGmailTriggerSettings, 'since'>;

/**
 * A Bot's triggers as the Triggers tab shows them (CAN-10507). `gmail` is
 * `undefined` when the computer doesn't say (an older one, over Remote
 * Control): unknown, never "not set up".
 */
export interface BotTriggersShown extends Omit<BotTriggerSettings, 'gmail'> {
  readonly gmail: BotGmailTriggerShown | null | undefined;
}

export const EMPTY_BOT_TRIGGER_SETTINGS: BotTriggerSettings = {
  linear: null,
  github: null,
  webhook: null,
  gmail: null,
};

const BotTriggerLabelSchema = z.string().refine(isBotTriggerLabel);

const LinearEventsSchema = z.strictObject({
  assigned: z.boolean(),
  mentioned: z.boolean(),
  labelled: z.boolean(),
});
const GitHubEventsSchema = z.strictObject({
  ci_failed: z.boolean(),
  pr_merged: z.boolean(),
  review_requested: z.boolean(),
});
const WebhookEventsSchema = z.strictObject({ call: z.boolean() });

const GmailFromSchema = z
  .array(z.string().refine(isBotGmailFrom))
  .max(BOT_GMAIL_FROM_MAX);
const GmailSubjectSchema = z
  .array(z.string().refine(isBotGmailSubjectWord))
  .max(BOT_GMAIL_SUBJECT_WORDS_MAX);
const GmailLabelSchema = z.string().refine(isBotGmailLabel).nullable();

/** A Bot's triggers on the wire (`core.bots.settings.get` and saves). */
export const BotTriggerSettingsSchema = z.strictObject({
  linear: z
    .strictObject({
      events: LinearEventsSchema,
      label: BotTriggerLabelSchema.nullable(),
    })
    .nullable(),
  github: z.strictObject({ events: GitHubEventsSchema }).nullable(),
  webhook: z
    .strictObject({
      events: WebhookEventsSchema,
      webhookId: z.string().regex(WEBHOOK_ID_PATTERN).nullable(),
    })
    .nullable(),
  gmail: z
    .strictObject({
      events: z.strictObject({ new_mail: z.boolean() }),
      from: GmailFromSchema,
      subject: GmailSubjectSchema,
      label: GmailLabelSchema,
      since: z.iso.datetime(),
    })
    .nullable(),
});

const SourceSchema = z.enum(BOT_TRIGGER_SOURCES);

function eachOnce(events: readonly string[]): boolean {
  return new Set(events).size === events.length;
}

/** What `setUpWith` turns on: one source's events, each once. */
const LinearEventListSchema = z
  .array(z.enum(BOT_TRIGGER_EVENT_KINDS.linear))
  .min(1)
  .max(BOT_TRIGGER_EVENT_KINDS.linear.length)
  .refine(eachOnce);
const GitHubEventListSchema = z
  .array(z.enum(BOT_TRIGGER_EVENT_KINDS.github))
  .min(1)
  .max(BOT_TRIGGER_EVENT_KINDS.github.length)
  .refine(eachOnce);

/**
 * One change to a Bot's triggers. Each sets a value rather than flipping
 * one, so a repeat changes nothing more:
 * - `setUp`: adds the source with every event on; Linear saves `label`.
 *   A source already set up stays as it is.
 * - `setUpWith` (CAN-10493): adds Linear or GitHub with exactly `events`
 *   on and the rest off, as a Bot's template suggested; Linear saves
 *   `label`. A source already set up stays as it is. The settings writer
 *   applies it only while the Bot's stored template still suggests exactly
 *   those events.
 * - `remove`: forgets the source.
 * - `setEvent`: turns one event on or off; nothing for a source not set up.
 * - `setLinearLabel`: the label that hands issues over; nothing until
 *   Linear is set up.
 * - `setWebhookId`: the Bot's webhook URL once the web created it (Create
 *   URL, Regenerate; CAN-10218). Sets the webhook up, every event on, when
 *   it isn't yet.
 * - `setGmailFilter`: Gmail's From, Subject and Label; nothing until Gmail
 *   is set up. Gmail's `since` is never sent: the writer stamps it.
 */
export const BotTriggerChangeSchema = z.union([
  z.strictObject({
    op: z.literal('setUp'),
    source: z.literal('linear'),
    label: BotTriggerLabelSchema,
  }),
  z.strictObject({
    op: z.literal('setUp'),
    source: z.enum(['github', 'webhook', 'gmail']),
  }),
  z.strictObject({
    op: z.literal('setUpWith'),
    source: z.literal('linear'),
    events: LinearEventListSchema,
    label: BotTriggerLabelSchema,
  }),
  z.strictObject({
    op: z.literal('setUpWith'),
    source: z.literal('github'),
    events: GitHubEventListSchema,
  }),
  z.strictObject({ op: z.literal('remove'), source: SourceSchema }),
  z.strictObject({
    op: z.literal('setEvent'),
    source: z.literal('linear'),
    kind: z.enum(BOT_TRIGGER_EVENT_KINDS.linear),
    on: z.boolean(),
  }),
  z.strictObject({
    op: z.literal('setEvent'),
    source: z.literal('github'),
    kind: z.enum(BOT_TRIGGER_EVENT_KINDS.github),
    on: z.boolean(),
  }),
  z.strictObject({
    op: z.literal('setEvent'),
    source: z.literal('webhook'),
    kind: z.enum(BOT_TRIGGER_EVENT_KINDS.webhook),
    on: z.boolean(),
  }),
  z.strictObject({
    op: z.literal('setEvent'),
    source: z.literal('gmail'),
    kind: z.enum(BOT_TRIGGER_EVENT_KINDS.gmail),
    on: z.boolean(),
  }),
  z.strictObject({
    op: z.literal('setLinearLabel'),
    label: BotTriggerLabelSchema,
  }),
  z.strictObject({
    op: z.literal('setWebhookId'),
    webhookId: z.string().regex(WEBHOOK_ID_PATTERN),
  }),
  z.strictObject({
    op: z.literal('setGmailFilter'),
    from: GmailFromSchema,
    subject: GmailSubjectSchema,
    label: GmailLabelSchema,
  }),
]);

export type BotTriggerChange = z.infer<typeof BotTriggerChangeSchema>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Anything but `true` is off: an unreadable event never starts the Bot.
function on(events: unknown, kind: string): boolean {
  return isRecord(events) && events[kind] === true;
}

/** `events` as a stored events record: each listed kind `true`. */
function onlyThese(events: readonly string[]): Record<string, boolean> {
  return Object.fromEntries(events.map((kind) => [kind, true]));
}

function readLinearEvents(events: unknown): BotTriggerEvents<'linear'> {
  return {
    assigned: on(events, 'assigned'),
    mentioned: on(events, 'mentioned'),
    labelled: on(events, 'labelled'),
  };
}

function readGitHubEvents(events: unknown): BotTriggerEvents<'github'> {
  return {
    ci_failed: on(events, 'ci_failed'),
    pr_merged: on(events, 'pr_merged'),
    review_requested: on(events, 'review_requested'),
  };
}

function readWebhookEvents(events: unknown): BotTriggerEvents<'webhook'> {
  return { call: on(events, 'call') };
}

function readList(
  value: unknown,
  max: number,
  isEntry: (entry: unknown) => entry is string,
): string[] | null {
  return Array.isArray(value) && value.length <= max && value.every(isEntry)
    ? value
    : null;
}

/**
 * Closed: a field that doesn't read makes Gmail not set up, never a wider
 * filter or an earlier `since`.
 */
function readGmail(value: unknown): BotGmailTriggerSettings | null {
  if (!isRecord(value)) return null;
  const from = readList(value.from, BOT_GMAIL_FROM_MAX, isBotGmailFrom);
  const subject = readList(
    value.subject,
    BOT_GMAIL_SUBJECT_WORDS_MAX,
    isBotGmailSubjectWord,
  );
  const { label, since } = value;
  if (
    from === null ||
    subject === null ||
    !(label === null || isBotGmailLabel(label)) ||
    !isIsoTime(since)
  )
    return null;
  return {
    events: { new_mail: on(value.events, 'new_mail') },
    from,
    subject,
    label,
    since,
  };
}

const ALL_ON = {
  linear: { assigned: true, mentioned: true, labelled: true },
  github: { ci_failed: true, pr_merged: true, review_requested: true },
  webhook: { call: true },
  gmail: { new_mail: true },
} as const satisfies {
  readonly [S in BotTriggerSource]: BotTriggerEvents<S>;
};

/**
 * Whether stored triggers were written by a newer app. They read as nothing
 * set up, and a triggers save over them is refused so they survive.
 */
export function isNewerBotTriggerSettings(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.version === 'number' &&
    Number.isInteger(value.version) &&
    value.version > BOT_TRIGGER_SETTINGS_VERSION
  );
}

/**
 * A Bot's triggers as stored, read: a source that isn't an object is not
 * set up; an event that isn't `true` is off; an unreadable label or webhook
 * id is `null`; Gmail with any unreadable field is not set up, and only
 * version 2 carries it. Any other version reads as nothing set up.
 */
export function parseBotTriggerSettings(value: unknown): BotTriggerSettings {
  if (
    !isRecord(value) ||
    (value.version !== BOT_TRIGGER_SETTINGS_VERSION &&
      value.version !== BOT_TRIGGER_SETTINGS_VERSION_WITHOUT_GMAIL)
  )
    return EMPTY_BOT_TRIGGER_SETTINGS;
  const { linear, github, webhook } = value;
  return {
    linear: isRecord(linear)
      ? {
          events: readLinearEvents(linear.events),
          label: isBotTriggerLabel(linear.label) ? linear.label : null,
        }
      : null,
    github: isRecord(github)
      ? { events: readGitHubEvents(github.events) }
      : null,
    webhook: isRecord(webhook)
      ? {
          events: readWebhookEvents(webhook.events),
          webhookId:
            typeof webhook.webhookId === 'string' &&
            WEBHOOK_ID_PATTERN.test(webhook.webhookId)
              ? webhook.webhookId
              : null,
        }
      : null,
    gmail:
      value.version === BOT_TRIGGER_SETTINGS_VERSION
        ? readGmail(value.gmail)
        : null,
  };
}

/** The stored form, or `undefined` when no source is set up. */
export function botTriggerSettingsForStorage(
  settings: BotTriggerSettings,
): Record<string, unknown> | undefined {
  if (
    settings.linear === null &&
    settings.github === null &&
    settings.webhook === null &&
    settings.gmail === null
  )
    return undefined;
  return {
    version:
      settings.gmail === null
        ? BOT_TRIGGER_SETTINGS_VERSION_WITHOUT_GMAIL
        : BOT_TRIGGER_SETTINGS_VERSION,
    ...(settings.linear === null ? {} : { linear: settings.linear }),
    ...(settings.github === null ? {} : { github: settings.github }),
    ...(settings.webhook === null ? {} : { webhook: settings.webhook }),
    ...(settings.gmail === null ? {} : { gmail: settings.gmail }),
  };
}

/**
 * The one way a Bot's triggers change; see {@link BotTriggerChangeSchema}.
 * `now` (an ISO time) becomes Gmail's `since` when this sets Gmail up.
 */
export function applyBotTriggerChange(
  current: BotTriggerSettings,
  change: BotTriggerChange,
  now: string,
): BotTriggerSettings {
  switch (change.op) {
    case 'setUp':
      if (current[change.source] !== null) return current;
      if (change.source === 'gmail')
        return {
          ...current,
          gmail: {
            events: ALL_ON.gmail,
            from: [],
            subject: [],
            label: null,
            since: now,
          },
        };
      if (change.source === 'linear')
        return {
          ...current,
          linear: { events: ALL_ON.linear, label: change.label },
        };
      if (change.source === 'github')
        return { ...current, github: { events: ALL_ON.github } };
      return {
        ...current,
        webhook: { events: ALL_ON.webhook, webhookId: null },
      };
    case 'setUpWith':
      if (current[change.source] !== null) return current;
      return change.source === 'linear'
        ? {
            ...current,
            linear: {
              events: readLinearEvents(onlyThese(change.events)),
              label: change.label,
            },
          }
        : {
            ...current,
            github: { events: readGitHubEvents(onlyThese(change.events)) },
          };
    case 'remove':
      return { ...current, [change.source]: null };
    case 'setEvent': {
      if (change.source === 'linear') {
        const linear = current.linear;
        return linear === null
          ? current
          : {
              ...current,
              linear: {
                ...linear,
                events: { ...linear.events, [change.kind]: change.on },
              },
            };
      }
      if (change.source === 'github') {
        const github = current.github;
        return github === null
          ? current
          : {
              ...current,
              github: {
                events: { ...github.events, [change.kind]: change.on },
              },
            };
      }
      if (change.source === 'gmail') {
        const gmail = current.gmail;
        return gmail === null
          ? current
          : {
              ...current,
              gmail: {
                ...gmail,
                events: { ...gmail.events, [change.kind]: change.on },
              },
            };
      }
      const webhook = current.webhook;
      return webhook === null
        ? current
        : {
            ...current,
            webhook: {
              ...webhook,
              events: { ...webhook.events, [change.kind]: change.on },
            },
          };
    }
    case 'setLinearLabel':
      return current.linear === null
        ? current
        : { ...current, linear: { ...current.linear, label: change.label } };
    case 'setWebhookId':
      return {
        ...current,
        webhook: {
          events: current.webhook?.events ?? ALL_ON.webhook,
          webhookId: change.webhookId,
        },
      };
    case 'setGmailFilter':
      return current.gmail === null
        ? current
        : {
            ...current,
            gmail: {
              ...current.gmail,
              from: change.from,
              subject: change.subject,
              label: change.label,
            },
          };
  }
}

/**
 * The change that turns one event on or off; `null` when `kind` is not an
 * event of `source`.
 */
export function botTriggerEventChange(
  source: BotTriggerSource,
  kind: string,
  on: boolean,
): BotTriggerChange | null {
  switch (source) {
    case 'linear': {
      const known = BOT_TRIGGER_EVENT_KINDS.linear.find((k) => k === kind);
      return known === undefined
        ? null
        : { op: 'setEvent', source, kind: known, on };
    }
    case 'github': {
      const known = BOT_TRIGGER_EVENT_KINDS.github.find((k) => k === kind);
      return known === undefined
        ? null
        : { op: 'setEvent', source, kind: known, on };
    }
    case 'webhook': {
      const known = BOT_TRIGGER_EVENT_KINDS.webhook.find((k) => k === kind);
      return known === undefined
        ? null
        : { op: 'setEvent', source, kind: known, on };
    }
    case 'gmail': {
      const known = BOT_TRIGGER_EVENT_KINDS.gmail.find((k) => k === kind);
      return known === undefined
        ? null
        : { op: 'setEvent', source, kind: known, on };
    }
  }
}

/** Whether the Bot's stored triggers have this source's event on now. */
export function isBotTriggerEventOn(
  settings: BotTriggerSettings,
  source: BotTriggerSource,
  kind: string,
): boolean {
  const stored = settings[source];
  if (stored === null) return false;
  const events: Readonly<Record<string, boolean>> = stored.events;
  return (
    BOT_TRIGGER_EVENT_KINDS[source].some((known) => known === kind) &&
    events[kind] === true
  );
}

/**
 * Whether the Bot's stored triggers start it on this event now: its event
 * is on and, for Gmail, the mail is dated after `since`. Delivery checks it
 * when an event is stored and again when it is sent (CAN-10501), so mail
 * from before Gmail was (re)set up never runs.
 */
export function isBotTriggerEventAdmitted(
  settings: BotTriggerSettings,
  event: {
    readonly source: BotTriggerSource;
    readonly kind: string;
    readonly occurredAt: string;
  },
): boolean {
  if (!isBotTriggerEventOn(settings, event.source, event.kind)) return false;
  if (event.source !== 'gmail') return true;
  const since =
    settings.gmail === null ? NaN : Date.parse(settings.gmail.since);
  return Date.parse(event.occurredAt) > since;
}

/** Set up with every event off: nothing starts the Bot, the source stays. */
export function isBotTriggerSourcePaused(
  settings: BotTriggerSettings,
  source: BotTriggerSource,
): boolean {
  const stored = settings[source];
  return (
    stored !== null && Object.values<boolean>(stored.events).every((on) => !on)
  );
}

/**
 * The Bot's handle in trigger text: its name in lowercase, with every run
 * of other characters as one `-` (`Design Review` → `design-review`).
 */
export function botTriggerSlug(botName: string): string {
  const slug = botName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return slug === '' ? 'bot' : slug;
}

/**
 * The shape of a default label, {@link defaultBotTriggerLabel}'s output:
 * `bot:` and a slug (lowercase letters, digits and inner dashes, at most 60).
 */
export const DEFAULT_BOT_TRIGGER_LABEL_PATTERN =
  /^bot:[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;

/** The label Linear setup saves for a Bot: `bot:<slug>`. */
export function defaultBotTriggerLabel(botName: string): string {
  return `bot:${botTriggerSlug(botName)}`;
}

/**
 * One event a source produced for a Bot. Delivery (S2) keys on `dedupeKey`
 * (the source's own event id) and, catching up, keeps only the latest per
 * `itemKey` (an issue, a pull request, the webhook).
 */
export const BotTriggerEventSchema = z
  .strictObject({
    botId: z.string().min(1).max(512),
    source: SourceSchema,
    kind: z.string().min(1).max(64),
    dedupeKey: z.string().min(1).max(512),
    itemKey: z.string().min(1).max(512),
    occurredAt: z.iso.datetime(),
    title: z.string().max(500),
    url: z.url().max(2048).nullable(),
    body: z.string().max(65_536),
  })
  .refine((event) =>
    BOT_TRIGGER_EVENT_KINDS[event.source].some((kind) => kind === event.kind),
  );

export interface BotTriggerEvent {
  readonly botId: string;
  readonly source: BotTriggerSource;
  readonly kind: BotTriggerEventKind;
  readonly dedupeKey: string;
  readonly itemKey: string;
  readonly occurredAt: string;
  readonly title: string;
  readonly url: string | null;
  readonly body: string;
}

/** An event as a source produced it, read; null when it is off the contract. */
export function parseBotTriggerEvent(value: unknown): BotTriggerEvent | null {
  const parsed = BotTriggerEventSchema.safeParse(value);
  if (!parsed.success) return null;
  const event = parsed.data;
  const kind = BOT_TRIGGER_EVENT_KINDS[event.source].find(
    (known) => known === event.kind,
  );
  return kind === undefined ? null : { ...event, kind };
}

/**
 * CAN-10217: a delivered event's message names itself by its watcher kind,
 * `bot-trigger:v1:<source>:<live|caught-up>`. The chat queue never steers or
 * merges a message whose kind starts `bot-trigger:`, so each event is its
 * own turn and row.
 */
const TRIGGER_KIND_PREFIX = 'bot-trigger:';

export function botTriggerWatcherKind(
  source: BotTriggerSource,
  caughtUp: boolean,
): string {
  return `${TRIGGER_KIND_PREFIX}v1:${source}:${caughtUp ? 'caught-up' : 'live'}`;
}

/** Any version's trigger kind, so a later version never steers or merges. */
export function isBotTriggerWatcherKind(kind: string): boolean {
  return kind.startsWith(TRIGGER_KIND_PREFIX);
}

const TRIGGER_KIND_V1 = /^bot-trigger:v1:([a-z]+):(live|caught-up)$/;

/** {@link botTriggerWatcherKind} read back; null for any other kind. */
export function parseBotTriggerWatcherKind(
  kind: string,
): { readonly source: BotTriggerSource; readonly caughtUp: boolean } | null {
  const match = TRIGGER_KIND_V1.exec(kind);
  const source = BOT_TRIGGER_SOURCES.find((known) => known === match?.[1]);
  return match === null || source === undefined
    ? null
    : { source, caughtUp: match[2] === 'caught-up' };
}

/**
 * CAN-10502: whether a turn a source starts runs at the Read-only floor with
 * egress held (no web fetch or search, sub-agents, connectors or started
 * work). Gmail does: anyone can send email. Each source declares itself.
 */
export const BOT_TRIGGER_SOURCE_HOLDS_EGRESS = Object.freeze({
  linear: false,
  github: false,
  webhook: false,
  gmail: true,
} as const satisfies Record<BotTriggerSource, boolean>);

/**
 * Whether an input with this watcher kind holds its turn's egress: a trigger
 * kind from a source that holds, or one this version can't read (a later
 * version, or an unknown source).
 */
export function isEgressHeldTriggerKind(kind: unknown): boolean {
  if (typeof kind !== 'string' || !isBotTriggerWatcherKind(kind)) return false;
  const parsed = parseBotTriggerWatcherKind(kind);
  return parsed === null || BOT_TRIGGER_SOURCE_HOLDS_EGRESS[parsed.source];
}

/** What a delivered event's message shows. */
export interface BotTriggerMessage {
  readonly title: string;
  readonly url: string | null;
  readonly body: string;
}

/**
 * A delivered event's visible text: the title on one line ("Untitled event"
 * when it has none), the link (or an empty line), a blank line, then the
 * body.
 */
export function botTriggerMessageText(message: BotTriggerMessage): string {
  // Never empty: a reader that trims the text would otherwise drop the line.
  const title = message.title.replace(/\s+/g, ' ').trim() || 'Untitled event';
  return `${title}\n${message.url ?? ''}\n\n${message.body}`;
}

/**
 * {@link botTriggerMessageText} read back. Lenient, since only main sets a
 * trigger's watcher kind and a reader may have trimmed the text: a missing
 * link or body reads as none.
 */
export function parseBotTriggerMessageText(text: string): BotTriggerMessage {
  const [title = '', url = '', ...rest] = text.split('\n');
  return {
    title,
    url: /^https?:\/\/\S+$/.test(url) ? url : null,
    body: (rest[0] === '' ? rest.slice(1) : rest).join('\n'),
  };
}
