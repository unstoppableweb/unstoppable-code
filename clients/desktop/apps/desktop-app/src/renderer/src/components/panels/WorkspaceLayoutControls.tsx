import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useWorkspaceDrawers, useWorktreeActivity } from '@canopy/ui-app';
import { BOT_WORK_COPY } from '@canopy/ui-app/bots/work';
import {
  WorkspacePanelToggles,
  type WorkspacePanelOptions,
  ActivityActionRow,
  ActivityCardLayoutContext,
  Popover,
  TitlebarIconButton,
  WorkspaceChrome,
  WorkspaceLayoutTools,
  type WorkspaceLayouts,
} from '@canopy/ui-shared/components';
import { CollapsedTitlebarToggle } from '@/components/sidebar/CollapsedTitlebarToggle';
import {
  ACTIVITY_CARD_ELEMENT_ID,
  activityCardHost,
  useActivityCardStore,
  isActivityCardOpen,
} from '@/stores/activityCardStore';
import {
  BulletListIcon,
  TaskIcon,
  TerminalIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { Dot } from '@canopy/ui-shared/primitives/Badge';
import { DesktopBotWorkNeedsYouContext } from '@/components/bots/desktop-bot-work-context';
import { ActivityCardToggle } from '@/components/activity/ActivityCardControl';
import {
  captureLayoutTemplate,
  namedLayoutsFor,
} from '@/lib/panels/default-layout-save';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import { pairedTaskBlocksCommand } from '@/lib/panels/paired-computer-support';
import {
  addBotWorkTab,
  awaitBotWorkDefault,
  takeBotWorkDefault,
} from '@/lib/panels/bot-work-panel';
import { DEFAULT_TERMINAL_GROUP_ID } from '@/lib/panels/panel-group-ids';
import {
  hiddenChatTarget,
  revealBotWorkActivity,
} from '@/lib/panels/open-bot-work-panel';
import {
  createWorkspaceSideGroup,
  workspacePanelGroups,
} from '@/lib/panels/workspace-side-group';
import { panelSurfaceForWorktreeKey } from '@/lib/panels/panel-surface';
import {
  ensureTerminalPanelVisible,
  requestRevealedTerminalPanelSpawn,
} from '@/lib/panels/terminal-panel-activation';
import { setWorkspacePanelLayoutMode } from '@/lib/panels/workspace-layout-mode-actions';
import { emitPreferencesUpdated } from '@/lib/preferences-events';
import { requestTerminalSpawn } from '@/lib/terminalSpawnRequests';
import {
  raiseActionFailure,
  worktreeFailurePlace,
} from '@/stores/actionFailureStore';
import {
  makeWorktreePanelKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import { useTerminalDrawerAttentionStore } from '@/stores/terminalDrawerAttentionStore';
import { useWorkspaceLayoutModeStore } from '@/stores/workspaceLayoutModeStore';
import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { useShallow } from 'zustand/react/shallow';

export function WorkspaceActionsPopover({
  worktreeId,
  onOpenWork,
}: {
  worktreeId: string;
  onOpenWork?: () => void;
}): JSX.Element | null {
  const workspace = useWorktreeActivity(worktreeId);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  if (!workspace?.actions && !workspace?.projectSettings && !onOpenWork)
    return null;
  return (
    <>
      <span className="relative inline-flex">
        <TitlebarIconButton
          ref={anchorRef}
          icon={BulletListIcon}
          surface="panelChrome"
          aria-label="Workspace actions"
          aria-description={onOpenWork ? BOT_WORK_COPY.needsYou : undefined}
          title="Workspace actions"
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={() => setOpen(!open)}
        />
        {onOpenWork && (
          <span className="pointer-events-none absolute right-0.5 top-0.5 inline-flex">
            <Dot
              tone="attention"
              data-testid="worktree-activity-card-needs-you"
            />
          </span>
        )}
      </span>
      <Popover
        anchorRef={anchorRef}
        open={open}
        onOpenChange={setOpen}
        placement="bottom-right"
        aria-label="Workspace actions"
      >
        <ActivityCardLayoutContext.Provider value>
          {workspace?.folder}
          <div
            onClick={(event) => {
              if (
                event.target instanceof Element &&
                event.target.closest('button:not([aria-haspopup="menu"])')
              )
                setOpen(false);
            }}
          >
            {onOpenWork && (
              <ActivityActionRow
                icon={<TaskIcon />}
                label={BOT_WORK_COPY.openWork}
                onClick={onOpenWork}
              />
            )}
            {workspace?.projectSettings}
            {workspace?.actions}
          </div>
        </ActivityCardLayoutContext.Provider>
      </Popover>
    </>
  );
}

interface WorkspaceLayoutControlsProps {
  leading?: ReactNode;
  children?: ReactNode;
  projectId: string;
  worktreeId: string;
}

export function WorkspaceLayoutControls({
  leading = <CollapsedTitlebarToggle />,
  children,
  projectId,
  worktreeId,
}: WorkspaceLayoutControlsProps): JSX.Element {
  const worktreeKey = makeWorktreePanelKey(projectId, worktreeId);
  const modeEntry = useWorkspaceLayoutModeStore(
    useShallow((state) => state.entries[worktreeKey]),
  );
  const mode = modeEntry?.mode ?? 'advanced';
  const layout = usePanelLayoutStore(
    useShallow((state) => state.layouts[worktreeKey]),
  );
  const { terminalPty } = useScopeCapabilities({ projectId });
  const opensTerminal =
    terminalPty === true &&
    !pairedTaskBlocksCommand('open-terminal', projectId);
  const [conversionBusy, setConversionBusy] = useState(false);
  const focused = useActivityCardStore(
    (state) => state.focusedChatPanels[worktreeKey],
  );
  const needsYou = useContext(DesktopBotWorkNeedsYouContext);
  const activityOpen = useActivityCardStore((state) =>
    isActivityCardOpen(state, worktreeKey),
  );
  const host = activityCardHost(layout, focused);
  const groups = layout?.groups ?? {};
  const { root, anchor, terminalId, sideId } = workspacePanelGroups(
    layout,
    host?.groupId,
  );
  const terminal = groups[terminalId];
  const terminalHasTab = terminal?.tabs.some((tab) => tab.kind === 'terminal');
  const sidePanel = groups[sideId];
  const isCovered = (groupId: string): boolean =>
    (layout?.maximizedGroupId ?? groupId) !== groupId;
  const sidePanelOpen = sidePanel !== undefined && !sidePanel.collapsed;
  const sidePanelVisible = sidePanelOpen && !isCovered(sideId);
  const terminalVisible =
    terminal !== undefined &&
    terminalHasTab === true &&
    !terminal.collapsed &&
    !isCovered(terminalId);
  useWorkspaceDrawers(
    worktreeKey,
    children !== undefined ? layout : undefined,
    anchor,
    sideId !== anchor ? sideId : undefined,
    opensTerminal && terminalHasTab && terminalId !== anchor
      ? terminalId
      : undefined,
  );
  const terminalNeedsAttention = useTerminalDrawerAttentionStore((state) => {
    const entry = state.worktrees[worktreeKey];
    const boundTerminalIds = new Set(
      terminal?.tabs
        .map((tab) => tab.instance?.terminalId)
        .filter((id): id is string => typeof id === 'string') ?? [],
    );
    return Boolean(
      entry?.collapsed &&
      Object.entries(entry.terminals).some(
        ([terminalId, item]) =>
          boundTerminalIds.has(terminalId) && (item.running || item.unread),
      ),
    );
  });
  const terminalStatus =
    terminal?.collapsed && terminalNeedsAttention
      ? 'Terminal running or has unread output'
      : undefined;
  useEffect(() => {
    useTerminalDrawerAttentionStore
      .getState()
      .setCollapsed(worktreeKey, Boolean(terminal?.collapsed));
  }, [terminal?.collapsed, worktreeKey]);

  const rememberDefaultMode = useCallback(
    (next: 'minimal' | 'advanced'): void => {
      void window.api
        .savePreferences({ workspaceDefaultLayoutMode: next })
        .then(emitPreferencesUpdated)
        .catch(() => {});
    },
    [],
  );

  const selectMode = useCallback(
    async (next: 'minimal' | 'advanced'): Promise<void> => {
      if (conversionBusy || next === mode) return;
      const settle = (changed: boolean): void => {
        if (changed) rememberDefaultMode(next);
        else
          raiseActionFailure(worktreeFailurePlace({ projectId, worktreeId }), {
            source: 'layout-switch-mode',
            message: "Couldn't switch the layout.",
            retry: () => selectMode(next),
          });
      };
      if (next === 'advanced') {
        settle(await setWorkspacePanelLayoutMode(worktreeKey, 'advanced'));
        return;
      }
      setConversionBusy(true);
      try {
        settle(await setWorkspacePanelLayoutMode(worktreeKey, 'minimal'));
      } finally {
        setConversionBusy(false);
      }
    },
    [
      conversionBusy,
      mode,
      projectId,
      rememberDefaultMode,
      worktreeId,
      worktreeKey,
    ],
  );

  const restoreMaximizedGroup = (): void => {
    const store = usePanelLayoutStore.getState();
    const current = store.layouts[worktreeKey];
    if (current?.maximizedGroupId !== null && current?.maximizedGroupId) {
      store.maximizeGroup(worktreeKey, current.maximizedGroupId, false);
    }
  };

  const setGroupCollapsed = (groupId: string, collapsed: boolean): void => {
    restoreMaximizedGroup();
    const store = usePanelLayoutStore.getState();
    const group = store.layouts[worktreeKey]?.groups[groupId];
    if (!group) return;
    if (collapsed && group.collapsed === undefined) {
      store.collapseGroup(worktreeKey, groupId);
    } else if (!collapsed) {
      store.expandGroup(worktreeKey, groupId);
      store.focusGroup(worktreeKey, groupId);
      requestRevealedTerminalPanelSpawn(
        projectId,
        worktreeId,
        worktreeKey,
        groupId,
      );
    }
    if (groupId === DEFAULT_TERMINAL_GROUP_ID) {
      useTerminalDrawerAttentionStore
        .getState()
        .setCollapsed(
          worktreeKey,
          Boolean(store.layouts[worktreeKey]?.groups[groupId]?.collapsed),
        );
    }
  };

  const toggleTerminal = (): void => {
    if (terminal && terminalHasTab && terminalId !== anchor) {
      setGroupCollapsed(terminalId, terminalVisible);
      return;
    }
    restoreMaximizedGroup();
    openWorkspaceTerminal(projectId, worktreeId);
  };

  const toggleSide = (): void => {
    const showsWork = sidePanelOpen ? null : takeBotWorkDefault(worktreeKey);
    if (sidePanel) {
      if (showsWork === 'now') addBotWorkTab(worktreeKey, sideId);
      setGroupCollapsed(sideId, sidePanelVisible);
      if (showsWork === 'after-flags') awaitBotWorkDefault(worktreeKey, sideId);
      return;
    }
    restoreMaximizedGroup();
    const created = createWorkspaceSideGroup(
      worktreeKey,
      root ?? anchor,
      showsWork === 'now',
    );
    if (created === null) return;
    if (showsWork === 'now') addBotWorkTab(worktreeKey, created);
    usePanelLayoutStore.getState().focusGroup(worktreeKey, root ?? anchor);
    if (showsWork === 'after-flags') awaitBotWorkDefault(worktreeKey, created);
  };

  if (
    children === undefined &&
    (modeEntry === undefined || modeEntry.status === 'loading')
  ) {
    return <div data-testid="workspace-layout-controls-loading" />;
  }

  const drawers: WorkspacePanelOptions = {
    ...(opensTerminal
      ? {
          terminal: {
            shown: terminalVisible,
            toggle: toggleTerminal,
            status: terminalStatus,
          },
        }
      : {}),
    side: { shown: sidePanelVisible, toggle: toggleSide },
  };

  const toggles = (
    <div className="electron-no-drag inline-flex items-center">
      <ActivityCardToggle projectId={projectId} worktreeId={worktreeId} />
      <span
        className="workspace-layout-toggle-reveal"
        data-open={mode === 'minimal'}
        data-testid="workspace-layout-toggle-reveal"
        aria-hidden={mode !== 'minimal'}
        inert={mode !== 'minimal'}
      >
        <span className="workspace-layout-toggle-reveal-content">
          <WorkspacePanelToggles {...drawers} />
        </span>
      </span>
    </div>
  );
  const named = namedLayoutsFor(worktreeKey);
  const cowork = panelSurfaceForWorktreeKey(worktreeKey) === 'cowork';
  const layouts: WorkspaceLayouts = {
    scope: worktreeKey,
    saveHint: cowork
      ? 'Save for Cowork projects on this computer'
      : 'Save for worktrees on this computer',
    applyWarning:
      'Panels and separate windows outside this layout will close, including their terminal sessions.',
    previous: {
      label: cowork ? 'Cowork default' : 'Worktree default',
      read: async () =>
        (
          await import('@/lib/panels/persistence-bridge')
        ).readWorkspaceDefaultId(worktreeKey),
    },
    makeDefault: {
      label: cowork ? 'Use for new Cowork projects' : 'Use for new worktrees',
      save: async (id) =>
        (await import('@/lib/panels/persistence-bridge')).setWorkspaceDefault(
          worktreeKey,
          id,
        ),
    },
    selection: named.selection,
    list: named.list,
    save: (name) => named.add(name, captureLayoutTemplate(worktreeKey)),
    rename: named.rename,
    remove: named.remove,
    apply: async (target) =>
      (await import('@/lib/panels/persistence-bridge')).resetLayoutToDefault(
        worktreeKey,
        target,
      ),
  };
  const layoutTools = (
    <WorkspaceLayoutTools
      key={worktreeKey}
      layouts={layouts}
      modePicker={{
        mode,
        disabled: conversionBusy,
        onModeChange: (next): void => void selectMode(next),
      }}
    />
  );
  if (children !== undefined) {
    const showActivity =
      host !== null ||
      (needsYou &&
        layout !== undefined &&
        hiddenChatTarget(layout, focused) !== undefined);
    const revealWork = (): void => {
      void revealBotWorkActivity(worktreeKey).catch(reportClientAppError);
    };
    const options: WorkspacePanelOptions = {
      ...(showActivity
        ? {
            activity: {
              shown: host !== null && activityOpen,
              toggle: host
                ? () =>
                    useActivityCardStore.getState().setCardShown(!activityOpen)
                : revealWork,
              controls: ACTIVITY_CARD_ELEMENT_ID,
              ...(needsYou ? { attention: BOT_WORK_COPY.needsYou } : {}),
            },
          }
        : {}),
      ...drawers,
    };
    return (
      <WorkspaceChrome.Provider
        value={{
          groupId: anchor,
          leadingGroupId:
            layout?.maximizedGroupId ??
            layout?.viewModel.groups.find((group) => !group.collapsed)?.groupId,
          leading,
          toggles: (
            <>
              {cowork && !showActivity && (
                <WorkspaceActionsPopover
                  key={worktreeKey}
                  worktreeId={worktreeId}
                  {...(needsYou ? { onOpenWork: revealWork } : {})}
                />
              )}
              <WorkspacePanelToggles {...options} />
              {cowork && layoutTools}
            </>
          ),
          layouts: cowork ? undefined : layouts,
        }}
      >
        {children}
      </WorkspaceChrome.Provider>
    );
  }
  return (
    <div className="electron-no-drag -mr-px inline-flex items-center">
      {toggles}
      {layoutTools}
    </div>
  );
}

function openWorkspaceTerminal(projectId: string, worktreeId: string): void {
  const worktreeKey = makeWorktreePanelKey(projectId, worktreeId);
  const location = ensureTerminalPanelVisible(worktreeKey);
  if (!location) return;
  requestTerminalSpawn({
    projectId,
    worktreeId,
    layoutKey: location.layoutKey,
    panelId: location.panelId,
    mode: 'ensure',
    requestedAt: Date.now(),
  });
}

export function TerminalActivityAction({
  projectId,
  worktreeId,
}: WorkspaceLayoutControlsProps): JSX.Element | null {
  const { terminalPty } = useScopeCapabilities({ projectId });
  if (
    terminalPty !== true ||
    pairedTaskBlocksCommand('open-terminal', projectId)
  )
    return null;
  return (
    <ActivityActionRow
      icon={<TerminalIcon />}
      label="Open terminal"
      onClick={() => openWorkspaceTerminal(projectId, worktreeId)}
    />
  );
}
