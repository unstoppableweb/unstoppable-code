'use client';

import type { JSX, ReactNode } from 'react';
import { BOT_MODE_DEFAULT } from '@canopy/protocol/bots/bot-mode';
import {
  Button,
  DelayedLoadingPlaceholder,
  EmptyState,
  SKELETON_KEEP,
  Skeleton,
} from '@canopy/ui-shared/components';
import { SettingsIcon, ShieldIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  AUTOCAPTURE_IGNORE_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_MODE_COPY } from './bot-mode/bot-mode-copy';

export const BOT_EMPTY_STATE_COPY = {
  defaultJob: 'Plans work and runs it across your projects.',
  noJob: 'What would you like me to work on?',
  customize: 'Customize',
  mode: 'Mode',
  modeLoading: "Loading this Bot's mode",
} as const;

interface BotEmptyStateMode {
  readonly label: string;
  readonly onEdit?: () => void;
}

export interface BotEmptyStateProps {
  readonly avatar: ReactNode;
  readonly name: ReactNode;
  readonly isDefault: boolean;
  readonly description: string | null;
  readonly mode?: BotEmptyStateMode | 'loading';
  readonly onEdit?: () => void;
}

function keepSample(): void {}

const SAMPLE_MODE: BotEmptyStateMode = {
  label: BOT_MODE_COPY[BOT_MODE_DEFAULT].label,
  onEdit: keepSample,
};

function ModeTrigger({
  mode,
}: {
  readonly mode: BotEmptyStateMode;
}): JSX.Element {
  const content = (
    <>
      <ShieldIcon
        size={16}
        className="shrink-0 fg-tertiary"
        aria-hidden
        {...SKELETON_KEEP}
      />
      <span className="min-w-0 truncate-fade">
        {BOT_EMPTY_STATE_COPY.mode}: {mode.label}
      </span>
    </>
  );
  return mode.onEdit ? (
    <Button
      variant="outline"
      leadingIcon
      onClick={mode.onEdit}
      data-testid="bot-empty-tile-mode-change"
      className="max-w-full"
    >
      {content}
    </Button>
  ) : (
    <div className="flex h-8 min-w-0 items-center gap-2 text-s fg-secondary">
      {content}
    </div>
  );
}

function ModeControl({
  mode,
}: {
  readonly mode: NonNullable<BotEmptyStateProps['mode']>;
}): JSX.Element {
  return (
    <div data-testid="bot-empty-tile-mode" className="max-w-full min-w-0">
      {mode === 'loading' ? (
        <DelayedLoadingPlaceholder>
          <Skeleton loading label={BOT_EMPTY_STATE_COPY.modeLoading}>
            <ModeTrigger mode={SAMPLE_MODE} />
          </Skeleton>
        </DelayedLoadingPlaceholder>
      ) : (
        <ModeTrigger mode={mode} />
      )}
    </div>
  );
}

export function BotEmptyState(props: BotEmptyStateProps): JSX.Element {
  const { mode, onEdit } = props;
  const job =
    props.description?.trim() ||
    (props.isDefault ? BOT_EMPTY_STATE_COPY.defaultJob : null);
  return (
    <div className="@container mx-auto w-full min-w-0 max-w-[var(--chat-reading-width)] px-4">
      <EmptyState
        testId="bot-empty-state"
        inset="none"
        spacing="relaxed"
        icon={
          <div className="flex h-20 items-center" aria-hidden>
            {props.avatar}
          </div>
        }
        title={
          <span className="inline-block max-w-[100cqw] px-7 text-xl tracking-tight wrap-anywhere">
            {props.name}
          </span>
        }
        subtitle={
          <span
            data-testid="bot-empty-job"
            className={`line-clamp-3 max-w-[100cqw] text-s wrap-anywhere ${job ? REPLAY_MASK_CLASS : ''}`}
          >
            {job ?? BOT_EMPTY_STATE_COPY.noJob}
          </span>
        }
        action={
          (mode || onEdit) && (
            <div className="flex max-w-[100cqw] flex-wrap items-center justify-center gap-2 pointer-coarse:gap-4">
              {mode && <ModeControl mode={mode} />}
              {onEdit && (
                <Button
                  variant="outline"
                  leadingIcon
                  onClick={onEdit}
                  data-testid="bot-empty-tile-customize"
                  className="max-w-full"
                >
                  <SettingsIcon
                    size={16}
                    className="shrink-0 fg-tertiary"
                    aria-hidden
                  />
                  <span className="min-w-0 truncate-fade">
                    {BOT_EMPTY_STATE_COPY.customize}{' '}
                    <span className={AUTOCAPTURE_IGNORE_CLASS}>
                      {props.name}
                    </span>
                  </span>
                </Button>
              )}
            </div>
          )
        }
      />
    </div>
  );
}
