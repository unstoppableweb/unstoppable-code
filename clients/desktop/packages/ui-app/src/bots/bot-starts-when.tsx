'use client';

import type { JSX, ReactNode } from 'react';
import {
  BOT_TRIGGER_EVENT_KINDS,
  type BotTriggerSource,
} from '@canopy/protocol/bots/bot-triggers';
import type { BotScheduleRow } from '@canopy/protocol/bots/bot-schedules';
import { describeSchedule } from '@canopy/ui-shared/lib/schedule-presets';
import { BOT_TRIGGERS_COPY } from './bots-copy';
import { BOTS_ICON_BOX_CLASS } from './bots-table-rhythm';
import { SOURCE_GLYPHS } from './triggers/BotTriggersPanel';

export const BOT_STARTS_WHEN_COPY = {
  message: 'You message me',
  more: (count: number): string => `+${String(count)} more`,
} as const;

const SHOWN_SOURCES: readonly BotTriggerSource[] = [
  'github',
  'linear',
  'gmail',
  'webhook',
];

export type BotStartSource = BotTriggerSource | 'telegram';

export interface BotStartChoice {
  readonly schedule: string | null;
  readonly scheduleOn: boolean;
  readonly triggersOn: boolean;
  readonly triggers: Readonly<
    Partial<Record<BotTriggerSource, readonly string[]>>
  >;
  readonly answersTelegram?: boolean;
}

export interface BotStartsWhen {
  readonly triggers: readonly {
    readonly source: BotTriggerSource;
    readonly events: readonly string[];
  }[];
  readonly answersTelegram: boolean;
  readonly schedules: readonly string[];
}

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
};

function scheduleWords(expression: string): string {
  const described = describeSchedule({ kind: 'cron', expression });
  return described.kind === 'cron' && described.words !== null
    ? described.words
    : expression;
}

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
  };
}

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

export const BOT_EVENT_RUNS_WHEN: Readonly<Record<string, string>> = {
  ci_failed: 'When CI fails',
  review_requested: 'When a review is requested',
  pr_merged: 'When a PR merges',
  assigned: 'When an issue is assigned',
  labelled: 'When an issue is labelled',
  mentioned: 'When it’s mentioned',
  call: 'When a webhook is called',
  new_mail: 'When an email arrives',
};

export function BotStartsWhenList({
  startsWhen,
  messageIcon,
  scheduleIcon,
  max,
}: {
  readonly startsWhen: BotStartsWhen;
  readonly messageIcon: ReactNode;
  readonly scheduleIcon: ReactNode;
  readonly max?: number;
}): JSX.Element {
  const items: { key: string; icon: ReactNode; text: string }[] = [
    { key: 'message', icon: messageIcon, text: BOT_STARTS_WHEN_COPY.message },
  ];
  startsWhen.schedules.forEach((words, index) =>
    items.push({
      key: `schedule-${String(index)}`,
      icon: scheduleIcon,
      text: words,
    }),
  );
  for (const { source, events } of startsWhen.triggers)
    for (const kind of events)
      items.push({
        key: `${source}-${kind}`,
        icon: <BotSourceLogo source={source} />,
        text: eventLabel(kind),
      });
  if (startsWhen.answersTelegram)
    items.push({
      key: 'telegram',
      icon: <BotSourceLogo source="telegram" />,
      text: BOT_TRIGGERS_COPY.telegram.answer,
    });
  const shown =
    max !== undefined && items.length > max ? items.slice(0, max) : items;
  const more = items.length - shown.length;
  return (
    <ul
      className="flex min-w-0 flex-col gap-1"
      data-testid="bot-starts-when-list"
    >
      {shown.map((item) => (
        <li key={item.key} className="flex h-5 min-w-0 items-center gap-1.5">
          <span className={BOTS_ICON_BOX_CLASS}>{item.icon}</span>
          <span className="min-w-0 truncate">{item.text}</span>
        </li>
      ))}
      {more > 0 ? (
        <li className="flex h-5 items-center pl-5 fg-tertiary">
          {BOT_STARTS_WHEN_COPY.more(more)}
        </li>
      ) : null}
    </ul>
  );
}

export function BotStartsWhenLine({
  startsWhen,
}: {
  readonly startsWhen: BotStartsWhen;
}): JSX.Element {
  const parts: ReactNode[] = [
    <span key="message">{BOT_STARTS_WHEN_COPY.message}</span>,
  ];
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
