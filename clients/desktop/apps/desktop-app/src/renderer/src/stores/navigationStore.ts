import { create, type StateCreator } from 'zustand';
import {
  normalizeMarketplaceNavigation,
  marketplaceManagementDestination,
} from '@canopy/ui-shared/lib';
import type { SettingsSection } from '@/components/settings/SettingsNav';
import {
  cloudChatsSectionForRoute,
  isReadingSettingsRoute,
  type SettingsRoute,
} from '@canopy/protocol/settings';
import { CLOUD_CHATS_SECTION_TEST_IDS } from '@canopy/ui-app/settings/cloud-chats/cloud-chats-sections';
import {
  hostedSettingsLocation,
  ORGANIZATIONS_LIST_LOCATION,
  pushHostedSettingsHistory,
  type HostedSettingsLocation,
  type HostedSettingsLocationOptions,
} from '@/components/settings/hosted/hosted-settings-location';
import { NAVIGATION_PAGE_MAP } from '@canopy/desktop-shared/types';
import { localAgentEntryId } from '@canopy/protocol/unified-entry';
import type { InstalledStatusFilterValue } from '@canopy/ui-shared/lib/installed-item-status';
import type {
  AppAdvisorWindowLayout,
  ArchivedContainerViewerTab,
  DataSharingOptInRequest,
  DeepLinkShareOpenEvent,
  NavigationPage as SharedNavigationPage,
  PluginsManagementSectionId,
  WorkflowEditSection,
} from '@canopy/desktop-shared/types';
import type { PrState } from '@canopy/desktop-shared/types/github';
import type { ProjectStartPage } from '@canopy/protocol/start-page';
import type {
  MarketplaceFocusSection,
  MarketplaceTypeTabId,
  PipelineFilterValues,
} from '@canopy/ui-shared/lib';
import {
  NAVIGATION_FALLBACK_PAGE,
  isPageAvailable,
  resolveNavigationTarget,
} from '@/lib/navigation/page-availability';
import {
  consumeLegacyCalendarPreference,
  peekLegacyCalendarPreference,
  resolveWorkflowsTarget,
} from '@/lib/navigation/workflows-target';
import { notifyPageSwitchedOff } from '@/lib/navigation/page-unavailable-toast';
import { resolveWorkflowEditBack } from '@/lib/workflows/edit-back';
import {
  isSameWorkflowEditItem,
  newWorkflowDraftKey,
  resolvePromotedWorkflowDraftTarget,
  withWorkflowDraftKey,
  workflowEditKey,
  type AutomationDraftSeed,
  type WorkflowEditTarget,
  type WorkflowEditTargetCommon,
} from '@/lib/workflows/edit-target';
import { useWorkflowsViewStore } from './workflowsViewStore';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { useWorkspaceContextStore } from './workspaceContextStore';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import type { InstalledSharedSkillTarget } from '@/lib/sharedSkillImport';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import {
  createSidebarSectionRootRegistry,
  returnSidebarSectionToRoot,
} from '@canopy/ui-app/sidebar';

export type NavigationPage = SharedNavigationPage;

export type { HostedSettingsLocation };

export interface OpenAccountOrganizationSettingsOptions extends HostedSettingsLocationOptions {
  readonly replace?: boolean;
  readonly scrollTo?: string;
}

export type CapabilityMarketplaceTabId = MarketplaceTypeTabId;

export interface MarketplaceSourceReturnContext {
  readonly sourceId: string;
  readonly filters: {
    readonly query: string;
    readonly category: string | null;
    readonly author: string | null;
  };
}

export interface CapabilityMarketplaceReturnTarget {
  query: string;
  tab: CapabilityMarketplaceTabId;
  category?: string;
  focusSection?: MarketplaceFocusSection;
  installedStatusFilter?: InstalledStatusFilterValue;
  installedExpanded?: boolean;
  pipelineFilters?: PipelineFilterValues;
  source?: MarketplaceSourceReturnContext;
}

export interface PluginsPresentationLocation {
  readonly scrollTop?: number;
  readonly browseScrollTop?: number;
  readonly detailReturnScrollTop?: number;
  readonly categoryQuery?: string;
  readonly browse: CapabilityMarketplaceReturnTarget;
  readonly source?: MarketplaceSourceReturnContext;
  readonly entry?: {
    readonly id: string;
    readonly stack: string[];
    readonly fromInstalled: boolean;
    readonly skillFilePath?: string;
    readonly pipelineReturn?: PipelineReturnTarget;
    readonly browseReturn?: CapabilityMarketplaceReturnTarget;
  };
}

export interface PipelineReturnTarget {
  pipelineId: string;
  cwd?: string;
  filePath?: string;
  source?: 'bundled' | 'user' | 'curated';
  sharedRemoteId?: string;
  returnToEntryId?: string;
  returnToEntryContext?: EntryDetailReturnContext;
  returnToPipeline?: PipelineReturnTarget;
  returnToMarketplace?: CapabilityMarketplaceReturnTarget;
}

export interface EntryDetailReturnContext {
  entryId: string;
  stack: string[];
  pipelineReturn?: PipelineReturnTarget;
  fromInstalled?: boolean;
  managementReturn?: PluginsManagementSectionId;
  marketplace?: CapabilityMarketplaceReturnTarget;
}

export interface PipelineEditDeepLink {
  pipelineId: string | null;
  cwd?: string;
  filePath?: string;
  source?: 'bundled' | 'user' | 'curated';
  sharedRemoteId?: string;
  worktree?: { projectId: string; worktreeId: string };
  returnToEntryId?: string;
  returnToEntryContext?: EntryDetailReturnContext;
  returnToPipeline?: PipelineReturnTarget;
  returnToMarketplace?: CapabilityMarketplaceReturnTarget;
}

export interface PipelineDispatchDeepLink {
  pipelineId: string;
  projectId: string;
  worktreeId: string;
  nonce: number;
}

export interface AutomationEditDeepLink {
  activityId: string;
  section?: WorkflowEditSection;
  runId?: string;
  returnTo?: WorkflowEditTarget;
}

export interface AutomationRevealDeepLink {
  activityId: string;
  outcome: 'installed' | 'updated';
}

export type ShareInstallOrigin = 'deep-link' | 'in-app';

export interface PendingShareInstall {
  link: DeepLinkShareOpenEvent;
  origin: ShareInstallOrigin;
  skillTarget?: InstalledSharedSkillTarget;
  suggestion?: ShareInstallSuggestion;
}

export interface ShareInstallSuggestion {
  readonly hide: () => Promise<boolean>;
}

export interface AgentRevealDeepLink {
  agentId: string;
  mode: 'highlight' | 'edit';
}

export interface PipelineRevealDeepLink {
  pipelineId: string;
}

export interface AutomationSharedPipelineReviewDeepLink {
  activityId: string;
}

export interface ChatTurnFocusDeepLink {
  projectId: string;
  worktreeId?: string;
  chatId: string;
  userMessageId: string;
  nonce: number;
}

export type SkillViewerDeepLink =
  | {
      kind: 'installed';
      sourceId: string;
      skillName: string;
      filePath?: string;
    }
  | { kind: 'shared'; skillId: string }
  | { sourceId: string; skillName: string; filePath?: string };

export interface SettingsReturnTarget {
  section: SettingsSection;
  label: string;
  scrollTo?: string;
  onceConnected?: string;
}

export interface SettingsLoginEnded {
  readonly curatedKey: string;
  readonly reason: string;
}

export type EntryDetailReturnTarget =
  | { kind: 'entry'; entryId: string }
  | {
      kind: 'entry-context';
      stack: string[];
      pipelineReturn?: PipelineReturnTarget;
      fromInstalled?: boolean;
      managementReturn?: PluginsManagementSectionId;
      marketplace?: CapabilityMarketplaceReturnTarget;
    }
  | ({ kind: 'pipeline' } & PipelineReturnTarget)
  | ({ kind: 'settings' } & SettingsReturnTarget);

export type PluginsNavigationIntent =
  | { kind: 'browse-apps' }
  | { kind: 'restore'; location: PluginsPresentationLocation }
  | { kind: 'marketplace-source'; target: 'list' }
  | {
      kind: 'marketplace-source';
      target: 'detail';
      sourceId: string;
      pluginKey?: string;
    }
  | ({ kind: 'marketplace-browse' } & CapabilityMarketplaceReturnTarget)
  | {
      kind: 'discovery';
      searchQuery?: string;
    }
  | {
      kind: 'management';
      section: PluginsManagementSectionId;
      statusFilter?: InstalledStatusFilterValue;
    }
  | {
      kind: 'entry-detail';
      entryId: string;
      mcpTarget?: {
        serverName: string;
        provider?: 'claude' | 'codex';
        requestId: string;
      };
      intent?: 'view' | 'connect' | 'edit';
      from?: EntryDetailReturnTarget;
    };

export type WorkspaceSettingsInitialTab =
  | 'details'
  | 'repositories'
  | 'scripts'
  | 'hooks'
  | 'environment'
  | 'share'
  | 'start-page';

export interface StartPageSettingsIntent {
  mode: 'source' | 'local';
  prefill?: ProjectStartPage | null;
}

export interface WorkspaceSettingsDeepLink {
  workspaceId: string;
  initialTab?: WorkspaceSettingsInitialTab;
  startPage?: StartPageSettingsIntent;
  worktreeId?: string;
}

export interface WorktreeActionRequest {
  projectId: string;
  worktreeId: string;
  deleteBranch?: boolean;
  expectedBranchName?: string;
  lockAfterArchive?: boolean;
  deleteWithoutRetentionIfMissing?: boolean;
}

export interface PrPickerOption {
  repoId: string;
  repoName: string;
  prNumber: number;
  prUrl: string;
  prTitle: string;
  prState: PrState;
  pairedKey?: string;
}

export type PluginsTabDeepLink =
  | 'collections'
  | 'marketplace'
  | 'skills'
  | 'mcp';

export type WorkspaceCreationIntent =
  | 'cowork'
  | 'single-repo'
  | 'multi-repo'
  | 'combine';

interface NavigationState {
  activePage: NavigationPage;
  pluginsBrowseSectionId: string | null;
  homeComposerFocusRequest: number;
  settingsOpen: boolean;
  settingsInitialSection?: SettingsSection;
  settingsOpenRequest: number;
  settingsScrollTarget?: string;
  settingsConnectCopilot: boolean;
  settingsLoginEnded: SettingsLoginEnded | null;
  settingsActiveSection: SettingsSection | null;
  settingsHostedLocation: HostedSettingsLocation | null;
  settingsHostedHistory: readonly HostedSettingsLocation[];
  hostedPageLocation: HostedSettingsLocation | null;
  hostedPageReplaceCount: number;
  hostedPageAccountGeneration: number;
  commandPaletteOpen: boolean;
  commandPaletteInitialQuery: string;
  commandPaletteHistoryProjectId: string | null;
  appAdvisorQuickPromptOpen: boolean;
  fileSearchPaletteOpen: boolean;
  fileSearchPaletteInitialQuery: string;
  prPickerOpen: boolean;
  prPickerOptions: PrPickerOption[];
  remoteControlDialogOpen: boolean;
  appAdvisorOpen: boolean;
  appAdvisorFocused: boolean;
  appAdvisorOnScreen: boolean;
  appAdvisorMainWindowOpen: boolean;
  appAdvisorLayout: AppAdvisorWindowLayout;
  appAdvisorMainWindowDownCount: number;
  workflowEdit?: WorkflowEditTarget;
  workflowEditReplaceCount: number;
  sectionRootRequest: number;
  pageRequestSeq: number;
  pendingCuratedPipelinePreviewKey?: string;
  pendingPipelineDispatch?: PipelineDispatchDeepLink;
  pendingWorkspaceSettings?: WorkspaceSettingsDeepLink;
  workspaceSettingsModalOpen: boolean;
  pendingAutomationReveal?: AutomationRevealDeepLink;
  pendingAutomationRunFocus?: { activityId: string; runId: string };
  pendingAutomationSharedPipelineReview?: AutomationSharedPipelineReviewDeepLink;
  pendingChatTurnFocus?: ChatTurnFocusDeepLink;
  pendingSkillViewer?: SkillViewerDeepLink;
  pendingPluginsNavigation?: PluginsNavigationIntent;
  pluginsPresentation?: PluginsPresentationLocation;
  setPluginsPresentation: (location: PluginsPresentationLocation) => void;
  pendingShareInstall?: PendingShareInstall;
  heldShareInstall?: PendingShareInstall;
  shareInstallBusy: boolean;
  shareUpdateNoticeOpen: boolean;
  pendingPipelineReveal?: PipelineRevealDeepLink;
  pendingPrivacyOptIn?: PendingPrivacyOptIn;
  queuedPrivacyOptIns: PendingPrivacyOptIn[];
  orgSharingNoticeOpen: boolean;
  pendingHomeComposerText?: { text: string; nonce: number };
  pendingWorkerHighlight?: string;
  addWorkspaceModalOpen: boolean;
  addWorkspaceSidebarAnchor: HTMLButtonElement | null;
  addWorkspaceInitialRepoUrl: string | null;
  addWorkspaceInitialProjectType: WorkspaceCreationIntent | null;
  customizeSidebarOpen: boolean;
  pendingDispatchPipeline?: WorktreeActionRequest;
  pendingAddRepoAdhoc?: WorktreeActionRequest;
  pendingSplitWorkspace?: WorktreeActionRequest;
  pendingDriftDetails?: WorktreeActionRequest;
  pendingArchiveWorktree?: WorktreeActionRequest;
  navigate: (page: NavigationPage | 'agents') => void;
  returnToSectionRoot: (page: NavigationPage) => void;
  setPluginsBrowseSectionId: (sectionId: string | null) => void;
  openSettings: (
    section?: SettingsSection,
    options?: {
      scrollTo?: string;
      connectCopilot?: boolean;
      loginEnded?: SettingsLoginEnded;
    },
  ) => void;
  consumeSettingsConnectCopilot: () => void;
  consumeSettingsScrollTarget: () => void;
  showSettingsScrollTarget: (target: string) => void;
  setSettingsActiveSection: (section: SettingsSection | null) => void;
  openAccountOrganizationSettings: (
    route: SettingsRoute,
    options?: OpenAccountOrganizationSettingsOptions,
  ) => void;
  backAccountOrganizationSettings: () => void;
  openHostedPage: (
    route: SettingsRoute,
    options?: OpenAccountOrganizationSettingsOptions,
  ) => void;
  resetHostedPage: () => void;
  showLocalSettingsSection: () => void;
  closeSettings: () => void;
  openCommandPalette: (
    initialQuery?: string,
    options?: { readonly historyProjectId?: string },
  ) => void;
  closeCommandPalette: () => void;
  openAppAdvisorQuickPrompt: () => void;
  closeAppAdvisorQuickPrompt: () => void;
  openFileSearchPalette: (initialQuery?: string) => void;
  closeFileSearchPalette: () => void;
  openPrPicker: (options: PrPickerOption[]) => void;
  closePrPicker: () => void;
  openRemoteControlDialog: () => void;
  closeRemoteControlDialog: () => void;
  openAppAdvisor: (target?: {
    chatId?: string;
    workEntryId?: string;
    archivedContainer?: {
      containerId: string;
      tab?: ArchivedContainerViewerTab;
      chatId?: string;
      planId?: string;
    };
  }) => void;
  closeAppAdvisor: () => void;
  toggleAppAdvisor: () => void;
  openWorkers: (workerId?: string) => void;
  consumeWorkerHighlight: () => void;
  openWorkflowEdit: (target: WorkflowEditTarget) => void;
  closeWorkflowEdit: () => void;
  replaceWorkflowEdit: (target: WorkflowEditTarget | null) => void;
  setWorkflowEditSection: (section: WorkflowEditSection) => void;
  openPipelineEdit: (
    link: PipelineEditDeepLink,
    options?: WorkflowEditTargetCommon,
  ) => void;
  openCuratedPipelinePreview: (key: string) => void;
  consumeCuratedPipelinePreview: () => void;
  openPipelineDispatch: (link: Omit<PipelineDispatchDeepLink, 'nonce'>) => void;
  consumePipelineDispatch: () => void;
  openAutomationEdit: (link: AutomationEditDeepLink) => void;
  openAutomationDraft: (
    seed?: AutomationDraftSeed,
    returnTo?: WorkflowEditTarget,
  ) => void;
  openAutomationReveal: (link: AutomationRevealDeepLink) => void;
  consumeAutomationReveal: () => void;
  consumeAutomationRunFocus: () => void;
  openAutomationSharedPipelineReview: (
    link: AutomationSharedPipelineReviewDeepLink,
  ) => void;
  consumeAutomationSharedPipelineReview: () => void;
  openChatTurn: (link: Omit<ChatTurnFocusDeepLink, 'nonce'>) => void;
  consumeChatTurnFocus: () => void;
  openSkillViewer: (link: SkillViewerDeepLink) => void;
  consumeSkillViewer: () => void;
  openPluginsTab: (tab: PluginsTabDeepLink) => void;
  openPluginsNavigation: (intent: PluginsNavigationIntent) => void;
  consumePluginsNavigation: (expected?: PluginsNavigationIntent) => void;
  openShareInstall: (
    link: DeepLinkShareOpenEvent,
    origin: ShareInstallOrigin,
    skillTarget?: InstalledSharedSkillTarget,
    suggestion?: ShareInstallSuggestion,
  ) => void;
  setShareInstallBusy: (busy: boolean) => void;
  openShareUpdateNotice: () => void;
  closeShareUpdateNotice: () => void;
  openAgentReveal: (reveal: AgentRevealDeepLink) => void;
  openPipelineReveal: (reveal: PipelineRevealDeepLink) => void;
  consumePipelineReveal: () => void;
  openPrivacyOptIn: (request: DataSharingOptInRequest) => void;
  consumePrivacyOptIn: (id: number) => void;
  setOrgSharingNoticeOpen: (open: boolean) => void;
  consumeShareInstall: () => void;
  requestHomeComposerText: (text: string) => void;
  consumeHomeComposerTextRequest: () => void;
  openWorkspaceSettings: (link: WorkspaceSettingsDeepLink) => void;
  openWorkspaceSettingsModal: (link: WorkspaceSettingsDeepLink) => void;
  consumeWorkspaceSettings: () => void;
  setWorkspaceSettingsModalOpen: (open: boolean) => void;
  openAddWorkspaceModal: (options?: {
    sidebarAnchor?: HTMLButtonElement;
    initialRepoUrl?: string;
    initialProjectType?: WorkspaceCreationIntent;
  }) => void;
  closeAddWorkspaceModal: () => void;
  openCustomizeSidebar: () => void;
  closeCustomizeSidebar: () => void;
  requestDispatchPipeline: (request: WorktreeActionRequest) => void;
  consumeDispatchPipelineRequest: () => void;
  requestAddRepoAdhoc: (request: WorktreeActionRequest) => void;
  consumeAddRepoAdhocRequest: () => void;
  requestSplitWorkspace: (request: WorktreeActionRequest) => void;
  consumeSplitWorkspaceRequest: () => void;
  requestDriftDetails: (request: WorktreeActionRequest) => void;
  consumeDriftDetailsRequest: () => void;
  requestArchiveWorktree: (request: WorktreeActionRequest) => void;
  consumeArchiveWorktreeRequest: () => void;
}

export interface PendingPrivacyOptIn extends DataSharingOptInRequest {
  id: number;
}
let privacyOptInSequence = 0;

export type NavigationGuardDecision = boolean | Promise<boolean>;

export type NavigationGuard = (
  requestedPage: NavigationPage,
) => NavigationGuardDecision;

let navigationGuard: NavigationGuard | null = null;

export const desktopSectionRoot = createSidebarSectionRootRegistry();

let navigationGuardBypassDepth = 0;

export function registerNavigationGuard(guard: NavigationGuard): () => void {
  navigationGuard = guard;
  return (): void => {
    if (navigationGuard === guard) navigationGuard = null;
  };
}

export function runWithoutNavigationGuard<T>(fn: () => T): T {
  navigationGuardBypassDepth += 1;
  try {
    return fn();
  } finally {
    navigationGuardBypassDepth -= 1;
  }
}

export function askNavigationGuard(
  requestedPage: NavigationPage,
): NavigationGuardDecision {
  const guard = navigationGuard;
  if (guard === null || navigationGuardBypassDepth > 0) return true;
  return guard(requestedPage);
}

function runGuardedNavigation(
  requestedPage: NavigationPage,
  apply: () => void,
): void {
  const decision = askNavigationGuard(requestedPage);
  if (typeof decision === 'boolean') {
    if (decision) apply();
    return;
  }
  void decision.then(
    (allowed) => {
      if (allowed) apply();
    },
    () => undefined,
  );
}

let pluginsNavigationGeneration = 0;
let pluginsPresentationContextGeneration = 0;

export function getPluginsPresentationContextGeneration(): number {
  return pluginsPresentationContextGeneration;
}

function pluginsNavigationUpdate(
  intent: PluginsNavigationIntent,
): Partial<NavigationState> {
  if (intent.kind === 'management') {
    intent = {
      kind: 'marketplace-browse',
      ...marketplaceManagementDestination(intent.section, intent.statusFilter),
    };
  }
  if (intent.kind === 'marketplace-browse') {
    const normalized = normalizeMarketplaceNavigation(
      intent.tab,
      intent.focusSection ?? Reflect.get(intent, 'ownership'),
    );
    intent = {
      kind: 'marketplace-browse',
      query: intent.query,
      ...(intent.installedStatusFilter
        ? { installedStatusFilter: intent.installedStatusFilter }
        : {}),
      ...(intent.installedExpanded !== undefined
        ? { installedExpanded: intent.installedExpanded }
        : {}),
      ...(intent.pipelineFilters
        ? { pipelineFilters: intent.pipelineFilters }
        : {}),
      ...(intent.category ? { category: intent.category } : {}),
      ...normalized,
      ...(normalized.tab === 'sources' && intent.source
        ? { source: intent.source }
        : {}),
    };
  }
  return {
    activePage: 'plugins',
    settingsOpen: false,
    pluginsBrowseSectionId: null,
    ...(intent.kind === 'restore'
      ? { pluginsPresentation: intent.location }
      : {}),
    pendingPluginsNavigation: intent,
    pendingAutomationReveal: undefined,
  };
}

type NavigationUpdate =
  | Partial<NavigationState>
  | ((state: NavigationState) => Partial<NavigationState>);

function withWorkflowEditClearing(
  initializer: StateCreator<NavigationState>,
): StateCreator<NavigationState> {
  return (rawSet, get, api) => {
    const set = (update: NavigationUpdate): void => {
      rawSet((state) => {
        const requested = typeof update === 'function' ? update(state) : update;
        if (requested === state) return state;
        const next =
          requested.activePage === undefined
            ? requested
            : { ...requested, pageRequestSeq: state.pageRequestSeq + 1 };
        if (
          next.activePage === undefined ||
          next.activePage === state.activePage ||
          'workflowEdit' in next ||
          state.workflowEdit === undefined
        ) {
          return next;
        }
        return { ...next, workflowEdit: undefined };
      });
    };
    return initializer(set, get, api);
  };
}

function normalizeWorkflowEditTarget(
  requested: WorkflowEditTarget,
): WorkflowEditTarget {
  const ownerKey = serializeWorkspaceContext(
    useWorkspaceContextStore.getState().state.context,
  );
  return resolvePromotedWorkflowDraftTarget(
    withWorkflowDraftKey(requested),
    ownerKey,
  );
}

function openWorkflowEditTarget(
  set: (update: NavigationUpdate) => void,
  get: () => NavigationState,
  requested: WorkflowEditTarget,
): void {
  const target = normalizeWorkflowEditTarget(requested);
  const state = get();
  const current = state.workflowEdit;
  if (
    state.activePage === 'workflows-library' &&
    current !== undefined &&
    isSameWorkflowEditItem(current, target)
  ) {
    if (
      (target.section !== undefined && target.section !== current.section) ||
      (target.kind === 'pipeline' && target.focusSendStep !== undefined)
    ) {
      set({
        workflowEdit: {
          ...current,
          ...(target.section !== undefined ? { section: target.section } : {}),
          ...(current.kind === 'pipeline' &&
          target.kind === 'pipeline' &&
          target.focusSendStep !== undefined
            ? { focusSendStep: target.focusSendStep }
            : {}),
        },
      });
    }
    return;
  }
  runGuardedNavigation('workflows-library', (): void => {
    set({
      activePage: 'workflows-library',
      workflowEdit: target,
      pendingAutomationReveal: undefined,
    });
  });
}

function isAgentNavigation(
  intent: PluginsNavigationIntent | undefined,
): boolean {
  return intent?.kind === 'entry-detail'
    ? intent.entryId.startsWith('agent:')
    : intent?.kind === 'marketplace-browse' && intent.tab === 'agent';
}

export const useNavigationStore = create<NavigationState>(
  withWorkflowEditClearing((set, get) => ({
    activePage: 'home',
    pageRequestSeq: 0,
    workflowEditReplaceCount: 0,
    sectionRootRequest: 0,
    pluginsBrowseSectionId: null,
    homeComposerFocusRequest: 0,
    settingsOpen: false,
    settingsOpenRequest: 0,
    settingsConnectCopilot: false,
    settingsLoginEnded: null,
    settingsActiveSection: null,
    settingsHostedLocation: null,
    settingsHostedHistory: [],
    hostedPageLocation: null,
    hostedPageReplaceCount: 0,
    hostedPageAccountGeneration: 0,
    commandPaletteOpen: false,
    commandPaletteInitialQuery: '',
    commandPaletteHistoryProjectId: null,
    appAdvisorQuickPromptOpen: false,
    fileSearchPaletteOpen: false,
    fileSearchPaletteInitialQuery: '',
    prPickerOpen: false,
    prPickerOptions: [],
    remoteControlDialogOpen: false,
    appAdvisorOpen: false,
    appAdvisorFocused: false,
    appAdvisorOnScreen: false,
    appAdvisorMainWindowOpen: true,
    appAdvisorLayout: 'full',
    appAdvisorMainWindowDownCount: 0,
    workspaceSettingsModalOpen: false,
    addWorkspaceModalOpen: false,
    addWorkspaceSidebarAnchor: null,
    addWorkspaceInitialRepoUrl: null,
    addWorkspaceInitialProjectType: null,
    customizeSidebarOpen: false,
    navigate: (requestedPage): void => {
      if (requestedPage === 'agents') {
        if (!isPageAvailable('plugins')) {
          get().navigate(NAVIGATION_FALLBACK_PAGE);
          return;
        }
        get().openPluginsNavigation({
          kind: 'marketplace-browse',
          query: '',
          tab: 'agent',
        });
        return;
      }
      if (requestedPage === 'mcp-account-connections') {
        if (!isPageAvailable('plugins')) {
          get().navigate(NAVIGATION_FALLBACK_PAGE);
          return;
        }
        get().openPluginsNavigation({
          kind: 'marketplace-browse',
          ...marketplaceManagementDestination('mcp'),
        });
        return;
      }
      if (requestedPage === 'cloud-chat') {
        get().navigate('chat');
        return;
      }
      if (
        requestedPage === 'hosted-page' &&
        get().hostedPageLocation === null
      ) {
        get().navigate(NAVIGATION_FALLBACK_PAGE);
        return;
      }
      const apply = (): void => {
        if (requestedPage === 'environments') {
          get().openSettings('environment');
          return;
        }
        const workflowsTarget = resolveWorkflowsTarget(requestedPage, {
          legacyCalendarPreference:
            requestedPage === 'automations' &&
            resolveNavigationTarget('workflows-schedule') ===
              'workflows-schedule' &&
            consumeLegacyCalendarPreference(
              typeof localStorage === 'undefined' ? undefined : localStorage,
            ),
        });
        const targetPage = workflowsTarget?.tab ?? requestedPage;
        const page = resolveNavigationTarget(targetPage);
        if (page !== targetPage) {
          notifyPageSwitchedOff(targetPage, () =>
            get().openSettings('experiments'),
          );
        }
        if (workflowsTarget?.presetFilters && page === workflowsTarget.tab) {
          useWorkflowsViewStore
            .getState()
            .applyPreset(workflowsTarget.presetFilters);
        }
        set((state) => ({
          activePage: page,
          pendingAutomationReveal:
            page === 'workflows-library'
              ? state.pendingAutomationReveal
              : undefined,
          pluginsBrowseSectionId:
            page === 'plugins' ? state.pluginsBrowseSectionId : null,
          homeComposerFocusRequest:
            page === 'home'
              ? state.homeComposerFocusRequest + 1
              : state.homeComposerFocusRequest,
        }));
      };
      const storage =
        typeof localStorage === 'undefined' ? undefined : localStorage;
      const landsOn = resolveNavigationTarget(
        resolveWorkflowsTarget(requestedPage, {
          legacyCalendarPreference:
            requestedPage === 'automations' &&
            resolveNavigationTarget('workflows-schedule') ===
              'workflows-schedule' &&
            peekLegacyCalendarPreference(storage),
        })?.tab ?? requestedPage,
      );
      if (landsOn === get().activePage) {
        apply();
        return;
      }
      runGuardedNavigation(requestedPage, apply);
    },
    returnToSectionRoot: (page): void => {
      runGuardedNavigation(page, (): void => {
        const state = get();
        const onRoot =
          state.activePage === page &&
          state.workflowEdit === undefined &&
          state.pluginsBrowseSectionId === null;
        returnSidebarSectionToRoot({
          section: onRoot ? desktopSectionRoot.current() : undefined,
          enterRoot: (): void => {
            runWithoutNavigationGuard((): void => {
              get().navigate(page);
            });
            set((current) => ({
              workflowEdit: undefined,
              pluginsBrowseSectionId: null,
              ...(page === 'plugins' ? { pluginsPresentation: undefined } : {}),
              sectionRootRequest: current.sectionRootRequest + 1,
            }));
          },
        });
      });
    },
    setPluginsBrowseSectionId: (sectionId): void => {
      set({ pluginsBrowseSectionId: sectionId });
    },
    openSettings: (section, options): void => {
      if (
        (section === 'plugins' || section === 'mcp') &&
        isPageAvailable('plugins')
      ) {
        get().openPluginsNavigation(
          section === 'plugins'
            ? {
                kind: 'management',
                section: 'installed',
                statusFilter: 'active',
              }
            : { kind: 'management', section: 'mcp' },
        );
        return;
      }
      set({
        settingsOpen: true,
        settingsInitialSection: section,
        settingsOpenRequest: get().settingsOpenRequest + 1,
        settingsScrollTarget: options?.scrollTo,
        settingsConnectCopilot: options?.connectCopilot === true,
        settingsLoginEnded: options?.loginEnded ?? null,
        settingsActiveSection: null,
        settingsHostedLocation: null,
        settingsHostedHistory: [],
        commandPaletteOpen: false,
        commandPaletteInitialQuery: '',
        appAdvisorQuickPromptOpen: false,
        fileSearchPaletteOpen: false,
        fileSearchPaletteInitialQuery: '',
        prPickerOpen: false,
        prPickerOptions: [],
        remoteControlDialogOpen: false,
      });
    },
    consumeSettingsConnectCopilot: (): void => {
      set({ settingsConnectCopilot: false });
    },
    consumeSettingsScrollTarget: (): void => {
      set({ settingsScrollTarget: undefined });
    },
    showSettingsScrollTarget: (target): void => {
      set({ settingsScrollTarget: target });
    },
    setSettingsActiveSection: (section): void => {
      set({ settingsActiveSection: section });
    },
    openAccountOrganizationSettings: (route, options): void => {
      if (route.scope === 'account' && route.page === 'labs') {
        get().openSettings('experiments', { scrollTo: options?.scrollTo });
        return;
      }
      if (
        route.scope === 'account' &&
        (route.page === 'plugins' || route.page === 'mcp')
      ) {
        get().openSettings(route.page, { scrollTo: options?.scrollTo });
        return;
      }
      if (route.scope === 'account' && route.page === 'appearance') {
        get().openSettings('display', { scrollTo: options?.scrollTo });
        return;
      }
      const cloudChatsSection = cloudChatsSectionForRoute(route);
      if (cloudChatsSection !== null) {
        get().openAccountOrganizationSettings(
          { scope: 'account', page: 'cloud-chats' },
          {
            ...options,
            scrollTo:
              options?.scrollTo ??
              CLOUD_CHATS_SECTION_TEST_IDS[cloudChatsSection],
          },
        );
        return;
      }
      if (isReadingSettingsRoute(route)) {
        get().openHostedPage(route, options);
        return;
      }
      const state = get();
      const next = hostedSettingsLocation(route, options);
      if (state.settingsOpen) {
        set({
          settingsHostedLocation: next,
          settingsHostedHistory: options?.replace
            ? state.settingsHostedHistory
            : pushHostedSettingsHistory(
                state.settingsHostedHistory,
                state.settingsHostedLocation,
                next,
              ),
          ...(options?.scrollTo === undefined
            ? {}
            : { settingsScrollTarget: options.scrollTo }),
        });
        return;
      }
      set({
        settingsOpen: true,
        settingsInitialSection: undefined,
        settingsScrollTarget: options?.scrollTo,
        settingsConnectCopilot: false,
        settingsLoginEnded: null,
        settingsActiveSection: null,
        settingsHostedLocation: next,
        settingsHostedHistory: [],
        commandPaletteOpen: false,
        commandPaletteInitialQuery: '',
        appAdvisorQuickPromptOpen: false,
        fileSearchPaletteOpen: false,
        fileSearchPaletteInitialQuery: '',
        prPickerOpen: false,
        prPickerOptions: [],
        remoteControlDialogOpen: false,
      });
    },
    backAccountOrganizationSettings: (): void => {
      const { settingsHostedHistory: history } = get();
      const previous = history[history.length - 1];
      set({
        settingsHostedLocation: previous ?? ORGANIZATIONS_LIST_LOCATION,
        settingsHostedHistory:
          previous === undefined ? [] : history.slice(0, -1),
      });
    },
    openHostedPage: (route, options): void => {
      const next = hostedSettingsLocation(route, options);
      const state = get();
      if (
        options?.replace === true &&
        state.activePage === 'hosted-page' &&
        !state.settingsOpen
      ) {
        set((state) => ({
          hostedPageLocation: next,
          hostedPageReplaceCount: state.hostedPageReplaceCount + 1,
        }));
        return;
      }
      runGuardedNavigation('hosted-page', (): void => {
        set({
          activePage: 'hosted-page',
          hostedPageLocation: next,
          settingsOpen: false,
          settingsInitialSection: undefined,
          settingsScrollTarget: undefined,
          settingsConnectCopilot: false,
          settingsLoginEnded: null,
          settingsActiveSection: null,
          settingsHostedLocation: null,
          settingsHostedHistory: [],
          commandPaletteOpen: false,
          commandPaletteInitialQuery: '',
        });
      });
    },
    resetHostedPage: (): void => {
      const showing = get().activePage === 'hosted-page';
      set((state) => ({
        hostedPageLocation: null,
        hostedPageAccountGeneration: state.hostedPageAccountGeneration + 1,
      }));
      if (showing) {
        runWithoutNavigationGuard((): void => {
          get().navigate(NAVIGATION_FALLBACK_PAGE);
        });
      }
    },
    showLocalSettingsSection: (): void => {
      if (get().settingsHostedLocation === null) return;
      set({ settingsHostedLocation: null, settingsHostedHistory: [] });
    },
    closeSettings: (): void => {
      set({
        settingsOpen: false,
        settingsInitialSection: undefined,
        settingsScrollTarget: undefined,
        settingsConnectCopilot: false,
        settingsLoginEnded: null,
        settingsActiveSection: null,
        settingsHostedLocation: null,
        settingsHostedHistory: [],
      });
    },
    openCommandPalette: (initialQuery = '', options): void => {
      set({
        settingsOpen: false,
        settingsInitialSection: undefined,
        settingsHostedLocation: null,
        settingsHostedHistory: [],
        commandPaletteOpen: true,
        commandPaletteInitialQuery: initialQuery,
        commandPaletteHistoryProjectId: options?.historyProjectId ?? null,
        appAdvisorQuickPromptOpen: false,
        fileSearchPaletteOpen: false,
        fileSearchPaletteInitialQuery: '',
        prPickerOpen: false,
        prPickerOptions: [],
        remoteControlDialogOpen: false,
        addWorkspaceModalOpen: false,
        addWorkspaceSidebarAnchor: null,
      });
    },
    closeCommandPalette: (): void => {
      set({
        commandPaletteOpen: false,
        commandPaletteInitialQuery: '',
        commandPaletteHistoryProjectId: null,
      });
    },
    openAppAdvisorQuickPrompt: (): void => {
      set({
        settingsOpen: false,
        settingsInitialSection: undefined,
        settingsHostedLocation: null,
        settingsHostedHistory: [],
        commandPaletteOpen: false,
        commandPaletteInitialQuery: '',
        appAdvisorQuickPromptOpen: true,
        fileSearchPaletteOpen: false,
        fileSearchPaletteInitialQuery: '',
        prPickerOpen: false,
        prPickerOptions: [],
        remoteControlDialogOpen: false,
      });
    },
    closeAppAdvisorQuickPrompt: (): void => {
      set({ appAdvisorQuickPromptOpen: false });
    },
    openFileSearchPalette: (initialQuery = ''): void => {
      set({
        settingsOpen: false,
        settingsInitialSection: undefined,
        settingsHostedLocation: null,
        settingsHostedHistory: [],
        commandPaletteOpen: false,
        commandPaletteInitialQuery: '',
        appAdvisorQuickPromptOpen: false,
        fileSearchPaletteOpen: true,
        fileSearchPaletteInitialQuery: initialQuery,
        prPickerOpen: false,
        prPickerOptions: [],
        remoteControlDialogOpen: false,
      });
    },
    closeFileSearchPalette: (): void => {
      set({
        fileSearchPaletteOpen: false,
        fileSearchPaletteInitialQuery: '',
      });
    },
    openPrPicker: (options): void => {
      set({
        settingsOpen: false,
        settingsInitialSection: undefined,
        settingsHostedLocation: null,
        settingsHostedHistory: [],
        commandPaletteOpen: false,
        commandPaletteInitialQuery: '',
        appAdvisorQuickPromptOpen: false,
        fileSearchPaletteOpen: false,
        fileSearchPaletteInitialQuery: '',
        prPickerOpen: true,
        prPickerOptions: options,
        remoteControlDialogOpen: false,
      });
    },
    closePrPicker: (): void => {
      set({
        prPickerOpen: false,
        prPickerOptions: [],
      });
    },
    openRemoteControlDialog: (): void => {
      set({
        commandPaletteOpen: false,
        commandPaletteInitialQuery: '',
        appAdvisorQuickPromptOpen: false,
        fileSearchPaletteOpen: false,
        fileSearchPaletteInitialQuery: '',
        prPickerOpen: false,
        prPickerOptions: [],
        remoteControlDialogOpen: true,
      });
    },
    closeRemoteControlDialog: (): void => {
      set({ remoteControlDialogOpen: false });
    },
    openAppAdvisor: (target): void => {
      set({ appAdvisorOpen: true });
      void window.api?.appAdvisor?.openWindow?.({
        ...(target?.chatId ? { chatId: target.chatId } : {}),
        ...(target?.workEntryId ? { workEntryId: target.workEntryId } : {}),
        ...(target?.archivedContainer
          ? { archivedContainer: target.archivedContainer }
          : {}),
        focus: true,
      });
    },
    closeAppAdvisor: (): void => {
      set({
        appAdvisorOpen: false,
        appAdvisorFocused: false,
        appAdvisorOnScreen: false,
      });
    },
    toggleAppAdvisor: (): void => {
      const nextOpen = !get().appAdvisorOpen;
      set({
        appAdvisorOpen: nextOpen,
        appAdvisorFocused: nextOpen ? get().appAdvisorFocused : false,
        appAdvisorOnScreen: nextOpen ? get().appAdvisorOnScreen : false,
      });
    },
    openWorkers: (workerId): void => {
      if (!isPageAvailable('workers')) {
        set({ pendingWorkerHighlight: undefined });
        get().navigate(NAVIGATION_FALLBACK_PAGE);
        return;
      }
      runGuardedNavigation('workers', (): void => {
        set({
          activePage: 'workers',
          pendingAutomationReveal: undefined,
          pendingWorkerHighlight: workerId,
        });
      });
    },
    consumeWorkerHighlight: (): void => {
      set({ pendingWorkerHighlight: undefined });
    },
    openWorkflowEdit: (requested): void => {
      openWorkflowEditTarget(set, get, requested);
    },
    closeWorkflowEdit: (): void => {
      const current = get().workflowEdit;
      if (current === undefined) return;
      const key = workflowEditKey(current);
      const back = resolveWorkflowEditBack(current);
      runGuardedNavigation(
        back.kind === 'plugins' ? 'plugins' : 'workflows-library',
        (): void => {
          const shown = get().workflowEdit;
          if (shown === undefined || workflowEditKey(shown) !== key) return;
          switch (back.kind) {
            case 'edit':
              set({
                activePage: 'workflows-library',
                workflowEdit: normalizeWorkflowEditTarget(back.target),
              });
              return;
            case 'library':
              set({ workflowEdit: undefined });
              return;
            case 'plugins':
              set({
                ...pluginsNavigationUpdate(back.intent),
                workflowEdit: undefined,
              });
          }
        },
      );
    },
    replaceWorkflowEdit: (target): void => {
      set((state) => ({
        ...(target === null
          ? { workflowEdit: undefined }
          : {
              activePage: 'workflows-library',
              workflowEdit: normalizeWorkflowEditTarget(target),
            }),
        workflowEditReplaceCount: state.workflowEditReplaceCount + 1,
      }));
    },
    setWorkflowEditSection: (section): void => {
      const current = get().workflowEdit;
      if (current === undefined || current.section === section) return;
      set({ workflowEdit: { ...current, section } });
    },
    openPipelineEdit: (link, options): void => {
      openWorkflowEditTarget(set, get, {
        ...link,
        kind: 'pipeline',
        ...(options?.section !== undefined ? { section: options.section } : {}),
        ...(options?.returnTo !== undefined
          ? { returnTo: options.returnTo }
          : {}),
      });
    },
    openCuratedPipelinePreview: (key): void => {
      runGuardedNavigation('plugins', (): void => {
        set({
          activePage: 'plugins',
          pendingCuratedPipelinePreviewKey: key,
          pendingAutomationReveal: undefined,
        });
      });
    },
    consumeCuratedPipelinePreview: (): void => {
      set({ pendingCuratedPipelinePreviewKey: undefined });
    },
    openPipelineDispatch: (link): void => {
      runGuardedNavigation('main', (): void => {
        set((state) => ({
          activePage: 'main',
          pendingPipelineDispatch: {
            ...link,
            nonce: (state.pendingPipelineDispatch?.nonce ?? 0) + 1,
          },
          pendingAutomationReveal: undefined,
        }));
      });
    },
    consumePipelineDispatch: (): void => {
      set({ pendingPipelineDispatch: undefined });
    },
    openAutomationEdit: (link): void => {
      set({
        pendingAutomationRunFocus: link.runId
          ? { activityId: link.activityId, runId: link.runId }
          : undefined,
      });
      const section = link.section ?? (link.runId ? 'runs' : undefined);
      get().openWorkflowEdit({
        kind: 'automation',
        activityId: link.activityId,
        ...(section !== undefined ? { section } : {}),
        ...(link.returnTo !== undefined ? { returnTo: link.returnTo } : {}),
      });
    },
    openAutomationDraft: (seed, returnTo): void => {
      get().openWorkflowEdit({
        kind: 'automation-draft',
        draftKey: newWorkflowDraftKey(),
        ...(seed !== undefined ? { seed } : {}),
        ...(returnTo !== undefined ? { returnTo } : {}),
      });
    },
    openAutomationReveal: (link): void => {
      runGuardedNavigation('workflows-library', (): void => {
        set({
          activePage: 'workflows-library',
          workflowEdit: undefined,
          pendingAutomationReveal: { ...link },
          pendingAutomationSharedPipelineReview: undefined,
        });
      });
    },
    consumeAutomationReveal: (): void => {
      set({ pendingAutomationReveal: undefined });
    },
    consumeAutomationRunFocus: (): void => {
      set({ pendingAutomationRunFocus: undefined });
    },
    openAutomationSharedPipelineReview: (link): void => {
      runGuardedNavigation('workflows-library', (): void => {
        set({
          activePage: 'workflows-library',
          workflowEdit: undefined,
          pendingAutomationSharedPipelineReview: link,
          pendingAutomationReveal: undefined,
        });
      });
    },
    consumeAutomationSharedPipelineReview: (): void => {
      set({ pendingAutomationSharedPipelineReview: undefined });
    },
    openChatTurn: (link): void => {
      set((state) => ({
        pendingChatTurnFocus: {
          ...link,
          nonce: (state.pendingChatTurnFocus?.nonce ?? 0) + 1,
        },
      }));
    },
    consumeChatTurnFocus: (): void => {
      set({ pendingChatTurnFocus: undefined });
    },
    openSkillViewer: (link): void => {
      runGuardedNavigation('plugins', (): void => {
        set({
          activePage: 'plugins',
          pluginsBrowseSectionId: null,
          pendingSkillViewer: link,
          pendingAutomationReveal: undefined,
        });
      });
    },
    consumeSkillViewer: (): void => {
      set({ pendingSkillViewer: undefined });
    },
    setPluginsPresentation: (location): void => {
      if (
        JSON.stringify(get().pluginsPresentation) !== JSON.stringify(location)
      )
        set({ pluginsPresentation: location });
    },
    openPluginsTab: (tab): void => {
      get().openPluginsNavigation({
        kind: 'marketplace-browse',
        ...marketplaceManagementDestination(tab),
      });
    },
    openPluginsNavigation: (intent): void => {
      pluginsNavigationGeneration += 1;
      const requestGeneration = pluginsNavigationGeneration;
      const agentIntent = isAgentNavigation(intent);
      if (agentIntent && !isPageAvailable('plugins')) return;
      runGuardedNavigation('plugins', (): void => {
        if (requestGeneration !== pluginsNavigationGeneration) return;
        set(pluginsNavigationUpdate(intent));
      });
    },
    consumePluginsNavigation: (expected): void => {
      if (expected && get().pendingPluginsNavigation !== expected) return;
      set({ pendingPluginsNavigation: undefined });
    },
    shareInstallBusy: false,
    shareUpdateNoticeOpen: false,
    openShareInstall: (link, origin, skillTarget, suggestion): void => {
      const request: PendingShareInstall = {
        link,
        origin,
        ...(link.entity === 'skill' && skillTarget
          ? { skillTarget: { ...skillTarget } }
          : {}),
        ...(link.entity === 'bot' && suggestion ? { suggestion } : {}),
      };
      if (get().shareInstallBusy) {
        set({ heldShareInstall: request, shareUpdateNoticeOpen: false });
        return;
      }
      set({
        pendingShareInstall: request,
        heldShareInstall: undefined,
        shareUpdateNoticeOpen: false,
      });
    },
    openShareUpdateNotice: (): void => {
      set(
        get().shareInstallBusy
          ? { heldShareInstall: undefined, shareUpdateNoticeOpen: true }
          : {
              pendingShareInstall: undefined,
              heldShareInstall: undefined,
              shareUpdateNoticeOpen: true,
            },
      );
    },
    closeShareUpdateNotice: (): void => {
      set({ shareUpdateNoticeOpen: false });
    },
    setShareInstallBusy: (busy): void => {
      if (busy) {
        set({ shareInstallBusy: true });
        return;
      }
      const held = get().heldShareInstall;
      set(
        held
          ? {
              shareInstallBusy: false,
              pendingShareInstall: held,
              heldShareInstall: undefined,
            }
          : { shareInstallBusy: false },
      );
    },
    openAgentReveal: (reveal): void => {
      get().openPluginsNavigation({
        kind: 'entry-detail',
        entryId: localAgentEntryId(reveal.agentId),
        intent: reveal.mode === 'edit' ? 'edit' : 'view',
      });
    },
    openPipelineReveal: (reveal): void => {
      runGuardedNavigation('workflows-library', (): void => {
        set({
          activePage: 'workflows-library',
          workflowEdit: undefined,
          pendingPipelineReveal: { ...reveal },
          pendingAutomationReveal: undefined,
        });
      });
    },
    consumePipelineReveal: (): void => {
      set({ pendingPipelineReveal: undefined });
    },
    queuedPrivacyOptIns: [],
    openPrivacyOptIn: (request): void => {
      set((state) => {
        const same = (entry: PendingPrivacyOptIn | undefined): boolean =>
          entry !== undefined &&
          entry.feature === request.feature &&
          entry.organizationId === request.organizationId;
        if (
          same(state.pendingPrivacyOptIn) ||
          state.queuedPrivacyOptIns.some(same)
        ) {
          return state;
        }
        const entry: PendingPrivacyOptIn = {
          id: ++privacyOptInSequence,
          feature: request.feature,
          organizationId: request.organizationId,
        };
        return state.pendingPrivacyOptIn === undefined
          ? { pendingPrivacyOptIn: entry }
          : { queuedPrivacyOptIns: [...state.queuedPrivacyOptIns, entry] };
      });
    },
    consumePrivacyOptIn: (id): void => {
      set((state) => {
        if (state.pendingPrivacyOptIn?.id !== id) return state;
        const [next, ...rest] = state.queuedPrivacyOptIns;
        return { pendingPrivacyOptIn: next, queuedPrivacyOptIns: rest };
      });
    },
    orgSharingNoticeOpen: false,
    setOrgSharingNoticeOpen: (open): void => {
      set({ orgSharingNoticeOpen: open });
    },
    consumeShareInstall: (): void => {
      if (get().shareInstallBusy) return;
      set({ pendingShareInstall: undefined });
    },
    requestHomeComposerText: (text): void => {
      runGuardedNavigation('home', (): void => {
        set((state) => ({
          activePage: 'home',
          homeComposerFocusRequest: state.homeComposerFocusRequest + 1,
          pendingAutomationReveal: undefined,
          pendingHomeComposerText: {
            text,
            nonce: state.homeComposerFocusRequest + 1,
          },
        }));
      });
    },
    consumeHomeComposerTextRequest: (): void => {
      set({ pendingHomeComposerText: undefined });
    },
    openWorkspaceSettings: (link): void => {
      runGuardedNavigation('main', (): void => {
        set({
          activePage: 'main',
          pendingWorkspaceSettings: link,
          workspaceSettingsModalOpen: true,
          pendingAutomationReveal: undefined,
        });
      });
    },
    openWorkspaceSettingsModal: (link): void => {
      set({
        pendingWorkspaceSettings: link,
        workspaceSettingsModalOpen: true,
      });
    },
    consumeWorkspaceSettings: (): void => {
      set({ pendingWorkspaceSettings: undefined });
    },
    setWorkspaceSettingsModalOpen: (open): void => {
      set({ workspaceSettingsModalOpen: open });
    },

    openAddWorkspaceModal: (options): void => {
      set({
        addWorkspaceModalOpen: true,
        addWorkspaceSidebarAnchor: options?.sidebarAnchor ?? null,
        addWorkspaceInitialRepoUrl: options?.initialRepoUrl ?? null,
        addWorkspaceInitialProjectType: options?.initialProjectType ?? null,
      });
    },

    closeAddWorkspaceModal: (): void => {
      set({
        addWorkspaceModalOpen: false,
        addWorkspaceSidebarAnchor: null,
        addWorkspaceInitialRepoUrl: null,
        addWorkspaceInitialProjectType: null,
      });
    },

    openCustomizeSidebar: (): void => {
      set({ customizeSidebarOpen: true });
    },

    closeCustomizeSidebar: (): void => {
      set({ customizeSidebarOpen: false });
    },

    requestDispatchPipeline: (request): void => {
      set({ pendingDispatchPipeline: request });
    },

    consumeDispatchPipelineRequest: (): void => {
      set({ pendingDispatchPipeline: undefined });
    },

    requestAddRepoAdhoc: (request): void => {
      set({ pendingAddRepoAdhoc: request });
    },

    consumeAddRepoAdhocRequest: (): void => {
      set({ pendingAddRepoAdhoc: undefined });
    },

    requestSplitWorkspace: (request): void => {
      set({ pendingSplitWorkspace: request });
    },

    consumeSplitWorkspaceRequest: (): void => {
      set({ pendingSplitWorkspace: undefined });
    },

    requestDriftDetails: (request): void => {
      set({ pendingDriftDetails: request });
    },

    consumeDriftDetailsRequest: (): void => {
      set({ pendingDriftDetails: undefined });
    },

    requestArchiveWorktree: (request): void => {
      set({ pendingArchiveWorktree: request });
    },

    consumeArchiveWorktreeRequest: (): void => {
      set({ pendingArchiveWorktree: undefined });
    },
  })),
);

interface E2eNavigationTestApi {
  getPendingShareInstall: () => DeepLinkShareOpenEvent | null;
  getPendingPrivacyOptIn: () => DataSharingOptInRequest | null;
  openAutomationEdit: (activityId: string) => void;
  workflowEdit: () => WorkflowEditTarget | null;
  openWorkflowEdit: (target: WorkflowEditTarget) => void;
  navigate: (page: string) => boolean;
  activePage: () => NavigationPage;
  settingsHostedRoute: () => SettingsRoute | null;
}

declare global {
  interface Window {
    __canopyNavigationTestApi?: E2eNavigationTestApi;
  }
}

if (__CANOPY_E2E__) {
  window.__canopyNavigationTestApi = {
    getPendingShareInstall: (): DeepLinkShareOpenEvent | null =>
      useNavigationStore.getState().pendingShareInstall?.link ?? null,
    getPendingPrivacyOptIn: (): DataSharingOptInRequest | null => {
      const pending = useNavigationStore.getState().pendingPrivacyOptIn;
      return pending
        ? { feature: pending.feature, organizationId: pending.organizationId }
        : null;
    },
    openAutomationEdit: (activityId: string): void =>
      useNavigationStore.getState().openAutomationEdit({ activityId }),
    workflowEdit: (): WorkflowEditTarget | null =>
      useNavigationStore.getState().workflowEdit ?? null,
    openWorkflowEdit: (target: WorkflowEditTarget): void =>
      useNavigationStore.getState().openWorkflowEdit(target),
    navigate: (page: string): boolean => {
      const known = Object.values(NAVIGATION_PAGE_MAP).find(
        (candidate) => candidate === page,
      );
      if (known === undefined) return false;
      useNavigationStore.getState().navigate(known);
      return true;
    },
    activePage: (): NavigationPage => useNavigationStore.getState().activePage,
    settingsHostedRoute: (): SettingsRoute | null =>
      useNavigationStore.getState().settingsHostedLocation?.route ?? null,
  };
}

function invalidatePluginsPresentation(): void {
  pluginsNavigationGeneration += 1;
  pluginsPresentationContextGeneration += 1;
  useNavigationStore.setState({
    pendingPluginsNavigation: undefined,
    pluginsPresentation: undefined,
  });
}

useWorkspaceContextStore.subscribe((state, previous): void => {
  if (
    state.appliedGeneration !== previous.appliedGeneration ||
    state.accountEpoch !== previous.accountEpoch
  )
    invalidatePluginsPresentation();
});

function windowAcceptsListeners(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  );
}

if (windowAcceptsListeners()) {
  window.addEventListener(
    CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
    invalidatePluginsPresentation,
  );
  window.addEventListener('canopy:plugins-open-tab', (event: Event): void => {
    if (!(event instanceof CustomEvent)) return;
    const detail: unknown = event.detail;
    const tab: unknown =
      typeof detail === 'object' && detail !== null
        ? Reflect.get(detail, 'tab')
        : undefined;
    if (
      typeof tab !== 'string' ||
      !['marketplace', 'skills', 'mcp', 'collections', 'bundles'].includes(tab)
    )
      return;
    useNavigationStore.getState().openPluginsNavigation({
      kind: 'marketplace-browse',
      ...marketplaceManagementDestination(tab),
    });
  });
  window.addEventListener(
    'canopy:plugins-open-management',
    (event: Event): void => {
      if (!(event instanceof CustomEvent)) return;
      const detail: unknown = event.detail;
      const section: unknown =
        typeof detail === 'object' && detail !== null
          ? Reflect.get(detail, 'section')
          : undefined;
      useNavigationStore.getState().openPluginsNavigation({
        kind: 'marketplace-browse',
        ...marketplaceManagementDestination(section),
      });
    },
  );
}

if (windowAcceptsListeners()) {
  window.addEventListener('canopy:mcp-open-browse', (): void => {
    useNavigationStore
      .getState()
      .openPluginsNavigation({ kind: 'browse-apps' });
  });
  window.addEventListener('canopy:plugin-open-detail', (event: Event): void => {
    if (!(event instanceof CustomEvent)) return;
    const detail: unknown = event.detail;
    if (typeof detail !== 'object' || detail === null) return;
    const sourceId: unknown = Reflect.get(detail, 'marketplaceId');
    const pluginKey: unknown = Reflect.get(detail, 'pluginName');
    if (typeof sourceId !== 'string' || typeof pluginKey !== 'string') return;
    useNavigationStore.getState().openPluginsNavigation({
      kind: 'marketplace-source',
      target: 'detail',
      sourceId,
      pluginKey,
    });
  });
}

useNavigationStore.subscribe((state, previous): void => {
  if (
    state.activePage !== previous.activePage &&
    state.activePage !== 'plugins'
  ) {
    pluginsNavigationGeneration += 1;
    if (state.pendingPluginsNavigation)
      useNavigationStore.setState({ pendingPluginsNavigation: undefined });
  }
});

registerPairedTeardown('navigation', (drops) => {
  if (
    useNavigationStore
      .getState()
      .prPickerOptions.some((option) => drops(option.pairedKey))
  )
    useNavigationStore.getState().closePrPicker();
});

export function shownHostedLocation(
  state: Pick<
    NavigationState,
    'settingsHostedLocation' | 'activePage' | 'hostedPageLocation'
  > = useNavigationStore.getState(),
): HostedSettingsLocation | null {
  if (state.settingsHostedLocation !== null)
    return state.settingsHostedLocation;
  return state.activePage === 'hosted-page' ? state.hostedPageLocation : null;
}
