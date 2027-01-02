import { createHash } from 'node:crypto';
import { mkdir, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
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
import {
  WORKER_PIPELINE_ERROR_MAX_LENGTH,
  WORKER_PIPELINE_EVENT_FILES_MAX_BYTES,
  WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES,
  WorkerPipelineSurvivalAssessmentSchema,
} from '@canopy/protocol/canopy-core';
import type {
  WorkerPipelineEventFiles,
  WorkerPipelineHostRequest,
  WorkerPipelineHostLaunch,
  WorkerPipelineHostLaunchEvent,
} from '@canopy/protocol/canopy-core';
import { unionStoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import {
  isSameWorkspaceContext,
  parseWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import { getTriggerTypes } from '@canopy/execution-engine/types/pipeline';
import type {
  ExecutionState,
  Pipeline,
  PipelinePackageBinding,
  PipelinePackageCapabilityOverlay,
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
  type DaemonDeferredStep,
  type DaemonPipelineClassifierContext,
  type DaemonPipelineClassifierOptions,
} from '../daemon-eligibility';
import { reachedStepAdmissionFor } from './runtime-actions';
import {
  createChildCapabilityStore,
  declaresOwnCapabilities,
} from './child-capabilities';
import { admitLocalChild, admittedParent } from './local-children';
import {
  CHILD_REFUSED_MESSAGE,
  childAdmissionFor,
  refuseUncheckedChildPlace,
} from './child-pipelines';
import { createOwnerChildren } from './owner-children';
import { normalizeExecutionModelAliasPreferences } from '../executor/model-alias-preferences';
import { normalizePipelinePluginCollectionPreferences } from '../plugin-collection-store';
import { parseLaunchPluginCollections } from './plugin-collections';
import { verifyCachedPipelinePackage } from '../package-cache';
import {
  hashPipelinePackageYaml,
  pipelinePackageCarriesPipeline,
} from '../package-contract';
import { isPathInside } from '../../lib/path-safety';
import {
  buildPipelinePackageOverlay,
  loadPipelinePackageExecutionOverlay,
  pipelinePackageSnapshotPath,
} from '../package-runtime';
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
  loadSharedPipelineSnapshotFromCache,
  MatrixExecutorInactiveError,
  PipelineExecutionNotFoundError,
  prepareMatrixVariantCancellation,
  rerunPipelineExecution,
  resumePipeline,
  retryMatrixJobExecution,
  retryPipelineExecution,
  validatePipelineScopes,
} from '../executor';
import { ChildPipelineRunningError } from '../executor/child-retry';
import { getDefaultShellTypeForCurrentProcess } from '../default-shell';
import {
  hasControlReceipt,
  localControlReceipt,
} from '../executor/control-receipt';
import { recoverOrphanedPipelineExecutions } from '../executor/crash-recovery';
import { PairedRunRefusedError } from '../executor/paired-run-continue';
import {
  childRunLineage,
  keepsSavedChildGrants,
} from '../executor/child-run-lineage';
import { resolveReplayLocation } from '../executor/replay-location';
import { savedPipeline } from '../executor/saved-pipeline';
import { savedRunStaysInside } from './saved-run-paths';
import {
  cleanupExecutionTempDir,
  finishInterruptedCancellation,
  getExecutionOutputDir,
} from '../executor/pipeline-executor';
import {
  ExecutionControlAlreadyAppliedError,
  ExecutionRunChangedError,
} from '../executor/run-claim';
import {
  childExecutionIdsOf,
  executionClaimAfterSave,
  finishExecutionCancellation,
  listEndingExecutions,
  listExecutionSummaries,
  loadExecutionClaim,
  loadExecutionState,
  loadExecutionStateRevision,
  normalizeAgentChatAddress,
  normalizeCuratedPipelineSource,
  normalizeExecutionInitiator,
  normalizeSharedPipelineSource,
  readEndingChildren,
  requestExecutionCancellation,
  saveExecutionState,
  saveExecutionStateIfUnchanged,
} from '../executor/execution-state';
import {
  claimPipelineOwner,
  configurePipelineOwnerFence,
  createLeasePipelineOwnerFence,
  installPipelineOwnerFence,
  type PipelineLeaseOwnerFence,
  type PipelineOwnerInspector,
} from '@canopy/execution-engine/node/pipelines/executor/owner-fence';
import type {
  ChildPipelineAdmission,
  ChildPipelineAdmissionRequest,
  PipelineStepAdmissionRequest,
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
import { isMissingPathError } from '@canopy/core-runtime/node/path-safety';
import { readContainedFile } from '../../lib/contained-file';
import {
  acquireDaemonPipelineCodexRuntime,
  shutdownDaemonPipelineCodexRuntime,
} from './codex-runtime';
import {
  createPipelineOwnerClient,
  type PipelineOwnerClientHost,
} from './owner-client';
import { createDaemonAgentSettingsPort } from './agent-settings';
import { createDaemonAgentStepPort } from './agent-steps';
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
  readonly inspectProcess: PipelineOwnerInspector | null;
}

const DRAIN_TIMEOUT_MS = 10_000;
const CORE_LOSS_DRAIN_MS = 5_000;
const CORE_LOSS_EXIT_MS = 15_000;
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

function positiveDeadline(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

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

type LaunchFileEvent = Exclude<
  WorkerPipelineHostLaunchEvent,
  { name: 'dispatch' }
>;

function launchEventOptions(
  event: LaunchFileEvent,
  planPath: string | undefined,
  runFolder: string,
): Pick<ExecutionOptions, 'eventName' | 'eventData'> {
  const planFile = {
    ...(event.planCopy !== undefined && {
      plan_path: path.join(runFolder, 'plan.md'),
    }),
    ...(event.planName !== undefined && { plan_path: event.planName }),
    ...(planPath !== undefined && { plan_path: planPath }),
  };
  return event.name === 'plan_ready'
    ? {
        eventName: 'plan_ready',
        eventData: {
          plan_ready: {
            ...(event.planText !== undefined && { plan_text: event.planText }),
            ...planFile,
            ...(event.planId !== undefined && { planId: event.planId }),
          },
        },
      }
    : {
        eventName: 'task_ready',
        eventData: {
          task_ready: {
            ...(event.taskText !== undefined && { task_text: event.taskText }),
            ...(event.taskCopy !== undefined && {
              task_path: path.join(runFolder, 'task.md'),
            }),
            ...(event.taskName !== undefined && { task_path: event.taskName }),
            ...(event.planText !== undefined && { plan_text: event.planText }),
            ...planFile,
          },
        },
      };
}

function launchTriggerOptions(
  { event, planPath }: Pick<WorkerPipelineHostLaunch, 'event' | 'planPath'>,
  pipeline: Pipeline,
  runFolder: string,
): Pick<ExecutionOptions, 'eventName' | 'eventData' | 'planId'> {
  if (event !== undefined && event.name !== 'dispatch')
    return launchEventOptions(event, planPath, runFolder);
  const triggers = getTriggerTypes(pipeline.on);
  return {
    ...(!triggers.includes('dispatch') &&
      triggers.includes('workflow') && { eventName: 'workflow' as const }),
    ...(event && { planId: event.planId }),
  };
}

type EventCopies = ReadonlyMap<'plan.md' | 'task.md', Uint8Array>;

function sentEventFile(
  file: WorkerPipelineEventFiles['plan'],
): Uint8Array | null {
  if (file === undefined) return null;
  const bytes = Buffer.concat(
    file.parts.map((part) => Buffer.from(part, 'base64')),
  );
  return bytes.byteLength === file.bytes &&
    createHash('sha256').update(bytes).digest('hex') === file.sha256
    ? bytes
    : null;
}

function eventCopiesOf({
  event,
  eventFiles,
}: Pick<WorkerPipelineHostLaunch, 'event' | 'eventFiles'>): EventCopies | null {
  const copies = new Map<'plan.md' | 'task.md', Uint8Array>();
  const fileEvent =
    event === undefined || event.name === 'dispatch' ? undefined : event;
  const taskCopy =
    fileEvent?.name === 'task_ready' ? fileEvent.taskCopy : undefined;
  for (const [name, copy, file] of [
    ['plan.md', fileEvent?.planCopy, eventFiles?.plan],
    ['task.md', taskCopy, eventFiles?.task],
  ] as const) {
    if ((copy === 'sent') !== (file !== undefined)) return null;
    if (copy === 'empty') copies.set(name, new Uint8Array());
    if (copy !== 'sent') continue;
    const bytes = sentEventFile(file);
    if (bytes === null) return null;
    copies.set(name, bytes);
  }
  return copies;
}

async function removeEventCopies(
  copies: EventCopies,
  runFolder: string,
): Promise<void> {
  if (copies.size === 0) return;
  for (const name of copies.keys())
    await rm(path.join(runFolder, name), { force: true });
  await rmdir(runFolder).catch(() => undefined);
}

async function writeEventCopies(
  copies: EventCopies,
  runFolder: string,
): Promise<void> {
  if (copies.size === 0) return;
  await mkdir(runFolder, { recursive: true });
  for (const [name, bytes] of copies) {
    const file = path.join(runFolder, name);
    await rm(file, { force: true });
    await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
  }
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

interface HostRunPackage {
  readonly overlay: PipelinePackageCapabilityOverlay;
  readonly bindings: readonly PipelinePackageBinding[];
  readonly input?: NonNullable<ExecutionOptions['pipelinePackage']>;
}

async function startPackage(
  hostLaunch: PipelineHostLaunch,
  pipeline: Pipeline,
): Promise<HostRunPackage | null> {
  const sent = hostLaunch.launch.pipelinePackage;
  const cachedPackagePath = hostLaunch.packagePath;
  if (sent === undefined || cachedPackagePath === undefined) return null;
  const manifest = await verifyCachedPipelinePackage(
    cachedPackagePath,
    sent.digest,
  );
  if (
    !manifest ||
    !pipelinePackageCarriesPipeline(
      manifest,
      hashPipelinePackageYaml(sent.rawPipeline),
    )
  )
    return null;
  const reviewed = parsePipelineText(
    JSON.stringify(parsePipelineText(sent.rawPipeline)),
  );
  if (!isDeepStrictEqual(reviewed, pipeline)) return null;
  return {
    overlay: buildPipelinePackageOverlay(
      sent.digest,
      cachedPackagePath,
      manifest,
    ),
    bindings: manifest.bindings,
    input: {
      digest: sent.digest,
      rawPipeline: sent.rawPipeline,
      manifest,
      cachedPackagePath,
      source: sent.source,
    },
  };
}

async function replayPackage(
  digest: string,
  executionId: string,
  dir: string,
): Promise<HostRunPackage | null> {
  const snapshot = (await loadExecutionState(executionId, dir))
    ?.pipeline_package_snapshot;
  if (
    snapshot?.digest !== digest ||
    path.resolve(snapshot.cachedPackagePath) !==
      path.resolve(
        pipelinePackageSnapshotPath(getExecutionOutputDir(dir, executionId)),
      )
  )
    return null;
  const overlay = await loadPipelinePackageExecutionOverlay(snapshot);
  return overlay ? { overlay, bindings: snapshot.bindings } : null;
}

interface LaunchRun {
  readonly begin: (
    pipeline: Pipeline,
    options: ExecutionOptions,
  ) => Promise<ExecutionHandle>;
  readonly answer: (state: ExecutionState) => unknown;
  readonly refused: PipelineHostErrorCode;
  readonly replayOf?: string;
  readonly retried?: {
    readonly pipeline: Pipeline;
    readonly inputs: ExecutionState['inputs'];
  };
  readonly onFail?: () => Promise<ExecutionState | undefined>;
}

async function namesSavedFolders(
  { params, launch, restored }: PipelineHostLaunch,
  saved: ExecutionState,
): Promise<boolean> {
  if (!restored || params.runScope !== 'directory') return true;
  try {
    const {
      target,
      cwd,
      repo_path: repoPath,
    } = await resolveReplayLocation(saved, {});
    const folder = target && target.scope !== 'global' ? target.path : cwd;
    return (
      folder === launch.cwd &&
      (repoPath === undefined || launch.repoPath !== undefined)
    );
  } catch {
    return false;
  }
}

function namesSavedPlan(
  { launch }: PipelineHostLaunch,
  { event_data: event }: ExecutionState,
  executionsDir: string,
): boolean {
  const file = event?.plan_ready?.plan_path ?? event?.task_ready?.plan_path;
  return !file || file === launch.planPath || isPathInside(executionsDir, file);
}

function belongsToAnotherOwner(
  { params, restored }: PipelineHostLaunch,
  { execution_context: saved }: ExecutionState,
): boolean {
  if (!restored || saved === undefined || !params.owner) return false;
  const context = parseWorkspaceContext(saved);
  const owner = parseWorkspaceContext(params.owner);
  return (
    context !== null &&
    owner !== null &&
    !isSameWorkspaceContext(context, owner)
  );
}

const LAUNCH_REFUSALS: ReadonlySet<PipelineHostErrorCode> = new Set([
  'model_steps',
  'host_steps',
  'start_failed',
  'run_changed',
]);

const START: LaunchRun = {
  begin: (pipeline, options) => executePipeline(pipeline, options),
  answer: projectPipelineExecution,
  refused: 'start_failed',
};

function controlStarted(state: ExecutionState): unknown {
  return { outcome: 'started', execution: projectPipelineExecution(state) };
}

function controlReplayed(state: ExecutionState): unknown {
  return { replayed: true, result: controlStarted(state) };
}

function controlUpdated(state: ExecutionState): unknown {
  return { outcome: 'updated', execution: projectPipelineExecution(state) };
}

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

async function runsElsewhere(state: ExecutionState): Promise<boolean> {
  return (
    (state.status === 'running' || state.status === 'pending') &&
    state.owner_pid !== undefined &&
    state.owner_pid !== process.pid &&
    !(await isKnownOrphanedExecution(state))
  );
}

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
  readonly strictMcp: boolean;
  readonly ownerRequests?: AbortController;
}

export function servePipelineHost(options: ServePipelineHostOptions): void {
  const { channel } = options;
  let executionsDir: string | null = null;
  let admitLocalSandboxWrite: ExecutionRuntime['admitLocalSandboxWrite'];
  let admissionOpen = true;
  let coreLossStarted = false;
  let lastBundledActionsDir = '';
  const runs = new Map<string, LiveRun>();
  const exitRequests: number[] = [];
  const admitting = new Set<Promise<void>>();
  const finishing = new Map<ExecutionHandle, Promise<void>>();
  const claimed = new Map<string, Promise<void>>();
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
  const ownerBound = new Set<string>();
  let hostSteps: DaemonHostStepPort | null = null;
  let ownerRequests: PipelineOwnerClientHost | null = null;
  const ledgerOwner = new PipelineLedgerOwnerLifetime();
  let ownerRequestDeadlineMs: number | undefined;
  let codexMcpLauncher: PipelineHostLauncherCommand | null = null;
  let leaseFence: PipelineLeaseOwnerFence | null = null;
  const fenced = (): boolean =>
    leaseFence !== null && leaseFence.state() !== 'held';
  const localReceiptOf = (requestId: string): string | undefined =>
    leaseFence !== null || ownerRequestDeadlineMs !== undefined
      ? undefined
      : localControlReceipt(requestId);
  const commandIdOf = (control: PipelineHostControl): string | undefined =>
    control.remoteCommand
      ? control.params.requestId
      : localReceiptOf(control.params.requestId);
  let dataRoot: string | null = null;
  let secureDataRoot: string | null = null;
  let providerBinaries: { claude: string; codex: string } | null = null;
  let bundledResourcesDir: string | null = null;
  let readMemory: ReturnType<typeof createPipelineHostMemoryReader> | null =
    null;

  const post = (message: PipelineHostMessage): void => {
    channel.postMessage(message);
  };
  const respond = (id: number, value: unknown): void => {
    post({ kind: 'response', id, ok: true, value });
  };
  const publish = (executionId: string, state: ExecutionState): void => {
    post({
      kind: 'execution',
      executionId,
      event: eventFor(state),
      execution: projectPipelineExecution(state),
    });
  };
  const fail = (
    id: number,
    code: PipelineHostErrorCode,
    cause?: unknown,
  ): void => {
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
        message:
          (code === 'workflow' || code === 'paired_device') &&
          cause instanceof Error &&
          cause.message
            ? cause.message.slice(0, WORKER_PIPELINE_ERROR_MAX_LENGTH)
            : 'The pipeline host refused the request.',
        ...facts,
      },
    });
  };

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

  const childRefusal = async (
    dir: string,
    child: ExecutionState,
    launch: PipelineHostLaunch['launch'],
  ): Promise<PipelineHostErrorCode | null> => {
    const parents = new Set<string>();
    let parentId = child.parent_execution_id;
    while (parentId !== undefined && !parents.has(parentId)) {
      if (claimed.has(parentId) || runs.has(parentId)) return 'control_failed';
      parents.add(parentId);
      const parent = await loadExecutionState(parentId, dir).catch(() => null);
      parentId = parent?.parent_execution_id;
    }
    const continues =
      leaseFence === null &&
      ownerRequestDeadlineMs === undefined &&
      launch.ownerBound !== true &&
      !declaresOwnCapabilities(child.pipeline_snapshot) &&
      keepsSavedChildGrants(child, launch.childPipelineAuthorizations) &&
      (await childRunLineage(child, dir)) !== null;
    return continues ? null : 'model_steps';
  };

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
      const kept = await run.onFail?.().catch(() => undefined);
      if (kept && hostLaunch.restored && LAUNCH_REFUSALS.has(code))
        return respond(id, controlUpdated(kept));
      fail(id, code, cause);
    };
    if (!admissionOpen || fenced()) return refuse('closed');
    const { params, launch, processEnvironment, claimRevision } = hostLaunch;
    const read =
      hostLaunch.restored && run.replayOf !== undefined
        ? await loadExecutionClaim(run.replayOf, dir)
        : undefined;
    if (read === null) return refuse('not_found');
    if (claimRevision !== undefined && read?.claim !== claimRevision)
      return refuse('run_changed');
    const saved = read?.state;
    if (saved && belongsToAnotherOwner(hostLaunch, saved))
      return refuse('run_changed');
    const refusal =
      saved?.parent_execution_id === undefined
        ? null
        : await childRefusal(dir, saved, launch);
    if (
      refusal === 'control_failed' ||
      (saved &&
        !(
          namesSavedPlan(hostLaunch, saved, dir) &&
          (await namesSavedFolders(hostLaunch, saved))
        ))
    ) {
      const kept = await run.onFail?.().catch(() => undefined);
      return kept
        ? respond(id, controlUpdated(kept))
        : fail(id, 'control_failed');
    }
    if (refusal !== null) return refuse(refusal);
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
    const strictMcp = launch.claudeWorkerStrictMcp === true;
    const remoteOwner =
      leaseFence !== null || ownerRequestDeadlineMs !== undefined;
    if (strictMcp && (!isOwnerBound || remoteOwner))
      return refuse('start_failed');
    const { planPath } = launch;
    const { planRoot } = hostLaunch;
    const planFile =
      planPath !== undefined && planRoot !== undefined && !remoteOwner
        ? { path: planPath, root: planRoot }
        : undefined;
    if (planPath !== undefined && !planFile) return refuse('start_failed');
    if (planFile && run.replayOf === undefined)
      try {
        await readContainedFile(
          planFile.root,
          planFile.path,
          WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES,
        );
      } catch (error) {
        const { event } = launch;
        if (
          event === undefined ||
          event.name === 'dispatch' ||
          event.planText !== undefined ||
          !isMissingPathError(error)
        )
          return refuse('start_failed', error);
      }
    const eventCopies: EventCopies | null =
      run === START ? eventCopiesOf(launch) : new Map();
    if (
      eventCopies === null ||
      (launch.eventFiles !== undefined && remoteOwner)
    )
      return refuse('start_failed');
    const runsChildren = isOwnerBound && remoteOwner;
    const modelProviders =
      isOwnerBound && !remoteOwner && launch.modelProviders === 'owner';
    const modelTurns = modelProviders && launch.modelTurns === 'owner';
    if (modelTurns && launch.runtimeActions === 'check')
      return refuse('start_failed');
    const takesRuntimeModels =
      isOwnerBound &&
      !remoteOwner &&
      launch.runtimeModels === 'owner' &&
      launch.precommitHooks === 'owner';
    const localChildren =
      !remoteOwner &&
      (launch.childPipelineAuthorizations !== undefined ||
        launch.childWorkflows === 'owner');
    let childAdmission:
      | ((
          request: ChildPipelineAdmissionRequest,
        ) => Promise<ChildPipelineAdmission>)
      | null = null;
    let stepAdmission: ReturnType<typeof reachedStepAdmissionFor> | null = null;
    const launcher = codexMcpLauncher;
    const configuredRoot = dataRoot ?? path.dirname(dir);
    const configuredSecureRoot = secureDataRoot;
    const runOwnerRequests = isOwnerBound ? new AbortController() : undefined;
    const childCapabilities =
      runsChildren && ownerRequests !== null
        ? createChildCapabilityStore({
            client: ownerRequests,
            executionId: params.executionId,
            owner: params.owner,
            ...(runOwnerRequests && { signal: runOwnerRequests.signal }),
          })
        : undefined;
    const ownerChildren =
      launch.childWorkflows === 'owner' &&
      isOwnerBound &&
      !remoteOwner &&
      ownerRequests !== null
        ? createOwnerChildren(ownerRequests, {
            executionId: params.executionId,
            owner: params.owner,
            childFolders: launch.childFolders === 'checked',
            ...(runOwnerRequests && { signal: runOwnerRequests.signal }),
          })
        : undefined;
    if (launch.childWorkflows === 'owner' && !ownerChildren)
      return refuse('start_failed');
    const pluginCollections =
      isOwnerBound && launch.pluginCollectionSnapshots
        ? parseLaunchPluginCollections(launch.pluginCollectionSnapshots)
        : undefined;
    if (pluginCollections === null) return refuse('start_failed');
    const ownerPlugins = launch.codexPlugins === 'owner';
    if (ownerPlugins && (!isOwnerBound || remoteOwner))
      return refuse('start_failed');
    const runtime = createDaemonPipelineRuntime({
      executionId: params.executionId,
      ...(planFile && { planFile }),
      ...(!remoteOwner && {
        runFilesMaxBytes: WORKER_PIPELINE_EVENT_FILES_MAX_BYTES,
        confinesPlanFiles: true,
      }),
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
      ...(ownerChildren && {
        childCapabilities: ownerChildren.capabilities,
        ownerChildPorts: ownerChildren.ports,
        ...(ownerChildren.resolveWorktree && {
          resolveChildWorktree: ownerChildren.resolveWorktree,
        }),
      }),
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
          if (childAdmission === null)
            throw new Error(CHILD_REFUSED_MESSAGE(request.pipelineId));
          if (localChildren)
            refuseUncheckedChildPlace(
              request,
              ownerChildren?.resolveWorktree !== undefined,
            );
          return childAdmission(request);
        },
      }),
      ...(launch.runtimeActions === 'check' && {
        admitStep: (request: PipelineStepAdmissionRequest): string | null =>
          stepAdmission === null ? null : stepAdmission(request),
      }),
      ...(worktree && { worktree }),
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
      ...(isOwnerBound &&
        ownerRequests &&
        !remoteOwner && {
          pipelineBotModeSteps: createDaemonBotModeStepPort(ownerRequests, {
            executionId: params.executionId,
            owner: params.owner,
          }),
        }),
      ...(isOwnerBound &&
        ownerRequests &&
        (takesRuntimeModels ||
          (remoteOwner && launch.repositoryActions === 'brokered')) && {
          reportPrecommitFailures: createDaemonPrecommitReporter(
            ownerRequests,
            {
              executionId: params.executionId,
              owner: params.owner,
              ...(takesRuntimeModels && { nested: true as const }),
              ...(runOwnerRequests && { signal: runOwnerRequests.signal }),
            },
          ),
        }),
      ...(isOwnerBound &&
        ownerRequests &&
        launch.event && {
          plans: createDaemonPipelinePlanPorts(ownerRequests, {
            executionId: params.executionId,
            owner: params.owner,
          }),
        }),
      ...(hostLaunch.withoutApp && { withoutApp: true as const }),
      ...(ownerRequests && {
        agentSettings: createDaemonAgentSettingsPort(ownerRequests, {
          executionId: params.executionId,
          owner: params.owner,
        }),
      }),
      ...(ownerRequests &&
        hostLaunch.agentSteps === 'daemon' && {
          openAgentStep: createDaemonAgentStepPort(ownerRequests, {
            executionId: params.executionId,
            owner: params.owner,
            ...(hostLaunch.agentPayer?.accountType && {
              accountType: hostLaunch.agentPayer.accountType,
            }),
          }),
        }),
      ...(isOwnerBound &&
        ownerRequests &&
        launch.providerBinaries && {
          owner: createDaemonPipelineOwnerPorts(ownerRequests, {
            executionId: params.executionId,
            owner: params.owner,
            ...(params.workspaceId !== null && {
              projectId: params.workspaceId,
            }),
            ...(params.worktreeId !== null && {
              worktreeId: params.worktreeId,
            }),
            ...(runOwnerRequests && { signal: runOwnerRequests.signal }),
            remoteOwner,
            ...(!remoteOwner && {
              ledgerOwner,
              detachedLedger:
                hostLaunch.survivalAssessment?.disposition === 'continues',
            }),
            ...(ownerPlugins && { codexPlugins: 'owner' as const }),
            ...(modelTurns && { modelTurns }),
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
    if (
      claimRevision !== undefined &&
      !(
        saved &&
        (await savedRunStaysInside(saved, {
          ...hostLaunch,
          startsOver: run.replayOf !== params.executionId,
        }))
      )
    )
      return refuse('host_steps');
    let pipeline: Pipeline;
    try {
      pipeline =
        run.retried?.pipeline ??
        (saved
          ? savedPipeline(saved)
          : parsePipelineText(JSON.stringify(launch.pipeline)));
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
    if (
      isOwnerBound &&
      launch.modelCatalog &&
      !applyModelRegistrySnapshot(launch.modelCatalog)
    )
      return refuse('start_failed');
    let runPackage: HostRunPackage | undefined;
    const packageDigest =
      launch.pipelinePackage?.digest ??
      saved?.pipeline_package_snapshot?.digest;
    if (packageDigest !== undefined) {
      const checked = remoteOwner
        ? null
        : await (
            run.replayOf === undefined
              ? startPackage(hostLaunch, pipeline)
              : replayPackage(packageDigest, run.replayOf, dir)
          ).catch(() => null);
      if (checked === null) return refuse('package');
      runPackage = checked;
    }
    const classifierOptions: DaemonPipelineClassifierOptions = {
      hostSteps: isOwnerBound ? 'owner' : 'refuse',
      modelSteps: isOwnerBound ? 'claude_codex' : 'refuse',
      commitHooks:
        isOwnerBound && launch.precommitHooks === 'owner' ? 'owner' : 'refuse',
      repositoryActions:
        isOwnerBound && launch.repositoryActions === 'brokered'
          ? 'brokered'
          : 'refuse',
      compositeModels: isOwnerBound ? 'resolve' : 'refuse',
      hostAttachments: isOwnerBound && remoteOwner ? 'copy' : 'refuse',
      sendInputs: isOwnerBound && !remoteOwner ? 'owner' : 'refuse',
      childPipelines: runsChildren || localChildren ? 'host' : 'refuse',
      matrixModels: runsChildren ? 'owner' : 'refuse',
      delegatedChildren: runsChildren && hostSteps ? 'owner' : 'refuse',
      childTargets: ownerChildren?.resolveWorktree ? 'checked' : 'refuse',
      modelProviders: modelProviders ? 'owner' : 'refuse',
      modelTurns: modelTurns ? 'owner' : 'refuse',
      runtimeModels: takesRuntimeModels ? 'owner' : 'refuse',
      ...(ownerPlugins && { codexPlugins: 'owner' as const }),
    };
    const deferred: DaemonDeferredStep[] = [];
    const classifierContext: DaemonPipelineClassifierContext = {
      runtime,
      repoPath: launch.repoPath ?? launch.cwd,
      ...(launch.runtimeActions === 'check' &&
        !remoteOwner && {
          onStepDeferred: (step: DaemonDeferredStep): void => {
            deferred.push(step);
          },
        }),
      ...(isOwnerBound &&
        launch.modelAliasResolutions && {
          modelAliases: launch.modelAliasResolutions,
        }),
      ...(pluginCollections && {
        pluginCollections: new Set(Object.keys(pluginCollections)),
        codexPluginCollections:
          codexServablePluginCollections(pluginCollections),
      }),
      ...(isOwnerBound && {
        inputs:
          run.retried?.inputs ??
          (saved
            ? { ...saved.inputs, ...launch.inputs }
            : resolveDaemonPipelineInputs(pipeline, launch.inputs)),
      }),
      ...(isOwnerBound && { env: launch.env }),
      ...(runPackage && {
        packageOverlay: runPackage.overlay,
        packageBindings: runPackage.bindings,
      }),
    };
    const classification = classifyDaemonPipeline(
      pipeline,
      classifierContext,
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
    const sendsModel = classification.sendInputs?.includes('model') === true;
    if (sendsModel && (!launch.modelCatalog || !launch.providerBinaries))
      return refuse('start_failed');
    if (classification.modelSteps > 0) {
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
    let executed = pipeline;
    if (launch.isolatedJobs === 'variant') {
      const variant =
        runsChildren && launch.isolatedVariantJob !== undefined
          ? isolatedJobVariantPipeline(pipeline, launch.isolatedVariantJob)
          : null;
      if (variant === null) return refuse('start_failed');
      executed = variant;
    }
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
    const uncheckedSteps = deferred.some((step) => step.unchecked);
    const uncheckedModels =
      uncheckedSteps &&
      launch.modelCatalog !== undefined &&
      launch.bundledResourcesDir !== undefined &&
      launch.providerBinaries !== undefined &&
      useProviderBinaries(launch.providerBinaries) &&
      useBundledResources(launch.bundledResourcesDir);
    const modelsReady =
      classification.modelSteps > 0 || childModels || uncheckedModels;
    if (deferred.length > 0)
      stepAdmission = reachedStepAdmissionFor({
        executionId: params.executionId,
        pipeline,
        context: classifierContext,
        options: classifierOptions,
        nodeReady: launch.nodeProcess !== undefined,
        modelsReady,
        codexReady: launch.codexEnvironment !== undefined && launcher !== null,
      });
    if (children && ownerChildren)
      childAdmission = (request): Promise<ChildPipelineAdmission> =>
        ownerChildren.admit(request, {
          runtime,
          repoPath: launch.repoPath ?? launch.cwd,
          env: launch.env,
          options: classifierOptions,
          modelsReady,
          codexReady:
            launch.codexEnvironment !== undefined && launcher !== null,
        });
    else if (children && localChildren)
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
    const childIds = new Set<string>();
    let handle: ExecutionHandle | null = null;
    const executionOptions: ExecutionOptions = {
      createOnly: run === START,
      ...(!remoteOwner &&
        isOwnerBound &&
        (classification.modelSteps > 0 ||
          uncheckedSteps ||
          (classification.hostSteps ?? 0) > 0 ||
          ownerChildren !== undefined) && {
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
                  ...((classification.hostSteps ?? 0) > 0 || ownerChildren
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
      ...launchTriggerOptions(
        launch,
        pipeline,
        getExecutionOutputDir(dir, executionId),
      ),
      ...(runPackage?.input && { pipelinePackage: runPackage.input }),
      pipelineFileDir: launch.pipelineFileDir,
      ...(launch.pipelineSource && {
        pipelineSource: {
          cwd: launch.pipelineSource.cwd,
          filePath: launch.pipelineSource.filePath,
        },
      }),
      pipelineDataDir: launch.pipelineDataDir,
      assetsDir: launch.assetsDir,
      assetPaths: launch.assetPaths,
      ...(launch.globalWorkspaceDir !== undefined && {
        globalWorkspaceDir: launch.globalWorkspaceDir,
      }),
      repoPath: launch.repoPath,
      runtime,
      ...((modelsReady || sendsModel) && {
        modelConfig: normalizeAgentModelConfig(launch.modelConfig),
        agentTerminalMode: false,
      }),
      ...(strictMcp && { claudeWorkerStrictMcp: true }),
      ...(pluginCollections &&
        launch.pluginCollectionPreferences !== undefined && {
          pluginCollectionPreferences:
            normalizePipelinePluginCollectionPreferences(
              launch.pluginCollectionPreferences,
            ),
        }),
      ...(launch.modelAliasPreferences !== undefined && {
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
      botModeOrigins: unionStoredBotModeOrigins(launch.botModeOrigins),
      onEvent: (event): void => {
        if (event.executionId !== executionId) {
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
    if (
      run === START &&
      (runs.has(executionId) ||
        (await loadExecutionState(executionId, dir)) !== null)
    )
      return refuse('start_failed');
    if (run === START && deferred.length > 0)
      try {
        await validatePipelineScopes({
          pipeline: executed,
          pipelineId: params.pipelineId,
          cwd: launch.cwd,
          pipelineFileDir: launch.pipelineFileDir,
          repoPath: launch.repoPath,
          packageOverlay: runPackage?.overlay,
          runtime,
          defaultShell: getDefaultShellTypeForCurrentProcess(),
        });
      } catch (error) {
        return refuse('workflow', error);
      }
    const runFolder = getExecutionOutputDir(dir, executionId);
    try {
      await writeEventCopies(eventCopies, runFolder);
      handle = await run.begin(executed, executionOptions);
    } catch (error) {
      if (error instanceof ExecutionControlAlreadyAppliedError)
        return respond(id, controlReplayed(error.state));
      if (error instanceof ExecutionRunChangedError)
        return refuse('run_changed');
      warn('The pipeline host could not start a workflow run.');
      if (
        (await loadExecutionState(executionId, dir).catch(() => undefined)) ===
        null
      )
        await removeEventCopies(eventCopies, runFolder).catch(() =>
          warn('The pipeline host could not remove a refused run’s files.'),
        );
      return error instanceof PipelineExecutionNotFoundError
        ? refuse('not_found')
        : error instanceof LocalSandboxStateError
          ? refuse(error.code)
          : refuse(
              error instanceof PairedRunRefusedError
                ? 'paired_device'
                : run.refused,
              error,
            );
    }
    const started = handle;
    const finished = started
      .waitForCompletion()
      .then(
        () => forget(executionId, started),
        () => {
          warn('A workflow run ended with an executor error.');
          const failed = started.getState();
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
        strictMcp,
        ...(runOwnerRequests && { ownerRequests: runOwnerRequests }),
      });
      if (isOwnerBound) ownerBound.add(executionId);
    }
    respond(id, run.answer(state));
  };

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
        const asking = requestExecutionCancellation(executionId, dir);
        await asking.catch(() => undefined);
        const cancelling = live
          .cancel()
          .then(() => finishing.get(live))
          .catch(() => undefined);
        ownerRequests?.abort();
        await asking;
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
      if (!live || !TERMINAL.has(live.getState().status))
        publish(executionId, cancelled);
      return respond(id, projectPipelineExecution(cancelled));
    } catch (error) {
      if (error instanceof PipelineExecutionNotFoundError)
        return fail(id, 'not_found');
      await loadExecutionState(executionId, dir).catch(() =>
        requestExecutionCancellation(executionId, dir).catch(() => undefined),
      );
      return fail(id, 'cancel_failed', error);
    }
  };

  const checkpoint = async (id: number): Promise<void> => {
    admissionOpen = false;
    await Promise.allSettled([...admitting]);
    const live = [...runs.values()].map(({ handle }) => handle);
    const retiring = [...finishing]
      .filter(([handle]) => !live.includes(handle))
      .map(([, finished]) => finished);
    const pausing = live.map((handle) =>
      handle.pauseForShutdown
        ? handle.pauseForShutdown()
        : Promise.reject(new Error('The run cannot pause.')),
    );
    ownerRequests?.close();
    const settled = await Promise.allSettled(pausing);
    await Promise.allSettled(retiring);
    await shutdownDaemonPipelineCodexRuntime().catch(() =>
      warn('The pipeline host could not stop its Codex runtime.'),
    );
    const rejected = settled.find((result) => result.status === 'rejected');
    if (rejected) return fail(id, 'checkpoint_failed', rejected.reason);
    respond(id, { checkpointedCount: live.length });
  };

  const killProcessGroups = (): void => {
    for (const group of new Set(
      [...processGroups.values()].map((entry) => entry.group),
    )) {
      try {
        process.kill(-group, 'SIGKILL');
      } catch {}
    }
  };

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
    killProcessGroups();
    await within(CORE_LOSS_DRAIN_MS);
    await shutdownDaemonPipelineCodexRuntime().catch(() => undefined);
    clearTimeout(deadline);
    channel.exit(0);
  };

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

  const checkpointRun = async (
    id: number,
    dir: string,
    executionId: string,
    drainMs: number,
  ): Promise<void> => {
    if (fenced()) return fail(id, 'closed');
    await Promise.allSettled([...admitting]);
    const run = runs.get(executionId);
    if (!run) {
      const stored = await currentState(dir, executionId);
      if (stored === null) return fail(id, 'not_found');
      return respond(id, projectPipelineExecution(stored));
    }
    const paused = run.handle.pauseForRollover?.({
      drainMs,
      onCheckpoint: () => run.ownerRequests?.abort(),
    });
    if (!paused) return fail(id, 'checkpoint_failed');
    try {
      return respond(id, projectPipelineExecution(await paused));
    } catch (error) {
      return fail(id, 'checkpoint_failed', error);
    }
  };

  const settling = async (executionId: string): Promise<void> => {
    await Promise.all(
      [...finishing]
        .filter(([handle]) => handle.id === executionId)
        .map(([, finished]) => finished),
    );
  };

  const liveHandle = async (
    executionId: string,
  ): Promise<ExecutionHandle | undefined> => {
    const live = runs.get(executionId)?.handle;
    if (!live || !isSettled(live.getState())) return live;
    await settling(executionId);
    return runs.get(executionId)?.handle;
  };

  const runsChildAlone = async (
    dir: string,
    state: ExecutionState,
    seen: Set<string> = new Set([state.id]),
  ): Promise<boolean> => {
    for (const childId of childExecutionIdsOf(state)) {
      if (seen.has(childId)) continue;
      seen.add(childId);
      if (claimed.has(childId) || (await liveHandle(childId))) return true;
      const child = await loadExecutionState(childId, dir).catch(() => null);
      if (child && (await runsChildAlone(dir, child, seen))) return true;
    }
    return false;
  };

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
    if (
      control.cwd !== undefined ||
      control.repoPath !== undefined ||
      control.inputs ||
      control.inputAnswers
    )
      return fail(id, 'control_failed');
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
        commandIdOf(control),
        {
          secretEnv: { ...secretEnv },
          ...(control.keepsStarter && { keepsStarter: true }),
        },
      );
    } catch (error) {
      return fail(
        id,
        error instanceof PairedRunRefusedError
          ? 'paired_device'
          : 'control_failed',
        error,
      );
    }
    respond(id, controlStarted(live.getState()));
  };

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
    if (fromStart ? target === executionId : target !== executionId)
      return fail(id, 'control_failed');
    if (fromStart) {
      const made = await currentState(dir, target);
      if (made)
        return made.rerun_source_id === executionId
          ? respond(id, controlReplayed(made))
          : fail(id, 'control_failed');
    }
    if ((await liveHandle(executionId)) || (await liveHandle(target)))
      return fail(id, 'control_failed');
    await settling(executionId);
    const stored = await loadExecutionClaim(executionId, dir);
    if (stored === null) return fail(id, 'not_found');
    if (await runsChildAlone(dir, stored.state))
      return fail(id, 'control_failed', new ChildPipelineRunningError());
    if (
      !fromStart &&
      hostLaunch.claimRevision !== undefined &&
      stored.state.shared_pipeline_source !== undefined
    )
      return fail(id, 'host_steps');
    let checkedSharedCopy: Pipeline | undefined;
    if (!fromStart && stored.state.shared_pipeline_source) {
      try {
        checkedSharedCopy = await loadSharedPipelineSnapshotFromCache(
          stored.state,
        );
      } catch (error) {
        return fail(id, 'control_failed', error);
      }
    }
    return start(id, dir, hostLaunch, {
      begin: (_pipeline, options) =>
        fromStart
          ? rerunPipelineExecution(executionId, {
              ...replayOptionsOf(options),
              executionId: target,
              claimRevision: hostLaunch.claimRevision,
              ...(initiationSource !== undefined && { initiationSource }),
            })
          : retryPipelineExecution(executionId, {
              ...replayOptionsOf(options),
              ...(checkedSharedCopy && { checkedSharedCopy }),
              ...(control.keepsStarter && { keepsStarter: true }),
              portalCommandId: commandIdOf(control),
              claimRevision: stored.claim,
            }),
      answer: controlStarted,
      refused: 'control_failed',
      replayOf: executionId,
      ...(checkedSharedCopy && {
        retried: { pipeline: checkedSharedCopy, inputs: stored.state.inputs },
      }),
    });
  };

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
    await settling(executionId);
    const read = await loadExecutionClaim(executionId, dir);
    if (read === null) return fail(id, 'not_found');
    const { state: stored, claim } = read;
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
    if (await runsChildAlone(dir, stored)) return fail(id, 'control_failed');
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
          ...(control.cwd !== undefined && { cwd: control.cwd }),
          ...(control.inputs && { inputs: { ...control.inputs } }),
          ...(control.keepsStarter && { keepsStarter: true }),
          ...(control.inputAnswers && {
            inputAnswers: { ...control.inputAnswers },
          }),
          portalCommandId: commandIdOf(control),
          claimRevision: claim,
          initiationSource: params.persistInitiationSource
            ? params.initiationSource
            : stored.initiation_source,
        });
      },
      answer: controlStarted,
      refused: 'control_failed',
      replayOf: executionId,
    });
  };

  const answeredControl = async (
    id: number,
    dir: string,
    executionId: string,
    receipt: string | undefined,
  ): Promise<boolean> => {
    if (receipt === undefined) return false;
    const state = await currentState(dir, executionId);
    if (!state || !hasControlReceipt(state, receipt)) return false;
    respond(id, controlReplayed(state));
    return true;
  };

  const finishEarlierCancel = async (
    dir: string,
    executionId: string,
  ): Promise<boolean> => {
    if (leaseFence !== null) return true;
    const seen = new Set<string>();
    let current: string | undefined = executionId;
    try {
      while (current !== undefined && !seen.has(current)) {
        const ending: string = current;
        seen.add(ending);
        while (await readEndingChildren(ending, dir)) {
          const held = claimed.get(ending);
          if (held) {
            await held;
            continue;
          }
          await claiming([ending], () =>
            finishInterruptedCancellation(ending, runtimeFor(dir, ending)),
          );
          break;
        }
        current = (await loadExecutionState(ending, dir))?.parent_execution_id;
      }
      return true;
    } catch {
      warn('The pipeline host could not finish an earlier cancellation.');
      return false;
    }
  };

  let earlierCancels: Promise<void> = Promise.resolve();
  const finishEarlierCancels = async (dir: string): Promise<void> => {
    const ending = await listEndingExecutions(dir).catch(() => []);
    for (const executionId of ending)
      await finishEarlierCancel(dir, executionId);
  };

  const control = async (
    id: number,
    dir: string,
    request: PipelineHostControl,
    hostLaunch: PipelineHostLaunch,
  ): Promise<void> => {
    if (!admissionOpen || fenced()) return fail(id, 'closed');
    if (!(await finishEarlierCancel(dir, request.params.executionId)))
      return fail(id, 'control_failed');
    const ran = await claiming(
      [request.params.executionId, hostLaunch.params.executionId],
      async () => {
        const { executionId } = request.params;
        const receipt = commandIdOf(request);
        if (await answeredControl(id, dir, executionId, receipt)) return;
        const stored = await loadExecutionState(executionId, dir);
        if (stored && (await runsElsewhere(stored)))
          return fail(id, 'control_failed');
        if (request.operation === 'worker.pipeline.execution.retry')
          return retryStored(id, dir, request, hostLaunch);
        if (hostLaunch.params.executionId !== executionId)
          return fail(id, 'control_failed');
        const live = await liveHandle(executionId);
        if (live) {
          if (
            runs.get(executionId)?.strictMcp !==
              (hostLaunch.launch.claudeWorkerStrictMcp === true) ||
            !(await namesSavedFolders(hostLaunch, live.getState()))
          )
            return fail(id, 'control_failed');
          return resumeLive(id, live, request, hostLaunch.launch.secretEnv);
        }
        return resumeStored(id, dir, request, hostLaunch);
      },
    );
    if (!ran) fail(id, 'control_failed');
  };

  const cancelVariant = async (
    id: number,
    dir: string,
    executionId: string,
    jobId: string,
    variantJobId: string,
    hostLaunch: PipelineHostLaunch | undefined,
    holdPaused: boolean,
  ): Promise<void> => {
    if (fenced()) return fail(id, 'closed');
    const live = await liveHandle(executionId);
    if (live) {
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
        } else if (error instanceof PipelineExecutionNotFoundError) {
          return fail(id, 'not_found');
        } else {
          return fail(id, 'control_failed', error);
        }
      }
    }
    await settling(executionId);
    if (fenced()) return fail(id, 'closed');
    const read = await loadExecutionClaim(executionId, dir);
    if (!read) return fail(id, 'not_found');
    const { state: stored } = read;
    if (await runsElsewhere(stored)) return fail(id, 'control_failed');
    const claimRevision = hostLaunch?.claimRevision;
    if (
      (claimRevision !== undefined && read.claim !== claimRevision) ||
      (hostLaunch && belongsToAnotherOwner(hostLaunch, stored))
    )
      return fail(id, 'run_changed');
    if (
      hostLaunch &&
      claimRevision !== undefined &&
      !(await savedRunStaysInside(stored, hostLaunch))
    )
      return fail(id, 'host_steps');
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
      if (hostLaunch?.params.executionId !== executionId)
        return fail(id, 'control_failed');
      if (await runsChildAlone(dir, cancelled))
        return fail(id, 'control_failed');
    }
    if (claimRevision !== undefined && cancelled.status === 'pending')
      claimPipelineOwner(cancelled);
    let written: string | undefined;
    try {
      if (!(await saveExecutionStateIfUnchanged(cancelled, dir, claimRevision)))
        return fail(id, 'run_changed');
      if (claimRevision !== undefined) {
        const saved = await loadExecutionStateRevision(executionId, dir);
        written =
          saved === null
            ? claimRevision
            : executionClaimAfterSave(claimRevision, saved.revision);
      }
    } catch (error) {
      return fail(id, 'control_failed', error);
    }
    publish(executionId, cancelled);
    if (cancelled.status !== 'pending' || !hostLaunch)
      return respond(id, controlUpdated(cancelled));
    const resumed: PipelineHostLaunch =
      written === undefined
        ? hostLaunch
        : { ...hostLaunch, claimRevision: written };
    return start(id, dir, resumed, {
      begin: (_pipeline, options) => {
        const { inputs: _inputs, executionId: _id, ...rest } = options;
        void _inputs;
        void _id;
        return resumePipeline(executionId, {
          ...rest,
          claimRevision: written,
          initiationSource: stored.initiation_source,
        });
      },
      answer: controlStarted,
      refused: 'control_failed',
      replayOf: executionId,
      onFail: async () => {
        if (fenced()) return undefined;
        const resumable = structuredClone(cancelled);
        resumable.status = 'paused';
        resumable.completed_at = undefined;
        beginExecutionPause(resumable);
        await saveExecutionState(resumable, dir);
        publish(executionId, resumable);
        return resumable;
      },
    });
  };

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
      if (!(await isOwnDataRoot(request.dataRoot))) return fail(id, 'closed');
      admitLocalSandboxWrite = sandboxWrites.check;
      const configuredDir = path.join(request.dataRoot, 'pipeline-executions');
      executionsDir = configuredDir;
      if (request.ownerLease) {
        leaseFence?.dispose();
        const fence = createLeasePipelineOwnerFence({
          lease: request.ownerLease,
        });
        leaseFence = fence;
        installPipelineOwnerFence(fence);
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
      const remoteOwner =
        request.remoteOwner === true ||
        leaseFence !== null ||
        ownerRequestDeadlineMs !== undefined;
      hostSteps ??= createDaemonHostStepPort(hostChannel, {
        carryAttachments: remoteOwner,
        carryHostPaths: !remoteOwner,
      });
      ownerRequests ??= createPipelineOwnerClient(hostChannel, {
        minimumDeadlineMs: () => ownerRequestDeadlineMs,
      });
      respond(id, null);
      if (leaseFence === null)
        earlierCancels = finishEarlierCancels(configuredDir);
      return;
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
        await earlierCancels;
        const errors = await recoverOrphanedPipelineExecutions(
          request.executionIds,
          dir,
          undefined,
          ({ id: executionId }) =>
            finishExecutionCancellation(executionId, dir, (ended) =>
              cleanupExecutionTempDir(ended, runtimeFor(dir, executionId)),
            ),
        );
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
        const admitted = (async (): Promise<void> => {
          if (!(await finishEarlierCancel(dir, executionId)))
            return fail(id, 'control_failed');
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
          requestId,
          executionId,
          jobId,
          mode,
          variantJobIds,
          secretEnv,
          keepsStarter,
          start: hostLaunch,
        } = request;
        const admitted = (async (): Promise<void> => {
          if (!admissionOpen || fenced()) return fail(id, 'closed');
          if (!(await finishEarlierCancel(dir, executionId)))
            return fail(id, 'control_failed');
          const ran = await claiming([executionId], async () => {
            const receipt = localReceiptOf(requestId);
            if (await answeredControl(id, dir, executionId, receipt)) return;
            if (await liveHandle(executionId))
              return fail(id, 'control_failed');
            await settling(executionId);
            const stored = await loadExecutionClaim(executionId, dir);
            if (stored === null) return fail(id, 'not_found');
            if (await runsChildAlone(dir, stored.state))
              return fail(
                id,
                'control_failed',
                new ChildPipelineRunningError(),
              );
            if (await runsElsewhere(stored.state))
              return fail(id, 'control_failed');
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
                    ...(keepsStarter && { keepsStarter }),
                    portalCommandId: receipt,
                    claimRevision: stored.claim,
                  },
                ),
              answer: controlStarted,
              refused: 'control_failed',
              replayOf: executionId,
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
