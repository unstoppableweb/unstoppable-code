import {
  createContext,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import type { PanelTabModel } from '../../panels/registry-types';

export interface PanelTabLiveReorderHost {
  readonly fill: boolean;
  readonly draggingPanelId: string | null;
  readonly tabs: readonly PanelTabModel[];
  readonly barRef: RefObject<HTMLDivElement | null>;
  readonly tabElementsRef: RefObject<Map<string, HTMLDivElement>>;
  readonly stripRef: {
    readonly current: {
      readonly groupId: string;
      readonly tabs: readonly PanelTabModel[];
      readonly onReorderTab?: (
        groupId: string,
        panelId: string,
        toIndex: number,
      ) => void;
    };
  };
  readonly setDropIndicatorIndex: (index: number | null) => void;
  readonly getTabTitle?: (tab: PanelTabModel) => string;
  readonly isTabTitlePrivate?: (tab: PanelTabModel) => boolean;
}

export interface PanelTabLiveReorderHandle {
  readonly prepare?: (event: ReactPointerEvent<HTMLDivElement>) => void;
  readonly dragStart: (
    event: ReactDragEvent<HTMLDivElement>,
    panelId: string,
  ) => void;
  readonly dragEnd: () => void;
}

export type UsePanelTabLiveReorder = (
  host: PanelTabLiveReorderHost,
) => PanelTabLiveReorderHandle;

const NO_LIVE_REORDER: PanelTabLiveReorderHandle = {
  dragStart: (): void => {},
  dragEnd: (): void => {},
};

function useNoPanelTabLiveReorder(): PanelTabLiveReorderHandle {
  return NO_LIVE_REORDER;
}

export const PanelTabLiveReorderContext = createContext<UsePanelTabLiveReorder>(
  useNoPanelTabLiveReorder,
);
