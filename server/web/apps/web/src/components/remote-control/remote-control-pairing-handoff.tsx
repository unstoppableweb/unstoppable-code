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
  readonly destination: string;
  readonly viewerAccountId?: string | null;
  readonly navigate?: (href: string) => void;
}

function replaceLocation(href: string): void {
  window.location.replace(href);
}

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
      stashRemoteControlPairingLink(link, viewerAccountId);
      navigate(destination);
      return;
    }
    clearRemoteControlPairingCode();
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
