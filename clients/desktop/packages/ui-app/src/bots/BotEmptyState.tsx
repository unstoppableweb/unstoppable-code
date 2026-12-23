'use client';

/**
 * A Bot's empty chat (CAN-10615): instead of the generic placeholder, the
 * Bot's setup. Its avatar, name and job (with a pencil where it can be
 * changed), then a grid of tiles (every way it starts, where it works, its
 * mode), each with a pencil where it can be changed, then a hint. The job
 * shows once, under the name (CAN-10885). Presentational, for
 * desktop and the web Portal alike: hosts pass what they read and, where the
 * Bot can be changed there, what each pencil opens.
 */
import type { JSX, ReactNode } from 'react';
import { Surface } from '@canopy/ui-shared/components';
import type { AppIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  ChatIcon,
  FolderIcon,
  ScheduleIcon,
  ShieldIcon,
  TimeFliesIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BotSetupEditButton } from './BotSetupEditButton';
import { BotStartsWhenList, type BotStartsWhen } from './bot-starts-when';

export const BOT_EMPTY_STATE_COPY = {
  edit: 'Edit in settings',
  defaultJob: 'Plans work and runs it across your projects.',
  noJob: 'Not described yet',
  startsWhen: 'Starts when',
  worksIn: 'Works in',
  allProjects: 'All your projects',
  noProject: 'No project yet',
  projects: (count: number): string =>
    count === 1 ? '1 project' : `${String(count)} projects`,
  mode: 'Mode',
  hint: 'Ask me anything, or type / for skills and commands.',
  /** Where the composer has no skills or commands. */
  hintPlain: 'Ask me anything.',
} as const;

/** The settings tab a pencil opens. */
export type BotEmptyStateTab =
  | 'defaults'
  | 'instructions'
  | 'triggers'
  | 'schedules';

interface Tile {
  readonly id: string;
  readonly icon: AppIcon;
  readonly label: string;
  readonly value: ReactNode;
  /** The value is the person's own words (project names). */
  readonly masked?: boolean;
  /** Absent, the tile has no pencil. */
  readonly onEdit?: () => void;
  /** Clamp the value to two lines (a list shows every line). */
  readonly clamp?: boolean;
}

export interface BotEmptyStateProps {
  readonly avatar: ReactNode;
  readonly name: ReactNode;
  /**
   * The Orchestrator: it works in every project, so with no pins its Works
   * in says so; its pins are its focus (CAN-10646 S-C).
   */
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
        className={`${tile.clamp === false ? '' : 'line-clamp-2'} min-w-0 text-s fg-primary ${tile.masked === true ? REPLAY_MASK_CLASS : ''}`}
      >
        {tile.value}
      </div>
    </Surface>
  );
}

/** A Bot's setup as read: what its empty chat and the Bots table show. */
export type BotSetupFacts = Pick<
  BotEmptyStateProps,
  | 'isDefault'
  | 'pinCount'
  | 'pinNames'
  | 'startsWhen'
  | 'triggersTab'
  | 'mode'
  | 'onEdit'
>;

/**
 * Where the Bot works, as its Works in tile and row say it: its pinned
 * projects' names, else how many. With no pins, the Orchestrator works in
 * all of them and a custom Bot in none yet.
 */
export function botSetupWorksIn(props: BotSetupFacts): string {
  if (props.pinCount === 0)
    return props.isDefault
      ? BOT_EMPTY_STATE_COPY.allProjects
      : BOT_EMPTY_STATE_COPY.noProject;
  return props.pinNames === null
    ? BOT_EMPTY_STATE_COPY.projects(props.pinCount)
    : props.pinNames.join(', ');
}

/** The Works in text names the person's projects, so it is masked. */
export function botSetupNamesProjects(props: BotSetupFacts): boolean {
  return props.pinCount > 0 && props.pinNames !== null;
}

function tiles(props: BotSetupFacts): Tile[] {
  const { onEdit } = props;
  const edit = (tab: BotEmptyStateTab): { onEdit?: () => void } =>
    onEdit === undefined ? {} : { onEdit: (): void => onEdit(tab) };
  return [
    {
      id: 'starts',
      icon: ScheduleIcon,
      label: BOT_EMPTY_STATE_COPY.startsWhen,
      // Every start option, one per line, as the Triggers tab names it.
      value: (
        <BotStartsWhenList
          startsWhen={props.startsWhen}
          messageIcon={<ChatIcon size="sm" aria-hidden />}
          scheduleIcon={<TimeFliesIcon size="sm" aria-hidden />}
        />
      ),
      clamp: false,
      // A pencil only where a settings tab edits it: Triggers, or
      // Schedules where there is no Triggers tab. The default Bot has the
      // same tab as any Bot (CAN-10646).
      ...edit(props.triggersTab ? 'triggers' : 'schedules'),
    },
    {
      id: 'works-in',
      icon: FolderIcon,
      label: BOT_EMPTY_STATE_COPY.worksIn,
      value: botSetupWorksIn(props),
      masked: botSetupNamesProjects(props),
      // Pinned projects live on the General tab, the Orchestrator's too.
      ...edit('defaults'),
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
  const { onEdit } = props;
  const shown = tiles(props);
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
          {/* With no job, the muted line is there only to hold the pencil. */}
          {job === null && onEdit === undefined ? null : (
            <div className="flex h-5 min-w-0 items-center gap-1">
              {job === null ? (
                <span
                  className="truncate text-s fg-tertiary"
                  data-testid="bot-empty-job"
                >
                  {BOT_EMPTY_STATE_COPY.noJob}
                </span>
              ) : (
                <span
                  className={`truncate text-s fg-secondary ${REPLAY_MASK_CLASS}`}
                  data-testid="bot-empty-job"
                >
                  {job}
                </span>
              )}
              {onEdit === undefined ? null : (
                // A Bot's description is edited on the General tab. The
                // Orchestrator's job is fixed; its Instructions shape it.
                <BotSetupEditButton
                  label={BOT_EMPTY_STATE_COPY.edit}
                  onClick={(): void =>
                    onEdit(props.isDefault ? 'instructions' : 'defaults')
                  }
                  testId="bot-empty-job-change"
                />
              )}
            </div>
          )}
        </div>
      </div>
      {/* At most one column per tile, so two tiles split the row. */}
      <div
        className={`grid grid-cols-1 gap-2 @lg:auto-rows-fr @lg:grid-cols-2 ${shown.length > 2 ? '@2xl:grid-cols-3' : ''}`}
      >
        {shown.map((tile) => (
          <TileView key={tile.id} tile={tile} />
        ))}
      </div>
      <p className="text-s fg-tertiary">{props.hint}</p>
    </div>
  );
}
