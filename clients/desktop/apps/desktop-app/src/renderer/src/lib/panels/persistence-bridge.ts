import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  migratePanelLayout,
  type ISerializedPanelEntry,
  type ISerializedPanelNode,
  type SerializablePanelLayoutFile,
  type SerializedPoppedPanelWindow,
} from '@canopy/protocol';
import {
  forkPanelLayoutForTabs,
  type ForkedPanelTabBinding,
} from '@canopy/desktop-shared/panels/fork-layout';
import {
  findPanelByInstanceKey,
  getAuxPanelLayoutOwnerKey,
  getPanelInstanceKey,
  isAuxPanelLayoutKey,
  pruneInvalidBoundPanelEntries,
  sanitizeRawPlanPanelBindings,
  setPanelLayoutFixedTopology,
  usePanelLayoutStore,
  type WorktreePanelLayout,
} from '@/stores/panelLayoutStore';
import { usePanelWindowsStore } from '@/stores/panelWindowsStore';
import { closeOmittedTerminalBinding } from '@/lib/panels/terminal-panel-sync';
import { requestBrowserSessionDestruction } from '@/lib/panels/browser-panel-sync';
import { releaseOmittedPipelinePanelUi } from '@/lib/panels/pipeline-panel-sync';
import {
  activeChatTabSeed,
  ensureDefaultWorktreeLayout,
  placeEarlierChatTabs,
} from './default-layout';
import {
  forgetUnarrangedBotLayout,
  noteBotPanelsArranged,
  noteBotPanelsResized,
  noteUnarrangedBotLayout,
} from './bot-work-panel';
import { DEFAULT_TERMINAL_GROUP_ID } from './panel-group-ids';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import {
  namedLayoutsFor,
  saveLayoutTemplateAsDefault,
} from './default-layout-save';
import {
  retargetTemplateForWorktree,
  templateHasChatHost,
} from './default-layout-template';
import {
  prepareBrowserPanelMigration,
  readBrowserStateAhead,
} from './browser-panel-migration';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';
import {
  dropWorktreeLayoutReadAhead,
  readWorktreeLayoutAhead,
  savedWorktreeLayoutReadAhead,
  worktreeLayoutReadAheadSettled,
  worktreeModeReadAhead,
} from './layout-read-ahead';
import { panelSurfaceForWorktreeKey } from './panel-surface';
import {
  hideOptionalMinimalRegions,
  isMinimalLayoutShape,
  planMinimalLayout,
  repairMinimalLayout,
  type MinimalAuxiliaryLayoutSource,
} from './minimal-layout';
import {
  minimalSidePanelOptions,
  usesSimplifiedMinimalDefaults,
} from './minimal-layout-defaults';
import { withoutEphemeralPanels } from './ephemeral-panels';
import {
  closeRetiredActivityPanels,
  withoutActivityOnlyPopOuts,
} from './retired-activity-panel';
import {
  getLayoutChoice,
  recordExplicitEntryTab,
  recordLayoutChoice,
  stopTrackingLayoutChoice,
  trackLayoutChoice,
} from '@/stores/chat/attention-landing-intent';
import { usesDesktopChatService } from '@/stores/chat/surface';
import { pickContentTargetGroupId } from './sibling-panel-placement';
import { useChatStore } from '@/stores/chatStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useBrowserStore } from '@/stores/browserStore';
import {
  ensureTerminalWorktreeHydrated,
  useTerminalStore,
} from '@/stores/terminalStore';
import { ensureTerminalDrawerExitSubscription } from '@/components/terminal/terminalDrawerExitSubscription';
import { chatTabToPanelSeed } from './chat-panel-binding';
import { browserPanelIdFor } from './browser-panel-identity';
import { terminalPanelIdFor } from './terminal-panel-identity';
import {
  getWorkspaceLayoutMode,
  useWorkspaceLayoutModeStore,
} from '@/stores/workspaceLayoutModeStore';
import { maybeOpenStartPage } from './start-page';
import { webCorePanelLayouts } from './panel-layout-storage';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';
import { waitForInFlightChatCommands } from '@/stores/chat/in-flight-chat-commands';
import {
  ensureScopePanelRules,
  layoutScopeServesPanelKind,
  removeScopeUnavailablePanels,
} from './scope-panel-kinds';
import {
  advancePanelHydrationGeneration,
  isPanelHydrationGenerationCurrent,
  panelHydrationGeneration,
} from './hydration-generation';
export { saveCurrentLayoutAsDefault } from './default-layout-save';

declare global {
  interface Window {
    __canopyFlushPanelLayoutsBeforeQuit?: () => Promise<PanelLayoutFlushOutcome>;
    __canopyWaitForChatChangesBeforeQuit?: () => Promise<void>;
  }
}

const SAVE_DEBOUNCE_MS = 500;

const hydratedKeys = new Set<string>();
const ensurePromises = new Map<string, Promise<void>>();
const pendingSaves = new Map<string, ReturnType<typeof setTimeout>>();
const suspendedKeys = new Set<string>();

const customizedKeys = new Set<string>();
const layoutDimensions = new Map<string, { width: number; height: number }>();
const inFlightSaves = new Map<string, Promise<void>>();
const failedSaves = new Set<string>();
const automaticSaveKeys = new Map<string, number>();
const automaticStructuralRepairKeys = new Map<string, number>();
interface PendingDefaultTemplateFallback {
  readonly baselinePanelIds: ReadonlySet<string>;
  readonly signature: string;
}

const DEFAULT_TEMPLATE_RETRY_DELAYS_MS = [250, 1_000, 3_000] as const;
const pendingDefaultTemplateRetries = new Map<
  string,
  PendingDefaultTemplateFallback | null
>();
const inFlightDefaultTemplateRetries = new Set<string>();
const defaultTemplateRetryTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>();
const defaultTemplateRetryAttempts = new Map<string, number>();
let defaultTemplateRecoveryOkGeneration = 0;
let stopDefaultTemplateRetryListener: (() => void) | null = null;

interface PendingLayoutReadVerification {
  readonly retryable: boolean;
  readonly baseline: PendingDefaultTemplateFallback | null;
  readonly editedWhilePending: boolean;
}

const pendingLayoutReadVerifications = new Map<
  string,
  PendingLayoutReadVerification
>();
const inFlightLayoutReadRetries = new Set<string>();
const layoutReadRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const layoutReadRetryAttempts = new Map<string, number>();

function collectPanelIds(node: ISerializedPanelNode, out: Set<string>): void {
  if (node.type === 'leaf') {
    for (const panel of node.panels) {
      out.add(panel.panelId);
    }
    return;
  }
  for (const child of node.children) {
    collectPanelIds(child, out);
  }
}

function serializeGridTopologyNode(
  node: ISerializedPanelNode,
  baselinePanelIds: ReadonlySet<string>,
): unknown {
  if (node.type === 'leaf') {
    return {
      t: 'l',
      g: node.groupId,
      v: node.visible ?? true,
      m: node.maximized ?? false,
      c: node.collapsed?.edge ?? null,
      ps: node.panels
        .filter(
          (panel) =>
            baselinePanelIds.has(panel.panelId) ||
            (panel.kind !== 'browser' && panel.kind !== 'file-diff'),
        )
        .map((panel) => ({
          id: panel.panelId,
          k: panel.kind,
          p: panel.pinned === true,
        })),
    };
  }
  return {
    t: 'b',
    v: node.visible ?? true,
    ch: node.children.map((child) =>
      serializeGridTopologyNode(child, baselinePanelIds),
    ),
  };
}

function fallbackGridTopologySignature(
  worktreeKey: string,
  baselinePanelIds: ReadonlySet<string>,
): string | null {
  const serialized = usePanelLayoutStore
    .getState()
    .serializeLayout(worktreeKey);
  if (serialized === null) return null;
  const auxKeys = Object.keys(usePanelLayoutStore.getState().layouts)
    .filter(
      (key) =>
        isAuxPanelLayoutKey(key) &&
        getAuxPanelLayoutOwnerKey(key) === worktreeKey,
    )
    .sort();
  return JSON.stringify({
    root: serializeGridTopologyNode(serialized.grid.root, baselinePanelIds),
    aux: auxKeys,
  });
}

function captureFallbackLayoutBaseline(
  worktreeKey: string,
): PendingDefaultTemplateFallback | null {
  const serialized = usePanelLayoutStore
    .getState()
    .serializeLayout(worktreeKey);
  if (serialized === null) return null;
  const baselinePanelIds = new Set<string>();
  collectPanelIds(serialized.grid.root, baselinePanelIds);
  const signature = fallbackGridTopologySignature(
    worktreeKey,
    baselinePanelIds,
  );
  if (signature === null) return null;
  return { baselinePanelIds, signature };
}

function cancelDefaultTemplateRetryTimer(worktreeKey: string): void {
  const timer = defaultTemplateRetryTimers.get(worktreeKey);
  if (timer !== undefined) {
    clearTimeout(timer);
    defaultTemplateRetryTimers.delete(worktreeKey);
  }
}

function clearPendingDefaultTemplateRetry(worktreeKey: string): void {
  cancelDefaultTemplateRetryTimer(worktreeKey);
  defaultTemplateRetryAttempts.delete(worktreeKey);
  pendingDefaultTemplateRetries.delete(worktreeKey);
}

function cancelLayoutReadRetryTimer(worktreeKey: string): void {
  const timer = layoutReadRetryTimers.get(worktreeKey);
  if (timer !== undefined) {
    clearTimeout(timer);
    layoutReadRetryTimers.delete(worktreeKey);
  }
}

function clearPendingLayoutReadVerification(worktreeKey: string): void {
  cancelLayoutReadRetryTimer(worktreeKey);
  layoutReadRetryAttempts.delete(worktreeKey);
  pendingLayoutReadVerifications.delete(worktreeKey);
  stopTrackingLayoutChoice(worktreeKey);
}

function scheduleLayoutReadRetry(
  worktreeKey: string,
  resetAttempts = false,
): void {
  const pending = pendingLayoutReadVerifications.get(worktreeKey);
  if (!pending || !pending.retryable) return;
  cancelLayoutReadRetryTimer(worktreeKey);
  const attempt = resetAttempts
    ? 0
    : (layoutReadRetryAttempts.get(worktreeKey) ?? 0);
  if (attempt >= DEFAULT_TEMPLATE_RETRY_DELAYS_MS.length) {
    return;
  }
  layoutReadRetryAttempts.set(worktreeKey, attempt + 1);
  const timer = setTimeout((): void => {
    layoutReadRetryTimers.delete(worktreeKey);
    void retryPendingWorktreeLayoutRead(worktreeKey);
  }, DEFAULT_TEMPLATE_RETRY_DELAYS_MS[attempt]);
  layoutReadRetryTimers.set(worktreeKey, timer);
}

export function isPendingWorktreeLayoutReadVerification(
  worktreeKey: string,
): boolean {
  return pendingLayoutReadVerifications.has(worktreeKey);
}

export function recordChatPanelPick(
  layoutKey: string,
  groupId: string,
  panelId: string,
): void {
  const panel = usePanelLayoutStore
    .getState()
    .layouts[layoutKey]?.groups[groupId]?.tabs.find(
      (tab) => tab.panelId === panelId,
    );
  const chatTabId = panel?.instance?.chatTabId;
  if (panel?.kind !== 'chat' || !chatTabId) return;
  recordLayoutChoice(layoutKey, chatTabId);
  recordExplicitEntryTab(layoutKey, chatTabId);
}

function scheduleDefaultTemplateRetry(
  worktreeKey: string,
  resetAttempts = false,
): void {
  if (!pendingDefaultTemplateRetries.has(worktreeKey)) return;
  cancelDefaultTemplateRetryTimer(worktreeKey);
  if (resetAttempts) {
    defaultTemplateRetryAttempts.set(worktreeKey, 0);
  }
  const attempt = defaultTemplateRetryAttempts.get(worktreeKey) ?? 0;
  const delayMs = DEFAULT_TEMPLATE_RETRY_DELAYS_MS[attempt];
  if (delayMs === undefined) return;
  const timer = setTimeout((): void => {
    if (defaultTemplateRetryTimers.get(worktreeKey) !== timer) return;
    defaultTemplateRetryTimers.delete(worktreeKey);
    if (!pendingDefaultTemplateRetries.has(worktreeKey)) return;
    defaultTemplateRetryAttempts.set(worktreeKey, attempt + 1);
    void retrySavedDefaultTemplate(worktreeKey);
  }, delayMs);
  defaultTemplateRetryTimers.set(worktreeKey, timer);
}

function markWorktreeCustomized(worktreeKey: string): void {
  customizedKeys.add(worktreeKey);
  clearPendingDefaultTemplateRetry(worktreeKey);
}

async function withAutomaticLayoutChanges<T>(
  worktreeKey: string,
  operation: () => Promise<T>,
): Promise<T> {
  automaticSaveKeys.set(
    worktreeKey,
    (automaticSaveKeys.get(worktreeKey) ?? 0) + 1,
  );
  try {
    return await operation();
  } finally {
    const remaining = (automaticSaveKeys.get(worktreeKey) ?? 1) - 1;
    if (remaining === 0) automaticSaveKeys.delete(worktreeKey);
    else automaticSaveKeys.set(worktreeKey, remaining);
  }
}

async function withAutomaticStructuralRepair<T>(
  worktreeKey: string,
  operation: () => Promise<T>,
): Promise<T> {
  automaticStructuralRepairKeys.set(
    worktreeKey,
    (automaticStructuralRepairKeys.get(worktreeKey) ?? 0) + 1,
  );
  try {
    return await withAutomaticLayoutChanges(worktreeKey, operation);
  } finally {
    const remaining = (automaticStructuralRepairKeys.get(worktreeKey) ?? 1) - 1;
    if (remaining === 0) automaticStructuralRepairKeys.delete(worktreeKey);
    else automaticStructuralRepairKeys.set(worktreeKey, remaining);
    const pending = pendingLayoutReadVerifications.get(worktreeKey);
    if (pending !== undefined && !pending.editedWhilePending) {
      pendingLayoutReadVerifications.set(worktreeKey, {
        ...pending,
        baseline: captureFallbackLayoutBaseline(worktreeKey),
      });
    }
  }
}

function rememberLayoutDimensions(worktreeKey: string): void {
  const grid = usePanelLayoutStore.getState().layouts[worktreeKey]?.grid;
  if (grid)
    layoutDimensions.set(worktreeKey, {
      width: grid.width,
      height: grid.height,
    });
}

function groupContent(layout: WorktreePanelLayout): string {
  return JSON.stringify(
    Object.entries(layout.groups).map(([id, group]) => ({
      id,
      tabs: group.tabs,
      activePanelId: group.activePanelId,
      collapsed: group.collapsed
        ? { edge: group.collapsed.edge, auto: group.collapsed.auto }
        : null,
    })),
  );
}

let unsubscribe: (() => void) | null = null;
let previousLayouts: Record<string, WorktreePanelLayout> = {};
let previousLayoutSizeRevisions: Record<string, number> = {};

function splitWorktreeKey(worktreeKey: string): {
  projectId: string;
  worktreeId: string;
} {
  const separator = worktreeKey.indexOf('/');
  return {
    projectId: worktreeKey.slice(0, separator),
    worktreeId: worktreeKey.slice(separator + 1),
  };
}

function reconcileMinimalContent(
  worktreeKey: string,
  persisted: SerializablePanelLayoutFile,
): {
  current: SerializablePanelLayoutFile;
  auxiliary: MinimalAuxiliaryLayoutSource[];
  missing: SerializablePanelLayoutFile[];
} {
  const chatScope = useChatStore.getState().worktreeChats[worktreeKey];
  const terminalBucket = useTerminalStore.getState().worktrees[worktreeKey];
  const livePanels = [
    ...(chatScope?.tabs ?? []).map(chatTabToPanelSeed),
    ...(
      useBrowserStore.getState().worktrees[worktreeKey]?.browserOrder ?? []
    ).map((browserId) => ({
      panelId: browserPanelIdFor(browserId),
      kind: 'browser' as const,
      instance: { browserId },
    })),
    ...Object.keys(terminalBucket?.sessions ?? {}).map((terminalId) => ({
      panelId: terminalPanelIdFor(terminalId),
      kind: 'terminal' as const,
      instance: { terminalId },
    })),
  ];
  const liveKeys = new Set(
    livePanels.map((panel) => getPanelInstanceKey(panel)),
  );
  const retainedKeys = new Set<string>();
  const dynamicKinds = new Set(['chat', 'file-diff', 'browser', 'terminal']);
  const retainPanel = (
    panel: Parameters<typeof getPanelInstanceKey>[0],
  ): boolean => {
    const key = getPanelInstanceKey(panel);
    if (retainedKeys.has(key)) return false;
    if (dynamicKinds.has(panel.kind)) {
      if (panel.kind === 'terminal' && terminalBucket?.hydrated !== true) {
        retainedKeys.add(key);
        return true;
      }
      if (
        (panel.kind === 'chat' || panel.kind === 'file-diff') &&
        chatScope === undefined
      ) {
        retainedKeys.add(key);
        return true;
      }
      if (!liveKeys.has(key)) return false;
    }
    retainedKeys.add(key);
    return true;
  };
  const filterNode = (
    node: SerializablePanelLayoutFile['grid']['root'],
  ): SerializablePanelLayoutFile['grid']['root'] => {
    if (node.type === 'branch') {
      return { ...node, children: node.children.map(filterNode) };
    }
    const panels = node.panels.filter(retainPanel);
    return { ...node, panels };
  };
  const current: SerializablePanelLayoutFile = {
    ...persisted,
    grid: { ...persisted.grid, root: filterNode(persisted.grid.root) },
  };
  const auxiliary = (persisted.poppedOut ?? []).map((entry) => ({
    layout: {
      version: 1 as const,
      grid: { ...entry.grid, root: filterNode(entry.grid.root) },
      activeGroupId: entry.activeGroupId ?? entry.sourceGroupId,
      mostRecentActiveGroupIds: entry.mostRecentActiveGroupIds ?? [
        entry.sourceGroupId,
      ],
    },
    sourceWasBottom:
      entry.sourceGroupId === DEFAULT_TERMINAL_GROUP_ID ||
      entry.returnTarget?.direction === 'down',
  }));
  const missingPanels = livePanels.filter(
    (panel) => !retainedKeys.has(getPanelInstanceKey(panel)),
  );
  const missing: SerializablePanelLayoutFile = {
    version: 1,
    grid: {
      orientation: 1,
      width: 1200,
      height: 800,
      root: {
        type: 'leaf',
        groupId: 'group-live-content-source',
        panels: missingPanels,
        activePanelId: null,
        size: 600,
      },
    },
    activeGroupId: 'group-live-content-source',
    mostRecentActiveGroupIds: ['group-live-content-source'],
  };
  return {
    current,
    auxiliary,
    missing: missingPanels.length > 0 ? [missing] : [],
  };
}

function canonicalLiveMinimalLayout(
  worktreeKey: string,
  persisted: SerializablePanelLayoutFile,
): SerializablePanelLayoutFile {
  const { current, auxiliary, missing } = reconcileMinimalContent(
    worktreeKey,
    persisted,
  );
  return repairMinimalLayout(
    current,
    [...auxiliary, ...missing],
    minimalSidePanelOptions(worktreeKey),
  );
}

function minimalLayoutOnLoad(
  worktreeKey: string,
  persisted: SerializablePanelLayoutFile,
): SerializablePanelLayoutFile {
  const canonical = canonicalLiveMinimalLayout(worktreeKey, persisted);
  const hide =
    usesSimplifiedMinimalDefaults(worktreeKey) &&
    !isMinimalLayoutShape(persisted);
  return hide ? hideOptionalMinimalRegions(canonical) : canonical;
}

const minimalRevisitRepairs = new Map<
  string,
  { readonly file: string; readonly result: string }
>();

function layoutServesEveryPanelKind(
  worktreeKey: string,
  file: SerializablePanelLayoutFile,
): boolean {
  const servesNode = (
    node: SerializablePanelLayoutFile['grid']['root'],
  ): boolean =>
    node.type === 'branch'
      ? node.children.every(servesNode)
      : node.panels.every((panel) =>
          layoutScopeServesPanelKind(worktreeKey, panel.kind),
        );
  return servesNode(file.grid.root);
}

function repairMinimalLayoutOnRevisit(worktreeKey: string): boolean {
  const store = usePanelLayoutStore.getState();
  const current = store.serializeLayout(worktreeKey);
  if (current === null) return false;
  const repaired = minimalLayoutOnLoad(worktreeKey, current);
  const file = JSON.stringify(repaired);
  const known = minimalRevisitRepairs.get(worktreeKey);
  if (
    known !== undefined &&
    known.file === file &&
    known.result === JSON.stringify(current) &&
    layoutServesEveryPanelKind(worktreeKey, repaired)
  ) {
    return true;
  }
  minimalRevisitRepairs.delete(worktreeKey);
  if (!store.restoreLayout(worktreeKey, repaired)) return true;
  const result = usePanelLayoutStore.getState().serializeLayout(worktreeKey);
  if (result !== null) {
    minimalRevisitRepairs.set(worktreeKey, {
      file,
      result: JSON.stringify(result),
    });
  }
  return true;
}

export type MountedMinimalRecoveryOutcome =
  | 'repaired'
  | 'not-mounted'
  | 'aborted'
  | 'failed';

export async function prepareAndRepairMountedMinimalLayout(
  worktreeKey: string,
  canCommit: () => boolean,
): Promise<MountedMinimalRecoveryOutcome> {
  const generation = panelHydrationGeneration(worktreeKey);
  if (layoutScopeServesPanelKind(worktreeKey, 'terminal')) {
    const { projectId, worktreeId } = splitWorktreeKey(worktreeKey);
    ensureTerminalDrawerExitSubscription();
    await ensureTerminalWorktreeHydrated(projectId, worktreeId).catch(
      (error) => {
        reportClientAppError(error);
      },
    );
  }
  if (
    !canCommit() ||
    !isPanelHydrationGenerationCurrent(worktreeKey, generation)
  ) {
    return 'aborted';
  }

  const store = usePanelLayoutStore.getState();
  const current = store.serializeLayout(worktreeKey);
  if (current === null) return 'not-mounted';

  const auxiliarySnapshots = Object.values(
    usePanelWindowsStore.getState().auxWindows,
  )
    .filter((record) => record.worktreeKey === worktreeKey)
    .map((record) => ({
      record,
      layout: store.serializeLayout(record.layoutKey),
    }))
    .filter(
      (
        entry,
      ): entry is typeof entry & {
        layout: NonNullable<typeof entry.layout>;
      } => entry.layout !== null,
    );

  const currentWithAux: SerializablePanelLayoutFile =
    auxiliarySnapshots.length === 0
      ? current
      : {
          ...current,
          poppedOut: [
            ...(current.poppedOut ?? []),
            ...auxiliarySnapshots.map(({ record, layout }) => ({
              windowId: record.auxWindowId,
              grid: layout.grid,
              activeGroupId: layout.activeGroupId,
              mostRecentActiveGroupIds: layout.mostRecentActiveGroupIds,
              sourceGroupId: record.sourceGroupId,
              ...(record.returnTarget !== undefined
                ? { returnTarget: record.returnTarget }
                : {}),
              bounds: { ...AUX_BOUNDS_FALLBACK },
            })),
          ],
        };

  const repaired = minimalLayoutOnLoad(worktreeKey, currentWithAux);
  const file = JSON.stringify(repaired);
  return withAutomaticStructuralRepair(
    worktreeKey,
    (): Promise<MountedMinimalRecoveryOutcome> => {
      if (auxiliarySnapshots.length === 0) {
        const known = minimalRevisitRepairs.get(worktreeKey);
        if (
          known !== undefined &&
          known.file === file &&
          known.result === JSON.stringify(current) &&
          layoutServesEveryPanelKind(worktreeKey, repaired) &&
          isMinimalLayoutShape(current)
        ) {
          setPanelLayoutFixedTopology(worktreeKey, true);
          clearPendingDefaultTemplateRetry(worktreeKey);
          return Promise.resolve('repaired');
        }
      }

      let savedPendingDefaultRetryBaseline:
        | PendingDefaultTemplateFallback
        | null
        | undefined;
      const rollback = (): void => {
        if (savedPendingDefaultRetryBaseline !== undefined) {
          pendingDefaultTemplateRetries.set(
            worktreeKey,
            savedPendingDefaultRetryBaseline,
          );
          scheduleDefaultTemplateRetry(worktreeKey, true);
        }
        setPanelLayoutFixedTopology(worktreeKey, false);
        store.restoreLayout(worktreeKey, current);
        for (const { record, layout } of auxiliarySnapshots) {
          store.restoreLayout(record.layoutKey, layout);
        }
      };
      setPanelLayoutFixedTopology(worktreeKey, true);
      try {
        for (const { record } of auxiliarySnapshots) {
          if (
            !store.adoptLayoutTabs(record.layoutKey, worktreeKey, {
              preferredGroupId: record.sourceGroupId,
              fallbackAnchorGroupId: record.returnTarget?.anchorGroupId,
              fallbackDirection: record.returnTarget?.direction,
              fallbackSize: record.returnTarget?.size,
            })
          ) {
            rollback();
            return Promise.resolve('failed');
          }
        }
        minimalRevisitRepairs.delete(worktreeKey);
        savedPendingDefaultRetryBaseline =
          pendingDefaultTemplateRetries.get(worktreeKey);
        clearPendingDefaultTemplateRetry(worktreeKey);
        if (!store.restoreLayout(worktreeKey, repaired)) {
          rollback();
          return Promise.resolve('failed');
        }
        if (auxiliarySnapshots.length > 0) {
          usePanelWindowsStore
            .getState()
            .disposeWorktreeAuxWindows(worktreeKey);
        }
        const result = usePanelLayoutStore
          .getState()
          .serializeLayout(worktreeKey);
        if (result !== null) {
          minimalRevisitRepairs.set(worktreeKey, {
            file,
            result: JSON.stringify(result),
          });
        }
        return Promise.resolve('repaired');
      } catch (error) {
        rollback();
        throw error;
      }
    },
  );
}

registerPairedTeardown('panel layouts and popped-out windows', (drops) => {
  const layouts = usePanelLayoutStore.getState();
  for (const key of Object.keys(layouts.layouts)) {
    if (isAuxPanelLayoutKey(key) || !drops(key)) continue;
    cancelPendingSave(key);
    hydratedKeys.delete(key);
    customizedKeys.delete(key);
    clearPendingDefaultTemplateRetry(key);
    clearPendingLayoutReadVerification(key);
    usePanelWindowsStore.getState().disposeWorktreeAuxWindows(key);
    layouts.disposeLayout(key);
  }
});

function cancelPendingSave(worktreeKey: string): void {
  const timer = pendingSaves.get(worktreeKey);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingSaves.delete(worktreeKey);
  }
}

const AUX_BOUNDS_FALLBACK = { x: 0, y: 0, width: 900, height: 600 } as const;

export type AuxWindowBoundsSource = Pick<
  Window,
  'closed' | 'screenX' | 'screenY' | 'outerWidth' | 'outerHeight'
>;

function readAuxWindowBounds(
  childWindow: AuxWindowBoundsSource,
): SerializedPoppedPanelWindow['bounds'] | null {
  try {
    if (childWindow.closed) {
      return null;
    }
    const bounds = {
      x: childWindow.screenX,
      y: childWindow.screenY,
      width: childWindow.outerWidth,
      height: childWindow.outerHeight,
    };
    return Object.values(bounds).every((value) => Number.isFinite(value))
      ? bounds
      : AUX_BOUNDS_FALLBACK;
  } catch {
    return null;
  }
}

function collectPoppedOutWindows(
  worktreeKey: string,
): SerializedPoppedPanelWindow[] {
  const layoutStore = usePanelLayoutStore.getState();
  const entries: SerializedPoppedPanelWindow[] = [];
  for (const record of Object.values(
    usePanelWindowsStore.getState().auxWindows,
  )) {
    if (record.worktreeKey !== worktreeKey || record.status !== 'open') {
      continue;
    }
    const auxFile = layoutStore.serializeLayout(record.layoutKey);
    if (auxFile === null) {
      continue;
    }
    const bounds = readAuxWindowBounds(record.childWindow);
    if (bounds === null) {
      continue;
    }
    entries.push({
      windowId: record.auxWindowId,
      grid: auxFile.grid,
      bounds,
      sourceGroupId: record.sourceGroupId,
      ...(record.returnTarget !== undefined
        ? { returnTarget: record.returnTarget }
        : {}),
      activeGroupId: auxFile.activeGroupId,
      mostRecentActiveGroupIds: auxFile.mostRecentActiveGroupIds,
    });
  }
  return entries;
}

function snapshotLiveWorktreePanelLayout(
  worktreeKey: string,
): SerializablePanelLayoutFile | null {
  const file = usePanelLayoutStore
    .getState()
    .serializeLayout(worktreeKey, { forPersistence: true });
  if (file === null) return null;
  const poppedOut = collectPoppedOutWindows(worktreeKey);
  return withoutEphemeralPanels(
    poppedOut.length > 0 ? { ...file, poppedOut } : file,
  );
}

function saveNow(worktreeKey: string): Promise<void> {
  if (
    pendingLayoutReadVerifications.has(worktreeKey) ||
    suspendedKeys.has(worktreeKey)
  ) {
    return Promise.resolve();
  }
  const file = snapshotLiveWorktreePanelLayout(worktreeKey);
  if (file === null) {
    return Promise.resolve();
  }
  const { projectId, worktreeId } = splitWorktreeKey(worktreeKey);
  const hasUserChanges = customizedKeys.has(worktreeKey);
  const request = { projectId, worktreeId, layout: file, hasUserChanges };
  dropWorktreeLayoutReadAhead(worktreeKey);
  const promise =
    isWebCoreScope(projectId) || isPairedComputerId(projectId)
      ? Promise.resolve(webCorePanelLayouts.saveLayout(request))
      : window.api.panelLayout.saveWorktreeLayout(request);
  inFlightSaves.set(worktreeKey, promise);
  void promise.then(
    () => {
      dropWorktreeLayoutReadAhead(worktreeKey);
      if (inFlightSaves.get(worktreeKey) === promise)
        failedSaves.delete(worktreeKey);
      if (hasUserChanges) {
        useStandaloneChatStore
          .getState()
          .markWorkEntryCustomized(projectId, worktreeId);
      }
      if (inFlightSaves.get(worktreeKey) === promise)
        inFlightSaves.delete(worktreeKey);
    },
    () => {
      dropWorktreeLayoutReadAhead(worktreeKey);
      if (inFlightSaves.get(worktreeKey) === promise) {
        inFlightSaves.delete(worktreeKey);
        failedSaves.add(worktreeKey);
        ensureDefaultTemplateRetryListener();
      }
    },
  );
  return promise;
}

export interface ForkWorktreePanelLayoutRequest {
  readonly projectId: string;
  readonly sourceWorktreeId: string;
  readonly destinationWorktreeId: string;
  readonly tabBindings: ReadonlyMap<string, ForkedPanelTabBinding>;
}

export async function forkWorktreePanelLayout({
  projectId,
  sourceWorktreeId,
  destinationWorktreeId,
  tabBindings,
}: ForkWorktreePanelLayoutRequest): Promise<boolean> {
  installSaveSubscription();
  const sourceKey = `${projectId}/${sourceWorktreeId}`;
  const destinationKey = `${projectId}/${destinationWorktreeId}`;
  let source: unknown = snapshotLiveWorktreePanelLayout(sourceKey);
  if (source === null) {
    try {
      source = (
        await window.api.panelLayout.loadWorktreeLayout({
          projectId,
          worktreeId: sourceWorktreeId,
        })
      ).layout;
    } catch {
      return false;
    }
  }

  const layout = forkPanelLayoutForTabs(source, tabBindings, {
    nextAuxWindowId: () => {
      const id =
        typeof crypto !== 'undefined' && 'randomUUID' in crypto
          ? crypto.randomUUID()
          : Math.random().toString(36).slice(2);
      return `aux-${id}`;
    },
  });
  if (layout === null) return false;

  cancelPendingSave(destinationKey);
  clearPendingLayoutReadVerification(destinationKey);
  usePanelWindowsStore.getState().disposeWorktreeAuxWindows(destinationKey);
  usePanelLayoutStore.getState().disposeLayout(destinationKey);
  hydratedKeys.delete(destinationKey);
  dropWorktreeLayoutReadAhead(destinationKey);
  try {
    await window.api.panelLayout.saveWorktreeLayout({
      projectId,
      worktreeId: destinationWorktreeId,
      layout,
    });
  } finally {
    dropWorktreeLayoutReadAhead(destinationKey);
  }
  return true;
}

function scheduleSave(worktreeKey: string): void {
  if (isAuxPanelLayoutKey(worktreeKey)) {
    return;
  }
  if (
    suspendedKeys.has(worktreeKey) ||
    pendingLayoutReadVerifications.has(worktreeKey) ||
    (pendingDefaultTemplateRetries.has(worktreeKey) &&
      !customizedKeys.has(worktreeKey))
  ) {
    return;
  }
  cancelPendingSave(worktreeKey);
  pendingSaves.set(
    worktreeKey,
    setTimeout((): void => {
      pendingSaves.delete(worktreeKey);
      void saveNow(worktreeKey).catch(() => undefined);
    }, SAVE_DEBOUNCE_MS),
  );
}

export function schedulePanelLayoutSave(
  worktreeKey: string,
  options: { userInitiated?: boolean } = {},
): void {
  if (!hydratedKeys.has(worktreeKey)) {
    return;
  }
  if (options.userInitiated !== false) markWorktreeCustomized(worktreeKey);
  scheduleSave(worktreeKey);
}

export function suspendPanelLayoutPersistence(worktreeKey: string): void {
  suspendedKeys.add(worktreeKey);
  cancelPendingSave(worktreeKey);
}

export function resumePanelLayoutPersistence(worktreeKey: string): void {
  if (!suspendedKeys.delete(worktreeKey)) {
    return;
  }
  if (hydratedKeys.has(worktreeKey)) {
    scheduleSave(worktreeKey);
  }
}

export function expandActivityRailFromContent(
  worktreeKey: string,
  groupId: string,
): boolean {
  if (!hydratedKeys.has(worktreeKey) || suspendedKeys.has(worktreeKey)) {
    return false;
  }
  const layout = usePanelLayoutStore.getState().layouts[worktreeKey];
  if (layout === undefined || layout.maximizedGroupId !== null) {
    return false;
  }
  if (layout.groups[groupId]?.collapsed?.auto !== true) {
    return false;
  }
  return usePanelLayoutStore
    .getState()
    .expandGroup(worktreeKey, groupId, { focus: false });
}

export function isPanelLayoutPersistenceSuspended(
  worktreeKey: string,
): boolean {
  return suspendedKeys.has(worktreeKey);
}

export interface AuxWindowBoundsWatcher {
  readonly check: () => void;
}

export function createAuxWindowBoundsWatcher(
  childWindow: AuxWindowBoundsSource,
  worktreeKey: string,
): AuxWindowBoundsWatcher {
  let lastBounds = readAuxWindowBounds(childWindow);
  return {
    check: (): void => {
      const bounds = readAuxWindowBounds(childWindow);
      if (bounds === null) {
        return;
      }
      if (
        lastBounds !== null &&
        bounds.x === lastBounds.x &&
        bounds.y === lastBounds.y &&
        bounds.width === lastBounds.width &&
        bounds.height === lastBounds.height
      ) {
        return;
      }
      lastBounds = bounds;
      schedulePanelLayoutSave(worktreeKey);
    },
  };
}

export function flushPendingPanelLayoutSaves(): void {
  for (const worktreeKey of Array.from(pendingSaves.keys())) {
    cancelPendingSave(worktreeKey);
    if (
      pendingLayoutReadVerifications.has(worktreeKey) ||
      suspendedKeys.has(worktreeKey)
    ) {
      continue;
    }
    void saveNow(worktreeKey).catch(() => undefined);
  }
}

export interface PanelLayoutFlushOutcome {
  readonly committed: boolean;
}

export async function flushAndAwaitPendingPanelLayoutSaves(): Promise<PanelLayoutFlushOutcome> {
  const writable = (worktreeKey: string): boolean =>
    hydratedKeys.has(worktreeKey) &&
    !suspendedKeys.has(worktreeKey) &&
    !pendingLayoutReadVerifications.has(worktreeKey);
  let allFulfilled = true;
  for (let pass = 0; pass < 3; pass += 1) {
    const saves: Promise<void>[] = [];
    const keysToFlush = new Set<string>([
      ...pendingSaves.keys(),
      ...failedSaves.keys(),
    ]);
    for (const worktreeKey of keysToFlush) {
      cancelPendingSave(worktreeKey);
      if (!writable(worktreeKey)) continue;
      saves.push(saveNow(worktreeKey));
    }
    for (const inFlight of inFlightSaves.values()) {
      saves.push(inFlight);
    }
    const results = await Promise.allSettled(saves);
    if (results.some((result) => result.status === 'rejected'))
      allFulfilled = false;
    if (!Array.from(pendingSaves.keys()).some(writable)) break;
  }
  const unsaved =
    Array.from(failedSaves).some(writable) ||
    Array.from(pendingSaves.keys()).some(writable);
  return { committed: !unsaved && allFulfilled };
}

export async function flushPanelLayoutSavesForProject(
  projectId: string,
): Promise<{ readonly settled: boolean }> {
  let settled = true;
  for (const worktreeKey of pendingLayoutReadVerifications.keys()) {
    if (worktreeKey.startsWith(`${projectId}/`)) {
      settled = false;
    }
  }
  const keysToFlush = new Set<string>([
    ...Array.from(failedSaves).filter((key) => key.startsWith(`${projectId}/`)),
    ...Array.from(pendingSaves.keys()).filter((key) =>
      key.startsWith(`${projectId}/`),
    ),
  ]);
  for (const worktreeKey of keysToFlush) {
    cancelPendingSave(worktreeKey);
    if (
      pendingLayoutReadVerifications.has(worktreeKey) ||
      suspendedKeys.has(worktreeKey) ||
      !hydratedKeys.has(worktreeKey)
    ) {
      if (pendingLayoutReadVerifications.has(worktreeKey)) {
        settled = false;
      }
      continue;
    }
    try {
      await saveNow(worktreeKey);
    } catch (error) {
      reportClientAppError(error);
      settled = false;
    }
  }
  const inFlightForProject = Array.from(inFlightSaves.entries())
    .filter(([key]) => key.startsWith(`${projectId}/`))
    .map(([, promise]) =>
      promise.catch((error: unknown) => {
        reportClientAppError(error);
        settled = false;
      }),
    );
  if (inFlightForProject.length > 0) {
    await Promise.all(inFlightForProject);
  }
  return { settled };
}

export async function flushPanelLayoutSaveForWorktree(
  worktreeKey: string,
): Promise<void> {
  if (failedSaves.delete(worktreeKey) || pendingSaves.has(worktreeKey)) {
    cancelPendingSave(worktreeKey);
    await saveNow(worktreeKey);
    return;
  }
  await inFlightSaves.get(worktreeKey);
}

let flushListenersInstalled = false;

function handleWindowTeardown(): void {
  flushPendingPanelLayoutSaves();
}

function installFlushOnTeardown(): void {
  if (flushListenersInstalled || typeof window === 'undefined') {
    return;
  }
  flushListenersInstalled = true;
  window.addEventListener('pagehide', handleWindowTeardown);
  window.addEventListener('beforeunload', handleWindowTeardown);
  window.__canopyFlushPanelLayoutsBeforeQuit =
    (): Promise<PanelLayoutFlushOutcome> =>
      flushAndAwaitPendingPanelLayoutSaves();
  window.__canopyWaitForChatChangesBeforeQuit = waitForInFlightChatCommands;
}

function handleLayoutsChanged(
  layouts: Record<string, WorktreePanelLayout>,
): void {
  const previous = previousLayouts;
  previousLayouts = layouts;

  const keysToSave = new Set<string>();

  for (const layoutKey of Object.keys(previous)) {
    if (layouts[layoutKey] === undefined) {
      dropWorktreeLayoutReadAhead(layoutKey);
    }
  }

  for (const worktreeKey of Array.from(pendingLayoutReadVerifications.keys())) {
    const record = layouts[worktreeKey];
    if (record === undefined) {
      clearPendingLayoutReadVerification(worktreeKey);
      continue;
    }
    const pending = pendingLayoutReadVerifications.get(worktreeKey);
    if (
      pending !== undefined &&
      !pending.editedWhilePending &&
      record !== previous[worktreeKey]
    ) {
      if (automaticStructuralRepairKeys.has(worktreeKey)) {
        pendingLayoutReadVerifications.set(worktreeKey, {
          ...pending,
          baseline: captureFallbackLayoutBaseline(worktreeKey),
        });
      } else {
        const before = previous[worktreeKey];
        const fallbackChanged =
          pending.baseline !== null &&
          fallbackGridTopologySignature(
            worktreeKey,
            pending.baseline.baselinePanelIds,
          ) !== pending.baseline.signature;
        const contentChanged =
          before !== undefined &&
          (record.revision !== before.revision ||
            groupContent(record) !== groupContent(before));
        if (
          fallbackChanged ||
          (contentChanged && !automaticSaveKeys.has(worktreeKey))
        ) {
          pendingLayoutReadVerifications.set(worktreeKey, {
            ...pending,
            editedWhilePending: true,
          });
        }
      }
    }
  }

  for (const worktreeKey of Array.from(hydratedKeys)) {
    const record = layouts[worktreeKey];
    if (record === undefined) {
      hydratedKeys.delete(worktreeKey);
      customizedKeys.delete(worktreeKey);
      forgetUnarrangedBotLayout(worktreeKey);
      clearPendingDefaultTemplateRetry(worktreeKey);
      failedSaves.delete(worktreeKey);
      layoutDimensions.delete(worktreeKey);
      inFlightSaves.delete(worktreeKey);
      minimalRevisitRepairs.delete(worktreeKey);
      cancelPendingSave(worktreeKey);
      continue;
    }
    if (record !== previous[worktreeKey]) {
      const before = previous[worktreeKey];
      const expectedFallback = pendingDefaultTemplateRetries.get(worktreeKey);
      const fallbackChanged =
        expectedFallback !== undefined &&
        expectedFallback !== null &&
        !suspendedKeys.has(worktreeKey) &&
        fallbackGridTopologySignature(
          worktreeKey,
          expectedFallback.baselinePanelIds,
        ) !== expectedFallback.signature;
      if (fallbackChanged) {
        markWorktreeCustomized(worktreeKey);
      } else if (
        before &&
        (record.revision !== before.revision ||
          groupContent(record) !== groupContent(before))
      ) {
        if (
          !automaticSaveKeys.has(worktreeKey) &&
          !suspendedKeys.has(worktreeKey)
        ) {
          markWorktreeCustomized(worktreeKey);
          noteBotPanelsArranged(worktreeKey, before, record);
        }
      }
      keysToSave.add(worktreeKey);
    }
  }

  const allKeys = Array.from(
    new Set([...Object.keys(layouts), ...Object.keys(previous)]),
  );
  for (const layoutKey of allKeys) {
    if (!isAuxPanelLayoutKey(layoutKey)) {
      continue;
    }
    if (layouts[layoutKey] === previous[layoutKey]) {
      continue;
    }
    const ownerKey = getAuxPanelLayoutOwnerKey(layoutKey);
    if (ownerKey !== null && pendingLayoutReadVerifications.has(ownerKey)) {
      const pending = pendingLayoutReadVerifications.get(ownerKey);
      if (
        pending !== undefined &&
        !pending.editedWhilePending &&
        !automaticSaveKeys.has(ownerKey)
      ) {
        pendingLayoutReadVerifications.set(ownerKey, {
          ...pending,
          editedWhilePending: true,
        });
      }
    }
    if (ownerKey !== null && hydratedKeys.has(ownerKey)) {
      if (
        !suspendedKeys.has(ownerKey) &&
        (!automaticSaveKeys.has(ownerKey) ||
          pendingDefaultTemplateRetries.has(ownerKey))
      )
        markWorktreeCustomized(ownerKey);
      keysToSave.add(ownerKey);
    }
  }

  for (const worktreeKey of Array.from(keysToSave)) {
    scheduleSave(worktreeKey);
  }
}

function handleLayoutSizeRevisionsChanged(
  layouts: Record<string, WorktreePanelLayout>,
  layoutSizeRevisions: Record<string, number>,
): void {
  const previous = previousLayoutSizeRevisions;
  previousLayoutSizeRevisions = layoutSizeRevisions;

  const keysToSave = new Set<string>();

  for (const worktreeKey of Array.from(pendingLayoutReadVerifications.keys())) {
    const record = layouts[worktreeKey];
    if (record === undefined) {
      clearPendingLayoutReadVerification(worktreeKey);
      continue;
    }
    if (layoutSizeRevisions[worktreeKey] !== previous[worktreeKey]) {
      const pending = pendingLayoutReadVerifications.get(worktreeKey);
      const before = layoutDimensions.get(worktreeKey);
      const grid = record.grid;
      if (
        pending !== undefined &&
        !pending.editedWhilePending &&
        !automaticSaveKeys.has(worktreeKey) &&
        before?.width === grid.width &&
        before.height === grid.height
      ) {
        pendingLayoutReadVerifications.set(worktreeKey, {
          ...pending,
          editedWhilePending: true,
        });
      }
      rememberLayoutDimensions(worktreeKey);
    }
  }

  for (const worktreeKey of Array.from(hydratedKeys)) {
    if (layouts[worktreeKey] === undefined) {
      continue;
    }
    if (layoutSizeRevisions[worktreeKey] !== previous[worktreeKey]) {
      const before = layoutDimensions.get(worktreeKey);
      const grid = layouts[worktreeKey].grid;
      if (before?.width === grid.width && before.height === grid.height) {
        if (!automaticSaveKeys.has(worktreeKey))
          noteBotPanelsResized(worktreeKey);
        if (
          !suspendedKeys.has(worktreeKey) &&
          (!automaticSaveKeys.has(worktreeKey) ||
            pendingDefaultTemplateRetries.has(worktreeKey))
        )
          markWorktreeCustomized(worktreeKey);
      }
      rememberLayoutDimensions(worktreeKey);
      keysToSave.add(worktreeKey);
    }
  }

  const allKeys = Array.from(
    new Set([...Object.keys(layoutSizeRevisions), ...Object.keys(previous)]),
  );
  for (const layoutKey of allKeys) {
    if (!isAuxPanelLayoutKey(layoutKey)) {
      continue;
    }
    if (layoutSizeRevisions[layoutKey] === previous[layoutKey]) {
      continue;
    }
    const ownerKey = getAuxPanelLayoutOwnerKey(layoutKey);
    if (ownerKey !== null && pendingLayoutReadVerifications.has(ownerKey)) {
      const pending = pendingLayoutReadVerifications.get(ownerKey);
      if (
        pending !== undefined &&
        !pending.editedWhilePending &&
        !automaticSaveKeys.has(ownerKey)
      ) {
        pendingLayoutReadVerifications.set(ownerKey, {
          ...pending,
          editedWhilePending: true,
        });
      }
    }
    if (ownerKey !== null && hydratedKeys.has(ownerKey)) {
      if (!automaticSaveKeys.has(ownerKey) && !suspendedKeys.has(ownerKey))
        markWorktreeCustomized(ownerKey);
      keysToSave.add(ownerKey);
    }
  }

  for (const worktreeKey of Array.from(keysToSave)) {
    scheduleSave(worktreeKey);
  }
}

function installSaveSubscription(): void {
  installFlushOnTeardown();
  if (unsubscribe !== null) {
    return;
  }
  previousLayouts = usePanelLayoutStore.getState().layouts;
  previousLayoutSizeRevisions =
    usePanelLayoutStore.getState().layoutSizeRevisions;
  unsubscribe = usePanelLayoutStore.subscribe((state) => {
    if (state.layouts !== previousLayouts) {
      handleLayoutsChanged(state.layouts);
    }
    if (state.layoutSizeRevisions !== previousLayoutSizeRevisions) {
      handleLayoutSizeRevisionsChanged(
        state.layouts,
        state.layoutSizeRevisions,
      );
    }
  });
}

async function loadSavedDefaultTemplate(
  worktreeKey: string,
): Promise<SerializablePanelLayoutFile | null> {
  const response = await window.api.panelLayout.loadDefaultLayout({
    surface: panelSurfaceForWorktreeKey(worktreeKey),
  });
  return readLayoutTemplate(response.layout);
}

function readLayoutTemplate(raw: unknown): SerializablePanelLayoutFile | null {
  const sanitized = sanitizeRawPlanPanelBindings(raw);
  const migrated = migratePanelLayout(sanitized);
  return migrated === null ? null : pruneInvalidBoundPanelEntries(migrated);
}

function collectSerializedLiveResourcePanels(
  node: ISerializedPanelNode,
  out: ISerializedPanelEntry[],
): void {
  if (node.type === 'leaf') {
    for (const panel of node.panels) {
      if (
        (panel.kind === 'browser' &&
          typeof panel.instance?.browserId === 'string' &&
          panel.instance.browserId.length > 0) ||
        (panel.kind === 'terminal' &&
          typeof panel.instance?.terminalId === 'string' &&
          panel.instance.terminalId.length > 0) ||
        (panel.kind === 'file-diff' &&
          typeof panel.instance?.fileTabId === 'string' &&
          panel.instance.fileTabId.length > 0)
      ) {
        out.push(panel);
      }
    }
    return;
  }
  for (const child of node.children) {
    collectSerializedLiveResourcePanels(child, out);
  }
}

function collectTemplatePanelIdsAndBindings(
  node: ISerializedPanelNode,
  panelIds: Set<string>,
  browserIds: Set<string>,
  terminalIds: Set<string>,
  fileTabIds: Set<string>,
): void {
  if (node.type === 'leaf') {
    for (const panel of node.panels) {
      panelIds.add(panel.panelId);
      if (
        panel.kind === 'browser' &&
        typeof panel.instance?.browserId === 'string'
      ) {
        browserIds.add(panel.instance.browserId);
      }
      if (
        panel.kind === 'terminal' &&
        typeof panel.instance?.terminalId === 'string'
      ) {
        terminalIds.add(panel.instance.terminalId);
      }
      if (
        panel.kind === 'file-diff' &&
        typeof panel.instance?.fileTabId === 'string'
      ) {
        fileTabIds.add(panel.instance.fileTabId);
      }
    }
    return;
  }
  for (const child of node.children) {
    collectTemplatePanelIdsAndBindings(
      child,
      panelIds,
      browserIds,
      terminalIds,
      fileTabIds,
    );
  }
}

function preserveLiveResourcePanelsInTemplate(
  liveLayout: SerializablePanelLayoutFile | null,
  retargeted: SerializablePanelLayoutFile,
): SerializablePanelLayoutFile {
  if (liveLayout === null) {
    return retargeted;
  }
  const livePanels: ISerializedPanelEntry[] = [];
  collectSerializedLiveResourcePanels(liveLayout.grid.root, livePanels);
  if (livePanels.length === 0) {
    return retargeted;
  }
  const existingPanelIds = new Set<string>();
  const existingBrowserIds = new Set<string>();
  const existingTerminalIds = new Set<string>();
  const existingFileTabIds = new Set<string>();
  collectTemplatePanelIdsAndBindings(
    retargeted.grid.root,
    existingPanelIds,
    existingBrowserIds,
    existingTerminalIds,
    existingFileTabIds,
  );
  const missingPanels: ISerializedPanelEntry[] = [];
  for (const panel of livePanels) {
    if (panel.kind === 'browser') {
      const browserId = panel.instance?.browserId;
      if (typeof browserId !== 'string' || existingBrowserIds.has(browserId)) {
        continue;
      }
      existingBrowserIds.add(browserId);
    } else if (panel.kind === 'terminal') {
      const terminalId = panel.instance?.terminalId;
      if (
        typeof terminalId !== 'string' ||
        existingTerminalIds.has(terminalId)
      ) {
        continue;
      }
      existingTerminalIds.add(terminalId);
    } else if (panel.kind === 'file-diff') {
      const fileTabId = panel.instance?.fileTabId;
      if (typeof fileTabId !== 'string' || existingFileTabIds.has(fileTabId)) {
        continue;
      }
      existingFileTabIds.add(fileTabId);
    }
    let panelId = panel.panelId;
    let suffix = 1;
    while (existingPanelIds.has(panelId)) {
      panelId = `${panel.panelId}-${suffix}`;
      suffix += 1;
    }
    existingPanelIds.add(panelId);
    missingPanels.push(
      panelId === panel.panelId ? panel : { ...panel, panelId },
    );
  }
  if (missingPanels.length === 0) {
    return retargeted;
  }
  let inserted = false;
  const attachToLeaf = (
    node: ISerializedPanelNode,
    targetGroupId: string | null,
  ): ISerializedPanelNode => {
    if (node.type === 'leaf') {
      if (
        !inserted &&
        (targetGroupId === null || node.groupId === targetGroupId)
      ) {
        inserted = true;
        const panels = [...node.panels, ...missingPanels];
        return {
          ...node,
          panels,
          activePanelId: node.activePanelId ?? panels[0]?.panelId ?? null,
        };
      }
      return node;
    }
    return {
      ...node,
      children: node.children.map((child) =>
        attachToLeaf(child, targetGroupId),
      ),
    };
  };
  let nextRoot = attachToLeaf(retargeted.grid.root, retargeted.activeGroupId);
  if (!inserted) {
    nextRoot = attachToLeaf(retargeted.grid.root, null);
  }
  return {
    ...retargeted,
    grid: {
      ...retargeted.grid,
      root: nextRoot,
    },
  };
}

function applyLoadedDefaultTemplate(
  worktreeKey: string,
  template: SerializablePanelLayoutFile | null,
  options: { readonly preserveLiveResources?: boolean } = {},
): boolean {
  if (template === null) {
    return false;
  }
  const chatSeed = activeChatTabSeed(worktreeKey);
  const retargeted = retargetTemplateForWorktree(template, chatSeed);
  if (retargeted === null) {
    return false;
  }
  const store = usePanelLayoutStore.getState();
  const file = options.preserveLiveResources
    ? preserveLiveResourcePanelsInTemplate(
        store.serializeLayout(worktreeKey),
        retargeted,
      )
    : retargeted;
  const restored = store.restoreLayout(worktreeKey, file);
  if (restored) placeEarlierChatTabs(worktreeKey);
  return restored;
}

type FirstVisitDefaultTemplateResult =
  | {
      readonly status: 'ok';
      readonly template: SerializablePanelLayoutFile | null;
    }
  | { readonly status: 'failed' };

function isRetryableDefaultTemplateLoadError(error: unknown): boolean {
  if (
    typeof window !== 'undefined' &&
    typeof window.appErrors?.resolveOperationFailure === 'function'
  ) {
    const failure = resolveIpcOperationFailure(error);
    return (
      failure !== undefined &&
      failure.retry.kind !== 'never' &&
      (failure.status === 'unavailable' ||
        failure.status === 'deadline_exceeded')
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return !(
    message.includes('does not support panel layout storage') ||
    message.includes('exceeds the supported') ||
    message.includes('incompatible with the wire schema limits')
  );
}

async function loadSavedDefaultTemplateForFirstVisit(
  worktreeKey: string,
): Promise<FirstVisitDefaultTemplateResult> {
  try {
    return {
      status: 'ok',
      template: await loadSavedDefaultTemplate(worktreeKey),
    };
  } catch (error) {
    if (!isRetryableDefaultTemplateLoadError(error)) {
      return { status: 'ok', template: null };
    }
    return { status: 'failed' };
  }
}

function ensureDefaultTemplateRetryListener(): void {
  if (stopDefaultTemplateRetryListener !== null) return;
  if (
    typeof window === 'undefined' ||
    typeof window.api?.backgroundService?.onStatusChanged !== 'function'
  ) {
    return;
  }
  stopDefaultTemplateRetryListener =
    window.api.backgroundService.onStatusChanged((status) => {
      if (status.state !== 'ok') return;
      defaultTemplateRecoveryOkGeneration += 1;
      for (const key of Array.from(pendingLayoutReadVerifications.keys())) {
        const entry = pendingLayoutReadVerifications.get(key);
        if (entry?.retryable) {
          cancelLayoutReadRetryTimer(key);
          layoutReadRetryAttempts.set(key, 0);
          void retryPendingWorktreeLayoutRead(key);
        }
      }
      for (const key of Array.from(pendingDefaultTemplateRetries.keys())) {
        cancelDefaultTemplateRetryTimer(key);
        defaultTemplateRetryAttempts.set(key, 0);
        void retrySavedDefaultTemplate(key);
      }
      for (const key of Array.from(failedSaves)) {
        if (
          pendingLayoutReadVerifications.has(key) ||
          suspendedKeys.has(key) ||
          !hydratedKeys.has(key) ||
          inFlightSaves.has(key)
        ) {
          continue;
        }
        cancelPendingSave(key);
        void saveNow(key).catch((error: unknown) => {
          reportClientAppError(error);
        });
      }
    });
}

async function retrySavedDefaultTemplate(worktreeKey: string): Promise<void> {
  if (
    !pendingDefaultTemplateRetries.has(worktreeKey) ||
    inFlightDefaultTemplateRetries.has(worktreeKey)
  ) {
    return;
  }
  cancelDefaultTemplateRetryTimer(worktreeKey);
  if (
    customizedKeys.has(worktreeKey) ||
    suspendedKeys.has(worktreeKey) ||
    usePanelLayoutStore.getState().layouts[worktreeKey] === undefined
  ) {
    clearPendingDefaultTemplateRetry(worktreeKey);
    return;
  }
  if (getWorkspaceLayoutMode(worktreeKey) !== 'advanced') {
    return;
  }
  inFlightDefaultTemplateRetries.add(worktreeKey);
  const generation = panelHydrationGeneration(worktreeKey);
  const okGenAtStart = defaultTemplateRecoveryOkGeneration;
  let retryFailed = false;
  let staleGeneration = false;
  try {
    const result = await loadSavedDefaultTemplateForFirstVisit(worktreeKey);
    if (result.status === 'failed') {
      retryFailed = true;
      return;
    }
    if (!isPanelHydrationGenerationCurrent(worktreeKey, generation)) {
      staleGeneration = true;
      return;
    }
    if (
      customizedKeys.has(worktreeKey) ||
      suspendedKeys.has(worktreeKey) ||
      getWorkspaceLayoutMode(worktreeKey) !== 'advanced' ||
      usePanelLayoutStore.getState().layouts[worktreeKey] === undefined ||
      result.template === null
    ) {
      clearPendingDefaultTemplateRetry(worktreeKey);
      return;
    }
    const persistedCheck = await readSavedWorktreeLayout(worktreeKey).then(
      (response) => ({ ok: true as const, layout: response.layout }),
      (error: unknown) => {
        reportClientAppError(error);
        return { ok: false as const };
      },
    );
    if (!persistedCheck.ok) {
      retryFailed = true;
      return;
    }
    if (!isPanelHydrationGenerationCurrent(worktreeKey, generation)) {
      staleGeneration = true;
      return;
    }
    const expectedFallback = pendingDefaultTemplateRetries.get(worktreeKey);
    clearPendingDefaultTemplateRetry(worktreeKey);
    if (
      persistedCheck.layout !== null ||
      customizedKeys.has(worktreeKey) ||
      suspendedKeys.has(worktreeKey) ||
      getWorkspaceLayoutMode(worktreeKey) !== 'advanced' ||
      usePanelLayoutStore.getState().layouts[worktreeKey] === undefined ||
      expectedFallback === undefined ||
      expectedFallback === null ||
      fallbackGridTopologySignature(
        worktreeKey,
        expectedFallback.baselinePanelIds,
      ) !== expectedFallback.signature
    ) {
      return;
    }
    suspendedKeys.add(worktreeKey);
    try {
      await withAutomaticLayoutChanges(worktreeKey, () => {
        if (
          applyLoadedDefaultTemplate(worktreeKey, result.template, {
            preserveLiveResources: true,
          })
        ) {
          closeRetiredActivityPanels(worktreeKey);
          removeScopeUnavailablePanels(worktreeKey);
          rememberLayoutDimensions(worktreeKey);
        }
        return Promise.resolve();
      });
    } finally {
      suspendedKeys.delete(worktreeKey);
    }
  } finally {
    inFlightDefaultTemplateRetries.delete(worktreeKey);
    const pendingEntry = pendingDefaultTemplateRetries.get(worktreeKey);
    if (
      (retryFailed || staleGeneration) &&
      pendingEntry !== undefined &&
      pendingEntry !== null
    ) {
      if (
        staleGeneration ||
        defaultTemplateRecoveryOkGeneration !== okGenAtStart
      ) {
        defaultTemplateRetryAttempts.set(worktreeKey, 0);
        void retrySavedDefaultTemplate(worktreeKey);
      } else {
        scheduleDefaultTemplateRetry(
          worktreeKey,
          !isPanelHydrationGenerationCurrent(worktreeKey, generation),
        );
      }
    }
  }
}

function hasPendingProvisionalEdit(worktreeKey: string): boolean {
  const pending = pendingLayoutReadVerifications.get(worktreeKey);
  if (pending === undefined) return false;
  if (pending.editedWhilePending) return true;
  if (
    pending.baseline !== null &&
    fallbackGridTopologySignature(
      worktreeKey,
      pending.baseline.baselinePanelIds,
    ) !== pending.baseline.signature
  ) {
    return true;
  }
  return false;
}

function restoreProvisionalChats(
  worktreeKey: string,
  provisional: WorktreePanelLayout,
): void {
  const { projectId } = splitWorktreeKey(worktreeKey);
  if (!usesDesktopChatService(projectId)) return;
  const store = usePanelLayoutStore.getState();
  const restored = store.layouts[worktreeKey];
  const target = pickContentTargetGroupId(restored);
  if (target === null) return;
  const choice = getLayoutChoice(worktreeKey);
  for (const [groupId, group] of Object.entries(provisional.groups)) {
    for (const panel of group.tabs) {
      if (panel.kind !== 'chat' || !panel.instance?.chatTabId) continue;
      const activate =
        panel.instance.chatTabId === choice &&
        groupId === provisional.activeGroupId &&
        panel.panelId === group.activePanelId;
      const existing = findPanelByInstanceKey(
        worktreeKey,
        getPanelInstanceKey(panel),
      );
      if (existing) {
        if (activate && existing.layoutKey === worktreeKey) {
          store.ensureGroupExpanded(worktreeKey, existing.groupId);
          store.selectTab(worktreeKey, existing.groupId, existing.panelId);
        }
        continue;
      }
      const options = {
        instance: panel.instance,
        title: panel.title,
        activate,
      };
      if (
        store.addTab(worktreeKey, target, 'chat', {
          ...options,
          panelId: panel.panelId,
        }) === null
      )
        store.addTab(worktreeKey, target, 'chat', options);
    }
  }
}

async function retryPendingWorktreeLayoutRead(
  worktreeKey: string,
): Promise<void> {
  const pendingAtStart = pendingLayoutReadVerifications.get(worktreeKey);
  if (
    pendingAtStart === undefined ||
    !pendingAtStart.retryable ||
    inFlightLayoutReadRetries.has(worktreeKey)
  ) {
    return;
  }
  cancelLayoutReadRetryTimer(worktreeKey);
  if (usePanelLayoutStore.getState().layouts[worktreeKey] === undefined) {
    clearPendingLayoutReadVerification(worktreeKey);
    return;
  }
  inFlightLayoutReadRetries.add(worktreeKey);
  const generation = panelHydrationGeneration(worktreeKey);
  const okGenAtStart = defaultTemplateRecoveryOkGeneration;
  let retryFailed = false;
  let staleGeneration = false;
  try {
    dropWorktreeLayoutReadAhead(worktreeKey);
    let response: Awaited<ReturnType<typeof readSavedWorktreeLayout>>;
    try {
      response = await readSavedWorktreeLayout(worktreeKey);
    } catch (error) {
      reportClientAppError(error);
      if (!isRetryableDefaultTemplateLoadError(error)) {
        const current = pendingLayoutReadVerifications.get(worktreeKey);
        if (current !== undefined) {
          pendingLayoutReadVerifications.set(worktreeKey, {
            ...current,
            retryable: false,
          });
        }
        return;
      }
      retryFailed = true;
      return;
    }
    if (!isPanelHydrationGenerationCurrent(worktreeKey, generation)) {
      staleGeneration = true;
      return;
    }
    if (usePanelLayoutStore.getState().layouts[worktreeKey] === undefined) {
      clearPendingLayoutReadVerification(worktreeKey);
      return;
    }
    if (
      response.layout === null &&
      (response.fileState === 'corrupt' || response.fileState === 'present')
    ) {
      const current = pendingLayoutReadVerifications.get(worktreeKey);
      if (current !== undefined) {
        pendingLayoutReadVerifications.set(worktreeKey, {
          ...current,
          retryable: false,
        });
      }
      return;
    }
    const mode = getWorkspaceLayoutMode(worktreeKey);
    if (response.layout !== null) {
      let browserMigration: Awaited<
        ReturnType<typeof prepareBrowserPanelMigration>
      > | null = null;
      let migrated: SerializablePanelLayoutFile | null = null;
      let restored = false;
      let poppedOutMergedBack = false;
      let editedWhilePending = false;
      try {
        browserMigration = await prepareBrowserPanelMigration(
          worktreeKey,
          response.layout,
        );
        if (!isPanelHydrationGenerationCurrent(worktreeKey, generation)) {
          staleGeneration = true;
          return;
        }
        if (usePanelLayoutStore.getState().layouts[worktreeKey] === undefined) {
          clearPendingLayoutReadVerification(worktreeKey);
          return;
        }
        const currentMode = getWorkspaceLayoutMode(worktreeKey);
        const sanitized = sanitizeRawPlanPanelBindings(browserMigration.layout);
        migrated = migratePanelLayout(sanitized);
        if (migrated !== null) {
          editedWhilePending = hasPendingProvisionalEdit(worktreeKey);
          migrated = pruneInvalidBoundPanelEntries(migrated);
          if (currentMode === 'minimal') {
            migrated = minimalLayoutOnLoad(worktreeKey, migrated);
          } else {
            migrated = withoutActivityOnlyPopOuts(migrated);
          }
          const before = usePanelLayoutStore.getState();
          const liveBefore = before.serializeLayout(worktreeKey);
          const merged = preserveLiveResourcePanelsInTemplate(
            liveBefore,
            migrated,
          );
          await withAutomaticStructuralRepair(worktreeKey, () => {
            restored = usePanelLayoutStore
              .getState()
              .restoreLayout(worktreeKey, merged);
            if (
              currentMode === 'advanced' &&
              restored &&
              migrated !== null &&
              migrated.poppedOut !== undefined
            ) {
              const windowsStore = usePanelWindowsStore.getState();
              for (const entry of migrated.poppedOut) {
                if (
                  windowsStore.restorePoppedWindow(worktreeKey, entry) ===
                  'merged-back'
                ) {
                  poppedOutMergedBack = true;
                }
              }
            }
            if (restored)
              restoreProvisionalChats(worktreeKey, before.layouts[worktreeKey]);
            return Promise.resolve();
          });
        }
      } catch (error) {
        reportClientAppError(error);
        retryFailed = true;
        return;
      }
      if (migrated === null || !restored) {
        const current = pendingLayoutReadVerifications.get(worktreeKey);
        if (current !== undefined) {
          pendingLayoutReadVerifications.set(worktreeKey, {
            ...current,
            retryable: false,
          });
        }
        return;
      }
      if (
        typeof response.layout !== 'object' ||
        !('hasUserChanges' in response.layout) ||
        response.layout.hasUserChanges !== false
      ) {
        customizedKeys.add(worktreeKey);
      }
      clearPendingLayoutReadVerification(worktreeKey);
      closeRetiredActivityPanels(worktreeKey);
      removeScopeUnavailablePanels(worktreeKey);
      hydratedKeys.add(worktreeKey);
      rememberLayoutDimensions(worktreeKey);
      dropWorktreeLayoutReadAhead(worktreeKey);
      if (browserMigration !== null) {
        await withAutomaticLayoutChanges(worktreeKey, () =>
          browserMigration.finalize('restored').catch((error: unknown) => {
            reportClientAppError(error);
          }),
        );
      }
      if (editedWhilePending && !suspendedKeys.has(worktreeKey)) {
        markWorktreeCustomized(worktreeKey);
        scheduleSave(worktreeKey);
      } else if (poppedOutMergedBack) {
        scheduleSave(worktreeKey);
      }
      if (!customizedKeys.has(worktreeKey))
        noteUnarrangedBotLayout(worktreeKey);
      return;
    }
    let editedWhilePending = hasPendingProvisionalEdit(worktreeKey);
    if (
      !editedWhilePending &&
      mode === 'advanced' &&
      !suspendedKeys.has(worktreeKey)
    ) {
      const savedDefaultResult =
        await loadSavedDefaultTemplateForFirstVisit(worktreeKey);
      if (!isPanelHydrationGenerationCurrent(worktreeKey, generation)) {
        staleGeneration = true;
        return;
      }
      if (usePanelLayoutStore.getState().layouts[worktreeKey] === undefined) {
        clearPendingLayoutReadVerification(worktreeKey);
        return;
      }
      editedWhilePending = hasPendingProvisionalEdit(worktreeKey);
      if (
        !editedWhilePending &&
        !suspendedKeys.has(worktreeKey) &&
        getWorkspaceLayoutMode(worktreeKey) === 'advanced' &&
        savedDefaultResult.status === 'ok' &&
        savedDefaultResult.template !== null
      ) {
        await withAutomaticStructuralRepair(worktreeKey, () => {
          if (
            applyLoadedDefaultTemplate(
              worktreeKey,
              savedDefaultResult.template,
              { preserveLiveResources: true },
            )
          ) {
            closeRetiredActivityPanels(worktreeKey);
            removeScopeUnavailablePanels(worktreeKey);
          }
          return Promise.resolve();
        });
      } else if (
        !editedWhilePending &&
        savedDefaultResult.status === 'failed'
      ) {
        const nextBaseline = captureFallbackLayoutBaseline(worktreeKey);
        if (nextBaseline !== null) {
          pendingDefaultTemplateRetries.set(worktreeKey, nextBaseline);
          scheduleDefaultTemplateRetry(worktreeKey, true);
        }
      }
    }
    clearPendingLayoutReadVerification(worktreeKey);
    hydratedKeys.add(worktreeKey);
    rememberLayoutDimensions(worktreeKey);
    dropWorktreeLayoutReadAhead(worktreeKey);
    if (editedWhilePending && !suspendedKeys.has(worktreeKey)) {
      markWorktreeCustomized(worktreeKey);
      scheduleSave(worktreeKey);
    }
    if (!customizedKeys.has(worktreeKey)) noteUnarrangedBotLayout(worktreeKey);
  } finally {
    inFlightLayoutReadRetries.delete(worktreeKey);
    const pendingEntry = pendingLayoutReadVerifications.get(worktreeKey);
    if (
      (retryFailed || staleGeneration) &&
      pendingEntry !== undefined &&
      pendingEntry.retryable
    ) {
      if (
        staleGeneration ||
        defaultTemplateRecoveryOkGeneration !== okGenAtStart
      ) {
        layoutReadRetryAttempts.set(worktreeKey, 0);
        void retryPendingWorktreeLayoutRead(worktreeKey);
      } else {
        scheduleLayoutReadRetry(
          worktreeKey,
          !isPanelHydrationGenerationCurrent(worktreeKey, generation),
        );
      }
    }
  }
}

async function readSavedWorktreeLayout(
  worktreeKey: string,
): Promise<
  Awaited<ReturnType<typeof window.api.panelLayout.loadWorktreeLayout>>
> {
  const readAhead = savedWorktreeLayoutReadAhead(worktreeKey);
  if (readAhead !== undefined) return readAhead;
  const { projectId, worktreeId } = splitWorktreeKey(worktreeKey);
  return isWebCoreScope(projectId) || isPairedComputerId(projectId)
    ? webCorePanelLayouts.loadLayout({ projectId, worktreeId })
    : window.api.panelLayout.loadWorktreeLayout({ projectId, worktreeId });
}

export function ensureWorktreePanelLayout(worktreeKey: string): Promise<void> {
  installSaveSubscription();
  ensureScopePanelRules();

  const inFlight = ensurePromises.get(worktreeKey);
  if (inFlight !== undefined) {
    return inFlight;
  }

  const generation = panelHydrationGeneration(worktreeKey);
  const promise = (async (): Promise<void> => {
    const firstVisit =
      usePanelLayoutStore.getState().layouts[worktreeKey] === undefined;
    const [modeRead, savedLayoutRead] = await Promise.allSettled([
      useWorkspaceLayoutModeStore.getState().load(worktreeKey),
      firstVisit ? readSavedWorktreeLayout(worktreeKey) : null,
      firstVisit ? readBrowserStateAhead(worktreeKey) : null,
    ]);
    if (modeRead.status === 'rejected') throw modeRead.reason;
    const resolveCurrentMode = (): 'minimal' | 'advanced' =>
      useWorkspaceLayoutModeStore.getState().entries[worktreeKey]?.mode ??
      modeRead.value;
    let mode = resolveCurrentMode();
    if (!isPanelHydrationGenerationCurrent(worktreeKey, generation)) return;
    let terminalsHydratedForMinimal = false;
    const ensureTerminalsHydratedIfMinimal = async (): Promise<boolean> => {
      if (
        mode !== 'minimal' ||
        terminalsHydratedForMinimal ||
        !layoutScopeServesPanelKind(worktreeKey, 'terminal')
      ) {
        return true;
      }
      terminalsHydratedForMinimal = true;
      const { projectId, worktreeId } = splitWorktreeKey(worktreeKey);
      ensureTerminalDrawerExitSubscription();
      await ensureTerminalWorktreeHydrated(projectId, worktreeId).catch(
        () => undefined,
      );
      if (!isPanelHydrationGenerationCurrent(worktreeKey, generation)) {
        return false;
      }
      mode = resolveCurrentMode();
      return true;
    };
    if (!(await ensureTerminalsHydratedIfMinimal())) return;
    if (usePanelLayoutStore.getState().layouts[worktreeKey] !== undefined) {
      if (pendingLayoutReadVerifications.has(worktreeKey)) {
        await retryPendingWorktreeLayoutRead(worktreeKey);
        if (!isPanelHydrationGenerationCurrent(worktreeKey, generation)) return;
        return;
      }
      if (mode === 'minimal') {
        if (!repairMinimalLayoutOnRevisit(worktreeKey)) return;
      } else if (
        pendingDefaultTemplateRetries.has(worktreeKey) &&
        !customizedKeys.has(worktreeKey) &&
        !suspendedKeys.has(worktreeKey)
      ) {
        await retrySavedDefaultTemplate(worktreeKey);
        if (!isPanelHydrationGenerationCurrent(worktreeKey, generation)) return;
      }
      hydratedKeys.add(worktreeKey);
      rememberLayoutDimensions(worktreeKey);
      dropWorktreeLayoutReadAhead(worktreeKey);
      return;
    }
    let restored = false;
    let savedWorktreeLayoutConfirmedAbsent = false;
    let savedLayoutReadFailed = false;
    let savedLayoutReadRetryable = false;
    const okGenAtLayoutReadStart = defaultTemplateRecoveryOkGeneration;
    let poppedOutMergedBack = false;
    let browserMigration: Awaited<
      ReturnType<typeof prepareBrowserPanelMigration>
    > | null = null;
    try {
      let response: Awaited<ReturnType<typeof readSavedWorktreeLayout>>;
      try {
        if (savedLayoutRead.status === 'rejected') {
          throw savedLayoutRead.reason;
        }
        response =
          savedLayoutRead.value ?? (await readSavedWorktreeLayout(worktreeKey));
      } catch (readError) {
        savedLayoutReadFailed = true;
        savedLayoutReadRetryable =
          isRetryableDefaultTemplateLoadError(readError);
        throw readError;
      }
      if (!isPanelHydrationGenerationCurrent(worktreeKey, generation)) return;
      if (
        response.layout === null &&
        (response.fileState === 'corrupt' || response.fileState === 'present')
      ) {
        savedLayoutReadFailed = true;
        savedLayoutReadRetryable = false;
        throw new Error('Unreadable or corrupt persisted panel layout file.');
      }
      savedWorktreeLayoutConfirmedAbsent =
        response.layout === null &&
        response.fileState !== 'corrupt' &&
        response.fileState !== 'present';
      if (
        response.layout !== null &&
        (typeof response.layout !== 'object' ||
          !('hasUserChanges' in response.layout) ||
          response.layout.hasUserChanges !== false)
      ) {
        customizedKeys.add(worktreeKey);
      }
      browserMigration = await prepareBrowserPanelMigration(
        worktreeKey,
        response.layout,
      );
      if (!isPanelHydrationGenerationCurrent(worktreeKey, generation)) return;
      mode = resolveCurrentMode();
      if (!(await ensureTerminalsHydratedIfMinimal())) return;
      const sanitized = sanitizeRawPlanPanelBindings(browserMigration.layout);
      let migrated = migratePanelLayout(sanitized);
      if (migrated !== null) {
        migrated = pruneInvalidBoundPanelEntries(migrated);
        if (mode === 'minimal') {
          migrated = minimalLayoutOnLoad(worktreeKey, migrated);
        } else {
          migrated = withoutActivityOnlyPopOuts(migrated);
        }
        restored = usePanelLayoutStore
          .getState()
          .restoreLayout(worktreeKey, migrated);
        if (
          mode === 'advanced' &&
          restored &&
          migrated.poppedOut !== undefined
        ) {
          const windowsStore = usePanelWindowsStore.getState();
          for (const entry of migrated.poppedOut) {
            if (
              windowsStore.restorePoppedWindow(worktreeKey, entry) ===
              'merged-back'
            ) {
              poppedOutMergedBack = true;
            }
          }
        }
      }
    } catch {
      restored = false;
    }
    let okGenAtTemplateStart = defaultTemplateRecoveryOkGeneration;
    if (!restored) {
      if (!isPanelHydrationGenerationCurrent(worktreeKey, generation)) return;
      mode = resolveCurrentMode();
      ensureDefaultTemplateRetryListener();
      okGenAtTemplateStart = defaultTemplateRecoveryOkGeneration;
      const savedDefaultResult: FirstVisitDefaultTemplateResult =
        mode === 'advanced' && !savedLayoutReadFailed
          ? await loadSavedDefaultTemplateForFirstVisit(worktreeKey)
          : { status: 'ok', template: null };
      if (!isPanelHydrationGenerationCurrent(worktreeKey, generation)) return;
      mode = resolveCurrentMode();
      if (!(await ensureTerminalsHydratedIfMinimal())) return;
      const appliedSavedDefault =
        mode === 'advanced' &&
        savedDefaultResult.status === 'ok' &&
        applyLoadedDefaultTemplate(worktreeKey, savedDefaultResult.template);
      if (!appliedSavedDefault) {
        ensureDefaultWorktreeLayout(worktreeKey);
      }
      if (
        mode === 'advanced' &&
        savedWorktreeLayoutConfirmedAbsent &&
        savedDefaultResult.status === 'failed'
      ) {
        pendingDefaultTemplateRetries.set(worktreeKey, null);
        cancelPendingSave(worktreeKey);
      } else {
        clearPendingDefaultTemplateRetry(worktreeKey);
      }
      if (mode === 'minimal') {
        const current = usePanelLayoutStore
          .getState()
          .serializeLayout(worktreeKey);
        if (current !== null) {
          const seeded = planMinimalLayout(current, [], {
            initial: true,
            ...minimalSidePanelOptions(worktreeKey),
          }).layout;
          usePanelLayoutStore
            .getState()
            .restoreLayout(
              worktreeKey,
              usesSimplifiedMinimalDefaults(worktreeKey)
                ? hideOptionalMinimalRegions(seeded)
                : seeded,
            );
        }
      }
    }
    closeRetiredActivityPanels(worktreeKey);
    removeScopeUnavailablePanels(worktreeKey);
    if (savedLayoutReadFailed) {
      clearPendingDefaultTemplateRetry(worktreeKey);
      cancelPendingSave(worktreeKey);
      const baseline = captureFallbackLayoutBaseline(worktreeKey);
      pendingLayoutReadVerifications.set(worktreeKey, {
        retryable: savedLayoutReadRetryable,
        baseline,
        editedWhilePending: false,
      });
      trackLayoutChoice(worktreeKey);
      ensureDefaultTemplateRetryListener();
      if (savedLayoutReadRetryable) {
        if (defaultTemplateRecoveryOkGeneration !== okGenAtLayoutReadStart) {
          layoutReadRetryAttempts.set(worktreeKey, 0);
          void retryPendingWorktreeLayoutRead(worktreeKey);
        } else {
          scheduleLayoutReadRetry(worktreeKey, true);
        }
      }
      rememberLayoutDimensions(worktreeKey);
      dropWorktreeLayoutReadAhead(worktreeKey);
      void maybeOpenStartPage(worktreeKey, generation, true, (operation) =>
        withAutomaticLayoutChanges(worktreeKey, operation),
      );
      return;
    }
    if (pendingDefaultTemplateRetries.get(worktreeKey) === null) {
      const baseline = captureFallbackLayoutBaseline(worktreeKey);
      if (baseline !== null) {
        pendingDefaultTemplateRetries.set(worktreeKey, baseline);
        if (defaultTemplateRecoveryOkGeneration !== okGenAtTemplateStart) {
          defaultTemplateRetryAttempts.set(worktreeKey, 0);
          void retrySavedDefaultTemplate(worktreeKey);
        } else {
          scheduleDefaultTemplateRetry(worktreeKey, true);
        }
      } else {
        clearPendingDefaultTemplateRetry(worktreeKey);
      }
    }
    if (!customizedKeys.has(worktreeKey)) noteUnarrangedBotLayout(worktreeKey);
    hydratedKeys.add(worktreeKey);
    rememberLayoutDimensions(worktreeKey);
    dropWorktreeLayoutReadAhead(worktreeKey);
    void maybeOpenStartPage(worktreeKey, generation, !restored, (operation) =>
      withAutomaticLayoutChanges(worktreeKey, operation),
    );
    if (browserMigration !== null) {
      await withAutomaticLayoutChanges(worktreeKey, () =>
        browserMigration
          .finalize(restored ? 'restored' : 'default')
          .catch(() => undefined),
      );
    }
    if (poppedOutMergedBack) {
      scheduleSave(worktreeKey);
    }
  })().finally(() => {
    if (ensurePromises.get(worktreeKey) === promise) {
      ensurePromises.delete(worktreeKey);
    }
  });

  ensurePromises.set(worktreeKey, promise);
  return promise;
}

const POINTED_READ_REUSE_MS = 1000;
const PRESSED_READ_REUSE_MS = 150;

export type WorktreeLayoutReadAheadIntent = 'point' | 'press' | 'activate';

export function readWorktreePanelLayoutAhead(
  worktreeKey: string,
  options: { intent: WorktreeLayoutReadAheadIntent },
): void {
  if (isAuxPanelLayoutKey(worktreeKey)) return;
  const { projectId, worktreeId } = splitWorktreeKey(worktreeKey);
  if (projectId === '' || worktreeId === '' || isWebCoreScope(projectId)) {
    return;
  }
  if (
    usePanelLayoutStore.getState().layouts[worktreeKey] !== undefined ||
    ensurePromises.has(worktreeKey)
  ) {
    return;
  }
  const { intent } = options;
  const read =
    intent === 'activate'
      ? worktreeLayoutReadAheadSettled(worktreeKey)
      : readWorktreeLayoutAhead(
          worktreeKey,
          intent === 'press' ? PRESSED_READ_REUSE_MS : POINTED_READ_REUSE_MS,
        );
  if (intent === 'point') return;
  void Promise.allSettled([
    Promise.resolve().then(() => readBrowserStateAhead(worktreeKey)),
    read?.then((): Promise<void> | undefined => {
      const mode = worktreeModeReadAhead(worktreeKey)?.mode;
      if (
        mode !== 'minimal' ||
        !layoutScopeServesPanelKind(worktreeKey, 'terminal') ||
        usePanelLayoutStore.getState().layouts[worktreeKey] !== undefined
      ) {
        return undefined;
      }
      return ensureTerminalWorktreeHydrated(projectId, worktreeId);
    }),
  ]);
}

export function disposeWorktreePanelHydration(worktreeKey: string): void {
  advancePanelHydrationGeneration(worktreeKey);
  ensurePromises.delete(worktreeKey);
  useWorkspaceLayoutModeStore.getState().dispose(worktreeKey);
}

function collectFamilyResourceBindings(worktreeKey: string): {
  terminals: Set<string>;
  browsers: Set<string>;
} {
  const terminals = new Set<string>();
  const browsers = new Set<string>();
  const layouts = usePanelLayoutStore.getState().layouts;
  for (const [key, layout] of Object.entries(layouts)) {
    if (key !== worktreeKey && getAuxPanelLayoutOwnerKey(key) !== worktreeKey) {
      continue;
    }
    for (const group of Object.values(layout.groups)) {
      for (const tab of group.tabs) {
        if (tab.kind === 'terminal' && tab.instance?.terminalId) {
          terminals.add(tab.instance.terminalId);
        } else if (tab.kind === 'browser' && tab.instance?.browserId) {
          browsers.add(tab.instance.browserId);
        }
      }
    }
  }
  return { terminals, browsers };
}

function snapshotFamilyLayoutState(worktreeKey: string): string {
  const { layouts, layoutSizeRevisions } = usePanelLayoutStore.getState();
  const familyKeys = Object.keys(layouts)
    .filter(
      (key) =>
        key === worktreeKey || getAuxPanelLayoutOwnerKey(key) === worktreeKey,
    )
    .sort();
  return JSON.stringify(
    familyKeys.map((key) => {
      const record = layouts[key];
      return [
        key,
        record?.revision ?? null,
        layoutSizeRevisions[key] ?? null,
        record ? groupContent(record) : null,
      ];
    }),
  );
}

export async function readWorkspaceDefaultId(
  worktreeKey: string,
): Promise<string | null> {
  const template = await loadSavedDefaultTemplate(worktreeKey);
  if (!template || !templateHasChatHost(template)) return null;
  const saved = stableStringify(template);
  try {
    return (
      namedLayoutsFor(worktreeKey).matchDefault(
        (layout) => stableStringify(layout) === saved,
      ) ?? 'saved'
    );
  } catch (error) {
    reportClientAppError(error);
    return 'saved';
  }
}

export async function setWorkspaceDefault(
  worktreeKey: string,
  id: string,
): Promise<boolean> {
  const named = namedLayoutsFor(worktreeKey);
  const template = readLayoutTemplate(named.load(id));
  if (!template || !templateHasChatHost(template)) return false;
  if (!(await saveLayoutTemplateAsDefault(worktreeKey, template))) return false;
  named.rememberDefault(id);
  return true;
}

export async function resetLayoutToDefault(
  worktreeKey: string,
  target: 'default' | 'initial' | 'saved' | { readonly id: string } = 'default',
): Promise<boolean> {
  if (getWorkspaceLayoutMode(worktreeKey) === 'minimal') return false;
  if (usePanelLayoutStore.getState().layouts[worktreeKey] === undefined) {
    return false;
  }
  if (
    suspendedKeys.has(worktreeKey) ||
    pendingLayoutReadVerifications.has(worktreeKey)
  ) {
    return false;
  }
  const generation = panelHydrationGeneration(worktreeKey);
  const familyStateBefore = snapshotFamilyLayoutState(worktreeKey);
  const savedDefaultTemplate =
    typeof target === 'object'
      ? readLayoutTemplate(namedLayoutsFor(worktreeKey).load(target.id))
      : target === 'initial'
        ? null
        : await loadSavedDefaultTemplate(worktreeKey);
  if (
    (target === 'saved' || typeof target === 'object') &&
    (!savedDefaultTemplate || !templateHasChatHost(savedDefaultTemplate))
  )
    return false;
  if (
    !isPanelHydrationGenerationCurrent(worktreeKey, generation) ||
    snapshotFamilyLayoutState(worktreeKey) !== familyStateBefore
  ) {
    return false;
  }
  if (getWorkspaceLayoutMode(worktreeKey) === 'minimal') return false;
  const store = usePanelLayoutStore.getState();
  if (store.layouts[worktreeKey] === undefined) {
    return false;
  }
  if (
    suspendedKeys.has(worktreeKey) ||
    pendingLayoutReadVerifications.has(worktreeKey)
  ) {
    return false;
  }
  cancelPendingSave(worktreeKey);
  dropWorktreeLayoutReadAhead(worktreeKey);
  const boundBefore = collectFamilyResourceBindings(worktreeKey);
  usePanelWindowsStore.getState().disposeWorktreeAuxWindows(worktreeKey);
  store.disposeLayout(worktreeKey);
  hydratedKeys.delete(worktreeKey);
  clearPendingDefaultTemplateRetry(worktreeKey);
  const appliedSavedDefault = applyLoadedDefaultTemplate(
    worktreeKey,
    savedDefaultTemplate,
  );
  if (!appliedSavedDefault) {
    ensureDefaultWorktreeLayout(worktreeKey);
  }
  closeRetiredActivityPanels(worktreeKey);
  hydratedKeys.add(worktreeKey);
  const boundAfter = collectFamilyResourceBindings(worktreeKey);
  const separator = worktreeKey.indexOf('/');
  const projectId = worktreeKey.slice(0, separator);
  const worktreeId = worktreeKey.slice(separator + 1);
  boundBefore.terminals.forEach((terminalId) => {
    if (!boundAfter.terminals.has(terminalId)) {
      closeOmittedTerminalBinding(worktreeKey, terminalId);
    }
  });
  boundBefore.browsers.forEach((browserId) => {
    if (!boundAfter.browsers.has(browserId)) {
      requestBrowserSessionDestruction(projectId, worktreeId, browserId);
    }
  });
  releaseOmittedPipelinePanelUi(worktreeKey);
  scheduleSave(worktreeKey);
  return true;
}
