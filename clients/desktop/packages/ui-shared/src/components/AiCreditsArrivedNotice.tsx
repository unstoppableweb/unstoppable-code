'use client';

import type { JSX } from 'react';
import {
  AI_CREDITS_ARRIVAL_COPY,
  aiCreditsArrivalTitle,
  type AiCreditsArrivalEvidence,
} from './aiCreditsArrival';
import { Notice, type NoticeProps } from '../primitives/Notice';

export interface AiCreditsArrivedNoticeProps
  extends
    Omit<NoticeProps, 'title' | 'intent' | 'role'>,
    AiCreditsArrivalEvidence {
  readonly 'data-testid'?: string;
}

export function AiCreditsArrivedNotice({
  addedCredits,
  balanceCredits,
  dismissLabel = AI_CREDITS_ARRIVAL_COPY.dismiss,
  children,
  ...props
}: AiCreditsArrivedNoticeProps): JSX.Element {
  return (
    <Notice
      {...props}
      intent="positive"
      role="status"
      liveRegionScope="content"
      dismissLabel={dismissLabel}
      title={aiCreditsArrivalTitle({ addedCredits, balanceCredits })}
    >
      {children}
    </Notice>
  );
}
