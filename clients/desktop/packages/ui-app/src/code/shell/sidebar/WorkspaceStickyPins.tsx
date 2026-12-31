'use client';

import { useLayoutEffect, useState, type JSX, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  findSelectedPinHosts,
  sameSelectedPinHosts,
  type SelectedPinHosts,
} from './sticky-selected-item';
import { useStickyWorkspaceSlotHost } from './use-sticky-workspace-slot-host';

export interface WorkspaceStickyPinsProps {
  readonly workspaceLocalId: string;

  readonly renderHeader: (
    surface: 'sticky-slot' | 'pin-top' | 'pin-bottom',
  ) => ReactNode;
  readonly renderSelectedGroupHeader?: (
    surface: 'pin-top' | 'pin-bottom',
  ) => ReactNode;
  readonly renderSelectedRow?: (surface: 'pin-top' | 'pin-bottom') => ReactNode;
}

export function WorkspaceStickyPins({
  workspaceLocalId,
  renderHeader,
  renderSelectedRow,
  renderSelectedGroupHeader,
}: WorkspaceStickyPinsProps): JSX.Element | null {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const slotHost = useStickyWorkspaceSlotHost(anchor, workspaceLocalId);
  const [pinHosts, setPinHosts] = useState<SelectedPinHosts | null>(null);
  const hasSelectedRow = renderSelectedRow !== undefined;

  useLayoutEffect(() => {
    const next = findSelectedPinHosts(anchor);
    setPinHosts((previous) =>
      sameSelectedPinHosts(previous, next) ? previous : next,
    );
  }, [anchor, hasSelectedRow]);

  return (
    <>
      <span ref={setAnchor} aria-hidden="true" className="hidden" />
      {slotHost && createPortal(renderHeader('sticky-slot'), slotHost)}
      {pinHosts && renderSelectedRow && (
        <>
          {createPortal(renderHeader('pin-top'), pinHosts.topHeader)}
          {renderSelectedGroupHeader &&
            pinHosts.topGroupHeader &&
            createPortal(
              renderSelectedGroupHeader('pin-top'),
              pinHosts.topGroupHeader,
            )}
          {createPortal(renderSelectedRow('pin-top'), pinHosts.topRow)}
          {createPortal(renderHeader('pin-bottom'), pinHosts.bottomHeader)}
          {renderSelectedGroupHeader &&
            pinHosts.bottomGroupHeader &&
            createPortal(
              renderSelectedGroupHeader('pin-bottom'),
              pinHosts.bottomGroupHeader,
            )}
          {createPortal(renderSelectedRow('pin-bottom'), pinHosts.bottomRow)}
        </>
      )}
    </>
  );
}
