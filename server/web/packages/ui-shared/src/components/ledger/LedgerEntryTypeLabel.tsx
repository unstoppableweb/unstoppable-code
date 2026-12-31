'use client';

import type { JSX } from 'react';
import type { LedgerEntryType } from '@canopy/protocol/canopy-core';
import { LedgerEntryTypeIcon } from '../../icons/LedgerEntryTypeIcon';
import { LEDGER_ENTRY_TYPE_LABELS } from '../../lib/ledger-display';
import { DisplayAvatar } from '../../primitives/DisplayAvatar';
import { HoverCard } from '../../primitives/HoverCard';
import {
  LEDGER_DISPLAY_AVATAR_SIZE,
  type LedgerActorAvatarSize,
} from './LedgerActorAvatar';

export interface LedgerEntryTypeLabelProps {
  readonly type: LedgerEntryType;
  readonly icon?: boolean;
}

export function LedgerEntryTypeLabel({
  type,
  icon = true,
}: LedgerEntryTypeLabelProps): JSX.Element {
  return (
    <span
      data-testid="ledger-entry-type"
      data-type={type}
      className="inline-flex min-w-0 items-center gap-1"
    >
      {icon && <LedgerEntryTypeIcon type={type} />}
      <span className="truncate">{LEDGER_ENTRY_TYPE_LABELS[type]}</span>
    </span>
  );
}

export interface LedgerEntryTypeAvatarProps {
  readonly type: LedgerEntryType;
  readonly size: LedgerActorAvatarSize;
}

export function LedgerEntryTypeAvatar({
  type,
  size,
}: LedgerEntryTypeAvatarProps): JSX.Element {
  const label = LEDGER_ENTRY_TYPE_LABELS[type];
  const avatarSize = LEDGER_DISPLAY_AVATAR_SIZE[size];
  return (
    <HoverCard
      content={label}
      deferUntilInteraction
      dataTestId="ledger-entry-type-tooltip"
    >
      <DisplayAvatar
        name={label}
        alt={label}
        size={avatarSize}
        testId="ledger-entry-type-avatar"
        data-type={type}
        glyph={<LedgerEntryTypeIcon type={type} size="sm" />}
      />
    </HoverCard>
  );
}
