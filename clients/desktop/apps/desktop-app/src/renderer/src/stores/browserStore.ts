import { create } from 'zustand';
import { BROWSER_PAGE_CLOSED_MESSAGE } from '@canopy/desktop-shared/browser-profile-error';
import type { BrowserProfileSelection } from '@canopy/protocol/browser-profiles';
import type {
  BrowserConsoleEntry,
  BrowserDownloadTransfer,
  BrowserFileChooser,
  BrowserPrintRequest,
  BrowserAuthRequest,
  BrowserHandoff,
  BrowserHandoffEvent,
  BrowserHandoffHydration,
  BrowserJavaScriptDialog,
  BrowserNetworkEntry,
  BrowserRecordingResult,
  BrowserRecordingStep,
  BrowserSearchEngine,
  BrowserSessionSnapshot,
  BrowserThemeMode,
  BrowserTransfer,
  BrowserTransferCommand,
  BrowserTransferCommandResult,
  LoadWorktreeBrowserStateResponse,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import {
  DEFAULT_BROWSER_SEARCH_ENGINE_ID,
  resolveBrowserSearchEngine,
} from '@canopy/desktop-shared/lib/browser-search-engines';
import { isInAppBrowserAvailable } from '@/lib/remote-control/in-app-browser-availability';
import { isWebCoreScope } from '@/lib/chat-authority';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { webCoreUnavailable } from '@/stores/chat/web-core/web-core-chat-backend';

function hasNoLocalBrowser(projectId: string): boolean {
  return isWebCoreScope(projectId) || isPairedComputerId(projectId);
}

const MAX_CONSOLE_ENTRIES = 500;
const MAX_NETWORK_ENTRIES = 1000;
const MAX_RECORDING_STEPS = 1000;
const MAX_TRANSFERS = 100;

export type BrowserInspectorTabId =
  | 'console'
  | 'network'
  | 'recording'
  | 'snapshots'
  | 'files';

export const DEFAULT_BROWSER_INSPECTOR_TAB: BrowserInspectorTabId = 'console';

export interface BrowserScreenshotEntry {
  id: string;
  filename: string;
  attachmentPath?: string;
  dataUrl?: string;
  capturedAt: number;
  attached: boolean;
}

export interface WorktreeBrowserBucket {
  browserOrder: string[];
  activeBrowserId: string | null;
  browsers: Record<string, BrowserSessionSnapshot>;
  live: ReadonlySet<string>;
  hydrated: boolean;
  hydrationError?: string;
}

export interface BrowserHandoffMirror {
  handoff: BrowserHandoff | null;
  revision: number;
}

export type BrowserHandoffEventOutcome =
  | 'requested'
  | 'duplicate'
  | 'released'
  | 'ignored';

export interface OpenBrowserOptions {
  url?: string;
  themeMode?: BrowserThemeMode;
  browserId?: string;
  selection?: BrowserProfileSelection;
}

interface BrowserState {
  localServersOnly: boolean;
  openAppLinksInBuiltInBrowser: boolean;
  useAsSystemDefaultBrowser: boolean;
  searchEngineId: string;
  customSearchEngines: readonly BrowserSearchEngine[];
  browserPreferencesLoaded: boolean;
  worktrees: Record<string, WorktreeBrowserBucket>;
  consoleEntries: Record<string, BrowserConsoleEntry[]>;
  networkEntries: Record<string, BrowserNetworkEntry[]>;
  recordings: Record<string, BrowserRecordingResult>;
  screenshots: Record<string, BrowserScreenshotEntry[]>;
  dialogs: Record<string, BrowserJavaScriptDialog>;
  fileChoosers: Record<string, BrowserFileChooser>;
  printRequests: Record<string, BrowserPrintRequest>;
  authRequests: Record<string, BrowserAuthRequest>;
  inspectorOpen: Record<string, boolean>;
  inspectorTab: Record<string, BrowserInspectorTabId>;
  diagnosticsSeenAt: Record<string, { console?: number; network?: number }>;
  transfers: Record<string, BrowserTransfer[]>;
  blockedDownloads: Record<string, number>;
  downloadToasts: Record<string, BrowserDownloadTransfer>;
  openingBrowserIds: Readonly<Record<string, true>>;
  browserHandoffs: Readonly<Record<string, BrowserHandoffMirror>>;

  hydrateWorktree: (projectId: string, worktreeId: string) => Promise<void>;
  retryHydration: (projectId: string, worktreeId: string) => Promise<void>;
  loadBrowserPreferences: () => Promise<void>;
  setLocalServersOnly: (enabled: boolean) => void;
  setOpenAppLinksInBuiltInBrowser: (enabled: boolean) => void;
  setUseAsSystemDefaultBrowser: (enabled: boolean) => void;
  applySearchPreferences: (
    preferences: Pick<
      PreferencesData,
      'inAppBrowserSearchEngineId' | 'inAppBrowserCustomSearchEngines'
    >,
  ) => void;

  createBrowser: (
    projectId: string,
    worktreeId: string,
    options?: { url?: string; themeMode?: BrowserThemeMode },
  ) => Promise<BrowserSessionSnapshot>;
  openBrowser: (
    projectId: string,
    worktreeId: string,
    options?: OpenBrowserOptions,
  ) => PendingBrowserOpen | null;
  trackExternalBrowserOpen: (target: {
    projectId: string;
    worktreeId: string;
    browserId: string;
    url?: string;
  }) => void;
  settleExternalBrowserOpen: (browserId: string) => void;
  startPendingNavigation: (browserId: string, url: string) => boolean;
  clearPendingNavigation: (browserId: string) => void;
  destroyBrowser: (
    projectId: string,
    worktreeId: string,
    browserId: string,
  ) => Promise<void>;
  setActiveBrowser: (
    projectId: string,
    worktreeId: string,
    browserId: string | null,
  ) => Promise<void>;
  releaseWorktreeViews: (projectId: string, worktreeId: string) => void;
  ensureLiveView: (
    projectId: string,
    worktreeId: string,
    browserId: string,
  ) => Promise<void>;
  reopenLiveView: (
    projectId: string,
    worktreeId: string,
    browserId: string,
    url?: string,
  ) => Promise<boolean>;
  registerBrowserSnapshot: (snapshot: BrowserSessionSnapshot) => void;
  dropBrowserSession: (
    projectId: string,
    worktreeId: string,
    browserId: string,
  ) => void;
  forgetWorktree: (projectId: string, worktreeId: string) => void;
  openUrlFromDevServer: (
    projectId: string,
    worktreeId: string,
    hit: { url: string; label?: string },
  ) => {
    browserId: string;
    createdNewSession: boolean;
    ready: Promise<BrowserSessionSnapshot | null>;
  } | null;

  applySnapshot: (snapshot: BrowserSessionSnapshot) => void;
  appendConsoleEntry: (browserId: string, entry: BrowserConsoleEntry) => void;
  upsertNetworkEntry: (browserId: string, entry: BrowserNetworkEntry) => void;
  appendRecordingStep: (browserId: string, step: BrowserRecordingStep) => void;
  setRecordingState: (browserId: string, recording: boolean) => void;
  setRecordingResult: (
    browserId: string,
    result: BrowserRecordingResult,
  ) => void;
  setDialog: (browserId: string, dialog: BrowserJavaScriptDialog) => void;
  clearDialog: (browserId: string, dialogId?: string) => void;
  setFileChooser: (
    browserId: string,
    chooser: BrowserFileChooser | null,
  ) => void;
  setPrintRequest: (
    browserId: string,
    request: BrowserPrintRequest | null,
  ) => void;
  setAuthRequest: (
    browserId: string,
    request: BrowserAuthRequest | null,
  ) => void;

  clearConsole: (browserId: string) => void;
  clearNetwork: (browserId: string) => void;
  clearRecording: (browserId: string) => void;
  acknowledgeConsoleErrors: (browserId: string) => void;
  acknowledgeNetworkFailures: (browserId: string) => void;

  addScreenshot: (browserId: string, entry: BrowserScreenshotEntry) => void;
  markScreenshotAttached: (browserId: string, screenshotId: string) => void;
  removeScreenshot: (browserId: string, screenshotId: string) => void;

  applyBrowserHandoffEvent: (
    event: BrowserHandoffEvent,
  ) => BrowserHandoffEventOutcome;
  applyBrowserHandoffHydration: (
    projectId: string,
    worktreeId: string,
    hydration: BrowserHandoffHydration,
  ) => void;

  setInspectorOpen: (browserId: string, open: boolean) => void;
  toggleInspector: (browserId: string) => void;
  setInspectorTab: (browserId: string, tab: BrowserInspectorTabId) => void;
  openFilesPanel: (browserId: string) => void;

  hydrateTransfers: (browserId: string) => Promise<void>;
  upsertTransfer: (browserId: string, transfer: BrowserTransfer) => void;
  noteDownloadsBlocked: (browserId: string, blockedCount: number) => void;
  dismissDownloadsBlocked: (browserId: string) => void;
  allowMoreDownloads: (browserId: string) => Promise<void>;
  dismissDownloadToast: (browserId: string, transferId: string) => void;
  runTransferCommand: (
    command: BrowserTransferCommand,
  ) => Promise<BrowserTransferCommandResult>;
}

export interface PendingBrowserOpen {
  browserId: string;
  ready: Promise<BrowserSessionSnapshot | null>;
}

const hydrationPromises = new Map<string, Promise<void>>();

interface PendingOpenRecord {
  cancelled: boolean;
  settled: Promise<void>;
  settle: () => void;
}
const pendingOpens = new Map<string, PendingOpenRecord>();
const requestedSelections = new Map<string, BrowserProfileSelection>();

function newPendingOpenRecord(): PendingOpenRecord {
  let settle = (): void => undefined;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return { cancelled: false, settled, settle };
}

export function isBrowserOpenCancelled(browserId: string): boolean {
  return pendingOpens.get(browserId)?.cancelled === true;
}

function placeholderSnapshot(
  projectId: string,
  worktreeId: string,
  browserId: string,
  url: string,
  themeMode: BrowserThemeMode | undefined,
): BrowserSessionSnapshot {
  const createdAt = Date.now();
  const hasUrl = url.length > 0 && url !== 'about:blank';
  return {
    id: browserId,
    projectId,
    worktreeId,
    createdAt,
    updatedAt: createdAt,
    url,
    title: '',
    status: hasUrl ? 'loading' : 'idle',
    canGoBack: false,
    canGoForward: false,
    loading: hasUrl,
    themeMode: themeMode ?? 'light',
    pickMode: false,
    recording: false,
  };
}

const pendingNavigations = new Map<string, string>();

function isBlankBrowserUrl(url: string): boolean {
  return url.length === 0 || url === 'about:blank';
}

export function pendingBrowserNavigationUrl(
  browserId: string,
): string | undefined {
  return pendingNavigations.get(browserId);
}

function withPendingNavigation(
  snapshot: BrowserSessionSnapshot,
): BrowserSessionSnapshot {
  const url = pendingNavigations.get(snapshot.id);
  if (url === undefined) {
    return snapshot;
  }
  if (
    (snapshot.url === url &&
      (snapshot.loading || snapshot.status !== 'idle')) ||
    (snapshot.status === 'failed' && isBlankBrowserUrl(snapshot.url))
  ) {
    pendingNavigations.delete(snapshot.id);
    return snapshot;
  }
  if (!isBlankBrowserUrl(snapshot.url)) {
    return snapshot;
  }
  return { ...snapshot, url, status: 'loading', loading: true };
}

function withOpening(
  opening: Readonly<Record<string, true>>,
  browserId: string,
  isOpening: boolean,
): Readonly<Record<string, true>> {
  if ((opening[browserId] === true) === isOpening) {
    return opening;
  }
  const next = { ...opening };
  if (isOpening) {
    next[browserId] = true;
  } else {
    delete next[browserId];
  }
  return next;
}
interface ActiveSelectionCoordinator {
  confirmedValue: string | null;
  latestValue: string | null;
  latestOk: boolean;
  latestPending: boolean;
  sequence: number;
  tail: Promise<void>;
}

const activeSelectionCoordinators = new Map<
  string,
  ActiveSelectionCoordinator
>();
const ensureViewPromises = new Map<
  string,
  { epoch: number; promise: Promise<void> }
>();
const liveViewEpochs = new Map<string, number>();
const releaseViewPromises = new Map<string, Promise<void>>();

function activeSelectionCoordinatorFor(
  key: string,
  initialValue: string | null,
): ActiveSelectionCoordinator {
  let coordinator = activeSelectionCoordinators.get(key);
  if (coordinator === undefined) {
    coordinator = {
      confirmedValue: initialValue,
      latestValue: initialValue,
      latestOk: true,
      latestPending: false,
      sequence: 0,
      tail: Promise.resolve(),
    };
    activeSelectionCoordinators.set(key, coordinator);
  }
  return coordinator;
}

function browserSearchPreferences(
  preferences: Pick<
    PreferencesData,
    'inAppBrowserSearchEngineId' | 'inAppBrowserCustomSearchEngines'
  >,
): Pick<BrowserState, 'searchEngineId' | 'customSearchEngines'> {
  return {
    searchEngineId:
      preferences.inAppBrowserSearchEngineId ??
      DEFAULT_BROWSER_SEARCH_ENGINE_ID,
    customSearchEngines: preferences.inAppBrowserCustomSearchEngines ?? [],
  };
}

export function selectActiveSearchEngine(
  state: Pick<BrowserState, 'searchEngineId' | 'customSearchEngines'>,
): BrowserSearchEngine {
  return resolveBrowserSearchEngine(
    state.searchEngineId,
    state.customSearchEngines,
  );
}

function worktreeKey(projectId: string, worktreeId: string): string {
  return `${projectId}/${worktreeId}`;
}

function emptyBucket(): WorktreeBrowserBucket {
  return {
    browserOrder: [],
    activeBrowserId: null,
    browsers: {},
    live: new Set<string>(),
    hydrated: false,
  };
}

function withLive(
  live: ReadonlySet<string>,
  browserId: string,
  isLive: boolean,
): ReadonlySet<string> {
  if (live.has(browserId) === isLive) {
    return live;
  }
  const next = new Set(live);
  if (isLive) {
    next.add(browserId);
  } else {
    next.delete(browserId);
  }
  return next;
}

function inertSnapshot(
  snapshot: BrowserSessionSnapshot,
): BrowserSessionSnapshot {
  return {
    ...snapshot,
    status: 'idle',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    pickMode: false,
    recording: false,
  };
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : fallback;
}

export function findWorktreeKeyForBrowser(
  state: Pick<BrowserState, 'worktrees'>,
  browserId: string,
): string | null {
  for (const [key, bucket] of Object.entries(state.worktrees)) {
    if (bucket.browsers[browserId] !== undefined) {
      return key;
    }
  }
  return null;
}

function ringPush<T>(buffer: T[] | undefined, entry: T, max: number): T[] {
  const next = buffer ? [...buffer, entry] : [entry];
  if (next.length > max) {
    return next.slice(next.length - max);
  }
  return next;
}

function emptyRecording(browserId: string): BrowserRecordingResult {
  return {
    browserId,
    recording: false,
    steps: [],
    playwrightScript: '',
  };
}

function disposeBrowserView(browserId: string): Promise<void> {
  void window.api.browser
    .setVisible({ browserId, visible: false })
    .catch(() => undefined);
  return new Promise((resolve) => {
    setTimeout(() => {
      void window.api.browser
        .disposeLiveView({ browserId })
        .catch(() => undefined)
        .finally(resolve);
    }, 0);
  });
}
function markBrowserOpenFailed(
  key: string,
  browserId: string,
  message: string,
): void {
  pendingNavigations.delete(browserId);
  useBrowserStore.setState((state) => {
    const bucket = state.worktrees[key];
    const snapshot = bucket?.browsers[browserId];
    if (!bucket || snapshot === undefined) {
      return state;
    }
    return {
      worktrees: {
        ...state.worktrees,
        [key]: {
          ...bucket,
          browsers: {
            ...bucket.browsers,
            [browserId]: {
              ...snapshot,
              status: 'failed',
              loading: false,
              lastError: message,
              updatedAt: Date.now(),
            },
          },
          live: withLive(bucket.live, browserId, false),
        },
      },
    };
  });
}

type HydrationRecoveryHandler = (
  projectId: string,
  worktreeId: string,
) => Promise<void>;

let hydrationRecoveryHandler: HydrationRecoveryHandler | null = null;

export function setBrowserHydrationRecoveryHandler(
  handler: HydrationRecoveryHandler | null,
): void {
  hydrationRecoveryHandler = handler;
}

export const useBrowserStore = create<BrowserState>((set, get) => ({
  localServersOnly: false,
  openAppLinksInBuiltInBrowser: true,
  useAsSystemDefaultBrowser: false,
  searchEngineId: DEFAULT_BROWSER_SEARCH_ENGINE_ID,
  customSearchEngines: [],
  browserPreferencesLoaded: false,
  worktrees: {},
  consoleEntries: {},
  networkEntries: {},
  recordings: {},
  screenshots: {},
  dialogs: {},
  fileChoosers: {},
  printRequests: {},
  authRequests: {},
  inspectorOpen: {},
  inspectorTab: {},
  diagnosticsSeenAt: {},
  transfers: {},
  blockedDownloads: {},
  downloadToasts: {},
  openingBrowserIds: {},
  browserHandoffs: {},

  loadBrowserPreferences: async (): Promise<void> => {
    if (get().browserPreferencesLoaded) {
      return;
    }
    try {
      const preferences = await window.api.loadPreferences();
      set({
        localServersOnly: preferences.inAppBrowserLocalServersOnly === true,
        openAppLinksInBuiltInBrowser:
          preferences.openAppLinksInBuiltInBrowser === true,
        useAsSystemDefaultBrowser:
          preferences.useAsSystemDefaultBrowser === true,
        ...browserSearchPreferences(preferences),
        browserPreferencesLoaded: true,
      });
    } catch {
      set({ browserPreferencesLoaded: true });
    }
  },

  setLocalServersOnly: (enabled): void => {
    set({ localServersOnly: enabled, browserPreferencesLoaded: true });
  },

  setOpenAppLinksInBuiltInBrowser: (enabled): void => {
    set({
      openAppLinksInBuiltInBrowser: enabled,
      browserPreferencesLoaded: true,
    });
  },

  setUseAsSystemDefaultBrowser: (enabled): void => {
    set({
      useAsSystemDefaultBrowser: enabled,
      browserPreferencesLoaded: true,
    });
  },

  applySearchPreferences: (preferences): void => {
    set(browserSearchPreferences(preferences));
  },

  hydrateWorktree: async (projectId, worktreeId): Promise<void> => {
    const key = worktreeKey(projectId, worktreeId);
    if (get().worktrees[key] === undefined) {
      activeSelectionCoordinators.delete(key);
    }
    let response: LoadWorktreeBrowserStateResponse;
    try {
      response = hasNoLocalBrowser(projectId)
        ? { status: 'missing', state: null }
        : await window.api.browser.loadWorktreeState({
            projectId,
            worktreeId,
          });
    } catch (error) {
      const message = errorMessage(
        error,
        'Browser state could not be restored.',
      );
      set((state) => {
        const previous = state.worktrees[key];
        if (previous?.hydrated) {
          return state;
        }
        return {
          worktrees: {
            ...state.worktrees,
            [key]: {
              ...(previous ?? emptyBucket()),
              hydrated: false,
              hydrationError: message,
            },
          },
        };
      });
      return;
    }

    if (response.handoffState !== undefined) {
      get().applyBrowserHandoffHydration(
        projectId,
        worktreeId,
        response.handoffState,
      );
    }

    if (response.status === 'rejected') {
      set((state) => {
        const previous = state.worktrees[key];
        if (previous?.hydrated) {
          return state;
        }
        return {
          worktrees: {
            ...state.worktrees,
            [key]: {
              ...(previous ?? emptyBucket()),
              hydrated: false,
              hydrationError: response.error,
            },
          },
        };
      });
      return;
    }

    set((state) => {
      const previous = state.worktrees[key];
      if (previous?.hydrated) {
        return state;
      }
      const persisted = response.state;
      const base = previous ?? emptyBucket();
      if (!persisted) {
        const next: WorktreeBrowserBucket = {
          ...base,
          hydrated: true,
        };
        delete next.hydrationError;
        return { worktrees: { ...state.worktrees, [key]: next } };
      }

      const browsers: Record<string, BrowserSessionSnapshot> = {};
      const browserOrder: string[] = [];
      for (const browserId of persisted.browserOrder) {
        const snapshot = persisted.browsers.find(
          (candidate) => candidate.id === browserId,
        );
        if (snapshot === undefined || browsers[browserId] !== undefined) {
          continue;
        }
        browsers[browserId] = inertSnapshot(snapshot);
        browserOrder.push(browserId);
      }
      for (const snapshot of persisted.browsers) {
        if (browsers[snapshot.id] === undefined) {
          browsers[snapshot.id] = inertSnapshot(snapshot);
          browserOrder.push(snapshot.id);
        }
      }
      for (const browserId of base.browserOrder) {
        const pending = base.browsers[browserId];
        if (pending !== undefined && browsers[browserId] === undefined) {
          browsers[browserId] = pending;
          browserOrder.push(browserId);
        }
      }

      const locallyOpenedActive =
        base.activeBrowserId !== null &&
        pendingOpens.has(base.activeBrowserId) &&
        browsers[base.activeBrowserId] !== undefined
          ? base.activeBrowserId
          : null;
      const activeBrowserId =
        locallyOpenedActive ??
        (persisted.activeBrowserId !== null &&
        browsers[persisted.activeBrowserId] !== undefined
          ? persisted.activeBrowserId
          : base.activeBrowserId !== null &&
              browsers[base.activeBrowserId] !== undefined
            ? base.activeBrowserId
            : null);

      const next: WorktreeBrowserBucket = {
        browserOrder,
        activeBrowserId,
        browsers,
        live: base.live,
        hydrated: true,
        ...(response.status === 'fallback'
          ? { hydrationError: response.error }
          : {}),
      };
      return { worktrees: { ...state.worktrees, [key]: next } };
    });
    const coordinator = activeSelectionCoordinators.get(key);
    if (coordinator !== undefined && !coordinator.latestPending) {
      activeSelectionCoordinators.delete(key);
    }
  },

  retryHydration: async (projectId, worktreeId): Promise<void> => {
    const key = worktreeKey(projectId, worktreeId);
    await get().hydrateWorktree(projectId, worktreeId);
    const bucket = get().worktrees[key];
    if (!bucket?.hydrated) {
      return;
    }
    await hydrationRecoveryHandler?.(projectId, worktreeId);
  },

  createBrowser: async (
    projectId,
    worktreeId,
    options,
  ): Promise<BrowserSessionSnapshot> => {
    if (hasNoLocalBrowser(projectId)) throw webCoreUnavailable('The browser');
    const snapshot = await window.api.browser.create({
      projectId,
      worktreeId,
      ...(options?.url !== undefined && options.url.length > 0
        ? { url: options.url }
        : {}),
      ...(options?.themeMode ? { themeMode: options.themeMode } : {}),
    });
    get().registerBrowserSnapshot(snapshot);
    return snapshot;
  },

  openBrowser: (projectId, worktreeId, options): PendingBrowserOpen | null => {
    if (!isInAppBrowserAvailable() || hasNoLocalBrowser(projectId)) {
      return null;
    }
    const key = worktreeKey(projectId, worktreeId);
    const browserId = options?.browserId ?? crypto.randomUUID();
    const url = options?.url ?? '';
    const record = newPendingOpenRecord();
    pendingOpens.set(browserId, record);
    if (options?.selection)
      requestedSelections.set(browserId, options.selection);
    set((state) => {
      const bucket = state.worktrees[key] ?? emptyBucket();
      return {
        worktrees: {
          ...state.worktrees,
          [key]: {
            ...bucket,
            browserOrder: [...bucket.browserOrder, browserId],
            browsers: {
              ...bucket.browsers,
              [browserId]: placeholderSnapshot(
                projectId,
                worktreeId,
                browserId,
                url,
                options?.themeMode,
              ),
            },
          },
        },
        openingBrowserIds: withOpening(
          state.openingBrowserIds,
          browserId,
          true,
        ),
      };
    });
    const epoch = liveViewEpochs.get(key) ?? 0;
    const tracked = (): BrowserSessionSnapshot | undefined =>
      get().worktrees[key]?.browsers[browserId];

    const ready = (async (): Promise<BrowserSessionSnapshot | null> => {
      await ensureBrowserWorktreeHydrated(projectId, worktreeId).catch(
        () => undefined,
      );
      if (record.cancelled || tracked() === undefined) {
        return null;
      }
      let snapshot: BrowserSessionSnapshot;
      try {
        snapshot = await window.api.browser.create({
          projectId,
          worktreeId,
          browserId,
          ...(url.length > 0 ? { url } : {}),
          ...(options?.themeMode ? { themeMode: options.themeMode } : {}),
          ...(options?.selection ? { selection: options.selection } : {}),
        });
        requestedSelections.delete(browserId);
      } catch (error) {
        if (!record.cancelled) {
          markBrowserOpenFailed(
            key,
            browserId,
            errorMessage(error, 'Browser could not be opened.'),
          );
        }
        return null;
      }
      if (record.cancelled || tracked() === undefined) {
        return null;
      }
      if ((liveViewEpochs.get(key) ?? 0) !== epoch) {
        set((state) => {
          const bucket = state.worktrees[key];
          if (!bucket || bucket.browsers[browserId] === undefined) {
            return state;
          }
          return {
            worktrees: {
              ...state.worktrees,
              [key]: {
                ...bucket,
                browsers: {
                  ...bucket.browsers,
                  [browserId]: inertSnapshot(withPendingNavigation(snapshot)),
                },
                live: withLive(bucket.live, browserId, false),
              },
            },
          };
        });
        await disposeBrowserView(browserId);
        return snapshot;
      }
      get().applySnapshot(snapshot);
      return snapshot;
    })().finally(() => {
      if (pendingOpens.get(browserId) === record) {
        pendingOpens.delete(browserId);
      }
      set((state) => ({
        openingBrowserIds: withOpening(
          state.openingBrowserIds,
          browserId,
          false,
        ),
      }));
      record.settle();
    });
    return { browserId, ready };
  },

  trackExternalBrowserOpen: ({
    projectId,
    worktreeId,
    browserId,
    url,
  }): void => {
    const key = worktreeKey(projectId, worktreeId);
    if (
      pendingOpens.has(browserId) ||
      get().worktrees[key]?.browsers[browserId] !== undefined
    ) {
      return;
    }
    pendingOpens.set(browserId, newPendingOpenRecord());
    set((state) => {
      const bucket = state.worktrees[key] ?? emptyBucket();
      return {
        worktrees: {
          ...state.worktrees,
          [key]: {
            ...bucket,
            browserOrder: [...bucket.browserOrder, browserId],
            browsers: {
              ...bucket.browsers,
              [browserId]: placeholderSnapshot(
                projectId,
                worktreeId,
                browserId,
                url ?? '',
                undefined,
              ),
            },
          },
        },
        openingBrowserIds: withOpening(
          state.openingBrowserIds,
          browserId,
          true,
        ),
      };
    });
  },

  settleExternalBrowserOpen: (browserId): void => {
    const record = pendingOpens.get(browserId);
    if (record === undefined) {
      return;
    }
    pendingOpens.delete(browserId);
    set((state) => ({
      openingBrowserIds: withOpening(state.openingBrowserIds, browserId, false),
    }));
    record.settle();
  },

  startPendingNavigation: (browserId, url): boolean => {
    const key = findWorktreeKeyForBrowser(get(), browserId);
    const bucket = key === null ? undefined : get().worktrees[key];
    const snapshot = bucket?.browsers[browserId];
    if (key === null || !bucket || !snapshot || bucket.live.has(browserId)) {
      return false;
    }
    pendingNavigations.set(browserId, url);
    set((state) => {
      const current = state.worktrees[key];
      const currentSnapshot = current?.browsers[browserId];
      if (!current || currentSnapshot === undefined) {
        return state;
      }
      return {
        worktrees: {
          ...state.worktrees,
          [key]: {
            ...current,
            browsers: {
              ...current.browsers,
              [browserId]: {
                ...currentSnapshot,
                url,
                status: 'loading',
                loading: true,
                lastError: undefined,
                updatedAt: Date.now(),
              },
            },
          },
        },
      };
    });
    return true;
  },

  clearPendingNavigation: (browserId): void => {
    pendingNavigations.delete(browserId);
  },

  destroyBrowser: async (projectId, worktreeId, browserId): Promise<void> => {
    const pendingOpen = pendingOpens.get(browserId);
    if (pendingOpen !== undefined) {
      pendingOpen.cancelled = true;
    }
    requestedSelections.delete(browserId);
    await window.api.browser
      .setVisible({ browserId, visible: false })
      .catch(() => undefined);
    await window.api.browser.destroy({ browserId });
    get().dropBrowserSession(projectId, worktreeId, browserId);
  },

  setActiveBrowser: async (projectId, worktreeId, browserId): Promise<void> => {
    const key = worktreeKey(projectId, worktreeId);
    const bucket = get().worktrees[key];
    if (browserId !== null && bucket?.browsers[browserId] === undefined) {
      return;
    }
    const pendingOpen =
      browserId !== null ? pendingOpens.get(browserId) : undefined;
    if (browserId !== null && pendingOpen !== undefined) {
      set((state) => {
        const current = state.worktrees[key];
        if (!current || current.activeBrowserId === browserId) {
          return state;
        }
        return {
          worktrees: {
            ...state.worktrees,
            [key]: { ...current, activeBrowserId: browserId },
          },
        };
      });
      await pendingOpen.settled;
      const settled = get().worktrees[key];
      if (
        settled?.activeBrowserId === browserId &&
        settled.live.has(browserId) &&
        !pendingOpens.has(browserId)
      ) {
        const coordinator = activeSelectionCoordinatorFor(key, browserId);
        if (
          coordinator.latestValue === browserId &&
          !coordinator.latestPending
        ) {
          coordinator.latestOk = false;
        }
        await get().setActiveBrowser(projectId, worktreeId, browserId);
      }
      return;
    }
    const coordinator = activeSelectionCoordinatorFor(
      key,
      bucket?.activeBrowserId ?? null,
    );
    if (
      coordinator.latestValue === browserId &&
      (bucket?.activeBrowserId ?? null) === browserId
    ) {
      if (coordinator.latestOk) {
        return;
      }
      if (coordinator.latestPending) {
        return coordinator.tail;
      }
    }
    set((state) => {
      const current = state.worktrees[key] ?? emptyBucket();
      if (current.activeBrowserId === browserId && state.worktrees[key]) {
        return state;
      }
      return {
        worktrees: {
          ...state.worktrees,
          [key]: { ...current, activeBrowserId: browserId },
        },
      };
    });
    const sequence = ++coordinator.sequence;
    coordinator.latestValue = browserId;
    coordinator.latestOk = false;
    coordinator.latestPending = true;

    const request = coordinator.tail.then(() =>
      window.api.browser.setActive({ projectId, worktreeId, browserId }),
    );
    const settled = request.then(
      () => {
        coordinator.confirmedValue = browserId;
        if (coordinator.sequence === sequence) {
          coordinator.latestOk = true;
          coordinator.latestPending = false;
        }
      },
      () => {
        if (coordinator.sequence !== sequence) {
          return;
        }
        coordinator.latestOk = false;
        coordinator.latestPending = false;
        const confirmedValue = coordinator.confirmedValue;
        set((state) => {
          const current = state.worktrees[key];
          if (!current || current.activeBrowserId !== browserId) {
            return state;
          }
          const restoredActiveBrowserId =
            confirmedValue === null ||
            current.browsers[confirmedValue] !== undefined
              ? confirmedValue
              : null;
          return {
            worktrees: {
              ...state.worktrees,
              [key]: {
                ...current,
                activeBrowserId: restoredActiveBrowserId,
              },
            },
          };
        });
      },
    );
    coordinator.tail = settled;
    await settled;
  },

  forgetWorktree: (projectId, worktreeId): void => {
    const key = worktreeKey(projectId, worktreeId);
    const bucket = get().worktrees[key];
    if (!bucket) {
      return;
    }
    for (const browserId of Object.keys(bucket.browsers)) {
      get().dropBrowserSession(projectId, worktreeId, browserId);
    }
    set((state) => {
      const worktrees = { ...state.worktrees };
      delete worktrees[key];
      return { worktrees };
    });
    activeSelectionCoordinators.delete(key);
  },

  releaseWorktreeViews: (projectId, worktreeId): void => {
    const key = worktreeKey(projectId, worktreeId);
    const epoch = (liveViewEpochs.get(key) ?? 0) + 1;
    liveViewEpochs.set(key, epoch);

    const bucket = get().worktrees[key];
    if (!bucket) {
      return;
    }
    const browserIds = Object.keys(bucket.browsers);
    if (browserIds.length === 0) {
      return;
    }

    set((state) => {
      const current = state.worktrees[key];
      if (!current) {
        return state;
      }
      return {
        worktrees: {
          ...state.worktrees,
          [key]: {
            ...current,
            live: new Set<string>(),
          },
        },
      };
    });

    const release = Promise.all(
      browserIds.map((browserId) => disposeBrowserView(browserId)),
    ).then(() => {
      if (liveViewEpochs.get(key) !== epoch) {
        return;
      }
      set((state) => {
        const current = state.worktrees[key];
        if (!current) {
          return state;
        }
        const live = new Set(current.live);
        for (const browserId of browserIds) {
          live.delete(browserId);
        }
        if (live.size === current.live.size) {
          return state;
        }
        return {
          worktrees: { ...state.worktrees, [key]: { ...current, live } },
        };
      });
    });
    releaseViewPromises.set(key, release);
    void release.finally(() => {
      if (releaseViewPromises.get(key) === release) {
        releaseViewPromises.delete(key);
      }
    });
  },

  reopenLiveView: async (
    projectId,
    worktreeId,
    browserId,
    url,
  ): Promise<boolean> => {
    const key = worktreeKey(projectId, worktreeId);
    if (
      get().worktrees[key]?.browsers[browserId]?.lastError !==
      BROWSER_PAGE_CLOSED_MESSAGE
    ) {
      await get().ensureLiveView(projectId, worktreeId, browserId);
      return false;
    }
    const joined = ensureViewPromises.has(browserId);
    set((state) => {
      const current = state.worktrees[key];
      if (!current?.live.has(browserId)) return state;
      return {
        worktrees: {
          ...state.worktrees,
          [key]: { ...current, live: withLive(current.live, browserId, false) },
        },
      };
    });
    if (url !== undefined) get().startPendingNavigation(browserId, url);
    await get().ensureLiveView(projectId, worktreeId, browserId);
    if (url !== undefined && pendingBrowserNavigationUrl(browserId) === url)
      get().clearPendingNavigation(browserId);
    return !joined && get().worktrees[key]?.live.has(browserId) === true;
  },

  ensureLiveView: async (projectId, worktreeId, browserId): Promise<void> => {
    const key = worktreeKey(projectId, worktreeId);
    const pendingRelease = releaseViewPromises.get(key);
    if (pendingRelease) {
      await pendingRelease;
    }
    const pendingOpen = pendingOpens.get(browserId);
    if (pendingOpen !== undefined) {
      await pendingOpen.settled;
      return;
    }
    const bucket = get().worktrees[key];
    if (!bucket || bucket.browsers[browserId] === undefined) {
      return;
    }
    if (bucket.live.has(browserId)) {
      return;
    }
    const epoch = liveViewEpochs.get(key) ?? 0;
    const inFlight = ensureViewPromises.get(browserId);
    if (inFlight !== undefined) {
      if (inFlight.epoch === epoch) {
        return inFlight.promise;
      }
      await inFlight.promise;
      return get().ensureLiveView(projectId, worktreeId, browserId);
    }
    const desiredUrl = bucket.browsers[browserId]?.url;
    const themeMode = bucket.browsers[browserId]?.themeMode;
    const requestedSelection = requestedSelections.get(browserId);
    const request = { epoch, promise: Promise.resolve() };
    set((state) => ({
      openingBrowserIds: withOpening(state.openingBrowserIds, browserId, true),
    }));
    request.promise = (async (): Promise<void> => {
      try {
        const snapshot = await window.api.browser.create({
          projectId,
          worktreeId,
          browserId,
          ...(desiredUrl && desiredUrl.length > 0 ? { url: desiredUrl } : {}),
          ...(themeMode ? { themeMode } : {}),
          ...(requestedSelection ? { selection: requestedSelection } : {}),
        });
        requestedSelections.delete(browserId);
        if ((liveViewEpochs.get(key) ?? 0) !== epoch) {
          await disposeBrowserView(browserId);
          return;
        }
        get().applySnapshot(snapshot);
      } catch (error) {
        const message = errorMessage(error, 'Browser failed to load.');
        set((state) => {
          const current = state.worktrees[key];
          const currentSnapshot = current?.browsers[browserId];
          if (!current || currentSnapshot === undefined) {
            return state;
          }
          return {
            worktrees: {
              ...state.worktrees,
              [key]: {
                ...current,
                browsers: {
                  ...current.browsers,
                  [browserId]: {
                    ...currentSnapshot,
                    status: 'failed',
                    loading: false,
                    lastError: message,
                    updatedAt: Date.now(),
                  },
                },
                live: withLive(current.live, browserId, false),
              },
            },
          };
        });
      } finally {
        if (ensureViewPromises.get(browserId) === request) {
          ensureViewPromises.delete(browserId);
          set((state) => ({
            openingBrowserIds: withOpening(
              state.openingBrowserIds,
              browserId,
              false,
            ),
          }));
        }
      }
    })();
    ensureViewPromises.set(browserId, request);
    return request.promise;
  },

  registerBrowserSnapshot: (snapshot): void => {
    set((state) => {
      const key = worktreeKey(snapshot.projectId, snapshot.worktreeId);
      const bucket = state.worktrees[key] ?? emptyBucket();
      const browserOrder = bucket.browserOrder.includes(snapshot.id)
        ? bucket.browserOrder
        : [...bucket.browserOrder, snapshot.id];
      return {
        worktrees: {
          ...state.worktrees,
          [key]: {
            ...bucket,
            browserOrder,
            browsers: { ...bucket.browsers, [snapshot.id]: snapshot },
            live: withLive(bucket.live, snapshot.id, true),
          },
        },
      };
    });
  },

  dropBrowserSession: (projectId, worktreeId, browserId): void => {
    set((state) => {
      const key = worktreeKey(projectId, worktreeId);
      const bucket = state.worktrees[key];
      if (!bucket || bucket.browsers[browserId] === undefined) {
        return state;
      }
      const browsers = { ...bucket.browsers };
      delete browsers[browserId];
      const browserOrder = bucket.browserOrder.filter(
        (candidate) => candidate !== browserId,
      );
      const removedIndex = bucket.browserOrder.indexOf(browserId);
      const replacementActiveBrowserId =
        browserOrder[
          Math.min(
            removedIndex >= 0 ? removedIndex : 0,
            browserOrder.length - 1,
          )
        ] ?? null;
      return {
        worktrees: {
          ...state.worktrees,
          [key]: {
            ...bucket,
            browserOrder,
            activeBrowserId:
              bucket.activeBrowserId === browserId
                ? replacementActiveBrowserId
                : bucket.activeBrowserId,
            browsers,
            live: withLive(bucket.live, browserId, false),
          },
        },
        openingBrowserIds: withOpening(
          state.openingBrowserIds,
          browserId,
          false,
        ),
      };
    });
    const pendingOpen = pendingOpens.get(browserId);
    if (pendingOpen !== undefined) {
      pendingOpen.cancelled = true;
      pendingOpens.delete(browserId);
      pendingOpen.settle();
    }
    requestedSelections.delete(browserId);
    pendingNavigations.delete(browserId);
    discardDiagnostics(browserId);
    discardTransfers(browserId);
  },

  openUrlFromDevServer: (
    projectId,
    worktreeId,
    hit,
  ): {
    browserId: string;
    createdNewSession: boolean;
    ready: Promise<BrowserSessionSnapshot | null>;
  } | null => {
    const opened = get().openBrowser(projectId, worktreeId, { url: hit.url });
    return opened === null ? null : { ...opened, createdNewSession: true };
  },

  applySnapshot: (incoming): void => {
    const snapshot = withPendingNavigation(incoming);
    const current =
      get().worktrees[worktreeKey(snapshot.projectId, snapshot.worktreeId)]
        ?.browsers[snapshot.id];
    if (
      current?.profile &&
      (!snapshot.profile ||
        snapshot.profile.runtimeGeneration < current.profile.runtimeGeneration)
    )
      return;
    if (
      current?.profile &&
      snapshot.profile &&
      snapshot.profile.runtimeGeneration > current.profile.runtimeGeneration
    )
      discardDiagnostics(snapshot.id);
    set((state) => {
      const key = worktreeKey(snapshot.projectId, snapshot.worktreeId);
      const bucket = state.worktrees[key];
      if (!bucket || bucket.browsers[snapshot.id] === undefined) {
        return state;
      }
      return {
        worktrees: {
          ...state.worktrees,
          [key]: {
            ...bucket,
            browsers: { ...bucket.browsers, [snapshot.id]: snapshot },
            live: withLive(bucket.live, snapshot.id, true),
          },
        },
      };
    });
  },

  appendConsoleEntry: (browserId, entry): void => {
    set((state) => {
      const nextEntries = ringPush(
        state.consoleEntries[browserId],
        entry,
        MAX_CONSOLE_ENTRIES,
      );
      const consoleVisible =
        state.inspectorOpen[browserId] === true &&
        (state.inspectorTab[browserId] ?? DEFAULT_BROWSER_INSPECTOR_TAB) ===
          'console';
      const nextSeenAt =
        entry.level === 'error' && consoleVisible
          ? {
              ...state.diagnosticsSeenAt,
              [browserId]: {
                ...state.diagnosticsSeenAt[browserId],
                console: Math.max(
                  state.diagnosticsSeenAt[browserId]?.console ?? 0,
                  entry.timestamp,
                ),
              },
            }
          : state.diagnosticsSeenAt;
      return {
        consoleEntries: {
          ...state.consoleEntries,
          [browserId]: nextEntries,
        },
        diagnosticsSeenAt: nextSeenAt,
      };
    });
  },

  upsertNetworkEntry: (browserId, entry): void => {
    set((state) => {
      const existing = state.networkEntries[browserId] ?? [];
      const index = existing.findIndex(
        (candidate) => candidate.requestId === entry.requestId,
      );
      let next: BrowserNetworkEntry[];
      if (index >= 0) {
        next = [...existing];
        next[index] = { ...existing[index], ...entry };
      } else {
        next = ringPush(existing, entry, MAX_NETWORK_ENTRIES);
      }
      const networkVisible =
        state.inspectorOpen[browserId] === true &&
        state.inspectorTab[browserId] === 'network';
      const nextSeenAt =
        entry.failed === true && networkVisible
          ? {
              ...state.diagnosticsSeenAt,
              [browserId]: {
                ...state.diagnosticsSeenAt[browserId],
                network: Math.max(
                  state.diagnosticsSeenAt[browserId]?.network ?? 0,
                  entry.timestamp,
                ),
              },
            }
          : state.diagnosticsSeenAt;
      return {
        networkEntries: { ...state.networkEntries, [browserId]: next },
        diagnosticsSeenAt: nextSeenAt,
      };
    });
  },

  appendRecordingStep: (browserId, step): void => {
    set((state) => {
      const current = state.recordings[browserId] ?? emptyRecording(browserId);
      const steps = ringPush(current.steps, step, MAX_RECORDING_STEPS);
      return {
        recordings: {
          ...state.recordings,
          [browserId]: { ...current, recording: true, steps },
        },
      };
    });
  },

  setRecordingState: (browserId, recording): void => {
    set((state) => {
      const current = state.recordings[browserId] ?? emptyRecording(browserId);
      return {
        recordings: {
          ...state.recordings,
          [browserId]: { ...current, recording },
        },
      };
    });
  },

  setRecordingResult: (browserId, result): void => {
    set((state) => ({
      recordings: { ...state.recordings, [browserId]: result },
    }));
  },

  setDialog: (browserId, dialog): void => {
    set((state) => ({
      dialogs: { ...state.dialogs, [browserId]: dialog },
    }));
  },

  clearDialog: (browserId, dialogId): void => {
    set((state) => {
      const current = state.dialogs[browserId];
      if (!current || (dialogId !== undefined && current.id !== dialogId)) {
        return state;
      }
      const dialogs = { ...state.dialogs };
      delete dialogs[browserId];
      return { dialogs };
    });
  },

  setAuthRequest: (browserId, request): void => {
    set((state) => {
      if (request) {
        return {
          authRequests: { ...state.authRequests, [browserId]: request },
        };
      }
      if (!state.authRequests[browserId]) return state;
      const authRequests = { ...state.authRequests };
      delete authRequests[browserId];
      return { authRequests };
    });
  },

  setPrintRequest: (browserId, request): void => {
    set((state) => {
      if (request) {
        return {
          printRequests: { ...state.printRequests, [browserId]: request },
        };
      }
      if (!state.printRequests[browserId]) return state;
      const printRequests = { ...state.printRequests };
      delete printRequests[browserId];
      return { printRequests };
    });
  },

  setFileChooser: (browserId, chooser): void => {
    set((state) => {
      if (chooser) {
        return {
          fileChoosers: { ...state.fileChoosers, [browserId]: chooser },
        };
      }
      if (!state.fileChoosers[browserId]) return state;
      const fileChoosers = { ...state.fileChoosers };
      delete fileChoosers[browserId];
      return { fileChoosers };
    });
  },

  clearConsole: (browserId): void => {
    set((state) => {
      if (state.consoleEntries[browserId] === undefined) {
        return state;
      }
      const next = { ...state.consoleEntries };
      delete next[browserId];
      return { consoleEntries: next };
    });
  },

  clearNetwork: (browserId): void => {
    set((state) => {
      if (state.networkEntries[browserId] === undefined) {
        return state;
      }
      const next = { ...state.networkEntries };
      delete next[browserId];
      return { networkEntries: next };
    });
  },

  clearRecording: (browserId): void => {
    set((state) => ({
      recordings: {
        ...state.recordings,
        [browserId]: emptyRecording(browserId),
      },
    }));
    void window.api.browser
      .clearRecording({ browserId })
      .catch(() => undefined);
  },

  acknowledgeConsoleErrors: (browserId): void => {
    set((state) => {
      const latest = latestConsoleErrorTimestamp(state, browserId);
      if (latest === undefined) {
        return state;
      }
      const current = state.diagnosticsSeenAt[browserId];
      if ((current?.console ?? 0) >= latest) {
        return state;
      }
      return {
        diagnosticsSeenAt: {
          ...state.diagnosticsSeenAt,
          [browserId]: { ...current, console: latest },
        },
      };
    });
  },

  acknowledgeNetworkFailures: (browserId): void => {
    set((state) => {
      const latest = latestNetworkFailureTimestamp(state, browserId);
      if (latest === undefined) {
        return state;
      }
      const current = state.diagnosticsSeenAt[browserId];
      if ((current?.network ?? 0) >= latest) {
        return state;
      }
      return {
        diagnosticsSeenAt: {
          ...state.diagnosticsSeenAt,
          [browserId]: { ...current, network: latest },
        },
      };
    });
  },

  addScreenshot: (browserId, entry): void => {
    set((state) => ({
      screenshots: {
        ...state.screenshots,
        [browserId]: [...(state.screenshots[browserId] ?? []), entry],
      },
    }));
  },

  markScreenshotAttached: (browserId, screenshotId): void => {
    set((state) => {
      const entries = state.screenshots[browserId];
      if (!entries) {
        return state;
      }
      return {
        screenshots: {
          ...state.screenshots,
          [browserId]: entries.map((entry) =>
            entry.id === screenshotId ? { ...entry, attached: true } : entry,
          ),
        },
      };
    });
  },

  removeScreenshot: (browserId, screenshotId): void => {
    set((state) => {
      const entries = state.screenshots[browserId];
      if (!entries) {
        return state;
      }
      const nextEntries = entries.filter((entry) => entry.id !== screenshotId);
      const screenshots = { ...state.screenshots };
      if (nextEntries.length > 0) {
        screenshots[browserId] = nextEntries;
      } else {
        delete screenshots[browserId];
      }
      return { screenshots };
    });
  },

  applyBrowserHandoffEvent: (event): BrowserHandoffEventOutcome => {
    const key =
      event.type === 'handoff-requested'
        ? worktreeKey(event.handoff.projectId, event.handoff.worktreeId)
        : worktreeKey(event.projectId, event.worktreeId);
    const current = get().browserHandoffs[key];
    if (current !== undefined && event.revision <= current.revision) {
      return 'ignored';
    }
    const previous = current?.handoff ?? null;
    let outcome: BrowserHandoffEventOutcome;
    let handoff: BrowserHandoff | null;
    if (event.type === 'handoff-requested') {
      outcome =
        previous?.handoffId === event.handoff.handoffId
          ? 'duplicate'
          : 'requested';
      handoff = event.handoff;
    } else if (previous?.handoffId === event.handoffId) {
      outcome = 'released';
      handoff = null;
    } else {
      outcome = 'ignored';
      handoff = previous;
    }
    set((state) => ({
      browserHandoffs: {
        ...state.browserHandoffs,
        [key]: { handoff, revision: event.revision },
      },
    }));
    return outcome;
  },

  applyBrowserHandoffHydration: (projectId, worktreeId, hydration): void => {
    const key = worktreeKey(projectId, worktreeId);
    const current = get().browserHandoffs[key];
    if (current !== undefined && hydration.revision < current.revision) {
      return;
    }
    set((state) => ({
      browserHandoffs: {
        ...state.browserHandoffs,
        [key]: { handoff: hydration.handoff, revision: hydration.revision },
      },
    }));
  },

  setInspectorOpen: (browserId, open): void => {
    set((state) => ({
      inspectorOpen: { ...state.inspectorOpen, [browserId]: open },
    }));
  },

  toggleInspector: (browserId): void => {
    set((state) => ({
      inspectorOpen: {
        ...state.inspectorOpen,
        [browserId]: !state.inspectorOpen[browserId],
      },
    }));
  },

  setInspectorTab: (browserId, tab): void => {
    set((state) => ({
      inspectorTab: { ...state.inspectorTab, [browserId]: tab },
    }));
  },

  openFilesPanel: (browserId): void => {
    set((state) => ({
      inspectorOpen: { ...state.inspectorOpen, [browserId]: true },
      inspectorTab: { ...state.inspectorTab, [browserId]: 'files' },
    }));
  },

  hydrateTransfers: async (browserId): Promise<void> => {
    const requestedAt = transferUpdateSequence;
    const [newest, running, interrupted] = await Promise.all([
      window.api.browser.listTransfers({ browserId, limit: MAX_TRANSFERS }),
      listUnfinishedTransfers(browserId, 'in_progress'),
      listUnfinishedTransfers(browserId, 'interrupted'),
    ]);
    set((state) => {
      const current = state.transfers[browserId] ?? [];
      const byId = new Map(current.map((transfer) => [transfer.id, transfer]));
      for (const listed of [...newest.transfers, ...running, ...interrupted]) {
        const existing = byId.get(listed.id);
        const updatedSince =
          (transferUpdatedAt.get(transferKey(browserId, listed.id)) ?? -1) >=
          requestedAt;
        byId.set(
          listed.id,
          existing && updatedSince ? existing : mergeTransfer(existing, listed),
        );
      }
      return {
        transfers: {
          ...state.transfers,
          [browserId]: orderTransfers(Array.from(byId.values())),
        },
      };
    });
  },

  upsertTransfer: (browserId, transfer): void => {
    transferUpdatedAt.set(
      transferKey(browserId, transfer.id),
      transferUpdateSequence,
    );
    transferUpdateSequence += 1;
    set((state) => {
      const current = state.transfers[browserId] ?? [];
      const existing = current.find((entry) => entry.id === transfer.id);
      const next = mergeTransfer(existing, transfer);
      const completed =
        next.kind === 'download' &&
        next.status === 'complete' &&
        existing?.status !== 'complete';
      return {
        transfers: {
          ...state.transfers,
          [browserId]: orderTransfers([
            next,
            ...current.filter((entry) => entry.id !== transfer.id),
          ]),
        },
        ...(completed
          ? { downloadToasts: { ...state.downloadToasts, [browserId]: next } }
          : {}),
      };
    });
  },

  noteDownloadsBlocked: (browserId, blockedCount): void => {
    set((state) => ({
      blockedDownloads: {
        ...state.blockedDownloads,
        [browserId]: Math.max(
          state.blockedDownloads[browserId] ?? 0,
          blockedCount,
        ),
      },
    }));
  },

  dismissDownloadsBlocked: (browserId): void => {
    set((state) => {
      if (state.blockedDownloads[browserId] === undefined) {
        return state;
      }
      const blockedDownloads = { ...state.blockedDownloads };
      delete blockedDownloads[browserId];
      return { blockedDownloads };
    });
  },

  allowMoreDownloads: async (browserId): Promise<void> => {
    const result = await get().runTransferCommand({
      kind: 'allow_more',
      browserId,
    });
    if (result.ok) {
      get().dismissDownloadsBlocked(browserId);
    }
  },

  dismissDownloadToast: (browserId, transferId): void => {
    set((state) => {
      if (state.downloadToasts[browserId]?.id !== transferId) {
        return state;
      }
      const downloadToasts = { ...state.downloadToasts };
      delete downloadToasts[browserId];
      return { downloadToasts };
    });
  },

  runTransferCommand: async (
    command,
  ): Promise<BrowserTransferCommandResult> => {
    const result = await window.api.browser.transferCommand(command);
    if (result.transfer) {
      get().upsertTransfer(command.browserId, result.transfer);
    }
    return result;
  },
}));

let transferUpdateSequence = 0;
const transferUpdatedAt = new Map<string, number>();

function transferKey(browserId: string, transferId: string): string {
  return `${browserId}\0${transferId}`;
}

const FINAL_TRANSFER_STATUSES: ReadonlySet<BrowserTransfer['status']> = new Set<
  BrowserTransfer['status']
>(['complete', 'cancelled', 'failed', 'attached', 'denied']);

function isFinalTransfer(transfer: BrowserTransfer): boolean {
  return (
    FINAL_TRANSFER_STATUSES.has(transfer.status) ||
    (transfer.status === 'interrupted' &&
      (transfer.kind !== 'download' || transfer.canResume !== true))
  );
}

function mergeTransfer(
  existing: BrowserTransfer | undefined,
  incoming: BrowserTransfer,
): BrowserTransfer {
  if (existing && isFinalTransfer(existing) && !isFinalTransfer(incoming)) {
    return existing;
  }
  return incoming;
}

function orderTransfers(transfers: BrowserTransfer[]): BrowserTransfer[] {
  const sorted = [...transfers].sort((a, b) => b.startedAt - a.startedAt);
  let finishedRoom =
    MAX_TRANSFERS -
    sorted.filter((transfer) => !isFinalTransfer(transfer)).length;
  return sorted.filter((transfer) => {
    if (!isFinalTransfer(transfer)) return true;
    finishedRoom -= 1;
    return finishedRoom >= 0;
  });
}

const MAX_TRANSFER_PAGES = 50;

async function listUnfinishedTransfers(
  browserId: string,
  status: 'in_progress' | 'interrupted',
): Promise<BrowserTransfer[]> {
  const unfinished: BrowserTransfer[] = [];
  let offset = 0;
  for (let page = 0; page < MAX_TRANSFER_PAGES; page += 1) {
    const result = await window.api.browser.listTransfers({
      browserId,
      status,
      offset,
      limit: MAX_TRANSFERS,
    });
    unfinished.push(...result.transfers.filter((t) => !isFinalTransfer(t)));
    offset += result.transfers.length;
    if (result.transfers.length === 0 || offset >= result.total) break;
  }
  return unfinished;
}

function discardTransfers(browserId: string): void {
  Array.from(transferUpdatedAt.keys())
    .filter((key) => key.startsWith(`${browserId}\0`))
    .forEach((key) => transferUpdatedAt.delete(key));
  useBrowserStore.setState((state) => {
    const transfers = { ...state.transfers };
    const blockedDownloads = { ...state.blockedDownloads };
    const downloadToasts = { ...state.downloadToasts };
    delete transfers[browserId];
    delete blockedDownloads[browserId];
    delete downloadToasts[browserId];
    return { transfers, blockedDownloads, downloadToasts };
  });
}

function discardDiagnostics(browserId: string): void {
  useBrowserStore.setState((state) => {
    const consoleEntries = { ...state.consoleEntries };
    const networkEntries = { ...state.networkEntries };
    const recordings = { ...state.recordings };
    const screenshots = { ...state.screenshots };
    const dialogs = { ...state.dialogs };
    const fileChoosers = { ...state.fileChoosers };
    const printRequests = { ...state.printRequests };
    const authRequests = { ...state.authRequests };
    const inspectorOpen = { ...state.inspectorOpen };
    const inspectorTab = { ...state.inspectorTab };
    const diagnosticsSeenAt = { ...state.diagnosticsSeenAt };
    delete consoleEntries[browserId];
    delete networkEntries[browserId];
    delete recordings[browserId];
    delete screenshots[browserId];
    delete dialogs[browserId];
    delete fileChoosers[browserId];
    delete printRequests[browserId];
    delete authRequests[browserId];
    delete inspectorOpen[browserId];
    delete inspectorTab[browserId];
    delete diagnosticsSeenAt[browserId];
    return {
      consoleEntries,
      networkEntries,
      recordings,
      screenshots,
      dialogs,
      fileChoosers,
      printRequests,
      authRequests,
      inspectorOpen,
      inspectorTab,
      diagnosticsSeenAt,
    };
  });
}

function latestConsoleErrorTimestamp(
  state: BrowserState,
  browserId: string,
): number | undefined {
  return state.consoleEntries[browserId]
    ?.filter((entry) => entry.level === 'error')
    .reduce<number | undefined>(
      (latest, entry) =>
        latest === undefined
          ? entry.timestamp
          : Math.max(latest, entry.timestamp),
      undefined,
    );
}

function latestNetworkFailureTimestamp(
  state: BrowserState,
  browserId: string,
): number | undefined {
  return state.networkEntries[browserId]
    ?.filter((entry) => entry.failed === true)
    .reduce<number | undefined>(
      (latest, entry) =>
        latest === undefined
          ? entry.timestamp
          : Math.max(latest, entry.timestamp),
      undefined,
    );
}

export function selectBrowserBucket(
  state: BrowserState,
  projectId: string,
  worktreeId: string,
): WorktreeBrowserBucket | undefined {
  return state.worktrees[worktreeKey(projectId, worktreeId)];
}

export function selectBrowserHandoff(
  state: Pick<BrowserState, 'browserHandoffs'>,
  projectId: string,
  worktreeId: string,
): BrowserHandoff | null {
  return (
    state.browserHandoffs[worktreeKey(projectId, worktreeId)]?.handoff ?? null
  );
}

export function selectBrowserSnapshot(
  state: Pick<BrowserState, 'worktrees'>,
  projectId: string,
  worktreeId: string,
  browserId: string,
): BrowserSessionSnapshot | undefined {
  return state.worktrees[worktreeKey(projectId, worktreeId)]?.browsers[
    browserId
  ];
}

export function useBrowserLoading(browserId: string | undefined): boolean {
  return useBrowserStore((state) => {
    if (browserId === undefined) {
      return false;
    }
    for (const bucket of Object.values(state.worktrees)) {
      const snapshot = bucket.browsers[browserId];
      if (snapshot !== undefined) {
        return (
          snapshot.loading &&
          bucket.live.has(browserId) &&
          state.openingBrowserIds[browserId] !== true
        );
      }
    }
    return false;
  });
}

export function selectConsoleErrorCount(
  state: BrowserState,
  browserId: string,
): number {
  const entries = state.consoleEntries[browserId];
  if (!entries) {
    return 0;
  }
  return entries.filter((entry) => entry.level === 'error').length;
}

export function selectFailedRequestCount(
  state: BrowserState,
  browserId: string,
): number {
  const entries = state.networkEntries[browserId];
  if (!entries) {
    return 0;
  }
  return entries.filter((entry) => entry.failed === true).length;
}

export function selectUnreadConsoleErrorCount(
  state: BrowserState,
  browserId: string,
): number {
  const entries = state.consoleEntries[browserId];
  if (!entries) {
    return 0;
  }
  const seenAt = state.diagnosticsSeenAt[browserId]?.console ?? 0;
  return entries.filter(
    (entry) => entry.level === 'error' && entry.timestamp > seenAt,
  ).length;
}

export function selectUnreadFailedRequestCount(
  state: BrowserState,
  browserId: string,
): number {
  const entries = state.networkEntries[browserId];
  if (!entries) {
    return 0;
  }
  const seenAt = state.diagnosticsSeenAt[browserId]?.network ?? 0;
  return entries.filter(
    (entry) => entry.failed === true && entry.timestamp > seenAt,
  ).length;
}

export function isActiveTransfer(transfer: BrowserTransfer): boolean {
  return !isFinalTransfer(transfer);
}

export function selectActiveTransferCount(
  state: BrowserState,
  browserId: string,
): number {
  return (state.transfers[browserId] ?? []).filter(
    (transfer) => transfer.kind === 'download' && isActiveTransfer(transfer),
  ).length;
}

export function selectUnreadDiagnosticCount(
  state: BrowserState,
  browserId: string,
): number {
  return (
    selectUnreadConsoleErrorCount(state, browserId) +
    selectUnreadFailedRequestCount(state, browserId)
  );
}

export function ensureBrowserWorktreeHydrated(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const key = worktreeKey(projectId, worktreeId);
  const bucket = useBrowserStore.getState().worktrees[key];
  if (bucket?.hydrated) {
    return Promise.resolve();
  }
  const existing = hydrationPromises.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const promise = useBrowserStore
    .getState()
    .hydrateWorktree(projectId, worktreeId)
    .finally(() => {
      hydrationPromises.delete(key);
    });
  hydrationPromises.set(key, promise);
  return promise;
}
