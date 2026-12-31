'use client';

import type { JSX } from 'react';
import {
  ArchivedOverviewRow,
  ArchivedRowActionsMenu,
} from '@canopy/ui-shared/components';
import {
  formatDate,
  getArchivedContainerStateDescription,
  getArchivedContainerStateLabel,
  type ArchivedContainerState,
} from '@canopy/ui-shared/lib';

export interface CloudArchivedRowItem {
  readonly externalId: string;
  readonly title: string;
  readonly state: ArchivedContainerState;
  readonly archivedAtMs: number;
  readonly expiresAtMs: number | null;
}

export interface CloudArchivedRowProps {
  readonly item: CloudArchivedRowItem;
  readonly busy: boolean;
  readonly restoreBlocked: boolean;
  readonly restoreBlockedReason: string;
  readonly stateNote?: string;
  readonly onRestore: () => void;
  readonly onToggleState: () => void;
  readonly onDeletePermanently: () => void;
  readonly sampleDate?: string;
}

function formatMs(ms: number): string {
  return formatDate(new Date(ms).toISOString());
}

export function CloudArchivedRow({
  item,
  busy,
  restoreBlocked,
  restoreBlockedReason,
  stateNote,
  onRestore,
  onToggleState,
  onDeletePermanently,
  sampleDate,
}: CloudArchivedRowProps): JSX.Element {
  const archived = item.state === 'archived';
  const stateLabel = getArchivedContainerStateLabel(item.state);
  const removedOn = item.expiresAtMs === null ? '' : formatMs(item.expiresAtMs);
  const date =
    sampleDate ?? (archived ? formatMs(item.archivedAtMs) : removedOn);
  return (
    <ArchivedOverviewRow
      state={item.state}
      title={item.title}
      busy={busy}
      stateTooltipTestId={`cloud-archived-state-tooltip-${item.externalId}`}
      stateTestId={`cloud-archived-state-${item.externalId}`}
      stateTooltip={
        <div className="flex flex-col gap-1">
          <div className="font-medium fg-primary">{stateLabel}</div>
          <span className="fg-secondary">
            {getArchivedContainerStateDescription(item.state, removedOn)}
            {stateNote === undefined ? null : ` ${stateNote}`}
          </span>
        </div>
      }
      date={date}
      dateTooltip={archived ? `Archived ${date}` : `Removed on ${date}`}
      testId={`cloud-archived-row-${item.externalId}`}
      actions={
        <ArchivedRowActionsMenu
          itemName={item.title}
          archived={archived}
          busy={busy}
          {...(restoreBlocked ? { restoreBlockedReason } : {})}
          onRestore={onRestore}
          onToggleState={onToggleState}
          onDeletePermanently={onDeletePermanently}
          testIdPrefix={`cloud-archived-${item.externalId}`}
        />
      }
    />
  );
}
