'use client';

import { useMemo, useState, type JSX } from 'react';
import type { BotWorkItem, BotWorkLink } from '@canopy/protocol/canopy-core';
import {
  Button,
  EmptyState,
  ErrorState,
  Heading,
  ListRow,
  OverlayScrollArea,
  SegmentedControl,
  Skeleton,
  StatusGlyph,
  Surface,
  Tooltip,
  type SegmentedControlOption,
} from '@canopy/ui-shared/components';
import { CloseIcon, RepeatIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_WORK_COPY } from './bot-work-copy';
import {
  BOT_WORK_FILTERS,
  botWorkStatusView,
  filterBotWork,
  groupBotWorkByDay,
  type BotWorkFilter,
} from './bot-work-model';
import type { BotWorkCheckIns } from '@canopy/app-core';
import { BotWorkItemView, type BotWorkItemActions } from './BotWorkItemView';

/** What the panel shows: loading, the record, or a failed read. */
export type BotWorkPanelState =
  | { readonly status: 'loading' }
  | { readonly status: 'failed' }
  | {
      readonly status: 'ready';
      readonly items: readonly BotWorkItem[];
      readonly checkIns: BotWorkCheckIns;
    };

export interface BotWorkPanelProps {
  readonly state: BotWorkPanelState;
  /** The item shown in place of the list, or null for the list. */
  readonly selectedItemId: string | null;
  readonly onSelectItem: (itemId: string | null) => void;
  readonly onClose: () => void;
  readonly onRetry: () => void;
  /** Absent where the panel is read-only (web Remote Control). */
  readonly actions?: BotWorkItemActions;
  readonly busy?: boolean;
  readonly problem?: string | null;
  /** The name of the chat an item started in, when the host knows it. */
  readonly originLabel?: (item: BotWorkItem) => string | null;
  readonly onOpenLink?: (item: BotWorkItem, link: BotWorkLink) => void;
  readonly onOpenOrigin?: (item: BotWorkItem) => void;
  /** The clock the day groups and times read; tests pin it. */
  readonly now?: number;
  readonly testIdPrefix?: string;
}

const FILTER_OPTIONS = (
  prefix: string,
): SegmentedControlOption<BotWorkFilter>[] =>
  BOT_WORK_FILTERS.map((filter) => ({
    value: filter,
    label: BOT_WORK_COPY.filters[filter],
    dataTestId: `${prefix}-filter-${filter}`,
  }));

function ItemRow({
  item,
  onSelect,
  testIdPrefix,
}: {
  readonly item: BotWorkItem;
  readonly onSelect: () => void;
  readonly testIdPrefix: string;
}): JSX.Element {
  const status = botWorkStatusView(item.status);
  return (
    <ListRow
      size="md"
      focusInset
      icon={<StatusGlyph state={status.glyph} size={14} />}
      description={
        <span className="truncate">
          <span>{status.word}</span>
          {item.summary !== null ? (
            <span className={REPLAY_BLOCK_CLASS}> · {item.summary}</span>
          ) : null}
        </span>
      }
      onClick={onSelect}
      data-testid={`${testIdPrefix}-row-${item.itemId}`}
    >
      <span className="flex min-w-0 items-center gap-1">
        <span className={`truncate ${REPLAY_BLOCK_CLASS}`}>{item.title}</span>
        {item.repeats ? (
          <RepeatIcon
            size={14}
            title={BOT_WORK_COPY.repeats}
            className="shrink-0 fg-secondary"
            data-testid={`${testIdPrefix}-row-repeats`}
          />
        ) : null}
      </span>
    </ListRow>
  );
}

/**
 * A Bot's Work panel: one list of what the Bot is doing and has done, from
 * every chat of the Bot, grouped by the day each item last changed, with a
 * filter. A row opens the item in place of the list. Pure display over the
 * host's read; the actions are the host's, and absent read-only.
 */
export function BotWorkPanel({
  state,
  selectedItemId,
  onSelectItem,
  onClose,
  onRetry,
  actions,
  busy = false,
  problem = null,
  originLabel,
  onOpenLink,
  onOpenOrigin,
  now = Date.now(),
  testIdPrefix = 'bot-work',
}: BotWorkPanelProps): JSX.Element {
  const [filter, setFilter] = useState<BotWorkFilter>('all');
  const items = state.status === 'ready' ? state.items : null;
  const groups = useMemo(
    () =>
      items === null
        ? []
        : groupBotWorkByDay(filterBotWork(items, filter), now),
    [filter, items, now],
  );
  const selected =
    selectedItemId === null || items === null
      ? null
      : (items.find((item) => item.itemId === selectedItemId) ?? null);

  return (
    <Surface
      as="section"
      variant="panel"
      aria-label={BOT_WORK_COPY.title}
      extent="parent"
      className="flex min-h-0 w-full flex-col"
      data-testid={`${testIdPrefix}-panel`}
    >
      {selected !== null && state.status === 'ready' ? (
        <BotWorkItemView
          item={selected}
          checkInsEnabled={state.checkIns.enabled}
          now={now}
          {...(actions === undefined ? {} : { actions })}
          busy={busy}
          problem={problem}
          originLabel={originLabel?.(selected) ?? null}
          {...(onOpenLink === undefined
            ? {}
            : {
                onOpenLink: (link: BotWorkLink): void =>
                  onOpenLink(selected, link),
              })}
          {...(onOpenOrigin === undefined
            ? {}
            : { onOpenOrigin: (): void => onOpenOrigin(selected) })}
          onBack={(): void => onSelectItem(null)}
          onClose={onClose}
          testIdPrefix={testIdPrefix}
        />
      ) : (
        <>
          <div className="flex shrink-0 items-center gap-1 px-3 pt-2 pb-1">
            <Heading
              level={2}
              variant="title"
              truncate
              className="min-w-0 flex-1"
            >
              {BOT_WORK_COPY.title}
            </Heading>
            {state.status === 'ready' && state.items.length > 0 ? (
              <SegmentedControl
                value={filter}
                options={FILTER_OPTIONS(testIdPrefix)}
                onChange={setFilter}
                label={BOT_WORK_COPY.filterLabel}
                dataTestId={`${testIdPrefix}-filter`}
              />
            ) : null}
            <Tooltip label={BOT_WORK_COPY.close}>
              <Button
                variant="ghost"
                size="compact"
                iconOnly
                aria-label={BOT_WORK_COPY.close}
                onClick={onClose}
                data-testid={`${testIdPrefix}-close`}
              >
                <CloseIcon size={16} aria-hidden="true" />
              </Button>
            </Tooltip>
          </div>
          {state.status === 'failed' ? (
            <ErrorState
              message={BOT_WORK_COPY.loadFailed}
              onRetry={onRetry}
              testId={`${testIdPrefix}-failed`}
            />
          ) : state.status === 'loading' ? (
            <Skeleton loading>
              <div className="flex flex-col gap-1 px-1.5">
                {[0, 1, 2].map((index) => (
                  <ListRow key={index} size="md" description="…">
                    {BOT_WORK_COPY.title}
                  </ListRow>
                ))}
              </div>
            </Skeleton>
          ) : state.items.length === 0 ? (
            <EmptyState
              title={BOT_WORK_COPY.emptyTitle}
              subtitle={BOT_WORK_COPY.emptyBody}
              testId={`${testIdPrefix}-empty`}
            />
          ) : (
            <OverlayScrollArea className="min-h-0 flex-1">
              <div
                className="flex flex-col px-1.5 pb-1.5"
                data-testid={`${testIdPrefix}-list`}
              >
                {groups.length === 0 ? (
                  <p className="px-1.5 py-3 text-s fg-tertiary">
                    {BOT_WORK_COPY.emptyFiltered}
                  </p>
                ) : (
                  groups.map((group) => (
                    <section key={group.label} aria-label={group.label}>
                      <div className="px-1.5 pt-2 pb-1 text-xs fg-tertiary">
                        {group.label}
                      </div>
                      {group.items.map((item) => (
                        <ItemRow
                          key={item.itemId}
                          item={item}
                          onSelect={(): void => onSelectItem(item.itemId)}
                          testIdPrefix={testIdPrefix}
                        />
                      ))}
                    </section>
                  ))
                )}
              </div>
            </OverlayScrollArea>
          )}
        </>
      )}
    </Surface>
  );
}
