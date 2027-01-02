import type { JSX, ReactNode } from 'react';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { UsageRow } from './UsageGroup';

export function ProviderUsageAccountRow({
  accountLabel,
  statusLabel,
  title = 'Account',
  testId,
  children,
}: {
  accountLabel: string | null;
  statusLabel: string;
  title?: string;
  testId?: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <UsageRow
      title={title}
      testId={testId}
      detail={
        accountLabel === null ? (
          statusLabel
        ) : (
          <span className={REPLAY_BLOCK_CLASS}>{accountLabel}</span>
        )
      }
      trailing={children}
      trailingKind="action"
    />
  );
}
