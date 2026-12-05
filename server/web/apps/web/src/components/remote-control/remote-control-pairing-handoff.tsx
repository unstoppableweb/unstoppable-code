'use client';

import { type JSX, useEffect, useRef, useState } from 'react';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { parsePairingFragment } from '@canopy/protocol/remote-control';
import { useBrandOptional } from '@/components/brand-provider';
import {
  clearRemoteControlPairingCode,
  stashRemoteControlPairingLink,
} from '@/lib/remote-control-direct/pairing-handoff-stash';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { Notice } from '@canopy/ui-shared/primitives/Notice';
import { Surface, Button } from '@canopy/ui-shared/components';

export interface RemoteControlPairingHandoffProps {
  /** Server-chosen next stop: the pairing dialog, or sign-in returning to it. */
  readonly destination: string;
  /** Signed-in viewer a direct pairing link binds to; null when signed out. */
  readonly viewerAccountId?: string | null;
  /** Test seam; defaults to replacing the current history entry. */
  readonly navigate?: (href: string) => void;
}

function replaceLocation(href: string): void {
  window.location.replace(href);
}

/**
 * Client half of `/portal/pair`, the page a desktop's Remote Control QR code
 * opens (CAN-2938).
 *
 * Reads a direct pairing link's device and secret (CAN-5985) from the URL
 * fragment, removes the fragment from the address bar and history entry,
 * parks the link in this tab's sessionStorage, and hands off to
 * `destination`. The pairing dialog on `/chat` redeems it, whether the phone
 * was already signed in or signs in first. A legacy Portal `#code=` link from
 * an older desktop is not accepted (CAN-5986).
 *
 * The work happens once per mount (ref-guarded) so a StrictMode double effect
 * can neither navigate twice nor, having already scrubbed the fragment, flash
 * the invalid-link state.
 */
export function RemoteControlPairingHandoff({
  destination,
  viewerAccountId = null,
  navigate = replaceLocation,
}: RemoteControlPairingHandoffProps): JSX.Element {
  const brand = useBrandOptional();
  const appName = brand?.displayName ?? 'the desktop app';
  const handledRef = useRef(false);
  const [invalid, setInvalid] = useState(false);

  useEffect(() => {
    if (handledRef.current) return;
    handledRef.current = true;
    const link = parsePairingFragment(window.location.hash);
    if (window.location.hash !== '') {
      window.history.replaceState(
        window.history.state,
        '',
        `${window.location.pathname}${window.location.search}`,
      );
    }
    if (link) {
      // A failed stash (storage disabled) still opens the dialog, where the
      // computer can be picked and its code compared instead.
      stashRemoteControlPairingLink(link, viewerAccountId);
      navigate(destination);
      return;
    }
    // An older scan must not be redeemed in place of the one that failed.
    clearRemoteControlPairingCode();
    // The fragment exists only in the browser, after hydration, so this
    // cannot be derived during render without a hydration mismatch.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setInvalid(true);
  }, [destination, navigate, viewerAccountId]);

  return (
    <Surface
      variant="elevated"
      corner="16"
      padding="roomy"
      gap="item"
      className="mx-auto w-full max-w-md"
      data-testid="remote-control-pairing-handoff"
    >
      <Heading level={1} variant="page">
        {REMOTE_CONTROL_LABEL}
      </Heading>
      {invalid ? (
        <Notice
          errorSource="remote-control-pairing-handoff-invalid"
          displayErrorCode="input.not_accepted"
          intent="destructive"
          title="This link can't connect this device."
          actionsPlacement="below"
          data-testid="remote-control-pairing-handoff-invalid"
          actions={
            <Button
              target={undefined}
              rel={undefined}
              href={destination}
              variant="primary"
              size="sm"
              className="max-w-full whitespace-nowrap"
              data-testid="remote-control-pairing-handoff-manual"
            >
              Choose a computer
            </Button>
          }
        >
          {`Update ${appName} on your computer and scan its QR code again, or choose the computer from your list.`}
        </Notice>
      ) : (
        <p role="status" className="text-s fg-secondary">
          {`Opening ${REMOTE_CONTROL_LABEL}...`}
        </p>
      )}
    </Surface>
  );
}
