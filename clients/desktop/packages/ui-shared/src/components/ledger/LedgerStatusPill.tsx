import type { JSX } from 'react';
import type { LedgerStatus } from '@canopy/protocol/canopy-core';
import {
  CheckIcon,
  FailedIcon,
  InfoIcon,
  PauseIcon,
  RaisedHandIcon,
  type AppIcon,
} from '../../icons/AppIcons';
import { LEDGER_STATUS_LABELS } from '../../lib/ledger-display';
import { ledgerStatusPillClassName } from '../../primitives/control-button-shared';
export { ledgerStatusPillClassName } from '../../primitives/control-button-shared';
import { StatusGlyph } from '../../primitives/StatusGlyph';

const STATUS_ICONS: Readonly<
  Record<Exclude<LedgerStatus, 'TODO' | 'IN_PROGRESS'>, AppIcon>
> = {
  COMPLETED: CheckIcon,
  FAILED: FailedIcon,
  BLOCKED: PauseIcon,
  NEEDS_REVIEW: RaisedHandIcon,
  INFO: InfoIcon,
};

export interface LedgerStatusGlyphProps {
  readonly status: LedgerStatus;
}

export function LedgerStatusGlyph({
  status,
}: LedgerStatusGlyphProps): JSX.Element {
  if (status === 'TODO' || status === 'IN_PROGRESS') {
    return (
      <span
        data-testid="ledger-status-glyph"
        data-status={status}
        className="inline-flex"
      >
        <StatusGlyph
          state={status === 'TODO' ? 'queued' : 'running'}
          size={12}
        />
      </span>
    );
  }
  const Icon = STATUS_ICONS[status];
  return (
    <Icon
      size="sm"
      aria-hidden="true"
      data-testid="ledger-status-glyph"
      data-status={status}
      className="shrink-0"
    />
  );
}

export interface LedgerStatusPillProps {
  readonly status: LedgerStatus;
  readonly 'data-testid'?: string;
}

export function LedgerStatusPill({
  status,
  'data-testid': testId,
}: LedgerStatusPillProps): JSX.Element {
  return (
    <span
      data-testid={testId}
      data-status={status}
      className={ledgerStatusPillClassName(status)}
    >
      <LedgerStatusGlyph status={status} />
      {LEDGER_STATUS_LABELS[status]}
    </span>
  );
}
