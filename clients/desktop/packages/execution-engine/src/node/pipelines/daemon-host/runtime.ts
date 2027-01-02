import { readFile, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES } from '@canopy/protocol/canopy-core';
import {
  getProjectActionsDir,
  getProjectActionsDirCandidates,
  getProjectPipelinesDir,
  getProjectPipelinesDirCandidates,
} from '@canopy/execution-engine/node/pipelines/config-paths';
import type {
  ExecutionResourceMonitor,
  ExecutionRunPlanPersistence,
  ExecutionRuntime,
  PipelineHostActions,
  PipelineStepNotification,
  ResolvePipelineTargetRequest,
  ResolvePipelineTargetResult,
} from '../executor/types';
import type { CodexRuntimeService } from '../../codex-runtime';
import { readContainedFile } from '../../lib/contained-file';
import { isPathInside } from '../../lib/path-safety';
import type { DaemonAgentSettingsPort } from './agent-settings';
import { runCodexPipelinePromptWith } from '../codex-pipeline-prompt';
import { savedPairedDeviceProjects } from '../paired-device-projects';
import type { DaemonPipelineOwnerPorts } from './owner-ports';
import {
  childAwarePluginCollectionResolver,
  type ChildCapabilityStore,
} from './child-capabilities';
import type { OwnerChildPorts } from './owner-children';
import { resolvePipelineHostRunTempRoot } from './run-temp';
import type { ResolvedPipelinePluginCollectionSnapshot } from '@canopy/execution-engine/types/pipeline';

export interface DaemonPipelineWorktree {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly path: string;
}

export interface DaemonPipelineRuntimeOptions {
  readonly nativeModelPlan?: ExecutionRuntime['nativeModelPlan'];
  readonly executionsDir: string;
  readonly bundledActionsDir: string;
  readonly processEnvironment: Readonly<Record<string, string>>;
  readonly withoutApp?: true;
  readonly openAgentStep?: ExecutionRuntime['openAgentStep'];
  readonly agentSettings?: DaemonAgentSettingsPort;
  readonly admitLocalSandboxWrite?: ExecutionRuntime['admitLocalSandboxWrite'];
  readonly nodeProcess?: ExecutionRuntime['nodeProcess'];
  readonly tsxCli?: string;
  readonly resourceMonitor?: ExecutionResourceMonitor;
  readonly worktree?: DaemonPipelineWorktree;
  readonly pipelineHostActions?: PipelineHostActions;
  readonly pipelineBotModeSteps?: ExecutionRuntime['pipelineBotModeSteps'];
  readonly owner?: DaemonPipelineOwnerPorts;
  readonly plans?: ExecutionRunPlanPersistence;
  readonly executionId?: string;
  readonly planFile?: { readonly path: string; readonly root: string };
  readonly runFilesMaxBytes?: number;
  readonly confinesPlanFiles?: boolean;
  readonly codexRuntime?: () => CodexRuntimeService;
  readonly pluginCollections?: Readonly<
    Record<string, ResolvedPipelinePluginCollectionSnapshot>
  >;
  readonly childCapabilities?: Pick<ChildCapabilityStore, 'of'>;
  readonly reportPrecommitFailures?: NonNullable<
    ExecutionRuntime['onStepPostProcess']
  >;
  readonly onStepNotifications?: (
    stepId: string,
    notifications: readonly PipelineStepNotification[],
  ) => void;
  readonly delegateChildPipeline?: ExecutionRuntime['delegateChildPipeline'];
  readonly isolatedJobs?: ExecutionRuntime['isolatedJobs'];
  readonly isolatedVariant?: ExecutionRuntime['isolatedVariant'];
  readonly admitChildPipeline?: ExecutionRuntime['admitChildPipeline'];
  readonly ownerChildPorts?: OwnerChildPorts;
  readonly admitStep?: ExecutionRuntime['admitStep'];
  readonly resolveChildWorktree?: ExecutionRuntime['resolvePipelineTarget'];
}

function noCodexRuntime(): CodexRuntimeService {
  throw new Error('The background service has no Codex runtime.');
}

export function resolveVerifiedWorktree(
  worktree: DaemonPipelineWorktree | undefined,
  request: ResolvePipelineTargetRequest,
  resolveChildWorktree?: DaemonPipelineRuntimeOptions['resolveChildWorktree'],
): Promise<ResolvePipelineTargetResult> {
  const requested = request.requested;
  if (
    !worktree ||
    requested.scope !== 'worktree' ||
    requested.workspace_id !== worktree.workspaceId ||
    requested.worktree.id !== worktree.worktreeId
  )
    return resolveChildWorktree
      ? resolveChildWorktree(request)
      : Promise.reject(
          new Error(
            'The background workflow service runs only its own worktree.',
          ),
        );
  return Promise.resolve({
    cwd: worktree.path,
    scope: 'worktree',
    target: {
      scope: 'worktree',
      workspace_id: worktree.workspaceId,
      worktree_id: worktree.worktreeId,
      path: worktree.path,
      created: false,
    },
    projectId: worktree.workspaceId,
    worktreeId: worktree.worktreeId,
    repoPath: worktree.path,
  });
}

function planFileReader({
  executionsDir,
  executionId,
  planFile,
  runFilesMaxBytes = WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES,
  confinesPlanFiles = false,
}: Pick<
  DaemonPipelineRuntimeOptions,
  | 'executionsDir'
  | 'executionId'
  | 'planFile'
  | 'runFilesMaxBytes'
  | 'confinesPlanFiles'
>): (filePath: string) => Promise<Buffer> {
  let realExecutions: Promise<string> | undefined;
  return async (filePath) => {
    if (!path.isAbsolute(filePath))
      throw new Error('Only the steps of the run open a relative file name.');
    if (planFile && filePath === planFile.path)
      return readContainedFile(
        planFile.root,
        filePath,
        WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES,
      );
    if (executionId === undefined) return readFile(filePath);
    const run =
      confinesPlanFiles && isPathInside(executionsDir, filePath)
        ? (path.relative(executionsDir, filePath).split(path.sep)[0] ?? '')
        : executionId;
    const folder = path.join(executionsDir, run);
    if (!isPathInside(folder, filePath)) {
      if (confinesPlanFiles)
        throw new Error('The file is not one that this run was given.');
      return readFile(filePath);
    }
    realExecutions ??= realpath(executionsDir);
    const root = path.join(await realExecutions, run);
    return readContainedFile(
      root,
      path.join(root, path.relative(folder, filePath)),
      runFilesMaxBytes,
    );
  };
}

export function createDaemonPipelineRuntime(
  options: DaemonPipelineRuntimeOptions,
): ExecutionRuntime {
  return {
    bundledActionsDir: options.bundledActionsDir,
    executionsDir: options.executionsDir,
    tempRootDir: resolvePipelineHostRunTempRoot(),
    getProjectActionsDir,
    getProjectActionsDirCandidates,
    getProjectPipelinesDir,
    getProjectPipelinesDirCandidates,
    processEnvironment: options.processEnvironment,
    ...(options.admitLocalSandboxWrite && {
      admitLocalSandboxWrite: options.admitLocalSandboxWrite,
    }),
    ...(options.nodeProcess && { nodeProcess: options.nodeProcess }),
    ...(options.tsxCli && { tsxCli: options.tsxCli }),
    ...(options.resourceMonitor && {
      resourceMonitor: options.resourceMonitor,
    }),
    ...(options.pipelineHostActions && {
      pipelineHostActions: options.pipelineHostActions,
    }),
    ...(options.pipelineBotModeSteps && {
      pipelineBotModeSteps: options.pipelineBotModeSteps,
    }),
    ...(options.plans && { runPlanPersistence: options.plans }),
    readPlanFile: planFileReader(options),
    ...((options.onStepNotifications || options.reportPrecommitFailures) && {
      onStepPostProcess: stepPostProcess(
        options.onStepNotifications,
        options.reportPrecommitFailures,
      ),
    }),
    resolvePipelineTarget: (request) =>
      resolveVerifiedWorktree(
        options.worktree,
        request,
        options.resolveChildWorktree,
      ),
    ...(options.isolatedJobs && { isolatedJobs: options.isolatedJobs }),
    ...(options.isolatedVariant && {
      isolatedVariant: options.isolatedVariant,
    }),
    ...(options.delegateChildPipeline && {
      delegateChildPipeline: options.delegateChildPipeline,
    }),
    ...(options.admitChildPipeline && {
      admitChildPipeline: options.admitChildPipeline,
    }),
    ...options.ownerChildPorts,
    ...(options.admitStep && { admitStep: options.admitStep }),
    ...(options.withoutApp && { withoutApp: options.withoutApp }),
    ...(options.openAgentStep && { openAgentStep: options.openAgentStep }),
    ...(options.agentSettings && {
      checkAgentSettings: options.agentSettings.check,
    }),
    ...((options.pluginCollections !== undefined ||
      options.childCapabilities !== undefined) && {
      resolvePipelinePluginCollections: childAwarePluginCollectionResolver(
        options.pluginCollections ?? {},
        options.childCapabilities ?? null,
      ),
    }),
    nativeModelPlan: options.nativeModelPlan,
    pairedDeviceProjects: savedPairedDeviceProjects(
      path.dirname(options.executionsDir),
    ),
    isModelBlockedByOrgPolicy: () => Promise.resolve(true),
    isOrgModelPolicyActive: () => Promise.resolve(true),
    ...(options.owner &&
      ownerModelPorts(
        options.owner,
        options.codexRuntime,
        options.agentSettings,
      )),
  };
}

function stepPostProcess(
  forward: DaemonPipelineRuntimeOptions['onStepNotifications'],
  reportPrecommitFailures: DaemonPipelineRuntimeOptions['reportPrecommitFailures'],
): NonNullable<ExecutionRuntime['onStepPostProcess']> {
  return async (ctx) => {
    if (forward && ctx.notifications?.length)
      forward(ctx.step.id, ctx.notifications);
    await reportPrecommitFailures?.(ctx);
  };
}

function ownerModelPorts(
  owner: DaemonPipelineOwnerPorts,
  codexRuntime: (() => CodexRuntimeService) | undefined,
  agentSettings: DaemonAgentSettingsPort | undefined,
): Partial<ExecutionRuntime> {
  const { codex, ...ports } = owner;
  return {
    ...ports,
    codexPromptRunner: {
      runCodexPrompt: (request) =>
        runCodexPipelinePromptWith(request, {
          ...codex,
          runtime: codexRuntime ?? noCodexRuntime,
          ...(agentSettings && {
            noteWrites: agentSettings.noteWrites,
            checkSettings: agentSettings.checkCodex,
          }),
        }),
    },
  };
}
