import { configureSidebarGroupSidecarStore } from '@canopy/core-runtime/node/sidebar-groups/sidecar-store';
import { getSidebarItemGroupsFilePath } from './paths';
import { writeFileAtomically } from './atomic-file';
import { logMainProcessWarn } from './main-process-logging';

// Electron main stays the sidecar's writer; the store lives in core-runtime.
configureSidebarGroupSidecarStore({
  sidecarPath: (workspaceId) => getSidebarItemGroupsFilePath(workspaceId),
  writeFileAtomically: (path, text, options) =>
    writeFileAtomically(path, text, options),
  warn: (event) => logMainProcessWarn(event),
});

export {
  MAX_SIDEBAR_GROUPS_FILE_BYTES,
  SidebarItemGroupsFileTooLargeError,
  restoreSidebarItemGroupsEnvelope,
  onSidebarItemGroupsChanged,
  publishSidebarItemGroupsChanged,
  publishSidebarItemGroupsChangedElsewhere,
  SidebarItemGroupsVersionError,
  readSidebarItemGroupsEnvelope,
  readSidebarItemGroups,
  readSidebarItemGroupsViews,
  writeSidebarItemGroups,
  sidebarGroupInventory,
  sidebarGroupSavedReferenceInventory,
  currentSidebarItemGroupViews,
  preserveSidebarItemGroupSavedReferences,
  type SidebarGroupRegistryReconciliation,
  type SidebarItemGroupsReadOptions,
  type SidebarItemGroupsWriteOptions,
  type SidebarGroupRegistryItem,
  type SidebarGroupInventory,
  type SidebarItemGroupViews,
} from '@canopy/core-runtime/node/sidebar-groups/sidecar-store';
export { sidebarGroupStackUnits } from '@canopy/desktop-shared/lib/worktree-grouping';
