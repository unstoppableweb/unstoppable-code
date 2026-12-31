import type { ConfirmedRepositories } from '@canopy/protocol/remote-control/shell/project-deletion-discard';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { returnRefusedText } from '@/lib/chatDraftInbox';
import { wasSavedThenRefused } from '@/lib/saved-refusal';
import {
  BOT_PRIMARY_SCOPE_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { resolveCoworkFolderMissing } from '@/lib/ipc-cowork-folder';
import { create } from 'zustand';
import type { SidebarItemGroupCreationOptions } from '@canopy/protocol/sidebar';
import { useSidebarItemGroupsStore } from './sidebarItemGroupsStore';
import {
  APP_ADVISOR_PROJECT_ID,
  DEFAULT_COWORK_WORKSPACE_ID,
  ORG_DEFAULT_COWORK_WORKSPACE_ID_PREFIX,
  defaultCoworkWorkspaceIdForContext,
  isDefaultCoworkWorkspaceId,
  isOrgDefaultCoworkWorkspaceId,
  type ApprovalMode,
  type AttachmentMeta,
  type AgentModelConfig,
  type AgentProviderType,
  type ChatAttachmentPromptContext,
  type ChatInterfaceMode,
  type ChatModel,
  type ChatProjectData,
  type DesktopBlueprintCatalogEntry,
  type ChatSendMessageRequest,
  type ChatTabPluginSelections,
  type CodexSpeed,
  type CoworkWorkEntryMeta,
  type CreateChatProjectFromTemplateResponse,
  type CreateOrgCoworkProjectRequest,
  type CreateOrgCoworkProjectResult,
  type FileReference,
  type PluginSelectionTombstones,
  type PreferencesData,
  type StandaloneArchiveReadResponse,
  type StandaloneChatMeta,
  type ThinkingLevel,
  type UpdateChatProjectRequest,
} from '@canopy/desktop-shared/types';
import { EMPTY_SELECTIONS, normalizeSelections } from '@/lib/pluginSelections';
import {
  chatSurfaceUsesGlobalPluginDefaults,
  hasAnyTombstones,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { emptyPluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { applyNewChatPluginSelections } from '@/lib/chatPluginEditing';
import {
  attachmentMetasFromPaths,
  buildAttachmentPromptContexts,
} from './chat/attachments';
import { hydratePersistedChatTab } from '@/lib/chatTabPersistence';
import { newComposerMessageId } from './chat/ids';
import { getChatToastAttribution } from './chat/notifications';
import { useGitHubStore } from './githubStore';
import { followsLocalSend } from './chat/local-refusal';
import { ownsLocalSend } from './chat/local-send-owner';
import { useWorkspaceContextStore } from './workspaceContextStore';
import {
  useChatStore,
  WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT,
  type ChatTab,
} from './chatStore';
import { usePanelLayoutStore } from './panelLayoutStore';
import { releasePipelinePanelUiForOwner } from './pipelinePanelUiStore';
import { useProjectsStore, wasLoadedAuthoritatively } from './projectsStore';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  awaitPendingRemovalHoldForE2e,
  useArchivedContainersStore,
} from './archivedContainersStore';
import { setStandaloneChatArchiveOverlayOpen } from './standaloneChatVisibility';
import { getSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { markStartPageSuppressed } from '@/lib/panels/start-page-suppression';
import type { WorkspaceTemplateShareSummary } from '@canopy/protocol';
import type { ProjectsLoadResult } from '@canopy/desktop-shared/workspace-read-revisions';
import { isWebCoreScope } from '@/lib/chat-authority';
import { webCoreCoworkProject } from '@/lib/cowork-directory';
import { notifyWorktreeRemoved } from '@/lib/worktree-removal-listeners';
import {
  readInstalledOrchestratorPrimaryChatId,
  readListedPrimaryChatId,
} from '@/lib/bots/orchestrator-primary';
import { resolveChatOwner } from '@/lib/bots/bot-chat-owner';
import {
  beginBotScopeLanding,
  primaryScopeOpeningTabId,
} from '@/lib/bots/bot-chat-seen';
import { webCoreUnavailable } from './chat/web-core/web-core-chat-backend';
import { pendingTabCreation } from './chat/pending-tab-creation';
import { holdStarterChats } from './chat/starter-chat-holds';
import { recordLayoutChoice } from './chat/attention-landing-intent';
import { removePromptStashesForProject } from '@/lib/promptStashStorage';

function webCoreWorkEntries(projectId: string): {
  entries: CoworkWorkEntryMeta[];
} {
  const project = webCoreCoworkProject(projectId);
  if (project === null) throw new Error('Cloud chats are offline.');
  return { entries: [...project.entries] };
}

function refuseWebCoreProject(projectId: string, member: string): void {
  if (isWebCoreScope(projectId)) throw webCoreUnavailable(member);
}

function persistsCoworkSelection(
  scopedWorkspaceId: string | null,
  projectId: string,
): boolean {
  return scopedWorkspaceId === null && !isWebCoreScope(projectId);
}

export const SUMMARY_LOADING = '__loading__';

function workEntryKey(workspaceId: string, entryId: string): string {
  return `${workspaceId}/${entryId}`;
}

export function currentDefaultCoworkWorkspaceId(): string {
  return defaultCoworkWorkspaceIdForContext(getSidebarScopingContext());
}

export class OrgDefaultChatsUnavailableError extends Error {
  readonly workspaceId: string;
  declare readonly cause?: unknown;

  constructor(workspaceId: string, options?: { cause?: unknown }) {
    super('This organization’s chats aren’t ready yet. Try again.');
    this.name = 'OrgDefaultChatsUnavailableError';
    this.workspaceId = workspaceId;
    this.cause = options?.cause;
  }
}

export class CoworkProjectNotListedError extends Error {
  readonly workspaceId: string;

  constructor(workspaceId: string) {
    super('Chats project not found');
    this.name = 'CoworkProjectNotListedError';
    this.workspaceId = workspaceId;
  }
}

export function isListedChatProject(
  chatProjects: readonly ChatProjectData[],
  projectId: string,
): boolean {
  return chatProjects.some((project) => project.id === projectId);
}

function isKnownUnregisteredCoworkProject(
  state: Pick<StandaloneChatState, 'chatProjects' | 'chatProjectsLoaded'>,
  projectId: string,
): boolean {
  if (isListedChatProject(state.chatProjects, projectId)) return false;
  const projects = useProjectsStore.getState();
  const row = projects.projects.find((project) => project.id === projectId);
  if (row !== undefined)
    return row.type === 'cowork' && !wasLoadedAuthoritatively(projectId);
  return (
    state.chatProjectsLoaded &&
    projects.hasHydratedProjects &&
    isDefaultCoworkWorkspaceId(projectId)
  );
}

function organizationIdFromDefaultWorkspaceId(
  workspaceId: string,
): string | null {
  return isOrgDefaultCoworkWorkspaceId(workspaceId)
    ? workspaceId.slice(ORG_DEFAULT_COWORK_WORKSPACE_ID_PREFIX.length)
    : null;
}

export async function requireOrgDefaultChatsEligibility(
  workspaceId: string,
): Promise<string | null> {
  const organizationId = organizationIdFromDefaultWorkspaceId(workspaceId);
  if (!organizationId) return null;
  const chatProjectApi = window.api.chatProject;
  if (typeof chatProjectApi.getOrgDefaultCoworkEligibility !== 'function') {
    throw new OrgDefaultChatsUnavailableError(workspaceId);
  }
  try {
    if (
      (await chatProjectApi.getOrgDefaultCoworkEligibility(organizationId)) !==
      'eligible'
    ) {
      throw new OrgDefaultChatsUnavailableError(workspaceId);
    }
  } catch (error) {
    if (error instanceof OrgDefaultChatsUnavailableError) throw error;
    throw new OrgDefaultChatsUnavailableError(workspaceId, { cause: error });
  }
  return organizationId;
}

function refuseUnlistedContextDefault(contextDefaultId: string): Error {
  const unavailable = new OrgDefaultChatsUnavailableError(contextDefaultId);
  useStandaloneChatStore.setState({
    orgDefaultChatsError: {
      projectId: contextDefaultId,
      message: unavailable.message,
    },
  });
  return classifyError(unavailable, 'external.service_unavailable');
}

function clearedOrgDefaultChatsError(
  state: Pick<StandaloneChatState, 'orgDefaultChatsError'>,
  projectId: string,
): Partial<Pick<StandaloneChatState, 'orgDefaultChatsError'>> {
  return state.orgDefaultChatsError?.projectId === projectId
    ? { orgDefaultChatsError: null }
    : {};
}

function withStartPagePatch(
  project: ChatProjectData,
  startPage: UpdateChatProjectRequest['startPage'],
): ChatProjectData {
  if (startPage === undefined) return project;
  if (startPage !== null) return { ...project, startPage };
  const { startPage: _removed, ...rest } = project;
  void _removed;
  return rest;
}

function sortChatProjects(projects: ChatProjectData[]): ChatProjectData[] {
  return projects.slice().sort((a, b) => {
    const aDefault = isDefaultCoworkWorkspaceId(a.id);
    const bDefault = isDefaultCoworkWorkspaceId(b.id);
    if (aDefault !== bDefault) return aDefault ? -1 : 1;
    if (aDefault && bDefault) {
      if (a.id === DEFAULT_COWORK_WORKSPACE_ID) return -1;
      if (b.id === DEFAULT_COWORK_WORKSPACE_ID) return 1;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
}

function syncCoworkWorkEntryCount(
  workspaceId: string,
  entries: readonly { readonly pinned?: boolean }[],
): void {
  if (typeof useProjectsStore.setState !== 'function') return;
  const workEntryCount = entries.length;
  const pinnedWorkEntryCount = entries.reduce(
    (total, entry) => total + (entry.pinned === true ? 1 : 0),
    0,
  );
  useProjectsStore.setState((state) => {
    let changed = false;
    const projects = state.projects.map((project) => {
      if (
        project.id !== workspaceId ||
        project.type !== 'cowork' ||
        (project.workEntryCount === workEntryCount &&
          project.pinnedWorkEntryCount === pinnedWorkEntryCount)
      ) {
        return project;
      }
      changed = true;
      return { ...project, workEntryCount, pinnedWorkEntryCount };
    });
    return changed ? { projects } : state;
  });
}

function sharedRunEqual(
  left: CoworkWorkEntryMeta['sharedRun'],
  right: CoworkWorkEntryMeta['sharedRun'],
): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  return (
    left.externalId === right.externalId &&
    left.teamId === right.teamId &&
    left.teamName === right.teamName &&
    left.organizationId === right.organizationId &&
    left.organizationName === right.organizationName &&
    left.shareScope === right.shareScope &&
    left.sharedAt === right.sharedAt
  );
}

function unreadChatsEqual(
  left: CoworkWorkEntryMeta['unreadChats'],
  right: CoworkWorkEntryMeta['unreadChats'],
): boolean {
  const leftRefs = left ?? [];
  const rightRefs = right ?? [];
  if (leftRefs.length !== rightRefs.length) return false;
  return leftRefs.every((ref, index) => {
    const other = rightRefs[index];
    return (
      other !== undefined &&
      ref.chatId === other.chatId &&
      ref.title === other.title &&
      ref.providerType === other.providerType &&
      ref.preview === other.preview &&
      ref.markedUnread === other.markedUnread
    );
  });
}

function workEntryMetaEqual(
  left: CoworkWorkEntryMeta,
  right: CoworkWorkEntryMeta,
): boolean {
  return (
    left.id === right.id &&
    left.pinned === right.pinned &&
    left.title === right.title &&
    left.createdAt === right.createdAt &&
    left.status === right.status &&
    left.hasUserChanges === right.hasUserChanges &&
    left.lastMessageAt === right.lastMessageAt &&
    left.providerType === right.providerType &&
    left.chatCount === right.chatCount &&
    left.hasActiveChat === right.hasActiveChat &&
    left.lastTouchedAt === right.lastTouchedAt &&
    unreadChatsEqual(left.unreadChats, right.unreadChats) &&
    sharedRunEqual(left.sharedRun, right.sharedRun)
  );
}

function workEntryMetaListEqual(
  left: CoworkWorkEntryMeta[],
  right: CoworkWorkEntryMeta[],
): boolean {
  return (
    left.length === right.length &&
    left.every((entry, index) => workEntryMetaEqual(entry, right[index]))
  );
}

interface ActiveArchiveData {
  transcriptScope?: StandaloneArchiveReadResponse['transcriptScope'];
  summary: string;
  legacySummaryOnly: boolean;
  tab: ChatTab | null;
}

function buildActiveArchiveData(
  response: StandaloneArchiveReadResponse,
): ActiveArchiveData {
  return {
    transcriptScope: response.transcriptScope,
    summary: response.summary,
    legacySummaryOnly: response.legacySummaryOnly,
    tab: response.snapshot
      ? hydratePersistedChatTab(response.snapshot.tab)
      : null,
  };
}

interface PreferredWorkEntry {
  projectId: string;
  entryId: string;
  attentionLanding?: boolean;
}

interface HomeSubmission {
  onOwnerChanged: () => void;
  onSending: () => void;
  userMessageId: string;
  submittedAt: number;
  onDispatchUncertain: () => void;
}

interface StandaloneChatRecovery {
  userMessageId: string;
  onCreated: (target: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  }) => void;
  onSubmitted: () => void;
}

interface StandaloneChatState {
  workEntries: CoworkWorkEntryMeta[];
  chatProjects: ChatProjectData[];
  activeWorkEntryId: string | null;
  loadingWorkEntryId: string | null;
  activeChatProjectId: string;
  scopedWorkspaceId: string | null;
  initialized: boolean;
  chatProjectsLoaded: boolean;
  archiveOverlayChatId: string | null;
  activeSummary: string | null;
  activeArchiveData: ActiveArchiveData | null;
  coldStartDismissed: boolean;
  orgDefaultChatsError: { projectId: string; message: string } | null;

  sidebarEntriesByProject: Record<string, CoworkWorkEntryMeta[]>;
  legacyArchivedByProject: Record<string, StandaloneChatMeta[]>;
  initialize: (preferred?: PreferredWorkEntry) => Promise<void>;
  initializeScoped: (
    workspaceId: string,
    options?: { readonly openPrimary?: boolean },
  ) => Promise<void>;
  applyScopedPreferences: (preferences: PreferencesData) => void;
  loadChatProjects: () => Promise<void>;
  applyWorkEntriesSnapshot: (
    projectId: string,
    entries: CoworkWorkEntryMeta[],
  ) => void;
  refreshWorkEntries: (
    projectId?: string,
    commitIf?: () => boolean,
  ) => Promise<void>;
  markWorkEntryCustomized: (projectId: string, entryId: string) => void;
  switchChatProject: (
    projectId: string,
    preferredEntryId?: string,
    options?: { attentionLanding?: boolean; canReveal?: () => boolean },
  ) => Promise<boolean>;
  createChatProject: (
    name: string,
    submissionId?: string,
  ) => Promise<ChatProjectData>;
  createChatProjectFromBlueprint: (
    blueprint: DesktopBlueprintCatalogEntry,
    name: string,
  ) => Promise<CreateChatProjectFromTemplateResponse>;
  createChatProjectFromSharedTemplate: (
    template: WorkspaceTemplateShareSummary,
    name: string,
  ) => Promise<CreateChatProjectFromTemplateResponse>;
  createOrgCoworkProject: (
    request: CreateOrgCoworkProjectRequest,
  ) => Promise<CreateOrgCoworkProjectResult>;
  updateChatProject: (req: UpdateChatProjectRequest) => Promise<void>;
  deleteChatProject: (
    projectId: string,
    confirmedRepositories?: ConfirmedRepositories,
  ) => Promise<void>;
  selectWorkEntry: (
    entryId: string,
    destinationRequestId?: number,
    options?: { attentionLanding?: boolean },
  ) => Promise<boolean>;
  createWorkEntry: (options?: SidebarItemGroupCreationOptions) => Promise<void>;
  renameWorkEntry: (
    entryId: string,
    title: string | null,
    projectId?: string,
  ) => Promise<void>;
  setWorkEntryStatus: (
    entryId: string,
    status: 'active' | 'done',
    projectId?: string,
  ) => Promise<void>;
  setWorkEntryPinned: (
    entryId: string,
    pinned: boolean,
    projectId?: string,
  ) => Promise<void>;
  reorderWorkEntries: (
    projectId: string,
    activeEntryId: string,
    overEntryId: string,
  ) => Promise<void>;
  deleteWorkEntry: (
    entryId: string,
    projectId?: string,
    options?: { lockAfterArchive?: boolean },
  ) => Promise<void>;
  reconcileArchivedWorkEntry: (
    projectId: string,
    entryId: string,
  ) => Promise<void>;
  leaveRemovedWorkEntry: (projectId: string, entryId: string) => Promise<void>;
  startNewChat: () => Promise<void>;
  dismissColdStart: () => void;
  createStandaloneChatWithMessage: (params: {
    recovery?: StandaloneChatRecovery;
    chatProjectId?: string;
    message: string;
    chatId?: string;
    localAccountEpoch?: number;
    homeSubmission?: HomeSubmission;
    initialMessageId?: string;
    onChatCreated?: (location: {
      projectId: string;
      worktreeId: string;
      chatId: string;
    }) => void;
    config?: {
      model?: ChatModel;
      planMode?: boolean;
      modelExplicitlyChosen?: boolean;
      modelSelectionMode?: 'auto';
      thinkingLevel?: ThinkingLevel;
      speed?: CodexSpeed;
      fastMode?: boolean;
      attachments?: AttachmentMeta[];
      scheduledSendDraft?: { runAt: string };
      pluginSelections?: ChatTabPluginSelections;
      disabledGlobalPluginSelections?: PluginSelectionTombstones;
      fileReferences?: FileReference[];
      attachmentPaths?: string[];
      attachmentPromptContexts?: ChatAttachmentPromptContext[];
      approvalMode?: ApprovalMode;
    };
  }) => Promise<string>;
  createWorkEntryChatWithMessage: (params: {
    chatId?: string;
    entryId?: string;
    removeEntryOnFailure?: boolean;
    replaceActiveEmpty?: boolean;
    message: string;
    title?: string;
    config?: {
      model?: ChatModel;
      planMode?: boolean;
      thinkingLevel?: ThinkingLevel;
      modelConfig?: AgentModelConfig;
      providerType?: AgentProviderType;
      pluginSelections?: ChatTabPluginSelections;
      approvalMode?: ApprovalMode;
      interfaceMode?: ChatInterfaceMode;
      fileReferences?: FileReference[];
      attachmentPaths?: string[];
      attachmentPromptContexts?: ChatAttachmentPromptContext[];
    };
    sendOptions?: {
      localAccountEpoch?: number;
      asDraft?: boolean;
      initiationSource?: ChatSendMessageRequest['initiationSource'];
      automationName?: string;
      userMessageId?: string;
      planMode?: boolean;
      packageOverlay?: ChatSendMessageRequest['packageOverlay'];
    };
  }) => Promise<string>;
  selectChat: (chatId: string) => Promise<boolean>;
  selectArchivedChat: (chatId: string) => Promise<void>;
  selectArchive: (chatId: string) => Promise<void>;
  closeArchiveOverlay: () => void;
  resumeArchivedChat: (chatId: string) => Promise<void>;

  loadSidebarProjectEntries: (projectId: string) => Promise<void>;
  loadLegacyArchivedChats: (projectId: string) => Promise<void>;
  clearActiveWorkEntry: () => void;
  cancelPendingWorkEntryNavigation: () => void;
  openWorkEntryFromSidebar: (
    projectId: string,
    entryId: string,
  ) => Promise<void>;
  openArchivedChatFromSidebar: (
    projectId: string,
    chatId: string,
  ) => Promise<void>;
  createWorkEntryInProject: (
    projectId: string,
    options?: SidebarItemGroupCreationOptions,
  ) => Promise<void>;
  activateCreatedCoworkWorkspace: (projectId: string) => Promise<boolean>;
}

export function getSidebarProjectEntries(
  state: Pick<
    StandaloneChatState,
    'workEntries' | 'activeChatProjectId' | 'sidebarEntriesByProject'
  >,
  projectId: string,
): CoworkWorkEntryMeta[] {
  if (projectId === state.activeChatProjectId) {
    return state.workEntries;
  }
  return state.sidebarEntriesByProject[projectId] ?? [];
}

export function selectActiveWorkEntryLoading(
  state: Pick<StandaloneChatState, 'activeWorkEntryId' | 'loadingWorkEntryId'>,
): boolean {
  return (
    state.loadingWorkEntryId !== null &&
    state.loadingWorkEntryId === state.activeWorkEntryId
  );
}

let switchChatProjectRequestId = 0;
const scopedActiveEntryByWorkspace = new Map<string, string>();
let coworkDestinationRequestId = 0;

const PROMPT_IN_PRIMARY =
  "Your prompt wasn't sent. It's waiting in the Primary chat's message box.";
const PROMPT_UNTIL_PRIMARY_LOADS =
  "Your prompt wasn't sent. It'll be in the Primary chat's message box when that chat loads.";

function tellPromptWaits(
  target: { projectId: string; worktreeId: string; chatId: string },
  inPrimary: boolean,
): void {
  const { meta, onClick } = getChatToastAttribution(target);
  useGitHubStore
    .getState()
    .addToast(
      inPrimary ? PROMPT_IN_PRIMARY : PROMPT_UNTIL_PRIMARY_LOADS,
      'info',
      inPrimary ? onClick : undefined,
      meta,
    );
}

function showPrimaryScopeTab(workspaceId: string): void {
  const homeChats =
    useChatStore.getState().worktreeChats[
      workEntryKey(workspaceId, BOT_PRIMARY_SCOPE_ID)
    ];
  if (!homeChats) return;
  const tabId = primaryScopeOpeningTabId(homeChats);
  if (tabId !== null && homeChats.activeTabId !== tabId)
    useChatStore.getState().switchTab(tabId, {
      projectId: workspaceId,
      worktreeId: BOT_PRIMARY_SCOPE_ID,
    });
}

async function withoutStarterChats<Result>(
  projectId: string,
  openChat: () => Promise<Result>,
): Promise<Result> {
  const release = holdStarterChats(projectId);
  try {
    return await openChat();
  } finally {
    for (const scope of release()) {
      const chats = useChatStore.getState();
      const tabs =
        chats.worktreeChats[workEntryKey(scope.projectId, scope.worktreeId)]
          ?.tabs;
      if (tabs && !tabs.some((tab) => tab.kind !== 'file'))
        void chats
          .ensureWorktreeHasChatTab(scope, { preserveActiveTab: true })
          .catch(reportClientAppError);
    }
  }
}

export function currentCoworkDestinationRequestId(): number {
  return coworkDestinationRequestId;
}
let coworkTransientSelectionRequestId: number | null = null;
let coworkTransientSelectionEntryId: string | null = null;

let initializeInFlight: Promise<void> | null = null;
let initializePreferredWorkEntry: PreferredWorkEntry | undefined;
let initializePreferredWorkEntryVersion = 0;
let openedFirstEntry:
  | { readonly projectId: string; readonly entry: CoworkWorkEntryMeta }
  | undefined;
interface WorkEntryRefreshCoordinator {
  requestedGeneration: number;
  completedGeneration: number;
  commitIfByGeneration: Map<number, (() => boolean) | undefined>;
  waiters: Array<{
    generation: number;
    resolve: () => void;
    reject: (error: unknown) => void;
  }>;
  drain: Promise<void>;
}

const workEntryRefreshCoordinators = new Map<
  string,
  WorkEntryRefreshCoordinator
>();
const workEntrySnapshotRevisions = new Map<string, number>();
export function getWorkEntrySnapshotRevision(projectId: string): number {
  return workEntrySnapshotRevisions.get(projectId) ?? 0;
}

export const useStandaloneChatStore = create<StandaloneChatState>(
  (set, get) => ({
    workEntries: [],
    chatProjects: [],
    activeWorkEntryId: null,
    loadingWorkEntryId: null,
    activeChatProjectId: currentDefaultCoworkWorkspaceId(),
    scopedWorkspaceId: null,
    initialized: false,
    chatProjectsLoaded: false,
    archiveOverlayChatId: null,
    activeSummary: null,
    activeArchiveData: null,
    coldStartDismissed: false,
    orgDefaultChatsError: null,
    sidebarEntriesByProject: {},
    legacyArchivedByProject: {},

    initializeScoped: async (workspaceId, options = {}): Promise<void> => {
      const defaultBot = workspaceId === APP_ADVISOR_PROJECT_ID;
      const customBot = !defaultBot && isBotProjectId(workspaceId);
      if (get().initialized && get().scopedWorkspaceId === workspaceId) {
        if (
          options.openPrimary === true &&
          (customBot ||
            (defaultBot &&
              (await readInstalledOrchestratorPrimaryChatId()) !== null)) &&
          get().scopedWorkspaceId === workspaceId
        ) {
          const endLanding = beginBotScopeLanding(workspaceId);
          try {
            if (get().activeWorkEntryId !== BOT_PRIMARY_SCOPE_ID)
              await get().selectWorkEntry(BOT_PRIMARY_SCOPE_ID);
            if (
              get().scopedWorkspaceId === workspaceId &&
              get().activeWorkEntryId === BOT_PRIMARY_SCOPE_ID
            )
              showPrimaryScopeTab(workspaceId);
          } finally {
            endLanding();
          }
        }
        return;
      }

      const previous = get();
      if (
        previous.scopedWorkspaceId !== null &&
        previous.scopedWorkspaceId !== workspaceId
      ) {
        if (previous.activeWorkEntryId !== null)
          scopedActiveEntryByWorkspace.set(
            previous.scopedWorkspaceId,
            previous.activeWorkEntryId,
          );
        set({
          initialized: false,
          workEntries: [],
          activeWorkEntryId: null,
          loadingWorkEntryId: null,
          archiveOverlayChatId: null,
          activeSummary: null,
          activeArchiveData: null,
        });
      }
      set({
        scopedWorkspaceId: workspaceId,
        activeChatProjectId: workspaceId,
      });

      const chatStore = useChatStore.getState();
      await chatStore.ensureModelDefaultsLoaded();

      let synthesized: ChatProjectData = {
        id: workspaceId,
        name: ORCHESTRATOR_LABEL,
        createdAt: new Date(0).toISOString(),
      };
      if (workspaceId === APP_ADVISOR_PROJECT_ID) {
        const [settings, prefs] = await Promise.all([
          window.api.appAdvisor.settingsLoad().catch(() => null),
          window.api.loadPreferences().catch(() => null),
        ]);
        synthesized = {
          ...synthesized,
          ...(settings?.description !== undefined
            ? { description: settings.description }
            : {}),
          ...(settings?.archiveRetentionDays !== undefined
            ? { archiveRetentionDays: settings.archiveRetentionDays }
            : {}),
          ...(prefs?.appAdvisorModel !== undefined
            ? { defaultModel: prefs.appAdvisorModel }
            : {}),
          ...(prefs?.appAdvisorPluginSelections !== undefined
            ? { defaultPluginSelections: prefs.appAdvisorPluginSelections }
            : {}),
        };
      }
      if (get().scopedWorkspaceId !== workspaceId) return;
      set({ chatProjects: [synthesized], chatProjectsLoaded: true });

      const orchestratorPrimaryRead = defaultBot
        ? readInstalledOrchestratorPrimaryChatId()
        : Promise.resolve(null);
      const listResponse = await window.api.workEntries.list({
        projectId: workspaceId,
      });
      const orchestratorPrimaryChatId = await orchestratorPrimaryRead;
      if (get().scopedWorkspaceId !== workspaceId) return;
      const hasPrimary = customBot || orchestratorPrimaryChatId !== null;
      const openPrimary = hasPrimary && options.openPrimary === true;
      let entries = listResponse.entries;
      const remembered = openPrimary
        ? BOT_PRIMARY_SCOPE_ID
        : scopedActiveEntryByWorkspace.get(workspaceId);
      let entryId: string | null =
        remembered !== undefined &&
        (entries.some((entry) => entry.id === remembered) ||
          (hasPrimary && remembered === BOT_PRIMARY_SCOPE_ID))
          ? remembered
          : hasPrimary
            ? BOT_PRIMARY_SCOPE_ID
            : (entries[0]?.id ?? null);
      if (entryId === null) {
        const created = await window.api.workEntries.create({
          projectId: workspaceId,
        });
        if (get().scopedWorkspaceId !== workspaceId) return;
        entries = [created.entry];
        entryId = created.entry.id;
      }

      chatStore.setWorktreeDefaultPlugins(
        workspaceId,
        entryId,
        synthesized.defaultPluginSelections,
      );
      chatStore.selectWorktree(workspaceId, entryId);
      await chatStore.loadTabs();
      if (entryId === BOT_PRIMARY_SCOPE_ID) showPrimaryScopeTab(workspaceId);
      await chatStore.syncActiveEmptyTabToDefaults();
      if (get().scopedWorkspaceId !== workspaceId) return;

      set({
        workEntries: entries,
        activeWorkEntryId: entryId,
        loadingWorkEntryId: null,
        archiveOverlayChatId: null,
        activeSummary: null,
        activeArchiveData: null,
        initialized: true,
      });
    },

    applyScopedPreferences: (preferences): void => {
      if (get().scopedWorkspaceId !== APP_ADVISOR_PROJECT_ID) return;
      const defaultPluginSelections = preferences.appAdvisorPluginSelections;
      set((state) => ({
        chatProjects: state.chatProjects.map((project) =>
          project.id === APP_ADVISOR_PROJECT_ID
            ? {
                ...project,
                defaultModel: preferences.appAdvisorModel,
                defaultPluginSelections,
              }
            : project,
        ),
      }));
      const chatStore = useChatStore.getState();
      for (const entry of get().workEntries) {
        chatStore.setWorktreeDefaultPlugins(
          APP_ADVISOR_PROJECT_ID,
          entry.id,
          defaultPluginSelections,
        );
      }
    },

    initialize: async (preferred): Promise<void> => {
      if (get().initialized) return;
      if (get().scopedWorkspaceId !== null) {
        return;
      }
      if (
        preferred &&
        (initializePreferredWorkEntry?.projectId !== preferred.projectId ||
          initializePreferredWorkEntry.entryId !== preferred.entryId)
      ) {
        initializePreferredWorkEntry = preferred;
        initializePreferredWorkEntryVersion += 1;
      }
      if (initializeInFlight) {
        return initializeInFlight;
      }

      openedFirstEntry = undefined;
      const run = (async (): Promise<void> => {
        await get().loadChatProjects();
        const chatStore = useChatStore.getState();
        await chatStore.ensureModelDefaultsLoaded();

        while (true) {
          const preferredWorkEntry = initializePreferredWorkEntry;
          const preferredWorkEntryVersion = initializePreferredWorkEntryVersion;
          const preferredProject = preferredWorkEntry
            ? get().chatProjects.find(
                (project) => project.id === preferredWorkEntry.projectId,
              )
            : undefined;
          const activeProjectId =
            preferredProject?.id ?? get().activeChatProjectId;
          const activeProject =
            preferredProject ??
            get().chatProjects.find(
              (project) => project.id === activeProjectId,
            );
          const hasNewerPreferredWorkEntry = (): boolean =>
            preferredWorkEntryVersion !== initializePreferredWorkEntryVersion;

          const contextDefaultId = currentDefaultCoworkWorkspaceId();
          const opensUnlisted = (projectId: string): boolean =>
            projectId === DEFAULT_COWORK_WORKSPACE_ID &&
            contextDefaultId === DEFAULT_COWORK_WORKSPACE_ID;
          const opens = (projectId: string): boolean =>
            isListedChatProject(get().chatProjects, projectId) ||
            opensUnlisted(projectId);
          if (
            !opens(activeProjectId) ||
            (preferredProject === undefined &&
              get().orgDefaultChatsError?.projectId === activeProjectId &&
              activeProjectId !== contextDefaultId)
          ) {
            set({ activeChatProjectId: contextDefaultId });
            if (!opens(contextDefaultId))
              throw refuseUnlistedContextDefault(contextDefaultId);
            continue;
          }

          await window.api.standaloneChat.init(activeProjectId);
          if (hasNewerPreferredWorkEntry()) continue;

          const listResponse = await window.api.workEntries.list({
            projectId: activeProjectId,
          });
          if (hasNewerPreferredWorkEntry()) continue;

          let entries = listResponse.entries;
          const preferredEntryId =
            preferredWorkEntry?.projectId === activeProjectId
              ? entries.find((entry) => entry.id === preferredWorkEntry.entryId)
                  ?.id
              : undefined;
          let entryId = preferredEntryId ?? entries[0]?.id ?? null;
          if (entryId === null) {
            const created = await window.api.workEntries.create({
              projectId: activeProjectId,
            });
            if (hasNewerPreferredWorkEntry()) continue;
            openedFirstEntry = {
              projectId: activeProjectId,
              entry: created.entry,
            };
            entries = [created.entry];
            entryId = created.entry.id;
          }

          syncCoworkWorkEntryCount(activeProjectId, entries);

          if (get().activeChatProjectId !== activeProjectId) {
            set({ activeChatProjectId: activeProjectId });
          }

          chatStore.setWorktreeDefaultPlugins(
            activeProjectId,
            entryId,
            activeProject?.defaultPluginSelections,
          );
          if (preferredWorkEntry?.attentionLanding === true) {
            chatStore.selectWorktree(activeProjectId, entryId, {
              attentionLanding: true,
            });
          } else {
            chatStore.selectWorktree(activeProjectId, entryId);
          }
          await chatStore.loadTabs();
          if (hasNewerPreferredWorkEntry()) continue;
          await chatStore.syncActiveEmptyTabToDefaults();
          if (hasNewerPreferredWorkEntry()) continue;

          set((state) => ({
            workEntries: entries,
            activeWorkEntryId: entryId,
            loadingWorkEntryId: null,
            archiveOverlayChatId: null,
            activeSummary: null,
            activeArchiveData: null,
            initialized: true,
            ...clearedOrgDefaultChatsError(state, activeProjectId),
          }));
          return;
        }
      })();

      initializeInFlight = run.finally(() => {
        initializeInFlight = null;
        initializePreferredWorkEntry = undefined;
      });
      return initializeInFlight;
    },

    loadChatProjects: async (): Promise<void> => {
      if (get().scopedWorkspaceId !== null) {
        return;
      }
      const response = await window.api.chatProject.list();
      const chatProjects = sortChatProjects(response.projects);
      const currentActiveId = get().activeChatProjectId;
      const contextDefaultId = currentDefaultCoworkWorkspaceId();
      const activeChatProjectId =
        !isListedChatProject(chatProjects, currentActiveId) &&
        isListedChatProject(chatProjects, contextDefaultId)
          ? contextDefaultId
          : currentActiveId;

      set({
        chatProjects,
        activeChatProjectId,
        chatProjectsLoaded: true,
      });
    },

    markWorkEntryCustomized: (projectId, entryId): void => {
      const mark = (entries: CoworkWorkEntryMeta[]): CoworkWorkEntryMeta[] => {
        const index = entries.findIndex(
          (entry) => entry.id === entryId && entry.hasUserChanges !== true,
        );
        if (index === -1) return entries;
        const next = [...entries];
        next[index] = { ...next[index], hasUserChanges: true };
        return next;
      };
      set((state) => {
        const sidebarEntries = state.sidebarEntriesByProject[projectId];
        const workEntries =
          state.activeChatProjectId === projectId
            ? mark(state.workEntries)
            : state.workEntries;
        const nextSidebarEntries =
          sidebarEntries === undefined ? undefined : mark(sidebarEntries);
        if (
          workEntries === state.workEntries &&
          nextSidebarEntries === sidebarEntries
        ) {
          return state;
        }
        return {
          ...(workEntries === state.workEntries ? {} : { workEntries }),
          ...(nextSidebarEntries === undefined ||
          nextSidebarEntries === sidebarEntries
            ? {}
            : {
                sidebarEntriesByProject: {
                  ...state.sidebarEntriesByProject,
                  [projectId]: nextSidebarEntries,
                },
              }),
        };
      });
    },

    applyWorkEntriesSnapshot: (projectId, entries): void => {
      workEntrySnapshotRevisions.set(
        projectId,
        (workEntrySnapshotRevisions.get(projectId) ?? 0) + 1,
      );
      syncCoworkWorkEntryCount(projectId, entries);
      set((state) => {
        if (state.activeChatProjectId === projectId) {
          return workEntryMetaListEqual(state.workEntries, entries)
            ? state
            : { workEntries: entries };
        }
        const previous = state.sidebarEntriesByProject[projectId];
        return previous && workEntryMetaListEqual(previous, entries)
          ? state
          : {
              sidebarEntriesByProject: {
                ...state.sidebarEntriesByProject,
                [projectId]: entries,
              },
            };
      });
    },
    refreshWorkEntries: async (
      projectId?: string,
      commitIf?: () => boolean,
    ): Promise<void> => {
      const resolvedProjectId = projectId ?? get().activeChatProjectId;
      const performRefresh = async (
        generationCommitIf?: () => boolean,
        generationIsCurrent?: () => boolean,
      ): Promise<boolean> => {
        const revision = workEntrySnapshotRevisions.get(resolvedProjectId) ?? 0;
        const response = isWebCoreScope(resolvedProjectId)
          ? webCoreWorkEntries(resolvedProjectId)
          : await window.api.workEntries.list({
              projectId: resolvedProjectId,
            });
        if (generationIsCurrent !== undefined && !generationIsCurrent()) {
          return false;
        }
        if (
          revision !== (workEntrySnapshotRevisions.get(resolvedProjectId) ?? 0)
        )
          return false;
        syncCoworkWorkEntryCount(resolvedProjectId, response.entries);

        if (generationCommitIf !== undefined && !generationCommitIf()) {
          return true;
        }

        get().applyWorkEntriesSnapshot(resolvedProjectId, response.entries);
        return true;
      };
      const existing = workEntryRefreshCoordinators.get(resolvedProjectId);
      if (existing) {
        existing.requestedGeneration += 1;
        const generation = existing.requestedGeneration;
        existing.commitIfByGeneration.set(generation, commitIf);
        await new Promise<void>((resolve, reject) => {
          existing.waiters.push({ generation, resolve, reject });
        });
        return;
      }

      const coordinator: WorkEntryRefreshCoordinator = {
        requestedGeneration: 1,
        completedGeneration: 0,
        commitIfByGeneration: new Map([[1, commitIf]]),
        waiters: [],
        drain: Promise.resolve(),
      };
      const firstRefresh = new Promise<void>((resolve, reject) => {
        coordinator.waiters.push({ generation: 1, resolve, reject });
      });
      workEntryRefreshCoordinators.set(resolvedProjectId, coordinator);
      coordinator.drain = (async (): Promise<void> => {
        for (;;) {
          const targetGeneration = coordinator.requestedGeneration;
          const settledCommitPredicates = Array.from(
            coordinator.commitIfByGeneration.entries(),
          )
            .filter(([generation]) => generation <= targetGeneration)
            .map(([, predicate]) => predicate);
          const generationCommitIf = (): boolean =>
            settledCommitPredicates.some(
              (predicate) => predicate === undefined || predicate(),
            );
          let refreshError: unknown;
          let generationSettled = true;
          try {
            generationSettled = await performRefresh(
              generationCommitIf,
              () => targetGeneration === coordinator.requestedGeneration,
            );
          } catch (error) {
            refreshError = error;
          }
          if (targetGeneration < coordinator.requestedGeneration) {
            continue;
          }
          if (!generationSettled) {
            continue;
          }
          coordinator.completedGeneration = targetGeneration;
          const completedPredicateGenerations: number[] = Array.from(
            coordinator.commitIfByGeneration.keys(),
          );
          for (const generation of completedPredicateGenerations) {
            if (generation <= targetGeneration) {
              coordinator.commitIfByGeneration.delete(generation);
            }
          }
          const completedWaiters = coordinator.waiters.filter(
            (waiter) => waiter.generation <= targetGeneration,
          );
          coordinator.waiters = coordinator.waiters.filter(
            (waiter) => waiter.generation > targetGeneration,
          );
          completedWaiters.forEach((waiter) => {
            if (refreshError === undefined) {
              waiter.resolve();
            } else {
              waiter.reject(refreshError);
            }
          });
          if (
            coordinator.completedGeneration === coordinator.requestedGeneration
          ) {
            if (
              workEntryRefreshCoordinators.get(resolvedProjectId) ===
              coordinator
            ) {
              workEntryRefreshCoordinators.delete(resolvedProjectId);
            }
            return;
          }
        }
      })();
      await firstRefresh;
    },

    switchChatProject: async (
      projectId: string,
      preferredEntryId?: string,
      options?: { attentionLanding?: boolean; canReveal?: () => boolean },
    ): Promise<boolean> => {
      if (get().scopedWorkspaceId !== null) {
        if (process.env.NODE_ENV !== 'production') {
          throw new Error(
            `switchChatProject('${projectId}') is forbidden while scoped to '${get().scopedWorkspaceId}'`,
          );
        }
        return false;
      }
      const previousActiveProjectId = get().activeChatProjectId;
      const previousActiveEntries = get().workEntries;
      const revealDestinationId = coworkDestinationRequestId;
      const canReveal = options?.canReveal;
      const canContinueReveal = (): boolean =>
        canReveal === undefined ||
        (coworkDestinationRequestId === revealDestinationId && canReveal());

      const webCoreProject = isWebCoreScope(projectId)
        ? webCoreCoworkProject(projectId)
        : undefined;
      if (webCoreProject === null) throw new Error('Chat project not found');
      if (
        webCoreProject === undefined &&
        !get().chatProjects.some((p) => p.id === projectId)
      ) {
        const requestIdBeforeListing = switchChatProjectRequestId;
        await get().loadChatProjects();
        if (requestIdBeforeListing !== switchChatProjectRequestId) {
          return false;
        }
      }
      if (!canContinueReveal()) return false;
      const activeEntryId = get().activeWorkEntryId;
      const selected =
        canReveal === undefined
          ? null
          : useChatStore.getState().selectedWorktree;
      if (
        get().activeChatProjectId === projectId &&
        (webCoreProject !== undefined ||
          isListedChatProject(get().chatProjects, projectId)) &&
        get().initialized &&
        (preferredEntryId === undefined ||
          activeEntryId === preferredEntryId) &&
        (canReveal === undefined ||
          (activeEntryId !== null &&
            selected?.projectId === projectId &&
            selected.worktreeId === activeEntryId))
      ) {
        return true;
      }
      const requestId = ++switchChatProjectRequestId;
      const stillOwnsSwitch = (): boolean =>
        requestId === switchChatProjectRequestId &&
        get().activeChatProjectId === projectId &&
        canContinueReveal();

      const project =
        webCoreProject ?? get().chatProjects.find((p) => p.id === projectId);
      if (!project) {
        throw new Error('Chat project not found');
      }
      const defaultPluginSelections =
        'defaultPluginSelections' in project
          ? project.defaultPluginSelections
          : undefined;

      if (
        previousActiveProjectId !== projectId &&
        previousActiveEntries.length
      ) {
        set((state) => ({
          sidebarEntriesByProject: {
            ...state.sidebarEntriesByProject,
            [previousActiveProjectId]: previousActiveEntries,
          },
        }));
      }

      set({
        activeChatProjectId: projectId,
        workEntries: [],
        activeWorkEntryId: null,
        loadingWorkEntryId: null,
        archiveOverlayChatId: null,
        activeSummary: null,
        activeArchiveData: null,
      });

      if (webCoreProject === undefined) {
        await window.api.standaloneChat.init(projectId);
        if (!stillOwnsSwitch()) {
          return false;
        }
      }

      const listResponse =
        webCoreProject === undefined
          ? await window.api.workEntries.list({ projectId })
          : webCoreWorkEntries(projectId);
      if (!stillOwnsSwitch()) {
        return false;
      }
      let entries = listResponse.entries;
      let entryId =
        entries.find((entry) => entry.id === preferredEntryId)?.id ??
        (webCoreProject === undefined ? undefined : preferredEntryId) ??
        entries[0]?.id ??
        null;
      if (entryId === null) {
        refuseWebCoreProject(projectId, 'Opening an empty project');
        const created = await window.api.workEntries.create({ projectId });
        if (!stillOwnsSwitch()) {
          return false;
        }
        openedFirstEntry = { projectId, entry: created.entry };
        entries = [created.entry];
        entryId = created.entry.id;
      }
      syncCoworkWorkEntryCount(projectId, entries);

      const chatStore = useChatStore.getState();
      chatStore.setWorktreeDefaultPlugins(
        projectId,
        entryId,
        defaultPluginSelections,
      );
      if (options?.attentionLanding === true) {
        chatStore.selectWorktree(projectId, entryId, {
          attentionLanding: true,
        });
      } else {
        chatStore.selectWorktree(projectId, entryId);
      }
      await chatStore.loadTabs();
      if (canReveal !== undefined && !stillOwnsSwitch()) return false;
      await chatStore.syncActiveEmptyTabToDefaults();
      if (!stillOwnsSwitch()) {
        return false;
      }

      set((state) => ({
        workEntries: entries,
        activeWorkEntryId: entryId,
        loadingWorkEntryId: null,
        archiveOverlayChatId: null,
        activeSummary: null,
        activeArchiveData: null,
        initialized: true,
        ...clearedOrgDefaultChatsError(state, projectId),
      }));
      if (persistsCoworkSelection(get().scopedWorkspaceId, projectId)) {
        void window.api.savePreferences({
          lastActiveContext: {
            kind: 'cowork',
            workspaceId: projectId,
            workEntryId: entryId,
          },
        });
      }
      return true;
    },

    createChatProject: async (
      name: string,
      submissionId?: string,
    ): Promise<ChatProjectData> => {
      const response = await window.api.chatProject.create({
        name,
        ...(submissionId !== undefined ? { submissionId } : {}),
      });
      set((state) => ({
        chatProjects: sortChatProjects([
          ...state.chatProjects.filter(
            (project) => project.id !== response.project.id,
          ),
          response.project,
        ]),
        chatProjectsLoaded: true,
      }));
      return response.project;
    },

    createChatProjectFromBlueprint: async (
      blueprint: DesktopBlueprintCatalogEntry,
      name: string,
    ): Promise<CreateChatProjectFromTemplateResponse> => {
      const response = await window.api.chatProject.createFromTemplate({
        template: blueprint.document,
        sourceTemplate: {
          externalId: blueprint.externalId,
          contentHash: blueprint.contentHash,
        },
        curated: true,
        name,
      });
      set((state) => ({
        chatProjects: sortChatProjects([
          ...state.chatProjects,
          response.project,
        ]),
        chatProjectsLoaded: true,
      }));
      return response;
    },

    createChatProjectFromSharedTemplate: async (
      template,
      name,
    ): Promise<CreateChatProjectFromTemplateResponse> => {
      const response = await window.api.chatProject.createFromTemplate({
        seed: 'shared',
        sourceTemplate: {
          externalId: template.externalId,
          contentHash: template.pinnedContentHash,
        },
        name,
      });
      set((state) => ({
        chatProjects: sortChatProjects([
          ...state.chatProjects,
          response.project,
        ]),
        chatProjectsLoaded: true,
      }));
      return response;
    },

    createOrgCoworkProject: async (
      request: CreateOrgCoworkProjectRequest,
    ): Promise<CreateOrgCoworkProjectResult> => {
      const result = await window.api.chatProject.createOrgCowork(request);
      if (result.ok) {
        await get()
          .loadChatProjects()
          .catch((): undefined => undefined);
      }
      return result;
    },

    updateChatProject: async (req: UpdateChatProjectRequest): Promise<void> => {
      const previousProject = get().chatProjects.find(
        (project) => project.id === req.projectId,
      );
      if (!previousProject) {
        throw new Error('Chat project not found');
      }

      await window.api.chatProject.update(req);
      let defaultPluginSelections = req.defaultPluginSelections;
      if (get().scopedWorkspaceId === null) {
        if (defaultPluginSelections === undefined) {
          await useProjectsStore.getState().loadProjects({ silent: true });
        } else {
          try {
            const settled: { by?: ProjectsLoadResult } = {};
            await useProjectsStore.getState().loadProjects({
              silent: true,
              requireSuccess: true,
              onSettled: (result) => {
                settled.by = result;
              },
            });
            const settledBy = settled.by;
            const decided = settledBy?.items.find(
              (project) => project.id === req.projectId,
            );
            if (
              settledBy !== undefined &&
              settledBy.stale !== true &&
              !(settledBy.warnings ?? []).some(
                (warning) => warning.workspaceId === req.projectId,
              ) &&
              decided?.type === 'cowork' &&
              decided.defaultPluginSelections !== undefined
            )
              defaultPluginSelections = decided.defaultPluginSelections;
          } catch (error) {
            reportClientAppError(error);
          }
        }
      }

      const nextProjects = sortChatProjects(
        get().chatProjects.map((project) =>
          project.id === req.projectId
            ? {
                ...withStartPagePatch(project, req.startPage),
                ...(req.name !== undefined ? { name: req.name.trim() } : {}),
                ...(defaultPluginSelections !== undefined
                  ? { defaultPluginSelections }
                  : {}),
                ...(req.color !== undefined ? { color: req.color } : {}),
                ...(req.description !== undefined
                  ? { description: req.description }
                  : {}),
                ...(req.defaultModel !== undefined
                  ? { defaultModel: req.defaultModel }
                  : {}),
                ...(req.defaultPresetId !== undefined
                  ? { defaultPresetId: req.defaultPresetId }
                  : {}),
                ...(req.presets !== undefined ? { presets: req.presets } : {}),
                ...(req.archiveRetentionDays !== undefined
                  ? { archiveRetentionDays: req.archiveRetentionDays }
                  : {}),
                ...(req.autoArchiveDays !== undefined
                  ? { autoArchiveDays: req.autoArchiveDays }
                  : {}),
                ...(req.alwaysShow !== undefined
                  ? { alwaysShow: req.alwaysShow }
                  : {}),
              }
            : project,
        ),
      );

      set({ chatProjects: nextProjects });

      if (get().activeChatProjectId !== req.projectId) return;

      const activeEntryId = get().activeWorkEntryId;
      if (activeEntryId === null) return;

      const nextProject = nextProjects.find(
        (project) => project.id === req.projectId,
      );
      const chatStore = useChatStore.getState();
      chatStore.setWorktreeDefaultPlugins(
        req.projectId,
        activeEntryId,
        nextProject?.defaultPluginSelections,
      );

      if (req.defaultPluginSelections === undefined) return;

      if (chatSurfaceUsesGlobalPluginDefaults(req.projectId)) {
        chatStore.queueWorktreeTabDiscoveryRefresh(
          req.projectId,
          activeEntryId,
        );
        return;
      }

      const selected = chatStore.selectedWorktree;
      if (
        selected?.projectId !== req.projectId ||
        selected.worktreeId !== activeEntryId
      ) {
        return;
      }

      const wc =
        chatStore.worktreeChats[workEntryKey(req.projectId, activeEntryId)];
      if (!wc) return;

      const activeTab = wc.tabs.find((tab) => tab.id === wc.activeTabId);
      if (!activeTab || activeTab.messages.length > 0) return;

      const previousSelections =
        previousProject.defaultPluginSelections ?? EMPTY_SELECTIONS;
      const activeSelections = activeTab.pluginSelections ?? EMPTY_SELECTIONS;
      if (
        normalizeSelections(activeSelections) ===
        normalizeSelections(previousSelections)
      ) {
        chatStore.setPluginSelections(req.defaultPluginSelections);
      }
    },

    deleteChatProject: async (
      projectId: string,
      confirmedRepositories?: ConfirmedRepositories,
    ): Promise<void> => {
      refuseWebCoreProject(projectId, 'Deleting a project here');
      const chatStore = useChatStore.getState();

      const entries = getSidebarProjectEntries(get(), projectId);
      for (const entry of entries) {
        await chatStore.flushWorktreeTabs(projectId, entry.id);
      }

      await window.api.chatProject.delete({
        projectId,
        chatDisposition: 'delete',
        ...(confirmedRepositories && { confirmedRepositories }),
      });
      removePromptStashesForProject(projectId);
      if (get().scopedWorkspaceId === null) {
        await useProjectsStore.getState().loadProjects({ silent: true });
      }

      for (const entry of entries) {
        notifyWorktreeRemoved(workEntryKey(projectId, entry.id));
        chatStore.cleanupWorktree(projectId, entry.id);
        usePanelLayoutStore
          .getState()
          .disposeLayout(workEntryKey(projectId, entry.id));
        releasePipelinePanelUiForOwner(workEntryKey(projectId, entry.id));
      }

      set((state) => {
        const nextSidebarEntries = { ...state.sidebarEntriesByProject };
        delete nextSidebarEntries[projectId];
        const nextLegacyArchived = { ...state.legacyArchivedByProject };
        delete nextLegacyArchived[projectId];
        return {
          chatProjects: state.chatProjects.filter(
            (project) => project.id !== projectId,
          ),
          sidebarEntriesByProject: nextSidebarEntries,
          legacyArchivedByProject: nextLegacyArchived,
        };
      });

      if (get().activeChatProjectId === projectId) {
        const contextDefaultId = currentDefaultCoworkWorkspaceId();
        const organizationId =
          organizationIdFromDefaultWorkspaceId(contextDefaultId);
        if (organizationId) {
          await window.api.chatProject.ensureOrgDefaultCoworkWorkspace(
            organizationId,
          );
        }
        await get().switchChatProject(contextDefaultId);
      }
    },

    selectWorkEntry: async (
      entryId: string,
      requestedDestinationId?: number,
      options?: { attentionLanding?: boolean },
    ): Promise<boolean> => {
      const destinationRequestId =
        requestedDestinationId ?? ++coworkDestinationRequestId;
      const workspaceId = get().activeChatProjectId;
      const chatStore = useChatStore.getState();
      const selected = chatStore.selectedWorktree;
      const previousActiveEntryId = get().activeWorkEntryId;
      const stableSelection =
        previousActiveEntryId === null
          ? null
          : { projectId: workspaceId, worktreeId: previousActiveEntryId };

      const restoreSupersededSelection = (): void => {
        if (coworkTransientSelectionRequestId !== destinationRequestId) {
          return;
        }
        coworkTransientSelectionRequestId = null;
        if (
          get().activeChatProjectId === workspaceId &&
          get().activeWorkEntryId === entryId
        ) {
          set({ activeWorkEntryId: previousActiveEntryId });
        }
        if (get().loadingWorkEntryId === entryId) {
          set({ loadingWorkEntryId: null });
        }
        const currentSelection = useChatStore.getState().selectedWorktree;
        if (
          currentSelection?.projectId !== workspaceId ||
          currentSelection.worktreeId !== entryId
        ) {
          return;
        }

        useChatStore.setState({ selectedWorktree: stableSelection });
        if (persistsCoworkSelection(get().scopedWorkspaceId, workspaceId)) {
          void window.api.savePreferences({
            lastSelectedWorktreeProjectId: stableSelection?.projectId ?? '',
            lastSelectedWorktreeId: stableSelection?.worktreeId ?? '',
            lastActiveContext:
              stableSelection?.projectId === workspaceId
                ? {
                    kind: 'cowork',
                    workspaceId,
                    workEntryId: stableSelection.worktreeId,
                  }
                : null,
          });
        }
      };

      if (
        get().activeWorkEntryId === entryId &&
        selected?.projectId === workspaceId &&
        selected.worktreeId === entryId &&
        !(
          coworkTransientSelectionRequestId !== null &&
          coworkTransientSelectionEntryId === entryId
        )
      ) {
        if (get().archiveOverlayChatId !== null) {
          set({
            archiveOverlayChatId: null,
            activeSummary: null,
            activeArchiveData: null,
          });
        }
        return true;
      }

      const project = get().chatProjects.find((p) => p.id === workspaceId);
      chatStore.setWorktreeDefaultPlugins(
        workspaceId,
        entryId,
        project?.defaultPluginSelections,
      );
      coworkTransientSelectionRequestId = destinationRequestId;
      coworkTransientSelectionEntryId = entryId;
      chatStore.selectWorktree(workspaceId, entryId, {
        deferTabLoad: true,
        ...(options?.attentionLanding === true
          ? { attentionLanding: true }
          : {}),
      });
      const tabsLoaded =
        useChatStore.getState().worktreeChats[`${workspaceId}/${entryId}`] !==
        undefined;
      set({
        activeWorkEntryId: entryId,
        loadingWorkEntryId: tabsLoaded ? null : entryId,
        archiveOverlayChatId: null,
        activeSummary: null,
        activeArchiveData: null,
      });
      try {
        await chatStore.loadTabs();
      } catch (error) {
        if (
          coworkTransientSelectionRequestId === destinationRequestId &&
          get().loadingWorkEntryId === entryId
        ) {
          set({ loadingWorkEntryId: null });
        }
        throw error;
      }
      const selectionAfterLoad = useChatStore.getState().selectedWorktree;
      if (
        coworkDestinationRequestId !== destinationRequestId ||
        get().activeChatProjectId !== workspaceId ||
        selectionAfterLoad?.projectId !== workspaceId ||
        selectionAfterLoad.worktreeId !== entryId
      ) {
        restoreSupersededSelection();
        return false;
      }
      await chatStore.syncActiveEmptyTabToDefaults();

      const selectionAfterDefaults = useChatStore.getState().selectedWorktree;
      if (
        coworkDestinationRequestId !== destinationRequestId ||
        get().activeChatProjectId !== workspaceId ||
        selectionAfterDefaults?.projectId !== workspaceId ||
        selectionAfterDefaults.worktreeId !== entryId
      ) {
        restoreSupersededSelection();
        return false;
      }

      set({
        activeWorkEntryId: entryId,
        loadingWorkEntryId: null,
        archiveOverlayChatId: null,
        activeSummary: null,
        activeArchiveData: null,
      });
      if (coworkTransientSelectionRequestId === destinationRequestId) {
        coworkTransientSelectionRequestId = null;
      }
      if (persistsCoworkSelection(get().scopedWorkspaceId, workspaceId)) {
        void window.api.savePreferences({
          lastActiveContext: {
            kind: 'cowork',
            workspaceId,
            workEntryId: entryId,
          },
        });
      }
      return true;
    },

    createWorkEntry: async (options = {}): Promise<void> => {
      const workspaceId = get().activeChatProjectId;
      refuseWebCoreProject(workspaceId, 'Creating a task here');
      const destinationRequestId = ++coworkDestinationRequestId;
      const selectionAtRequest = useChatStore.getState().selectedWorktree;
      const movedToAnotherProject = (): boolean => {
        const selection = useChatStore.getState().selectedWorktree;
        const unchanged =
          selection?.projectId === selectionAtRequest?.projectId &&
          selection?.worktreeId === selectionAtRequest?.worktreeId;
        return (
          !unchanged &&
          selection !== null &&
          selection.projectId !== workspaceId
        );
      };
      const stillOwnsDestination = (): boolean =>
        coworkDestinationRequestId === destinationRequestId &&
        get().activeChatProjectId === workspaceId &&
        !movedToAnotherProject();
      const { flushPanelLayoutSavesForProject } =
        await import('@/lib/panels/persistence-bridge');
      const layoutFlush = await flushPanelLayoutSavesForProject(workspaceId);
      const response = await window.api.workEntries.create({
        projectId: workspaceId,
        ...options,
        ...(layoutFlush.settled ? {} : { skipEmptyEntryReuse: true }),
      });
      useSidebarItemGroupsStore
        .getState()
        .confirmCreatedItem(
          { workspaceLocalId: workspaceId },
          options.sidebarItemGroupId ?? null,
          response.entry.id,
        );
      await get().refreshWorkEntries(workspaceId);
      if (!stillOwnsDestination()) return;
      await get().selectWorkEntry(response.entry.id, destinationRequestId);
    },

    renameWorkEntry: async (
      entryId: string,
      title: string | null,
      projectId?: string,
    ): Promise<void> => {
      const resolvedProjectId = projectId ?? get().activeChatProjectId;
      refuseWebCoreProject(resolvedProjectId, 'Renaming a task here');
      await window.api.workEntries.update({
        projectId: resolvedProjectId,
        entryId,
        title,
      });
      if (resolvedProjectId === get().activeChatProjectId) {
        await get().refreshWorkEntries(resolvedProjectId);
      } else {
        await get().loadSidebarProjectEntries(resolvedProjectId);
      }
    },

    setWorkEntryStatus: async (
      entryId: string,
      status: 'active' | 'done',
      projectId?: string,
    ): Promise<void> => {
      const resolvedProjectId = projectId ?? get().activeChatProjectId;
      refuseWebCoreProject(resolvedProjectId, 'Marking a task done here');
      await window.api.workEntries.update({
        projectId: resolvedProjectId,
        entryId,
        status,
      });
      if (resolvedProjectId === get().activeChatProjectId) {
        await get().refreshWorkEntries(resolvedProjectId);
      } else {
        await get().loadSidebarProjectEntries(resolvedProjectId);
      }
    },

    setWorkEntryPinned: async (
      entryId: string,
      pinned: boolean,
      projectId?: string,
    ): Promise<void> => {
      const resolvedProjectId = projectId ?? get().activeChatProjectId;
      refuseWebCoreProject(resolvedProjectId, 'Pinning a task');
      await window.api.workEntries.update({
        projectId: resolvedProjectId,
        entryId,
        pinned,
      });
      if (resolvedProjectId === get().activeChatProjectId) {
        await get().refreshWorkEntries(resolvedProjectId);
      } else {
        await get().loadSidebarProjectEntries(resolvedProjectId);
      }
    },

    reorderWorkEntries: async (
      projectId: string,
      activeEntryId: string,
      overEntryId: string,
    ): Promise<void> => {
      refuseWebCoreProject(projectId, 'Reordering tasks here');
      const previous = getSidebarProjectEntries(get(), projectId);
      const fromIndex = previous.findIndex(
        (entry) => entry.id === activeEntryId,
      );
      const toIndex = previous.findIndex((entry) => entry.id === overEntryId);
      if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return;

      const next = [...previous];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      const isActiveProject = projectId === get().activeChatProjectId;
      set((state) =>
        isActiveProject
          ? { workEntries: next }
          : {
              sidebarEntriesByProject: {
                ...state.sidebarEntriesByProject,
                [projectId]: next,
              },
            },
      );

      try {
        await window.api.workEntries.reorder({
          projectId,
          entryIds: next.map((entry) => entry.id),
        });
      } catch (error) {
        set((state) =>
          isActiveProject
            ? { workEntries: previous }
            : {
                sidebarEntriesByProject: {
                  ...state.sidebarEntriesByProject,
                  [projectId]: previous,
                },
              },
        );
        throw error;
      }
    },

    deleteWorkEntry: async (
      entryId: string,
      projectId?: string,
      options?: { lockAfterArchive?: boolean },
    ): Promise<void> => {
      const resolvedProjectId = projectId ?? get().activeChatProjectId;
      refuseWebCoreProject(resolvedProjectId, 'Deleting a task here');
      const chatStore = useChatStore.getState();

      const archivedContainersStore = useArchivedContainersStore.getState();
      archivedContainersStore.registerPendingContainer({
        workspaceId: resolvedProjectId,
        containerId: entryId,
        kind: 'work-entry',
        name:
          getSidebarProjectEntries(get(), resolvedProjectId).find(
            (entry) => entry.id === entryId,
          )?.title ?? entryId,
        state: options?.lockAfterArchive === true ? 'archived' : 'deleted',
      });
      let persistenceSuppressed = false;
      try {
        await awaitPendingRemovalHoldForE2e();
        await chatStore.flushWorktreeTabs(resolvedProjectId, entryId);
        chatStore.suppressWorktreePersistence(resolvedProjectId, entryId);
        persistenceSuppressed = true;
        const deletion = await window.api.workEntries.delete({
          projectId: resolvedProjectId,
          entryId,
          ...(options?.lockAfterArchive === true
            ? { lockAfterArchive: true }
            : {}),
        });
        if (deletion?.browserCleanupPending) {
          await import('@/stores/githubStore')
            .then(({ useGitHubStore }) => {
              useGitHubStore
                .getState()
                .addToast(
                  'Browser profile retired; physical storage cleanup is pending.',
                  'info',
                  undefined,
                  {
                    category: 'Account',
                    title: 'Browser cleanup',
                    projectId: resolvedProjectId,
                    worktreeId: entryId,
                    forceInApp: true,
                    persistent: true,
                  },
                );
            })
            .catch(() => undefined);
        }
      } catch (error) {
        if (persistenceSuppressed) {
          chatStore.resumeWorktreePersistence(resolvedProjectId, entryId);
        }
        archivedContainersStore.clearPendingContainer(
          resolvedProjectId,
          entryId,
        );
        throw error;
      }
      await archivedContainersStore.loadForWorkspace(resolvedProjectId, {
        trailing: true,
      });
      await get().reconcileArchivedWorkEntry(resolvedProjectId, entryId);
    },

    reconcileArchivedWorkEntry: async (
      resolvedProjectId,
      entryId,
    ): Promise<void> => {
      const chatStore = useChatStore.getState();
      notifyWorktreeRemoved(workEntryKey(resolvedProjectId, entryId));
      chatStore.suppressWorktreePersistence(resolvedProjectId, entryId);
      chatStore.cleanupWorktree(resolvedProjectId, entryId);
      usePanelLayoutStore
        .getState()
        .disposeLayout(workEntryKey(resolvedProjectId, entryId));
      releasePipelinePanelUiForOwner(workEntryKey(resolvedProjectId, entryId));

      if (resolvedProjectId !== get().activeChatProjectId) {
        await get().loadSidebarProjectEntries(resolvedProjectId);
        set((state) => ({
          sidebarEntriesByProject: {
            ...state.sidebarEntriesByProject,
            [resolvedProjectId]: (
              state.sidebarEntriesByProject[resolvedProjectId] ?? []
            ).filter((entry) => entry.id !== entryId),
          },
        }));
        return;
      }

      set((state) => ({
        workEntries: state.workEntries.filter((entry) => entry.id !== entryId),
      }));
      await get().refreshWorkEntries(resolvedProjectId);
      set((state) => ({
        workEntries: state.workEntries.filter((entry) => entry.id !== entryId),
      }));
      await get().leaveRemovedWorkEntry(resolvedProjectId, entryId);
    },

    leaveRemovedWorkEntry: async (projectId, entryId): Promise<void> => {
      if (
        projectId !== get().activeChatProjectId ||
        get().activeWorkEntryId !== entryId
      )
        return;
      set({ activeWorkEntryId: null, loadingWorkEntryId: null });
      const chatStore = useChatStore.getState();
      const selected = chatStore.selectedWorktree;
      if (selected?.projectId === projectId && selected.worktreeId === entryId)
        chatStore.deselectWorktree();
      const next = get().workEntries.find((entry) => entry.id !== entryId);
      if (next) {
        await get().selectWorkEntry(next.id);
      } else if (
        (projectId !== APP_ADVISOR_PROJECT_ID && isBotProjectId(projectId)) ||
        (projectId === APP_ADVISOR_PROJECT_ID &&
          get().scopedWorkspaceId === APP_ADVISOR_PROJECT_ID &&
          (await readInstalledOrchestratorPrimaryChatId()) !== null)
      ) {
        if (get().activeChatProjectId !== projectId) return;
        await get().selectWorkEntry(BOT_PRIMARY_SCOPE_ID);
      } else {
        await get().createWorkEntry();
      }
    },

    startNewChat: async (): Promise<void> => {
      const activeProjectId = get().activeChatProjectId;
      const pressedEntryId = get().activeWorkEntryId;
      const chatStore = useChatStore.getState();

      await chatStore.ensureModelDefaultsLoaded();

      const entryId = get().activeWorkEntryId;
      const inBotPrimaryScope =
        entryId === BOT_PRIMARY_SCOPE_ID && isBotProjectId(activeProjectId);
      if (entryId === null) {
        await get().createWorkEntry();
        return;
      }

      chatStore.selectWorktree(activeProjectId, entryId);

      const key = workEntryKey(activeProjectId, entryId);
      const recordPress = (id: string): void => {
        if (entryId === pressedEntryId) recordLayoutChoice(key, id);
      };
      const wc = useChatStore.getState().worktreeChats[key];
      const activeTab = wc?.tabs.find((tab) => tab.id === wc.activeTabId);
      if (
        activeTab &&
        activeTab.kind !== 'file' &&
        activeTab.messages.length === 0 &&
        !(inBotPrimaryScope && activeTab.role === 'primary')
      ) {
        recordPress(activeTab.id);
        await chatStore.syncActiveEmptyTabToDefaults();
        set({
          archiveOverlayChatId: null,
          activeSummary: null,
          activeArchiveData: null,
        });
        return;
      }

      const id = crypto.randomUUID();
      chatStore.createTabWithId(id);
      recordPress(id);
      set({
        archiveOverlayChatId: null,
        activeSummary: null,
        activeArchiveData: null,
      });
    },

    dismissColdStart: (): void => {
      if (get().coldStartDismissed) return;
      set({ coldStartDismissed: true });
    },

    createStandaloneChatWithMessage: async ({
      recovery,
      chatProjectId,
      message,
      chatId: requestedChatId,
      initialMessageId,
      localAccountEpoch,
      homeSubmission,
      onChatCreated,
      config,
    }: {
      chatProjectId?: string;
      message: string;
      chatId?: string;
      initialMessageId?: string;
      localAccountEpoch?: number;
      homeSubmission?: HomeSubmission;
      onChatCreated?: (location: {
        projectId: string;
        worktreeId: string;
        chatId: string;
      }) => void;
      config?: {
        model?: ChatModel;
        planMode?: boolean;
        modelExplicitlyChosen?: boolean;
        modelSelectionMode?: 'auto';
        thinkingLevel?: ThinkingLevel;
        speed?: CodexSpeed;
        fastMode?: boolean;
        attachments?: AttachmentMeta[];
        scheduledSendDraft?: { runAt: string };
        pluginSelections?: ChatTabPluginSelections;
        disabledGlobalPluginSelections?: PluginSelectionTombstones;
        fileReferences?: FileReference[];
        attachmentPaths?: string[];
        attachmentPromptContexts?: ChatAttachmentPromptContext[];
        approvalMode?: ApprovalMode;
      };
      recovery?: StandaloneChatRecovery;
    }): Promise<string> => {
      const checkOwner = (): void => {
        if (!ownsLocalSend(localAccountEpoch))
          throw new Error('Chat owner changed');
      };
      checkOwner();
      const resolvedChatProjectId =
        chatProjectId ?? currentDefaultCoworkWorkspaceId();
      const { createResponse, previousEntryId, chatStore, chatId } =
        await withoutStarterChats(resolvedChatProjectId, async () => {
          const openedBefore = initializeInFlight
            ? undefined
            : openedFirstEntry;
          await get().initialize();
          checkOwner();

          if (isOrgDefaultCoworkWorkspaceId(resolvedChatProjectId)) {
            const organizationId = await requireOrgDefaultChatsEligibility(
              resolvedChatProjectId,
            );
            checkOwner();
            if (
              !get().chatProjects.some(
                (project) => project.id === resolvedChatProjectId,
              )
            ) {
              if (
                organizationId &&
                typeof window.api.chatProject
                  .ensureOrgDefaultCoworkWorkspace === 'function'
              ) {
                try {
                  await window.api.chatProject.ensureOrgDefaultCoworkWorkspace(
                    organizationId,
                  );
                } catch (error) {
                  throw new OrgDefaultChatsUnavailableError(
                    resolvedChatProjectId,
                    {
                      cause: error,
                    },
                  );
                }
              }
              checkOwner();
              await get().loadChatProjects();
              checkOwner();
            }
            if (
              !get().chatProjects.some(
                (project) => project.id === resolvedChatProjectId,
              )
            ) {
              throw new OrgDefaultChatsUnavailableError(resolvedChatProjectId);
            }
          }

          if (get().activeChatProjectId !== resolvedChatProjectId) {
            const switched = await get().switchChatProject(
              resolvedChatProjectId,
            );
            checkOwner();
            if (!switched) {
              throw new Error('Cowork project switch was superseded');
            }
          }

          const previousEntryId = get().activeWorkEntryId;

          const opened =
            openedFirstEntry !== openedBefore &&
            openedFirstEntry?.projectId === resolvedChatProjectId &&
            openedFirstEntry.entry.id === previousEntryId
              ? openedFirstEntry.entry
              : undefined;
          if (opened) openedFirstEntry = undefined;
          const createResponse = opened
            ? { entry: opened, reusedExistingEmpty: true }
            : await window.api.workEntries.create({
                projectId: resolvedChatProjectId,
              });
          checkOwner();
          const entryId = createResponse.entry.id;
          markStartPageSuppressed(`${resolvedChatProjectId}/${entryId}`);
          await get().refreshWorkEntries(resolvedChatProjectId);
          checkOwner();
          await get().selectWorkEntry(entryId);
          checkOwner();

          const chatStore = useChatStore.getState();
          const chatId = requestedChatId ?? crypto.randomUUID();
          onChatCreated?.({
            projectId: resolvedChatProjectId,
            worktreeId: entryId,
            chatId,
          });
          chatStore.createTab({
            projectId: resolvedChatProjectId,
            worktreeId: entryId,
            id: chatId,
            replaceActiveEmpty: true,
            model: config?.model,
            planMode: config?.planMode,
            modelExplicitlyChosen: config?.modelExplicitlyChosen === true,
            thinkingLevel: config?.thinkingLevel,
            pluginSelections: config?.pluginSelections,
          });
          return { createResponse, previousEntryId, chatStore, chatId };
        });
      const entryId = createResponse.entry.id;

      const target = {
        projectId: resolvedChatProjectId,
        worktreeId: entryId,
        chatId,
      };

      const firstUserMessageId =
        homeSubmission?.userMessageId ??
        initialMessageId ??
        crypto.randomUUID();
      recovery?.onCreated(target);
      try {
        await chatStore.ensureWorktreeHasChatTab({
          projectId: resolvedChatProjectId,
          worktreeId: entryId,
        });
        checkOwner();
        if (config?.modelSelectionMode === 'auto') {
          await useChatStore.getState().setModelSelectionMode('auto', target);
          checkOwner();
        }
        if (config?.speed !== undefined) {
          await useChatStore.getState().setSpeed(config.speed, target);
        } else if (config?.fastMode !== undefined) {
          await useChatStore.getState().setFastMode(config.fastMode, target);
        }

        checkOwner();
        if (config?.approvalMode) {
          await chatStore.setTabApprovalMode(target, config.approvalMode);
          checkOwner();
        }

        const disabledDefaults = config?.disabledGlobalPluginSelections;
        if (disabledDefaults && hasAnyTombstones(disabledDefaults)) {
          await applyNewChatPluginSelections(useChatStore.getState, target, {
            pluginSelections:
              config?.pluginSelections ?? emptyPluginSelections(),
            disabledGlobalPluginSelections: disabledDefaults,
          });
        }

        checkOwner();
        const attachments =
          config?.attachments ??
          attachmentMetasFromPaths(
            config?.attachmentPaths,
            config?.attachmentPromptContexts,
          ) ??
          [];
        if (
          message.trim().length > 0 ||
          (homeSubmission && attachments.length > 0)
        ) {
          let initialTurnAccepted = false;
          let staysInChat = false;
          let refused = false;
          let departed = false;
          homeSubmission?.onSending();
          await useChatStore
            .getState()
            .sendMessage(message, config?.fileReferences, target, undefined, {
              throwOnDispatchFailure: true,
              localAccountEpoch,
              ...(homeSubmission
                ? {
                    submittedAt: homeSubmission.submittedAt,
                    onPreDispatchRejected: (): void => {
                      refused = true;
                    },
                    onOwnerChanged: (): void => {
                      departed = true;
                      homeSubmission.onOwnerChanged();
                    },
                    onDispatchUncertain: (): void => {
                      staysInChat = true;
                      homeSubmission.onDispatchUncertain();
                    },
                    onDispatchRejected: (refusal): void => {
                      if (!wasSavedThenRefused(refusal)) return;
                      staysInChat = true;
                      homeSubmission.onDispatchUncertain();
                    },
                  }
                : {}),
              userMessageId: recovery?.userMessageId ?? firstUserMessageId,
              ...(initialMessageId || recovery
                ? {
                    userMessageId: initialMessageId ?? recovery?.userMessageId,
                    throwOnDispatchFailure: true,
                    onDispatchAccepted: (): void => {
                      initialTurnAccepted = true;
                      recovery?.onSubmitted();
                    },
                  }
                : {}),
              attachmentPaths:
                attachments.length > 0
                  ? attachments.map((attachment) => attachment.absolutePath)
                  : undefined,
              attachmentPromptContexts:
                buildAttachmentPromptContexts(attachments),
            })
            .catch((error: unknown) => {
              if (!staysInChat) throw error;
            });
          if (departed) return chatId;
          if (refused && !staysInChat && ownsLocalSend(localAccountEpoch))
            throw new Error('The initial message was refused before dispatch.');
          checkOwner();
          if (recovery && !initialTurnAccepted)
            throw new Error('The repair message was not accepted.');
          if (initialMessageId && !initialTurnAccepted)
            throw new Error('The initial message has not been acknowledged');
        } else {
          useChatStore.getState().addPendingAttachments(attachments, target);
          if (config?.scheduledSendDraft) {
            await useChatStore
              .getState()
              .setScheduledSendDraft(config.scheduledSendDraft, target);
          }
          await useChatStore
            .getState()
            .flushWorktreeTabs(resolvedChatProjectId, entryId);
        }
      } catch (error: unknown) {
        if (!ownsLocalSend(localAccountEpoch) || initialMessageId || recovery)
          throw error;
        const missingFolder = resolveCoworkFolderMissing(
          error,
          resolvedChatProjectId,
        );
        if (missingFolder) {
          try {
            await window.api.chatProject.rollbackUnstartedSend({
              workspaceId: resolvedChatProjectId,
              worktreeId: entryId,
              chatId,
              userMessageId: firstUserMessageId,
              ...(!createResponse.reusedExistingEmpty
                ? { entryCreatedAt: createResponse.entry.createdAt }
                : {}),
            });
            await get().refreshWorkEntries(resolvedChatProjectId);
          } catch (cleanupError) {
            const failure = Object.assign(
              new Error(
                `${missingFolder.message} Couldn't remove the empty chat.`,
              ),
              {
                code: missingFolder.code,
                workspaceId: missingFolder.workspaceId,
                folderName: missingFolder.folderName,
              },
            );
            Object.defineProperty(failure, 'cause', { value: cleanupError });
            throw failure;
          }
          throw error;
        }
        useChatStore.getState().closeTab(chatId, {
          projectId: resolvedChatProjectId,
          worktreeId: entryId,
          force: true,
        });
        if (!createResponse.reusedExistingEmpty) {
          try {
            await get().deleteWorkEntry(entryId, resolvedChatProjectId);
          } catch {}
        }
        if (
          ownsLocalSend(localAccountEpoch) &&
          previousEntryId !== null &&
          get().activeChatProjectId === resolvedChatProjectId &&
          get().workEntries.some((entry) => entry.id === previousEntryId)
        ) {
          await get().selectWorkEntry(previousEntryId);
        }
        throw error;
      }

      checkOwner();
      get().dismissColdStart();
      await get()
        .refreshWorkEntries(resolvedChatProjectId)
        .catch(reportClientAppError);
      return chatId;
    },

    createWorkEntryChatWithMessage: async ({
      chatId,
      entryId: precreatedEntryId,
      removeEntryOnFailure,
      replaceActiveEmpty: requestedReplaceActiveEmpty,
      message,
      title,
      config,
      sendOptions,
    }): Promise<string> => {
      const localAccountEpoch = sendOptions?.localAccountEpoch;
      const resolvedChatId = chatId ?? crypto.randomUUID();
      let departed = false;
      const ownsPrompt = (): boolean =>
        !departed && ownsLocalSend(localAccountEpoch);
      const followsPrompt = (): boolean => followsLocalSend(localAccountEpoch);
      if (!followsPrompt()) return resolvedChatId;
      const projectId = get().activeChatProjectId;
      const previousEntryId = get().activeWorkEntryId;
      const primaryScope =
        precreatedEntryId === BOT_PRIMARY_SCOPE_ID && isBotProjectId(projectId);

      let entryId: string;
      let shouldRemoveEntryOnFailure =
        !primaryScope && removeEntryOnFailure === true;
      let replaceActiveEmpty =
        !primaryScope && requestedReplaceActiveEmpty === true;
      if (precreatedEntryId !== undefined) {
        entryId = precreatedEntryId;
      } else {
        const createResponse = await window.api.workEntries.create({
          projectId,
        });
        if (!followsPrompt()) return resolvedChatId;
        entryId = createResponse.entry.id;
        shouldRemoveEntryOnFailure = !createResponse.reusedExistingEmpty;
        replaceActiveEmpty = true;
      }
      const userMessageId = sendOptions?.userMessageId || undefined;
      const survivingTab = (): ChatTab | undefined => {
        const tabs =
          useChatStore.getState().worktreeChats[
            workEntryKey(projectId, entryId)
          ]?.tabs ?? [];
        return (
          tabs.find((tab) => tab.role === 'primary') ??
          tabs.find((tab) => tab.id !== resolvedChatId && tab.kind !== 'file')
        );
      };
      const keepAsDraft = (tabId: string): string => {
        returnRefusedText(
          tabId,
          message,
          useWorkspaceContextStore.getState().accountEpoch,
          config?.fileReferences,
          config?.attachmentPaths,
          newComposerMessageId(),
        );
        return tabId;
      };
      const returnToPrimary = (
        chatId = survivingTab()?.id,
      ): string | undefined =>
        chatId !== undefined &&
        returnRefusedText(
          chatId,
          message,
          localAccountEpoch,
          config?.fileReferences,
          config?.attachmentPaths,
          userMessageId,
        )
          ? chatId
          : undefined;
      const keepInPrimary = (chatId: string): string | undefined =>
        sendOptions?.asDraft === true || !ownsPrompt()
          ? keepAsDraft(chatId)
          : localAccountEpoch === undefined
            ? undefined
            : returnToPrimary(chatId);
      const keepUntilPrimaryLoads = (): void => {
        const stop = useChatStore.subscribe(() => {
          const loaded = survivingTab();
          if (followsPrompt() && !loaded) return;
          stop();
          if (loaded && followsPrompt()) keepInPrimary(loaded.id);
        });
      };
      if (primaryScope) {
        const selected = await get()
          .selectWorkEntry(entryId)
          .catch((error: unknown) => {
            reportClientAppError(error);
            return false;
          });
        if (!followsPrompt()) return resolvedChatId;
        if (!selected || !survivingTab()) {
          const waiting =
            survivingTab()?.id ?? (await readListedPrimaryChatId(projectId));
          if (!followsPrompt()) return resolvedChatId;
          const keptIn = waiting === null ? undefined : keepInPrimary(waiting);
          if (keptIn !== undefined) {
            tellPromptWaits(
              { projectId, worktreeId: entryId, chatId: keptIn },
              true,
            );
            return keptIn;
          }
          if (waiting !== null || localAccountEpoch === undefined)
            throw new Error("This Bot's Primary chat isn't available.");
          keepUntilPrimaryLoads();
          tellPromptWaits(
            { projectId, worktreeId: entryId, chatId: resolvedChatId },
            false,
          );
          return resolvedChatId;
        }
      } else {
        markStartPageSuppressed(`${projectId}/${entryId}`);
        await get().refreshWorkEntries(projectId);
        if (!followsPrompt()) return resolvedChatId;
        if (!get().workEntries.some((entry) => entry.id === entryId)) {
          throw new Error(`Unknown pre-created work entry ${entryId}`);
        }
        await get().selectWorkEntry(entryId);
      }

      if (!followsPrompt()) return resolvedChatId;
      const asDraft = sendOptions?.asDraft === true || !ownsPrompt();
      const chatStore = useChatStore.getState();
      const primaryTab = asDraft && primaryScope ? survivingTab() : undefined;
      if (primaryTab) {
        chatStore.switchTab(primaryTab.id, { projectId, worktreeId: entryId });
        return keepAsDraft(primaryTab.id);
      }
      chatStore.createTab({
        projectId,
        worktreeId: entryId,
        id: resolvedChatId,
        ...(title !== undefined ? { title } : {}),
        replaceActiveEmpty,
        model: config?.model,
        planMode: config?.planMode,
        modelExplicitlyChosen: config?.model !== undefined,
        thinkingLevel: config?.thinkingLevel,
        modelConfig: config?.modelConfig,
        pluginSelections: config?.pluginSelections,
        ...(config?.approvalMode ? { approvalMode: config.approvalMode } : {}),
        ...(config?.interfaceMode
          ? { interfaceMode: config.interfaceMode }
          : {}),
      });

      const target = {
        projectId,
        worktreeId: entryId,
        chatId: resolvedChatId,
      };
      if (asDraft) return keepAsDraft(resolvedChatId);
      if (!ownsPrompt()) return resolvedChatId;
      const submittedAt = Date.now();
      const presented =
        userMessageId !== undefined &&
        useChatStore.getState().presentProvisionalFirstSend(target, {
          userMessageId,
          submittedAt,
          text: message,
          ...(config?.fileReferences
            ? { fileReferences: config.fileReferences }
            : {}),
          ...(config?.attachmentPaths
            ? { attachmentPaths: config.attachmentPaths }
            : {}),
        });
      if (
        userMessageId !== undefined &&
        !presented &&
        (message.trim() !== '' || (config?.attachmentPaths?.length ?? 0) > 0)
      )
        reportClientAppError(
          new Error("A quick prompt couldn't show in its new chat at once."),
        );
      let refused = false;
      let restored = false;
      let staysInChat = false;
      const onPreDispatchRejected = (): boolean => {
        if (refused || staysInChat || !ownsPrompt()) return restored;
        refused = true;
        if (localAccountEpoch === undefined) {
          if (presented && userMessageId !== undefined)
            useChatStore
              .getState()
              .withdrawProvisionalFirstSend(target, userMessageId);
          return false;
        }
        restored = returnRefusedText(
          resolvedChatId,
          message,
          localAccountEpoch,
          config?.fileReferences,
          config?.attachmentPaths,
          userMessageId,
        );
        if (restored && presented && userMessageId !== undefined)
          useChatStore
            .getState()
            .withdrawProvisionalFirstSend(target, userMessageId);
        return restored;
      };
      const presentation =
        presented && userMessageId !== undefined
          ? {
              userMessageId,
              submittedAt,
              onPreDispatchRejected,
              onQueuedWithoutDispatch: (): void => {
                useChatStore
                  .getState()
                  .handOffProvisionalFirstSend(target, userMessageId);
              },
            }
          : {
              ...(userMessageId !== undefined ? { userMessageId } : {}),
              onPreDispatchRejected,
            };

      try {
        if (primaryScope) {
          const creation = await pendingTabCreation(
            projectId,
            entryId,
            resolvedChatId,
          )?.catch((error: unknown) => {
            reportClientAppError(error);
            return 'rejected';
          });
          if (!ownsPrompt()) return resolvedChatId;
          if (creation !== 'accepted') {
            if (localAccountEpoch !== undefined) {
              const returnedTo = returnToPrimary();
              if (returnedTo !== undefined) {
                const state = useChatStore.getState();
                if (presented && userMessageId)
                  state.withdrawProvisionalFirstSend(target, userMessageId);
                state.switchTab(returnedTo, {
                  projectId,
                  worktreeId: entryId,
                });
                return returnedTo;
              }
              onPreDispatchRejected();
              return resolvedChatId;
            }
            throw new Error(
              "This Bot's Primary chat can't take a new tab now.",
            );
          }
        }
        if (!ownsPrompt()) return resolvedChatId;
        await useChatStore
          .getState()
          .sendMessage(message, config?.fileReferences, target, undefined, {
            attachmentPaths: config?.attachmentPaths,
            attachmentPromptContexts: config?.attachmentPromptContexts,
            ...(sendOptions?.initiationSource
              ? { initiationSource: sendOptions.initiationSource }
              : {}),
            ...(sendOptions?.automationName
              ? { automationName: sendOptions.automationName }
              : {}),
            localAccountEpoch,
            ...(localAccountEpoch !== undefined
              ? { personalPrompt: true as const }
              : {}),
            onOwnerChanged: () => {
              departed = true;
            },
            onDispatchUncertain: () => {
              staysInChat = true;
            },
            onDispatchRejected: (reason) => {
              if (wasSavedThenRefused(reason)) staysInChat = true;
              else if (reason && localAccountEpoch !== undefined)
                onPreDispatchRejected();
            },
            ...presentation,
            ...(sendOptions?.planMode !== undefined
              ? { planMode: sendOptions.planMode }
              : {}),
            ...(sendOptions?.packageOverlay
              ? { packageOverlay: sendOptions.packageOverlay }
              : {}),
            throwOnDispatchFailure: true,
          });
        if (staysInChat || !ownsPrompt()) return resolvedChatId;
        if (refused && localAccountEpoch === undefined && message.trim() !== '')
          returnRefusedText(resolvedChatId, message, localAccountEpoch);
      } catch (error: unknown) {
        if (
          staysInChat ||
          !ownsPrompt() ||
          (refused && localAccountEpoch !== undefined)
        )
          return resolvedChatId;
        useChatStore.getState().closeTab(resolvedChatId, {
          projectId,
          worktreeId: entryId,
          force: true,
        });
        if (shouldRemoveEntryOnFailure) {
          try {
            await get().deleteWorkEntry(entryId, projectId);
          } catch {}
        }
        if (
          ownsPrompt() &&
          previousEntryId !== null &&
          get().activeChatProjectId === projectId &&
          get().workEntries.some((entry) => entry.id === previousEntryId)
        ) {
          await get().selectWorkEntry(previousEntryId);
        }
        throw error;
      }

      await get().refreshWorkEntries(projectId).catch(reportClientAppError);
      return resolvedChatId;
    },

    selectChat: async (chatId: string): Promise<boolean> => {
      const activeProjectId = get().activeChatProjectId;
      if (isWebCoreScope(activeProjectId)) return false;
      const destinationRequestId = ++coworkDestinationRequestId;
      const resolved = await resolveChatOwner(activeProjectId, chatId);
      if (
        coworkDestinationRequestId !== destinationRequestId ||
        get().activeChatProjectId !== activeProjectId
      ) {
        return false;
      }
      if (resolved.entryId !== null) {
        const endLanding =
          resolved.entryId === BOT_PRIMARY_SCOPE_ID &&
          isBotProjectId(activeProjectId)
            ? beginBotScopeLanding(activeProjectId, chatId)
            : null;
        let selected: boolean;
        try {
          selected = await get().selectWorkEntry(
            resolved.entryId,
            destinationRequestId,
          );
          if (selected) useChatStore.getState().switchTab(chatId);
        } finally {
          endLanding?.();
        }
        if (!selected) {
          return false;
        }
        const selectedChat =
          useChatStore.getState().worktreeChats[
            workEntryKey(activeProjectId, resolved.entryId)
          ];
        return (
          selectedChat?.activeTabId === chatId &&
          selectedChat.tabs.some((tab) => tab.id === chatId)
        );
      }
      if (resolved.archivedInEntryId !== null) {
        const selected = await get().selectWorkEntry(
          resolved.archivedInEntryId,
          destinationRequestId,
        );
        if (!selected) {
          return false;
        }
        const detail = {
          projectId: activeProjectId,
          worktreeId: resolved.archivedInEntryId,
          chatId,
        };
        requestAnimationFrame(() => {
          window.dispatchEvent(
            new CustomEvent(WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT, {
              detail,
            }),
          );
        });
        return true;
      }

      await get().selectArchivedChat(chatId);
      return (
        get().archiveOverlayChatId === chatId &&
        get().activeArchiveData !== null
      );
    },

    selectArchivedChat: async (chatId: string): Promise<void> => {
      refuseWebCoreProject(get().activeChatProjectId, 'Legacy archives');
      ++coworkDestinationRequestId;
      const activeProjectId = get().activeChatProjectId;

      set({
        archiveOverlayChatId: chatId,
        activeSummary: SUMMARY_LOADING,
        activeArchiveData: null,
      });
      try {
        const response = await window.api.standaloneChat.readArchive({
          chatId,
          projectId: activeProjectId,
        });
        if (get().archiveOverlayChatId === chatId) {
          set({
            activeSummary: response.summary,
            activeArchiveData: buildActiveArchiveData(response),
          });
        }
      } catch {
        if (get().archiveOverlayChatId === chatId) {
          set({
            archiveOverlayChatId: null,
            activeSummary: null,
            activeArchiveData: null,
          });
        }
      }
    },

    selectArchive: async (chatId: string): Promise<void> => {
      await get().selectArchivedChat(chatId);
    },

    closeArchiveOverlay: (): void => {
      if (get().archiveOverlayChatId === null) return;
      set({
        archiveOverlayChatId: null,
        activeSummary: null,
        activeArchiveData: null,
      });
    },

    resumeArchivedChat: async (chatId: string): Promise<void> => {
      const projectId = get().activeChatProjectId;
      refuseWebCoreProject(projectId, 'Resuming an archived chat');

      const created = await window.api.workEntries.create({ projectId });
      const entryId = created.entry.id;
      const response = await window.api.standaloneChat.resumeArchive({
        projectId,
        chatId,
        mode: 'resume',
        destinationEntryId: entryId,
      });
      const resumedTab = hydratePersistedChatTab(response.tab);

      await get().selectWorkEntry(entryId);
      await useChatStore
        .getState()
        .insertClonedStandaloneTab(projectId, entryId, resumedTab, true, true);
      await get().refreshWorkEntries(projectId);

      set({
        archiveOverlayChatId: null,
        activeSummary: null,
        activeArchiveData: null,
      });
    },

    loadSidebarProjectEntries: async (projectId: string): Promise<void> => {
      if (projectId === get().activeChatProjectId) {
        return;
      }
      if (isWebCoreScope(projectId)) return;
      if (
        !isBotProjectId(projectId) &&
        isKnownUnregisteredCoworkProject(get(), projectId)
      ) {
        throw classifyError(
          new CoworkProjectNotListedError(projectId),
          'external.service_unavailable',
        );
      }
      const revision = workEntrySnapshotRevisions.get(projectId) ?? 0;
      const response = await window.api.workEntries.list({ projectId });
      if (revision !== (workEntrySnapshotRevisions.get(projectId) ?? 0)) {
        await get().refreshWorkEntries(
          projectId,
          () => get().activeChatProjectId !== projectId,
        );
        return;
      }
      if (get().activeChatProjectId === projectId) {
        syncCoworkWorkEntryCount(projectId, response.entries);
        return;
      }
      get().applyWorkEntriesSnapshot(projectId, response.entries);
    },

    loadLegacyArchivedChats: async (projectId: string): Promise<void> => {
      const response = isWebCoreScope(projectId)
        ? { chats: [] }
        : await window.api.standaloneChat.list(projectId);
      const archived = response.chats.filter((chat) => chat.archived === true);
      set((state) => ({
        legacyArchivedByProject: {
          ...state.legacyArchivedByProject,
          [projectId]: archived,
        },
      }));
    },

    cancelPendingWorkEntryNavigation: (): void => {
      ++coworkDestinationRequestId;
      ++switchChatProjectRequestId;
    },

    clearActiveWorkEntry: (): void => {
      set({
        activeWorkEntryId: null,
        loadingWorkEntryId: null,
        archiveOverlayChatId: null,
        activeSummary: null,
        activeArchiveData: null,
      });
    },

    openWorkEntryFromSidebar: async (
      projectId: string,
      entryId: string,
    ): Promise<void> => {
      const navigationRequestId = ++coworkDestinationRequestId;
      if (!get().initialized) {
        await get().initialize({ projectId, entryId, attentionLanding: true });
        if (coworkDestinationRequestId !== navigationRequestId) {
          if (
            get().activeChatProjectId === projectId &&
            get().activeWorkEntryId === entryId
          ) {
            get().clearActiveWorkEntry();
          }
          const selectedWorktree = useChatStore.getState().selectedWorktree;
          if (
            selectedWorktree?.projectId === projectId &&
            selectedWorktree.worktreeId === entryId
          ) {
            useChatStore.getState().deselectWorktree();
          }
          return;
        }
      }
      if (get().activeChatProjectId !== projectId) {
        const switched = await get().switchChatProject(projectId, entryId, {
          attentionLanding: true,
        });
        if (!switched) return;
      }
      const switchRequestId = switchChatProjectRequestId;
      if (!get().workEntries.some((entry) => entry.id === entryId)) {
        await get().refreshWorkEntries(
          projectId,
          () =>
            get().activeChatProjectId === projectId &&
            switchChatProjectRequestId === switchRequestId &&
            coworkDestinationRequestId === navigationRequestId,
        );
      }
      if (
        get().activeChatProjectId !== projectId ||
        switchChatProjectRequestId !== switchRequestId ||
        coworkDestinationRequestId !== navigationRequestId
      ) {
        return;
      }
      await get().selectWorkEntry(entryId, undefined, {
        attentionLanding: true,
      });
    },

    openArchivedChatFromSidebar: async (
      projectId: string,
      chatId: string,
    ): Promise<void> => {
      if (!get().initialized) {
        await get().initialize();
      }
      if (get().activeChatProjectId !== projectId) {
        const switched = await get().switchChatProject(projectId);
        if (!switched) return;
      }
      await get().selectArchive(chatId);
    },

    createWorkEntryInProject: async (
      projectId: string,
      options = {},
    ): Promise<void> => {
      const organizationId = organizationIdFromDefaultWorkspaceId(projectId);
      const missingOrgDefault =
        organizationId !== null &&
        !get().chatProjects.some((project) => project.id === projectId);
      if (missingOrgDefault && organizationId) {
        set({
          activeChatProjectId: projectId,
          activeWorkEntryId: null,
          loadingWorkEntryId: null,
          workEntries: [],
          archiveOverlayChatId: null,
          activeSummary: null,
          activeArchiveData: null,
          orgDefaultChatsError: null,
        });
      }
      if (organizationId) {
        try {
          await requireOrgDefaultChatsEligibility(projectId);
          if (!missingOrgDefault) {
            set({ orgDefaultChatsError: null });
          }
        } catch (error) {
          const unavailable =
            error instanceof OrgDefaultChatsUnavailableError
              ? error
              : new OrgDefaultChatsUnavailableError(projectId, {
                  cause: error,
                });
          set({
            orgDefaultChatsError: {
              projectId,
              message: unavailable.message,
            },
          });
          throw unavailable;
        }
      }
      if (missingOrgDefault && organizationId) {
        try {
          if (
            typeof window.api.chatProject.ensureOrgDefaultCoworkWorkspace !==
            'function'
          ) {
            throw new Error('Organization Chats provisioning is unavailable');
          }
          await window.api.chatProject.ensureOrgDefaultCoworkWorkspace(
            organizationId,
          );
          await get().loadChatProjects();
        } catch (error) {
          const unavailable = new OrgDefaultChatsUnavailableError(projectId, {
            cause: error,
          });
          set({
            orgDefaultChatsError: {
              projectId,
              message: unavailable.message,
            },
          });
          throw unavailable;
        }
      }
      if (!get().initialized) {
        await get().initialize();
      }
      if (get().activeChatProjectId !== projectId) {
        const switched = await get().switchChatProject(projectId);
        if (!switched) return;
      }
      await get().createWorkEntry(options);
      set({ orgDefaultChatsError: null });
    },

    activateCreatedCoworkWorkspace: async (
      projectId: string,
    ): Promise<boolean> => {
      if (!get().initialized) {
        await get().initialize();
      }

      if (get().activeChatProjectId !== projectId) {
        const switched = await get().switchChatProject(projectId);
        if (!switched) return false;
      }
      const activeEntryId = get().activeWorkEntryId;
      if (get().scopedWorkspaceId === null) {
        void window.api.savePreferences({
          lastActiveContext: {
            kind: 'cowork',
            workspaceId: projectId,
            ...(activeEntryId !== null ? { workEntryId: activeEntryId } : {}),
          },
        });
      }

      await get().createWorkEntry();
      return true;
    },
  }),
);

useStandaloneChatStore.subscribe((state, previousState) => {
  if (state.archiveOverlayChatId !== previousState.archiveOverlayChatId) {
    setStandaloneChatArchiveOverlayOpen(state.archiveOverlayChatId !== null);
  }
});
