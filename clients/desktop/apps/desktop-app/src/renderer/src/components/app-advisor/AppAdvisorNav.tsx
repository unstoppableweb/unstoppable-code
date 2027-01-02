import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';
import { setDesktopWorkEntryPinned } from '@/lib/openCoworkWorkEntryFromSidebar';
import {
  GROUP_CHANGE_FAILURE_MESSAGE,
  GROUP_CHANGE_FAILURE_TITLE,
  sidebarFailureMeta,
} from '@/lib/sidebar-failure-toast';
import { OrchestratorNavFrame } from '@canopy/ui-app/orchestrator/OrchestratorNavFrame';
import { useDesktopAutoDeleteAttention } from '@/components/worktree/useDesktopAutoDeleteAttention';
import { DesktopAutoDeleteAttention } from '@/components/worktree/DesktopAutoDeleteAttention';
import {
  useSidebarAutoDelete,
  SidebarAutoDeleteProvider,
  SidebarAutoDeleteNotice,
} from '@canopy/ui-app';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import {
  memo,
  useCallback,
  useContext,
  useMemo,
  type ReactNode,
  useEffect,
  useRef,
  useState,
  type JSX,
} from 'react';
import { useActiveBotProjectId } from '@/lib/bots/active-bot';
import { useBotDisplayName } from '@/lib/bots/useBotDisplayName';
import { resolveArchiveRetentionDays } from '@canopy/desktop-shared/lib/archive-retention';
import {
  getSidebarProjectEntries,
  useStandaloneChatStore,
} from '@/stores/standaloneChatStore';
import { useChatSidebarStore } from '@/stores/chatSidebarStore';
import { useChatStore } from '@/stores/chatStore';
import { workEntryAwaitsQuestion } from '@/lib/bots/question-waiting';
import { useGitHubStore } from '@/stores/githubStore';
import { orderWorkEntryRows } from '@/lib/sidebar-ordering';
import {
  EMPTY_ARCHIVED_CONTAINERS,
  EMPTY_PENDING_ARCHIVED_CONTAINERS,
  useArchivedContainersStore,
} from '@/stores/archivedContainersStore';
import { WorkEntryRemovalConfirmDialog } from '@/components/standalone-chat/WorkEntryRemovalConfirmDialog';
import {
  useWorkEntryRemovalConfirmation,
  useWorkEntryRemovalDisabledReason,
} from '@/components/sidebar/useWorkEntryRemovalConfirmation';
import {
  getWorktreeRemovalBlocker,
  removalBlockedReason,
} from '@/stores/chat/close-guard';
import {
  ARCHIVE_TOOLTIP,
  CodeSidebarItemGroups,
  SidebarSelectionRowsReporter,
  WorktreeSortableStateContext,
  buildSidebarItemGroupBlocks,
  deleteRetentionTooltip,
  useSidebarBulk,
  useSidebarSelectionRows,
  useSidebarWorkEntryBulk,
  workEntryRowKey,
  workEntryRowMultiSelectProps,
  type CodeSidebarItemGroupCommands,
  type SidebarBatchRemovalUiState,
  type SidebarSelectionRow,
  type WorkEntryMultiSelectBinding,
  type WorkEntryRemovalMode,
} from '@canopy/ui-app/sidebar';
import { withSelectionGroupItems } from '@canopy/ui-app';
import {
  ActionMenuRowStyle,
  RenameDialog,
  WorkEntryRow,
  WorkEntryRowMenuItems,
  WorktreeActionMenuItems,
  type WorkEntryRowMenuContext,
  type WorktreeMenuItem,
  EmptyStateRow,
} from '@canopy/ui-shared/components';
import { CHAT_UNIT_LABEL } from '@canopy/protocol';
import type { CoworkWorkEntryMeta } from '@canopy/desktop-shared/types';
import { useSidebarItemGroupsStore } from '@/stores/sidebarItemGroupsStore';
import type {
  SidebarItemGroup,
  SidebarItemGroupScope,
} from '@canopy/protocol/sidebar';
import {
  AgentStateGlyph,
  MoreRow,
  Dot,
  ThinkingSpinner,
} from '@canopy/ui-shared';
import { useBackgroundTaskCounts } from '@/hooks/useBackgroundTaskCounts';
import { openArchivedOverviewSurface } from '@/lib/archivedContainerNavigation';
import { dismissPageLikeViewers } from '@/lib/dismissPageLikeViewers';
import { dispatchBrowserViewBoundsInvalidated } from '@/lib/browserViewBounds';
import type { StandaloneChatMeta } from '@canopy/desktop-shared/types';
import { APP_ADVISOR_SETTINGS_SAVED_EVENT } from '@/lib/appAdvisorSettingsEvents';

interface AppAdvisorSettingsSavedDetail {
  archiveRetentionDays?: number | null;
  autoArchiveDays?: number | null;
}

export function isAppAdvisorSettingsSavedDetail(
  value: unknown,
): value is AppAdvisorSettingsSavedDetail {
  if (typeof value !== 'object' || value === null) return false;
  const archiveRetentionDays =
    'archiveRetentionDays' in value ? value.archiveRetentionDays : undefined;
  const autoArchiveDays =
    'autoArchiveDays' in value ? value.autoArchiveDays : undefined;
  return (
    (archiveRetentionDays === undefined ||
      archiveRetentionDays === null ||
      typeof archiveRetentionDays === 'number') &&
    (autoArchiveDays === undefined ||
      autoArchiveDays === null ||
      typeof autoArchiveDays === 'number')
  );
}

const ADVISOR_SCOPE: SidebarItemGroupScope = { appAdvisor: true };
const EMPTY_GROUPS: SidebarItemGroup[] = [];

const EMPTY_LEGACY_ARCHIVED: StandaloneChatMeta[] = [];

const NAV_ROW_TEST_ID_PREFIX = 'app-advisor-nav-entry';

interface AppAdvisorNavEntryRowProps {
  readonly entry: CoworkWorkEntryMeta;
  readonly selected: boolean;
  readonly hasPendingQuestion: boolean;
  readonly backgroundTasks: number;
  readonly removing: boolean;
  readonly groupMenu: readonly WorktreeMenuItem[];
  readonly deleteTitle: string;
  readonly onOpen: (entryId: string) => void;
  readonly onSetPinned: (entryId: string, pinned: boolean) => void;
  readonly onRename: (entryId: string) => void;
  readonly onRemove: (entryId: string, mode: WorkEntryRemovalMode) => void;
  readonly selectionBinding?: WorkEntryMultiSelectBinding;
}

function AppAdvisorNavRemovalConfirm({
  projectId,
  entryId,
  mode,
  entryTitle,
  retentionDays,
  deleting,
  onDelete,
  onClose,
}: {
  readonly projectId: string;
  readonly entryId: string;
  readonly mode: WorkEntryRemovalMode;
  readonly entryTitle: string;
  readonly retentionDays: number;
  readonly deleting: boolean;
  readonly onDelete: (
    entryId: string,
    options: { mode: WorkEntryRemovalMode },
  ) => Promise<void>;
  readonly onClose: () => void;
}): JSX.Element | null {
  const removal = useWorkEntryRemovalConfirmation({
    workspaceId: projectId,
    entryId,
    deleting,
    onDelete,
    initialMode: mode,
  });
  const { confirmingRemoval } = removal;
  const [shownTitle, setShownTitle] = useState(entryTitle);
  if (entryTitle !== '' && entryTitle !== shownTitle) setShownTitle(entryTitle);
  useEffect(() => {
    if (confirmingRemoval === null) onClose();
  }, [confirmingRemoval, onClose]);
  if (confirmingRemoval === null) return null;
  return (
    <WorkEntryRemovalConfirmDialog
      projectId={projectId}
      entryId={entryId}
      mode={confirmingRemoval}
      entryTitle={shownTitle}
      retentionDays={retentionDays}
      rowTestId={`${NAV_ROW_TEST_ID_PREFIX}-${entryId}`}
      busy={removal.busy}
      blockedReason={removal.blockedReason}
      confirmDisabled={removal.confirmDisabled}
      onCancel={removal.cancel}
      onConfirm={(): void => {
        void removal.confirm();
      }}
    />
  );
}

function AppAdvisorNavEntryRow({
  entry,
  selected,
  hasPendingQuestion,
  backgroundTasks,
  removing,
  groupMenu,
  deleteTitle,
  onOpen,
  onSetPinned,
  onRename,
  onRemove,
  selectionBinding,
}: AppAdvisorNavEntryRowProps): JSX.Element {
  const botProjectId = useActiveBotProjectId();
  const autoDelete = useSidebarAutoDelete({
    workspaceId: botProjectId,
    targetId: entry.id,
    name: entry.title,
  });
  const rowTestId = `${NAV_ROW_TEST_ID_PREFIX}-${entry.id}`;
  const selectionKey = workEntryRowKey(botProjectId, entry.id);
  const batchRemoving = selectionBinding?.isRemoving(selectionKey) === true;
  const multiSelect = useMemo(
    () =>
      selectionBinding === undefined
        ? undefined
        : workEntryRowMultiSelectProps(
            selectionBinding,
            botProjectId,
            selectionKey,
            !removing,
          ),
    [selectionBinding, botProjectId, selectionKey, removing],
  );
  const sortable = useContext(WorktreeSortableStateContext);
  const drag = useMemo(
    () =>
      sortable === null
        ? undefined
        : { attributes: sortable.attributes, isDragging: sortable.isDragging },
    [sortable],
  );
  const pinned = entry.pinned === true;
  const removalDisabledReason = useWorkEntryRemovalDisabledReason(
    botProjectId,
    entry.id,
  );
  const renderMenuItems = useCallback(
    (menu: WorkEntryRowMenuContext): ReactNode => {
      const selectionMenu = selectionBinding?.menuItemsFor(selectionKey, {
        bulkPin: `${rowTestId}-bulk-pin`,
        bulkArchive: `${rowTestId}-bulk-archive`,
        bulkDelete: `${rowTestId}-bulk-delete`,
      });
      const selectionItems = selectionMenu?.items ?? [];
      const runSelectionItem = (item: WorktreeMenuItem): void => {
        if (item.role !== 'menuitemradio') menu.close();
        item.onSelect?.();
      };
      if (selectionMenu?.replacesMenu === true) {
        return (
          <ActionMenuRowStyle>
            <WorktreeActionMenuItems
              items={withSelectionGroupItems(selectionItems, groupMenu)}
              onSelect={runSelectionItem}
            />
          </ActionMenuRowStyle>
        );
      }
      return (
        <WorkEntryRowMenuItems
          autoDelete={autoDelete.autoDelete}
          onAutoDeleteDisarm={autoDelete.onAutoDeleteDisarm}
          menu={menu}
          pinned={pinned}
          onTogglePin={(next): void => onSetPinned(entry.id, next)}
          afterPin={
            groupMenu.length > 0 ? (
              <WorktreeActionMenuItems
                items={groupMenu}
                onSelect={(item): void => {
                  menu.close();
                  item.onSelect?.();
                }}
              />
            ) : undefined
          }
          onRename={(): void => onRename(entry.id)}
          removalDisabledReason={removalDisabledReason}
          onArchive={(): void => onRemove(entry.id, 'archive')}
          archiveTitle={ARCHIVE_TOOLTIP}
          onDelete={(): void => onRemove(entry.id, 'delete')}
          deleteTitle={deleteTitle}
          beforeRemoval={
            selectionItems.length > 0 ? (
              <WorktreeActionMenuItems
                items={selectionItems}
                onSelect={runSelectionItem}
              />
            ) : undefined
          }
        />
      );
    },
    [
      autoDelete.autoDelete,
      autoDelete.onAutoDeleteDisarm,
      pinned,
      onSetPinned,
      entry.id,
      groupMenu,
      onRename,
      onRemove,
      deleteTitle,
      removalDisabledReason,
      selectionBinding,
      selectionKey,
      rowTestId,
    ],
  );
  return (
    <WorkEntryRow
      {...autoDelete}
      title={entry.title}
      testId={rowTestId}
      entryId={entry.id}
      multiSelect={multiSelect}
      status={entry.status === 'done' ? 'done' : 'active'}
      selected={selected}
      working={entry.hasActiveChat === true}
      backgroundTasks={backgroundTasks}
      hasPendingQuestion={hasPendingQuestion}
      hasUnread={(entry.unreadChats?.length ?? 0) > 0}
      pinnedToTop={pinned}
      removing={removing || batchRemoving}
      drag={drag}
      onOpen={(): void => onOpen(entry.id)}
      renderMenuItems={renderMenuItems}
      menuLabel={entry.title}
    />
  );
}

export interface AppAdvisorNavProps {
  collapsed: boolean;
}

export const AppAdvisorNav = memo(function AppAdvisorNav(
  props: AppAdvisorNavProps,
): JSX.Element {
  return (
    <SidebarAutoDeleteProvider>
      <AppAdvisorNavContent {...props} />
    </SidebarAutoDeleteProvider>
  );
});

function AppAdvisorNavContent({ collapsed }: AppAdvisorNavProps): JSX.Element {
  const botProjectId = useActiveBotProjectId();
  const attention = useDesktopAutoDeleteAttention();
  const workEntries = useStandaloneChatStore((s) => s.workEntries);
  const questionEntryIdList = useChatSidebarStore((s) =>
    Object.values(s.pendingQuestions)
      .filter(
        (question) =>
          question.answeredAt === undefined &&
          question.projectId === botProjectId,
      )
      .map((question) => question.worktreeId)
      .sort()
      .join('\n'),
  );
  const botQuestionEntryIdList = useChatStore((s) =>
    workEntries
      .filter((entry) =>
        workEntryAwaitsQuestion(s, `${botProjectId}/${entry.id}`),
      )
      .map((entry) => entry.id)
      .join('\n'),
  );
  const questionEntryIds = useMemo(
    () =>
      new Set([
        ...questionEntryIdList.split('\n'),
        ...botQuestionEntryIdList.split('\n'),
      ]),
    [questionEntryIdList, botQuestionEntryIdList],
  );
  const backgroundCounts = useBackgroundTaskCounts(
    botProjectId,
    workEntries.map((entry) => entry.id),
  );
  const activeWorkEntryId = useStandaloneChatStore((s) => s.activeWorkEntryId);
  const archiveOverlayChatId = useStandaloneChatStore(
    (s) => s.archiveOverlayChatId,
  );
  const selectWorkEntry = useStandaloneChatStore((s) => s.selectWorkEntry);
  const renameWorkEntry = useStandaloneChatStore((s) => s.renameWorkEntry);
  const deleteWorkEntry = useStandaloneChatStore((s) => s.deleteWorkEntry);
  const orderedWorkEntries = useMemo(
    () => orderWorkEntryRows(workEntries, 'manual'),
    [workEntries],
  );
  const loadLegacyArchivedChats = useStandaloneChatStore(
    (s) => s.loadLegacyArchivedChats,
  );
  const legacyArchivedLoaded = useStandaloneChatStore(
    (s) => s.legacyArchivedByProject[botProjectId] !== undefined,
  );
  const legacyArchivedChats = useStandaloneChatStore(
    (s) => s.legacyArchivedByProject[botProjectId] ?? EMPTY_LEGACY_ARCHIVED,
  );

  const archivedEntries = useArchivedContainersStore(
    (s) => s.byWorkspace[botProjectId] ?? EMPTY_ARCHIVED_CONTAINERS,
  );
  const pendingArchivedEntries = useArchivedContainersStore(
    (s) =>
      s.pendingByWorkspace[botProjectId] ?? EMPTY_PENDING_ARCHIVED_CONTAINERS,
  );
  const archivedContainersLoaded = useArchivedContainersStore(
    (s) => s.loadedWorkspaces[botProjectId] === true,
  );
  const openContainerId = useArchivedContainersStore((s) =>
    s.viewer !== null && s.viewer.workspaceId === botProjectId
      ? s.viewer.containerId
      : null,
  );
  const archivedOverviewOpen = useArchivedContainersStore(
    (s) => s.overview?.workspaceId === botProjectId,
  );

  const [groupEditorId, setGroupEditorId] = useState<string | null>(null);
  useCurrentUiStateReporter('sidebar.itemGroupEditor.app-advisor', {
    groupId: groupEditorId,
  });
  const groups = useSidebarItemGroupsStore(
    (state) => state.byScope['app-advisor'] ?? EMPTY_GROUPS,
  );
  useEffect(() => {
    if (collapsed || !window.api?.sidebarItemGroups) return;
    const refresh = (): void => {
      void useSidebarItemGroupsStore
        .getState()
        .hydrate(ADVISOR_SCOPE)
        .catch(() => undefined);
    };
    refresh();
    return window.api.sidebarItemGroups.onChanged?.((scope) => {
      if (scope.appAdvisor) refresh();
    });
  }, [collapsed]);
  const blocks = useMemo(
    () =>
      buildSidebarItemGroupBlocks(
        orderedWorkEntries.map((entry) => ({
          rootId: entry.id,
          itemIds: [entry.id],
          pinned: entry.pinned === true,
        })),
        groups,
        'manual',
        activeWorkEntryId ?? undefined,
      ),
    [orderedWorkEntries, groups, activeWorkEntryId],
  );
  const reportGroupError = (error: unknown): false => {
    useGitHubStore.getState().addToast(
      GROUP_CHANGE_FAILURE_MESSAGE,
      'error',
      undefined,
      sidebarFailureMeta({
        title: GROUP_CHANGE_FAILURE_TITLE,
        caught: error,
      }),
    );
    return false;
  };
  const groupStore = useSidebarItemGroupsStore.getState();
  const commands: CodeSidebarItemGroupCommands = {
    create: (itemId) => groupStore.create({ scope: ADVISOR_SCOPE, itemId }),
    update: (groupId, patch): Promise<void | false> =>
      groupStore
        .update({ scope: ADVISOR_SCOPE, groupId, ...patch })
        .catch(reportGroupError),
    ungroup: (groupId): void => {
      void groupStore
        .ungroup({ scope: ADVISOR_SCOPE, groupId })
        .catch(reportGroupError);
    },
    moveItem: (itemId, drop): void => {
      void groupStore
        .moveItem({
          scope: ADVISOR_SCOPE,
          itemId,
          groupId: drop.groupId,
          ...(drop.before
            ? { before: drop.before }
            : drop.after
              ? { after: drop.after }
              : {}),
        })
        .catch(reportGroupError);
    },
    moveGroup: (groupId, drop): void => {
      void groupStore
        .moveGroup({
          scope: ADVISOR_SCOPE,
          groupId,
          ...(drop.before
            ? { before: drop.before }
            : drop.after
              ? { after: drop.after }
              : {}),
        })
        .catch(reportGroupError);
    },
  };

  const [removingEntryIds, setRemovingEntryIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [renamingEntryId, setRenamingEntryId] = useState<string | null>(null);
  const [confirmingRemoval, setConfirmingRemoval] = useState<{
    readonly entryId: string;
    readonly mode: WorkEntryRemovalMode;
  } | null>(null);

  const [effectiveRetentionDays, setEffectiveRetentionDays] = useState<number>(
    () => resolveArchiveRetentionDays('app-advisor', undefined),
  );
  const applySettings = useCallback((settings: unknown): void => {
    if (!isAppAdvisorSettingsSavedDetail(settings)) return;
    setEffectiveRetentionDays(
      resolveArchiveRetentionDays('app-advisor', settings.archiveRetentionDays),
    );
  }, []);
  useEffect(() => {
    const handleSaved = (event: Event): void => {
      if (!(event instanceof CustomEvent)) return;
      applySettings(event.detail);
    };
    window.addEventListener(APP_ADVISOR_SETTINGS_SAVED_EVENT, handleSaved);
    return (): void =>
      window.removeEventListener(APP_ADVISOR_SETTINGS_SAVED_EVENT, handleSaved);
  }, [applySettings]);
  useEffect(() => {
    if (typeof window.api?.appAdvisor?.onSettingsChanged !== 'function') {
      return;
    }
    return window.api.appAdvisor.onSettingsChanged(applySettings);
  }, [applySettings]);
  useEffect(() => {
    if (typeof window.api?.appAdvisor?.settingsLoad !== 'function') {
      return;
    }
    let cancelled = false;
    void window.api.appAdvisor
      .settingsLoad()
      .then((settings) => {
        if (!cancelled) {
          setEffectiveRetentionDays(
            resolveArchiveRetentionDays(
              'app-advisor',
              settings.archiveRetentionDays,
            ),
          );
        }
      })
      .catch(() => {});
    return (): void => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!collapsed && !legacyArchivedLoaded) {
      void loadLegacyArchivedChats(botProjectId).catch(() => {});
    }
  }, [collapsed, legacyArchivedLoaded, loadLegacyArchivedChats, botProjectId]);

  useEffect(() => {
    if (!collapsed && !archivedContainersLoaded) {
      void useArchivedContainersStore.getState().loadForWorkspace(botProjectId);
    }
  }, [collapsed, archivedContainersLoaded, botProjectId]);

  const navRef = useRef<HTMLElement | null>(null);
  const handleTransitionEnd = useCallback(
    (event: React.TransitionEvent<HTMLElement>): void => {
      if (event.target === navRef.current && event.propertyName === 'width') {
        dispatchBrowserViewBoundsInvalidated();
      }
    },
    [],
  );

  const handleSelectEntry = useCallback(
    (entryId: string): void => {
      dismissPageLikeViewers();
      void selectWorkEntry(entryId);
    },
    [selectWorkEntry],
  );

  const handleRenameEntry = useCallback(
    (entryId: string, title: string | null): void => {
      void renameWorkEntry(entryId, title).catch(() => {});
    },
    [renameWorkEntry],
  );

  const handleDeleteEntry = useCallback(
    (
      entryId: string,
      options: { mode: WorkEntryRemovalMode },
    ): Promise<void> => {
      setRemovingEntryIds((current) => new Set(current).add(entryId));
      return deleteWorkEntry(entryId, undefined, {
        lockAfterArchive: options.mode === 'archive',
      })
        .catch(() => {})
        .finally(() => {
          setRemovingEntryIds((current) => {
            const next = new Set(current);
            next.delete(entryId);
            return next;
          });
        });
    },
    [deleteWorkEntry],
  );

  const handleRequestRemoval = useCallback(
    (entryId: string, mode: WorkEntryRemovalMode): void =>
      setConfirmingRemoval({ entryId, mode }),
    [],
  );
  const deleteTitle = deleteRetentionTooltip(effectiveRetentionDays);

  const selectionRows = useSidebarSelectionRows();
  const [batchState, setBatchState] =
    useState<SidebarBatchRemovalUiState | null>(null);
  useCurrentUiStateReporter(
    'appAdvisor.batchRemovalDialog',
    batchState === null ? null : { ...batchState },
  );
  const workEntryBulk = useSidebarWorkEntryBulk({
    enabled: true,
    remove: (workspaceId, entryId, { mode }) =>
      deleteWorkEntry(entryId, workspaceId, {
        lockAfterArchive: mode === 'archive',
      }),
    getFacts: (workspaceId, entryId) => {
      if (
        !getSidebarProjectEntries(
          useStandaloneChatStore.getState(),
          workspaceId,
        ).some((candidate) => candidate.id === entryId)
      )
        return undefined;
      const blockedReason = removalBlockedReason(
        getWorktreeRemovalBlocker(workspaceId, entryId),
      );
      return blockedReason === undefined ? {} : { blockedReason };
    },
    rows: selectionRows.rows,
    activeKey:
      activeWorkEntryId === null
        ? undefined
        : workEntryRowKey(botProjectId, activeWorkEntryId),
    retentionDaysFor: () => effectiveRetentionDays,
    dialogTestId: 'app-advisor-batch-removal-dialog',
    onStateChange: setBatchState,
    getEntryState: (workspaceId, entryId) => {
      const entry = getSidebarProjectEntries(
        useStandaloneChatStore.getState(),
        workspaceId,
      ).find((candidate) => candidate.id === entryId);
      return entry === undefined
        ? undefined
        : { pinned: entry.pinned === true };
    },
    setPinned: setDesktopWorkEntryPinned,
  });
  const bulk = useSidebarBulk({
    ...selectionRows,
    bindings: [workEntryBulk.binding],
  });
  const shownBotName = useBotDisplayName(
    botIdForProjectId(botProjectId) ?? APP_ADVISOR_BOT_ID,
  );
  const listBinding = bulk.bindingFor(botProjectId);
  const selectionBinding = useMemo(
    (): WorkEntryMultiSelectBinding => ({
      ...listBinding,
      isSelectable: () => true,
    }),
    [listBinding],
  );
  const navSelectionRows: SidebarSelectionRow[] = blocks
    .flatMap((block) => block.visibleItemIds)
    .flatMap((id): SidebarSelectionRow[] => {
      const entry = workEntries.find((candidate) => candidate.id === id);
      return entry === undefined
        ? []
        : [
            {
              key: workEntryRowKey(botProjectId, id),
              kind: 'work-entry',
              selectable: !removingEntryIds.has(id),
              label: entry.title,
              projectName: shownBotName,
              open: id === activeWorkEntryId,
            },
          ];
    });

  const renamingEntry =
    renamingEntryId === null
      ? undefined
      : workEntries.find((entry) => entry.id === renamingEntryId);
  const removingEntry =
    confirmingRemoval === null
      ? undefined
      : workEntries.find((entry) => entry.id === confirmingRemoval.entryId);

  const handleSetEntryPinned = useCallback(
    (entryId: string, pinned: boolean): void => {
      void setDesktopWorkEntryPinned(botProjectId, entryId, pinned);
    },
    [botProjectId],
  );

  const handleOpenArchivedOverview = useCallback((): void => {
    openArchivedOverviewSurface(botProjectId);
  }, [botProjectId]);

  return (
    <OrchestratorNavFrame
      presentation="window"
      navRef={navRef}
      testId="app-advisor-nav"
      collapsed={collapsed}
      onTransitionEnd={handleTransitionEnd}
    >
      {!collapsed && (
        <SidebarSelectionRowsReporter
          listId={botProjectId}
          rows={navSelectionRows}
          onRowsChange={selectionBinding.onRowsChange}
        />
      )}
      {!collapsed && (
        <div className="min-h-0 flex-1 overflow-y-auto pr-1.5 pb-2">
          {workEntries.length === 0 &&
          blocks.length === 0 &&
          legacyArchivedChats.length === 0 &&
          archivedEntries.length === 0 ? (
            <div className="px-2">
              <EmptyStateRow title="No work entries yet" />
            </div>
          ) : (
            <>
              <div className="pl-1.5">
                <CodeSidebarItemGroups
                  onEditorChange={setGroupEditorId}
                  blocks={blocks}
                  groups={groups}
                  mode="manual"
                  commands={commands}
                  unitLabel={{ singular: 'chat', plural: 'chats' }}
                  rowGap="hairline"
                  itemGap="hairline"
                  canDragRow={(): boolean => true}
                  selectionCount={selectionBinding.selection.count}
                  isItemSelected={
                    selectionBinding.selection.active
                      ? (id): boolean =>
                          selectionBinding.selection.isSelected(
                            workEntryRowKey(botProjectId, id),
                          )
                      : undefined
                  }
                  onCreate={(groupId): void => {
                    void useStandaloneChatStore
                      .getState()
                      .createWorkEntry({ sidebarItemGroupId: groupId })
                      .catch(reportGroupError);
                  }}
                  onError={reportGroupError}
                  renderStatus={(block): ReactNode =>
                    block.units.some(
                      (unit) =>
                        workEntries.find((entry) => entry.id === unit.rootId)
                          ?.hasActiveChat,
                    ) ? (
                      <span aria-label="Active work in group">
                        <ThinkingSpinner tone="active" />
                      </span>
                    ) : block.units.some(
                        (unit) =>
                          (workEntries.find((entry) => entry.id === unit.rootId)
                            ?.unreadChats?.length ?? 0) > 0,
                      ) ? (
                      <Dot tone="unread" label="Unread work in group" />
                    ) : block.units.some(
                        (unit) => (backgroundCounts[unit.rootId] ?? 0) > 0,
                      ) ? (
                      <AgentStateGlyph
                        state="background"
                        backgroundTasks={block.units.reduce(
                          (total, unit) =>
                            total + (backgroundCounts[unit.rootId] ?? 0),
                          0,
                        )}
                      />
                    ) : null
                  }
                  renderPreview={(id): ReactNode => (
                    <div className="flex h-8 items-center px-1.5 text-s fg-primary">
                      {workEntries.find((entry) => entry.id === id)?.title}
                    </div>
                  )}
                  renderRow={(id, menu): ReactNode => {
                    const entry = workEntries.find((entry) => entry.id === id);
                    return entry ? (
                      <AppAdvisorNavEntryRow
                        entry={entry}
                        groupMenu={menu}
                        selected={
                          entry.id === activeWorkEntryId &&
                          archiveOverlayChatId === null &&
                          openContainerId === null
                        }
                        removing={
                          removingEntryIds.has(entry.id) ||
                          bulk.isQueuedForRemoval(
                            workEntryRowKey(botProjectId, entry.id),
                          )
                        }
                        deleteTitle={deleteTitle}
                        onOpen={handleSelectEntry}
                        onSetPinned={handleSetEntryPinned}
                        onRename={setRenamingEntryId}
                        onRemove={handleRequestRemoval}
                        selectionBinding={selectionBinding}
                        hasPendingQuestion={questionEntryIds.has(entry.id)}
                        backgroundTasks={backgroundCounts[entry.id] ?? 0}
                      />
                    ) : null;
                  }}
                />
              </div>
              <MoreRow
                count={
                  legacyArchivedChats.length +
                  archivedEntries.length +
                  pendingArchivedEntries.length
                }
                selected={
                  archivedOverviewOpen ||
                  openContainerId !== null ||
                  archiveOverlayChatId !== null
                }
                onOpen={handleOpenArchivedOverview}
                testId="app-advisor-nav-archived-link"
              />
            </>
          )}
        </div>
      )}
      {!collapsed && bulk.notice !== null && (
        <div
          className="flex shrink-0 flex-col px-1.5 pb-1.5 pt-2"
          data-testid="app-advisor-nav-footer-callout"
        >
          {bulk.notice}
        </div>
      )}
      {!collapsed && (
        <DesktopAutoDeleteAttention attention={attention} announce={false} />
      )}
      {bulk.dialog}
      {renamingEntry !== undefined && (
        <RenameDialog
          title={`Rename ${CHAT_UNIT_LABEL.toLowerCase()}`}
          label="Name"
          initialValue={renamingEntry.title}
          submitLabel="Rename"
          onSubmit={(value): void => {
            const trimmed = value.trim();
            setRenamingEntryId(null);
            if (trimmed === renamingEntry.title) return;
            handleRenameEntry(
              renamingEntry.id,
              trimmed.length > 0 ? trimmed : null,
            );
          }}
          onClose={(): void => setRenamingEntryId(null)}
          titleId={`rename-work-entry-${renamingEntry.id}-title`}
          inputId={`rename-work-entry-${renamingEntry.id}`}
          dataTestId={`${NAV_ROW_TEST_ID_PREFIX}-${renamingEntry.id}-rename-dialog`}
          inputTestId={`${NAV_ROW_TEST_ID_PREFIX}-${renamingEntry.id}-rename-input`}
        />
      )}
      {confirmingRemoval !== null && (
        <AppAdvisorNavRemovalConfirm
          key={confirmingRemoval.entryId}
          projectId={botProjectId}
          entryId={confirmingRemoval.entryId}
          mode={confirmingRemoval.mode}
          entryTitle={removingEntry?.title ?? ''}
          retentionDays={effectiveRetentionDays}
          deleting={removingEntryIds.has(confirmingRemoval.entryId)}
          onDelete={handleDeleteEntry}
          onClose={(): void => setConfirmingRemoval(null)}
        />
      )}
      <SidebarAutoDeleteNotice />
    </OrchestratorNavFrame>
  );
}
