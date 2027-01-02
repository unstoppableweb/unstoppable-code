import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type JSX,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { DisposableStore, toDisposable } from '../../lib/disposable';
import { DragAndDropObserver } from '../../panels/dnd-observer';
import { getWindow } from '../../lib/window-registry';
import type {
  PanelContentProps,
  PanelGroupModel,
  PanelIntentCallbacks,
  PanelLayoutViewModel,
  PanelRootDropEdge,
  PanelTabModel,
} from '../../panels/registry-types';
import type { PanelGridController } from './grid-host-types';
import {
  clearPanelTabDrag,
  hasActivePanelTabDrag,
  readPanelTabDrag,
} from './panel-dnd';
import type { PanelChromeLabels } from './PanelChrome';
import type {
  PanelTabBarAddTab,
  PanelTabBarProps,
  PanelTabStyle,
} from './PanelTabBar';
import { PanelGroup } from './PanelGroup';
import { WorkspaceChrome } from './WorkspaceChrome';
import { WorkspaceTabDrop } from './WorkspaceTabDrop';
import { PanelBranchCollapsedBar } from './PanelBranchCollapsedBar';

const ROOT_DROP_EDGES: readonly PanelRootDropEdge[] = [
  'top',
  'bottom',
  'left',
  'right',
];

export interface PanelGridHostProps {
  layout: PanelLayoutViewModel;
  gridController: PanelGridController;
  callbacks: PanelIntentCallbacks;
  renderPanelContent: (props: PanelContentProps) => ReactNode;
  getPanelContentElement?: (contentId: string) => HTMLElement | null;
  windowLabel?: 'main' | 'aux';
  className?: string;
  chromeLabels?: PanelChromeLabels;
  renderTabIcon?: (tab: PanelTabModel) => ReactNode;
  renderCollapsedTabIcon?: (tab: PanelTabModel) => ReactNode;
  renderTabLabel?: (tab: PanelTabModel) => ReactNode;
  onTabIntent?: PanelTabBarProps['onTabIntent'];
  getTabTitle?: (tab: PanelTabModel) => string;
  isTabTitlePrivate?: (tab: PanelTabModel) => boolean;
  renderTabAccessibleStatus?: (tab: PanelTabModel) => ReactNode;
  renderTabTooltip?: (tab: PanelTabModel) => ReactNode | null;
  renderTabHoverCard?: (tab: PanelTabModel) => ReactNode | null;
  renderTabTrailing?: (tab: PanelTabModel) => ReactNode;
  getTabAction?: PanelTabBarProps['getTabAction'];
  canCloseTab?: (tab: PanelTabModel) => boolean;
  canDragTab?: (tab: PanelTabModel) => boolean;
  tabStyle?: PanelTabStyle;
  canPopOutGroup?: (group: PanelGroupModel) => boolean;
  fixedTopology?: boolean;
  fixedTopologyChromeForGroup?: (
    group: PanelGroupModel,
  ) => { hideLabel: string } | undefined;
  onLayoutGrid?: (width: number, height: number) => void;
  addTabForGroup?: (group: PanelGroupModel) => PanelTabBarAddTab | undefined;
  tabStripAccessoryForGroup?: (group: PanelGroupModel) => ReactNode;
  renderTabBarForGroup?: (
    group: PanelGroupModel,
  ) => ((props: PanelTabBarProps) => ReactNode) | undefined;
  emptyContentForGroup?: (group: PanelGroupModel) => ReactNode;
  onTabContextMenu?: (
    groupId: string,
    panelId: string,
    clientX: number,
    clientY: number,
    selectedPanelIds?: readonly string[],
  ) => void;
}

export function PanelGridHost({
  layout,
  gridController,
  callbacks,
  renderPanelContent,
  getPanelContentElement,
  windowLabel,
  className,
  chromeLabels,
  renderTabIcon,
  renderCollapsedTabIcon,
  renderTabLabel,
  onTabIntent,
  getTabTitle,
  isTabTitlePrivate,
  renderTabAccessibleStatus,
  renderTabTooltip,
  renderTabHoverCard,
  renderTabTrailing,
  getTabAction,
  canCloseTab,
  canDragTab,
  tabStyle,
  canPopOutGroup,
  fixedTopology = false,
  fixedTopologyChromeForGroup,
  onLayoutGrid,
  addTabForGroup,
  tabStripAccessoryForGroup,
  renderTabBarForGroup,
  emptyContentForGroup,
  onTabContextMenu,
}: PanelGridHostProps): JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const attachedGridElementRef = useRef<HTMLElement | null>(null);
  const attachmentDisposablesRef = useRef<DisposableStore | null>(null);
  const appliedRevisionRef = useRef<number | null>(null);

  const [rootDragArmed, setRootDragArmed] = useState(false);
  const [rootDropEdge, setRootDropEdge] = useState<PanelRootDropEdge | null>(
    null,
  );
  const hoveredRootEdgeRef = useRef<PanelRootDropEdge | null>(null);

  const setHoveredRootEdge = (edge: PanelRootDropEdge | null): void => {
    hoveredRootEdgeRef.current = edge;
    setRootDropEdge(edge);
  };

  const latestGridRef = useRef(gridController.grid);
  latestGridRef.current = gridController.grid;
  const onLayoutGridRef = useRef(onLayoutGrid);
  onLayoutGridRef.current = onLayoutGrid;

  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;

  const layoutGrid = (width: number, height: number): void => {
    const w = Math.max(0, Math.floor(width));
    const h = Math.max(0, Math.floor(height));

    if (w > 0 && h > 0) {
      if (onLayoutGridRef.current !== undefined) {
        onLayoutGridRef.current(w, h);
      } else {
        latestGridRef.current.layout(w, h);
      }
    }
  };

  const detachGrid = (): void => {
    attachmentDisposablesRef.current?.dispose();
    attachmentDisposablesRef.current = null;

    const element = attachedGridElementRef.current;

    if (element && element.parentElement === hostRef.current) {
      element.remove();
    }

    attachedGridElementRef.current = null;
    appliedRevisionRef.current = null;
  };

  const grid = gridController.grid;
  const gridRevision = gridController.revision;

  useLayoutEffect(() => {
    const host = hostRef.current;

    if (!host) {
      return;
    }

    if (attachedGridElementRef.current !== grid.element) {
      detachGrid();
      host.appendChild(grid.element);
      attachedGridElementRef.current = grid.element;

      const store = new DisposableStore();
      attachmentDisposablesRef.current = store;

      const hostWindow = getWindow(host);

      if (typeof hostWindow.ResizeObserver !== 'undefined') {
        const observer = new hostWindow.ResizeObserver((entries) => {
          const rect = entries[0]?.contentRect;

          if (rect) {
            layoutGrid(rect.width, rect.height);
          } else {
            layoutGrid(host.clientWidth, host.clientHeight);
          }
        });
        observer.observe(host);
        store.add(toDisposable(() => observer.disconnect()));
      } else {
        layoutGrid(host.clientWidth, host.clientHeight);
      }

      appliedRevisionRef.current = gridRevision;
    } else if (appliedRevisionRef.current !== gridRevision) {
      appliedRevisionRef.current = gridRevision;
      layoutGrid(host.clientWidth, host.clientHeight);
    }
  }, [grid, gridRevision]);

  useLayoutEffect(() => {
    return (): void => {
      detachGrid();
    };
  }, []);

  const workspace = useContext(WorkspaceChrome) !== null;
  const supportsRootEdgeDrops =
    !workspace && callbacks.onMovePanelToRootEdge !== undefined;

  useEffect(() => {
    const host = hostRef.current;

    if (!host || !supportsRootEdgeDrops) {
      return undefined;
    }

    const disarm = (): void => {
      hoveredRootEdgeRef.current = null;
      setRootDragArmed(false);
      setRootDropEdge(null);
    };

    const observer = new DragAndDropObserver(host, {
      onDragEnter: (): void => {
        if (hasActivePanelTabDrag()) {
          setRootDragArmed(true);
        }
      },
      onDragOver: (): void => {
        if (hasActivePanelTabDrag()) {
          setRootDragArmed(true);
        }
      },
      onDragLeave: disarm,
      onDragEnd: disarm,
      onDrop: (event): void => {
        const edge = hoveredRootEdgeRef.current;
        disarm();

        if (edge === null) {
          return;
        }

        event.preventDefault();
        const dragged = readPanelTabDrag();

        if (!dragged) {
          return;
        }

        clearPanelTabDrag();
        callbacksRef.current.onMovePanelToRootEdge?.(dragged.panelId, edge);
      },
    });

    return (): void => {
      observer.dispose();
    };
  }, [supportsRootEdgeDrops]);

  const handleRootEdgeDrop = (
    event: ReactDragEvent<HTMLDivElement>,
    edge: PanelRootDropEdge,
  ): void => {
    event.preventDefault();
    event.stopPropagation();
    hoveredRootEdgeRef.current = null;
    setRootDragArmed(false);
    setRootDropEdge(null);

    const dragged = readPanelTabDrag();

    if (!dragged) {
      return;
    }

    clearPanelTabDrag();
    callbacksRef.current.onMovePanelToRootEdge?.(dragged.panelId, edge);
  };

  const draggedTab = rootDragArmed ? readPanelTabDrag() : null;
  const droppableRootEdges = ROOT_DROP_EDGES.filter(
    (edge) =>
      draggedTab === null ||
      (callbacks.canDropPanelAtRootEdge?.(draggedTab.panelId, edge) ?? true),
  );

  const rootDropZones =
    supportsRootEdgeDrops && rootDragArmed
      ? droppableRootEdges.map((edge) => (
          <div
            key={edge}
            className={`canopy-panel-root-drop-zone canopy-panel-root-drop-zone-${edge}`}
            data-testid={`panel-drop-zone-root-${edge}`}
            data-edge={edge}
            onDragEnter={(event): void => {
              event.preventDefault();
              if (hasActivePanelTabDrag()) {
                setHoveredRootEdge(edge);
              }
            }}
            onDragOver={(event): void => {
              event.preventDefault();
              if (hasActivePanelTabDrag()) {
                setHoveredRootEdge(edge);
              }
            }}
            onDragLeave={(): void => {
              if (hoveredRootEdgeRef.current === edge) {
                hoveredRootEdgeRef.current = null;
              }
              setRootDropEdge((current) => (current === edge ? null : current));
            }}
            onDrop={(event): void => {
              handleRootEdgeDrop(event, edge);
            }}
          />
        ))
      : null;

  const rootDropOverlay =
    supportsRootEdgeDrops &&
    rootDragArmed &&
    rootDropEdge !== null &&
    droppableRootEdges.includes(rootDropEdge) ? (
      <div
        className={`canopy-panel-root-drop-overlay canopy-panel-root-drop-overlay-${rootDropEdge}`}
        data-testid="panel-drop-overlay-root"
        data-edge={rootDropEdge}
        aria-hidden="true"
      />
    ) : null;

  const groupParts = useMemo(
    () =>
      new Map(
        layout.groups.map((group) => [
          group.groupId,
          {
            canPopOut: canPopOutGroup?.(group) ?? false,
            fixedTopologyChrome: fixedTopologyChromeForGroup?.(group),
            addTab: addTabForGroup?.(group),
            tabStripAccessory: tabStripAccessoryForGroup?.(group),
            renderTabBar: renderTabBarForGroup?.(group),
            emptyContent:
              group.tabs.length === 0
                ? emptyContentForGroup?.(group)
                : undefined,
          },
        ]),
      ),
    [
      layout.groups,
      canPopOutGroup,
      fixedTopologyChromeForGroup,
      addTabForGroup,
      tabStripAccessoryForGroup,
      renderTabBarForGroup,
      emptyContentForGroup,
    ],
  );

  const hasMultipleGroups = layout.groups.length > 1;
  const hasMoveTarget =
    layout.groups.filter((group) => !group.collapsed).length > 1;
  const onlyChatGroup = useMemo(() => {
    const chatGroups = layout.groups.filter((group) =>
      group.tabs.some((tab) => tab.kind === 'chat'),
    );
    return chatGroups.length === 1 ? chatGroups[0] : undefined;
  }, [layout.groups]);
  const groupById = new Map(
    layout.groups.map((group) => [group.groupId, group]),
  );
  const branchRemoteControls =
    typeof document === 'undefined' || layout.maximizedGroupId !== null
      ? null
      : gridController.getCollapsedBranches?.().map((branch) =>
          createPortal(
            <PanelBranchCollapsedBar
              groups={branch.groupIds.flatMap((id) => {
                const group = groupById.get(id);
                return group === undefined ? [] : [group];
              })}
              edge={branch.edge}
              callbacks={callbacks}
              renderTabIcon={renderCollapsedTabIcon ?? renderTabIcon}
              getTabTitle={getTabTitle}
              isTabTitlePrivate={isTabTitlePrivate}
              renderTabAccessibleStatus={renderTabAccessibleStatus}
              renderTabTooltip={renderTabTooltip}
            />,
            branch.element,
            `branch-${branch.groupIds[0]}`,
          ),
        );

  const groupRemoteControls =
    typeof document === 'undefined'
      ? null
      : layout.groups.map((group) => {
          const leafElement = gridController.getLeafElement(group.groupId);

          if (!leafElement) {
            return null;
          }

          const isActiveGroup = group.groupId === layout.activeGroupId;
          const isMaximized = group.groupId === layout.maximizedGroupId;
          const isGroupVisible =
            layout.maximizedGroupId === null || isMaximized;
          const parts = groupParts.get(group.groupId);

          return createPortal(
            <PanelGroup
              group={group}
              isActiveGroup={isActiveGroup}
              isMaximized={isMaximized}
              isGroupVisible={isGroupVisible}
              hasMultipleGroups={hasMultipleGroups}
              hasMoveTarget={hasMoveTarget}
              projectEdgeDrop={gridController.projectEdgeDrop}
              isOnlyChatGroup={group === onlyChatGroup}
              callbacks={callbacks}
              renderPanelContent={renderPanelContent}
              getPanelContentElement={getPanelContentElement}
              chrome={chromeLabels}
              canPopOut={parts?.canPopOut ?? false}
              fixedTopology={fixedTopology}
              fixedTopologyChrome={parts?.fixedTopologyChrome}
              renderTabIcon={renderTabIcon}
              renderCollapsedTabIcon={renderCollapsedTabIcon}
              renderTabLabel={renderTabLabel}
              onTabIntent={onTabIntent}
              getTabTitle={getTabTitle}
              isTabTitlePrivate={isTabTitlePrivate}
              renderTabAccessibleStatus={renderTabAccessibleStatus}
              renderTabTooltip={renderTabTooltip}
              renderTabHoverCard={renderTabHoverCard}
              renderTabTrailing={renderTabTrailing}
              getTabAction={getTabAction}
              canCloseTab={canCloseTab}
              canDragTab={canDragTab}
              tabStyle={tabStyle}
              addTab={parts?.addTab}
              tabStripAccessory={parts?.tabStripAccessory}
              renderTabBar={parts?.renderTabBar}
              emptyContent={parts?.emptyContent}
              onTabContextMenu={onTabContextMenu}
            />,
            leafElement,
            group.groupId,
          );
        });

  return (
    <div
      ref={hostRef}
      className={
        className
          ? `canopy-panel-grid-host ${className}`
          : 'canopy-panel-grid-host'
      }
      data-testid="panel-grid-root"
      data-workspace-grid={workspace ? '' : undefined}
      data-window={windowLabel ?? 'main'}
    >
      {groupRemoteControls}
      {branchRemoteControls}
      {workspace && !fixedTopology && layout.maximizedGroupId === null && (
        <WorkspaceTabDrop
          hostRef={hostRef}
          controller={gridController}
          layout={layout}
          callbacks={callbacks}
        />
      )}
      {rootDropOverlay}
      {rootDropZones}
    </div>
  );
}
