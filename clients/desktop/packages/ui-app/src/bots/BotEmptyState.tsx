'use client';

import type { JSX, ReactNode } from 'react';
import { BOT_MODE_DEFAULT } from '@canopy/protocol/bots/bot-mode';
import {
  DelayedLoadingPlaceholder,
  Divider,
  EmptyState,
  Skeleton,
  Stack,
  SuggestionRow,
} from '@canopy/ui-shared/components';
import { ShieldIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_MODE_COPY } from './bot-mode/bot-mode-copy';
import { BotSetupEditButton } from './BotSetupEditButton';

const FIRST_MESSAGE = 'What would you like me to work on?';

export const BOT_EMPTY_STATE_COPY = {
  edit: 'Edit in settings',
  defaultJob: 'Plans work and runs it across your projects.',
  noJob: FIRST_MESSAGE,
  mode: 'Mode',
  modeLoading: "Loading this Bot's mode",
  hint: FIRST_MESSAGE,
} as const;

export type BotEmptyStateTab = 'defaults' | 'instructions';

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
  readonly onEdit?: (tab: BotEmptyStateTab) => void;
  readonly hint?: string;
}

function keepSample(): void {}

const SAMPLE_MODE: BotEmptyStateMode = {
  label: BOT_MODE_COPY[BOT_MODE_DEFAULT].label,
  onEdit: keepSample,
};

function ModeRow({ mode }: { readonly mode: BotEmptyStateMode }): JSX.Element {
  const content = (
    <>
      <span>{BOT_EMPTY_STATE_COPY.mode}: </span>
      <span className="fg-primary">{mode.label}</span>
    </>
  );
  return mode.onEdit ? (
    <SuggestionRow
      icon={<ShieldIcon size={16} aria-hidden />}
      onClick={mode.onEdit}
      data-testid="bot-empty-tile-mode-change"
    >
      {content}
    </SuggestionRow>
  ) : (
    <div className="flex min-w-0 items-center gap-2 px-2 py-2 text-s fg-secondary">
      <span className="flex h-8 w-8 shrink-0 items-center justify-start pl-2 fg-tertiary">
        <ShieldIcon size={16} aria-hidden />
      </span>
      <span className="min-w-0 truncate">{content}</span>
    </div>
  );
}

function ModeControl({
  mode,
}: {
  readonly mode: NonNullable<BotEmptyStateProps['mode']>;
}): JSX.Element {
  return (
    <div
      data-testid="bot-empty-tile-mode"
      className="flex w-full flex-col gap-1"
    >
      <Divider />
      {mode === 'loading' ? (
        <DelayedLoadingPlaceholder>
          <Skeleton loading label={BOT_EMPTY_STATE_COPY.modeLoading}>
            <ModeRow mode={SAMPLE_MODE} />
          </Skeleton>
        </DelayedLoadingPlaceholder>
      ) : (
        <ModeRow mode={mode} />
      )}
    </div>
  );
}

export function BotEmptyState(props: BotEmptyStateProps): JSX.Element {
  const { onEdit } = props;
  const job =
    props.description?.trim() ||
    (props.isDefault ? BOT_EMPTY_STATE_COPY.defaultJob : null);
  return (
    <div className="@container mx-auto w-full min-w-0 max-w-[var(--chat-reading-width)] px-4">
      <Stack gap="block">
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
            <span className="group/name relative inline-block max-w-[100cqw] px-7 text-xl tracking-tight wrap-anywhere">
              {props.name}
              {onEdit && (
                <span className="absolute top-1/2 right-0 inline-flex -translate-y-1/2 pl-1 pointer-fine:opacity-0 pointer-fine:group-hover/name:opacity-100 pointer-fine:focus-within:opacity-100">
                  <BotSetupEditButton
                    label={BOT_EMPTY_STATE_COPY.edit}
                    onClick={(): void =>
                      onEdit(props.isDefault ? 'instructions' : 'defaults')
                    }
                    testId="bot-empty-job-change"
                  />
                </span>
              )}
            </span>
          }
          subtitle={
            <span
              data-testid="bot-empty-job"
              className={`line-clamp-3 max-w-[100cqw] text-s wrap-anywhere ${job ? REPLAY_MASK_CLASS : ''}`}
            >
              {job ?? props.hint ?? BOT_EMPTY_STATE_COPY.noJob}
            </span>
          }
        />
        {props.mode && <ModeControl mode={props.mode} />}
      </Stack>
    </div>
  );
}
