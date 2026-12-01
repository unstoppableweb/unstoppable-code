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
  /** A lifecycle request for this row (or its project) is in flight. */
  readonly busy: boolean;
  /** An item whose project is itself retained must wait for the project. */
  readonly restoreBlocked: boolean;
  /** Why restore waits, shown under it while it does. */
  readonly restoreBlockedReason: string;
  /** A further fact about the item's state, under its description. */
  readonly stateNote?: string;
  readonly onRestore: () => void;
  /** Archived → Delete (start retention); Deleted → Archive (keep). */
  readonly onToggleState: () => void;
  readonly onDeletePermanently: () => void;
  /**
   * A fixed date for sample rows. The skeleton also renders on the server, where
   * a locale-formatted date could differ from the browser's.
   */
  readonly sampleDate?: string;
}

function formatMs(ms: number): string {
  return formatDate(new Date(ms).toISOString());
}

/**
 * One retained cloud chat, project or repository worktree, on the shared
 * archived-row shell.
 * The lifecycle service keeps the original `archivedAtMs` when an item
 * switches between Archived and Deleted, so an Archived row shows when it
 * was first retained while a Deleted row shows the date it will be removed.
 */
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
