import { z } from 'zod';

import { CanopyJsonValueSchema } from '../errors';
import { boundedRecord } from '../bounded-record';
import {
  CanopyChildEnvironmentSchema,
  type WorkerPipelineHostLaunch,
  WorkerPipelineLaunchEventSchema,
  WorkerPipelineLaunchInputsSchema,
  WorkerPipelineLaunchSnapshotSchema,
  WORKER_PIPELINE_LAUNCH_SNAPSHOT_MAX_KEYS,
  WORKER_PIPELINE_PACKAGE_DIGEST_PATTERN,
  WorkerPipelineModelAliasResolutionsSchema,
  WorkerPipelineModelCatalogSchema,
  WorkerPipelinePluginCollectionSnapshotsSchema,
} from '../host-execution';

export const WORKER_PIPELINE_CONTENT_HASH_PATTERN = /^[a-f0-9]{64}$/;

export const WORKER_PIPELINE_LEASE_TTL_MAX_MS = 2_147_483_647;

export const WorkerPipelineDefinitionPinSchema = z.strictObject({
  contentHash: z.string().regex(WORKER_PIPELINE_CONTENT_HASH_PATTERN),
  packageDigest: z
    .string()
    .regex(WORKER_PIPELINE_PACKAGE_DIGEST_PATTERN)
    .nullable(),
});

export const WorkerPipelinePortableLaunchSchema = z.strictObject({
  definition: z.strictObject({
    pin: WorkerPipelineDefinitionPinSchema,
    snapshot: boundedRecord(
      WorkerPipelineLaunchSnapshotSchema,
      WORKER_PIPELINE_LAUNCH_SNAPSHOT_MAX_KEYS,
    ),
  }),
  inputs: WorkerPipelineLaunchInputsSchema.optional(),
  event: WorkerPipelineLaunchEventSchema.optional(),
  env: CanopyChildEnvironmentSchema,
  ownerBound: z.boolean().optional(),
  repositoryActions: z.literal('brokered').optional(),
  isolatedJobs: z.enum(['owner', 'variant']).optional(),
  isolatedVariantJob: z.string().min(1).max(512).optional(),
  modelCatalog: WorkerPipelineModelCatalogSchema.optional(),
  modelConfig: CanopyJsonValueSchema.optional(),
  modelAliasPreferences: CanopyJsonValueSchema.optional(),
  modelAliasResolutions: WorkerPipelineModelAliasResolutionsSchema.optional(),
  pluginCollectionPreferences: CanopyJsonValueSchema.optional(),
  pluginCollectionSnapshots:
    WorkerPipelinePluginCollectionSnapshotsSchema.optional(),
  sharedPipelineSource: CanopyJsonValueSchema.optional(),
  curatedPipelineSource: CanopyJsonValueSchema.optional(),
  initiator: CanopyJsonValueSchema.optional(),
  agentOrigin: CanopyJsonValueSchema.optional(),
  botModeOrigins: CanopyJsonValueSchema.optional(),
  delegationLease: z.strictObject({
    leaseTtlMs: z.number().int().min(1).max(WORKER_PIPELINE_LEASE_TTL_MAX_MS),
  }),
});
export type WorkerPipelinePortableLaunch = z.output<
  typeof WorkerPipelinePortableLaunchSchema
>;

type WorkerPipelineHostOnlyLaunchMember = Exclude<
  keyof WorkerPipelineHostLaunch,
  keyof WorkerPipelinePortableLaunch
>;

export const WORKER_PIPELINE_PORTABLE_LAUNCH_HOST_MEMBERS = Object.freeze({
  pipeline: 'Crosses as definition.snapshot, with its pin.',
  parent: 'Local execution lineage. A remote runner places its own children.',
  childPipelineAuthorizations:
    'Local lookups and locators include host paths. A remote owner admits its own children.',
  codexPlugins:
    "The desktop app resolves a Codex step's skills and plugins on this computer. A remote runner uses its own.",
  childWorkflows:
    'The desktop app answers for local children. A remote owner admits its own children.',
  childFolders:
    "Core checks local children against this computer's project records. A remote owner places its own children.",
  pipelineSource:
    'Names another worktree on this computer, by its host path. A remote owner admits its own children.',
  runtimeModels:
    'The desktop app that owns the run answers for a model picked while it runs. A remote owner admits its own.',
  pipelinePackage:
    "Names this computer's install record and package cache. A remote runner fetches the package its definition pin names.",
  claudeWorkerStrictMcp:
    "Asks the desktop app's own launch gate before each step. A remote runner has no Claude terminal worker to stand in for.",
  planPath:
    'A host path: a remote run gets a copy of the plan its event brings.',
  eventFiles:
    "Bytes the desktop app read on this computer. A remote run takes its plan and task as the event's text.",
  cwd: 'A host path: the runner runs in its own checkout.',
  bundledActionsDir: 'A host path: the runner stages its own bundled actions.',
  repoPath: 'A host path: the runner runs in its own checkout.',
  pipelineFileDir: 'A host path: the runner unpacks the pinned package.',
  pipelineDataDir: 'A host path under the runner data root.',
  assetsDir: 'A host path: the runner unpacks the pinned package.',
  assetPaths: 'Host paths: the runner unpacks the pinned package.',
  executionCheckoutRoot: 'A host path under the runner data root.',
  globalWorkspaceDir:
    "A host path: the runner names the pipeline's kept workspace under its data root.",
  secretEnv: 'Secret values: they cross only by reference in `secrets`.',
  nativeRouteEvidence:
    'A local desktop resolver observation; remote owners require their own routing authority and delegation fence.',
  nativeRouteBlockers:
    'Local resolver diagnostics; a remote runner assesses its own effective routing dependencies.',
  nativeSetupFailure:
    'Local start-time resource admission diagnostics; the runner checks its own setup.',
  nativeStartSetup:
    'Host-local setup snapshots and fact projections; a remote runner must establish its own resource admission.',
  target: 'Carries the worktree path; the runner derives it from runScope.',
  pipelinePreferenceLocator:
    'A file locator is a host path; the pin identifies the definition.',
  nodeProcess: 'The runner stages its own Node runtime for `node` steps.',
  tsxRuntime: 'The runner stages its own tsx CLI for `tsx` steps.',
  providerBinaries: 'The runner stages its own provider CLIs.',
  bundledResourcesDir:
    'A host path: the runner stages its own bundled resources and their builtin:app skills.',
  codexEnvironment:
    "The primary's Codex app-server environment; the runner builds its own.",
  runtimeActions:
    'Lets a local start carry actions only its checkout can settle. A cloud start is refused for them instead.',
  modelProviders:
    'The desktop app checked these models. A remote owner admits its own.',
  modelTurns:
    'The desktop app runs these model turns. A remote owner has no such runtimes.',
  precommitHooks:
    "Electron main runs the precommit-failure hook; a cloud run's host reports it to its owner under repositoryActions instead (CAN-6739).",
} as const satisfies Record<WorkerPipelineHostOnlyLaunchMember, string>);
