import type { ReactNode } from 'react';
import type { LedgerViewEntry } from '@canopy/protocol/ledger-view';
import type { LedgerSourceAction } from '../../lib/ledger-display';

export type LedgerDensity = 'page' | 'panel';

export interface LedgerEntrySlots {
  readonly statusControl?: ReactNode;
  readonly ownerControl?: ReactNode;
  readonly sourceAction?: LedgerSourceAction | null;
  readonly onOpenSource?: () => void;
  readonly onAddCorrection?: () => void;
  readonly addCorrectionLabel?: string;
  readonly addCorrectionDisabledReason?: string | null;
  readonly readOnlyNote?: ReactNode;
}

export interface LedgerOpenEntry {
  readonly entryId: string;
  readonly view: LedgerViewEntry | null;
  readonly readState?: ReactNode;
  readonly notice?: ReactNode;
  readonly closedExplanation?: ReactNode;
  readonly openError?: string | null;
  readonly onLoadMoreHistory?: () => void;
  readonly loadingMoreHistory?: boolean;
}
