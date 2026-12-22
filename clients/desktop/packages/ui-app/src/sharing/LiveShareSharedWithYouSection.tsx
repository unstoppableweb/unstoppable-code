'use client';

import {
  ConfirmDialog,
  ControlButton,
  Dot,
  PresenceAvatar,
  RailSectionHeader,
  SIDEBAR_ROW_LEADING_SLOT_CLASSNAME,
  type ActionMenuItem,
} from '@canopy/ui-shared/components';
import { EyeOffIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import type { LiveShareSharedWithMeRow } from '@canopy/protocol/live-share';
import { useState, type JSX } from 'react';
import { ActivityCardRowMenu } from '../code/activity/ActivityCardRowMenu';
import { SHARED_WITH_YOU_SECTION_LABEL } from '../code/shell/sidebar/shared-with-you-label';

/** What removing a row from the sidebar came to (CAN-10738). */
export type LiveShareRemoveFromSidebarResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

export const LIVE_SHARE_REMOVE_FROM_SIDEBAR_LABEL = 'Remove from sidebar';

/**
 * The viewer's "Shared with you" sidebar section (CAN-10120, D9, D17;
 * CAN-10561): the live shares this person can watch. Each row leads with the
 * owner's avatar and online dot, then the entry's title as the owner sees it
 * on their row, over "Owner · worktree". A row stays while the owner is
 * offline, with a grey dot; the host opens the offline state. A row with
 * activity since the person last had it open, or an invite never opened,
 * shows the unread dot (CAN-10740). A removable row offers Remove from
 * sidebar in its right-click menu, confirmed first (CAN-10738).
 * Host-neutral and callback-driven.
 */
export function LiveShareSharedWithYouSection({
  rows,
  selectedGrantId,
  onOpen,
  onRemove,
  mentioned,
}: {
  readonly rows: readonly LiveShareSharedWithMeRow[];
  readonly selectedGrantId: string | null;
  readonly onOpen: (row: LiveShareSharedWithMeRow) => void;
  /** Removes a row from this person's sidebar; absent, rows have no menu. */
  readonly onRemove?: (
    row: LiveShareSharedWithMeRow,
  ) => Promise<LiveShareRemoveFromSidebarResult>;
  /**
   * Shares whose room mentioned this person in a chat they don't have
   * open (CAN-10563): the row is marked.
   */
  readonly mentioned?: ReadonlySet<string>;
}): JSX.Element | null {
  const [removing, setRemoving] = useState<LiveShareSharedWithMeRow | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (rows.length === 0 && removing === null) return null;
  const closeRemoving = (): void => {
    setRemoving(null);
    setError(null);
  };
  const menuItems = (row: LiveShareSharedWithMeRow): ActionMenuItem[] =>
    onRemove !== undefined && row.removable === true
      ? [
          {
            key: 'remove-from-sidebar',
            label: LIVE_SHARE_REMOVE_FROM_SIDEBAR_LABEL,
            icon: <EyeOffIcon />,
            testId: `live-share-shared-row-remove-${row.grantId}`,
            onSelect: (): void => {
              setError(null);
              setRemoving(row);
            },
          },
        ]
      : [];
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
            <ActivityCardRowMenu
              key={row.grantId}
              items={menuItems(row)}
              testId={`live-share-shared-row-menu-${row.grantId}`}
            >
              <ControlButton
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
                  {/* The cut around the dot keeps it clear of the photo on a
                    hovered or selected row (CAN-10560). */}
                  <PresenceAvatar
                    name={row.ownerName}
                    image={row.ownerImage}
                    size="sm"
                    presence={row.ownerOnline === true ? 'here' : 'away'}
                    presenceLabel={
                      row.ownerOnline === true
                        ? "Owner's computer is online"
                        : "Owner's computer is offline"
                    }
                  />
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
                        <span className={REPLAY_MASK_CLASS}>
                          {row.entryName}
                        </span>
                      </>
                    )}
                  </span>
                </span>
                {/* One dot, by priority: a mention, then something new
                    (CAN-10740), as an owned row's unread dot. */}
                {mentioned?.has(row.grantId) === true ? (
                  <Dot
                    tone="attention"
                    label="Mentioned you"
                    data-testid="live-share-shared-row-mentioned"
                  />
                ) : row.invited === true ? (
                  <Dot
                    tone="unread"
                    label="New"
                    data-testid="live-share-shared-row-new"
                  />
                ) : row.unread === true ? (
                  <Dot
                    tone="unread"
                    label="Unread"
                    data-testid="live-share-shared-row-unread"
                  />
                ) : null}
              </ControlButton>
            </ActivityCardRowMenu>
          );
        })}
      </div>
      {removing !== null && onRemove !== undefined ? (
        <ConfirmDialog
          title={
            <>
              Remove “
              <span className={REPLAY_MASK_CLASS}>{removing.title}</span>” from
              your sidebar?
            </>
          }
          message={
            <>
              It comes back only if{' '}
              <span className={REPLAY_BLOCK_CLASS}>{removing.ownerName}</span>{' '}
              invites you again.
            </>
          }
          confirmLabel={LIVE_SHARE_REMOVE_FROM_SIDEBAR_LABEL}
          busyLabel="Removing…"
          busy={busy}
          errorMessage={error}
          errorSource="live-share-remove-from-sidebar"
          dataTestId="live-share-remove-from-sidebar-confirm"
          onConfirm={(): void => {
            setBusy(true);
            setError(null);
            void onRemove(removing).then(
              (result) => {
                setBusy(false);
                if (result.ok) closeRemoving();
                else setError(result.message);
              },
              () => {
                setBusy(false);
                setError("Couldn't remove it from your sidebar. Try again.");
              },
            );
          }}
          onCancel={closeRemoving}
        />
      ) : null}
    </section>
  );
}
