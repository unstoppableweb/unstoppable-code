import { useEffect, useMemo, useState } from 'react';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type {
  ExecutionSummary,
  PipelineInfo,
} from '@canopy/execution-engine/types/pipeline';
import type { WorkflowTarget } from '@canopy/pipeline-interop/workflow-target';
import type { SharedAutomationSummary } from '@canopy/protocol/automations';
import type {
  WorkflowLibraryRow,
  WorkflowLibraryRunsIn,
} from '@canopy/ui-app/workflows';
import { useBotIdentityDirectory } from '@canopy/ui-shared/components';
import { useSharedAutomationList } from '@/hooks/useSharedAutomationList';
import type { SharedCloudListState } from '@/hooks/useSharedPipelineList';
import { isCanopyCloudConnected } from '@/lib/canopy-cloud';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import {
  pipelineLibraryKey,
  projectLibraryRows,
  sharedAutomationLibraryKey,
  workflowTargetRunsIn,
  type LibrarySharedAutomation,
  type LibrarySharer,
} from '@/lib/workflows/library-projection';
import { automationLibraryKey } from '@/lib/workflows/run-feed';
import { useProjectsStore } from '@/stores/projectsStore';
import { useWorkflowLastOpenedStore } from '@/stores/workflowLastOpenedStore';
import type { AutomationsPageBodyApi } from '../../pages/AutomationsPage';
import type { PipelinesPageListApi } from '../../pages/PipelinesPage';
import { getAutomationNextRun } from '../../panels/automations/automations-panel-data';
import { useChatTabTitles } from '../runs/useWorkflowRunFeed';
import {
  useLibraryProjectPlace,
  type LibraryProjectPlace,
} from './libraryProjectPlace';

export type WorkflowLibraryTarget =
  | { readonly kind: 'automation'; readonly activity: ScheduledActivity }
  | { readonly kind: 'pipeline'; readonly pipeline: PipelineInfo }
  | {
      readonly kind: 'shared-automation';
      readonly share: SharedAutomationSummary;
    };

export interface WorkflowLibraryData {
  readonly rows: readonly WorkflowLibraryRow[];
  readonly targets: ReadonlyMap<string, WorkflowLibraryTarget>;
  readonly sharedLoadFailed: boolean;
  readonly loading: boolean;
  readonly countReady: boolean;
  readonly refreshSharedAutomations: () => Promise<void>;
  readonly projectPlace: LibraryProjectPlace;
  readonly runsInByActivityId: ReadonlyMap<string, WorkflowLibraryRunsIn>;
}

function sharerOf(
  owner: SharedAutomationSummary['owner'],
): LibrarySharer | undefined {
  if (owner.type === 'system' || !owner.name) return undefined;
  return { name: owner.name, isPerson: owner.type === 'user' };
}

interface ShareListProgress {
  readonly cloudAccount: SharedCloudListState['cloudAccount'];
  readonly cloudLoading: boolean;
  readonly loaded: boolean;
  readonly loading: boolean;
  readonly loadingMore: boolean;
  readonly nextCursor: string | null;
  readonly error: string | null;
}

function shareListSettled(list: ShareListProgress): boolean {
  if (list.cloudLoading) return false;
  if (!isCanopyCloudConnected(list.cloudAccount)) return true;
  if (list.error !== null) return true;
  return (
    list.loaded &&
    !list.loading &&
    !list.loadingMore &&
    list.nextCursor === null
  );
}

const NO_WORKFLOW_TARGETS: ReadonlyMap<string, WorkflowTarget> = new Map();

export interface WorkflowTargetsRead {
  readonly targets: ReadonlyMap<string, WorkflowTarget>;
  readonly status: 'loading' | 'ok' | 'failed';
}

const TARGETS_LOADING: WorkflowTargetsRead = {
  targets: NO_WORKFLOW_TARGETS,
  status: 'loading',
};

export function useWorkflowTargetsRead(
  activities: readonly ScheduledActivity[],
  enabled = true,
  attempt = 0,
): WorkflowTargetsRead {
  const [read, setRead] = useState(TARGETS_LOADING);
  useEffect(() => {
    const api =
      typeof window !== 'undefined' ? window.api?.automations : undefined;
    if (api === undefined || !enabled) return undefined;
    let live = true;
    api.list({ includeWorkflowTargets: true }).then(
      (response) => {
        if (!live) return;
        const next = new Map<string, WorkflowTarget>();
        for (const activity of response.activities) {
          if (activity.target !== undefined)
            next.set(activity.id, activity.target);
        }
        setRead({ targets: next, status: 'ok' });
      },
      () => {
        if (live) setRead({ targets: NO_WORKFLOW_TARGETS, status: 'failed' });
      },
    );
    return (): void => {
      live = false;
    };
  }, [activities, enabled, attempt]);
  return enabled ? read : TARGETS_LOADING;
}

export function useWorkflowTargets(
  activities: readonly ScheduledActivity[],
  enabled = true,
): ReadonlyMap<string, WorkflowTarget> {
  const { targets } = useWorkflowTargetsRead(activities, enabled);
  return enabled ? targets : NO_WORKFLOW_TARGETS;
}

export function useWorkflowLibraryRows(
  pipelines: PipelinesPageListApi,
  automations: AutomationsPageBodyApi,
  executions: readonly ExecutionSummary[],
  now: number,
): WorkflowLibraryData {
  const projects = useProjectsStore((state) => state.projects);
  const projectPlace = useLibraryProjectPlace();
  const projectCwd =
    projectPlace.kind === 'worktree' &&
    pipelines.projectContext?.worktree.worktreeId === projectPlace.worktreeId
      ? pipelines.projectContext.cwd
      : undefined;
  const currentWorktreeName =
    projectPlace.kind === 'worktree' ? projectPlace.worktreeName : undefined;
  const chatTitles = useChatTabTitles();
  const botDirectory = useBotIdentityDirectory();
  const lastOpened = useWorkflowLastOpenedStore((state) => state.openedAt);
  const sharedAutomations = useSharedAutomationList();

  const automationSharesReady =
    isCanopyCloudConnected(sharedAutomations.cloudAccount) &&
    !sharedAutomations.loaded &&
    !sharedAutomations.loading;
  const refreshSharedAutomations = sharedAutomations.refreshShared;
  useEffect(() => {
    if (automationSharesReady) void refreshSharedAutomations();
  }, [automationSharesReady, refreshSharedAutomations]);
  const pipelineSharesReady =
    isCanopyCloudConnected(pipelines.shared.cloudAccount) &&
    !pipelines.shared.loaded &&
    !pipelines.shared.loading;
  const refreshSharedPipelines = pipelines.refreshSharedList;
  const pipelineCloudAccount = pipelines.shared.cloudAccount;
  const viewerId = isCanopyCloudConnected(pipelineCloudAccount)
    ? (pipelineCloudAccount?.account?.id ?? null)
    : null;
  useEffect(() => {
    if (pipelineSharesReady) void refreshSharedPipelines();
  }, [pipelineSharesReady, refreshSharedPipelines]);

  const moreAutomationShares =
    sharedAutomations.loaded &&
    !sharedAutomations.loading &&
    !sharedAutomations.loadingMore &&
    sharedAutomations.nextCursor !== null &&
    sharedAutomations.error === null;
  const loadMoreSharedAutomations = sharedAutomations.loadMoreShared;
  useEffect(() => {
    if (moreAutomationShares) void loadMoreSharedAutomations();
  }, [loadMoreSharedAutomations, moreAutomationShares]);
  const morePipelineShares =
    pipelines.shared.loaded &&
    !pipelines.shared.loading &&
    !pipelines.shared.loadingMore &&
    pipelines.shared.nextCursor !== null &&
    pipelines.shared.error === null;
  const loadMoreSharedPipelines = pipelines.loadMoreSharedList;
  useEffect(() => {
    if (morePipelineShares) void loadMoreSharedPipelines();
  }, [loadMoreSharedPipelines, morePipelineShares]);

  const countReady =
    !automations.loading &&
    !pipelines.loading &&
    shareListSettled(sharedAutomations) &&
    shareListSettled(pipelines.shared);

  const { scope, scopedActivities, recentRuns } = automations;
  const allActivities = automations.activities;
  const targetsRead = useWorkflowTargetsRead(allActivities);
  const workflowTargets = targetsRead.targets;
  const targetsPending =
    targetsRead.status === 'loading' && allActivities.length > 0;
  return useMemo(() => {
    const projectsById = new Map(
      projects.map((project) => [project.id, project]),
    );
    const projectName = (projectId: string): string | undefined => {
      const project = projectsById.get(projectId);
      return project ? getWorkspaceDisplayName(project) : undefined;
    };
    const runsInByActivityId = new Map<string, WorkflowLibraryRunsIn>();
    for (const activity of allActivities) {
      const runsIn = workflowTargetRunsIn(
        workflowTargets.get(activity.id),
        projectName,
      );
      if (runsIn !== undefined) runsInByActivityId.set(activity.id, runsIn);
    }
    const listedPipelines = [
      ...pipelines.pipelines.filter(
        (pipeline) => pipeline.source !== 'curated',
      ),
      ...pipelines.shared.rows,
    ];
    const shares = sharedAutomations.automations.filter(scope.shareInContext);
    const targets = new Map<string, WorkflowLibraryTarget>();
    for (const activity of scopedActivities) {
      targets.set(automationLibraryKey(activity.id), {
        kind: 'automation',
        activity,
      });
    }
    for (const pipeline of listedPipelines) {
      targets.set(pipelineLibraryKey(pipeline), { kind: 'pipeline', pipeline });
    }
    for (const share of shares) {
      targets.set(sharedAutomationLibraryKey(share.id), {
        kind: 'shared-automation',
        share,
      });
    }
    const sharersByRemoteId = new Map(
      sharedAutomations.automations.map((share) => [
        share.id,
        sharerOf(share.owner),
      ]),
    );
    const rows = projectLibraryRows({
      activities: scopedActivities,
      viewerId,
      installedRemoteIds: new Set(
        allActivities.flatMap((activity) =>
          activity.installedFrom ? [activity.installedFrom.remoteId] : [],
        ),
      ),
      recentRuns,
      pipelines: listedPipelines,
      ownedPipelineIds: new Set(
        allActivities.flatMap((activity) =>
          activity.ownedPipeline ? [activity.ownedPipeline.pipelineId] : [],
        ),
      ),
      disabledPipelineIds: pipelines.disabledPipelineIds,
      executions,
      sharedAutomations: shares.map((share): LibrarySharedAutomation => ({
        remoteId: share.id,
        name: share.name,
        triggerKind: share.triggerKind,
        actionType: share.actionType,
        sharer: sharerOf(share.owner),
        createdById: share.createdBy?.id,
        updatedAt: share.updatedAt,
      })),
      now,
      currentProjectId: pipelines.projectId,
      ...(currentWorktreeName && projectCwd
        ? { currentWorktree: { name: currentWorktreeName, cwd: projectCwd } }
        : {}),
      nextRun: getAutomationNextRun,
      projectName,
      botName: (botId) => botDirectory?.get(botId)?.name,
      lastOpenedAt: (pipelineId) => lastOpened[pipelineId],
      chatTitle: (projectId, worktreeId, chatId) =>
        chatTitles[`${projectId}/${worktreeId}/${chatId}`],
      sharerForInstalled: (activity) =>
        activity.installedFrom
          ? sharersByRemoteId.get(activity.installedFrom.remoteId)
          : undefined,
      workflowTarget: (activity) => workflowTargets.get(activity.id),
    });
    return {
      rows,
      targets,
      sharedLoadFailed:
        sharedAutomations.error !== null || pipelines.shared.error !== null,
      loading:
        automations.loading ||
        (pipelines.loading && rows.length === 0) ||
        targetsPending,
      countReady,
      refreshSharedAutomations,
      projectPlace,
      runsInByActivityId,
    };
  }, [
    currentWorktreeName,
    projectCwd,
    projectPlace,
    botDirectory,
    viewerId,
    automations.loading,
    countReady,
    executions,
    now,
    pipelines.disabledPipelineIds,
    pipelines.loading,
    pipelines.pipelines,
    pipelines.projectId,
    pipelines.shared.error,
    pipelines.shared.rows,
    projects,
    recentRuns,
    refreshSharedAutomations,
    scope.shareInContext,
    scopedActivities,
    sharedAutomations.automations,
    sharedAutomations.error,
    chatTitles,
    lastOpened,
    allActivities,
    targetsPending,
    workflowTargets,
  ]);
}
