'use client';

/**
 * How a Bot starts working, as its empty chat shows it (CAN-10615): always
 * a message from you, plus its trigger events that are on, Answer Telegram
 * messages and its cron schedules that are on. Built only from what the
 * host read (the Bot's stored triggers and its schedules), never from what
 * a setup chose.
 */
import type { JSX, ReactNode } from 'react';
import {
  BOT_TRIGGER_EVENT_KINDS,
  BOT_TRIGGER_SOURCES,
  type BotTriggerSource,
} from '@canopy/protocol/bots/bot-triggers';
import type { BotScheduleRow } from '@canopy/protocol/bots/bot-schedules';
import { describeSchedule } from '@canopy/ui-shared/lib/schedule-presets';
import { BOT_TRIGGERS_COPY } from './bots-copy';
import { SOURCE_GLYPHS } from './triggers/BotTriggersPanel';

/** The order sources show in, as in the New Bot setup's step 4. */
const SHOWN_SOURCES: readonly BotTriggerSource[] = [
  'github',
  'linear',
  'gmail',
  'webhook',
];

/** A trigger source, or Telegram, which the Bot answers. */
export type BotStartSource = BotTriggerSource | 'telegram';

/** What starts a Bot, besides a message from you. */
export interface BotStartsWhen {
  /** Each set-up source's events that are on, in the shown order. */
  readonly triggers: readonly {
    readonly source: BotTriggerSource;
    readonly events: readonly string[];
  }[];
  readonly answersTelegram: boolean;
  /** Each cron schedule that is on, in words where they fit. */
  readonly schedules: readonly string[];
  /** A source is set up (even with every event off), or Telegram is on. */
  readonly hasTriggers: boolean;
  /** The Bot has a schedule, on or not. */
  readonly hasSchedules: boolean;
}

/** A Bot's stored triggers, as desktop reads them or the Portal shows them. */
type StoredTriggers = Readonly<
  Record<
    BotTriggerSource,
    { readonly events: Readonly<Record<string, boolean>> } | null | undefined
  >
>;

export const NOTHING_STARTS_BOT: BotStartsWhen = {
  triggers: [],
  answersTelegram: false,
  schedules: [],
  hasTriggers: false,
  hasSchedules: false,
};

function scheduleWords(expression: string): string {
  const described = describeSchedule({ kind: 'cron', expression });
  return described.kind === 'cron' && described.words !== null
    ? described.words
    : expression;
}

/**
 * What the reads say starts the Bot. A read that is missing (not read yet,
 * failed, or off there) adds nothing.
 */
export function botStartsWhen(read: {
  readonly triggers: StoredTriggers | null;
  readonly answersTelegram: boolean | null;
  readonly schedules: readonly BotScheduleRow[] | null;
}): BotStartsWhen {
  const triggers = read.triggers;
  const rows = read.schedules ?? [];
  const answersTelegram = read.answersTelegram === true;
  return {
    triggers:
      triggers === null
        ? []
        : SHOWN_SOURCES.flatMap((source) => {
            const events = triggers[source]?.events;
            if (events === undefined) return [];
            const on = BOT_TRIGGER_EVENT_KINDS[source].filter(
              (kind) => events[kind] === true,
            );
            return on.length === 0 ? [] : [{ source, events: on }];
          }),
    answersTelegram,
    schedules: rows.flatMap((row) =>
      row.schedule.kind === 'cron' && row.status.kind === 'on'
        ? [scheduleWords(row.schedule.expression)]
        : [],
    ),
    hasTriggers:
      answersTelegram ||
      (triggers !== null &&
        BOT_TRIGGER_SOURCES.some(
          (source) => (triggers[source] ?? null) !== null,
        )),
    hasSchedules: rows.length > 0,
  };
}

/**
 * The settings tab that changes how the Bot starts: Triggers, or Schedules
 * when it has schedules and no triggers, or when it has no Triggers tab.
 */
export function botStartsWhenTab(
  startsWhen: BotStartsWhen,
  triggersTab: boolean,
): 'triggers' | 'schedules' {
  if (!triggersTab) return 'schedules';
  return !startsWhen.hasTriggers && startsWhen.hasSchedules
    ? 'schedules'
    : 'triggers';
}

/** A source's small brand logo: the Triggers tab's own, muted. */
export function BotSourceLogo({
  source,
}: {
  readonly source: BotStartSource;
}): JSX.Element {
  const Icon = SOURCE_GLYPHS[source];
  return (
    <span
      className="inline-flex shrink-0 fg-tertiary"
      aria-hidden
      data-source-logo={source}
    >
      <Icon size={14} exactSize />
    </span>
  );
}

function eventLabel(kind: string): string {
  const labels: Readonly<Record<string, string>> = BOT_TRIGGERS_COPY.events;
  return labels[kind] ?? kind;
}

/**
 * "You message me · [logo] GitHub: CI failed · [logo] Telegram messages ·
 * Every weekday at 09:00".
 */
export function BotStartsWhenLine({
  startsWhen,
}: {
  readonly startsWhen: BotStartsWhen;
}): JSX.Element {
  const parts: ReactNode[] = [<span key="message">You message me</span>];
  for (const { source, events } of startsWhen.triggers)
    parts.push(
      <span key={source} className="inline-flex items-center gap-1">
        <BotSourceLogo source={source} />
        {`${BOT_TRIGGERS_COPY.sources[source]}: ${events.map(eventLabel).join(', ')}`}
      </span>,
    );
  if (startsWhen.answersTelegram)
    parts.push(
      <span key="telegram" className="inline-flex items-center gap-1">
        <BotSourceLogo source="telegram" />
        Telegram messages
      </span>,
    );
  startsWhen.schedules.forEach((words, index) =>
    parts.push(<span key={`schedule-${String(index)}`}>{words}</span>),
  );
  return (
    <span className="inline" data-testid="bot-starts-when-line">
      {parts.map((part, index) => (
        <span key={index}>
          {index === 0 ? null : <span className="fg-tertiary"> · </span>}
          {part}
        </span>
      ))}
    </span>
  );
}
