/**
 * Bot triggers (CAN-9823): what starts a Bot from Linear, GitHub or a
 * webhook. This module is the one shared contract (CAN-10216): the sources
 * and their event kinds, a Bot's trigger settings with the parser that reads
 * them as stored, the one way they change, and the event a source produces.
 * Settings, delivery and every source slice import it. Pure: no I/O.
 */
import { z } from 'zod';

export const BOT_TRIGGER_SOURCES = ['linear', 'github', 'webhook'] as const;

export type BotTriggerSource = (typeof BOT_TRIGGER_SOURCES)[number];

/** The events each source can start a Bot with, in the order shown. */
export const BOT_TRIGGER_EVENT_KINDS = {
  linear: ['assigned', 'mentioned', 'labelled'],
  github: ['ci_failed', 'pr_merged', 'review_requested'],
  webhook: ['call'],
} as const satisfies Record<BotTriggerSource, readonly string[]>;

export type BotTriggerEventKind<S extends BotTriggerSource = BotTriggerSource> =
  (typeof BOT_TRIGGER_EVENT_KINDS)[S][number];

/** The stored shape's version. A newer one is never read or overwritten. */
export const BOT_TRIGGER_SETTINGS_VERSION = 1;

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

/** A Bot's triggers. A source is `null` until it is set up. */
export interface BotTriggerSettings {
  readonly linear: BotLinearTriggerSettings | null;
  readonly github: BotGitHubTriggerSettings | null;
  readonly webhook: BotWebhookTriggerSettings | null;
}

export const EMPTY_BOT_TRIGGER_SETTINGS: BotTriggerSettings = {
  linear: null,
  github: null,
  webhook: null,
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
});

const SourceSchema = z.enum(BOT_TRIGGER_SOURCES);

/**
 * One change to a Bot's triggers. Each sets a value rather than flipping
 * one, so a repeat changes nothing more:
 * - `setUp`: adds the source with every event on; Linear saves `label`.
 *   A source already set up stays as it is.
 * - `remove`: forgets the source.
 * - `setEvent`: turns one event on or off; nothing for a source not set up.
 * - `setLinearLabel`: the label that hands issues over; nothing until
 *   Linear is set up.
 * - `setWebhookId`: the Bot's webhook URL once the web created it (Create
 *   URL, Regenerate; CAN-10218). Sets the webhook up, every event on, when
 *   it isn't yet.
 */
export const BotTriggerChangeSchema = z.union([
  z.strictObject({
    op: z.literal('setUp'),
    source: z.literal('linear'),
    label: BotTriggerLabelSchema,
  }),
  z.strictObject({
    op: z.literal('setUp'),
    source: z.enum(['github', 'webhook']),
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
    op: z.literal('setLinearLabel'),
    label: BotTriggerLabelSchema,
  }),
  z.strictObject({
    op: z.literal('setWebhookId'),
    webhookId: z.string().regex(WEBHOOK_ID_PATTERN),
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

const ALL_ON = {
  linear: { assigned: true, mentioned: true, labelled: true },
  github: { ci_failed: true, pr_merged: true, review_requested: true },
  webhook: { call: true },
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
 * id is `null`. Anything other than this version reads as nothing set up.
 */
export function parseBotTriggerSettings(value: unknown): BotTriggerSettings {
  if (!isRecord(value) || value.version !== BOT_TRIGGER_SETTINGS_VERSION)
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
  };
}

/** The stored form, or `undefined` when no source is set up. */
export function botTriggerSettingsForStorage(
  settings: BotTriggerSettings,
): Record<string, unknown> | undefined {
  if (
    settings.linear === null &&
    settings.github === null &&
    settings.webhook === null
  )
    return undefined;
  return {
    version: BOT_TRIGGER_SETTINGS_VERSION,
    ...(settings.linear === null ? {} : { linear: settings.linear }),
    ...(settings.github === null ? {} : { github: settings.github }),
    ...(settings.webhook === null ? {} : { webhook: settings.webhook }),
  };
}

/** The one way a Bot's triggers change; see {@link BotTriggerChangeSchema}. */
export function applyBotTriggerChange(
  current: BotTriggerSettings,
  change: BotTriggerChange,
): BotTriggerSettings {
  switch (change.op) {
    case 'setUp':
      if (current[change.source] !== null) return current;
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
  }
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
