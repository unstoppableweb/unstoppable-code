import {
  emptyRemoteControlShellState,
  type RemoteControlAppAdvisorChatSummary,
  type RemoteControlSessionShellState,
} from '@/components/remote-control/remote-control-types';
import type {
  RemoteControlChatEventPayload,
  RemoteControlChatStreamingStatus,
  RemoteControlConnectionStatus,
} from '@canopy/protocol/remote-control/shell';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';

const NO_BACKGROUND_TASKS: ReadonlyMap<string, number> = new Map();

function isActiveChatStatus(status: string): boolean {
  return status === 'streaming' || status === 'pending';
}

export function projectCloudWorktreeStreaming(
  state: RemoteControlSessionShellState,
  bootstrapActiveChatIds: readonly string[] = [],
  liveMessages: readonly RemoteControlChatEventPayload[] = [],
  continuingChatIds: readonly string[] = [],
  backgroundTaskCounts: ReadonlyMap<string, number> = NO_BACKGROUND_TASKS,
): RemoteControlSessionShellState {
  const streamingWorktreeIds = new Set<string>();
  const worktreeIdByChatId = new Map(
    state.chatSummaries
      .filter((summary) => summary.scope === 'worktree')
      .map((summary) => [summary.chatId, summary.worktreeLocalId]),
  );

  const backgroundTasksByWorktreeId = new Map<string, number>();
  for (const [chatId, count] of backgroundTaskCounts) {
    const worktreeLocalId = worktreeIdByChatId.get(chatId);
    if (worktreeLocalId !== undefined)
      backgroundTasksByWorktreeId.set(
        worktreeLocalId,
        (backgroundTasksByWorktreeId.get(worktreeLocalId) ?? 0) + count,
      );
  }

  for (const chatId of bootstrapActiveChatIds) {
    const worktreeLocalId = worktreeIdByChatId.get(chatId);
    if (worktreeLocalId !== undefined) {
      streamingWorktreeIds.add(worktreeLocalId);
    }
  }
  for (const message of state.chatMessages) {
    if (
      message.scope === 'worktree' &&
      message.worktreeLocalId !== undefined &&
      isActiveChatStatus(message.status)
    ) {
      streamingWorktreeIds.add(message.worktreeLocalId);
    }
  }
  for (const event of liveMessages) {
    if (
      event.scope === 'worktree' &&
      event.worktreeLocalId !== undefined &&
      isActiveChatStatus(event.message.status)
    ) {
      streamingWorktreeIds.add(event.worktreeLocalId);
    }
  }

  const continuing = new Set(continuingChatIds.map(cloudExternalIdOf));
  const streamingStatusOf = (
    chatId: string,
  ): RemoteControlChatStreamingStatus | undefined =>
    continuing.has(cloudExternalIdOf(chatId)) ? 'continuing' : undefined;
  return {
    ...state,
    worktrees: state.worktrees.map((worktree) => {
      if (worktree.backend !== 'cloud') return worktree;
      const backgroundTasks = backgroundTasksByWorktreeId.get(worktree.localId);
      return {
        ...worktree,
        isStreaming: streamingWorktreeIds.has(worktree.localId),
        ...(backgroundTasks === undefined ? {} : { backgroundTasks }),
      };
    }),
    ...(continuing.size === 0 && backgroundTaskCounts.size === 0
      ? {}
      : {
          chatSummaries: state.chatSummaries.map((summary) => {
            const streamingStatus = streamingStatusOf(summary.chatId);
            const backgroundTasks = backgroundTaskCounts.get(summary.chatId);
            return streamingStatus === undefined &&
              backgroundTasks === undefined
              ? summary
              : {
                  ...summary,
                  ...(streamingStatus === undefined ? {} : { streamingStatus }),
                  ...(backgroundTasks === undefined ? {} : { backgroundTasks }),
                };
          }),
        }),
  };
}

function asRemoteControlLeg(
  state: RemoteControlSessionShellState,
  orderOffset: number,
): RemoteControlSessionShellState {
  return {
    ...state,
    workspaces: state.workspaces.map((workspace, index) => ({
      ...workspace,
      backend: workspace.backend ?? 'remote-control',
      order: orderOffset + (workspace.order ?? index),
    })),
    worktrees: state.worktrees.map((worktree) => ({
      ...worktree,
      backend: worktree.backend ?? 'remote-control',
    })),
  };
}

function orderCeiling(
  workspaces: RemoteControlSessionShellState['workspaces'],
): number {
  return workspaces.reduce(
    (ceiling, workspace) => Math.max(ceiling, (workspace.order ?? 0) + 1),
    0,
  );
}

function mergeOptionalRecord<T>(
  cloud: Readonly<Record<string, T>> | undefined,
  remote: Readonly<Record<string, T>> | undefined,
): Record<string, T> | undefined {
  if (cloud === undefined && remote === undefined) return undefined;
  return { ...cloud, ...remote };
}

function mergeAppAdvisorChats(
  cloud: readonly RemoteControlAppAdvisorChatSummary[] | undefined,
  remote: readonly RemoteControlAppAdvisorChatSummary[] | undefined,
): RemoteControlAppAdvisorChatSummary[] | undefined {
  if (cloud === undefined && remote === undefined) return undefined;
  const remoteRows = remote ?? [];
  const remoteChatIds = new Set(remoteRows.map((summary) => summary.chatId));
  return [
    ...(cloud ?? []).filter((summary) => !remoteChatIds.has(summary.chatId)),
    ...remoteRows,
  ];
}

export interface RemoteControlLeg {
  readonly linkStatus: RemoteControlConnectionStatus | null;
  readonly shellState: RemoteControlSessionShellState | null;
}

export function isRemoteControlLegLive(
  status: RemoteControlConnectionStatus | null,
): boolean {
  return status === 'active';
}

export function admitRemoteControlLeg(
  leg: RemoteControlLeg,
): RemoteControlSessionShellState | null {
  return isRemoteControlLegLive(leg.linkStatus) ? leg.shellState : null;
}

export function mergeChatShellStates(
  cloud: RemoteControlSessionShellState | null,
  remoteLegInput: RemoteControlLeg,
): RemoteControlSessionShellState {
  const remote = admitRemoteControlLeg(remoteLegInput);
  if (!cloud) return remote ?? emptyRemoteControlShellState('active');
  if (!remote)
    return cloud.providerUsage === undefined
      ? cloud
      : { ...cloud, providerUsage: undefined };
  const remoteLeg = asRemoteControlLeg(remote, orderCeiling(cloud.workspaces));
  const sessionModels = cloud.availableModels ?? remoteLeg.availableModels;
  const sessionProviders =
    cloud.providerAvailability ?? remoteLeg.providerAvailability;
  return {
    overviewReadAt: remoteLeg.overviewReadAt,
    providerUsage: remoteLeg.providerUsage,
    autoDeleteAttention: remoteLeg.autoDeleteAttention,
    w5Recovery: remoteLeg.w5Recovery,
    backgroundService: remoteLeg.backgroundService,
    workspaces: [...cloud.workspaces, ...remoteLeg.workspaces],
    worktrees: [...cloud.worktrees, ...remoteLeg.worktrees],
    standaloneChats: [...cloud.standaloneChats, ...remoteLeg.standaloneChats],
    scriptDescriptors: [
      ...cloud.scriptDescriptors,
      ...remoteLeg.scriptDescriptors,
    ],
    scriptRuns: [...cloud.scriptRuns, ...remoteLeg.scriptRuns],
    hookDescriptors: [...cloud.hookDescriptors, ...remoteLeg.hookDescriptors],
    hookRuns: [...cloud.hookRuns, ...remoteLeg.hookRuns],
    plans: [...cloud.plans, ...remoteLeg.plans],
    pipelines: [...cloud.pipelines, ...remoteLeg.pipelines],
    pipelineRuns: [...cloud.pipelineRuns, ...remoteLeg.pipelineRuns],
    chatMessages: [...cloud.chatMessages, ...remoteLeg.chatMessages],
    chatSummaries: [...cloud.chatSummaries, ...remoteLeg.chatSummaries],
    appAdvisorChats: mergeAppAdvisorChats(
      cloud.appAdvisorChats,
      remoteLeg.appAdvisorChats,
    ),
    ...(remoteLeg.appAdvisorWorkEntries === undefined
      ? {}
      : { appAdvisorWorkEntries: remoteLeg.appAdvisorWorkEntries }),
    todoLists: [...cloud.todoLists, ...remoteLeg.todoLists],
    backgroundProcesses: [
      ...cloud.backgroundProcesses,
      ...remoteLeg.backgroundProcesses,
    ],
    chatTranscripts: mergeOptionalRecord(
      cloud.chatTranscripts,
      remoteLeg.chatTranscripts,
    ),
    terminalSessions: [
      ...cloud.terminalSessions,
      ...remoteLeg.terminalSessions,
    ],
    terminalBuffers: { ...cloud.terminalBuffers, ...remoteLeg.terminalBuffers },
    diffSnapshots: { ...cloud.diffSnapshots, ...remoteLeg.diffSnapshots },
    changedFiles: { ...cloud.changedFiles, ...remoteLeg.changedFiles },
    prStatuses: { ...cloud.prStatuses, ...remoteLeg.prStatuses },
    prActionRows: mergeOptionalRecord(
      cloud.prActionRows,
      remoteLeg.prActionRows,
    ),
    fileRoots: [...cloud.fileRoots, ...remoteLeg.fileRoots],
    fileRootsLoading: mergeOptionalRecord(
      cloud.fileRootsLoading,
      remoteLeg.fileRootsLoading,
    ),
    fileRootsFailed: mergeOptionalRecord(
      cloud.fileRootsFailed,
      remoteLeg.fileRootsFailed,
    ),
    filePreviews: { ...cloud.filePreviews, ...remoteLeg.filePreviews },
    fileTree: { ...cloud.fileTree, ...remoteLeg.fileTree },
    fileTreeByScope: mergeOptionalRecord(
      cloud.fileTreeByScope,
      remoteLeg.fileTreeByScope,
    ),
    fileTreeTruncated: mergeOptionalRecord(
      cloud.fileTreeTruncated,
      remoteLeg.fileTreeTruncated,
    ),
    fileSavedCopies: mergeOptionalRecord(
      cloud.fileSavedCopies,
      remoteLeg.fileSavedCopies,
    ),
    fileTreeRevisionByRoot: mergeOptionalRecord(
      cloud.fileTreeRevisionByRoot,
      remoteLeg.fileTreeRevisionByRoot,
    ),
    worktreeSummaries: [
      ...cloud.worktreeSummaries,
      ...remoteLeg.worktreeSummaries,
    ],
    completedCommandIds: [
      ...cloud.completedCommandIds,
      ...remoteLeg.completedCommandIds,
    ],
    completedCommandResults: {
      ...cloud.completedCommandResults,
      ...remoteLeg.completedCommandResults,
    },
    failedCommandRefusals: {
      ...cloud.failedCommandRefusals,
      ...remoteLeg.failedCommandRefusals,
    },
    failedCommandErrors: {
      ...cloud.failedCommandErrors,
      ...remoteLeg.failedCommandErrors,
    },
    ...(sessionModels ? { availableModels: sessionModels } : {}),
    ...(sessionProviders ? { providerAvailability: sessionProviders } : {}),
    ...(remoteLeg.worktreeChatLists === undefined
      ? {}
      : { worktreeChatLists: remoteLeg.worktreeChatLists }),
    refreshing: cloud.refreshing || remoteLeg.refreshing,
    viewMode: cloud.viewMode ?? remoteLeg.viewMode,
    connectionStatus: cloud.connectionStatus,
  };
}
