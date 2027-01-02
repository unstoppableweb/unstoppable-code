'use client';

import { useWorktreeActivity } from '@canopy/ui-app';
import { OverlayScrollArea } from '@canopy/ui-shared/components';
import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { buildImplementPlanMessage } from '@canopy/ui-shared/lib';

import { useGuestGate } from '@/components/guest-gate';
import { workspaceFilesSurfaceEnabled } from '@/lib/cloud-client/cloud-workspace-files';
import { RemoteControlWorkspaceFilesSection } from './remote-control-workspace-files-section';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  isActivitySectionVisibleForTarget,
  useActivityStore,
  useOptionalCanopyClient,
  useWorkspaceCapabilities,
  type ActivitySectionId,
} from '@canopy/app-state';
import {
  ActivityPanel,
  activityPanelHasContent,
  type ActivityPanelExtraSection,
  type BackgroundTasksSectionHostModel,
  type ActivityPanelHostActions,
  type ActivityPanelSectionOverride,
  type ActivitySectionPresenceInput,
} from '@canopy/ui-app';
import { RemoteControlPipelineRunsSection } from './remote-control-pipeline-runs-section';
import { RemoteControlPlanPipelineDialog } from './RemoteControlPlanPipelineDialog';
import type { SyncedInventoryPause } from '@/lib/desktop-inventory/synced-inventory-client';
import {
  CoworkMcpServersEmptyCard,
  CoworkMcpServersManageButton,
  CoworkMcpServersSection,
  coworkMcpServersCardHasContent,
} from './activity/CoworkMcpServersSection';
import { CoworkManageMcpServersDialog } from './activity/CoworkManageMcpServersDialog';
import {
  coworkMcpServersSubtitle,
  selectedCoworkPluginSelections,
  useCoworkMcpAutoStart,
  useCoworkMcpServers,
  useCoworkMcpServersPresence,
} from './activity/use-cowork-mcp-servers';
import {
  getPanelLayoutViewModel,
  usePanelLayoutStore,
} from '@canopy/ui-app/panel-layout-store';
import { ActivitySectionBody } from '@canopy/ui-app/activity-section-body';
import { HeaderActionButton } from '@canopy/ui-shared/components';
import {
  AttachmentIcon,
  PlusMediumIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import type { SessionViewModel } from '@canopy/app-core';
import type {
  RemoteControlCodeViewerSelection,
  RemoteControlHookDescriptor,
  RemoteControlHookRunProjection,
  RemoteControlPlan,
  RemoteControlScriptDescriptor,
  RemoteControlScriptRunProjection,
} from '@canopy/protocol/remote-control/shell';
import {
  cloudChatAttachmentRelativePath,
  cloudWorkspaceFilesRootId,
  cloudWorkspaceFileRelativePath,
  cloudChatAttachmentsFileRootId,
} from '@canopy/protocol/cloud-session';
import {
  useCloudAttachmentCountSubtitle,
  useCloudAttachmentsResolved,
  useEnsureCloudAttachmentCount,
} from './remote-control-cloud-attachments-count';
import { RemoteControlCloudAttachmentsSection } from './remote-control-cloud-attachments-section';
import { renderRemoteControlFilesStatus } from './remote-control-files-status';
import { useRemoteControlFileTree } from './use-remote-control-file-tree';
import { useBrandOptional } from '@/components/brand-provider';
import {
  remoteControlPanelWorktreeKey,
  readRemoteControlActivityAutoCollapse,
  writeRemoteControlActivityAutoCollapse,
  type RemoteControlPanelLayoutScope,
} from './panels/panel-layout-persistence';
import type { RemoteControlPanelProps } from './remote-control-panel-stub';
import type { RemoteControlSidebarTarget } from './remote-control-target-types';
import type {
  RemoteControlPipelineDescriptorEntity,
  RemoteControlSessionShellState,
} from './remote-control-types';
import { alignShellToSessionViewModel } from '@/lib/canopy-client/shell-view-model';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import { useCloudChangedFilesRequest } from './use-cloud-changed-files-request';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import { cloudCapabilityCatalogWorkspaceId } from '@/lib/cloud-client/cloud-capability-catalog';
import { useCloudBackgroundTaskActions } from '@/lib/cloud-client/agent-tasks/use-cloud-task-stops';
import { useCloudChatsBackgroundTasks } from '@/lib/cloud-client/agent-tasks/use-cloud-background-tasks';

function catalogWorkspaceScope(workspaceLocalId: string): {
  readonly workspaceId?: string;
} {
  const workspaceId = cloudCapabilityCatalogWorkspaceId(workspaceLocalId);
  return workspaceId === undefined ? {} : { workspaceId };
}

const EMPTY_SYNCED_PIPELINES: readonly RemoteControlPipelineDescriptorEntity[] =
  [];

export interface RemoteControlSharedActivityPanelProps {
  readonly scriptsReviewAction?: ReactNode;
  readonly state: RemoteControlSessionShellState;
  readonly target: Extract<RemoteControlSidebarTarget, { kind: 'worktree' }>;
  readonly commandsDisabled: boolean;
  readonly selectedChatId?: string;
  readonly onSendCommand: NonNullable<RemoteControlPanelProps['onSendCommand']>;
  readonly onOpenCode: (selection: RemoteControlCodeViewerSelection) => void;
  readonly hydrating?: boolean;
  readonly chatAttachmentsEnabled?: boolean;
  readonly variant?: 'rail' | 'drawer' | 'grid';
  readonly panelId?: string;
  readonly sessionId?: string;
  readonly pipelineControlEnabled?: boolean;
  readonly syncedPipelines?: readonly RemoteControlPipelineDescriptorEntity[];
  readonly syncPause?: SyncedInventoryPause | null;
}

function useCloudWorktreeBackgroundTasksSection(
  state: RemoteControlSessionShellState,
  target: Extract<RemoteControlSidebarTarget, { kind: 'worktree' }> | null,
): BackgroundTasksSectionHostModel | undefined {
  const chatIds = useMemo(
    () =>
      target === null || !isCloudLocalId(target.workspaceLocalId)
        ? []
        : state.chatSummaries.flatMap((summary) =>
            summary.scope === 'worktree' &&
            summary.worktreeLocalId === target.worktreeLocalId
              ? [summary.chatId]
              : [],
          ),
    [state.chatSummaries, target],
  );
  const tasks = useCloudChatsBackgroundTasks(chatIds);
  const actions = useCloudBackgroundTaskActions(
    target === null
      ? null
      : {
          projectId: target.workspaceLocalId,
          worktreeId: target.worktreeLocalId,
        },
  );
  return useMemo(
    () => (tasks.length === 0 ? undefined : { tasks, actions }),
    [actions, tasks],
  );
}

export interface RemoteControlActivityRailPresence {
  readonly hasContent: boolean;
  readonly resolved: boolean;
}

export function useRemoteControlActivityRailPresence({
  state,
  projectedState,
  target,
  selectedChatId,
  sessionId,
  hydrating = false,
  chatAttachmentsEnabled = false,
  activitySectionIds,
  taskSummary,
  resolveAttachments = false,
  includeFilesTab = false,
}: {
  readonly state: RemoteControlSessionShellState;
  readonly projectedState?: SessionViewModel;
  readonly target: Extract<
    RemoteControlSidebarTarget,
    { kind: 'worktree' }
  > | null;
  readonly selectedChatId?: string;
  readonly sessionId?: string;
  readonly hydrating?: boolean;
  readonly chatAttachmentsEnabled?: boolean;
  readonly activitySectionIds?: readonly string[];
  readonly taskSummary?: boolean;
  readonly resolveAttachments?: boolean;
  readonly includeFilesTab?: boolean;
}): RemoteControlActivityRailPresence {
  const { isGuest } = useGuestGate();
  const attachmentCountSubtitle =
    useCloudAttachmentCountSubtitle(selectedChatId);
  const attachmentsResolved = useCloudAttachmentsResolved(selectedChatId);
  const backgroundTasksSection = useCloudWorktreeBackgroundTasksSection(
    state,
    target,
  );
  useEnsureCloudAttachmentCount(
    selectedChatId,
    resolveAttachments && chatAttachmentsEnabled && target !== null,
  );
  const cloudMcpScope =
    target !== null && isCloudLocalId(target.workspaceLocalId);
  const mcpServers = useCoworkMcpServersPresence({
    enabled: cloudMcpScope,
    ...(sessionId === undefined ? {} : { scope: sessionId }),
    ...(target === null ? {} : catalogWorkspaceScope(target.workspaceLocalId)),
    selections:
      target === null
        ? undefined
        : selectedCoworkPluginSelections(
            state,
            target.worktreeLocalId,
            selectedChatId,
          ),
  });
  const snapshot = useMemo(
    () =>
      target === null
        ? null
        : (projectedState ?? alignShellToSessionViewModel(state)),
    [projectedState, state, target],
  );
  const hasContent = useMemo(() => {
    if (target === null || snapshot === null) return false;
    const workspaceType = snapshot.workspaces.find(
      (workspace) => workspace.localId === target.workspaceLocalId,
    )?.type;
    if (
      workspaceFilesSurfaceEnabled() &&
      isCloudLocalId(target.workspaceLocalId) &&
      isActivitySectionVisibleForTarget('workspace-files', workspaceType, {
        activitySectionIds,
      })
    )
      return true;
    if (includeFilesTab) {
      if (workspaceType === 'single-repo' || workspaceType === 'multi-repo') {
        return true;
      }
    }
    const input: ActivitySectionPresenceInput = {
      snapshot,
      workspaceLocalId: target.workspaceLocalId,
      worktreeLocalId: target.worktreeLocalId,
      selectedChatId,
      activitySectionIds,
      taskSummary,
      hydrating,
      showTerminals: !cloudMcpScope,
      ...(backgroundTasksSection === undefined
        ? {}
        : { backgroundTasksSection }),
      ...(cloudMcpScope
        ? {
            sectionOverrides: {
              'mcp-servers': { hasContent: mcpServers.hasContent },
              terminals: { hidden: true },
            },
          }
        : {}),
      extraSections: chatAttachmentsEnabled
        ? [
            {
              key: 'attachments',
              title: 'Attachments',
              hasContent: isGuest
                ? !includeFilesTab
                : attachmentCountSubtitle !== undefined,
              hasAction: true,
              body: null,
            },
          ]
        : [],
    };
    return activityPanelHasContent(input);
  }, [
    activitySectionIds,
    taskSummary,
    isGuest,
    attachmentCountSubtitle,
    backgroundTasksSection,
    chatAttachmentsEnabled,
    cloudMcpScope,
    hydrating,
    includeFilesTab,
    mcpServers.hasContent,
    selectedChatId,
    snapshot,
    target,
  ]);
  return {
    hasContent,
    resolved:
      target !== null &&
      !hydrating &&
      (!chatAttachmentsEnabled || attachmentsResolved) &&
      (!cloudMcpScope || mcpServers.resolved),
  };
}

export interface RemoteControlActivityCardBodyProps extends Omit<
  RemoteControlSharedActivityPanelProps,
  'variant'
> {
  readonly sectionId: ActivitySectionId;
}

function usePlanPipelineDialog(args: {
  state: RemoteControlSessionShellState;
  target: WorktreeTarget;
  onSendCommand: SendCommand;
  enabled: boolean;
  syncedPipelines: readonly RemoteControlPipelineDescriptorEntity[];
  syncPause: SyncedInventoryPause | null;
}): {
  onRunPlanPipeline?: (plan: RemoteControlPlan) => void;
  dialog: JSX.Element | null;
} {
  const { state, target, onSendCommand, enabled, syncedPipelines, syncPause } =
    args;
  const [planForPipeline, setPlanForPipeline] =
    useState<RemoteControlPlan | null>(null);
  if (!enabled) return { dialog: null };
  return {
    onRunPlanPipeline: (plan): void => setPlanForPipeline(plan),
    dialog: planForPipeline ? (
      <RemoteControlPlanPipelineDialog
        state={state}
        plan={planForPipeline}
        workspaceLocalId={target.workspaceLocalId}
        worktreeLocalId={target.worktreeLocalId}
        onSendCommand={onSendCommand}
        syncedPipelines={syncedPipelines}
        syncPause={syncPause}
        onClose={(): void => setPlanForPipeline(null)}
      />
    ) : null,
  };
}

export function RemoteControlActivityCardBody({
  state,
  target,
  commandsDisabled,
  selectedChatId,
  onSendCommand,
  onOpenCode,
  hydrating = false,
  pipelineControlEnabled = false,
  syncedPipelines = EMPTY_SYNCED_PIPELINES,
  syncPause = null,
  sessionId,
  sectionId,
}: RemoteControlActivityCardBodyProps): JSX.Element | null {
  const hydrate = useActivityStore((activity) => activity.hydrate);
  useEffect(
    () => hydrate(alignShellToSessionViewModel(state)),
    [hydrate, state],
  );
  const backgroundTasksSection = useCloudWorktreeBackgroundTasksSection(
    state,
    target,
  );
  useCloudChangedFilesRequest({
    target,
    ...(selectedChatId === undefined ? {} : { selectedChatId }),
    enabled: sectionId === 'changed-files',
    onSendCommand,
  });
  const planPipeline = usePlanPipelineDialog({
    state,
    target,
    onSendCommand,
    enabled: !commandsDisabled,
    syncedPipelines,
    syncPause,
  });
  const cloudScope = isCloudLocalId(target.workspaceLocalId);
  const [mcpManageOpen, setMcpManageOpen] = useState(false);
  const mcpServers = useCoworkMcpServers({
    enabled: cloudScope && sectionId === 'mcp-servers',
    ...(sessionId === undefined ? {} : { scope: sessionId }),
    ...catalogWorkspaceScope(target.workspaceLocalId),
    selections: selectedCoworkPluginSelections(
      state,
      target.worktreeLocalId,
      selectedChatId,
    ),
  });
  useCoworkMcpAutoStart(
    mcpServers,
    cloudScope && sectionId === 'mcp-servers' && !commandsDisabled,
  );
  const onRunPlanPipeline = planPipeline.onRunPlanPipeline;
  const onGetPlan = useGetPairedPlan(target);
  const hostActions = useMemo<ActivityPanelHostActions>(() => {
    if (commandsDisabled) {
      return { onOpenCode };
    }
    return {
      onOpenCode,
      onRefreshSummary: (): void => refreshSummary(target, onSendCommand),
      onRunScript: (script): Promise<void> =>
        runScript(script, target, onSendCommand),
      onCancelScript: (run): Promise<void> =>
        cancelScript(run, target, onSendCommand),
      onRunHook: (hook): void => runHook(hook, target, onSendCommand),
      onCancelHook: (run): void => cancelHook(run, target, onSendCommand),
      onToggleHookPause: (hook): void =>
        toggleHookPause(hook, target, onSendCommand),
      onToggleAllHooksPause: (paused): void =>
        toggleAllHooksPause(paused, target, onSendCommand),
      ...(onGetPlan ? { onGetPlan } : {}),
      onImplementPlan: (plan): void => {
        void implementPlan(plan, target, onSendCommand).catch(
          (): void => undefined,
        );
      },
      ...(onRunPlanPipeline ? { onRunPlanPipeline } : {}),
    };
  }, [
    commandsDisabled,
    onGetPlan,
    onOpenCode,
    onRunPlanPipeline,
    onSendCommand,
    target,
  ]);

  if (cloudScope && sectionId === 'terminals') return null;

  if (
    sectionId === 'pipeline-runs' &&
    pipelineControlEnabled &&
    !commandsDisabled
  ) {
    return (
      <RemoteControlPipelineRunsSection
        state={state}
        workspaceLocalId={target.workspaceLocalId}
        worktreeLocalId={target.worktreeLocalId}
        onSendCommand={onSendCommand}
      />
    );
  }
  if (sectionId === 'mcp-servers' && cloudScope) {
    return (
      <>
        <CoworkMcpServersSection
          model={mcpServers}
          onManage={(): void => setMcpManageOpen(true)}
        />
        {mcpManageOpen && (
          <CoworkManageMcpServersDialog
            model={mcpServers}
            onClose={(): void => setMcpManageOpen(false)}
          />
        )}
      </>
    );
  }

  return (
    <>
      <ActivitySectionBody
        sectionId={sectionId}
        workspaceLocalId={target.workspaceLocalId}
        worktreeLocalId={target.worktreeLocalId}
        {...(backgroundTasksSection === undefined
          ? {}
          : { backgroundTasksSection })}
        hydrating={hydrating}
        hostActions={hostActions}
        showTerminals={!cloudScope}
      />
      {planPipeline.dialog}
    </>
  );
}

export { buildRemoteControlFileRootsStateRequest } from './use-remote-control-file-tree';

function activityGroup(
  worktreeKey: string,
  panelId: string,
): {
  readonly groupId: string;
  readonly alreadyCollapsed: boolean;
  readonly sharesGroup: boolean;
} | null {
  const layout = getPanelLayoutViewModel(worktreeKey);
  for (const group of layout?.groups ?? []) {
    if (!group.tabs.some((tab) => tab.panelId === panelId)) continue;
    return {
      groupId: group.groupId,
      alreadyCollapsed: group.collapsed !== undefined,
      sharesGroup: group.tabs.length !== 1,
    };
  }
  return null;
}

function collapsibleActivityGroup(
  worktreeKey: string,
  panelId: string,
): { readonly groupId: string; readonly alreadyCollapsed: boolean } | null {
  const group = activityGroup(worktreeKey, panelId);
  if (group === null || group.sharesGroup) return null;
  return { groupId: group.groupId, alreadyCollapsed: group.alreadyCollapsed };
}

function useActivityRailAutoCollapse({
  enabled,
  presence,
  panelId,
  sessionId,
  workspaceLocalId,
  worktreeLocalId,
}: {
  readonly enabled: boolean;
  readonly presence: RemoteControlActivityRailPresence;
  readonly panelId?: string;
  readonly sessionId?: string;
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
}): void {
  const { hasContent, resolved } = presence;
  const worktreeKey =
    sessionId === undefined
      ? null
      : remoteControlPanelWorktreeKey({
          sessionId,
          workspaceLocalId,
          worktreeLocalId,
        });
  const layoutRevision = usePanelLayoutStore((store) =>
    worktreeKey === null ? -1 : (store.layouts[worktreeKey]?.revision ?? -1),
  );
  const layoutSizeRevision = usePanelLayoutStore((store) =>
    worktreeKey === null ? -1 : (store.layoutSizeRevisions[worktreeKey] ?? -1),
  );
  const releasedScopeRef = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled || panelId === undefined || sessionId === undefined) return;
    const scope: RemoteControlPanelLayoutScope = {
      sessionId,
      workspaceLocalId,
      worktreeLocalId,
    };
    const key = remoteControlPanelWorktreeKey(scope);
    if (hasContent && releasedScopeRef.current === key) return;
    const decision = readRemoteControlActivityAutoCollapse(scope);
    if (hasContent) {
      if (decision !== 'auto') {
        releasedScopeRef.current = key;
        return;
      }
      const collapsedGroup = activityGroup(key, panelId);
      if (collapsedGroup === null) return;
      if (!collapsedGroup.alreadyCollapsed) {
        writeRemoteControlActivityAutoCollapse(scope, 'manual');
        releasedScopeRef.current = null;
        return;
      }
      if (
        usePanelLayoutStore
          .getState()
          .expandGroup(key, collapsedGroup.groupId, { focus: false })
      ) {
        writeRemoteControlActivityAutoCollapse(scope, 'none');
        releasedScopeRef.current = key;
      }
      return;
    }
    releasedScopeRef.current = null;
    if (!resolved) return;
    if (decision !== 'none') return;
    const group = collapsibleActivityGroup(key, panelId);
    if (group === null) return;
    if (group.alreadyCollapsed) {
      writeRemoteControlActivityAutoCollapse(scope, 'manual');
      return;
    }
    if (usePanelLayoutStore.getState().collapseGroup(key, group.groupId)) {
      writeRemoteControlActivityAutoCollapse(scope, 'auto');
    }
  }, [
    enabled,
    hasContent,
    layoutRevision,
    layoutSizeRevision,
    panelId,
    resolved,
    sessionId,
    workspaceLocalId,
    worktreeLocalId,
  ]);
}

export function RemoteControlSharedActivityPanel({
  state,
  target,
  commandsDisabled,
  selectedChatId,
  onSendCommand,
  onOpenCode,
  hydrating = false,
  chatAttachmentsEnabled = false,
  pipelineControlEnabled = false,
  syncedPipelines = EMPTY_SYNCED_PIPELINES,
  syncPause = null,
  variant = 'rail',
  panelId,
  sessionId,
  scriptsReviewAction,
}: RemoteControlSharedActivityPanelProps): JSX.Element {
  const guestGate = useGuestGate();
  const { isGuest } = guestGate;
  const hydrate = useActivityStore((activity) => activity.hydrate);
  const snapshot = useActivityStore((activity) => activity.snapshot);
  const { activitySectionIds, taskSummary } = useWorkspaceCapabilities(
    target.workspaceLocalId,
  );
  const projectedState = useMemo(
    () => alignShellToSessionViewModel(state),
    [state],
  );
  const [activeTab, setActiveTab] = useState<'activity' | 'files'>('activity');
  const brand = useBrandOptional();
  const fileTree = useRemoteControlFileTree({
    enabled: activeTab === 'files',
    state,
    target,
    commandsDisabled,
    onSendCommand,
    selectedChatId,
  });
  const { cacheKey: fileTreeCacheKey, entries: fileTreeEntries } = fileTree;
  const hydratedState = useMemo(
    () => ({
      ...projectedState,
      fileTree:
        fileTreeCacheKey === undefined || fileTreeEntries === undefined
          ? {}
          : { [fileTreeCacheKey]: [...fileTreeEntries] },
    }),
    [fileTreeCacheKey, fileTreeEntries, projectedState],
  );
  useEffect(() => hydrate(hydratedState), [hydrate, hydratedState]);
  useCloudChangedFilesRequest({
    target,
    ...(selectedChatId === undefined ? {} : { selectedChatId }),
    enabled:
      (variant === 'grid' || activeTab === 'activity') &&
      activitySectionIds?.includes('changed-files') === true,
    onSendCommand,
  });
  const attachmentsUploadTriggerRef = useRef<(() => void) | null>(null);
  const workspaceUploadTriggerRef = useRef<(() => void) | null>(null);
  const [workspaceFilesCount, setWorkspaceFilesCount] = useState<
    number | undefined
  >(undefined);
  const attachmentCountSubtitle =
    useCloudAttachmentCountSubtitle(selectedChatId);
  const backgroundTasksSection = useCloudWorktreeBackgroundTasksSection(
    state,
    target,
  );
  const workspace = useWorktreeActivity(target.worktreeLocalId);
  const card = variant === 'grid' && workspace !== null;
  const presence = useRemoteControlActivityRailPresence({
    state,
    projectedState,
    target: variant === 'grid' ? target : null,
    selectedChatId,
    ...(sessionId === undefined ? {} : { sessionId }),
    hydrating,
    chatAttachmentsEnabled,
    activitySectionIds,
    taskSummary,
  });
  useActivityRailAutoCollapse({
    enabled: variant === 'grid' && !card,
    presence,
    ...(panelId === undefined ? {} : { panelId }),
    ...(sessionId === undefined ? {} : { sessionId }),
    workspaceLocalId: target.workspaceLocalId,
    worktreeLocalId: target.worktreeLocalId,
  });

  const handleTabChange = (nextTab: 'activity' | 'files'): void => {
    if (nextTab === activeTab) return;
    setActiveTab(nextTab);
  };

  const planPipeline = usePlanPipelineDialog({
    state,
    target,
    onSendCommand,
    enabled: !commandsDisabled,
    syncedPipelines,
    syncPause,
  });
  const cloudScope = isCloudLocalId(target.workspaceLocalId);
  const [mcpManageOpen, setMcpManageOpen] = useState(false);
  const mcpServers = useCoworkMcpServers({
    enabled: cloudScope,
    ...(sessionId === undefined ? {} : { scope: sessionId }),
    ...catalogWorkspaceScope(target.workspaceLocalId),
    selections: selectedCoworkPluginSelections(
      state,
      target.worktreeLocalId,
      selectedChatId,
    ),
  });
  useCoworkMcpAutoStart(mcpServers, cloudScope && !commandsDisabled);
  const onGetPlan = useGetPairedPlan(target);
  const hostActions: ActivityPanelHostActions = commandsDisabled
    ? {
        onOpenCode,
      }
    : {
        onOpenCode,
        onRefreshSummary: (): void => refreshSummary(target, onSendCommand),
        onRunScript: (script): Promise<void> =>
          runScript(script, target, onSendCommand),
        onCancelScript: (run): Promise<void> =>
          cancelScript(run, target, onSendCommand),
        onRunHook: (hook): void => runHook(hook, target, onSendCommand),
        onCancelHook: (run): void => cancelHook(run, target, onSendCommand),
        onToggleHookPause: (hook): void =>
          toggleHookPause(hook, target, onSendCommand),
        onToggleAllHooksPause: (paused): void =>
          toggleAllHooksPause(paused, target, onSendCommand),
        onReviewChanges: (): void => {
          const changedFiles = snapshot?.changedFiles[target.worktreeLocalId];
          const first =
            [...(changedFiles?.uncommitted ?? [])].sort((a, b) =>
              a.filePath.localeCompare(b.filePath),
            )[0] ??
            [...(changedFiles?.committed ?? [])].sort((a, b) =>
              a.filePath.localeCompare(b.filePath),
            )[0];
          if (!first) return;
          const source = changedFiles?.uncommitted.includes(first)
            ? 'uncommitted'
            : 'committed';
          onOpenCode({
            kind: 'diff',
            title: first.filePath,
            request: {
              workspaceId: target.workspaceLocalId,
              worktreeId: target.worktreeLocalId,
              path: first.filePath,
              source,
              ...(first.repoId ? { repoId: first.repoId } : {}),
            },
          });
        },
        ...(onGetPlan ? { onGetPlan } : {}),
        onImplementPlan: (plan): void => {
          void sendPlan(plan, target, onSendCommand)
            .then(() => approvePlan(plan, target, onSendCommand))
            .catch((): void => undefined);
        },
        ...(planPipeline.onRunPlanPipeline
          ? { onRunPlanPipeline: planPipeline.onRunPlanPipeline }
          : {}),
        onSelectFileRoot: fileTree.onSelectFileRoot,
        onListDirectory: fileTree.onListDirectory,
      };

  const attachmentChatId =
    selectedChatId !== undefined && isCloudLocalId(selectedChatId)
      ? cloudExternalIdOf(selectedChatId)
      : null;
  const canAddAttachments = attachmentChatId !== null;
  const attachmentSections: readonly ActivityPanelExtraSection[] =
    chatAttachmentsEnabled
      ? [
          {
            key: 'attachments',
            title: 'Attachments',
            subtitle: isGuest ? undefined : attachmentCountSubtitle,
            icon: <AttachmentIcon />,
            dataTestId: 'remote-control-cloud-attachments-section',
            hasContent: isGuest || attachmentCountSubtitle !== undefined,
            hasAction: true,
            keepBodyMountedWhenCollapsed: true,
            headerAction: (
              <HeaderActionButton
                iconOnly
                aria-label="Add attachments"
                data-testid="remote-control-cloud-attachments-header-add"
                disabled={!isGuest && !canAddAttachments}
                onClick={(event): void => {
                  event.stopPropagation();
                  if (guestGate.interceptAttachment()) return;
                  attachmentsUploadTriggerRef.current?.();
                }}
              >
                <PlusMediumIcon />
              </HeaderActionButton>
            ),
            body: (
              <RemoteControlCloudAttachmentsSection
                chatId={selectedChatId}
                uploadTriggerRef={attachmentsUploadTriggerRef}
                {...(attachmentChatId !== null
                  ? {
                      onOpenPreview: (row): void => {
                        onOpenCode({
                          kind: 'file',
                          title: row.filename,
                          mediaType: row.mediaType,
                          request: {
                            projectId: target.workspaceLocalId,
                            worktreeId: target.worktreeLocalId,
                            fileRootLocalId: cloudChatAttachmentsFileRootId(
                              target.worktreeLocalId,
                              attachmentChatId,
                            ),
                            relativePath: cloudChatAttachmentRelativePath(
                              row.attachmentId,
                              row.filename,
                            ),
                          },
                        });
                      },
                    }
                  : {})}
              />
            ),
          },
        ]
      : [];

  const pipelineRunsOverride: ActivityPanelSectionOverride | undefined =
    pipelineControlEnabled && !commandsDisabled
      ? {
          body: (): JSX.Element => (
            <RemoteControlPipelineRunsSection
              state={state}
              workspaceLocalId={target.workspaceLocalId}
              worktreeLocalId={target.worktreeLocalId}
              onSendCommand={onSendCommand}
            />
          ),
        }
      : undefined;
  const mcpCardHasContent = coworkMcpServersCardHasContent(mcpServers);
  const mcpCanManage = mcpServers.servers.length > 0;
  const openMcpManage = (): void => setMcpManageOpen(true);
  const mcpServersOverride: ActivityPanelSectionOverride | undefined =
    cloudScope
      ? {
          body: (): JSX.Element =>
            mcpCanManage && !mcpCardHasContent ? (
              <CoworkMcpServersEmptyCard onManage={openMcpManage} />
            ) : (
              <CoworkMcpServersSection model={mcpServers} />
            ),
          subtitle: coworkMcpServersSubtitle(mcpServers),
          collapsedIconColor: mcpServers.enabledCount > 0 ? 'blue' : 'muted',
          hasContent: mcpCardHasContent,
          hasAction: mcpCanManage,
          actionCard: mcpCanManage && !mcpCardHasContent,
          headerAction: mcpCanManage ? (
            <CoworkMcpServersManageButton onManage={openMcpManage} />
          ) : null,
        }
      : undefined;
  const sectionOverrides:
    | Readonly<Record<string, ActivityPanelSectionOverride | undefined>>
    | undefined =
    pipelineRunsOverride === undefined &&
    mcpServersOverride === undefined &&
    scriptsReviewAction == null
      ? undefined
      : {
          ...(pipelineRunsOverride === undefined
            ? {}
            : { 'pipeline-runs': pipelineRunsOverride }),
          ...(mcpServersOverride === undefined
            ? {}
            : { 'mcp-servers': mcpServersOverride }),
          ...(cloudScope ? { terminals: { hidden: true } } : {}),
          ...(scriptsReviewAction == null
            ? {}
            : {
                scripts: { headerAction: scriptsReviewAction, hasAction: true },
              }),
        };

  const extraSections: readonly ActivityPanelExtraSection[] =
    workspaceFilesSurfaceEnabled() &&
    isCloudLocalId(target.workspaceLocalId) &&
    !commandsDisabled
      ? [
          ...attachmentSections,
          {
            key: 'workspace-files',
            title: 'Workspace files',
            subtitle:
              isGuest || workspaceFilesCount === undefined
                ? undefined
                : `${workspaceFilesCount} ${workspaceFilesCount === 1 ? 'file' : 'files'}`,
            icon: <AttachmentIcon />,
            dataTestId: 'remote-control-workspace-files-section',
            hasContent: isGuest || (workspaceFilesCount ?? 0) > 0,
            hasAction: !isGuest,
            keepBodyMountedWhenCollapsed: true,
            headerAction: !isGuest ? (
              <HeaderActionButton
                iconOnly
                aria-label="Add workspace file"
                data-testid="workspace-files-header-add"
                onClick={(event): void => {
                  event.stopPropagation();
                  workspaceUploadTriggerRef.current?.();
                }}
              >
                <PlusMediumIcon />
              </HeaderActionButton>
            ) : undefined,
            body: (
              <RemoteControlWorkspaceFilesSection
                workspaceLocalId={target.workspaceLocalId}
                worktreeLocalId={target.worktreeLocalId}
                selectedChatId={selectedChatId}
                chatSummaries={state.chatSummaries}
                uploadTriggerRef={workspaceUploadTriggerRef}
                onCountChange={setWorkspaceFilesCount}
                onOpenPreview={(row): void => {
                  onOpenCode({
                    kind: 'file',
                    title: row.name,
                    mediaType: row.version.mediaType,
                    request: {
                      projectId: target.workspaceLocalId,
                      worktreeId: target.worktreeLocalId,
                      fileRootLocalId: cloudWorkspaceFilesRootId(
                        target.worktreeLocalId,
                        target.workspaceLocalId,
                      ),
                      relativePath: cloudWorkspaceFileRelativePath(
                        row.id,
                        row.version.id,
                        row.name,
                      ),
                    },
                  });
                }}
              />
            ),
          },
        ]
      : attachmentSections;

  const fillsHost = variant === 'drawer' || variant === 'grid';
  const filesStatus = renderRemoteControlFilesStatus(fileTree);
  const paneWidth = fillsHost ? undefined : 'var(--activity-panel-width, 28%)';
  const panel = (
    <ActivityPanel
      layout={card ? 'card' : 'stack'}
      workspaceLocalId={target.workspaceLocalId}
      worktreeLocalId={target.worktreeLocalId}
      selectedChatId={selectedChatId}
      fileTreeRootKey={fileTree.cacheKey}
      fileRootLocalId={fileTree.fileRootLocalId}
      fileRoots={fileTree.fileRoots}
      activeFileRootLocalId={fileTree.activeRootLocalId}
      appManagedFileRootsLabel={brand?.displayName}
      {...(brand?.displayName === undefined
        ? {}
        : { reviewApprovalBrandName: brand.displayName })}
      fileTreeDir={fileTree.relativeDir}
      filesEmptyState={filesStatus.emptyState}
      filesStatusBar={filesStatus.statusBar}
      filesNotice={filesStatus.notice}
      filesDownloadNotice={fileTree.downloadNotice ?? undefined}
      {...(cloudScope || commandsDisabled
        ? {}
        : {
            onFilesReload: fileTree.onReload,
            filesReloading: fileTree.reloading,
          })}
      extraSections={extraSections}
      {...(sectionOverrides === undefined ? {} : { sectionOverrides })}
      {...(backgroundTasksSection === undefined
        ? {}
        : { backgroundTasksSection })}
      onDownloadFile={fileTree.onDownloadFile}
      {...(fileTree.downloadError === null
        ? {}
        : { downloadError: fileTree.downloadError })}
      hydrating={hydrating}
      filesLoading={fileTree.rootsLoading}
      hostActions={hostActions}
      showTerminals={!cloudScope}
      hideTabs={variant === 'grid'}
      testIds={{
        activityTab: 'remote-control-activity-tab',
        filesTab: 'remote-control-files-tab',
        filesTree: 'files-tree-tab',
        filesRow: 'files-tree-row',
        filesFolderRow: 'files-tree-folder',
        changedFileOpen: 'remote-control-changed-file-open',
      }}
      touchTarget={variant === 'drawer'}
      onTabChange={handleTabChange}
    />
  );
  return (
    <Surface
      as="aside"
      variant="pane"
      extent={fillsHost ? undefined : 'wide-parent'}
      className={
        fillsHost
          ? 'relative flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden'
          : 'relative flex min-h-0 w-full shrink-0 flex-col overflow-hidden lg:[width:var(--activity-panel-width,28%)]'
      }
      paneWidth={paneWidth}
      data-testid="remote-control-activity-rail"
    >
      {card ? (
        <OverlayScrollArea className="min-h-0 min-w-0 flex-1">
          <div className="p-2">{panel}</div>
        </OverlayScrollArea>
      ) : (
        panel
      )}
      {planPipeline.dialog}
      {mcpManageOpen && (
        <CoworkManageMcpServersDialog
          model={mcpServers}
          onClose={(): void => setMcpManageOpen(false)}
        />
      )}
    </Surface>
  );
}

type SendCommand = NonNullable<RemoteControlPanelProps['onSendCommand']>;
type WorktreeTarget = Extract<RemoteControlSidebarTarget, { kind: 'worktree' }>;
type CommandTarget = {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
};

function toCommandTarget(target: WorktreeTarget): CommandTarget {
  return {
    workspaceLocalId: target.workspaceLocalId,
    worktreeLocalId: target.worktreeLocalId,
  };
}

export function scriptRunPayloadFor(
  script: RemoteControlScriptDescriptor,
  target: WorktreeTarget,
): Record<string, unknown> | null {
  const scriptName = script.scriptName;
  if (!scriptName) return null;
  if (script.target === 'workspace-root') {
    return {
      target: 'workspace-root',
      scriptName,
      workspaceId: target.workspaceLocalId,
      worktreeId: target.worktreeLocalId,
    };
  }
  if (script.target === 'workspace-repo') {
    return {
      target: 'workspace-repo',
      scriptName,
      workspaceId: target.workspaceLocalId,
      worktreeId: target.worktreeLocalId,
      repoId: script.repoId,
    };
  }
  return {
    target: 'project',
    scriptName,
    projectId: target.workspaceLocalId,
    worktreeId: target.worktreeLocalId,
  };
}

export function hookRunPayloadFor(
  hook: RemoteControlHookDescriptor,
  target: WorktreeTarget,
): Record<string, unknown> | null {
  const triggerName = hook.triggerName;
  if (!triggerName) return null;
  if (hook.target === 'workspace-root') {
    return {
      target: 'workspace-root',
      triggerName,
      workspaceId: target.workspaceLocalId,
      worktreeId: target.worktreeLocalId,
    };
  }
  if (hook.target === 'workspace-repo') {
    return {
      target: 'workspace-repo',
      triggerName,
      workspaceId: target.workspaceLocalId,
      worktreeId: target.worktreeLocalId,
      repoId: hook.repoId,
    };
  }
  return {
    target: 'project',
    triggerName,
    projectId: target.workspaceLocalId,
    worktreeId: target.worktreeLocalId,
  };
}

export function buildRunScriptCommand(
  script: RemoteControlScriptDescriptor,
  target: WorktreeTarget,
): Parameters<SendCommand>[0] | null {
  const payload = scriptRunPayloadFor(script, target);
  if (!payload) return null;
  return {
    type: 'portal.script.run',
    target: {
      ...toCommandTarget(target),
      scriptLocalId: script.scriptKey ?? script.localId,
    },
    payload,
  };
}

export function buildCancelScriptCommand(
  run: RemoteControlScriptRunProjection,
  target: WorktreeTarget,
): Parameters<SendCommand>[0] | null {
  if (!run.scriptKey) return null;
  return {
    type: 'portal.script.cancel',
    target: toCommandTarget(target),
    payload: {
      scriptKey: run.scriptKey,
      projectId: target.workspaceLocalId,
      worktreeId: target.worktreeLocalId,
    },
  };
}

export function buildRunHookCommand(
  hook: RemoteControlHookDescriptor,
  target: WorktreeTarget,
): Parameters<SendCommand>[0] | null {
  const payload = hookRunPayloadFor(hook, target);
  if (!payload) return null;
  return {
    type: 'portal.hook.run',
    target: {
      ...toCommandTarget(target),
      hookLocalId: hook.hookKey ?? hook.localId,
    },
    payload,
  };
}

export function buildCancelHookCommand(
  run: RemoteControlHookRunProjection,
  target: WorktreeTarget,
): Parameters<SendCommand>[0] | null {
  if (!run.hookKey) return null;
  return {
    type: 'portal.hook.cancel',
    target: toCommandTarget(target),
    payload: {
      hookKey: run.hookKey,
      projectId: target.workspaceLocalId,
      worktreeId: target.worktreeLocalId,
    },
  };
}

export function buildToggleHookPauseCommand(
  hook: RemoteControlHookDescriptor,
  target: WorktreeTarget,
): Parameters<SendCommand>[0] {
  return {
    type: hook.paused === true ? 'portal.hook.resume' : 'portal.hook.pause',
    target: toCommandTarget(target),
    payload: {
      projectId: target.workspaceLocalId,
      worktreeId: target.worktreeLocalId,
      hookKey: hook.hookKey,
    },
  };
}

export function buildToggleAllHooksPauseCommand(
  paused: boolean,
  target: WorktreeTarget,
): Parameters<SendCommand>[0] {
  return {
    type: paused ? 'portal.hook.pause' : 'portal.hook.resume',
    target: toCommandTarget(target),
    payload: {
      projectId: target.workspaceLocalId,
      worktreeId: target.worktreeLocalId,
      all: true,
    },
  };
}

function sendActivityCommand(
  request: Parameters<SendCommand>[0] | null,
  send: SendCommand,
): void {
  if (!request) return;
  void send(request).catch((): void => undefined);
}

export function buildRemoteControlSummaryRefreshCommand(
  target: WorktreeTarget,
): Parameters<SendCommand>[0] {
  return {
    type: 'portal.summary.refresh',
    target: toCommandTarget(target),
    payload: {
      projectId: target.workspaceLocalId,
      worktreeId: target.worktreeLocalId,
    },
  };
}

function refreshSummary(target: WorktreeTarget, send: SendCommand): void {
  sendActivityCommand(buildRemoteControlSummaryRefreshCommand(target), send);
}

async function runScript(
  script: RemoteControlScriptDescriptor,
  target: WorktreeTarget,
  send: SendCommand,
): Promise<void> {
  const request = buildRunScriptCommand(script, target);
  if (request === null) return;
  const response = await send(request);
  if (response.error !== undefined) throw new Error(response.error);
}

async function cancelScript(
  run: RemoteControlScriptRunProjection,
  target: WorktreeTarget,
  send: SendCommand,
): Promise<void> {
  const request = buildCancelScriptCommand(run, target);
  if (request === null) return;
  const response = await send(request);
  if (response.error !== undefined) throw new Error(response.error);
}

function runHook(
  hook: RemoteControlHookDescriptor,
  target: WorktreeTarget,
  send: SendCommand,
): void {
  sendActivityCommand(buildRunHookCommand(hook, target), send);
}

function cancelHook(
  run: RemoteControlHookRunProjection,
  target: WorktreeTarget,
  send: SendCommand,
): void {
  sendActivityCommand(buildCancelHookCommand(run, target), send);
}

function toggleHookPause(
  hook: RemoteControlHookDescriptor,
  target: WorktreeTarget,
  send: SendCommand,
): void {
  sendActivityCommand(buildToggleHookPauseCommand(hook, target), send);
}

function toggleAllHooksPause(
  paused: boolean,
  target: WorktreeTarget,
  send: SendCommand,
): void {
  sendActivityCommand(buildToggleAllHooksPauseCommand(paused, target), send);
}

function useGetPairedPlan(
  target: WorktreeTarget,
): ActivityPanelHostActions['onGetPlan'] {
  const client = useOptionalCanopyClient();
  const { workspaceLocalId, worktreeLocalId } = target;
  const getPlan = useCallback<
    NonNullable<ActivityPanelHostActions['onGetPlan']>
  >(
    async (planId) => {
      if (client === null) throw new Error('Plan read is unavailable.');
      return client.query('plan.get', {
        projectId: workspaceLocalId,
        worktreeId: worktreeLocalId,
        planId,
      });
    },
    [client, workspaceLocalId, worktreeLocalId],
  );
  return client !== null && !isCloudLocalId(workspaceLocalId)
    ? getPlan
    : undefined;
}

export function buildSendPlanCommand(
  plan: RemoteControlPlan,
  target: WorktreeTarget,
): Parameters<SendCommand>[0] {
  return {
    type: 'portal.chat.send',
    target: toCommandTarget(target),
    payload: {
      projectId: target.workspaceLocalId,
      worktreeId: target.worktreeLocalId,
      text: buildImplementPlanMessage(
        plan.content ?? '',
        plan.revisionNumber ?? plan.latestRevisionNumber,
      ),
    },
  };
}

export function buildApprovePlanCommand(
  plan: RemoteControlPlan,
  target: WorktreeTarget,
): Parameters<SendCommand>[0] {
  return {
    type: 'portal.plan.update',
    target: toCommandTarget(target),
    payload: {
      projectId: target.workspaceLocalId,
      worktreeId: target.worktreeLocalId,
      planId: plan.localId,
      reviewStatus: 'approved',
      approvedAt: new Date().toISOString(),
    },
  };
}

async function sendPlan(
  plan: RemoteControlPlan,
  target: WorktreeTarget,
  send: SendCommand,
): Promise<void> {
  const result = await send(buildSendPlanCommand(plan, target));
  if (result.ok === false || result.error !== undefined) {
    throw new Error(result.error ?? 'The plan was not sent.');
  }
}

export async function implementPlan(
  plan: RemoteControlPlan,
  target: WorktreeTarget,
  send: SendCommand,
): Promise<void> {
  await sendPlan(plan, target, send);
  await approvePlan(plan, target, send);
}

async function approvePlan(
  plan: RemoteControlPlan,
  target: WorktreeTarget,
  send: SendCommand,
): Promise<void> {
  await send(buildApprovePlanCommand(plan, target));
}
