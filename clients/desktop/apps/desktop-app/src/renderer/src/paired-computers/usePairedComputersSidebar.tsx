import { useEffect, useMemo, useState, type JSX } from 'react';
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import { useShallow } from 'zustand/shallow';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { SessionViewModel } from '@canopy/app-core';
import { resolveWorkspaceLayout } from '@canopy/protocol/remote-control/shell';
import { createProjectGrouper } from '@canopy/desktop-shared/lib/project-groups';
import type { PairedComputerLocalProjectFacts } from '@canopy/desktop-shared/types';
import {
  deriveWorktreeUiStatus,
  type WorktreeRowOverrides,
  type WorktreeRowSlotContext,
} from '@canopy/ui-app';
import { worktreeRowKey } from '@canopy/ui-app/code/shell/workspace-sections-model';
import { SidebarComputerStatusRow } from '@canopy/ui-app/sidebar';
import { RowComputerMarker } from '@canopy/ui-shared/components';
import { usePairedComputersApi } from '@/stores/oneWindowStore';
import { isPairedSessionEnded } from '@/stores/chat/paired-computer';
import {
  pairedComputerAddress,
  useRemoteControlStore,
} from '@/stores/remoteControlStore';
import { useSidebarProjects } from '@/components/sidebar/sidebar-projects';
import { useCanopyCloudAccountId } from '@/hooks/useCanopyCloudConnected';
import {
  pairedComputerUnavailableReason,
  pairedTaskKey,
  PairedComputersSidebarFollower,
  pairedSidebarStore,
  type PairedComputerToFollow,
  type PairedSidebarComputer,
  type PairedSidebarStructure,
} from './paired-computers-sidebar-store';
import { PairedComputerUpdateRow } from './PairedComputerUpdateRow';
import {
  createPairedSidebarRowsBuilder,
  NO_PAIRED_SIDEBAR_ROWS,
  pairedRowWorkspaceKey,
  type PairedSidebarRows,
} from './paired-sidebar-rows';

export function usePairedComputersSidebarFollower(): void {
  const api = usePairedComputersApi();
  const [follower, setFollower] =
    useState<PairedComputersSidebarFollower | null>(null);
  useEffect(() => {
    if (api === null) return undefined;
    const next = new PairedComputersSidebarFollower(api, reportClientAppError, {
      isSessionEnded: isPairedSessionEnded,
    });
    setFollower(next);
    return (): void => {
      next.dispose();
      setFollower(null);
    };
  }, [api]);
  const online = useRemoteControlStore(
    useShallow((store): string[] =>
      store.state.signedIn
        ? store.state.hosts
            .filter((host) => host.online)
            .map((host) => `${host.deviceId}\t${host.name}`)
        : [],
    ),
  );
  useEffect(() => {
    follower?.follow(
      online.map((line): PairedComputerToFollow => {
        const tab = line.indexOf('\t');
        return { deviceId: line.slice(0, tab), name: line.slice(tab + 1) };
      }),
    );
  }, [follower, online]);
}

const EMPTY_REMOTE_WORKSPACES: ReadonlyMap<string, string> = new Map();

const pairedRowRemoteWorkspacesStore = createStore<{
  readonly byRowKey: ReadonlyMap<string, string>;
  readonly byGroupId: ReadonlyMap<string, string>;
}>(() => ({
  byRowKey: EMPTY_REMOTE_WORKSPACES,
  byGroupId: EMPTY_REMOTE_WORKSPACES,
}));

export function pairedRemoteWorkspaceId(
  sidebarWorkspaceId: string,
  target: { readonly taskId: string } | { readonly groupId: string },
): string | undefined {
  const state = pairedRowRemoteWorkspacesStore.getState();
  if ('groupId' in target) return state.byGroupId.get(target.groupId);
  const mapped = state.byRowKey.get(
    pairedRowWorkspaceKey(sidebarWorkspaceId, target.taskId),
  );
  return mapped ?? pairedComputerAddress(sidebarWorkspaceId)?.localId;
}

function resolveRemoteWorkspaceId(
  computer: PairedSidebarComputer | undefined,
  sidebarWorkspaceId: string,
  localId: string,
  mappedRemoteWorkspaceId: string | undefined,
): string | undefined {
  if (mappedRemoteWorkspaceId !== undefined) return mappedRemoteWorkspaceId;
  const workspaceAddress = pairedComputerAddress(sidebarWorkspaceId);
  if (workspaceAddress !== null) return workspaceAddress.localId;
  if (computer?.structure === null || computer === undefined) return undefined;
  let match: string | undefined;
  for (const task of computer.structure.tasks) {
    if (task.localId !== localId) continue;
    if (match !== undefined) return undefined;
    match = task.workspaceLocalId;
  }
  return match;
}

export function usePairedWorktreeRowOverrides(
  context: WorktreeRowSlotContext,
): WorktreeRowOverrides | undefined {
  const id = context.worktree.localId;
  const sidebarWorkspaceId = context.workspace.localId;
  const address = useMemo(() => pairedComputerAddress(id), [id]);
  const deviceId = address?.deviceId;
  const localId = address?.localId;
  const mappedRemoteWorkspaceId = useStore(
    pairedRowRemoteWorkspacesStore,
    (state) =>
      deviceId === undefined
        ? undefined
        : state.byRowKey.get(pairedRowWorkspaceKey(sidebarWorkspaceId, id)),
  );
  const live = useStore(pairedSidebarStore, (state) => {
    if (deviceId === undefined || localId === undefined) return undefined;
    const computer = state.computers.get(deviceId);
    const remoteWorkspaceId = resolveRemoteWorkspaceId(
      computer,
      sidebarWorkspaceId,
      localId,
      mappedRemoteWorkspaceId,
    );
    return remoteWorkspaceId === undefined
      ? undefined
      : computer?.live.get(pairedTaskKey(remoteWorkspaceId, localId));
  });
  const status = useStore(pairedSidebarStore, (state) =>
    deviceId === undefined ? undefined : state.computers.get(deviceId)?.status,
  );
  const name = useStore(pairedSidebarStore, (state) =>
    deviceId === undefined ? undefined : state.computers.get(deviceId)?.name,
  );
  const waitingForApproval = useStore(pairedSidebarStore, (state) => {
    if (deviceId === undefined || localId === undefined) return false;
    const computer = state.computers.get(deviceId);
    if (computer === undefined || computer.toolApprovals.size === 0)
      return false;
    const remoteWorkspaceId = resolveRemoteWorkspaceId(
      computer,
      sidebarWorkspaceId,
      localId,
      mappedRemoteWorkspaceId,
    );
    return (
      remoteWorkspaceId !== undefined &&
      computer.toolApprovals.has(pairedTaskKey(remoteWorkspaceId, localId))
    );
  });
  return useMemo((): WorktreeRowOverrides | undefined => {
    if (status === undefined || name === undefined) return undefined;
    const reason = pairedComputerUnavailableReason(status);
    const marker = (
      <RowComputerMarker
        computerName={name}
        unavailableReason={reason}
        testId="worktree-row-computer"
      />
    );
    if (reason !== undefined || live === undefined)
      return {
        trailingIconSlot: marker,
        unavailable: reason !== undefined,
      };
    const done = live.status === 'done';
    const effectiveLive = waitingForApproval
      ? { ...live, isStreaming: false, busy: false }
      : live;
    return {
      trailingIconSlot: marker,
      unavailable: false,
      uiStatus: done ? 'done' : deriveWorktreeUiStatus(effectiveLive),
      runtimeState: done ? 'done' : undefined,
      isStreaming: waitingForApproval ? false : live.isStreaming,
      pipelineStatus: live.pipelineStatus,
      backgroundTasks: live.backgroundTasks,
      awaitingApproval: live.awaitingApproval,
      hasPendingToolApproval: waitingForApproval,
      hasUnread: live.hasUnread,
      ...(live.lastActivityAt === undefined
        ? {}
        : { lastActivityAt: live.lastActivityAt }),
    };
  }, [live, status, name, waitingForApproval]);
}

const NO_FACTS: Readonly<Record<string, PairedComputerLocalProjectFacts>> = {};

function useLocalProjectFacts(
  projectIdLines: string,
  wanted: boolean,
): Readonly<Record<string, PairedComputerLocalProjectFacts>> | null {
  const api = usePairedComputersApi();
  const [facts, setFacts] = useState<Readonly<
    Record<string, PairedComputerLocalProjectFacts>
  > | null>(null);
  useEffect(() => {
    if (api === null || !wanted) return undefined;
    if (projectIdLines === '') {
      setFacts(NO_FACTS);
      return undefined;
    }
    let current = true;
    api.localProjectFacts(projectIdLines.split('\n')).then(
      (read) => {
        if (current) setFacts(read);
      },
      (error: unknown) => {
        if (!current) return;
        setFacts(null);
        reportClientAppError(error);
      },
    );
    return (): void => {
      current = false;
    };
  }, [api, wanted, projectIdLines]);
  return facts;
}

const pairedProjectCollapseStore = createStore<{
  readonly collapsed: ReadonlySet<string>;
}>(() => ({ collapsed: new Set() }));

export function setPairedProjectCollapsed(
  projectId: string,
  collapsed: boolean,
): void {
  const current = pairedProjectCollapseStore.getState().collapsed;
  if (current.has(projectId) === collapsed) return;
  const next = new Set(current);
  if (collapsed) next.add(projectId);
  else next.delete(projectId);
  pairedProjectCollapseStore.setState({ collapsed: next });
}

export function usePairedSidebarRows(): PairedSidebarRows {
  const computers = useStore(pairedSidebarStore, (state) => state.structures);
  const localProjects = useSidebarProjects();
  const projectIdLines = useMemo(
    () => localProjects.map((project) => project.id).join('\n'),
    [localProjects],
  );
  const facts = useLocalProjectFacts(projectIdLines, computers.size > 0);
  const accountId = useCanopyCloudAccountId();
  const build = useMemo(
    () => createPairedSidebarRowsBuilder(createProjectGrouper()),
    [],
  );
  const rows = useMemo(
    () =>
      computers.size === 0
        ? NO_PAIRED_SIDEBAR_ROWS
        : build({
            localProjects,
            localFacts: facts,
            accountId: accountId === '' ? null : accountId,
            computers,
          }),
    [build, computers, localProjects, facts, accountId],
  );
  useEffect(() => {
    pairedRowRemoteWorkspacesStore.setState({
      byRowKey: rows.rowRemoteWorkspaceIds,
      byGroupId: rows.groupRemoteWorkspaceIds,
    });
    return (): void => {
      pairedRowRemoteWorkspacesStore.setState({
        byRowKey: EMPTY_REMOTE_WORKSPACES,
        byGroupId: EMPTY_REMOTE_WORKSPACES,
      });
    };
  }, [rows.rowRemoteWorkspaceIds, rows.groupRemoteWorkspaceIds]);
  const collapsed = useStore(
    pairedProjectCollapseStore,
    (state) => state.collapsed,
  );
  return useMemo(
    () =>
      collapsed.size === 0 ||
      !rows.workspaces.some((workspace) => collapsed.has(workspace.localId))
        ? rows
        : {
            ...rows,
            workspaces: rows.workspaces.map((workspace) =>
              collapsed.has(workspace.localId)
                ? { ...workspace, collapsed: true }
                : workspace,
            ),
          },
    [rows, collapsed],
  );
}

export function collectVisiblePairedDeviceIds(options: {
  readonly workspaces: readonly SessionViewModel['workspaces'][number][];
  readonly pairedWorktrees: readonly SessionViewModel['worktrees'][number][];
  readonly hiddenWorkspaceIds: readonly string[];
  readonly matchesWorkspaceContext: (
    workspace: SessionViewModel['workspaces'][number],
  ) => boolean;
  readonly renderedWorktreeKeys?: ReadonlySet<string>;
}): ReadonlySet<string> {
  const deviceIds = new Set<string>();
  if (options.pairedWorktrees.length === 0) return deviceIds;
  if (options.renderedWorktreeKeys !== undefined) {
    for (const worktree of options.pairedWorktrees) {
      if (
        !options.renderedWorktreeKeys.has(
          worktreeRowKey(worktree.workspaceLocalId, worktree.localId),
        )
      )
        continue;
      const deviceId = pairedComputerAddress(worktree.localId)?.deviceId;
      if (deviceId !== undefined) deviceIds.add(deviceId);
    }
    return deviceIds;
  }
  const hiddenWorkspaces = new Set(options.hiddenWorkspaceIds);
  const visibleWorkspaceIds = new Set<string>();
  for (const workspace of options.workspaces) {
    if (hiddenWorkspaces.has(workspace.localId)) continue;
    if (workspace.collapsed === true) continue;
    if (resolveWorkspaceLayout(workspace) !== 'tree') continue;
    if (!options.matchesWorkspaceContext(workspace)) continue;
    visibleWorkspaceIds.add(workspace.localId);
  }
  for (const worktree of options.pairedWorktrees) {
    if (worktree.hidden === true) continue;
    if (!visibleWorkspaceIds.has(worktree.workspaceLocalId)) continue;
    const deviceId = pairedComputerAddress(worktree.localId)?.deviceId;
    if (deviceId !== undefined) deviceIds.add(deviceId);
  }
  return deviceIds;
}

function hasProjectedTreeTask(
  structure: PairedSidebarStructure | null,
): boolean {
  if (structure === null || structure.tasks.length === 0) return false;
  const treeWorkspaceIds = new Set<string>();
  for (const workspace of structure.workspaces) {
    if (resolveWorkspaceLayout(workspace) === 'tree') {
      treeWorkspaceIds.add(workspace.localId);
    }
  }
  return structure.tasks.some((task) =>
    treeWorkspaceIds.has(task.workspaceLocalId),
  );
}

export interface PairedComputerStatusRowsProps {
  readonly visibleDeviceIds?: ReadonlySet<string>;
}

export function PairedComputerStatusRows({
  visibleDeviceIds,
}: PairedComputerStatusRowsProps = {}): JSX.Element | null {
  const waiting = useStore(
    pairedSidebarStore,
    useShallow((state) =>
      Array.from(state.computers.values())
        .filter(
          (computer) =>
            computer.status === 'needs-update' ||
            (!(visibleDeviceIds !== undefined
              ? visibleDeviceIds.has(computer.deviceId)
              : hasProjectedTreeTask(computer.structure)) &&
              computer.status !== 'connected'),
        )
        .map(
          (computer) =>
            `${computer.deviceId}\t${computer.status}\t${computer.name}`,
        ),
    ),
  );
  if (waiting.length === 0) return null;
  return (
    <>
      {waiting.map((line) => {
        const [deviceId = '', status = '', ...name] = line.split('\t');
        return status === 'needs-update' ? (
          <PairedComputerUpdateRow
            key={deviceId}
            deviceId={deviceId}
            name={name.join('\t')}
          />
        ) : (
          <SidebarComputerStatusRow
            key={deviceId}
            computerName={name.join('\t')}
            status="Connecting…"
            data-testid="sidebar-paired-computer-status"
          />
        );
      })}
    </>
  );
}
