import { memo, useRef, type JSX, type NamedExoticComponent } from 'react';
import { useFlipBox } from '../../lib/flip-box';
import type { DropDirection, DropOverlayBox } from '../../panels/drop-geometry';

export const PANEL_DROP_ZONE_EDGES = [
  'top',
  'bottom',
  'left',
  'right',
  'center',
] as const;

export type PanelDropZoneEdge = (typeof PANEL_DROP_ZONE_EDGES)[number];

export interface PanelDropOverlayProps {
  groupId: string;
  direction: DropDirection | null;
  overlayBox: DropOverlayBox | null;
  visible: boolean;
  showZones?: boolean;
}

function toPercent(fraction: number): string {
  return `${fraction * 100}%`;
}

const BOX_MOVE = { durationMs: 100, easing: 'ease-out' } as const;

function PanelDropOverlayComponent({
  groupId,
  direction,
  overlayBox,
  visible,
  showZones,
}: PanelDropOverlayProps): JSX.Element | null {
  const boxRef = useRef<HTMLDivElement>(null);
  useFlipBox(boxRef, BOX_MOVE);
  if (!visible) {
    return null;
  }

  return (
    <div
      className="canopy-panel-drop-overlay"
      data-testid={`panel-drop-overlay-${groupId}`}
      data-direction={direction ?? undefined}
      aria-hidden="true"
    >
      {(showZones ?? false)
        ? PANEL_DROP_ZONE_EDGES.map((edge) => (
            <div
              key={edge}
              className={`canopy-panel-drop-zone canopy-panel-drop-zone-${edge}`}
              data-testid={`panel-drop-zone-${groupId}-${edge}`}
              data-edge={edge}
            />
          ))
        : null}
      {direction !== null && overlayBox !== null ? (
        <div
          ref={boxRef}
          className="canopy-panel-drop-overlay-box"
          style={{
            top: toPercent(overlayBox.top),
            left: toPercent(overlayBox.left),
            width: toPercent(overlayBox.width),
            height: toPercent(overlayBox.height),
          }}
        />
      ) : null}
    </div>
  );
}

export const PanelDropOverlay: NamedExoticComponent<PanelDropOverlayProps> =
  memo(PanelDropOverlayComponent);
