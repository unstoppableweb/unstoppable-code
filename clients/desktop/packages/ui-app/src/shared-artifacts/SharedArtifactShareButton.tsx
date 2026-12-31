'use client';

import { useCallback, useRef, useState, type JSX, type RefObject } from 'react';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import { ShareActionButton } from '@canopy/ui-shared/components';
import { ShareFirstRunTip } from './ShareFirstRunTip';
import type { SharedArtifactShareControlState } from './share-control';
import { useSharedArtifactSourceShareState } from './shared-artifact-source-access';

/**
 * The one Share button on an artifact preview surface (CAN-8230): the
 * in-app browser's HTML page, the file viewer and a visual's expanded view
 * put it top right. It is share panel v2's labeled `ShareActionButton`: the
 * label is always `Share`, the glyph shows who can open what `source`
 * published (a lock until it is shared) and the tooltip names them. A
 * disabled control keeps the button, with the reason as its tooltip, and
 * shows no tip. The first one a person sees carries the first-run tip.
 */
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
  /** What the button shares, for its state; null while it isn't known. */
  readonly source: SharedArtifactSource | null;
  /** Hidden controls render nothing; the caller decides from the host. */
  readonly control: Exclude<
    SharedArtifactShareControlState,
    { readonly state: 'hidden' }
  >;
  readonly ariaLabel: string;
  /** Opens sharing, anchored to the button. */
  readonly onShare: (anchor: HTMLButtonElement | null) => void;
  /** The button element, for a menu the caller anchors to it. */
  readonly buttonRef?: RefObject<HTMLButtonElement | null>;
  /** The panel or menu this button opens is showing. */
  readonly expanded?: boolean;
  /** What it opens, when `expanded` is given: the panel or a menu. */
  readonly popup?: 'dialog' | 'menu';
  readonly dataTestId?: string;
  /**
   * `detail`, the labeled button at the top right of a preview, or
   * `toolbar`, the icon tile among a toolbar's controls (the browser bar).
   */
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
