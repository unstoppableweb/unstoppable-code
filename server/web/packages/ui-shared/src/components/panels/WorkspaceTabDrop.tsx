import {
  useContext,
  useEffect,
  useRef,
  useState,
  type JSX,
  type RefObject,
} from 'react';
import { PanelDropPreview } from './PanelDropPreview';
import {
  workspaceRegionAt,
  workspaceSplitTarget,
} from '../../panels/drop-geometry';
import type { Box } from '../../panels/grid';
import type {
  PanelIntentCallbacks,
  PanelLayoutViewModel,
  PanelRootDropEdge,
} from '../../panels/registry-types';
import { AlignmentFeedbackContext } from '../AlignmentFeedbackContext';
import type { PanelGridController } from './grid-host-types';
import {
  clearPanelTabDrag,
  insetPanelBox,
  measureDropRegions,
  readPanelTabDrag,
} from './panel-dnd';

interface Props {
  hostRef: RefObject<HTMLElement | null>;
  controller: PanelGridController;
  layout: PanelLayoutViewModel;
  callbacks: PanelIntentCallbacks;
}

interface Split {
  groupId: string | null;
  edge: PanelRootDropEdge;
  box: Box;
}

/** One unclipped preview across the grid. The tab bars own sorting and
 * insertion. The source keeps a neutral center for changing your mind. */
export function WorkspaceTabDrop({
  hostRef,
  controller,
  layout,
  callbacks,
}: Props): JSX.Element | null {
  const onAlign = useContext(AlignmentFeedbackContext);
  const [preview, setPreview] = useState<Split | null>(null);
  const latest = useRef({ controller, layout, callbacks, onAlign });
  latest.current = { controller, layout, callbacks, onAlign };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let active: Split | null = null;
    let rejected: Pick<Split, 'groupId' | 'edge'> | null = null;
    let snapshot: {
      panelId: string;
      bounds: DOMRect;
      regions: ReturnType<typeof measureDropRegions>;
    } | null = null;
    const reset = (): void => {
      rejected = null;
      if (!active) return;
      active = null;
      setPreview(null);
    };
    const finish = (): void => {
      snapshot = null;
      reset();
    };
    const track = (event: DragEvent): void => {
      const drag = readPanelTabDrag();
      if (
        !drag ||
        !(event.target instanceof Element) ||
        event.target.closest('.canopy-panel-grid-host') !== host
      ) {
        finish();
        return;
      }
      if (!snapshot || snapshot.panelId !== drag.panelId) {
        snapshot = {
          panelId: drag.panelId,
          bounds: host.getBoundingClientRect(),
          regions: measureDropRegions(host),
        };
      }
      const { bounds, regions } = snapshot;
      const region = workspaceRegionAt(
        regions,
        bounds,
        event.clientX,
        event.clientY,
      );
      if (!region) {
        reset();
        return;
      }
      const { id: groupId, rect, body } = region;
      const { controller, layout, callbacks, onAlign } = latest.current;
      const source = layout.groups.find(
        (g) => g.groupId === drag.sourceGroupId,
      );
      const single = source?.tabs.length === 1;
      if (!source) {
        reset();
        return;
      }
      const split = workspaceSplitTarget(
        body,
        rect,
        bounds,
        event.clientX,
        event.clientY,
        active && (active.groupId === groupId || active.groupId === null)
          ? active.edge
          : null,
        layout.groups.length > (single ? 2 : 1),
        source.groupId === groupId ? 'source' : 'incoming',
        active?.groupId === null,
      );
      if (!split) {
        reset();
        return;
      }
      const { edge } = split;
      const root =
        split.root &&
        !!callbacks.onMovePanelToRootEdge &&
        callbacks.canDropPanelAtRootEdge?.(drag.panelId, edge) !== false;
      const target = root ? null : groupId;
      if (
        (single && (target === source.groupId || !callbacks.onMoveGroup)) ||
        (target !== null &&
          callbacks.canDropPanel?.(drag.panelId, target, edge) === false)
      ) {
        reset();
        return;
      }
      if (rejected?.groupId === target && rejected.edge === edge) return;
      if (active?.groupId !== target || active.edge !== edge) {
        const cell = controller.projectEdgeDrop?.(
          target,
          edge,
          single ? source.groupId : undefined,
        );
        if (!cell) {
          reset();
          rejected = { groupId: target, edge };
          return;
        }
        rejected = null;
        const inset = parseFloat(getComputedStyle(region.element).marginLeft);
        active = {
          groupId: target,
          edge,
          box: insetPanelBox(cell, inset),
        };
        setPreview(active);
        onAlign?.();
      }
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      if (event.type === 'drop') {
        finish();
        clearPanelTabDrag();
        if (single) callbacks.onMoveGroup?.(source.groupId, target, edge);
        else if (target === null)
          callbacks.onMovePanelToRootEdge?.(drag.panelId, edge);
        else callbacks.onMovePanel(drag.panelId, target, edge);
      }
    };
    const leave = (event: DragEvent): void => {
      if (
        !(
          event.relatedTarget instanceof Node &&
          host.contains(event.relatedTarget)
        )
      )
        finish();
    };
    // Capture enter too. Crossing many rows can yield consecutive enters
    // without an over, and the strip consumes its own reorder events.
    host.addEventListener('dragenter', track, true);
    host.addEventListener('dragover', track, true);
    host.addEventListener('drop', track, true);
    host.addEventListener('dragleave', leave, true);
    host.addEventListener('dragend', finish, true);
    host.ownerDocument.defaultView?.addEventListener('resize', finish);
    return (): void => {
      host.removeEventListener('dragenter', track, true);
      host.removeEventListener('dragover', track, true);
      host.removeEventListener('drop', track, true);
      host.removeEventListener('dragleave', leave, true);
      host.removeEventListener('dragend', finish, true);
      host.ownerDocument.defaultView?.removeEventListener('resize', finish);
    };
  }, [hostRef]);

  return (
    preview && (
      <PanelDropPreview
        box={preview.box}
        edge={preview.edge}
        testId={`panel-drop-overlay-${preview.groupId ?? 'root'}`}
      />
    )
  );
}
