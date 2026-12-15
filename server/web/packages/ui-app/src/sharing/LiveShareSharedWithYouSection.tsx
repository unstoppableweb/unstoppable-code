'use client';

import {
  ControlButton,
  Dot,
  RailSectionHeader,
  SIDEBAR_ROW_LEADING_SLOT_CLASSNAME,
  SIDEBAR_ROW_TRAILING_CELL_CLASSNAME,
} from '@canopy/ui-shared/components';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import type { LiveShareSharedWithMeRow } from '@canopy/protocol/live-share';
import type { JSX } from 'react';
import { SHARED_WITH_YOU_SECTION_LABEL } from '../code/shell/sidebar/shared-with-you-label';

/**
 * The viewer's "Shared with you" sidebar section (CAN-10120, D9, D17): the
 * live shares this person can watch, each with its owner and the owner's
 * online dot. A row stays while the owner is offline, with a grey dot; the
 * host opens the offline state. Host-neutral and callback-driven.
 */
export function LiveShareSharedWithYouSection({
  rows,
  selectedGrantId,
  onOpen,
}: {
  readonly rows: readonly LiveShareSharedWithMeRow[];
  readonly selectedGrantId: string | null;
  readonly onOpen: (row: LiveShareSharedWithMeRow) => void;
}): JSX.Element | null {
  if (rows.length === 0) return null;
  return (
    <section
      data-testid="live-share-shared-with-you"
      aria-labelledby="live-share-shared-with-you-heading"
      className="contents"
    >
      <RailSectionHeader
        kind="projects"
        label={SHARED_WITH_YOU_SECTION_LABEL}
        id="live-share-shared-with-you-heading"
      />
      <div className="flex flex-col">
        {rows.map((row) => {
          const selected = row.grantId === selectedGrantId;
          return (
            <ControlButton
              key={row.grantId}
              type="button"
              data-testid={`live-share-shared-row-${row.grantId}`}
              data-owner-online={
                row.ownerOnline === null ? 'unknown' : String(row.ownerOnline)
              }
              aria-current={selected ? 'page' : undefined}
              onClick={(): void => onOpen(row)}
              presentation="archived-container-item"
              appearance={{ rowSized: true, size: 'row', selected }}
            >
              <span className={SIDEBAR_ROW_LEADING_SLOT_CLASSNAME}>
                <Dot
                  tone={row.ownerOnline === true ? 'success' : 'pending'}
                  size="large"
                  label={
                    row.ownerOnline === true
                      ? "Owner's computer is online"
                      : "Owner's computer is offline"
                  }
                />
              </span>
              <span className={`min-w-0 flex-1 truncate ${REPLAY_MASK_CLASS}`}>
                {row.title}
              </span>
              <span
                className={`${SIDEBAR_ROW_TRAILING_CELL_CLASSNAME} ${REPLAY_BLOCK_CLASS}`}
              >
                {row.ownerName}
              </span>
            </ControlButton>
          );
        })}
      </div>
    </section>
  );
}
