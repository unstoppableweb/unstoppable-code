import type { JSX } from 'react';
import { TimeslotIcon } from '../icons/AppIcons';
import { Notice, type NoticeProps } from '../primitives/Notice';

export interface UsageLimitNoticeProps extends Omit<
  NoticeProps,
  'title' | 'intent'
> {
  readonly provider: 'claude' | 'codex';
  readonly 'data-testid'?: string;
  readonly purchaseStep?: { readonly title: string; readonly failed: boolean };
}

export function UsageLimitNotice({
  provider,
  children,
  dismissLabel = 'Dismiss usage limit notice',
  purchaseStep,
  ...props
}: UsageLimitNoticeProps): JSX.Element {
  const title = `${provider === 'codex' ? 'Codex' : 'Claude'} usage limit reached`;
  const waiting = purchaseStep !== undefined && !purchaseStep.failed;
  return (
    <Notice
      {...props}
      intent={waiting ? 'neutral' : 'attention'}
      {...(waiting
        ? { icon: <TimeslotIcon size={16} aria-hidden="true" /> }
        : {})}
      title={purchaseStep?.title ?? title}
      dismissLabel={dismissLabel}
    >
      {children}
    </Notice>
  );
}
