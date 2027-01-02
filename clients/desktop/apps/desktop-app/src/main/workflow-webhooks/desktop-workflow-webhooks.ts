import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import {
  WorkflowWebhookAuthority,
  WorkflowWebhookStore,
  isWorkflowWebhookComputerCall,
  serveWorkflowWebhookCall,
  type WorkflowWebhookBrowserUse,
  type WorkflowWebhookExecutionSnapshot,
  type WorkflowWebhookHostPorts,
  type WorkflowWebhookWorkflowSource,
} from '@canopy/core-runtime/node/pipeline/workflow-webhooks';
import { loadExecutionStateRevision } from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import type {
  ExecutionState,
  Pipeline,
} from '@canopy/execution-engine/types/pipeline';
import {
  damagedCopiesOf,
  damagedCopyPath,
  pruneDamagedCopies,
} from '@canopy/execution-engine/node/lib/damaged-copies';
import { BROWSER_ACTIONS_USES } from '@canopy/execution-engine/pipelines/host-browser-actions';
import {
  PIPELINE_HOST_FAILURE_REASON_OUTPUT,
  type PipelineHostFailureReason,
} from '@canopy/execution-engine/pipelines/host-actions';
import type { PipelineAutomationAction } from '@canopy/desktop-shared/lib/automation-pipeline-target';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import { isReservedProjectId } from '@canopy/protocol/chat-targets';
import { redactSecrets } from '@canopy/protocol/secret-redaction';
import {
  WORKFLOW_WEBHOOK_LIMITS,
  type WorkflowWebhookCatalogProject,
  type WorkflowWebhookDestination,
  type WorkflowWebhookPauseReason,
  type WorkflowWebhookWorkflowRef,
} from '@canopy/protocol/workflow-webhooks';
import { writeFileAtomically } from '../lib/atomic-file';
import { findFailedRun } from '../pipelines/failed-run';
import { isExecutionRunningAnywhere } from '../pipelines/pipeline-execution-registry';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir, getWorkflowWebhookBindingsPath } from '../lib/paths';

export const WORKFLOW_WEBHOOKS_FLAG_KEY = 'canopy-desktop-webhook-workflows';

const PROJECT_DISCOVERY_LIMITS = {
  maxEntries: 5_000,
  maxFiles: 200,
  maxBytes: 4 * 1024 * 1024,
  maxSerializedBytes: 4 * 1024 * 1024,
} as const;

export function workflowWebhookAction(
  workflow: WorkflowWebhookWorkflowRef,
  destination: WorkflowWebhookDestination,
  inputs?: Readonly<Record<string, string>>,
): PipelineAutomationAction {
  const target =
    destination.kind === 'global'
      ? { target: { kind: 'global' as const } }
      : destination.kind === 'project'
        ? {
            target: { kind: 'project' as const },
            workspaceId: destination.projectId,
          }
        : {
            target: { kind: 'task' as const, taskId: destination.taskId },
            workspaceId: destination.projectId,
          };
  return {
    type: 'worktree_pipeline',
    pipelineId: workflow.pipelineId,
    pipelineSource: workflow.source,
    ...(workflow.source === 'project'
      ? {
          projectPipelineFilename: workflow.fileName,
          ...(workflow.repoId === undefined ? {} : { repoId: workflow.repoId }),
        }
      : {}),
    ...target,
    ...(inputs === undefined ? {} : { inputs: { ...inputs } }),
  };
}

export function workflowWebhookPauseReasons(
  state: Pick<ExecutionState, 'status_reasons' | 'pending_pauses'>,
): WorkflowWebhookPauseReason[] {
  const reasons = new Set<WorkflowWebhookPauseReason>();
  for (const pause of state.pending_pauses ?? [])
    reasons.add(pause.kind === 'input' ? 'input' : 'approval');
  for (const reason of state.status_reasons ?? [])
    reasons.add(
      reason.kind === 'input_required'
        ? 'input'
        : reason.kind === 'action_paused'
          ? 'approval'
          : 'other',
    );
  return [...reasons];
}

export function workflowWebhookExecutionSnapshot(
  state: ExecutionState,
  revision: number,
): WorkflowWebhookExecutionSnapshot {
  return {
    status: state.status,
    pauseReasons: workflowWebhookPauseReasons(state),
    projectId: state.project_id ?? null,
    worktreeId: state.worktree_id ?? null,
    revision,
    jobOutputs: (jobId) => {
      const group = state.job_groups?.[jobId];
      if (group?.kind === 'matrix') return { kind: 'matrix' };
      const physical = group?.variant_job_ids[0] ?? jobId;
      const job = state.jobs[physical];
      return job === undefined
        ? { kind: 'missing' }
        : { kind: 'single', outputs: job.outputs ?? {} };
    },
    ...(state.error === undefined
      ? {}
      : {
          error: state.error.slice(0, WORKFLOW_WEBHOOK_LIMITS.errorMessageMax),
        }),
  };
}

const NEEDS_SIGN_IN: PipelineHostFailureReason = 'needs_sign_in';

function browserStepNeedsSignIn(state: ExecutionState): boolean {
  if (state.status !== 'failure') return false;
  return Object.entries(state.jobs).some(
    ([jobId, job]) =>
      (job.conclusion ?? job.status) === 'failure' &&
      Object.entries(job.steps).some(
        ([stepId, step]) =>
          step.status === 'failure' &&
          (step.conclusion ?? 'failure') === 'failure' &&
          step.outputs[PIPELINE_HOST_FAILURE_REASON_OUTPUT] === NEEDS_SIGN_IN &&
          state.job_definitions[jobId]?.steps.find(({ id }) => id === stepId)
            ?.uses === BROWSER_ACTIONS_USES,
      ),
  );
}

async function workflowWebhookNeedsSignIn(
  state: ExecutionState,
  load: (executionId: string) => Promise<ExecutionState | null>,
): Promise<boolean> {
  return (
    (await findFailedRun(state, load, browserStepNeedsSignIn)) !== undefined
  );
}

async function browserUseOf(
  pipelineId: string,
  pipeline: Pipeline,
): Promise<WorkflowWebhookBrowserUse | null> {
  const [{ workflowBrowserUse }, { calledUserPipelineIdsIn }] =
    await Promise.all([
      import('../pipelines/pipeline-browser-step-approval'),
      import('../automations/workflow-schedules'),
    ]);
  return workflowBrowserUse(pipeline, pipelineId, calledUserPipelineIdsIn);
}

function revisionMilliseconds(revision: string): number {
  const mtimeNs = revision.split(':')[2];
  if (mtimeNs === undefined || !/^\d+$/.test(mtimeNs))
    throw new Error("The execution's state revision can't be read.");
  return Number(BigInt(mtimeNs) / 1_000_000n);
}

async function libraryWorkflows(): Promise<WorkflowWebhookWorkflowSource[]> {
  const store = await import('../pipelines/pipeline-service');
  const rows = store.listPipelines().data ?? [];
  return rows.flatMap((info) => {
    if (info.source !== 'user') return [];
    const read = store.getStoredPipelineBySource('user', info.id);
    return [
      {
        ref: { source: 'user' as const, pipelineId: info.id },
        name: info.name,
        ...(info.description ? { description: info.description } : {}),
        pipeline: read.success && read.data ? read.data.content : null,
      },
    ];
  });
}

function repositoryRoots(
  item: SidebarItem,
): readonly { readonly cwd: string; readonly repoId: string | undefined }[] {
  if (item.type === 'single-repo')
    return [{ cwd: item.repoPath, repoId: undefined }];
  if (item.type === 'multi-repo')
    return item.repos.map((repo) => ({ cwd: repo.repoPath, repoId: repo.id }));
  return [];
}

async function repositoryWorkflows(
  items: readonly SidebarItem[],
): Promise<WorkflowWebhookWorkflowSource[]> {
  const { readProjectPipelinesWithinBounds, loadProjectPipelineWithinBounds } =
    await import('../pipelines/project-pipeline-discovery');
  const sources: WorkflowWebhookWorkflowSource[] = [];
  for (const item of items) {
    if (isReservedProjectId(item.id)) continue;
    for (const root of repositoryRoots(item)) {
      const found = await readProjectPipelinesWithinBounds(
        root.cwd,
        PROJECT_DISCOVERY_LIMITS,
      ).catch(() => ({ pipelines: [], truncated: false }));
      for (const info of found.pipelines) {
        const fileName = info.filename;
        if (!fileName || !/^[^/\\]+\.ya?ml$/.test(fileName)) continue;
        const cwd = root.cwd;
        const pipeline =
          info.filePath === undefined
            ? null
            : await loadProjectPipelineWithinBounds(cwd, info.filePath).catch(
                () => null,
              );
        sources.push({
          ref: {
            source: 'project',
            pipelineId: info.id,
            projectId: item.id,
            ...(root.repoId === undefined ? {} : { repoId: root.repoId }),
            fileName,
          },
          name: `${info.name} · ${item.name}`,
          ...(info.description ? { description: info.description } : {}),
          pipeline,
        });
      }
    }
  }
  return sources;
}

async function destinations(
  items: readonly SidebarItem[],
): Promise<WorkflowWebhookCatalogProject[]> {
  const projects: WorkflowWebhookCatalogProject[] = [];
  for (const item of items) {
    if (isReservedProjectId(item.id)) continue;
    if (item.type === 'cowork') {
      const { listWorkEntries } = await import('../lib/cowork-work-entries');
      const entries = await listWorkEntries(item.id).catch(() => []);
      projects.push({
        projectId: item.id,
        name: item.name.slice(0, 256),
        kind: 'cowork',
        tasks: entries
          .filter((entry) => entry.status !== 'done')
          .map((entry) => ({
            taskId: entry.id,
            name: (entry.title ?? 'Task').slice(0, 256),
          })),
      });
      continue;
    }
    projects.push({
      projectId: item.id,
      name: item.name.slice(0, 256),
      kind: 'code',
      tasks: item.worktrees.map((worktree) => ({
        taskId: worktree.uuid,
        name: (worktree.displayName || worktree.branchName).slice(0, 256),
      })),
    });
  }
  return projects;
}

async function sidebarItems(): Promise<readonly SidebarItem[]> {
  const { readAllSidebarItems } = await import('../lib/sidebar-items');
  return (await readAllSidebarItems()).items;
}

export function createDesktopWorkflowWebhookPorts(
  available: () => boolean,
): WorkflowWebhookHostPorts {
  const executionsDir = (): string => join(getDataDir(), 'pipeline-executions');
  return {
    now: () => new Date(),
    available,
    listWorkflows: async () => {
      const items = await sidebarItems();
      return [
        ...(await libraryWorkflows()),
        ...(await repositoryWorkflows(items)),
      ];
    },
    readWorkflow: async (workflow, destination): Promise<Pipeline | null> => {
      const { getAutomationsService } = await import('../automations/service');
      return getAutomationsService().readWebhookWorkflow(
        workflowWebhookAction(workflow, destination),
      );
    },
    browserUse: (workflow, pipeline) =>
      browserUseOf(workflow.pipelineId, pipeline),
    listProjects: async () => destinations(await sidebarItems()),
    start: async (request) => {
      const { getAutomationsService } = await import('../automations/service');
      return getAutomationsService().startWebhookWorkflow({
        action: workflowWebhookAction(
          request.workflow,
          request.destination,
          request.inputs,
        ),
        executionId: request.executionId,
        definitionRevision: request.definitionRevision,
        initiator: {
          kind: 'webhook',
          bindingId: request.bindingId,
          runId: request.runId,
          bindingName: request.bindingName,
        },
      });
    },
    readExecution: async (executionId) => {
      const loaded = await loadExecutionStateRevision(
        executionId,
        executionsDir(),
      );
      if (loaded === null) return null;
      const needsSignIn = await workflowWebhookNeedsSignIn(
        loaded.state,
        async (id) => {
          try {
            const child = await loadExecutionStateRevision(id, executionsDir());
            return child?.state ?? null;
          } catch (error) {
            reportMainAppError(error, {
              source: 'workflow_webhook_child_run_read',
            });
            return null;
          }
        },
      );
      return {
        ...workflowWebhookExecutionSnapshot(
          loaded.state,
          revisionMilliseconds(loaded.revision),
        ),
        ...(needsSignIn ? { failureReason: 'needs_sign_in' as const } : {}),
      };
    },
    isUnsafeOutput: (value) => redactSecrets(value) !== value,
    isExecutionLive: (executionId) => isExecutionRunningAnywhere(executionId),
  };
}

let authority: WorkflowWebhookAuthority | null = null;

function desktopAuthority(): WorkflowWebhookAuthority {
  if (authority !== null) return authority;
  const store = new WorkflowWebhookStore(
    {
      path: getWorkflowWebhookBindingsPath,
      writeFileAtomically: (path, text): Promise<void> =>
        writeFileAtomically(path, text, {
          encoding: 'utf8',
          mode: 0o600,
          durable: true,
        }),
      quarantine: async (path): Promise<void> => {
        try {
          await rename(path, damagedCopyPath(path));
        } catch (error) {
          logMainProcessWarn(
            '[workflow-webhooks] could not preserve damaged records',
            error,
          );
          return;
        }
        await pruneDamagedCopies(damagedCopiesOf(path));
      },
    },
    () => new Date(),
  );
  authority = new WorkflowWebhookAuthority(
    store,
    createDesktopWorkflowWebhookPorts(() => workflowWebhooksAvailable()),
  );
  return authority;
}

let flagReader: (() => boolean) | null = null;

function workflowWebhooksAvailable(): boolean {
  return flagReader?.() ?? false;
}

async function readyAuthority(): Promise<WorkflowWebhookAuthority> {
  if (flagReader === null) {
    const { getFeatureFlagService } = await import('../feature-flags/service');
    flagReader = (): boolean =>
      getFeatureFlagService().isEnabled(WORKFLOW_WEBHOOKS_FLAG_KEY);
  }
  return desktopAuthority();
}

export async function serveDesktopWorkflowWebhookCall(
  channel: string,
  argument: unknown,
): Promise<unknown> {
  if (!isWorkflowWebhookComputerCall(channel))
    throw new Error(`Unknown workflow webhook call: ${channel}`);
  return serveWorkflowWebhookCall(await readyAuthority(), channel, argument);
}

export async function reviewedWebhookBrowserUse(
  executionId: string,
): ReturnType<WorkflowWebhookAuthority['reviewedBrowserUse']> {
  return (await readyAuthority()).reviewedBrowserUse(executionId);
}
