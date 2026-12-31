'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import type { BotWorkItem, BotWorkLink } from '@canopy/protocol/canopy-core';
import {
  Button,
  DelayedLoadingPlaceholder,
  EmptyState,
  ErrorState,
  Heading,
  ListRow,
  Notice,
  NoticeButton,
  OverlayScrollArea,
  SearchEmptyState,
  SegmentedControl,
  Skeleton,
  Stack,
  StatusGlyph,
  type SegmentedControlOption,
} from '@canopy/ui-shared/components';
import { BackIcon, RepeatIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  BotWorkItemButtons,
  BotWorkItemDetails,
  BotWorkItemMenu,
  BotWorkItemStatusLine,
  isBotWorkItemOpen,
} from './BotWorkItemView';
import { usePanelVisible } from '../../code/panels/panel-contexts';
import type { BotWorkPanelConnectedProps } from './BotWorkPanelConnected';
import type { BotWorkPanelState } from './BotWorkPanel';
import { BotWorkQuestionDialog } from './BotWorkQuestionDialog';
import { useBotWorkController } from './bot-work-controller';
import { BOT_WORK_COPY as copy } from './bot-work-copy';
import {
  BOT_WORK_FILTERS,
  botWorkStatusView,
  filterBotWork,
  groupBotWorkByDay,
  type BotWorkFilter,
} from './bot-work-model';

export type BotWorkTabProps = Omit<BotWorkPanelConnectedProps, 'children'>;

function rowTestId(prefix: string, itemId: string): string {
  return `${prefix}-row-${itemId}`;
}

function BotWorkRow({
  item,
  focusOnMount,
  onSelect,
  testIdPrefix,
}: {
  readonly item: BotWorkItem;
  readonly focusOnMount: boolean;
  readonly onSelect: () => void;
  readonly testIdPrefix: string;
}): JSX.Element {
  const rowRef = useRef<HTMLButtonElement>(null);
  const focusRef = useRef(focusOnMount);
  useEffect(() => {
    if (focusRef.current) rowRef.current?.focus();
    focusRef.current = false;
  }, []);
  const status = botWorkStatusView(item.status);
  return (
    <ListRow
      ref={rowRef}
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
      data-testid={rowTestId(testIdPrefix, item.itemId)}
    >
      <span className="flex min-w-0 items-center gap-1">
        <span className={`truncate ${REPLAY_BLOCK_CLASS}`}>{item.title}</span>
        {item.repeats ? (
          <RepeatIcon
            size={14}
            title={copy.repeats}
            className="shrink-0 fg-secondary"
            data-testid={`${testIdPrefix}-row-repeats`}
          />
        ) : null}
      </span>
    </ListRow>
  );
}

function BotWorkList({
  state,
  filter,
  onFilter,
  focusItemId,
  onFocusSettled,
  onSelect,
  onRetry,
  testIdPrefix,
}: {
  readonly state: BotWorkPanelState;
  readonly filter: BotWorkFilter;
  readonly onFilter: (filter: BotWorkFilter) => void;
  readonly focusItemId: string | null;
  readonly onFocusSettled: () => void;
  readonly onSelect: (itemId: string) => void;
  readonly onRetry: () => void;
  readonly testIdPrefix: string;
}): JSX.Element {
  const items = state.status === 'ready' ? state.items : null;
  const now = Date.now();
  useEffect(() => {
    onFocusSettled();
  }, [onFocusSettled]);
  const filtered = useMemo(
    () => (items === null ? [] : filterBotWork(items, filter)),
    [filter, items],
  );
  if (state.status === 'failed')
    return (
      <ErrorState
        message={copy.loadFailed}
        onRetry={onRetry}
        testId={`${testIdPrefix}-failed`}
      />
    );
  if (items === null)
    return (
      <DelayedLoadingPlaceholder slowNote={copy.slow}>
        <Skeleton loading>
          <div className="flex flex-col gap-1 p-1.5">
            {[0, 1, 2].map((index) => (
              <ListRow key={index} size="md" description={copy.nextStep}>
                {copy.emptyBody}
              </ListRow>
            ))}
          </div>
        </Skeleton>
      </DelayedLoadingPlaceholder>
    );
  if (items.length === 0)
    return (
      <EmptyState
        title={copy.emptyTitle}
        subtitle={copy.emptyBody}
        testId={`${testIdPrefix}-empty`}
      />
    );
  const options: SegmentedControlOption<BotWorkFilter>[] = BOT_WORK_FILTERS.map(
    (value) => ({
      value,
      label: copy.filters[value],
      dataTestId: `${testIdPrefix}-filter-${value}`,
    }),
  );
  return (
    <>
      <div className="flex shrink-0 items-center px-3 py-2">
        <SegmentedControl
          value={filter}
          options={options}
          onChange={onFilter}
          label={copy.filterLabel}
          dataTestId={`${testIdPrefix}-filter`}
        />
      </div>
      <OverlayScrollArea className="min-h-0 flex-1">
        <div
          className="flex flex-col px-1.5 pb-1.5"
          data-testid={`${testIdPrefix}-list`}
        >
          {filtered.length === 0 ? (
            <SearchEmptyState
              title={copy.emptyFiltered[filter]}
              actionLabel={copy.clearFilter}
              onAction={(): void => onFilter('all')}
              testId={`${testIdPrefix}-no-matches`}
            />
          ) : (
            groupBotWorkByDay(filtered, now).map((group) => (
              <section key={group.label} aria-label={group.label}>
                <div className="px-1.5 pt-2 pb-1 text-xs fg-tertiary">
                  {group.label}
                </div>
                {group.items.map((item) => (
                  <BotWorkRow
                    key={item.itemId}
                    item={item}
                    focusOnMount={focusItemId === item.itemId}
                    onSelect={(): void => onSelect(item.itemId)}
                    testIdPrefix={testIdPrefix}
                  />
                ))}
              </section>
            ))
          )}
        </div>
      </OverlayScrollArea>
    </>
  );
}

function BackToList({
  focusOnMount,
  onFocusSettled,
  onBack,
  testIdPrefix,
}: {
  readonly focusOnMount: boolean;
  readonly onFocusSettled: () => void;
  readonly onBack: () => void;
  readonly testIdPrefix: string;
}): JSX.Element {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const focusRef = useRef(focusOnMount);
  useEffect(() => {
    if (focusRef.current) buttonRef.current?.focus();
    focusRef.current = false;
    onFocusSettled();
  }, [onFocusSettled]);
  return (
    <Button
      ref={buttonRef}
      variant="ghost"
      size="compact"
      onClick={onBack}
      data-testid={`${testIdPrefix}-back`}
    >
      <BackIcon size={16} aria-hidden="true" />
      {copy.back}
    </Button>
  );
}

export function BotWorkTab({
  bots,
  botId,
  questions,
  onAnswer,
  record,
  selectedItemId,
  onSelectItem,
  offline = false,
  originLabel,
  onOpenLink,
  onOpenOrigin,
  onChanged,
  testIdPrefix = 'bot-work',
}: BotWorkTabProps): JSX.Element {
  const [filter, setFilter] = useState<BotWorkFilter>('all');
  const visible = usePanelVisible();
  const dialogScope = `${selectedItemId ?? ''}/${String(visible)}`;
  const [answering, setAnswering] = useState<string | null>(null);
  const [answeringScope, setAnsweringScope] = useState(dialogScope);
  if (answeringScope !== dialogScope) {
    setAnsweringScope(dialogScope);
    setAnswering(null);
  }
  const [focusItemId, setFocusItemId] = useState<string | null>(null);
  const settleFocus = useCallback((): void => setFocusItemId(null), []);
  const { state, refresh } = record;
  const { item, actions, busy, problem, pending, canCompleteUnlinked } =
    useBotWorkController({
      bots,
      botId,
      questions,
      canAnswer: onAnswer !== undefined,
      record,
      selectedItemId,
      onSelectItem,
      offline,
      onChanged,
    });
  const back = (): void => {
    setFocusItemId(selectedItemId);
    onSelectItem(null);
  };
  const backToList = (
    <BackToList
      key={selectedItemId}
      focusOnMount={focusItemId !== null && focusItemId === selectedItemId}
      onFocusSettled={settleFocus}
      onBack={back}
      testIdPrefix={testIdPrefix}
    />
  );
  const now = Date.now();
  return (
    <section
      aria-label={copy.title}
      className="flex min-h-0 flex-1 flex-col"
      data-testid={`${testIdPrefix}-panel`}
    >
      {selectedItemId === null || state.status !== 'ready' ? (
        <BotWorkList
          state={state}
          filter={filter}
          onFilter={setFilter}
          focusItemId={focusItemId}
          onFocusSettled={settleFocus}
          onSelect={(itemId): void => {
            setFocusItemId(itemId);
            onSelectItem(itemId);
          }}
          onRetry={refresh}
          testIdPrefix={testIdPrefix}
        />
      ) : item === undefined ? (
        <>
          <div className="flex shrink-0 items-center px-1.5 py-2">
            {backToList}
          </div>
          <EmptyState
            title={copy.itemGone}
            testId={`${testIdPrefix}-item-gone`}
          />
        </>
      ) : (
        <>
          <div className="flex shrink-0 items-center justify-between px-1.5 py-2">
            {backToList}
            {actions !== undefined && (
              <BotWorkItemMenu
                key={dialogScope}
                showComplete={canCompleteUnlinked}
                item={item}
                actions={actions}
                busy={busy}
                testIdPrefix={testIdPrefix}
              />
            )}
          </div>
          <OverlayScrollArea className="min-h-0 flex-1">
            <div className="px-3 pb-3">
              <Stack gap="item" data-testid={`${testIdPrefix}-item`}>
                <Stack gap="tight">
                  <Heading level={2} variant="title">
                    <span className={REPLAY_BLOCK_CLASS}>{item.title}</span>
                  </Heading>
                  <div className="text-s fg-secondary">
                    <BotWorkItemStatusLine
                      item={item}
                      now={now}
                      testIdPrefix={testIdPrefix}
                    />
                  </div>
                </Stack>
                <BotWorkItemDetails
                  key={item.itemId}
                  item={item}
                  now={now}
                  checkInsEnabled={state.checkIns.enabled}
                  {...(actions ? { actions } : {})}
                  busy={busy}
                  problem={problem}
                  originLabel={originLabel?.(item) ?? null}
                  {...(onOpenLink
                    ? {
                        onOpenLink: (link: BotWorkLink): void =>
                          onOpenLink(item, link),
                      }
                    : {})}
                  {...(onOpenOrigin
                    ? { onOpenOrigin: (): void => onOpenOrigin(item) }
                    : {})}
                  {...(pending
                    ? {
                        question: (
                          <Notice
                            intent="attention"
                            role="none"
                            actionsPlacement="below"
                            data-testid={`${testIdPrefix}-pending-question`}
                            actions={
                              <NoticeButton
                                variant="primary"
                                onClick={(): void =>
                                  setAnswering(pending.requestId)
                                }
                                data-testid={`${testIdPrefix}-answer`}
                              >
                                {copy.answer}
                              </NoticeButton>
                            }
                          >
                            <span
                              className={`whitespace-pre-wrap wrap-anywhere ${REPLAY_BLOCK_CLASS}`}
                            >
                              {pending.question.question}
                            </span>
                          </Notice>
                        ),
                      }
                    : {})}
                  testIdPrefix={testIdPrefix}
                />
              </Stack>
            </div>
          </OverlayScrollArea>
          {actions !== undefined && isBotWorkItemOpen(item) && (
            <div className="flex shrink-0 items-center justify-end gap-2 px-3 py-2">
              <BotWorkItemButtons
                item={item}
                actions={actions}
                busy={busy}
                testIdPrefix={testIdPrefix}
              />
            </div>
          )}
          {pending && onAnswer && answering === pending.requestId && (
            <BotWorkQuestionDialog
              key={pending.chatId + '/' + pending.requestId}
              offline={offline}
              pending={pending}
              {...(actions ? { actions } : {})}
              taskBusy={busy}
              problem={problem}
              testIdPrefix={`${testIdPrefix}-question`}
              item={item}
              onAnswer={onAnswer}
              onLateReply={refresh}
              onClose={(): void => {
                setAnswering(null);
                refresh();
              }}
            />
          )}
        </>
      )}
    </section>
  );
}
