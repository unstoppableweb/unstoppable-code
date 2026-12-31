import 'server-only';
import {
  PRISMA_CLOUD_RUN_ISOLATED_JOB_PORTS,
  cloudRunIsolatedJobAnswers,
  cloudRunIsolatedJobsLaunch,
  type CloudRunIsolatedJobPorts,
} from './cloud-run-isolated-jobs';
import { createHash } from 'node:crypto';
import {
  WorkerPipelineExecutionStartParamsSchema,
  type ExecutionSecretBinding,
  type WorkerPipelineExecutionStartParams,
  type WorkerPipelineExecutionView,
  isWorkerPipelineOwnerAction,
  WORKER_PIPELINE_DETAIL_ITEMS_MAX,
  type WorkerPipelineHostRequest,
  type WorkerPipelineHostResult,
} from '@canopy/protocol/canopy-core';
import { parsePipelineText } from '@canopy/pipeline-interop';
import { hasCloudModelSteps } from '@canopy/pipeline-interop/cloud-model-preflight';
import {
  cloudRunModelRegistry,
  type CloudRunModelRegistry,
} from '@canopy/pipeline-interop/cloud-model-registry';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import { CloudRunnerActivationSchema } from '@canopy/protocol/pipeline-relay';
import { loggerFor } from '@/lib/logger';
import { CloudRunnerCallError } from './cloud-runner-binding';
import { cloudRunInitiation } from './cloud-run-agent-chat';
import {
  openCloudRunnerClient,
  type CloudRunnerAttachment,
  type CloudRunnerClient,
} from './cloud-runner-client';
import {
  issueRunnerCredential,
  type PipelineRelayConfig,
} from './cloud-runner-credentials';
import { registerCloudRunRunner } from './cloud-runner-registry';
import {
  cloudRunChildTranscripts,
  WEB_CORE_CLOUD_RUN_EVENT_LOG,
  ingestCloudRunEvents,
  type CloudRunEventLog,
} from './cloud-runner-events';
import {
  cloudRunChildSavesSettled,
  cloudRunChildrenHeld,
} from './cloud-run-children';
import {
  cloudRunPrecommitAnswers,
  cloudRunPrecommitHookEvent,
} from './cloud-run-precommit';
import type { CloudHooks } from './cloud-hooks';
import type { CloudRunLocation } from './cloud-run-location';
import { prisma } from '@/lib/prisma';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  CLOUD_HOST_ACTIONS,
  followCloudHostRequests,
  settleCloudHostRequest,
  type CloudHostAction,
} from './cloud-runner-host-requests';
import {
  cloudRunHostStepActions,
  type CloudRunChatHostPorts,
} from './cloud-run-chat-host-actions';
import {
  cloudRunCheckpointing,
  cloudRunPersonSession,
} from './cloud-run-delegated-children';
import { isCloudRunChild } from './cloud-run-children';
import {
  cloudRunChildCapabilityAnswer,
  onceCloudRunChildCapabilities,
  recordedCloudRunChildScope,
  type CloudRunChildCapabilityPorts,
} from './cloud-run-child-capabilities';
import { cloudRunModelScopeOf } from './cloud-run-child-models';
import { cloudHostRequestKey } from './cloud-run-host-actions';
import { PRISMA_CLOUD_RUN_CHAT_HOST_PORTS } from './cloud-run-chat-host-ports';
import {
  PRISMA_CLOUD_RUN_OWNER_ANSWER_SOURCES,
  cloudRunSupervisorOwnerAnswers,
  type CloudRunOwnerAnswerSources,
} from './cloud-run-supervisor-owner';
import type { CloudOwnerAnswers } from './cloud-run-plans';
import {
  CloudRunPipelineDataCorruptError,
  cloudRunPipelineDataOf,
  restoreCloudRunPipelineData,
  saveCloudRunPipelineData,
  type CloudRunPipelineDataDeps,
  type CloudRunPipelineDataRunner,
} from './cloud-run-pipeline-data';
import {
  cloudRunTranscriptSteps,
  saveCloudRunTranscripts,
  type CloudRunTranscriptRunner,
} from './cloud-run-transcripts';
import {
  CloudRunCapabilitiesMissingError,
  PRISMA_CLOUD_RUN_CAPABILITY_STORE,
  cloudRunCapabilityLaunch,
  deliverCloudRunCapabilities,
  type CloudRunCapabilities,
  type CloudRunCapabilityStore,
} from './cloud-run-capabilities';
import type { CloudRunnerStreamHandle } from './cloud-runner-binding';
import {
  CloudRunSecretsError,
  cloudRunSecretNotGranted,
  resolveCloudRunSecrets,
  stageCloudRunSecrets,
  type ResolveCloudRunSecretsInput,
  type StageCloudRunSecretsInput,
} from './cloud-run-secrets';
import {
  createCloudRunRedactionGuard,
  type CloudRunRedactionGuard,
} from './cloud-run-redaction';
import {
  CloudRunStagingSupersededError,
  PRISMA_CLOUD_RUN_STAGING_STORE,
  unservedCloudRunSecretIntegration,
  type CloudRunIncarnationStaging,
  type CloudRunStagingStore,
} from './cloud-run-supervisor-staging';
import {
  mintCloudRunAiCreditsSession,
  type CloudRunAiCreditsSession,
} from './cloud-run-model-routes';
import {
  CloudRunStartParamsSchema,
  cloudRunLaunchEvent,
  type CloudRunStartParams,
} from './cloud-run-service';
import { WEB_CORE_CLOUD_RUN_LEASE_TERMS } from './cloud-run-placement';
import {
  getWebCoreDelegation,
  getWebCoreOperation,
  latestWebCoreExecutionCheckpoint,
  webCoreRunLastEventSequence,
  type WebCoreExecutionCheckpointRecord,
  type WebCoreLeaseFence,
  type WebCoreOperationView,
} from './run-records';
import {
  cloudRunHandoffRunner,
  exportCloudRunHandoff,
  importCloudRunHandoff,
  type CloudRunHandoffRunner,
} from './cloud-run-handoff';
import { storeCloudRunCheckpoint } from './cloud-run-storage';
import {
  CLOUD_RUN_PARKED_WAIT_KEYS_MAX,
  type CloudRunCarriedAnswers,
  type CloudRunResumeRequest,
} from './cloud-run-supervision-store';
import { readPrivateObject } from '@/lib/uploads/private-object-storage';
import { GitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import { openGitHubUserClient } from '@/lib/github/user-client';
import { getUserCommitIdentity } from '@/lib/github/user-repositories';
import {
  cloudRunDelegationId,
  cloudRunLeaseFence,
} from './cloud-run-supervisor-records';
import type { CloudRunActionOutcome } from './cloud-run-supervision';
import {
  CLOUD_RUN_HEARTBEAT_TIMEOUT_MS,
  CLOUD_RUN_TELEMETRY_EVENTS,
  cloudRunLogFields,
  withCloudRunId,
  type CloudRunRunnerHeartbeat,
} from './cloud-run-telemetry';
import type {
  CloudRunIncarnationRef,
  CloudRunSupervisorRunner,
} from './cloud-run-supervisor';

const log = withCloudRunId(loggerFor('cloud-run-supervisor'));

export const CLOUD_RUN_INGEST_DRAIN_MS = 10_000;

export const CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS = 60_000;
export const CLOUD_RUN_ROLLOVER_DRAIN_MS = 40 * 60_000;

export interface CloudRunHandoffStore {
  latest(operationId: string): Promise<WebCoreExecutionCheckpointRecord | null>;
  read(checkpoint: WebCoreExecutionCheckpointRecord): Promise<Uint8Array>;
  store(input: {
    readonly operationId: string;
    readonly fence: WebCoreLeaseFence;
    readonly sourceRuntime: string;
    readonly reason: string;
    readonly bytes: Uint8Array;
    readonly guard: CloudRunRedactionGuard;
  }): Promise<void>;
}

export const WEB_CORE_CLOUD_RUN_HANDOFF_STORE: CloudRunHandoffStore = {
  latest: latestWebCoreExecutionCheckpoint,
  read: async (checkpoint) => readPrivateObject(checkpoint.objectKey),
  store: async (input) => {
    const eventSequence = await webCoreRunLastEventSequence(input.operationId);
    await storeCloudRunCheckpoint(
      input.fence,
      input.sourceRuntime,
      { eventSequence, reason: input.reason, bytes: input.bytes },
      { guard: input.guard },
    );
  },
};

const PERSON = /^user:([0-9a-f-]{36})$/i;

export interface CloudRunSupervisorRunnerDeps {
  readonly relay: () => PipelineRelayConfig | null;
  readonly now: () => Date;
  readonly envPrefix: string;
  readonly secrets: Pick<
    ResolveCloudRunSecretsInput,
    'environments' | 'integrations' | 'jiraOffered' | 'issueTrackerKeys'
  > &
    Pick<StageCloudRunSecretsInput, 'audit'>;
  readonly run?: (operationId: string) => Promise<WebCoreOperationView | null>;
  readonly leaseExpiry?: (ref: CloudRunIncarnationRef) => Promise<Date | null>;
  readonly issueCredential?: typeof issueRunnerCredential;
  readonly resolveSecrets?: typeof resolveCloudRunSecrets;
  readonly stageSecrets?: typeof stageCloudRunSecrets;
  readonly aiCredits?: typeof mintCloudRunAiCreditsSession;
  readonly openClient?: typeof openCloudRunnerClient;
  readonly ingest?: typeof ingestCloudRunEvents;
  readonly children?: NonNullable<
    Parameters<typeof ingestCloudRunEvents>[0]['children']
  >;
  readonly eventLog?: Pick<CloudRunEventLog, 'append'>;
  readonly worktreeLayout?: (
    location: Extract<CloudRunLocation, { kind: 'worktree' }>,
  ) => Promise<CloudRunWorktreeLayout | null>;
  readonly commitIdentity?: (
    userId: number,
  ) => Promise<CloudRunCommitIdentity | null>;
  readonly handoff?: CloudRunHandoffStore;
  readonly resumes?: {
    pending(operationId: string): Promise<CloudRunResumeRequest | null>;
    carried?(operationId: string): Promise<CloudRunCarriedAnswers | null>;
  };
  readonly handoffRunner?: (client: CloudRunnerClient) => CloudRunHandoffRunner;
  readonly delay?: (ms: number) => Promise<void>;
  readonly followHostRequests?: typeof followCloudHostRequests;
  readonly staging?: CloudRunStagingStore;
  readonly owner?: CloudRunOwnerAnswerSources;
  readonly host?: CloudRunChatHostPorts;
  readonly capabilities?: CloudRunCapabilityStore;
  readonly deliverCapabilities?: typeof deliverCloudRunCapabilities;
  readonly childCapabilities?: {
    readonly childOf?: CloudRunChildCapabilityPorts['childOf'];
    readonly resolve?: (
      run: WebCoreOperationView,
      document: string,
    ) => Promise<CloudRunCapabilities | null>;
    readonly applyModels?: (
      run: WebCoreOperationView,
      document: string,
      choices: Parameters<CloudRunChildCapabilityPorts['applyModels']>[1],
    ) => Promise<string | null>;
    readonly once?: CloudRunChildCapabilityPorts['once'];
  };
  readonly pipelineData?: CloudRunPipelineDataDeps;
  readonly transcripts?: {
    readonly save: typeof saveCloudRunTranscripts;
  };
  readonly childrenHeld?: typeof cloudRunChildrenHeld;
  readonly hooks?: Pick<CloudHooks, 'enqueue' | 'dispatchEvents'>;
  readonly isolatedJobs?: CloudRunIsolatedJobPorts;
}

interface Kept {
  readonly credentialId: string;
  readonly bindings: readonly ExecutionSecretBinding[];
  readonly env: Readonly<Record<string, string>>;
  readonly guard: CloudRunRedactionGuard;
  readonly guardValues: readonly string[];
  readonly aiCredits: boolean | null;
}

interface Incarnation {
  readonly ref: CloudRunIncarnationRef;
  kept: Kept | null;
  activation: string | null;
  restoring: Promise<void> | null;
  unguarded: boolean;
  imported: boolean;
  capabilitiesSent: boolean;
  resumeReasonIds: readonly string[] | null;
  dataRestored: boolean;
  owner: Promise<CloudOwnerAnswers> | null;
  client: CloudRunnerClient | null;
  unregister: (() => void) | null;
  attachment: CloudRunnerAttachment | null;
  hostRequests: CloudRunnerStreamHandle | null;
  waits: Map<
    string,
    {
      readonly jobId: string;
      readonly stepId: string;
      readonly key: string;
      bound: boolean;
    }
  >;
  ingest: AbortController | null;
  checkpointing: boolean;
  deliveries: Promise<void>;
  ingested: Promise<void> | null;
  lease: { leaseEpoch: number; expiresAt: number } | null;
  telemetry: {
    launched: boolean;
    lastRecordedAt: number | null;
    eventsRecorded: number;
    eventLagMsMax: number;
  };
}

export interface CloudRunWorktreeLayout {
  readonly repositories: readonly {
    readonly mountPath: string;
    readonly baseBranch: string;
  }[];
}

async function prismaWorktreeLayout(
  location: Extract<CloudRunLocation, { kind: 'worktree' }>,
): Promise<CloudRunWorktreeLayout | null> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { externalId: location.worktreeId.toLowerCase() },
    select: {
      purgedAt: true,
      cloudWorkspace: { select: { externalId: true } },
      repositories: {
        select: {
          mountPath: true,
          ordinal: true,
          baseBranch: true,
          cloudWorkspaceRepository: {
            select: { subdirectoryName: true, ordinal: true },
          },
        },
      },
    },
  });
  if (
    row === null ||
    row.purgedAt !== null ||
    row.cloudWorkspace.externalId !== location.projectId
  )
    return null;
  const ordered = [...row.repositories].sort(
    (a, b) =>
      (a.ordinal ?? a.cloudWorkspaceRepository.ordinal) -
      (b.ordinal ?? b.cloudWorkspaceRepository.ordinal),
  );
  return {
    repositories: ordered.map((repository) => ({
      mountPath:
        repository.mountPath ??
        repository.cloudWorkspaceRepository.subdirectoryName,
      baseBranch: repository.baseBranch,
    })),
  };
}

export interface CloudRunCommitIdentity {
  readonly name: string;
  readonly email: string;
}

export async function githubCommitIdentity(
  userId: number,
): Promise<CloudRunCommitIdentity | null> {
  try {
    const { client } = await openGitHubUserClient(userId);
    return await getUserCommitIdentity(client);
  } catch (error) {
    if (
      error instanceof GitHubCloudConnectionError &&
      (error.code === 'github-cloud-disconnected' ||
        error.code === 'github-cloud-needs-reauth')
    )
      return null;
    throw error;
  }
}

export function cloudRunCommitIdentityEnv(
  identity: CloudRunCommitIdentity,
): Record<string, string> {
  return {
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };
}

export function cloudRunWorktreeRepositorySteps(
  envPrefix: string,
  layout: CloudRunWorktreeLayout | null,
): { readonly brokered: boolean; readonly env: Record<string, string> } {
  const [root, ...children] = layout?.repositories ?? [];
  if (root === undefined) return { brokered: false, env: {} };
  const childIds = children.map((child) => {
    const prefix = `${root.mountPath}/repos/`;
    const id = child.mountPath.startsWith(prefix)
      ? child.mountPath.slice(prefix.length)
      : '';
    return id !== '' && !id.includes('/') ? id : null;
  });
  if (childIds.some((id) => id === null)) return { brokered: false, env: {} };
  const branch = (value: string): string | null =>
    value.trim() === '' ? null : value.trim();
  const rootBranch = branch(root.baseBranch);
  if (children.length === 0)
    return {
      brokered: true,
      env:
        rootBranch === null ? {} : { [`${envPrefix}_BASE_BRANCH`]: rootBranch },
    };
  const byRepo: Record<string, string> = {};
  if (rootBranch !== null) byRepo[WORKSPACE_ROOT_REPO_ID] = rootBranch;
  children.forEach((child, index) => {
    const id = childIds[index];
    const childBranch = branch(child.baseBranch);
    if (id !== null && id !== undefined && childBranch !== null)
      byRepo[id] = childBranch;
  });
  return {
    brokered: true,
    env:
      Object.keys(byRepo).length === 0
        ? {}
        : { [`${envPrefix}_BASE_BRANCH_BY_REPO`]: JSON.stringify(byRepo) },
  };
}

function startOf(run: WebCoreOperationView): CloudRunStartParams | null {
  const parsed = CloudRunStartParamsSchema.safeParse(run.startParams);
  return parsed.success ? parsed.data : null;
}

export async function cloudRunModelCatalog(
  run: WebCoreOperationView,
  start: CloudRunStartParams,
  sources: Pick<CloudRunOwnerAnswerSources, 'models' | 'userOf'>,
): Promise<CloudRunModelRegistry | null> {
  const person = PERSON.exec(run.initiatorId ?? '')?.[1]?.toLowerCase();
  const owner = parseWorkspaceContext(start.owner);
  if (person === undefined || owner === null) return null;
  let pipeline: ReturnType<typeof parsePipelineText> | null = null;
  try {
    pipeline = parsePipelineText(start.document);
  } catch {}
  try {
    const user = await sources.userOf(person);
    if (user === null) return null;
    const check = await sources.models(user.id, owner);
    return cloudRunModelRegistry(check.context, check.details, pipeline);
  } catch (error) {
    if (
      pipeline !== null &&
      (hasCloudModelSteps(pipeline) || hasChildPipelineSteps(pipeline))
    )
      throw error;
    return null;
  }
}

function hasChildPipelineSteps(
  pipeline: ReturnType<typeof parsePipelineText>,
): boolean {
  return Object.values(pipeline.jobs).some(
    (job) =>
      Array.isArray(job.steps) &&
      job.steps.some(
        (step) =>
          typeof step.uses === 'string' &&
          /^builtin\/(?:\.\/)?run-pipeline$/.test(step.uses.trim()),
      ),
  );
}

export function cloudRunPortableStart(
  run: WebCoreOperationView,
  start: CloudRunStartParams,
  staged: {
    readonly bindings: readonly ExecutionSecretBinding[];
    readonly env: Readonly<Record<string, string>>;
  },
  brokered = false,
  modelCatalog: CloudRunModelRegistry | null = null,
): WorkerPipelineExecutionStartParams | null {
  if (run.definition === null) return null;
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(JSON.stringify(parsePipelineText(start.document)));
  } catch {
    return null;
  }
  const initiation = cloudRunInitiation(start);
  const params = WorkerPipelineExecutionStartParamsSchema.safeParse({
    executionId: run.record.operationId,
    pipelineId: start.definitionId,
    definitionSource: start.source,
    runScope: start.runScope,
    workspaceId:
      start.location?.kind === 'worktree' ? start.location.projectId : null,
    worktreeId:
      start.location?.kind === 'worktree' ? start.location.worktreeId : null,
    owner: start.owner,
    initiationSource: initiation.source,
    ...(staged.bindings.length === 0 ? {} : { secrets: staged.bindings }),
    portableLaunch: {
      definition: {
        pin: {
          contentHash: run.definition.contentHash,
          packageDigest: run.definition.packageDigest,
        },
        snapshot,
      },
      inputs: start.inputs,
      ...cloudRunLaunchEvent(start),
      ...(brokered && start.runScope !== 'global'
        ? { repositoryActions: 'brokered' as const }
        : {}),
      ...cloudRunIsolatedJobsLaunch(start),
      ownerBound: true,
      ...(modelCatalog === null ? {} : { modelCatalog }),
      ...cloudRunCapabilityLaunch(start.capabilities),
      initiator: initiation.initiator,
      ...(start.agentOrigin === undefined
        ? {}
        : { agentOrigin: start.agentOrigin }),
      env: staged.env,
      delegationLease: { leaseTtlMs: WEB_CORE_CLOUD_RUN_LEASE_TERMS.ttlMs },
    },
  });
  return params.success ? params.data : null;
}

function capabilitiesRefused(error: unknown): boolean {
  return (
    error instanceof CloudRunnerCallError &&
    error.payload.code === 'worker.pipeline.capabilitiesRefused'
  );
}

function hostStepErrorOf(
  error: unknown,
  guard: CloudRunRedactionGuard | null,
): Record<string, unknown> {
  if (!(error instanceof Error)) return { name: typeof error };
  const frames = (error.stack ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('at '))
    .slice(0, 3)
    .map((line) => line.slice(0, 200));
  return {
    name: error.name,
    ...(guard !== null && !guard.carriesSecret(error.message)
      ? { message: error.message.slice(0, 300) }
      : {}),
    frames,
  };
}

function errorCodeOf(error: unknown): string {
  if (error instanceof CloudRunnerCallError)
    return error.payload.code ?? error.payload.kind;
  return error instanceof Error ? error.name : 'unknown';
}

function handoffBusy(error: unknown): boolean {
  return (
    error instanceof CloudRunnerCallError &&
    error.payload.code === 'worker.pipeline.handoffBusy'
  );
}

function startSourceOf(
  source: CloudRunResumeRequest['initiationSource'],
): 'user' | 'automation' {
  return source === 'automation' ? 'automation' : 'user';
}

function pipelineDataBusy(error: unknown): boolean {
  return (
    error instanceof CloudRunnerCallError &&
    error.payload.code === 'worker.pipeline.dataBusy'
  );
}

function startFailed(error: unknown): boolean {
  return (
    error instanceof CloudRunnerCallError &&
    error.payload.code === 'worker.pipeline.startFailed'
  );
}

export const CLOUD_RUN_HANDOFF_BUSY_WAIT_MS = 2_000;
export const CLOUD_RUN_HANDOFF_BUSY_TRIES = 15;

function outcomeOf(error: unknown): CloudRunActionOutcome {
  if (
    error instanceof CloudRunCapabilitiesMissingError ||
    error instanceof CloudRunPipelineDataCorruptError ||
    error instanceof RangeError
  )
    return { ok: false, error: 'refused', message: error.message };
  if (error instanceof CloudRunnerCallError) {
    const retry = error.payload.retry?.kind ?? 'never';
    const message = `The runner answered ${error.payload.code ?? error.payload.kind}.`;
    if (error.payload.kind === 'unavailable' || retry !== 'never')
      return { ok: false, error: 'transient', message };
    return { ok: false, error: 'refused', message };
  }
  return {
    ok: false,
    error: 'transient',
    message: error instanceof Error ? error.message.slice(0, 256) : 'Failed.',
  };
}

function settledWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const settle = (): void => {
      clearTimeout(timer);
      resolve();
    };
    promise.then(settle, settle);
  });
}

export function withLeaseEnd(
  activation: string,
  leaseExpiresAt: Date | null,
): string {
  if (leaseExpiresAt === null) return activation;
  const parsed = CloudRunnerActivationSchema.safeParse(JSON.parse(activation));
  if (!parsed.success) return activation;
  return JSON.stringify({
    ...parsed.data,
    leaseExpiresAt: leaseExpiresAt.toISOString(),
  });
}

export async function persistedLeaseExpiry(
  ref: CloudRunIncarnationRef,
): Promise<Date | null> {
  const delegation = await getWebCoreDelegation(
    cloudRunDelegationId(ref.operationId),
  );
  if (delegation === null) throw new Error('The run has no delegation.');
  const lease = delegation.lease.record;
  if ((lease.leaseEpoch ?? 1) !== ref.incarnation)
    throw new Error("The incarnation's lease epoch was replaced.");
  return lease.expiresAt === null || lease.expiresAt === undefined
    ? null
    : new Date(lease.expiresAt);
}

export class CloudRunRunnerTimeoutError extends Error {
  readonly name = 'CloudRunRunnerTimeoutError';
}

export function withTimeout<T>(
  ms: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new CloudRunRunnerTimeoutError('The runner did not answer.'));
    }, ms);
  });
  deadline.catch(() => undefined);
  let call: Promise<T>;
  try {
    call = run(controller.signal);
  } catch (error) {
    clearTimeout(timer);
    return Promise.reject(error);
  }
  call.catch(() => undefined);
  return Promise.race([call, deadline]).finally(() => clearTimeout(timer));
}

export interface CloudRunSupervisorRunnerPort extends CloudRunSupervisorRunner {
  activation(ref: CloudRunIncarnationRef): Promise<string>;
  reportLease(
    ref: CloudRunIncarnationRef,
    lease: { readonly leaseEpoch: number; readonly expiresAt: Date },
  ): void;
  holds(operationId: string): boolean;
  guarded(ref: CloudRunIncarnationRef): Promise<boolean>;
  closeAll(): void;
  heartbeats(): Promise<CloudRunRunnerHeartbeat[]>;
}

const CLOUD_RUN_RESUMED_REASON_KINDS: ReadonlySet<string> = new Set([
  'host_rollover',
  'app_shutdown',
  'owner_lost',
  'core_lost',
  'provider_temporarily_unavailable',
]);

const CLOUD_RUN_HOST_STEP_ACTIONS: ReadonlySet<string> = new Set([
  'create-worktree',
  'move-to-group',
  'create-project-entry',
  'send-agent-message',
  'wait-for-agent-reply',
  'github-publish-review',
  'run-pipeline',
]);

function hostRequestCarriesSecret(
  guard: CloudRunRedactionGuard,
  request: WorkerPipelineHostRequest['request'],
): boolean {
  if (
    request.action !== 'send-agent-message' ||
    request.attachmentFiles === undefined
  )
    return guard.carriesSecret(request);
  const { attachmentFiles, ...rest } = request;
  return (
    guard.carriesSecret(rest) ||
    attachmentFiles.some(
      (file) =>
        guard.carriesSecret({ ...file, data: '' }) ||
        guard.bytesCarrySecret(Buffer.from(file.data, 'base64')),
    )
  );
}

export function cloudRunOnlyWaits(
  detail:
    | {
        readonly jobs: readonly {
          readonly jobId: string;
          readonly variants: readonly {
            readonly jobId: string;
            readonly steps: readonly Pick<
              NonNullable<
                WorkerPipelineExecutionView['detail']
              >['jobs'][number]['variants'][number]['steps'][number],
              'stepId' | 'status' | 'childExecutionId'
            >[];
          }[];
        }[];
      }
    | undefined,
  waits: readonly { readonly jobId: string; readonly stepId: string }[],
): boolean {
  if (detail === undefined) return false;
  if (
    detail.jobs.length >= WORKER_PIPELINE_DETAIL_ITEMS_MAX ||
    detail.jobs.some(
      (job) =>
        job.variants.length >= WORKER_PIPELINE_DETAIL_ITEMS_MAX ||
        job.variants.some(
          (variant) => variant.steps.length >= WORKER_PIPELINE_DETAIL_ITEMS_MAX,
        ),
    )
  )
    return false;
  let running = 0;
  for (const job of detail.jobs)
    for (const variant of job.variants)
      for (const step of variant.steps) {
        if (step.status === 'waiting_for_capacity') return false;
        if (step.status !== 'running') continue;
        if (step.childExecutionId !== null) return false;
        const waiting = waits.some(
          (wait) =>
            wait.stepId === step.stepId &&
            (wait.jobId === variant.jobId || wait.jobId === job.jobId),
        );
        if (!waiting) return false;
        running += 1;
      }
  return running > 0;
}

function pipelineNameOf(document: string): string | null {
  try {
    const { name } = parsePipelineText(document);
    return typeof name === 'string' && name.trim().length > 0 ? name : null;
  } catch {
    return null;
  }
}

const HOST_STEP_UNGUARDED =
  "The cloud couldn't check this step for the run's secret values, so it didn't run.";
const HOST_STEP_CARRIES_SECRET =
  "This step's inputs carry a secret value of the run, so it didn't run.";
const HOST_STEP_ERROR = 'cloud_run_supervisor.host_step_error';

function resumeRequestId(ref: CloudRunIncarnationRef): string {
  return `resume:${ref.operationId}:${ref.incarnation}`;
}

export function createCloudRunSupervisorRunner(
  deps: CloudRunSupervisorRunnerDeps,
): CloudRunSupervisorRunnerPort {
  const readRun = deps.run ?? getWebCoreOperation;
  const hooks = deps.hooks;
  const leaseExpiry = deps.leaseExpiry ?? persistedLeaseExpiry;
  const mintAiCredits = deps.aiCredits ?? mintCloudRunAiCreditsSession;
  const issueCredential = deps.issueCredential ?? issueRunnerCredential;
  const resolveSecrets = deps.resolveSecrets ?? resolveCloudRunSecrets;
  const stageSecrets = deps.stageSecrets ?? stageCloudRunSecrets;
  const openClient = deps.openClient ?? openCloudRunnerClient;
  const ingest = deps.ingest ?? ingestCloudRunEvents;
  const eventLog = deps.eventLog ?? WEB_CORE_CLOUD_RUN_EVENT_LOG;
  const worktreeLayout = deps.worktreeLayout ?? prismaWorktreeLayout;
  const commitIdentity = deps.commitIdentity ?? githubCommitIdentity;
  const followHostRequests = deps.followHostRequests ?? followCloudHostRequests;
  const staging = deps.staging ?? PRISMA_CLOUD_RUN_STAGING_STORE;
  const ownerSources = deps.owner ?? PRISMA_CLOUD_RUN_OWNER_ANSWER_SOURCES;
  const hostPorts = deps.host ?? PRISMA_CLOUD_RUN_CHAT_HOST_PORTS;
  const capabilityStore =
    deps.capabilities ?? PRISMA_CLOUD_RUN_CAPABILITY_STORE;
  const deliverCapabilities =
    deps.deliverCapabilities ?? deliverCloudRunCapabilities;
  const saveTranscripts = deps.transcripts?.save ?? saveCloudRunTranscripts;
  const handoff = deps.handoff ?? WEB_CORE_CLOUD_RUN_HANDOFF_STORE;
  const handoffRunner = deps.handoffRunner ?? cloudRunHandoffRunner;
  const delay =
    deps.delay ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const incarnations = new Map<string, Incarnation>();
  const closed = new Set<string>();

  function entry(ref: CloudRunIncarnationRef): Incarnation | null {
    const found = incarnations.get(ref.incarnationId);
    if (found !== undefined) return found;
    if (closed.has(ref.incarnationId)) return null;
    const created: Incarnation = {
      ref,
      kept: null,
      activation: null,
      restoring: null,
      unguarded: false,
      imported: false,
      capabilitiesSent: false,
      resumeReasonIds: null,
      dataRestored: false,
      owner: null,
      client: null,
      unregister: null,
      attachment: null,
      hostRequests: null,
      waits: new Map(),
      ingest: null,
      checkpointing: false,
      deliveries: Promise.resolve(),
      ingested: null,
      lease: null,
      telemetry: {
        launched: false,
        lastRecordedAt: null,
        eventsRecorded: 0,
        eventLagMsMax: 0,
      },
    };
    incarnations.set(ref.incarnationId, created);
    return created;
  }

  function sendLease(incarnation: Incarnation): void {
    const binding = incarnation.client;
    const lease = incarnation.lease;
    if (binding === null || lease === null || binding.attached === null) return;
    void binding
      .bound()
      .then((bound) => bound.reportLease(lease))
      .catch(() => undefined);
  }

  function clientOf(incarnation: Incarnation): CloudRunnerClient | null {
    if (incarnation.client !== null && !incarnation.client.closed)
      return incarnation.client;
    const relay = deps.relay();
    if (relay === null) return null;
    incarnation.unregister?.();
    const client = openClient({
      fence: cloudRunLeaseFence(incarnation.ref),
      config: relay,
      onRefused: (reason) =>
        log.warn('cloud_run_supervisor.runner_refused', {
          operationId: incarnation.ref.operationId,
          incarnation: incarnation.ref.incarnation,
          reason,
        }),
    });
    incarnation.client = client;
    incarnation.attachment = null;
    incarnation.unregister = registerCloudRunRunner(
      incarnation.ref.operationId,
      client,
    );
    return client;
  }

  function adopt(
    incarnation: Incarnation,
    kept: CloudRunIncarnationStaging,
  ): void {
    incarnation.kept = {
      credentialId: kept.credentialId,
      bindings: kept.bindings,
      env: kept.env,
      guard: createCloudRunRedactionGuard(kept.guardValues),
      guardValues: kept.guardValues,
      aiCredits: kept.aiCredits ?? null,
    };
    incarnation.activation = kept.activation;
    incarnation.capabilitiesSent = true;
    incarnation.resumeReasonIds = kept.resumeReasonIds ?? null;
  }

  async function resumeReasonsOf(
    incarnation: Incarnation,
    client: CloudRunnerClient,
  ): Promise<readonly string[]> {
    if (incarnation.resumeReasonIds !== null)
      return incarnation.resumeReasonIds;
    const { ref } = incarnation;
    const view = await withTimeout(CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS, (signal) =>
      client.get(ref.operationId, signal, { detail: true }),
    );
    const reasonIds = (view.detail?.statusReasons ?? [])
      .filter((reason) => CLOUD_RUN_RESUMED_REASON_KINDS.has(reason.kind))
      .map((reason) => reason.id);
    const kept = await staging
      .keepResume(ref, reasonIds)
      .catch((): 'failed' => 'failed');
    if (kept === 'failed') {
      log.warn('cloud_run_supervisor.resume_not_kept', {
        operationId: ref.operationId,
        incarnation: ref.incarnation,
      });
      throw new Error("The resume's selection could not be kept.");
    }
    incarnation.resumeReasonIds = reasonIds;
    return reasonIds;
  }

  function ownerAnswersOf(
    incarnation: Incarnation,
  ): Promise<CloudOwnerAnswers> {
    incarnation.owner ??= (async () => {
      const run = await readRun(incarnation.ref.operationId);
      if (run === null) throw new Error('The run is gone.');
      await restore(incarnation);
      const kept = incarnation.kept;
      if (kept === null && !incarnation.unguarded)
        throw new Error('The incarnation staging could not be read yet.');
      const live = (): void => {
        if (incarnations.get(incarnation.ref.incarnationId) !== incarnation)
          throw new Error('The incarnation ended.');
      };
      const plans = ownerSources.plans;
      const precommit = cloudRunPrecommitAnswers({
        record:
          kept === null
            ? null
            : async (event) => {
                live();
                await eventLog.append(
                  cloudRunLeaseFence(incarnation.ref),
                  kept.credentialId,
                  [event],
                );
              },
        guard:
          kept === null ? null : createCloudRunRedactionGuard(kept.guardValues),
        ...(hooks === undefined
          ? {}
          : {
              fire: async ({ sourceEventId, repositories }) => {
                const event = cloudRunPrecommitHookEvent({
                  operationId: incarnation.ref.operationId,
                  start: startOf(run),
                  origin: run.record.origin,
                  sourceEventId,
                  repositories,
                });
                if (event === null) return;
                await hooks.enqueue(event);
                void hooks.dispatchEvents().catch((error: unknown) =>
                  log.warn('cloud_run_supervisor.precommit_hook_failed', {
                    operationId: incarnation.ref.operationId,
                    error:
                      error instanceof Error ? error.message : String(error),
                  }),
                );
              },
            }),
        now: deps.now,
      });
      const answers = await cloudRunSupervisorOwnerAnswers(
        {
          operationId: incarnation.ref.operationId,
          initiatorId: run.initiatorId,
          start: startOf(run),
          kept:
            kept === null
              ? null
              : { guardValues: kept.guardValues, aiCredits: kept.aiCredits },
        },
        {
          ...ownerSources,
          plans: {
            editable: (principalId, planId) =>
              plans.editable(principalId, planId),
            runPlan: (initiatorId, executionId) =>
              plans.runPlan(initiatorId, executionId),
            createRunPlan: async (initiatorId, executionId, content) => {
              live();
              return plans.createRunPlan(initiatorId, executionId, content);
            },
            revise: async (principalId, planId, change) => {
              live();
              return plans.revise(principalId, planId, change);
            },
          },
        },
      );
      const start = startOf(run);
      const childPorts = deps.childCapabilities;
      const childCapabilities = cloudRunChildCapabilityAnswer(
        {
          operationId: incarnation.ref.operationId,
          guard:
            kept === null
              ? null
              : createCloudRunRedactionGuard(kept.guardValues),
        },
        {
          childOf:
            childPorts?.childOf ??
            ((runId, executionId) => isCloudRunChild(runId, executionId)),
          resolve: async (document) => {
            if (childPorts?.resolve !== undefined)
              return childPorts.resolve(run, document);
            const person = await hostPorts.person(run.initiatorId);
            if (person === null || start === null)
              throw new Error("The run's person can't be checked right now.");
            const session = await cloudRunPersonSession(
              person,
              incarnation.ref.operationId,
            );
            if (session === null)
              throw new Error("The run's person can't be checked right now.");
            const { webCoreCloudRunService } =
              await import('./cloud-run-service');
            return webCoreCloudRunService.resolveChildCapabilities(session, {
              owner: start.owner,
              document,
            });
          },
          scopeOf: async (executionId) =>
            executionId === null
              ? start === null
                ? null
                : cloudRunModelScopeOf(start)
              : recordedCloudRunChildScope(
                  childPorts?.once ?? onceCloudRunChildCapabilities,
                  incarnation.ref.operationId,
                  executionId,
                ),
          applyModels: async (document, choices) => {
            if (childPorts?.applyModels !== undefined)
              return childPorts.applyModels(run, document, choices);
            const person = await hostPorts.person(run.initiatorId);
            if (person === null || start === null)
              throw new Error("The run's person can't be checked right now.");
            const session = await cloudRunPersonSession(
              person,
              incarnation.ref.operationId,
            );
            if (session === null)
              throw new Error("The run's person can't be checked right now.");
            const { webCoreCloudRunService } =
              await import('./cloud-run-service');
            return webCoreCloudRunService.childModels(session, {
              owner: start.owner,
              document,
              choices,
            });
          },
          once: childPorts?.once ?? onceCloudRunChildCapabilities,
          deliver: (capabilities) => {
            const delivery = incarnation.deliveries.then(async () => {
              const client = incarnation.client;
              if (client === null) throw new Error('No relay client.');
              await deliverCapabilities(
                {
                  importCapabilities: (chunk, key) =>
                    withTimeout(CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS, () =>
                      client.importCapabilities(chunk, key),
                    ),
                },
                capabilities,
                capabilityStore,
              );
            });
            incarnation.deliveries = delivery.catch(() => undefined);
            return delivery;
          },
        },
      );
      const isolated = cloudRunIsolatedJobAnswers(
        {
          executionId: incarnation.ref.operationId,
          fence: cloudRunLeaseFence(incarnation.ref),
          start,
          person: () => hostPorts.person(run.initiatorId),
        },
        deps.isolatedJobs ?? PRISMA_CLOUD_RUN_ISOLATED_JOB_PORTS,
      );
      return {
        ...answers,
        ...precommit,
        'owner.pipeline.childCapabilities': childCapabilities,
        ...isolated,
      };
    })().catch((error: unknown) => {
      incarnation.owner = null;
      throw error;
    });
    return incarnation.owner;
  }

  async function hostActionsOf(
    incarnation: Incarnation,
  ): Promise<Readonly<Record<string, CloudHostAction>>> {
    const run = await readRun(incarnation.ref.operationId);
    if (run === null) throw new Error('The run is gone.');
    const start = startOf(run);
    const initiation = cloudRunInitiation(start);
    return cloudRunHostStepActions(
      {
        executionId: incarnation.ref.operationId,
        owner: start?.owner ?? null,
        person: await hostPorts.person(run.initiatorId),
        pipelineId: start?.definitionId ?? null,
        pipelineName: start === null ? null : pipelineNameOf(start.document),
        ...(start?.agentOrigin === undefined
          ? {}
          : {
              agentOrigin: {
                projectId: start.agentOrigin.projectId,
                taskId: start.agentOrigin.worktreeId,
                chatId: start.agentOrigin.chatId,
              },
            }),
        automation: initiation.initiator.kind === 'automation',
      },
      hostPorts,
      {
        onWaitBound: (requestId) => {
          const tracked = incarnation.waits.get(requestId);
          if (tracked !== undefined) tracked.bound = true;
        },
        checkpointing: () => incarnation.checkpointing,
      },
    );
  }

  function reportHostStepError(
    incarnation: Incarnation,
    action: string,
    error: unknown,
  ): void {
    const { kept } = incarnation;
    log.warn(HOST_STEP_ERROR, {
      ...cloudRunLogFields(incarnation.ref),
      action,
      error: hostStepErrorOf(
        error,
        kept === null ? null : createCloudRunRedactionGuard(kept.guardValues),
      ),
    });
  }

  async function settleOwnerRequest(
    incarnation: Incarnation,
    request: WorkerPipelineHostRequest,
    signal?: AbortSignal,
  ): Promise<WorkerPipelineHostResult> {
    const { action } = request.request;
    const unexpected = (error: unknown): void =>
      reportHostStepError(incarnation, action, error);
    if (CLOUD_RUN_HOST_STEP_ACTIONS.has(action)) {
      let actions: Readonly<Record<string, CloudHostAction>>;
      try {
        await restore(incarnation);
        const { kept } = incarnation;
        if (kept === null)
          return {
            status: 'failure',
            failureReason: null,
            message: HOST_STEP_UNGUARDED,
            outputs: {},
          };
        if (
          hostRequestCarriesSecret(
            createCloudRunRedactionGuard(kept.guardValues),
            request.request,
          )
        )
          return {
            status: 'failure',
            failureReason: 'validation_failed',
            message: HOST_STEP_CARRIES_SECRET,
            outputs: {},
          };
        actions = await hostActionsOf(incarnation);
      } catch (error) {
        unexpected(error);
        return {
          status: 'failure',
          failureReason: null,
          message: 'The cloud could not run this workflow step.',
          outputs: {},
        };
      }
      if (action !== 'wait-for-agent-reply')
        return settleCloudHostRequest(request, actions, {}, signal, unexpected);
      const tracked = {
        jobId: request.jobId,
        stepId: request.stepId,
        key: cloudHostRequestKey(request.requestId),
        bound: false,
      };
      incarnation.waits.set(request.requestId, tracked);
      try {
        return await settleCloudHostRequest(
          request,
          actions,
          {},
          signal,
          unexpected,
        );
      } finally {
        if (incarnation.waits.get(request.requestId) === tracked)
          incarnation.waits.delete(request.requestId);
      }
    }
    if (!isWorkerPipelineOwnerAction(action))
      return settleCloudHostRequest(request, CLOUD_HOST_ACTIONS);
    let answers: CloudOwnerAnswers;
    try {
      answers = await ownerAnswersOf(incarnation);
    } catch (error) {
      unexpected(error);
      return {
        status: 'failure',
        failureReason: null,
        message: 'The cloud could not answer this workflow step.',
        outputs: {},
      };
    }
    return settleCloudHostRequest(
      request,
      CLOUD_HOST_ACTIONS,
      answers,
      signal,
      unexpected,
    );
  }

  function dataRunner(
    client: CloudRunnerClient,
    ref: CloudRunIncarnationRef,
  ): CloudRunPipelineDataRunner {
    return {
      fence: cloudRunLeaseFence(ref),
      importPipelineData: (params, key) =>
        withTimeout(CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS, () =>
          client.importPipelineData(params, key),
        ),
      exportPipelineData: (params, key) =>
        withTimeout(CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS, () =>
          client.exportPipelineData(params, key),
        ),
      checkpoint: (executionId, drainMs, key) =>
        withTimeout(drainMs + CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS, () =>
          client.checkpoint(executionId, drainMs, key),
        ),
    };
  }

  async function keepRunData(
    ref: CloudRunIncarnationRef,
    client: CloudRunnerClient,
    kept: Kept,
    reason: 'checkpoint' | 'run_end',
  ): Promise<void> {
    let view: WorkerPipelineExecutionView;
    try {
      view = await withTimeout(CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS, (signal) =>
        client.get(ref.operationId, signal, { detail: true }),
      );
    } catch (error) {
      log.warn('cloud_run_supervisor.run_data_not_kept', {
        operationId: ref.operationId,
        error: errorCodeOf(error),
      });
      return;
    }
    const run = await readRun(ref.operationId);
    const data = run === null ? null : cloudRunPipelineDataOf(run);
    if (data !== null)
      await saveCloudRunPipelineData(
        dataRunner(client, ref),
        data,
        { sourceRuntime: kept.credentialId, reason, guard: kept.guard },
        deps.pipelineData,
      ).catch((error: unknown) =>
        log.warn('cloud_run_supervisor.pipeline_data_not_kept', {
          operationId: ref.operationId,
          error: error instanceof Error ? error.name : 'unknown',
        }),
      );
    try {
      const steps =
        view.detail === undefined ? [] : cloudRunTranscriptSteps(view.detail);
      const transcripts: CloudRunTranscriptRunner = {
        fence: cloudRunLeaseFence(ref),
        exportTranscript: (params, key) =>
          withTimeout(CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS, () =>
            client.exportTranscript(params, key),
          ),
      };
      await saveTranscripts(
        transcripts,
        ref.operationId,
        steps,
        { sourceRuntime: kept.credentialId },
        { guard: kept.guard },
      );
    } catch (error) {
      log.warn('cloud_run_supervisor.transcripts_not_kept', {
        operationId: ref.operationId,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
    try {
      const keepChild = cloudRunChildTranscripts(
        client,
        kept.credentialId,
        kept.guard,
        saveTranscripts,
      );
      await cloudRunChildSavesSettled(ref.operationId);
      for (const child of await (deps.childrenHeld ?? cloudRunChildrenHeld)(
        ref.operationId,
      )) {
        try {
          const childView = await withTimeout(
            CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS,
            (signal) => client.get(child.executionId, signal, { detail: true }),
          );
          await keepChild(child.fence, child.executionId, childView);
        } catch (error) {
          log.warn('cloud_run_supervisor.child_transcripts_not_kept', {
            operationId: ref.operationId,
            childExecutionId: child.executionId,
            error: error instanceof Error ? error.name : 'unknown',
          });
        }
      }
    } catch (error) {
      log.warn('cloud_run_supervisor.child_transcripts_not_kept', {
        operationId: ref.operationId,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  function reportUnstaged(ref: CloudRunIncarnationRef, error: unknown): void {
    if (error instanceof CloudRunSecretsError)
      log.warn('cloud_run_supervisor.secrets_unstaged', {
        operationId: ref.operationId,
        code: error.code,
        ...(error.provider === undefined ? {} : { provider: error.provider }),
      });
  }

  function timedHandoff(client: CloudRunnerClient): CloudRunHandoffRunner {
    const calls = handoffRunner(client);
    return {
      exportHandoff: (params) =>
        withTimeout(CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS, () =>
          calls.exportHandoff(params),
        ),
      importHandoff: (params) =>
        withTimeout(CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS, () =>
          calls.importHandoff(params),
        ),
    };
  }

  function restore(incarnation: Incarnation): Promise<void> {
    if (incarnation.kept !== null || incarnation.unguarded)
      return Promise.resolve();
    incarnation.restoring ??= staging
      .load(incarnation.ref)
      .then((kept) => {
        if (kept === null) {
          incarnation.unguarded = true;
          return;
        }
        adopt(incarnation, kept);
      })
      .catch(() => {
        incarnation.restoring = null;
      });
    return incarnation.restoring;
  }

  function onAttached(
    incarnation: Incarnation,
    client: CloudRunnerClient,
  ): void {
    const attached = client.attached;
    if (attached === null) return;
    if (incarnation.attachment === attached) return;
    incarnation.attachment = attached;
    log.info(CLOUD_RUN_TELEMETRY_EVENTS.runnerAttached, {
      ...cloudRunLogFields(incarnation.ref),
      credentialId: attached.credentialId,
    });
    sendLease(incarnation);
    incarnation.hostRequests?.close();
    incarnation.hostRequests = null;
    void followHostRequests({
      client,
      settle: (request, signal) =>
        settleOwnerRequest(incarnation, request, signal),
      onError: (error) =>
        log.warn('cloud_run_supervisor.host_request_failed', {
          operationId: incarnation.ref.operationId,
          error: errorCodeOf(error),
        }),
    })
      .then((handle) => {
        incarnation.hostRequests = handle;
      })
      .catch(() => {
        if (incarnation.attachment === attached) incarnation.attachment = null;
      });
  }

  function startIngest(
    incarnation: Incarnation,
    client: CloudRunnerClient,
  ): void {
    const kept = incarnation.kept;
    if (incarnation.ingest !== null || kept === null) return;
    const controller = new AbortController();
    incarnation.ingest = controller;
    incarnation.telemetry.launched = true;
    incarnation.ingested = ingest({
      client,
      executionId: incarnation.ref.operationId,
      sourceRuntime: kept.credentialId,
      guard: kept.guard,
      signal: controller.signal,
      now: deps.now,
      onRecorded: ({ items, lagMs }) => {
        const { telemetry } = incarnation;
        telemetry.lastRecordedAt = deps.now().getTime();
        telemetry.eventsRecorded += items;
        telemetry.eventLagMsMax = Math.max(telemetry.eventLagMsMax, lagMs);
      },
      ...(deps.children === undefined ? {} : { children: deps.children }),
    })
      .then((outcome) =>
        log.info('cloud_run_supervisor.events_ended', {
          operationId: incarnation.ref.operationId,
          incarnation: incarnation.ref.incarnation,
          outcome: outcome.outcome,
        }),
      )
      .catch(() => undefined)
      .finally(() => {
        if (incarnation.ingest === controller) {
          incarnation.ingest = null;
          incarnation.ingested = null;
        }
      });
  }

  async function close(incarnation: Incarnation, ended = true): Promise<void> {
    const ingested = incarnation.ingested;
    if (ended && ingested !== null)
      await settledWithin(ingested, CLOUD_RUN_INGEST_DRAIN_MS);
    incarnation.ingest?.abort();
    incarnation.ingest = null;
    incarnation.hostRequests?.close();
    incarnation.hostRequests = null;
    incarnation.client?.close();
    incarnation.client = null;
    incarnation.unregister?.();
    incarnation.unregister = null;
    incarnation.kept = null;
    incarnation.activation = null;
    incarnation.owner = null;
    incarnations.delete(incarnation.ref.incarnationId);
    if (!ended) return;
    closed.add(incarnation.ref.incarnationId);
    void staging.clear(incarnation.ref).catch(() => undefined);
  }

  return {
    async activation(ref) {
      const relay = deps.relay();
      if (relay === null)
        throw new Error('The pipeline relay is not configured.');
      const incarnation = entry(ref);
      if (incarnation === null) throw new Error('The incarnation ended.');
      if (incarnation.activation === null && incarnation.kept === null) {
        const kept = await staging.load(ref);
        if (
          kept !== null &&
          unservedCloudRunSecretIntegration(kept.bindings) === null
        )
          adopt(incarnation, kept);
      }
      const leaseExpiresAt = await leaseExpiry(ref);
      if (incarnation.activation !== null)
        return withLeaseEnd(incarnation.activation, leaseExpiresAt);
      const run = await readRun(ref.operationId);
      if (run === null) throw new Error('The run is gone.');
      const now = deps.now();
      const fence = cloudRunLeaseFence(ref);
      const { audit, ...secretSources } = deps.secrets;
      const resolved = await resolveSecrets({
        owner: run.record.owner,
        envPrefix: deps.envPrefix,
        ...secretSources,
      }).catch((error: unknown) => {
        reportUnstaged(ref, error);
        throw error;
      });
      const credential = await issueCredential({ fence, config: relay, now });
      const resuming = (await handoff.latest(ref.operationId)) !== null;
      const person = PERSON.exec(run.initiatorId ?? '')?.[1];
      let aiCredits: CloudRunAiCreditsSession | null = null;
      if (person !== undefined) {
        aiCredits = await mintAiCredits({
          operationId: ref.operationId,
          leaseEpoch: ref.incarnation,
          billingUserExternalId: person.toLowerCase(),
          issuedAt: now,
          expiresAt: new Date(credential.expiresAt),
          now,
          ...(ref.sessionCeilingCredits === undefined
            ? {}
            : { ceilingCredits: ref.sessionCeilingCredits }),
        });
      }
      try {
        const staged = await stageSecrets({
          resolved,
          fence,
          credential,
          aiCredits,
          ...(WEB_CORE_CLOUD_RUN_LEASE_TERMS.ttlMs === null
            ? {}
            : {
                leaseExpiresAt: new Date(
                  now.getTime() + WEB_CORE_CLOUD_RUN_LEASE_TERMS.ttlMs,
                ),
              }),
          audience: resuming
            ? {
                operation: 'worker.pipeline.execution.resume',
                key: resumeRequestId(ref),
              }
            : {
                operation: 'worker.pipeline.execution.start',
                key: ref.operationId,
              },
          audit,
          now,
        });
        const unserved = unservedCloudRunSecretIntegration([
          ...staged.bindings,
          ...(staged.activation.secrets?.entries ?? []).map(
            ({ binding }) => binding,
          ),
        ]);
        if (unserved !== null) throw cloudRunSecretNotGranted(unserved);
        const activation = JSON.stringify(staged.activation);
        const kept = await staging
          .save(ref, {
            credentialId: credential.credentialId,
            bindings: staged.bindings,
            env: staged.env,
            guardValues: staged.guardValues,
            activation,
            aiCredits: aiCredits !== null,
          })
          .catch((error: unknown) => {
            if (error instanceof CloudRunStagingSupersededError) throw error;
            return false;
          });
        if (!kept)
          log.warn('cloud_run_supervisor.staging_not_kept', {
            operationId: ref.operationId,
            incarnation: ref.incarnation,
          });
        incarnation.kept = {
          credentialId: credential.credentialId,
          bindings: staged.bindings,
          env: staged.env,
          guard: staged.guard,
          guardValues: staged.guardValues,
          aiCredits: aiCredits !== null,
        };
        incarnation.activation = activation;
        return withLeaseEnd(activation, leaseExpiresAt);
      } catch (error) {
        reportUnstaged(ref, error);
        throw error;
      }
    },

    attached(ref) {
      const incarnation = entry(ref);
      if (incarnation === null) return false;
      const client = clientOf(incarnation);
      if (client === null || client.attached === null) return false;
      onAttached(incarnation, client);
      void restore(incarnation);
      return true;
    },

    async guarded(ref) {
      const incarnation = incarnations.get(ref.incarnationId);
      if (incarnation === undefined) return true;
      await restore(incarnation);
      return !incarnation.unguarded;
    },

    async execution(ref) {
      const incarnation = incarnations.get(ref.incarnationId);
      const client = incarnation?.client;
      if (
        incarnation === undefined ||
        client === undefined ||
        client === null ||
        client.attached === null
      )
        return null;
      const view = await withTimeout(
        CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS,
        (signal) => client.get(ref.operationId, signal),
      );
      await restore(incarnation);
      startIngest(incarnation, client);
      const waits = [...incarnation.waits.values()];
      const onlyHostWaits =
        view.execution.status === 'running' &&
        waits.length > 0 &&
        waits.length <= CLOUD_RUN_PARKED_WAIT_KEYS_MAX &&
        waits.every((wait) => wait.bound)
          ? cloudRunOnlyWaits(
              (
                await withTimeout(CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS, (signal) =>
                  client.get(ref.operationId, signal, { detail: true }),
                )
              ).detail,
              waits,
            )
          : false;
      return {
        status: view.execution.status,
        statusReasonKinds: view.execution.statusReasonKinds ?? [],
        ...(onlyHostWaits
          ? { onlyHostWaits, hostWaitKeys: waits.map((wait) => wait.key) }
          : {}),
      };
    },

    async launch(ref, mode) {
      const incarnation = entry(ref);
      if (incarnation === null)
        return {
          ok: false,
          error: 'refused',
          message: 'The incarnation ended.',
        };
      const client = clientOf(incarnation);
      if (client === null)
        return { ok: false, error: 'transient', message: 'No relay client.' };
      await restore(incarnation);
      const staged = incarnation.kept;
      if (staged === null)
        return incarnation.unguarded
          ? {
              ok: false,
              error: 'refused',
              message: 'The incarnation was not staged here.',
            }
          : {
              ok: false,
              error: 'transient',
              message: 'The staging could not be read.',
            };
      const run = await readRun(ref.operationId);
      const start = run === null ? null : startOf(run);
      const checkpoint = await handoff.latest(ref.operationId);
      const resuming = mode === 'resume' || checkpoint !== null;
      const asked = (await deps.resumes?.pending(ref.operationId)) ?? null;
      const carried =
        asked === null && checkpoint !== null
          ? ((await deps.resumes?.carried?.(ref.operationId)) ?? null)
          : null;
      const carriedAnswers =
        carried !== null && carried.checkpointId === checkpoint?.checkpointId
          ? carried.pauseResponses
          : undefined;
      const pauseResponses = asked?.pauseResponses ?? carriedAnswers;
      let layout: CloudRunWorktreeLayout | null = null;
      if (start?.location?.kind === 'worktree')
        try {
          layout = await worktreeLayout(start.location);
        } catch (error) {
          return {
            ok: false,
            error: 'transient',
            message: 'The worktree could not be read.',
            cause: error,
          };
        }
      const steps =
        start?.location?.kind === 'worktree'
          ? cloudRunWorktreeRepositorySteps(deps.envPrefix, layout)
          : { brokered: start?.runScope === 'directory', env: {} };
      let identityEnv: Record<string, string> = {};
      if (steps.brokered && run !== null) {
        const person = PERSON.exec(run.initiatorId ?? '')?.[1]?.toLowerCase();
        try {
          const user =
            person === undefined ? null : await ownerSources.userOf(person);
          const identity = user === null ? null : await commitIdentity(user.id);
          if (identity !== null)
            identityEnv = cloudRunCommitIdentityEnv(identity);
        } catch (error) {
          return {
            ok: false,
            error: 'transient',
            message: "The run's commit identity could not be read.",
            cause: error,
          };
        }
      }
      const env = { ...identityEnv, ...steps.env, ...staged.env };
      let modelCatalog: CloudRunModelRegistry | null = null;
      if (run !== null && start !== null)
        try {
          modelCatalog = await cloudRunModelCatalog(run, start, ownerSources);
        } catch (error) {
          return {
            ok: false,
            error: 'transient',
            message: "The run owner's models could not be read.",
            cause: error,
          };
        }
      const portable =
        run === null || start === null
          ? null
          : cloudRunPortableStart(
              run,
              start,
              resuming
                ? { bindings: [], env }
                : { bindings: staged.bindings, env },
              steps.brokered,
              modelCatalog,
            );
      const params =
        portable === null || resuming || asked === null
          ? portable
          : {
              ...portable,
              initiationSource: startSourceOf(asked.initiationSource),
            };
      if (params === null)
        return {
          ok: false,
          error: 'refused',
          message: 'The run has no start to send.',
        };
      let busy = false;
      let dataBusy = false;
      try {
        const data = run === null ? null : cloudRunPipelineDataOf(run);
        if (data !== null && !incarnation.dataRestored) {
          for (let tries = 0; ; tries += 1) {
            try {
              await restoreCloudRunPipelineData(
                dataRunner(client, ref),
                data,
                deps.pipelineData,
              );
              incarnation.dataRestored = true;
              break;
            } catch (error) {
              if (!pipelineDataBusy(error)) throw error;
              if (tries + 1 >= CLOUD_RUN_HANDOFF_BUSY_TRIES) {
                dataBusy = true;
                break;
              }
              await delay(CLOUD_RUN_HANDOFF_BUSY_WAIT_MS);
            }
          }
          if (dataBusy) {
            const started = await withTimeout(
              CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS,
              (signal) => client.get(ref.operationId, signal),
            ).then(
              () => true,
              () => false,
            );
            if (!started)
              return {
                ok: false,
                error: 'transient',
                message: "The runner is still restoring the run's data.",
              };
          }
        }
        const resent = incarnation.capabilitiesSent;
        incarnation.capabilitiesSent = true;
        try {
          const delivery = incarnation.deliveries.then(() =>
            deliverCapabilities(
              {
                importCapabilities: (chunk, key) =>
                  withTimeout(CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS, () =>
                    client.importCapabilities(chunk, key),
                  ),
              },
              start?.capabilities,
              capabilityStore,
            ),
          );
          incarnation.deliveries = delivery.then(
            () => undefined,
            () => undefined,
          );
          await delivery;
        } catch (error) {
          if (resent && capabilitiesRefused(error))
            return {
              ok: false,
              error: 'transient',
              message:
                "The runner may still be installing the run's capabilities.",
            };
          throw error;
        }
        if (resuming && !incarnation.imported) {
          if (checkpoint === null)
            return {
              ok: false,
              error: 'refused',
              message: 'No handoff to resume.',
            };
          const bytes = await handoff.read(checkpoint);
          for (let tries = 0; ; tries += 1) {
            try {
              await importCloudRunHandoff(timedHandoff(client), {
                executionId: ref.operationId,
                requestKey: `handoff:${ref.operationId}:${ref.incarnation}:${tries}`,
                bytes,
              });
              incarnation.imported = true;
              break;
            } catch (error) {
              if (!handoffBusy(error)) throw error;
              if (tries + 1 >= CLOUD_RUN_HANDOFF_BUSY_TRIES) {
                busy = true;
                break;
              }
              await delay(CLOUD_RUN_HANDOFF_BUSY_WAIT_MS);
            }
          }
        }
        try {
          await withTimeout(CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS, () =>
            client.start(params, `start:${ref.operationId}`),
          );
        } catch (error) {
          if ((busy || dataBusy) && startFailed(error))
            return {
              ok: false,
              error: 'transient',
              message: 'The runner is still restoring the run.',
            };
          throw error;
        }
        if (busy) incarnation.imported = true;
        if (dataBusy) incarnation.dataRestored = true;
        if (resuming) {
          const resumeAll =
            asked !== null &&
            asked.statusReasonIds === undefined &&
            asked.pauseResponses === undefined;
          const reasonIds = resumeAll
            ? []
            : [
                ...new Set([
                  ...(await resumeReasonsOf(incarnation, client)),
                  ...(asked?.statusReasonIds ?? []),
                ]),
              ];
          if (resumeAll || reasonIds.length > 0 || pauseResponses !== undefined)
            await withTimeout(CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS, () =>
              client.runControl({
                operation: 'worker.pipeline.execution.resume',
                params: {
                  requestId: resumeRequestId(ref),
                  executionId: ref.operationId,
                  ...(reasonIds.length === 0
                    ? {}
                    : { statusReasonIds: reasonIds }),
                  allowStaleNoop: true,
                  initiationSource:
                    asked === null
                      ? 'automation'
                      : (asked.initiationSource ?? 'user'),
                  ...(asked?.persistInitiationSource === undefined
                    ? {}
                    : {
                        persistInitiationSource: asked.persistInitiationSource,
                      }),
                  ...(pauseResponses === undefined ? {} : { pauseResponses }),
                  ...(staged.bindings.length === 0
                    ? {}
                    : { secrets: [...staged.bindings] }),
                },
              }),
            );
        }
        startIngest(incarnation, client);
        return resuming ? { ok: true, resumed: true } : { ok: true };
      } catch (error) {
        return outcomeOf(error);
      }
    },

    async resumeInPlace(ref) {
      const incarnation = incarnations.get(ref.incarnationId);
      const client = incarnation?.client;
      if (incarnation === undefined || client === undefined || client === null)
        return { ok: false, error: 'transient', message: 'No relay client.' };
      await restore(incarnation);
      if (incarnation.kept === null && !incarnation.unguarded)
        return {
          ok: false,
          error: 'transient',
          message: 'The staging could not be read.',
        };
      if (incarnation.kept === null || incarnation.kept.bindings.length > 0)
        return {
          ok: false,
          error: 'refused',
          message: "An in-place resume would drop the run's secrets.",
        };
      try {
        const view = await withTimeout(
          CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS,
          (signal) => client.get(ref.operationId, signal, { detail: true }),
        );
        const ids = (view.detail?.statusReasons ?? [])
          .filter(
            (reason) => reason.kind === 'provider_temporarily_unavailable',
          )
          .map((reason) => reason.id);
        await withTimeout(CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS, () =>
          client.runControl({
            operation: 'worker.pipeline.execution.resume',
            params: {
              executionId: ref.operationId,
              requestId: `resume:${ref.operationId}:${createHash('sha256')
                .update(ids.join(','))
                .digest('hex')}`,
              ...(ids.length === 0 ? {} : { statusReasonIds: ids }),
              allowStaleNoop: true,
              initiationSource: 'automation',
            },
          }),
        );
        return { ok: true };
      } catch (error) {
        return outcomeOf(error);
      }
    },

    async save(ref, checkpoint, drainMs = CLOUD_RUN_ROLLOVER_DRAIN_MS) {
      const incarnation = incarnations.get(ref.incarnationId);
      const client = incarnation?.client;
      if (incarnation === undefined || client === undefined || client === null)
        return { ok: false, error: 'transient', message: 'No relay client.' };
      await restore(incarnation);
      const kept = incarnation.kept;
      if (kept === null)
        return {
          ok: false,
          error: 'refused',
          message: 'The incarnation was not staged here.',
        };
      try {
        if (checkpoint)
          await cloudRunCheckpointing(incarnation, () =>
            withTimeout(drainMs + CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS, () =>
              client.checkpoint(
                ref.operationId,
                drainMs,
                `checkpoint:${ref.operationId}:${ref.incarnation}`,
              ),
            ),
          );
        const bytes = await exportCloudRunHandoff(timedHandoff(client), {
          executionId: ref.operationId,
          requestKey: `handoff:${ref.operationId}:${ref.incarnation}`,
        });
        await handoff.store({
          operationId: ref.operationId,
          fence: cloudRunLeaseFence(ref),
          sourceRuntime: kept.credentialId,
          reason: checkpoint ? 'host_rollover' : 'paused',
          bytes,
          guard: kept.guard,
        });
        await keepRunData(ref, client, kept, 'checkpoint');
        return { ok: true };
      } catch (error) {
        incarnation.checkpointing = false;
        return outcomeOf(error);
      }
    },

    async keep(ref) {
      const incarnation = incarnations.get(ref.incarnationId);
      const client = incarnation?.client;
      if (incarnation === undefined || client === undefined || client === null)
        return { ok: false, error: 'transient', message: 'No relay client.' };
      await restore(incarnation);
      const kept = incarnation.kept;
      if (kept === null) return { ok: true };
      await keepRunData(ref, client, kept, 'run_end');
      return { ok: true };
    },

    async cancel(ref) {
      const client = incarnations.get(ref.incarnationId)?.client;
      if (client === undefined || client === null)
        return { ok: false, error: 'transient', message: 'No relay client.' };
      try {
        await withTimeout(CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS, () =>
          client.cancel(
            ref.operationId,
            `cancel:supervisor:${ref.operationId}`,
          ),
        );
        return { ok: true };
      } catch (error) {
        return outcomeOf(error);
      }
    },

    async close(ref) {
      const incarnation = incarnations.get(ref.incarnationId);
      if (incarnation !== undefined) await close(incarnation);
    },

    reportLease(ref, lease) {
      const incarnation = incarnations.get(ref.incarnationId);
      if (incarnation === undefined) return;
      incarnation.lease = {
        leaseEpoch: lease.leaseEpoch,
        expiresAt: lease.expiresAt.getTime(),
      };
      sendLease(incarnation);
    },

    holds(operationId) {
      const key = operationId.toLowerCase();
      return [...incarnations.values()].some(
        (incarnation) =>
          incarnation.ref.operationId.toLowerCase() === key &&
          incarnation.client !== null &&
          !incarnation.client.closed,
      );
    },

    closeAll() {
      for (const incarnation of [...incarnations.values()])
        void close(incarnation, false);
    },

    async heartbeats() {
      const followed = [...incarnations.values()].filter(
        (incarnation) => incarnation.telemetry.launched,
      );
      return Promise.all(
        followed.map(async (incarnation): Promise<CloudRunRunnerHeartbeat> => {
          const { ref, telemetry } = incarnation;
          const client = incarnation.client;
          const attached =
            client !== null && !client.closed && client.attached !== null;
          let rttMs: number | null = null;
          let probeError: string | null = attached ? null : 'detached';
          const startedAt = deps.now().getTime();
          if (attached) {
            try {
              await withTimeout(CLOUD_RUN_HEARTBEAT_TIMEOUT_MS, (signal) =>
                client.get(ref.operationId, signal),
              );
              rttMs = Math.max(0, deps.now().getTime() - startedAt);
            } catch (error) {
              probeError =
                error instanceof CloudRunRunnerTimeoutError
                  ? 'timeout'
                  : errorCodeOf(error);
            }
          }
          const beat: CloudRunRunnerHeartbeat = {
            operationId: ref.operationId,
            incarnation: ref.incarnation,
            incarnationId: ref.incarnationId,
            attached,
            rttMs,
            probeError,
            sinceLastEventMs:
              telemetry.lastRecordedAt === null
                ? null
                : Math.max(0, startedAt - telemetry.lastRecordedAt),
            eventsRecorded: telemetry.eventsRecorded,
            eventLagMsMax: telemetry.eventLagMsMax,
          };
          telemetry.eventsRecorded = 0;
          telemetry.eventLagMsMax = 0;
          return beat;
        }),
      );
    },
  };
}
