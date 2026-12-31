'use client';

import type { JSX, ReactNode } from 'react';
import { Notice } from '@canopy/ui-shared/components';

export function sharedPipelineNoticeText(count: number): string | undefined {
  return count >= 2
    ? `Used by ${String(count)} workflows. Changes apply to all of them.`
    : undefined;
}

export interface SharedPipelineNoticeProps {
  readonly count: number;
  readonly action?: ReactNode;
  readonly actionNote?: string;
  readonly className?: string;
}

export function SharedPipelineNotice({
  count,
  action,
  actionNote,
  className,
}: SharedPipelineNoticeProps): JSX.Element | null {
  const text = sharedPipelineNoticeText(count);
  if (text === undefined) return null;
  return (
    <Notice
      intent="neutral"
      {...(action !== undefined ? { actions: action } : {})}
      {...(className !== undefined ? { className } : {})}
      data-testid="pipeline-editor-shared-notice"
    >
      {actionNote !== undefined ? `${text} ${actionNote}` : text}
    </Notice>
  );
}
