'use client';

import { useState, type JSX, type ReactNode } from 'react';
import type { BotWorkCheckIns } from '@canopy/app-core';
import type { BotWorkItem } from '@canopy/protocol/canopy-core';
import {
  ActivityActionRow,
  ActivityCardItem,
  ActivityCardShowMore,
  ActivityCardText,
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
import { botWorkStatusView, filterBotWork } from './bot-work-model';

export type BotWorkPanelState =
  | { readonly status: 'loading' }
  | { readonly status: 'failed' }
  | {
      readonly status: 'ready';
      readonly items: readonly BotWorkItem[];
      readonly checkIns: BotWorkCheckIns;
    };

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

function WorkRows({
  open,
  closed,
  onSelect,
  testIdPrefix,
}: {
  readonly open: readonly BotWorkItem[];
  readonly closed: readonly BotWorkItem[];
  readonly onSelect: (id: string) => void;
  readonly testIdPrefix: string;
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const completed = closed.every((item) => item.status === 'done');
  const closedLabel = completed ? copy.completed : copy.closed;
  const row = (item: BotWorkItem): JSX.Element => {
    const status = botWorkStatusView(item.status);
    return (
      <ActivityActionRow
        key={item.itemId}
        testId={testIdPrefix + '-row-' + item.itemId}
        icon={
          <StatusGlyph state={status.glyph} label={status.word} size={14} />
        }
        label={<span className={REPLAY_BLOCK_CLASS}>{item.title}</span>}
        onClick={() => onSelect(item.itemId)}
      />
    );
  };
  return (
    <>
      {open.map(row)}
      {closed.length > 0 && (
        <ActivityCardShowMore
          testId={testIdPrefix + '-completed'}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? closedLabel.hide : closedLabel.show} {closed.length}
        </ActivityCardShowMore>
      )}
      {expanded && closed.map(row)}
    </>
  );
}

export function botWorkSection(
  state: BotWorkPanelState,
  onSelect: (id: string) => void,
  onRetry: () => void,
  testIdPrefix: string,
): ActivityCardRow | undefined {
  if (
    state.status === 'loading' ||
    (state.status === 'ready' && !state.items.length)
  )
    return undefined;
  const items = state.status === 'ready' ? state.items : [];
  const open = filterBotWork(items, 'open').sort(
    (a, b) =>
      Number(b.status === 'needs_you') - Number(a.status === 'needs_you'),
  );
  const closed = filterBotWork(items, 'done');
  return {
    key: 'bot-work',
    label: copy.title,
    title: copy.title,
    group: 'work',
    block: 'work',
    icon: null,
    value: open.length ? String(open.length) + ' open' : null,
    renderBody: () =>
      state.status === 'failed' ? (
        <>
          <ActivityCardText>Couldn't load this Bot's work.</ActivityCardText>
          <ActivityCardShowMore onClick={onRetry}>
            Try again
          </ActivityCardShowMore>
        </>
      ) : (
        <WorkRows
          open={open}
          closed={closed}
          onSelect={onSelect}
          testIdPrefix={testIdPrefix}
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
