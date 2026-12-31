import type { JSX } from 'react';
import type { LedgerEntryType } from '@canopy/protocol/canopy-core';
import {
  EyeIcon,
  PlayCircleIcon,
  SplitPrIcon,
  SummaryIcon,
  TargetIcon,
  TaskIcon,
  type AppIcon,
} from './AppIcons';
import { DEFAULT_ICON_SIZE, type IconSize } from './icon-size';

const LEDGER_ENTRY_TYPE_ICONS: Readonly<Record<LedgerEntryType, AppIcon>> = {
  TASK: TaskIcon,
  ACTION: PlayCircleIcon,
  DECISION: SplitPrIcon,
  OBSERVATION: EyeIcon,
  SUMMARY: SummaryIcon,
  OPERATION: TargetIcon,
};

export interface LedgerEntryTypeIconProps {
  readonly type: LedgerEntryType;
  readonly size?: IconSize;
}

export function LedgerEntryTypeIcon({
  type,
  size = DEFAULT_ICON_SIZE,
}: LedgerEntryTypeIconProps): JSX.Element {
  const Icon = LEDGER_ENTRY_TYPE_ICONS[type];
  return (
    <Icon
      size={size}
      aria-hidden="true"
      data-testid="ledger-entry-type-icon"
      data-type={type}
      className="shrink-0"
    />
  );
}
