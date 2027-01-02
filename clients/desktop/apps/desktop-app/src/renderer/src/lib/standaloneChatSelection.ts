import { workspaceOwnerMatchesContext } from '@canopy/execution-engine/lib/workspace-owner';
import type {
  ArchivedChatSummary,
  CoworkWorkEntryMeta,
  StandaloneChatMeta,
  WorktreeSelection,
  SidebarItem,
  WorkspaceContext,
} from '@canopy/desktop-shared/types';
import { isCoworkChatTarget } from './cowork';

export function selectionBelongsToContext(
  previous: WorktreeSelection,
  projects: readonly SidebarItem[],
  context: WorkspaceContext | undefined,
): boolean {
  const project = projects.find((item) => item.id === previous.projectId);
  return (
    project !== undefined &&
    workspaceOwnerMatchesContext(project.owner, context)
  );
}

export function shouldRestorePreviousWorktreeAfterCoworkPageUnmount(
  currentSelection: WorktreeSelection | null,
): boolean {
  return !currentSelection || isCoworkChatTarget(currentSelection.projectId);
}

export function shouldReassertRetainedCoworkEntryOnPageMount(
  currentSelection: WorktreeSelection | null,
): boolean {
  return !currentSelection || !isCoworkChatTarget(currentSelection.projectId);
}

export interface CoworkReadTarget {
  projectId: string | null;
  workEntryId: string | null;
  tabId: string | undefined;
  activeTabHidden: boolean;
  archiveOverlayChatId: string | null;
}

interface VisibleCoworkReadTarget extends CoworkReadTarget {
  projectId: string;
  workEntryId: string;
  tabId: string;
  activeTabHidden: false;
  archiveOverlayChatId: null;
}

export function shouldAcknowledgeCoworkTarget(
  input: CoworkReadTarget,
): input is VisibleCoworkReadTarget {
  return (
    input.archiveOverlayChatId === null &&
    !input.activeTabHidden &&
    input.projectId !== null &&
    input.workEntryId !== null &&
    input.tabId !== undefined
  );
}

export interface CoworkActivityStatus {
  archiveActivityLoaded: boolean;
  hasChatActivity: boolean;
}

export function getCoworkActivityStatus(input: {
  projectId: string;
  workEntries: CoworkWorkEntryMeta[];
  legacyArchivedChats: StandaloneChatMeta[] | undefined;
  archivedChats: Record<string, ArchivedChatSummary[]>;
}): CoworkActivityStatus {
  const hasLiveActivity = input.workEntries.some(
    (entry) => entry.lastMessageAt !== undefined,
  );
  const hasLegacyArchiveActivity = (input.legacyArchivedChats?.length ?? 0) > 0;
  const archiveActivityLoaded =
    hasLiveActivity ||
    hasLegacyArchiveActivity ||
    (input.legacyArchivedChats !== undefined &&
      input.workEntries.every((entry) =>
        Object.prototype.hasOwnProperty.call(
          input.archivedChats,
          `${input.projectId}/${entry.id}`,
        ),
      ));
  const hasChatActivity =
    hasLiveActivity ||
    hasLegacyArchiveActivity ||
    input.workEntries.some(
      (entry) =>
        (input.archivedChats[`${input.projectId}/${entry.id}`]?.length ?? 0) >
        0,
    );
  return { archiveActivityLoaded, hasChatActivity };
}
