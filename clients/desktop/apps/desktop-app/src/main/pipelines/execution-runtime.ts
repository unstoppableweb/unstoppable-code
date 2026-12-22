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
  AgentPromptWorkerResult,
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
import { getClaudeWorkerSessionService } from '../integration/claude-worker-session-service';
import { resolveClaudeModAdmissionContext } from '@canopy/desktop-shared/node/claude/claude-mod-admission-launch';
import { getWorktreeCliRecord } from '../lib/worktree-service';
import { classifyAgentFailure } from '@canopy/execution-engine/agent-failures';
import { transcriptHasAgentActivity } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import { runPipelineProcessInExecutionHost } from './process-host-runner';
import {
  createDesktopPipelineLedgerPort,
  getPipelineLedgerAttemptTools,
} from './pipeline-ledger';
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
import {
  PIPELINE_AGENT_SESSION_START_TIMEOUT_MS,
  runCodexPipelinePromptWith,
} from '@canopy/execution-engine/node/pipelines/codex-pipeline-prompt';
import { desktopCodexPipelinePromptPorts } from './codex-pipeline-prompt-ports';
import { readGitHubPatForExecution } from '../lib/github-pat-env';
import { createDesktopBotModeStepPort } from './bot-mode-step-port';

/**
 * Fixed and value-free; the read failure itself was already reported. Names
 * both ways out, because a token that no longer decrypts stays unreadable
 * after the keychain unlocks.
 */
const AGENT_STEP_GITHUB_PAT_UNAVAILABLE_MESSAGE =
  "Couldn't start this agent step because your saved GitHub token couldn't be read. Unlock your system keychain, or save the token again in Settings.";

/**
 * The agent step's GH_TOKEN, or none when no PAT is configured. Throws a
 * fixed error when a stored GitHub PAT cannot be read.
 */
function readGitHubPatEnvironmentForAgentStep(): Record<string, string> {
  let pat: string | null;
  try {
    pat = readGitHubPatForExecution();
  } catch {
    throw new Error(AGENT_STEP_GITHUB_PAT_UNAVAILABLE_MESSAGE);
  }
  return pat ? { GH_TOKEN: pat } : {};
}

function parseTranscriptEvents(jsonl: string): unknown[] {
  return jsonl
    .split(/\r?\n/)
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const event: unknown = JSON.parse(line);
        return [event];
      } catch {
        return [];
      }
    });
}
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

/**
 * CAN-9910: a child workflow refuses to start while a rollback holds it or a
 * schedule a failed rollback saved off still names it.
 */
async function assertChildNotHeldByRollback(id: string): Promise<void> {
  await assertWorkflowRunNotHeldByRollback(id);
}

/** The IDs a rollback hold can name for a child: its own and its saved ID. */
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
    // A new install can claim this definition after the recovery wait settles.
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
  // CAN-9550: asked of the text just read (see `reviewHeldWorkflowRefusal`).
  const held = await storedReviewHoldRefusal(id);
  if (held !== undefined) throw new Error(held);
  await assertChildNotHeldByRollback(id);
  const { entry, rawContent } = checked.value;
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
  // CAN-9910: the hold IDs each child start resolved (by its saved file
  // too), for the synchronous check right before it commits.
  const childHoldIdsByRef = new Map<string, string[]>();
  const runtime: ExecutionRuntime = {
    // A method keeps copying/serializing recovery runtimes independent of Node.
    resolveNodeRuntime: getDesktopNodeRuntime,
    resolvePipelineContextResource: async (parent, executionContext) => {
      if (!pipelineResourceContextEnabled()) return undefined;
      if (!parent.pipelineId)
        throw new Error('Workflow unavailable (unknown-provenance)');
      const parentShared = parseSharedPipelineLocalId(parent.pipelineId);
      let resource: ResourceContextInput['resource'];
      if (parentShared) {
        // The run's own pipeline, in the run's workspace (CAN-6237).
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
        // The final target pass authorizes the child the resolver already read.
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
          // Bundled presets resolved by relative file name are system-owned and
          // live outside every project root, so they never go through the
          // project resolver.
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
        // A child pipeline aimed at a project is admitted there (CAN-6237); an
        // untargeted child names no workspace at this hook.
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
      // CAN-9910: a rollback can have held the child since the resolver read
      // it, or during this pass's authorization: check again last.
      if (target) await assertChildNotHeldByRollback(reference);
      return resolved;
    },
    // CAN-9910: checked last at child start and resume, after the target
    // hook and the parent step's patch, so a rollback hold taken meanwhile
    // still refuses the child.
    assertChildPipelineStart: async (id, preferenceLocator) => {
      const ids = await childHoldIds(id, preferenceLocator);
      if (childHoldIdsByRef.size >= 256) childHoldIdsByRef.clear();
      childHoldIdsByRef.set(childHoldKey(id, preferenceLocator), ids);
      for (const held of ids) await assertChildNotHeldByRollback(held);
    },
    // The synchronous last check, inside the executor right before the
    // child's start or resume commits, over the IDs resolved just before.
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
    // The executor's third argument names the execution, not a catalog.
    resolvePipelinePluginCollections: (collections, preferences) =>
      resolvePipelinePluginCollections(collections, preferences),
    resolveClaudeModAdmissionContext: (request) =>
      resolveClaudeModAdmissionContext(request),
    // CAN-9909: the one gate for a step a turned-off Claude worker would
    // have run, loaded only when one asks. The step reads its GitHub PAT
    // with the worker's own strict launch read right before spawning: a
    // saved token that can't be read refuses the step instead of the
    // best-effort injector silently omitting it.
    admitDisplacedClaudeLaunch: async (request) =>
      (
        await import('../integration/displaced-claude-launch-gate')
      ).admitDisplacedClaudeLaunch(
        request,
        readGitHubPatEnvironmentForAgentStep,
      ),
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
    // Host steps reach core as worker-to-core requests.
    pipelineHostActions: createWorkerPipelineHostActions(desktopHost),
    pipelineOwnership: createDesktopPipelineOwnershipPort(),
    // Each step of a run Bots started asks the Bot mode gate (CAN-10162 R5).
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
        // Dynamic import (local module): './cursor-prompt-runner'
        // transitively reaches the ESM-only '@agentclientprotocol/sdk' via
        // node/cursor/turn-driver -> node/acp/client. execution-runtime.ts
        // is statically imported by ipc/archived-containers.ts,
        // ipc/usage-limited-chats.ts, and pipelines/pipeline-handlers.ts, all
        // reachable at Electron main startup, so a static import here would
        // put that ESM chain on the static require graph the
        // bytecode-compiled main build resolves at load. The dynamic edge
        // keeps it off that graph and defers EVALUATION until a Cursor step
        // actually runs, mirroring agents/session-manager.ts's dynamic load
        // of the Cursor provider. It does not keep the bytes out of the
        // emitted chunk: the main build sets `inlineDynamicImports: true`
        // (electron.vite.config.ts) for the executor's circular import, so
        // Rollup inlines this module — deferred evaluation, not code
        // splitting, is the guarantee here.
        const { runCursorPipelinePrompt } =
          await import('./cursor-prompt-runner');
        return runCursorPipelinePrompt(request);
      },
    },
    agentPromptWorker: {
      async runAgentPrompt(request): Promise<AgentPromptWorkerResult> {
        const workerService = getClaudeWorkerSessionService();
        const abortSignal = request.signal;
        let workerId: string | undefined;
        const cancelWorker = (): void => {
          if (workerId) {
            void workerService.cancel(workerId);
          }
        };
        const captureWorkerId = (id: string): void => {
          workerId = id;
          if (abortSignal?.aborted) {
            queueMicrotask(cancelWorker);
          }
        };
        abortSignal?.addEventListener('abort', cancelWorker, { once: true });

        let result;
        try {
          // The spawn injector omits an unreadable PAT, so the step fails
          // instead. Checked before queueing to fail fast, and again at
          // launch, which passes the token it read (CAN-7096).
          readGitHubPatEnvironmentForAgentStep();
          result = await workerService.runWorker({
            kind: 'pipeline_agent_prompt',
            label: request.stepLabel,
            cwd: request.cwd,
            systemPrompt: request.systemPrompt ?? '',
            prompt: request.prompt,
            schema: request.schema,
            resumeSessionId: request.resumeSessionId,
            model: request.model,
            thinkingLevel: request.thinkingLevel,
            permission: request.permission,
            approvalMode: request.approvalMode,
            settingSources: request.settingSources,
            maxTurns: request.maxTurns,
            mcpServers: request.mcpServers,
            claudeEnvOverride: request.claudeEnvOverride,
            launchEnvironment: readGitHubPatEnvironmentForAgentStep,
            // A pipeline agent's Ledger tools; helper workers never get any.
            ledgerTools: getPipelineLedgerAttemptTools(
              request.ledgerAttemptKey,
            ),
            // Posting a review as the GitHub App (CAN-7742): only a
            // `dangerous_all` step in a real project. The worker request has
            // no preset, and `mapWorkerPermission` gives only that preset the
            // full-access approval mode. The worker rechecks its launch
            // permission and scope.
            pipelineAgentActions:
              request.approvalMode === 'full-access' &&
              request.projectId !== undefined,
            projectId: request.projectId,
            worktreeId: request.worktreeId,
            pipelineExecutionId: request.executionId,
            stepId: request.stepId,
            linkTarget: request.linkTarget,
            startupTimeoutMs: PIPELINE_AGENT_SESSION_START_TIMEOUT_MS,
            onCreated: captureWorkerId,
            onStarted: (id) => {
              captureWorkerId(id);
              void request.onWorkerStarted?.(id);
            },
            onQueued: (id) => {
              captureWorkerId(id);
              void request.onWorkerQueued?.(id);
            },
          });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          return {
            status: 'failure',
            transcript: '',
            projectedMessages: [],
            failure: {
              version: 1,
              provider: 'claude',
              agent_harness: 'claude',
              had_agent_activity: false,
              classification:
                classifyAgentFailure({
                  provider: 'claude',
                  model: request.model,
                  accountScope: 'native',
                  error,
                }) ?? undefined,
              message,
            },
          };
        } finally {
          abortSignal?.removeEventListener('abort', cancelWorker);
          if (request.aiCreditsRouteSessionId) {
            getCodexGatewayProxyService().unregisterRoutesForSession(
              request.aiCreditsRouteSessionId,
            );
          }
        }
        if (result.status !== 'success') {
          const message =
            result.error ??
            `Claude worker failed with status: ${result.status}`;
          const hadAgentActivity = transcriptHasAgentActivity(
            result.transcript,
          );
          return {
            status: result.status === 'cancelled' ? 'cancelled' : 'failure',
            workerId: result.workerId,
            transcript: result.transcriptJsonl,
            projectedMessages: result.transcript,
            failure: {
              version: 1,
              provider: 'claude',
              agent_harness: 'claude',
              session_id: result.sessionId,
              had_agent_activity: hadAgentActivity,
              classification:
                classifyAgentFailure({
                  provider: 'claude',
                  model: request.model,
                  accountScope: 'native',
                  events: parseTranscriptEvents(result.transcriptJsonl),
                  error: new Error(message),
                }) ?? undefined,
              message,
            },
          };
        }
        return {
          status: 'success',
          workerId: result.workerId,
          sessionId: result.sessionId,
          rawText: result.finalText,
          structured:
            request.schema !== undefined
              ? (result.result ?? undefined)
              : undefined,
          transcript: result.transcriptJsonl,
          proposedPlan: result.proposedPlan,
          projectedMessages: result.transcript,
        };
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
  // A daemon run's host steps are applied with its start's desktop host (CAN-5771).
  registerDesktopPipelineHostActions(runtime, desktopHost);
  return runtime;
}

function effectivePipelineOwner(
  resource: ResourceContextInput['resource'],
): unknown {
  // Receipts preserve organization origin even if the current owner is portable.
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
