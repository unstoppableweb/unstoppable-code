import type { Box } from '../../panels/grid';
import type { DropDirection, DropRegion } from '../../panels/drop-geometry';
import type { PanelDropEdge } from '../../panels/registry-types';
import {
  LocalSelectionTransfer,
  TransferIdentifier,
} from '../../panels/transfer';

export interface DraggedPanelTab {
  readonly panelId: string;
  readonly sourceGroupId: string;
}

export const PanelTabTransferIdentifier =
  new TransferIdentifier<DraggedPanelTab>('panel-tab');

export function startPanelTabDrag(tab: DraggedPanelTab): void {
  LocalSelectionTransfer.getInstance().setData(
    [tab],
    PanelTabTransferIdentifier,
  );
}

export function hasActivePanelTabDrag(): boolean {
  return LocalSelectionTransfer.getInstance().hasData(
    PanelTabTransferIdentifier,
  );
}

export function readPanelTabDrag(): DraggedPanelTab | null {
  return (
    LocalSelectionTransfer.getInstance().getData(
      PanelTabTransferIdentifier,
    )?.[0] ?? null
  );
}

export function clearPanelTabDrag(): void {
  LocalSelectionTransfer.getInstance().clearData(PanelTabTransferIdentifier);
}

export function dropDirectionToDropEdge(
  direction: DropDirection,
): PanelDropEdge {
  switch (direction) {
    case 'up':
      return 'top';
    case 'down':
      return 'bottom';
    case 'left':
      return 'left';
    case 'right':
      return 'right';
    case 'center':
      return 'center';
  }
}

export function insetPanelBox(cell: Box, inset: number): Box {
  return {
    left: cell.left + inset,
    top: cell.top + inset,
    width: cell.width - 2 * inset,
    height: cell.height - 2 * inset,
  };
}

export function measureDropRegions(
  host: HTMLElement,
): (DropRegion & { element: HTMLElement })[] {
  const regions: (DropRegion & { element: HTMLElement })[] = [];
  for (const element of host.querySelectorAll<HTMLElement>(
    '.canopy-panel-group[data-group-id]:not([data-collapsed])',
  )) {
    if (element.closest('.canopy-panel-grid-host') !== host) continue;
    const id = element.dataset.groupId;
    const rect = element.getBoundingClientRect();
    if (!id || !rect.width || !rect.height) continue;
    const body =
      element
        .querySelector('.canopy-panel-group-body')
        ?.getBoundingClientRect() ?? rect;
    regions.push({ id, rect, body, element });
  }
  return regions;
}
