'use client';

import type { JSX } from 'react';
import type { BotModeStepBlock } from '@canopy/protocol/bots/bot-mode-step-block';
import { Disclosure, Notice, NoticeButton } from '@canopy/ui-shared/components';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import {
  botModeBlockCanReview,
  botModeBlockReason,
  botModeBlockTitle,
} from './bot-mode-block-copy';

export interface BotModeBlockNoticeProps {
  readonly block: BotModeStepBlock;
  readonly botName: string | null;
  readonly details?: string;
  readonly onReview?: () => void;
  readonly testId?: string;
}

export function BotModeBlockNotice({
  block,
  botName,
  details,
  onReview,
  testId = 'bot-mode-block-notice',
}: BotModeBlockNoticeProps): JSX.Element {
  const reviewable = onReview !== undefined && botModeBlockCanReview(block);
  return (
    <Notice
      intent="attention"
      title={botModeBlockTitle(block)}
      data-testid={testId}
      actions={
        reviewable ? (
          <NoticeButton
            variant="primary"
            onClick={onReview}
            data-testid={`${testId}-review`}
          >
            Review Bot mode
          </NoticeButton>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-1.5">
        <span className={`block ${REPLAY_MASK_CLASS}`}>
          {botModeBlockReason({ botName, block })}
        </span>
        <span className="block fg-tertiary">
          After a change, Try again runs this step and the ones after it. Steps
          that already ran are kept.
        </span>
        {details === undefined || details.length === 0 ? null : (
          <Disclosure label="Details" dataTestId={`${testId}-details`}>
            <span
              className={`${REPLAY_BLOCK_CLASS} whitespace-pre-wrap break-words font-mono text-2xs`}
            >
              {details}
            </span>
          </Disclosure>
        )}
      </div>
    </Notice>
  );
}
