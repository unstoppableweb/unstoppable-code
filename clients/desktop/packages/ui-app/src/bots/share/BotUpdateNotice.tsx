'use client';

import type { JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/primitives/Notice';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { BOT_SHARE_COPY } from '../bots-copy';

export interface BotUpdateNoticeProps {
  readonly name: string;
  readonly onReview: () => void;
  readonly onNotNow: () => void;
}

export function BotUpdateNotice({
  name,
  onReview,
  onNotNow,
}: BotUpdateNoticeProps): JSX.Element {
  return (
    <Notice
      intent="neutral"
      data-testid="bot-update-notice"
      actions={
        <>
          <NoticeButton
            variant="secondary"
            onClick={onNotNow}
            data-testid="bot-update-not-now"
          >
            {BOT_SHARE_COPY.notNow}
          </NoticeButton>
          <NoticeButton
            variant="primary"
            onClick={onReview}
            data-testid="bot-update-review"
          >
            {BOT_SHARE_COPY.reviewUpdate}
          </NoticeButton>
        </>
      }
    >
      <span className="flex flex-col">
        <span
          className={`${REPLAY_MASK_CLASS} font-medium`}
          data-testid="bot-update-notice-title"
        >
          {BOT_SHARE_COPY.newVersion(name)}
        </span>
        <span className="fg-secondary">{BOT_SHARE_COPY.newVersionDetail}</span>
      </span>
    </Notice>
  );
}

export interface BotUpdatesStoppedNoticeProps {
  readonly name: string;
  readonly onDismiss: () => void;
}

export function BotUpdatesStoppedNotice({
  name,
  onDismiss,
}: BotUpdatesStoppedNoticeProps): JSX.Element {
  return (
    <Notice
      intent="neutral"
      data-testid="bot-updates-stopped-notice"
      actions={
        <NoticeButton
          variant="secondary"
          onClick={onDismiss}
          data-testid="bot-updates-stopped-dismiss"
        >
          {BOT_SHARE_COPY.ok}
        </NoticeButton>
      }
    >
      <span className={REPLAY_MASK_CLASS}>
        {BOT_SHARE_COPY.noUpdates(name)}
      </span>
    </Notice>
  );
}
