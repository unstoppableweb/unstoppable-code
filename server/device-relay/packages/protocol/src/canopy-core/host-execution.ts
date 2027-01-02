import { WorkerPipelineSetupFailureSchema } from './pipeline-setup-failure';
import { z } from 'zod';
import {
  PIPELINE_SURVIVAL_BLOCKER_CODES,
  WorkerPipelineNativeRouteEvidenceSchema,
} from './pipeline-native-routing';

import {
  CanopyJsonValueSchema,
  canopyJsonValueSchemaWithin,
  type CanopyJsonValue,
} from './errors';
import { utf8ByteLength } from './utf8-length';
import { boundedRecord } from './bounded-record';
import { workerPipelineAnswersSchema } from './pipeline-answers';

export const CANOPY_HOST_EXECUTION_MEMBER = '_execution';

export const CANOPY_PIPELINE_CONTROL_OPERATIONS = Object.freeze([
  'worker.pipeline.execution.resume',
  'worker.pipeline.execution.retry',
  'worker.pipeline.matrixJob.retry',
  'worker.pipeline.matrixVariant.cancel',
] as const);

export const CANOPY_HOST_EXECUTION_OPERATIONS: ReadonlySet<string> = new Set([
  'worker.git.branch.list',
  'worker.git.remote.get',
  'worker.git.worktree.health.get',
  'worker.git.mergeBase.get',
  'worker.git.branch.publication.get',
  'worker.git.diff.get',
  'core.review.get',
  'worker.git.checkout',
  'worker.git.branch.create',
  'worker.git.branch.rename',
  'worker.git.branch.delete',
  'worker.git.fetch',
  'worker.git.pull',
  'worker.git.commit',
  'worker.git.push',
  'worker.git.merge',
  'worker.git.repository.initialize',
  'worker.git.repository.clone',
  'worker.git.worktree.add',
  'worker.git.worktree.remove',
  'worker.git.worktree.prune',
  'worker.git.checkout.file.revert',
  'worker.git.checkout.snapshot.restore',
  'worker.git.checkout.turnRef.persist',
  'worker.git.checkout.reset',
  'worker.git.checkout.clean',
  'worker.git.checkout.paths.restore',
  'worker.git.checkout.paths.remove',
  'worker.git.patch.apply',
  'worker.git.remote.attach',
  'worker.git.checkout.repoShadow.ensure',
  'worker.git.checkout.repoShadow.reconcile',
  'worker.script.execute',
  'core.worktree.repair',
  'core.worktree.create',
  'core.initiatedWork.hookRun.start',
  'worker.pipeline.execution.start',
  'worker.pipeline.hostRequest.respond',
  ...CANOPY_PIPELINE_CONTROL_OPERATIONS,
  'core.ollama.state.get',
  'core.ollama.models.refresh',
  'core.ollama.model.install',
  'core.ollama.model.remove',
  'core.ollama.configuration.set',
  'core.ollama.executablePath.set',
  'core.ollama.installation.detect',
  'core.ollama.install',
  'core.ollama.server.prepare',
  'core.ollama.environment.refresh',
  'worker.agent.provider.antigravityRuntime.discoverModels',
]);

export const CANOPY_HOST_EXECUTION_LIMITS = Object.freeze({
  entries: 1_024,
  bytes: 256 * 1024,
});

function withinLimits(
  environment: Readonly<Record<string, string>>,
  limits: { entries: number; bytes: number },
): boolean {
  const entries = Object.entries(environment);
  if (entries.length > limits.entries) return false;
  let bytes = 0;
  for (const [key, value] of entries) {
    bytes += utf8ByteLength(key) + utf8ByteLength(value) + 2;
    if (bytes > limits.bytes) return false;
  }
  return true;
}

const EnvironmentKeySchema = z
  .string()
  .min(1)
  .refine((key) => !key.includes('\0') && !key.includes('='));
const EnvironmentValueSchema = z
  .string()
  .refine((value) => !value.includes('\0'));

function childEnvironmentSchema(limits: {
  entries: number;
  bytes: number;
}): z.ZodRecord<z.ZodString, z.ZodString> {
  const message = 'The child environment exceeds its limits.';
  return boundedRecord(
    z
      .record(EnvironmentKeySchema, EnvironmentValueSchema)
      .refine((env) => withinLimits(env, limits), message),
    limits.entries,
    message,
  );
}

export const CanopyChildEnvironmentSchema = childEnvironmentSchema(
  CANOPY_HOST_EXECUTION_LIMITS,
);

export const WORKER_PIPELINE_ENVIRONMENT_LIMITS = Object.freeze({
  entries: 4096,
  bytes: 1024 * 1024,
});

export const WorkerPipelineEnvironmentSchema = childEnvironmentSchema(
  WORKER_PIPELINE_ENVIRONMENT_LIMITS,
);

export const CANOPY_PIPELINE_LAUNCH_OPERATION =
  'worker.pipeline.execution.start';

export const WORKER_PIPELINE_LAUNCH_SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024;
export const WORKER_PIPELINE_LAUNCH_SNAPSHOT_MAX_KEYS = 1_000;

const WORKER_PIPELINE_LAUNCH_SNAPSHOT_MAX_DEPTH = 64;

function isSnapshotValue(
  value: unknown,
  depth: number,
  ancestors: Set<object>,
): value is CanopyJsonValue {
  if (value === null || typeof value === 'string') return true;
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object') return false;
  if (depth >= WORKER_PIPELINE_LAUNCH_SNAPSHOT_MAX_DEPTH) return false;
  if (ancestors.has(value)) return false;
  ancestors.add(value);
  try {
    if (Array.isArray(value))
      return value.every((entry) =>
        isSnapshotValue(entry, depth + 1, ancestors),
      );
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    if (Object.getOwnPropertySymbols(value).length > 0) return false;
    return Object.values(value).every((entry) =>
      isSnapshotValue(entry, depth + 1, ancestors),
    );
  } finally {
    ancestors.delete(value);
  }
}

export const WORKER_PIPELINE_MODEL_CATALOG_MAX_BYTES = 1_048_576;

const modelRegistryValue = z
  .string()
  .min(1)
  .max(WORKER_PIPELINE_MODEL_CATALOG_MAX_BYTES);

export const WorkerPipelineModelCatalogSchema = z
  .strictObject({
    CLAUDE_MODELS: modelRegistryValue.optional(),
    CODEX_MODELS: modelRegistryValue.optional(),
    OLLAMA_MODELS: modelRegistryValue.optional(),
    MODEL_ALIASES: modelRegistryValue.optional(),
    MODEL_CATALOG: modelRegistryValue,
    MODEL_HARNESS_ASSIGNMENTS: modelRegistryValue,
    MODEL_THINKING_LEVELS: modelRegistryValue.optional(),
  })
  .refine(
    (catalog) =>
      Object.values(catalog).reduce(
        (total, value) => total + (value ? utf8ByteLength(value) : 0),
        0,
      ) <= WORKER_PIPELINE_MODEL_CATALOG_MAX_BYTES,
    'The model catalog exceeds its limit.',
  );

export const WORKER_PIPELINE_MODEL_ALIAS_RESOLUTIONS_MAX_ENTRIES = 256;
export const WORKER_PIPELINE_PLUGIN_COLLECTION_SNAPSHOTS_MAX_ENTRIES = 64;
export const WORKER_PIPELINE_LAUNCH_INPUTS_MAX_ENTRIES = 256;

export const WorkerPipelineModelAliasResolutionsSchema = boundedRecord(
  z.record(
    z.string().min(1).max(256),
    z.strictObject({
      base: z.string().min(1).max(512),
      plugins: z.boolean(),
      codexPlugins: z.literal(true).optional(),
    }),
  ),
  WORKER_PIPELINE_MODEL_ALIAS_RESOLUTIONS_MAX_ENTRIES,
);

export const WorkerPipelinePluginCollectionSnapshotsSchema = boundedRecord(
  z.record(z.string().min(1).max(256), CanopyJsonValueSchema),
  WORKER_PIPELINE_PLUGIN_COLLECTION_SNAPSHOTS_MAX_ENTRIES,
);

export const WorkerPipelineLaunchInputsSchema = boundedRecord(
  z.record(z.string().min(1).max(256), z.string().max(65_536)),
  WORKER_PIPELINE_LAUNCH_INPUTS_MAX_ENTRIES,
);

export const WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES = 1024 * 1024;

const withinEventTextLimit = (text: string): boolean =>
  utf8ByteLength(text) <= WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES;
const EVENT_TEXT_LIMIT_MESSAGE = 'The text exceeds its limit.';
const launchEventText = z
  .string()
  .min(1)
  .refine(withinEventTextLimit, EVENT_TEXT_LIMIT_MESSAGE);

export const WorkerPipelineLaunchEventSchema = z.discriminatedUnion('name', [
  z.strictObject({
    name: z.literal('plan_ready'),
    planText: launchEventText,
    planId: z.string().min(1).max(512).optional(),
  }),
  z.strictObject({
    name: z.literal('task_ready'),
    taskText: launchEventText,
    planText: z
      .string()
      .refine(withinEventTextLimit, EVENT_TEXT_LIMIT_MESSAGE)
      .optional(),
  }),
]);
export type WorkerPipelineLaunchEvent = z.output<
  typeof WorkerPipelineLaunchEventSchema
>;

const eventPlanId = z.string().min(1).max(512);
const eventFileCopy = z.enum(['missing', 'empty', 'sent']);

export const WORKER_PIPELINE_EVENT_FILES_MAX_BYTES = 4 * 1024 * 1024;
export const WORKER_PIPELINE_EVENT_FILE_PART_BYTES = 768 * 1024;

const eventFile = z.strictObject({
  bytes: z.number().int().min(1).max(WORKER_PIPELINE_EVENT_FILES_MAX_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  parts: z
    .array(
      z
        .string()
        .min(1)
        .max((WORKER_PIPELINE_EVENT_FILE_PART_BYTES / 3) * 4),
    )
    .min(1)
    .max(
      Math.ceil(
        WORKER_PIPELINE_EVENT_FILES_MAX_BYTES /
          WORKER_PIPELINE_EVENT_FILE_PART_BYTES,
      ),
    ),
});

export const WorkerPipelineEventFilesSchema = z
  .strictObject({ plan: eventFile.optional(), task: eventFile.optional() })
  .refine(
    ({ plan, task }) =>
      (plan?.bytes ?? 0) + (task?.bytes ?? 0) <=
      WORKER_PIPELINE_EVENT_FILES_MAX_BYTES,
    'The plan and task files exceed their combined limit.',
  );
export type WorkerPipelineEventFiles = z.output<
  typeof WorkerPipelineEventFilesSchema
>;

export function isWorkerPipelineEventFileName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 4096 &&
    !name.includes('\0') &&
    !/^(?:[\\/]|[A-Za-z]:)/.test(name)
  );
}
const eventFileName = z.string().refine(isWorkerPipelineEventFileName);

const givenCount = (...values: readonly unknown[]): number =>
  values.filter((value) => value !== undefined).length;

export const WorkerPipelineHostLaunchEventSchema = z.discriminatedUnion(
  'name',
  [
    z.strictObject({ name: z.literal('dispatch'), planId: eventPlanId }),
    z
      .strictObject({
        name: z.literal('plan_ready'),
        planText: launchEventText.optional(),
        planCopy: eventFileCopy.optional(),
        planName: eventFileName.optional(),
        planId: eventPlanId.optional(),
      })
      .refine(
        ({ planText, planCopy, planName }) =>
          givenCount(planText, planCopy, planName) <= 1,
        'A plan is text, a copy or a relative name.',
      ),
    z
      .strictObject({
        name: z.literal('task_ready'),
        taskText: launchEventText.optional(),
        taskCopy: eventFileCopy.optional(),
        taskName: eventFileName.optional(),
        planText: z
          .string()
          .refine(withinEventTextLimit, EVENT_TEXT_LIMIT_MESSAGE)
          .optional(),
        planCopy: z.literal('sent').optional(),
        planName: eventFileName.optional(),
      })
      .refine(
        ({ taskText, taskCopy, taskName }) =>
          givenCount(taskText, taskCopy, taskName) === 1,
        'A task is text, a copy or a relative name.',
      )
      .refine(
        ({ planText, planCopy, planName }) =>
          givenCount(planText, planCopy, planName) <= 1,
        'A plan is text, a copy or a relative name.',
      ),
  ],
);
export type WorkerPipelineHostLaunchEvent = z.output<
  typeof WorkerPipelineHostLaunchEventSchema
>;

const isHostPath = (value: string): boolean =>
  (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)) &&
  !/^[\\/]{2}/.test(value) &&
  !value.includes('\0');

export const WORKER_PIPELINE_HOST_PATH_MAX_LENGTH = 4096;

const HostPathSchema = z
  .string()
  .min(2)
  .max(WORKER_PIPELINE_HOST_PATH_MAX_LENGTH)
  .refine(isHostPath);

const HostRunPathSchema = z
  .string()
  .min(2)
  .max(WORKER_PIPELINE_HOST_PATH_MAX_LENGTH)
  .refine(
    (value) =>
      isHostPath(value) ||
      (/^\\\\[^\\/?.][^\\/]*\\[^\\/]/.test(value) && !value.includes('\0')),
  );

const snapshot = z
  .record(z.string(), z.unknown())
  .refine(
    (pipeline) =>
      Object.values(pipeline).every((value) =>
        isSnapshotValue(value, 1, new Set()),
      ),
    { message: 'Expected JSON-safe data.', abort: true },
  );

export const WorkerPipelineLaunchSnapshotSchema = snapshot.refine(
  (pipeline) =>
    utf8ByteLength(JSON.stringify(pipeline)) <=
    WORKER_PIPELINE_LAUNCH_SNAPSHOT_MAX_BYTES,
  'The pipeline snapshot exceeds its limit.',
);

export const WORKER_PIPELINE_CHILD_AUTHORIZATIONS_MAX_ENTRIES = 1024;

const standardLaunch = z.strictObject({
  pipeline: WorkerPipelineLaunchSnapshotSchema,
  parent: z
    .strictObject({
      parentExecutionId: z.string().min(1).max(256),
      parentStepId: z.string().min(1).max(512),
      parentAttempt: z.number().int().nonnegative().optional(),
      parentIteration: z.number().int().positive().optional(),
      depth: z.number().int().positive(),
    })
    .optional(),
  childPipelineAuthorizations: z
    .array(
      z.strictObject({
        request: z
          .string()
          .min(1)
          .max(WORKER_PIPELINE_LAUNCH_SNAPSHOT_MAX_BYTES),
        identity: z.string().min(1).max(32768),
        contentHash: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    )
    .max(WORKER_PIPELINE_CHILD_AUTHORIZATIONS_MAX_ENTRIES)
    .refine(
      (entries) =>
        utf8ByteLength(JSON.stringify(entries)) <=
        WORKER_PIPELINE_LAUNCH_SNAPSHOT_MAX_BYTES,
    )
    .optional(),
  cwd: HostRunPathSchema,
  bundledActionsDir: HostPathSchema,
  repoPath: HostRunPathSchema.optional(),
  pipelineFileDir: HostRunPathSchema.optional(),
  pipelineDataDir: HostRunPathSchema.optional(),
  assetsDir: HostRunPathSchema.optional(),
  assetPaths: z
    .record(z.string().min(1).max(256), HostRunPathSchema)
    .refine((paths) => Object.keys(paths).length <= 64)
    .optional(),
  executionCheckoutRoot: HostRunPathSchema.nullable().optional(),
  globalWorkspaceDir: HostPathSchema.optional(),
  env: CanopyChildEnvironmentSchema,
  secretEnv: CanopyChildEnvironmentSchema,
  inputs: WorkerPipelineLaunchInputsSchema.optional(),
  event: WorkerPipelineLaunchEventSchema.optional(),
  planPath: HostRunPathSchema.optional(),
  target: CanopyJsonValueSchema.optional(),
  pipelinePreferenceLocator: CanopyJsonValueSchema.optional(),
  sharedPipelineSource: CanopyJsonValueSchema.optional(),
  curatedPipelineSource: CanopyJsonValueSchema.optional(),
  initiator: CanopyJsonValueSchema.optional(),
  agentOrigin: CanopyJsonValueSchema.optional(),
  botModeOrigins: CanopyJsonValueSchema.optional(),
  ownerBound: z.boolean().optional(),
  nativeRouteEvidence: WorkerPipelineNativeRouteEvidenceSchema.optional(),
  nativeRouteBlockers: z
    .array(z.enum(PIPELINE_SURVIVAL_BLOCKER_CODES))
    .max(32)
    .optional(),
  nativeSetupFailure: WorkerPipelineSetupFailureSchema.optional(),
  nativeStartSetup: canopyJsonValueSchemaWithin(2 * 1024 * 1024).optional(),
  nodeProcess: z
    .strictObject({
      command: HostPathSchema,
      env: z
        .record(z.string().min(1).max(256), z.string().max(4096))
        .optional(),
    })
    .optional(),
  modelConfig: CanopyJsonValueSchema.optional(),
  providerBinaries: z
    .strictObject({ claude: HostPathSchema, codex: HostPathSchema })
    .optional(),
  bundledResourcesDir: HostPathSchema.optional(),
  tsxRuntime: HostPathSchema.optional(),
  modelCatalog: WorkerPipelineModelCatalogSchema.optional(),
  precommitHooks: z.literal('owner').optional(),
  repositoryActions: z.literal('brokered').optional(),
  codexPlugins: z.literal('owner').optional(),
  childWorkflows: z.literal('owner').optional(),
  childFolders: z.literal('checked').optional(),
  pipelineSource: z
    .strictObject({
      worktreeId: z.string().min(1).max(512),
      cwd: HostRunPathSchema,
      filePath: HostRunPathSchema,
    })
    .optional(),
  runtimeActions: z.literal('check').optional(),
  runtimeModels: z.literal('owner').optional(),
  modelProviders: z.literal('owner').optional(),
  modelTurns: z.literal('owner').optional(),
  isolatedJobs: z.enum(['owner', 'variant']).optional(),
  isolatedVariantJob: z.string().min(1).max(512).optional(),
  codexEnvironment: z
    .strictObject({
      environment: CanopyChildEnvironmentSchema,
      logicalWorkspaceEnvironmentId: z.string().min(1).max(512),
    })
    .optional(),
  modelAliasPreferences: CanopyJsonValueSchema.optional(),
  modelAliasResolutions: WorkerPipelineModelAliasResolutionsSchema.optional(),
  pluginCollectionPreferences: CanopyJsonValueSchema.optional(),
  pluginCollectionSnapshots:
    WorkerPipelinePluginCollectionSnapshotsSchema.optional(),
});

export const WORKER_PIPELINE_HOST_LAUNCH_LIMITS = Object.freeze({
  definitionBytes: 8 * 1024 * 1024,
  inputs: 1024,
  inputNameLength: 1024,
  inputLength: 1024 * 1024,
  inputsLength: WORKER_PIPELINE_LAUNCH_INPUTS_MAX_ENTRIES * 65_536,
  assetPaths: 256,
  modelAliases: 1024,
  preferencesBytes: 1024 * 1024,
  pluginCollections: 256,
  pluginCollectionsBytes: 8 * 1024 * 1024,
});
const hostLimits = WORKER_PIPELINE_HOST_LAUNCH_LIMITS;
const hostPreferences = canopyJsonValueSchemaWithin(
  hostLimits.preferencesBytes,
);

export const WORKER_PIPELINE_PACKAGE_YAML_MAX_BYTES = 10 * 1024 * 1024;

export const WORKER_PIPELINE_PACKAGE_DIGEST_PATTERN =
  /^pp:v1:[A-Za-z0-9_-]{43}$/;

export const WorkerPipelineLaunchPackageSchema = z.strictObject({
  digest: z.string().regex(WORKER_PIPELINE_PACKAGE_DIGEST_PATTERN),
  rawPipeline: z
    .string()
    .min(1)
    .refine(
      (text) => utf8ByteLength(text) <= WORKER_PIPELINE_PACKAGE_YAML_MAX_BYTES,
      'The workflow YAML exceeds its limit.',
    ),
  source: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('pipeline'),
      localPipelineId: z.string().min(1).max(512),
    }),
    z.strictObject({
      kind: z.literal('automation'),
      localAutomationId: z.string().min(1).max(512),
    }),
    z.strictObject({
      kind: z.literal('shared'),
      remoteId: z.string().min(1).max(512),
    }),
    z.strictObject({
      kind: z.literal('curated'),
      key: z.string().min(1).max(512),
    }),
  ]),
  cacheLane: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export type WorkerPipelineLaunchPackage = z.output<
  typeof WorkerPipelineLaunchPackageSchema
>;

export const WorkerPipelineHostLaunchSchema = standardLaunch.extend({
  pipelinePackage: WorkerPipelineLaunchPackageSchema.optional(),
  claudeWorkerStrictMcp: z.literal(true).optional(),
  event: WorkerPipelineHostLaunchEventSchema.optional(),
  eventFiles: WorkerPipelineEventFilesSchema.optional(),
  pipeline: snapshot.refine(
    (pipeline) =>
      utf8ByteLength(JSON.stringify(pipeline)) <= hostLimits.definitionBytes,
    'The pipeline snapshot exceeds its limit.',
  ),
  inputs: boundedRecord(
    z
      .record(
        z.string().min(1).max(hostLimits.inputNameLength),
        z.string().max(hostLimits.inputLength),
      )
      .refine(
        (values) =>
          Object.values(values).reduce(
            (total, value) => total + value.length,
            0,
          ) <= hostLimits.inputsLength,
        'The workflow inputs exceed their combined limit.',
      ),
    hostLimits.inputs,
  ).optional(),
  env: WorkerPipelineEnvironmentSchema,
  assetPaths: boundedRecord(
    z.record(z.string().min(1).max(256), HostRunPathSchema),
    hostLimits.assetPaths,
  ).optional(),
  modelConfig: hostPreferences.optional(),
  modelAliasPreferences: hostPreferences.optional(),
  pluginCollectionPreferences: hostPreferences.optional(),
  modelAliasResolutions: boundedRecord(
    z.record(
      WorkerPipelineModelAliasResolutionsSchema.keyType,
      WorkerPipelineModelAliasResolutionsSchema.valueType,
    ),
    hostLimits.modelAliases,
  ).optional(),
  pluginCollectionSnapshots: boundedRecord(
    z
      .record(z.string().min(1).max(256), hostPreferences)
      .refine(
        (snapshots) =>
          utf8ByteLength(JSON.stringify(snapshots)) <=
          hostLimits.pluginCollectionsBytes,
        'The workflow plugin collections exceed their combined limit.',
      ),
    hostLimits.pluginCollections,
  ).optional(),
});

export type WorkerPipelineHostLaunch = z.output<
  typeof WorkerPipelineHostLaunchSchema
>;

export const PIPELINE_HOST_STEP_PATH_OUTPUTS = [
  'path',
  'setup_log_file',
  'setup_results_file',
  'reply_file',
  'screenshots_dir',
] as const;

export const WorkerPipelineHostStepValuesSchema = z.strictObject({
  pathOutputs: z.partialRecord(
    z.enum(PIPELINE_HOST_STEP_PATH_OUTPUTS),
    z.union([HostPathSchema, z.literal('')]),
  ),
  timeout: z.enum(['none', 'finalized', 'unfinalized']),
  errorMessage: z.string().min(1).max(8192).optional(),
  invalidChatSend: z.literal(true).optional(),
});
export type WorkerPipelineHostStepValues = z.output<
  typeof WorkerPipelineHostStepValuesSchema
>;

export const CANOPY_PIPELINE_OWNER_VALUES_OPERATION =
  'worker.pipeline.hostRequest.respond';

export const WORKER_PIPELINE_OWNER_VALUES_JSON_MAX_BYTES = 256 * 1024;

const ownerValueJson = canopyJsonValueSchemaWithin(
  WORKER_PIPELINE_OWNER_VALUES_JSON_MAX_BYTES,
);

const standardOwnerValues = z.strictObject({
  requestId: z.string().min(1).max(3072),
  env: CanopyChildEnvironmentSchema.optional(),
  codexConfig: z
    .record(z.string(), ownerValueJson)
    .refine(
      (value) =>
        utf8ByteLength(JSON.stringify(value)) <=
        WORKER_PIPELINE_OWNER_VALUES_JSON_MAX_BYTES,
      'The Codex provider block exceeds its limit.',
    )
    .optional(),
  ledgerSubprocessTools: z
    .strictObject({
      mcpServers: z
        .record(z.string().min(1).max(256), ownerValueJson)
        .refine((value) => Object.keys(value).length <= 64)
        .refine(
          (value) =>
            utf8ByteLength(JSON.stringify(value)) <=
            WORKER_PIPELINE_OWNER_VALUES_JSON_MAX_BYTES,
        ),
      allowedTools: z.array(z.string().min(1).max(512)).max(256),
      secretValues: z.array(z.string().min(1).max(4096)).max(64),
    })
    .optional(),
  codexPlugins: z
    .strictObject({
      mcpServers: z
        .record(z.string().min(1).max(256), ownerValueJson)
        .refine(
          (value) =>
            utf8ByteLength(JSON.stringify(value)) <=
            WORKER_PIPELINE_OWNER_VALUES_JSON_MAX_BYTES,
          "The Codex step's MCP servers exceed their limit.",
        ),
    })
    .optional(),
  mcpAuthorization: z
    .strictObject({ authorization: z.string().min(1).max(16_384) })
    .optional(),
});

export const WorkerPipelineOwnerValuesSchema = standardOwnerValues.extend({
  displacedLaunch: z
    .strictObject({
      env: WorkerPipelineEnvironmentSchema,
      terminalSecretValues: z
        .array(z.string().max(1024 * 1024))
        .max(4096)
        .refine(
          (values) => utf8ByteLength(JSON.stringify(values)) <= 1024 * 1024,
          'The terminal secret values exceed their combined limit.',
        ),
      pipelinesGlobalInstructions: z
        .string()
        .max(1024 * 1024)
        .optional(),
    })
    .optional(),
});
export type WorkerPipelineOwnerValues = z.output<
  typeof WorkerPipelineOwnerValuesSchema
>;

const pipelineControl = z.strictObject({
  secretEnv: CanopyChildEnvironmentSchema,
  claimRevision: z
    .string()
    .regex(/^\d{1,40}(?::\d{1,40}){3}\/(?:0|\d{1,40}(?::\d{1,40}){3})$/)
    .optional(),
  env: CanopyChildEnvironmentSchema.optional(),
  codexEnvironment: z
    .strictObject({
      environment: CanopyChildEnvironmentSchema,
      logicalWorkspaceEnvironmentId: z.string().min(1).max(512),
    })
    .optional(),
  holdPaused: z.literal(true).optional(),
});

const pipelineMatrixRetryControl = pipelineControl.extend({
  keepsStarter: z.literal(true).optional(),
});

const pipelineRetryControl = pipelineMatrixRetryControl.extend({
  remoteCommand: z.literal(true).optional(),
});

const pipelineResumeControl = pipelineRetryControl.extend({
  cwd: HostRunPathSchema.optional(),
  repoPath: HostRunPathSchema.optional(),
  inputs: WorkerPipelineLaunchInputsSchema.optional(),
  inputAnswers: workerPipelineAnswersSchema().optional(),
});

export type WorkerPipelineControlExecution = z.output<
  typeof pipelineResumeControl
>;

export const CANOPY_PIPELINE_CONTROL_MEMBER_OPERATIONS = Object.freeze({
  remoteCommand: [
    'worker.pipeline.execution.resume',
    'worker.pipeline.execution.retry',
  ],
  cwd: ['worker.pipeline.execution.resume'],
  repoPath: ['worker.pipeline.execution.resume'],
  inputs: ['worker.pipeline.execution.resume'],
  inputAnswers: ['worker.pipeline.execution.resume'],
  keepsStarter: [
    'worker.pipeline.execution.resume',
    'worker.pipeline.execution.retry',
    'worker.pipeline.matrixJob.retry',
  ],
} as const satisfies Partial<
  Record<
    keyof WorkerPipelineControlExecution,
    readonly (typeof CANOPY_PIPELINE_CONTROL_OPERATIONS)[number][]
  >
>);

export const WORKER_PIPELINE_CONTROL_LAUNCH_REVISIONS = {
  'worker.pipeline.execution.resume': 3,
  'worker.pipeline.execution.retry': 3,
  'worker.pipeline.matrixJob.retry': 2,
  'worker.pipeline.matrixVariant.cancel': 2,
} as const satisfies Record<
  (typeof CANOPY_PIPELINE_CONTROL_OPERATIONS)[number],
  number
>;

export const WORKER_PIPELINE_CONTROL_CLAIM_REVISIONS = {
  'worker.pipeline.execution.resume': 4,
  'worker.pipeline.execution.retry': 4,
  'worker.pipeline.matrixJob.retry': 3,
  'worker.pipeline.matrixVariant.cancel': 3,
} as const satisfies Record<
  (typeof CANOPY_PIPELINE_CONTROL_OPERATIONS)[number],
  number
>;

export const WORKER_PIPELINE_CONTROL_STARTER_REVISIONS = {
  'worker.pipeline.execution.resume': 5,
  'worker.pipeline.execution.retry': 5,
  'worker.pipeline.matrixJob.retry': 4,
} as const satisfies Partial<
  Record<(typeof CANOPY_PIPELINE_CONTROL_OPERATIONS)[number], number>
>;

export const WORKER_PIPELINE_CONTROL_SCHEMA_REVISIONS = {
  ...WORKER_PIPELINE_CONTROL_STARTER_REVISIONS,
  'worker.pipeline.matrixVariant.cancel': 3,
} as const satisfies Record<
  (typeof CANOPY_PIPELINE_CONTROL_OPERATIONS)[number],
  number
>;

const standardHostExecution = z.strictObject({
  childEnvironment: CanopyChildEnvironmentSchema,
  pipelineLaunch: standardLaunch.optional(),
  pipelineOwnerValues: standardOwnerValues.optional(),
  pipelineHostStep: WorkerPipelineHostStepValuesSchema.optional(),
  pipelineControl: pipelineControl.optional(),
});

export const WORKER_SCRIPT_OUTPUT_SECRET_LIMITS = Object.freeze({
  entries: 4_096,
  bytes: 1024 * 1024,
});

export const WorkerScriptOutputSecretsSchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('known'),
    values: z
      .array(z.strictObject({ name: z.string().min(1), value: z.string() }))
      .max(WORKER_SCRIPT_OUTPUT_SECRET_LIMITS.entries)
      .refine(
        (values) =>
          values.reduce(
            (total, { name, value }) =>
              total + utf8ByteLength(name) + utf8ByteLength(value),
            0,
          ) <= WORKER_SCRIPT_OUTPUT_SECRET_LIMITS.bytes,
        'The secrets to hide exceed their limit.',
      ),
  }),
  z.strictObject({ state: z.literal('unreadable') }),
]);
export type WorkerScriptOutputSecrets = z.output<
  typeof WorkerScriptOutputSecretsSchema
>;

const gitInput = z
  .string()
  .min(1)
  .max(32768)
  .refine((value) => !value.includes('\0'));
const creationBinding = { bindingId: z.string().uuid(), directory: gitInput };
const gitCreation = z.discriminatedUnion('kind', [
  z.strictObject({ ...creationBinding, kind: z.literal('empty') }),
  z.strictObject({
    ...creationBinding,
    kind: z.literal('seeded'),
    name: gitInput,
  }),
  z.strictObject({
    ...creationBinding,
    kind: z.literal('clone'),
    url: gitInput,
    destinationCreatedByRequest: z.boolean(),
    jobId: z.string().min(1).max(256).optional(),
  }),
]);
const gitCleanup = z.strictObject({
  repository: gitInput,
  rollbackCreated: z.boolean().optional(),
  expectedCheckoutName: z.string().min(1).max(256).optional(),
});
const gitCreationExecution = standardHostExecution.extend({
  gitCreation: gitCreation.optional(),
});
const gitCleanupExecution = standardHostExecution.extend({
  gitCleanup: gitCleanup.optional(),
});
const scriptExecution = standardHostExecution.extend({
  scriptSecrets: WorkerScriptOutputSecretsSchema.optional(),
});
const pipelineOwnerExecution = standardHostExecution.extend({
  pipelineOwnerValues: WorkerPipelineOwnerValuesSchema.optional(),
});
const pipelineHostExecution = standardHostExecution
  .extend({
    childEnvironment: WorkerPipelineEnvironmentSchema,
    pipelineLaunch: WorkerPipelineHostLaunchSchema.optional(),
    pipelineOrigin: z.strictObject({ desktopPeer: z.boolean() }).optional(),
  })
  .refine(
    ({ childEnvironment, pipelineLaunch }) =>
      pipelineLaunch !== undefined ||
      withinLimits(childEnvironment, CANOPY_HOST_EXECUTION_LIMITS),
    'The child environment exceeds its limits.',
  );
const pipelineMatrixRetryExecution = pipelineHostExecution.safeExtend({
  pipelineControl: pipelineMatrixRetryControl.optional(),
});
const pipelineRetryExecution = pipelineHostExecution.safeExtend({
  pipelineControl: pipelineRetryControl.optional(),
});
const pipelineResumeExecution = pipelineHostExecution.safeExtend({
  pipelineControl: pipelineResumeControl.optional(),
});

export const CanopyHostExecutionSchema = pipelineHostExecution.safeExtend({
  gitCreation: gitCreation.optional(),
  gitCleanup: gitCleanup.optional(),
  pipelineControl: pipelineResumeControl.optional(),
  pipelineOwnerValues: WorkerPipelineOwnerValuesSchema.optional(),
  scriptSecrets: WorkerScriptOutputSecretsSchema.optional(),
});

export type CanopyHostExecutionOperationSchema =
  | typeof standardHostExecution
  | typeof scriptExecution
  | typeof pipelineHostExecution
  | typeof gitCreationExecution
  | typeof gitCleanupExecution
  | typeof pipelineOwnerExecution
  | typeof pipelineMatrixRetryExecution
  | typeof pipelineRetryExecution
  | typeof pipelineResumeExecution;

export function canopyHostExecutionSchemaForOperation(
  name: string,
): CanopyHostExecutionOperationSchema {
  if (
    name === 'worker.git.repository.initialize' ||
    name === 'worker.git.repository.clone'
  )
    return gitCreationExecution;
  if (
    name === 'worker.git.worktree.remove' ||
    name === 'worker.git.worktree.prune'
  )
    return gitCleanupExecution;
  if (name === 'worker.script.execute') return scriptExecution;
  if (name === CANOPY_PIPELINE_OWNER_VALUES_OPERATION)
    return pipelineOwnerExecution;
  if (name === 'worker.pipeline.execution.resume')
    return pipelineResumeExecution;
  if (name === 'worker.pipeline.execution.retry') return pipelineRetryExecution;
  if (name === 'worker.pipeline.matrixJob.retry')
    return pipelineMatrixRetryExecution;
  return name === CANOPY_PIPELINE_LAUNCH_OPERATION ||
    CANOPY_PIPELINE_CONTROL_OPERATIONS.some((control) => control === name)
    ? pipelineHostExecution
    : standardHostExecution;
}

export const CANOPY_HOST_EXECUTION_MEMBER_OPERATIONS = Object.freeze({
  gitCreation: Object.freeze({
    operations: [
      'worker.git.repository.initialize',
      'worker.git.repository.clone',
    ],
    refusal: 'This operation does not accept a repository creation binding.',
  }),
  gitCleanup: Object.freeze({
    operations: ['worker.git.worktree.remove', 'worker.git.worktree.prune'],
    refusal: 'This operation does not accept a worktree cleanup binding.',
  }),
  pipelineOrigin: Object.freeze({
    operations: [CANOPY_PIPELINE_LAUNCH_OPERATION],
    refusal: 'This operation does not accept a pipeline origin.',
  }),
  pipelineLaunch: Object.freeze({
    operations: [
      CANOPY_PIPELINE_LAUNCH_OPERATION,
      ...CANOPY_PIPELINE_CONTROL_OPERATIONS,
    ],
    refusal: 'This operation does not accept a pipeline launch.',
  }),
  pipelineOwnerValues: Object.freeze({
    operations: [CANOPY_PIPELINE_OWNER_VALUES_OPERATION],
    refusal: 'This operation does not accept pipeline owner values.',
  }),
  pipelineHostStep: Object.freeze({
    operations: ['worker.pipeline.hostRequest.respond'],
    refusal: 'This operation does not accept host step values.',
  }),
  pipelineControl: Object.freeze({
    operations: CANOPY_PIPELINE_CONTROL_OPERATIONS,
    refusal: 'This operation does not accept workflow control secrets.',
  }),
  scriptSecrets: Object.freeze({
    operations: ['worker.script.execute'],
    refusal: 'This operation does not accept secrets to hide.',
  }),
} as const);

export type CanopyHostExecution = z.output<typeof CanopyHostExecutionSchema>;

export function canopyOperationAcceptsHostExecution(name: string): boolean {
  return CANOPY_HOST_EXECUTION_OPERATIONS.has(name);
}
