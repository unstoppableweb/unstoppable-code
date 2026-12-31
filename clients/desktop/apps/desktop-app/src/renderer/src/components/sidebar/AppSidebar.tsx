import {
  Count,
  Dot,
  SidebarProjectsReturn,
  Tooltip,
} from '@canopy/ui-shared/components';
import {
  RECOMMENDED_CONNECTORS_DOT_LABEL,
  recommendedConnectorsCueLabel,
  recommendedConnectorsToConnect,
  useRecommendedConnectorCues,
} from '@canopy/ui-app/capability';
import { SidebarWorkspaceHoverPanel } from '@canopy/ui-shared/components';
import {
  DECISIONS_COPY,
  useWaitingDecisionCount,
} from '@canopy/ui-app/bots/decisions';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { OrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  Fragment,
  lazy,
  memo,
  Suspense,
  type JSX,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { deriveSidebarNavRegions } from '@canopy/desktop-shared/lib/sidebar-nav-layout';
import { WORKSPACE_LABEL_PLURAL } from '@canopy/protocol/ui-labels';
import {
  AppAdvisorIcon,
  ChevronDownIcon,
  EditBigIcon,
  ExperimentIcon,
  PlusMediumIcon,
  SearchIcon,
  SettingsIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  ActionMenuRowStyle,
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  type MenuItemStatus,
  MenuRowStyleProvider,
  DEFAULT_MENU_ROW_STYLE,
  QUIET_MENU_ROW_STYLE,
  Menu,
  MenuPointAnchor,
  SidebarMoreControl,
  SidebarNavMarker,
  useContextMenuPlacement,
} from '@canopy/ui-shared';
import {
  getSidebarNavItemDefs,
  type SidebarNavItemDef,
} from './sidebar-nav-items';
import {
  isSidebarNavigationHidden,
  measureSidebarNavigationThreshold,
} from './sidebar-navigation-visibility';
import { hasClaudeWorkerTerminalMode } from './workers-visibility';
import { WakeLockIndicator } from './WakeLockIndicator';
import { ResourceDiagnosticsControl } from '../resource-diagnostics/ResourceDiagnosticsPill';
import { SidebarResizeHandle } from './SidebarResizeHandle';
import { SidebarAccountMenu } from './SidebarAccountMenu';
import { useDesktopWorkspaceContextAvailability } from '@/hooks/useDesktopWorkspaceContextSwitcher';
import { DesktopSidebarContextSwitcher } from './DesktopSidebarContextSwitcher';
import { SidebarFooterBanner } from './SidebarFooterBanner';
import { SidebarNavRow } from './SidebarNavRow';
import {
  activateSidebarNavItem,
  SidebarScrollArea,
} from '@canopy/ui-app/sidebar';
import { MoreStickyLead } from './StickyWorkspaceControls';
import { DesktopRailPlaceholder } from './DesktopRailPlaceholder';
import { CustomizeSidebarModal } from './CustomizeSidebarModal';
import { deriveStickyStackSeats } from './sticky-stack-seats';
import type { NavigationPage } from '@/stores/navigationStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { publishRecoveryShellSnapshot } from '@/stores/recoveryShellSnapshotStore';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import {
  AppAdvisorSidebarEntries,
  useAppAdvisorActiveEntryId,
  useAppAdvisorSidebarEntries,
  useEntriesSavedUnread,
} from '@/components/app-advisor/AppAdvisorSidebarEntries';
import { botsNavHiddenKeys } from '@/components/bots/bots-nav';
import { DesktopBotsSidebarProvider } from '@/components/bots/desktopBotsSidebarContext';
import {
  useBotsSectionVisible,
  useDesktopBotsSidebar,
} from '@/components/bots/useDesktopBotsSidebar';
import { useBotChatsTracked } from '@/lib/bots/bot-chats-tracked';
import { botAwaitsQuestion } from '@/lib/bots/question-waiting';
import { useChatStore } from '@/stores/chatStore';
import {
  useLabsExperimentEnabled,
  useLabsHiddenSidebarKeys,
  useLabsOwnedSidebarKeys,
} from '@/stores/labsExperimentsStore';
import { useSidebarStore } from '@/stores/sidebarStore';
import {
  desktopSidebarSectionsStore,
  useDesktopSidebarSections,
} from '@/stores/sidebarSectionsStore';
import { useLiveShareSharedWithYouNews } from '@/live-share/useLiveShareSharedWithYouNews';
import { SHARED_WITH_YOU_HIDDEN_NEWS_LABEL } from '@canopy/ui-app/sidebar';
import { sidebarSectionCollapseKey } from '@canopy/app-state';
import {
  Surface,
  Badge,
  RailIconButton,
  RunningGlyph,
  ThinkingSpinner,
  TitlebarIconButton,
  useOverlayEscape,
} from '@canopy/ui-shared/components';
import {
  cancelSidebarPreviewClose,
  closeSidebarPreviewAndRefocusToggle,
  requestSidebarPreviewClose,
} from '@/lib/sidebar-preview-controller';
import { useObservabilityStore } from '@/stores/observabilityStore';
import { useResourceMonitorStore } from '@/stores/resourceMonitorStore';
import { subscribePreferencesUpdated } from '@/lib/preferences-events';
import { useMemoryReportStore } from '@/stores/memoryReportStore';
import { shouldSubscribeResourceMonitor } from '../sidebar-resource-monitor';
import { useAppBottomStatusHost } from '@/hooks/useAppBottomStatusHost';
import {
  shouldReserveSidebarTrafficLightRegion,
  sidebarMinWidthCss,
  sidebarMinWidthPx,
  titlebarCornerWidthCss,
  titlebarRowPaddingBottomCss,
  titlebarRowPaddingTopCss,
} from '../sidebar-layout';
import { readUiZoomFactor } from '@/lib/ui-zoom-factor';
import type { WorktreeDiffStatsStyle } from '@canopy/desktop-shared/types';
import {
  STICKY_WORKSPACE_SLOT_ROW_SELECTOR,
  STICKY_WORKSPACE_SLOT_SELECTOR,
} from '@canopy/ui-app/sidebar';
import {
  CHATS_SELECTED_ITEM_FLOW_SELECTOR,
  CHATS_SELECTED_PIN_SELECTOR,
  computeChatsSelectedPinBand,
  computeChatsSelectedPinState,
  computeStickySelectedPinBand,
  computeStickySelectedPinState,
  computeStickySelectedPinTopGroupHeight,
  NO_SELECTED_PIN,
  SELECTED_ITEM_FLOW_SELECTOR,
  SELECTED_PIN_BOTTOM_CLIP_VAR,
  SELECTED_PIN_BOTTOM_SELECTOR,
  SELECTED_PIN_HEADER_PART_SELECTOR,
  SELECTED_PIN_ROW_PART_SELECTOR,
  SELECTED_PIN_TOP_CLIP_VAR,
  SELECTED_PIN_TOP_HEIGHT_VAR,
  SELECTED_PIN_TOP_SELECTOR,
  type StickySelectedItemMetrics,
  type StickySelectedPinState,
} from '@canopy/ui-app/sidebar';
import {
  chatsContentHasRows,
  CHATS_CONTENT_SELECTOR,
  CHATS_HEADER_SELECTOR,
  CHATS_HEADER_STUCK_ATTR,
  CHATS_HEADER_SEAT_BOTTOM_ATTR,
  isChatsContentOccluded,
} from '@canopy/ui-app/sidebar';
import { formatShortcut as formatShortcutHint } from '@canopy/ui-shared/lib/shortcuts';
import {
  SIDEBAR_NAVIGATION_MASK_EDGE_PX,
  shouldShowProjectsPin,
  sidebarNavigationMaskStops,
} from '@canopy/ui-app/sidebar';
import {
  PROJECTS_HEADER_SELECTOR,
  PROJECTS_PIN_SELECTOR,
  SIDEBAR_BOTS_HEADER_SELECTOR,
  SIDEBAR_FLOW_SECTION_SELECTOR,
  SIDEBAR_ROOT_SELECTOR,
  SIDEBAR_VIEWPORT_SELECTOR,
  SIDEBAR_VIEWPORT_TEST_ID,
  STICKY_CONTROLS_SELECTOR,
} from '@canopy/ui-app/sidebar';
import { devPagesEntryTarget, isDevPage } from '@/components/pages/dev-pages';
import { localPlatform } from '@/lib/local-platform';
import {
  isPageAvailable,
  useIsPageAvailable,
} from '@/lib/navigation/page-availability';

const DesktopSidebarActivityToggle = lazy(() =>
  import('./DesktopSidebarActivityToggle').then((module) => ({
    default: module.DesktopSidebarActivityToggle,
  })),
);

const DesktopSharedSidebarHost = memo(
  lazy(() =>
    import('./DesktopSharedSidebarHost').then((module) => ({
      default: module.DesktopSharedSidebarHost,
    })),
  ),
);

export interface AppSidebarProps {
  activePage: NavigationPage;
  onNavigate: (page: NavigationPage) => void;
  onReturnToSectionRoot: (page: NavigationPage) => void;
  onSettingsClick: () => void;
  settingsOpen: boolean;
  onRemoteControlClick: () => void;
  ledgerEnabled?: boolean;
  claudeTuiWorkersEnabled: boolean;
  onAppAdvisorClick: () => void;
  appAdvisorOpen: boolean;
  appAdvisorThinking: boolean;
  appAdvisorUnread: boolean;
  workersActive: boolean;
}

const SEARCH_SHORTCUT = formatShortcutHint('open-command-palette');
const NEW_TASK_SHORTCUT = formatShortcutHint('new-task');
const STICKY_CONTROLS_TOP_PX = 1;
const DEFAULT_WHEEL_LINE_HEIGHT_PX = 16;
const WORKSPACE_HEADER_TOP_VAR = '--sidebar-workspace-header-top';
const STICKY_STACK_HEIGHT_VAR = '--sidebar-sticky-stack-height';

const WORKSPACE_CLIP_BAND_PX = 40;

const WORKSPACES_SLOT_HEIGHT_VAR = '--sidebar-workspaces-slot-height';

const EXTERNAL_PROJECTS_HEADER_OFFSET_VAR =
  '--sidebar-external-projects-header-offset';

interface StickyViewportMetrics {
  chatsHeaderTop: number;
  chatsStackHeight: number;
  chatsAboveProjects: boolean;
  workspaceHeaderTop: number | null;
  selectedPinBottomClip: number;
  externalProjectsHeaderHeight: number;
  selectedPinTopHeight: number;
  workspacesSlotReserved: boolean;
}

const stickyViewportMetrics = new WeakMap<HTMLElement, StickyViewportMetrics>();

function getStickyViewportMetrics(
  viewport: HTMLElement,
): StickyViewportMetrics {
  let metrics = stickyViewportMetrics.get(viewport);
  if (!metrics) {
    metrics = {
      chatsHeaderTop: STICKY_CONTROLS_TOP_PX,
      chatsStackHeight: 0,
      chatsAboveProjects: true,
      workspaceHeaderTop: null,
      selectedPinBottomClip: 0,
      externalProjectsHeaderHeight: 0,
      selectedPinTopHeight: 0,
      workspacesSlotReserved: true,
    };
    stickyViewportMetrics.set(viewport, metrics);
  }
  return metrics;
}

function syncViewportScrollPadding(viewport: HTMLElement): void {
  const metrics = getStickyViewportMetrics(viewport);
  if (metrics.workspaceHeaderTop === null) return;
  const stackPx =
    metrics.workspaceHeaderTop +
    metrics.externalProjectsHeaderHeight +
    metrics.selectedPinTopHeight;
  const bandPadding = metrics.workspacesSlotReserved
    ? `calc(${stackPx}px + 2rem)`
    : `${stackPx}px`;
  const scrollPadding = metrics.chatsAboveProjects
    ? bandPadding
    : `max(${bandPadding}, ${metrics.chatsHeaderTop + metrics.chatsStackHeight}px)`;
  if (viewport.dataset.sidebarScrollPadding !== scrollPadding) {
    viewport.dataset.sidebarScrollPadding = scrollPadding;
    viewport.style.scrollPaddingTop = scrollPadding;
  }
}

function setStylePropertyIfChanged(
  element: HTMLElement | null,
  name: string,
  value: string | null,
): void {
  if (!element) return;
  const current = element.style.getPropertyValue(name);
  if (value === null) {
    if (current !== '') element.style.removeProperty(name);
  } else if (current !== value) {
    element.style.setProperty(name, value);
  }
}

function setAttributeIfChanged(
  element: HTMLElement,
  name: string,
  value: string | null,
): void {
  if (value === null) {
    if (element.hasAttribute(name)) element.removeAttribute(name);
  } else if (element.getAttribute(name) !== value) {
    element.setAttribute(name, value);
  }
}

function syncExternalProjectsHeaderOffset(
  viewport: HTMLElement,
  layout: StickyWorkspaceRailLayout,
  scrollTop: number,
): void {
  const { externalProjectsHeaderFlowTop, externalProjectsHeaderHeight } =
    layout;
  if (externalProjectsHeaderFlowTop === null) return;
  const seat = getStickyViewportMetrics(viewport).workspaceHeaderTop ?? 0;
  const naturalTop = externalProjectsHeaderFlowTop - scrollTop;
  const offset = Math.round(
    Math.max(
      externalProjectsHeaderHeight,
      Math.max(seat, naturalTop) + externalProjectsHeaderHeight - seat,
    ),
  );
  setStylePropertyIfChanged(
    layout.stickyControls,
    EXTERNAL_PROJECTS_HEADER_OFFSET_VAR,
    `${offset}px`,
  );
}

function syncWorkspacesSlotHeightVar(
  workspacesContent: HTMLElement | null,
  reserveSlotHeight: boolean,
): void {
  setStylePropertyIfChanged(
    workspacesContent,
    WORKSPACES_SLOT_HEIGHT_VAR,
    reserveSlotHeight ? null : '0px',
  );
}

const chatsSelectedPinHeight = new WeakMap<HTMLElement, number>();

function chatsHeaderSeatBottom(viewport: HTMLElement): number {
  const metrics = getStickyViewportMetrics(viewport);
  return (
    metrics.chatsHeaderTop +
    metrics.chatsStackHeight -
    (chatsSelectedPinHeight.get(viewport) ?? 0)
  );
}

function syncChatsSelectedPinHeight(
  viewport: HTMLElement,
  height: number,
): boolean {
  if ((chatsSelectedPinHeight.get(viewport) ?? 0) === height) return false;
  if (height > 0) {
    chatsSelectedPinHeight.set(viewport, height);
  } else {
    chatsSelectedPinHeight.delete(viewport);
  }
  syncStickyWorkspaceHeaderOffset(viewport);
  return true;
}

interface StickyWorkspaceHeaderOffsetMeasurement {
  readonly stickyControls: HTMLElement;
  readonly workspacesContent: HTMLElement | null;
  readonly chatsHeader: HTMLElement | null;
  readonly chatsHeaderHeight: number;
  readonly moreHeight: number;
  readonly botsHeader: HTMLElement | null;
  readonly botsHeaderHeight: number;
  readonly botsAfterChats: boolean;
  readonly chatsAboveProjects: boolean;
  readonly stickyControlsHeight: number;
  readonly projectsHeader: HTMLElement | null;
  readonly projectsHeaderHeight: number;
}

function resolveProjectsOrderAnchor(viewport: HTMLElement): HTMLElement | null {
  return (
    viewport.querySelector<HTMLElement>(PROJECTS_HEADER_SELECTOR) ??
    viewport.querySelector<HTMLElement>(STICKY_CONTROLS_SELECTOR)
  );
}

function isAheadOfProjects(
  element: HTMLElement,
  projects: HTMLElement | null,
): boolean {
  return (
    projects === null ||
    (element.compareDocumentPosition(projects) &
      Node.DOCUMENT_POSITION_FOLLOWING) !==
      0
  );
}

function resolveSeatedBotsHeader(
  viewport: HTMLElement,
  header: HTMLElement | null = viewport.querySelector<HTMLElement>(
    SIDEBAR_BOTS_HEADER_SELECTOR,
  ),
): HTMLElement | null {
  if (header === null || header.offsetHeight === 0) return null;
  if (!isAheadOfProjects(header, resolveProjectsOrderAnchor(viewport))) {
    return null;
  }
  const position =
    header.ownerDocument.defaultView?.getComputedStyle(header).position;
  return position === 'sticky' ? header : null;
}

function publishChatsSeatBottom(
  header: HTMLElement | null,
  seatBottom: number | null,
): void {
  if (header === null) return;
  if (seatBottom === null) {
    header.removeAttribute(CHATS_HEADER_SEAT_BOTTOM_ATTR);
    return;
  }
  const value = String(seatBottom);
  if (header.getAttribute(CHATS_HEADER_SEAT_BOTTOM_ATTR) !== value) {
    header.setAttribute(CHATS_HEADER_SEAT_BOTTOM_ATTR, value);
  }
}

function seatBotsHeader(header: HTMLElement | null, top: number | null): void {
  if (header === null) return;
  const value = top === null ? '' : `${top}px`;
  if (header.style.top !== value) header.style.top = value;
}

function measureStickyWorkspaceHeaderOffset(
  viewport: HTMLElement,
): StickyWorkspaceHeaderOffsetMeasurement | null {
  const stickyControls = viewport.querySelector<HTMLElement>(
    STICKY_CONTROLS_SELECTOR,
  );
  if (!stickyControls) return null;
  const workspacesContent = viewport.querySelector<HTMLElement>(
    WORKSPACES_ROWS_SELECTOR,
  );
  const chatsHeader = viewport.querySelector<HTMLElement>(
    CHATS_HEADER_SELECTOR,
  );
  const moreLead = viewport.querySelector<HTMLElement>(
    '[data-sidebar-more-lead]',
  );
  const projectsHeader = resolveExternalProjectsHeader(
    viewport,
    stickyControls,
  );
  const botsHeader = viewport.querySelector<HTMLElement>(
    SIDEBAR_BOTS_HEADER_SELECTOR,
  );
  const seatedBotsHeader = resolveSeatedBotsHeader(viewport, botsHeader);
  return {
    stickyControls,
    workspacesContent,
    chatsHeader,
    chatsHeaderHeight: chatsHeader?.offsetHeight ?? 0,
    moreHeight: moreLead?.offsetHeight ?? 0,
    botsHeader,
    botsHeaderHeight: seatedBotsHeader?.offsetHeight ?? 0,
    botsAfterChats:
      botsHeader !== null &&
      chatsHeader !== null &&
      (chatsHeader.compareDocumentPosition(botsHeader) &
        Node.DOCUMENT_POSITION_FOLLOWING) !==
        0,
    chatsAboveProjects:
      chatsHeader === null ||
      isAheadOfProjects(chatsHeader, resolveProjectsOrderAnchor(viewport)),
    stickyControlsHeight: stickyControls.getBoundingClientRect().height,
    projectsHeader,
    projectsHeaderHeight: projectsHeader?.offsetHeight ?? 0,
  };
}

function applyStickyWorkspaceHeaderOffset(
  viewport: HTMLElement,
  measurement: StickyWorkspaceHeaderOffsetMeasurement | null,
): void {
  const metrics = getStickyViewportMetrics(viewport);
  if (!measurement) {
    metrics.workspaceHeaderTop = null;
    seatBotsHeader(
      viewport.querySelector<HTMLElement>(SIDEBAR_BOTS_HEADER_SELECTOR),
      null,
    );
    publishChatsSeatBottom(
      viewport.querySelector<HTMLElement>(CHATS_HEADER_SELECTOR),
      null,
    );
    const workspacesContent = viewport.querySelector<HTMLElement>(
      WORKSPACES_ROWS_SELECTOR,
    );
    setStylePropertyIfChanged(
      workspacesContent,
      WORKSPACE_HEADER_TOP_VAR,
      null,
    );
    return;
  }
  const {
    stickyControls,
    workspacesContent,
    chatsHeader,
    chatsHeaderHeight,
    moreHeight,
    botsHeader,
    botsHeaderHeight,
    botsAfterChats,
    chatsAboveProjects,
    stickyControlsHeight,
    projectsHeader,
    projectsHeaderHeight,
  } = measurement;
  const seats = deriveStickyStackSeats({
    topPx: STICKY_CONTROLS_TOP_PX,
    more: moreHeight,
    seatedBots: botsHeaderHeight,
    chatsHeader: chatsHeaderHeight,
    chatsSelectedPin:
      chatsHeader !== null ? (chatsSelectedPinHeight.get(viewport) ?? 0) : 0,
    botsAfterChats,
    chatsAboveProjects,
    externalProjectsHeader: projectsHeaderHeight,
    controls: stickyControlsHeight,
  });
  metrics.chatsHeaderTop = seats.chatsHeaderTop;
  metrics.chatsStackHeight = seats.chatsStackHeight;
  metrics.chatsAboveProjects = chatsAboveProjects;
  setStylePropertyIfChanged(
    stickyControls,
    STICKY_STACK_HEIGHT_VAR,
    `${seats.stackHeight}px`,
  );
  seatBotsHeader(botsHeader, seats.botsTop);
  const chatsHeaderTop = `${seats.chatsHeaderTop}px`;
  if (chatsHeader !== null && chatsHeader.style.top !== chatsHeaderTop) {
    chatsHeader.style.top = chatsHeaderTop;
  }
  publishChatsSeatBottom(
    chatsHeader,
    chatsAboveProjects ? null : seats.chatsPinSeatTop,
  );
  const chatsPinSeat = viewport.querySelector<HTMLElement>(
    CHATS_SELECTED_PIN_SELECTOR,
  );
  const chatsPinSeatTop = `${seats.chatsPinSeatTop}px`;
  if (chatsPinSeat !== null && chatsPinSeat.style.top !== chatsPinSeatTop) {
    chatsPinSeat.style.top = chatsPinSeatTop;
  }
  const headerTopPx = seats.workspaceHeaderTop;
  metrics.workspaceHeaderTop = headerTopPx;
  const value = `${headerTopPx}px`;
  setStylePropertyIfChanged(workspacesContent, WORKSPACE_HEADER_TOP_VAR, value);
  if (projectsHeader !== null && projectsHeader.style.top !== value) {
    projectsHeader.style.top = value;
  }
  const externalProjectsHeight = `${projectsHeaderHeight}px`;
  setStylePropertyIfChanged(
    stickyControls,
    EXTERNAL_PROJECTS_HEADER_HEIGHT_VAR,
    externalProjectsHeight,
  );
  setStylePropertyIfChanged(
    workspacesContent,
    EXTERNAL_PROJECTS_HEADER_HEIGHT_VAR,
    externalProjectsHeight,
  );
  metrics.externalProjectsHeaderHeight = projectsHeaderHeight;
  syncViewportScrollPadding(viewport);
}

function syncStickyWorkspaceHeaderOffset(viewport: HTMLElement): void {
  applyStickyWorkspaceHeaderOffset(
    viewport,
    measureStickyWorkspaceHeaderOffset(viewport),
  );
}

interface StickyWorkspaceSectionClip {
  readonly workspaceId: string;
  readonly header: HTMLElement;
  readonly headerFlowTop: number;
  readonly headerHeight: number;
  readonly rows: HTMLElement | null;
}

function computeWorkspacesStickyThreshold(
  viewport: HTMLElement,
  sentinelOffsetTop: number,
): number {
  const projects = resolveProjectsOrderAnchor(viewport);
  const aheadOfProjects = (element: HTMLElement): boolean =>
    isAheadOfProjects(element, projects);
  const chatsSection = viewport.querySelector<HTMLElement>(
    CHATS_CONTENT_SELECTOR,
  );
  let aheadHeight =
    chatsSection !== null && aheadOfProjects(chatsSection)
      ? chatsSection.offsetHeight
      : 0;
  for (const section of Array.from(
    viewport.querySelectorAll<HTMLElement>(SIDEBAR_FLOW_SECTION_SELECTOR),
  )) {
    if (aheadOfProjects(section)) aheadHeight += flowSectionHeight(section);
  }
  aheadHeight -= resolveSeatedBotsHeader(viewport)?.offsetHeight ?? 0;
  const chatsHeader = viewport.querySelector<HTMLElement>(
    CHATS_HEADER_SELECTOR,
  );
  const chatsPinAhead =
    chatsHeader !== null && aheadOfProjects(chatsHeader)
      ? (chatsSelectedPinHeight.get(viewport) ?? 0)
      : 0;
  return sentinelOffsetTop + aheadHeight - chatsPinAhead;
}

function flowSectionHeight(section: HTMLElement): number {
  if (section.offsetHeight > 0) return section.offsetHeight;
  let height = 0;
  for (const child of Array.from(section.children)) {
    if (child instanceof HTMLElement) height += child.offsetHeight;
  }
  return height;
}

interface WorkspaceClipGeometry {
  readonly workspacesContent: HTMLElement;
  readonly stickyThreshold: number;
  readonly flowTop: string;
  readonly clipStart: string;
  readonly clipDistance: string;
  readonly bottomClipStart: string;
  readonly clipTotal: string;
}

function measureWorkspaceClipGeometry(
  viewport: HTMLElement,
): WorkspaceClipGeometry | null {
  const stickySentinel = viewport.querySelector<HTMLElement>(
    '[data-testid="sidebar-sticky-workspace-sentinel"]',
  );
  const workspacesContent = viewport.querySelector<HTMLElement>(
    WORKSPACES_ROWS_SELECTOR,
  );
  if (!stickySentinel || !workspacesContent) return null;
  const viewportScrollHeight = viewport.scrollHeight;
  const viewportClientHeight = viewport.clientHeight;
  const workspacesContentFlowTop =
    getLayoutOffsetTop(workspacesContent) - getLayoutOffsetTop(viewport);
  const stickyThreshold = computeWorkspacesStickyThreshold(
    viewport,
    stickySentinel.offsetTop,
  );
  const workspacesContentHeight = workspacesContent.offsetHeight;
  const clipStart = `${stickyThreshold}px`;
  const clipDistance = `${viewportScrollHeight - viewportClientHeight - stickyThreshold}px`;
  const bottomClipStart = `${workspacesContentFlowTop + workspacesContentHeight - viewportClientHeight}px`;
  const clipTotal = `${viewportScrollHeight - viewportClientHeight}px`;
  return {
    workspacesContent,
    stickyThreshold,
    flowTop: `${workspacesContentFlowTop}px`,
    clipStart,
    clipDistance,
    bottomClipStart,
    clipTotal,
  };
}

function applyWorkspaceClipGeometryVars(
  geometry: WorkspaceClipGeometry | null,
): number | null {
  if (!geometry) return null;
  const {
    workspacesContent,
    stickyThreshold,
    flowTop,
    clipStart,
    clipDistance,
    bottomClipStart,
    clipTotal,
  } = geometry;
  if (
    workspacesContent.style.getPropertyValue(
      '--sidebar-workspaces-flow-top',
    ) !== flowTop
  ) {
    workspacesContent.style.setProperty(
      '--sidebar-workspaces-flow-top',
      flowTop,
    );
  }
  if (
    workspacesContent.style.getPropertyValue(
      '--sidebar-workspaces-clip-start',
    ) !== clipStart
  ) {
    workspacesContent.style.setProperty(
      '--sidebar-workspaces-clip-start',
      clipStart,
    );
  }
  if (
    workspacesContent.style.getPropertyValue(
      '--sidebar-workspaces-clip-distance',
    ) !== clipDistance
  ) {
    workspacesContent.style.setProperty(
      '--sidebar-workspaces-clip-distance',
      clipDistance,
    );
  }
  if (
    workspacesContent.style.getPropertyValue(
      '--sidebar-workspaces-bottom-clip-start',
    ) !== bottomClipStart
  ) {
    workspacesContent.style.setProperty(
      '--sidebar-workspaces-bottom-clip-start',
      bottomClipStart,
    );
  }
  if (
    workspacesContent.style.getPropertyValue(
      '--sidebar-workspaces-clip-total',
    ) !== clipTotal
  ) {
    workspacesContent.style.setProperty(
      '--sidebar-workspaces-clip-total',
      clipTotal,
    );
  }
  return stickyThreshold;
}

function syncWorkspaceClipGeometryVars(viewport: HTMLElement): number | null {
  return applyWorkspaceClipGeometryVars(measureWorkspaceClipGeometry(viewport));
}

interface StickySelectedPinLayout {
  readonly seat: 'project' | 'chats';
  readonly flowRow: HTMLElement;
  readonly flowHeader: HTMLElement | null;
  readonly flowGroupHeader: HTMLElement | null;
  readonly topGroupHeaderPart: HTMLElement | null;
  readonly bottomGroupHeaderPart: HTMLElement | null;
  readonly workspaceId: string | null;
  readonly metrics: StickySelectedItemMetrics;
  readonly topGroup: HTMLElement;
  readonly otherTopGroup: HTMLElement | null;
  readonly bottomGroup: HTMLElement;
  readonly bottomHeaderPart: HTMLElement;
  readonly stickyControls: HTMLElement | null;
  readonly workspacesContent: HTMLElement | null;
}

interface StickyWorkspaceRailLayout {
  stickyThreshold: number;
  readonly stickyControls: HTMLElement | null;
  readonly projectsPin: HTMLElement | null;
  readonly primaryNavigation: HTMLElement | null;
  readonly primaryNavigationOffsetTop: number;
  readonly primaryNavigationHeight: number;
  readonly chatsSection: HTMLElement | null;
  readonly chatsSectionOffsetTop: number;
  readonly chatsSectionHeight: number;
  readonly chatsHeader: HTMLElement | null;
  readonly chatsHeaderFlowBottom: number | null;
  readonly externalProjectsHeaderFlowTop: number | null;
  readonly externalProjectsHeaderHeight: number;
  readonly projectsPinAnchor: HTMLElement | null;
  readonly workspacesContent: HTMLElement | null;
  readonly stickyWorkspaceSlot: HTMLElement | null;
  readonly stickySlotRows: ReadonlyMap<string, HTMLElement>;
  readonly stickySlotRowHeights: ReadonlyMap<string, number>;
  readonly wheelLineHeight: number;
  readonly viewportClientHeight: number;
  readonly workspaceSections: readonly StickyWorkspaceSectionClip[];
  readonly selectedPin: StickySelectedPinLayout | null;
  activeStickySlotRow: HTMLElement | null;
  incomingStickySlotRow: HTMLElement | null;
  incomingFlowHeader: HTMLElement | null;
  activeFlowSectionIndex: number;
  lastSyncedScrollTop: number | null;
  stickyControlsVisible: boolean;
}

const stickySelectedPinInertRow = new WeakMap<HTMLElement, HTMLElement>();
const stickySelectedPinInertHeader = new WeakMap<HTMLElement, HTMLElement>();
const stickySelectedPinInertGroupHeader = new WeakMap<
  HTMLElement,
  HTMLElement
>();

function syncFlowHeaderAccessibility(header: HTMLElement): void {
  const covered =
    header.dataset.sidebarStickyFlowHidden === 'true' ||
    header.dataset.sidebarSelectedPinFlowHidden === 'true';
  if (header.inert !== covered) header.inert = covered;
  setAttributeIfChanged(header, 'aria-hidden', covered ? 'true' : null);
}

function measureStickySelectedPin(
  viewport: HTMLElement,
): StickySelectedPinLayout | null {
  const flowRow = viewport.querySelector<HTMLElement>(
    SELECTED_ITEM_FLOW_SELECTOR,
  );
  if (!flowRow) return measureChatsSelectedPin(viewport);
  if (flowRow.offsetParent === null || flowRow.offsetHeight === 0) {
    return null;
  }
  const workspaceRoot = flowRow.closest<HTMLElement>(
    '[data-sidebar-workspace-id]',
  );
  const header =
    workspaceRoot?.querySelector<HTMLElement>(
      '.sidebar-workspace-sticky-header, [data-sidebar-workspace-header]',
    ) ?? null;
  if (!workspaceRoot) return null;
  const sidebarRoot = viewport.closest<HTMLElement>(SIDEBAR_ROOT_SELECTOR);
  const topGroup = viewport.querySelector<HTMLElement>(
    SELECTED_PIN_TOP_SELECTOR,
  );
  const bottomGroup =
    sidebarRoot?.querySelector<HTMLElement>(SELECTED_PIN_BOTTOM_SELECTOR) ??
    null;
  const topHeaderPart = topGroup?.querySelector<HTMLElement>(
    SELECTED_PIN_HEADER_PART_SELECTOR,
  );
  const topRowPart = topGroup?.querySelector<HTMLElement>(
    SELECTED_PIN_ROW_PART_SELECTOR,
  );
  const bottomHeaderPart = bottomGroup?.querySelector<HTMLElement>(
    SELECTED_PIN_HEADER_PART_SELECTOR,
  );
  const bottomRowPart = bottomGroup?.querySelector<HTMLElement>(
    SELECTED_PIN_ROW_PART_SELECTOR,
  );
  if (
    !topGroup ||
    !bottomGroup ||
    !bottomHeaderPart ||
    topHeaderPart?.childElementCount === undefined ||
    topRowPart?.childElementCount === undefined ||
    topRowPart.childElementCount === 0 ||
    bottomRowPart?.childElementCount === undefined ||
    bottomRowPart.childElementCount === 0
  ) {
    return null;
  }
  const groupRoot = flowRow.closest<HTMLElement>(
    '[data-sidebar-item-group-id]',
  );
  const flowGroupHeader =
    groupRoot?.querySelector<HTMLElement>('[data-sidebar-item-group-header]') ??
    null;
  const topGroupHeaderPart = topGroup.querySelector<HTMLElement>(
    '[data-sidebar-selected-pin-part="group-header"]',
  );
  const bottomGroupHeaderPart = bottomGroup.querySelector<HTMLElement>(
    '[data-sidebar-selected-pin-part="group-header"]',
  );
  const groupHeaderHeight = flowGroupHeader?.offsetHeight ?? 0;
  if (
    groupHeaderHeight > 0 &&
    (!topGroupHeaderPart?.childElementCount ||
      !bottomGroupHeaderPart?.childElementCount)
  )
    return null;
  const viewportFlowTop = getLayoutOffsetTop(viewport);
  return {
    seat: 'project',
    flowRow,
    flowGroupHeader,
    topGroupHeaderPart,
    bottomGroupHeaderPart,
    flowHeader: header,
    workspaceId: workspaceRoot.dataset.sidebarWorkspaceId ?? null,
    metrics: {
      rowFlowTop: getLayoutOffsetTop(flowRow) - viewportFlowTop,
      rowHeight: flowRow.offsetHeight,
      headerFlowTop: header
        ? getLayoutOffsetTop(header) - viewportFlowTop
        : getLayoutOffsetTop(workspaceRoot) - viewportFlowTop,
      headerHeight: header?.offsetHeight ?? 0,
      groupHeaderHeight,
      groupHeaderFlowTop:
        flowGroupHeader && groupRoot
          ? getLayoutOffsetTop(groupRoot) -
            viewportFlowTop +
            (Number.parseFloat(
              groupRoot.ownerDocument.defaultView?.getComputedStyle(groupRoot)
                .paddingTop ?? '',
            ) || 0)
          : 0,
    },
    topGroup,
    otherTopGroup: viewport.querySelector<HTMLElement>(
      CHATS_SELECTED_PIN_SELECTOR,
    ),
    bottomGroup,
    bottomHeaderPart,
    stickyControls: viewport.querySelector<HTMLElement>(
      STICKY_CONTROLS_SELECTOR,
    ),
    workspacesContent: viewport.querySelector<HTMLElement>(
      WORKSPACES_ROWS_SELECTOR,
    ),
  };
}

function measureChatsSelectedPin(
  viewport: HTMLElement,
): StickySelectedPinLayout | null {
  const flowRow = viewport.querySelector<HTMLElement>(
    CHATS_SELECTED_ITEM_FLOW_SELECTOR,
  );
  if (!flowRow || flowRow.offsetParent === null || flowRow.offsetHeight === 0) {
    return null;
  }
  const seat = viewport.querySelector<HTMLElement>(CHATS_SELECTED_PIN_SELECTOR);
  const seatRowPart = seat?.querySelector<HTMLElement>(
    SELECTED_PIN_ROW_PART_SELECTOR,
  );
  const bottomGroup =
    viewport
      .closest<HTMLElement>(SIDEBAR_ROOT_SELECTOR)
      ?.querySelector<HTMLElement>(SELECTED_PIN_BOTTOM_SELECTOR) ?? null;
  const bottomHeaderPart = bottomGroup?.querySelector<HTMLElement>(
    SELECTED_PIN_HEADER_PART_SELECTOR,
  );
  const bottomRowPart = bottomGroup?.querySelector<HTMLElement>(
    SELECTED_PIN_ROW_PART_SELECTOR,
  );
  if (
    !seat ||
    !bottomGroup ||
    !bottomHeaderPart ||
    !seatRowPart ||
    seatRowPart.childElementCount === 0 ||
    !bottomRowPart ||
    bottomRowPart.childElementCount === 0
  ) {
    return null;
  }
  const rowFlowTop = getLayoutOffsetTop(flowRow) - getLayoutOffsetTop(viewport);
  return {
    seat: 'chats',
    flowGroupHeader: null,
    topGroupHeaderPart: null,
    bottomGroupHeaderPart: null,
    flowRow,
    flowHeader: null,
    workspaceId: null,
    metrics: {
      rowFlowTop,
      rowHeight: flowRow.offsetHeight,
      headerFlowTop: rowFlowTop,
      headerHeight: 0,
    },
    topGroup: seat,
    otherTopGroup: viewport.querySelector<HTMLElement>(
      SELECTED_PIN_TOP_SELECTOR,
    ),
    bottomGroup,
    bottomHeaderPart,
    stickyControls: viewport.querySelector<HTMLElement>(
      STICKY_CONTROLS_SELECTOR,
    ),
    workspacesContent: viewport.querySelector<HTMLElement>(
      WORKSPACES_ROWS_SELECTOR,
    ),
  };
}

function setPinSurfaceActive(surface: HTMLElement, active: boolean): void {
  const hidden = !active;
  if (surface.hidden !== hidden) surface.hidden = hidden;
  if (surface.inert !== hidden) surface.inert = hidden;
  setAttributeIfChanged(surface, 'aria-hidden', active ? null : 'true');
}

function setPinLengthVar(
  element: HTMLElement | null,
  name: string,
  value: number,
): void {
  setStylePropertyIfChanged(element, name, value > 0 ? `${value}px` : null);
}

function resetStickySelectedPin(viewport: HTMLElement): void {
  const inertRow = stickySelectedPinInertRow.get(viewport);
  if (inertRow) {
    delete inertRow.dataset.sidebarSelectedPinFlowHidden;
    if (inertRow.inert) inertRow.inert = false;
    setAttributeIfChanged(inertRow, 'aria-hidden', null);
    stickySelectedPinInertRow.delete(viewport);
  }
  const inertGroupHeader = stickySelectedPinInertGroupHeader.get(viewport);
  if (inertGroupHeader) {
    delete inertGroupHeader.dataset.sidebarSelectedPinFlowHidden;
    if (inertGroupHeader.inert) inertGroupHeader.inert = false;
    setAttributeIfChanged(inertGroupHeader, 'aria-hidden', null);
    stickySelectedPinInertGroupHeader.delete(viewport);
  }
  const inertHeader = stickySelectedPinInertHeader.get(viewport);
  if (inertHeader) {
    delete inertHeader.dataset.sidebarSelectedPinFlowHidden;
    syncFlowHeaderAccessibility(inertHeader);
    stickySelectedPinInertHeader.delete(viewport);
  }
  if (viewport.dataset.sidebarSelectedPinApplied !== 'true') return;
  delete viewport.dataset.sidebarSelectedPinApplied;
  const resetMetrics = getStickyViewportMetrics(viewport);
  resetMetrics.selectedPinBottomClip = 0;
  resetMetrics.selectedPinTopHeight = 0;
  syncViewportScrollPadding(viewport);
  const stickyControls = viewport.querySelector<HTMLElement>(
    STICKY_CONTROLS_SELECTOR,
  );
  const workspacesContent = viewport.querySelector<HTMLElement>(
    WORKSPACES_ROWS_SELECTOR,
  );
  setStylePropertyIfChanged(stickyControls, SELECTED_PIN_TOP_HEIGHT_VAR, null);
  setStylePropertyIfChanged(
    workspacesContent,
    SELECTED_PIN_TOP_HEIGHT_VAR,
    null,
  );
  setStylePropertyIfChanged(workspacesContent, SELECTED_PIN_TOP_CLIP_VAR, null);
  setStylePropertyIfChanged(
    workspacesContent,
    SELECTED_PIN_BOTTOM_CLIP_VAR,
    null,
  );
  const topGroup = viewport.querySelector<HTMLElement>(
    SELECTED_PIN_TOP_SELECTOR,
  );
  const bottomGroup = viewport
    .closest<HTMLElement>(SIDEBAR_ROOT_SELECTOR)
    ?.querySelector<HTMLElement>(SELECTED_PIN_BOTTOM_SELECTOR);
  if (topGroup) setPinSurfaceActive(topGroup, false);
  if (bottomGroup) setPinSurfaceActive(bottomGroup, false);
  const chatsSeat = viewport.querySelector<HTMLElement>(
    CHATS_SELECTED_PIN_SELECTOR,
  );
  if (chatsSeat) setPinSurfaceActive(chatsSeat, false);
}

function applyStickySelectedPin(
  viewport: HTMLElement,
  pin: StickySelectedPinLayout,
  state: StickySelectedPinState,
  band: {
    topGroupHeight: number;
    topClipExtension: number;
    bottomClipExtension: number;
  },
): void {
  const anyPin = state.top || state.bottom !== 'none';
  if (!anyPin) {
    resetStickySelectedPin(viewport);
    return;
  }
  if (viewport.dataset.sidebarSelectedPinApplied !== 'true') {
    viewport.dataset.sidebarSelectedPinApplied = 'true';
  }
  const pinMetrics = getStickyViewportMetrics(viewport);
  pinMetrics.selectedPinBottomClip = band.bottomClipExtension;
  pinMetrics.selectedPinTopHeight = Math.max(0, band.topGroupHeight);
  syncViewportScrollPadding(viewport);
  setPinLengthVar(
    pin.stickyControls,
    SELECTED_PIN_TOP_HEIGHT_VAR,
    band.topGroupHeight,
  );
  setPinLengthVar(
    pin.workspacesContent,
    SELECTED_PIN_TOP_HEIGHT_VAR,
    band.topGroupHeight,
  );
  setPinLengthVar(
    pin.workspacesContent,
    SELECTED_PIN_TOP_CLIP_VAR,
    band.topClipExtension,
  );
  setPinLengthVar(
    pin.workspacesContent,
    SELECTED_PIN_BOTTOM_CLIP_VAR,
    band.bottomClipExtension,
  );
  setPinSurfaceActive(pin.topGroup, state.top);
  if (pin.otherTopGroup && !pin.otherTopGroup.hidden) {
    setPinSurfaceActive(pin.otherTopGroup, false);
  }
  setPinSurfaceActive(pin.bottomGroup, state.bottom !== 'none');
  const hasProjectHeader =
    state.bottom === 'header-row' || state.bottom === 'header-group-row';
  const hasGroupHeader =
    state.bottom === 'group-row' || state.bottom === 'header-group-row';
  if (pin.topGroupHeaderPart)
    setPinSurfaceActive(
      pin.topGroupHeaderPart,
      state.top && (pin.metrics.groupHeaderHeight ?? 0) > 0,
    );
  if (pin.bottomGroupHeaderPart)
    setPinSurfaceActive(pin.bottomGroupHeaderPart, hasGroupHeader);
  const bottomHeaderHidden = !hasProjectHeader;
  if (pin.bottomHeaderPart.hidden !== bottomHeaderHidden) {
    pin.bottomHeaderPart.hidden = bottomHeaderHidden;
  }
  const previousInertRow = stickySelectedPinInertRow.get(viewport);
  if (previousInertRow && previousInertRow !== pin.flowRow) {
    delete previousInertRow.dataset.sidebarSelectedPinFlowHidden;
    if (previousInertRow.inert) previousInertRow.inert = false;
    setAttributeIfChanged(previousInertRow, 'aria-hidden', null);
  }
  if (pin.flowRow.dataset.sidebarSelectedPinFlowHidden !== 'true') {
    pin.flowRow.dataset.sidebarSelectedPinFlowHidden = 'true';
  }
  if (!pin.flowRow.inert) pin.flowRow.inert = true;
  setAttributeIfChanged(pin.flowRow, 'aria-hidden', 'true');
  stickySelectedPinInertRow.set(viewport, pin.flowRow);
  const previousInertHeader = stickySelectedPinInertHeader.get(viewport);
  if (
    previousInertHeader &&
    (previousInertHeader !== pin.flowHeader || !hasProjectHeader)
  ) {
    delete previousInertHeader.dataset.sidebarSelectedPinFlowHidden;
    syncFlowHeaderAccessibility(previousInertHeader);
    stickySelectedPinInertHeader.delete(viewport);
  }
  if (hasProjectHeader && pin.flowHeader) {
    if (pin.flowHeader.dataset.sidebarSelectedPinFlowHidden !== 'true') {
      pin.flowHeader.dataset.sidebarSelectedPinFlowHidden = 'true';
    }
    syncFlowHeaderAccessibility(pin.flowHeader);
    stickySelectedPinInertHeader.set(viewport, pin.flowHeader);
  }
  const previousGroupHeader = stickySelectedPinInertGroupHeader.get(viewport);
  const coverGroupHeader = state.top || hasGroupHeader;
  if (
    previousGroupHeader &&
    (previousGroupHeader !== pin.flowGroupHeader || !coverGroupHeader)
  ) {
    delete previousGroupHeader.dataset.sidebarSelectedPinFlowHidden;
    if (previousGroupHeader.inert) previousGroupHeader.inert = false;
    setAttributeIfChanged(previousGroupHeader, 'aria-hidden', null);
    stickySelectedPinInertGroupHeader.delete(viewport);
  }
  if (coverGroupHeader && pin.flowGroupHeader) {
    if (pin.flowGroupHeader.dataset.sidebarSelectedPinFlowHidden !== 'true') {
      pin.flowGroupHeader.dataset.sidebarSelectedPinFlowHidden = 'true';
    }
    if (!pin.flowGroupHeader.inert) pin.flowGroupHeader.inert = true;
    setAttributeIfChanged(pin.flowGroupHeader, 'aria-hidden', 'true');
    stickySelectedPinInertGroupHeader.set(viewport, pin.flowGroupHeader);
  }
}

interface StickySelectedPinAtRestMeasurement {
  readonly pin: StickySelectedPinLayout;
  readonly scrollTop: number;
  readonly clientHeight: number;
}

function chatsBottomPinCut(
  chatsRect: DOMRect,
  hostRect: DOMRect,
  pinBand: number,
  scrollDelta: number,
): number {
  if (pinBand <= 0) return 0;
  return Math.min(
    chatsRect.height,
    Math.max(0, chatsRect.bottom - scrollDelta - (hostRect.bottom - pinBand)),
  );
}

function syncChatsBottomPinCutAtRest(
  viewport: HTMLElement,
  pinBand: number,
): void {
  const chatsSection = viewport.querySelector<HTMLElement>(
    CHATS_CONTENT_SELECTOR,
  );
  if (!chatsSection) return;
  const value =
    pinBand <= 0
      ? '0px'
      : `${chatsBottomPinCut(
          chatsSection.getBoundingClientRect(),
          viewport.getBoundingClientRect(),
          pinBand,
          0,
        )}px`;
  if (
    chatsSection.style.getPropertyValue('--sidebar-chats-bottom-cut') !== value
  ) {
    chatsSection.style.setProperty('--sidebar-chats-bottom-cut', value);
  }
}

function measureStickySelectedPinAtRest(
  viewport: HTMLElement,
): StickySelectedPinAtRestMeasurement | null {
  const pin = measureStickySelectedPin(viewport);
  if (!pin) return null;
  return {
    pin,
    scrollTop: viewport.scrollTop,
    clientHeight: viewport.clientHeight,
  };
}

function applyStickySelectedPinAtRest(
  viewport: HTMLElement,
  measurement: StickySelectedPinAtRestMeasurement | null,
): void {
  const chatsState =
    measurement?.pin.seat === 'chats'
      ? computeChatsSelectedPinState({
          scrollTop: measurement.scrollTop,
          clientHeight: measurement.clientHeight,
          headerSeatBottom: chatsHeaderSeatBottom(viewport),
          rowFlowTop: measurement.pin.metrics.rowFlowTop,
          rowHeight: measurement.pin.metrics.rowHeight,
        })
      : null;
  if (
    syncChatsSelectedPinHeight(
      viewport,
      chatsState?.top && measurement ? measurement.pin.metrics.rowHeight : 0,
    )
  ) {
    syncWorkspaceClipGeometryVars(viewport);
  }
  if (!measurement) {
    resetStickySelectedPin(viewport);
    syncChatsBottomPinCutAtRest(viewport, 0);
    return;
  }
  const { pin } = measurement;
  if (chatsState) {
    const band = computeChatsSelectedPinBand(chatsState, pin.metrics.rowHeight);
    applyStickySelectedPin(viewport, pin, chatsState, band);
    syncChatsBottomPinCutAtRest(viewport, band.bottomClipExtension);
    return;
  }
  const stickyBandTop = getStickyViewportMetrics(viewport).workspaceHeaderTop;
  const state = computeStickySelectedPinState({
    scrollTop: measurement.scrollTop,
    clientHeight: measurement.clientHeight,
    stickyBandTop,
    metrics: pin.metrics,
  });
  const band = computeStickySelectedPinBand(state, pin.metrics, false);
  applyStickySelectedPin(viewport, pin, state, band);
  syncChatsBottomPinCutAtRest(viewport, band.bottomClipExtension);
}

const WORKSPACES_ROWS_SELECTOR =
  '[data-sidebar-workspaces-rows], [data-testid="sidebar-section-code"] > [data-sidebar-section-content]';

const EXTERNAL_PROJECTS_HEADER_HEIGHT_VAR =
  '--sidebar-external-projects-header-height';

const stickyWorkspaceRailLayoutCache = new WeakMap<
  HTMLElement,
  StickyWorkspaceRailLayout
>();

const sidebarNavigationThresholds = new WeakMap<HTMLElement, number | null>();

function restoreSidebarMoreFocus(trigger: HTMLButtonElement | null): void {
  if (!trigger?.isConnected) return;
  const focused = trigger.ownerDocument.activeElement;
  if (focused?.closest('[data-testid="sidebar-more-menu"]')) {
    trigger.focus({ preventScroll: true });
  }
}

function readSidebarNavigationHidden(
  viewport: HTMLElement | null,
  refresh = false,
): boolean {
  if (!viewport?.isConnected || viewport.scrollTop <= 0) return false;
  if (refresh || !sidebarNavigationThresholds.has(viewport)) {
    sidebarNavigationThresholds.set(
      viewport,
      measureSidebarNavigationThreshold(viewport),
    );
  }
  return isSidebarNavigationHidden(
    viewport.scrollTop,
    sidebarNavigationThresholds.get(viewport) ?? null,
  );
}

function refreshStickyWorkspaceRailLayout(viewport: HTMLElement): void {
  const previous = stickyWorkspaceRailLayoutCache.get(viewport);
  stickyWorkspaceRailLayoutCache.delete(viewport);
  if (!previous) return;

  const next = getStickyWorkspaceRailLayout(viewport);
  if (
    !next ||
    previous.stickyWorkspaceSlot !== next.stickyWorkspaceSlot ||
    previous.workspaceSections.length !== next.workspaceSections.length ||
    previous.workspaceSections.some(({ workspaceId, header, rows }, index) => {
      const section = next.workspaceSections[index];
      return (
        section.workspaceId !== workspaceId ||
        section.header !== header ||
        section.rows !== rows ||
        previous.stickySlotRows.get(workspaceId) !==
          next.stickySlotRows.get(workspaceId)
      );
    })
  ) {
    resetWorkspaceSectionClips(previous);
    resetStickyWorkspaceSlot(previous);
    return;
  }
  next.activeFlowSectionIndex = previous.activeFlowSectionIndex;
  next.incomingFlowHeader = previous.incomingFlowHeader;
  next.activeStickySlotRow = previous.activeStickySlotRow;
  next.incomingStickySlotRow = previous.incomingStickySlotRow;
}

function resetWorkspaceSectionClips(layout: StickyWorkspaceRailLayout): void {
  resetIncomingFlowHeader(layout);
  for (let index = 0; index <= layout.activeFlowSectionIndex; index += 1) {
    const { header, rows } = layout.workspaceSections[index];
    header.removeAttribute('aria-hidden');
    header.removeAttribute('data-sidebar-sticky-flow-hidden');
    header.inert = false;
    if (rows) {
      rows.removeAttribute('aria-hidden');
      rows.inert = false;
    }
  }
  layout.activeFlowSectionIndex = -1;
}

function resetStickyWorkspaceSlot(layout: StickyWorkspaceRailLayout): void {
  const { stickyWorkspaceSlot } = layout;
  if (stickyWorkspaceSlot) {
    stickyWorkspaceSlot.hidden = true;
    stickyWorkspaceSlot.inert = true;
    stickyWorkspaceSlot.setAttribute('aria-hidden', 'true');
    stickyWorkspaceSlot.removeAttribute('data-active-workspace-id');
  }
  for (const row of [
    layout.activeStickySlotRow,
    layout.incomingStickySlotRow,
  ]) {
    if (!row) continue;
    row.hidden = true;
    row.inert = true;
    row.setAttribute('aria-hidden', 'true');
    row.style.removeProperty('transform');
  }
  layout.activeStickySlotRow = null;
  layout.incomingStickySlotRow = null;
}

function resetCachedStickyWorkspaceRailLayout(viewport: HTMLElement): void {
  const layout = stickyWorkspaceRailLayoutCache.get(viewport);
  if (!layout) return;

  layout.primaryNavigation?.style.setProperty(
    '--sidebar-new-task-mask-start',
    `-${SIDEBAR_NAVIGATION_MASK_EDGE_PX}px`,
  );
  layout.primaryNavigation?.style.setProperty(
    '--sidebar-new-task-mask-end',
    '0px',
  );
  if (layout.workspacesContent) {
    layout.workspacesContent.removeAttribute(
      'data-sidebar-workspace-sticky-active',
    );
  }
  resetWorkspaceSectionClips(layout);
  resetStickyWorkspaceSlot(layout);
}

function getLayoutOffsetTop(element: HTMLElement): number {
  let offsetTop = 0;
  let current: HTMLElement | null = element;
  while (current) {
    offsetTop += current.offsetTop;
    current = current.offsetParent as HTMLElement | null;
  }
  return offsetTop;
}

function getStickyWorkspaceRailLayout(
  viewport: HTMLElement,
): StickyWorkspaceRailLayout | null {
  const cached = stickyWorkspaceRailLayoutCache.get(viewport);
  if (cached) return cached;

  const stickySentinel = viewport.querySelector<HTMLElement>(
    '[data-testid="sidebar-sticky-workspace-sentinel"]',
  );
  if (!stickySentinel) return null;

  const primaryNavigation = viewport.querySelector<HTMLElement>(
    '[data-testid="sidebar-primary-navigation"]',
  );
  const rootFontSize = Number.parseFloat(
    viewport.ownerDocument.defaultView
      ?.getComputedStyle(viewport.ownerDocument.documentElement)
      .getPropertyValue('font-size') ?? '',
  );
  const workspaceSections: StickyWorkspaceSectionClip[] = [];
  const viewportFlowTop = getLayoutOffsetTop(viewport);
  const stickyControlsElement = viewport.querySelector<HTMLElement>(
    STICKY_CONTROLS_SELECTOR,
  );
  const externalProjectsHeader = resolveExternalProjectsHeader(
    viewport,
    stickyControlsElement,
  );
  for (const header of Array.from(
    viewport.querySelectorAll<HTMLElement>(
      '.sidebar-workspace-sticky-header, [data-sidebar-workspace-header]',
    ),
  )) {
    const workspaceRoot = header.closest<HTMLElement>(
      '[data-sidebar-workspace-id]',
    );
    const workspaceId = workspaceRoot?.dataset.sidebarWorkspaceId;
    if (!workspaceId) continue;
    const rows = resolveStickyWorkspaceRows(header, workspaceRoot);
    workspaceSections.push({
      workspaceId,
      header,
      headerFlowTop: getLayoutOffsetTop(header) - viewportFlowTop,
      headerHeight: header.offsetHeight,
      rows,
    });
  }
  const chatsSectionMask = viewport.querySelector<HTMLElement>(
    CHATS_CONTENT_SELECTOR,
  );
  const chatsHeader = viewport.querySelector<HTMLElement>(
    CHATS_HEADER_SELECTOR,
  );
  const chatsHeaderOffsetTop =
    chatsHeader === null
      ? null
      : getLayoutOffsetTop(chatsHeader) - viewportFlowTop;
  const chatsHeaderFlowBottom =
    chatsSectionMask !== null
      ? getLayoutOffsetTop(chatsSectionMask) - viewportFlowTop
      : chatsHeader !== null &&
          chatsHeaderOffsetTop !== null &&
          chatsHeaderOffsetTop >
            viewport.scrollTop +
              getStickyViewportMetrics(viewport).chatsHeaderTop +
              0.5
        ? chatsHeaderOffsetTop + chatsHeader.offsetHeight
        : null;
  const stickyWorkspaceSlot = viewport.querySelector<HTMLElement>(
    STICKY_WORKSPACE_SLOT_SELECTOR,
  );
  const stickySlotRows = new Map<string, HTMLElement>();
  const stickySlotRowHeights = new Map<string, number>();
  for (const row of Array.from(
    viewport.querySelectorAll<HTMLElement>(STICKY_WORKSPACE_SLOT_ROW_SELECTOR),
  )) {
    const workspaceId = row.dataset.sidebarStickySlotWorkspaceId;
    if (workspaceId) {
      stickySlotRows.set(workspaceId, row);
      stickySlotRowHeights.set(workspaceId, row.offsetHeight);
    }
  }

  const railWorkspacesContent = viewport.querySelector<HTMLElement>(
    WORKSPACES_ROWS_SELECTOR,
  );
  const layout: StickyWorkspaceRailLayout = {
    stickyThreshold: computeWorkspacesStickyThreshold(
      viewport,
      stickySentinel.offsetTop,
    ),
    stickyControls: stickyControlsElement,
    projectsPinAnchor: resolveProjectsPinAnchor(
      viewport,
      stickyControlsElement,
    ),
    projectsPin:
      viewport
        .closest<HTMLElement>(SIDEBAR_ROOT_SELECTOR)
        ?.querySelector<HTMLElement>(PROJECTS_PIN_SELECTOR) ?? null,
    primaryNavigation,
    primaryNavigationOffsetTop: primaryNavigation
      ? getLayoutOffsetTop(primaryNavigation) - viewportFlowTop
      : 0,
    primaryNavigationHeight: primaryNavigation?.offsetHeight ?? 0,
    chatsSection: chatsSectionMask,
    chatsSectionOffsetTop: chatsSectionMask
      ? getLayoutOffsetTop(chatsSectionMask) - viewportFlowTop
      : 0,
    chatsSectionHeight: chatsSectionMask?.offsetHeight ?? 0,
    chatsHeader,
    chatsHeaderFlowBottom,
    externalProjectsHeaderFlowTop: externalProjectsHeader
      ? getLayoutOffsetTop(externalProjectsHeader) - viewportFlowTop
      : null,
    externalProjectsHeaderHeight: externalProjectsHeader?.offsetHeight ?? 0,
    workspacesContent: railWorkspacesContent,
    stickyWorkspaceSlot,
    stickySlotRows,
    stickySlotRowHeights,
    wheelLineHeight:
      Number.isFinite(rootFontSize) && rootFontSize > 0
        ? rootFontSize
        : DEFAULT_WHEEL_LINE_HEIGHT_PX,
    viewportClientHeight: viewport.clientHeight,
    workspaceSections,
    selectedPin: measureStickySelectedPin(viewport),
    activeStickySlotRow: null,
    incomingStickySlotRow: null,
    incomingFlowHeader: null,
    activeFlowSectionIndex: -1,
    lastSyncedScrollTop: null,
    stickyControlsVisible: false,
  };
  if (!sidebarNavigationThresholds.has(viewport)) {
    sidebarNavigationThresholds.set(
      viewport,
      measureSidebarNavigationThreshold(viewport),
    );
  }
  syncWorkspaceClipGeometryVars(viewport);
  stickyWorkspaceRailLayoutCache.set(viewport, layout);
  return layout;
}

function setStickyWorkspaceSlotActive(
  layout: StickyWorkspaceRailLayout,
  section: StickyWorkspaceSectionClip | null,
  incomingSection: StickyWorkspaceSectionClip | null,
  incomingDistance: number,
): boolean {
  const slot = layout.stickyWorkspaceSlot;
  const nextRow = section
    ? (layout.stickySlotRows.get(section.workspaceId) ?? null)
    : null;
  if (!slot || !nextRow || !section || !nextRow.isConnected) {
    resetStickyWorkspaceSlot(layout);
    return false;
  }

  const incomingCandidate = incomingSection
    ? layout.stickySlotRows.get(incomingSection.workspaceId)
    : null;
  const incomingRow = incomingCandidate?.isConnected ? incomingCandidate : null;
  for (const row of [
    layout.activeStickySlotRow,
    layout.incomingStickySlotRow,
  ]) {
    if (!row || row === nextRow || row === incomingRow) continue;
    row.hidden = true;
    row.inert = true;
    row.setAttribute('aria-hidden', 'true');
    row.style.removeProperty('transform');
  }
  if (nextRow.hidden) nextRow.hidden = false;
  layout.activeStickySlotRow = nextRow;
  const pushOffDistance = incomingSection
    ? Math.min(
        WORKSPACE_CLIP_BAND_PX,
        incomingSection.headerFlowTop - section.headerFlowTop,
      )
    : section.headerHeight;
  const outgoingOffset = incomingRow
    ? Math.min(0, incomingDistance - pushOffDistance)
    : 0;
  const outgoingTransform = `translateY(${outgoingOffset}px)`;
  if (nextRow.style.transform !== outgoingTransform) {
    nextRow.style.transform = outgoingTransform;
  }
  const measuredSlotRowHeight =
    layout.stickySlotRowHeights.get(section.workspaceId) ?? 0;
  const outgoingHeight = measuredSlotRowHeight || section.headerHeight;
  const outgoingIsExposed = outgoingOffset > -outgoingHeight;
  if (nextRow.inert !== !outgoingIsExposed) nextRow.inert = !outgoingIsExposed;
  setAttributeIfChanged(
    nextRow,
    'aria-hidden',
    outgoingIsExposed ? null : 'true',
  );
  if (incomingRow) {
    if (incomingRow.hidden) incomingRow.hidden = false;
    if (incomingRow.inert) incomingRow.inert = false;
    setAttributeIfChanged(incomingRow, 'aria-hidden', null);
    const incomingTransform = `translateY(${incomingDistance}px)`;
    if (incomingRow.style.transform !== incomingTransform) {
      incomingRow.style.transform = incomingTransform;
    }
  }
  layout.incomingStickySlotRow = incomingRow;

  if (slot.hidden) slot.hidden = false;
  if (slot.inert) slot.inert = false;
  setAttributeIfChanged(slot, 'aria-hidden', null);
  if (slot.dataset.activeWorkspaceId !== section.workspaceId) {
    slot.dataset.activeWorkspaceId = section.workspaceId;
  }
  return true;
}

function resetIncomingFlowHeader(layout: StickyWorkspaceRailLayout): void {
  if (!layout.incomingFlowHeader) return;
  layout.incomingFlowHeader.removeAttribute('data-sidebar-sticky-flow-hidden');
  syncFlowHeaderAccessibility(layout.incomingFlowHeader);
  layout.incomingFlowHeader = null;
}

function syncFlowWorkspaceAccessibility(
  layout: StickyWorkspaceRailLayout,
  activeSection: StickyWorkspaceSectionClip | null,
): void {
  const activeIndex = activeSection
    ? layout.workspaceSections.indexOf(activeSection)
    : -1;
  const previousIndex = layout.activeFlowSectionIndex;
  if (activeIndex === previousIndex) return;

  const firstChangedIndex = Math.max(0, Math.min(activeIndex, previousIndex));
  const lastChangedIndex = Math.max(activeIndex, previousIndex);
  for (let index = firstChangedIndex; index <= lastChangedIndex; index += 1) {
    const section = layout.workspaceSections[index];
    const headerCovered = index <= activeIndex;
    if (headerCovered) {
      section.header.setAttribute('data-sidebar-sticky-flow-hidden', 'true');
    } else {
      section.header.removeAttribute('data-sidebar-sticky-flow-hidden');
    }
    syncFlowHeaderAccessibility(section.header);

    if (!section.rows) continue;
    const rowsCovered = index < activeIndex;
    section.rows.inert = rowsCovered;
    if (rowsCovered) {
      section.rows.setAttribute('aria-hidden', 'true');
    } else {
      section.rows.removeAttribute('aria-hidden');
    }
  }
  layout.activeFlowSectionIndex = activeIndex;
}

// eslint-disable-next-line react-refresh/only-export-components
export function resolveStickyWorkspaceRows(
  header: HTMLElement,
  workspaceRoot: HTMLElement | null,
): HTMLElement | null {
  const selector =
    '[data-sidebar-section-content], [data-sidebar-folder-content]';
  const sibling = header.nextElementSibling;
  if (sibling instanceof HTMLElement && sibling.matches(selector)) {
    return sibling;
  }
  if (!workspaceRoot) return null;
  for (const candidate of Array.from(
    workspaceRoot.querySelectorAll<HTMLElement>(selector),
  )) {
    if (candidate.closest('[data-sidebar-workspace-id]') === workspaceRoot) {
      return candidate;
    }
  }
  return null;
}
function resolveExternalProjectsHeader(
  viewport: HTMLElement,
  stickyControls: HTMLElement | null,
): HTMLElement | null {
  const header = viewport.querySelector<HTMLElement>(PROJECTS_HEADER_SELECTOR);
  if (!header) return null;
  return stickyControls?.contains(header) ? null : header;
}
function resolveProjectsPinAnchor(
  viewport: HTMLElement,
  stickyControls: HTMLElement | null,
): HTMLElement | null {
  return (
    viewport.querySelector<HTMLElement>(PROJECTS_HEADER_SELECTOR) ??
    stickyControls
  );
}

function applyProjectsPinVisibility(
  projectsPin: HTMLElement,
  controlsRect: DOMRect,
  hostRect: DOMRect,
  scrollDelta: number,
): void {
  const nextHidden = !shouldShowProjectsPin({
    controlsTop: controlsRect.top,
    controlsHeight: controlsRect.height,
    hostBottom: hostRect.bottom,
    scrollDelta,
  });
  if (projectsPin.hidden !== nextHidden) {
    projectsPin.hidden = nextHidden;
  }
}

function clearChatsHeaderStuckAtRest(viewport: HTMLElement): void {
  viewport
    .querySelector<HTMLElement>(CHATS_HEADER_SELECTOR)
    ?.removeAttribute(CHATS_HEADER_STUCK_ATTR);
}

interface RailAffordancesAtRestMeasurement {
  readonly projectsPin: HTMLElement;
  readonly pinAnchorRect: DOMRect;
  readonly hostRect: DOMRect;
}

function measureRailAffordancesAtRest(
  viewport: HTMLElement,
): RailAffordancesAtRestMeasurement | null {
  const stickyControls = viewport.querySelector<HTMLElement>(
    STICKY_CONTROLS_SELECTOR,
  );
  const projectsPin = viewport
    .closest<HTMLElement>(SIDEBAR_ROOT_SELECTOR)
    ?.querySelector<HTMLElement>(PROJECTS_PIN_SELECTOR);
  const pinAnchor = resolveProjectsPinAnchor(viewport, stickyControls);
  if (!pinAnchor || !projectsPin) return null;
  return {
    projectsPin,
    pinAnchorRect: pinAnchor.getBoundingClientRect(),
    hostRect: viewport.getBoundingClientRect(),
  };
}

function applyRailAffordancesAtRest(
  measurement: RailAffordancesAtRestMeasurement | null,
): void {
  if (!measurement) return;
  applyProjectsPinVisibility(
    measurement.projectsPin,
    measurement.pinAnchorRect,
    measurement.hostRect,
    0,
  );
}

function syncStickyWorkspaceRail(
  viewport: HTMLElement,
  scrollTop = viewport.scrollTop,
): boolean | null {
  const cachedLayout = stickyWorkspaceRailLayoutCache.get(viewport);
  if (scrollTop === 0 && !cachedLayout) {
    return false;
  }
  const layout = cachedLayout ?? getStickyWorkspaceRailLayout(viewport);
  if (!layout) return null;
  if (layout.lastSyncedScrollTop === scrollTop) {
    return layout.stickyControlsVisible;
  }

  const pin = layout.selectedPin;
  const chatsPinState =
    pin?.seat === 'chats'
      ? computeChatsSelectedPinState({
          scrollTop,
          clientHeight: layout.viewportClientHeight,
          headerSeatBottom: chatsHeaderSeatBottom(viewport),
          rowFlowTop: pin.metrics.rowFlowTop,
          rowHeight: pin.metrics.rowHeight,
        })
      : null;
  if (
    syncChatsSelectedPinHeight(
      viewport,
      chatsPinState?.top && pin ? pin.metrics.rowHeight : 0,
    )
  ) {
    syncWorkspaceClipGeometryVars(viewport);
    const sentinel = viewport.querySelector<HTMLElement>(
      '[data-testid="sidebar-sticky-workspace-sentinel"]',
    );
    if (sentinel) {
      layout.stickyThreshold = computeWorkspacesStickyThreshold(
        viewport,
        sentinel.offsetTop,
      );
    }
  }

  const { stickyThreshold } = layout;
  const stickyControlsVisible = scrollTop > 0 && scrollTop >= stickyThreshold;

  const pinControls = layout.projectsPinAnchor;
  const pinTarget = layout.projectsPin;
  const measurePin = pinTarget !== null && pinControls !== null;
  const chatsHeaderBelowBand =
    !getStickyViewportMetrics(viewport).chatsAboveProjects &&
    layout.chatsHeaderFlowBottom === null
      ? layout.chatsHeader
      : null;
  const hostRect =
    measurePin || layout.chatsSection !== null || chatsHeaderBelowBand !== null
      ? viewport.getBoundingClientRect()
      : null;
  const controlsRect = measurePin ? pinControls.getBoundingClientRect() : null;
  const chatsRect =
    layout.chatsSection !== null
      ? layout.chatsSection.getBoundingClientRect()
      : null;
  const chatsHeaderRect =
    layout.chatsSection !== null && layout.chatsHeader !== null
      ? layout.chatsHeader.getBoundingClientRect()
      : null;
  const chatsHeaderBelowBandRect =
    chatsHeaderBelowBand === null
      ? null
      : (chatsHeaderRect ?? chatsHeaderBelowBand.getBoundingClientRect());

  if (pinTarget !== null && controlsRect !== null && hostRect !== null) {
    applyProjectsPinVisibility(
      pinTarget,
      controlsRect,
      hostRect,
      scrollTop - viewport.scrollTop,
    );
  }
  if (layout.workspacesContent) {
    setAttributeIfChanged(
      layout.workspacesContent,
      'data-sidebar-workspace-sticky-active',
      stickyControlsVisible ? 'true' : null,
    );
  }
  const viewportMetrics = getStickyViewportMetrics(viewport);
  const { primaryNavigation } = layout;
  if (primaryNavigation) {
    const stops = sidebarNavigationMaskStops(
      scrollTop,
      layout.primaryNavigationOffsetTop,
      layout.primaryNavigationHeight,
    );
    setStylePropertyIfChanged(
      primaryNavigation,
      '--sidebar-new-task-mask-start',
      `${stops.start}px`,
    );
    setStylePropertyIfChanged(
      primaryNavigation,
      '--sidebar-new-task-mask-end',
      `${stops.end}px`,
    );
  }

  const { chatsSection, chatsHeader } = layout;
  let chatsOccluded = false;
  if (chatsSection) {
    const chatsHeaderBottom =
      viewportMetrics.chatsHeaderTop + viewportMetrics.chatsStackHeight;
    const rawChatsMaskStart =
      scrollTop > 0
        ? scrollTop + chatsHeaderBottom - layout.chatsSectionOffsetTop
        : -SIDEBAR_NAVIGATION_MASK_EDGE_PX;
    const chatsMaskStart =
      layout.chatsSectionHeight > 0
        ? Math.min(rawChatsMaskStart, layout.chatsSectionHeight)
        : rawChatsMaskStart;
    setStylePropertyIfChanged(
      chatsSection,
      '--sidebar-new-task-mask-start',
      `${chatsMaskStart}px`,
    );
    setStylePropertyIfChanged(
      chatsSection,
      '--sidebar-new-task-mask-end',
      `${chatsMaskStart + SIDEBAR_NAVIGATION_MASK_EDGE_PX}px`,
    );
    const pinBand =
      chatsPinState !== null && pin !== null
        ? computeChatsSelectedPinBand(chatsPinState, pin.metrics.rowHeight)
            .bottomClipExtension
        : viewportMetrics.selectedPinBottomClip;
    const bottomCut =
      chatsRect !== null && hostRect !== null
        ? chatsBottomPinCut(
            chatsRect,
            hostRect,
            pinBand,
            scrollTop - viewport.scrollTop,
          )
        : 0;
    setStylePropertyIfChanged(
      chatsSection,
      '--sidebar-chats-bottom-cut',
      `${bottomCut}px`,
    );
    chatsOccluded =
      chatsRect !== null &&
      chatsHeaderRect !== null &&
      isChatsContentOccluded({
        contentBottom: chatsRect.bottom,
        headerBottom:
          chatsHeaderRect.bottom + (chatsSelectedPinHeight.get(viewport) ?? 0),
      }) &&
      chatsContentHasRows(chatsSection);
  }
  if (chatsHeader) {
    if (chatsOccluded) {
      if (chatsHeader.getAttribute(CHATS_HEADER_STUCK_ATTR) !== 'true') {
        chatsHeader.setAttribute(CHATS_HEADER_STUCK_ATTR, 'true');
      }
    } else if (chatsHeader.hasAttribute(CHATS_HEADER_STUCK_ATTR)) {
      chatsHeader.removeAttribute(CHATS_HEADER_STUCK_ATTR);
    }
  }

  const workspaceHeaderTop = viewportMetrics.workspaceHeaderTop ?? Number.NaN;
  const chatsSeatedUnderBand =
    !viewportMetrics.chatsAboveProjects &&
    scrollTop > 0 &&
    (layout.chatsHeaderFlowBottom !== null
      ? scrollTop + chatsHeaderSeatBottom(viewport) >=
        layout.chatsHeaderFlowBottom
      : chatsHeaderBelowBandRect !== null &&
        hostRect !== null &&
        chatsHeaderBelowBandRect.top -
          hostRect.top -
          Math.max(0, scrollTop - viewport.scrollTop) <=
          viewportMetrics.chatsHeaderTop + 0.5);
  const pinState: StickySelectedPinState =
    chatsPinState ??
    (pin && !chatsSeatedUnderBand
      ? computeStickySelectedPinState({
          scrollTop,
          clientHeight: layout.viewportClientHeight,
          stickyBandTop: Number.isFinite(workspaceHeaderTop)
            ? workspaceHeaderTop
            : null,
          metrics: pin.metrics,
        })
      : NO_SELECTED_PIN);
  const pinTopGroupHeight =
    pinState.top && pin?.seat === 'project'
      ? computeStickySelectedPinTopGroupHeight(pinState, pin.metrics)
      : 0;
  syncExternalProjectsHeaderOffset(viewport, layout, scrollTop);
  const { externalProjectsHeaderHeight } = layout;
  const firstHeaderWithinReach =
    layout.externalProjectsHeaderFlowTop === null
      ? scrollTop >=
        stickyThreshold - WORKSPACE_CLIP_BAND_PX - externalProjectsHeaderHeight
      : layout.externalProjectsHeaderFlowTop - scrollTop <=
        (viewportMetrics.workspaceHeaderTop ?? 0) + WORKSPACE_CLIP_BAND_PX;
  let activeSection: StickyWorkspaceSectionClip | null =
    firstHeaderWithinReach && !chatsSeatedUnderBand
      ? (layout.workspaceSections[0] ?? null)
      : null;
  if (activeSection && Number.isFinite(workspaceHeaderTop)) {
    const stickyLine =
      scrollTop +
      workspaceHeaderTop +
      externalProjectsHeaderHeight +
      pinTopGroupHeight;
    for (const section of layout.workspaceSections) {
      if (section.headerFlowTop > stickyLine) break;
      activeSection = section;
    }
  }
  const nextSection = activeSection
    ? layout.workspaceSections[
        layout.workspaceSections.indexOf(activeSection) + 1
      ]
    : null;
  const incomingDistance = nextSection
    ? nextSection.headerFlowTop -
      Math.max(scrollTop, stickyThreshold) -
      workspaceHeaderTop -
      externalProjectsHeaderHeight -
      pinTopGroupHeight
    : Infinity;
  const incomingSection =
    incomingDistance > 0 && incomingDistance < WORKSPACE_CLIP_BAND_PX
      ? (nextSection ?? null)
      : null;
  const pinCoversActiveSection =
    pinState.top &&
    pin?.seat === 'project' &&
    activeSection !== null &&
    activeSection.workspaceId === pin.workspaceId;
  const slotActive = setStickyWorkspaceSlotActive(
    layout,
    pinCoversActiveSection ? null : activeSection,
    incomingSection,
    incomingDistance,
  );
  const firstSection = layout.workspaceSections[0] ?? null;
  const firstSlotRow = firstSection
    ? (layout.stickySlotRows.get(firstSection.workspaceId) ?? null)
    : null;
  const reserveSlotHeight =
    activeSection !== null
      ? slotActive
      : layout.stickyWorkspaceSlot !== null &&
        !pinCoversActiveSection &&
        firstSlotRow !== null &&
        firstSlotRow.isConnected;
  syncWorkspacesSlotHeightVar(layout.workspacesContent, reserveSlotHeight);
  if (viewportMetrics.workspacesSlotReserved !== reserveSlotHeight) {
    viewportMetrics.workspacesSlotReserved = reserveSlotHeight;
    syncViewportScrollPadding(viewport);
  }
  const nextIncomingFlowHeader =
    slotActive && layout.incomingStickySlotRow && incomingSection
      ? incomingSection.header
      : null;
  if (layout.incomingFlowHeader !== nextIncomingFlowHeader) {
    resetIncomingFlowHeader(layout);
  }
  syncFlowWorkspaceAccessibility(
    layout,
    slotActive || pinCoversActiveSection ? activeSection : null,
  );
  if (
    nextIncomingFlowHeader &&
    layout.incomingFlowHeader !== nextIncomingFlowHeader
  ) {
    setAttributeIfChanged(
      nextIncomingFlowHeader,
      'data-sidebar-sticky-flow-hidden',
      'true',
    );
    syncFlowHeaderAccessibility(nextIncomingFlowHeader);
    layout.incomingFlowHeader = nextIncomingFlowHeader;
  }
  const pinBand = pin
    ? pin.seat === 'chats'
      ? computeChatsSelectedPinBand(pinState, pin.metrics.rowHeight)
      : computeStickySelectedPinBand(
          pinState,
          pin.metrics,
          slotActive && !pinCoversActiveSection,
        )
    : null;
  if (pin && pinBand) {
    applyStickySelectedPin(viewport, pin, pinState, pinBand);
  } else {
    resetStickySelectedPin(viewport);
  }
  layout.lastSyncedScrollTop = scrollTop;
  layout.stickyControlsVisible = stickyControlsVisible;

  return stickyControlsVisible;
}

function wheelDeltaPixels(
  deltaY: number,
  deltaMode: number,
  viewportHeight: number,
  lineHeight: number,
): number {
  if (deltaMode === WheelEvent.DOM_DELTA_LINE) return deltaY * lineHeight;
  if (deltaMode === WheelEvent.DOM_DELTA_PAGE) {
    return deltaY * viewportHeight;
  }
  return deltaY;
}

const NAV_PAGE_FOR_KEY: Record<string, NavigationPage> = {
  workflows: 'workflows',
  plugins: 'plugins',
  feed: 'feed',
  statistics: 'statistics',
  audit: 'audit',
  workers: 'workers',
  'shared-artifacts': 'shared-artifacts',
  decisions: 'decisions',
};

const WORKFLOWS_PAGES: ReadonlySet<NavigationPage> = new Set<NavigationPage>([
  'workflows',
  'workflows-schedule',
  'workflows-library',
]);

function isNavKeySelected(
  key: string,
  page: NavigationPage,
  activePage: NavigationPage,
): boolean {
  return key === 'workflows'
    ? WORKFLOWS_PAGES.has(activePage)
    : activePage === page;
}

const MORE_ONBOARDING_ANCHOR_KEYS: ReadonlySet<string> = new Set([
  'statistics',
  'audit',
]);

const SIDEBAR_OVERLAY_RELEASE_MS = 320;

export function AppSidebar({
  activePage,
  onNavigate,
  onReturnToSectionRoot,
  onSettingsClick,
  settingsOpen,
  onRemoteControlClick,
  ledgerEnabled = false,
  claudeTuiWorkersEnabled,
  onAppAdvisorClick,
  appAdvisorOpen,
  appAdvisorThinking,
  appAdvisorUnread,
  workersActive,
}: AppSidebarProps): JSX.Element {
  const hidden = useSidebarStore((s) => s.hidden);
  const previewing = useSidebarStore((s) => s.previewing);
  const width = useSidebarStore((s) => s.width);
  const setWidth = useSidebarStore((s) => s.setWidth);
  const sidebarNavLayout = useSidebarStore((s) => s.sidebarNavLayout);

  const previewOverlayActive = hidden && previewing;
  const sidebarMenuRowStyle =
    useContextMenuPlacement() === 'cursor'
      ? QUIET_MENU_ROW_STYLE
      : DEFAULT_MENU_ROW_STYLE;
  const concealed = hidden && !previewing;
  useOverlayEscape(previewOverlayActive, closeSidebarPreviewAndRefocusToggle);

  const overlayPresented = useSidebarStore((s) => s.previewPresented);
  const setOverlayPresented = useSidebarStore((s) => s.setPreviewPresented);
  const previewSlidIn = useSidebarStore((s) => s.previewSlidIn);
  const setPreviewSlidIn = useSidebarStore((s) => s.setPreviewSlidIn);
  const [entryFrame, setEntryFrame] = useState(false);
  const pinHandover = !hidden && previewSlidIn;

  useEffect((): void => {
    if (!settingsOpen) return;
    if (!previewing && !overlayPresented) return;
    requestSidebarPreviewClose({ immediate: true });
    setPreviewSlidIn(false);
    setOverlayPresented(false);
  }, [
    settingsOpen,
    previewing,
    overlayPresented,
    setOverlayPresented,
    setPreviewSlidIn,
  ]);
  useEffect((): (() => void) | undefined => {
    if (previewOverlayActive) {
      if (!overlayPresented) setEntryFrame(true);
      setOverlayPresented(true);
      let inner = 0;
      const outer = requestAnimationFrame(() => {
        inner = requestAnimationFrame(() => {
          setPreviewSlidIn(true);
          setEntryFrame(false);
        });
      });
      return (): void => {
        cancelAnimationFrame(outer);
        cancelAnimationFrame(inner);
      };
    }
    if (!hidden && previewSlidIn) {
      const frame = requestAnimationFrame(() => setOverlayPresented(false));
      return (): void => cancelAnimationFrame(frame);
    }
    setPreviewSlidIn(false);
    if (!overlayPresented) return;
    if (!hidden) {
      setOverlayPresented(false);
      return;
    }
    const timer = setTimeout(
      () => setOverlayPresented(false),
      SIDEBAR_OVERLAY_RELEASE_MS,
    );
    return (): void => clearTimeout(timer);
  }, [
    previewOverlayActive,
    hidden,
    overlayPresented,
    previewSlidIn,
    setOverlayPresented,
    setPreviewSlidIn,
  ]);

  const [isResizing, setIsResizing] = useState(false);

  const [showDiagnosticsPill, setShowDiagnosticsPill] = useState(true);
  const setMemoryDiagnosticsEnabled = useMemoryReportStore(
    (state) => state.setDiagnosticsEnabled,
  );
  const [worktreeDiffStatsStyle, setWorktreeDiffStatsStyle] =
    useState<WorktreeDiffStatsStyle>('short');
  const [workersTerminalMode, setWorkersTerminalMode] = useState(false);
  const [preferencesLoaded, setPreferencesLoaded] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [moreMenuSnapshot, setMoreMenuSnapshot] = useState<
    ReturnType<typeof deriveSidebarNavRegions>
  >({ mainNav: [], more: [] });
  const customizeOpen = useNavigationStore(
    (state) => state.customizeSidebarOpen,
  );
  const openCustomizeSidebar = useNavigationStore(
    (state) => state.openCustomizeSidebar,
  );
  const closeCustomizeSidebar = useNavigationStore(
    (state) => state.closeCustomizeSidebar,
  );
  const [navContextMenu, setNavContextMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const navContextMenuAnchorRef = useRef<HTMLSpanElement | null>(null);
  const navigationHiddenRef = useRef(false);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const sidebarViewportRef = useRef<HTMLElement | null>(null);
  const bottomPinHostRef = useRef<HTMLDivElement | null>(null);
  const appBottomStatusHost = useAppBottomStatusHost();
  const contextAvailability = useDesktopWorkspaceContextAvailability();

  const commitNavigationHidden = (hidden: boolean): void => {
    if (navigationHiddenRef.current === hidden) return;
    navigationHiddenRef.current = hidden;
    if (moreOpen) {
      restoreSidebarMoreFocus(moreButtonRef.current);
      setMoreOpen(false);
    }
  };

  useEffect((): (() => void) | undefined => {
    const bottomPinHost = bottomPinHostRef.current;
    if (!bottomPinHost) return;

    const handleBottomPinWheel = (event: WheelEvent): void => {
      const viewport = sidebarViewportRef.current;
      if (!viewport || event.deltaY === 0 || event.ctrlKey) {
        return;
      }
      const maxScrollTop = viewport.scrollHeight - viewport.clientHeight;
      if (maxScrollTop <= 0) return;
      const layout = getStickyWorkspaceRailLayout(viewport);
      const deltaY = wheelDeltaPixels(
        event.deltaY,
        event.deltaMode,
        viewport.clientHeight,
        layout?.wheelLineHeight ?? DEFAULT_WHEEL_LINE_HEIGHT_PX,
      );
      const nextScrollTop = Math.min(
        maxScrollTop,
        Math.max(0, viewport.scrollTop + deltaY),
      );
      if (nextScrollTop === viewport.scrollTop) return;
      syncStickyWorkspaceRail(viewport, nextScrollTop);
      viewport.scrollTop = nextScrollTop;
    };

    bottomPinHost.addEventListener('wheel', handleBottomPinWheel);
    return () => {
      bottomPinHost.removeEventListener('wheel', handleBottomPinWheel);
    };
  }, []);

  useEffect(() => {
    if (!settingsOpen) return;
    setMoreOpen(false);
    closeCustomizeSidebar();
  }, [settingsOpen, closeCustomizeSidebar]);

  const openCommandPalette = useNavigationStore(
    (state) => state.openCommandPalette,
  );

  const initializeResourceMonitor = useResourceMonitorStore(
    (s) => s.initialize,
  );
  const disposeResourceMonitor = useResourceMonitorStore((s) => s.dispose);
  const resourceMonitorReady = useResourceMonitorStore(
    (s) => s.initialized && !s.loading,
  );
  const initializeObservability = useObservabilityStore(
    (state) => state.initialize,
  );
  useBotChatsTracked();
  const appAdvisorQuestionWaiting = useChatStore((s) =>
    botAwaitsQuestion(s, APP_ADVISOR_PROJECT_ID),
  );
  const appAdvisorButtonLabel = appAdvisorQuestionWaiting
    ? `${ORCHESTRATOR_LABEL}: waiting for you`
    : appAdvisorThinking
      ? `${ORCHESTRATOR_LABEL}: thinking`
      : appAdvisorUnread
        ? `${ORCHESTRATOR_LABEL}: unread`
        : ORCHESTRATOR_LABEL;
  const workersButtonLabel = workersActive
    ? 'Claude workers: active'
    : 'Claude workers';

  const workersVisible =
    claudeTuiWorkersEnabled && (workersTerminalMode || workersActive);

  const simplifiedSidebar = useLabsExperimentEnabled('sidebar');
  const experimentHiddenKeys = useLabsHiddenSidebarKeys();
  const labsOwnedKeys = useLabsOwnedSidebarKeys();
  const recommendations = useRecommendedConnectorCues({});
  const recommendedToConnect =
    recommendations === null
      ? []
      : recommendedConnectorsToConnect(recommendations);
  const recommendedCue =
    recommendedToConnect.length > 0
      ? recommendedConnectorsCueLabel(recommendedToConnect)
      : null;
  const decisionsVisible = useIsPageAvailable('decisions');
  const waitingDecisions = useWaitingDecisionCount(
    decisionsVisible ? ipcCanopyClient.bots : undefined,
  );
  const navKeyMarker = (key: string): JSX.Element | null =>
    key === 'decisions' && waitingDecisions !== null && waitingDecisions > 0 ? (
      <span className="ml-auto inline-flex">
        <Count
          value={waitingDecisions}
          placement="icon"
          tone="attention"
          aria-hidden
          data-testid="sidebar-nav-decisions-count"
        />
        <span className="sr-only">
          {DECISIONS_COPY.waitingCount(waitingDecisions)}
        </span>
      </span>
    ) : labsOwnedKeys.includes(key) ? (
      <SidebarNavMarker kind="labs" />
    ) : key === 'plugins' && recommendedCue !== null ? (
      <Dot
        tone="attention"
        label={RECOMMENDED_CONNECTORS_DOT_LABEL}
        className="ml-auto"
        data-testid="sidebar-nav-attention"
      />
    ) : null;

  const sharedArtifactsVisible = useIsPageAvailable('shared-artifacts');

  const appAdvisorDocked = useAppAdvisorStore(
    (s) => s.open && s.layout === 'docked',
  );
  const botsSectionVisible = useBotsSectionVisible();
  const appAdvisorEntries = useAppAdvisorSidebarEntries(
    appAdvisorDocked && !botsSectionVisible,
  );
  const appAdvisorActiveEntryId = useAppAdvisorActiveEntryId();
  const appAdvisorCollapsed = useDesktopSidebarSections(
    (s) => s.rendered.collapsed[sidebarSectionCollapseKey('bots')] === true,
  );
  const sharedWithYouHidden = useDesktopSidebarSections((s) =>
    s.rendered.layout.hidden.includes('shared'),
  );
  const sharedWithYouNews = useLiveShareSharedWithYouNews();

  const openBotsList = useCallback(
    (): void => onNavigate('bots'),
    [onNavigate],
  );
  const appAdvisorSavedUnread = useEntriesSavedUnread(appAdvisorEntries);
  const botsSidebar = useDesktopBotsSidebar({
    appAdvisorOpen,
    appAdvisorThinking,
    appAdvisorUnread: appAdvisorUnread || appAdvisorSavedUnread,
    appAdvisorQuestionWaiting,
    onOpenAppAdvisor: onAppAdvisorClick,
    onOpenBotsList: openBotsList,
  });
  const navHiddenKeys = useMemo(
    () => botsNavHiddenKeys(experimentHiddenKeys, botsSidebar.visible),
    [botsSidebar.visible, experimentHiddenKeys],
  );

  const navItemDefs = useMemo(() => getSidebarNavItemDefs(), []);
  const { mainNav, more } = useMemo(
    () =>
      deriveSidebarNavRegions(sidebarNavLayout, {
        workersVisible,
        ledgerEnabled,
        sharedArtifactsVisible,
        decisionsVisible,
        experimentHiddenKeys: navHiddenKeys,
      }),
    [
      decisionsVisible,
      sidebarNavLayout,
      ledgerEnabled,
      workersVisible,
      sharedArtifactsVisible,
      navHiddenKeys,
    ],
  );

  useEffect(() => {
    void initializeObservability();
  }, [initializeObservability]);

  useEffect(() => {
    window.api
      .loadPreferences()
      .then((prefs) => {
        setShowDiagnosticsPill(prefs.showDiagnosticsPill);
        setMemoryDiagnosticsEnabled(prefs.memoryDiagnosticsEnabled);
        setWorktreeDiffStatsStyle(prefs.worktreeDiffStatsStyle ?? 'short');
        setWorkersTerminalMode(hasClaudeWorkerTerminalMode(prefs));
        setPreferencesLoaded(true);
      })
      .catch(() => {
        setWorkersTerminalMode(true);
        setPreferencesLoaded(true);
      });
  }, [setMemoryDiagnosticsEnabled]);

  useEffect(() => {
    const unsubscribe = subscribePreferencesUpdated((prefs) => {
      setShowDiagnosticsPill(prefs.showDiagnosticsPill);
      setMemoryDiagnosticsEnabled(prefs.memoryDiagnosticsEnabled);
      setWorktreeDiffStatsStyle(prefs.worktreeDiffStatsStyle ?? 'short');
      setWorkersTerminalMode(hasClaudeWorkerTerminalMode(prefs));
    });
    return unsubscribe;
  }, [setMemoryDiagnosticsEnabled]);

  useEffect(() => {
    if (
      !shouldSubscribeResourceMonitor(preferencesLoaded, showDiagnosticsPill)
    ) {
      disposeResourceMonitor();
      return;
    }
    void initializeResourceMonitor();
  }, [
    disposeResourceMonitor,
    initializeResourceMonitor,
    preferencesLoaded,
    showDiagnosticsPill,
  ]);

  const handleMoreOpenChange = (open: boolean): void => {
    if (open) {
      const viewport =
        sidebarViewportRef.current ??
        moreButtonRef.current?.closest<HTMLElement>(
          SIDEBAR_VIEWPORT_SELECTOR,
        ) ??
        null;
      const hidden = readSidebarNavigationHidden(viewport, true);
      navigationHiddenRef.current = hidden;
      setMoreMenuSnapshot({ mainNav: hidden ? mainNav : [], more });
    }
    setMoreOpen(open);
  };

  const handleMoreItemClick = (action: () => void): void => {
    action();
    setMoreOpen(false);
  };

  const appAdvisorStatus: MenuItemStatus | undefined = appAdvisorQuestionWaiting
    ? 'unread'
    : appAdvisorThinking
      ? 'active'
      : appAdvisorUnread
        ? 'unread'
        : undefined;
  const appAdvisorQuestionDot = appAdvisorQuestionWaiting ? (
    <Dot tone="attention" data-testid="sidebar-nav-app-advisor-question" />
  ) : null;

  const renderAppAdvisorButton = (
    def: SidebarNavItemDef,
    region: 'main' | 'more',
  ): JSX.Element => {
    const isMain = region === 'main';
    const icon = appAdvisorThinking ? <AppAdvisorIcon size={16} /> : def.icon;
    if (!isMain) {
      return (
        <MenuItem
          key={def.key}
          onClick={(): void => handleMoreItemClick(onAppAdvisorClick)}
          data-testid="sidebar-more-item-app-advisor"
          aria-label={appAdvisorButtonLabel}
          aria-pressed={appAdvisorOpen}
          status={appAdvisorStatus}
          selected={appAdvisorStatus === undefined && appAdvisorOpen}
        >
          <MenuItemIcon>
            <RunningGlyph running={appAdvisorThinking}>{icon}</RunningGlyph>
          </MenuItemIcon>
          <OrchestratorName />
          {appAdvisorQuestionDot}
        </MenuItem>
      );
    }
    const rowIcon = (
      <RunningGlyph running={appAdvisorThinking}>{icon}</RunningGlyph>
    );
    const hasChats = appAdvisorEntries.length > 0;
    const rowSelected = appAdvisorDocked
      ? !appAdvisorEntries.some(
          (entry) => entry.id === appAdvisorActiveEntryId,
        ) || appAdvisorCollapsed
      : appAdvisorOpen;
    const toggleCollapsed = (): void => {
      void desktopSidebarSectionsStore.setSectionCollapsed(
        'bots',
        !appAdvisorCollapsed,
      );
    };
    const row = (
      <div key={def.key} className="group/sidebar-item relative">
        <SidebarNavRow
          onClick={(event): void => {
            if (event.detail > 0) event.currentTarget.blur();
            if (hasChats) toggleCollapsed();
            else onAppAdvisorClick();
          }}
          data-testid="sidebar-nav-app-advisor"
          data-onboarding-anchor="sidebar-app-advisor"
          aria-label={appAdvisorButtonLabel}
          {...(hasChats
            ? { 'aria-expanded': !appAdvisorCollapsed }
            : { 'aria-pressed': appAdvisorOpen })}
          selected={rowSelected}
          status={appAdvisorStatus}
          iconClassName="relative"
          icon={rowIcon}
        >
          <OrchestratorName />
          {appAdvisorQuestionDot}
        </SidebarNavRow>
        <span className="absolute inset-y-0 right-0.5 flex items-center gap-0.5">
          <RailIconButton
            icon={PlusMediumIcon}
            onClick={(event): void => {
              if (event.detail > 0) event.currentTarget.blur();
              useAppAdvisorStore.getState().openDocked({ newWorkEntry: true });
            }}
            data-testid="sidebar-app-advisor-new-chat"
            revealOnItemHover
            coarsePointerTarget
            aria-label={`New ${ORCHESTRATOR_LABEL} chat`}
            tooltipLabel="New chat"
          />
          {hasChats && (
            <RailIconButton
              icon={ChevronDownIcon}
              iconClassName={appAdvisorCollapsed ? '-rotate-90' : 'rotate-0'}
              onClick={(event): void => {
                if (event.detail > 0) event.currentTarget.blur();
                toggleCollapsed();
              }}
              data-testid="sidebar-app-advisor-collapse"
              revealOnItemHover
              coarsePointerTarget
              aria-expanded={!appAdvisorCollapsed}
              aria-label={`${appAdvisorCollapsed ? 'Expand' : 'Collapse'} ${ORCHESTRATOR_LABEL} chats`}
              tooltipLabel={appAdvisorCollapsed ? 'Expand' : 'Collapse'}
            />
          )}
        </span>
      </div>
    );
    if (!hasChats || appAdvisorCollapsed) return row;
    return (
      <Fragment key={def.key}>
        {row}
        <AppAdvisorSidebarEntries
          entries={appAdvisorEntries}
          docked={appAdvisorDocked}
        />
      </Fragment>
    );
  };

  const activateNavPage = (page: NavigationPage, current: boolean): void => {
    if (
      page === 'plugins' &&
      recommendedCue !== null &&
      isPageAvailable('plugins')
    ) {
      useNavigationStore.getState().openPluginsNavigation({
        kind: 'marketplace-browse',
        tab: 'all',
        query: '',
        focusSection: 'recommended',
      });
      return;
    }
    activateSidebarNavItem({
      active: current,
      onSelect: () => onNavigate(page),
      onReturnToRoot: () => onReturnToSectionRoot(page),
    });
  };

  const workersIcon = (def: SidebarNavItemDef): JSX.Element =>
    workersActive ? (
      <span
        data-testid="sidebar-workers-active"
        aria-hidden="true"
        className="inline-flex"
      >
        <ThinkingSpinner sizePx={12} />
      </span>
    ) : (
      def.icon
    );

  const renderWorkersButton = (
    def: SidebarNavItemDef,
    region: 'main' | 'more',
  ): JSX.Element | null => {
    const page = NAV_PAGE_FOR_KEY[def.key];
    if (!page) return null;
    const isMain = region === 'main';
    const isCurrentPage = activePage === page;
    if (!isMain) {
      return (
        <MenuItem
          key={def.key}
          onClick={(): void =>
            handleMoreItemClick(() => activateNavPage(page, isCurrentPage))
          }
          data-testid={`sidebar-more-item-${def.key}`}
          data-onboarding-anchor={
            MORE_ONBOARDING_ANCHOR_KEYS.has(def.key)
              ? `sidebar-${def.key}`
              : undefined
          }
          aria-label={workersButtonLabel}
          status={workersActive ? 'active' : undefined}
          selected={!workersActive && isCurrentPage}
        >
          <MenuItemIcon>{workersIcon(def)}</MenuItemIcon>
          {def.label}
        </MenuItem>
      );
    }
    return (
      <SidebarNavRow
        key={def.key}
        onClick={(): void => activateNavPage(page, isCurrentPage)}
        data-testid={`sidebar-nav-${def.key}`}
        data-onboarding-anchor={`sidebar-${def.key}`}
        aria-label={workersButtonLabel}
        selected={isCurrentPage}
        status={workersActive ? 'active' : undefined}
        icon={workersIcon(def)}
      >
        {def.label}
      </SidebarNavRow>
    );
  };

  const renderMainNavItem = (key: string): JSX.Element | null => {
    const def = navItemDefs[key];
    if (!def) return null;
    if (key === 'app-advisor') return renderAppAdvisorButton(def, 'main');
    if (key === 'workers') return renderWorkersButton(def, 'main');
    const page = NAV_PAGE_FOR_KEY[key];
    if (!page) return null;
    const row = (
      <SidebarNavRow
        key={def.key}
        onClick={(): void =>
          activateNavPage(page, isNavKeySelected(key, page, activePage))
        }
        data-testid={`sidebar-nav-${def.key}`}
        data-onboarding-anchor={`sidebar-${def.key}`}
        selected={isNavKeySelected(key, page, activePage)}
        icon={def.icon}
      >
        {def.label}
        {navKeyMarker(key)}
      </SidebarNavRow>
    );
    return key === 'plugins' && recommendedCue !== null ? (
      <Tooltip
        key={def.key}
        label={recommendedCue}
        placement="right"
        className="w-full"
        replayBlock
      >
        {row}
      </Tooltip>
    ) : (
      row
    );
  };

  const renderMoreItem = (key: string): JSX.Element | null => {
    const def = navItemDefs[key];
    if (!def) return null;
    if (key === 'app-advisor') return renderAppAdvisorButton(def, 'more');
    if (key === 'workers') return renderWorkersButton(def, 'more');
    const page = NAV_PAGE_FOR_KEY[key];
    if (!page) return null;
    return (
      <MenuItem
        key={def.key}
        onClick={(): void =>
          handleMoreItemClick(() =>
            activateNavPage(page, isNavKeySelected(key, page, activePage)),
          )
        }
        data-testid={`sidebar-more-item-${def.key}`}
        data-onboarding-anchor={
          MORE_ONBOARDING_ANCHOR_KEYS.has(key)
            ? `sidebar-${def.key}`
            : undefined
        }
        selected={isNavKeySelected(key, page, activePage)}
      >
        <MenuItemIcon>{def.icon}</MenuItemIcon>
        {def.label}
        {navKeyMarker(key)}
      </MenuItem>
    );
  };

  const devPagesTarget = devPagesEntryTarget();

  useLayoutEffect(() => {
    restoreSidebarMoreFocus(moreButtonRef.current);
    setMoreOpen(false);
  }, [mainNav, more, devPagesTarget]);
  const rolledMainItems = moreMenuSnapshot.mainNav
    .map(renderMoreItem)
    .filter((item) => item !== null);
  const customItems = moreMenuSnapshot.more
    .map(renderMoreItem)
    .filter((item) => item !== null);
  const hasCustomGroup = customItems.length > 0 || devPagesTarget !== null;
  const moreControl = (
    <SidebarMoreControl
      open={moreOpen}
      onOpenChange={handleMoreOpenChange}
      triggerRef={moreButtonRef}
      triggerTestId="sidebar-more"
      menuTestId="sidebar-more-menu"
      onboardingAnchor="sidebar-more"
      landmarkLabel="Project navigation actions"
      menuSize="sidebar"
      {...(sharedWithYouHidden && sharedWithYouNews
        ? { attentionLabel: SHARED_WITH_YOU_HIDDEN_NEWS_LABEL }
        : {})}
    >
      {rolledMainItems}
      {rolledMainItems.length > 0 && hasCustomGroup && (
        <MenuDivider data-testid="sidebar-more-workspace-divider" />
      )}
      {customItems}
      {devPagesTarget !== null && (
        <MenuItem
          onClick={(): void =>
            handleMoreItemClick(() => onNavigate(devPagesTarget))
          }
          data-testid="sidebar-more-item-dev-pages"
          selected={isDevPage(activePage)}
        >
          <MenuItemIcon>
            <ExperimentIcon />
          </MenuItemIcon>
          Dev pages
          <SidebarNavMarker kind="dev" />
        </MenuItem>
      )}
      {(rolledMainItems.length > 0 || hasCustomGroup) && (
        <MenuDivider data-testid="sidebar-more-customize-divider" />
      )}
      <MenuItem
        onClick={() =>
          handleMoreItemClick(() => {
            openCustomizeSidebar();
          })
        }
        data-testid="sidebar-more-item-customize"
        aria-haspopup="dialog"
        aria-expanded={customizeOpen}
      >
        <MenuItemIcon>
          <SettingsIcon />
        </MenuItemIcon>
        Customize sidebar
      </MenuItem>
    </SidebarMoreControl>
  );

  const reserveTrafficLights =
    shouldReserveSidebarTrafficLightRegion(localPlatform());

  return (
    <DesktopBotsSidebarProvider value={botsSidebar}>
      {appBottomStatusHost &&
        createPortal(
          <div
            className="flex min-w-0 items-center justify-center gap-3"
            data-testid="app-sidebar-bottom-status"
          >
            <WakeLockIndicator />
          </div>,
          appBottomStatusHost,
        )}
      <aside
        className={`sidebar-resizable-surface sidebar-instant-interactions relative h-full shrink-0 select-none ${
          overlayPresented ? 'z-sticky' : ''
        } ${
          isResizing || pinHandover
            ? ''
            : 'sidebar-layout-transition transition-[width,min-width] duration-200 ease-in-out'
        }`}
        style={{
          width: hidden ? 0 : width,
          minWidth: hidden ? 0 : sidebarMinWidthCss(reserveTrafficLights),
        }}
        aria-hidden={concealed}
        onPointerEnter={
          previewOverlayActive
            ? (): void => cancelSidebarPreviewClose()
            : undefined
        }
        onPointerLeave={
          previewOverlayActive
            ? (event): void => {
                const next = event.relatedTarget;
                if (
                  next instanceof Element &&
                  next.closest('[data-testid="app-titlebar-corner"]') !== null
                ) {
                  return;
                }
                requestSidebarPreviewClose({
                  unknownDestination: next === null,
                  pointer: { x: event.clientX, y: event.clientY },
                });
              }
            : undefined
        }
        onFocus={
          previewOverlayActive
            ? (): void => cancelSidebarPreviewClose()
            : undefined
        }
        onBlur={
          previewOverlayActive
            ? (event): void => {
                if (event.currentTarget.matches(':hover')) return;
                const next = event.relatedTarget;
                if (
                  next instanceof Element &&
                  (event.currentTarget.contains(next) ||
                    next.closest('[data-testid="sidebar-toggle"]') !== null)
                ) {
                  return;
                }
                requestSidebarPreviewClose();
              }
            : undefined
        }
        data-sidebar-preview={previewOverlayActive ? 'true' : undefined}
        data-testid="app-sidebar"
      >
        <div
          className={`sidebar-resizable-clip absolute inset-0 ${
            overlayPresented ? 'overflow-visible' : 'overflow-hidden'
          }`}
        >
          <SidebarWorkspaceHoverPanel
            inert={concealed}
            preview={overlayPresented}
            entering={entryFrame}
            concealed={concealed}
            style={{
              width,
              minWidth: sidebarMinWidthCss(reserveTrafficLights),
              ...(overlayPresented
                ? {
                    transform: previewSlidIn
                      ? 'translateX(0)'
                      : 'translateX(var(--sidebar-preview-offset, -16px))',
                    opacity: previewSlidIn ? 1 : 0,
                  }
                : {}),
            }}
            data-testid="sidebar-panel"
          >
            <div
              className="app-sidebar-content flex h-full flex-col"
              data-page-active={settingsOpen ? 'false' : 'true'}
            >
              <MenuRowStyleProvider value={sidebarMenuRowStyle}>
                <div
                  className={`@container/sidebar-titlebar flex h-10 shrink-0 items-center ${
                    overlayPresented ? 'electron-no-drag' : 'electron-drag'
                  }`}
                  style={{
                    paddingTop: titlebarRowPaddingTopCss(reserveTrafficLights),
                    paddingBottom:
                      titlebarRowPaddingBottomCss(reserveTrafficLights),
                  }}
                  data-testid="sidebar-titlebar"
                >
                  <div
                    className="shrink-0"
                    style={{
                      width: titlebarCornerWidthCss(
                        reserveTrafficLights,
                        false,
                      ),
                    }}
                  />
                  {showDiagnosticsPill && (
                    <div
                      className={`sidebar-page-stationary-control electron-no-drag ml-auto flex h-7 min-w-0 flex-1 items-center justify-end pr-2 ${
                        overlayPresented ? 'sidebar-preview-delayed-fade' : ''
                      } ${
                        previewOverlayActive && !previewSlidIn
                          ? 'sidebar-preview-instant'
                          : ''
                      }`}
                      data-preview-visible={
                        overlayPresented && previewSlidIn ? 'true' : undefined
                      }
                      data-testid="sidebar-titlebar-resource-monitor"
                    >
                      <ResourceDiagnosticsControl
                        ready={resourceMonitorReady}
                      />
                    </div>
                  )}
                </div>

                <div
                  data-sidebar-scroll-section=""
                  className="electron-no-drag flex flex-1 flex-col overflow-hidden"
                >
                  <DesktopSidebarContextSwitcher
                    availability={contextAvailability}
                    action={
                      <>
                        <Suspense fallback={null}>
                          <DesktopSidebarActivityToggle foreground="top-bar" />
                        </Suspense>
                        <TitlebarIconButton
                          icon={SearchIcon}
                          onClick={() => openCommandPalette()}
                          data-testid="sidebar-search"
                          data-onboarding-anchor="sidebar-search"
                          aria-label="Search"
                          tooltipShortcut={SEARCH_SHORTCUT}
                        />
                      </>
                    }
                  />
                  <div
                    data-testid="sidebar-fixed-navigation"
                    className="flex shrink-0 flex-col gap-px px-2 pb-px pt-[calc(8px+var(--border-hairline))]"
                  >
                    <SidebarNavRow
                      onClick={() => onNavigate('home')}
                      data-testid="sidebar-create-task"
                      data-onboarding-anchor="task-create"
                      aria-current={activePage === 'home' ? 'page' : undefined}
                      selected={activePage === 'home'}
                      icon={<EditBigIcon size={16} />}
                      shortcut={NEW_TASK_SHORTCUT}
                    >
                      New task
                    </SidebarNavRow>
                    {!contextAvailability.available && (
                      <div className="flex items-center gap-0.5">
                        <SidebarNavRow
                          className="min-w-0 flex-1"
                          onClick={() => openCommandPalette()}
                          data-testid="sidebar-search"
                          data-onboarding-anchor="sidebar-search"
                          aria-label="Search"
                          icon={<SearchIcon size={16} aria-hidden="true" />}
                          shortcut={SEARCH_SHORTCUT}
                        >
                          Search
                        </SidebarNavRow>
                        <Suspense fallback={null}>
                          <DesktopSidebarActivityToggle foreground="top-bar" />
                        </Suspense>
                      </div>
                    )}
                  </div>

                  <div className="relative min-h-0 flex-1">
                    <SidebarScrollArea
                      className="h-full min-h-0"
                      contentClassName="relative px-2"
                      viewportClassName="pb-1 sidebar-scroll-mask"
                      viewportTestId={SIDEBAR_VIEWPORT_TEST_ID}
                      onViewportWheel={(event) => {
                        const viewport = event.currentTarget;
                        if (
                          !(viewport instanceof HTMLElement) ||
                          event.deltaY === 0 ||
                          event.ctrlKey
                        ) {
                          return;
                        }

                        const maxScrollTop =
                          viewport.scrollHeight - viewport.clientHeight;
                        if (maxScrollTop <= 0) return;

                        const layout = getStickyWorkspaceRailLayout(viewport);
                        const deltaY = wheelDeltaPixels(
                          event.deltaY,
                          event.deltaMode,
                          viewport.clientHeight,
                          layout?.wheelLineHeight ??
                            DEFAULT_WHEEL_LINE_HEIGHT_PX,
                        );
                        const nextScrollTop = Math.min(
                          maxScrollTop,
                          Math.max(0, viewport.scrollTop + deltaY),
                        );
                        if (!event.cancelable) return;
                        event.preventDefault();
                        if (nextScrollTop === viewport.scrollTop) return;
                        syncStickyWorkspaceRail(viewport, nextScrollTop);
                        viewport.scrollTop = nextScrollTop;
                      }}
                      onViewportLayout={(viewport) => {
                        sidebarViewportRef.current = viewport;
                        if (viewport.scrollTop <= 0) {
                          sidebarNavigationThresholds.delete(viewport);
                        } else {
                          sidebarNavigationThresholds.set(
                            viewport,
                            measureSidebarNavigationThreshold(viewport),
                          );
                        }
                        const navigationHidden =
                          readSidebarNavigationHidden(viewport);
                        const headerOffset =
                          measureStickyWorkspaceHeaderOffset(viewport);
                        if (viewport.scrollTop <= 0) {
                          resetCachedStickyWorkspaceRailLayout(viewport);
                          stickyWorkspaceRailLayoutCache.delete(viewport);
                          clearChatsHeaderStuckAtRest(viewport);
                          const clipGeometry =
                            measureWorkspaceClipGeometry(viewport);
                          const selectedPin =
                            measureStickySelectedPinAtRest(viewport);
                          const railAffordances =
                            measureRailAffordancesAtRest(viewport);
                          applyStickyWorkspaceHeaderOffset(
                            viewport,
                            headerOffset,
                          );
                          const stickyThreshold =
                            applyWorkspaceClipGeometryVars(clipGeometry);
                          applyStickySelectedPinAtRest(viewport, selectedPin);
                          applyRailAffordancesAtRest(railAffordances);
                          if (
                            stickyThreshold !== null &&
                            stickyThreshold <= WORKSPACE_CLIP_BAND_PX &&
                            getStickyWorkspaceRailLayout(viewport)
                          ) {
                            syncStickyWorkspaceRail(viewport);
                          }
                          commitNavigationHidden(navigationHidden);
                          return;
                        }
                        applyStickyWorkspaceHeaderOffset(
                          viewport,
                          headerOffset,
                        );
                        refreshStickyWorkspaceRailLayout(viewport);
                        syncStickyWorkspaceRail(viewport);
                        commitNavigationHidden(navigationHidden);
                      }}
                      onViewportScroll={(event) => {
                        const viewport = event.currentTarget;
                        const navigationHidden =
                          readSidebarNavigationHidden(viewport);
                        syncStickyWorkspaceRail(viewport);
                        commitNavigationHidden(navigationHidden);
                      }}
                    >
                      <div
                        className="flow-root"
                        data-testid="sidebar-scrolling-navigation"
                      >
                        <div
                          data-testid="sidebar-primary-navigation"
                          className="sidebar-new-task-scroll-mask flex flex-col gap-px"
                        >
                          <nav
                            className="flex flex-col gap-px"
                            data-testid="sidebar-main-nav"
                            onContextMenu={(event): void => {
                              if (event.defaultPrevented) return;
                              event.preventDefault();
                              const target =
                                event.target instanceof Element
                                  ? event.target.getBoundingClientRect()
                                  : null;
                              setNavContextMenu(
                                event.clientX === 0 &&
                                  event.clientY === 0 &&
                                  target
                                  ? { x: target.left, y: target.bottom }
                                  : { x: event.clientX, y: event.clientY },
                              );
                            }}
                          >
                            {mainNav.map((key) => renderMainNavItem(key))}
                          </nav>
                          {botsSidebar.visible && moreControl}
                          {navContextMenu && (
                            <>
                              <MenuPointAnchor
                                ref={navContextMenuAnchorRef}
                                x={navContextMenu.x}
                                y={navContextMenu.y}
                                ownerDocument={document}
                              />
                              <Menu
                                open
                                onOpenChange={(open): void => {
                                  if (!open) setNavContextMenu(null);
                                }}
                                anchorRef={navContextMenuAnchorRef}
                                placement="bottom-left"
                                className="w-56"
                                aria-label="Sidebar actions"
                                data-testid="sidebar-nav-context-menu"
                                onContextMenu={(event): void =>
                                  event.preventDefault()
                                }
                              >
                                <ActionMenuRowStyle>
                                  <MenuItem
                                    data-testid="sidebar-nav-context-customize"
                                    aria-haspopup="dialog"
                                    onClick={(): void => {
                                      setNavContextMenu(null);
                                      openCustomizeSidebar();
                                    }}
                                  >
                                    <MenuItemIcon>
                                      <SettingsIcon />
                                    </MenuItemIcon>
                                    Customize sidebar…
                                  </MenuItem>
                                </ActionMenuRowStyle>
                              </Menu>
                            </>
                          )}
                        </div>

                        <div
                          aria-hidden="true"
                          className="h-px"
                          data-testid="sidebar-sticky-workspace-sentinel"
                        />
                        <div data-testid="sidebar-sections">
                          <Suspense fallback={<DesktopRailPlaceholder />}>
                            <MoreStickyLead
                              lead={
                                botsSidebar.visible ? undefined : moreControl
                              }
                            />
                            <DesktopSharedSidebarHost
                              onSnapshot={publishRecoveryShellSnapshot}
                              worktreeDiffStatsStyle={worktreeDiffStatsStyle}
                            />
                          </Suspense>
                        </div>
                      </div>
                    </SidebarScrollArea>
                    <div
                      ref={bottomPinHostRef}
                      aria-hidden="true"
                      className="sidebar-selected-pin-bottom absolute inset-x-0 bottom-0 z-20 px-2"
                      data-sidebar-selected-pin-bottom=""
                      data-testid="sidebar-selected-pin-bottom"
                      hidden
                      inert
                    >
                      <Surface
                        variant="section"
                        boundary="top"
                        aria-hidden="true"
                        className="pointer-events-none absolute -top-px left-2 right-2"
                        data-testid="sidebar-selected-pin-bottom-divider"
                      />
                      <div data-sidebar-selected-pin-part="header" />
                      <div data-sidebar-selected-pin-part="group-header" />
                      <div data-sidebar-selected-pin-part="row" />
                    </div>
                  </div>
                </div>

                <SidebarProjectsReturn
                  label={WORKSPACE_LABEL_PLURAL}
                  testId="sidebar-projects-pin-bottom"
                  resolveTarget={(trigger) => {
                    const root = trigger.closest<HTMLElement>(
                      SIDEBAR_ROOT_SELECTOR,
                    );
                    const viewport = root?.querySelector<HTMLElement>(
                      SIDEBAR_VIEWPORT_SELECTOR,
                    );
                    if (!viewport) return null;
                    const header = resolveProjectsPinAnchor(
                      viewport,
                      viewport.querySelector<HTMLElement>(
                        STICKY_CONTROLS_SELECTOR,
                      ),
                    );
                    return header
                      ? {
                          viewport,
                          header,
                          focusTarget: header.querySelector<HTMLElement>(
                            '[data-testid="sidebar-section-code-toggle"]',
                          ),
                        }
                      : null;
                  }}
                />

                <div
                  className="electron-no-drag shrink-0 px-0.5"
                  data-sidebar-footer-callout-host=""
                />

                <div
                  className="electron-no-drag shrink-0"
                  data-sidebar-footer-items=""
                  data-testid="sidebar-footer-items"
                >
                  <SidebarAccountMenu
                    activePage={activePage}
                    onNavigate={onNavigate}
                    onSettingsClick={onSettingsClick}
                    settingsOpen={settingsOpen}
                    onRemoteControlClick={onRemoteControlClick}
                    footerBanner={
                      <>
                        {window.devInfo.isDev && (
                          <div>
                            <SidebarFooterBanner
                              surface="development"
                              title={window.devInfo.branch ?? 'DEV'}
                              testId="sidebar-dev-item"
                            >
                              <span className="ml-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center fg-warning">
                                <ExperimentIcon
                                  size="sm"
                                  aria-hidden="true"
                                  data-testid="sidebar-dev-icon"
                                />
                              </span>
                              <span className="min-w-0 flex-1 truncate-fade">
                                {window.devInfo.branch ?? 'Development build'}
                              </span>
                              <Badge
                                tone="warning"
                                variant="solid"
                                className={
                                  simplifiedSidebar ? '-mr-0.5' : '-mr-1'
                                }
                                data-testid="sidebar-dev-badge"
                              >
                                DEV
                              </Badge>
                            </SidebarFooterBanner>
                          </div>
                        )}
                      </>
                    }
                  />
                </div>
              </MenuRowStyleProvider>
            </div>
          </SidebarWorkspaceHoverPanel>
        </div>
        {!hidden && (
          <SidebarResizeHandle
            onResize={setWidth}
            width={width}
            minWidth={sidebarMinWidthPx(
              reserveTrafficLights,
              readUiZoomFactor(),
            )}
            onDragStateChange={setIsResizing}
          />
        )}
      </aside>
      {customizeOpen && (
        <CustomizeSidebarModal
          onClose={closeCustomizeSidebar}
          botsVisible={botsSidebar.visible}
          workersVisible={workersVisible}
          ledgerEnabled={ledgerEnabled}
          sharedArtifactsVisible={sharedArtifactsVisible}
          decisionsVisible={decisionsVisible}
          experimentHiddenKeys={navHiddenKeys}
        />
      )}
    </DesktopBotsSidebarProvider>
  );
}
