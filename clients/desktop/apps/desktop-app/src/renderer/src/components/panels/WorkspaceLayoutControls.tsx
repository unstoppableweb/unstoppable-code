import { useWorkspaceDrawers } from '@canopy/ui-app';
import {
  WorkspacePanelToggles,
  type WorkspacePanelOptions,
  ActivityActionRow,
  WorkspaceChrome,
  WorkspaceLayoutTools,
  type WorkspaceLayouts,
} from '@canopy/ui-shared/components';
import { DEFAULT_CHAT_GROUP_ID } from '@/lib/panels/panel-group-ids';
import { CollapsedTitlebarToggle } from '@/components/sidebar/CollapsedTitlebarToggle';
import {
  ACTIVITY_CARD_ELEMENT_ID,
  activityCardHost,
  useActivityCardStore,
  isActivityCardOpen,
} from '@/stores/activityCardStore';
import { TerminalIcon } from '@canopy/ui-shared/icons/AppIcons';
import { ActivityCardToggle } from '@/components/activity/ActivityCardControl';
import {
  captureLayoutTemplate,
  namedLayoutsFor,
} from '@/lib/panels/default-layout-save';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import { pairedTaskBlocksCommand } from '@/lib/panels/paired-computer-support';
import {
  DEFAULT_EXTRAS_GROUP_ID,
  DEFAULT_TERMINAL_GROUP_ID,
} from '@/lib/panels/panel-group-ids';
import { panelSurfaceForWorktreeKey } from '@/lib/panels/panel-surface';
import {
  ensureTerminalPanelVisible,
  requestRevealedTerminalPanelSpawn,
} from '@/lib/panels/terminal-panel-activation';
import { setWorkspacePanelLayoutMode } from '@/lib/panels/workspace-layout-mode-actions';
import { emitPreferencesUpdated } from '@/lib/preferences-events';
import { requestTerminalSpawn } from '@/lib/terminalSpawnRequests';
import { useGitHubStore } from '@/stores/githubStore';
import {
  makeWorktreePanelKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import { useTerminalDrawerAttentionStore } from '@/stores/terminalDrawerAttentionStore';
import { useWorkspaceLayoutModeStore } from '@/stores/workspaceLayoutModeStore';
import { TitlebarIconButton } from '@canopy/ui-shared';
import {
  BottombarHiddenBottomWideIcon,
  SidebarHiddenRightWideIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  useCallback,
  useEffect,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { useShallow } from 'zustand/react/shallow';

interface WorkspaceLayoutControlsProps {
  /** Native window controls reserve a different corner in the Orchestrator. */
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
  // The drawer's toggle starts a terminal, which a scope without one hides,
  // as does a paired task whose computer is offline (CAN-7779).
  const { terminalPty } = useScopeCapabilities({ projectId });
  const opensTerminal =
    terminalPty === true &&
    !pairedTaskBlocksCommand('open-terminal', projectId);
  const [conversionBusy, setConversionBusy] = useState(false);
  const focused = useActivityCardStore(
    (state) => state.focusedChatPanels[worktreeKey],
  );
  const activityOpen = useActivityCardStore((state) =>
    isActivityCardOpen(state, worktreeKey),
  );
  const host = activityCardHost(layout, focused);
  const groups = layout?.groups ?? {};
  const root =
    groups[DEFAULT_CHAT_GROUP_ID] && !groups[DEFAULT_CHAT_GROUP_ID].collapsed
      ? DEFAULT_CHAT_GROUP_ID
      : Object.keys(groups).find(
          (id) =>
            !groups[id]?.collapsed &&
            groups[id]?.tabs.some((tab) => tab.kind === 'chat'),
        );
  const anchor =
    layout?.maximizedGroupId ??
    host?.groupId ??
    root ??
    layout?.activeGroupId ??
    DEFAULT_CHAT_GROUP_ID;
  const terminalId =
    Object.keys(groups).find(
      (id) =>
        id !== anchor &&
        groups[id]?.tabs.some((tab) => tab.kind === 'terminal'),
    ) ?? DEFAULT_TERMINAL_GROUP_ID;
  const terminal = groups[terminalId];
  const terminalHasTab = terminal?.tabs.some((tab) => tab.kind === 'terminal');
  const sideId = groups[DEFAULT_EXTRAS_GROUP_ID]
    ? DEFAULT_EXTRAS_GROUP_ID
    : (Object.keys(groups).find(
        (id) =>
          id !== anchor &&
          id !== terminalId &&
          groups[id]?.tabs.some(
            (tab) => tab.kind === 'file-explorer' || tab.kind === 'file-diff',
          ),
      ) ?? DEFAULT_EXTRAS_GROUP_ID);
  const sidePanel = groups[sideId];
  // Early access presses (and highlights) the toggle of each visible panel;
  // off keeps the original pressed-while-collapsed state and no highlight.

  // Early access is also the inset window layout (see App.tsx).

  const sidePanelVisible = sidePanel !== undefined && !sidePanel.collapsed;
  const terminalVisible =
    terminal !== undefined && terminalHasTab === true && !terminal.collapsed;
  useWorkspaceDrawers(
    worktreeKey,
    children !== undefined && !layout?.maximizedGroupId && root
      ? layout?.revision
      : undefined,
    sideId !== anchor ? sideId : undefined,
    opensTerminal && terminalHasTab && terminalId !== anchor
      ? terminalId
      : undefined,
  );
  // With the pressed highlight carrying the state, early access names each
  // toggle for its panel instead of the next action.
  const sidePanelLabel = 'Toggle side panel';
  const terminalLabel = 'Toggle bottom drawer';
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

  const reportFailure = useCallback(() => {
    useGitHubStore.getState().addToast("Couldn't switch layout mode", 'error');
  }, []);

  // Early access: the mode picked here is also what new worktrees start in
  // (Settings → Display → Project layout), so the last choice carries over.
  // A failed save keeps the worktree's switch; the setting just stays as it
  // was.
  const rememberDefaultMode = useCallback(
    (next: 'minimal' | 'advanced'): void => {
      void window.api
        .savePreferences({ workspaceDefaultLayoutMode: next })
        .then(emitPreferencesUpdated)
        .catch(() => {
          /* The default keeps its last saved value. */
        });
    },
    [],
  );

  const selectMode = useCallback(
    (next: 'minimal' | 'advanced'): void => {
      if (conversionBusy || next === mode) return;
      const settle = (changed: boolean): void => {
        if (changed) rememberDefaultMode(next);
        else reportFailure();
      };
      if (next === 'advanced') {
        void setWorkspacePanelLayoutMode(worktreeKey, 'advanced').then(settle);
        return;
      }
      setConversionBusy(true);
      void setWorkspacePanelLayoutMode(worktreeKey, 'minimal')
        .then(settle)
        .finally(() => setConversionBusy(false));
    },
    [conversionBusy, mode, rememberDefaultMode, reportFailure, worktreeKey],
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
    } else if (!collapsed && group.collapsed !== undefined) {
      store.expandGroup(worktreeKey, groupId);
      // Explicit toggle gesture: the minimal-mode Bottom Drawer button and
      // the advanced-mode group toggles. A no-op for non-terminal and
      // already-bound tabs.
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
      setGroupCollapsed(terminalId, !terminal.collapsed);
      return;
    }
    restoreMaximizedGroup();
    openWorkspaceTerminal(projectId, worktreeId);
  };

  const toggleSide = (): void => {
    if (sidePanel) {
      setGroupCollapsed(sideId, !sidePanel.collapsed);
      return;
    }
    restoreMaximizedGroup();
    const store = usePanelLayoutStore.getState();
    const created = store.splitGroup(worktreeKey, root ?? anchor, 'right', {
      kind: 'file-explorer',
      groupId: DEFAULT_EXTRAS_GROUP_ID,
    });
    if (created) {
      const current = store.layouts[worktreeKey];
      const view = current?.leafViews.get(created);
      if (current && view) {
        const { height } = current.grid.getViewSize(view);
        store.resizeGroup(worktreeKey, created, {
          width: Math.round(current.grid.width * 0.37),
          height,
        });
      }
      store.focusGroup(worktreeKey, root ?? anchor);
    }
  };

  if (
    children === undefined &&
    (modeEntry === undefined || modeEntry.status === 'loading')
  ) {
    return <div data-testid="workspace-layout-controls-loading" />;
  }

  // Early access puts the Side Panel toggle after the terminal toggle, at the
  // end nearest the Side Panel; off keeps the original order.
  const sidePanelToggle = (
    <TitlebarIconButton
      data-testid="workspace-layout-side-panel-toggle"
      icon={SidebarHiddenRightWideIcon}
      onClick={toggleSide}
      aria-label={sidePanelLabel}
      aria-pressed={sidePanelVisible}
      title={sidePanelLabel}
    />
  );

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
          {opensTerminal && (
            <TitlebarIconButton
              data-testid="workspace-layout-terminal-toggle"
              icon={BottombarHiddenBottomWideIcon}
              onClick={toggleTerminal}
              aria-label={terminalLabel}
              aria-pressed={terminalVisible}
              aria-description={terminalStatus}
              title={terminalStatus ?? terminalLabel}
            />
          )}
          {sidePanelToggle}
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
  if (children !== undefined) {
    const options: WorkspacePanelOptions = {
      ...(host
        ? {
            activity: {
              shown: activityOpen,
              toggle: () =>
                useActivityCardStore.getState().setCardShown(!activityOpen),
              controls: ACTIVITY_CARD_ELEMENT_ID,
            },
          }
        : {}),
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
    return (
      <WorkspaceChrome.Provider
        value={{
          groupId: anchor,
          leadingGroupId:
            layout?.maximizedGroupId ??
            layout?.viewModel.groups.find((group) => !group.collapsed)?.groupId,
          leading,
          toggles: <WorkspacePanelToggles {...options} />,
          layouts,
        }}
      >
        {children}
      </WorkspaceChrome.Provider>
    );
  }
  return (
    <div className="electron-no-drag -mr-px inline-flex items-center">
      {toggles}
      <WorkspaceLayoutTools
        key={worktreeKey}
        layouts={layouts}
        modePicker={{
          mode,
          disabled: conversionBusy,
          onModeChange: selectMode,
        }}
      />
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
