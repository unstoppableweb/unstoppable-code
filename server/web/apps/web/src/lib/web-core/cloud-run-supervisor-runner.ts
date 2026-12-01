// ---------------------------------------------------------------------------
// The run supervisor's runner port (CAN-6619 part 3, plan CP-19): each
// incarnation's activation, its relay client, the run's portable start, and
// what the web core keeps following while the runner holds the run.
//
// - Activation. For each incarnation the port issues the runner credential
//   for its lease epoch (`issueRunnerCredential`), mints its AI Credits key
//   (`mintCloudRunAiCreditsSession`) and stages the run's hosted secrets for
//   the start (`stageCloudRunSecrets`): the bootstrap body the Core port hands
//   the runner process. The staged bindings, public variables and redaction
//   guard stay in this process for the incarnation's start, and are kept
//   encrypted on the run's supervision (`cloud-run-supervisor-staging.ts`)
//   for a worker that takes the run over. A replayed process start is sent
//   the same activation: a second credential would revoke the first, which
//   the process Core already started holds.
// - Relay client. One core leg per incarnation (`openCloudRunnerClient`),
//   opened when the supervisor first asks whether the runner is attached and
//   opened again whenever it closed: a dropped core leg, like a dropped
//   runner leg, is routine (REG-3141). The client is registered for the run
//   (`cloud-runner-registry.ts`), so reads and controls served by this pod
//   reach it. On every new attachment the port reports the lease
//   (`CloudRunnerBinding.reportLease`) and holds the owner subscription
//   (`followCloudHostRequests`); every renewal is reported too.
// - Start. The portable start is built from the run's recorded start (its
//   pin, snapshot, inputs, event and staged secrets) and the model registry
//   snapshot its owner's cloud catalog and policy give (CAN-6747), keyed by
//   the execution id, so a resend joins the first start. The events ingest
//   (`ingestCloudRunEvents`) then follows the run into its records, and
//   follows it again on whichever client holds the runner: after a core leg
//   reopened, or in a worker that took the run over. Nothing is recorded
//   unguarded: a worker that can't restore the staging leaves the run's
//   events to the incarnation it rolls the run over onto.
// - Every runner call settles by its deadline, attached or not.
// - Cancel, execution reads and in-place resumes go to the attached runner.
// - Run data (part 8, `cloud-run-pipeline-data.ts`, `cloud-run-transcripts.ts`):
//   the pipeline's saved data is restored before each incarnation's start;
//   its data and the steps' transcripts are kept after each checkpoint and,
//   while the runner is still attached, when the run ends.
// - Capabilities (part 7, `cloud-run-capabilities.ts`): the run's recorded
//   plugin collection bundles are delivered before every start, and their
//   snapshots and model alias resolutions go in the portable start.
// - Owner requests (part 6, `cloud-run-supervisor-owner.ts`): every
//   attachment's owner subscription settles the run's plan, model, model
//   policy and Ledger requests with one set of answers per incarnation.
//
// - Handoff (part 4, `cloud-run-handoff.ts`). A save checkpoints a running
//   run (`worker.pipeline.execution.checkpoint`, draining its steps), then
//   exports its handoff and stores it as the run's checkpoint. A launch that
//   resumes imports the newest stored handoff into the new incarnation, sends
//   the portable start again (the runner adopts the restored run and starts
//   nothing) and resumes the run with the incarnation's staged secrets,
//   whose grant names that resume.
// ---------------------------------------------------------------------------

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
  stageCloudRunSecrets,
  type StageCloudRunSecretsInput,
} from './cloud-run-secrets';
import {
  createCloudRunRedactionGuard,
  type CloudRunRedactionGuard,
} from './cloud-run-redaction';
import {
  CloudRunStagingSupersededError,
  PRISMA_CLOUD_RUN_STAGING_STORE,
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

/** How long closing an ended incarnation waits for its events to be recorded. */
export const CLOUD_RUN_INGEST_DRAIN_MS = 10_000;

/** How long a runner may take to answer the start or a cancel. */
export const CLOUD_RUN_RUNNER_CALL_TIMEOUT_MS = 60_000;
/**
 * How long a rollover lets running steps finish before the rest pauses:
 * inside Core's one-hour deadline warning, with room to export and store.
 */
export const CLOUD_RUN_ROLLOVER_DRAIN_MS = 40 * 60_000;

/** Where a run's handoff checkpoints are kept; the run records by default. */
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
    // The checkpoint covers what the run's log holds now.
    const eventSequence = await webCoreRunLastEventSequence(input.operationId);
    await storeCloudRunCheckpoint(
      input.fence,
      input.sourceRuntime,
      { eventSequence, reason: input.reason, bytes: input.bytes },
      { guard: input.guard },
    );
  },
};

/** The person a run's AI Credits session is billed to: its initiator. */
const PERSON = /^user:([0-9a-f-]{36})$/i;

export interface CloudRunSupervisorRunnerDeps {
  readonly relay: () => PipelineRelayConfig | null;
  readonly now: () => Date;
  /** The brand's primary environment prefix, such as `CANOPY`. */
  readonly envPrefix: string;
  /** The stores `stageCloudRunSecrets` reads and writes. */
  readonly secrets: Pick<
    StageCloudRunSecretsInput,
    'environments' | 'integrations' | 'audit'
  >;
  readonly run?: (operationId: string) => Promise<WebCoreOperationView | null>;
  /**
   * When the incarnation's delegation lease ends unless renewed, as it is
   * persisted; null for a lease with no end.
   */
  readonly leaseExpiry?: (ref: CloudRunIncarnationRef) => Promise<Date | null>;
  readonly issueCredential?: typeof issueRunnerCredential;
  readonly stageSecrets?: typeof stageCloudRunSecrets;
  readonly aiCredits?: typeof mintCloudRunAiCreditsSession;
  readonly openClient?: typeof openCloudRunnerClient;
  readonly ingest?: typeof ingestCloudRunEvents;
  /**
   * Records the child workflows a run's stream reports as its child runs
   * (CAN-6868); none are recorded without it.
   */
  readonly children?: NonNullable<
    Parameters<typeof ingestCloudRunEvents>[0]['children']
  >;
  /** Where a run's pre-commit failures are recorded (CAN-6739); its log by default. */
  readonly eventLog?: Pick<CloudRunEventLog, 'append'>;
  /**
   * A worktree run's repository layout and bases, for the steps that commit
   * and open its pull requests (CAN-6739); the worktree's record by default.
   */
  readonly worktreeLayout?: (
    location: Extract<CloudRunLocation, { kind: 'worktree' }>,
  ) => Promise<CloudRunWorktreeLayout | null>;
  /**
   * The commit identity a brokered run's steps commit as (CAN-6739): the
   * run's person's GitHub login and noreply address, as a cloud worktree's
   * own commits use; null when they have no GitHub connection. The person's
   * GitHub connection by default.
   */
  readonly commitIdentity?: (
    userId: number,
  ) => Promise<CloudRunCommitIdentity | null>;
  readonly handoff?: CloudRunHandoffStore;
  /** A resume a person asked while the run had no sandbox (part 5). */
  readonly resumes?: {
    pending(operationId: string): Promise<CloudRunResumeRequest | null>;
    /**
     * The answers of the last person's resume that landed, with the
     * checkpoint it resumed from (CAN-6673); none when absent.
     */
    carried?(operationId: string): Promise<CloudRunCarriedAnswers | null>;
  };
  readonly handoffRunner?: (client: CloudRunnerClient) => CloudRunHandoffRunner;
  /** Waits between tries of a busy import; a timer by default. */
  readonly delay?: (ms: number) => Promise<void>;
  readonly followHostRequests?: typeof followCloudHostRequests;
  /** Where an incarnation's staging is kept for a worker that takes it over. */
  readonly staging?: CloudRunStagingStore;
  /** Where the run's owner answers read and write (part 6). */
  readonly owner?: CloudRunOwnerAnswerSources;
  /**
   * What the run's host steps act on (CAN-6780, CAN-6857); the web core by
   * default.
   */
  readonly host?: CloudRunChatHostPorts;
  /** Where the run's capability bundles are read for delivery (part 7). */
  readonly capabilities?: CloudRunCapabilityStore;
  readonly deliverCapabilities?: typeof deliverCloudRunCapabilities;
  /**
   * How a same-target child's own collections and aliases are checked,
   * resolved and recorded (CAN-6868 follow-up 3); the run records, the run
   * service as the run's person and the idempotency store by default.
   */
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
  /** Where a pipeline's data is kept between runs (part 8); storage by default. */
  readonly pipelineData?: CloudRunPipelineDataDeps;
  /** Where step transcripts are kept (part 8); the run's artifacts by default. */
  readonly transcripts?: {
    readonly save: typeof saveCloudRunTranscripts;
  };
  /**
   * The run's child runs whose lease is still held (CAN-6868), whose
   * transcripts are kept with the run's; `cloudRunChildrenHeld` by default.
   */
  readonly childrenHeld?: typeof cloudRunChildrenHeld;
  /**
   * Fires a cloud worktree's hooks for its runs' pre-commit failures
   * (CAN-6882); none fire without it.
   */
  readonly hooks?: Pick<CloudHooks, 'enqueue' | 'dispatchEvents'>;
  /** Where a run's read-only job variants are kept and started (CAN-6892). */
  readonly isolatedJobs?: CloudRunIsolatedJobPorts;
}

/** What the runner was handed, kept for its start and its guard. */
interface Kept {
  readonly credentialId: string;
  readonly bindings: readonly ExecutionSecretBinding[];
  readonly env: Readonly<Record<string, string>>;
  readonly guard: CloudRunRedactionGuard;
  /** What the guard looks for, masked out of the run's Ledger entries. */
  readonly guardValues: readonly string[];
  /** Whether the incarnation was handed an AI Credits session. */
  readonly aiCredits: boolean | null;
}

interface Incarnation {
  readonly ref: CloudRunIncarnationRef;
  /** What the activation staged, or a takeover restored; values stay here. */
  kept: Kept | null;
  /**
   * The activation this process issued, sent again on a replayed process
   * start: a second one would revoke the first credential, which the
   * process Core already started holds.
   */
  activation: string | null;
  /** Reading the kept staging back, for a run this process took over. */
  restoring: Promise<void> | null;
  /** No staging could be restored: what the runner sends can't be guarded. */
  unguarded: boolean;
  /** The stored handoff was restored on the runner; a retry skips it. */
  imported: boolean;
  /**
   * A capability delivery may already be installing on this incarnation's
   * runner: this worker sent one, or another worker issued the incarnation's
   * activation and this one took it over.
   */
  capabilitiesSent: boolean;
  /** What the resume of the restored run selects, once chosen. */
  resumeReasonIds: readonly string[] | null;
  /** The pipeline's saved data was restored on the runner; a retry skips it. */
  dataRestored: boolean;
  /**
   * The answers to the runner's owner requests, one set for the
   * incarnation: its plan writes stay in order and its Ledger attempts
   * outlive a relay reattachment.
   */
  owner: Promise<CloudOwnerAnswers> | null;
  client: CloudRunnerClient | null;
  unregister: (() => void) | null;
  /** The attachment the owner subscription and lease report were made on. */
  attachment: CloudRunnerAttachment | null;
  hostRequests: CloudRunnerStreamHandle | null;
  /**
   * The wait-for-agent-reply requests this process is settling for the
   * incarnation, by request id: the steps that only wait on their owner
   * (CAN-6857), so a run whose every running step is one can be parked.
   */
  waits: Map<
    string,
    {
      readonly jobId: string;
      readonly stepId: string;
      readonly key: string;
      /**
       * Whether the wait's turn is fixed (by its message, or the turn its
       * record holds): until it is, the run is not parked, so a parked
       * read never binds a later turn.
       */
      bound: boolean;
    }
  >;
  ingest: AbortController | null;
  /**
   * A checkpoint of the run was asked of this incarnation's runner: the
   * requests its steps withdraw from then on come again on a resume, so a
   * delegated child they started is kept (CAN-6868).
   */
  checkpointing: boolean;
  /**
   * The capability deliveries to this incarnation's runner, the run's own
   * at launch and its children's (CAN-6868), chained: its importer stages
   * one delivery at a time.
   */
  deliveries: Promise<void>;
  /** Settles when the events ingest ends. */
  ingested: Promise<void> | null;
  lease: { leaseEpoch: number; expiresAt: number } | null;
  /**
   * What the heartbeat reports of the incarnation (CAN-6918). `launched`
   * holds from its first events ingest until the incarnation closes, so a
   * relay outage that ends the ingest still reads as a missed heartbeat.
   */
  telemetry: {
    launched: boolean;
    lastRecordedAt: number | null;
    eventsRecorded: number;
    eventLagMsMax: number;
  };
}

/**
 * A worktree's repositories, root first, each with the folder it is mounted
 * in under the sandbox root and the base branch the worktree compares it to.
 */
export interface CloudRunWorktreeLayout {
  readonly repositories: readonly {
    readonly mountPath: string;
    readonly baseBranch: string;
  }[];
}

/** The worktree's recorded layout, read when the run launches. */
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
  // As the run's placement orders them: the first is the root mount.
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

/** Who a brokered run's commits are by (CAN-6739). */
export interface CloudRunCommitIdentity {
  readonly name: string;
  readonly email: string;
}

/**
 * The person's GitHub commit identity, as `getUserCommitIdentity` reads it
 * for a cloud worktree's commits; null when they have no usable GitHub
 * connection (disconnected, or one that needs reconnecting), so the run
 * starts without one and its commit steps fail as they would anyway.
 * Anything else (GitHub or the store unreachable) throws, to be asked again.
 */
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

/**
 * The environment a brokered run's steps commit with: Git's author and
 * committer variables, which a sandbox's checkout has no config for. Read by
 * every `git commit` in the run, `git-commit-push`'s and an agent's alike,
 * and written to no Git config.
 */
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

/**
 * What a worktree run's repository steps get (CAN-6739), from its layout:
 *
 * - `brokered`: whether the steps that commit and open pull requests may
 *   run. They find repositories in the run's checkout (the root mount) and
 *   its `repos/` children only, so a layout with a repository beside the
 *   root (a combined worktree) gets none, rather than commit some of its
 *   repositories; an unread layout gets none either.
 * - `env`: the base-branch variables desktop's executor sets for a
 *   worktree's runs, which `github-create-pr` opens its pull request
 *   against and diffs from. A recorded base can name a branch the remote
 *   no longer has (or never had: a base edit isn't checked there), so its
 *   existence is left unset, and the step checks the remote itself before
 *   using it. One repository takes the single variable; several take the
 *   per-repo map, keyed as the steps discover them.
 */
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

/** The run's recorded start, or null when it can't be read. */
function startOf(run: WebCoreOperationView): CloudRunStartParams | null {
  const parsed = CloudRunStartParamsSchema.safeParse(run.startParams);
  return parsed.success ? parsed.data : null;
}

/**
 * The run's model registry snapshot (CAN-6747): its owner's cloud catalog
 * less what the owner's model policy blocks, read as the run's preflight and
 * model routes read them. Null for a run without a person and owner to read
 * them for, whose steps get no route either. A read that fails is thrown
 * for a run with model steps, so its start is tried again rather than sent
 * without one; any other run starts without it, as it needs none.
 */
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
  } catch {
    // Unparsed, it never starts: cloudRunPortableStart refuses it.
  }
  try {
    const user = await sources.userOf(person);
    if (user === null) return null;
    const check = await sources.models(user.id, owner);
    return cloudRunModelRegistry(check.context, check.details, pipeline);
  } catch (error) {
    // A run whose children may run agent steps needs it as its own model
    // steps do (CAN-6868): a read that failed is tried again.
    if (
      pipeline !== null &&
      (hasCloudModelSteps(pipeline) || hasChildPipelineSteps(pipeline))
    )
      throw error;
    return null;
  }
}

/** Whether a workflow starts a child workflow (`run-pipeline`). */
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

/**
 * The portable start the runner runs (CAN-6161), from the recorded start.
 * `modelCatalog` is the run's model registry snapshot (CAN-6747): without
 * it the host refuses a run with model steps, brokered repository actions
 * included. Its initiator and agent origin are the ones the run records
 * (CAN-6764): the host gives its steps `canopy.initiator` and keeps both in
 * the run's state, for its child runs and its host steps.
 */
export function cloudRunPortableStart(
  run: WebCoreOperationView,
  start: CloudRunStartParams,
  staged: {
    readonly bindings: readonly ExecutionSecretBinding[];
    readonly env: Readonly<Record<string, string>>;
  },
  /**
   * The run's sandbox holds its GitHub credentials and its repositories are
   * all in its checkout (CAN-6739): the host may commit, push and open pull
   * requests. Never for a global run.
   */
  brokered = false,
  modelCatalog: CloudRunModelRegistry | null = null,
): WorkerPipelineExecutionStartParams | null {
  if (run.definition === null) return null;
  let snapshot: unknown;
  try {
    // A plain JSON copy: the snapshot carries only JSON-safe data.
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
    // A worktree run names its project and worktree, as the runner requires
    // (CAN-6672); a global or folder run names neither.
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
      // A folder or worktree run's sandbox holds its brokered GitHub
      // credentials, so its host commits, pushes and opens pull requests
      // and reports pre-commit failures here (CAN-6739). A global run has no
      // checkout, and its scope refuses those steps anyway.
      ...(brokered && start.runScope !== 'global'
        ? { repositoryActions: 'brokered' as const }
        : {}),
      ...cloudRunIsolatedJobsLaunch(start),
      // The supervisor answers every supervised run's owner requests (its
      // plans, model routes and policy, its Ledger), so every run is bound
      // to its owner: its model steps get routes, and it pauses when the
      // owner's lease is gone.
      ownerBound: true,
      ...(modelCatalog === null ? {} : { modelCatalog }),
      ...cloudRunCapabilityLaunch(start.capabilities),
      initiator: initiation.initiator,
      // Only a cloud chat the web core started the run for is its agent
      // origin, the agent whose rules its host steps follow (D11). A wire
      // caller's chat (`callerChat`) is on its own host: the run's
      // initiator, never its origin.
      ...(start.agentOrigin === undefined
        ? {}
        : { agentOrigin: start.agentOrigin }),
      env: staged.env,
      delegationLease: { leaseTtlMs: WEB_CORE_CLOUD_RUN_LEASE_TERMS.ttlMs },
    },
  });
  return params.success ? params.data : null;
}

/** The runner refused a capability delivery. */
function capabilitiesRefused(error: unknown): boolean {
  return (
    error instanceof CloudRunnerCallError &&
    error.payload.code === 'worker.pipeline.capabilitiesRefused'
  );
}

/**
 * What a log may keep of an error a host step's redacted failure hides: its
 * name and first frames, and its text only when none of the values the run
 * was handed is in it (CAN-6857).
 */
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

/** What a log may keep of a failure: a code, never a runner's text. */
function errorCodeOf(error: unknown): string {
  if (error instanceof CloudRunnerCallError)
    return error.payload.code ?? error.payload.kind;
  return error instanceof Error ? error.name : 'unknown';
}

/**
 * The runner's answer to an import while another import restores the run,
 * or once the run it restored has started.
 */
function handoffBusy(error: unknown): boolean {
  return (
    error instanceof CloudRunnerCallError &&
    error.payload.code === 'worker.pipeline.handoffBusy'
  );
}

/** Who a run that starts over on a person's resume is attributed to. */
function startSourceOf(
  source: CloudRunResumeRequest['initiationSource'],
): 'user' | 'automation' {
  return source === 'automation' ? 'automation' : 'user';
}

/** The runner's answer to a data import once the run has started on it. */
function pipelineDataBusy(error: unknown): boolean {
  return (
    error instanceof CloudRunnerCallError &&
    error.payload.code === 'worker.pipeline.dataBusy'
  );
}

/** The runner's refusal of a start, as while it still restores the run. */
function startFailed(error: unknown): boolean {
  return (
    error instanceof CloudRunnerCallError &&
    error.payload.code === 'worker.pipeline.startFailed'
  );
}

/** How often, and how long, a launch waits for a restore under way. */
export const CLOUD_RUN_HANDOFF_BUSY_WAIT_MS = 2_000;
export const CLOUD_RUN_HANDOFF_BUSY_TRIES = 15;

function outcomeOf(error: unknown): CloudRunActionOutcome {
  // The run's recorded bundles are gone or no longer fit a delivery: no
  // retry delivers them.
  if (
    error instanceof CloudRunCapabilitiesMissingError ||
    error instanceof CloudRunPipelineDataCorruptError ||
    error instanceof RangeError
  )
    return { ok: false, error: 'refused', message: error.message };
  if (error instanceof CloudRunnerCallError) {
    const retry = error.payload.retry?.kind ?? 'never';
    // Only the error's code is kept: the runner's message is its own text,
    // which the supervision's record would keep in the clear.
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

/** Resolves when `promise` settles, or after `ms`, whichever is first. */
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

/**
 * The activation with its lease's end as of now: a start replayed after
 * the first activation's end passed (its process never started) must not
 * arm a fence that already lapsed. A process Core already started keeps the
 * activation it started with; the lease reports extend its fence.
 */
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

/**
 * The incarnation's persisted lease end, from its delegation's lease. Also
 * what the lease telemetry reads for an epoch a takeover renews (CAN-6918).
 */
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

/**
 * Settles by the deadline whether or not the call does: a call waiting for
 * a runner that went away waits for the next attachment, and the step must
 * not wait with it. A call that ends later is ignored.
 */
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
  // A deadline nothing waits for any more never surfaces as an unhandled
  // rejection.
  deadline.catch(() => undefined);
  let call: Promise<T>;
  try {
    call = run(controller.signal);
  } catch (error) {
    // A call that throws before it returns a promise leaves no timer.
    clearTimeout(timer);
    return Promise.reject(error);
  }
  call.catch(() => undefined);
  return Promise.race([call, deadline]).finally(() => clearTimeout(timer));
}

export interface CloudRunSupervisorRunnerPort extends CloudRunSupervisorRunner {
  /** The incarnation's bootstrap activation, serialized (the Core port's). */
  activation(ref: CloudRunIncarnationRef): Promise<string>;
  /** Tells the attached runner of a renewal (`onRenewed` of the leases). */
  reportLease(
    ref: CloudRunIncarnationRef,
    lease: { readonly leaseEpoch: number; readonly expiresAt: Date },
  ): void;
  /** Whether this process holds a relay client for the run. */
  holds(operationId: string): boolean;
  /** False once a taken-over incarnation's staging could not be restored. */
  guarded(ref: CloudRunIncarnationRef): Promise<boolean>;
  /** Closes every client, at shutdown. */
  closeAll(): void;
  /**
   * Probes the runner of every incarnation whose events this process
   * follows, and reports what its ingest recorded since the last probe
   * (CAN-6918). A probe never throws.
   */
  heartbeats(): Promise<CloudRunRunnerHeartbeat[]>;
}

/**
 * What a rollover or release pauses a run for, and so what the restored
 * run's resume answers on its own.
 */
const CLOUD_RUN_RESUMED_REASON_KINDS: ReadonlySet<string> = new Set([
  'host_rollover',
  'app_shutdown',
  'owner_lost',
  'core_lost',
  'provider_temporarily_unavailable',
]);

/** The host steps the web core runs for a cloud run (CAN-6780, CAN-6857). */
const CLOUD_RUN_HOST_STEP_ACTIONS: ReadonlySet<string> = new Set([
  'create-worktree',
  'move-to-group',
  'create-project-entry',
  'send-agent-message',
  'wait-for-agent-reply',
  // A packaged code review posted as the GitHub App, by the web core's
  // publisher as the run's person.
  'github-publish-review',
  // A child workflow on another target, as a run of its own (CAN-6868).
  'run-pipeline',
]);

/**
 * Whether a host request carries a value the incarnation was handed: in
 * its inputs, or anywhere in the bytes of a file a message attaches,
 * whatever the file's type, so a secret written into one never leaves the
 * run.
 */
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

/**
 * Whether the run's only running work is the waits this process settles: at
 * least one, every running step one of them, nothing held for memory and no
 * child run. A checkpoint then pauses the run at once (CAN-6199).
 */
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
  // A projection cut off at its item limit may hide a running step, so a
  // run that large is never counted as only waiting.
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

/** The pipeline's name, the title its sends show, or null. */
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
/** The log of an error a host step answered as a redacted failure. */
const HOST_STEP_ERROR = 'cloud_run_supervisor.host_step_error';

/** The resume a new incarnation sends its restored run. */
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
  /** Incarnations this process closed: never opened again. */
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

  /** Opens the incarnation's client, or opens it again once it closed. */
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

  /** Takes up the staging another process kept for the incarnation. */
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
    // The worker that issued the activation may have sent a delivery.
    incarnation.capabilitiesSent = true;
    incarnation.resumeReasonIds = kept.resumeReasonIds ?? null;
  }

  /**
   * The status reasons the restored run's resume selects: only what its
   * rollover or release paused (the checkpoint, a lost owner or core, a
   * transient provider pause). A pause a person must answer (input, an
   * action pause, a sign-in) stays, for that person's resume. Chosen once
   * and kept with the staging before the resume is sent, so every retry
   * under the same request id, on any worker, sends the same resume.
   */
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
    // Sent only once kept: a worker that takes the run over sends what was
    // kept, never a selection of its own under the same request id. With no
    // staging kept at all, no worker can take the incarnation over, and the
    // selection is kept here only.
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

  /** The incarnation's owner answers, built once it first needs them. */
  function ownerAnswersOf(
    incarnation: Incarnation,
  ): Promise<CloudOwnerAnswers> {
    incarnation.owner ??= (async () => {
      const run = await readRun(incarnation.ref.operationId);
      if (run === null) throw new Error('The run is gone.');
      await restore(incarnation);
      const kept = incarnation.kept;
      // A staging that could not be read yet is not a missing one: the
      // answers are built again on the next request rather than kept
      // without a Ledger for the incarnation's life.
      if (kept === null && !incarnation.unguarded)
        throw new Error('The incarnation staging could not be read yet.');
      // A plan write queued or settling when the incarnation closes never
      // commits: its successor may already have revised the plan.
      const live = (): void => {
        if (incarnations.get(incarnation.ref.incarnationId) !== incarnation)
          throw new Error('The incarnation ended.');
      };
      const plans = ownerSources.plans;
      // A brokered run's pre-commit failures, under this incarnation's
      // fence and credential (CAN-6739); none without its staging.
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
        // As the plan and Ledger answers guard, from the values handed.
        guard:
          kept === null ? null : createCloudRunRedactionGuard(kept.guardValues),
        ...(hooks === undefined
          ? {}
          : {
              // The event is accepted before the failure is recorded and
              // answered; its hooks fire beside the answer (CAN-6882).
              fire: async ({ sourceEventId, repositories }) => {
                const event = cloudRunPrecommitHookEvent({
                  operationId: incarnation.ref.operationId,
                  start: startOf(run),
                  origin: run.record.origin,
                  sourceEventId,
                  repositories,
                });
                if (event === null) return;
                // A failure to accept it fails the answer: nothing is lost
                // quietly (CAN-6882).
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
      // A same-target child's own collections and aliases (CAN-6868
      // follow-up 3), resolved as the run's person and installed on this
      // incarnation's runner.
      const start = startOf(run);
      const childPorts = deps.childCapabilities;
      const childCapabilities = cloudRunChildCapabilityAnswer(
        {
          operationId: incarnation.ref.operationId,
          // Checked against the values the incarnation was handed; none
          // without its staging.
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
          // The run's own scope is its start's; a child's is its record's
          // (CAN-7044).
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
          // One delivery at a time per runner: its importer stages one.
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
      // Its read-only job variants, each a child run of its own, and a
      // variant's own request and outcome (CAN-6892).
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
      // Built again for the next request.
      incarnation.owner = null;
      throw error;
    });
    return incarnation.owner;
  }

  /**
   * The host actions the run's web core runs (CAN-6780, CAN-6857), acting
   * as the run's person for its recorded owner, read for each request.
   */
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
        // Only a cloud chat's own agent origin binds the run to its rules
        // (D11); a wire caller's chat is attribution only (CAN-6764).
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

  /** Logs the error a host step answered as a redacted failure. */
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
    // A host action the cloud runs acts for the run; any other host action,
    // or an unknown one, keeps its typed unsupported_action refusal, however
    // the run or its owner answers would read.
    if (CLOUD_RUN_HOST_STEP_ACTIONS.has(action)) {
      let actions: Readonly<Record<string, CloudHostAction>>;
      try {
        // The step's inputs become branch and group names others read, so
        // one that carries a value the incarnation was handed never runs;
        // without the incarnation's staging nothing can be checked.
        await restore(incarnation);
        const { kept } = incarnation;
        if (kept === null)
          return {
            status: 'failure',
            failureReason: null,
            message: HOST_STEP_UNGUARDED,
            outputs: {},
          };
        // From the values handed, as the plan and Ledger answers guard; a
        // message's files are read byte by byte, so one written with a
        // secret never leaves the run either.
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
      // A wait only waits on its owner: while it is settled here, the run
      // may be parked once nothing else runs (CAN-6857).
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
        // A settlement the same request replaced (a runner that
        // resubscribed) leaves its replacement tracked.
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

  /** The pipeline data calls on the client, each settled by its deadline. */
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

  /**
   * Keeps the run's pipeline data and its steps' transcripts from the
   * runner (CAN-6317, CAN-6421), after a checkpoint or when the run ended.
   * Each is kept apart: one that fails leaves the last save of it, and the
   * run goes on.
   */
  async function keepRunData(
    ref: CloudRunIncarnationRef,
    client: CloudRunnerClient,
    kept: Kept,
    reason: 'checkpoint' | 'run_end',
  ): Promise<void> {
    // Only a runner that holds the execution has its data: one that never
    // restored it (a worker died between the launch and the restore) would
    // export an empty directory over the saved data.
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
    // Its child runs' transcripts, each through its own fence, before the
    // runner that holds them goes (CAN-6868). One kept already is unchanged.
    try {
      const keepChild = cloudRunChildTranscripts(
        client,
        kept.credentialId,
        kept.guard,
        saveTranscripts,
      );
      // A save the events ingest started here for this run finishes first.
      await cloudRunChildSavesSettled(ref.operationId);
      for (const child of await (deps.childrenHeld ?? cloudRunChildrenHeld)(
        ref.operationId,
      )) {
        // Each child apart: one that fails leaves the others kept.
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

  /** The handoff calls on the client, each settled by its deadline. */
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

  /**
   * Reads back the staging another process kept for an incarnation this
   * process took over. Without it what the runner sends can't be guarded.
   */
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
        // Read again on the next look.
        incarnation.restoring = null;
      });
    return incarnation.restoring;
  }

  /** On a new attachment: report the lease and hold the owner subscription. */
  function onAttached(
    incarnation: Incarnation,
    client: CloudRunnerClient,
  ): void {
    const attached = client.attached;
    if (attached === null) return;
    // Each attachment is its own: a runner that reattaches, even with the
    // same credential and epoch, gets a new binding and owner stream.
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
          // Only the code: the runner's message is its own text.
          error: errorCodeOf(error),
        }),
    })
      .then((handle) => {
        incarnation.hostRequests = handle;
      })
      .catch(() => {
        // The attachment ended before the subscription opened; the next
        // attachment subscribes again.
        if (incarnation.attachment === attached) incarnation.attachment = null;
      });
  }

  function startIngest(
    incarnation: Incarnation,
    client: CloudRunnerClient,
  ): void {
    const kept = incarnation.kept;
    // Nothing is recorded that the guard has not seen.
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

  /**
   * Drops the incarnation's client. Its kept staging goes too once the
   * incarnation ended; a worker that only shuts down leaves it for the
   * worker that takes the run over.
   */
  async function close(incarnation: Incarnation, ended = true): Promise<void> {
    // An ended incarnation's events are recorded to the end first: a run
    // that ended completes its stream, and what was already received is
    // appended before the ingest stops.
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
      // A replayed process start joins the first process, which holds the
      // first activation's credential: send that one again, from the kept
      // staging when another worker issued it.
      if (incarnation.activation === null && incarnation.kept === null) {
        // A read that fails is not missing staging: the start is tried
        // again, since a new credential would revoke the one a process
        // Core already started may hold.
        const kept = await staging.load(ref);
        if (kept !== null) adopt(incarnation, kept);
      }
      // Each start carries the lease's persisted end, never a later one: the
      // runner's fence must not outlast the lease its owner holds.
      const leaseExpiresAt = await leaseExpiry(ref);
      if (incarnation.activation !== null)
        return withLeaseEnd(incarnation.activation, leaseExpiresAt);
      const run = await readRun(ref.operationId);
      if (run === null) throw new Error('The run is gone.');
      const now = deps.now();
      const fence = cloudRunLeaseFence(ref);
      const credential = await issueCredential({ fence, config: relay, now });
      // A run with a stored handoff resumes on this incarnation: the grant
      // names that resume, whose bindings give the run its secrets.
      const resuming = (await handoff.latest(ref.operationId)) !== null;
      const person = PERSON.exec(run.initiatorId ?? '')?.[1];
      let aiCredits: CloudRunAiCreditsSession | null = null;
      if (person !== undefined) {
        // The ceiling the supervision fixed as the incarnation began
        // (CAN-6881), so a mint retried on any worker sends the same
        // request. An incarnation that has none (begun before it was kept,
        // or with no budget port) mints as it always did, without one, so
        // its retries replay too; the budget reads raise that session's
        // ceiling to the run's allowance.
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
          fence,
          credential,
          owner: run.record.owner,
          aiCredits,
          // The runner's fence lapses with the delegation lease, not its
          // longer-lived credential: the epoch was granted before this
          // activation, so it ends no later than a full TTL from now.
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
          envPrefix: deps.envPrefix,
          ...deps.secrets,
          now,
        });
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
            // A newer incarnation holds the run: this activation stops.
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
        if (error instanceof CloudRunSecretsError)
          log.warn('cloud_run_supervisor.secrets_unstaged', {
            operationId: ref.operationId,
            code: error.code,
          });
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
      // The runner holds the run: its events are followed on this client,
      // again after a core leg reopened or a worker took the run over.
      await restore(incarnation);
      startIngest(incarnation, client);
      // Whether the run only waits on its owner (CAN-6857): read once a
      // wait is being settled, from the run's detail.
      const waits = [...incarnation.waits.values()];
      const onlyHostWaits =
        view.execution.status === 'running' &&
        waits.length > 0 &&
        // A run whose waits can't all be recorded never parks.
        waits.length <= CLOUD_RUN_PARKED_WAIT_KEYS_MAX &&
        // Nor one with a wait whose turn isn't fixed yet.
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
      // Without the staging the start cannot carry the grant's bindings. A
      // staging read that failed is tried again; only staging found missing
      // refuses the start.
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
      // A stored handoff is resumed from whatever the mode: a save that
      // landed while the supervision's record of it was lost is never
      // started over from scratch. The activation's grant names the resume
      // the same way.
      const checkpoint = await handoff.latest(ref.operationId);
      const resuming = mode === 'resume' || checkpoint !== null;
      // A person's resume carries their answers to the run's pauses, and who
      // asked; a rollover or a host-loss resume answers none. A run that
      // starts over (no checkpoint) is attributed to who asked for it.
      const asked = (await deps.resumes?.pending(ref.operationId)) ?? null;
      // A resume no person asked for, from the checkpoint a person's resume
      // last resumed from, finds their answered pauses pending again: it
      // answers them as they did (CAN-6673). Once the run stores a newer
      // checkpoint, the answers are in it and none is sent again.
      const carried =
        asked === null && checkpoint !== null
          ? ((await deps.resumes?.carried?.(ref.operationId)) ?? null)
          : null;
      const carriedAnswers =
        carried !== null && carried.checkpointId === checkpoint?.checkpointId
          ? carried.pauseResponses
          : undefined;
      const pauseResponses = asked?.pauseResponses ?? carriedAnswers;
      // A worktree run's repository steps follow its layout (CAN-6739). A
      // read that failed is tried again rather than started unbrokered: its
      // steps would be refused for good. A worktree found gone has none.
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
      // A brokered run's commits are its person's (CAN-6739): the sandbox's
      // checkout has no Git identity of its own. A lookup that failed is
      // tried again rather than started without one: every commit would
      // fail. The staged environment is the run's own and wins.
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
      // The run's model registry snapshot (CAN-6747). A read that failed is
      // tried again rather than started without it: the host would refuse
      // the run's model steps for good.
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
      // A resumed run's start carries no secrets: its resume does.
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
        // The pipeline's saved data reaches each incarnation before its
        // start (CAN-6317), once.
        const data = run === null ? null : cloudRunPipelineDataOf(run);
        if (data !== null && !incarnation.dataRestored) {
          // The runner answers busy once its run has started on the data
          // (an earlier attempt, here or in a worker this one took over
          // from, restored it), and while an earlier import still unpacks:
          // wait for an import to finish.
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
          // Still busy: only a run that started has the data. A start sent
          // while an import unpacks would spend the run's one-shot secret
          // grants and fail, so the launch is tried again later instead; a
          // read spends nothing.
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
        // The run's plugin collections reach every incarnation before its
        // start, a replayed one included (CAN-6439). An earlier attempt's
        // install may still run on the runner, which refuses a delivery from
        // its first chunk meanwhile: once one was sent, a refusal is tried
        // again on the backoff rather than ending the launch.
        const resent = incarnation.capabilitiesSent;
        incarnation.capabilitiesSent = true;
        try {
          // In the incarnation's one queue, so a child's delivery never
          // overlaps the run's own.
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
          // The runner answers busy while an earlier import (one whose
          // answer was lost) still restores the run, and once the restored
          // run has started (an earlier attempt, here or in a worker this
          // one took over from): wait for a restore to finish, then let the
          // keyed start tell them apart.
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
          // The runner refuses a start while an import of the run is still
          // staged or restoring (`handoffs.restoring`): the launch is tried
          // again on the backoff, and nothing is resumed meanwhile.
          if ((busy || dataBusy) && startFailed(error))
            return {
              ok: false,
              error: 'transient',
              message: 'The runner is still restoring the run.',
            };
          throw error;
        }
        // A start the runner took over a busy import: no restore was under
        // way (it would have refused the start), so the run was restored
        // and started by an earlier attempt, and the keyed start joined it.
        if (busy) incarnation.imported = true;
        if (dataBusy) incarnation.dataRestored = true;
        if (resuming) {
          // A person's resume that names no pauses keeps the protocol's
          // default: the runner resumes every pause it can, as it would for
          // their resume of a run with a sandbox. Otherwise the restored run
          // resumes what its rollover or release paused, and what the
          // person's resume names and answers; any other pause a person must
          // answer stays. Either is fixed for the incarnation, so a retry
          // sends the same resume under the same id.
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
          // A person's request stays until the run's supervision is saved
          // running, so a replayed launch sends the same resume under the
          // same id.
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
      // A resume carries the secrets its run goes on with, and replaces the
      // run's: the start's one-shot grant is spent, so a run with secrets (or
      // one whose staging this worker can't read) is resumed on a new
      // incarnation instead, whose activation grants that resume. A staging
      // read that failed is tried again.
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
              // A fixed length whatever the pauses: replays of the same
              // pauses carry the same id.
              requestId: `resume:${ref.operationId}:${createHash('sha256')
                .update(ids.join(','))
                .digest('hex')}`,
              // Every recoverable pause when none is named transient.
              ...(ids.length === 0 ? {} : { statusReasonIds: ids }),
              allowStaleNoop: true,
              // The supervisor's backoff resumes it, as desktop's
              // auto-resume scheduler does.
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
      // Nothing is stored that the guard has not seen.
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
        // The pipeline's data and the steps' transcripts as they stand at
        // the checkpoint (CAN-6317, CAN-6421).
        await keepRunData(ref, client, kept, 'checkpoint');
        return { ok: true };
      } catch (error) {
        // A save that failed may leave the run running on this incarnation
        // (a park that gives up): a step withdrawn from then on ends its
        // delegated child again.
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
      // Nothing is kept that the guard has not seen; the run ends without.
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
      // Only the incarnations whose runner launched and that this process
      // still holds: one whose runner hasn't launched yet has nothing to
      // answer. A relay outage that ended the ingest keeps it here, so the
      // outage reads as missed heartbeats.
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
