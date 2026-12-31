import { useContext, useEffect, useLayoutEffect, useRef } from 'react';
import { AlignmentFeedbackContext } from '../AlignmentFeedbackContext';
import { clearPanelTabDrag, readPanelTabDrag } from './panel-dnd';
import {
  LiveTabReorder,
  transparentTabDragImage,
} from './panel-tab-live-reorder';
import type {
  PanelTabLiveReorderHandle,
  PanelTabLiveReorderHost,
} from './panel-tab-live-reorder-context';

const LIVE_REORDER_SETTLE_FALLBACK_MS = 250;

export function usePanelTabLiveReorder({
  fill,
  draggingPanelId,
  tabs,
  barRef,
  tabElementsRef,
  stripRef,
  setDropIndicatorIndex,
  getTabTitle,
  isTabTitlePrivate,
}: PanelTabLiveReorderHost): PanelTabLiveReorderHandle {
  const onAlign = useContext(AlignmentFeedbackContext);
  const liveReorderRef = useRef<LiveTabReorder | null>(null);
  const liveSettleTimerRef = useRef<number | null>(null);
  const finishLiveReorder = (): void => {
    if (liveSettleTimerRef.current !== null) {
      barRef.current?.ownerDocument.defaultView?.clearTimeout(
        liveSettleTimerRef.current,
      );
      liveSettleTimerRef.current = null;
    }
    liveReorderRef.current?.finish();
    liveReorderRef.current = null;
  };
  const finishLiveReorderRef = useRef(finishLiveReorder);
  finishLiveReorderRef.current = finishLiveReorder;

  useEffect(() => {
    const ownerDocument = barRef.current?.ownerDocument;
    if (!fill || draggingPanelId === null || ownerDocument === undefined) {
      return undefined;
    }
    const onDragOver = (event: DragEvent): void => {
      const live = liveReorderRef.current;
      if (live === null || liveSettleTimerRef.current !== null) {
        return;
      }
      const previousIndex = live.targetIndex;
      if (live.pointerMoved(event.clientX, event.clientY) !== 'strip') {
        return;
      }
      if (previousIndex !== live.targetIndex) onAlign?.();
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'move';
      }
      setDropIndicatorIndex(null);
    };
    const onDrop = (event: DragEvent): void => {
      const live = liveReorderRef.current;
      if (
        live === null ||
        liveSettleTimerRef.current !== null ||
        live.pointerMoved(event.clientX, event.clientY) !== 'strip'
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setDropIndicatorIndex(null);
      const dragged = readPanelTabDrag();
      clearPanelTabDrag();
      const {
        groupId: stripGroupId,
        tabs: currentTabs,
        onReorderTab: reorder,
      } = stripRef.current;
      const draggedTab = currentTabs.find(
        (tab) => tab.panelId === dragged?.panelId,
      );
      if (
        dragged === null ||
        draggedTab === undefined ||
        reorder === undefined ||
        !live.moved
      ) {
        finishLiveReorderRef.current();
        return;
      }
      const stripStart =
        draggedTab.pinned === true
          ? 0
          : currentTabs.filter((tab) => tab.pinned === true).length;
      live.hold();
      reorder(stripGroupId, dragged.panelId, stripStart + live.targetIndex);
      liveSettleTimerRef.current =
        ownerDocument.defaultView?.setTimeout((): void => {
          liveSettleTimerRef.current = null;
          finishLiveReorderRef.current();
        }, LIVE_REORDER_SETTLE_FALLBACK_MS) ?? null;
    };
    ownerDocument.addEventListener('dragover', onDragOver, true);
    ownerDocument.addEventListener('drop', onDrop, true);
    return (): void => {
      ownerDocument.removeEventListener('dragover', onDragOver, true);
      ownerDocument.removeEventListener('drop', onDrop, true);
    };
  }, [fill, draggingPanelId, onAlign]);

  const tabOrderKey = tabs.map((tab) => tab.panelId).join('\u0000');
  useLayoutEffect(() => {
    finishLiveReorderRef.current();
  }, [tabOrderKey]);

  useEffect(
    () => (): void => {
      liveReorderRef.current?.dispose();
      liveReorderRef.current = null;
    },
    [],
  );

  return {
    prepare: fill
      ? (event): void => {
          transparentTabDragImage(event.currentTarget.ownerDocument);
        }
      : undefined,
    dragStart: (event, panelId): void => {
      if (!fill) {
        return;
      }
      const draggedTab = tabs.find((tab) => tab.panelId === panelId);
      const stripTabs = tabs.filter(
        (tab) => (tab.pinned === true) === (draggedTab?.pinned === true),
      );
      const stripElements = stripTabs
        .map((tab) => tabElementsRef.current.get(tab.panelId))
        .filter((element): element is HTMLDivElement => element !== undefined);
      const bar = barRef.current;
      if (
        bar === null ||
        draggedTab === undefined ||
        stripElements.length !== stripTabs.length
      ) {
        return;
      }
      finishLiveReorder();
      const live = LiveTabReorder.start({
        bar,
        dragged: event.currentTarget,
        tabs: stripElements,
        grabClientX: event.clientX,
        title: getTabTitle?.(draggedTab) ?? draggedTab.title,
        maskTitle: isTabTitlePrivate?.(draggedTab) === true,
      });
      if (live === null) {
        return;
      }
      liveReorderRef.current = live;
      const dataTransfer: DataTransfer | null = event.dataTransfer;
      if (dataTransfer && typeof dataTransfer.setDragImage === 'function') {
        dataTransfer.setDragImage(
          transparentTabDragImage(bar.ownerDocument),
          0,
          0,
        );
      }
    },
    dragEnd: (): void => {
      if (liveSettleTimerRef.current === null) {
        finishLiveReorder();
      }
    },
  };
}
