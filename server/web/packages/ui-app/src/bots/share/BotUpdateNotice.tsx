'use client';

import type { JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/primitives/Notice';
import { BOT_SHARE_COPY } from '../bots-copy';

export interface BotUpdateNoticeProps {
  readonly onReview: () => void;
  /** Hides the notice until the creator shares another version. */
  readonly onNotNow: () => void;
}

/**
 * A Bot added from a share whose creator shared a newer version
 * (CAN-9529): its page offers to review the update or to skip this one.
 */
export function BotUpdateNotice({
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
      {BOT_SHARE_COPY.updateAvailable}
    </Notice>
  );
}
