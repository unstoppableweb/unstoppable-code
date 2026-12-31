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

/**
 * The reserved request member that carries host execution input (CAN-5496).
 * It sits beside `_meta`, never inside it or the operation params, and is
 * accepted only by {@link CANOPY_HOST_EXECUTION_OPERATIONS}.
 */
export const CANOPY_HOST_EXECUTION_MEMBER = '_execution';

/** The recovery controls a daemon serves for the runs it started (CAN-9910 S3). */
export const CANOPY_PIPELINE_CONTROL_OPERATIONS = Object.freeze([
  'worker.pipeline.execution.resume',
  'worker.pipeline.execution.retry',
  'worker.pipeline.matrixJob.retry',
  'worker.pipeline.matrixVariant.cancel',
] as const);

/**
 * The operations whose request envelope admits `_execution`: the
 * `worker.git.*` operations whose Git children run with the forwarded
 * environment. `worker.git.executable.get` is absent because executable
 * selection keeps the daemon's own environment. The branch writes are idempotency `none`, so no
 * receipt or replay can run them again with a stale environment (CAN-4108,
 * CAN-5516). `worker.script.execute` takes the run's complete environment
 * (CAN-5087).
 */
export const CANOPY_HOST_EXECUTION_OPERATIONS: ReadonlySet<string> = new Set([
  'worker.git.branch.list',
  'worker.git.remote.get',
  'worker.git.worktree.health.get',
  // CAN-6803: the fact reads run with the repository reads' environment.
  'worker.git.mergeBase.get',
  'worker.git.branch.publication.get',
  // CAN-4729: its change-set reads run with the repository reads' environment.
  'worker.git.diff.get',
  // CAN-8939: the review patch's lazy fetch runs with the repository reads'
  // environment, as Electron main's does; the other review reads run no fetch.
  'core.review.get',
  'worker.git.checkout',
  'worker.git.branch.create',
  'worker.git.branch.rename',
  'worker.git.branch.delete',
  // CAN-5517: idempotency none, as the branch writes.
  'worker.git.fetch',
  'worker.git.pull',
  // CAN-5882: keyed without retention until CAN-4733; no credentials forwarded.
  'worker.git.commit',
  'worker.git.push',
  'worker.git.merge',
  'worker.git.repository.initialize',
  'worker.git.repository.clone',
  'worker.git.worktree.add',
  'worker.git.worktree.remove',
  'worker.git.worktree.prune',
  // CAN-9912: remaining checkout/remote Git writes run with the forwarded environment.
  'worker.git.checkout.file.revert',
  'worker.git.checkout.snapshot.restore',
  'worker.git.checkout.turnRef.persist',
  'worker.git.checkout.reset',
  'worker.git.checkout.clean',
  'worker.git.checkout.paths.restore',
  'worker.git.checkout.paths.remove',
  'worker.git.patch.apply',
  'worker.git.remote.attach',
  // CAN-9912: repository shadows run non-interactive with the forwarded environment.
  'worker.git.checkout.repoShadow.ensure',
  'worker.git.checkout.repoShadow.reconcile',
  // CAN-5087: keyed, but `_execution` is outside params, so a keyed repeat joins the running execution and never runs it with another environment.
  'worker.script.execute',
  // CAN-10303: a routed worktree repair's branch probe and checkout adds run
  // with main's repository-write environment, as the in-process repair's Git
  // does. Keyed, but `_execution` is outside params, so a keyed repeat
  // replays the saved outcome and never runs the repair with another one.
  'core.worktree.repair',
  // CAN-10304: a routed worktree create's branch and base reads and its
  // checkout add run with main's repository-write environment, as repair's.
  // Keyed, and `_execution` is outside params, so a keyed repeat replays the
  // saved outcome and never runs the create with another one.
  'core.worktree.create',
  // CAN-3166: keyed manual hook run carries the worktree child environment in `_execution`; a keyed repeat joins the running execution.
  'core.initiatedWork.hookRun.start',
  // CAN-5086: a pipeline start carries its launch in pipelineLaunch; keyed, but a keyed replay never runs a launch again.
  'worker.pipeline.execution.start',
  // CAN-5095: an owner request's answer carries its capabilities in pipelineOwnerValues.
  // CAN-5771: the owner's settlement carries its host-local values; idempotency inherent, so a repeat answers already_settled.
  'worker.pipeline.hostRequest.respond',
  // CAN-9910 S3: a recovery control carries its freshly redeemed secrets in
  // pipelineControl; keyed, but its receipt binds the params only, so a keyed
  // repeat replays the outcome and never runs the control with other secrets.
  ...CANOPY_PIPELINE_CONTROL_OPERATIONS,
  // CAN-9909 P1: the Ollama operations that may start `ollama serve` or search
  // the login PATH run with main's child environment; the reads and writes
  // are inherent or idempotency none, so nothing replays a stale environment.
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
  // CAN-9912: Antigravity model discovery resolves manual CLI installations
  // from desktop's narrowly scoped PATH / ANTIGRAVITY_EXECUTABLE inputs and
  // verifies the selected binary inside core-daemon; idempotency is inherent.
  'worker.agent.provider.antigravityRuntime.discoverModels',
]);

/** Bounds well below one 8 MiB frame and macOS `ARG_MAX`. */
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
    // `KEY=value` plus its terminator, as the child's environment block holds it.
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

/**
 * The complete environment a host-local child runs with. It replaces the
 * executing host's own environment for that child; it is never merged.
 * For a pipeline start it is the run's base environment, which replaces the
 * worker's own for every step; the executor layers `pipelineLaunch.env` and
 * `secretEnv` over it as it layers them over its own (CAN-5086).
 */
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

/** Pipeline base and public overrides only. Secret grants keep their original limits. */
export const WorkerPipelineEnvironmentSchema = childEnvironmentSchema({
  entries: 4096,
  bytes: 1024 * 1024,
});

/** The operation whose `_execution` may carry a pipeline launch (CAN-5086). */
export const CANOPY_PIPELINE_LAUNCH_OPERATION =
  'worker.pipeline.execution.start';

/** The longest portable pipeline snapshot, as UTF-8 JSON. */
export const WORKER_PIPELINE_LAUNCH_SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024;
/** The most top-level keys a portable launch's snapshot may hold (CAN-9223). */
export const WORKER_PIPELINE_LAUNCH_SNAPSHOT_MAX_KEYS = 1_000;

/** Deeper than any workflow document nests; it bounds the check below. */
const WORKER_PIPELINE_LAUNCH_SNAPSHOT_MAX_DEPTH = 64;

/**
 * JSON data with no per-value size bound: the snapshot is bounded as a whole
 * by {@link WORKER_PIPELINE_LAUNCH_SNAPSHOT_MAX_BYTES}, unlike error details.
 */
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

/** The most a launch's model registry snapshot may hold, in UTF-8 bytes (CAN-5095). */
export const WORKER_PIPELINE_MODEL_CATALOG_MAX_BYTES = 1_048_576;

const modelRegistryValue = z
  .string()
  .min(1)
  .max(WORKER_PIPELINE_MODEL_CATALOG_MAX_BYTES);

/**
 * The model registry a launch's model steps resolve against (CAN-5095): the
 * values the step runner gives action subprocesses, by branded environment
 * name. Not a secret; every action subprocess's environment carries it.
 */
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

/** The most model aliases one run may resolve. */
export const WORKER_PIPELINE_MODEL_ALIAS_RESOLUTIONS_MAX_ENTRIES = 256;
/** The most plugin collections one run may snapshot. */
export const WORKER_PIPELINE_PLUGIN_COLLECTION_SNAPSHOTS_MAX_ENTRIES = 64;
/** The most inputs one portable launch may carry. */
export const WORKER_PIPELINE_LAUNCH_INPUTS_MAX_ENTRIES = 256;

/** What each of a pipeline's model aliases names for one run (CAN-5832). */
export const WorkerPipelineModelAliasResolutionsSchema = boundedRecord(
  z.record(
    z.string().min(1).max(256),
    z.strictObject({
      base: z.string().min(1).max(512),
      plugins: z.boolean(),
      /** The daemon can serve a Codex step those plugins' MCP servers (CAN-6168). */
      codexPlugins: z.literal(true).optional(),
    }),
  ),
  WORKER_PIPELINE_MODEL_ALIAS_RESOLUTIONS_MAX_ENTRIES,
);

/** A run's plugin collection snapshots: selection references, never MCP configuration (CAN-5832). */
export const WorkerPipelinePluginCollectionSnapshotsSchema = boundedRecord(
  z.record(z.string().min(1).max(256), CanopyJsonValueSchema),
  WORKER_PIPELINE_PLUGIN_COLLECTION_SNAPSHOTS_MAX_ENTRIES,
);

/** A launch's inputs, as the executor reads them. */
export const WorkerPipelineLaunchInputsSchema = boundedRecord(
  z.record(z.string().min(1).max(256), z.string().max(65_536)),
  WORKER_PIPELINE_LAUNCH_INPUTS_MAX_ENTRIES,
);

/** The longest plan or task text a launch event carries, as UTF-8: a shared plan's limit. */
export const WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES = 1024 * 1024;

const launchEventText = z
  .string()
  .min(1)
  .refine(
    (text) =>
      utf8ByteLength(text) <= WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES,
    'The text exceeds its limit.',
  );

/**
 * The trigger event a run starts from, when it is not `dispatch` (CAN-6327):
 * a `plan_ready` run's plan, with the plan it revises when it has one, or a
 * `task_ready` run's task. Text, never a path: the host writes it into the
 * run's own folder and hands the steps that file as `plan_path` or
 * `task_path`, and a `task_ready` run's plan is written beside it. What a run
 * writes to `plan_path` returns to its owner through `owner.plan.*`.
 */
export const WorkerPipelineLaunchEventSchema = z.discriminatedUnion('name', [
  z.strictObject({
    name: z.literal('plan_ready'),
    planText: launchEventText,
    /** The owner's plan the run revises; absent for a plan it has not kept yet. */
    planId: z.string().min(1).max(512).optional(),
  }),
  z.strictObject({
    name: z.literal('task_ready'),
    taskText: launchEventText,
  }),
]);
export type WorkerPipelineLaunchEvent = z.output<
  typeof WorkerPipelineLaunchEventSchema
>;

/**
 * An absolute host path: POSIX, or a Windows drive path (CAN-5091). A path
 * that starts with two separators, in either direction, is refused: on
 * Windows it is a UNC or device path.
 */
const HostPathSchema = z
  .string()
  .min(2)
  .max(4096)
  .refine(
    (value) =>
      (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)) &&
      !/^[\\/]{2}/.test(value) &&
      !value.includes('\0'),
  );

/** The admitted pipeline document a launch runs: JSON data within its size limit. */
const snapshot = z.record(z.string(), z.unknown()).refine(
  (pipeline) =>
    Object.values(pipeline).every((value) =>
      isSnapshotValue(value, 1, new Set()),
    ),
  // Abort, so the size check below never serializes a cycle.
  { message: 'Expected JSON-safe data.', abort: true },
);

export const WorkerPipelineLaunchSnapshotSchema = snapshot.refine(
  (pipeline) =>
    utf8ByteLength(JSON.stringify(pipeline)) <=
    WORKER_PIPELINE_LAUNCH_SNAPSHOT_MAX_BYTES,
  'The pipeline snapshot exceeds its limit.',
);

/**
 * What a pipeline start runs, host-local (CAN-5086): the snapshot core
 * admitted, its resolved paths, its launch environment and the secret
 * environment its core redeemed. It never enters params, records or logs.
 */
const standardLaunch = z.strictObject({
  pipeline: WorkerPipelineLaunchSnapshotSchema,
  /** A separately dispatched child must identify its parent and its remaining nesting budget together. */
  parent: z
    .strictObject({
      parentExecutionId: z.string().min(1).max(256),
      parentStepId: z.string().min(1).max(512),
      parentAttempt: z.number().int().nonnegative().optional(),
      parentIteration: z.number().int().positive().optional(),
      depth: z.number().int().positive(),
    })
    .optional(),
  /** Desktop's exact lookup, resolved identity and definition digest. An empty list authorizes nothing. */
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
    .max(1024)
    .refine(
      (entries) =>
        utf8ByteLength(JSON.stringify(entries)) <=
        WORKER_PIPELINE_LAUNCH_SNAPSHOT_MAX_BYTES,
    )
    .optional(),
  cwd: HostPathSchema,
  /** The core's own built bundled actions (`getBundledActionsDir()`), so both hosts run one copy. */
  bundledActionsDir: HostPathSchema,
  repoPath: HostPathSchema.optional(),
  pipelineFileDir: HostPathSchema.optional(),
  pipelineDataDir: HostPathSchema.optional(),
  assetsDir: HostPathSchema.optional(),
  assetPaths: z
    .record(z.string().min(1).max(256), HostPathSchema)
    .refine((paths) => Object.keys(paths).length <= 64)
    .optional(),
  executionCheckoutRoot: HostPathSchema.nullable().optional(),
  /**
   * `ExecutionOptions.globalWorkspaceDir` (CAN-6317): the folder a top-level
   * global run works in, instead of one inside its execution folder. A cloud
   * runner names the pipeline's kept workspace, so files its steps write
   * there last from one run to the next.
   */
  globalWorkspaceDir: HostPathSchema.optional(),
  /** `ExecutionOptions.env`: layered over the base environment by the executor. */
  env: CanopyChildEnvironmentSchema,
  /** `ExecutionOptions.secretEnv`: masked in step output. */
  secretEnv: CanopyChildEnvironmentSchema,
  inputs: WorkerPipelineLaunchInputsSchema.optional(),
  /**
   * The run's trigger event; absent for `dispatch` (CAN-6327), or for
   * `workflow` when the definition declares it and not `dispatch` (CAN-6868).
   */
  event: WorkerPipelineLaunchEventSchema.optional(),
  target: CanopyJsonValueSchema.optional(),
  pipelinePreferenceLocator: CanopyJsonValueSchema.optional(),
  sharedPipelineSource: CanopyJsonValueSchema.optional(),
  curatedPipelineSource: CanopyJsonValueSchema.optional(),
  initiator: CanopyJsonValueSchema.optional(),
  agentOrigin: CanopyJsonValueSchema.optional(),
  /** The Bots that started the run (CAN-10162), as the run records them; validated where read. */
  botModeOrigins: CanopyJsonValueSchema.optional(),
  /** The run needs its owner (host steps, CAN-5771; model steps, CAN-5095): it pauses when the owner is gone. */
  ownerBound: z.boolean().optional(),
  /** Trusted desktop effective-route inspection, not whole-run survival admission. */
  nativeRouteEvidence: WorkerPipelineNativeRouteEvidenceSchema.optional(),
  /** Non-secret diagnostics from the same effective-route inspection. */
  nativeRouteBlockers: z
    .array(z.enum(PIPELINE_SURVIVAL_BLOCKER_CODES))
    .max(32)
    .optional(),
  /** Non-secret condition that prevented start-time resource admission. */
  nativeSetupFailure: WorkerPipelineSetupFailureSchema.optional(),
  /** Exact non-secret setup snapshots and projected content digests. */
  nativeStartSetup: canopyJsonValueSchemaWithin(2 * 1024 * 1024).optional(),
  /** The host-selected interpreter for `node` steps and actions. */
  nodeProcess: z
    .strictObject({
      command: HostPathSchema,
      env: z
        .record(z.string().min(1).max(256), z.string().max(4096))
        .optional(),
    })
    .optional(),
  /** `ExecutionOptions.modelConfig` (CAN-5095). */
  modelConfig: CanopyJsonValueSchema.optional(),
  /** The app's own provider CLIs, for model steps (CAN-5095 D21). */
  providerBinaries: z
    .strictObject({ claude: HostPathSchema, codex: HostPathSchema })
    .optional(),
  /**
   * The app's own bundled resources, where its `builtin:app` skills live, for
   * model steps that load plugins (CAN-5832); like providerBinaries (D21).
   */
  bundledResourcesDir: HostPathSchema.optional(),
  /**
   * The tsx CLI (`tsx/dist/cli.mjs`) the host runs `tsx` steps and actions
   * with on `nodeProcess` (CAN-6316 G1). A cloud runner stages its own;
   * without it the host refuses tsx steps, and desktop runs them in process.
   */
  tsxRuntime: HostPathSchema.optional(),
  /** The model registry its model steps resolve against (CAN-5095). */
  modelCatalog: WorkerPipelineModelCatalogSchema.optional(),
  /**
   * The owner runs `git-commit-push`'s precommit-failure hook from the stored
   * outputs, so the host admits that action (CAN-6012 D3). Cloud runners
   * leave it out: their hosts report the failure instead (`repositoryActions`).
   */
  precommitHooks: z.literal('owner').optional(),
  /**
   * The run's GitHub access is brokered into its runner's sandbox (CAN-6739),
   * so the host admits `git-commit-push` and `github-create-pr`, and reports
   * a top-level `git-commit-push` step's pre-commit failures to its owner
   * (`owner.precommit.failure`). Cloud runners in a folder or worktree.
   */
  repositoryActions: z.literal('brokered').optional(),
  /**
   * Read-only job variants and their owner (CAN-6892): `owner`, the run's
   * owner places each variant of its `isolation: read_only` jobs as a child
   * run in a sandbox of its own (`owner.isolatedJob.*`); `variant`, this run
   * is such a child, and runs the variant its owner holds instead of
   * `isolatedVariantJob`. Absent, the run's variants run in its own sandbox.
   */
  isolatedJobs: z.enum(['owner', 'variant']).optional(),
  /**
   * The job a `variant` launch runs (CAN-6892): its definition is its
   * parent's whole workflow, checked as its parent's was, and it runs only
   * this job, from the request its owner holds.
   */
  isolatedVariantJob: z.string().min(1).max(512).optional(),
  /** The run's Codex app-server environment, when it has a Codex step (CAN-5095 D20). */
  codexEnvironment: z
    .strictObject({
      environment: CanopyChildEnvironmentSchema,
      logicalWorkspaceEnvironmentId: z.string().min(1).max(512),
    })
    .optional(),
  /** The run's model alias preferences, stored and draft merged as its core's executor merges them (CAN-5832). */
  modelAliasPreferences: CanopyJsonValueSchema.optional(),
  /**
   * What each of the pipeline's model aliases names for this run, as its core
   * resolved it at launch: the base model, and whether the alias adds plugins.
   * The host classifies with it; each step still resolves its alias (CAN-5832).
   */
  modelAliasResolutions: WorkerPipelineModelAliasResolutionsSchema.optional(),
  /** `ExecutionOptions.pluginCollectionPreferences`: the run's draft preferences, as its state records them (CAN-5832). */
  pluginCollectionPreferences: CanopyJsonValueSchema.optional(),
  /**
   * The run's plugin collection snapshots, resolved by its core at launch
   * with the run's stored and draft preferences, as its executor resolves
   * them at start: selection references, never MCP configuration (CAN-5832).
   */
  pluginCollectionSnapshots:
    WorkerPipelinePluginCollectionSnapshotsSchema.optional(),
});
// Retain the old aggregate input width while allowing individual values
// and the input count to grow independently.
const hostInputCharacters = WORKER_PIPELINE_LAUNCH_INPUTS_MAX_ENTRIES * 65_536;
const hostPreferences = canopyJsonValueSchemaWithin(1024 * 1024);

/**
 * Host-local starts can span transport frames (CAN-9910 P1-G6). Keep the
 * portable runner, schedules, control secrets and other operations on their
 * own budgets. Paths and snapshot depth still use the same rules.
 */
export const WorkerPipelineHostLaunchSchema = standardLaunch.extend({
  pipeline: snapshot.refine(
    (pipeline) => utf8ByteLength(JSON.stringify(pipeline)) <= 8 * 1024 * 1024,
    'The pipeline snapshot exceeds its limit.',
  ),
  inputs: boundedRecord(
    z
      .record(z.string().min(1).max(1024), z.string().max(1024 * 1024))
      .refine(
        (values) =>
          Object.values(values).reduce(
            (total, value) => total + value.length,
            0,
          ) <= hostInputCharacters,
        'The workflow inputs exceed their combined limit.',
      ),
    1024,
  ).optional(),
  env: WorkerPipelineEnvironmentSchema,
  assetPaths: boundedRecord(
    z.record(z.string().min(1).max(256), HostPathSchema),
    256,
  ).optional(),
  modelConfig: hostPreferences.optional(),
  modelAliasPreferences: hostPreferences.optional(),
  pluginCollectionPreferences: hostPreferences.optional(),
  modelAliasResolutions: boundedRecord(
    z.record(
      WorkerPipelineModelAliasResolutionsSchema.keyType,
      WorkerPipelineModelAliasResolutionsSchema.valueType,
    ),
    1024,
  ).optional(),
  pluginCollectionSnapshots: boundedRecord(
    z
      .record(z.string().min(1).max(256), hostPreferences)
      .refine(
        (snapshots) =>
          utf8ByteLength(JSON.stringify(snapshots)) <= 8 * 1024 * 1024,
        'The workflow plugin collections exceed their combined limit.',
      ),
    256,
  ).optional(),
});

export type WorkerPipelineHostLaunch = z.output<
  typeof WorkerPipelineHostLaunchSchema
>;

/** The host-path outputs a host step returns host-locally (CAN-5771); equals WORKER_PIPELINE_HOST_PATH_OUTPUTS. */
export const PIPELINE_HOST_STEP_PATH_OUTPUTS = [
  'path',
  'setup_log_file',
  'setup_results_file',
  'reply_file',
] as const;

/**
 * What a host step's owner returns host-locally with its settlement
 * (CAN-5771): the host-path outputs the portable result refuses, how the
 * deadline ended the call, and an unexpected host error's own message.
 */
export const WorkerPipelineHostStepValuesSchema = z.strictObject({
  /** An absolute host path, or `''` where the host reports no file (a skipped setup, no reply). */
  pathOutputs: z.partialRecord(
    z.enum(PIPELINE_HOST_STEP_PATH_OUTPUTS),
    z.union([HostPathSchema, z.literal('')]),
  ),
  /** `none`: settled in time; `finalized`: the host's timeout finalizer's result; `unfinalized`: the deadline passed with no finalizer. */
  timeout: z.enum(['none', 'finalized', 'unfinalized']),
  errorMessage: z.string().min(1).max(8192).optional(),
  /** The host returned a send record the boundary refuses; the executor reports an invalid receipt, as in process. */
  invalidChatSend: z.literal(true).optional(),
});
export type WorkerPipelineHostStepValues = z.output<
  typeof WorkerPipelineHostStepValuesSchema
>;

/** The operation whose `_execution` may carry pipeline owner values (CAN-5095). */
export const CANOPY_PIPELINE_OWNER_VALUES_OPERATION =
  'worker.pipeline.hostRequest.respond';

/** The largest Codex provider block or MCP server map that crosses, as UTF-8 JSON. */
export const WORKER_PIPELINE_OWNER_VALUES_JSON_MAX_BYTES = 256 * 1024;

const ownerValueJson = canopyJsonValueSchemaWithin(
  WORKER_PIPELINE_OWNER_VALUES_JSON_MAX_BYTES,
);

/**
 * Capabilities core hands a model step host-locally (CAN-5095): a route's
 * provider environment and Codex provider block, or a Ledger route. They
 * never enter params, results, records or logs.
 */
export const WorkerPipelineOwnerValuesSchema = z.strictObject({
  /** The owner request these answer; the respond's own requestId. */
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
  /**
   * One `owner.mcp.authorize` answer's `Authorization` header (CAN-6168),
   * for one upstream request: the worker writes it once and keeps it no
   * longer than MCP_AUTHORIZATION_TTL_MS.
   */
  mcpAuthorization: z
    .strictObject({ authorization: z.string().min(1).max(16_384) })
    .optional(),
});
export type WorkerPipelineOwnerValues = z.output<
  typeof WorkerPipelineOwnerValuesSchema
>;

const standardHostExecution = z.strictObject({
  childEnvironment: CanopyChildEnvironmentSchema,
  /** Only {@link CANOPY_PIPELINE_LAUNCH_OPERATION} accepts it. */
  pipelineLaunch: standardLaunch.optional(),
  /** Only {@link CANOPY_PIPELINE_OWNER_VALUES_OPERATION} accepts it. */
  pipelineOwnerValues: WorkerPipelineOwnerValuesSchema.optional(),
  /** Only {@link CANOPY_HOST_EXECUTION_MEMBER_OPERATIONS}.pipelineHostStep accepts it (CAN-5771). */
  pipelineHostStep: WorkerPipelineHostStepValuesSchema.optional(),
  /**
   * A recovery control's execution secrets, redeemed by the owner for this
   * control only (CAN-9910 S3): the daemon never replays a launch's earlier
   * secrets, so a rotated or revoked secret is not reused.
   */
  pipelineControl: z
    .strictObject({
      secretEnv: CanopyChildEnvironmentSchema,
      /** The run's current public environment, as the app's own resume uses. */
      env: CanopyChildEnvironmentSchema.optional(),
      /**
       * The Codex app-server profile resolved for this control, secrets
       * included. A run keeps no earlier profile, so a Codex step of a
       * control without one does not start.
       */
      codexEnvironment: z
        .strictObject({
          environment: CanopyChildEnvironmentSchema,
          logicalWorkspaceEnvironmentId: z.string().min(1).max(512),
        })
        .optional(),
      /**
       * The owner admitted no new start: a variant cancel is recorded, and a
       * run it would have continued stays paused for a later Resume.
       */
      holdPaused: z.literal(true).optional(),
    })
    .optional(),
});

// CAN-9912: the peer projects a single host reservation, outside the
// portable params. These fields are never forwarded to another machine.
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

// The dispatcher also parses _execution independently of the method. Never
// accept the larger base environment without a launch (itself start-only).
const pipelineHostExecution = standardHostExecution
  .extend({
    childEnvironment: WorkerPipelineEnvironmentSchema,
    pipelineLaunch: WorkerPipelineHostLaunchSchema.optional(),
  })
  .refine(
    ({ childEnvironment, pipelineLaunch }) =>
      pipelineLaunch !== undefined ||
      withinLimits(childEnvironment, CANOPY_HOST_EXECUTION_LIMITS),
    'The child environment exceeds its limits.',
  );

export const CanopyHostExecutionSchema = pipelineHostExecution.safeExtend({
  gitCreation: gitCreation.optional(),
  gitCleanup: gitCleanup.optional(),
});

/** The `_execution` schema one operation accepts. */
export type CanopyHostExecutionOperationSchema =
  | typeof standardHostExecution
  | typeof pipelineHostExecution
  | typeof gitCreationExecution
  | typeof gitCleanupExecution;

/** Only the start envelope advertises the larger host-local launch. */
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
  return name === CANOPY_PIPELINE_LAUNCH_OPERATION
    ? pipelineHostExecution
    : standardHostExecution;
}

/**
 * The operations that accept each `_execution` member besides
 * `childEnvironment`, and the refusal any other operation answers (CAN-5771).
 * A member missing here is refused everywhere.
 */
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
  pipelineLaunch: Object.freeze({
    operations: [CANOPY_PIPELINE_LAUNCH_OPERATION],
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
} as const);

export type CanopyHostExecution = z.output<typeof CanopyHostExecutionSchema>;

export function canopyOperationAcceptsHostExecution(name: string): boolean {
  return CANOPY_HOST_EXECUTION_OPERATIONS.has(name);
}
