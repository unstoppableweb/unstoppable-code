import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import {
  RenameDialog,
  type MoreWorktreeItem,
} from '@canopy/ui-shared/components';
import { visibleSidebarSections } from '@canopy/app-state';
import {
  CHATS_SECTION_VISIBLE_ENTRIES,
  formatMoreWorktreeDate,
} from '@canopy/ui-app';
import type { WorkEntryRemovalMode } from '@canopy/ui-app/sidebar';
import { CHAT_UNIT_LABEL } from '@canopy/protocol';
import { defaultCoworkWorkspaceIdForContext } from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  useCoworkChatListSettings,
  type CoworkEarlierChat,
} from '@/stores/coworkEarlierChatsStore';
import { useCoworkChatList } from '../sidebar/useCoworkChatList';
import { useProjectsStore } from '@/stores/projectsStore';
import { useDesktopSidebarSections } from '@/stores/sidebarSectionsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { openCoworkWorkEntryOnClick } from '@/lib/openCoworkWorkEntryFromSidebar';
import { EarlierChatRemovalDialog } from './EarlierChatRemovalDialog';
import { useSidebarScopingContext } from '../sidebar/useSidebarScopingContext';
import { isWorkspaceInContext } from '@/lib/automationContextScope';
import {
  linkedPersonalWorkspaceIdsForContext,
  useLinkedPersonalWorkspacesStore,
} from '@/stores/linkedPersonalWorkspacesStore';

const NO_EARLIER_CHATS: readonly CoworkEarlierChat[] = [];

interface EarlierChatMoreItemsInput {
  readonly workspaceId: string;
  /** The project's deletion-retention window, named in the Delete dialog. */
  readonly retentionDays: number;
  /** Leaves the More page before a chat opens. */
  readonly onBeforeOpen: () => void;
  readonly testIdPrefix: string;
}

interface EarlierChatMoreItems {
  readonly items: readonly MoreWorktreeItem[];
  /** The Rename and the Archive or Delete dialog behind a card's menu. */
  readonly dialogs: JSX.Element | null;
  /** The project's chats failed to load, so its Earlier chats are unknown. */
  readonly loadFailed: boolean;
  /** Loads the project's chats again after a failure. */
  readonly retryLoad: () => void;
}

/**
 * A chat project's Earlier chats as More page cards. Each card's menu runs
 * the commands its sidebar row would, through the same store commands and
 * dialogs (a failed one leaves the list as it was; a failed pin shows the
 * row's toast):
 * Open, Pin to top, Rename and Mark done, then Archive and Delete.
 */
export function useEarlierChatMoreItems({
  workspaceId,
  retentionDays,
  onBeforeOpen,
  testIdPrefix,
}: EarlierChatMoreItemsInput): EarlierChatMoreItems {
  // The same list the sidebar row renders, built from the stores, so a
  // rename, pin or archive shows here (and moves a chat across the cap) even
  // with Activity in place of the sidebar. Until the row has published how
  // its list is built, nothing is capped and nothing is Earlier.
  const settings = useCoworkChatListSettings(workspaceId);
  const workspace = useProjectsStore((state) =>
    state.projects.find((project) => project.id === workspaceId),
  );
  // The sidebar's scoping rule: a project outside the selected Personal or
  // organization context (its organization access ended, for example) shows
  // no Earlier chats, even while its entries are still cached.
  const scopingContext = useSidebarScopingContext();
  const linkedPersonalIds = useLinkedPersonalWorkspacesStore((state) =>
    linkedPersonalWorkspaceIdsForContext(state, scopingContext),
  );
  const inScope =
    workspace !== undefined &&
    isWorkspaceInContext(workspace, scopingContext, new Set(linkedPersonalIds));
  // The cap is the Chats section's policy, not only what a mounted row last
  // published: the context's default chat project is capped at the Chats
  // section's size even while that section is collapsed and its row is not
  // mounted (opening an archived chat from the palette, say).
  const defaultChatsWorkspaceId =
    defaultCoworkWorkspaceIdForContext(scopingContext);
  const hasChatsWorkspace = useProjectsStore((state) =>
    state.projects.some(
      (project) =>
        project.type === 'cowork' && project.id === defaultChatsWorkspaceId,
    ),
  );
  const sectionLayout = useDesktopSidebarSections(
    (state) => state.rendered.layout,
  );
  const chatsSectionHoistsPinned =
    hasChatsWorkspace &&
    visibleSidebarSections(sectionLayout).includes('chats');
  const maxEntries =
    workspaceId === defaultChatsWorkspaceId
      ? CHATS_SECTION_VISIBLE_ENTRIES
      : settings?.maxEntries;
  const { earlierChats, isActive, storedSidebarEntriesLoaded } =
    useCoworkChatList({
      workspaceId,
      itemSortMode: workspace?.itemSortMode,
      maxEntries,
      excludePinned: chatsSectionHoistsPinned,
    });
  // An inactive project's entries load when its sidebar row expands, and the
  // active project's when the chat page initializes. More can open without
  // either (from the archive action, its row collapsed, or after the chat
  // page's load failed), so it loads them itself: otherwise there is nothing
  // to cap.
  const loadSidebarProjectEntries = useStandaloneChatStore(
    (s) => s.loadSidebarProjectEntries,
  );
  const initializeActiveProject = useStandaloneChatStore((s) => s.initialize);
  const activeEntriesLoaded = useStandaloneChatStore((s) => s.initialized);
  const needsEntries =
    inScope &&
    maxEntries !== undefined &&
    (isActive ? !activeEntriesLoaded : !storedSidebarEntriesLoaded);
  // A failed load says so on the page, with a way to try again; a retry
  // bumps the attempt so the load runs once more.
  const [failedLoad, setFailedLoad] = useState<{
    readonly workspaceId: string;
    readonly attempt: number;
  } | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  useEffect(() => {
    if (!needsEntries) return undefined;
    let active = true;
    // `initialize` is single-flight and runs again after a failure.
    (isActive
      ? initializeActiveProject()
      : loadSidebarProjectEntries(workspaceId)
    ).catch((error: unknown): void => {
      reportClientAppError(error);
      if (active) setFailedLoad({ workspaceId, attempt: loadAttempt });
    });
    return (): void => {
      active = false;
    };
  }, [
    needsEntries,
    isActive,
    loadAttempt,
    initializeActiveProject,
    loadSidebarProjectEntries,
    workspaceId,
  ]);
  const loadFailed =
    needsEntries &&
    failedLoad?.workspaceId === workspaceId &&
    failedLoad.attempt === loadAttempt;
  const retryLoad = useCallback((): void => {
    setLoadAttempt((attempt) => attempt + 1);
  }, []);
  const chats = inScope ? earlierChats : NO_EARLIER_CHATS;
  const renameWorkEntry = useStandaloneChatStore((s) => s.renameWorkEntry);
  const setWorkEntryStatus = useStandaloneChatStore(
    (s) => s.setWorkEntryStatus,
  );
  const [renaming, setRenaming] = useState<CoworkEarlierChat | null>(null);
  const [removing, setRemoving] = useState<{
    readonly chat: CoworkEarlierChat;
    readonly mode: WorkEntryRemovalMode;
  } | null>(null);
  const closeRemoving = useCallback((): void => setRemoving(null), []);

  const items = useMemo(
    () =>
      chats.map((chat): MoreWorktreeItem => {
        const open = (): void => {
          onBeforeOpen();
          openCoworkWorkEntryOnClick(workspaceId, chat.id);
        };
        return {
          id: chat.id,
          state: 'earlier',
          title: chat.title,
          date: formatMoreWorktreeDate(chat.lastMessageAt),
          primaryAction: {
            label: 'Open',
            onClick: open,
            testId: `${testIdPrefix}-open-${chat.id}`,
          },
          menuActions: [
            {
              id: 'open',
              label: 'Open',
              icon: 'open',
              onSelect: open,
              testId: `${testIdPrefix}-open-action-${chat.id}`,
            },
            {
              id: 'pin',
              label: chat.pinned ? 'Unpin' : 'Pin to top',
              icon: 'pin',
              // The sidebar row's Pin, with its failure toast. Loaded on
              // use: a static import would pull the lazily loaded sidebar
              // host into the main window's startup chunk.
              onSelect: (): void =>
                void import('../sidebar/DesktopSharedSidebarHost')
                  .then(({ setDesktopWorkEntryPinned }) =>
                    setDesktopWorkEntryPinned(
                      workspaceId,
                      chat.id,
                      !chat.pinned,
                    ),
                  )
                  .catch(reportClientAppError),
              testId: `${testIdPrefix}-pin-action-${chat.id}`,
            },
            {
              id: 'rename',
              label: 'Rename',
              icon: 'rename',
              onSelect: (): void => setRenaming(chat),
              testId: `${testIdPrefix}-rename-action-${chat.id}`,
            },
            {
              id: 'done',
              label: chat.done ? 'Mark active' : 'Mark done',
              icon: 'done',
              onSelect: (): void =>
                void setWorkEntryStatus(
                  chat.id,
                  chat.done ? 'active' : 'done',
                  workspaceId,
                ).catch(reportClientAppError),
              testId: `${testIdPrefix}-done-action-${chat.id}`,
            },
            {
              id: 'archive',
              label: 'Archive',
              icon: 'archive',
              separated: true,
              onSelect: (): void => setRemoving({ chat, mode: 'archive' }),
              testId: `${testIdPrefix}-archive-action-${chat.id}`,
            },
            {
              id: 'delete',
              label: 'Delete',
              icon: 'delete',
              onSelect: (): void => setRemoving({ chat, mode: 'delete' }),
              testId: `${testIdPrefix}-delete-action-${chat.id}`,
            },
          ],
          testId: `${testIdPrefix}-earlier-${chat.id}`,
        };
      }),
    [chats, onBeforeOpen, setWorkEntryStatus, testIdPrefix, workspaceId],
  );

  const dialogs =
    renaming !== null ? (
      <RenameDialog
        title={`Rename ${CHAT_UNIT_LABEL.toLowerCase()}`}
        label="Name"
        initialValue={renaming.title}
        submitLabel="Rename"
        onSubmit={(value): void => {
          const trimmed = value.trim();
          setRenaming(null);
          if (trimmed === renaming.title) return;
          // An emptied title clears the rename (the chat's own title shows).
          void renameWorkEntry(
            renaming.id,
            trimmed.length > 0 ? trimmed : null,
            workspaceId,
          ).catch(reportClientAppError);
        }}
        onClose={(): void => setRenaming(null)}
        dataTestId={`${testIdPrefix}-rename-dialog-${renaming.id}`}
        inputTestId={`${testIdPrefix}-rename-input-${renaming.id}`}
      />
    ) : removing !== null ? (
      <EarlierChatRemovalDialog
        // One confirmation per chat and mode: its state never carries over.
        key={`${removing.chat.id}:${removing.mode}`}
        workspaceId={workspaceId}
        chat={removing.chat}
        mode={removing.mode}
        retentionDays={retentionDays}
        testIdPrefix={testIdPrefix}
        onClose={closeRemoving}
      />
    ) : null;

  return { items, dialogs, loadFailed, retryLoad };
}
