import {
  getHookTriggerDisplayName,
  listRunnableHooks,
  type HookAction,
  type HookOverrides,
} from '@canopy/desktop-shared/hooks';
import type {
  ScheduledActivity,
  SidebarItem,
  WorktreeEffectiveOverrides,
} from '@canopy/desktop-shared/types';
import type {
  ExecutionSummary,
  PipelineInfo,
  PipelineTriggerType,
} from '@canopy/execution-engine/types/pipeline';
import type {
  PipelineStartKind,
  PipelineTriggerHookRow,
  WorkflowRunRow,
} from '@canopy/ui-app/workflows';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import {
  automationTrigger,
  findTargetPipeline,
  pipelineLibraryKey,
} from './library-projection';

export function pipelineStartKinds(
  types: readonly PipelineTriggerType[] | undefined,
): readonly PipelineStartKind[] {
  const kinds: PipelineStartKind[] = [];
  if (!types || types.length === 0 || types.includes('dispatch')) {
    kinds.push('manual');
  }
  if (types?.includes('plan_ready')) kinds.push('plan-approved');
  if (types?.includes('task_ready')) kinds.push('task-ready');
  if (types?.includes('workflow')) kinds.push('workflow');
  return kinds;
}

export interface PipelineHookRow extends PipelineTriggerHookRow {
  readonly projectId: string;
}

function trimRelativePath(path: string): string {
  return path.replace(/^\.\//, '');
}

function hookActionRunsPipeline(
  action: HookAction,
  pipeline: PipelineInfo,
): boolean {
  if (action.type !== 'pipeline') return false;
  switch (action.source) {
    case 'bundled':
      return pipeline.source === 'bundled' && action.id === pipeline.id;
    case 'local':
      return pipeline.source === 'user' && action.id === pipeline.id;
    case 'curated':
      return pipeline.source === 'curated' && action.id === pipeline.id;
    case 'project':
      return (
        pipeline.source === 'project' &&
        trimRelativePath(action.id) === trimRelativePath(pipeline.filename)
      );
  }
}

function projectRoots(project: SidebarItem): readonly string[] {
  switch (project.type) {
    case 'single-repo':
      return [project.repoPath];
    case 'multi-repo':
      return [
        ...(project.sourceRepoPath ? [project.sourceRepoPath] : []),
        ...project.repos.map((repo) => repo.repoPath),
      ];
    case 'cowork':
      return [];
  }
}

function underRoot(filePath: string, root: string): boolean {
  const base = root.endsWith('/') ? root : `${root}/`;
  return filePath.startsWith(base);
}

interface HookScopeSource {
  readonly scope: string;
  readonly repoName?: string;
  readonly overrides: readonly (HookOverrides | undefined)[];
}

function hookScopes(project: SidebarItem): readonly HookScopeSource[] {
  if (project.type === 'cowork') return [];
  const worktrees: readonly WorktreeEffectiveOverrides[] = Object.values(
    project.worktreeEffective ?? {},
  );
  switch (project.type) {
    case 'single-repo':
      return [
        {
          scope: 'project',
          overrides: [
            project.effectiveHooks,
            ...worktrees.map((entry) => entry.effectiveHooks),
          ],
        },
      ];
    case 'multi-repo':
      return [
        {
          scope: 'workspace-root',
          overrides: [
            project.effectiveHooks,
            ...worktrees.map((entry) => entry.effectiveHooks),
          ],
        },
        ...project.repos.map((repo) => ({
          scope: `workspace-repo:${repo.id}`,
          repoName: repo.name,
          overrides: [
            repo.effectiveHooks,
            ...worktrees.map((entry) => entry.repos?.[repo.id]?.effectiveHooks),
          ],
        })),
      ];
  }
}

export function hooksRunningPipeline(
  projects: readonly SidebarItem[],
  pipeline: PipelineInfo,
  locale?: string,
): readonly PipelineHookRow[] {
  const filePath = pipeline.filePath;
  const owners =
    pipeline.source === 'project' && filePath
      ? projects.filter((project) =>
          projectRoots(project).some((root) => underRoot(filePath, root)),
        )
      : [];
  const candidates = owners.length > 0 ? owners : projects;
  const rows = new Map<string, PipelineHookRow>();
  for (const project of candidates) {
    const projectName = getWorkspaceDisplayName(project);
    for (const source of hookScopes(project)) {
      for (const overrides of source.overrides) {
        for (const hook of listRunnableHooks(overrides)) {
          if (
            !hook.actions.some((action) =>
              hookActionRunsPipeline(action, pipeline),
            )
          ) {
            continue;
          }
          const key = `${project.id}:${source.scope}:${hook.triggerName}`;
          if (rows.has(key)) continue;
          rows.set(key, {
            key,
            projectId: project.id,
            eventLabel: getHookTriggerDisplayName(hook.triggerName),
            where: source.repoName
              ? `${projectName} · ${source.repoName}`
              : projectName,
          });
        }
      }
    }
  }
  return Array.from(rows.values()).sort(
    (a, b) =>
      a.where.localeCompare(b.where, locale) ||
      a.eventLabel.localeCompare(b.eventLabel, locale) ||
      a.key.localeCompare(b.key),
  );
}

export interface PipelineAutomationRow {
  readonly activity: ScheduledActivity;
  readonly scheduleText: string;
  readonly enabled: boolean;
}

export interface PipelineAutomationsOptions {
  readonly pipelines: readonly PipelineInfo[];
  readonly locale?: string;
}

function targetOf(
  activity: ScheduledActivity,
  pipelines: readonly PipelineInfo[],
): PipelineInfo | undefined {
  return activity.action.type === 'worktree_pipeline'
    ? findTargetPipeline(activity.action, pipelines)
    : undefined;
}

function runsPipeline(
  activity: ScheduledActivity,
  pipelineKey: string,
  pipelines: readonly PipelineInfo[],
): boolean {
  const target = targetOf(activity, pipelines);
  return target !== undefined && pipelineLibraryKey(target) === pipelineKey;
}

export function automationsRunningPipeline(
  activities: readonly ScheduledActivity[],
  pipeline: PipelineInfo,
  { pipelines, locale }: PipelineAutomationsOptions,
): readonly PipelineAutomationRow[] {
  const key = pipelineLibraryKey(pipeline);
  return activities
    .filter((activity) => runsPipeline(activity, key, pipelines))
    .map((activity) => ({
      activity,
      scheduleText: automationTrigger(activity, locale).text,
      enabled: activity.enabled,
    }))
    .sort(
      (a, b) =>
        a.activity.name.localeCompare(b.activity.name, locale) ||
        a.activity.id.localeCompare(b.activity.id),
    );
}

export interface PipelineRunsOptions {
  readonly pipelines: readonly PipelineInfo[];
  readonly activities: readonly ScheduledActivity[];
  readonly executions: readonly ExecutionSummary[];
  readonly scheduleIds?: ReadonlySet<string>;
}

function linkedExecutionRunsPipeline(
  executionId: string,
  activity: ScheduledActivity | undefined,
  pipeline: PipelineInfo,
  executionsById: ReadonlyMap<string, ExecutionSummary>,
  pipelines: readonly PipelineInfo[],
): boolean {
  const key = pipelineLibraryKey(pipeline);
  const execution = executionsById.get(executionId);
  const target = activity ? targetOf(activity, pipelines) : undefined;
  if (execution === undefined) {
    return target !== undefined && pipelineLibraryKey(target) === key;
  }
  if (execution.pipeline_id !== pipeline.id) return false;
  return (
    target === undefined ||
    target.id !== execution.pipeline_id ||
    pipelineLibraryKey(target) === key
  );
}

export function runsForPipeline(
  rows: readonly WorkflowRunRow[],
  pipeline: PipelineInfo,
  { pipelines, activities, executions, scheduleIds }: PipelineRunsOptions,
): readonly WorkflowRunRow[] {
  const activitiesById = new Map(
    activities.map((activity) => [activity.id, activity]),
  );
  const executionsById = new Map(
    executions.map((execution) => [execution.id, execution]),
  );
  return rows.filter((row) => {
    switch (row.kind) {
      case 'pipeline':
        return row.summary.pipeline_id === pipeline.id;
      case 'automation':
        if (scheduleIds?.has(row.activityId) === true) return true;
        return (
          row.linkedExecutionId !== undefined &&
          linkedExecutionRunsPipeline(
            row.linkedExecutionId,
            activitiesById.get(row.activityId),
            pipeline,
            executionsById,
            pipelines,
          )
        );
      case 'watcher':
        return false;
    }
  });
}

export function pipelineUserCount(
  pipeline: PipelineInfo,
  {
    activities,
    pipelines,
    hookCount,
  }: {
    readonly activities: readonly ScheduledActivity[];
    readonly pipelines: readonly PipelineInfo[];
    readonly hookCount: number;
  },
): number {
  const own = new Set(
    pipeline.source === 'user'
      ? activities.flatMap((activity) =>
          activity.workflowSchedule?.pipelineId === pipeline.id
            ? [activity.id]
            : [],
        )
      : [],
  );
  const direct = automationsRunningPipeline(activities, pipeline, {
    pipelines,
  }).filter((row) => !own.has(row.activity.id)).length;
  return (
    direct +
    (own.size > 0 ? 1 : 0) +
    hookCount +
    (pipeline.workflowCallers ?? 0)
  );
}

export function sharedPipelineDuplicateOffered(
  pipeline: PipelineInfo,
  {
    activities,
    activitiesLoaded,
  }: {
    readonly activities: readonly ScheduledActivity[];
    readonly activitiesLoaded: boolean;
  },
): boolean {
  if (pipeline.source !== 'user' || !activitiesLoaded) return false;
  return !activities.some(
    (activity) =>
      activity.workflowSchedule?.pipelineId === pipeline.id &&
      activity.installedFrom?.capabilityPackage !== undefined,
  );
}
