export const PANEL_KINDS = [
  'chat',
  'file-diff',
  'terminal',
  'activity-section',
  'browser',
  'file-explorer',
  'change-diagram',
  'activity-card',
  'usage',
  'automations',
  'pipeline-execution',
  'plan',
  'plan-diagram',
  'chat-visuals',
  'subagents',
  'subagent-chat',
  'ledger',
  'cost',
  'session-breakdown',
  'new-tab',
  'mod-pane',
  'bot-work',
] as const;

export type PanelKind = (typeof PANEL_KINDS)[number];

export const SINGLETON_PANEL_KINDS: ReadonlySet<PanelKind> = new Set<PanelKind>(
  [
    'activity-section',
    'file-explorer',
    'change-diagram',
    'subagents',
    'ledger',
    'cost',
    'bot-work',
  ],
);

export const USAGE_PANEL_VARIANTS = [
  'all',
  'active-chat',
  'codex',
  'claude',
  'cursor',
  'copilot',
] as const;

export type UsagePanelVariant = (typeof USAGE_PANEL_VARIANTS)[number];

export function isUsagePanelVariant(
  value: string | undefined,
): value is UsagePanelVariant {
  return (
    typeof value === 'string' &&
    USAGE_PANEL_VARIANTS.some((variant) => variant === value)
  );
}

export const AUTOMATIONS_PANEL_VARIANTS = [
  'full',
  'upcoming',
  'overview',
  'completed',
] as const;

export type AutomationsPanelVariant =
  (typeof AUTOMATIONS_PANEL_VARIANTS)[number];

export function isAutomationsPanelVariant(
  value: string | undefined,
): value is AutomationsPanelVariant {
  return (
    typeof value === 'string' &&
    AUTOMATIONS_PANEL_VARIANTS.some((variant) => variant === value)
  );
}

export const PIPELINE_EXECUTION_PANEL_ID_MAX_LENGTH = 256;

export interface PipelineExecutionPanelInstance {
  readonly executionId: string;
}

export function isPipelineExecutionPanelInstance(
  value: unknown,
): value is PipelineExecutionPanelInstance {
  if (!isRecord(value) || Object.keys(value).length !== 1) {
    return false;
  }
  const executionId = value.executionId;
  return (
    typeof executionId === 'string' &&
    executionId.length > 0 &&
    executionId.length <= PIPELINE_EXECUTION_PANEL_ID_MAX_LENGTH &&
    executionId.trim() === executionId
  );
}

export const SUBAGENT_KINDS = Object.freeze([
  'managed',
  'claude-native',
  'codex-native',
  'workflow-agent',
] as const);

export type SubagentKind = (typeof SUBAGENT_KINDS)[number];

export function isSubagentKind(value: unknown): value is SubagentKind {
  return (
    typeof value === 'string' && SUBAGENT_KINDS.some((kind) => kind === value)
  );
}

export const SUBAGENT_CHAT_PANEL_ID_MAX_LENGTH = 256;

export interface SubagentChatPanelInstance {
  readonly rootChatId: string;
  readonly subagentId: string;
  readonly subagentKind: SubagentKind;
}

function isBoundedTrimmedId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= SUBAGENT_CHAT_PANEL_ID_MAX_LENGTH &&
    value.trim() === value
  );
}

export function isSubagentChatPanelInstance(
  value: unknown,
): value is SubagentChatPanelInstance {
  if (!isRecord(value) || Object.keys(value).length !== 3) {
    return false;
  }
  return (
    isBoundedTrimmedId(value.rootChatId) &&
    isBoundedTrimmedId(value.subagentId) &&
    isSubagentKind(value.subagentKind)
  );
}

export const SESSION_BREAKDOWN_PANEL_ID_MAX_LENGTH = 256;

export interface SessionBreakdownPanelInstance {
  readonly chatId: string;
}

export interface ModPanePanelInstance {
  readonly chatId: string;
  readonly paneId: string;
}

const MOD_PANE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function isModPanePanelInstance(
  value: unknown,
): value is ModPanePanelInstance {
  if (!isRecord(value) || Object.keys(value).length !== 2) {
    return false;
  }
  const { chatId, paneId } = value;
  return (
    typeof chatId === 'string' &&
    chatId.length > 0 &&
    chatId.length <= SESSION_BREAKDOWN_PANEL_ID_MAX_LENGTH &&
    chatId.trim() === chatId &&
    typeof paneId === 'string' &&
    MOD_PANE_ID.test(paneId)
  );
}

export function isSessionBreakdownPanelInstance(
  value: unknown,
): value is SessionBreakdownPanelInstance {
  if (!isRecord(value) || Object.keys(value).length !== 1) {
    return false;
  }
  const chatId = value.chatId;
  return (
    typeof chatId === 'string' &&
    chatId.length > 0 &&
    chatId.length <= SESSION_BREAKDOWN_PANEL_ID_MAX_LENGTH &&
    chatId.trim() === chatId
  );
}

export const PANEL_AUX_WINDOW_FRAME_PREFIX = 'canopy-panel-aux:';

export function makePanelAuxWindowFrameName(auxWindowId: string): string {
  return `${PANEL_AUX_WINDOW_FRAME_PREFIX}${auxWindowId}`;
}

export function isPanelAuxWindowFrameName(frameName: string): boolean {
  return frameName.startsWith(PANEL_AUX_WINDOW_FRAME_PREFIX);
}

export const PANEL_TITLE_MAX_LENGTH = 500;

export function clampPanelTitle(title: string): string {
  return title.length > PANEL_TITLE_MAX_LENGTH
    ? title.slice(0, PANEL_TITLE_MAX_LENGTH)
    : title;
}

export const PANEL_INSTANCE_MAX_KEYS = 16;
export const PANEL_INSTANCE_KEY_MAX_LENGTH = 500;
export const PANEL_INSTANCE_VALUE_MAX_LENGTH = 2000;

export interface ISerializedPanelEntry {
  readonly panelId: string;
  readonly kind: PanelKind;
  readonly title?: string;
  readonly instance?: Readonly<Record<string, string>>;
  readonly pinned?: boolean;
  readonly chatScope?: string;
}

export const PANEL_COLLAPSE_EDGES = ['left', 'right', 'top', 'bottom'] as const;
export type PanelCollapseEdge = (typeof PANEL_COLLAPSE_EDGES)[number];

export interface PanelCollapsedState {
  readonly edge: PanelCollapseEdge;
  readonly expandedSize: number;
  readonly auto?: boolean;
}

export interface ISerializedPanelLeafNode {
  readonly type: 'leaf';
  readonly groupId: string;
  readonly panels: readonly ISerializedPanelEntry[];
  readonly activePanelId: string | null;
  readonly size: number;
  readonly visible?: boolean;
  readonly maximized?: boolean;
  readonly collapsed?: PanelCollapsedState;
}

export interface ISerializedPanelBranchNode {
  readonly expandedSize?: number;
  readonly expandedSizes?: readonly number[];
  readonly type: 'branch';
  readonly children: readonly ISerializedPanelNode[];
  readonly size: number;
  readonly visible?: boolean;
}

export type ISerializedPanelNode =
  | ISerializedPanelBranchNode
  | ISerializedPanelLeafNode;

export interface ISerializedPanelGrid {
  readonly root: ISerializedPanelNode;
  readonly orientation: 0 | 1;
  readonly width: number;
  readonly height: number;
}

export interface SerializedPoppedPanelWindowBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SerializedPanelReturnTarget {
  readonly anchorGroupId: string;
  readonly direction: 'up' | 'down' | 'left' | 'right';
  readonly size?: number;
}

export interface SerializedPoppedPanelWindow {
  readonly windowId: string;
  readonly grid: ISerializedPanelGrid;
  readonly bounds: SerializedPoppedPanelWindowBounds;
  readonly sourceGroupId: string;
  readonly returnTarget?: SerializedPanelReturnTarget;
  readonly activeGroupId?: string;
  readonly mostRecentActiveGroupIds?: readonly string[];
}

export const PANEL_LAYOUT_FILE_VERSION = 1;

export interface SerializablePanelLayoutFile {
  readonly version: 1;
  readonly grid: ISerializedPanelGrid;
  readonly activeGroupId: string;
  readonly mostRecentActiveGroupIds: readonly string[];
  readonly poppedOut?: readonly SerializedPoppedPanelWindow[];
}

export type PanelPosition = 'bottom' | 'top' | 'left' | 'right';
export type SideBarSide = 'left' | 'right';
export type PanelAlignment = 'left' | 'center' | 'right' | 'justify';

export interface WorktreePanelLayoutFile {
  readonly version: 1;

  readonly visibility: {
    readonly activityBar: boolean;
    readonly sideBar: boolean;
    readonly panel: boolean;
    readonly auxiliaryBar: boolean;
    readonly statusBar: boolean;
    readonly editor: boolean;
  };

  readonly sideBarSide: SideBarSide;
  readonly panelPosition: PanelPosition;
  readonly panelAlignment: PanelAlignment;

  readonly sizes: {
    readonly sideBar: number;
    readonly auxiliaryBar: number;
    readonly panel: number;
  };

  readonly panelLastNonMaximized: {
    readonly width: number;
    readonly height: number;
  };
  readonly panelWasLastMaximized: boolean;
  readonly editorCentered: boolean;

  readonly zen: {
    readonly active: boolean;
    readonly exitInfo: {
      readonly wasVisible: {
        readonly sideBar: boolean;
        readonly panel: boolean;
        readonly auxiliaryBar: boolean;
      };
      readonly transitionedToCenteredEditorLayout: boolean;
      readonly transitionedToFullScreen: boolean;
    };
  };
}

export interface SerializedPanelLeaf {
  type: 'leaf';
  groupId: string;
  panels: ReadonlyArray<{
    panelId: string;
    kind: string;
    instance?: Readonly<Record<string, string>>;
    pinned?: boolean;
  }>;
  activePanelId: string | null;
  size: number;
  visible: boolean;
  maximized: boolean;
  collapsed: PanelCollapseEdge | null;
  collapsedAuto?: boolean;
}

export interface SerializedPanelBranch {
  type: 'branch';
  orientation: 'horizontal' | 'vertical';
  children: ReadonlyArray<SerializedPanelNode>;
  size: number;
  visible: boolean;
}

export type SerializedPanelNode = SerializedPanelLeaf | SerializedPanelBranch;

export interface SerializedPanelLayout {
  root: SerializedPanelNode;
  width: number;
  height: number;
  activeGroupId: string | null;
}

export type PanelSplitDirection = 'up' | 'down' | 'left' | 'right';
export type PanelDropEdge = 'top' | 'bottom' | 'left' | 'right' | 'center';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

export function isPanelKind(value: unknown): value is PanelKind {
  return (
    typeof value === 'string' && PANEL_KINDS.some((kind) => kind === value)
  );
}

export function isPanelCollapseEdge(
  value: unknown,
): value is PanelCollapseEdge {
  return (
    typeof value === 'string' &&
    PANEL_COLLAPSE_EDGES.some((edge) => edge === value)
  );
}

export function isPanelCollapsedState(
  value: unknown,
): value is PanelCollapsedState {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isPanelCollapseEdge(value.edge) &&
    isFiniteNumber(value.expandedSize) &&
    value.expandedSize > 0 &&
    isOptionalBoolean(value.auto)
  );
}

export function isPanelInstanceRecord(
  value: unknown,
): value is Readonly<Record<string, string>> {
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > PANEL_INSTANCE_MAX_KEYS) return false;
  return entries.every(
    ([key, entryValue]) =>
      key.length <= PANEL_INSTANCE_KEY_MAX_LENGTH &&
      typeof entryValue === 'string' &&
      entryValue.length <= PANEL_INSTANCE_VALUE_MAX_LENGTH,
  );
}

export function isSerializedPanelEntry(
  value: unknown,
): value is ISerializedPanelEntry {
  if (!isRecord(value)) return false;
  const validInstance =
    value.instance === undefined || isPanelInstanceRecord(value.instance);
  if (!validInstance) return false;
  if (
    value.kind === 'browser' &&
    (!isRecord(value.instance) ||
      Object.keys(value.instance).length !== 1 ||
      !isNonEmptyString(value.instance.browserId) ||
      value.instance.browserId.trim().length === 0)
  ) {
    return false;
  }
  if (
    value.kind === 'pipeline-execution' &&
    !isPipelineExecutionPanelInstance(value.instance)
  ) {
    return false;
  }
  if (
    value.kind === 'subagent-chat' &&
    !isSubagentChatPanelInstance(value.instance)
  ) {
    return false;
  }
  if (
    value.kind === 'session-breakdown' &&
    !isSessionBreakdownPanelInstance(value.instance)
  ) {
    return false;
  }
  if (value.kind === 'mod-pane' && !isModPanePanelInstance(value.instance)) {
    return false;
  }
  return (
    isNonEmptyString(value.panelId) &&
    isPanelKind(value.kind) &&
    (value.title === undefined || typeof value.title === 'string') &&
    validInstance &&
    isOptionalBoolean(value.pinned) &&
    (value.chatScope === undefined || typeof value.chatScope === 'string')
  );
}

function serializedNodeContainsBrowserPanel(
  node: ISerializedPanelNode,
): boolean {
  if (node.type === 'leaf') {
    return node.panels.some((panel) => panel.kind === 'browser');
  }
  return node.children.some(serializedNodeContainsBrowserPanel);
}

function hasDuplicateMainBrowserBinding(node: ISerializedPanelNode): boolean {
  const instanceKeys = new Set<string>();
  const visit = (current: ISerializedPanelNode): boolean => {
    if (current.type === 'branch') {
      return current.children.some(visit);
    }
    for (const panel of current.panels) {
      if (panel.kind !== 'browser') continue;
      const browserId = panel.instance?.browserId;
      if (browserId === undefined) continue;
      const instanceKey = `browser:${browserId}`;
      if (instanceKeys.has(instanceKey)) return true;
      instanceKeys.add(instanceKey);
    }
    return false;
  };
  return visit(node);
}

export function isSerializedPanelLeafNode(
  value: unknown,
): value is ISerializedPanelLeafNode {
  if (!isRecord(value)) return false;
  if (value.type !== 'leaf') return false;
  if (value.children !== undefined) return false;
  return (
    isNonEmptyString(value.groupId) &&
    Array.isArray(value.panels) &&
    value.panels.every(isSerializedPanelEntry) &&
    (value.activePanelId === null || typeof value.activePanelId === 'string') &&
    isFiniteNonNegativeNumber(value.size) &&
    isOptionalBoolean(value.visible) &&
    isOptionalBoolean(value.maximized) &&
    (value.collapsed === undefined || isPanelCollapsedState(value.collapsed))
  );
}

export function isSerializedPanelBranchNode(
  value: unknown,
): value is ISerializedPanelBranchNode {
  if (!isRecord(value)) return false;
  if (value.type !== 'branch') return false;
  return (
    Array.isArray(value.children) &&
    value.children.length > 0 &&
    value.children.every(isSerializedPanelNode) &&
    isFiniteNonNegativeNumber(value.size) &&
    (value.expandedSize === undefined ||
      isFiniteNonNegativeNumber(value.expandedSize)) &&
    (value.expandedSizes === undefined ||
      (Array.isArray(value.expandedSizes) &&
        value.expandedSizes.length === value.children.length &&
        value.expandedSizes.every(isFiniteNonNegativeNumber) &&
        value.expandedSizes.some((size: number) => size > 0))) &&
    isOptionalBoolean(value.visible)
  );
}

export function isSerializedPanelNode(
  value: unknown,
): value is ISerializedPanelNode {
  return isSerializedPanelLeafNode(value) || isSerializedPanelBranchNode(value);
}

export function isSerializedPanelGrid(
  value: unknown,
): value is ISerializedPanelGrid {
  if (!isRecord(value)) return false;
  return (
    isSerializedPanelNode(value.root) &&
    (value.orientation === 0 || value.orientation === 1) &&
    isFiniteNonNegativeNumber(value.width) &&
    isFiniteNonNegativeNumber(value.height)
  );
}

function isSerializedPoppedPanelWindowBounds(
  value: unknown,
): value is SerializedPoppedPanelWindowBounds {
  if (!isRecord(value)) return false;
  return (
    isFiniteNumber(value.x) &&
    isFiniteNumber(value.y) &&
    isFiniteNonNegativeNumber(value.width) &&
    isFiniteNonNegativeNumber(value.height)
  );
}

function isSerializedPanelReturnTarget(
  value: unknown,
): value is SerializedPanelReturnTarget {
  if (!isRecord(value)) return false;
  return (
    isNonEmptyString(value.anchorGroupId) &&
    (value.direction === 'up' ||
      value.direction === 'down' ||
      value.direction === 'left' ||
      value.direction === 'right') &&
    (value.size === undefined || isFiniteNonNegativeNumber(value.size))
  );
}

export function isSerializedPoppedPanelWindow(
  value: unknown,
): value is SerializedPoppedPanelWindow {
  if (!isRecord(value)) return false;
  return (
    isNonEmptyString(value.windowId) &&
    isSerializedPanelGrid(value.grid) &&
    !serializedNodeContainsBrowserPanel(value.grid.root) &&
    isSerializedPoppedPanelWindowBounds(value.bounds) &&
    isNonEmptyString(value.sourceGroupId) &&
    (value.returnTarget === undefined ||
      isSerializedPanelReturnTarget(value.returnTarget)) &&
    (value.activeGroupId === undefined ||
      isNonEmptyString(value.activeGroupId)) &&
    (value.mostRecentActiveGroupIds === undefined ||
      (Array.isArray(value.mostRecentActiveGroupIds) &&
        value.mostRecentActiveGroupIds.every((entry) =>
          isNonEmptyString(entry),
        )))
  );
}

export function isSerializablePanelLayoutFile(
  value: unknown,
): value is SerializablePanelLayoutFile {
  if (!isRecord(value)) return false;
  return (
    value.version === PANEL_LAYOUT_FILE_VERSION &&
    isSerializedPanelGrid(value.grid) &&
    !hasDuplicateMainBrowserBinding(value.grid.root) &&
    isNonEmptyString(value.activeGroupId) &&
    Array.isArray(value.mostRecentActiveGroupIds) &&
    value.mostRecentActiveGroupIds.every((entry) => isNonEmptyString(entry)) &&
    (value.poppedOut === undefined ||
      (Array.isArray(value.poppedOut) &&
        value.poppedOut.every(isSerializedPoppedPanelWindow)))
  );
}

type PanelLayoutVersionUpgrader = (
  raw: Record<string, unknown>,
) => Record<string, unknown> | null;

const PANEL_LAYOUT_UPGRADERS: ReadonlyMap<number, PanelLayoutVersionUpgrader> =
  new Map();

function isInvalidDroppableBoundEntry(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  if (entry.kind === 'pipeline-execution') {
    return !isPipelineExecutionPanelInstance(entry.instance);
  }
  if (entry.kind === 'subagent-chat') {
    return !isSubagentChatPanelInstance(entry.instance);
  }
  if (entry.kind === 'session-breakdown') {
    return !isSessionBreakdownPanelInstance(entry.instance);
  }
  if (entry.kind === 'mod-pane') {
    return !isModPanePanelInstance(entry.instance);
  }
  return false;
}

function dropInvalidBoundEntriesFromNode(node: unknown): unknown {
  if (!isRecord(node)) return node;
  if (node.type === 'leaf') {
    if (!Array.isArray(node.panels)) return node;
    const panels: unknown[] = node.panels;
    const retained = panels.filter(
      (entry) => !isInvalidDroppableBoundEntry(entry),
    );
    return retained.length === panels.length
      ? node
      : { ...node, panels: retained };
  }
  if (node.type === 'branch' && Array.isArray(node.children)) {
    const children: unknown[] = node.children;
    const next = children.map(dropInvalidBoundEntriesFromNode);
    return next.every((child, index) => child === children[index])
      ? node
      : { ...node, children: next };
  }
  return node;
}

function isRawRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRawPlanKind(kind: unknown): kind is 'plan' | 'plan-diagram' {
  return kind === 'plan' || kind === 'plan-diagram';
}

function isValidRawPlanEntry(entry: Record<string, unknown>): boolean {
  const instance = entry.instance;
  if (!isPanelInstanceRecord(instance)) {
    return false;
  }
  const planId = instance.planId;
  return typeof planId === 'string' && planId.trim().length > 0;
}

function sanitizeRawPlanPanelsInLeaf(
  leaf: Record<string, unknown>,
): Record<string, unknown> {
  const rawPanels = leaf.panels;
  if (!Array.isArray(rawPanels)) {
    return leaf;
  }
  let changed = false;
  const panels: unknown[] = [];
  for (const panel of rawPanels) {
    if (
      isRawRecord(panel) &&
      isRawPlanKind(panel.kind) &&
      !isValidRawPlanEntry(panel)
    ) {
      changed = true;
      continue;
    }
    panels.push(panel);
  }
  if (!changed) {
    return leaf;
  }
  const activePanelId = leaf.activePanelId;
  let nextActivePanelId: string | null;
  if (
    typeof activePanelId === 'string' &&
    panels.some(
      (panel) => isRawRecord(panel) && panel.panelId === activePanelId,
    )
  ) {
    nextActivePanelId = activePanelId;
  } else {
    nextActivePanelId = firstRawPanelId(panels);
  }
  return { ...leaf, panels, activePanelId: nextActivePanelId };
}

function firstRawPanelId(panels: readonly unknown[]): string | null {
  for (const panel of panels) {
    if (isRawRecord(panel) && typeof panel.panelId === 'string') {
      return panel.panelId;
    }
  }
  return null;
}

function sanitizeRawPlanPanelsInNode(node: unknown): unknown {
  if (!isRawRecord(node)) {
    return node;
  }
  if (node.type === 'leaf') {
    return sanitizeRawPlanPanelsInLeaf(node);
  }
  if (node.type === 'branch' && Array.isArray(node.children)) {
    let changed = false;
    const children = node.children.map((child) => {
      const next = sanitizeRawPlanPanelsInNode(child);
      if (next !== child) {
        changed = true;
      }
      return next;
    });
    return changed ? { ...node, children } : node;
  }
  return node;
}

function dropInvalidBoundEntriesFromGrid(grid: unknown): unknown {
  if (!isRecord(grid)) return grid;
  const root = dropInvalidBoundEntriesFromNode(grid.root);
  return root === grid.root ? grid : { ...grid, root };
}

function dropInvalidBoundEntries(
  file: Record<string, unknown>,
): Record<string, unknown> {
  const grid = dropInvalidBoundEntriesFromGrid(file.grid);
  let poppedOut = file.poppedOut;
  if (Array.isArray(file.poppedOut)) {
    const windows: unknown[] = file.poppedOut;
    const nextWindows = windows.map((entry) => {
      if (!isRecord(entry)) return entry;
      const entryGrid = dropInvalidBoundEntriesFromGrid(entry.grid);
      return entryGrid === entry.grid ? entry : { ...entry, grid: entryGrid };
    });
    if (nextWindows.some((entry, index) => entry !== windows[index])) {
      poppedOut = nextWindows;
    }
  }
  if (grid === file.grid && poppedOut === file.poppedOut) return file;
  return {
    ...file,
    grid,
    ...(poppedOut !== file.poppedOut ? { poppedOut } : {}),
  };
}

function rawNodeHasPanels(node: unknown): boolean {
  if (!isRawRecord(node)) {
    return false;
  }
  if (node.type === 'leaf') {
    return Array.isArray(node.panels) && node.panels.length > 0;
  }
  if (node.type === 'branch' && Array.isArray(node.children)) {
    return node.children.some(rawNodeHasPanels);
  }
  return false;
}

export function sanitizeRawPlanPanelBindings(raw: unknown): unknown {
  if (!isRawRecord(raw)) {
    return raw;
  }

  let gridChanged = false;
  let nextGrid: unknown = raw.grid;
  if (isRawRecord(raw.grid)) {
    const nextRoot = sanitizeRawPlanPanelsInNode(raw.grid.root);
    if (nextRoot !== raw.grid.root) {
      gridChanged = true;
      nextGrid = { ...raw.grid, root: nextRoot };
    }
  }

  let poppedOutChanged = false;
  let nextPoppedOut: readonly unknown[] = [];
  if (Array.isArray(raw.poppedOut)) {
    const kept: unknown[] = [];
    for (const entry of raw.poppedOut) {
      if (!isRawRecord(entry)) {
        kept.push(entry);
        continue;
      }
      const entryGrid = entry.grid;
      if (!isRawRecord(entryGrid)) {
        kept.push(entry);
        continue;
      }
      const nextRoot = sanitizeRawPlanPanelsInNode(entryGrid.root);
      if (nextRoot === entryGrid.root) {
        kept.push(entry);
        continue;
      }
      poppedOutChanged = true;
      if (rawNodeHasPanels(nextRoot)) {
        kept.push({ ...entry, grid: { ...entryGrid, root: nextRoot } });
      }
    }
    if (poppedOutChanged) {
      nextPoppedOut = kept;
    }
  }

  if (!gridChanged && !poppedOutChanged) {
    return raw;
  }
  const next: Record<string, unknown> = { ...raw };
  if (gridChanged) {
    next.grid = nextGrid;
  }
  if (poppedOutChanged) {
    if (nextPoppedOut.length > 0) {
      next.poppedOut = nextPoppedOut;
    } else {
      delete next.poppedOut;
    }
  }
  return next;
}

export function migratePanelLayout(
  raw: unknown,
): SerializablePanelLayoutFile | null {
  if (!isRecord(raw)) return null;

  const version = raw.version;
  if (
    typeof version !== 'number' ||
    !Number.isInteger(version) ||
    version < 1 ||
    version > PANEL_LAYOUT_FILE_VERSION
  ) {
    return null;
  }

  let current: Record<string, unknown> = raw;
  for (
    let sourceVersion = version;
    sourceVersion < PANEL_LAYOUT_FILE_VERSION;
    sourceVersion += 1
  ) {
    const upgrade = PANEL_LAYOUT_UPGRADERS.get(sourceVersion);
    if (upgrade === undefined) return null;
    const upgraded = upgrade(current);
    if (upgraded === null) return null;
    current = upgraded;
  }

  current = dropInvalidBoundEntries(current);
  return isSerializablePanelLayoutFile(current) ? current : null;
}
