'use client';

import { memo, type JSX, type ReactElement } from 'react';
import { visibleMessageParts } from '@canopy/agent-transcript';
import { AppAdvisorWatcherIcon } from '../../icons';
import type { ChatWatcherFiredInfo } from '@canopy/protocol/remote-control/shell';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '../../lib/replay-privacy';
import {
  HoverCard,
  type HoverCardTriggerProps,
} from '../../primitives/HoverCard';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';
import { parseBotTriggerWatcherKind } from '@canopy/protocol/bots/bot-triggers';
import { BOT_CHECK_IN_WATCHER_KIND } from '@canopy/protocol/canopy-core';
import {
  BOT_TRIGGER_SOURCE_ICONS,
  BOT_TRIGGER_SOURCE_NAMES,
} from './BotTriggerEventRow';

interface WatcherFiredTitleProps {
  watcherFired: ChatWatcherFiredInfo;
  layout?: 'block' | 'inline';
}

export const WatcherFiredTitle = memo(function WatcherFiredTitle({
  watcherFired,
  layout = 'block',
}: WatcherFiredTitleProps): JSX.Element {
  const inline = layout === 'inline';
  const combinedWatchers = watcherFired.combinedWatchers;
  const trigger = combinedWatchers?.length
    ? null
    : parseBotTriggerWatcherKind(watcherFired.kind);
  const title = combinedWatchers?.length
    ? watcherFired.kind
    : trigger !== null
      ? `${BOT_TRIGGER_SOURCE_NAMES[trigger.source]} event${trigger.caughtUp ? ' (caught up)' : ''}`
      : watcherFired.kind === BOT_CHECK_IN_WATCHER_KIND
        ? BOT_CHECK_IN_WATCHER_KIND
        : `${watcherFired.kind} watcher has fired`;
  const Glyph =
    trigger === null
      ? AppAdvisorWatcherIcon
      : BOT_TRIGGER_SOURCE_ICONS[trigger.source];
  const titleRow = (
    <span
      data-testid="watcher-fired-title"
      tabIndex={combinedWatchers?.length ? 0 : undefined}
      role={combinedWatchers?.length ? 'button' : undefined}
      className={`${
        inline
          ? `flex min-w-0 items-center gap-1.5 ${CHAT_META_TEXT_CLASS}`
          : `pb-1 flex items-center gap-1.5 ${CHAT_META_TEXT_CLASS}`
      }${combinedWatchers?.length ? ' cursor-help' : ''}`}
    >
      <Glyph size="sm" className="shrink-0" />
      <span
        className={inline ? `truncate ${REPLAY_MASK_CLASS}` : REPLAY_MASK_CLASS}
      >
        {title}
      </span>
    </span>
  );

  if (!combinedWatchers?.length) return titleRow;

  return (
    <CombinedWatchersTooltip combinedWatchers={combinedWatchers}>
      {titleRow}
    </CombinedWatchersTooltip>
  );
});

export function CombinedWatchersTooltip({
  combinedWatchers,
  children,
}: {
  readonly combinedWatchers: NonNullable<
    ChatWatcherFiredInfo['combinedWatchers']
  >;
  readonly children: ReactElement<HoverCardTriggerProps>;
}): JSX.Element {
  return (
    <HoverCard
      interactive
      dataTestId="watcher-fired-tooltip"
      surfaceClassName="w-[min(360px,calc(100vw-16px))]"
      surfacePadding="card"
      content={
        <div
          role="region"
          aria-label="Combined watcher details"
          data-rich-tooltip-autofocus
          tabIndex={0}
          className="max-h-48 grid grid-cols-1 content-start gap-2 overflow-y-auto overscroll-contain rounded-sm pr-1 focus-ring"
        >
          {combinedWatchers.map((watcher, index) => (
            <div
              key={`${watcher.kind}-${index}`}
              className="border-b line-base pb-2 last:border-b-0 last:pb-0"
            >
              <div className={`font-medium fg-info ${REPLAY_MASK_CLASS}`}>
                {watcher.kind} watcher has fired
              </div>
              <div
                className={`${REPLAY_BLOCK_CLASS} mt-0.5 whitespace-pre-wrap break-words fg-secondary`}
              >
                {watcher.text}
              </div>
            </div>
          ))}
        </div>
      }
    >
      {children}
    </HoverCard>
  );
}

export interface WatcherFiredPresentation {
  readonly text: string;
  readonly title?: JSX.Element;
  readonly variant: 'info' | 'default';
}

export function watcherFiredPresentation(
  text: string,
  layout: 'block' | 'inline' = 'block',
  watcherFired?: ChatWatcherFiredInfo,
): WatcherFiredPresentation | undefined {
  const parts = visibleMessageParts(text);
  if (parts.some((part) => part.kind === 'steering_request')) return undefined;
  const watcher = parts.find((part) => part.kind === 'watcher');
  if (watcherFired === undefined && watcher?.kind !== 'watcher') {
    return undefined;
  }
  const notice = parts
    .flatMap((part) => (part.kind === 'text' ? [part.text] : []))
    .join('\n\n');
  const shown =
    notice.length > 0
      ? notice
      : watcher?.kind === 'watcher'
        ? watcher.text
        : text;
  if (watcherFired === undefined) return { text: shown, variant: 'default' };
  return {
    text: shown,
    title: <WatcherFiredTitle watcherFired={watcherFired} layout={layout} />,
    variant: 'info',
  };
}
