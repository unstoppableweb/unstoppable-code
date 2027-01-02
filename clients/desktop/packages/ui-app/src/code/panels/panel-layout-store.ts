'use client';

import { create } from 'zustand';
import {
  buildCollapseSnapshotFromGrid,
  collapseEdgeAxis,
  createPanelLeafElement,
  DEFAULT_PANEL_LEAF_MINIMUM_HEIGHT,
  DEFAULT_PANEL_LEAF_MINIMUM_WIDTH,
  Direction,
  type Grid,
  getCollapseAffordance,
  getCollapseAffordances,
  getInnerCollapseSibling,
  getRelativeLocation,
  isGridBranchNode,
  isPanelLeafViewJson,
  Orientation,
  PANEL_COLLAPSED_BAR_SIZE,
  PanelLeafView,
  planRestoredCollapses,
  SerializableGrid,
  Sizing,
  splitDirectionToGridDirection,
  type CollapseSnapshot,
  type GridNodeDescriptor,
  type GridNode,
  type ISerializedGrid,
  type ISerializedNode,
  type IViewDeserializer,
  type IViewSize,
  type PanelCollapseAffordance,
  type PanelDropEdge,
  type PanelGroupModel,
  type PanelLayoutViewModel,
  type PanelRootDropEdge,
  type PanelSplitDirection,
  type PanelTabModel,
} from '@canopy/ui-shared/panels';
import {
  clampPanelTitle,
  isAutomationsPanelVariant,
  isModPanePanelInstance,
  isPipelineExecutionPanelInstance,
  isSessionBreakdownPanelInstance,
  isSubagentChatPanelInstance,
  isUsagePanelVariant,
  migratePanelLayout,
  PANEL_LAYOUT_FILE_VERSION,
  SINGLETON_PANEL_KINDS,
  type ISerializedPanelEntry,
  type ISerializedPanelLeafNode,
  type ISerializedPanelNode,
  type PanelCollapseEdge,
  type PanelCollapsedState,
  type PanelKind,
  type SerializablePanelLayoutFile,
  type SerializedPoppedPanelWindow,
} from '@canopy/protocol';

export { sanitizeRawPlanPanelBindings } from '@canopy/protocol';

export interface PanelTabDescriptor {
  readonly panelId: string;
  readonly kind: PanelKind;
  readonly title?: string;
  readonly instance?: Readonly<Record<string, string>>;
  readonly pinned?: boolean;
  readonly contentId?: string;
}

export interface AdoptLayoutTabsOptions {
  readonly preferredGroupId?: string;
  readonly fallbackAnchorGroupId?: string;
  readonly fallbackDirection?: PanelSplitDirection;
  readonly fallbackSize?: number;
}

export interface PanelGroupState {
  readonly lastChatPanelId?: string;
  readonly tabs: readonly PanelTabDescriptor[];
  readonly activePanelId: string | null;
  readonly collapsed?: PanelCollapsedState;
}

export interface SplitGroupSeed {
  readonly kind: PanelKind;
  readonly groupId?: string;
  readonly panelId?: string;
  readonly title?: string;
  readonly instance?: Readonly<Record<string, string>>;
}

export interface DefaultLayoutGroupSeed {
  readonly kind?: PanelKind;
  readonly groupId?: string;
  readonly panelId?: string;
  readonly title?: string;
  readonly instance?: Readonly<Record<string, string>>;
  readonly size?: number;
}

export interface DefaultLayoutDescriptor {
  readonly orientation: 'horizontal' | 'vertical';
  readonly groups: readonly DefaultLayoutGroupSeed[];
  readonly containerSize?: { readonly width: number; readonly height: number };
}

import type { PanelGridController } from '@canopy/ui-shared/components/panels';

export type { PanelGridController } from '@canopy/ui-shared/components/panels';

export interface WorktreePanelLayout {
  readonly grid: SerializableGrid<PanelLeafView>;
  readonly leafViews: Map<string, PanelLeafView>;
  readonly groups: Record<string, PanelGroupState>;
  readonly activeGroupId: string | null;
  readonly mruGroupIds: readonly string[];
  readonly maximizedGroupId: string | null;
  readonly revision: number;
  readonly viewModel: PanelLayoutViewModel;
  readonly controller: PanelGridController;
}

export interface PanelLayoutState {
  layouts: Record<string, WorktreePanelLayout>;
  layoutSizeRevisions: Record<string, number>;

  initializeLayout(
    worktreeKey: string,
    descriptor: DefaultLayoutDescriptor,
  ): void;
  splitGroup(
    worktreeKey: string,
    groupId: string,
    direction: PanelSplitDirection,
    seed?: SplitGroupSeed,
    options?: { readonly activate?: boolean },
  ): string | null;
  addTab(
    worktreeKey: string,
    groupId: string,
    kind: PanelKind,
    opts?: {
      readonly panelId?: string;
      readonly title?: string;
      readonly instance?: Readonly<Record<string, string>>;
      readonly openFirstChatPanel?: boolean;
      readonly activate?: boolean;
    },
  ): string | null;
  updateTabInstanceTitle(
    worktreeKey: string,
    panelId: string,
    title: string,
  ): void;
  closeGroup(worktreeKey: string, groupId: string): boolean;
  selectTab(
    worktreeKey: string,
    groupId: string,
    panelId: string,
    options?: { focus?: boolean },
  ): void;
  reorderTab(
    worktreeKey: string,
    groupId: string,
    panelId: string,
    toIndex: number,
  ): void;
  replaceTab(
    worktreeKey: string,
    groupId: string,
    panelId: string,
    replacement: PanelTabDescriptor,
    options?: { readonly keepContent?: boolean },
  ): boolean;
  closeTab(
    worktreeKey: string,
    groupId: string,
    panelId: string,
    options?: {
      readonly keepEmptyGroup?: boolean;
      readonly keepMaximize?: boolean;
    },
  ): void;
  closeTabs(worktreeKey: string, groupId: string, panelIds: string[]): void;
  setTabPinned(
    worktreeKey: string,
    groupId: string,
    panelId: string,
    pinned: boolean,
  ): void;
  moveGroup(
    worktreeKey: string,
    sourceGroupId: string,
    targetGroupId: string | null,
    edge: PanelDropEdge,
  ): boolean;
  movePanel(
    worktreeKey: string,
    panelId: string,
    targetGroupId: string,
    edge: PanelDropEdge,
    targetIndex?: number,
    options?: {
      readonly activate?: boolean;
    },
  ): boolean;
  canMovePanel(
    worktreeKey: string,
    panelId: string,
    targetGroupId: string,
    edge: PanelDropEdge,
  ): boolean;
  movePanelToRootEdge(
    worktreeKey: string,
    panelId: string,
    edge: PanelRootDropEdge,
  ): boolean;
  canMovePanelToRootEdge(
    worktreeKey: string,
    panelId: string,
    edge: PanelRootDropEdge,
  ): boolean;
  focusGroup(worktreeKey: string, groupId: string): void;
  focusGroupInDirection(
    worktreeKey: string,
    direction: PanelSplitDirection,
  ): string | null;
  maximizeGroup(worktreeKey: string, groupId: string, maximized: boolean): void;
  collapseGroup(
    worktreeKey: string,
    groupId: string,
    options?: { readonly auto?: boolean },
  ): boolean;
  expandGroup(
    worktreeKey: string,
    groupId: string,
    options?: {
      readonly activatePanelId?: string;
      readonly focus?: boolean;
    },
  ): boolean;
  ensureGroupExpanded(
    worktreeKey: string,
    groupId: string,
    options?: { readonly focus?: boolean },
  ): void;
  arrangeGroups(worktreeKey: string, arrangement: 'even'): void;
  layoutContainer(worktreeKey: string, width: number, height: number): void;
  resizeGroup(worktreeKey: string, groupId: string, size: IViewSize): void;
  serializeLayout(
    worktreeKey: string,
    options?: { readonly forPersistence?: boolean },
  ): SerializablePanelLayoutFile | null;
  restoreLayout(
    worktreeKey: string,
    file: unknown,
    containerSize?: { readonly width: number; readonly height: number },
  ): boolean;
  disposeLayout(worktreeKey: string): void;
  extractGroupToLayout(
    worktreeKey: string,
    groupId: string,
    targetLayoutKey: string,
  ): boolean;
  extractPanelToLayout(
    worktreeKey: string,
    groupId: string,
    panelId: string,
    targetLayoutKey: string,
  ): boolean;
  adoptLayoutTabs(
    sourceLayoutKey: string,
    targetLayoutKey: string,
    options?: AdoptLayoutTabsOptions,
  ): boolean;
  removeExcludedKindTabs(worktreeKey: string): boolean;
}

const DEFAULT_CONTAINER_WIDTH = 1200;
const DEFAULT_CONTAINER_HEIGHT = 800;

const fixedTopologyLayoutKeys = new Set<string>();

export function setPanelLayoutFixedTopology(
  worktreeKey: string,
  fixed: boolean,
): void {
  const wasFixed = fixedTopologyLayoutKeys.has(worktreeKey);
  if (fixed) fixedTopologyLayoutKeys.add(worktreeKey);
  else fixedTopologyLayoutKeys.delete(worktreeKey);
  if (wasFixed === fixed) return;

  syncPanelDrawerVisibility(worktreeKey, []);
}

export function syncPanelDrawerVisibility(
  worktreeKey: string,
  drawers: readonly (string | undefined)[],
): void {
  const fixed = hasFixedTopology(worktreeKey);
  const layout = usePanelLayoutStore.getState().layouts[worktreeKey];
  if (!layout) return;

  if (fixed)
    layout.grid.setCollapsedViews(
      new Set<PanelLeafView>(),
      PANEL_COLLAPSED_BAR_SIZE,
    );

  let visibilityChanged = false;
  for (const [groupId, group] of Object.entries(layout.groups)) {
    if (group.collapsed === undefined) continue;
    const view = layout.leafViews.get(groupId);
    const visible = !fixed && !drawers.includes(groupId);
    if (!view || layout.grid.isViewVisible(view) === visible) continue;
    layout.grid.setViewVisible(view, visible);
    visibilityChanged = true;
  }
  if (!fixed)
    syncCollapsedBranches(layout.grid, layout.groups, layout.leafViews);
  if (!visibilityChanged) return;

  const revision = layout.revision + 1;
  usePanelLayoutStore.setState((state) => {
    if (state.layouts[worktreeKey] !== layout) return state;
    return {
      layouts: {
        ...state.layouts,
        [worktreeKey]: {
          ...layout,
          revision,
          controller: buildController(layout.grid, revision, layout.leafViews),
        },
      },
    };
  });
}

function hasFixedTopology(worktreeKey: string): boolean {
  return fixedTopologyLayoutKeys.has(worktreeKey);
}

let scopeExcludedKinds:
  | ((worktreeKey: string) => ReadonlySet<PanelKind>)
  | null = null;

export function setPanelLayoutScopeExcludedKinds(
  resolve: ((worktreeKey: string) => ReadonlySet<PanelKind>) | null,
): void {
  scopeExcludedKinds = resolve;
}

export function isPanelKindExcluded(
  worktreeKey: string,
  kind: PanelKind,
): boolean {
  return scopeExcludedKinds?.(worktreeKey).has(kind) === true;
}

let fixedSidePanelTabsClosable = false;

const FIXED_OPTIONAL_GROUP_IDS: ReadonlySet<string> = new Set([
  'group-extras',
  'group-terminal',
]);

const FIXED_SIDE_PANEL_GROUP_ID = 'group-extras';

const narrowCollapsedSidePanels = new Map<string, number>();
export function isGroupFoldedForWidth(
  worktreeKey: string,
  groupId: string,
): boolean {
  return (
    groupId === FIXED_SIDE_PANEL_GROUP_ID &&
    narrowCollapsedSidePanels.has(worktreeKey)
  );
}

let fittingSidePanelToWidth = false;
export const SIDE_PANEL_REOPEN_HYSTERESIS_PX = 48;
const lastFittedWidths = new Map<string, number>();

function fitSidePanelToWidth(worktreeKey: string, width: number): void {
  const store = usePanelLayoutStore.getState();
  const layout = store.layouts[worktreeKey];
  const sidePanel = layout?.groups[FIXED_SIDE_PANEL_GROUP_ID];
  if (!layout || sidePanel === undefined || layout.maximizedGroupId !== null) {
    return;
  }
  const previousWidth = lastFittedWidths.get(worktreeKey);
  lastFittedWidths.set(worktreeKey, width);
  const narrowed = previousWidth === undefined || width < previousWidth - 0.5;
  const fold = narrowCollapsedSidePanels.get(worktreeKey);
  fittingSidePanelToWidth = true;
  try {
    if (sidePanel.collapsed === undefined) {
      narrowCollapsedSidePanels.delete(worktreeKey);
      const minimum = layout.grid.minimumWidth;
      if (narrowed && width < minimum - 0.5) {
        narrowCollapsedSidePanels.set(worktreeKey, minimum);
        if (!store.collapseGroup(worktreeKey, FIXED_SIDE_PANEL_GROUP_ID)) {
          narrowCollapsedSidePanels.delete(worktreeKey);
        }
      }
    } else if (
      fold !== undefined &&
      width >= fold + SIDE_PANEL_REOPEN_HYSTERESIS_PX
    ) {
      narrowCollapsedSidePanels.delete(worktreeKey);
      store.expandGroup(worktreeKey, FIXED_SIDE_PANEL_GROUP_ID, {
        focus: false,
      });
    }
  } finally {
    fittingSidePanelToWidth = false;
  }
}

function forgetNarrowCollapse(worktreeKey: string, groupId: string): void {
  if (!fittingSidePanelToWidth && groupId === FIXED_SIDE_PANEL_GROUP_ID) {
    narrowCollapsedSidePanels.delete(worktreeKey);
  }
}

export function setFixedSidePanelTabsClosable(closable: boolean): void {
  fixedSidePanelTabsClosable = closable;
}

function isFixedSidePanelTab(
  worktreeKey: string,
  tab: Pick<PanelTabDescriptor, 'kind'>,
): boolean {
  return (
    hasFixedTopology(worktreeKey) &&
    !fixedSidePanelTabsClosable &&
    (tab.kind === 'activity-section' || tab.kind === 'file-explorer')
  );
}

function keepsEmptyGroups(worktreeKey: string): boolean {
  return hasFixedTopology(worktreeKey) && fixedSidePanelTabsClosable;
}

export type PanelTabCloseGuard = (
  layoutKey: string,
  tab: PanelTabDescriptor,
) => boolean;

let panelTabCloseGuard: PanelTabCloseGuard | undefined;

export function setPanelTabCloseGuard(
  guard: PanelTabCloseGuard | undefined,
): void {
  panelTabCloseGuard = guard;
}

function isCloseProtectedTab(
  layoutKey: string,
  tab: PanelTabDescriptor,
): boolean {
  return panelTabCloseGuard?.(layoutKey, tab) === true;
}

export type PanelLeafDocumentResolver = (
  groupId: string,
) => Document | undefined;

let panelLeafDocumentResolver: PanelLeafDocumentResolver | undefined;

export function setPanelLeafDocumentResolver(
  resolver: PanelLeafDocumentResolver | undefined,
): void {
  panelLeafDocumentResolver = resolver;
}

function getOwnerDocument(groupId: string): Document {
  return panelLeafDocumentResolver?.(groupId) ?? document;
}

export function isSingletonPanelKind(kind: PanelKind): boolean {
  return SINGLETON_PANEL_KINDS.has(kind);
}

export function getPanelInstanceKey(
  descriptor: Pick<PanelTabDescriptor, 'kind' | 'instance'>,
): string {
  switch (descriptor.kind) {
    case 'terminal':
      return `terminal:${descriptor.instance?.terminalId ?? ''}`;
    case 'chat':
      return `chat:${descriptor.instance?.chatTabId ?? ''}`;
    case 'file-diff':
      return `file-diff:${
        descriptor.instance?.fileTabId ?? descriptor.instance?.filePath ?? ''
      }`;
    case 'activity-card':
      return `activity-card:${descriptor.instance?.sectionId ?? ''}`;
    case 'usage':
      return `usage:${descriptor.instance?.variant ?? ''}`;
    case 'automations':
      return `automations:${descriptor.instance?.variant ?? ''}`;
    case 'browser':
      return `browser:${descriptor.instance?.browserId ?? ''}`;
    case 'pipeline-execution':
      return `pipeline-execution:${descriptor.instance?.executionId ?? ''}`;
    case 'subagent-chat':
      return `subagent-chat:${encodeURIComponent(
        descriptor.instance?.rootChatId ?? '',
      )}/${encodeURIComponent(descriptor.instance?.subagentId ?? '')}`;
    case 'session-breakdown':
      return `session-breakdown:${descriptor.instance?.chatId ?? ''}`;
    case 'mod-pane':
      return `mod-pane:${encodeURIComponent(
        descriptor.instance?.chatId ?? '',
      )}/${descriptor.instance?.paneId ?? ''}`;
    case 'plan':
      return `plan:${descriptor.instance?.planId?.trim() ?? ''}`;
    case 'plan-diagram':
      return `plan-diagram:${descriptor.instance?.planId?.trim() ?? ''}`;
    case 'new-tab':
      return `new-tab:${descriptor.instance?.newTabId ?? ''}`;
    default:
      return descriptor.kind;
  }
}

function satisfiesInstanceContract(
  kind: PanelKind,
  instance: Readonly<Record<string, string>> | undefined,
): boolean {
  switch (kind) {
    case 'pipeline-execution':
      return isPipelineExecutionPanelInstance(instance);
    case 'subagent-chat':
      return isSubagentChatPanelInstance(instance);
    case 'session-breakdown':
      return isSessionBreakdownPanelInstance(instance);
    case 'mod-pane':
      return isModPanePanelInstance(instance);
    case 'chat':
      return isNonEmpty(instance?.chatTabId);
    case 'file-diff':
      return isNonEmpty(instance?.fileTabId) || isNonEmpty(instance?.filePath);
    case 'activity-card':
      return isNonEmpty(instance?.sectionId);
    case 'usage':
      return isUsagePanelVariant(instance?.variant);
    case 'automations':
      return isAutomationsPanelVariant(instance?.variant);
    case 'browser':
      return isNonEmpty(instance?.browserId?.trim());
    case 'plan':
    case 'plan-diagram':
      return isNonEmpty(instance?.planId?.trim());
    default:
      return true;
  }
}

function isNonEmpty(value: string | undefined): boolean {
  return typeof value === 'string' && value.length > 0;
}

export const PRUNABLE_BOUND_PANEL_KINDS: ReadonlySet<PanelKind> =
  new Set<PanelKind>(['plan', 'plan-diagram']);

function shouldPruneBoundPanelEntry(
  entry: ISerializedPanelEntry,
  seen: Set<string>,
): boolean {
  if (!PRUNABLE_BOUND_PANEL_KINDS.has(entry.kind)) {
    return false;
  }
  if (!satisfiesInstanceContract(entry.kind, entry.instance)) {
    return true;
  }
  const instanceKey = getPanelInstanceKey(entry);
  if (seen.has(instanceKey)) {
    return true;
  }
  seen.add(instanceKey);
  return false;
}

function pruneBoundPanelNode(
  node: ISerializedPanelNode,
  seen: Set<string>,
): ISerializedPanelNode {
  if (node.type === 'leaf') {
    const panels = node.panels.filter(
      (entry) => !shouldPruneBoundPanelEntry(entry, seen),
    );
    if (panels.length === node.panels.length) {
      return node;
    }
    const activePanelId =
      node.activePanelId !== null &&
      panels.some((entry) => entry.panelId === node.activePanelId)
        ? node.activePanelId
        : (panels[0]?.panelId ?? null);
    return { ...node, panels, activePanelId };
  }
  let changed = false;
  const children = node.children.map((child) => {
    const next = pruneBoundPanelNode(child, seen);
    changed ||= next !== child;
    return next;
  });
  return changed ? { ...node, children } : node;
}

function serializedNodeHasPanels(node: ISerializedPanelNode): boolean {
  return node.type === 'leaf'
    ? node.panels.length > 0
    : node.children.some(serializedNodeHasPanels);
}

export function pruneInvalidBoundPanelEntries(
  file: SerializablePanelLayoutFile,
): SerializablePanelLayoutFile {
  const seen = new Set<string>();
  const root = pruneBoundPanelNode(file.grid.root, seen);
  let poppedChanged = false;
  const poppedOut: SerializedPoppedPanelWindow[] = [];
  for (const entry of file.poppedOut ?? []) {
    const popRoot = pruneBoundPanelNode(entry.grid.root, seen);
    if (popRoot === entry.grid.root) {
      poppedOut.push(entry);
      continue;
    }
    poppedChanged = true;
    if (serializedNodeHasPanels(popRoot)) {
      poppedOut.push({ ...entry, grid: { ...entry.grid, root: popRoot } });
    }
  }
  const grid = root === file.grid.root ? file.grid : { ...file.grid, root };
  if (!poppedChanged) {
    return grid === file.grid ? file : { ...file, grid };
  }
  const next: SerializablePanelLayoutFile = {
    version: file.version,
    grid,
    activeGroupId: file.activeGroupId,
    mostRecentActiveGroupIds: file.mostRecentActiveGroupIds,
  };
  return poppedOut.length > 0 ? { ...next, poppedOut } : next;
}

function collectFamilyLayoutKeys(
  layouts: Record<string, WorktreePanelLayout>,
  layoutKey: string,
): string[] {
  const ownerKey = getAuxPanelLayoutOwnerKey(layoutKey) ?? layoutKey;
  return Object.keys(layouts).filter(
    (key) => key === ownerKey || getAuxPanelLayoutOwnerKey(key) === ownerKey,
  );
}

function familyHasInstanceKey(
  layouts: Record<string, WorktreePanelLayout>,
  familyKeys: readonly string[],
  instanceKey: string,
): boolean {
  return familyKeys.some((key) =>
    Object.values(layouts[key]?.groups ?? {}).some((groupState) =>
      groupState.tabs.some((tab) => getPanelInstanceKey(tab) === instanceKey),
    ),
  );
}

const DROPPABLE_BOUND_PANEL_KINDS: ReadonlySet<PanelKind> = new Set<PanelKind>([
  'pipeline-execution',
  'subagent-chat',
  'session-breakdown',
  'mod-pane',
]);

function collectOtherFamilyDroppableBoundKeys(
  layouts: Record<string, WorktreePanelLayout>,
  layoutKey: string,
): Set<string> {
  const keys = new Set<string>();
  for (const key of collectFamilyLayoutKeys(layouts, layoutKey)) {
    if (key === layoutKey) continue;
    for (const groupState of Object.values(layouts[key]?.groups ?? {})) {
      for (const tab of groupState.tabs) {
        if (DROPPABLE_BOUND_PANEL_KINDS.has(tab.kind)) {
          keys.add(getPanelInstanceKey(tab));
        }
      }
    }
  }
  return keys;
}

function familyHasPanelId(
  layouts: Record<string, WorktreePanelLayout>,
  familyKeys: readonly string[],
  panelId: string,
): boolean {
  return familyKeys.some((key) =>
    Object.values(layouts[key]?.groups ?? {}).some((groupState) =>
      groupState.tabs.some((tab) => tab.panelId === panelId),
    ),
  );
}

function newTabContentId(
  layouts: Record<string, WorktreePanelLayout>,
  familyKeys: readonly string[],
  panelId: string,
): string | undefined {
  const taken = familyKeys.some((key) =>
    Object.values(layouts[key]?.groups ?? {}).some((groupState) =>
      groupState.tabs.some((tab) => tab.contentId === panelId),
    ),
  );
  return taken ? generateId('panel') : undefined;
}

export interface PanelInstanceLocation {
  readonly layoutKey: string;
  readonly groupId: string;
  readonly panelId: string;
}

export function findPanelByInstanceKey(
  worktreeKey: string,
  instanceKey: string,
): PanelInstanceLocation | null {
  const layouts = usePanelLayoutStore.getState().layouts;
  const familyKeys = collectFamilyLayoutKeys(layouts, worktreeKey).sort(
    (a, b) => Number(isAuxPanelLayoutKey(a)) - Number(isAuxPanelLayoutKey(b)),
  );
  for (const layoutKey of familyKeys) {
    const layout = layouts[layoutKey];
    if (!layout) continue;
    for (const [groupId, groupState] of Object.entries(layout.groups)) {
      for (const tab of groupState.tabs) {
        if (getPanelInstanceKey(tab) === instanceKey) {
          return { layoutKey, groupId, panelId: tab.panelId };
        }
      }
    }
  }
  return null;
}

function generateId(prefix: 'group' | 'panel'): string {
  const uuid =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2);
  return `${prefix}-${uuid}`;
}

function createLeafView(groupId: string): PanelLeafView {
  return new PanelLeafView({
    id: groupId,
    element: createPanelLeafElement(getOwnerDocument(groupId)),
    minimumWidth: DEFAULT_PANEL_LEAF_MINIMUM_WIDTH,
  });
}

function dropEdgeToDirection(
  edge: Exclude<PanelDropEdge, 'center'>,
): Direction {
  switch (edge) {
    case 'top':
      return Direction.Up;
    case 'bottom':
      return Direction.Down;
    case 'left':
      return Direction.Left;
    case 'right':
      return Direction.Right;
  }
}

function collectLeafOrder(grid: Grid<PanelLeafView>): string[] {
  const order: string[] = [];
  const visit = (node: GridNode<PanelLeafView>): void => {
    if (isGridBranchNode(node)) {
      for (const child of node.children) {
        visit(child);
      }
      return;
    }
    order.push(node.view.id);
  };
  visit(grid.getViews());
  return order;
}

function focusMru(mru: readonly string[], groupId: string): string[] {
  return [groupId, ...mru.filter((id) => id !== groupId)];
}

function buildLayoutCollapseSnapshot(
  grid: Grid<PanelLeafView>,
  groups: Record<string, PanelGroupState>,
): CollapseSnapshot | null {
  return buildCollapseSnapshotFromGrid(grid, (groupId) => ({
    collapsedEdge: groups[groupId]?.collapsed?.edge ?? null,
    tabCount:
      groups[groupId]?.tabs.length ||
      (fixedSidePanelTabsClosable && FIXED_OPTIONAL_GROUP_IDS.has(groupId)
        ? 1
        : 0),
  }));
}

function partitionTabsByPinned(
  tabs: readonly PanelTabDescriptor[],
): PanelTabDescriptor[] {
  const pinned = tabs.filter((tab) => tab.pinned === true);
  if (pinned.length === 0 || pinned.length === tabs.length) {
    return [...tabs];
  }
  return [...pinned, ...tabs.filter((tab) => tab.pinned !== true)];
}

function deriveViewModel(
  grid: Grid<PanelLeafView>,
  groups: Record<string, PanelGroupState>,
  activeGroupId: string | null,
  maximizedGroupId: string | null,
): PanelLayoutViewModel {
  const snapshot =
    maximizedGroupId === null
      ? buildLayoutCollapseSnapshot(grid, groups)
      : null;
  const collapseAffordances =
    snapshot === null ? null : getCollapseAffordances(snapshot);
  const groupModels: PanelGroupModel[] = collectLeafOrder(grid).map(
    (groupId) => {
      const groupState = groups[groupId];
      const tabs: PanelTabModel[] = (groupState?.tabs ?? []).map((tab) => ({
        panelId: tab.panelId,
        kind: tab.kind,
        title: tab.title ?? tab.kind,
        ...(tab.instance !== undefined ? { instance: tab.instance } : {}),
        ...(tab.pinned === true ? { pinned: true } : {}),
        ...(tab.contentId !== undefined ? { contentId: tab.contentId } : {}),
      }));
      const collapsed = groupState?.collapsed;
      const collapseAffordance: PanelCollapseAffordance =
        collapseAffordances?.get(groupId) ?? { state: 'none' };
      return {
        groupId,
        tabs,
        activePanelId:
          collapsed !== undefined ? null : (groupState?.activePanelId ?? null),
        ...(collapsed !== undefined
          ? { collapsed: { edge: collapsed.edge } }
          : {}),
        collapseAffordance,
      };
    },
  );

  return { groups: groupModels, activeGroupId, maximizedGroupId };
}

function buildController(
  grid: SerializableGrid<PanelLeafView>,
  revision: number,
  leafViews: Map<string, PanelLeafView>,
): PanelGridController {
  return {
    grid,
    revision,
    projectEdgeDrop(targetId, edge, movingGroup) {
      const tree = grid.serialize();
      const leaves = new RestoredPanelLeafDeserializer(
        new Set(leafViews.keys()),
      );
      const draft = {
        grid: SerializableGrid.deserialize(tree, leaves),
        leafViews: leaves.views,
      };
      try {
        draft.grid.layout(tree.width, tree.height);
        let moved: PanelLeafView;
        if (movingGroup !== undefined) {
          const source = leaves.views.get(movingGroup);
          if (!source || !dockGroup(draft, source, targetId, edge)) return null;
          moved = source;
        } else {
          moved = createLeafView('tab-preview');
          leaves.views.set(moved.id, moved);
          if (targetId === null) {
            const size = edgeLeafSize(tree, edge);
            if (!size) return null;
            replaceGroupGrid(draft, withEdgeLeaf(tree, moved.id, edge, size));
          } else {
            const target = leaves.views.get(targetId);
            if (!target) return null;
            draft.grid.addView(
              moved,
              Sizing.Split,
              target,
              dropEdgeToDirection(edge),
            );
          }
        }
        draft.grid.layout(tree.width, tree.height);
        const find = (
          node: GridNode<PanelLeafView>,
        ): GridNode<PanelLeafView>['box'] | null => {
          if (!isGridBranchNode(node))
            return node.view === moved ? node.box : null;
          for (const child of node.children) {
            const box = find(child);
            if (box) return box;
          }
          return null;
        };
        return find(draft.grid.getViews());
      } finally {
        draft.grid.dispose();
        leaves.disposeAll();
      }
    },
    getCollapsedBranches: (): ReturnType<
      NonNullable<PanelGridController['getCollapsedBranches']>
    > => {
      const branches: {
        groupIds: string[];
        element: HTMLElement;
        edge: PanelCollapseEdge;
      }[] = [];
      const collect = (
        node: ReturnType<typeof grid.getViews>['children'][number],
      ): string[] =>
        isGridBranchNode(node)
          ? node.children.flatMap(collect)
          : [node.view.id];
      const visit = (
        node: ReturnType<typeof grid.getViews>,
        parentOrientation: Orientation,
      ): void => {
        if (node.collapsedElement !== undefined) {
          branches.push({
            groupIds: collect(node),
            element: node.collapsedElement,
            edge:
              parentOrientation === Orientation.HORIZONTAL
                ? node.collapsedAtEnd
                  ? 'right'
                  : 'left'
                : node.collapsedAtEnd
                  ? 'bottom'
                  : 'top',
          });
          return;
        }
        for (const child of node.children)
          if (isGridBranchNode(child))
            visit(
              child,
              parentOrientation === Orientation.HORIZONTAL
                ? Orientation.VERTICAL
                : Orientation.HORIZONTAL,
            );
      };
      const tree = grid.getViews();
      for (const child of tree.children)
        if (isGridBranchNode(child)) visit(child, grid.orientation);
      return branches;
    },
    getLeafElement: (groupId: string): HTMLElement | null =>
      leafViews.get(groupId)?.element ?? null,
  };
}

interface LayoutWork {
  grid: SerializableGrid<PanelLeafView>;
  leafViews: Map<string, PanelLeafView>;
  groups: Record<string, PanelGroupState>;
  activeGroupId: string | null;
  mruGroupIds: string[];
  maximizedGroupId: string | null;
  revision: number;
}

function startWork(layout: WorktreePanelLayout): LayoutWork {
  return {
    grid: layout.grid,
    leafViews: layout.leafViews,
    groups: { ...layout.groups },
    activeGroupId: layout.activeGroupId,
    mruGroupIds: [...layout.mruGroupIds],
    maximizedGroupId: layout.maximizedGroupId,
    revision: layout.revision,
  };
}

function scaleCollapsedExpandedSize(
  collapsed: PanelCollapsedState,
  widthScale: number,
  heightScale: number,
): PanelCollapsedState {
  const horizontal = collapseEdgeAxis(collapsed.edge) === 'horizontal';
  const scale = horizontal ? widthScale : heightScale;
  if (!Number.isFinite(scale) || scale === 1) {
    return collapsed;
  }
  const expandedSize = collapsed.expandedSize * scale;
  return expandedSize === collapsed.expandedSize
    ? collapsed
    : { ...collapsed, expandedSize };
}

function scaleCollapsedGroupRestoreSizes(
  groups: Record<string, PanelGroupState>,
  widthScale: number,
  heightScale: number,
): Record<string, PanelGroupState> {
  let scaledGroups = groups;
  for (const [groupId, group] of Object.entries(groups)) {
    const collapsed = group.collapsed;
    if (collapsed === undefined) continue;
    const scaled = scaleCollapsedExpandedSize(
      collapsed,
      widthScale,
      heightScale,
    );
    if (scaled === collapsed) continue;
    if (scaledGroups === groups) {
      scaledGroups = { ...groups };
    }
    scaledGroups[groupId] = { ...group, collapsed: scaled };
  }
  return scaledGroups;
}

function hasSerializedGridChanged(
  before: ISerializedGrid,
  after: ISerializedGrid,
): boolean {
  return (
    before.width !== after.width ||
    before.height !== after.height ||
    before.orientation !== after.orientation ||
    JSON.stringify(before.root) !== JSON.stringify(after.root)
  );
}

function workFocusGroup(work: LayoutWork, groupId: string): void {
  work.activeGroupId = groupId;
  work.mruGroupIds = focusMru(work.mruGroupIds, groupId);
}

function resizeInnerCollapsedGroup(
  grid: Grid<PanelLeafView>,
  view: PanelLeafView,
  sibling: PanelLeafView,
  edge: PanelCollapseEdge,
  size: number,
  collapsed: boolean,
): void {
  const horizontal = collapseEdgeAxis(edge) === 'horizontal';
  const expandedMinimum = horizontal
    ? DEFAULT_PANEL_LEAF_MINIMUM_WIDTH
    : DEFAULT_PANEL_LEAF_MINIMUM_HEIGHT;
  sibling.withHighLayoutPriority(() => {
    view.setConstraints(
      horizontal
        ? {
            minimumWidth: PANEL_COLLAPSED_BAR_SIZE,
            maximumWidth: Number.POSITIVE_INFINITY,
          }
        : {
            minimumHeight: PANEL_COLLAPSED_BAR_SIZE,
            maximumHeight: Number.POSITIVE_INFINITY,
          },
    );
    const targetSize = collapsed
      ? PANEL_COLLAPSED_BAR_SIZE
      : Math.max(expandedMinimum, size);
    grid.resizeView(
      view,
      horizontal ? { width: targetSize } : { height: targetSize },
    );
    const minimum = collapsed ? PANEL_COLLAPSED_BAR_SIZE : expandedMinimum;
    const maximum = collapsed
      ? PANEL_COLLAPSED_BAR_SIZE
      : Number.POSITIVE_INFINITY;
    view.setConstraints(
      horizontal
        ? { minimumWidth: minimum, maximumWidth: maximum }
        : { minimumHeight: minimum, maximumHeight: maximum },
    );
  });
}

function syncCollapsedBranches(
  grid: Grid<PanelLeafView>,
  groups: Record<string, PanelGroupState>,
  leafViews: Map<string, PanelLeafView>,
  pinLeaves = true,
  captureExpandedSizes = false,
): void {
  const collapsed = new Set<PanelLeafView>();
  for (const [id, group] of Object.entries(groups)) {
    const view = leafViews.get(id);
    if (
      group.collapsed !== undefined &&
      view !== undefined &&
      grid.isViewVisible(view)
    )
      collapsed.add(view);
  }
  grid.setCollapsedViews(
    collapsed,
    PANEL_COLLAPSED_BAR_SIZE,
    captureExpandedSizes,
  );
  if (!pinLeaves) return;
  for (const [id, group] of Object.entries(groups)) {
    const view = leafViews.get(id);
    if (group.collapsed === undefined || view === undefined) continue;
    const horizontal = collapseEdgeAxis(group.collapsed.edge) === 'horizontal';
    view.setConstraints(
      horizontal
        ? {
            minimumWidth: PANEL_COLLAPSED_BAR_SIZE,
            maximumWidth: PANEL_COLLAPSED_BAR_SIZE,
          }
        : {
            minimumHeight: PANEL_COLLAPSED_BAR_SIZE,
            maximumHeight: PANEL_COLLAPSED_BAR_SIZE,
          },
    );
  }
}

function expandGroupInWork(
  grid: Grid<PanelLeafView>,
  work: LayoutWork,
  groupId: string,
): boolean {
  const group = work.groups[groupId];
  const view = work.leafViews.get(groupId);
  const collapsed = group?.collapsed;
  if (group === undefined || view === undefined || collapsed === undefined) {
    return false;
  }
  if (grid.isViewInCollapsedBranch(view))
    view.setConstraints({
      minimumWidth: DEFAULT_PANEL_LEAF_MINIMUM_WIDTH,
      maximumWidth: Number.POSITIVE_INFINITY,
      minimumHeight: DEFAULT_PANEL_LEAF_MINIMUM_HEIGHT,
      maximumHeight: Number.POSITIVE_INFINITY,
    });
  work.groups[groupId] = { ...group, collapsed: undefined };
  syncCollapsedBranches(grid, work.groups, work.leafViews);
  grid.setViewVisible(view, true);
  const axis = collapseEdgeAxis(collapsed.edge);
  const snapshot = buildLayoutCollapseSnapshot(grid, work.groups);
  const siblingId =
    snapshot === null
      ? null
      : getInnerCollapseSibling(snapshot, groupId, collapsed.edge);
  const sibling =
    siblingId === null ? undefined : work.leafViews.get(siblingId);
  if (sibling !== undefined) {
    resizeInnerCollapsedGroup(
      grid,
      view,
      sibling,
      collapsed.edge,
      collapsed.expandedSize,
      false,
    );
  } else {
    if (axis === 'horizontal') {
      view.setConstraints({
        minimumWidth: DEFAULT_PANEL_LEAF_MINIMUM_WIDTH,
        maximumWidth: Number.POSITIVE_INFINITY,
      });
    } else {
      view.setConstraints({
        minimumHeight: DEFAULT_PANEL_LEAF_MINIMUM_HEIGHT,
        maximumHeight: Number.POSITIVE_INFINITY,
      });
    }
    const current = grid.getViewSize(view);
    grid.resizeView(view, {
      width: axis === 'horizontal' ? collapsed.expandedSize : current.width,
      height: axis === 'vertical' ? collapsed.expandedSize : current.height,
    });
  }
  grid.restoreExpandedSizes();
  return true;
}

function expandStaleCollapsesInWork(work: LayoutWork): boolean {
  const snapshot = buildLayoutCollapseSnapshot(work.grid, work.groups);
  if (snapshot === null) {
    return false;
  }
  const requestedEdges = new Map<string, PanelCollapseEdge>();
  for (const groupId of collectLeafOrder(work.grid)) {
    const collapsed = work.groups[groupId]?.collapsed;
    if (collapsed !== undefined) {
      requestedEdges.set(groupId, collapsed.edge);
    }
  }
  if (requestedEdges.size === 0) {
    return false;
  }
  const acceptedEdges = planRestoredCollapses(snapshot, requestedEdges);
  let expanded = false;
  for (const groupId of Array.from(requestedEdges.keys())) {
    if (
      !acceptedEdges.has(groupId) &&
      expandGroupInWork(work.grid, work, groupId)
    ) {
      expanded = true;
    }
  }
  return expanded;
}

function workRemoveGroup(work: LayoutWork, groupId: string): boolean {
  if (work.leafViews.size <= 1) {
    return false;
  }
  const view = work.leafViews.get(groupId);
  if (!view) {
    return false;
  }

  work.grid.removeView(view, Sizing.Auto);
  view.dispose();
  work.leafViews.delete(groupId);
  delete work.groups[groupId];
  work.mruGroupIds = work.mruGroupIds.filter((id) => id !== groupId);

  if (work.activeGroupId === groupId) {
    const next = work.mruGroupIds[0] ?? collectLeafOrder(work.grid)[0] ?? null;
    work.activeGroupId = next;
    if (next !== null) {
      work.mruGroupIds = focusMru(work.mruGroupIds, next);
    }
  }

  work.revision += 1;
  return true;
}

function workDetachTab(
  work: LayoutWork,
  groupId: string,
  panelId: string,
  keepEmptyGroup = false,
  moving = false,
): boolean {
  const group = work.groups[groupId];
  if (!group) {
    return false;
  }

  const remaining = group.tabs.filter((tab) => tab.panelId !== panelId);
  if (remaining.length === group.tabs.length) {
    return false;
  }

  if (remaining.length === 0) {
    if (!keepEmptyGroup && workRemoveGroup(work, groupId)) {
      return true;
    }
    work.groups[groupId] = keepEmptyGroup
      ? { ...group, tabs: [], activePanelId: null }
      : { tabs: [], activePanelId: null };
    return false;
  }

  let activePanelId = group.activePanelId;
  if (activePanelId === panelId) {
    const index = group.tabs.findIndex((tab) => tab.panelId === panelId);
    const neighbor = group.tabs[index + 1] ?? group.tabs[index - 1];
    const movedKind = group.tabs[index].kind;
    const previousChat =
      moving && movedKind !== 'chat'
        ? remaining.find(
            (tab) =>
              tab.kind === 'chat' && tab.panelId === group.lastChatPanelId,
          )
        : undefined;
    activePanelId = previousChat?.panelId ?? neighbor?.panelId ?? null;
  }
  work.groups[groupId] = { ...group, tabs: remaining, activePanelId };
  return false;
}

function workTakeTabs(
  work: LayoutWork,
  fixedTopology: boolean,
  matches: (groupId: string, tab: PanelTabDescriptor) => boolean,
): PanelTabDescriptor[] {
  const taken: PanelTabDescriptor[] = [];
  let removedGroup = false;
  for (const [groupId, group] of Object.entries(work.groups)) {
    const picked = group.tabs.filter((tab) => matches(groupId, tab));
    if (picked.length === 0) continue;
    taken.push(...picked);
    const remaining = group.tabs.filter((tab) => !picked.includes(tab));
    if (remaining.length === 0 && !fixedTopology) {
      if (workRemoveGroup(work, groupId)) {
        removedGroup = true;
        continue;
      }
    }
    work.groups[groupId] = {
      ...group,
      tabs: remaining,
      activePanelId: remaining.some(
        (tab) => tab.panelId === group.activePanelId,
      )
        ? group.activePanelId
        : (remaining[0]?.panelId ?? null),
    };
  }
  if (removedGroup) {
    expandStaleCollapsesInWork(work);
  }
  return taken;
}

function buildLayoutRecord(
  work: LayoutWork,
  previousController?: PanelGridController,
): WorktreePanelLayout {
  const maximizedGroupId = work.grid.hasMaximizedView()
    ? work.maximizedGroupId
    : null;
  const controller =
    previousController !== undefined &&
    previousController.grid === work.grid &&
    previousController.revision === work.revision
      ? previousController
      : buildController(work.grid, work.revision, work.leafViews);

  return {
    grid: work.grid,
    leafViews: work.leafViews,
    groups: work.groups,
    activeGroupId: work.activeGroupId,
    mruGroupIds: work.mruGroupIds,
    maximizedGroupId,
    revision: work.revision,
    viewModel: deriveViewModel(
      work.grid,
      work.groups,
      work.activeGroupId,
      maximizedGroupId,
    ),
    controller,
  };
}

function disposeLayoutRecord(layout: WorktreePanelLayout): void {
  layout.leafViews.forEach((view) => view.dispose());
  layout.grid.dispose();
}

function engineNodeToProtocolNode(
  node: ISerializedNode,
  groups: Record<string, PanelGroupState>,
  saveExpandedSide: 'hidden' | 'visible' | undefined,
): ISerializedPanelNode | null {
  if (node.type === 'leaf') {
    if (!isPanelLeafViewJson(node.data)) {
      return null;
    }
    const group = groups[node.data.id];
    if (!group) {
      return null;
    }
    const expanded =
      saveExpandedSide && node.data.id === FIXED_SIDE_PANEL_GROUP_ID
        ? group.collapsed
        : undefined;
    return {
      type: 'leaf',
      groupId: node.data.id,
      panels: group.tabs.map((tab) => ({
        panelId: tab.panelId,
        kind: tab.kind,
        ...(tab.title !== undefined
          ? { title: clampPanelTitle(tab.title) }
          : {}),
        ...(tab.instance !== undefined ? { instance: tab.instance } : {}),
        ...(tab.pinned === true ? { pinned: true } : {}),
      })),
      activePanelId: group.activePanelId,
      ...(group.collapsed !== undefined && !expanded
        ? { collapsed: group.collapsed }
        : {}),
      size: expanded?.expandedSize ?? node.size,
      ...(node.visible !== undefined
        ? { visible: expanded ? saveExpandedSide === 'visible' : node.visible }
        : {}),
      ...(node.maximized !== undefined ? { maximized: node.maximized } : {}),
    };
  }

  const children: ISerializedPanelNode[] = [];
  for (const child of node.data) {
    const converted = engineNodeToProtocolNode(child, groups, saveExpandedSide);
    if (!converted) {
      return null;
    }
    children.push(converted);
  }
  return {
    type: 'branch',
    children,
    size: node.size,
    ...(node.expandedSize !== undefined
      ? { expandedSize: node.expandedSize }
      : {}),
    ...(node.expandedSizes !== undefined
      ? { expandedSizes: node.expandedSizes }
      : {}),
    ...(node.visible !== undefined ? { visible: node.visible } : {}),
  };
}

function protocolNodeToEngineNode(
  node: ISerializedPanelNode,
  orientation: 0 | 1,
): ISerializedNode {
  if (node.type === 'leaf') {
    return {
      type: 'leaf',
      data: { id: node.groupId },
      size: node.size,
      ...(node.visible !== undefined ? { visible: node.visible } : {}),
      ...(node.maximized !== undefined ? { maximized: node.maximized } : {}),
    };
  }
  let expandedSizes = node.expandedSizes;
  if (expandedSizes === undefined) {
    const leaves = node.children.filter((child) => child.type === 'leaf');
    const expanded = leaves.filter((leaf) => leaf.collapsed === undefined);
    const axis = orientation === 1 ? 'horizontal' : 'vertical';
    if (
      leaves.length === node.children.length &&
      leaves.length > 1 &&
      expanded.length === 1 &&
      leaves.every(
        (leaf) =>
          leaf.visible !== false &&
          (leaf.collapsed === undefined ||
            collapseEdgeAxis(leaf.collapsed.edge) === axis),
      )
    ) {
      const total = leaves.reduce((sum, leaf) => sum + leaf.size, 0);
      const reserved = leaves.reduce(
        (sum, leaf) => sum + (leaf.collapsed?.expandedSize ?? 0),
        0,
      );
      if (total > reserved)
        expandedSizes = leaves.map(
          (leaf) => leaf.collapsed?.expandedSize ?? total - reserved,
        );
    }
  }
  return {
    type: 'branch',
    data: node.children.map((child) =>
      protocolNodeToEngineNode(child, orientation === 1 ? 0 : 1),
    ),
    size: node.size,
    ...(node.expandedSize !== undefined
      ? { expandedSize: node.expandedSize }
      : {}),
    ...(expandedSizes !== undefined ? { expandedSizes } : {}),
    ...(node.visible !== undefined ? { visible: node.visible } : {}),
  };
}

function collectProtocolLeaves(
  node: ISerializedPanelNode,
  out: ISerializedPanelLeafNode[],
): void {
  if (node.type === 'leaf') {
    out.push(node);
    return;
  }
  for (const child of node.children) {
    collectProtocolLeaves(child, out);
  }
}

class RestoredPanelLeafDeserializer implements IViewDeserializer<PanelLeafView> {
  readonly views = new Map<string, PanelLeafView>();

  constructor(private readonly validGroupIds: ReadonlySet<string>) {}

  fromJSON(json: unknown): PanelLeafView {
    if (!isPanelLeafViewJson(json)) {
      throw new Error('Invalid serialized panel leaf payload');
    }
    if (!this.validGroupIds.has(json.id) || this.views.has(json.id)) {
      throw new Error(`Invalid serialized panel leaf id: ${json.id}`);
    }
    const view = createLeafView(json.id);
    this.views.set(json.id, view);
    return view;
  }

  disposeAll(): void {
    this.views.forEach((view) => view.dispose());
    this.views.clear();
  }
}

const ROOT_EDGE_GROUP_FRACTION = 0.2;

class LivePanelLeafDeserializer implements IViewDeserializer<PanelLeafView> {
  private readonly seen = new Set<string>();

  constructor(private readonly views: ReadonlyMap<string, PanelLeafView>) {}

  fromJSON(json: unknown): PanelLeafView {
    if (!isPanelLeafViewJson(json)) {
      throw new Error('Invalid serialized panel leaf payload');
    }
    const view = this.views.get(json.id);
    if (!view || this.seen.has(json.id)) {
      throw new Error(`Invalid serialized panel leaf id: ${json.id}`);
    }
    this.seen.add(json.id);
    return view;
  }
}

function rootEdgeOrientation(edge: PanelRootDropEdge): Orientation {
  return edge === 'top' || edge === 'bottom'
    ? Orientation.VERTICAL
    : Orientation.HORIZONTAL;
}

interface RootEdgeMovePlan {
  readonly sourceGroupId: string;
  readonly movedTab: PanelTabDescriptor;
  readonly probe: ISerializedGrid;
  readonly newSize: number;
}

interface PanelMovePlan {
  readonly sourceGroupId: string;
  readonly movedTab: PanelTabDescriptor;
  readonly targetGroup: PanelGroupState;
  readonly targetView: PanelLeafView;
}

function planPanelMove(
  layout: WorktreePanelLayout,
  panelId: string,
  targetGroupId: string,
): PanelMovePlan | null {
  const targetGroup = layout.groups[targetGroupId];
  const targetView = layout.leafViews.get(targetGroupId);
  if (!targetGroup || !targetView) {
    return null;
  }
  const sourceGroupId = Object.keys(layout.groups).find((gid) =>
    layout.groups[gid].tabs.some((tab) => tab.panelId === panelId),
  );
  if (sourceGroupId === undefined) {
    return null;
  }
  const movedTab = layout.groups[sourceGroupId].tabs.find(
    (tab) => tab.panelId === panelId,
  );
  if (!movedTab) {
    return null;
  }
  return { sourceGroupId, movedTab, targetGroup, targetView };
}

function planRootEdgeMove(
  layout: WorktreePanelLayout,
  panelId: string,
  edge: PanelRootDropEdge,
): RootEdgeMovePlan | null {
  const sourceGroupId = Object.keys(layout.groups).find((gid) =>
    layout.groups[gid].tabs.some((tab) => tab.panelId === panelId),
  );
  if (sourceGroupId === undefined) {
    return null;
  }
  const sourceGroup = layout.groups[sourceGroupId];
  const movedTab = sourceGroup.tabs.find((tab) => tab.panelId === panelId);
  if (!movedTab) {
    return null;
  }
  if (sourceGroup.tabs.length === 1 && layout.leafViews.size === 1) {
    return null;
  }

  const probe = layout.grid.serialize();
  const newSize = edgeLeafSize(
    probe,
    edge,
    sourceGroup.tabs.length === 1 ? sourceGroupId : undefined,
  );
  return newSize ? { sourceGroupId, movedTab, probe, newSize } : null;
}

function edgeLeafSize(
  probe: ISerializedGrid,
  edge: PanelRootDropEdge,
  sourceGroupId?: string,
): number {
  if (probe.root.type !== 'branch') {
    return 0;
  }
  const requiredOrientation = rootEdgeOrientation(edge);
  const insertAtStart = edge === 'top' || edge === 'left';
  const matched = probe.orientation === requiredOrientation;

  if (matched && sourceGroupId !== undefined) {
    const rootIndex = probe.root.data.findIndex(
      (child) =>
        child.type === 'leaf' &&
        isPanelLeafViewJson(child.data) &&
        child.data.id === sourceGroupId,
    );
    if (
      rootIndex !== -1 &&
      (insertAtStart
        ? rootIndex === 0
        : rootIndex === probe.root.data.length - 1)
    ) {
      return 0;
    }
  }

  const axisTotal =
    requiredOrientation === Orientation.VERTICAL ? probe.height : probe.width;
  const minimumSize =
    requiredOrientation === Orientation.VERTICAL
      ? DEFAULT_PANEL_LEAF_MINIMUM_HEIGHT
      : DEFAULT_PANEL_LEAF_MINIMUM_WIDTH;
  if (axisTotal < minimumSize * 2) {
    return 0;
  }
  return Math.min(
    Math.max(Math.round(axisTotal * ROOT_EDGE_GROUP_FRACTION), minimumSize),
    axisTotal - minimumSize,
  );
}

function swapLeafIds(
  node: ISerializedNode,
  first: string,
  second: string,
): ISerializedNode {
  if (node.type === 'branch') {
    return {
      ...node,
      data: node.data.map((child) => swapLeafIds(child, first, second)),
    };
  }
  if (!isPanelLeafViewJson(node.data)) return node;
  const { id } = node.data;
  if (id !== first && id !== second) return node;
  return { ...node, data: { id: id === first ? second : first } };
}

type GroupGrid = Pick<LayoutWork, 'grid' | 'leafViews'>;

function dockGroup(
  work: GroupGrid,
  source: PanelLeafView,
  targetId: string | null,
  edge: PanelRootDropEdge,
): boolean {
  const { grid, leafViews } = work;
  if (targetId === null) {
    const size = edgeLeafSize(grid.serialize(), edge, source.id);
    if (!size) return false;
    grid.removeView(source, Sizing.Auto);
    replaceGroupGrid(
      work,
      withEdgeLeaf(grid.serialize(), source.id, edge, size),
    );
    return true;
  }
  const target = leafViews.get(targetId);
  if (!target || target === source) return false;
  const direction = dropEdgeToDirection(edge);
  const from = grid.getViewLocation(source);
  const to = getRelativeLocation(
    grid.orientation,
    grid.getViewLocation(target),
    direction,
  );
  if (
    from.length === to.length &&
    from.every(
      (index, i) =>
        index === to[i] || (i === from.length - 1 && index + 1 === to[i]),
    )
  )
    return false;
  grid.moveView(source, Sizing.Split, target, direction);
  return true;
}

function replaceGroupGrid(work: GroupGrid, tree: ISerializedGrid): void {
  const previous = work.grid;
  work.grid = SerializableGrid.deserialize(
    tree,
    new LivePanelLeafDeserializer(work.leafViews),
  );
  work.grid.layout(tree.width, tree.height);
  previous.dispose();
}

export function canOpenFirstChatPanel(worktreeKey: string): boolean {
  const { layouts } = usePanelLayoutStore.getState();
  const layout = layouts[worktreeKey];
  return (
    !!layout &&
    !hasFixedTopology(worktreeKey) &&
    !isAuxPanelLayoutKey(worktreeKey) &&
    layout.maximizedGroupId === null &&
    layout.grid.width >=
      layout.grid.minimumWidth + DEFAULT_PANEL_LEAF_MINIMUM_WIDTH &&
    !collectFamilyLayoutKeys(layouts, worktreeKey).some((key) =>
      Object.values(layouts[key].groups).some((group) =>
        group.tabs.some((tab) => tab.kind === 'chat'),
      ),
    ) &&
    Object.values(layout.groups).some((group) => group.tabs.length > 0)
  );
}

function withEdgeLeaf(
  engine: ISerializedGrid,
  newGroupId: string,
  edge: PanelRootDropEdge,
  newSize: number,
): ISerializedGrid {
  if (engine.root.type !== 'branch')
    throw new Error('Expected a grid root branch');
  const requiredOrientation = rootEdgeOrientation(edge);
  const matched = engine.orientation === requiredOrientation;
  const insertAtStart = edge === 'top' || edge === 'left';
  const axisTotal =
    requiredOrientation === Orientation.VERTICAL ? engine.height : engine.width;
  const newLeaf: ISerializedNode = {
    type: 'leaf',
    data: { id: newGroupId },
    size: newSize,
  };

  let serialized: ISerializedGrid;
  if (matched) {
    const scale = (axisTotal - newSize) / axisTotal;
    const scaled: ISerializedNode[] = engine.root.data.map((child) => ({
      ...child,
      size: Math.max(1, Math.round(child.size * scale)),
    }));
    serialized = {
      root: {
        ...engine.root,
        expandedSizes: undefined,
        data: insertAtStart ? [newLeaf, ...scaled] : [...scaled, newLeaf],
      },
      orientation: engine.orientation,
      width: engine.width,
      height: engine.height,
    };
  } else {
    const remainder = axisTotal - newSize;
    const wrapped: ISerializedNode =
      engine.root.data.length === 1
        ? { ...engine.root.data[0], size: remainder }
        : {
            type: 'branch',
            data: engine.root.data,
            size: remainder,
            ...(engine.root.expandedSizes !== undefined
              ? { expandedSizes: engine.root.expandedSizes }
              : {}),
          };
    serialized = {
      root: {
        type: 'branch',
        data: insertAtStart ? [newLeaf, wrapped] : [wrapped, newLeaf],
        size:
          requiredOrientation === Orientation.VERTICAL
            ? engine.width
            : engine.height,
      },
      orientation: requiredOrientation,
      width: engine.width,
      height: engine.height,
    };
  }

  return serialized;
}

export const usePanelLayoutStore = create<PanelLayoutState>((set, get) => {
  const gridSashChangeSubscriptions = new Map<
    string,
    {
      readonly grid: SerializableGrid<PanelLeafView>;
      readonly subscription: { dispose(): void };
    }
  >();

  const bumpLayoutSizeRevision = (layoutKey: string): void => {
    set((state) => ({
      layoutSizeRevisions: {
        ...state.layoutSizeRevisions,
        [layoutKey]: (state.layoutSizeRevisions[layoutKey] ?? 0) + 1,
      },
    }));
  };

  const ensureGridSashChangeSubscription = (
    layoutKey: string,
    grid: SerializableGrid<PanelLeafView>,
  ): void => {
    const current = gridSashChangeSubscriptions.get(layoutKey);
    if (current?.grid === grid) {
      return;
    }
    current?.subscription.dispose();
    gridSashChangeSubscriptions.set(layoutKey, {
      grid,
      subscription: grid.onDidSashChange(() =>
        bumpLayoutSizeRevision(layoutKey),
      ),
    });
  };

  const removeGridSashChangeSubscription = (layoutKey: string): void => {
    gridSashChangeSubscriptions.get(layoutKey)?.subscription.dispose();
    gridSashChangeSubscriptions.delete(layoutKey);
  };

  const commitWork = (worktreeKey: string, work: LayoutWork): void => {
    const previous = get().layouts[worktreeKey];
    if (!hasFixedTopology(worktreeKey) && !work.grid.hasMaximizedView())
      syncCollapsedBranches(work.grid, work.groups, work.leafViews);
    for (const [id, group] of Object.entries(work.groups)) {
      const prior = previous?.groups[id];
      if (
        !prior ||
        prior === group ||
        prior.activePanelId === group.activePanelId
      )
        continue;
      const chat = group.tabs.find(
        (tab) => tab.kind === 'chat' && tab.panelId === prior.activePanelId,
      );
      if (chat) work.groups[id] = { ...group, lastChatPanelId: chat.panelId };
    }
    const record = buildLayoutRecord(work, previous?.controller);
    ensureGridSashChangeSubscription(worktreeKey, work.grid);
    set((state) => ({
      layouts: { ...state.layouts, [worktreeKey]: record },
    }));
  };

  return {
    layouts: {},
    layoutSizeRevisions: {},

    initializeLayout: (worktreeKey, descriptor): void => {
      if (get().layouts[worktreeKey] || descriptor.groups.length === 0) {
        return;
      }

      const leafViews = new Map<string, PanelLeafView>();
      const groups: Record<string, PanelGroupState> = {};
      const orderedGroupIds: string[] = [];
      const descriptorGroups: GridNodeDescriptor<PanelLeafView>[] = [];

      for (const seed of descriptor.groups) {
        const groupId = seed.groupId ?? generateId('group');
        if (leafViews.has(groupId)) {
          continue;
        }
        const view = createLeafView(groupId);
        leafViews.set(groupId, view);
        if (seed.kind === undefined) {
          groups[groupId] = { tabs: [], activePanelId: null };
        } else {
          const panelId = seed.panelId ?? generateId('panel');
          groups[groupId] = {
            tabs: [
              {
                panelId,
                kind: seed.kind,
                ...(seed.title !== undefined ? { title: seed.title } : {}),
                ...(seed.instance !== undefined
                  ? { instance: seed.instance }
                  : {}),
              },
            ],
            activePanelId: panelId,
          };
        }
        orderedGroupIds.push(groupId);
        descriptorGroups.push(
          seed.size !== undefined
            ? { data: view, size: seed.size }
            : { data: view },
        );
      }

      const grid = SerializableGrid.from<PanelLeafView>({
        orientation:
          descriptor.orientation === 'vertical'
            ? Orientation.VERTICAL
            : Orientation.HORIZONTAL,
        groups: descriptorGroups,
      });
      grid.layout(
        descriptor.containerSize?.width ?? DEFAULT_CONTAINER_WIDTH,
        descriptor.containerSize?.height ?? DEFAULT_CONTAINER_HEIGHT,
      );

      const activeGroupId = orderedGroupIds[0];
      commitWork(worktreeKey, {
        grid,
        leafViews,
        groups,
        activeGroupId,
        mruGroupIds: focusMru(orderedGroupIds, activeGroupId),
        maximizedGroupId: null,
        revision: 1,
      });
    },

    splitGroup: (
      worktreeKey,
      groupId,
      direction,
      seed,
      options,
    ): string | null => {
      if (hasFixedTopology(worktreeKey)) return null;
      const layout = get().layouts[worktreeKey];
      if (!layout) {
        return null;
      }
      const referenceView = layout.leafViews.get(groupId);
      const sourceGroup = layout.groups[groupId];
      if (!referenceView || !sourceGroup) {
        return null;
      }
      const newGroupId = seed?.groupId ?? generateId('group');
      if (layout.leafViews.has(newGroupId)) {
        return null;
      }
      if (seed !== undefined && isPanelKindExcluded(worktreeKey, seed.kind)) {
        return null;
      }

      const activate = options?.activate !== false;
      const work = startWork(layout);
      if (activate && sourceGroup.collapsed !== undefined) {
        expandGroupInWork(work.grid, work, groupId);
      }
      const newView = createLeafView(newGroupId);
      work.grid.addView(
        newView,
        Sizing.Split,
        referenceView,
        splitDirectionToGridDirection(direction),
      );
      work.leafViews.set(newGroupId, newView);
      if (!activate && layout.maximizedGroupId !== null) {
        const maximized = work.leafViews.get(layout.maximizedGroupId);
        if (maximized !== undefined) work.grid.maximizeView(maximized);
      }

      const tabs: PanelTabDescriptor[] = seed
        ? [
            {
              panelId: seed.panelId ?? generateId('panel'),
              kind: seed.kind,
              ...(seed.title !== undefined ? { title: seed.title } : {}),
              ...(seed.instance !== undefined
                ? { instance: seed.instance }
                : {}),
            },
          ]
        : [];
      work.groups[newGroupId] = {
        tabs,
        activePanelId: tabs.length > 0 ? tabs[0].panelId : null,
      };
      work.revision += 1;
      if (activate) workFocusGroup(work, newGroupId);

      commitWork(worktreeKey, work);
      return newGroupId;
    },

    addTab: (worktreeKey, groupId, kind, opts): string | null => {
      if (kind === 'browser' && isAuxPanelLayoutKey(worktreeKey)) {
        return null;
      }
      if (isPanelKindExcluded(worktreeKey, kind)) {
        return null;
      }
      if (hasFixedTopology(worktreeKey)) {
        const isFlexibleMinimalGroup =
          groupId === 'group-extras' || groupId === 'group-terminal';
        const isChatInChatGroup = groupId === 'group-chat' && kind === 'chat';
        if (!isFlexibleMinimalGroup && !isChatInChatGroup) {
          return null;
        }
      }
      const layouts = get().layouts;
      const layout = layouts[worktreeKey];
      const group = layout?.groups[groupId];
      if (!layout || !group) {
        return null;
      }
      if (!satisfiesInstanceContract(kind, opts?.instance)) {
        return null;
      }
      const familyKeys = collectFamilyLayoutKeys(layouts, worktreeKey);
      const panelId = opts?.panelId ?? generateId('panel');
      if (familyHasPanelId(layouts, familyKeys, panelId)) {
        return null;
      }

      const contentId = newTabContentId(layouts, familyKeys, panelId);
      const newTab: PanelTabDescriptor = {
        panelId,
        kind,
        ...(opts?.title !== undefined ? { title: opts.title } : {}),
        ...(opts?.instance !== undefined ? { instance: opts.instance } : {}),
        ...(contentId !== undefined ? { contentId } : {}),
      };
      if (
        familyHasInstanceKey(layouts, familyKeys, getPanelInstanceKey(newTab))
      ) {
        return null;
      }

      const work = startWork(layout);
      const activate = opts?.activate !== false;
      if (
        kind === 'chat' &&
        activate &&
        opts?.openFirstChatPanel &&
        canOpenFirstChatPanel(worktreeKey)
      ) {
        const id = generateId('group');
        const tree = withEdgeLeaf(
          work.grid.serialize(),
          id,
          'left',
          DEFAULT_PANEL_LEAF_MINIMUM_WIDTH,
        );
        work.leafViews.set(id, createLeafView(id));
        work.groups[id] = { tabs: [newTab], activePanelId: panelId };
        replaceGroupGrid(work, tree);
        work.revision += 1;
        expandStaleCollapsesInWork(work);
        workFocusGroup(work, id);
        commitWork(worktreeKey, work);
        return panelId;
      }
      if (activate && group.collapsed !== undefined) {
        expandGroupInWork(work.grid, work, groupId);
      }
      const targetGroup = work.groups[groupId] ?? group;
      work.groups[groupId] = {
        ...targetGroup,
        tabs: [...group.tabs, newTab],
        activePanelId:
          activate || group.activePanelId === null
            ? panelId
            : group.activePanelId,
      };
      if (activate) {
        workFocusGroup(work, groupId);
      }
      commitWork(worktreeKey, work);
      return panelId;
    },

    updateTabInstanceTitle: (worktreeKey, panelId, title): void => {
      const layouts = get().layouts;
      for (const layoutKey of collectFamilyLayoutKeys(layouts, worktreeKey)) {
        const layout = layouts[layoutKey];
        if (!layout) continue;
        for (const [groupId, groupState] of Object.entries(layout.groups)) {
          const tab = groupState.tabs.find(
            (candidate) => candidate.panelId === panelId,
          );
          if (!tab) continue;
          if (tab.title === title) {
            return;
          }
          const work = startWork(layout);
          work.groups[groupId] = {
            ...groupState,
            tabs: groupState.tabs.map((candidate) =>
              candidate.panelId === panelId
                ? { ...candidate, title }
                : candidate,
            ),
          };
          commitWork(layoutKey, work);
          return;
        }
      }
    },

    closeGroup: (worktreeKey, groupId): boolean => {
      if (hasFixedTopology(worktreeKey)) return false;
      const layout = get().layouts[worktreeKey];
      if (!layout) {
        return false;
      }
      const group = layout.groups[groupId];
      const protectedTabs =
        group?.tabs.filter((tab) => isCloseProtectedTab(worktreeKey, tab)) ??
        [];
      if (group && protectedTabs.length > 0) {
        const protectedIds = new Set(protectedTabs.map((tab) => tab.panelId));
        const closeIds = group.tabs
          .filter((tab) => !protectedIds.has(tab.panelId))
          .map((tab) => tab.panelId);
        if (closeIds.length > 0) {
          const work = startWork(layout);
          for (const panelId of closeIds) {
            workDetachTab(
              work,
              groupId,
              panelId,
              keepsEmptyGroups(worktreeKey),
            );
          }
          commitWork(worktreeKey, work);
        }
        return false;
      }
      const work = startWork(layout);
      if (!workRemoveGroup(work, groupId)) {
        return false;
      }
      expandStaleCollapsesInWork(work);
      commitWork(worktreeKey, work);
      return true;
    },

    selectTab: (worktreeKey, groupId, panelId, options): void => {
      const layout = get().layouts[worktreeKey];
      const group = layout?.groups[groupId];
      if (!layout || !group) {
        return;
      }
      if (!group.tabs.some((tab) => tab.panelId === panelId)) {
        return;
      }

      const work = startWork(layout);
      work.groups[groupId] = { ...group, activePanelId: panelId };
      if (options?.focus !== false) {
        workFocusGroup(work, groupId);
      }
      commitWork(worktreeKey, work);
    },

    reorderTab: (worktreeKey, groupId, panelId, toIndex): void => {
      const layout = get().layouts[worktreeKey];
      const group = layout?.groups[groupId];
      if (!layout || !group) {
        return;
      }
      const fromIndex = group.tabs.findIndex((tab) => tab.panelId === panelId);
      if (fromIndex === -1) {
        return;
      }

      const tabs = [...group.tabs];
      const [movedTab] = tabs.splice(fromIndex, 1);
      const pinnedCount = tabs.filter((tab) => tab.pinned === true).length;
      const [lowerBound, upperBound] =
        movedTab.pinned === true
          ? [0, pinnedCount]
          : [pinnedCount, tabs.length];
      const clampedIndex = Math.max(
        lowerBound,
        Math.min(Math.trunc(toIndex), upperBound),
      );
      if (clampedIndex === fromIndex) {
        return;
      }
      tabs.splice(clampedIndex, 0, movedTab);

      const work = startWork(layout);
      work.groups[groupId] = { ...group, tabs };
      workFocusGroup(work, groupId);
      commitWork(worktreeKey, work);
    },

    replaceTab: (
      worktreeKey,
      groupId,
      panelId,
      replacement,
      options,
    ): boolean => {
      const layouts = get().layouts;
      const layout = layouts[worktreeKey];
      const group = layout?.groups[groupId];
      if (!layout || !group) {
        return false;
      }
      const tabIndex = group.tabs.findIndex((tab) => tab.panelId === panelId);
      if (tabIndex === -1) {
        return false;
      }
      const familyKeys = collectFamilyLayoutKeys(layouts, worktreeKey);
      if (
        replacement.panelId !== panelId &&
        familyHasPanelId(layouts, familyKeys, replacement.panelId)
      ) {
        return false;
      }
      const replacementInstanceKey = getPanelInstanceKey(replacement);
      for (const familyKey of familyKeys) {
        const familyLayout = layouts[familyKey];
        if (!familyLayout) continue;
        for (const familyGroup of Object.values(familyLayout.groups)) {
          for (const familyTab of familyGroup.tabs) {
            if (familyTab.panelId === panelId) continue;
            if (getPanelInstanceKey(familyTab) === replacementInstanceKey) {
              return false;
            }
          }
        }
      }

      const previous = group.tabs[tabIndex];
      const contentId =
        options?.keepContent === true || replacement.panelId === panelId
          ? (previous.contentId ?? previous.panelId)
          : newTabContentId(layouts, familyKeys, replacement.panelId);
      const tabs = [...group.tabs];
      tabs[tabIndex] = {
        ...replacement,
        ...(previous.pinned === true ? { pinned: true } : {}),
        ...(contentId !== undefined && contentId !== replacement.panelId
          ? { contentId }
          : {}),
      };
      const work = startWork(layout);
      work.groups[groupId] = {
        ...group,
        tabs,
        activePanelId:
          group.activePanelId === panelId
            ? replacement.panelId
            : group.activePanelId,
      };
      commitWork(worktreeKey, work);
      return true;
    },

    closeTab: (worktreeKey, groupId, panelId, options): void => {
      const layout = get().layouts[worktreeKey];
      const group = layout?.groups[groupId];
      if (!layout || !group) {
        return;
      }
      if (
        group.tabs.some(
          (tab) =>
            tab.panelId === panelId && isFixedSidePanelTab(worktreeKey, tab),
        )
      ) {
        return;
      }
      if (
        hasFixedTopology(worktreeKey) &&
        groupId !== 'group-extras' &&
        groupId !== 'group-terminal' &&
        group.tabs.length === 1
      ) {
        return;
      }
      if (!group.tabs.some((tab) => tab.panelId === panelId)) {
        return;
      }

      const work = startWork(layout);
      if (
        workDetachTab(
          work,
          groupId,
          panelId,
          options?.keepEmptyGroup === true || keepsEmptyGroups(worktreeKey),
        )
      ) {
        expandStaleCollapsesInWork(work);
      }
      const keptMaximizedView =
        options?.keepMaximize === true &&
        layout.maximizedGroupId !== null &&
        !work.grid.hasMaximizedView() &&
        work.leafViews.size >= 2
          ? work.leafViews.get(layout.maximizedGroupId)
          : undefined;
      if (keptMaximizedView !== undefined) {
        work.grid.setCollapsedViews(
          new Set<PanelLeafView>(),
          PANEL_COLLAPSED_BAR_SIZE,
        );
        work.grid.maximizeView(keptMaximizedView);
      }
      commitWork(worktreeKey, work);
    },

    closeTabs: (worktreeKey, groupId, panelIds): void => {
      const layout = get().layouts[worktreeKey];
      const group = layout?.groups[groupId];
      if (!layout || !group) {
        return;
      }
      const present = new Set(group.tabs.map((tab) => tab.panelId));
      const protectedIds = new Set(
        group.tabs
          .filter((tab) => isFixedSidePanelTab(worktreeKey, tab))
          .map((tab) => tab.panelId),
      );
      if (
        hasFixedTopology(worktreeKey) &&
        groupId !== 'group-extras' &&
        groupId !== 'group-terminal' &&
        panelIds.filter((id) => present.has(id) && !protectedIds.has(id))
          .length >=
          group.tabs.length - protectedIds.size
      ) {
        return;
      }
      const targetIds = panelIds.filter(
        (id) => present.has(id) && !protectedIds.has(id),
      );
      if (targetIds.length === 0) {
        return;
      }
      const work = startWork(layout);
      let removedGroup = false;
      for (const id of targetIds) {
        if (workDetachTab(work, groupId, id, keepsEmptyGroups(worktreeKey))) {
          removedGroup = true;
        }
      }
      if (removedGroup) {
        expandStaleCollapsesInWork(work);
      }
      commitWork(worktreeKey, work);
    },

    setTabPinned: (worktreeKey, groupId, panelId, pinned): void => {
      const layout = get().layouts[worktreeKey];
      const group = layout?.groups[groupId];
      if (!layout || !group) {
        return;
      }
      const current = group.tabs.find((tab) => tab.panelId === panelId);
      if (!current) {
        return;
      }
      if ((current.pinned === true) === pinned) {
        return;
      }

      const updatedTab: PanelTabDescriptor = pinned
        ? { ...current, pinned: true }
        : {
            panelId: current.panelId,
            kind: current.kind,
            ...(current.title !== undefined ? { title: current.title } : {}),
            ...(current.instance !== undefined
              ? { instance: current.instance }
              : {}),
            ...(current.contentId !== undefined
              ? { contentId: current.contentId }
              : {}),
          };
      const remaining = group.tabs.filter((tab) => tab.panelId !== panelId);
      const insertIndex = remaining.filter((tab) => tab.pinned === true).length;
      const tabs = [...remaining];
      tabs.splice(insertIndex, 0, updatedTab);

      const work = startWork(layout);
      work.groups[groupId] = { ...group, tabs };
      commitWork(worktreeKey, work);
    },

    moveGroup: (worktreeKey, sourceGroupId, targetGroupId, edge): boolean => {
      const layout = get().layouts[worktreeKey];
      if (
        !layout ||
        hasFixedTopology(worktreeKey) ||
        layout.maximizedGroupId ||
        sourceGroupId === targetGroupId ||
        layout.groups[sourceGroupId]?.collapsed
      )
        return false;
      const source = layout.leafViews.get(sourceGroupId);
      if (!source || layout.leafViews.size < 2) return false;

      const work = startWork(layout);
      if (targetGroupId !== null && work.groups[targetGroupId]?.collapsed)
        return false;
      if (edge === 'center') {
        if (targetGroupId === null || !work.leafViews.has(targetGroupId))
          return false;
        const tree = work.grid.serialize();
        replaceGroupGrid(work, {
          ...tree,
          root: swapLeafIds(tree.root, sourceGroupId, targetGroupId),
        });
      } else if (!dockGroup(work, source, targetGroupId, edge)) return false;
      work.revision += 1;
      expandStaleCollapsesInWork(work);
      workFocusGroup(work, sourceGroupId);
      commitWork(worktreeKey, work);
      return true;
    },

    movePanel: (
      worktreeKey,
      panelId,
      targetGroupId,
      edge,
      targetIndex,
      options,
    ): boolean => {
      if (hasFixedTopology(worktreeKey)) return false;
      const layout = get().layouts[worktreeKey];
      if (!layout) {
        return false;
      }
      const plan = planPanelMove(layout, panelId, targetGroupId);
      if (plan === null) {
        return false;
      }
      const { sourceGroupId, movedTab, targetGroup, targetView } = plan;
      const activate = options?.activate !== false;
      if (
        !activate &&
        (edge !== 'center' ||
          sourceGroupId === targetGroupId ||
          layout.groups[sourceGroupId]?.activePanelId === panelId)
      ) {
        return false;
      }

      const work = startWork(layout);
      if (activate && targetGroup.collapsed !== undefined) {
        expandGroupInWork(work.grid, work, targetGroupId);
      }

      if (edge === 'center') {
        if (sourceGroupId === targetGroupId) {
          work.groups[targetGroupId] = {
            ...work.groups[targetGroupId],
            activePanelId: panelId,
          };
          workFocusGroup(work, targetGroupId);
        } else {
          const tabs = [...targetGroup.tabs];
          const pinnedCount = tabs.filter((tab) => tab.pinned === true).length;
          const [lowerBound, upperBound] =
            movedTab.pinned === true
              ? [0, pinnedCount]
              : [pinnedCount, tabs.length];
          const defaultIndex =
            movedTab.pinned === true ? pinnedCount : tabs.length;
          const requestedIndex =
            targetIndex === undefined || !Number.isFinite(targetIndex)
              ? defaultIndex
              : Math.trunc(targetIndex);
          const clampedIndex = Math.max(
            lowerBound,
            Math.min(requestedIndex, upperBound),
          );
          tabs.splice(clampedIndex, 0, movedTab);

          work.groups[targetGroupId] = {
            ...work.groups[targetGroupId],
            tabs,
            activePanelId: activate
              ? movedTab.panelId
              : (targetGroup.activePanelId ?? movedTab.panelId),
          };
          if (
            workDetachTab(
              work,
              sourceGroupId,
              panelId,
              keepsEmptyGroups(worktreeKey),
              true,
            )
          ) {
            expandStaleCollapsesInWork(work);
          }
          if (activate) workFocusGroup(work, targetGroupId);
        }
        commitWork(worktreeKey, work);
        return true;
      }

      const newGroupId = generateId('group');
      const newView = createLeafView(newGroupId);
      work.grid.addView(
        newView,
        Sizing.Split,
        targetView,
        dropEdgeToDirection(edge),
      );
      work.leafViews.set(newGroupId, newView);
      work.groups[newGroupId] = {
        tabs: [movedTab],
        activePanelId: movedTab.panelId,
      };
      work.revision += 1;
      if (
        workDetachTab(
          work,
          sourceGroupId,
          panelId,
          keepsEmptyGroups(worktreeKey),
          true,
        )
      ) {
        expandStaleCollapsesInWork(work);
      }
      workFocusGroup(work, newGroupId);
      commitWork(worktreeKey, work);
      return true;
    },

    movePanelToRootEdge: (worktreeKey, panelId, edge): boolean => {
      if (hasFixedTopology(worktreeKey)) return false;
      const layout = get().layouts[worktreeKey];
      if (!layout) {
        return false;
      }
      const plan = planRootEdgeMove(layout, panelId, edge);
      if (!plan) {
        return false;
      }
      const { sourceGroupId, movedTab, probe, newSize } = plan;

      const hadMaximized = layout.grid.hasMaximizedView();
      if (hadMaximized) {
        layout.grid.exitMaximizedView();
      }
      const engine = hadMaximized ? layout.grid.serialize() : probe;
      if (engine.root.type !== 'branch') {
        return false;
      }

      const newGroupId = generateId('group');
      const serialized = withEdgeLeaf(engine, newGroupId, edge, newSize);

      const newView = createLeafView(newGroupId);
      const liveViews = new Map(layout.leafViews);
      liveViews.set(newGroupId, newView);
      let newGrid: SerializableGrid<PanelLeafView>;
      try {
        newGrid = SerializableGrid.deserialize(
          serialized,
          new LivePanelLeafDeserializer(liveViews),
        );
      } catch {
        newView.dispose();
        return false;
      }
      newGrid.layout(engine.width, engine.height);

      const oldGrid = layout.grid;
      const work = startWork(layout);
      work.grid = newGrid;
      work.leafViews.set(newGroupId, newView);
      work.groups[newGroupId] = {
        tabs: [movedTab],
        activePanelId: movedTab.panelId,
      };
      work.maximizedGroupId = null;
      work.revision += 1;
      workDetachTab(
        work,
        sourceGroupId,
        panelId,
        keepsEmptyGroups(worktreeKey),
        true,
      );
      expandStaleCollapsesInWork(work);
      workFocusGroup(work, newGroupId);
      oldGrid.dispose();
      commitWork(worktreeKey, work);
      return true;
    },

    canMovePanel: (worktreeKey, panelId, targetGroupId): boolean => {
      if (hasFixedTopology(worktreeKey)) return false;
      const layout = get().layouts[worktreeKey];
      return layout !== undefined
        ? planPanelMove(layout, panelId, targetGroupId) !== null
        : false;
    },

    canMovePanelToRootEdge: (worktreeKey, panelId, edge): boolean => {
      const layout = get().layouts[worktreeKey];
      return layout !== undefined
        ? planRootEdgeMove(layout, panelId, edge) !== null
        : false;
    },

    focusGroup: (worktreeKey, groupId): void => {
      const layout = get().layouts[worktreeKey];
      if (!layout || !layout.groups[groupId]) {
        return;
      }
      if (
        layout.activeGroupId === groupId &&
        layout.mruGroupIds[0] === groupId
      ) {
        return;
      }
      const work = startWork(layout);
      workFocusGroup(work, groupId);
      commitWork(worktreeKey, work);
    },

    focusGroupInDirection: (worktreeKey, direction): string | null => {
      const layout = get().layouts[worktreeKey];
      if (!layout || layout.activeGroupId === null) {
        return null;
      }
      if (layout.maximizedGroupId !== null) {
        return null;
      }
      const activeView = layout.leafViews.get(layout.activeGroupId);
      if (!activeView) {
        return null;
      }

      let neighbors: PanelLeafView[];
      try {
        neighbors = layout.grid.getNeighborViews(
          activeView,
          splitDirectionToGridDirection(direction),
        );
      } catch {
        return null;
      }

      const candidateIds = neighbors
        .map((view) => view.id)
        .filter(
          (id) =>
            id !== layout.activeGroupId && layout.groups[id] !== undefined,
        );
      if (candidateIds.length === 0) {
        return null;
      }

      let target = candidateIds[0];
      let bestRank = Number.POSITIVE_INFINITY;
      for (const id of candidateIds) {
        const rank = layout.mruGroupIds.indexOf(id);
        if (rank !== -1 && rank < bestRank) {
          bestRank = rank;
          target = id;
        }
      }

      get().focusGroup(worktreeKey, target);
      return target;
    },

    maximizeGroup: (worktreeKey, groupId, maximized): void => {
      const layout = get().layouts[worktreeKey];
      const view = layout?.leafViews.get(groupId);
      if (!layout || !view) {
        return;
      }

      if (maximized) {
        if (layout.leafViews.size < 2) {
          return;
        }
        if (
          layout.maximizedGroupId === groupId &&
          layout.grid.hasMaximizedView()
        ) {
          return;
        }
        const work = startWork(layout);
        if (layout.groups[groupId]?.collapsed !== undefined) {
          expandGroupInWork(work.grid, work, groupId);
        }
        layout.grid.setCollapsedViews(
          new Set<PanelLeafView>(),
          PANEL_COLLAPSED_BAR_SIZE,
        );
        layout.grid.maximizeView(view);
        work.maximizedGroupId = groupId;
        work.revision += 1;
        workFocusGroup(work, groupId);
        commitWork(worktreeKey, work);
        return;
      }

      if (
        layout.maximizedGroupId !== groupId ||
        !layout.grid.hasMaximizedView()
      ) {
        return;
      }
      layout.grid.exitMaximizedView();
      if (hasFixedTopology(worktreeKey)) {
        for (const [collapsedGroupId, group] of Object.entries(layout.groups)) {
          if (group.collapsed === undefined) continue;
          const collapsedView = layout.leafViews.get(collapsedGroupId);
          if (collapsedView !== undefined) {
            layout.grid.setViewVisible(collapsedView, false);
          }
        }
      }
      const work = startWork(layout);
      work.maximizedGroupId = null;
      work.revision += 1;
      commitWork(worktreeKey, work);
    },

    collapseGroup: (worktreeKey, groupId, options): boolean => {
      forgetNarrowCollapse(worktreeKey, groupId);
      const layout = get().layouts[worktreeKey];
      const view = layout?.leafViews.get(groupId);
      const group = layout?.groups[groupId];
      if (!layout || !view || group === undefined) {
        return false;
      }
      if (layout.maximizedGroupId !== null || group.collapsed !== undefined) {
        return false;
      }
      const snapshot = buildLayoutCollapseSnapshot(layout.grid, layout.groups);
      if (snapshot === null) {
        return false;
      }
      const affordance = getCollapseAffordance(snapshot, groupId);
      if (affordance.state !== 'enabled') {
        return false;
      }
      const edge = affordance.edge;
      const axis = collapseEdgeAxis(edge);
      const current = layout.grid.getViewSize(view);
      const expandedSize =
        axis === 'horizontal' ? current.width : current.height;
      const work = startWork(layout);
      work.groups[groupId] = {
        ...group,
        collapsed: {
          edge,
          expandedSize,
          ...(options?.auto === true ? { auto: true } : {}),
        },
      };
      if (!hasFixedTopology(worktreeKey))
        syncCollapsedBranches(
          layout.grid,
          work.groups,
          work.leafViews,
          affordance.branchEdge !== undefined,
          true,
        );
      const siblingId = getInnerCollapseSibling(snapshot, groupId, edge);
      const sibling =
        siblingId === null ? undefined : layout.leafViews.get(siblingId);
      const branchOwnsSizing = affordance.branchEdge !== undefined;
      if (!branchOwnsSizing && sibling !== undefined) {
        resizeInnerCollapsedGroup(
          layout.grid,
          view,
          sibling,
          edge,
          PANEL_COLLAPSED_BAR_SIZE,
          true,
        );
      } else if (!branchOwnsSizing) {
        if (axis === 'horizontal') {
          view.setConstraints({
            minimumWidth: PANEL_COLLAPSED_BAR_SIZE,
            maximumWidth: PANEL_COLLAPSED_BAR_SIZE,
          });
        } else {
          view.setConstraints({
            minimumHeight: PANEL_COLLAPSED_BAR_SIZE,
            maximumHeight: PANEL_COLLAPSED_BAR_SIZE,
          });
        }
        layout.grid.resizeView(view, {
          width:
            axis === 'horizontal' ? PANEL_COLLAPSED_BAR_SIZE : current.width,
          height:
            axis === 'vertical' ? PANEL_COLLAPSED_BAR_SIZE : current.height,
        });
      }
      if (hasFixedTopology(worktreeKey)) {
        layout.grid.setViewVisible(view, false);
      }
      work.revision += 1;
      commitWork(worktreeKey, work);
      return true;
    },

    expandGroup: (worktreeKey, groupId, options): boolean => {
      forgetNarrowCollapse(worktreeKey, groupId);
      const layout = get().layouts[worktreeKey];
      if (!layout || layout.groups[groupId]?.collapsed === undefined) {
        return false;
      }
      const work = startWork(layout);
      if (!expandGroupInWork(work.grid, work, groupId)) {
        return false;
      }
      const activatePanelId = options?.activatePanelId;
      if (activatePanelId !== undefined) {
        const group = work.groups[groupId];
        if (group.tabs.some((tab) => tab.panelId === activatePanelId)) {
          work.groups[groupId] = {
            ...group,
            activePanelId: activatePanelId,
          };
        }
      }
      work.revision += 1;
      if (options?.focus !== false) {
        workFocusGroup(work, groupId);
      }
      commitWork(worktreeKey, work);
      return true;
    },

    ensureGroupExpanded: (worktreeKey, groupId, options): void => {
      const layout = get().layouts[worktreeKey];
      if (layout?.groups[groupId]?.collapsed !== undefined) {
        get().expandGroup(worktreeKey, groupId, options);
      }
    },

    arrangeGroups: (worktreeKey, arrangement): void => {
      if (arrangement !== 'even') {
        return;
      }
      const layout = get().layouts[worktreeKey];
      if (!layout) {
        return;
      }
      const work = startWork(layout);
      let expanded = false;
      for (const groupId of Object.keys(work.groups)) {
        if (
          work.groups[groupId]?.collapsed !== undefined &&
          expandGroupInWork(work.grid, work, groupId)
        ) {
          expanded = true;
        }
      }
      const hadMaximized = layout.grid.hasMaximizedView();
      const before = layout.grid.serialize();
      layout.grid.distributeViewSizes();
      const sizeChanged = hasSerializedGridChanged(
        before,
        layout.grid.serialize(),
      );
      if (hadMaximized) {
        work.maximizedGroupId = null;
      }
      if (hadMaximized || expanded) {
        work.revision += 1;
        commitWork(worktreeKey, work);
      } else if (sizeChanged) {
        bumpLayoutSizeRevision(worktreeKey);
      }
    },

    layoutContainer: (worktreeKey, width, height): void => {
      const layout = get().layouts[worktreeKey];
      if (!layout || width <= 0 || height <= 0) {
        return;
      }
      const previousWidth = layout.grid.width;
      const previousHeight = layout.grid.height;
      const widthScale = previousWidth > 0 ? width / previousWidth : 1;
      const heightScale = previousHeight > 0 ? height / previousHeight : 1;
      const scaledGroups = scaleCollapsedGroupRestoreSizes(
        layout.groups,
        widthScale,
        heightScale,
      );
      const collapsedSizeChanged = scaledGroups !== layout.groups;
      const before = layout.grid.serialize();
      layout.grid.layout(width, height);
      if (
        collapsedSizeChanged ||
        hasSerializedGridChanged(before, layout.grid.serialize())
      ) {
        set((state) => {
          const currentLayout = state.layouts[worktreeKey];
          if (collapsedSizeChanged && currentLayout === layout) {
            Object.assign(currentLayout, { groups: scaledGroups });
          }
          return {
            layoutSizeRevisions: {
              ...state.layoutSizeRevisions,
              [worktreeKey]: (state.layoutSizeRevisions[worktreeKey] ?? 0) + 1,
            },
          };
        });
      }
      fitSidePanelToWidth(worktreeKey, width);
    },

    resizeGroup: (worktreeKey, groupId, size): void => {
      const layout = get().layouts[worktreeKey];
      const view = layout?.leafViews.get(groupId);
      if (!layout || !view) {
        return;
      }
      const hadMaximized = layout.grid.hasMaximizedView();
      const before = layout.grid.serialize();
      layout.grid.resizeView(view, size, true);
      const sizeChanged = hasSerializedGridChanged(
        before,
        layout.grid.serialize(),
      );
      if (hadMaximized && !layout.grid.hasMaximizedView()) {
        const work = startWork(layout);
        work.maximizedGroupId = null;
        work.revision += 1;
        commitWork(worktreeKey, work);
      } else if (sizeChanged) {
        bumpLayoutSizeRevision(worktreeKey);
      }
    },

    serializeLayout: (
      worktreeKey,
      options,
    ): SerializablePanelLayoutFile | null => {
      const layout = get().layouts[worktreeKey];
      if (!layout || layout.activeGroupId === null) {
        return null;
      }

      const engine = layout.grid.serialize();
      const root = engineNodeToProtocolNode(
        engine.root,
        layout.groups,
        options?.forPersistence === true &&
          narrowCollapsedSidePanels.has(worktreeKey)
          ? layout.maximizedGroupId === null
            ? 'visible'
            : 'hidden'
          : undefined,
      );
      if (!root) {
        return null;
      }
      const orientation: 0 | 1 =
        engine.orientation === Orientation.VERTICAL ? 0 : 1;

      return {
        version: PANEL_LAYOUT_FILE_VERSION,
        grid: {
          root,
          orientation,
          width: engine.width,
          height: engine.height,
        },
        activeGroupId: layout.activeGroupId,
        mostRecentActiveGroupIds: [...layout.mruGroupIds],
      };
    },

    restoreLayout: (worktreeKey, file, containerSize): boolean => {
      const migrated = migratePanelLayout(file);
      if (!migrated) {
        return false;
      }

      const restoredWidth = containerSize?.width ?? migrated.grid.width;
      const restoredHeight = containerSize?.height ?? migrated.grid.height;
      const widthScale =
        migrated.grid.width > 0 && restoredWidth > 0
          ? restoredWidth / migrated.grid.width
          : 1;
      const heightScale =
        migrated.grid.height > 0 && restoredHeight > 0
          ? restoredHeight / migrated.grid.height
          : 1;

      const leaves: ISerializedPanelLeafNode[] = [];
      collectProtocolLeaves(migrated.grid.root, leaves);
      if (leaves.length === 0) {
        return false;
      }
      const groups: Record<string, PanelGroupState> = {};
      const requestedCollapses = new Map<string, PanelCollapsedState>();
      const seenPanelIds = new Set<string>();
      const seenInstanceKeys = new Set<string>();
      const contentIds = new Map<string, string>();
      for (const group of Object.values(
        get().layouts[worktreeKey]?.groups ?? {},
      )) {
        for (const tab of group.tabs) {
          if (tab.contentId !== undefined)
            contentIds.set(tab.panelId, tab.contentId);
        }
      }
      const takenContentIds = new Set(contentIds.values());
      const otherFamilyBoundKeys = collectOtherFamilyDroppableBoundKeys(
        get().layouts,
        worktreeKey,
      );
      const scopeExcluded = scopeExcludedKinds?.(worktreeKey);
      for (const leaf of leaves) {
        if (groups[leaf.groupId] !== undefined) {
          return false;
        }
        const tabs: PanelTabDescriptor[] = [];
        for (const panel of leaf.panels) {
          if (scopeExcluded?.has(panel.kind) === true) {
            continue;
          }
          if (DROPPABLE_BOUND_PANEL_KINDS.has(panel.kind)) {
            const boundKey = getPanelInstanceKey(panel);
            if (
              !satisfiesInstanceContract(panel.kind, panel.instance) ||
              seenInstanceKeys.has(boundKey) ||
              otherFamilyBoundKeys.has(boundKey)
            ) {
              continue;
            }
          }
          if (seenPanelIds.has(panel.panelId)) {
            return false;
          }
          seenPanelIds.add(panel.panelId);
          if (!satisfiesInstanceContract(panel.kind, panel.instance)) {
            return false;
          }
          const instance = isSingletonPanelKind(panel.kind)
            ? undefined
            : panel.instance;
          const contentId =
            contentIds.get(panel.panelId) ??
            (takenContentIds.has(panel.panelId)
              ? generateId('panel')
              : undefined);
          const descriptor: PanelTabDescriptor = {
            panelId: panel.panelId,
            kind: panel.kind,
            ...(contentId !== undefined ? { contentId } : {}),
            ...(panel.title !== undefined
              ? { title: clampPanelTitle(panel.title) }
              : {}),
            ...(instance !== undefined ? { instance } : {}),
            ...(panel.pinned === true ? { pinned: true } : {}),
          };
          const instanceKey = getPanelInstanceKey(descriptor);
          if (seenInstanceKeys.has(instanceKey)) {
            return false;
          }
          seenInstanceKeys.add(instanceKey);
          tabs.push(descriptor);
        }
        const activePanelId =
          leaf.activePanelId !== null &&
          tabs.some((tab) => tab.panelId === leaf.activePanelId)
            ? leaf.activePanelId
            : (tabs[0]?.panelId ?? null);
        groups[leaf.groupId] = {
          tabs: partitionTabsByPinned(tabs),
          activePanelId,
        };
        if (leaf.collapsed !== undefined) {
          requestedCollapses.set(
            leaf.groupId,
            scaleCollapsedExpandedSize(leaf.collapsed, widthScale, heightScale),
          );
        }
      }

      const orientation =
        migrated.grid.orientation === 0
          ? Orientation.VERTICAL
          : Orientation.HORIZONTAL;
      const engineRoot = protocolNodeToEngineNode(
        migrated.grid.root,
        migrated.grid.orientation,
      );
      const root: ISerializedNode =
        engineRoot.type === 'branch'
          ? engineRoot
          : {
              type: 'branch',
              data: [engineRoot],
              size:
                orientation === Orientation.VERTICAL
                  ? migrated.grid.width
                  : migrated.grid.height,
            };
      const serialized: ISerializedGrid = {
        root,
        orientation,
        width: migrated.grid.width,
        height: migrated.grid.height,
      };

      const deserializer = new RestoredPanelLeafDeserializer(
        new Set(Object.keys(groups)),
      );
      let grid: SerializableGrid<PanelLeafView>;
      try {
        grid = SerializableGrid.deserialize(serialized, deserializer);
      } catch {
        deserializer.disposeAll();
        return false;
      }
      if (deserializer.views.size !== leaves.length) {
        grid.dispose();
        deserializer.disposeAll();
        return false;
      }

      grid.layout(restoredWidth, restoredHeight);

      const previous = get().layouts[worktreeKey];
      if (previous) {
        disposeLayoutRecord(previous);
      }

      const leafOrder = collectLeafOrder(grid);

      if (!grid.hasMaximizedView()) {
        const requestedEdges = new Map<string, PanelCollapseEdge>();
        for (const groupId of leafOrder) {
          const claim = requestedCollapses.get(groupId);
          if (claim !== undefined) {
            requestedEdges.set(groupId, claim.edge);
          }
        }
        const collapseSnapshot = buildLayoutCollapseSnapshot(grid, groups);
        const acceptedEdges =
          collapseSnapshot !== null
            ? planRestoredCollapses(collapseSnapshot, requestedEdges)
            : new Map<string, PanelCollapseEdge>();
        acceptedEdges.forEach((_edge, groupId) => {
          const claim = requestedCollapses.get(groupId);
          if (claim !== undefined)
            groups[groupId] = { ...groups[groupId], collapsed: claim };
        });
        if (!hasFixedTopology(worktreeKey))
          syncCollapsedBranches(grid, groups, deserializer.views);
        acceptedEdges.forEach((edge, groupId) => {
          const view = deserializer.views.get(groupId);
          if (view === undefined) return;
          grid.setViewVisible(view, !hasFixedTopology(worktreeKey));
          if (collapseEdgeAxis(edge) === 'horizontal') {
            view.setConstraints({
              minimumWidth: PANEL_COLLAPSED_BAR_SIZE,
              maximumWidth: PANEL_COLLAPSED_BAR_SIZE,
            });
          } else {
            view.setConstraints({
              minimumHeight: PANEL_COLLAPSED_BAR_SIZE,
              maximumHeight: PANEL_COLLAPSED_BAR_SIZE,
            });
          }
        });
      }

      const activeGroupId =
        groups[migrated.activeGroupId] !== undefined
          ? migrated.activeGroupId
          : (leafOrder[0] ?? null);
      let mruGroupIds = migrated.mostRecentActiveGroupIds.filter(
        (id, index, all) =>
          groups[id] !== undefined && all.indexOf(id) === index,
      );
      for (const id of leafOrder) {
        if (!mruGroupIds.includes(id)) {
          mruGroupIds.push(id);
        }
      }
      if (activeGroupId !== null) {
        mruGroupIds = focusMru(mruGroupIds, activeGroupId);
      }
      const maximizedGroupId = grid.hasMaximizedView()
        ? (leaves.find((leaf) => leaf.maximized === true)?.groupId ?? null)
        : null;

      if (!groups[FIXED_SIDE_PANEL_GROUP_ID]?.collapsed) {
        narrowCollapsedSidePanels.delete(worktreeKey);
        lastFittedWidths.delete(worktreeKey);
      }
      commitWork(worktreeKey, {
        grid,
        leafViews: deserializer.views,
        groups,
        activeGroupId,
        mruGroupIds,
        maximizedGroupId,
        revision: (previous?.revision ?? 0) + 1,
      });
      return true;
    },

    disposeLayout: (worktreeKey): void => {
      narrowCollapsedSidePanels.delete(worktreeKey);
      lastFittedWidths.delete(worktreeKey);
      const layout = get().layouts[worktreeKey];
      if (!layout) {
        return;
      }
      disposeLayoutRecord(layout);
      removeGridSashChangeSubscription(worktreeKey);
      set((state) => {
        const layouts = { ...state.layouts };
        const layoutSizeRevisions = { ...state.layoutSizeRevisions };
        delete layouts[worktreeKey];
        delete layoutSizeRevisions[worktreeKey];
        return { layouts, layoutSizeRevisions };
      });
    },

    extractGroupToLayout: (worktreeKey, groupId, targetLayoutKey): boolean => {
      if (hasFixedTopology(worktreeKey)) return false;
      const source = get().layouts[worktreeKey];
      if (
        !source ||
        worktreeKey === targetLayoutKey ||
        get().layouts[targetLayoutKey] !== undefined
      ) {
        return false;
      }
      const group = source.groups[groupId];
      if (!group || !source.leafViews.get(groupId)) {
        return false;
      }
      if (source.leafViews.size < 2) {
        return false;
      }

      const sourceWork = startWork(source);
      if (!workRemoveGroup(sourceWork, groupId)) {
        return false;
      }
      expandStaleCollapsesInWork(sourceWork);

      const targetView = createLeafView(groupId);
      const targetLeafViews = new Map<string, PanelLeafView>([
        [groupId, targetView],
      ]);
      const targetGrid = SerializableGrid.from<PanelLeafView>({
        orientation: Orientation.HORIZONTAL,
        groups: [{ data: targetView }],
      });
      targetGrid.layout(DEFAULT_CONTAINER_WIDTH, DEFAULT_CONTAINER_HEIGHT);

      commitWork(worktreeKey, sourceWork);
      commitWork(targetLayoutKey, {
        grid: targetGrid,
        leafViews: targetLeafViews,
        groups: {
          [groupId]: {
            tabs: [...group.tabs],
            activePanelId: group.activePanelId,
          },
        },
        activeGroupId: groupId,
        mruGroupIds: [groupId],
        maximizedGroupId: null,
        revision: 1,
      });
      return true;
    },

    extractPanelToLayout: (
      worktreeKey,
      groupId,
      panelId,
      targetLayoutKey,
    ): boolean => {
      if (hasFixedTopology(worktreeKey)) return false;
      const source = get().layouts[worktreeKey];
      if (
        !source ||
        worktreeKey === targetLayoutKey ||
        get().layouts[targetLayoutKey] !== undefined
      ) {
        return false;
      }
      const group = source.groups[groupId];
      const tab = group?.tabs.find((entry) => entry.panelId === panelId);
      if (!group || !tab) {
        return false;
      }

      const sourceWork = startWork(source);
      if (group.tabs.length === 1) {
        if (group.collapsed !== undefined) {
          expandGroupInWork(sourceWork.grid, sourceWork, groupId);
        }
        sourceWork.groups[groupId] = { tabs: [], activePanelId: null };
      } else {
        workDetachTab(sourceWork, groupId, panelId);
      }

      const auxGroupId = generateId('group');
      const targetView = createLeafView(auxGroupId);
      const targetGrid = SerializableGrid.from<PanelLeafView>({
        orientation: Orientation.HORIZONTAL,
        groups: [{ data: targetView }],
      });
      targetGrid.layout(DEFAULT_CONTAINER_WIDTH, DEFAULT_CONTAINER_HEIGHT);

      commitWork(worktreeKey, sourceWork);
      commitWork(targetLayoutKey, {
        grid: targetGrid,
        leafViews: new Map([[auxGroupId, targetView]]),
        groups: {
          [auxGroupId]: { tabs: [tab], activePanelId: panelId },
        },
        activeGroupId: auxGroupId,
        mruGroupIds: [auxGroupId],
        maximizedGroupId: null,
        revision: 1,
      });
      return true;
    },

    adoptLayoutTabs: (sourceLayoutKey, targetLayoutKey, options): boolean => {
      if (sourceLayoutKey === targetLayoutKey) {
        return false;
      }
      const source = get().layouts[sourceLayoutKey];
      const target = get().layouts[targetLayoutKey];
      if (!source || !target) {
        return false;
      }

      let targetGroupId =
        options?.preferredGroupId !== undefined &&
        target.groups[options.preferredGroupId] !== undefined
          ? options.preferredGroupId
          : (target.mruGroupIds.find((id) => target.groups[id] !== undefined) ??
            collectLeafOrder(target.grid).find(
              (id) => target.groups[id] !== undefined,
            ));
      if (targetGroupId === undefined) {
        return false;
      }

      const layouts = get().layouts;
      const collisionScopeKeys = collectFamilyLayoutKeys(
        layouts,
        targetLayoutKey,
      ).filter((key) => key !== sourceLayoutKey);
      const existingPanelIds = new Set(
        collisionScopeKeys.flatMap((key) =>
          Object.values(layouts[key]?.groups ?? {}).flatMap((groupState) =>
            groupState.tabs.map((tab) => tab.panelId),
          ),
        ),
      );
      const existingInstanceKeys = new Set(
        collisionScopeKeys.flatMap((key) =>
          Object.values(layouts[key]?.groups ?? {}).flatMap((groupState) =>
            groupState.tabs.map((tab) => getPanelInstanceKey(tab)),
          ),
        ),
      );
      const adopted: PanelTabDescriptor[] = [];
      for (const sourceGroupId of collectLeafOrder(source.grid)) {
        for (const tab of source.groups[sourceGroupId]?.tabs ?? []) {
          const instanceKey = getPanelInstanceKey(tab);
          if (
            !existingPanelIds.has(tab.panelId) &&
            !existingInstanceKeys.has(instanceKey)
          ) {
            existingPanelIds.add(tab.panelId);
            existingInstanceKeys.add(instanceKey);
            adopted.push(tab);
          }
        }
      }
      const sourceActivePanelId =
        source.activeGroupId !== null
          ? (source.groups[source.activeGroupId]?.activePanelId ?? null)
          : null;

      const work = startWork(target);
      const preferredGroupId = options?.preferredGroupId;
      const anchorGroupId = options?.fallbackAnchorGroupId;
      const fallbackDirection = options?.fallbackDirection;
      const fallbackSize = options?.fallbackSize;
      if (
        preferredGroupId !== undefined &&
        work.groups[preferredGroupId] === undefined &&
        anchorGroupId !== undefined &&
        fallbackDirection !== undefined
      ) {
        const anchorView = work.leafViews.get(anchorGroupId);
        if (anchorView !== undefined) {
          const restoredView = createLeafView(preferredGroupId);
          work.grid.addView(
            restoredView,
            fallbackSize !== undefined && fallbackSize > 0
              ? fallbackSize
              : Sizing.Split,
            anchorView,
            splitDirectionToGridDirection(fallbackDirection),
          );
          work.leafViews.set(preferredGroupId, restoredView);
          work.groups[preferredGroupId] = {
            tabs: [],
            activePanelId: null,
          };
          work.revision += 1;
          targetGroupId = preferredGroupId;
        }
      }
      if (work.groups[targetGroupId]?.collapsed !== undefined) {
        expandGroupInWork(work.grid, work, targetGroupId);
      }
      const targetGroup = work.groups[targetGroupId];
      const activePanelId = adopted.some(
        (tab) => tab.panelId === sourceActivePanelId,
      )
        ? sourceActivePanelId
        : (adopted[0]?.panelId ?? targetGroup.activePanelId);
      work.groups[targetGroupId] = {
        ...targetGroup,
        tabs: partitionTabsByPinned([...targetGroup.tabs, ...adopted]),
        activePanelId,
      };
      workFocusGroup(work, targetGroupId);

      disposeLayoutRecord(source);
      removeGridSashChangeSubscription(sourceLayoutKey);
      set((state) => {
        const layouts = { ...state.layouts };
        delete layouts[sourceLayoutKey];
        return { layouts };
      });
      commitWork(targetLayoutKey, work);
      return true;
    },

    removeExcludedKindTabs: (worktreeKey): boolean => {
      const layout = get().layouts[worktreeKey];
      if (!layout || scopeExcludedKinds === null) {
        return false;
      }
      const work = startWork(layout);
      const removed = workTakeTabs(
        work,
        hasFixedTopology(worktreeKey),
        (_groupId, tab) => isPanelKindExcluded(worktreeKey, tab.kind),
      );
      if (removed.length === 0) {
        return false;
      }
      commitWork(worktreeKey, work);
      return true;
    },
  };
});

export function makeWorktreePanelKey(
  projectId: string,
  worktreeId: string,
): string {
  return `${projectId}/${worktreeId}`;
}

const AUX_LAYOUT_KEY_SEPARATOR = '#aux:';

export function makeAuxPanelLayoutKey(
  worktreeKey: string,
  auxWindowId: string,
): string {
  return `${worktreeKey}${AUX_LAYOUT_KEY_SEPARATOR}${auxWindowId}`;
}

export function isAuxPanelLayoutKey(layoutKey: string): boolean {
  return layoutKey.includes(AUX_LAYOUT_KEY_SEPARATOR);
}

export function getAuxPanelLayoutOwnerKey(layoutKey: string): string | null {
  const separator = layoutKey.indexOf(AUX_LAYOUT_KEY_SEPARATOR);
  return separator === -1 ? null : layoutKey.slice(0, separator);
}

export function getPanelGridController(
  worktreeKey: string,
): PanelGridController | null {
  return (
    usePanelLayoutStore.getState().layouts[worktreeKey]?.controller ?? null
  );
}

export function getPanelLayoutViewModel(
  worktreeKey: string,
): PanelLayoutViewModel | null {
  return usePanelLayoutStore.getState().layouts[worktreeKey]?.viewModel ?? null;
}

export function getActivePanelId(worktreeKey: string): string | null {
  const viewModel = getPanelLayoutViewModel(worktreeKey);
  if (viewModel === null || viewModel.activeGroupId === null) return null;
  return (
    viewModel.groups.find((group) => group.groupId === viewModel.activeGroupId)
      ?.activePanelId ?? null
  );
}

export function usePanelLayoutViewModel(
  worktreeKey: string | null,
): PanelLayoutViewModel | null {
  return usePanelLayoutStore((state) =>
    worktreeKey !== null
      ? (state.layouts[worktreeKey]?.viewModel ?? null)
      : null,
  );
}

export function usePanelGridController(
  worktreeKey: string | null,
): PanelGridController | null {
  return usePanelLayoutStore((state) =>
    worktreeKey !== null
      ? (state.layouts[worktreeKey]?.controller ?? null)
      : null,
  );
}

export interface PanelGroupRevealState {
  readonly collapsed: boolean;
  readonly activePanelId?: string;
}

export function readPanelGroupRevealState(
  layoutKey: string,
  groupId: string,
): PanelGroupRevealState {
  const group =
    usePanelLayoutStore.getState().layouts[layoutKey]?.groups[groupId];
  return {
    collapsed: group?.collapsed !== undefined,
    ...(group?.activePanelId ? { activePanelId: group.activePanelId } : {}),
  };
}
