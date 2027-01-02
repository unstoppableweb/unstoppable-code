import { create } from 'zustand';
import {
  ARCHIVED_CONTAINER_CHANGES_MAX_EXPLORABLE_RECORDS,
  type ArchivedContainerKind,
  type ArchivedContainerPullRequestRepoStatus,
  type ArchivedContainerReadChangeDiffResponse,
  type ArchivedContainerRestoreResponse,
  type ArchivedContainerSummary,
  type ArchivedContainerViewerTab,
  type ArchivedContainersChangedEvent,
  type ChangedFileInfo,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isWebCoreScope } from '@/lib/chat-authority';
import {
  hasPromptStashForScope,
  rebindPromptStashScope,
  removePromptStashesForScope,
} from '@/lib/promptStashStorage';

export const EMPTY_ARCHIVED_CONTAINERS: readonly ArchivedContainerSummary[] =
  Object.freeze<ArchivedContainerSummary[]>([]);

export interface ArchivedContainerViewerState {
  workspaceId: string;
  containerId: string;
  tab: ArchivedContainerViewerTab;
  selectedChatId?: string;
  selectedPlanId?: string;
}

export interface OpenArchivedViewerOptions {
  tab?: ArchivedContainerViewerTab;
  chatId?: string;
  planId?: string;
}

export interface ArchivedContainersOverviewState {
  workspaceId: string;
}

export interface PendingArchivedContainer {
  workspaceId: string;
  containerId: string;
  kind: ArchivedContainerKind;
  name: string;
  branchName?: string;
  state: 'deleted' | 'archived';
  startedAt: number;
}

export const EMPTY_PENDING_ARCHIVED_CONTAINERS: readonly PendingArchivedContainer[] =
  Object.freeze<PendingArchivedContainer[]>([]);

const PENDING_ARCHIVED_CONTAINER_MAX_AGE_MS = 15 * 60_000;

export interface EmptyArchivedTrashResult {
  deletedIds: string[];
  failedIds: string[];
  cancelled: boolean;
  remainingIds: string[];
}

export interface EmptyArchivedTrashRun {
  workspaceId: string;
  total: number;
  completed: number;
  cancelRequested: boolean;
}

export interface LoadArchivedContainersOptions {
  trailing?: boolean;
  strict?: boolean;
}

export interface ArchivedOverviewRequestOutcome {
  requestId: string;
  confirmationOpened: boolean;
}

interface E2eArchivedContainersLoadBarrier {
  claimed: boolean;
  reached: Promise<void>;
  resolveReached: () => void;
  release: Promise<void>;
  resolveRelease: () => void;
  completed: Promise<void>;
  resolveCompleted: () => void;
}

interface E2eArchivedContainersTestApi {
  holdNextLoadAfterRead: () => void;
  loadForWorkspace: (workspaceId: string) => void;
  waitForHeldLoad: () => Promise<void>;
  releaseHeldLoad: () => Promise<void>;
  disableChangedRefresh: () => void;
  getListReadCount: () => number;
  getTrailingLoadRequestCount: () => number;
  holdNextEmptyTrashBetweenItems: () => void;
  waitForHeldEmptyTrash: () => Promise<void>;
  releaseHeldEmptyTrash: () => void;
  holdNextPendingRemoval: () => void;
  waitForHeldPendingRemoval: () => Promise<void>;
  releaseHeldPendingRemoval: () => void;
  getPendingContainerCount: (workspaceId: string) => number;
}

interface E2ePendingRemovalBarrier {
  claimed: boolean;
  reached: Promise<void>;
  resolveReached: () => void;
  release: Promise<void>;
  resolveRelease: () => void;
}

let e2ePendingRemovalBarrier: E2ePendingRemovalBarrier | null = null;

export async function awaitPendingRemovalHoldForE2e(): Promise<void> {
  const barrier = e2ePendingRemovalBarrier;
  if (barrier === null || barrier.claimed) return;
  barrier.claimed = true;
  barrier.resolveReached();
  await barrier.release;
  e2ePendingRemovalBarrier = null;
}

declare global {
  interface Window {
    __canopyArchivedContainersTestApi?: E2eArchivedContainersTestApi;
  }
}

export interface ArchivedChangesListState {
  workspaceId: string;
  containerId: string;
  status: 'loading' | 'success' | 'error';
  files: ChangedFileInfo[];
  totalCount: number;
  nextCursor: string | null;
  truncated: boolean;
  loadingMore: boolean;
  loadMoreError: boolean;
  requestId: number;
}

export const ARCHIVED_PULL_REQUEST_STATUS_TTL_MS = 5 * 60_000;

const MAX_TRACKED_PULL_REQUEST_STATUSES = 25;

export interface ArchivedPullRequestStatusEntry {
  status: 'loading' | 'success' | 'error';
  repos: ArchivedContainerPullRequestRepoStatus[];
  fetchedAt: number;
}

export function archivedPullRequestStatusKey(
  workspaceId: string,
  containerId: string,
): string {
  return `${workspaceId}:${containerId}`;
}

interface ArchivedContainersState {
  byWorkspace: Record<string, ArchivedContainerSummary[]>;
  loadedWorkspaces: Record<string, boolean>;
  loadingWorkspaces: Record<string, boolean>;
  viewer: ArchivedContainerViewerState | null;
  overview: ArchivedContainersOverviewState | null;
  changesList: ArchivedChangesListState | null;
  pullRequestStatusByContainer: Record<string, ArchivedPullRequestStatusEntry>;
  restoringContainer: { workspaceId: string; containerId: string } | null;
  emptyTrashRun: EmptyArchivedTrashRun | null;
  emptyTrashConfirmationWorkspaceId: string | null;
  lastArchivedOverviewRequest: ArchivedOverviewRequestOutcome | null;
  pendingByWorkspace: Record<string, PendingArchivedContainer[]>;

  loadForWorkspace: (
    workspaceId: string,
    options?: LoadArchivedContainersOptions,
  ) => Promise<void>;
  openViewer: (
    workspaceId: string,
    containerId: string,
    options?: OpenArchivedViewerOptions,
  ) => void;
  closeViewer: () => void;
  openOverview: (workspaceId: string) => void;
  closeOverview: () => void;
  closeViewerToOverview: () => void;
  emptyTrash: (workspaceId: string) => Promise<EmptyArchivedTrashResult>;
  requestEmptyTrashConfirmation: (workspaceId: string) => void;
  recordArchivedOverviewRequest: (
    outcome: ArchivedOverviewRequestOutcome,
  ) => void;
  dismissEmptyTrashConfirmation: () => void;
  cancelEmptyTrash: () => void;
  registerPendingContainer: (
    pending: Omit<PendingArchivedContainer, 'startedAt'>,
  ) => void;
  clearPendingContainer: (workspaceId: string, containerId: string) => void;
  openChanges: (workspaceId: string, containerId: string) => void;
  loadMoreChanges: () => void;
  retryChanges: () => void;
  resetChanges: () => void;
  readChangeDiff: (
    workspaceId: string,
    containerId: string,
    repoId: string,
    filePath: string,
  ) => Promise<ArchivedContainerReadChangeDiffResponse>;
  ensurePullRequestStatus: (workspaceId: string, containerId: string) => void;
  selectTab: (tab: ArchivedContainerViewerTab) => void;
  selectChat: (chatId: string | undefined) => void;
  selectPlan: (planId: string | undefined) => void;
  restore: (
    workspaceId: string,
    containerId: string,
  ) => Promise<ArchivedContainerRestoreResponse | null>;
  deletePermanently: (
    workspaceId: string,
    containerId: string,
  ) => Promise<boolean>;
  settleDeleted: (
    workspaceId: string,
    containerId: string,
    options?: {
      readonly removeStashes?: boolean;
      readonly restoredToId?: string | null;
    },
  ) => Promise<void>;
  setLocked: (
    workspaceId: string,
    containerId: string,
    locked: boolean,
  ) => Promise<ArchivedContainerSummary | null>;
}

async function containerScopeIsLive(
  workspaceId: string,
  containerId: string,
): Promise<boolean> {
  const [{ useProjectsStore }, { useStandaloneChatStore }, { useChatStore }] =
    await Promise.all([
      import('./projectsStore'),
      import('./standaloneChatStore'),
      import('./chatStore'),
    ]);
  const project = useProjectsStore
    .getState()
    .projects.find((candidate) => candidate.id === workspaceId);
  if (
    project !== undefined &&
    'worktrees' in project &&
    project.worktrees.some((worktree) => worktree.uuid === containerId)
  )
    return true;
  if (
    useStandaloneChatStore
      .getState()
      .workEntries.some((entry) => entry.id === containerId)
  )
    return true;
  return (
    useChatStore.getState().worktreeChats[`${workspaceId}/${containerId}`] !==
    undefined
  );
}

async function readRestoreDestinations(
  workspaceId: string,
  containerId: string,
): Promise<ReadonlyMap<string, string | undefined> | null> {
  if (!hasPromptStashForScope(workspaceId, containerId)) return null;
  try {
    const summaries = await window.api.archivedContainers.list({
      projectId: workspaceId,
    });
    return new Map(
      summaries.map((summary) => [summary.id, summary.restoredTo?.id]),
    );
  } catch (error) {
    reportClientAppError(error);
    return null;
  }
}

async function removeDeletedContainerStashes(
  workspaceId: string,
  containerId: string,
  restoredToId: string | undefined,
): Promise<void> {
  if (
    restoredToId !== undefined &&
    restoredToId !== containerId &&
    !rebindPromptStashScope(workspaceId, containerId, restoredToId)
  )
    return;
  if (await containerScopeIsLive(workspaceId, containerId)) return;
  removePromptStashesForScope(workspaceId, containerId);
}

async function refreshAuthoritativeSidebarData(
  changedWorkspaceIds: readonly string[] = [],
): Promise<void> {
  try {
    const [
      { useProjectsStore },
      { useStandaloneChatStore },
      { usePipelineRunsStore },
    ] = await Promise.all([
      import('./projectsStore'),
      import('./standaloneChatStore'),
      import('./pipelineRunsStore'),
    ]);
    void usePipelineRunsStore
      .getState()
      .refreshGlobalPipelineStatusesKeepingSeen();
    await Promise.all([
      useProjectsStore
        .getState()
        .loadProjects({ silent: true })
        .catch(() => undefined),
      useStandaloneChatStore
        .getState()
        .loadChatProjects()
        .catch(() => undefined),
    ]);
    const standaloneState = useStandaloneChatStore.getState();
    const coworkWorkspaceIds = changedWorkspaceIds.filter((workspaceId) =>
      standaloneState.chatProjects.some(
        (project) => project.id === workspaceId,
      ),
    );
    await Promise.all(
      coworkWorkspaceIds.map((workspaceId) =>
        (standaloneState.activeChatProjectId === workspaceId
          ? standaloneState.refreshWorkEntries(workspaceId)
          : standaloneState.loadSidebarProjectEntries(workspaceId)
        ).catch(() => undefined),
      ),
    );
  } catch {}
}

let changesRequestSeq = 0;

function changedFileKey(file: ChangedFileInfo): string {
  return `${file.repoId ?? ''}\0${file.path}`;
}

async function fetchChangesPage(
  set: (
    updater: (
      state: ArchivedContainersState,
    ) => Partial<ArchivedContainersState>,
  ) => void,
  get: () => ArchivedContainersState,
  requestId: number,
  cursor: string | undefined,
): Promise<void> {
  const issued = get().changesList;
  if (issued === null || issued.requestId !== requestId) {
    return;
  }
  const { workspaceId, containerId } = issued;
  try {
    const response = await window.api.archivedContainers.listChanges({
      projectId: workspaceId,
      containerId,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    set((state) => {
      const current = state.changesList;
      if (current === null || current.requestId !== requestId) {
        return {};
      }
      const seen = new Set(current.files.map(changedFileKey));
      const appended = response.files.filter(
        (file) => !seen.has(changedFileKey(file)),
      );
      const files =
        appended.length > 0 ? [...current.files, ...appended] : current.files;
      const capReached =
        files.length >= ARCHIVED_CONTAINER_CHANGES_MAX_EXPLORABLE_RECORDS;
      return {
        changesList: {
          ...current,
          status: 'success',
          files,
          totalCount: response.totalCount,
          nextCursor: capReached ? null : response.nextCursor,
          truncated: response.truncated,
          loadingMore: false,
          loadMoreError: false,
        },
      };
    });
  } catch {
    set((state) => {
      const current = state.changesList;
      if (current === null || current.requestId !== requestId) {
        return {};
      }
      if (current.status === 'loading') {
        return {
          changesList: { ...current, status: 'error', loadingMore: false },
        };
      }
      return {
        changesList: { ...current, loadingMore: false, loadMoreError: true },
      };
    });
  }
}

function evictStalePullRequestStatuses(
  entries: Record<string, ArchivedPullRequestStatusEntry>,
  keepKey: string,
): Record<string, ArchivedPullRequestStatusEntry> {
  const keys = Object.keys(entries);
  if (
    keys.length + (keepKey in entries ? 0 : 1) <=
    MAX_TRACKED_PULL_REQUEST_STATUSES
  ) {
    return entries;
  }
  const evictable = keys
    .filter((key) => key !== keepKey)
    .sort((left, right) => entries[left].fetchedAt - entries[right].fetchedAt);
  const dropCount =
    keys.length +
    (keepKey in entries ? 0 : 1) -
    MAX_TRACKED_PULL_REQUEST_STATUSES;
  const next: Record<string, ArchivedPullRequestStatusEntry> = { ...entries };
  for (const key of evictable.slice(0, dropCount)) {
    delete next[key];
  }
  return next;
}

interface InFlightWorkspaceLoad {
  raw: Promise<void>;
  settled: Promise<void>;
}

const inFlightWorkspaceLoads = new Map<string, InFlightWorkspaceLoad>();
let e2eArchivedContainersLoadBarrier: E2eArchivedContainersLoadBarrier | null =
  null;

interface E2eEmptyTrashBarrier {
  claimed: boolean;
  reached: Promise<void>;
  resolveReached: () => void;
  release: Promise<void>;
  resolveRelease: () => void;
}
let e2eEmptyTrashBarrier: E2eEmptyTrashBarrier | null = null;

async function waitAtE2eEmptyTrashBarrier(): Promise<void> {
  if (!__CANOPY_E2E__) return;
  const barrier = e2eEmptyTrashBarrier;
  if (!barrier || barrier.claimed) return;
  barrier.claimed = true;
  barrier.resolveReached();
  await barrier.release;
  if (e2eEmptyTrashBarrier === barrier) {
    e2eEmptyTrashBarrier = null;
  }
}
let e2eArchivedContainersListReadCount = 0;
let e2eArchivedContainersTrailingLoadRequestCount = 0;

async function waitAtE2eArchivedContainersLoadBarrier(): Promise<E2eArchivedContainersLoadBarrier | null> {
  if (!__CANOPY_E2E__) return null;
  const barrier = e2eArchivedContainersLoadBarrier;
  if (!barrier || barrier.claimed) return null;
  barrier.claimed = true;
  barrier.resolveReached();
  await barrier.release;
  return barrier;
}

const ARCHIVED_CONTAINER_SUMMARY_FIELDS = [
  'version',
  'id',
  'kind',
  'projectId',
  'name',
  'label',
  'createdAt',
  'archivedAt',
  'retentionDays',
  'expiresAt',
  'lockedAt',
  'chatCount',
  'archivedChatCount',
  'executionCount',
  'branchName',
  'workspaceType',
] as const satisfies readonly (keyof ArchivedContainerSummary)[];

function areArchivedContainerSummariesEqual(
  previous: ArchivedContainerSummary[] | undefined,
  next: ArchivedContainerSummary[],
): boolean {
  if (previous === undefined || previous.length !== next.length) {
    return false;
  }
  return previous.every((previousSummary, index) => {
    const nextSummary = next[index];
    if (nextSummary === undefined) {
      return false;
    }
    const scalarFieldsEqual = ARCHIVED_CONTAINER_SUMMARY_FIELDS.every(
      (key) => previousSummary[key] === nextSummary[key],
    );
    const previousRestoredTo = previousSummary.restoredTo;
    const nextRestoredTo = nextSummary.restoredTo;
    const previousDiskUsage = previousSummary.diskUsage;
    const nextDiskUsage = nextSummary.diskUsage;
    return (
      scalarFieldsEqual &&
      previousRestoredTo?.kind === nextRestoredTo?.kind &&
      previousRestoredTo?.id === nextRestoredTo?.id &&
      previousRestoredTo?.restoredAt === nextRestoredTo?.restoredAt &&
      previousRestoredTo?.createdAt === nextRestoredTo?.createdAt &&
      previousDiskUsage?.totalBytes === nextDiskUsage?.totalBytes &&
      previousDiskUsage?.computedAt === nextDiskUsage?.computedAt
    );
  });
}

export const useArchivedContainersStore = create<ArchivedContainersState>(
  (set, get) => ({
    byWorkspace: {},
    loadedWorkspaces: {},
    loadingWorkspaces: {},
    viewer: null,
    overview: null,
    changesList: null,
    pullRequestStatusByContainer: {},
    restoringContainer: null,
    emptyTrashRun: null,
    emptyTrashConfirmationWorkspaceId: null,
    lastArchivedOverviewRequest: null,
    pendingByWorkspace: {},

    openChanges: (workspaceId, containerId): void => {
      const requestId = ++changesRequestSeq;
      set({
        changesList: {
          workspaceId,
          containerId,
          status: 'loading',
          files: [],
          totalCount: 0,
          nextCursor: null,
          truncated: false,
          loadingMore: false,
          loadMoreError: false,
          requestId,
        },
      });
      void fetchChangesPage(set, get, requestId, undefined);
    },

    loadMoreChanges: (): void => {
      const current = get().changesList;
      if (
        current === null ||
        current.status !== 'success' ||
        current.loadingMore ||
        current.loadMoreError ||
        current.nextCursor === null ||
        current.files.length >=
          ARCHIVED_CONTAINER_CHANGES_MAX_EXPLORABLE_RECORDS
      ) {
        return;
      }
      const requestId = ++changesRequestSeq;
      set({ changesList: { ...current, loadingMore: true, requestId } });
      void fetchChangesPage(set, get, requestId, current.nextCursor);
    },

    retryChanges: (): void => {
      const current = get().changesList;
      if (current === null) {
        return;
      }
      if (current.status === 'error') {
        get().openChanges(current.workspaceId, current.containerId);
        return;
      }
      if (
        current.status === 'success' &&
        current.loadMoreError &&
        current.nextCursor !== null
      ) {
        const requestId = ++changesRequestSeq;
        set({
          changesList: {
            ...current,
            loadingMore: true,
            loadMoreError: false,
            requestId,
          },
        });
        void fetchChangesPage(set, get, requestId, current.nextCursor);
      }
    },

    resetChanges: (): void => {
      changesRequestSeq += 1;
      if (get().changesList !== null) {
        set({ changesList: null });
      }
    },

    readChangeDiff: (
      workspaceId,
      containerId,
      repoId,
      filePath,
    ): Promise<ArchivedContainerReadChangeDiffResponse> =>
      window.api.archivedContainers.readChangeDiff({
        projectId: workspaceId,
        containerId,
        repoId,
        filePath,
      }),

    ensurePullRequestStatus: (workspaceId, containerId): void => {
      const key = archivedPullRequestStatusKey(workspaceId, containerId);
      const existing = get().pullRequestStatusByContainer[key];
      if (existing?.status === 'loading') {
        return;
      }
      if (
        existing?.status === 'success' &&
        Date.now() - existing.fetchedAt < ARCHIVED_PULL_REQUEST_STATUS_TTL_MS
      ) {
        return;
      }
      set((state) => ({
        pullRequestStatusByContainer: {
          ...evictStalePullRequestStatuses(
            state.pullRequestStatusByContainer,
            key,
          ),
          [key]: {
            status: 'loading',
            repos: existing?.repos ?? [],
            fetchedAt: existing?.fetchedAt ?? 0,
          },
        },
      }));
      void window.api.archivedContainers
        .refreshPullRequests({ projectId: workspaceId, containerId })
        .then((response) => {
          set((state) => ({
            pullRequestStatusByContainer: {
              ...state.pullRequestStatusByContainer,
              [key]: {
                status: 'success',
                repos: response.repos,
                fetchedAt: Date.now(),
              },
            },
          }));
        })
        .catch(() => {
          set((state) => {
            const current = state.pullRequestStatusByContainer[key];
            return {
              pullRequestStatusByContainer: {
                ...state.pullRequestStatusByContainer,
                [key]: {
                  status: 'error',
                  repos: current?.repos ?? [],
                  fetchedAt: current?.fetchedAt ?? 0,
                },
              },
            };
          });
        });
    },

    loadForWorkspace: (workspaceId, options): Promise<void> => {
      if (isWebCoreScope(workspaceId)) return Promise.resolve();
      if (__CANOPY_E2E__ && options?.trailing === true) {
        e2eArchivedContainersTrailingLoadRequestCount += 1;
      }
      const existingLoad = inFlightWorkspaceLoads.get(workspaceId);
      if (existingLoad !== undefined) {
        if (options?.trailing === true) {
          return existingLoad.settled.then(() => {
            if (inFlightWorkspaceLoads.get(workspaceId) === existingLoad) {
              inFlightWorkspaceLoads.delete(workspaceId);
            }
            return get().loadForWorkspace(workspaceId, {
              ...(options?.strict === true ? { strict: true } : {}),
            });
          });
        }
        return options?.strict === true
          ? existingLoad.raw
          : existingLoad.settled;
      }

      const rawLoad = (async (): Promise<void> => {
        let heldE2eBarrier: E2eArchivedContainersLoadBarrier | null = null;
        set((state) => {
          if (state.loadingWorkspaces[workspaceId] === true) {
            return state;
          }
          return {
            loadingWorkspaces: {
              ...state.loadingWorkspaces,
              [workspaceId]: true,
            },
          };
        });
        try {
          if (__CANOPY_E2E__) {
            e2eArchivedContainersListReadCount += 1;
          }
          const summaries = await window.api.archivedContainers.list({
            projectId: workspaceId,
          });
          heldE2eBarrier = await waitAtE2eArchivedContainersLoadBarrier();
          set((state) => {
            const previousSummaries = state.byWorkspace[workspaceId];
            if (
              state.loadedWorkspaces[workspaceId] === true &&
              areArchivedContainerSummariesEqual(
                previousSummaries,
                summaries,
              ) &&
              (state.pendingByWorkspace[workspaceId] ?? []).every(
                (entry) =>
                  !summaries.some(
                    (summary) => summary.id === entry.containerId,
                  ) &&
                  Date.now() - entry.startedAt <
                    PENDING_ARCHIVED_CONTAINER_MAX_AGE_MS,
              )
            ) {
              return state;
            }
            const viewer = state.viewer;
            const pinnedByRestore =
              viewer !== null &&
              state.restoringContainer !== null &&
              state.restoringContainer.workspaceId === viewer.workspaceId &&
              state.restoringContainer.containerId === viewer.containerId;
            const viewerStillPresent =
              viewer === null ||
              pinnedByRestore ||
              viewer.workspaceId !== workspaceId ||
              summaries.some((summary) => summary.id === viewer.containerId);
            const now = Date.now();
            const pending = state.pendingByWorkspace[workspaceId];
            const remainingPending = pending?.filter(
              (entry) =>
                !summaries.some(
                  (summary) => summary.id === entry.containerId,
                ) &&
                now - entry.startedAt < PENDING_ARCHIVED_CONTAINER_MAX_AGE_MS,
            );
            const pendingByWorkspace =
              pending === undefined ||
              remainingPending === undefined ||
              remainingPending.length === pending.length
                ? state.pendingByWorkspace
                : remainingPending.length === 0
                  ? Object.fromEntries(
                      Object.entries(state.pendingByWorkspace).filter(
                        ([key]) => key !== workspaceId,
                      ),
                    )
                  : {
                      ...state.pendingByWorkspace,
                      [workspaceId]: remainingPending,
                    };
            return {
              byWorkspace: { ...state.byWorkspace, [workspaceId]: summaries },
              loadedWorkspaces: {
                ...state.loadedWorkspaces,
                [workspaceId]: true,
              },
              pendingByWorkspace,
              viewer: viewerStillPresent ? viewer : null,
            };
          });
        } finally {
          heldE2eBarrier?.resolveCompleted();
          if (e2eArchivedContainersLoadBarrier === heldE2eBarrier) {
            e2eArchivedContainersLoadBarrier = null;
          }
          set((state) => {
            if (state.loadingWorkspaces[workspaceId] !== true) {
              return state;
            }
            const loadingWorkspaces = { ...state.loadingWorkspaces };
            delete loadingWorkspaces[workspaceId];
            return { loadingWorkspaces };
          });
        }
      })();

      const inFlightLoad: InFlightWorkspaceLoad = {
        raw: rawLoad,
        settled: rawLoad.catch(() => undefined),
      };
      inFlightWorkspaceLoads.set(workspaceId, inFlightLoad);
      void inFlightLoad.settled.then(() => {
        if (inFlightWorkspaceLoads.get(workspaceId) === inFlightLoad) {
          inFlightWorkspaceLoads.delete(workspaceId);
        }
      });
      return options?.strict === true ? rawLoad : inFlightLoad.settled;
    },

    openViewer: (workspaceId, containerId, options): void => {
      set({
        viewer: {
          workspaceId,
          containerId,
          tab: options?.tab ?? 'chats',
          selectedChatId: options?.chatId,
          selectedPlanId: options?.planId,
        },
        overview: { workspaceId },
      });
      if (get().loadedWorkspaces[workspaceId] !== true) {
        void get().loadForWorkspace(workspaceId);
      }
    },

    closeViewer: (): void => {
      if (
        get().viewer !== null ||
        get().overview !== null ||
        get().restoringContainer !== null ||
        get().emptyTrashConfirmationWorkspaceId !== null
      ) {
        set({
          viewer: null,
          overview: null,
          restoringContainer: null,
          emptyTrashConfirmationWorkspaceId: null,
        });
        get().resetChanges();
      }
    },

    openOverview: (workspaceId): void => {
      const { viewer, overview } = get();
      if (
        viewer === null &&
        overview !== null &&
        overview.workspaceId === workspaceId
      ) {
        void get().loadForWorkspace(workspaceId);
        return;
      }
      set({
        viewer: null,
        overview: { workspaceId },
        restoringContainer: null,
        emptyTrashConfirmationWorkspaceId: null,
      });
      get().resetChanges();
      void get().loadForWorkspace(workspaceId);
    },

    closeOverview: (): void => {
      if (
        get().viewer !== null ||
        get().overview !== null ||
        get().emptyTrashConfirmationWorkspaceId !== null
      ) {
        set({
          viewer: null,
          overview: null,
          restoringContainer: null,
          emptyTrashConfirmationWorkspaceId: null,
        });
        get().resetChanges();
      }
    },

    closeViewerToOverview: (): void => {
      const viewer = get().viewer;
      if (viewer === null) {
        return;
      }
      set({
        viewer: null,
        restoringContainer: null,
        overview: get().overview ?? { workspaceId: viewer.workspaceId },
      });
      get().resetChanges();
    },

    emptyTrash: async (workspaceId): Promise<EmptyArchivedTrashResult> => {
      set({ emptyTrashConfirmationWorkspaceId: null });
      const deletedItems = (get().byWorkspace[workspaceId] ?? []).filter(
        (entry) => entry.lockedAt === undefined,
      );
      const deletedIds: string[] = [];
      const failedIds: string[] = [];
      let cancelled = false;
      if (get().emptyTrashRun !== null) {
        return {
          deletedIds,
          failedIds,
          cancelled: false,
          remainingIds: deletedItems.map((entry) => entry.id),
        };
      }
      set({
        emptyTrashRun: {
          workspaceId,
          total: deletedItems.length,
          completed: 0,
          cancelRequested: false,
        },
      });
      try {
        for (let index = 0; index < deletedItems.length; index += 1) {
          const entry = deletedItems[index];
          if (index > 0) {
            await waitAtE2eEmptyTrashBarrier();
            if (get().emptyTrashRun?.cancelRequested === true) {
              cancelled = true;
              break;
            }
          }
          try {
            const destinations = await readRestoreDestinations(
              workspaceId,
              entry.id,
            );
            const result = await window.api.archivedContainers.delete({
              projectId: workspaceId,
              containerId: entry.id,
              onlyIfDeleted: true,
            });
            if (result.deleted) {
              deletedIds.push(entry.id);
              if (destinations !== null)
                await removeDeletedContainerStashes(
                  workspaceId,
                  entry.id,
                  destinations.get(entry.id),
                );
            }
          } catch {
            failedIds.push(entry.id);
          }
          set((state) =>
            state.emptyTrashRun === null
              ? state
              : {
                  emptyTrashRun: {
                    ...state.emptyTrashRun,
                    completed: state.emptyTrashRun.completed + 1,
                  },
                },
          );
        }
        const viewer = get().viewer;
        if (
          viewer?.workspaceId === workspaceId &&
          deletedIds.includes(viewer.containerId)
        ) {
          set({ viewer: null, restoringContainer: null });
          get().resetChanges();
        }
        await get().loadForWorkspace(workspaceId, {
          trailing: true,
          strict: true,
        });
        await refreshAuthoritativeSidebarData([workspaceId]);
      } finally {
        set({ emptyTrashRun: null });
      }
      const handled = new Set([...deletedIds, ...failedIds]);
      const authoritativeIds = new Set(
        (get().byWorkspace[workspaceId] ?? []).map((entry) => entry.id),
      );
      return {
        deletedIds,
        failedIds,
        cancelled,
        remainingIds: deletedItems
          .map((entry) => entry.id)
          .filter((id) => !handled.has(id) && authoritativeIds.has(id)),
      };
    },

    cancelEmptyTrash: (): void => {
      const run = get().emptyTrashRun;
      if (run === null || run.cancelRequested) return;
      set({ emptyTrashRun: { ...run, cancelRequested: true } });
    },

    requestEmptyTrashConfirmation: (workspaceId): void => {
      set({ emptyTrashConfirmationWorkspaceId: workspaceId });
    },

    recordArchivedOverviewRequest: (outcome): void => {
      set({ lastArchivedOverviewRequest: outcome });
    },

    dismissEmptyTrashConfirmation: (): void => {
      if (get().emptyTrashConfirmationWorkspaceId !== null) {
        set({ emptyTrashConfirmationWorkspaceId: null });
      }
    },

    registerPendingContainer: (pending): void => {
      const entry: PendingArchivedContainer = {
        ...pending,
        startedAt: Date.now(),
      };
      set((state) => {
        const current = state.pendingByWorkspace[pending.workspaceId] ?? [];
        return {
          pendingByWorkspace: {
            ...state.pendingByWorkspace,
            [pending.workspaceId]: [
              ...current.filter(
                (existing) => existing.containerId !== pending.containerId,
              ),
              entry,
            ],
          },
        };
      });
      if (get().loadedWorkspaces[pending.workspaceId] !== true) {
        void get().loadForWorkspace(pending.workspaceId);
      }
    },

    clearPendingContainer: (workspaceId, containerId): void => {
      set((state) => {
        const current = state.pendingByWorkspace[workspaceId];
        if (current === undefined) return state;
        const remaining = current.filter(
          (entry) => entry.containerId !== containerId,
        );
        if (remaining.length === current.length) return state;
        if (remaining.length === 0) {
          const pendingByWorkspace = { ...state.pendingByWorkspace };
          delete pendingByWorkspace[workspaceId];
          return { pendingByWorkspace };
        }
        return {
          pendingByWorkspace: {
            ...state.pendingByWorkspace,
            [workspaceId]: remaining,
          },
        };
      });
    },

    selectTab: (tab): void => {
      const viewer = get().viewer;
      if (viewer === null || viewer.tab === tab) {
        return;
      }
      set({
        viewer: {
          ...viewer,
          tab,
          selectedChatId: undefined,
          selectedPlanId: undefined,
        },
      });
    },

    selectChat: (chatId): void => {
      const viewer = get().viewer;
      if (viewer === null) {
        return;
      }
      set({ viewer: { ...viewer, selectedChatId: chatId } });
    },

    selectPlan: (planId): void => {
      const viewer = get().viewer;
      if (viewer === null) {
        return;
      }
      set({ viewer: { ...viewer, selectedPlanId: planId } });
    },

    restore: async (
      workspaceId,
      containerId,
    ): Promise<ArchivedContainerRestoreResponse | null> => {
      set({ restoringContainer: { workspaceId, containerId } });
      try {
        const result = await window.api.archivedContainers.restore({
          projectId: workspaceId,
          containerId,
        });
        const restoredId = result.restoredWorktreeId ?? result.restoredEntryId;
        const from = get().byWorkspace[workspaceId]?.find(
          (entry) => entry.id === containerId,
        );
        const owner =
          restoredId && (from?.version ?? 3) === 3 ? '' : restoredId;
        if (owner !== undefined && restoredId !== containerId)
          rebindPromptStashScope(workspaceId, containerId, owner);
        await get().loadForWorkspace(workspaceId);
        await refreshAuthoritativeSidebarData([workspaceId]);
        const stillPresent =
          get().byWorkspace[workspaceId]?.some(
            (entry) => entry.id === containerId,
          ) ?? false;
        if (stillPresent) {
          set({ restoringContainer: null });
        }
        return result;
      } catch {
        set({ restoringContainer: null });
        return null;
      }
    },

    setLocked: async (
      workspaceId,
      containerId,
      locked,
    ): Promise<ArchivedContainerSummary | null> => {
      let updated: ArchivedContainerSummary;
      try {
        updated = await window.api.archivedContainers.setLocked({
          projectId: workspaceId,
          containerId,
          locked,
        });
      } catch {
        return null;
      }
      set((state) => {
        const summaries = state.byWorkspace[workspaceId];
        if (summaries === undefined) return state;
        return {
          byWorkspace: {
            ...state.byWorkspace,
            [workspaceId]: summaries.map((entry) =>
              entry.id === containerId ? updated : entry,
            ),
          },
        };
      });
      return updated;
    },

    deletePermanently: async (workspaceId, containerId): Promise<boolean> => {
      const destinations = await readRestoreDestinations(
        workspaceId,
        containerId,
      );
      let deleted: boolean;
      try {
        const result = await window.api.archivedContainers.delete({
          projectId: workspaceId,
          containerId,
        });
        deleted = result.deleted;
      } catch {
        return false;
      }
      await get().settleDeleted(workspaceId, containerId, {
        removeStashes: deleted && destinations !== null,
        ...(destinations === null
          ? {}
          : { restoredToId: destinations.get(containerId) ?? null }),
      });
      return true;
    },

    settleDeleted: async (
      workspaceId,
      containerId,
      { removeStashes = true, restoredToId } = {},
    ): Promise<void> => {
      if (removeStashes)
        await removeDeletedContainerStashes(
          workspaceId,
          containerId,
          restoredToId !== undefined
            ? (restoredToId ?? undefined)
            : get().byWorkspace[workspaceId]?.find(
                (entry) => entry.id === containerId,
              )?.restoredTo?.id,
        );
      const viewer = get().viewer;
      if (
        viewer?.workspaceId === workspaceId &&
        viewer.containerId === containerId
      ) {
        set({ viewer: null, restoringContainer: null });
      }
      await get().loadForWorkspace(workspaceId);
      await refreshAuthoritativeSidebarData([workspaceId]);
    },
  }),
);

if (__CANOPY_E2E__) {
  window.__canopyArchivedContainersTestApi = {
    holdNextLoadAfterRead: (): void => {
      if (e2eArchivedContainersLoadBarrier !== null) {
        throw new Error(
          'An archived-container load is already held for E2E automation.',
        );
      }
      let resolveReached = (): void => undefined;
      let resolveRelease = (): void => undefined;
      let resolveCompleted = (): void => undefined;
      const reached = new Promise<void>((resolve) => {
        resolveReached = resolve;
      });
      const release = new Promise<void>((resolve) => {
        resolveRelease = resolve;
      });
      const completed = new Promise<void>((resolve) => {
        resolveCompleted = resolve;
      });
      e2eArchivedContainersLoadBarrier = {
        claimed: false,
        reached,
        resolveReached,
        release,
        resolveRelease,
        completed,
        resolveCompleted,
      };
    },
    loadForWorkspace: (workspaceId): void => {
      void useArchivedContainersStore.getState().loadForWorkspace(workspaceId);
    },
    waitForHeldLoad: async (): Promise<void> => {
      const barrier = e2eArchivedContainersLoadBarrier;
      if (!barrier) {
        throw new Error(
          'No archived-container load is held for E2E automation.',
        );
      }
      await barrier.reached;
    },
    releaseHeldLoad: async (): Promise<void> => {
      const barrier = e2eArchivedContainersLoadBarrier;
      if (!barrier?.claimed) {
        throw new Error(
          'No archived-container load has reached the E2E hold point.',
        );
      }
      barrier.resolveRelease();
      await barrier.completed;
    },
    disableChangedRefresh: (): void => {
      resetArchivedContainersSubscriptionForTest();
    },
    getListReadCount: (): number => e2eArchivedContainersListReadCount,
    getTrailingLoadRequestCount: (): number =>
      e2eArchivedContainersTrailingLoadRequestCount,
    holdNextPendingRemoval: (): void => {
      if (e2ePendingRemovalBarrier !== null) {
        throw new Error('A removal is already held for E2E automation.');
      }
      let resolveReached = (): void => undefined;
      let resolveRelease = (): void => undefined;
      const reached = new Promise<void>((resolve) => {
        resolveReached = resolve;
      });
      const release = new Promise<void>((resolve) => {
        resolveRelease = resolve;
      });
      e2ePendingRemovalBarrier = {
        claimed: false,
        reached,
        resolveReached,
        release,
        resolveRelease,
      };
    },
    waitForHeldPendingRemoval: async (): Promise<void> => {
      const barrier = e2ePendingRemovalBarrier;
      if (!barrier) {
        throw new Error('No removal is held for E2E automation.');
      }
      await barrier.reached;
    },
    releaseHeldPendingRemoval: (): void => {
      const barrier = e2ePendingRemovalBarrier;
      if (!barrier?.claimed) {
        throw new Error('No removal has reached the E2E hold point.');
      }
      barrier.resolveRelease();
    },
    getPendingContainerCount: (workspaceId): number =>
      useArchivedContainersStore.getState().pendingByWorkspace[workspaceId]
        ?.length ?? 0,
    holdNextEmptyTrashBetweenItems: (): void => {
      if (e2eEmptyTrashBarrier !== null) {
        throw new Error(
          'An Empty trash run is already held for E2E automation.',
        );
      }
      let resolveReached = (): void => undefined;
      let resolveRelease = (): void => undefined;
      const reached = new Promise<void>((resolve) => {
        resolveReached = resolve;
      });
      const release = new Promise<void>((resolve) => {
        resolveRelease = resolve;
      });
      e2eEmptyTrashBarrier = {
        claimed: false,
        reached,
        resolveReached,
        release,
        resolveRelease,
      };
    },
    waitForHeldEmptyTrash: async (): Promise<void> => {
      const barrier = e2eEmptyTrashBarrier;
      if (!barrier) {
        throw new Error('No Empty trash run is held for E2E automation.');
      }
      await barrier.reached;
    },
    releaseHeldEmptyTrash: (): void => {
      const barrier = e2eEmptyTrashBarrier;
      if (!barrier?.claimed) {
        throw new Error('No Empty trash run has reached the E2E hold point.');
      }
      barrier.resolveRelease();
    },
  };
}

let unsubscribeChanged: (() => void) | null = null;

const CHANGED_REFRESH_DEBOUNCE_MS = 250;
const pendingChangedWorkspaceIds = new Set<string>();
let changedRefreshTimer: ReturnType<typeof setTimeout> | null = null;

function flushArchivedContainersChanged(): void {
  changedRefreshTimer = null;
  const workspaceIds = Array.from(pendingChangedWorkspaceIds);
  pendingChangedWorkspaceIds.clear();
  const state = useArchivedContainersStore.getState();
  for (const workspaceId of workspaceIds) {
    if (
      state.loadedWorkspaces[workspaceId] === true ||
      state.viewer?.workspaceId === workspaceId
    ) {
      void state.loadForWorkspace(workspaceId);
    }
  }
  void refreshAuthoritativeSidebarData(workspaceIds);
}

function handleArchivedContainersChanged(
  event: ArchivedContainersChangedEvent,
): void {
  pendingChangedWorkspaceIds.add(event.workspaceId);
  if (changedRefreshTimer === null) {
    changedRefreshTimer = setTimeout(
      flushArchivedContainersChanged,
      CHANGED_REFRESH_DEBOUNCE_MS,
    );
  }
}

export function ensureArchivedContainersSubscription(): void {
  if (unsubscribeChanged !== null) {
    return;
  }
  if (typeof window.api?.archivedContainers?.onChanged !== 'function') {
    return;
  }
  unsubscribeChanged = window.api.archivedContainers.onChanged(
    handleArchivedContainersChanged,
  );
}

export function resetArchivedContainersSubscriptionForTest(): void {
  unsubscribeChanged?.();
  unsubscribeChanged = null;
  if (changedRefreshTimer !== null) {
    clearTimeout(changedRefreshTimer);
    changedRefreshTimer = null;
  }
  pendingChangedWorkspaceIds.clear();
}
