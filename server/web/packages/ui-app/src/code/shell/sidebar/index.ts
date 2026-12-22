export { SidebarContextHeader } from './SidebarContextHeader';
export {
  SidebarChrome,
  type SidebarChromeProps,
  type SidebarChromeScroll,
  type SidebarChromeVariant,
  type SidebarChromeWidth,
  type SidebarDensity,
} from './SidebarChrome';
export {
  SidebarList,
  type SidebarListProps,
  type SidebarListRowGap,
} from './SidebarList';
export {
  useBotFirstSectionLines,
  type BotFirstSectionLines,
} from './bot-first-section-lines';
export {
  NO_CHATS_YET_LABEL,
  NO_PROJECTS_YET_LABEL,
  SidebarNoneFoundRow,
  type SidebarNoneFoundRowProps,
} from './SidebarNoneFoundRow';
export {
  SidebarComputerStatusRow,
  type SidebarComputerStatusRowProps,
} from './SidebarComputerStatusRow';
export {
  CLOUD_PROJECTS_OFFLINE_LABEL,
  SidebarOfflineRow,
  type SidebarOfflineRowProps,
} from './SidebarOfflineRow';
export {
  SidebarScrollArea,
  SIDEBAR_SCROLLBAR_HIDE_DELAY_MS,
} from './SidebarScrollArea';
export {
  SidebarRowFrame,
  type SidebarRowFrameProps,
  type SidebarRowFrameVariant,
} from './SidebarRowFrame';
export { SidebarSection, type SidebarSectionProps } from './SidebarSection';
export {
  activateSidebarNavItem,
  type SidebarNavItemActivation,
} from './sidebar-nav-activation';
export {
  createSidebarSectionRootRegistry,
  returnSidebarSectionToRoot,
  scrollSectionToTop,
  useSidebarSectionRoot,
  type SidebarSectionRootRegistry,
  type SidebarSectionRootReset,
  type SidebarSectionRootReturn,
} from './sidebar-section-root';
export {
  SHARED_WITH_YOU_HIDDEN_NEWS_LABEL,
  SHARED_WITH_YOU_SECTION_LABEL,
} from './shared-with-you-label';
export {
  SidebarPageNav,
  SidebarPageNavGroup,
  type SidebarPageNavGroupProps,
  type SidebarPageNavProps,
  type SidebarPageNavSurface,
} from './SidebarPageNav';
export { ChatsSelectedPinSeat } from './ChatsSelectedPinSeat';
export {
  chatsContentHasRows,
  CHATS_CONTENT_SELECTOR,
  CHATS_HEADER_SELECTOR,
  CHATS_HEADER_STUCK_ATTR,
  CHATS_HEADER_SEAT_BOTTOM_ATTR,
  CHATS_ROW_ATTR,
  CHATS_ROW_SELECTOR,
  chatsOcclusionBottom,
  isChatsContentOccluded,
  revealOccludedChats,
  type ChatsOcclusionMetrics,
} from './chats-header-reveal';
export {
  shouldShowProjectsPin,
  type ProjectsPinVisibilityMetrics,
} from './projects-pin';
export * from './sidebar-surfaces';
export * from './sidebar-ordering';
export * from './standalone-work-entries';
export {
  SidebarListMemoryContext,
  sidebarSectionsListMemory,
  useProjectListPagination,
  type SidebarListMemory,
} from './useProjectListPagination';
export {
  SIDEBAR_NAVIGATION_MASK_EDGE_PX,
  applySidebarNavigationMask,
  sidebarNavigationMaskStops,
  type SidebarNavigationMaskStops,
} from './navigation-scroll-mask';
export { scheduleStickyCollapseScrollAdjust } from './sticky-collapse-scroll';
export * from './sticky-selected-item';
export * from './sticky-workspace-slot';
export * from './use-sticky-workspace-slot-host';
export {
  WorkspaceStickyPins,
  type WorkspaceStickyPinsProps,
} from './WorkspaceStickyPins';

export {
  CodeSidebarItemGroups,
  codeSidebarItemGroupRowMenu,
  type CodeSidebarItemGroupCommands,
} from './CodeSidebarItemGroups';
export * from './sidebar-item-groups-model';
export { WorktreeSortableStateContext } from '../sortable-state-context';
export * from './sidebar-row-selection';
export * from './use-sidebar-batch-removal';
export * from './use-sidebar-bulk';
export * from './use-sidebar-work-entry-bulk';
export * from '../work-entry-removal-labels';

export {
  useSidebarAutoDelete,
  SidebarAutoDeleteProvider,
  SidebarAutoDeleteNotice,
} from '../SidebarAutoDelete';
export * from './SettingsSearchResults';
export {
  CustomizeSidebarModal,
  type CustomizeSidebarLayout,
  type CustomizeSidebarModalProps,
} from './CustomizeSidebarModal';

export {
  HoistedPinnedChatsList,
  hoistedPinnedPositionLabel,
  stepHoistedPinnedKeyboardDrag,
  type HoistedPinnedChatElementCallback,
  type HoistedPinnedChatsListProps,
  type HoistedPinnedKeyboardDragState,
} from './HoistedPinnedChatsList';
