import { inlineRevisionRunRefusal } from './automation-pipeline-install';
import {
  isPipelineDefinitionClaimed,
  pipelineDefinitionRecoveryRefusal,
} from './pipeline-install-intents';
import {
  PIPELINE_DEFINITION_INSTALLING_MESSAGE,
  PIPELINE_DEFINITION_REMOVED_MESSAGE,
} from '@canopy/core-runtime/node/pipeline/store';
import { pipelineMarkerRefusalMessage } from './pipeline-local-metadata-store';
import { storedReviewHoldRefusal } from '../automations/workflow-schedules';
import {
  assertWorkflowRunNotHeldByRollback,
  assertWorkflowRunNotHeldNow,
} from '../automations/schedule-fail-closed-hold';
import type { PipelinePreferenceLocator } from '@canopy/execution-engine/types/pipeline';
import { savedUserChildWorkflowId } from './saved-child-workflow';
import { assertOrganizationPipelineAllowed } from '../organization-capabilities/pipeline-gate';
import {
  authorizeProjectPipelineRequest,
  readStoredPipelineContext,
} from './pipeline-install-context';
import {
  validateDependencyGraph,
  type ResourceContextInput,
} from '@canopy/execution-engine/lib/resource-context-policy';
import { withStoredPipelineDefinitionLock } from '@canopy/execution-engine/pipelines/definition-lock';
import {
  findStoredUserPipelineIdByFilename,
  getStoredPipelinePathWithSource,
  readStoredPipelineDocument,
} from '@canopy/execution-engine/pipelines/store-read';
import { realpath } from 'node:fs/promises';
import { withheldForStep } from '@canopy/core-runtime/node/agent/agent-settings';
import { claudeStarts } from '@canopy/execution-engine/node/claude/claude-query';
import type { ResolvedChildPipeline } from '@canopy/execution-engine/node/pipelines/executor/child-pipeline-resolver';
import {
  getSharedPipeline,
  getSharedPipelineForExecutionContext,
} from './canopy-server-client';
import {
  assertPipelineContext,
  pipelineResourceContextEnabled,
} from './resource-lanes';
import { classifyResourceOwner } from '@canopy/execution-engine/lib/resource-context';
import { parseSharedPipelineLocalId } from '@canopy/desktop-shared/pipelines/shared-pipeline-id';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BrowserWindow } from 'electron';
import { getDataDir } from '../lib/paths';
import { getDesktopNodeRuntime } from '../lib/node-runtime';
import { isPathInside } from '../lib/path-safety';
import {
  getBundledActionsDir,
  getBundledPipelinesDir,
  getProjectActionsDir,
  getProjectActionsDirCandidates,
  getProjectPipelinesDir,
  getProjectPipelinesDirCandidates,
  getUserPipelinesDir,
} from './config-paths';
import type {
  CursorPromptRunnerRequest,
  CursorPromptRunnerResult,
  ExecutionRuntime,
  ResolvePipelineTargetRequest,
  ResolvePipelineTargetResult,
  SpawnedProcessResult,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import {
  createDesktopLifecycleHooks,
  createDesktopStepPostProcess,
} from './execution-runtime-hooks';
import { reportPipelineEngineError } from './instrumentation';
import { pipelineRuntimePlanPersistence } from '../canopy-runtime/plan-host-writers';
import { resolvePipelinePluginCollections } from './plugin-collection-resolver';
import { resolveClaudeCompatibleInvocation } from '@canopy/desktop-shared/node/claude/ollama-claude-compatible';
import { getCodexGatewayProxyService } from '@canopy/core-runtime/node/agent/providers/codex';
import { resolveClaudeModAdmissionContext } from '@canopy/desktop-shared/node/claude/claude-mod-admission-launch';
import { readPipelineAgentEnvironmentSecretValues } from '../lib/user-environment-runtime';
import { getWorktreeCliRecord } from '../lib/worktree-service';
import { runPipelineProcessInExecutionHost } from './process-host-runner';
import { createDesktopPipelineLedgerPort } from './pipeline-ledger';
import { createDesktopPipelineHostActions } from './host-actions';
import {
  createWorkerPipelineHostActions,
  registerDesktopPipelineHostActions,
} from './pipeline-host-requests';
import {
  checkDesktopPipelineNativeGatewayRoute,
  isDesktopPipelineModelBlocked,
  isDesktopPipelineOrgPolicyActive,
  recordDesktopPipelineModelPolicyRefusal,
  resolveDesktopPipelineAgentModelAlias,
  resolveDesktopPipelineAiCreditsRouting,
  resolveDesktopPipelineHarnessInvocation,
  resolveDesktopPipelineOwnerGatewayModel,
} from './pipeline-model-invocation';
import { runCodexPipelinePromptWith } from '@canopy/execution-engine/node/pipelines/codex-pipeline-prompt';
import { savedPairedDeviceProjects } from '@canopy/execution-engine/node/pipelines/paired-device-projects';
import { desktopCodexPipelinePromptPorts } from './codex-pipeline-prompt-ports';
import { readGitHubPatEnvironmentForAgentStep } from './agent-step-github-pat';
import { createDesktopBotModeStepPort } from './bot-mode-step-port';
import {
  assertPipelineHostTargetOwner,
  createDesktopPipelineOwnershipPort,
} from './pipeline-owner-policy';

async function resolveStoredChildFile(
  filePath: string,
): Promise<ResolvedChildPipeline | undefined> {
  const userRoot = await realpath(getUserPipelinesDir()).catch(() => undefined);
  if (userRoot === undefined) return undefined;
  const resolvedPath = await realpath(filePath);
  if (!isPathInside(userRoot, resolvedPath)) return undefined;
  const filename = path.relative(userRoot, resolvedPath);
  const id = findStoredUserPipelineIdByFilename(filename);
  if (id === undefined)
    throw new Error('Couldn’t run an unpublished workflow.');
  return resolveReadyUserChild(id, { filePath, filename });
}

async function assertChildNotHeldByRollback(id: string): Promise<void> {
  await assertWorkflowRunNotHeldByRollback(id);
}

async function childHoldIds(
  pipelineId: string,
  preferenceLocator?: PipelinePreferenceLocator,
): Promise<string[]> {
  const saved = await savedUserChildWorkflowId(pipelineId, preferenceLocator);
  return saved === undefined || saved === pipelineId
    ? [pipelineId]
    : [pipelineId, saved];
}

function childHoldKey(
  pipelineId: string,
  preferenceLocator?: PipelinePreferenceLocator,
): string {
  return JSON.stringify([
    pipelineId,
    preferenceLocator?.type ?? null,
    preferenceLocator?.value ?? null,
  ]);
}

async function resolveReadyUserChild(
  id: string,
  file?: { filePath: string; filename: string },
): Promise<ResolvedChildPipeline> {
  const refusal = await pipelineDefinitionRecoveryRefusal(id);
  if (refusal) throw new Error(refusal.error);
  const checked = withStoredPipelineDefinitionLock(() => {
    if (isPipelineDefinitionClaimed(id))
      throw new Error(PIPELINE_DEFINITION_INSTALLING_MESSAGE);
    const markerRefusal = pipelineMarkerRefusalMessage(id);
    if (markerRefusal) throw new Error(markerRefusal);
    const document = readStoredPipelineDocument(id, 'user');
    if (document.kind === 'unreadable') throw new Error(document.message);
    if (
      document.kind === 'missing' ||
      (file && document.entry.filename !== file.filename)
    )
      throw new Error(PIPELINE_DEFINITION_REMOVED_MESSAGE);
    return { ok: true, value: document };
  });
  if (!checked.ok) throw new Error(checked.message);
  const held = await storedReviewHoldRefusal(id);
  if (held !== undefined) throw new Error(held);
  await assertChildNotHeldByRollback(id);
  const { entry, rawContent } = checked.value;
  const notReady = inlineRevisionRunRefusal(id);
  if (notReady !== undefined) throw new Error(notReady);
  return {
    pipeline: parsePipelineText(rawContent),
    pipelineId: file ? path.basename(file.filePath) : id,
    pipelineFileDir: path.dirname(
      file?.filePath ?? path.join(getUserPipelinesDir(), entry.filename),
    ),
    preferenceLocator: file
      ? { type: 'file', value: file.filePath }
      : { type: 'stored', source: 'user', value: id },
  };
}

export function createElectronExecutionRuntime(
  getWindow?: () => BrowserWindow | null,
): ExecutionRuntime {
  const desktopHost = createDesktopPipelineHostActions({
    assertTargetOwner: assertPipelineHostTargetOwner,
    ...(getWindow ? { getWindow } : {}),
  });
  const childHoldIdsByRef = new Map<string, string[]>();
  const runtime: ExecutionRuntime = {
    resolveNodeRuntime: getDesktopNodeRuntime,
    checkAgentSettings: async ({ cwd }) => {
      const starts = claudeStarts();
      return starts ? withheldForStep(starts.gate, cwd) : null;
    },
    resolvePipelineContextResource: async (parent, executionContext) => {
      if (!pipelineResourceContextEnabled()) return undefined;
      if (!parent.pipelineId)
        throw new Error('Workflow unavailable (unknown-provenance)');
      const parentShared = parseSharedPipelineLocalId(parent.pipelineId);
      let resource: ResourceContextInput['resource'];
      if (parentShared) {
        await assertOrganizationPipelineAllowed(
          parent.projectId,
          parentShared.remoteId,
        );
        resource = {
          owner: (
            await (executionContext !== undefined
              ? getSharedPipelineForExecutionContext(parentShared.remoteId)
              : getSharedPipeline(parentShared.remoteId))
          ).owner,
        };
      } else if (
        parent.pipelineFileDir &&
        isPathInside(getBundledPipelinesDir(), parent.pipelineFileDir)
      ) {
        resource = { owner: { type: 'system' } };
      } else if (
        parent.pipelineId.startsWith('project--') ||
        (parent.pipelineFileDir &&
          !getStoredPipelinePathWithSource(parent.pipelineId).success)
      ) {
        if (!parent.cwd || !parent.pipelineFileDir)
          throw new Error('Workflow unavailable (unknown-provenance)');
        const { owner, projectId } = await authorizeProjectPipelineRequest({
          id: parent.pipelineId,
          cwd: parent.pipelineSource?.cwd ?? parent.cwd,
          filePath:
            parent.pipelineSource?.filePath ??
            path.join(
              parent.pipelineFileDir,
              path.basename(parent.pipelineId.replace(/^project--/, '')),
            ),
        });
        if (!parent.pipelineSource && projectId !== parent.projectId)
          throw new Error('Workflow unavailable (context-mismatch)');
        resource = { owner };
      } else {
        resource = await readStoredPipelineContext(
          parent.pipelineId,
          executionContext,
        );
        const stored = getStoredPipelinePathWithSource(parent.pipelineId);
        if (
          !resource.provenance &&
          stored.success &&
          stored.data?.source === 'bundled'
        )
          resource = { owner: { type: 'system' } };
      }
      await assertPipelineContext(resource, parent.projectId, executionContext);
      return resource;
    },
    resolvePipelineResource: async (
      reference,
      parent,
      file,
      target,
      executionContext,
    ) => {
      const resolved = await (async (): Promise<
        ResolvedChildPipeline | undefined
      > => {
        if (!pipelineResourceContextEnabled()) {
          if (target) return undefined;
          if (file) return resolveStoredChildFile(file.filePath);
          if (
            getStoredPipelinePathWithSource(reference).data?.source === 'user'
          )
            return resolveReadyUserChild(reference);
          return undefined;
        }
        if (target) {
          if (!parent)
            throw new Error('Workflow unavailable (unknown-provenance)');
          if (
            target.target.scope === 'directory' &&
            !target.projectId &&
            typeof classifyResourceOwner(effectivePipelineOwner(parent), {
              strict: true,
            }) === 'object'
          )
            throw new Error('Workflow unavailable (unsupported-target)');
          await assertPipelineContext(
            parent,
            target.projectId,
            executionContext,
          );
        }
        if (file) {
          const owner: ResourceContextInput['resource']['owner'] = isPathInside(
            getBundledPipelinesDir(),
            file.filePath,
          )
            ? { type: 'system' }
            : (
                await authorizeProjectPipelineRequest({
                  id: reference,
                  ...file,
                })
              ).owner;
          if (!parent)
            throw new Error('Workflow unavailable (unknown-provenance)');
          if (target)
            await assertPipelineContext(
              { owner },
              target.projectId,
              executionContext,
            );
          await assertPipelineContext(parent, undefined, executionContext);
          const decision = validateDependencyGraph(
            effectivePipelineOwner(parent),
            [{ owner: effectivePipelineOwner({ owner }), available: true }],
          );
          if (!decision.allow)
            throw new Error(`Workflow unavailable (${decision.reason})`);
          return target ? undefined : resolveStoredChildFile(file.filePath);
        }
        const shared = parseSharedPipelineLocalId(reference);
        if (!shared && !getStoredPipelinePathWithSource(reference).success)
          return undefined;
        if (shared)
          await assertOrganizationPipelineAllowed(
            target?.projectId,
            shared.remoteId,
          );
        const detail = shared
          ? await (executionContext !== undefined
              ? getSharedPipelineForExecutionContext(shared.remoteId)
              : getSharedPipeline(shared.remoteId))
          : undefined;
        let child: ResourceContextInput['resource'] = detail
          ? { owner: detail.owner }
          : await readStoredPipelineContext(reference, executionContext);
        if (!shared && !child.provenance) {
          const stored = getStoredPipelinePathWithSource(reference);
          if (stored.success && stored.data?.source === 'bundled')
            child = { owner: { type: 'system' } };
        }
        await assertPipelineContext(child, target?.projectId, executionContext);
        if (!parent)
          throw new Error('Workflow unavailable (unknown-provenance)');
        await assertPipelineContext(parent, undefined, executionContext);
        const decision = validateDependencyGraph(
          effectivePipelineOwner(parent),
          [{ owner: effectivePipelineOwner(child), available: true }],
        );
        if (!decision.allow)
          throw new Error(`Workflow unavailable (${decision.reason})`);
        if (target) return undefined;
        if (
          !shared &&
          getStoredPipelinePathWithSource(reference).data?.source === 'user'
        )
          return resolveReadyUserChild(reference);
        if (detail) {
          return {
            pipeline: parsePipelineText(detail.rawPipeline),
            pipelineId: reference,
          };
        }
        return undefined;
      })();
      if (target) await assertChildNotHeldByRollback(reference);
      return resolved;
    },
    assertChildPipelineStart: async (id, preferenceLocator) => {
      const ids = await childHoldIds(id, preferenceLocator);
      if (childHoldIdsByRef.size >= 256) childHoldIdsByRef.clear();
      childHoldIdsByRef.set(childHoldKey(id, preferenceLocator), ids);
      for (const held of ids) await assertChildNotHeldByRollback(held);
    },
    assertChildPipelineStartNow: (id, preferenceLocator) => {
      for (const held of childHoldIdsByRef.get(
        childHoldKey(id, preferenceLocator),
      ) ?? [id])
        assertWorkflowRunNotHeldNow(held);
    },
    executionsDir: path.join(getDataDir(), 'pipeline-executions'),
    tempRootDir: path.join(os.tmpdir(), 'canopy-exec'),
    bundledActionsDir: getBundledActionsDir(),
    getProjectActionsDir,
    getProjectActionsDirCandidates,
    getProjectPipelinesDir,
    getProjectPipelinesDirCandidates,
    lifecycle: createDesktopLifecycleHooks(),
    reportEngineError: reportPipelineEngineError,
    onStepPostProcess: createDesktopStepPostProcess(getWindow),
    planPersistence: pipelineRuntimePlanPersistence,
    resolvePipelinePluginCollections: (collections, preferences) =>
      resolvePipelinePluginCollections(collections, preferences),
    resolveClaudeModAdmissionContext: (request) =>
      resolveClaudeModAdmissionContext(request),
    admitDisplacedClaudeLaunch: async (request) =>
      (
        await import('../integration/displaced-claude-launch-gate')
      ).admitDisplacedClaudeLaunch(
        request,
        readGitHubPatEnvironmentForAgentStep,
      ),
    readAgentEnvironmentSecretValues: readPipelineAgentEnvironmentSecretValues,
    resolveClaudeCompatibleInvocation,
    resolveModelHarnessInvocation: resolveDesktopPipelineHarnessInvocation,
    resolveAiCreditsRouting: resolveDesktopPipelineAiCreditsRouting,
    releaseAiCreditsRouting: (routeSessionId) => {
      getCodexGatewayProxyService().unregisterRoutesForSession(routeSessionId);
    },
    resolvePipelineAgentModelAlias: resolveDesktopPipelineAgentModelAlias,
    resolveOwnerGatewayModel: resolveDesktopPipelineOwnerGatewayModel,
    isModelBlockedByOrgPolicy: isDesktopPipelineModelBlocked,
    checkNativeModelGatewayRoute: checkDesktopPipelineNativeGatewayRoute,
    isOrgModelPolicyActive: isDesktopPipelineOrgPolicyActive,
    recordModelPolicyRefusal: recordDesktopPipelineModelPolicyRefusal,
    resolvePipelineTarget: resolveDesktopPipelineTarget,
    pipelineLedger: createDesktopPipelineLedgerPort(),
    pipelineHostActions: createWorkerPipelineHostActions(desktopHost),
    pipelineOwnership: createDesktopPipelineOwnershipPort(),
    pairedDeviceProjects: savedPairedDeviceProjects(getDataDir()),
    pipelineBotModeSteps: createDesktopBotModeStepPort(),
    codexPromptRunner: {
      runCodexPrompt: (request) =>
        runCodexPipelinePromptWith(request, desktopCodexPipelinePromptPorts),
    },
    copilotPromptRunner: {
      async runCopilotPrompt(request) {
        return (
          await import('./copilot-prompt-runner')
        ).runDesktopCopilotPipelinePrompt(request);
      },
    },
    antigravityPromptRunner: {
      async runAntigravityPrompt(request) {
        return (
          await import('./antigravity-prompt-runner')
        ).runDesktopAntigravityPipelinePrompt(request);
      },
      async preflight(signal) {
        signal?.throwIfAborted();
        const { isAntigravityConnectionEnabled } =
          await import('../antigravity/connection');
        if (!(await isAntigravityConnectionEnabled()))
          throw new Error(
            'This workflow has Google steps, but Google is disconnected or unavailable.',
          );
      },
    },
    opencodePromptRunner: {
      async runOpenCodePrompt(request) {
        return (
          await import('./opencode-prompt-runner')
        ).runDesktopOpenCodePipelinePrompt(request);
      },
    },
    cursorPromptRunner: {
      async runCursorPrompt(
        request: CursorPromptRunnerRequest,
      ): Promise<CursorPromptRunnerResult> {
        const { runCursorPipelinePrompt } =
          await import('./cursor-prompt-runner');
        return runCursorPipelinePrompt(request);
      },
    },
  };
  runtime.spawnedProcessRunner = (
    processSpec,
    options,
  ): Promise<SpawnedProcessResult> =>
    runPipelineProcessInExecutionHost(
      processSpec,
      options,
      runtime.resourceMonitor,
    );
  registerDesktopPipelineHostActions(runtime, desktopHost);
  return runtime;
}

function effectivePipelineOwner(
  resource: ResourceContextInput['resource'],
): unknown {
  return resource.provenance?.ownerContext.kind === 'organization' &&
    typeof classifyResourceOwner(resource.owner, { strict: true }) !== 'object'
    ? {
        type: 'organization',
        id: resource.provenance.ownerContext.organizationId,
        name: null,
      }
    : resource.owner;
}

async function resolveDesktopPipelineTarget(
  request: ResolvePipelineTargetRequest,
): Promise<ResolvePipelineTargetResult> {
  if (request.requested.scope !== 'worktree') {
    throw new Error(
      `Desktop runtime can only resolve worktree targets, received "${request.requested.scope}"`,
    );
  }

  const target = request.requested;
  const workspaceId = target.workspace_id;
  const worktreeId = target.worktree.id;
  const record = await getWorktreeCliRecord(workspaceId, worktreeId);
  return {
    cwd: record.path,
    scope: 'worktree',
    target: {
      scope: 'worktree',
      workspace_id: workspaceId,
      worktree_id: record.uuid,
      path: record.path,
      created: false,
    },
    projectId: workspaceId,
    worktreeId: record.uuid,
    repoPath: record.path,
  };
}
