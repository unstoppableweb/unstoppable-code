'use client';

import { useId, useState, type JSX, type ReactNode } from 'react';
import type { BotWorkCheckIns } from '@canopy/app-core';
import type {
  BotWorkDecisionWaits,
  BotWorkItem,
  BotWorkStatus,
} from '@canopy/protocol/canopy-core';
import {
  ActivityActionRow,
  ActivityCardGroup,
  ActivityCardItem,
  ActivityCardShowMore,
  ActivityCardText,
  EmptyStateRow,
  Surface,
  OverlayScrollArea,
  Button,
  StatusGlyph,
  Tooltip,
} from '@canopy/ui-shared/components';
import {
  AppAdvisorIcon,
  SettingsIcon,
  ShareIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { BOTS_COPY } from '../bots-copy';
import {
  ActivityCardView,
  type ActivityCardRow,
} from '../../code/activity/ActivityCardView';
import { BOT_WORK_COPY as copy } from './bot-work-copy';
import {
  botWorkListedFirst,
  botWorkStatusView,
  botWorkWaitsForDecision,
  filterBotWork,
} from './bot-work-model';
import { BotWorkDecisionLine } from './BotWorkDecisionLink';

export type BotWorkPanelState =
  | { readonly status: 'loading' }
  | { readonly status: 'failed' }
  | {
      readonly status: 'ready';
      readonly items: readonly BotWorkItem[];
      readonly checkIns: BotWorkCheckIns;
      readonly decisionWaits?: BotWorkDecisionWaits;
    };

export interface BotWorkDecisionEntry {
  readonly decisionWaits?: BotWorkDecisionWaits;
  readonly onOpenDecision?: (itemId: string) => void;
}

export function BotActivityHeader({
  name,
  glyph,
  onShare,
  onSettings,
  settingsLabel = 'Bot settings',
  testIdPrefix,
}: {
  readonly name: string;
  readonly glyph: ReactNode;
  readonly onShare?: () => void;
  readonly onSettings?: () => void;
  readonly settingsLabel?: string;
  readonly testIdPrefix: string;
}): JSX.Element {
  return (
    <ActivityCardItem
      testId={testIdPrefix + '-identity'}
      icon={glyph}
      label={<span className={REPLAY_MASK_CLASS}>{name}</span>}
      actions={
        <>
          {onShare && (
            <Tooltip label="Share Bot">
              <Button
                variant="ghost"
                size="compact"
                iconOnly
                iconShape="nested"
                aria-label="Share Bot"
                onClick={onShare}
                data-testid={testIdPrefix + '-share'}
              >
                <ShareIcon size={16} />
              </Button>
            </Tooltip>
          )}
          {onSettings && (
            <Tooltip label={settingsLabel}>
              <Button
                variant="ghost"
                size="compact"
                iconOnly
                iconShape="nested"
                aria-label={settingsLabel}
                onClick={onSettings}
                data-testid={testIdPrefix + '-settings'}
              >
                <SettingsIcon size={16} />
              </Button>
            </Tooltip>
          )}
        </>
      }
    />
  );
}

function WorkRow({
  item,
  decisionWaits,
  onOpenDecision,
  onSelect,
  testIdPrefix,
}: BotWorkDecisionEntry & {
  readonly item: BotWorkItem;
  readonly onSelect: (id: string) => void;
  readonly testIdPrefix: string;
}): JSX.Element {
  const titleId = useId();
  const status = botWorkStatusView(item.status);
  const waiting = botWorkWaitsForDecision(item, decisionWaits);
  return (
    <div
      role={waiting ? 'group' : undefined}
      aria-labelledby={waiting ? titleId : undefined}
    >
      <ActivityActionRow
        testId={testIdPrefix + '-row-' + item.itemId}
        icon={
          <StatusGlyph state={status.glyph} label={status.word} size={14} />
        }
        label={
          <span id={titleId} className={REPLAY_BLOCK_CLASS}>
            {item.title}
          </span>
        }
        onClick={() => onSelect(item.itemId)}
      />
      {waiting && (
        <BotWorkDecisionLine
          indent="sm"
          onOpen={
            onOpenDecision === undefined
              ? undefined
              : (): void => onOpenDecision(item.itemId)
          }
          testId={testIdPrefix + '-decision-' + item.itemId}
        />
      )}
    </div>
  );
}

type WorkGroup = BotWorkStatus | 'attention';

const WORK_GROUPS: readonly WorkGroup[] = [
  'attention',
  'needs_you',
  'active',
  'paused',
  'failed',
  'stopped',
  'done',
];

const COMPLETED_PREVIEW = 3;

function WorkRows({
  items,
  ...row
}: BotWorkDecisionEntry & {
  readonly items: readonly BotWorkItem[];
  readonly onSelect: (id: string) => void;
  readonly testIdPrefix: string;
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  if (!items.length)
    return (
      <div className="px-2">
        <EmptyStateRow
          title={copy.emptyTitle}
          testId={row.testIdPrefix + '-empty'}
        />
      </div>
    );
  const groups = new Map<WorkGroup, BotWorkItem[]>();
  for (const item of filterBotWork(items, 'all')) {
    const key = botWorkListedFirst(item, row.decisionWaits)
      ? 'attention'
      : item.status;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return (
    <>
      {WORK_GROUPS.flatMap((status) => {
        const group = groups.get(status);
        if (!group) return [];
        const label =
          status === 'attention'
            ? copy.attention
            : status === 'active'
              ? copy.filters.open
              : status === 'done'
                ? copy.filters.done
                : botWorkStatusView(status).word;
        const completed = status === 'done';
        const showMore = completed && group.length > COMPLETED_PREVIEW;
        const visible =
          showMore && !expanded ? group.slice(0, COMPLETED_PREVIEW) : group;
        return [
          <ActivityCardGroup key={status} trailing={group.length}>
            {label}
          </ActivityCardGroup>,
          ...visible.map((item) => (
            <WorkRow key={item.itemId} item={item} {...row} />
          )),
          showMore && (
            <ActivityCardShowMore
              key="show-completed"
              testId={row.testIdPrefix + '-completed'}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? 'Show less' : 'Show all completed'}
            </ActivityCardShowMore>
          ),
        ];
      })}
    </>
  );
}

export function botWorkSection(
  state: BotWorkPanelState,
  onSelect: (id: string) => void,
  onRetry: () => void,
  testIdPrefix: string,
  decisions: BotWorkDecisionEntry = {},
): ActivityCardRow | undefined {
  if (state.status === 'loading') return undefined;
  return {
    key: 'bot-work',
    label: copy.title,
    title: copy.title,
    group: 'work',
    block: 'work',
    icon: null,
    renderBody: () =>
      state.status === 'failed' ? (
        <>
          <ActivityCardText>{copy.loadFailed}</ActivityCardText>
          <ActivityCardShowMore onClick={onRetry}>
            Try again
          </ActivityCardShowMore>
        </>
      ) : (
        <WorkRows
          items={state.items}
          onSelect={onSelect}
          testIdPrefix={testIdPrefix}
          {...decisions}
        />
      ),
  };
}

export function BotActivityCard({
  header,
  work,
  onOpenBotsList,
}: {
  readonly header: ReactNode;
  readonly work: ActivityCardRow | undefined;
  readonly onOpenBotsList: () => void;
}): JSX.Element {
  const [expanded, setExpanded] = useState(
    () => new Set(['bot-work', 'actions']),
  );
  const [actionsFirst, setActionsFirst] = useState(false);
  const actions: ActivityCardRow = {
    key: 'actions',
    group: 'work',
    block: 'work',
    label: 'Actions',
    title: 'Actions',
    icon: null,
    renderBody: () => (
      <ActivityActionRow
        label={BOTS_COPY.openList}
        icon={<AppAdvisorIcon size={16} />}
        onClick={onOpenBotsList}
      />
    ),
  };
  return (
    <Surface
      as="section"
      variant="panel"
      aria-label="Activity"
      extent="parent"
      className="flex min-h-0 w-full flex-col"
    >
      <OverlayScrollArea className="min-h-0 flex-1">
        <ActivityCardView
          header={header}
          rows={
            work
              ? actionsFirst
                ? [actions, work]
                : [work, actions]
              : [actions]
          }
          expandedKeys={expanded}
          onToggleExpanded={(key) =>
            setExpanded((prev) => {
              const next = new Set(prev);
              if (!next.delete(key)) next.add(key);
              return next;
            })
          }
          onReorder={(from, to) => {
            if (from !== to) setActionsFirst((first) => !first);
          }}
        />
      </OverlayScrollArea>
    </Surface>
  );
}
