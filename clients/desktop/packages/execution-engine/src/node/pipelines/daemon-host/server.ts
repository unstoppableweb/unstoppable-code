import { realpath } from 'node:fs/promises';
import * as path from 'node:path';
import type { ConnectedExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import { LocalSandboxStateError } from '@canopy/core-platform/local-sandbox/store';
import type {
  PipelineHostControl,
  PipelineHostErrorCode,
  PipelineHostLauncherCommand,
  PipelineHostLaunch,
  PipelineHostMessage,
  PipelineHostRequest,
  PipelineHostRequestMessage,
} from '@canopy/core-runtime/node/pipeline/host';
import {
  pausedPipelineSurvivalAssessment,
  pipelineHostErrorFacts,
  pipelineHostLocalSandboxWriteCheck,
  unadmittedPipelineSetupFailure,
} from '@canopy/core-runtime/node/pipeline/host';
import { WorkerPipelineSurvivalAssessmentSchema } from '@canopy/protocol/canopy-core';
import type {
  WorkerPipelineHostRequest,
  WorkerPipelineLaunchEvent,
} from '@canopy/protocol/canopy-core';
import { unionStoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import { getTriggerTypes } from '@canopy/execution-engine/types/pipeline';
import type {
  ExecutionState,
  Pipeline,
  PipelinePauseResponse,
  PipelinePreferenceLocator,
  ResolvedPipelineExecutionTarget,
} from '@canopy/execution-engine/types/pipeline';
import { setBrandEnv } from '@canopy/execution-engine/brand/env';
import { applyModelRegistrySnapshot } from '@canopy/execution-engine/builtin-actions/_lib/model-registry';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import { normalizeAgentModelConfig } from '@canopy/execution-engine/execution-types';
import {
  classifyDaemonPipeline,
  resolveDaemonPipelineInputs,
  type DaemonPipelineClassifierOptions,
} from '../daemon-eligibility';
import { createChildCapabilityStore } from './child-capabilities';
import { admitLocalChild, admittedParent } from './local-children';
import { CHILD_REFUSED_MESSAGE, childAdmissionFor } from './child-pipelines';
import { normalizeExecutionModelAliasPreferences } from '../executor/model-alias-preferences';
import { normalizePipelinePluginCollectionPreferences } from '../plugin-collection-store';
import { parseLaunchPluginCollections } from './plugin-collections';
import { listPipelineExecutionPage } from '../execution-list';
import {
  projectPipelineExecution,
  projectPipelineExecutionView,
} from '@canopy/execution-engine/node/pipelines/execution-projection';
import {
  beginExecutionPause,
  cancelPipelineExecution,
  executePipeline,
  isKnownOrphanedExecution,
  MatrixExecutorInactiveError,
  PipelineExecutionNotFoundError,
  prepareMatrixVariantCancellation,
  rerunPipelineExecution,
  resumePipeline,
  retryMatrixJobExecution,
  retryPipelineExecution,
} from '../executor';
import { recoverOrphanedPipelineExecutions } from '../executor/crash-recovery';
import {
  listExecutionSummaries,
  loadExecutionState,
  normalizeAgentChatAddress,
  normalizeCuratedPipelineSource,
  normalizeExecutionInitiator,
  normalizeSharedPipelineSource,
  requestExecutionCancellation,
  saveExecutionState,
} from '../executor/execution-state';
import {
  configurePipelineOwnerFence,
  createLeasePipelineOwnerFence,
  installPipelineOwnerFence,
  type PipelineLeaseOwnerFence,
  type PipelineOwnerInspector,
} from '@canopy/execution-engine/node/pipelines/executor/owner-fence';
import type {
  ChildPipelineAdmission,
  ChildPipelineAdmissionRequest,
  DelegatedChildPipelineRequest,
  ExecutionHandle,
  ExecutionOptions,
  ExecutionResourceMonitor,
  ExecutionResourceRegistrationHandle,
  ExecutionRuntime,
  PipelineHostActionResult,
} from '../executor/types';
import {
  createDaemonHostStepPort,
  type DaemonHostStepPort,
} from './host-steps';
import type { CodexRuntimeService } from '../../codex-runtime';
import {
  acquireDaemonPipelineCodexRuntime,
  shutdownDaemonPipelineCodexRuntime,
} from './codex-runtime';
import {
  createPipelineOwnerClient,
  type PipelineOwnerClientHost,
} from './owner-client';
import {
  createDaemonIsolatedJobPort,
  createDaemonIsolatedJobVariantSource,
  isolatedJobVariantPipeline,
} from './isolated-jobs';
import {
  createDaemonPipelineOwnerPorts,
  createDaemonBotModeStepPort,
  createDaemonPipelinePlanPorts,
  createDaemonPrecommitReporter,
} from './owner-ports';
import { PipelineLedgerOwnerLifetime } from './ledger-owner-lifetime';
import { createDaemonPipelineRuntime } from './runtime';
import { codexServablePluginCollections } from './codex-plugin-mcp';
import {
  createPipelineHostMemoryReader,
  isPipelineHostMemoryBudget,
} from './memory';

export interface ServePipelineHostOptions {
  readonly channel: ConnectedExecutionHostChannel;
  /** Process start identity for the owner fence; null on hosts that cannot prove it. */
  readonly inspectProcess: PipelineOwnerInspector | null;
}

const DRAIN_TIMEOUT_MS = 10_000;
/** How long runs get to pause once the core is lost before their steps are killed (CAN-6481). */
const CORE_LOSS_DRAIN_MS = 5_000;
/** When a host that lost its core exits regardless (CAN-6481). */
const CORE_LOSS_EXIT_MS = 15_000;
/**
 * How long a step's process group is kept after its leader exits, for
 * descendants that outlive it, unless its run ends first (CAN-6481). Short,
 * so a group id the system has since reused is never signalled.
 */
const RETIRED_PROCESS_GROUP_MS = 60_000;

const TERMINAL: ReadonlySet<ExecutionState['status']> = new Set<
  ExecutionState['status']
>(['success', 'failure', 'cancelled']);

function isSettled(state: ExecutionState): boolean {
  return state.status === 'paused' || TERMINAL.has(state.status);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRequestMessage(value: unknown): value is PipelineHostRequestMessage {
  return (
    isRecord(value) &&
    typeof value.id === 'number' &&
    isRecord(value.request) &&
    typeof value.request.op === 'string'
  );
}

/** A remote owner's owner-request floor, when it is one (CP-11). */
function positiveDeadline(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

/** One line on stderr, without the launch, environment or inputs. */
function warn(message: string): void {
  process.stderr.write(
    `${JSON.stringify({ level: 'warn', message, details: null })}\n`,
  );
}

function eventFor(state: ExecutionState): string {
  if (state.status === 'cancelled') return 'execution.cancelled';
  if (state.status === 'failure') return 'execution.failed';
  if (state.status === 'success') return 'execution.completed';
  if (state.status === 'paused') return 'execution.paused';
  return 'execution.updated';
}

/** A launch's preference locator; anything else is dropped. */
/**
 * A launch's trigger event as the executor takes it (CAN-6327): the text
 * goes in as `plan_text` or `task_text`, which the executor writes into the
 * run's own folder and hands the steps as `plan_path` or `task_path`.
 */
function launchEventOptions(
  event: WorkerPipelineLaunchEvent,
): Pick<ExecutionOptions, 'eventName' | 'eventData'> {
  return event.name === 'plan_ready'
    ? {
        eventName: 'plan_ready',
        eventData: {
          plan_ready: {
            plan_text: event.planText,
            ...(event.planId !== undefined && { planId: event.planId }),
          },
        },
      }
    : {
        eventName: 'task_ready',
        eventData: { task_ready: { task_text: event.taskText } },
      };
}

/**
 * The trigger event a launch runs from: the one it carries, or `workflow`
 * for a definition that declares `workflow` and not `dispatch` (CAN-6868),
 * so its inputs and defaults resolve from `on.workflow.inputs`, as the
 * executor runs such a child in process. A cloud run's delegated child
 * workflow is launched so.
 */
function launchTriggerOptions(
  event: WorkerPipelineLaunchEvent | undefined,
  pipeline: Pipeline,
): Pick<ExecutionOptions, 'eventName' | 'eventData'> {
  if (event !== undefined) return launchEventOptions(event);
  const triggers = getTriggerTypes(pipeline.on);
  return !triggers.includes('dispatch') && triggers.includes('workflow')
    ? { eventName: 'workflow' }
    : {};
}

function parsePreferenceLocator(
  value: unknown,
): PipelinePreferenceLocator | undefined {
  if (!isRecord(value) || typeof value.value !== 'string') return undefined;
  const locatorValue = value.value;
  if (value.type === 'file' || value.type === 'shared')
    return { type: value.type, value: locatorValue };
  if (
    value.type !== 'stored' ||
    (value.source !== 'bundled' &&
      value.source !== 'user' &&
      value.source !== 'curated')
  )
    return undefined;
  return {
    type: 'stored',
    source: value.source,
    value: locatorValue,
    ...(typeof value.contentHash === 'string' && {
      contentHash: value.contentHash,
    }),
  };
}

/** Whether `dataRoot` is the data root this host resolves for itself. */
async function isOwnDataRoot(dataRoot: string): Promise<boolean> {
  try {
    const [own, sent] = await Promise.all([
      realpath(getCanopyDataDir()),
      realpath(dataRoot),
    ]);
    return own === sent;
  } catch {
    return false;
  }
}

/**
 * How a launch begins: a start runs it fresh; a recovery control runs a
 * stored run again with the launch's runtime and options (CAN-6103).
 */
interface LaunchRun {
  readonly begin: (
    pipeline: Pipeline,
    options: ExecutionOptions,
  ) => Promise<ExecutionHandle>;
  /** The host's answer for the run it began. */
  readonly answer: (state: ExecutionState) => unknown;
  /** What the host answers when the executor refuses it. */
  readonly refused: PipelineHostErrorCode;
  /** Runs before the failure response is posted when starting fails. */
  readonly onFail?: () => Promise<void>;
}

const START: LaunchRun = {
  begin: (pipeline, options) => executePipeline(pipeline, options),
  answer: projectPipelineExecution,
  refused: 'start_failed',
};

/** A control's answer for the run it started (CAN-6103). */
function controlStarted(state: ExecutionState): unknown {
  return { outcome: 'started', execution: projectPipelineExecution(state) };
}

/** A control's answer for a run it updated without starting (CAN-9910). */
function controlUpdated(state: ExecutionState): unknown {
  return { outcome: 'updated', execution: projectPipelineExecution(state) };
}

/** The options a replay takes: the launch's, without what it reads from the stored run. */
function replayOptionsOf(
  options: ExecutionOptions,
): Omit<
  ExecutionOptions,
  | 'pipelineId'
  | 'executionId'
  | 'inputs'
  | 'eventName'
  | 'eventData'
  | 'projectId'
  | 'worktreeId'
  | 'parentExecutionId'
  | 'parentStepId'
  | 'parentAttempt'
> {
  const {
    pipelineId: _pipelineId,
    executionId: _executionId,
    inputs: _inputs,
    eventName: _eventName,
    eventData: _eventData,
    projectId: _projectId,
    worktreeId: _worktreeId,
    parentExecutionId: _parentExecutionId,
    parentStepId: _parentStepId,
    parentAttempt: _parentAttempt,
    ...rest
  } = options;
  void [
    _pipelineId,
    _executionId,
    _inputs,
    _eventName,
    _eventData,
    _projectId,
    _worktreeId,
    _parentExecutionId,
    _parentStepId,
    _parentAttempt,
  ];
  return rest;
}

/** The executor's pause answers for a control's (CAN-4141). */
function pauseResponsesOf(
  control: Extract<
    PipelineHostControl,
    { operation: 'worker.pipeline.execution.resume' }
  >,
): PipelinePauseResponse[] | undefined {
  return control.params.pauseResponses?.map((response) => ({
    ...(response.checkpointId !== undefined && {
      checkpoint_id: response.checkpointId,
    }),
    job_id: response.jobId,
    step_id: response.stepId,
    ...(response.answers && { answers: response.answers }),
  }));
}

/**
 * The named pauses still current on a run, for a resume that answers
 * `stale_noop` when none is; every pause when it names none (CAN-4141).
 */
function currentReasonIds(
  state: ExecutionState,
  reasonIds: readonly string[] | undefined,
): string[] | undefined {
  if (!reasonIds) return undefined;
  const current = new Set(state.status_reasons.map((reason) => reason.id));
  if (state.shutdown_checkpoint) current.add(state.shutdown_checkpoint.id);
  return reasonIds.filter((reasonId) => current.has(reasonId));
}

interface LiveRun {
  readonly handle: ExecutionHandle;
  readonly runtime: ExecutionRuntime;
  /** Withdraws the run's pending owner requests (CAN-5095). */
  readonly ownerRequests?: AbortController;
}

/** Serves one pipeline host over its execution host channel (CAN-5086). */
export function servePipelineHost(options: ServePipelineHostOptions): void {
  const { channel } = options;
  let executionsDir: string | null = null;
  /** The configured check of each local sandbox write (CAN-8965). */
  let admitLocalSandboxWrite: ExecutionRuntime['admitLocalSandboxWrite'];
  let admissionOpen = true;
  /** Set once the core is lost (CAN-6481): step groups are kept for the kill pass. */
  let coreLossStarted = false;
  let lastBundledActionsDir = '';
  const runs = new Map<string, LiveRun>();
  const exitRequests: number[] = [];
  /** Starts admitted but not yet answered; checkpoint and exit wait for them. */
  const admitting = new Set<Promise<void>>();
  /**
   * Each run until its executor settles. A run leaves `runs` on its outcome
   * event but still writes under the data root until then; checkpoint and
   * exit wait for it.
   */
  const finishing = new Map<ExecutionHandle, Promise<void>>();
  /**
   * Executions a start or a recovery control is admitting (CAN-6103), with
   * when it settles: two never launch an executor for the same execution,
   * and a cancel waits for the run it would otherwise miss.
   */
  const claimed = new Map<string, Promise<void>>();
  /** Runs `work` with `executionIds` claimed; false when one already is. */
  const claiming = async (
    executionIds: readonly string[],
    work: () => Promise<void>,
  ): Promise<boolean> => {
    if (executionIds.some((executionId) => claimed.has(executionId)))
      return false;
    const done = work();
    const settled = done.then(
      () => undefined,
      () => undefined,
    );
    for (const executionId of executionIds) claimed.set(executionId, settled);
    try {
      await done;
    } finally {
      for (const executionId of executionIds)
        if (claimed.get(executionId) === settled) claimed.delete(executionId);
    }
    return true;
  };
  /** Executions started `ownerBound`; only they take host steps and `pause` (CAN-5771). */
  const ownerBound = new Set<string>();
  let hostSteps: DaemonHostStepPort | null = null;
  /** Owner requests of model steps (CAN-5095). */
  let ownerRequests: PipelineOwnerClientHost | null = null;
  const ledgerOwner = new PipelineLedgerOwnerLifetime();
  /** A remote owner's lease TTL, the least a short owner request waits (CP-11). */
  let ownerRequestDeadlineMs: number | undefined;
  let codexMcpLauncher: PipelineHostLauncherCommand | null = null;
  /** A cloud runner's lease fence (CAN-6198); null under the local fence. */
  let leaseFence: PipelineLeaseOwnerFence | null = null;
  /** Whether this runner incarnation's lease lapsed or was superseded. */
  const fenced = (): boolean =>
    leaseFence !== null && leaseFence.state() !== 'held';
  let dataRoot: string | null = null;
  /** The daemon's secure data root, verbatim, for the key-folder deny (CAN-10781). */
  let secureDataRoot: string | null = null;
  /** The provider CLIs the host's first model-step launch named (D21). */
  let providerBinaries: { claude: string; codex: string } | null = null;
  let bundledResourcesDir: string | null = null;
  /** A sized host's memory, as configured (CAN-6325); null holds no step. */
  let readMemory: ReturnType<typeof createPipelineHostMemoryReader> | null =
    null;

  const post = (message: PipelineHostMessage): void => {
    channel.postMessage(message);
  };
  const respond = (id: number, value: unknown): void => {
    post({ kind: 'response', id, ok: true, value });
  };
  /** Tells the run's streams about a state no executor event reported. */
  const publish = (executionId: string, state: ExecutionState): void => {
    post({
      kind: 'execution',
      executionId,
      event: eventFor(state),
      execution: projectPipelineExecution(state),
    });
  };
  /**
   * Refuses a request. Only the cause's allowlisted name and errno leave the
   * host, never its message (CAN-7113).
   */
  const fail = (
    id: number,
    code: PipelineHostErrorCode,
    cause?: unknown,
  ): void => {
    // Each field is read once, so the allowlist checks the value sent.
    const facts =
      cause instanceof Error
        ? pipelineHostErrorFacts({
            errorName: cause.name,
            errno: Reflect.get(cause, 'code'),
          })
        : undefined;
    post({
      kind: 'response',
      id,
      ok: false,
      error: {
        code,
        message: 'The pipeline host refused the request.',
        ...facts,
      },
    });
  };

  /**
   * Each step process group, so a lost core leaves none behind (CAN-6481):
   * kept while its leader runs, then briefly for descendants that outlive
   * it, and dropped when its run ends.
   */
  const processGroups = new Map<
    string,
    { readonly group: number; readonly executionId: string | undefined }
  >();
  const resourceMonitor: ExecutionResourceMonitor = {
    registerProcess(registration): ExecutionResourceRegistrationHandle {
      const processGroupId = registration.processGroupId ?? registration.pid;
      if (processGroupId === undefined)
        return { update(): void {}, unregister(): void {} };
      processGroups.set(registration.id, {
        group: processGroupId,
        executionId:
          registration.metadata?.type === 'pipeline'
            ? registration.metadata.pipeline.executionId
            : undefined,
      });
      post({
        kind: 'process',
        state: 'started',
        id: registration.id,
        processGroupId,
      });
      let exited = false;
      return {
        update(): void {},
        unregister(): void {
          if (exited) return;
          exited = true;
          setTimeout(() => {
            if (!coreLossStarted) processGroups.delete(registration.id);
          }, RETIRED_PROCESS_GROUP_MS).unref();
          post({ kind: 'process', state: 'exited', id: registration.id });
        },
      };
    },
    registerWorkItem(): ExecutionResourceRegistrationHandle {
      return { update(): void {}, unregister(): void {} };
    },
    readMemory: () => (readMemory ? readMemory() : Promise.resolve(undefined)),
  };

  const settleExits = (): void => {
    if (runs.size > 0 || admitting.size > 0 || finishing.size > 0) return;
    const pending = exitRequests.splice(0);
    if (pending.length === 0) return;
    void shutdownDaemonPipelineCodexRuntime()
      .catch(() => warn('The pipeline host could not stop its Codex runtime.'))
      .finally(() => {
        for (const id of pending) respond(id, null);
        channel.exit(0);
      });
  };

  /** Points the host's provider CLIs at the app's own, once (D21); false for other paths. */
  const useProviderBinaries = (binaries: {
    claude: string;
    codex: string;
  }): boolean => {
    if (providerBinaries)
      return (
        providerBinaries.claude === binaries.claude &&
        providerBinaries.codex === binaries.codex
      );
    providerBinaries = { ...binaries };
    setBrandEnv(process.env, 'CLAUDE_BINARY_PATH', binaries.claude);
    setBrandEnv(process.env, 'CODEX_BINARY_PATH', binaries.codex);
    return true;
  };

  /** Points the host's builtin skills at the app's own resources, once (CAN-5832); false for another folder. */
  const useBundledResources = (dir: string): boolean => {
    if (bundledResourcesDir !== null) return bundledResourcesDir === dir;
    bundledResourcesDir = dir;
    setBrandEnv(process.env, 'BUNDLED_RESOURCES_DIR', dir);
    return true;
  };

  const forget = (executionId: string, handle: ExecutionHandle): void => {
    if (runs.get(executionId)?.handle !== handle) return;
    runs.delete(executionId);
    ownerBound.delete(executionId);
    // Once the core is lost every group stays for its kill pass, including
    // those of runs that finish pausing first.
    if (!coreLossStarted)
      for (const [id, entry] of processGroups)
        if (entry.executionId === executionId) processGroups.delete(id);
    settleExits();
  };

  const runtimeFor = (dir: string, executionId: string): ExecutionRuntime =>
    runs.get(executionId)?.runtime ??
    createDaemonPipelineRuntime({
      executionsDir: dir,
      bundledActionsDir: lastBundledActionsDir,
      processEnvironment: {},
      ...(admitLocalSandboxWrite && { admitLocalSandboxWrite }),
    });

  const start = async (
    id: number,
    dir: string,
    hostLaunch: PipelineHostLaunch,
    run: LaunchRun = START,
  ): Promise<void> => {
    const refuse = async (
      code: PipelineHostErrorCode,
      cause?: unknown,
    ): Promise<void> => {
      await run.onFail?.().catch(() => undefined);
      fail(id, code, cause);
    };
    if (!admissionOpen || fenced()) return refuse('closed');
    const { params, launch, processEnvironment } = hostLaunch;
    // The daemon and a cloud runner send only runs they verified (D6, D17,
    // CAN-6173). A worktree run names its workspace and worktree; a global or
    // directory run may name them as its context (CAN-9910 P1-G1).
    const worktree =
      params.runScope === 'worktree' &&
      params.workspaceId !== null &&
      params.worktreeId !== null
        ? {
            workspaceId: params.workspaceId,
            worktreeId: params.worktreeId,
            path: launch.cwd,
          }
        : null;
    if (params.runScope === 'worktree' && worktree === null)
      return refuse('start_failed');
    const target: ResolvedPipelineExecutionTarget = worktree
      ? {
          scope: 'worktree',
          workspace_id: worktree.workspaceId,
          worktree_id: worktree.worktreeId,
          path: worktree.path,
          created: false,
        }
      : params.runScope === 'global'
        ? { scope: 'global' }
        : { scope: 'directory', path: launch.cwd };
    lastBundledActionsDir = launch.bundledActionsDir;
    const isOwnerBound = launch.ownerBound === true;
    // A remote owner (a cloud runner's web core) arrives with a lease fence
    // or an owner deadline (CAN-6422).
    const remoteOwner =
      leaseFence !== null || ownerRequestDeadlineMs !== undefined;
    // Cloud delegation and owner capabilities stay separate from a desktop
    // run's preauthorized, same-target children (CAN-9910).
    const runsChildren = isOwnerBound && remoteOwner;
    const localChildren =
      !remoteOwner && launch.childPipelineAuthorizations !== undefined;
    let childAdmission:
      | ((
          request: ChildPipelineAdmissionRequest,
        ) => Promise<ChildPipelineAdmission>)
      | null = null;
    const launcher = codexMcpLauncher;
    const configuredRoot = dataRoot ?? path.dirname(dir);
    const configuredSecureRoot = secureDataRoot;
    const runOwnerRequests = isOwnerBound ? new AbortController() : undefined;
    // A same-target child's own collections and aliases, resolved by the
    // run's core as the child starts (CAN-6868 follow-up 3).
    const childCapabilities =
      runsChildren && ownerRequests !== null
        ? createChildCapabilityStore({
            client: ownerRequests,
            executionId: params.executionId,
            owner: params.owner,
            ...(runOwnerRequests && { signal: runOwnerRequests.signal }),
          })
        : undefined;
    // The run's collections as its core resolved them (CAN-5832); a snapshot
    // that does not parse refuses the launch.
    const pluginCollections =
      isOwnerBound && launch.pluginCollectionSnapshots
        ? parseLaunchPluginCollections(launch.pluginCollectionSnapshots)
        : undefined;
    if (pluginCollections === null) return refuse('start_failed');
    const runtime = createDaemonPipelineRuntime({
      ...(!remoteOwner &&
        hostLaunch.survivalAssessment?.disposition === 'continues' && {
          nativeModelPlan: Object.freeze(
            hostLaunch.survivalAssessment.routes.map((route) =>
              Object.freeze({ ...route }),
            ),
          ),
        }),
      executionsDir: dir,
      bundledActionsDir: launch.bundledActionsDir,
      processEnvironment,
      ...(admitLocalSandboxWrite && { admitLocalSandboxWrite }),
      ...(pluginCollections && { pluginCollections }),
      ...(childCapabilities && { childCapabilities }),
      onStepNotifications: (stepId, notifications): void => {
        for (const { title, body } of notifications)
          post({
            kind: 'notification',
            executionId: params.executionId,
            stepId,
            title,
            body,
          });
      },
      ...(launch.nodeProcess && { nodeProcess: launch.nodeProcess }),
      ...(launch.tsxRuntime && { tsxCli: launch.tsxRuntime }),
      resourceMonitor,
      ...(runsChildren &&
        hostSteps && {
          delegateChildPipeline: (
            request: DelegatedChildPipelineRequest,
          ): Promise<PipelineHostActionResult> => {
            const port = hostSteps;
            if (port === null)
              return Promise.reject(
                new Error(CHILD_REFUSED_MESSAGE(request.pipelineId)),
              );
            return port.delegateChild(
              {
                action: 'run-pipeline',
                childExecutionId: request.childExecutionId,
                pipelineId: request.pipelineId,
                document: request.document,
                inputs: { ...request.inputs },
                target: request.target,
              },
              request.caller,
              AbortSignal.any([
                request.signal,
                AbortSignal.timeout(request.timeoutMs),
              ]),
              {
                deadlineAt: Date.now() + request.timeoutMs,
                artifactsDir: request.artifactsDir,
                registerTimeoutFinalizer: () => undefined,
              },
            );
          },
        }),
      ...((runsChildren || localChildren) && {
        admitChildPipeline: async (
          request: ChildPipelineAdmissionRequest,
        ): Promise<ChildPipelineAdmission> => {
          // Set once the launch is classified, before anything runs.
          if (childAdmission === null)
            throw new Error(CHILD_REFUSED_MESSAGE(request.pipelineId));
          return childAdmission(request);
        },
      }),
      ...(worktree && { worktree }),
      // A read-only job's variants run as child runs its owner places, each
      // in a sandbox of its own; a variant's own run runs the request its
      // owner holds (CAN-6892 part 2). Only a cloud runner's owner asks.
      ...(runsChildren &&
        ownerRequests &&
        launch.isolatedJobs === 'owner' && {
          isolatedJobs: createDaemonIsolatedJobPort(ownerRequests, {
            executionId: params.executionId,
            owner: params.owner,
          }),
        }),
      ...(runsChildren &&
        ownerRequests &&
        launch.isolatedJobs === 'variant' && {
          isolatedVariant: createDaemonIsolatedJobVariantSource(ownerRequests, {
            executionId: params.executionId,
            owner: params.owner,
          }),
        }),
      ...(isOwnerBound && hostSteps && { pipelineHostActions: hostSteps }),
      // A desktop owner decides each step of a run Bots started (CAN-10162
      // R5); a remote owner keeps no Bot modes.
      ...(isOwnerBound &&
        ownerRequests &&
        !remoteOwner && {
          pipelineBotModeSteps: createDaemonBotModeStepPort(ownerRequests, {
            executionId: params.executionId,
            owner: params.owner,
          }),
        }),
      // A brokered run's pre-commit failures go to its owner (CAN-6739).
      ...(isOwnerBound &&
        ownerRequests &&
        launch.repositoryActions === 'brokered' && {
          reportPrecommitFailures: createDaemonPrecommitReporter(
            ownerRequests,
            {
              executionId: params.executionId,
              owner: params.owner,
              ...(runOwnerRequests && { signal: runOwnerRequests.signal }),
            },
          ),
        }),
      // A plan or task run's plan writes go to its owner (CAN-6327).
      ...(isOwnerBound &&
        ownerRequests &&
        launch.event && {
          plans: createDaemonPipelinePlanPorts(ownerRequests, {
            executionId: params.executionId,
            owner: params.owner,
          }),
        }),
      // Model ports only for a launch with model steps: Electron main answers
      // owner requests only for those (CAN-5095), and every other step must
      // not wait on it, as an unbound launch does not.
      ...(isOwnerBound &&
        ownerRequests &&
        launch.providerBinaries && {
          owner: createDaemonPipelineOwnerPorts(ownerRequests, {
            executionId: params.executionId,
            owner: params.owner,
            ...(runOwnerRequests && { signal: runOwnerRequests.signal }),
            // A remote owner (a cloud runner's web core, CAN-6422) arrives
            // with a lease fence or an owner deadline: its Feed tools run
            // here, over owner.ledger.operation.
            remoteOwner,
            ...(!remoteOwner && { ledgerOwner }),
            ...(launch.codexEnvironment && {
              codexEnvironment: launch.codexEnvironment,
            }),
          }),
          ...(launcher && {
            codexRuntime: (): CodexRuntimeService =>
              acquireDaemonPipelineCodexRuntime({
                dataRoot: configuredRoot,
                ...(configuredSecureRoot !== null && {
                  secureDataRoot: configuredSecureRoot,
                }),
                mcpLauncher: launcher,
                onProcess: (event) => post({ kind: 'process', ...event }),
              }),
          }),
        }),
    });
    let pipeline: Pipeline;
    try {
      pipeline = parsePipelineText(JSON.stringify(launch.pipeline));
      if (
        launch.parent &&
        (remoteOwner ||
          !worktree ||
          !(await admittedParent(
            hostLaunch,
            dir,
            pipeline,
            parsePreferenceLocator(launch.pipelinePreferenceLocator),
          )))
      )
        throw new Error('Invalid child workflow lineage.');
    } catch (error) {
      return refuse('start_failed', error);
    }
    // Model steps resolve against their core's model registry; a later launch's
    // wins. Its supervisor revokes survival of runs admitted under another.
    if (
      isOwnerBound &&
      launch.modelCatalog &&
      !applyModelRegistrySnapshot(launch.modelCatalog)
    )
      return refuse('start_failed');
    const classifierOptions: DaemonPipelineClassifierOptions = {
      hostSteps: isOwnerBound ? 'owner' : 'refuse',
      modelSteps: isOwnerBound ? 'claude_codex' : 'refuse',
      commitHooks:
        isOwnerBound && launch.precommitHooks === 'owner' ? 'owner' : 'refuse',
      // A cloud runner's sandbox holds the run's GitHub credentials, and
      // this host reports pre-commit failures itself (CAN-6739).
      repositoryActions:
        isOwnerBound && launch.repositoryActions === 'brokered'
          ? 'brokered'
          : 'refuse',
      // The executor resolves a composite's inputs as the classifier does;
      // which runs reach the host is the dispatching core's choice (CAN-6316 G4).
      compositeModels: isOwnerBound ? 'resolve' : 'refuse',
      // A remote owner gets a copy of each file a message attaches
      // (CAN-6857), so a cloud runner takes `attachments`.
      hostAttachments: isOwnerBound && remoteOwner ? 'copy' : 'refuse',
      childPipelines: runsChildren || localChildren ? 'host' : 'refuse',
      // Cloud model preflight checked a matrix axis model's values, and the
      // owner admits each model as its step asks for a route (CAN-7018).
      matrixModels: runsChildren ? 'owner' : 'refuse',
      // Its owner runs a child on another target in a sandbox of its own
      // (CAN-6868 part 3).
      delegatedChildren: runsChildren && hostSteps ? 'owner' : 'refuse',
    };
    const classification = classifyDaemonPipeline(
      pipeline,
      {
        runtime,
        repoPath: launch.repoPath ?? launch.cwd,
        // The run's aliases as its core resolved them at launch (CAN-5832).
        ...(isOwnerBound &&
          launch.modelAliasResolutions && {
            modelAliases: launch.modelAliasResolutions,
          }),
        ...(pluginCollections && {
          pluginCollections: new Set(Object.keys(pluginCollections)),
          // Read here from the snapshots, as the core read them (CAN-6168).
          codexPluginCollections:
            codexServablePluginCollections(pluginCollections),
        }),
        // The run's inputs, resolved as its core and executor do (CAN-6012).
        ...(isOwnerBound && {
          inputs: resolveDaemonPipelineInputs(pipeline, launch.inputs),
        }),
        ...(isOwnerBound && { env: launch.env }),
      },
      classifierOptions,
    );
    if (!classification.eligible)
      return refuse(
        classification.reason === 'host_step' ||
          classification.reason === 'host_paths' ||
          classification.reason === 'host_inputs'
          ? 'host_steps'
          : 'model_steps',
      );
    if (classification.modelSteps > 0) {
      // Model steps run the app's own CLIs (D21), Codex ones the run's Codex environment (D20).
      if (
        !launch.modelCatalog ||
        !launch.providerBinaries ||
        !useProviderBinaries(launch.providerBinaries) ||
        !launch.bundledResourcesDir ||
        !useBundledResources(launch.bundledResourcesDir)
      )
        return refuse('start_failed');
      if (
        classification.modelHarnesses.includes('codex') &&
        (!launch.codexEnvironment || !launcher)
      )
        return refuse('start_failed');
    }
    // A read-only job variant's own run (CAN-6892) was checked as its
    // parent's whole workflow, and runs only the variant's job.
    let executed = pipeline;
    if (launch.isolatedJobs === 'variant') {
      const variant =
        runsChildren && launch.isolatedVariantJob !== undefined
          ? isolatedJobVariantPipeline(pipeline, launch.isolatedVariantJob)
          : null;
      if (variant === null) return refuse('start_failed');
      executed = variant;
    }
    // A run with children may start model steps only they hold: the
    // launch's CLIs are taken when it brings them, and its resources, where
    // a bundled child resolves from, whenever it names them (CAN-6868).
    const children = (classification.childPipelines ?? 0) > 0;
    if (
      children &&
      launch.bundledResourcesDir !== undefined &&
      !useBundledResources(launch.bundledResourcesDir)
    )
      return refuse('start_failed');
    const childModels =
      children &&
      launch.modelCatalog !== undefined &&
      launch.bundledResourcesDir !== undefined &&
      launch.providerBinaries !== undefined &&
      useProviderBinaries(launch.providerBinaries);
    const modelsReady = classification.modelSteps > 0 || childModels;
    if (children && localChildren)
      childAdmission = (request): Promise<ChildPipelineAdmission> =>
        admitLocalChild(request, runtime, launch.repoPath ?? launch.cwd);
    else if (children)
      childAdmission = childAdmissionFor({
        runtime,
        repoPath: launch.repoPath ?? launch.cwd,
        env: launch.env,
        options: classifierOptions,
        modelsReady,
        codexReady: launch.codexEnvironment !== undefined && launcher !== null,
        ...(childCapabilities && { capabilities: childCapabilities }),
      });
    const { executionId } = params;
    /** The children this run started here, at any depth (CAN-6868). */
    const childIds = new Set<string>();
    let handle: ExecutionHandle | null = null;
    const executionOptions: ExecutionOptions = {
      // Shell-only runs have no app-owned model or host-action dependency to
      // assess. Preserve their existing records on every composition.
      ...(!remoteOwner &&
        isOwnerBound &&
        (classification.modelSteps > 0 ||
          (classification.hostSteps ?? 0) > 0) && {
          survivalAssessment: hostLaunch.survivalAssessment
            ? WorkerPipelineSurvivalAssessmentSchema.parse(
                hostLaunch.survivalAssessment,
              )
            : pausedPipelineSurvivalAssessment({
                identity: {
                  executionId: params.executionId,
                  owner: params.owner,
                  runScope: params.runScope,
                  workspaceId: params.workspaceId,
                  worktreeId: params.worktreeId,
                },
                evidence: launch.nativeRouteEvidence,
                setupFailure: unadmittedPipelineSetupFailure(launch),
                blockers: [
                  ...(launch.nativeRouteBlockers ?? []),
                  ...((classification.hostSteps ?? 0) > 0
                    ? ['host-step' as const]
                    : []),
                  ...(classification.modelHarnesses.includes('claude') ||
                  launch.modelAliasResolutions !== undefined ||
                  launch.pluginCollectionSnapshots !== undefined
                    ? ['setup-lease' as const]
                    : []),
                  'configuration-unverified',
                ],
              }),
        }),
      cwd: launch.cwd,
      ...launch.parent,
      ...(localChildren && {
        childPipelineAuthorizations: launch.childPipelineAuthorizations,
      }),
      pipelineId: params.pipelineId,
      scope: params.runScope,
      target,
      executionCheckoutRoot: launch.executionCheckoutRoot,
      env: { ...launch.env },
      secretEnv: Object.keys(launch.secretEnv).length
        ? { ...launch.secretEnv }
        : undefined,
      inputs: launch.inputs,
      ...launchTriggerOptions(launch.event, pipeline),
      pipelineFileDir: launch.pipelineFileDir,
      pipelineDataDir: launch.pipelineDataDir,
      assetsDir: launch.assetsDir,
      assetPaths: launch.assetPaths,
      ...(launch.globalWorkspaceDir !== undefined && {
        globalWorkspaceDir: launch.globalWorkspaceDir,
      }),
      repoPath: launch.repoPath,
      runtime,
      ...(modelsReady && {
        modelConfig: normalizeAgentModelConfig(launch.modelConfig),
        agentTerminalMode: false,
      }),
      ...(pluginCollections &&
        launch.pluginCollectionPreferences !== undefined && {
          pluginCollectionPreferences:
            normalizePipelinePluginCollectionPreferences(
              launch.pluginCollectionPreferences,
            ),
        }),
      ...(launch.modelAliasPreferences !== undefined && {
        // The executor's own normalizer: a run's reset entries must survive.
        modelAliasPreferences: normalizeExecutionModelAliasPreferences(
          launch.modelAliasPreferences,
        ),
      }),
      executionId,
      ...(params.workspaceId !== null && { projectId: params.workspaceId }),
      ...(params.worktreeId !== null && { worktreeId: params.worktreeId }),
      pipelinePreferenceLocator: parsePreferenceLocator(
        launch.pipelinePreferenceLocator,
      ),
      sharedPipelineSource: normalizeSharedPipelineSource(
        launch.sharedPipelineSource,
      ),
      curatedPipelineSource: normalizeCuratedPipelineSource(
        launch.curatedPipelineSource,
      ),
      executionContext: params.owner ?? undefined,
      initiationSource:
        params.initiationSource === 'unknown'
          ? undefined
          : params.initiationSource,
      initiator: normalizeExecutionInitiator(launch.initiator),
      agentOrigin: normalizeAgentChatAddress(launch.agentOrigin),
      // Kept as sent, validated where read; garbled reads as the floor.
      botModeOrigins: unionStoredBotModeOrigins(launch.botModeOrigins),
      onEvent: (event): void => {
        if (event.executionId !== executionId) {
          // A child this run started here, at any depth (CAN-6868): its
          // owner records it as the run's child.
          const parent = event.state.parent_execution_id;
          if (
            (runsChildren || localChildren) &&
            parent !== undefined &&
            (parent === executionId || childIds.has(parent))
          ) {
            childIds.add(event.executionId);
            post({
              kind: 'child',
              executionId,
              event: event.type,
              execution: projectPipelineExecution(event.state),
            });
          }
          return;
        }
        post({
          kind: 'execution',
          executionId,
          event: event.type,
          execution: projectPipelineExecution(event.state),
        });
        if (handle && isSettled(event.state)) forget(executionId, handle);
      },
      onStepOutput: (event): void => {
        // Output dropped under congestion stays in the persisted step log.
        if (event.executionId !== executionId || channel.congested()) return;
        post({
          kind: 'output',
          executionId,
          jobId: event.jobId,
          stepId: event.stepId,
          attempt: event.attempt,
          ...(event.iteration !== undefined && { iteration: event.iteration }),
          stream: event.stream,
          text: event.data,
        });
      },
    };
    // A start never writes over a run the store holds: a start over may have
    // run its execution while it waited on its secrets (CAN-6103).
    if (
      run === START &&
      (runs.has(executionId) ||
        (await loadExecutionState(executionId, dir)) !== null)
    )
      return refuse('start_failed');
    try {
      handle = await run.begin(executed, executionOptions);
    } catch (error) {
      warn('The pipeline host could not start a workflow run.');
      return error instanceof PipelineExecutionNotFoundError
        ? refuse('not_found')
        : error instanceof LocalSandboxStateError
          ? refuse(error.code)
          : refuse(run.refused, error);
    }
    const started = handle;
    // The executor rejects completion only on its own failure; observe it so
    // that failure never ends the host.
    const finished = started
      .waitForCompletion()
      .then(
        () => forget(executionId, started),
        () => {
          warn('A workflow run ended with an executor error.');
          const failed = started.getState();
          // A fenced incarnation reports nothing more (CAN-6198).
          if (TERMINAL.has(failed.status) && !fenced())
            publish(executionId, failed);
          forget(executionId, started);
        },
      )
      .finally(() => {
        finishing.delete(started);
        settleExits();
      })
      .catch(() => warn('The pipeline host could not retire a workflow run.'));
    finishing.set(started, finished);
    const state = started.getState();
    if (!isSettled(state)) {
      runs.set(executionId, {
        handle: started,
        runtime,
        ...(runOwnerRequests && { ownerRequests: runOwnerRequests }),
      });
      if (isOwnerBound) ownerBound.add(executionId);
    }
    respond(id, run.answer(state));
  };

  /** The stored state, or the live run's while it isn't terminal. */
  const currentState = async (
    dir: string,
    executionId: string,
  ): Promise<ExecutionState | null> => {
    const stored = await loadExecutionState(executionId, dir);
    return stored && TERMINAL.has(stored.status)
      ? stored
      : (runs.get(executionId)?.handle.getState() ?? stored);
  };

  const get = async (
    id: number,
    dir: string,
    executionId: string,
    detail: boolean,
  ): Promise<void> => {
    const state = await currentState(dir, executionId);
    if (state === null) return respond(id, null);
    respond(
      id,
      detail
        ? projectPipelineExecutionView(state, { detail: true })
        : projectPipelineExecution(state),
    );
  };

  const cancel = async (
    id: number,
    dir: string,
    executionId: string,
    mode: 'finalize' | 'drain',
  ): Promise<void> => {
    // A fenced incarnation changes no run, cancellations included (CAN-6198).
    if (fenced()) return fail(id, 'closed');
    const live = runs.get(executionId)?.handle;
    const ownerRequests = runs.get(executionId)?.ownerRequests;
    try {
      if (mode === 'drain') {
        if (live) {
          await requestExecutionCancellation(executionId, dir);
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timedOut = new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), DRAIN_TIMEOUT_MS);
          });
          const cancelling = live.cancel();
          // A step waiting on its owner ends only once that request does.
          ownerRequests?.abort();
          const outcome = await Promise.race([cancelling, timedOut]);
          clearTimeout(timer);
          if (outcome === 'timeout') return fail(id, 'drain_timed_out');
          return respond(id, projectPipelineExecution(outcome));
        }
        await settling(executionId);
        if (fenced()) return fail(id, 'closed');
        const stored = await loadExecutionState(executionId, dir);
        if (stored && TERMINAL.has(stored.status))
          return respond(id, projectPipelineExecution(stored));
        const cancelled = await cancelPipelineExecution(
          executionId,
          runtimeFor(dir, executionId),
          {
            allowRecoveredFallback: false,
            onDescendantSettled: (child) => publish(child.id, child),
          },
        );
        publish(executionId, cancelled);
        return respond(id, projectPipelineExecution(cancelled));
      }
      if (live) {
        // Join a checkpoint already in flight before finalizing its durable
        // pause. A stuck executor retains the existing recovered fallback.
        const cancelling = live
          .cancel()
          .then(() => finishing.get(live))
          .catch(() => undefined);
        ownerRequests?.abort();
        // Recovery must retain cancellation if the host exits during the join.
        await requestExecutionCancellation(executionId, dir);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            cancelling,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, DRAIN_TIMEOUT_MS);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      } else {
        ownerRequests?.abort();
        await settling(executionId);
      }
      if (fenced()) return fail(id, 'closed');
      const cancelled = await cancelPipelineExecution(
        executionId,
        runtimeFor(dir, executionId),
        { onDescendantSettled: (child) => publish(child.id, child) },
      );
      // A live executor reports its own terminal state, but a pause finalized
      // here needs its own terminal publication after the checkpoint event.
      if (!live || !TERMINAL.has(live.getState().status))
        publish(executionId, cancelled);
      return respond(id, projectPipelineExecution(cancelled));
    } catch (error) {
      if (error instanceof PipelineExecutionNotFoundError)
        return fail(id, 'not_found');
      return fail(id, 'cancel_failed', error);
    }
  };

  const checkpoint = async (id: number): Promise<void> => {
    admissionOpen = false;
    await Promise.allSettled([...admitting]);
    const live = [...runs.values()].map(({ handle }) => handle);
    // Runs that already reported their outcome still clear their cancellation
    // marker under the data root; the answer waits for them too.
    const retiring = [...finishing]
      .filter(([handle]) => !live.includes(handle))
      .map(([, finished]) => finished);
    const pausing = live.map((handle) =>
      handle.pauseForShutdown
        ? handle.pauseForShutdown()
        : Promise.reject(new Error('The run cannot pause.')),
    );
    // A step waiting on its owner pauses only once that request ends; the
    // supervisor has already withdrawn its relays, so nothing would settle it.
    ownerRequests?.close();
    const settled = await Promise.allSettled(pausing);
    await Promise.allSettled(retiring);
    // Its app-servers end before the answer, so nothing outlives the checkpoint (D17).
    await shutdownDaemonPipelineCodexRuntime().catch(() =>
      warn('The pipeline host could not stop its Codex runtime.'),
    );
    const rejected = settled.find((result) => result.status === 'rejected');
    if (rejected) return fail(id, 'checkpoint_failed', rejected.reason);
    respond(id, { checkpointedCount: live.length });
  };

  /**
   * Kills every step process group still known. A negative PID names a POSIX
   * group; Windows refuses it, and its job objects end the trees instead.
   */
  const killProcessGroups = (): void => {
    for (const group of new Set(
      [...processGroups.values()].map((entry) => entry.group),
    )) {
      try {
        process.kill(-group, 'SIGKILL');
      } catch {
        // Already gone, or a platform without process groups.
      }
    }
  };

  /**
   * The core that launched this host is gone (CAN-6481), so no owner or
   * stream can reach its runs. Each run pauses as `core_lost`, ending its
   * steps; a step still alive after CORE_LOSS_DRAIN_MS is killed, and the
   * host exits. A resume reruns the interrupted step.
   */
  const coreLost = async (): Promise<void> => {
    ledgerOwner.setAvailable(false);
    coreLossStarted = true;
    const deadline = setTimeout(() => {
      killProcessGroups();
      channel.exit(1);
    }, CORE_LOSS_EXIT_MS);
    admissionOpen = false;
    await Promise.allSettled([...admitting]);
    const pausing = [...runs.values()].flatMap(({ handle }) => {
      const paused = handle.pauseForCoreLoss?.() ?? handle.pauseForShutdown?.();
      return paused ? [paused] : [];
    });
    // After the pause is under way, so a withdrawn owner or host call stops
    // its step as paused rather than failing it, as the checkpoint does.
    hostSteps?.close();
    ownerRequests?.close();
    const settled = Promise.allSettled(pausing);
    const within = async (ms: number): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        settled,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
        }),
      ]);
      clearTimeout(timer);
    };
    await within(CORE_LOSS_DRAIN_MS);
    // A step that ignored its stop, or a descendant that outlived its step,
    // is killed; its run then records the pause.
    killProcessGroups();
    await within(CORE_LOSS_DRAIN_MS);
    await shutdownDaemonPipelineCodexRuntime().catch(() => undefined);
    clearTimeout(deadline);
    channel.exit(0);
  };

  /** Pauses the owner-bound runs named: their owner is gone (CAN-5771). Admission stays open. */
  const pause = async (
    id: number,
    executionIds: string[],
    reason: 'owner_lost' | undefined,
  ): Promise<void> => {
    const live = executionIds
      .filter((executionId) => ownerBound.has(executionId))
      .flatMap((executionId) => {
        const run = runs.get(executionId);
        return run ? [run] : [];
      });
    const pausing = live.map(({ handle }) => {
      // A remote owner's loss records its own reason (CAN-6102).
      const paused =
        reason === 'owner_lost'
          ? handle.pauseForOwnerLoss?.()
          : handle.pauseForShutdown?.();
      return paused ?? Promise.reject(new Error('The run cannot pause.'));
    });
    for (const run of live) run.ownerRequests?.abort();
    const settled = await Promise.allSettled(pausing);
    const rejected = settled.find((result) => result.status === 'rejected');
    if (rejected) return fail(id, 'checkpoint_failed', rejected.reason);
    respond(id, { pausedCount: live.length });
  };

  /**
   * Checkpoints one run so its host can roll over (CAN-6199); admission stays
   * open. A run that is not live answers as it is stored.
   */
  const checkpointRun = async (
    id: number,
    dir: string,
    executionId: string,
    drainMs: number,
  ): Promise<void> => {
    // A fenced incarnation checkpoints nothing: its runs already stopped (CAN-6198).
    if (fenced()) return fail(id, 'closed');
    // A run whose start is still being admitted is live once that settles.
    await Promise.allSettled([...admitting]);
    const run = runs.get(executionId);
    if (!run) {
      const stored = await currentState(dir, executionId);
      if (stored === null) return fail(id, 'not_found');
      return respond(id, projectPipelineExecution(stored));
    }
    const paused = run.handle.pauseForRollover?.({
      drainMs,
      // A step waiting on its owner ends only once that request does.
      onCheckpoint: () => run.ownerRequests?.abort(),
    });
    if (!paused) return fail(id, 'checkpoint_failed');
    try {
      return respond(id, projectPipelineExecution(await paused));
    } catch (error) {
      return fail(id, 'checkpoint_failed', error);
    }
  };

  /** Waits for a run's executor to settle once it reported its outcome. */
  const settling = async (executionId: string): Promise<void> => {
    await Promise.all(
      [...finishing]
        .filter(([handle]) => handle.id === executionId)
        .map(([, finished]) => finished),
    );
  };

  /**
   * The run's handle while its executor runs. One that already reported
   * its outcome, which its store may show before the host retires it,
   * settles first, so a control that follows it at once finds it stored.
   */
  const liveHandle = async (
    executionId: string,
  ): Promise<ExecutionHandle | undefined> => {
    const live = runs.get(executionId)?.handle;
    if (!live || !isSettled(live.getState())) return live;
    await settling(executionId);
    return runs.get(executionId)?.handle;
  };

  /**
   * Resumes a run whose executor still runs its other jobs: its paused jobs
   * continue in place, as desktop resumes an active run (CAN-4141).
   */
  const resumeLive = async (
    id: number,
    live: ExecutionHandle,
    control: Extract<
      PipelineHostControl,
      { operation: 'worker.pipeline.execution.resume' }
    >,
    secretEnv: Readonly<Record<string, string>>,
  ): Promise<void> => {
    const current = live.getState();
    const { params } = control;
    const answered = (): void =>
      respond(id, {
        outcome: 'already_running',
        execution: projectPipelineExecution(current),
      });
    if (!live.resumePaused) return answered();
    const pauseResponses = pauseResponsesOf(control);
    const answering = (pauseResponses?.length ?? 0) > 0;
    let reasonIds =
      params.statusReasonIds ??
      (answering
        ? []
        : current.status_reasons
            .filter((reason) => reason.kind !== 'input_required')
            .map((reason) => reason.id));
    if (new Set(reasonIds).size !== reasonIds.length)
      return fail(id, 'control_failed');
    if (params.allowStaleNoop && params.statusReasonIds) {
      reasonIds = currentReasonIds(current, reasonIds) ?? [];
      if (reasonIds.length === 0 && !answering)
        return respond(id, {
          outcome: 'stale_noop',
          execution: projectPipelineExecution(current),
        });
    }
    if (reasonIds.length === 0 && !answering) return answered();
    try {
      await live.resumePaused(
        reasonIds,
        pauseResponses,
        params.persistInitiationSource ? params.initiationSource : undefined,
        undefined,
        // The control's own secrets replace the run's, none when it redeemed
        // none, as for a stored run.
        { secretEnv: { ...secretEnv } },
      );
    } catch (error) {
      return fail(id, 'control_failed', error);
    }
    // The run as it is now, so an end posted before this answer shows in it.
    respond(id, controlStarted(live.getState()));
  };

  /**
   * Retries a stored run (CAN-4141): `failed_only` runs its failed work
   * again in place, `from_start` its snapshot as `hostLaunch`'s new
   * execution, never over a run the store holds.
   */
  const retryStored = async (
    id: number,
    dir: string,
    control: Extract<
      PipelineHostControl,
      { operation: 'worker.pipeline.execution.retry' }
    >,
    hostLaunch: PipelineHostLaunch,
  ): Promise<void> => {
    const { executionId, mode, initiationSource } = control.params;
    const target = hostLaunch.params.executionId;
    const fromStart = mode === 'from_start';
    // A start over runs as a new execution; a retry in place, as itself.
    if (fromStart ? target === executionId : target !== executionId)
      return fail(id, 'control_failed');
    if ((await liveHandle(executionId)) || (await liveHandle(target)))
      return fail(id, 'control_failed');
    await settling(executionId);
    if ((await loadExecutionState(executionId, dir)) === null)
      return fail(id, 'not_found');
    if (fromStart && (await loadExecutionState(target, dir)) !== null)
      return fail(id, 'control_failed');
    return start(id, dir, hostLaunch, {
      begin: (_pipeline, options) =>
        fromStart
          ? rerunPipelineExecution(executionId, {
              ...replayOptionsOf(options),
              executionId: target,
              ...(initiationSource !== undefined && { initiationSource }),
            })
          : retryPipelineExecution(executionId, replayOptionsOf(options)),
      answer: controlStarted,
      refused: 'control_failed',
    });
  };

  /**
   * Resumes a stored paused run (CAN-4141) with its launch, whatever paused
   * it: a lost owner, a checkpoint, a provider or an input request. The
   * executor checks each pause answer against the pause it names.
   */
  const resumeStored = async (
    id: number,
    dir: string,
    control: Extract<
      PipelineHostControl,
      { operation: 'worker.pipeline.execution.resume' }
    >,
    hostLaunch: PipelineHostLaunch,
  ): Promise<void> => {
    const { params } = control;
    const { executionId } = params;
    // A run that just paused still settles its executor; resume the stored run after.
    await settling(executionId);
    const stored = await loadExecutionState(executionId, dir);
    if (stored === null) return fail(id, 'not_found');
    const unchanged = (): void =>
      respond(id, {
        outcome: 'stale_noop',
        execution: projectPipelineExecution(stored),
      });
    const statusReasonIds = params.allowStaleNoop
      ? currentReasonIds(stored, params.statusReasonIds)
      : params.statusReasonIds;
    if (statusReasonIds?.length === 0) return unchanged();
    if (TERMINAL.has(stored.status))
      return params.allowStaleNoop ? unchanged() : fail(id, 'control_failed');
    const pauseResponses = pauseResponsesOf(control);
    return start(id, dir, hostLaunch, {
      begin: (_pipeline, options) => {
        const { inputs: _inputs, executionId: _id, ...rest } = options;
        void _inputs;
        void _id;
        return resumePipeline(executionId, {
          ...rest,
          ...(statusReasonIds && { statusReasonIds }),
          ...(pauseResponses && { pauseResponses }),
          initiationSource: params.persistInitiationSource
            ? params.initiationSource
            : stored.initiation_source,
        });
      },
      answer: controlStarted,
      refused: 'control_failed',
    });
  };

  /**
   * Runs a recovery control (CAN-4141) on a run this host's store holds, as
   * a cloud runner serves it (CAN-6103): a resume continues the run's
   * paused work, whatever paused it (a lost owner, a checkpoint or a
   * provider), validating each pause answer against the pause it names; a
   * retry runs its failed work again in place, or its snapshot again as a
   * new run. `hostLaunch` is the run's launch, resolved again for the
   * control, so the run continues with the runtime it started with.
   */
  const control = async (
    id: number,
    dir: string,
    request: PipelineHostControl,
    hostLaunch: PipelineHostLaunch,
  ): Promise<void> => {
    // A fenced incarnation changes no run (CAN-6198).
    if (!admissionOpen || fenced()) return fail(id, 'closed');
    const ran = await claiming(
      [request.params.executionId, hostLaunch.params.executionId],
      async () => {
        if (request.operation === 'worker.pipeline.execution.retry')
          return retryStored(id, dir, request, hostLaunch);
        const { executionId } = request.params;
        if (hostLaunch.params.executionId !== executionId)
          return fail(id, 'control_failed');
        const live = await liveHandle(executionId);
        if (live)
          return resumeLive(id, live, request, hostLaunch.launch.secretEnv);
        return resumeStored(id, dir, request, hostLaunch);
      },
    );
    if (!ran) fail(id, 'control_failed');
  };

  /**
   * Cancels one matrix variant (CAN-9910 S3): in place when the run is live,
   * or against stored state when the run has settled as paused (mirroring the
   * desktop local-worker path). If cancelling the last paused blocker leaves
   * remaining non-terminal work (`status === 'pending'`), resumes the run with
   * its stored launch and rolls back to `paused` if resume fails. With
   * `holdPaused` its owner admitted no new start: the cancel is recorded and
   * such a run stays paused for a later Resume, so a cancel is never refused
   * for capacity and never starts work its owner did not admit.
   */
  const cancelVariant = async (
    id: number,
    dir: string,
    executionId: string,
    jobId: string,
    variantJobId: string,
    hostLaunch: PipelineHostLaunch,
    holdPaused: boolean,
  ): Promise<void> => {
    if (fenced()) return fail(id, 'closed');
    const live = await liveHandle(executionId);
    if (live) {
      // A live run is cancelled in place and starts nothing new, so
      // `holdPaused`, which only withholds a new start, has nothing to hold.
      if (!live.cancelMatrixVariant) return fail(id, 'control_failed');
      try {
        const state = await live.cancelMatrixVariant(jobId, variantJobId);
        return respond(id, controlUpdated(state));
      } catch (error) {
        if (error instanceof MatrixExecutorInactiveError) {
          const latest = live.getState();
          if (
            ['success', 'failure', 'cancelled', 'skipped'].includes(
              latest.jobs[variantJobId]?.status ?? '',
            )
          )
            return respond(id, controlUpdated(latest));
          // Executor became inactive concurrently (e.g. settled as paused);
          // wait for it to finish settling and fall through to stored state.
        } else if (error instanceof PipelineExecutionNotFoundError) {
          return fail(id, 'not_found');
        } else {
          return fail(id, 'control_failed', error);
        }
      }
    }
    await settling(executionId);
    if (fenced()) return fail(id, 'closed');
    const stored = await loadExecutionState(executionId, dir);
    if (!stored) return fail(id, 'not_found');
    if (
      (stored.status === 'running' || stored.status === 'pending') &&
      stored.owner_pid !== undefined &&
      stored.owner_pid !== process.pid &&
      !(await isKnownOrphanedExecution(stored))
    )
      return fail(id, 'control_failed');
    const variant = stored.jobs[variantJobId];
    if (variant?.status === 'running') return fail(id, 'control_failed');
    const variantAlreadyTerminal =
      variant !== undefined &&
      ['success', 'failure', 'cancelled', 'skipped'].includes(variant.status);
    let cancelled: ExecutionState;
    try {
      cancelled = prepareMatrixVariantCancellation(structuredClone(stored), {
        executionId,
        jobId,
        variantJobId,
      });
    } catch (error) {
      return fail(id, 'control_failed', error);
    }
    if (variantAlreadyTerminal) return respond(id, controlUpdated(cancelled));
    if (cancelled.status === 'pending' && holdPaused) {
      cancelled.status = 'paused';
      cancelled.completed_at = undefined;
      beginExecutionPause(cancelled);
    }
    if (cancelled.status === 'pending') {
      if (!admissionOpen || fenced()) return fail(id, 'closed');
      if (hostLaunch.params.executionId !== executionId)
        return fail(id, 'control_failed');
    }
    try {
      await saveExecutionState(cancelled, dir);
    } catch (error) {
      return fail(id, 'control_failed', error);
    }
    publish(executionId, cancelled);
    if (cancelled.status !== 'pending')
      return respond(id, controlUpdated(cancelled));
    return start(id, dir, hostLaunch, {
      begin: (_pipeline, options) => {
        const { inputs: _inputs, executionId: _id, ...rest } = options;
        void _inputs;
        void _id;
        return resumePipeline(executionId, {
          ...rest,
          initiationSource: stored.initiation_source,
        });
      },
      answer: controlStarted,
      refused: 'control_failed',
      onFail: async () => {
        if (fenced()) return;
        const resumable = structuredClone(cancelled);
        resumable.status = 'paused';
        resumable.completed_at = undefined;
        beginExecutionPause(resumable);
        await saveExecutionState(resumable, dir);
        publish(executionId, resumable);
      },
    });
  };

  /** A start, unless a start or control of its execution is under way. */
  const claimedStart = async (
    id: number,
    dir: string,
    hostLaunch: PipelineHostLaunch,
  ): Promise<void> => {
    const ran = await claiming([hostLaunch.params.executionId], () =>
      start(id, dir, hostLaunch),
    );
    if (!ran) fail(id, 'start_failed');
  };

  const handle = async (
    id: number,
    request: PipelineHostRequest,
  ): Promise<void> => {
    if (request.op === 'configure') {
      const sandboxWrites = pipelineHostLocalSandboxWriteCheck(
        request.localSandboxWrites,
      );
      if (sandboxWrites === null) return fail(id, 'closed');
      ledgerOwner.setAvailable(request.ledgerOwnerAvailable ?? true);
      // The host never overrides its data root: it refuses another one.
      if (!(await isOwnDataRoot(request.dataRoot))) return fail(id, 'closed');
      admitLocalSandboxWrite = sandboxWrites.check;
      executionsDir = path.join(request.dataRoot, 'pipeline-executions');
      // A cloud runner fences with its delegation lease epoch, since every
      // incarnation runs as the same PIDs in its own container (CAN-6198).
      if (request.ownerLease) {
        leaseFence?.dispose();
        const fence = createLeasePipelineOwnerFence({
          lease: request.ownerLease,
        });
        leaseFence = fence;
        installPipelineOwnerFence(fence);
        // The supervisor stops this host and starts none for this
        // incarnation again, also when the lease was over at configure.
        const report = (): void => {
          const state = fence.state();
          if (state !== 'held') post({ kind: 'fenced', state });
        };
        if (fence.fenced.aborted) report();
        else fence.fenced.addEventListener('abort', report, { once: true });
      } else await configurePipelineOwnerFence(options.inspectProcess);
      dataRoot = request.dataRoot;
      secureDataRoot = request.secureDataRoot ?? null;
      codexMcpLauncher = request.codexMcpLauncher ?? null;
      readMemory = isPipelineHostMemoryBudget(request.memory)
        ? createPipelineHostMemoryReader({ budget: request.memory })
        : null;
      const hostChannel = {
        raise: (hostRequest: WorkerPipelineHostRequest): void =>
          post({ kind: 'hostRequest', request: hostRequest }),
        withdraw: (executionId: string, requestId: string): void =>
          post({ kind: 'hostRequestWithdrawn', executionId, requestId }),
      };
      ownerRequestDeadlineMs = positiveDeadline(request.ownerRequestDeadlineMs);
      // A remote owner (a cloud runner's web core) arrives with a lease
      // fence or an owner deadline. It can't read this host's paths, so a
      // message's attachments cross to it as copies (CAN-6857).
      hostSteps ??= createDaemonHostStepPort(hostChannel, {
        carryAttachments:
          leaseFence !== null || ownerRequestDeadlineMs !== undefined,
      });
      ownerRequests ??= createPipelineOwnerClient(hostChannel, {
        minimumDeadlineMs: () => ownerRequestDeadlineMs,
      });
      return respond(id, null);
    }
    const dir = executionsDir;
    if (dir === null) return fail(id, 'closed');
    switch (request.op) {
      case 'start':
      case 'control': {
        const admitted =
          request.op === 'start'
            ? claimedStart(id, dir, request.start)
            : control(id, dir, request.control, request.start);
        const settle = (): void => {
          admitting.delete(admitted);
          settleExits();
        };
        admitting.add(admitted);
        void admitted.then(settle, settle);
        return admitted;
      }
      case 'get':
        return get(id, dir, request.executionId, request.detail === true);
      case 'list':
        return respond(
          id,
          await listPipelineExecutionPage(
            await listExecutionSummaries(dir),
            (executionId) => currentState(dir, executionId),
            request.query,
          ),
        );
      case 'cancel': {
        // A start or control admitting the run settles first, so the cancel
        // reaches the run it starts instead of a store it then overwrites;
        // the cancel then holds the run, so none starts it meanwhile.
        const { executionId } = request;
        for (
          let held = claimed.get(executionId);
          held;
          held = claimed.get(executionId)
        )
          await held;
        await claiming([executionId], () =>
          cancel(id, dir, executionId, request.mode),
        );
        return;
      }
      case 'sweep': {
        const errors = await recoverOrphanedPipelineExecutions(
          request.executionIds,
          dir,
        );
        // The wire carries only a count. Keep bounded, path-free diagnostics
        // next to the sweep, using the executor's sanitized failure facts.
        for (const { executionId, name, code } of errors.slice(0, 20)) {
          const run = /^[a-zA-Z0-9_-]{1,128}$/.test(executionId)
            ? executionId
            : 'unknown';
          warn(
            `Pipeline ${run} recovery failed (${name}${code ? ` ${code}` : ''}).`,
          );
        }
        return respond(id, { failureCount: errors.length });
      }
      case 'checkpoint':
        await checkpoint(id);
        hostSteps?.close();
        return;
      case 'hostSettled': {
        const { requestId, settlement } = request;
        if (
          !ownerRequests?.settle(requestId, settlement) &&
          settlement.kind !== 'owner'
        )
          hostSteps?.settle(requestId, settlement);
        return respond(id, null);
      }
      case 'pause':
        return pause(id, request.executionIds, request.reason);
      case 'invalidateSurvival': {
        const live = runs.get(request.executionId)?.handle;
        if (!live?.invalidateSurvival) return fail(id, 'not_found');
        await live.invalidateSurvival(request.blocker);
        return respond(id, null);
      }
      case 'checkpointRun':
        return checkpointRun(id, dir, request.executionId, request.drainMs);
      case 'lease':
        // The fence stops each run loop itself once the lease is gone.
        if (!leaseFence) return fail(id, 'closed');
        leaseFence.observe(request.observation);
        return respond(id, { state: leaseFence.state() });
      case 'ownerDeadline':
        ownerRequestDeadlineMs = positiveDeadline(
          request.ownerRequestDeadlineMs,
        );
        return respond(id, null);
      case 'cancelVariant': {
        const {
          executionId,
          jobId,
          variantJobId,
          start: hostLaunch,
          holdPaused,
        } = request;
        // Track in admitting so settleExits/checkpoint/coreLost wait for the
        // variant cancellation (and any resulting auto-resume) to finish.
        const admitted = (async (): Promise<void> => {
          for (
            let held = claimed.get(executionId);
            held;
            held = claimed.get(executionId)
          )
            await held;
          const ran = await claiming([executionId], () =>
            cancelVariant(
              id,
              dir,
              executionId,
              jobId,
              variantJobId,
              hostLaunch,
              holdPaused === true,
            ),
          );
          if (!ran) fail(id, 'control_failed');
        })();
        const settle = (): void => {
          admitting.delete(admitted);
          settleExits();
        };
        admitting.add(admitted);
        void admitted.then(settle, settle);
        return admitted;
      }
      case 'retryJob': {
        const {
          executionId,
          jobId,
          mode,
          variantJobIds,
          secretEnv,
          start: hostLaunch,
        } = request;
        // Track in admitting so settleExits/checkpoint/coreLost wait for the
        // matrix-job retry to finish, matching the start/control case pattern.
        const admitted = (async (): Promise<void> => {
          if (!admissionOpen || fenced()) return fail(id, 'closed');
          const ran = await claiming([executionId], async () => {
            if (await liveHandle(executionId))
              return fail(id, 'control_failed');
            await settling(executionId);
            return start(id, dir, hostLaunch, {
              begin: (_pipeline, options) =>
                retryMatrixJobExecution(
                  {
                    executionId,
                    jobId,
                    mode,
                    ...(variantJobIds && { variantJobIds: [...variantJobIds] }),
                  },
                  {
                    ...replayOptionsOf(options),
                    ...(Object.keys(secretEnv).length && {
                      secretEnv: { ...secretEnv },
                    }),
                  },
                ),
              answer: controlStarted,
              refused: 'control_failed',
            });
          });
          if (!ran) fail(id, 'control_failed');
        })();
        const settle = (): void => {
          admitting.delete(admitted);
          settleExits();
        };
        admitting.add(admitted);
        void admitted.then(settle, settle);
        return admitted;
      }
      case 'ledgerOwnerAvailability':
        if (leaseFence !== null || ownerRequestDeadlineMs !== undefined)
          return fail(id, 'closed');
        ledgerOwner.setAvailable(request.available);
        return respond(id, null);
      case 'exit':
        admissionOpen = false;
        hostSteps?.close();
        ownerRequests?.close();
        exitRequests.push(id);
        return settleExits();
    }
  };

  channel.onDisconnect(() => {
    void coreLost();
  });
  channel.on('message', (event) => {
    const message = event.data;
    if (!isRequestMessage(message)) return;
    handle(message.id, message.request).catch(() => {
      warn('The pipeline host could not answer a request.');
      fail(message.id, 'closed');
    });
  });
}
