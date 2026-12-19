'use client';

import {
  ControlButton,
  DisplayAvatar,
  Dot,
  RailSectionHeader,
  SIDEBAR_ROW_LEADING_SLOT_CLASSNAME,
} from '@canopy/ui-shared/components';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import type { LiveShareSharedWithMeRow } from '@canopy/protocol/live-share';
import type { JSX } from 'react';
import { SHARED_WITH_YOU_SECTION_LABEL } from '../code/shell/sidebar/shared-with-you-label';

/**
 * The viewer's "Shared with you" sidebar section (CAN-10120, D9, D17;
 * CAN-10561): the live shares this person can watch. Each row leads with the
 * owner's avatar and online dot, then the entry's title as the owner sees it
 * on their row, over "Owner · worktree". A row stays while the owner is
 * offline, with a grey dot; the host opens the offline state. Host-neutral
 * and callback-driven.
 */
export function LiveShareSharedWithYouSection({
  rows,
  selectedGrantId,
  onOpen,
  mentioned,
}: {
  readonly rows: readonly LiveShareSharedWithMeRow[];
  readonly selectedGrantId: string | null;
  readonly onOpen: (row: LiveShareSharedWithMeRow) => void;
  /**
   * Shares whose room mentioned this person in a chat they don't have
   * open (CAN-10563): the row is marked.
   */
  readonly mentioned?: ReadonlySet<string>;
}): JSX.Element | null {
  if (rows.length === 0) return null;
  return (
    <section
      data-testid="live-share-shared-with-you"
      aria-labelledby="live-share-shared-with-you-heading"
      className="contents"
      data-sidebar-flow-section=""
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
              appearance={{
                rowSized: true,
                size: 'item',
                selected,
                twoLine: true,
              }}
            >
              <span className={SIDEBAR_ROW_LEADING_SLOT_CLASSNAME}>
                <span className="relative inline-flex">
                  <DisplayAvatar
                    name={row.ownerName}
                    image={row.ownerImage}
                    size="xs"
                  />
                  <Dot
                    tone={row.ownerOnline === true ? 'success' : 'pending'}
                    className="absolute -bottom-0.5 -right-0.5"
                    label={
                      row.ownerOnline === true
                        ? "Owner's computer is online"
                        : "Owner's computer is offline"
                    }
                  />
                </span>
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span
                  className={`truncate ${REPLAY_MASK_CLASS}`}
                  data-testid="live-share-shared-row-title"
                >
                  {row.title}
                </span>
                <span
                  className="truncate text-3xs leading-4 fg-tertiary"
                  data-testid="live-share-shared-row-detail"
                >
                  <span className={REPLAY_BLOCK_CLASS}>{row.ownerName}</span>
                  {row.entryName !== undefined && row.entryName !== '' && (
                    <>
                      {' · '}
                      <span className={REPLAY_MASK_CLASS}>{row.entryName}</span>
                    </>
                  )}
                </span>
              </span>
              {mentioned?.has(row.grantId) === true && (
                <Dot
                  tone="attention"
                  label="Mentioned you"
                  data-testid="live-share-shared-row-mentioned"
                />
              )}
            </ControlButton>
          );
        })}
      </div>
    </section>
  );
}
