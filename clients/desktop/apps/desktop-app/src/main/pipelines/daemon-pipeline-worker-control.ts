import {
  classifyDaemonPipeline,
  type DaemonModelAliasResolution,
  type DaemonPipelineClassification,
  type DaemonPipelineClassifierOptions,
} from '@canopy/execution-engine/node/pipelines/daemon-eligibility';
import type { ExecutionRuntime } from '@canopy/execution-engine/node/pipelines/executor/types';
import { resolveReplayLocation } from '@canopy/execution-engine/node/pipelines/executor/replay-location';
import { codexServablePluginCollections } from '@canopy/execution-engine/node/pipelines/daemon-host/codex-plugin-mcp';
import { resolvePipelineModelAliasTarget } from '@canopy/execution-engine/node/pipelines/executor/step-runner';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import { realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { isClaudePipelineWorkerTurnedOff } from '../lib/claude-tui-workers';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  isCodexInLaunchCatalog,
  readDaemonLaunchCatalog,
} from './daemon-pipeline-launch-catalog';
import { getDesktopNodeRuntime } from '../lib/node-runtime';
import {
  classifyWithDesktopNodeRuntime,
  needsClaudeWorkerFallback,
  type DesktopNodeRuntime,
} from './daemon-pipeline-classification';
import { desktopPipelineHostActionsOf } from './pipeline-host-requests';

export const DAEMON_WORKER_CONTROL_REFUSED_MESSAGE =
  "Couldn't continue this workflow run. One of its saved steps can't be checked for the background service.";

export const DAEMON_WORKER_CONTROL_CHILD_WORKFLOWS_MESSAGE =
  "Couldn't continue this workflow run. It starts other workflows, which the background service can't check yet.";

export const DAEMON_WORKER_CONTROL_SHARED_RETRY_MESSAGE =
  "Couldn't retry this workflow run. Its retry reloads a shared workflow, which the background service can't check yet.";

/**
 * Why a strict control was refused (CAN-9909): `child_workflows` for a run
 * that starts child workflows, directly or inside an action, which a
 * recovery check does not walk; `shared_workflow_retry` for a failed-only
 * retry of a shared workflow's run, which runs the shared definition it
 * reloads rather than the stored one the check walks; `unchecked_step` for
 * any other step, checkout or runtime the check can't settle.
 */
export type DaemonWorkerControlRefusalReason =
  | 'child_workflows'
  | 'shared_workflow_retry'
  | 'unchecked_step';

const REFUSAL_MESSAGES: Readonly<
  Record<DaemonWorkerControlRefusalReason, string>
> = {
  child_workflows: DAEMON_WORKER_CONTROL_CHILD_WORKFLOWS_MESSAGE,
  shared_workflow_retry: DAEMON_WORKER_CONTROL_SHARED_RETRY_MESSAGE,
  unchecked_step: DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
};

/** A strict control's refusal: nothing was sent and the run keeps its mark. */
export class DaemonWorkerControlRefusedError extends Error {
  /** What the check couldn't settle, such as the runtime lookup's own error. */
  readonly refusalCause: unknown;

  constructor(
    readonly reason: DaemonWorkerControlRefusalReason,
    options: { readonly cause?: unknown } = {},
  ) {
    super(REFUSAL_MESSAGES[reason]);
    this.name = 'DaemonWorkerControlRefusedError';
    this.refusalCause = options.cause;
  }
}

/** The marks of a run sent to the daemon. */
interface DaemonRunMarkFlags {
  readonly ownerBound: boolean;
  readonly modelSteps: boolean;
  readonly commitHooks: boolean;
  readonly desktopNodeRuntime?: true;
  readonly damaged?: true;
}

/**
 * How strictly a control of a daemon run is checked (CAN-9909): `worker`
 * for a run the daemon took as a plain worker (its mark binds no owner) and
 * for a damaged mark, whose flags are never trusted; `host` for a run whose
 * only owner binding is the app's desktop host (host steps, no model steps
 * or commit hooks). null keeps today's path for a run with model steps or
 * commit hooks the app owns, unless a displaced terminal worker needs
 * strict MCP. A plan or task event can bind the model owner even for
 * a model-free run, so check the saved steps too.
 */
export async function daemonStrictControlMode(
  mark: DaemonRunMarkFlags,
  claudeWorkerStrictMcp?: boolean,
): Promise<'worker' | 'host' | null> {
  if (mark.damaged) return 'worker';
  if (mark.modelSteps || mark.commitHooks) {
    // App-only controls skip the daemon's environment preparation.
    const displaced =
      claudeWorkerStrictMcp ??
      isClaudePipelineWorkerTurnedOff(await readPreferencesFile());
    if (!displaced) return null;
  }
  return mark.ownerBound ? 'host' : 'worker';
}

/** A Resume's own repository, where the app's replay resolves its actions. */
export interface DaemonWorkerControlReplayAt {
  readonly repoPath?: string;
}

/** What a strict control check needs besides the stored run. */
export interface DaemonWorkerControlCheck {
  readonly mode: 'worker' | 'host';
  /** The run's mark, which says whether its launch carried the desktop runtime. */
  readonly mark: DaemonRunMarkFlags;
  readonly replayAt?: DaemonWorkerControlReplayAt;
  /** The app runs the rest whatever the walk finds: a control that stays in the app. */
  readonly appRuns?: boolean;
  /**
   * The control is a failed-only retry, which reloads a shared workflow's
   * cached definition (`retryPipelineExecution`) instead of the stored one.
   */
  readonly failedOnlyRetry?: boolean;
}

/**
 * The repository a replay resolves the run's actions in, as the executor's
 * `repoPathForReplayTarget` picks it: an explicit one, the run's own, or a
 * worktree target's checkout. Never the working folder.
 */
function replayRepoPath(
  state: ExecutionState,
  explicit: string | undefined,
): string | undefined {
  return (
    explicit ??
    state.repo_path ??
    (state.target?.scope === 'worktree' ? state.target.path : undefined)
  );
}

/**
 * A saved recovery checkpoint the executor resumes under its own harness
 * (CAN-9909): one not provably non-Claude, legacy ones without a harness
 * included, needs the app's strict fallback whatever the current mapping is.
 */
function hasClaudeRecoveryCheckpoint(stored: ExecutionState): boolean {
  return Object.values(stored.jobs ?? {}).some((job) =>
    Object.values(job.steps ?? {}).some(
      (step) =>
        step.agent_recovery !== undefined &&
        (step.agent_recovery.harness ?? 'claude') === 'claude',
    ),
  );
}

/**
 * The folder a checkout path names, symlinks followed: the daemon's launch
 * can keep a real path (macOS `/private/var/...`) where the app's replay
 * resolves the same worktree through a symlink (`/var/...`), and that is
 * still the checkout the daemon checked. A folder that is gone keeps its
 * resolved spelling, as before, so it never matches a live folder's real
 * path and the run goes on in the app (fail closed). The check and the
 * daemon's own resolution are moments apart, so a symlink retargeted in
 * between is the same check-to-execute window every daemon control has.
 */
async function checkoutIdentity(folder: string): Promise<string> {
  try {
    return await realpath(folder);
  } catch {
    return path.resolve(folder);
  }
}

/**
 * Refuses when a folder the replay works in is gone (CAN-9909): relocation
 * checks only the paths it rewrites, so a directory run whose folder was
 * deleted in place still names it. A missing folder's lookup error is the
 * cause; a path that is not a folder gets an error saying so.
 */
async function requireFolders(
  folders: readonly (string | undefined)[],
): Promise<void> {
  for (const folder of new Set(folders)) {
    if (folder === undefined) continue;
    const found = await stat(folder).catch((error: unknown) => {
      throw new DaemonWorkerControlRefusedError('unchecked_step', {
        cause: error,
      });
    });
    if (!found.isDirectory())
      throw new DaemonWorkerControlRefusedError('unchecked_step', {
        cause: new Error(`Not a folder: ${folder}`),
      });
  }
}

/**
 * Where a strictly checked control of a daemon run carries on, from the
 * real classifier's walk of its stored definition, never from its mark
 * alone: `daemon` while the daemon can still run every step, `app` when a
 * model step needs the app's executor and nothing else refuses. The walk
 * goes on past model steps and checks their own actions as any other
 * (`pastModelSteps: 'check'`), since the app takes the run over without
 * that check. A run that starts child workflows, under authorizations it
 * stored or through a `run-pipeline` step anywhere in its walk, is refused
 * outright (`child_workflows`): their graphs are not walked here. A mark
 * strict only through a displaced terminal mode goes on in the app instead,
 * as does its failed-only retry of a shared workflow. Actions
 * resolve where the app's replay finds them: the run's
 * checkout as `resolveReplayLocation` relocates it, or a Resume's own
 * repository. Host steps are admitted only in `host` mode, and only while
 * this app holds the desktop host that applies them, as the run's launch
 * admitted them. Anything else, an action that no longer resolves, a
 * dynamic one or a runtime the walk can't settle, throws, so nothing is
 * sent and the run keeps its mark.
 *
 * Node and TSX steps need the desktop's own runtime (`getDesktopNodeRuntime`)
 * wherever the run goes on, the app or the daemon after a daemon restart; a
 * TSX step's walk retries once with it. One that can't be resolved throws.
 * The daemon goes on only where it runs what was checked: from the same
 * checkout, and with Node or TSX steps only when its launch carried that
 * runtime (`desktopNodeRuntime`); otherwise the app takes the run over.
 */
export async function daemonWorkerControlTarget(
  stored: ExecutionState,
  runtime: ExecutionRuntime,
  check: DaemonWorkerControlCheck,
): Promise<'daemon' | 'app'> {
  // Strict only because a saved terminal mode is displaced: the check need
  // only settle whether the daemon may run every step without the strict
  // fallback. Child workflows never inherit that fallback, so a graph this
  // check can't walk goes on in the app instead of refusing (CAN-9909).
  const displacedOnly =
    !check.mark.damaged && (check.mark.modelSteps || check.mark.commitHooks);
  if (!displacedOnly && stored.child_pipeline_authorizations?.length)
    throw new DaemonWorkerControlRefusedError('child_workflows');
  if (check.failedOnlyRetry && stored.shared_pipeline_source !== undefined) {
    // The retry runs the shared definition it reloads, not the stored one.
    if (displacedOnly) return 'app';
    throw new DaemonWorkerControlRefusedError('shared_workflow_retry');
  }
  // A checkout that can't be resolved any more refuses: nothing is sent.
  const replay = await resolveReplayLocation(stored, runtime).catch(
    (error: unknown) => {
      throw new DaemonWorkerControlRefusedError('unchecked_step', {
        cause: error,
      });
    },
  );
  const snapshot = replay.pipeline_snapshot;
  const repoPath = replayRepoPath(replay, check.replayAt?.repoPath);
  const global = (replay.target?.scope ?? replay.scope) === 'global';
  await requireFolders([
    // A global run's own scratch folder is made again by its replay.
    global ? undefined : replay.cwd,
    repoPath,
    replay.execution_checkout_root ?? undefined,
    replay.target && replay.target.scope !== 'global'
      ? replay.target.path
      : undefined,
  ]);
  const options: DaemonPipelineClassifierOptions = {
    hostSteps:
      check.mode === 'host' &&
      desktopPipelineHostActionsOf(runtime) !== undefined
        ? 'owner'
        : 'refuse',
    modelSteps: 'refuse',
    pastModelSteps: 'check',
    commitHooks: 'refuse',
    compositeModels: 'refuse',
    // Any child workflow refuses: see `child_workflows` above.
    childPipelines: 'refuse',
  };
  let requiresNodeRuntime = false;
  // Use only choices saved with this run. An Agent alias resolves afresh
  // at step time, so it cannot establish a stable non-Claude harness.
  const modelAliases: Record<string, DaemonModelAliasResolution> = {};
  const collections = stored.resolved_plugin_collections ?? {};
  const codexCollections =
    !check.appRuns && !check.mark.damaged && check.mark.modelSteps
      ? codexServablePluginCollections(collections)
      : undefined;
  // The daemon resolves models against the catalog its launch saved, not
  // the app's current one (CAN-9909).
  const launchCatalog = codexCollections
    ? await readDaemonLaunchCatalog(runtime.executionsDir, stored.id)
    : null;
  if (codexCollections) {
    for (const alias of snapshot.model_aliases ?? []) {
      const target = await resolvePipelineModelAliasTarget(
        alias,
        stored.model_alias_preferences?.[alias.id],
        () => Promise.resolve(null),
      );
      if (!target) continue;
      modelAliases[alias.id] = {
        base: target.base,
        plugins: target.plugins,
        codexPlugins:
          target.pluginSource?.kind === 'collection' &&
          codexCollections.has(target.pluginSource.collectionId),
      };
    }
  }
  const walk = classifyWithDesktopNodeRuntime(
    () => runtime,
    (walkRuntime) => {
      requiresNodeRuntime = false;
      const context = {
        runtime: walkRuntime,
        repoPath,
        onNodeRuntimeRequired: (): void => {
          requiresNodeRuntime = true;
        },
      };
      const checked = classifyDaemonPipeline(snapshot, context, options);
      // A model owner can keep a known Codex-only run. Never infer that
      // binding for an unowned or damaged mark. Preserve the strict walk's
      // refusal for a missing runtime, even after a model step.
      if (
        !codexCollections ||
        checked.eligible ||
        checked.reason !== 'model_step'
      )
        return checked;
      let needsApp = false;
      const models = classifyDaemonPipeline(
        snapshot,
        {
          ...context,
          modelAliases,
          pluginCollections: new Set(Object.keys(collections)),
          codexPluginCollections: codexCollections,
          inputs: stored.inputs,
          env: stored.env,
          onModelSelection: (selection) => {
            needsApp ||=
              needsClaudeWorkerFallback(selection) ||
              ((selection.action === 'agent-prompt' ||
                selection.action === 'agent-resume') &&
                !isCodexInLaunchCatalog(selection, launchCatalog));
          },
        },
        {
          ...options,
          modelSteps: 'claude_codex',
          compositeModels: 'resolve',
          commitHooks: check.mark.commitHooks ? 'owner' : 'refuse',
        },
      );
      // If the saved choices cannot prove the harness, keep the strict
      // fallback. An Agent alias in particular may change between steps, and
      // a saved recovery checkpoint's harness outranks the current mapping.
      return models.eligible &&
        !needsApp &&
        !hasClaudeRecoveryCheckpoint(stored)
        ? models
        : checked;
    },
  );
  // A runtime that can't be resolved refuses here: nothing is sent.
  const runtimeRefused = (error: unknown): never => {
    throw new DaemonWorkerControlRefusedError('unchecked_step', {
      cause: error,
    });
  };
  let looked: DesktopNodeRuntime | undefined;
  let classification: DaemonPipelineClassification;
  if ('lookup' in walk) {
    looked = await walk.lookup.catch(runtimeRefused);
    classification = walk.complete(looked);
  } else classification = walk.classification;
  let target: 'daemon' | 'app';
  if (classification.eligible) target = 'daemon';
  else if (
    classification.reason === 'model_step' ||
    (displacedOnly && classification.reason === 'child_pipeline')
  )
    target = 'app';
  else
    throw new DaemonWorkerControlRefusedError(
      classification.reason === 'child_pipeline'
        ? 'child_workflows'
        : 'unchecked_step',
    );
  if (requiresNodeRuntime && looked === undefined)
    await getDesktopNodeRuntime().catch(runtimeRefused);
  if (check.appRuns || target === 'app') return target;
  // The daemon resolves the run's actions in the checkout its launch kept
  // and runs Node/TSX steps only with the runtime that launch carried.
  const daemonRepoPath = replayRepoPath(stored, undefined);
  let sameCheckout = daemonRepoPath === repoPath;
  if (daemonRepoPath !== undefined && repoPath !== undefined) {
    const [kept, replayed] = await Promise.all([
      checkoutIdentity(daemonRepoPath),
      checkoutIdentity(repoPath),
    ]);
    sameCheckout = kept === replayed;
  }
  if (
    !sameCheckout ||
    (requiresNodeRuntime && check.mark.desktopNodeRuntime !== true)
  )
    return 'app';
  return 'daemon';
}
