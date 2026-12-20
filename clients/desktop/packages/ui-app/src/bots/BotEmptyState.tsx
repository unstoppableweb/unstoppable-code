'use client';

/**
 * A Bot's empty chat (CAN-10615): instead of the generic placeholder, the
 * Bot's setup. Its avatar, name and job, then a grid of tiles (its job, when
 * it starts, where it works, its mode, where it answers), each with a pencil
 * that opens the settings that change it, then a hint. Presentational, for
 * desktop and the web Portal alike: hosts pass what they read and, where the
 * Bot can be changed there, what each pencil opens.
 */
import type { JSX, ReactNode } from 'react';
import { Surface } from '@canopy/ui-shared/components';
import type { AppIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  AgentIcon,
  ChatIcon,
  FolderIcon,
  ScheduleIcon,
  ShieldIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BotSetupEditButton } from './BotSetupEditButton';
import {
  BotSourceLogo,
  BotStartsWhenLine,
  botStartsWhenTab,
  type BotStartsWhen,
} from './bot-starts-when';

export const BOT_EMPTY_STATE_COPY = {
  edit: 'Edit in settings',
  job: 'Job',
  defaultJob: 'Plans work and runs it across your projects.',
  noJob: 'Not described yet',
  startsWhen: 'Starts when',
  worksIn: 'Works in',
  allProjects: 'All your projects',
  noProject: 'No project yet',
  projects: (count: number): string =>
    count === 1 ? '1 project' : `${String(count)} projects`,
  mode: 'Mode',
  answersOn: 'Answers on',
  hint: 'Ask me anything, or type / for skills and commands.',
  /** Where the composer has no skills or commands. */
  hintPlain: 'Ask me anything.',
} as const;

/** The settings tab a pencil opens. */
export type BotEmptyStateTab = 'defaults' | 'triggers' | 'schedules';

interface Tile {
  readonly id: string;
  readonly icon: AppIcon;
  readonly label: string;
  readonly value: ReactNode;
  /** The value is the person's own words (a job, project names). */
  readonly masked?: boolean;
  /** Absent, the tile has no pencil. */
  readonly onEdit?: () => void;
}

export interface BotEmptyStateProps {
  readonly avatar: ReactNode;
  readonly name: ReactNode;
  /** The Orchestrator: no pins, triggers or schedules to change. */
  readonly isDefault: boolean;
  readonly description: string | null;
  readonly pinCount: number;
  /** The pinned projects' names; null when not every one is known. */
  readonly pinNames: readonly string[] | null;
  readonly startsWhen: BotStartsWhen;
  /** Whether the Bot's settings have a Triggers tab here. */
  readonly triggersTab: boolean;
  /** The Bot's mode, while Bot modes are on and it was read. */
  readonly mode?: { readonly label: string; readonly onEdit?: () => void };
  /** Opens the Bot's settings; absent where they can't be changed. */
  readonly onEdit?: (tab: BotEmptyStateTab) => void;
  readonly hint: string;
}

function TileView({ tile }: { readonly tile: Tile }): JSX.Element {
  const Icon = tile.icon;
  return (
    <Surface
      variant="outline"
      padding="compact"
      gap="tight"
      className="min-w-0"
      data-testid={`bot-empty-tile-${tile.id}`}
    >
      <div className="flex h-5 items-center gap-1.5">
        <Icon size="sm" className="shrink-0 fg-tertiary" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-xs fg-tertiary">
          {tile.label}
        </span>
        {tile.onEdit === undefined ? null : (
          <BotSetupEditButton
            label={BOT_EMPTY_STATE_COPY.edit}
            onClick={tile.onEdit}
            testId={`bot-empty-tile-${tile.id}-change`}
          />
        )}
      </div>
      <div
        className={`line-clamp-2 min-w-0 text-s fg-primary ${tile.masked === true ? REPLAY_MASK_CLASS : ''}`}
      >
        {tile.value}
      </div>
    </Surface>
  );
}

function worksIn(props: BotEmptyStateProps): string {
  if (props.isDefault) return BOT_EMPTY_STATE_COPY.allProjects;
  if (props.pinCount === 0) return BOT_EMPTY_STATE_COPY.noProject;
  return props.pinNames === null
    ? BOT_EMPTY_STATE_COPY.projects(props.pinCount)
    : props.pinNames.join(', ');
}

function tiles(props: BotEmptyStateProps, job: string | null): Tile[] {
  const { onEdit, isDefault } = props;
  const edit = (tab: BotEmptyStateTab): { onEdit?: () => void } =>
    onEdit === undefined ? {} : { onEdit: (): void => onEdit(tab) };
  const answersOn: Tile[] = props.startsWhen.answersTelegram
    ? [
        {
          id: 'answers-on',
          icon: ChatIcon,
          label: BOT_EMPTY_STATE_COPY.answersOn,
          value: (
            <span className="inline-flex items-center gap-1">
              <BotSourceLogo source="telegram" />
              Telegram
            </span>
          ),
          ...edit('triggers'),
        },
      ]
    : [];
  return [
    {
      id: 'job',
      icon: AgentIcon,
      label: BOT_EMPTY_STATE_COPY.job,
      value: job ?? BOT_EMPTY_STATE_COPY.noJob,
      masked: job !== null,
      ...edit('defaults'),
    },
    {
      id: 'starts',
      icon: ScheduleIcon,
      label: BOT_EMPTY_STATE_COPY.startsWhen,
      value: <BotStartsWhenLine startsWhen={props.startsWhen} />,
      // The Orchestrator has neither Triggers nor Schedules.
      ...(isDefault
        ? {}
        : edit(botStartsWhenTab(props.startsWhen, props.triggersTab))),
    },
    {
      id: 'works-in',
      icon: FolderIcon,
      label: BOT_EMPTY_STATE_COPY.worksIn,
      value: worksIn(props),
      masked: !isDefault && props.pinNames !== null && props.pinCount > 0,
      // The Orchestrator works across every project: nothing to pin.
      ...(isDefault ? {} : edit('defaults')),
    },
    ...(props.mode === undefined
      ? []
      : [
          {
            id: 'mode',
            icon: ShieldIcon,
            label: BOT_EMPTY_STATE_COPY.mode,
            value: props.mode.label,
            ...(props.mode.onEdit === undefined
              ? {}
              : { onEdit: props.mode.onEdit }),
          },
        ]),
    ...answersOn,
  ];
}

export function BotEmptyState(props: BotEmptyStateProps): JSX.Element {
  const described = props.description?.trim() ?? '';
  const job =
    described !== ''
      ? described
      : props.isDefault
        ? BOT_EMPTY_STATE_COPY.defaultJob
        : null;
  return (
    <div
      className="@container mx-auto flex w-full max-w-[var(--chat-reading-width)] flex-col gap-4 px-3 text-left"
      data-testid="bot-empty-state"
    >
      <div className="flex min-w-0 items-center gap-3">
        {props.avatar}
        <div className="flex min-w-0 flex-col">
          <span className="truncate text-m font-medium fg-primary">
            {props.name}
          </span>
          {job === null ? null : (
            <span
              className={`truncate text-s fg-secondary ${REPLAY_MASK_CLASS}`}
            >
              {job}
            </span>
          )}
        </div>
      </div>
      <div className="grid grid-cols-1 gap-2 @lg:auto-rows-fr @lg:grid-cols-2 @2xl:grid-cols-3">
        {tiles(props, job).map((tile) => (
          <TileView key={tile.id} tile={tile} />
        ))}
      </div>
      <p className="text-s fg-tertiary">{props.hint}</p>
    </div>
  );
}
