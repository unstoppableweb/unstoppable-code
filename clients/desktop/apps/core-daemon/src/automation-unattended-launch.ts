import { existsSync } from 'node:fs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  readFilesystemScope,
  type FilesystemScopeCatalog,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';
import { PIPELINE_TARGET_TASK_MISSING_ERROR } from '@canopy/core-runtime/node/automation/manage-policy';
import type { ScheduleCustodyPeer } from '@canopy/core-runtime/node/automation/occurrences';
import { scheduledRunId } from '@canopy/core-runtime/node/automation/occurrences';
import {
  parseRollbackDisabledEntries,
  rollbackHoldsScope,
  type RollbackDisabledSchedule,
} from '@canopy/core-runtime/node/automation/rollback-holds';
import type { StoredActivity } from '@canopy/core-runtime/node/automation/scheduler';
import {
  C0_SCHEDULE_CAPABILITIES,
  isPersonalContext,
  isSafeSegment,
  scheduleDueKind,
  scheduleFactsRefuse,
  scheduleRecordKind,
  scheduleStepsReason,
  scheduleWorkflowRecord,
  unreadScheduleFacts,
  type ScheduleDefinitionFacts,
  type ScheduleKindCapabilities,
  type ScheduleRecordFacts,
  type ScheduleWorkflowRecord,
  type ScheduleWorkflowTarget,
} from '@canopy/core-runtime/node/automation/supported-kind';
import {
  workflowScheduleFacts,
  type ScheduleFactsMetadata,
  type StoredScheduleDocumentKind,
} from '@canopy/core-runtime/node/automation/workflow-schedule-facts';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
  findLocalInstallReceipt,
} from '@canopy/core-runtime/node/resource-install-receipts-read';
import { isInstallReceipt } from '@canopy/protocol/install-receipt';
import {
  UserEnvironmentNotReadyError,
  type UserEnvironmentInjectorPort,
} from '@canopy/core-runtime/node/vault';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  PIPELINE_PACKAGE_INSTALLS_FILE_NAME,
  readPipelinePackageInstallPresence,
} from '@canopy/core-runtime/node/pipeline/package-installs-read';
import {
  createPipelineDefinitionStore,
  PIPELINE_INSTALL_INTENTS_DIR_NAME,
  readInstallIntentDefinitionIds,
  type PipelineDefinitionStore,
} from '@canopy/core-runtime/node/pipeline/store';
import {
  createDaemonPipelineDefinitionStoreEnvironment,
  pipelineAssetsManifestPath,
} from '@canopy/core-runtime/node/pipeline/store/daemon';
import { flushDirectorySync } from '@canopy/core-platform/directory-flush';
import type { UserEnvironmentPort } from '@canopy/core-platform/user-environment';
import { listW5RootPresencePeerRecords } from '@canopy/core-platform/w5-root-presence';
import {
  ensurePrivateLockDirectorySync,
  withOwnerLockFileSync,
} from '@canopy/core-platform/owner-lock-file';
import type { DaemonScheduleUnsupportedReason } from '@canopy/protocol/automations';
import { creditsHoldIsCurrent } from '@canopy/protocol/automations/credits-hold';
import {
  EXECUTION_SECRET_BINDINGS_MAX,
  WorkerPipelineEnvironmentSchema,
  WorkerPipelineExecutionStartParamsSchema,
  WorkerPipelineHostLaunchSchema,
} from '@canopy/protocol/canopy-core';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import {
  createdFromPairedDevice,
  normalizeWorkflowProvenanceLog,
} from '@canopy/protocol/pipelines';
import { classifyPersistedWorkspaceOwner } from '@canopy/protocol/workspace-owner';
import { classifyDaemonPipeline } from '@canopy/execution-engine/node/pipelines/daemon-eligibility';
import { scriptsTakeSuppliedText } from '@canopy/execution-engine/node/pipelines/script-inputs';
import { pipelineDataKey } from '@canopy/execution-engine/node/pipelines/pipeline-assets';
import {
  getProjectActionsDir,
  getProjectActionsDirCandidates,
} from '@canopy/execution-engine/pipelines/config-paths';
import { getTriggerTypes } from '@canopy/pipeline-interop/document';
import { scheduleRunEvent } from '@canopy/pipeline-interop/schedule-run-event';
import {
  executionContextSatisfies,
  normalizePipelineScopes,
} from '@canopy/pipeline-interop/scope';
import type { PipelineData } from '@canopy/pipeline-interop/stored-pipelines';
import type { DaemonConditionPlace } from './automation-condition';
import type {
  UnattendedChatTurn,
  UnattendedCondition,
  UnattendedLaunch,
  UnattendedScheduleLauncher,
  UnattendedWorkEntry,
} from './automation-unattended';
import type { DaemonChatTurnAttempts } from './chat-turn-launch';
import type { DaemonUnattendedStart } from './pipelines';
import {
  daemonBundledActionsDir,
  daemonBundledPipelinesDir,
  stripAmbientGitHubTokens,
} from './execution-hosts';
import {
  confinedDirectory,
  managedCoworkHome,
  pipelineWorktreeRoot,
} from './pipeline-launch-roots';
import { createDaemonPipelineLocalMetadataStore } from './pipeline-local-metadata';
import { waitForPosixUserEnvironment } from './terminal-profiles';
import type { DaemonWorkEntryList } from './work-entry-ports';

const PROVENANCE_FIELDS = [
  'installedFrom',
  'publicInstallContext',
  'sharedBotImport',
  'sharedPipelineReview',
] as const;

const ROLLBACK_HOLDS_FILE_NAME = 'automation-rollback-holds.json';

const DUE_DECISION_FIELDS = [
  'sharedPipelineReview',
  'reviewHold',
  'usageLimitWait',
] as const;

const MANUAL_DECISION_FIELDS = ['sharedPipelineReview', 'reviewHold'] as const;

const SECRET_NEEDS_APP_MESSAGE =
  "This workflow's environment has a saved secret, which only works while the app is open. Keep the app open when this is due.";
const TOO_MANY_SECRETS_MESSAGE = `This workflow's environment has more than ${EXECUTION_SECRET_BINDINGS_MAX} secret variables. Mark fewer variables as secret.`;
const ENVIRONMENT_UNREADABLE_MESSAGE =
  "Couldn't read this workflow's saved environment variables while the app was closed. Open the app and check the environment.";

export interface UnattendedRunHolds {
  openInstalls(): Promise<ReadonlySet<string> | null>;
  installReceipt(pipelineId: string): Promise<boolean>;
  packageInstalled(pipelineId: string): Promise<boolean>;
  splitLocked(workspaceId: string): boolean;
}

export interface UnattendedTask {
  readonly worktreeId: string;
  readonly cwd: string;
  readonly owner: string;
  readonly workEntry?: UnattendedWorkEntry;
}

export interface UnattendedLaunchPorts {
  readonly dataRoot: string;
  readonly userPipeline: (
    pipelineId: string,
  ) => Pick<PipelineData, 'content' | 'info'> | null;
  readonly hasStoredUserPipeline: (pipelineId: string) => boolean;
  readonly localMetadata: (
    pipelineId: string,
  ) => Readonly<Record<string, unknown>> | 'unreadable' | undefined;
  readonly readLocalMetadata: () => UnattendedLaunchPorts['localMetadata'];
  readonly pipelineEnvironment: (
    workspaceId: string | undefined,
    signal: AbortSignal,
    onRefused?: (reason: string) => void,
  ) => Promise<Readonly<Record<string, string>> | null>;
  readonly task: (
    workspaceId: string,
    savedWorktreeId: string,
  ) => Promise<UnattendedTask | 'standalone' | 'missing' | null>;
  readonly bundledActionsDir: () => Promise<string>;
  readonly processEnvironment: (
    signal: AbortSignal,
  ) => Promise<Readonly<Record<string, string>>>;
  readonly conditionPlace?: DaemonConditionPlace;
  readonly holds: UnattendedRunHolds;
  readonly schedulePeers: (read?: {
    readonly requireDirectory: boolean;
  }) => Promise<readonly ScheduleCustodyPeer[] | null>;
  readonly pairedRefusal: (
    activity: StoredActivity,
    signal: AbortSignal,
  ) => Promise<string | null>;
  readonly chatTurn: (target: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  }) => Promise<UnattendedChatTurn>;
}

export type ScheduleFactPorts = Pick<
  UnattendedLaunchPorts,
  | 'dataRoot'
  | 'userPipeline'
  | 'hasStoredUserPipeline'
  | 'localMetadata'
  | 'holds'
  | 'task'
  | 'bundledActionsDir'
>;

function member(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

function installedPipelineIds(installedFrom: unknown): unknown[] {
  const dependencies = member(installedFrom, 'pipelineDependencies');
  return [
    member(installedFrom, 'bundledPipelineLocalId'),
    ...(Array.isArray(dependencies)
      ? dependencies.map((dependency) => member(dependency, 'localPipelineId'))
      : []),
  ];
}

function inheritsProvenance(
  activities: readonly StoredActivity[],
  activityId: string,
  pipelineId: string,
): boolean {
  return activities.some(
    (other) =>
      other.id !== activityId &&
      (PROVENANCE_FIELDS.some((field) => other[field] !== undefined) ||
        member(other.action, 'sharedPipeline') !== undefined) &&
      (member(other.action, 'pipelineId') === pipelineId ||
        installedPipelineIds(other.installedFrom).includes(pipelineId)),
  );
}

function hasAssets(dataRoot: string, pipelineId: string): boolean {
  try {
    return existsSync(pipelineAssetsManifestPath(dataRoot, pipelineId));
  } catch {
    return true;
  }
}

export function scheduleFactsOver(
  ports: Pick<UnattendedLaunchPorts, 'localMetadata' | 'hasStoredUserPipeline'>,
  unreadable: () => void,
): ReturnType<typeof workflowScheduleFacts> {
  return workflowScheduleFacts({
    metadataOf: (pipelineId): ScheduleFactsMetadata => {
      const metadata = ports.localMetadata(pipelineId);
      if (metadata === 'unreadable') {
        unreadable();
        return {};
      }
      return metadata ?? {};
    },
    hasStoredUserPipeline: ports.hasStoredUserPipeline,
  });
}

export function workflowRunFacts(
  pipeline: PipelineData['content'],
): Pick<ScheduleDefinitionFacts, 'runEvent' | 'admits'> {
  let admits = { global: false, worktree: false, directory: false };
  try {
    const scopes = normalizePipelineScopes(
      Reflect.get(pipeline, 'scope'),
      'Workflow',
    );
    admits = {
      global: executionContextSatisfies(scopes, 'global'),
      worktree: executionContextSatisfies(scopes, 'worktree'),
      directory: executionContextSatisfies(scopes, 'directory'),
    };
  } catch {}
  return {
    runEvent:
      scheduleRunEvent(getTriggerTypes(pipeline.on)) === 'dispatch'
        ? 'dispatch'
        : 'other',
    admits,
  };
}

function definitionFacts(
  stored: Pick<PipelineData, 'content' | 'info'>,
): Omit<ScheduleDefinitionFacts, 'steps'> {
  return {
    userOwned: stored.info.source === 'user' && stored.info.owner === undefined,
    ...workflowRunFacts(stored.content),
  };
}

const actionRuntime = (
  bundledActionsDir: string,
): Parameters<typeof classifyDaemonPipeline>[1]['runtime'] => ({
  bundledActionsDir,
  getProjectActionsDir,
  getProjectActionsDirCandidates,
});

export const suppliedInputsReachScripts = (
  pipeline: PipelineData['content'],
  inputs: Readonly<Record<string, string>>,
  bundledActionsDir: string,
): boolean =>
  scriptsTakeSuppliedText(pipeline, inputs, {
    runtime: actionRuntime(bundledActionsDir),
  });

type UnattendedStepKinds = Readonly<
  Record<'agentSteps' | 'childWorkflows' | 'hostSteps', boolean>
>;
const NO_APP_STEPS: UnattendedStepKinds = {
  hostSteps: false,
  agentSteps: false,
  childWorkflows: false,
};

export function stepsFacts(
  pipeline: PipelineData['content'],
  bundledActionsDir: string,
  { hostSteps, agentSteps, childWorkflows }: UnattendedStepKinds = NO_APP_STEPS,
): ScheduleDefinitionFacts['steps'] {
  let needsNode = false;
  const found = { children: 0 };
  const classification = classifyDaemonPipeline(
    pipeline,
    {
      runtime: actionRuntime(bundledActionsDir),
      onNodeRuntimeRequired: () => {
        needsNode = true;
      },
      onChildPipeline: () => {
        found.children += 1;
      },
    },
    {
      modelSteps: 'refuse',
      hostSteps: hostSteps ? 'owner' : 'refuse',
      childPipelines: childWorkflows ? 'host' : 'refuse',
      ...(agentSteps && { pastModelSteps: 'check' as const }),
    },
  );
  if (
    agentSteps &&
    !classification.eligible &&
    classification.reason === 'model_step'
  )
    return found.children > 0
      ? { eligible: false, reason: 'child_workflow' }
      : { eligible: true, needsNode: false, agentSteps: true };
  if (!classification.eligible)
    return {
      eligible: false,
      reason: scheduleStepsReason(classification.reason),
    };
  return {
    eligible: true,
    needsNode,
    ...((classification.hostSteps ?? 0) > 0 && { hostSteps: true as const }),
    ...(found.children > 0 && { childWorkflows: true as const }),
  };
}

const madeFromPairedDevice = (activity: StoredActivity): boolean =>
  activity.createdByAccountId !== undefined ||
  activity.createdByDeviceId !== undefined ||
  createdFromPairedDevice(
    normalizeWorkflowProvenanceLog(activity.workflowProvenance),
  );

const stepKindsOf = (
  activity: StoredActivity,
  { hostSteps, modelSteps, childWorkflows }: ScheduleKindCapabilities,
): UnattendedStepKinds =>
  madeFromPairedDevice(activity)
    ? NO_APP_STEPS
    : { hostSteps, agentSteps: modelSteps, childWorkflows };

export async function readScheduleTaskFact(
  target: Extract<ScheduleWorkflowTarget, { kind: 'task' }>,
  ports: Pick<ScheduleFactPorts, 'holds' | 'task'>,
): Promise<ScheduleRecordFacts['task']> {
  const task = ports.holds.splitLocked(target.workspaceId)
    ? null
    : await ports.task(target.workspaceId, target.worktreeId);
  if (task === null) return 'unresolved';
  return typeof task === 'string'
    ? task
    : {
        personalOwner: isPersonalContext(task.owner),
        directory: task.workEntry !== undefined,
      };
}

export async function readScheduleRecordFacts(
  activity: StoredActivity,
  activities: readonly StoredActivity[],
  ports: ScheduleFactPorts,
  capabilities: ScheduleKindCapabilities,
): Promise<ScheduleRecordFacts> {
  const answer = scheduleWorkflowRecord(activity, capabilities);
  if (!answer.supported) return unreadScheduleFacts(undefined);
  const { record } = answer;
  const { pipelineId, target } = record;
  let read: Partial<ScheduleRecordFacts> = {};
  const facts = (): ScheduleRecordFacts => ({
    ...unreadScheduleFacts(target.kind),
    ...read,
  });
  const refused = (): boolean =>
    scheduleFactsRefuse(
      record,
      typeof read.definition === 'object'
        ? {
            ...read,
            definition: {
              ...read.definition,
              steps: { eligible: true, needsNode: false },
            },
          }
        : read,
      capabilities,
    );
  read = { metadata: ports.localMetadata(pipelineId) };
  if (refused()) return facts();
  let stored: Pick<PipelineData, 'content' | 'info'> | null;
  try {
    stored = ports.userPipeline(pipelineId);
  } catch {
    read = { ...read, definition: 'unreadable' };
    return facts();
  }
  if (!stored) {
    read = { ...read, definition: 'absent' };
    return facts();
  }
  const definition = definitionFacts(stored);
  read = {
    ...read,
    definition: {
      ...definition,
      steps: { eligible: false, reason: 'bundled_action' },
    },
  };
  if (refused()) return facts();
  let metadataUnreadable = false;
  const rules = scheduleFactsOver(ports, () => {
    metadataUnreadable = true;
  });
  const marker = member(read.metadata, 'ownerAutomationId');
  const installHolder =
    rules.bundledPackageHolder(activities, activity) !== undefined ||
    rules.scheduleInstallHolder(activities, activity) !== undefined ||
    rules.inheritedInstallOwner(activities, activity) !== undefined ||
    (marker !== undefined && marker !== activity.id) ||
    inheritsProvenance(activities, activity.id, pipelineId) ||
    metadataUnreadable ||
    (await ports.holds.packageInstalled(pipelineId));
  read = { ...read, installHolder };
  if (installHolder) return facts();
  const assets =
    Reflect.get(stored.content, 'assets') !== undefined ||
    hasAssets(ports.dataRoot, pipelineId);
  read = { ...read, assets };
  if (assets) return facts();
  const installReceipt = await ports.holds.installReceipt(pipelineId);
  read = { ...read, installReceipt };
  if (installReceipt) return facts();
  if (target.kind === 'task') {
    read = { ...read, task: await readScheduleTaskFact(target, ports) };
    if (refused()) return facts();
  }
  read = {
    ...read,
    definition: {
      ...definition,
      steps: stepsFacts(
        stored.content,
        await ports.bundledActionsDir(),
        stepKindsOf(activity, capabilities),
      ),
    },
  };
  return facts();
}

export type DaemonScheduleSupport =
  | { readonly due: false }
  | {
      readonly due: true;
      readonly scheduledFor: string;
      readonly supported: true;
      readonly launch: UnattendedLaunch;
    }
  | {
      readonly due: true;
      readonly scheduledFor: string;
      readonly supported: false;
      readonly reason: DaemonScheduleUnsupportedReason;
      readonly error?: string;
      readonly refused?: true;
    };

function pipelineStateDir(
  dataRoot: string,
  key: string,
): Promise<string | null> {
  return confinedDirectory(dataRoot, ['pipeline-data', key, 'state']);
}

function scheduleCapabilities(
  ports: Pick<UnattendedLaunchPorts, 'conditionPlace'>,
): ScheduleKindCapabilities {
  return {
    ...C0_SCHEDULE_CAPABILITIES,
    conditions: ports.conditionPlace !== undefined,
    hostSteps: true,
    modelSteps: true,
    childWorkflows: true,
  };
}

export interface UnattendedWorkflow {
  readonly pipelineId: string;
  readonly pipeline: PipelineData['content'];
  readonly file?: string;
  readonly runScope: 'global' | 'worktree' | 'directory';
  readonly cwd: string;
  readonly task?: { readonly workspaceId: string; readonly worktreeId: string };
  readonly inputs?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly ownerBound?: boolean;
  readonly childWorkflows?: boolean;
  readonly initiationSource: 'automation' | 'hook';
  readonly initiator: Readonly<Record<string, unknown>>;
}

export async function buildUnattendedWorkflowLaunch(
  workflow: UnattendedWorkflow,
  executionId: string,
  ports: Pick<
    UnattendedLaunchPorts,
    | 'dataRoot'
    | 'bundledActionsDir'
    | 'pipelineEnvironment'
    | 'processEnvironment'
  >,
  signal: AbortSignal,
): Promise<DaemonUnattendedStart | null> {
  const { pipelineId, pipeline, file, runScope, cwd, task, inputs } = workflow;
  const bundledActionsDir = await ports.bundledActionsDir();
  const env = await ports.pipelineEnvironment(task?.workspaceId, signal);
  if (!env) return null;
  let dataDir: string | null;
  try {
    dataDir = await pipelineStateDir(
      ports.dataRoot,
      pipelineDataKey(
        file === undefined
          ? { localPipelineId: pipelineId, sourcePath: '' }
          : { sourcePath: file },
      ),
    );
  } catch {
    return null;
  }
  if (dataDir === null) return null;
  const launch = WorkerPipelineHostLaunchSchema.safeParse(
    JSON.parse(
      JSON.stringify({
        pipeline,
        cwd,
        ...(runScope === 'worktree' && { repoPath: cwd }),
        ...(file !== undefined && { pipelineFileDir: dirname(file) }),
        bundledActionsDir,
        pipelineDataDir: dataDir,
        pipelinePreferenceLocator:
          file === undefined
            ? { type: 'stored', source: 'user', value: pipelineId }
            : { type: 'file', value: file },
        initiator: workflow.initiator,
        env: { ...env, ...workflow.env },
        secretEnv: {},
        ...(inputs && { inputs }),
        ...(workflow.ownerBound && { ownerBound: true }),
        ...(workflow.childWorkflows && { childWorkflows: 'owner' }),
      }),
    ),
  );
  const params = WorkerPipelineExecutionStartParamsSchema.safeParse({
    executionId,
    pipelineId,
    definitionSource: file === undefined ? 'user' : 'project',
    runScope,
    workspaceId: task?.workspaceId ?? null,
    worktreeId: task?.worktreeId ?? null,
    owner: 'personal',
    initiationSource: workflow.initiationSource,
  });
  if (!launch.success || !params.success) return null;
  const processEnvironment = await ports.processEnvironment(signal);
  if (!WorkerPipelineEnvironmentSchema.safeParse(processEnvironment).success)
    return null;
  return {
    params: params.data,
    pipelineLaunch: launch.data,
    processEnvironment,
  };
}

export async function buildUnattendedLaunch(
  activity: StoredActivity,
  executionId: string,
  ports: UnattendedLaunchPorts,
  signal: AbortSignal,
): Promise<UnattendedLaunch | null> {
  const capabilities = scheduleCapabilities(ports);
  const answer = scheduleWorkflowRecord(activity, capabilities);
  if (!answer.supported) return null;
  const record: ScheduleWorkflowRecord = answer.record;
  const { pipelineId, target } = record;
  const stored = ports.userPipeline(pipelineId);
  if (!stored) return null;
  if (
    createdFromPairedDevice(
      normalizeWorkflowProvenanceLog(activity.workflowProvenance),
    ) &&
    suppliedInputsReachScripts(
      stored.content,
      record.inputs ?? {},
      await ports.bundledActionsDir(),
    )
  )
    return null;
  let runScope: 'global' | 'worktree' | 'directory' = 'global';
  let cwd = ports.dataRoot;
  let task: { workspaceId: string; worktreeId: string } | undefined;
  let workEntry: UnattendedWorkEntry | undefined;
  if (target.kind === 'task') {
    if (ports.holds.splitLocked(target.workspaceId)) return null;
    const found = await ports.task(target.workspaceId, target.worktreeId);
    if (!found || typeof found === 'string' || !isPersonalContext(found.owner))
      return null;
    cwd = found.cwd;
    workEntry = found.workEntry;
    runScope = workEntry ? 'directory' : 'worktree';
    task = {
      workspaceId: target.workspaceId,
      worktreeId: found.worktreeId,
    };
  }
  const steps = stepsFacts(
    stored.content,
    await ports.bundledActionsDir(),
    stepKindsOf(activity, capabilities),
  );
  const childWorkflows = steps.eligible && steps.childWorkflows === true;
  const start = await buildUnattendedWorkflowLaunch(
    {
      pipelineId,
      pipeline: stored.content,
      childWorkflows,
      runScope,
      cwd,
      ...(task && { task }),
      ...(record.inputs && { inputs: record.inputs }),
      ownerBound:
        steps.eligible &&
        (steps.hostSteps === true ||
          steps.agentSteps === true ||
          childWorkflows),
      initiationSource: 'automation',
      initiator: {
        kind: 'automation',
        automationId: activity.id,
        automationName: record.name,
        background: true,
        ...(typeof activity.createdByDeviceId === 'string' && {
          pairedDeviceId: activity.createdByDeviceId,
        }),
      },
    },
    executionId,
    ports,
    signal,
  );
  if (!start) return null;
  let condition: UnattendedCondition | undefined;
  if (record.condition !== undefined) {
    const place = await ports.conditionPlace?.(
      { process: start.processEnvironment, step: start.pipelineLaunch.env },
      signal,
    );
    if (!place) return null;
    condition = { command: record.condition, ...place };
  }
  return {
    ...start,
    ...(condition && { condition }),
    ...(task && { target: task }),
    ...(workEntry && { workEntry }),
  };
}

export function onceEach(ports: UnattendedLaunchPorts): UnattendedLaunchPorts {
  const definitions = new Map<string, ReturnType<typeof ports.userPipeline>>();
  const tasks = new Map<string, ReturnType<typeof ports.task>>();
  let actions: Promise<string> | undefined;
  return {
    ...ports,
    userPipeline: (pipelineId) => {
      if (!definitions.has(pipelineId))
        definitions.set(pipelineId, ports.userPipeline(pipelineId));
      return definitions.get(pipelineId) ?? null;
    },
    task: (workspaceId, worktreeId) => {
      const key = JSON.stringify([workspaceId, worktreeId]);
      const read = tasks.get(key) ?? ports.task(workspaceId, worktreeId);
      tasks.set(key, read);
      return read;
    },
    bundledActionsDir: () => (actions ??= ports.bundledActionsDir()),
  };
}

export function metadataReadOnce(
  ports: UnattendedLaunchPorts,
): UnattendedLaunchPorts {
  let metadata: UnattendedLaunchPorts['localMetadata'] | undefined;
  const stored = new Map<string, boolean>();
  return {
    ...ports,
    localMetadata: (pipelineId) =>
      (metadata ??= ports.readLocalMetadata())(pipelineId),
    hasStoredUserPipeline: (pipelineId) => {
      const known = stored.get(pipelineId);
      if (known !== undefined) return known;
      const found = ports.hasStoredUserPipeline(pipelineId);
      stored.set(pipelineId, found);
      return found;
    },
  };
}

export async function daemonScheduleSupport(
  activity: StoredActivity,
  activities: readonly StoredActivity[],
  runs: Parameters<typeof scheduleDueKind>[1],
  now: Date,
  ports: UnattendedLaunchPorts,
  capabilities: ScheduleKindCapabilities,
  signal: AbortSignal,
): Promise<DaemonScheduleSupport> {
  const read = onceEach(ports);
  const facts = await readScheduleRecordFacts(
    activity,
    activities,
    read,
    capabilities,
  );
  const due = scheduleDueKind(activity, runs, facts, capabilities, now);
  if (!due.due) return { due: false };
  const { scheduledFor, kind } = due;
  const refused = await ports.pairedRefusal(activity, signal);
  if (refused !== null)
    return {
      due: true,
      scheduledFor,
      supported: false,
      reason: 'unreadable',
      error: refused,
      refused: true,
    };
  if (!kind.supported)
    return {
      due: true,
      scheduledFor,
      supported: false,
      reason: kind.reason,
      ...(facts.task === 'missing' && {
        error: PIPELINE_TARGET_TASK_MISSING_ERROR,
      }),
    };
  let error: string | undefined;
  const launch = await buildUnattendedLaunch(
    activity,
    scheduledRunId(activity.id, scheduledFor),
    {
      ...read,
      pipelineEnvironment: (workspaceId, asked) =>
        read.pipelineEnvironment(workspaceId, asked, (reason) => {
          error = reason;
        }),
    },
    signal,
  );
  if (launch) return { due: true, scheduledFor, supported: true, launch };
  const plain = scheduleWorkflowRecord(activity, C0_SCHEDULE_CAPABILITIES);
  return {
    due: true,
    scheduledFor,
    supported: false,
    reason: plain.supported ? 'unreadable' : 'if_command',
    ...(error !== undefined && { error }),
  };
}

export async function readRollbackEntries(
  dataRoot: string,
): Promise<RollbackDisabledSchedule[] | null> {
  let raw: string;
  try {
    raw = await readFile(join(dataRoot, ROLLBACK_HOLDS_FILE_NAME), 'utf8');
  } catch (error) {
    return member(error, 'code') === 'ENOENT' ? [] : null;
  }
  try {
    return parseRollbackDisabledEntries(raw);
  } catch {
    return null;
  }
}

export function rollbackRule(
  ports: Pick<UnattendedLaunchPorts, 'localMetadata' | 'hasStoredUserPipeline'>,
  entries: readonly RollbackDisabledSchedule[] | null,
  activities: readonly StoredActivity[],
  complete: boolean,
): (activity: StoredActivity) => boolean {
  if (entries === null) return () => true;
  if (entries.length === 0) return () => false;
  if (!complete) return () => true;
  let unreadable = false;
  const rules = scheduleFactsOver(ports, () => {
    unreadable = true;
  });
  return (activity) => {
    unreadable = false;
    const scope = rules.relatedScheduleHoldScope(activities, activity);
    return unreadable || rollbackHoldsScope(entries, activities, scope);
  };
}

export function installOpen(
  open: ReadonlySet<string> | null,
  activity: StoredActivity,
): boolean {
  const pipelineId = member(activity.action, 'pipelineId');
  return (
    typeof pipelineId === 'string' && (open === null || open.has(pipelineId))
  );
}

export function createUnattendedScheduleLauncher(
  ports: UnattendedLaunchPorts,
): UnattendedScheduleLauncher {
  const capabilities = scheduleCapabilities(ports);
  const openInstalls = (): Promise<ReadonlySet<string> | null> =>
    ports.holds.openInstalls().catch(() => null);
  return {
    peers: () => ports.schedulePeers().catch(() => null),
    async passReads(activities, complete) {
      return {
        rollbackHeld: rollbackRule(
          ports,
          await readRollbackEntries(ports.dataRoot),
          activities,
          complete,
        ),
        openInstalls: await openInstalls(),
      };
    },
    chatTurn: (target) => ports.chatTurn(target),
    support: (activity, activities, runs, now, signal) =>
      daemonScheduleSupport(
        activity,
        activities,
        runs,
        now,
        ports,
        capabilities,
        signal,
      ),
    admitted: (launch, activityId, activities, complete, detached, signal) =>
      startAdmitted(
        ports,
        { launch, activityId, activities, complete, detached, signal },
        'due',
      ),
  };
}

export interface StartAdmission {
  readonly launch: UnattendedLaunch;
  readonly activityId: string;
  readonly activities: readonly StoredActivity[];
  readonly complete: boolean;
  readonly detached: () => boolean;
  readonly signal: AbortSignal;
}

async function startAdmitted(
  ports: UnattendedLaunchPorts,
  {
    launch,
    activityId,
    activities,
    complete,
    detached,
    signal,
  }: StartAdmission,
  start: 'due' | 'manual',
): Promise<boolean> {
  const capabilities =
    start === 'due' ? scheduleCapabilities(ports) : C0_SCHEDULE_CAPABILITIES;
  if (!detached()) return false;
  const activity = activities.find((entry) => entry.id === activityId);
  if (!activity) return false;
  const read: UnattendedLaunchPorts = {
    ...onceEach(ports),
    processEnvironment: () => Promise.resolve(launch.processEnvironment),
  };
  try {
    const facts = await readScheduleRecordFacts(
      activity,
      activities,
      read,
      capabilities,
    );
    const fields =
      start === 'due' ? DUE_DECISION_FIELDS : MANUAL_DECISION_FIELDS;
    if (
      !scheduleRecordKind(activity, facts, capabilities).supported ||
      fields.some((field) => activity[field] !== undefined) ||
      (start === 'due' && creditsHoldIsCurrent(activity))
    )
      return false;
    if (
      rollbackRule(
        ports,
        await readRollbackEntries(ports.dataRoot),
        activities,
        complete,
      )(activity) ||
      installOpen(await ports.holds.openInstalls().catch(() => null), activity)
    )
      return false;
    if ((await ports.pairedRefusal(activity, signal)) !== null) return false;
    const again = await buildUnattendedLaunch(
      activity,
      launch.params.executionId,
      read,
      signal,
    );
    return again !== null && detached() && isDeepStrictEqual(again, launch);
  } catch {
    return false;
  }
}

export function manualStartAdmitted(
  ports: UnattendedLaunchPorts,
  admission: StartAdmission,
): Promise<boolean> {
  return startAdmitted(ports, admission, 'manual');
}

async function workspaceManifest(
  dataRoot: string,
  workspaceId: string,
): Promise<object | null> {
  if (!isSafeSegment(workspaceId)) return null;
  let config: unknown;
  try {
    config = JSON.parse(
      await readFile(
        join(dataRoot, 'workspaces', workspaceId, 'workspace.json'),
        'utf8',
      ),
    );
  } catch {
    return null;
  }
  return typeof config === 'object' && config !== null && !Array.isArray(config)
    ? config
    : null;
}

function workspaceRunOwner(config: object): string | null {
  const owner = classifyPersistedWorkspaceOwner(member(config, 'owner'));
  if (owner.kind === 'malformed') return null;
  return owner.kind === 'organization'
    ? `org:${owner.owner.organizationId}`
    : 'personal';
}

function organizationLinked(config: object): boolean {
  const transfer = member(config, 'ownershipTransfer');
  const detached = member(config, 'detachedOwner');
  const movedBack = Date.parse(String(member(transfer, 'movedBackAt')));
  return (
    (transfer !== undefined && !Number.isFinite(movedBack)) ||
    (detached !== undefined &&
      !(movedBack > Date.parse(String(member(detached, 'detachedAt')))))
  );
}

async function coworkTask(
  dataRoot: string,
  scope: { readonly workspaceId: string; readonly worktreeId: string },
  catalog: FilesystemScopeCatalog,
  config: object,
  workEntries: DaemonWorkEntryList,
): Promise<UnattendedTask | 'standalone' | null> {
  const { workspaceId, worktreeId } = scope;
  const { entries } = await workEntries({ workspaceId });
  const entry = entries.find(({ id }) => id === worktreeId);
  if (!entry || entry.createdAt !== catalog.containerCreatedAt) return null;
  const owner = workspaceRunOwner(config);
  if (owner === null) return null;
  if (
    member(entry, 'status') === 'done' ||
    (isPersonalContext(owner) && organizationLinked(config)) ||
    catalog.byId.get(COWORK_WORKSPACE_FILE_ROOT_ID)?.absolutePath !==
      managedCoworkHome(dataRoot, workspaceId)
  )
    return 'standalone';
  const cwd = await pipelineWorktreeRoot(catalog);
  return {
    worktreeId,
    cwd,
    owner,
    workEntry: { createdAt: entry.createdAt },
  };
}

async function shareReceiptNames(
  dataRoot: string,
  pipelineId: string,
): Promise<boolean> {
  try {
    return (
      (await findLocalInstallReceipt(
        join(dataRoot, RESOURCE_INSTALL_RECEIPTS_FILE_NAME),
        'pipelines',
        pipelineId,
      )) !== undefined
    );
  } catch {
    return true;
  }
}

export function daemonUnattendedRunHolds(options: {
  readonly dataRoot: string;
  readonly splitLocked: (workspaceId: string) => boolean;
}): UnattendedRunHolds {
  const { dataRoot } = options;
  const intents = join(dataRoot, PIPELINE_INSTALL_INTENTS_DIR_NAME);
  return {
    openInstalls: async () => {
      try {
        return await readInstallIntentDefinitionIds(intents, isInstallReceipt);
      } catch {
        return null;
      }
    },
    installReceipt: (pipelineId) => shareReceiptNames(dataRoot, pipelineId),
    packageInstalled: async (pipelineId) =>
      (await readPipelinePackageInstallPresence(
        join(dataRoot, PIPELINE_PACKAGE_INSTALLS_FILE_NAME),
        pipelineId,
      )) !== 'none',
    splitLocked: options.splitLocked,
  };
}

export function daemonSchedulePeers(options: {
  readonly dataRoot: string;
  readonly inspect: Parameters<
    typeof listW5RootPresencePeerRecords
  >[0]['inspect'];
}): UnattendedLaunchPorts['schedulePeers'] {
  return async (read) => {
    try {
      return await listW5RootPresencePeerRecords({ ...options, ...read });
    } catch {
      return null;
    }
  };
}

export function canRunWithoutApp(
  peers: readonly ScheduleCustodyPeer[] | null,
): boolean {
  return (
    peers !== null &&
    peers.every(({ hostKind }) => hostKind === 'daemon' || hostKind === 'cli')
  );
}

export function daemonScheduleChatTurns(options: {
  readonly attempts: () => Pick<DaemonChatTurnAttempts, 'running'> | undefined;
  readonly repository: () => ChatStateV2Repository | undefined;
}): UnattendedLaunchPorts['chatTurn'] {
  return async ({ workspaceId, worktreeId, chatId }) => {
    const attempts = options.attempts();
    const repository = options.repository();
    if (!attempts || !repository) return 'unknown';
    try {
      const scope = { projectId: workspaceId, worktreeId };
      const tab = (
        await repository.getState(
          scope,
          { chatIds: [chatId] },
          { initializeIfMissing: false },
        )
      ).tabsFile.tabs.find(({ id }) => id === chatId);
      if (
        !tab ||
        tab.kind === 'file' ||
        member(tab, 'interfaceMode') === 'claude-code' ||
        member(tab, 'interfaceMode') === 'auto' ||
        member(tab, 'claudeTerminal') !== undefined
      )
        return 'unknown';
      return (await attempts.running(scope)).some(
        (run) => run.chatId === chatId,
      )
        ? 'live'
        : 'ended';
    } catch {
      return 'unknown';
    }
  };
}

export function daemonPipelineDefinitions(options: {
  readonly dataRoot: string;
  readonly platform: PlatformOperatingSystem;
}): () => PipelineDefinitionStore {
  let definitions: PipelineDefinitionStore | undefined;
  return () =>
    (definitions ??= createPipelineDefinitionStore(
      createDaemonPipelineDefinitionStoreEnvironment({
        dataRoot: options.dataRoot,
        bundledPipelinesDir: daemonBundledPipelinesDir(),
        lock: { ensurePrivateLockDirectorySync, withOwnerLockFileSync },
        flushDirectorySync,
        platform: options.platform,
      }),
    ));
}

export function storedScheduleDocumentKind(
  store: Pick<PipelineDefinitionStore, 'inspectStoredPipelineDocument'>,
  pipelineId: string,
): StoredScheduleDocumentKind {
  try {
    return store.inspectStoredPipelineDocument(pipelineId).kind;
  } catch {
    return 'unreadable';
  }
}

export interface StoredPipelinePathPort {
  readonly storedPipelinePath: PipelineDefinitionStore['getStoredPipelinePathWithSource'];
}

export function daemonUnattendedLaunchPorts(options: {
  readonly dataRoot: string;
  readonly platform: PlatformOperatingSystem;
  readonly definitions?: () => PipelineDefinitionStore;
  readonly resolveScope: FilesystemScopeResolver;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly userEnvironment: Pick<
    UserEnvironmentInjectorPort,
    'prime' | 'resolve'
  >;
  readonly loginEnvironment?: Pick<UserEnvironmentPort, 'snapshot' | 'ready'>;
  readonly holds: UnattendedRunHolds;
  readonly workEntries: DaemonWorkEntryList;
  readonly schedulePeers: UnattendedLaunchPorts['schedulePeers'];
  readonly pairedRefusal: UnattendedLaunchPorts['pairedRefusal'];
  readonly chatTurn: UnattendedLaunchPorts['chatTurn'];
}): UnattendedLaunchPorts & StoredPipelinePathPort {
  const { dataRoot } = options;
  const store =
    options.definitions ??
    daemonPipelineDefinitions({ dataRoot, platform: options.platform });
  const metadata = createDaemonPipelineLocalMetadataStore(dataRoot);
  const readLocalMetadata: UnattendedLaunchPorts['readLocalMetadata'] = () => {
    const file = metadata.read();
    return (pipelineId) =>
      file.unreadable
        ? 'unreadable'
        : file.entries[metadata.userPipelineKey(pipelineId)];
  };
  return {
    dataRoot,
    holds: options.holds,
    schedulePeers: options.schedulePeers,
    pairedRefusal: options.pairedRefusal,
    chatTurn: options.chatTurn,
    hasStoredUserPipeline: (pipelineId) =>
      store().readStoredPipelineRevision(pipelineId)?.source === 'user',
    storedPipelinePath: (pipelineId) => {
      store().getStoredPipelineBySource('user', pipelineId, true);
      return store().getStoredPipelinePathWithSource(pipelineId);
    },
    userPipeline: (pipelineId) => {
      const read = store().getStoredPipelineBySource('user', pipelineId);
      return read.success && read.data
        ? { content: read.data.content, info: read.data.info }
        : null;
    },
    readLocalMetadata,
    localMetadata: (pipelineId) => readLocalMetadata()(pipelineId),
    pipelineEnvironment: async (workspaceId, signal, onRefused) => {
      try {
        await options.userEnvironment.prime(signal);
        const resolved = options.userEnvironment.resolve({
          runtime: 'pipeline',
          ...(workspaceId !== undefined && { workspaceId }),
        });
        const secrets = Object.keys(resolved.secretApplied).length;
        if (secrets === 0) return { ...resolved.publicApplied };
        onRefused?.(
          secrets > EXECUTION_SECRET_BINDINGS_MAX
            ? TOO_MANY_SECRETS_MESSAGE
            : SECRET_NEEDS_APP_MESSAGE,
        );
        return null;
      } catch (error) {
        signal.throwIfAborted();
        onRefused?.(
          error instanceof UserEnvironmentNotReadyError &&
            error.reason === 'stale'
            ? error.message
            : ENVIRONMENT_UNREADABLE_MESSAGE,
        );
        return null;
      }
    },
    task: async (workspaceId, savedWorktreeId) => {
      try {
        const worktreeId = worktreeIdForSavedReference(
          workspaceId,
          savedWorktreeId,
        );
        const scope = { workspaceId, worktreeId };
        const catalog = await readFilesystemScope(
          scope,
          await options.resolveScope(scope, 'roots'),
          'roots',
        );
        const config = await workspaceManifest(dataRoot, workspaceId);
        if (!config) return null;
        if (
          catalog.byId.get(COWORK_WORKSPACE_FILE_ROOT_ID)?.kind === 'standalone'
        )
          return await coworkTask(
            dataRoot,
            scope,
            catalog,
            config,
            options.workEntries,
          );
        const cwd = await pipelineWorktreeRoot(catalog);
        const owner = workspaceRunOwner(config);
        return owner === null ? null : { worktreeId, cwd, owner };
      } catch (error) {
        if (
          error instanceof CanopyOperationError &&
          error.payload.kind === 'not_found' &&
          member(await workspaceManifest(dataRoot, workspaceId), 'type') ===
            'cowork'
        )
          return 'missing';
        return null;
      }
    },
    bundledActionsDir: async () => {
      const bundled = daemonBundledActionsDir();
      try {
        if ((await stat(bundled)).isDirectory()) return bundled;
      } catch {}
      const empty = join(
        dataRoot,
        'automation-unattended',
        'no-bundled-actions',
      );
      await mkdir(empty, { recursive: true, mode: 0o700 });
      return empty;
    },
    processEnvironment: async (signal) => {
      const environment: Record<string, string> = {};
      for (const [key, value] of Object.entries(
        stripAmbientGitHubTokens(options.environment),
      ))
        if (typeof value === 'string') environment[key] = value;
      if (options.platform !== 'darwin') return environment;
      const login = await waitForPosixUserEnvironment(
        options.loginEnvironment,
        signal,
      );
      if (!login || login.path.length === 0) return environment;
      const withLoginPath = { ...environment, PATH: login.path.join(':') };
      return WorkerPipelineEnvironmentSchema.safeParse(withLoginPath).success
        ? withLoginPath
        : environment;
    },
  };
}
