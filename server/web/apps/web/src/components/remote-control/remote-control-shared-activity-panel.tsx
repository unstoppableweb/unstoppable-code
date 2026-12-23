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

/** The MCP card reads the composer picker's workspace-scoped catalog (CAN-3458). */
function catalogWorkspaceScope(workspaceLocalId: string): {
  readonly workspaceId?: string;
} {
  const workspaceId = cloudCapabilityCatalogWorkspaceId(workspaceLocalId);
  return workspaceId === undefined ? {} : { workspaceId };
}

/** Stable default so an omitted prop cannot re-run the picker's filter memo. */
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
  /** Snapshot hydration still in flight; sections show loading placeholders. */
  readonly hydrating?: boolean;
  /**
   * Whether THIS target's client announces `chatAttachments` (REG-2871 C2).
   * Resolved by the shell through `capabilitiesForTarget`, never through the
   * composite client's global `capabilities` — that object is the union across
   * the composite's children and would light the section up on a remote or
   * local worktree that has no attachment API behind it.
   */
  readonly chatAttachmentsEnabled?: boolean;
  readonly variant?: 'rail' | 'drawer' | 'grid';
  /**
   * Grid-only. The panel's own tab identity, threaded by
   * `remote-control-panel-registry` so this component can resolve the group it lives
   * in and collapse it when the rail holds nothing. Only the registry knows
   * the panel id and only this component can observe emptiness, so the two
   * halves meet here — the same seam `file-explorer` uses for `isVisible`.
   */
  readonly panelId?: string;
  /**
   * Session half of the grid layout scope (see {@link panelId}); on every
   * variant it also keys the cloud capability catalog memo so the rail's
   * MCP Servers card shares one fetch with the composer picker.
   */
  readonly sessionId?: string;
  /**
   * Whether the SELECTED target can drive pipeline runs. The shell's answer
   * from `isActivitySectionInteractive('pipeline-runs', ...)` over the
   * per-target capability set (CAN-2865). True installs the shared run rows
   * with real Cancel / Resume / Retry / Start over handlers; false leaves the
   * panel's built-in display-only projection in place rather than rendering
   * controls this host cannot back.
   */
  readonly pipelineControlEnabled?: boolean;
  /**
   * Synced-inventory pipeline descriptors (CAN-2830), threaded from the shell
   * so the Plans card's dispatch picker sees the same list the rail and New
   * Task do. Live cached rows still win; see `listPipelinesForTarget`.
   */
  readonly syncedPipelines?: readonly RemoteControlPipelineDescriptorEntity[];
  /**
   * Set while the synced computer has paused syncing (CAN-7262), for the
   * Plans card's dispatch picker.
   */
  readonly syncPause?: SyncedInventoryPause | null;
}

/**
 * Whether the Activity rail holds anything, and whether that answer has
 * SETTLED.
 *
 * `resolved` is not cosmetic: hydration and the cloud attachment list both
 * report "nothing" before they report anything, and a consumer that acts on
 * emptiness (the auto-collapse below, the mobile toolbar button) must hold its
 * decision until this is `true` or it will act on a loading state.
 *
 * Exported because the mobile shell needs the answer while the drawer — and so
 * the panel — is unmounted.
 */
/**
 * A cloud worktree's background tasks across its chats (CAN-4050), for the
 * shared Agent background processes section; absent for other targets or
 * while it has none, which keeps the section's empty state.
 */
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
  /**
   * An already-computed `alignShellToSessionViewModel(state)` for the SAME
   * `state`. The mounted panel projects the session anyway to hydrate the
   * activity store, so it passes its result here rather than paying for a
   * second identical remap on every streamed chat message. Callers without one
   * (the mobile shell, whose panel is unmounted) omit it and the hook projects
   * for itself.
   */
  readonly projectedState?: SessionViewModel;
  readonly target: Extract<
    RemoteControlSidebarTarget,
    { kind: 'worktree' }
  > | null;
  readonly selectedChatId?: string;
  /**
   * Cloud capability catalog memo key (REG-2991), the same one the panel and
   * the composer picker read. A cloud target's MCP Servers card lists account
   * connections that exist only in that catalog, never in the session
   * snapshot, so the answer has to read the catalog too.
   */
  readonly sessionId?: string;
  readonly hydrating?: boolean;
  readonly chatAttachmentsEnabled?: boolean;
  /**
   * The sections the target's client implements
   * (`CanopyCapabilities.activitySectionIds`), resolved per target by the
   * caller. A section the client has no reader for holds no content however
   * the snapshot looks, so it can neither open a collapsed rail nor pin one
   * open. Absent keeps every section the workspace type shows.
   */
  readonly activitySectionIds?: readonly string[];
  /** The target has a task summary (`CanopyCapabilities.taskSummary`). */
  readonly taskSummary?: boolean;
  /**
   * Resolve the attachment count here rather than waiting for the section body
   * to publish it. Required wherever the panel is UNMOUNTED while the answer is
   * still needed — mobile, where the drawer hosting it only mounts on open and
   * the button that opens it is the consumer. Left `false` on the grid, where
   * the mounted body already publishes and a second request would be a
   * duplicate.
   */
  readonly resolveAttachments?: boolean;
  /**
   * Count the panel's FILES tab as content too.
   *
   * The activity sections are not the whole panel. `hideTabs` is
   * `variant === 'grid'`, so on the `drawer` variant the panel also renders the
   * `Activity | Files` tab bar and a full repo file browser — and this
   * predicate is what gates the only way to reach it on mobile. Answering
   * purely on section content would hide the button on a fresh repo-backed
   * worktree (no changed files, no scripts or hooks, no summary yet) and take
   * mobile file browsing with it.
   *
   * The grid leaves this `false` on purpose: `hideTabs` is true there, so the
   * panel has no Files tab and the File Explorer is a separate panel that the
   * collapse does not touch.
   */
  readonly includeFilesTab?: boolean;
}): RemoteControlActivityRailPresence {
  const { isGuest } = useGuestGate();
  // Crossing zero is exactly the content boundary the subtitle already
  // encodes, so this re-renders precisely when the answer changes.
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
  // Same deadlock as the attachment count, same answer: on mobile nothing
  // else reads the catalog until the drawer this gates is open, so the
  // presence hook ensures the load itself. On the grid the mounted card reads
  // the same scope and workspace (CAN-3458), so the shared store makes that
  // one fetch.
  const cloudMcpScope =
    target !== null && isCloudLocalId(target.workspaceLocalId);
  const mcpServers = useCoworkMcpServersPresence({
    enabled: cloudMcpScope,
    ...(sessionId === undefined ? {} : { scope: sessionId }),
    ...(target === null ? {} : catalogWorkspaceScope(target.workspaceLocalId)),
    // The card lists only the chat's own servers, so only those are content.
    selections:
      target === null
        ? undefined
        : selectedCoworkPluginSelections(
            state,
            target.worktreeLocalId,
            selectedChatId,
          ),
  });
  // `alignShellToSessionViewModel` shallow-remaps every workspace, worktree,
  // script, hook, file root, changed file, diff, PR status and preview in the
  // session, and `state` changes on every streamed chat message. Callers that
  // have no target — a standalone chat, or a viewport that never consumes this
  // answer — pass `null` and must not pay for a projection whose result is
  // discarded one line later.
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
    // Shared inputs and the initial upload action stay reachable without chat
    // attachments, for a project whose client lists the workspace files
    // section: one that omits it (a repository project, which has no
    // workspace sandbox) shows no such surface to keep the rail open.
    if (
      workspaceFilesSurfaceEnabled() &&
      isCloudLocalId(target.workspaceLocalId) &&
      isActivitySectionVisibleForTarget('workspace-files', workspaceType, {
        activitySectionIds,
      })
    )
      return true;
    // The Files tab is real content wherever it renders, and it is keyed on the
    // WORKSPACE TYPE rather than on `snapshot.fileRoots`.
    //
    // Roots look like the obvious signal and are the wrong one: they are
    // populated only by the `scope: 'files'` state request, whose sole sender is
    // `useRemoteControlFileTree` — enabled only once the Files tab is open or the grid
    // File Explorer is visible. On mobile neither exists until the drawer opens,
    // so at the moment this decision is made `fileRoots` is always `[]`. Keying
    // on it would hide the button, and the only thing that would ever fetch the
    // roots lives behind that button — the same deadlock
    // `useEnsureCloudAttachmentCount` exists to break for attachments.
    //
    // Workspace type answers the real question ("is there a repo behind this
    // target?") from data already in the snapshot, and the `drawer` variant
    // renders the Files tab regardless of whether roots have loaded yet.
    if (includeFilesTab) {
      // An explicit repo-backed allowlist rather than `!== 'cowork'`. The
      // projection always resolves a concrete type (`readWorkspaceType` in
      // `state-projection.ts` defaults to `single-repo`), so `undefined` is not
      // a production shape — and admitting it would mean any state that simply
      // omits the field pins the button open forever.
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
      // Remote Control retains its legacy terminal projection. Cloud uses
      // standalone terminal panels, including when restoring old snapshots.
      showTerminals: !cloudMcpScope,
      ...(backgroundTasksSection === undefined
        ? {}
        : { backgroundTasksSection }),
      // Presence-only projection of the panel's cloud MCP Servers override:
      // the built-in descriptor reads the desktop projection, which a cloud
      // workspace never fills. Loading is not content here — `resolved`
      // below holds the decision instead, so a card still checking its
      // servers neither expands nor collapses the rail.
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
              // Keep the mounted grid's sign-in state actionable, but do not
              // expose an empty mobile drawer solely for that prompt.
              hasContent: isGuest
                ? !includeFilesTab
                : attachmentCountSubtitle !== undefined,
              hasAction: true,
              // Presence-only projection of the real extra below: `hasContent`
              // short-circuits before the body is ever consulted.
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

/**
 * Plan → `plan_ready` pipeline dispatch (CAN-3019), shared by the card body and
 * the full rail so both offer the same Plans action and mount the same dialog.
 * Returns no handler while commands are disabled, which is what keeps the
 * Pipeline pill off an unpaired portal — dispatch needs a live desktop.
 */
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

/**
 * Portal adapter for one shared activity body. It hydrates the same neutral
 * snapshot store and supplies the same section actions as the full portal
 * ActivityPanel, while intentionally omitting rail/card chrome.
 */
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
  // The grid's Changed files card is its own mount (REG-3024).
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
  // The chat's servers that need no sign-in turn on by themselves, for a chat
  // this session can change (REG-3030).
  useCoworkMcpAutoStart(
    mcpServers,
    cloudScope && sectionId === 'mcp-servers' && !commandsDisabled,
  );
  const onRunPlanPipeline = planPipeline.onRunPlanPipeline;
  const onGetPlan = useGetPairedPlan(target);
  // Body-only rendering skips section chrome, so onReviewChanges cannot render here.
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

  // Body-only rendering bypasses the rail's hidden-section override.
  if (cloudScope && sectionId === 'terminals') return null;

  // `ActivitySectionBody` renders the built-in body directly and so never
  // consults `sectionOverrides`. The pipeline-runs card therefore swaps its
  // body here, the same condition the full panel's override uses, so a card
  // and a rail show the same run rows.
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
  // Same seam for the cloud MCP Servers card: the built-in body reads the
  // desktop Remote Control projection, which a cloud workspace never fills.
  // The card body has no header here, so it carries its own Manage MCP
  // servers action.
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

/**
 * Re-exported from the file-tree hook, which owns the roots request now that
 * both the rail's Files tab and the File Explorer panel issue it.
 */
export { buildRemoteControlFileRootsStateRequest } from './use-remote-control-file-tree';

/**
 * The group holding `panelId`, whatever else is in it, or `null` when the
 * layout has not been built yet — retry on a later render.
 *
 * Used directly by the EXPAND path, which has no reason to care how many tabs
 * the group holds: expanding a shared group reveals the Activity tab alongside
 * whatever it shares with, which is exactly what the user would want.
 */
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

/**
 * The group holding `panelId`, or `null` when the group cannot be COLLAPSED
 * without taking something else down with it.
 *
 * Two distinct `null`s, both meaning "do not act":
 * - the layout has not been built yet, so retry on a later render;
 * - the user dragged the Activity tab into a group that also holds the chat,
 *   where collapsing the group would collapse the chat too.
 *
 * The expand path deliberately uses {@link activityGroup} instead — that second
 * refusal protects the chat from being collapsed, and has no analogue when
 * opening a group back up.
 */
function collapsibleActivityGroup(
  worktreeKey: string,
  panelId: string,
): { readonly groupId: string; readonly alreadyCollapsed: boolean } | null {
  const group = activityGroup(worktreeKey, panelId);
  if (group === null || group.sharesGroup) return null;
  return { groupId: group.groupId, alreadyCollapsed: group.alreadyCollapsed };
}

/**
 * Collapses the grid's Activity group to its 48px edge strip while the rail
 * holds nothing, at most once per target.
 *
 * The discipline here is CAN-2551's, with one deliberate difference. Desktop
 * latches in memory; web's collapse is PERSISTED (`serializeLayout` writes
 * `collapsed`, `restoreLayout` replays it), so an in-memory latch would
 * re-collapse the rail on the next visit after the user expanded it. The
 * marker is therefore persisted alongside the layout: the automatic decision
 * happens once, and a manual expand is permanent.
 *
 * Everything else is inherited because the naive version breaks:
 * - keyed on the TARGET, not the component instance, so a remount does not
 *   buy a second collapse;
 * - cleared when content appears, so a target that fills and empties again
 *   earns a fresh opportunity;
 * - HELD while anything is unresolved, because reading a loading state as
 *   "empty" would collapse a rail that is about to have content;
 * - set only when `collapseGroup` actually returned `true`, since it no-ops
 *   before the grid's first real layout and latching on that would spend the
 *   one opportunity on a call that did nothing — with one exception: a group
 *   that is ALREADY collapsed is also a `false` return, and there the decision
 *   is genuinely spent, so the marker is written without a collapse.
 */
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
  // `collapseGroup` returns false before the grid's first real layout, and the
  // group holding this panel can move. Subscribing to both layout revisions is
  // what turns "not yet" into a retry: without it the effect would only re-run
  // when the CONTENT answer changed, and a collapse that could not act at
  // mount would never be attempted again.
  const layoutRevision = usePanelLayoutStore((store) =>
    worktreeKey === null ? -1 : (store.layouts[worktreeKey]?.revision ?? -1),
  );
  const layoutSizeRevision = usePanelLayoutStore((store) =>
    worktreeKey === null ? -1 : (store.layoutSizeRevisions[worktreeKey] ?? -1),
  );
  // `layoutSizeRevision` is bumped by `resizeGroup` on every size-changing
  // pointer move, so this effect re-runs per frame while the user drags a panel
  // divider — and its first act would otherwise be a synchronous
  // `localStorage.getItem`. This records that the content branch has reached a
  // TERMINAL state for this scope: either the decision is released (`none`) or
  // it belongs to the user (`manual`). Both return without writing, and while
  // `hasContent` holds nothing can move the decision — only the empty branch
  // below ever writes a marker. `manual` matters as much as `none` here: it is
  // where every user lands permanently the first time they collapse or expand
  // the rail by hand, which is exactly the population most likely to drag.
  const releasedScopeRef = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled || panelId === undefined || sessionId === undefined) return;
    const scope: RemoteControlPanelLayoutScope = {
      sessionId,
      workspaceLocalId,
      worktreeLocalId,
    };
    // Recomputed from the narrowed `scope` rather than reusing the outer
    // `worktreeKey`, which is `string | null` because `sessionId` is optional
    // there. The early return above has already proven it is defined, but only
    // to the reader — and forcing it with `!` is not allowed here.
    const key = remoteControlPanelWorktreeKey(scope);
    if (hasContent && releasedScopeRef.current === key) return;
    const decision = readRemoteControlActivityAutoCollapse(scope);
    if (hasContent) {
      // `none` is released; `manual` means the user owns this rail's state,
      // having collapsed it or expanded our collapse. Content arriving is not a
      // reason to touch either, and neither leaves an automatic opportunity to
      // release, so both are terminal and safe to remember.
      if (decision !== 'auto') {
        releasedScopeRef.current = key;
        return;
      }
      // NOTHING is written before the group is resolved. `null` here means the
      // layout is not built yet — "cannot tell", not "nothing to do".
      // Releasing the marker on that render would SPEND it: the next run
      // short-circuits on `none` above and the rail would stay shut with
      // content behind it, permanently. The collapse branch below keeps the
      // same discipline.
      //
      // `activityGroup`, not `collapsibleActivityGroup`: the single-tab
      // refusal exists to stop a collapse taking the chat down with it, and
      // has no analogue when opening a group back up.
      const collapsedGroup = activityGroup(key, panelId);
      if (collapsedGroup === null) return;
      if (!collapsedGroup.alreadyCollapsed) {
        // We collapsed it, but the user has since expanded it by hand —
        // nothing observes that expand, so the marker still says `auto` and
        // this is the only place the evidence shows up. Their expand is
        // permanent, so re-record the decision as THEIRS. Releasing to `none`
        // instead would let the next empty state collapse a rail they
        // deliberately opened: auto-collapse → user expands → they add an
        // attachment → they delete it → shut again.
        writeRemoteControlActivityAutoCollapse(scope, 'manual');
        releasedScopeRef.current = null;
        return;
      }
      // Ours, still collapsed, and the only reason it collapsed no longer
      // holds. Undo it rather than leaving the rail shut exactly as it starts
      // becoming useful — a repo-backed worktree is empty for its first few
      // seconds and then fills with changed files, scripts, and a summary.
      //
      // The rail earns a fresh opportunity should it empty again, and there is
      // deliberately no hysteresis on that cycle. That is a real, reachable
      // flap rather than a theoretical one: `changed-files` is NOT monotonic,
      // so a worktree whose only content is changed files empties its rail the
      // moment the agent commits and pushes, and re-collapses under the user.
      // Accepted for now because the collapse is cheap to undo and the rail is
      // genuinely empty at that instant — but a debounce belongs here before
      // any section with a routinely transient empty state joins the rail.
      // Released only once the expand ACTUALLY happened, mirroring the collapse
      // side's `if (collapseGroup(...)) write('auto')`. `expandGroup` returns
      // false if it could not act, and releasing on that would spend the
      // decision on a no-op: the next run short-circuits on `none` above and
      // the rail sits collapsed with content behind it. `focus: false` because
      // the rail gaining content is not a reason to pull focus off the chat.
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
    // Past here the rail is EMPTY, so the released-state shortcut above no
    // longer describes this scope and must not outlive it.
    releasedScopeRef.current = null;
    if (!resolved) return;
    if (decision !== 'none') return;
    const group = collapsibleActivityGroup(key, panelId);
    if (group === null) return;
    if (group.alreadyCollapsed) {
      // The rail is collapsed here already — by the user, or by a restored
      // layout. Either way the one automatic decision has nothing left to do,
      // so RECORD it as theirs and stop.
      //
      // Latching on `collapseGroup`'s return value alone was wrong for exactly
      // this shape: the store refuses an already-collapsed group
      // (`group.collapsed !== undefined` → `false`), so no marker was written,
      // and the user's first manual expand bumped `revision`, re-ran this
      // effect against a now-expanded group, and slammed the rail shut again.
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

/** Web transport and snapshot adapter for the shared Code activity panel. */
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
  // The same per-target answer the rail itself filters by, so the collapse
  // decision below counts exactly the sections the rail can show.
  const { activitySectionIds, taskSummary } = useWorkspaceCapabilities(
    target.workspaceLocalId,
  );
  // Projected ONCE per `state` identity and shared with the presence hook
  // below. `state` changes on every streamed chat message and this remap walks
  // every workspace, worktree, script, hook, file root, changed file, diff and
  // PR in the session, so doing it twice in the same component is pure waste.
  const projectedState = useMemo(
    () => alignShellToSessionViewModel(state),
    [state],
  );
  // The Files tab is this component's file-tree host: only while it is open
  // does the rail drive `portal.file.directory`. On `grid` the rail tabs are
  // hidden entirely and the standalone File Explorer panel is the host, so
  // `enabled` stays false there and the two hosts never duplicate a request.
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
  // The shared ActivityPanel reads the listing from the hydrated snapshot, so
  // the `deliverables/` rows with the selected chat's folder marked for the
  // "This chat" badge (`fileTree.entries`) are spliced in over the cached rows
  // for that one key. Everything else is the projection as-is, and so is the
  // whole snapshot whenever no badge applies.
  const { cacheKey: fileTreeCacheKey, entries: fileTreeEntries } = fileTree;
  const hydratedState = useMemo(
    () =>
      fileTreeCacheKey === undefined ||
      fileTreeEntries === undefined ||
      projectedState.fileTree[fileTreeCacheKey] === fileTreeEntries
        ? projectedState
        : {
            ...projectedState,
            fileTree: {
              ...projectedState.fileTree,
              [fileTreeCacheKey]: [...fileTreeEntries],
            },
          },
    [fileTreeCacheKey, fileTreeEntries, projectedState],
  );
  useEffect(() => hydrate(hydratedState), [hydrate, hydratedState]);
  // A cloud repository worktree's Changed files load when the panel opens
  // (REG-3024); a desktop target's are pushed by the desktop.
  useCloudChangedFilesRequest({
    target,
    ...(selectedChatId === undefined ? {} : { selectedChatId }),
    enabled:
      (variant === 'grid' || activeTab === 'activity') &&
      activitySectionIds?.includes('changed-files') === true,
    onSendCommand,
  });
  // Handle the Attachments section publishes so the section HEADER's `+`
  // (rendered by ActivityPanel outside the body) can open its file picker.
  const attachmentsUploadTriggerRef = useRef<(() => void) | null>(null);
  const workspaceUploadTriggerRef = useRef<(() => void) | null>(null);
  const [workspaceFilesCount, setWorkspaceFilesCount] = useState<
    number | undefined
  >(undefined);
  // Count the section body publishes for the same header, which owns the
  // subtitle slot the body cannot reach.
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
    // Only the grid consumes this — `useActivityRailAutoCollapse` is disabled
    // for `rail` and `drawer` — so pass `null` there and skip the projection
    // rather than recomputing `activityPanelHasContent` on every streamed chat
    // message for an answer nothing reads. Same optimization the mobile shell
    // already makes for the off-mobile case.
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
  // The selection comes from the projected chat summaries, the same state the
  // picker seeds from and the hot swap patches, so a saved selection lands
  // on the rows without a catalog reload.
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
  // The chat's servers that need no sign-in turn on by themselves, for a chat
  // this session can change (REG-3030).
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

  // Cloud-only host section. Omitted entirely for remote/local worktrees:
  // their capability set has no `chatAttachments`, and `/api/cloud/...` is not
  // their transport.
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
            // Desktop's `1 file` / `9 files` header chrome, published by the
            // body below; absent entirely while the chat has no attachments.
            subtitle: isGuest ? undefined : attachmentCountSubtitle,
            icon: <AttachmentIcon />,
            dataTestId: 'remote-control-cloud-attachments-section',
            // Resolves this extra's content ambiguity at its source. It does
            // NOT change visibility — `hasAction`/`headerAction` still keep the
            // card on screen — it only stops an empty Attachments card from
            // holding the whole rail open.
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

  // Pipeline run control (CAN-2865). The shared rows replace the panel's
  // display-only projection body through the same `sectionOverrides` seam the
  // desktop renderer uses, so there is one run UI, not two. `hasContent` is
  // left to the descriptor's own snapshot-driven answer.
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
  // Cloud MCP Servers (REG-2991). The built-in body reads the desktop Remote
  // Control projection, which a cloud workspace never fills, so the cloud
  // scope swaps in the account connections joined with the curated catalog.
  // The card lists only the servers the active chat selected, as desktop's
  // does (REG-3000); every other account server, and connecting it, lives in
  // Manage MCP servers. `hasContent` follows what the body has to show: the
  // chat's rows (a selected server that lost its connection keeps its
  // Connect), the loading placeholder, the failure copy, and a callback
  // failure that matched no card row. With none of those, and servers to
  // manage, the card is desktop's empty action card; it stays visible
  // through `hasAction` without holding the rail open. Rail-level emptiness
  // is answered separately by `useRemoteControlActivityRailPresence`, which does not
  // count loading. The subtitle and collapsed tone count the rows the active
  // chat can use (REG-2996).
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
      filesDownloadNotice={fileTree.downloadNotice ?? undefined}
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
      hostActions={hostActions}
      showTerminals={!cloudScope}
      // Desktop moved Files out of the activity rail into the File Explorer
      // panel, so a grid Activity pane renders the activity stack only. That
      // also leaves the panel as the single enabled file-tree host on grid
      // layouts. Rail and drawer keep the Files tab.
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

/**
 * Run payloads must match the desktop services' `ScriptRunRequest` /
 * `HookRunRequest` contract: a `target` discriminator plus the raw
 * `scriptName` / `triggerName` config key — `resolveScriptExecution` rejects
 * anything else with `invalid_payload`. Mirrors `scriptRunPayload` /
 * `hookRunPayload` in the legacy panels, retyped for the protocol
 * descriptor projections the shared panel hands back.
 */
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
  // ActivityPanelHostActions are void callbacks with no command-failure UI
  // channel. Keep them fire-and-forget; wire-shape regressions are pinned by
  // remote-control-shared-activity-panel.render.test.tsx.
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
  // The number and body come from the same plan, with the selection the
  // Plans card labels Implement with; an invalid revision falls back to the
  // generic message rather than borrowing another number.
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
  // A rejected send must not mark the plan approved: nothing is running it.
  if (result.ok === false || result.error !== undefined) {
    throw new Error(result.error ?? 'The plan was not sent.');
  }
}

/** Send the plan to the agent, then mark it approved. */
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
