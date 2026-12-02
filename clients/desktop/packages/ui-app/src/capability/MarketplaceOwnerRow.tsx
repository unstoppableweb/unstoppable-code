'use client';

import {
  useEffect,
  useLayoutEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  Button,
  ComponentSection,
  CopyLinkButton,
  DataTableBody,
  DataTableCell,
  DataTableFrame,
  DataTableHead,
  DataTableHeaderCell,
  DataTableRow,
  DialogModal,
  ErrorBanner,
  ShareAudienceLabel,
  Stack,
} from '@canopy/ui-shared/components';
import { formatMonthDay } from '@canopy/ui-shared/lib/billing-format';
import type { SharedByYouRow } from '../sharing/sharedByYouRow';
import {
  copyMarketplaceLink,
  marketplaceLinkCopiedNotice,
  type SharedLinkKind,
} from '../sharing/marketplaceShareLink';
import { RemovePublicLinkConfirmDialog } from '../sharing/RemovePublicLinkConfirmDialog';
import { useMarketplaceUnshare } from './MarketplaceUnshareAction';

interface MarketplaceOwnerRowProps {
  kind: SharedLinkKind;
  name: string;
  row: SharedByYouRow | null;
  onUnshared: (mode: 'delete' | 'revoke') => void;
  presentation?: 'inline' | 'dialog';
}

export function MarketplaceOwnerRow({
  row,
  presentation = 'inline',
  ...props
}: MarketplaceOwnerRowProps): JSX.Element | null {
  if (!row) return null;
  return presentation === 'dialog' ? (
    <OwnerRow {...props} row={row} inDialog />
  ) : (
    <OwnerRow key={row.identity} {...props} row={row} />
  );
}

function MarketplaceOwnerDialog({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      {/* Sharing management is available from every workflow tab. */}
      <Button
        ref={trigger}
        variant="secondary"
        size="compact"
        aria-haspopup="dialog"
        data-testid="manage-sharing"
        onClick={() => setOpen(true)}
      >
        Manage sharing
      </Button>
      {open && (
        <DialogModal
          title="Shared by you"
          maxWidth="3xl"
          trapFocus
          restoreFocusRef={trigger}
          onClose={() => setOpen(false)}
        >
          {children}
        </DialogModal>
      )}
    </>
  );
}

function OwnerRow({
  kind,
  name,
  row,
  onUnshared,
  inDialog = false,
}: {
  kind: SharedLinkKind;
  name: string;
  row: SharedByYouRow;
  onUnshared: (mode: 'delete' | 'revoke') => void;
  inDialog?: boolean;
}): JSX.Element {
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [removedIdentity, setRemovedIdentity] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const removed = removedIdentity === row.identity;
  const inFlight = useRef(false);
  const active = useRef(true);
  const current = useRef(row);
  useLayoutEffect(() => {
    current.current = row;
  }, [row]);
  useEffect(() => {
    active.current = true;
    return (): void => {
      active.current = false;
    };
  }, []);
  const surface = useRef<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const reasonId = useId();
  const unshare = useMarketplaceUnshare({
    kind,
    name,
    dataTestId: 'shared-by-you-unshare',
    ownerName: row.name,
    onUnshare: async () => {
      if (inFlight.current || !current.current.action.available)
        throw new Error('Sharing access changed. Refresh and try again.');
      inFlight.current = true;
      try {
        await current.current.action.run();
      } finally {
        inFlight.current = false;
      }
    },
    onUnshared: (): void => {
      if (active.current) onUnshared('delete');
    },
    restoreFocusRef: trigger,
  });
  const revoke = async (): Promise<void> => {
    const { action, identity } = current.current;
    if (inFlight.current || !action.available) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await action.run();
      if (active.current) {
        setRemovedIdentity(identity);
        setRemoving(false);
        try {
          onUnshared('revoke');
        } catch {
          /* A confirmed removal remains successful. */
        }
      }
    } catch {
      if (active.current)
        setError('Couldn’t remove the public link. Try again.');
    } finally {
      inFlight.current = false;
      if (active.current) setBusy(false);
    }
  };
  const refresh = async (): Promise<void> => {
    if (
      inFlight.current ||
      unshare.disabled ||
      !current.current.refresh?.available
    )
      return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await current.current.refresh.run();
    } catch {
      if (active.current)
        setError('Couldn’t update the public link. Refresh and try again.');
    } finally {
      inFlight.current = false;
      if (active.current) setBusy(false);
    }
  };
  const copy = row.copy;
  const unavailableReason = !row.action.available && (
    <span id={reasonId} className="text-xs fg-tertiary">
      {row.action.reason}
    </span>
  );
  const content = (
    <>
      <DataTableFrame
        caption="Shared by you"
        layout="fixed"
        minWidth={inDialog ? '36rem' : undefined}
      >
        <DataTableHead>
          <DataTableHeaderCell width="34%">Shared with</DataTableHeaderCell>
          <DataTableHeaderCell width="18%">Access</DataTableHeaderCell>
          <DataTableHeaderCell width="16%">Since</DataTableHeaderCell>
          <DataTableHeaderCell align="right">Actions</DataTableHeaderCell>
        </DataTableHead>
        <DataTableBody>
          <DataTableRow
            data-testid="shared-by-you-row"
            data-access={row.audience}
          >
            <DataTableCell tone="primary" replay="mask" overflow="truncate">
              {row.name}
            </DataTableCell>
            <DataTableCell>
              <ShareAudienceLabel audience={row.audience} />
            </DataTableCell>
            <DataTableCell>
              {row.sinceIso ? formatMonthDay(row.sinceIso) : ''}
            </DataTableCell>
            <DataTableCell align="right" overflow="wrap">
              <div className="flex items-center justify-end gap-3">
                {copy && (
                  <CopyLinkButton
                    key={`${copy.link}:${marketplaceLinkCopiedNotice(copy.access)}`}
                    url={copy.link}
                    dataTestId="shared-by-you-copy-link"
                    write={() => {
                      const copySurface = surface.current;
                      return copyMarketplaceLink(
                        copy.link,
                        copy.access,
                        copy.port,
                        () =>
                          active.current &&
                          surface.current === copySurface &&
                          current.current.identity === row.identity &&
                          current.current.copy?.link === copy.link &&
                          JSON.stringify(current.current.copy?.access) ===
                            JSON.stringify(copy.access),
                      );
                    }}
                  />
                )}
                {!inDialog && unavailableReason}
                <Button
                  ref={trigger}
                  size="compact"
                  variant="ghost-destructive"
                  data-testid="shared-by-you-unshare"
                  disabled={
                    !row.action.available || busy || removed || unshare.disabled
                  }
                  aria-describedby={row.action.available ? undefined : reasonId}
                  onClick={() =>
                    row.mode === 'delete' ? unshare.open() : setRemoving(true)
                  }
                >
                  Unshare
                </Button>
              </div>
            </DataTableCell>
          </DataTableRow>
          {row.audience === 'public' && (
            <DataTableRow>
              <DataTableCell colSpan={4} overflow="wrap">
                <div
                  className="flex items-center gap-3 text-xs fg-secondary"
                  data-testid="shared-by-you-public-version"
                >
                  <span>
                    {row.publicLinkPinnedAt
                      ? `Public link shows the version from ${formatMonthDay(row.publicLinkPinnedAt)}`
                      : 'Public link shows a pinned version.'}
                  </span>
                  {row.refresh?.available && (
                    <Button
                      data-testid="shared-by-you-public-update"
                      size="compact"
                      variant="ghost"
                      disabled={busy || removed || unshare.disabled}
                      onClick={() => void refresh()}
                    >
                      Update
                    </Button>
                  )}
                </div>
              </DataTableCell>
            </DataTableRow>
          )}
        </DataTableBody>
      </DataTableFrame>
      {inDialog && unavailableReason}
      <ErrorBanner
        errorSource="owner-row-removing"
        error={removing ? null : error}
      />
      {row.mode === 'delete' && unshare.dialog}
      {removing && (
        <RemovePublicLinkConfirmDialog
          testIdPrefix="shared-by-you"
          trapFocus
          restoreFocusRef={trigger}
          busy={busy}
          onCancel={() => {
            if (!inFlight.current) {
              setRemoving(false);
              setError(null);
            }
          }}
          onConfirm={() => void revoke()}
          errorMessage={error}
        />
      )}
    </>
  );
  return inDialog ? (
    <MarketplaceOwnerDialog>
      <div ref={surface} data-testid="shared-by-you">
        <Stack gap="item">{content}</Stack>
      </div>
    </MarketplaceOwnerDialog>
  ) : (
    <div ref={surface} data-testid="shared-by-you">
      <ComponentSection title="Shared by you">{content}</ComponentSection>
    </div>
  );
}
