import type { PanelGridController } from './grid-host-types';
import { PanelGroupMove } from './PanelGroupMove';
import { WorkspaceChrome } from './WorkspaceChrome';
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type NamedExoticComponent,
  type ReactNode,
} from 'react';
import type { IDisposable } from '../../lib/disposable';
import { DragAndDropObserver } from '../../panels/dnd-observer';
import {
  moveNodeKeepingFocus,
  PANEL_CONTENT_ADOPTED_EVENT,
} from '../../panels/panel-content-adoption';
import {
  computeDropTarget,
  type DropTargetResult,
} from '../../panels/drop-geometry';
import {
  scheduleWindowAnimationFrame,
  scheduleWindowTimeout,
} from '../../lib/window-registry';
import type {
  PanelContentProps,
  PanelDropEdge,
  PanelGroupModel,
  PanelIntentCallbacks,
  PanelTabModel,
} from '../../panels/registry-types';
import { Button } from '../../primitives/Button';
import {
  DEFAULT_PANEL_CHROME_LABELS,
  PanelChrome,
  type PanelChromeLabels,
} from './PanelChrome';
import { PanelAddPanelButton } from './PanelAddPanelButton';
import { PanelCollapsedBar } from './PanelCollapsedBar';
import {
  clearPanelTabDrag,
  dropDirectionToDropEdge,
  hasActivePanelTabDrag,
  readPanelTabDrag,
} from './panel-dnd';
import { PanelDropOverlay } from './PanelDropOverlay';
import {
  PanelTabBar,
  type PanelTabBarAddTab,
  type PanelTabBarProps,
  type PanelTabStyle,
} from './PanelTabBar';

export interface PanelGroupProps {
  group: PanelGroupModel;
  isActiveGroup: boolean;
  isMaximized: boolean;
  isGroupVisible: boolean;
  hasMultipleGroups: boolean;
  hasMoveTarget?: boolean;
  projectEdgeDrop?: PanelGridController['projectEdgeDrop'];
  isOnlyChatGroup?: boolean;
  callbacks: PanelIntentCallbacks;
  renderPanelContent: (props: PanelContentProps) => ReactNode;
  getPanelContentElement?: (contentId: string) => HTMLElement | null;
  chrome?: PanelChromeLabels;
  canPopOut?: boolean;
  fixedTopology?: boolean;
  fixedTopologyChrome?: { hideLabel: string };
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
  addTab?: PanelTabBarAddTab;
  tabStyle?: PanelTabStyle;
  tabStripAccessory?: ReactNode;
  renderTabBar?: (props: PanelTabBarProps) => ReactNode;
  emptyContent?: ReactNode;
  onTabContextMenu?: (
    groupId: string,
    panelId: string,
    clientX: number,
    clientY: number,
    selectedPanelIds?: readonly string[],
  ) => void;
}

interface AdoptedPanelTabContentProps {
  contentId: string;
  kind: string;
  hidden: boolean;
  getPanelContentElement: (contentId: string) => HTMLElement | null;
}

const AdoptedPanelTabContent = memo(function AdoptedPanelTabContent({
  contentId,
  kind,
  hidden,
  getPanelContentElement,
}: AdoptedPanelTabContentProps): JSX.Element {
  const wrapperRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const wrapper = wrapperRef.current;

    if (!wrapper) {
      return undefined;
    }

    const container = getPanelContentElement(contentId);

    if (!container) {
      return undefined;
    }

    if (container.parentElement !== wrapper) {
      moveNodeKeepingFocus(wrapper, container);
      const EventConstructor = container.ownerDocument.defaultView?.Event;
      if (EventConstructor) {
        container.dispatchEvent(
          new EventConstructor(PANEL_CONTENT_ADOPTED_EVENT),
        );
      }
    }

    return (): void => {
      if (container.parentElement === wrapper) {
        container.remove();
      }
    };
  }, [contentId, getPanelContentElement]);

  return (
    <div
      ref={wrapperRef}
      className="canopy-panel-content"
      data-panel-kind={kind}
      hidden={hidden}
    />
  );
});

const TITLE_EDGE_SCAN_LIMIT = 400;

const TITLE_EDGE_SWITCH_SETTLE_MS = 250;

function isTitleStripScrollerScrolled(body: HTMLElement): boolean {
  const bodyTop = body.getBoundingClientRect().top;
  const queue: Element[] = Array.from(body.children);
  let visited = 0;
  while (queue.length > 0 && visited < TITLE_EDGE_SCAN_LIMIT) {
    const element = queue.shift();
    if (element === undefined) break;
    visited += 1;
    if (element.hasAttribute('hidden')) continue;
    if (element.getClientRects().length === 0) {
      const view = element.ownerDocument.defaultView;
      if (view?.getComputedStyle(element).display === 'contents') {
        queue.push(...Array.from(element.children));
      }
      continue;
    }
    if (element.getBoundingClientRect().top - bodyTop >= 4) continue;
    if (
      element.scrollTop > 0 &&
      element.scrollHeight > element.clientHeight + 1
    ) {
      return true;
    }
    queue.push(...Array.from(element.children));
  }
  return false;
}

function PanelGroupComponent({
  group,
  isActiveGroup,
  isMaximized,
  isGroupVisible,
  hasMultipleGroups,
  hasMoveTarget = hasMultipleGroups,
  projectEdgeDrop,
  isOnlyChatGroup = false,
  callbacks,
  renderPanelContent,
  getPanelContentElement,
  chrome,
  canPopOut,
  fixedTopology = false,
  fixedTopologyChrome,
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
  addTab,
  tabStyle,
  tabStripAccessory,
  renderTabBar,
  emptyContent,
  onTabContextMenu,
}: PanelGroupProps): JSX.Element {
  const workspace = useContext(WorkspaceChrome);
  const allowPanelClose = !fixedTopology && !(workspace && isOnlyChatGroup);
  const movable =
    !!workspace && !fixedTopology && !isMaximized && !!callbacks.onMoveGroup;
  const workspaceDrop = !!workspace && !group.collapsed;
  const collapsedEdge = group.collapsed?.edge ?? null;

  const handleSelectTab = useCallback(
    (tabGroupId: string, panelId: string): void => {
      callbacks.onSelectTab(tabGroupId, panelId);
    },
    [callbacks],
  );
  const handleCloseTab = useCallback(
    (tabGroupId: string, panelId: string): void => {
      callbacks.onCloseTab(tabGroupId, panelId);
    },
    [callbacks],
  );
  const handleCloseTabs = useMemo(() => {
    if (!callbacks.onCloseTabs) return undefined;
    return (tabGroupId: string, panelIds: readonly string[]): void => {
      callbacks.onCloseTabs?.(tabGroupId, panelIds);
    };
  }, [callbacks]);
  const canBatchCloseTab = useMemo(() => {
    if (!callbacks.canBatchCloseTab) return undefined;
    return (tab: PanelTabModel): boolean =>
      callbacks.canBatchCloseTab?.(tab) ?? true;
  }, [callbacks]);
  const handleReorderTab = useCallback(
    (tabGroupId: string, panelId: string, toIndex: number): void => {
      callbacks.onReorderTab?.(tabGroupId, panelId, toIndex);
    },
    [callbacks],
  );
  const handleMovePanel = useCallback<PanelIntentCallbacks['onMovePanel']>(
    (panelId, targetGroupId, edge, targetIndex): void => {
      callbacks.onMovePanel(panelId, targetGroupId, edge, targetIndex);
    },
    [callbacks],
  );

  const canMovePanelHere = useCallback(
    (panelId: string, targetGroupId: string): boolean =>
      callbacks.canDropPanel?.(panelId, targetGroupId, 'center') !== false,
    [callbacks],
  );

  const rootRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [isDragOverBody, setIsDragOverBody] = useState(false);
  const [dropTarget, setDropTarget] = useState<DropTargetResult | null>(null);

  const tracksTitleEdge = tabStyle === 'fill';
  const [contentScrolled, setContentScrolled] = useState(false);
  const titleEdgePanelIdRef = useRef(group.activePanelId);
  const titleEdgeHiddenRef = useRef(false);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!tracksTitleEdge || body === null) return undefined;
    if (!isGroupVisible) {
      titleEdgeHiddenRef.current = true;
      return undefined;
    }
    const shownAgain = titleEdgeHiddenRef.current;
    titleEdgeHiddenRef.current = false;
    const switchedTab = titleEdgePanelIdRef.current !== group.activePanelId;
    titleEdgePanelIdRef.current = group.activePanelId;
    const settles = switchedTab || shownAgain;
    let frameScheduled = false;
    let scheduledFrame: IDisposable | null = null;
    let settling = settles;
    const measure = (): void => {
      const scrolled = isTitleStripScrollerScrolled(body);
      if (!scrolled && settling) return;
      setContentScrolled(scrolled);
    };
    const settleTimer = settles
      ? scheduleWindowTimeout(
          body,
          () => {
            settling = false;
            measure();
          },
          TITLE_EDGE_SWITCH_SETTLE_MS,
        )
      : null;
    const measureNextFrame = (): void => {
      if (frameScheduled) return;
      frameScheduled = true;
      scheduledFrame = scheduleWindowAnimationFrame(body, () => {
        frameScheduled = false;
        measure();
      });
    };
    measure();
    measureNextFrame();
    body.addEventListener('scroll', measureNextFrame, {
      capture: true,
      passive: true,
    });
    body.addEventListener(PANEL_CONTENT_ADOPTED_EVENT, measureNextFrame, {
      capture: true,
    });
    return (): void => {
      scheduledFrame?.dispose();
      settleTimer?.dispose();
      body.removeEventListener('scroll', measureNextFrame, { capture: true });
      body.removeEventListener(PANEL_CONTENT_ADOPTED_EVENT, measureNextFrame, {
        capture: true,
      });
    };
  }, [tracksTitleEdge, isGroupVisible, group.activePanelId, collapsedEdge]);

  const dropSnapshotRef = useRef({ group, callbacks });
  dropSnapshotRef.current = { group, callbacks };

  useEffect(() => {
    if (fixedTopology || workspaceDrop) {
      setIsDragOverBody(false);
      setDropTarget(null);
      return undefined;
    }
    const target = collapsedEdge !== null ? rootRef.current : bodyRef.current;

    if (!target) {
      return undefined;
    }

    const classifyAt = (clientX: number, clientY: number): DropTargetResult => {
      const rect = target.getBoundingClientRect();

      return computeDropTarget(
        { width: rect.width, height: rect.height },
        { x: clientX - rect.left, y: clientY - rect.top },
        collapsedEdge !== null ? { enableSplitting: false } : undefined,
      );
    };

    const dropAccepted = (edge: PanelDropEdge): boolean => {
      const dragged = readPanelTabDrag();
      const { group: currentGroup, callbacks: currentCallbacks } =
        dropSnapshotRef.current;
      return (
        dragged === null ||
        currentCallbacks.canDropPanel?.(
          dragged.panelId,
          currentGroup.groupId,
          edge,
        ) !== false
      );
    };

    let scheduledFrame: IDisposable | null = null;
    let frameScheduled = false;
    let pendingPointer: { x: number; y: number } | null = null;

    const applyPendingClassification = (): void => {
      frameScheduled = false;

      if (!pendingPointer) {
        return;
      }

      const result = classifyAt(pendingPointer.x, pendingPointer.y);
      pendingPointer = null;
      if (!dropAccepted(dropDirectionToDropEdge(result.direction))) {
        setDropTarget(null);
        return;
      }
      setDropTarget((previous) =>
        previous !== null && previous.direction === result.direction
          ? previous
          : result,
      );
    };

    const cancelPendingClassification = (): void => {
      pendingPointer = null;
      frameScheduled = false;
      scheduledFrame?.dispose();
      scheduledFrame = null;
    };

    const clearDropFeedback = (): void => {
      cancelPendingClassification();
      setIsDragOverBody(false);
      setDropTarget(null);
    };

    const observer = new DragAndDropObserver(target, {
      onDragEnter: (): void => {
        if (hasActivePanelTabDrag()) {
          setIsDragOverBody(true);
        }
      },
      onDragOver: (event): void => {
        if (!hasActivePanelTabDrag()) {
          return;
        }

        setIsDragOverBody(true);
        pendingPointer = { x: event.clientX, y: event.clientY };

        if (!frameScheduled) {
          frameScheduled = true;
          scheduledFrame = scheduleWindowAnimationFrame(
            target,
            applyPendingClassification,
          );
        }
      },
      onDragLeave: (): void => {
        clearDropFeedback();
      },
      onDragEnd: (): void => {
        clearDropFeedback();
      },
      onDrop: (event): void => {
        clearDropFeedback();

        const dragged = readPanelTabDrag();

        if (!dragged) {
          return;
        }

        clearPanelTabDrag();

        const { direction } = classifyAt(event.clientX, event.clientY);
        const edge = dropDirectionToDropEdge(direction);
        const { group: currentGroup, callbacks: currentCallbacks } =
          dropSnapshotRef.current;

        if (
          edge === 'center' &&
          dragged.sourceGroupId === currentGroup.groupId &&
          currentGroup.tabs.length === 1
        ) {
          return;
        }

        if (
          currentCallbacks.canDropPanel?.(
            dragged.panelId,
            currentGroup.groupId,
            edge,
          ) === false
        ) {
          return;
        }

        currentCallbacks.onMovePanel(
          dragged.panelId,
          currentGroup.groupId,
          edge,
        );
      },
    });

    return (): void => {
      cancelPendingClassification();
      observer.dispose();
    };
  }, [collapsedEdge, fixedTopology, workspaceDrop]);

  const tabBarProps: PanelTabBarProps = {
    groupId: group.groupId,
    tabs: group.tabs,
    activePanelId: group.activePanelId,
    onSelectTab: handleSelectTab,
    onCloseTab: handleCloseTab,
    onCloseTabs: handleCloseTabs,
    canBatchCloseTab,
    onReorderTab: handleReorderTab,
    onMovePanel: fixedTopology ? undefined : handleMovePanel,
    canMovePanelHere,
    renderTabIcon,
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
    addTab,
    tabStyle,
    onTabContextMenu,
  };

  return (
    <div
      ref={rootRef}
      className="canopy-panel-group"
      data-testid={`panel-group-${group.groupId}`}
      data-group-id={group.groupId}
      data-active={isActiveGroup ? 'true' : 'false'}
      data-collapsed={collapsedEdge ?? undefined}
      data-fill-tabs={
        tabStyle === 'fill' && collapsedEdge === null ? '' : undefined
      }
      data-title-edge={
        tracksTitleEdge ? (contentScrolled ? 'scrolled' : 'top') : undefined
      }
      onMouseDownCapture={(): void => {
        callbacks.onFocusGroup(group.groupId);
      }}
    >
      {collapsedEdge === null ? (
        <PanelGroupMove
          enabled={movable}
          projectEdgeDrop={projectEdgeDrop}
          group={group}
          renderTabIcon={renderTabIcon}
          getTabTitle={getTabTitle}
          isTabTitlePrivate={isTabTitlePrivate}
          hasMoveTarget={hasMoveTarget}
          callbacks={callbacks}
          canPopOut={canPopOut}
          hasMultipleGroups={hasMultipleGroups}
          fill={tabStyle === 'fill'}
        >
          {workspace &&
            (workspace.leadingGroupId ?? workspace.groupId) === group.groupId &&
            workspace.leading}
          {renderTabBar ? (
            renderTabBar(tabBarProps)
          ) : (
            <PanelTabBar {...tabBarProps} />
          )}
          {addTab?.addPanel ? (
            <PanelAddPanelButton
              groupId={group.groupId}
              addPanel={addTab.addPanel}
            />
          ) : null}
          {tabStripAccessory}
          {fixedTopology &&
          fixedTopologyChrome !== undefined &&
          workspace?.groupId !== group.groupId ? (
            <PanelChrome
              groupId={group.groupId}
              isMaximized={isMaximized}
              hasMultipleGroups={hasMultipleGroups}
              callbacks={callbacks}
              labels={chrome}
              canMaximize={hasMoveTarget}
              minimal={fixedTopologyChrome}
              tabStyle={tabStyle}
            />
          ) : !fixedTopology || workspace?.groupId === group.groupId ? (
            <PanelChrome
              groupId={group.groupId}
              isMaximized={isMaximized}
              hasMultipleGroups={hasMultipleGroups}
              callbacks={callbacks}
              labels={chrome}
              canMaximize={hasMoveTarget}
              canPopOut={canPopOut}
              tabCount={allowPanelClose ? group.tabs.length : undefined}
              tabStyle={tabStyle}
            />
          ) : null}
        </PanelGroupMove>
      ) : null}
      <div
        ref={bodyRef}
        className="canopy-panel-group-body"
        data-testid={`panel-group-body-${group.groupId}`}
      >
        {group.tabs.length === 0 && emptyContent !== undefined ? (
          <div
            className="flex h-full min-h-0 flex-col"
            data-testid={`panel-empty-group-${group.groupId}`}
          >
            {emptyContent}
          </div>
        ) : group.tabs.length === 0 ? (
          <div
            className="flex h-full min-h-0 flex-col items-center justify-center gap-3 px-6 text-center"
            data-testid={`panel-empty-group-${group.groupId}`}
          >
            <p className="fg-secondary text-s">
              {chrome?.emptyGroup ??
                DEFAULT_PANEL_CHROME_LABELS.emptyGroup ??
                'No panels in this group'}
            </p>
            <div className="flex items-center gap-2">
              {addTab ? (
                <Button
                  size="sm"
                  data-testid={`panel-empty-group-add-${group.groupId}`}
                  aria-haspopup={
                    addTab.addChat && !addTab.addChat.openMenu
                      ? undefined
                      : 'menu'
                  }
                  aria-expanded={
                    addTab.addChat && !addTab.addChat.openMenu
                      ? undefined
                      : addTab.menu !== undefined
                  }
                  onClick={(): void => {
                    addTab.onAddTab(group.groupId);
                  }}
                >
                  {addTab.label}
                </Button>
              ) : null}
              <Button
                variant="ghost"
                size="sm"
                data-testid={`panel-empty-group-close-${group.groupId}`}
                disabled={!hasMultipleGroups}
                onClick={(): void => {
                  callbacks.onCloseGroup(group.groupId);
                }}
              >
                {chrome?.closeGroup ??
                  DEFAULT_PANEL_CHROME_LABELS.closeGroup ??
                  'Close panel'}
              </Button>
            </div>
          </div>
        ) : null}
        {group.tabs.map((tab) => {
          const isActiveTab = tab.panelId === group.activePanelId;
          const contentId = tab.contentId ?? tab.panelId;

          if (getPanelContentElement) {
            return (
              <AdoptedPanelTabContent
                key={contentId}
                contentId={contentId}
                kind={tab.kind}
                hidden={!isActiveTab}
                getPanelContentElement={getPanelContentElement}
              />
            );
          }

          return (
            <div
              key={contentId}
              className="canopy-panel-content"
              data-panel-kind={tab.kind}
              hidden={!isActiveTab}
            >
              {renderPanelContent({
                panelId: tab.panelId,
                kind: tab.kind,
                isActive: isActiveGroup && isActiveTab,
                isVisible:
                  isActiveTab && isGroupVisible && collapsedEdge === null,
              })}
            </div>
          );
        })}
        <PanelDropOverlay
          groupId={group.groupId}
          direction={dropTarget?.direction ?? null}
          overlayBox={dropTarget?.overlayBox ?? null}
          visible={isDragOverBody}
          showZones={isDragOverBody}
        />
      </div>
      {collapsedEdge !== null && !fixedTopology ? (
        <PanelCollapsedBar
          group={group}
          edge={collapsedEdge}
          isActiveGroup={isActiveGroup}
          hasMultipleGroups={hasMultipleGroups}
          callbacks={callbacks}
          canPopOut={canPopOut}
          chrome={chrome}
          addTab={addTab}
          renderTabIcon={renderCollapsedTabIcon ?? renderTabIcon}
          getTabTitle={getTabTitle}
          isTabTitlePrivate={isTabTitlePrivate}
          renderTabAccessibleStatus={renderTabAccessibleStatus}
          renderTabTooltip={renderTabTooltip}
          tabStripAccessory={tabStripAccessory}
        />
      ) : null}
    </div>
  );
}

export const PanelGroup: NamedExoticComponent<PanelGroupProps> =
  memo(PanelGroupComponent);
