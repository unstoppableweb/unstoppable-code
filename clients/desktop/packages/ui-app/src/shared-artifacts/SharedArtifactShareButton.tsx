'use client';

import { useCallback, useRef, useState, type JSX, type RefObject } from 'react';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import { ShareActionButton } from '@canopy/ui-shared/components';
import { ShareFirstRunTip } from './ShareFirstRunTip';
import type { SharedArtifactShareControlState } from './share-control';
import { useSharedArtifactSourceShareState } from './shared-artifact-source-access';

export function SharedArtifactShareButton({
  source,
  control,
  ariaLabel,
  onShare,
  buttonRef,
  expanded,
  popup,
  dataTestId,
  placement = 'detail',
}: {
  readonly source: SharedArtifactSource | null;
  readonly control: Exclude<
    SharedArtifactShareControlState,
    { readonly state: 'hidden' }
  >;
  readonly ariaLabel: string;
  readonly onShare: (anchor: HTMLButtonElement | null) => void;
  readonly buttonRef?: RefObject<HTMLButtonElement | null>;
  readonly expanded?: boolean;
  readonly popup?: 'dialog' | 'menu';
  readonly dataTestId?: string;
  readonly placement?: 'detail' | 'toolbar';
}): JSX.Element {
  const enabled = control.state === 'enabled';
  const shareState = useSharedArtifactSourceShareState(enabled ? source : null);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const [closeTip, setCloseTip] = useState<(() => void) | null>(null);
  const setRefs = useCallback(
    (element: HTMLButtonElement | null): void => {
      anchorRef.current = element;
      if (buttonRef !== undefined) buttonRef.current = element;
    },
    [buttonRef],
  );
  const onClaimedChange = useCallback(
    (close: (() => void) | null): void => setCloseTip(() => close),
    [],
  );
  return (
    <>
      <ShareActionButton
        placement={placement}
        ariaLabel={ariaLabel}
        buttonRef={setRefs}
        {...(expanded === undefined ? {} : { expanded })}
        {...(popup === undefined ? {} : { popup })}
        {...(shareState === undefined ? {} : { shareState })}
        disabled={!enabled}
        {...(control.state === 'disabled'
          ? { disabledReason: control.reason }
          : {})}
        {...(dataTestId === undefined ? {} : { dataTestId })}
        onClick={(): void => {
          closeTip?.();
          onShare(anchorRef.current);
        }}
      />
      <ShareFirstRunTip
        anchorRef={anchorRef}
        enabled={enabled}
        onClaimedChange={onClaimedChange}
      />
    </>
  );
}
