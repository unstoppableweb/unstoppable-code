'use client';

import { useEffect, type JSX, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { isPanelKind } from '@canopy/protocol';
import { PANEL_CONTENT_HOST_ATTRIBUTE } from '@canopy/ui-shared/panels';
import {
  AppErrorBoundary,
  type AppErrorBoundaryHost,
} from '../../feedback/AppErrorBoundary';
import {
  getAuxPanelLayoutOwnerKey,
  usePanelLayoutStore,
  type WorktreePanelLayout,
} from './panel-layout-store';
import {
  auxPanelHostState,
  PanelHostContext,
  PanelPlacementContext,
  PanelVisibilityContext,
  PanelWorktreeContext,
  worktreeSelectionFromPanelOwnerKey,
  type PanelHostState,
  type PanelPlacement,
  type PanelWorktreeSelection,
} from './panel-contexts';
import { shownPanelLayout, type IsPanelTabHidden } from './shown-panel-layout';

export interface RenderPanelContentArgs {
  readonly panelId: string;
  readonly kind: string;
  readonly instance?: Readonly<Record<string, string>>;
  readonly isActive: boolean;
  readonly isVisible: boolean;
}

export interface PanelContentRootProps {
  worktreeKey: string | null;
  hostState: PanelHostState;
  renderPanelContent: (args: RenderPanelContentArgs) => ReactNode;
  auxLayoutKeys?: readonly string[];
  includeAuxWindows?: boolean;
  deferHiddenContent?: (kind: string) => boolean;
  isTabHidden?: IsPanelTabHidden;
  errorHost?: AppErrorBoundaryHost;
}

function ownerKeyOf(layoutKey: string): string {
  return getAuxPanelLayoutOwnerKey(layoutKey) ?? layoutKey;
}

function containerKey(ownerKey: string, contentId: string): string {
  return `${ownerKey}::${contentId}`;
}

const CONTEXT_VALUE_LIMIT = 512;
const ownerSelections = new Map<string, PanelWorktreeSelection | null>();
const panelPlacements = new Map<string, PanelPlacement>();

function ownerSelectionOf(ownerKey: string): PanelWorktreeSelection | null {
  const known = ownerSelections.get(ownerKey);
  if (known !== undefined) return known;
  if (ownerSelections.size >= CONTEXT_VALUE_LIMIT) ownerSelections.clear();
  const selection = worktreeSelectionFromPanelOwnerKey(ownerKey);
  ownerSelections.set(ownerKey, selection);
  return selection;
}

function panelPlacementOf(layoutKey: string, groupId: string): PanelPlacement {
  const key = `${layoutKey}\u0000${groupId}`;
  const known = panelPlacements.get(key);
  if (known !== undefined) return known;
  if (panelPlacements.size >= CONTEXT_VALUE_LIMIT) panelPlacements.clear();
  const placement: PanelPlacement = { layoutKey, groupId };
  panelPlacements.set(key, placement);
  return placement;
}

const panelContentContainers = new Map<string, HTMLElement>();
const shownPanelContent = new Set<string>();

export function acquirePanelContentElement(
  ownerWorktreeKey: string,
  contentId: string,
): HTMLElement {
  const key = containerKey(ownerWorktreeKey, contentId);
  const existing = panelContentContainers.get(key);
  if (existing) return existing;

  const element = document.createElement('div');
  element.className = 'canopy-panel-content-host';
  element.setAttribute(PANEL_CONTENT_HOST_ATTRIBUTE, contentId);
  element.style.display = 'flex';
  element.style.flexDirection = 'column';
  element.style.flex = '1 1 auto';
  element.style.width = '100%';
  element.style.minWidth = '0';
  element.style.minHeight = '0';
  element.style.overflow = 'hidden';
  panelContentContainers.set(key, element);
  return element;
}

export function resetPanelContentContainersForTests(): void {
  panelContentContainers.forEach((element) => {
    element.remove();
  });
  panelContentContainers.clear();
  shownPanelContent.clear();
}

function collectLivePanelKeys(
  layouts: Record<string, WorktreePanelLayout>,
): Set<string> {
  const live = new Set<string>();
  for (const [layoutKey, layout] of Object.entries(layouts)) {
    const ownerKey = ownerKeyOf(layoutKey);
    for (const group of Object.values(layout.groups)) {
      for (const tab of group.tabs) {
        live.add(containerKey(ownerKey, tab.contentId ?? tab.panelId));
      }
    }
  }
  return live;
}

function PanelContentSlot({
  render,
  args,
}: {
  readonly render: PanelContentRootProps['renderPanelContent'];
  readonly args: RenderPanelContentArgs;
}): ReactNode {
  return render(args);
}

export function PanelContentRoot({
  worktreeKey,
  hostState,
  renderPanelContent,
  auxLayoutKeys = [],
  includeAuxWindows = true,
  deferHiddenContent,
  isTabHidden,
  errorHost,
}: PanelContentRootProps): JSX.Element {
  const layouts = usePanelLayoutStore((state) => state.layouts);

  useEffect(() => {
    const live = collectLivePanelKeys(layouts);
    const stale: string[] = [];
    panelContentContainers.forEach((element, key) => {
      if (!live.has(key)) {
        element.remove();
        stale.push(key);
      }
    });
    for (const key of stale) panelContentContainers.delete(key);
    shownPanelContent.forEach((key) => {
      if (!live.has(key)) shownPanelContent.delete(key);
    });
    for (const [layoutKey, layout] of Object.entries(layouts)) {
      for (const group of Object.values(layout.groups)) {
        for (const tab of group.tabs) {
          const element = panelContentContainers.get(
            containerKey(ownerKeyOf(layoutKey), tab.contentId ?? tab.panelId),
          );
          if (
            element?.getAttribute(PANEL_CONTENT_HOST_ATTRIBUTE) !== tab.panelId
          )
            element?.setAttribute(PANEL_CONTENT_HOST_ATTRIBUTE, tab.panelId);
        }
      }
    }
  }, [layouts]);

  const mountedLayoutKeys: string[] = [];
  if (worktreeKey !== null && layouts[worktreeKey] !== undefined) {
    mountedLayoutKeys.push(worktreeKey);
  }
  if (includeAuxWindows) {
    for (const layoutKey of auxLayoutKeys) {
      if (layouts[layoutKey] !== undefined) mountedLayoutKeys.push(layoutKey);
    }
  }

  const portals: ReactNode[] = [];
  for (const layoutKey of mountedLayoutKeys) {
    const ownerKey = ownerKeyOf(layoutKey);
    const ownerSelection = ownerSelectionOf(ownerKey);
    const layoutHostState =
      getAuxPanelLayoutOwnerKey(layoutKey) === null
        ? hostState
        : auxPanelHostState(hostState);
    const viewModel = shownPanelLayout(
      layouts[layoutKey].viewModel,
      isTabHidden,
    );
    for (const group of viewModel.groups) {
      const placement = panelPlacementOf(layoutKey, group.groupId);
      const isActiveGroup = group.groupId === viewModel.activeGroupId;
      const isGroupVisible =
        viewModel.maximizedGroupId === null ||
        group.groupId === viewModel.maximizedGroupId;
      const isGroupExpanded = group.collapsed === undefined;
      for (const tab of group.tabs) {
        const isActiveTab = tab.panelId === group.activePanelId;
        const isVisible = isActiveTab && isGroupVisible && isGroupExpanded;
        const contentId = tab.contentId ?? tab.panelId;
        const key = containerKey(ownerKey, contentId);
        if (isVisible) shownPanelContent.add(key);
        else if (
          deferHiddenContent?.(tab.kind) === true &&
          !shownPanelContent.has(key)
        )
          continue;
        portals.push(
          createPortal(
            <PanelHostContext.Provider value={layoutHostState}>
              <PanelWorktreeContext.Provider value={ownerSelection}>
                <PanelPlacementContext.Provider value={placement}>
                  <PanelVisibilityContext.Provider value={isVisible}>
                    <AppErrorBoundary
                      layout="fill"
                      message="Couldn't show this panel."
                      recoveryLabel="Reload panel"
                      recoveringLabel="Reloading panel…"
                      testId="panel-error-fallback"
                      host={errorHost}
                      resetKey={
                        tab.instance !== undefined
                          ? JSON.stringify(tab.instance)
                          : undefined
                      }
                      context={{
                        panelKind: isPanelKind(tab.kind) ? tab.kind : 'unknown',
                      }}
                    >
                      <PanelContentSlot
                        render={renderPanelContent}
                        args={{
                          panelId: tab.panelId,
                          kind: tab.kind,
                          ...(tab.instance !== undefined
                            ? { instance: tab.instance }
                            : {}),
                          isActive: isActiveGroup && isActiveTab,
                          isVisible,
                        }}
                      />
                    </AppErrorBoundary>
                  </PanelVisibilityContext.Provider>
                </PanelPlacementContext.Provider>
              </PanelWorktreeContext.Provider>
            </PanelHostContext.Provider>,
            acquirePanelContentElement(ownerKey, contentId),
            key,
          ),
        );
      }
    }
  }

  return <>{portals}</>;
}
