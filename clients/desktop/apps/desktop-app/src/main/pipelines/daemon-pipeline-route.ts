import type { BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { CanopyClientError } from '@canopy/core-client';
import type { RedeemedExecutionSecrets } from '@canopy/core-runtime/node/execution-secrets';
import {
  PipelineDrainTimeoutError,
  pipelineControlFailedError,
  pipelineExecutionNotFoundError,
  pipelineStartFailedError,
  type PipelineControlRequest,
} from '@canopy/core-runtime/node/pipeline';
import {
  CanopyChildEnvironmentSchema,
  WORKER_PIPELINE_GRANTS,
  WorkerPipelineHostLaunchSchema,
  type CanopyCallerDescriptor,
  type WorkerPipelineCancelMode,
  type WorkerPipelineControlOutcome,
  type WorkerPipelineControlResult,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionResult,
  type WorkerPipelineExecutionStartParams,
  type WorkerPipelineHostLaunch,
  type WorkerPipelineStartSetup,
} from '@canopy/protocol/canopy-core';
import {
  classifyDaemonPipeline,
  DAEMON_PIPELINE_REFUSAL_REASONS,
  resolveDaemonPipelineInputs,
  type DaemonModelAliasResolution,
  type DaemonPipelineClassification,
  type DaemonPipelineClassifierContext,
  type DaemonPipelineModelSelection,
} from '@canopy/execution-engine/node/pipelines/daemon-eligibility';
import { resolveExecutionModelAliasPreferences } from '@canopy/execution-engine/node/pipelines/executor/model-alias-preferences';
import { resolveExecutionPluginCollections } from '@canopy/execution-engine/node/pipelines/executor/plugin-collection-resolution';
import { normalizePipeline } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import { loadExecutionState } from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import {
  getSecretValues,
  resolvePipelineModelAliasTarget,
  type PipelineModelAliasTarget,
} from '@canopy/execution-engine/node/pipelines/executor/step-runner';
import { codexPluginSourceFacts } from '@canopy/execution-engine/node/pipelines/daemon-host/codex-plugin-mcp';
import {
  admitCodexPluginSteps,
  type CodexPluginAdmissionAlias,
  type CodexPluginSourceFacts,
} from '@canopy/execution-engine/node/pipelines/daemon-host/codex-plugin-admission';
import { DEFAULT_MCP_HTTP_AUTH_HANDLER } from '@canopy/desktop-shared/types';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDesktopNodeRuntime } from '../lib/node-runtime';
import { PIPELINE_OWNER_MCP_ROUTES_MAX } from './pipeline-owner-mcp';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  DAEMON_PIPELINE_PLATFORMS,
  daemonPipelineProcessEnvironment,
  isDaemonPipelineLaunchInRoots,
} from '@canopy/desktop-shared/node/pipelines/daemon-launch';
import type {
  ExecutionLifecycleHooks,
  ExecutionOptions,
  PipelineStepNotification,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import type {
  ExecutionState,
  Pipeline,
  PipelineModelAliasPreference,
  ResolvedPipelinePluginCollectionSnapshot,
} from '@canopy/execution-engine/types/pipeline';
import {
  daemonUnreachableReason,
  markUnreachable,
  type ElectronDaemonSession,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  recordDaemonRoute,
  recordDaemonRouteDecision,
  type DaemonRouteNote,
} from '../canopy-runtime/daemon-route-telemetry';
import { isDaemonPipelineOwnerPossible } from '../canopy-runtime/electron-daemon-owner';
import {
  DAEMON_DOMAIN_IDS,
  getDaemonDomainRoute,
} from '../canopy-runtime/electron-daemon-runtime-client';
import type { CloudAccountDaemonRoute } from '../canopy-runtime/daemon-cloud-account-cutover';
import { getExecutionAccounting } from '../execution-accounting';
import { reportPipelinePersistFailure } from './instrumentation';
import {
  DaemonPipelineExecutionHandle,
  getDaemonPipelineExecutionHandle,
  registerDaemonPipelineExecution,
  type DaemonPipelineEventsFrame,
  type DaemonPipelineEventsSubscription,
  type DaemonPipelineExecutionHandleOptions,
} from './daemon-pipeline-execution';
import {
  catchUpDaemonCommitHooks,
  clearDaemonCommitHooksPending,
  hasDaemonCommitHooksPending,
  hasDaemonCommitSteps,
  markDaemonCommitHooksPending,
  daemonCommitHookScansSettled,
  type DaemonCommitHookScope,
} from './daemon-pipeline-commit-hooks';
import {
  ensureDaemonPipelineOwnerSettlement,
  expectDaemonPipelineHostSteps,
  type DaemonPipelineHostStepsTarget,
} from './daemon-pipeline-owner';
import type { DaemonPipelineRouteContext } from './daemon-pipeline-route-context';
import type { prepareNativePipelineStartAdmission } from './daemon-pipeline-start-setup';
import { desktopPipelineHostActionsOf } from './pipeline-host-requests';
import { isErrnoException } from '../lib/type-guards';
import { attachDaemonPipelineOwnerRun } from './daemon-pipeline-model-owner';
import type { PipelineOwnerRun } from './pipeline-owner-requests';
import { registerDaemonDefinitionOwnerRequests } from './daemon-definition-owner-requests';
import { resolveCodexRuntimeEnvironmentProfile } from '../lib/user-environment-runtime';
import { buildModelRegistrySnapshot } from '@canopy/execution-engine/node/pipelines/executor/model-registry-snapshot';
import { resolvePipelineMockEnvOverride } from '@canopy/execution-engine/node/e2e-mock-env';
import {
  getBundledClaudeBinaryPath,
  getBundledCodexBinaryPath,
  getBundledSkillsDir,
} from './config-paths';

/**
 * Routing of renderer workflow starts to the daemon's pipeline host
 * (CAN-5086), by default on eligible hosts (CAN-5960). Only the
 * `pipelines:execute` IPC handler opens a route; every other caller runs
 * in process. Both hosts run the same executor over the same execution
 * store, so a run either host started needs no repair in the other.
 */

export { DAEMON_PIPELINE_PLATFORMS };

export interface DaemonPipelineRouteInput {
  readonly platform: PlatformOperatingSystem | null;
  readonly context: DaemonPipelineRouteContext | undefined;
  /** Main's record says the daemon cannot be reached right now. */
  readonly daemonLatched: boolean;
}

/** Why a renderer start stays in process, or `null` when it may go to the daemon. */
export function daemonPipelineRouteExclusion(
  input: DaemonPipelineRouteInput,
): 'platform' | 'caller' | 'latched' | null {
  if (!isDaemonPipelinePlatformEligible(input.platform)) return 'platform';
  if (input.context?.localWindow !== true) return 'caller';
  if (input.daemonLatched) return 'latched';
  return null;
}

function isDaemonPipelinePlatformEligible(
  platform: PlatformOperatingSystem | null,
): boolean {
  return platform !== null && DAEMON_PIPELINE_PLATFORMS[platform] === true;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: the platform and the health latch. */
export function selectDaemonPipeline(
  context: DaemonPipelineRouteContext | undefined,
): boolean {
  const exclusion = daemonPipelineRouteExclusion({
    platform: hostPlatform(),
    context,
    daemonLatched: getElectronDaemonHealth().isLatched(),
  });
  if (exclusion !== null) recordDaemonRoute('workflows', exclusion);
  return exclusion === null;
}

/** Records a launch the route could not build (CAN-5093 field evidence). */
export function noteDaemonPipelineIneligible(
  reason: DaemonPipelineIneligibleReason,
): void {
  recordDaemonRoute('workflows', reason);
}

export const DAEMON_PIPELINE_INELIGIBLE_REASONS = [
  'initiation',
  'scope',
  'trigger',
  'portal',
  'nested',
  'package',
  'limits',
  'roots',
  // CAN-5095: the Claude terminal worker stays in process.
  'terminal_mode',
  ...DAEMON_PIPELINE_REFUSAL_REASONS,
] as const;
export type DaemonPipelineIneligibleReason =
  (typeof DAEMON_PIPELINE_INELIGIBLE_REASONS)[number];

/** The host-local launch a start sends, apart from the secrets redeemed at dispatch. */
export interface DaemonPipelineLaunch {
  readonly pipelineLaunch: Omit<WorkerPipelineHostLaunch, 'secretEnv'>;
  /** The base environment, `_execution.childEnvironment` (D4). */
  readonly processEnvironment: Readonly<Record<string, string>>;
  readonly nativeModelSelections?: readonly DaemonPipelineModelSelection[];
}

/** The defined string entries of an environment. */
function definedEntries(
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const defined: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment))
    if (value !== undefined) defined[key] = value;
  return defined;
}

/** What a launch with model steps adds (CAN-5095 D20 to D22): host-local, never in params. */
function modelStepLaunch(
  options: ExecutionOptions,
  classification: { readonly modelHarnesses: readonly string[] },
  agentAliases: boolean,
): Record<string, unknown> {
  // Each step resolves its Agent's base model again, as in process (CAN-5832),
  // so a run with an Agent alias may reach Codex though it launched on Claude.
  const codexEnvironment =
    classification.modelHarnesses.includes('codex') || agentAliases
      ? resolveCodexRuntimeEnvironmentProfile({
          runtime: 'pipeline',
          ...(options.projectId ? { workspaceId: options.projectId } : {}),
        })
      : undefined;
  return {
    ...(options.modelConfig !== undefined && {
      modelConfig: options.modelConfig,
    }),
    providerBinaries: {
      claude: getBundledClaudeBinaryPath(),
      codex: getBundledCodexBinaryPath(),
    },
    // Where the app's builtin skills live; the daemon runs from another
    // folder of the same bundle (CAN-5832).
    bundledResourcesDir: path.dirname(getBundledSkillsDir()),
    modelCatalog: buildModelRegistrySnapshot(),
    // Electron main runs `git-commit-push`'s precommit-failure hook (CAN-6012 D3).
    precommitHooks: 'owner',
    ...(codexEnvironment && {
      codexEnvironment: {
        environment: definedEntries(codexEnvironment.environment),
        logicalWorkspaceEnvironmentId:
          codexEnvironment.logicalWorkspaceEnvironmentId,
      },
    }),
  };
}

/** A run's model aliases as its executor will merge and resolve them (CAN-5832). */
interface LaunchModelAliases {
  readonly preferences?: Record<string, PipelineModelAliasPreference>;
  /** Each alias a step could resolve; an alias that would fail is absent. */
  readonly resolutions: Record<string, DaemonModelAliasResolution>;
  /** Where each alias's plugins come from, for a Codex step (CAN-6168). */
  readonly pluginSources?: Record<
    string,
    PipelineModelAliasTarget['pluginSource']
  >;
  /** Some alias names an Agent, which its steps resolve again. */
  readonly agents: boolean;
}

/**
 * The launch's Codex plugin admission (CAN-6168): the facts of every plugin
 * source the run could merge, decided by one pure rule
 * (admitCodexPluginSteps) for each combination of a step's collection and
 * alias. The classifier asks it per step; the per-source sets it also
 * derives are what the daemon re-reads on its own.
 */
async function codexPluginServing(
  snapshots:
    | Readonly<Record<string, ResolvedPipelinePluginCollectionSnapshot>>
    | undefined,
  aliases: LaunchModelAliases | undefined,
): Promise<{
  readonly collections: ReadonlySet<string> | undefined;
  readonly aliasResolutions:
    | Record<string, DaemonModelAliasResolution>
    | undefined;
  readonly admits: (
    collectionId: string | undefined,
    aliasId: string | undefined,
  ) => boolean;
}> {
  const preferences = await readPreferencesFile().catch(() => null);
  const collections: Record<string, CodexPluginSourceFacts> = {};
  for (const [id, snapshot] of Object.entries(snapshots ?? {}))
    collections[id] = codexPluginSourceFacts(
      snapshot.selections,
      snapshot.mcpServers,
    );
  const aliasInputs: Record<string, CodexPluginAdmissionAlias> = {};
  for (const [id, resolution] of Object.entries(aliases?.resolutions ?? {})) {
    const source = aliases?.pluginSources?.[id];
    aliasInputs[id] = {
      plugins: resolution.plugins,
      ...(source?.kind === 'agent' && {
        source: {
          kind: 'agent' as const,
          facts: codexPluginSourceFacts(source.selections),
        },
      }),
      ...(source?.kind === 'collection' && {
        source: {
          kind: 'collection' as const,
          collectionId: source.collectionId,
        },
      }),
    };
  }
  const admission = admitCodexPluginSteps({
    collections,
    aliases: aliasInputs,
    defaultHandler: preferences
      ? (preferences.mcpHttpAuthDefaultHandler ?? DEFAULT_MCP_HTTP_AUTH_HANDLER)
      : null,
    routesMax: PIPELINE_OWNER_MCP_ROUTES_MAX,
  });
  if (admission.routeCapExceeded)
    logMainProcessWarn(
      `Workflow run keeps its Codex plugin steps in this app: they bring ${admission.routes} plugin MCP servers, more than the ${PIPELINE_OWNER_MCP_ROUTES_MAX} a daemon run can bind.`,
    );
  // A source refused on its own is refused in every merge, so these sets
  // never admit what the per-step rule refuses.
  const servedCollections = snapshots
    ? new Set(
        Object.keys(collections).filter(
          (id) => admission.decide(id, undefined) === 'daemon',
        ),
      )
    : undefined;
  const aliasResolutions = aliases
    ? Object.fromEntries(
        Object.entries(aliases.resolutions).map(([id, resolution]) => [
          id,
          resolution.plugins &&
          aliasInputs[id]?.source !== undefined &&
          admission.decide(undefined, id) === 'daemon'
            ? { ...resolution, codexPlugins: true as const }
            : resolution,
        ]),
      )
    : undefined;
  return {
    collections: servedCollections,
    aliasResolutions,
    admits: (collectionId, aliasId) =>
      admission.decide(collectionId, aliasId) === 'daemon',
  };
}

async function resolveLaunchModelAliases(
  pipeline: Pipeline,
  options: ExecutionOptions,
): Promise<LaunchModelAliases | undefined> {
  if (!pipeline.model_aliases?.length) return undefined;
  let preferences: Record<string, PipelineModelAliasPreference> | undefined;
  try {
    preferences = resolveExecutionModelAliasPreferences(pipeline, options);
  } catch {
    // Unreadable preferences: no alias resolves, so its steps run in process.
    return { resolutions: {}, agents: false };
  }
  const resolveAgent = options.runtime.resolvePipelineAgentModelAlias;
  const scope = {
    ...(options.projectId !== undefined && { projectId: options.projectId }),
    ...(options.worktreeId !== undefined && {
      worktreeId: options.worktreeId,
    }),
    ...(options.executionContext !== undefined && {
      executionContext: options.executionContext,
    }),
  };
  const resolutions: Record<string, DaemonModelAliasResolution> = {};
  const pluginSources: Record<
    string,
    PipelineModelAliasTarget['pluginSource']
  > = {};
  let agents = false;
  for (const alias of pipeline.model_aliases) {
    const target = await resolvePipelineModelAliasTarget(
      alias,
      preferences?.[alias.id],
      (agentId) =>
        resolveAgent ? resolveAgent(agentId, scope) : Promise.resolve(null),
    ).catch(() => null);
    if (!target) continue;
    resolutions[alias.id] = { base: target.base, plugins: target.plugins };
    if (target.pluginSource) pluginSources[alias.id] = target.pluginSource;
    agents ||= target.agent;
  }
  return {
    ...(preferences && { preferences }),
    resolutions,
    pluginSources,
    agents,
  };
}

/** A run's plugin collections as its executor will resolve them at start (CAN-5832). */
interface LaunchPluginCollections {
  readonly snapshots: Record<string, ResolvedPipelinePluginCollectionSnapshot>;
}

/**
 * Resolves the run's collections with the executor's own function; null
 * when that fails (the run then fails at start in process, as before). A
 * collection's standalone MCP servers go as references: an SDK step drops
 * them in process too (CAN-6011, CAN-6277).
 */
async function resolveLaunchPluginCollections(
  pipeline: Pipeline,
  options: ExecutionOptions,
): Promise<LaunchPluginCollections | null | undefined> {
  if (!pipeline.plugin_collections?.length) return undefined;
  // From the normalized pipeline, as the executor resolves them, so each
  // snapshot is keyed by the trimmed id the executor looks up.
  const resolved = await Promise.resolve()
    .then(() =>
      resolveExecutionPluginCollections(normalizePipeline(pipeline), options),
    )
    .catch(() => null);
  return resolved ? { snapshots: resolved.snapshots } : null;
}

export async function buildDaemonPipelineLaunch(
  pipeline: Pipeline,
  options: ExecutionOptions,
): Promise<
  | { readonly ok: true; readonly launch: DaemonPipelineLaunch }
  | { readonly ok: false; readonly reason: DaemonPipelineIneligibleReason }
> {
  // A renderer start leaves its source unset; agents, hooks, automations and
  // Portal name theirs. Its scope is derived as dispatch derives runScope.
  if (
    options.initiationSource !== undefined &&
    options.initiationSource !== 'user'
  )
    return { ok: false, reason: 'initiation' };
  if (options.portalCommandId !== undefined)
    return { ok: false, reason: 'portal' };
  const scope =
    options.scope ??
    (options.worktreeId !== undefined ? 'worktree' : 'directory');
  if (scope !== 'worktree' || !options.projectId || !options.worktreeId)
    return { ok: false, reason: 'scope' };
  // A renderer dispatch names the executor's default event, `dispatch`.
  if (
    options.planId !== undefined ||
    (options.eventName !== undefined && options.eventName !== 'dispatch') ||
    options.eventData !== undefined
  )
    return { ok: false, reason: 'trigger' };
  if (
    options.parentExecutionId !== undefined ||
    (options.depth ?? 0) > 0 ||
    (options.childPipelineAuthorizations?.length ?? 0) > 0
  )
    return { ok: false, reason: 'nested' };
  if (
    options.pipelinePackage !== undefined ||
    options.pipelinePackageOverlay !== undefined
  )
    return { ok: false, reason: 'package' };
  // Host steps go to the daemon only when this app spawned it and holds the
  // desktop host the run's steps are applied with (CAN-5771); Claude and
  // Codex model steps only when this app owns it and answers their owner
  // requests (CAN-5095).
  const ownerPossible = isDaemonPipelineOwnerPossible();
  const aliases = ownerPossible
    ? await resolveLaunchModelAliases(pipeline, options)
    : undefined;
  const collections = ownerPossible
    ? await resolveLaunchPluginCollections(pipeline, options)
    : undefined;
  // Codex steps' plugins go to the daemon only where it serves every MCP
  // server they bring (CAN-6168).
  const codexServing = ownerPossible
    ? await codexPluginServing(collections?.snapshots, aliases)
    : undefined;
  const codexCollections = codexServing?.collections;
  const aliasResolutions = codexServing?.aliasResolutions;
  let requiresNodeRuntime = false;
  let nativeModelSelections: DaemonPipelineModelSelection[] = [];
  const classify = (
    runtime: DaemonPipelineClassifierContext['runtime'],
  ): DaemonPipelineClassification => {
    // A retried walk reports its selections again; keep only the admitting walk's.
    nativeModelSelections = [];
    return classifyDaemonPipeline(
      pipeline,
      {
        runtime,
        onNodeRuntimeRequired: () => {
          requiresNodeRuntime = true;
        },
        onModelSelection: (selection): void => {
          nativeModelSelections.push(selection);
        },
        repoPath: options.repoPath ?? options.cwd,
        ...(aliasResolutions && { modelAliases: aliasResolutions }),
        ...(collections && {
          pluginCollections: new Set(Object.keys(collections.snapshots)),
        }),
        ...(codexCollections && { codexPluginCollections: codexCollections }),
        ...(codexServing && { codexPluginAdmission: codexServing.admits }),
        // A step's model may name a run input (CAN-6012).
        ...(ownerPossible && {
          inputs: resolveDaemonPipelineInputs(pipeline, options.inputs),
        }),
        // An action's model preference variable comes from the run's env (CAN-6012).
        ...(ownerPossible && options.env && { env: options.env }),
      },
      {
        hostSteps:
          ownerPossible &&
          desktopPipelineHostActionsOf(options.runtime) !== undefined
            ? 'owner'
            : 'refuse',
        modelSteps: ownerPossible ? 'claude_codex' : 'refuse',
        commitHooks: ownerPossible ? 'owner' : 'refuse',
      },
    );
  };
  let desktopNodeRuntime:
    | Awaited<ReturnType<typeof getDesktopNodeRuntime>>
    | undefined;
  let classification = classify(options.runtime);
  if (!classification.eligible && classification.reason === 'tsx_runtime') {
    // Classification stays synchronous; validate the lazy host payload before retrying.
    desktopNodeRuntime = await getDesktopNodeRuntime();
    classification = classify({ ...options.runtime, ...desktopNodeRuntime });
  }
  if (!classification.eligible)
    return { ok: false, reason: classification.reason };
  const hasModelSteps = classification.modelSteps > 0;
  // D6: the terminal worker runs in Electron main. Plugin collection and
  // model alias preferences reach the host in the launch (CAN-5832).
  if (hasModelSteps && options.agentTerminalMode === true)
    return { ok: false, reason: 'terminal_mode' };
  const inputs: Record<string, string> = {};
  for (const [name, value] of Object.entries(options.inputs ?? {})) {
    if (typeof value !== 'string') return { ok: false, reason: 'limits' };
    inputs[name] = value;
  }
  if (requiresNodeRuntime && !desktopNodeRuntime)
    desktopNodeRuntime = await getDesktopNodeRuntime();
  const candidate: Record<string, unknown> = {
    pipeline,
    cwd: options.cwd,
    bundledActionsDir: options.runtime.bundledActionsDir,
    repoPath: options.repoPath,
    pipelineFileDir: options.pipelineFileDir,
    pipelineDataDir: options.pipelineDataDir,
    assetsDir: options.assetsDir,
    assetPaths: options.assetPaths,
    executionCheckoutRoot: options.executionCheckoutRoot,
    target: options.target,
    pipelinePreferenceLocator: options.pipelinePreferenceLocator,
    sharedPipelineSource: options.sharedPipelineSource,
    curatedPipelineSource: options.curatedPipelineSource,
    initiator: options.initiator,
    agentOrigin: options.agentOrigin,
    env: { ...(options.env ?? {}) },
    ...(options.inputs !== undefined && { inputs }),
    ...(desktopNodeRuntime && {
      nodeProcess: desktopNodeRuntime.nodeProcess,
      tsxRuntime: desktopNodeRuntime.tsxCli,
    }),
    secretEnv: {},
    ...(((classification.hostSteps ?? 0) > 0 || hasModelSteps) && {
      ownerBound: true,
    }),
    ...(hasModelSteps &&
      modelStepLaunch(options, classification, aliases?.agents === true)),
    ...(hasModelSteps &&
      aliases && {
        ...(aliases.preferences && {
          modelAliasPreferences: aliases.preferences,
        }),
        modelAliasResolutions: aliasResolutions ?? aliases.resolutions,
      }),
    ...(hasModelSteps &&
      collections && {
        ...(options.pluginCollectionPreferences !== undefined && {
          pluginCollectionPreferences: options.pluginCollectionPreferences,
        }),
        pluginCollectionSnapshots: collections.snapshots,
      }),
  };
  // Only defined members cross; JSON drops nothing else the schema admits.
  const defined: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(candidate))
    if (value !== undefined) defined[key] = value;
  const parsed = WorkerPipelineHostLaunchSchema.safeParse(
    JSON.parse(JSON.stringify(defined)),
  );
  const processEnvironment = daemonPipelineProcessEnvironment();
  if (
    !parsed.success ||
    !CanopyChildEnvironmentSchema.safeParse(processEnvironment).success
  )
    return { ok: false, reason: 'limits' };
  const worktreePath =
    options.target?.scope === 'worktree' ? options.target.path : options.cwd;
  if (!isDaemonPipelineLaunchInRoots(parsed.data, worktreePath))
    return { ok: false, reason: 'roots' };
  const { secretEnv: _secretEnv, ...pipelineLaunch } = parsed.data;
  void _secretEnv;
  return {
    ok: true,
    launch: {
      pipelineLaunch,
      processEnvironment,
      ...(hasModelSteps && {
        nativeModelSelections: structuredClone(nativeModelSelections),
      }),
    },
  };
}

/**
 * Whether `error` means the daemon could not be reached; records the
 * background service warning when it does.
 */
export function noteDaemonPipelineFallback(error: unknown): boolean {
  const reason = daemonUnreachableReason(error);
  if (reason === null) return false;
  getElectronDaemonHealth().noteFallback('pipelines', reason);
  return true;
}

const owner = new AbortController();

/** Main's own workflow session with the daemon, under its verified authority. */
async function pipelineSession(): Promise<
  ElectronDaemonSession<ElectronDaemonClient>
> {
  getElectronDaemonHealth().setConsumerEnabled('pipelines', true);
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:pipelines',
    authorityId,
    interfaceKind: 'desktop',
    grants: [WORKER_PIPELINE_GRANTS.read, WORKER_PIPELINE_GRANTS.write],
  };
  return getElectronDaemonConnections().get(caller, owner.signal);
}

async function client(): Promise<ElectronDaemonClient> {
  return (await pipelineSession()).client;
}

/** How long a keyed resend waits for the dropped session to reconnect. */
const DAEMON_PIPELINE_RESEND_RECONNECT_MS = 30_000;

/**
 * The client a keyed resend goes out on. A connection that dropped leaves
 * the cached session in place while its lease reconnects, and its `client`
 * getter refuses until then: wait for the lease to be live on a connected
 * client first. Rejects, unreachable, when the session ends or the wait
 * runs out.
 */
async function reconnectedClient(): Promise<ElectronDaemonClient> {
  const session = await pipelineSession();
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let unregister: (() => void) | undefined;
    const settle = (message?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.signal.removeEventListener('abort', ended);
      unregister?.();
      if (message === undefined) {
        resolve();
        return;
      }
      const error = new CanopyClientError({
        kind: 'unavailable',
        message,
        retry: { kind: 'never' },
      });
      markUnreachable(error, 'connection_lost');
      reject(error);
    };
    const ended = (): void =>
      settle('The background service session ended before it reconnected.');
    const timer = setTimeout(
      () => settle('The background service did not reconnect in time.'),
      DAEMON_PIPELINE_RESEND_RECONNECT_MS,
    );
    if (session.signal.aborted) {
      ended();
      return;
    }
    session.signal.addEventListener('abort', ended, { once: true });
    // A live lease issues the registration before `register` returns.
    const remove = session.lease.register(
      `pipeline-resend:${randomUUID()}`,
      (_lease, connected) => {
        if (!connected.signal.aborted) settle();
      },
    );
    if (settled) remove();
    else unregister = remove;
  });
  return session.client;
}

/** A daemon run's step notifications, shown in its space as an in-process run's are (CAN-5868). */
async function daemonPipelineNotifications(): Promise<
  (state: ExecutionState) => (notification: PipelineStepNotification) => void
> {
  const [{ deliverPipelineStepNotifications }, { getMainWindow }] =
    await Promise.all([
      import('./execution-runtime-hooks'),
      import('../lib/main-window-focus'),
    ]);
  return (state) => (notification) => {
    deliverPipelineStepNotifications(
      [notification],
      { projectId: state.project_id, worktreeId: state.worktree_id },
      getMainWindow,
    );
  };
}

/**
 * A followed run's `git-commit-push` hook scope (CAN-6012 D3): its stored
 * worktree, the one its notifications use. A run without one runs no hook.
 */
async function daemonCommitHooks(state: ExecutionState): Promise<
  | {
      readonly scope: DaemonCommitHookScope;
      readonly getWindow: () => BrowserWindow | null;
    }
  | undefined
> {
  if (!state.project_id || !state.worktree_id) return undefined;
  const { getMainWindow } = await import('../lib/main-window-focus');
  return {
    scope: { projectId: state.project_id, worktreeId: state.worktree_id },
    getWindow: getMainWindow,
  };
}

/**
 * Runs the precommit-failure hook for commit results of daemon runs this app
 * sent that settled while nothing followed them (CAN-6012 D3): at startup,
 * after the surviving runs are followed again, and before a recovery control
 * takes a run over in the app.
 */
export async function catchUpDaemonCommitHooksFor(
  executionIds: readonly string[],
  executionsDir: string,
): Promise<readonly string[]> {
  return catchUpDaemonCommitHooks({
    executionIds,
    executionsDir,
    load: (executionId) => loadExecutionState(executionId, executionsDir),
    scopeOf: daemonCommitHooks,
  });
}

export const DAEMON_COMMIT_HOOK_TAKEOVER_REFUSED_MESSAGE =
  'This workflow run still has commit hooks to check. Try again in a moment.';

/**
 * Before the app takes a daemon run over (resume or retry in process), every
 * commit result the daemon left unclaimed is drained; a drain that fails
 * refuses the takeover, so in-process hooks never run beside unclaimed ones.
 */
export async function drainDaemonCommitHooksBeforeTakeover(
  executionId: string,
  executionsDir: string,
  drain: typeof catchUpDaemonCommitHooksFor = catchUpDaemonCommitHooksFor,
): Promise<void> {
  const failed = await drain([executionId], executionsDir);
  if (failed.length > 0)
    throw new Error(DAEMON_COMMIT_HOOK_TAKEOVER_REFUSED_MESSAGE);
}

/** Opens a run's `worker.pipeline.execution.events` on the daemon. */
async function openDaemonPipelineEvents(
  target: ElectronDaemonClient,
  executionId: string,
  onFrame: (frame: DaemonPipelineEventsFrame) => void,
): Promise<DaemonPipelineEventsSubscription> {
  const stream = await target.openStream('worker.pipeline.execution.events', {
    executionId,
  });
  stream.onFrame(onFrame);
  return { close: (): void => stream.close() };
}

function clientErrorCode(error: unknown): string | undefined {
  return error instanceof CanopyClientError ? error.payload.code : undefined;
}

/** A reached daemon's refusal, as the operation's answer. */
function answerOf(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

/** The caller fields an owner-bound run's host steps are applied with (CAN-5771). */
function hostStepsContext(
  options: ExecutionOptions,
  pipelineName: string | undefined,
): DaemonPipelineHostStepsTarget['hostSteps']['context'] {
  return {
    ...(options.pipelineId !== undefined && {
      pipelineId: options.pipelineId,
    }),
    ...(pipelineName !== undefined && { pipelineName }),
    ...(options.executionContext !== undefined && {
      executionContext: options.executionContext,
    }),
    ...(options.initiationSource !== undefined && {
      initiationSource: options.initiationSource,
    }),
    ...(options.agentOrigin !== undefined && {
      agentOrigin: options.agentOrigin,
    }),
    ...(options.initiator !== undefined && { initiator: options.initiator }),
  };
}

/** Where a routed start went: the daemon, or back to in process (D13). */
export type DaemonPipelineStartResult =
  | { readonly kind: 'daemon'; readonly handle: DaemonPipelineExecutionHandle }
  | { readonly kind: 'in_process' };

/** Start a staged daemon launch, or report that it must run in process (D13); recorded once (CAN-5093). */
export function startPipelineInDaemon(
  args: Parameters<typeof startPipelineRoute>[0],
): Promise<DaemonPipelineStartResult> {
  return recordDaemonRouteDecision('workflows', (note) =>
    startPipelineRoute(args, note),
  );
}

type NativeStartAdmission = Awaited<
  ReturnType<typeof prepareNativePipelineStartAdmission>
>;

const NativeSurvivalLaunchMembersSchema = WorkerPipelineHostLaunchSchema.pick({
  nativeRouteEvidence: true,
  nativeRouteBlockers: true,
  nativeSetupFailure: true,
  nativeStartSetup: true,
});
type NativeSurvivalLaunchMembers = Pick<
  WorkerPipelineHostLaunch,
  | 'nativeRouteEvidence'
  | 'nativeRouteBlockers'
  | 'nativeSetupFailure'
  | 'nativeStartSetup'
>;
type NativeRouteBlocker = NonNullable<
  NativeSurvivalLaunchMembers['nativeRouteBlockers']
>[number];

/** JSON data as it crosses to the daemon, or undefined when it cannot. */
function jsonCopy(value: WorkerPipelineStartSetup): unknown {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

/**
 * The survival members a start carries, checked against the launch's own
 * bounds. Evidence that cannot cross is left out, never the start: the run
 * stays app-bound and pauses on quit with the reason recorded (CAN-6996).
 */
function carriedNativeSurvival(
  admission: NativeStartAdmission,
): NativeSurvivalLaunchMembers {
  const blockers = (...extra: NativeRouteBlocker[]): NativeRouteBlocker[] => [
    ...new Set([
      // On-quota is a local distinction, not a new wire blocker.
      ...admission.routes.blockers.map(
        (blocker): NativeRouteBlocker =>
          blocker === 'ai-credits-on-quota' ? 'ai-credits' : blocker,
      ),
      ...admission.blockers,
      ...extra,
    ]),
  ];
  const setup = admission.setup && jsonCopy(admission.setup);
  const attempts: unknown[] = [
    {
      ...(admission.routes.evidence && {
        nativeRouteEvidence: admission.routes.evidence,
      }),
      nativeRouteBlockers:
        setup === undefined ? blockers('setup-lease') : blockers(),
      ...(admission.failure && { nativeSetupFailure: admission.failure }),
      ...(setup !== undefined && { nativeStartSetup: setup }),
    },
    {
      ...(admission.routes.evidence && {
        nativeRouteEvidence: admission.routes.evidence,
      }),
      nativeRouteBlockers: blockers('setup-lease'),
      nativeSetupFailure: admission.failure ?? 'invalid-snapshot',
    },
  ];
  for (const attempt of attempts) {
    const carried = NativeSurvivalLaunchMembersSchema.safeParse(attempt);
    if (carried.success) return carried.data;
  }
  return {
    nativeRouteBlockers: ['unknown', 'setup-lease'],
    nativeSetupFailure: admission.failure ?? 'invalid-snapshot',
  };
}

async function startPipelineRoute(
  args: {
    readonly params: WorkerPipelineExecutionStartParams;
    readonly launch: DaemonPipelineLaunch;
    readonly secrets: RedeemedExecutionSecrets;
    readonly options: ExecutionOptions;
  },
  note: DaemonRouteNote<'workflows'>,
): Promise<DaemonPipelineStartResult> {
  const { params, launch, secrets, options } = args;
  if (!CanopyChildEnvironmentSchema.safeParse(secrets.env).success) {
    note('environment');
    return { kind: 'in_process' };
  }
  const ownerBound = launch.pipelineLaunch.ownerBound === true;
  const hostActions = desktopPipelineHostActionsOf(options.runtime);
  if (ownerBound) {
    if (!hostActions) {
      note('host_actions');
      return { kind: 'in_process' };
    }
    // Nothing was sent: an owner that cannot settle is no background warning.
    try {
      // The subscription says it serves the definitions' requests (CAN-7522).
      registerDaemonDefinitionOwnerRequests();
      await ensureDaemonPipelineOwnerSettlement();
    } catch {
      note('owner_unavailable');
      return { kind: 'in_process' };
    }
  }
  // A host request can come before the start returns: the run's host steps
  // are known from before the send until its mirror is registered.
  const launchName: unknown = launch.pipelineLaunch.pipeline['name'];
  const release =
    ownerBound && hostActions
      ? expectDaemonPipelineHostSteps(params.executionId, {
          executionsDir: options.runtime.executionsDir,
          hostSteps: {
            context: hostStepsContext(
              options,
              typeof launchName === 'string' ? launchName : undefined,
            ),
            actions: hostActions,
          },
        })
      : (): void => undefined;
  // A model step can ask its owner before the start returns (CAN-5095): its
  // run's owner context answers from the start's own scope until it settles.
  const ownerRun: PipelineOwnerRun | undefined = launch.pipelineLaunch
    .providerBinaries
    ? {
        executionId: params.executionId,
        scope: () => ({
          projectId: options.projectId,
          worktreeId: options.worktreeId,
          executionContext: options.executionContext,
          folder: options.executionCheckoutRoot ?? options.cwd,
        }),
        secretValues: getSecretValues(secrets.env),
      }
    : undefined;
  const detachOwner = ownerRun
    ? attachDaemonPipelineOwnerRun(ownerRun)
    : undefined;
  let handedOff = false;
  try {
    let session: ElectronDaemonClient;
    try {
      session = await client();
    } catch (error) {
      if (noteDaemonPipelineFallback(error)) {
        note('unreachable');
        return { kind: 'in_process' };
      }
      throw error;
    }
    const { secrets: _bindings, ...paramsWithoutSecrets } = params;
    void _bindings;
    const nativeEnvironment = {
      ...launch.processEnvironment,
      ...launch.pipelineLaunch.codexEnvironment?.environment,
      ...secrets.env,
      ...launch.pipelineLaunch.env,
    };
    // Survival evidence only ever adds to a start: a failure to build or carry
    // it leaves the run app-bound, pausing on quit with the reason recorded.
    const selections = launch.nativeModelSelections;
    const admission = selections
      ? await import('./daemon-pipeline-start-setup')
          .then(({ prepareNativePipelineStartAdmission: prepare }) =>
            prepare({
              launch: launch.pipelineLaunch,
              selections,
              environment: nativeEnvironment,
              resolveAgent: (agentId) =>
                options.runtime.resolvePipelineAgentModelAlias?.(agentId, {
                  ...(options.projectId !== undefined && {
                    projectId: options.projectId,
                  }),
                  ...(options.worktreeId !== undefined && {
                    worktreeId: options.worktreeId,
                  }),
                  ...(options.executionContext !== undefined && {
                    executionContext: options.executionContext,
                  }),
                }) ?? Promise.resolve(null),
              inspectRoutes: async () => {
                const { inspectNativePipelineLaunch } =
                  await import('./daemon-pipeline-native-admission');
                const input = {
                  params,
                  selections,
                  environment: nativeEnvironment,
                  modelCatalog: launch.pipelineLaunch.modelCatalog,
                };
                const independent = await inspectNativePipelineLaunch(input);
                // Wait only when custody could remove every blocker.
                const accountResolvable = new Set(['policy', 'ai-credits']);
                if (
                  independent.blockers.length === 0 ||
                  independent.blockers.some(
                    (blocker) => !accountResolvable.has(blocker),
                  )
                )
                  return independent;
                const cloudAccountRoute =
                  getDaemonDomainRoute<CloudAccountDaemonRoute>(
                    DAEMON_DOMAIN_IDS.cloudAccount,
                  );
                const accountIdentity = cloudAccountRoute
                  ? await cloudAccountRoute.admissionIdentity(session)
                  : undefined;
                if (accountIdentity === undefined) return independent;
                return inspectNativePipelineLaunch({
                  ...input,
                  // CAN-6997: false until the daemon holds the account.
                  managedAccount: accountIdentity !== undefined,
                  expectedAccountIdentity: accountIdentity,
                });
              },
            }),
          )
          .catch(
            (): NativeStartAdmission => ({
              routes: { blockers: ['unknown'] },
              blockers: [],
              failure: 'setup-inspection',
            }),
          )
      : undefined;
    const nativeSurvival = admission && carriedNativeSurvival(admission);
    const send = async (
      target: ElectronDaemonClient,
    ): Promise<WorkerPipelineExecutionResult> => {
      const targetSurvival = { ...nativeSurvival };
      if (
        targetSurvival.nativeRouteEvidence &&
        !(
          getDaemonDomainRoute<CloudAccountDaemonRoute>(
            DAEMON_DOMAIN_IDS.cloudAccount,
          )?.provisioned(target) ?? false
        )
      ) {
        const legacy = { ...targetSurvival.nativeRouteEvidence };
        delete legacy.policyScope;
        delete legacy.expectedAccountIdentity;
        delete legacy.aiCreditsAttribution;
        targetSurvival.nativeRouteEvidence = legacy;
      }
      return target.instruction(
        'worker.pipeline.execution.start',
        paramsWithoutSecrets,
        {
          metadata: { idempotencyKey: params.executionId },
          execution: {
            childEnvironment: { ...launch.processEnvironment },
            pipelineLaunch: {
              ...launch.pipelineLaunch,
              // Inspect the unmodified user route above. Only the child
              // transport is substituted, by the existing build-gated seam.
              env: {
                ...launch.pipelineLaunch.env,
                ...(launch.nativeModelSelections &&
                  resolvePipelineMockEnvOverride()),
              },
              secretEnv: { ...secrets.env },
              ...targetSurvival,
            },
          },
        },
      );
    };
    // Startup catches up on a commit step that settles while nothing
    // follows the run (CAN-6012 D3); a run that falls back is the app's.
    const commitHooksPending =
      launch.pipelineLaunch.precommitHooks === 'owner' &&
      hasDaemonCommitSteps(launch.pipelineLaunch.pipeline);
    if (commitHooksPending)
      await markDaemonCommitHooksPending(
        options.runtime.executionsDir,
        params.executionId,
      );
    const fallBack = async (): Promise<{ kind: 'in_process' }> => {
      if (commitHooksPending)
        await clearDaemonCommitHooksPending(
          options.runtime.executionsDir,
          params.executionId,
        );
      return { kind: 'in_process' };
    };
    try {
      await send(session);
    } catch (error) {
      if (clientErrorCode(error) === 'worker.pipeline.hostUnavailable') {
        getElectronDaemonHealth().noteFallback('pipelines', 'host_unavailable');
        note('host_unavailable');
        return await fallBack();
      }
      // The daemon saw no owner subscription and ran nothing (CAN-5771).
      if (clientErrorCode(error) === 'worker.pipeline.ownerUnavailable') {
        note('owner_unavailable');
        return await fallBack();
      }
      const dropped =
        session.signal.aborted && !owner.signal.aborted
          ? markUnreachable(error, 'connection_lost')
          : error;
      if (daemonUnreachableReason(dropped) === null) throw answerOf(error);
      // The start may have run: resend it once, keyed, never in process,
      // once the session reconnected.
      try {
        session = await reconnectedClient();
        await send(session);
      } catch (resendError) {
        throw pipelineStartFailedError(resendError);
      }
    }
    // The daemon accepted the start: the run is the daemon's from here.
    note('served');
    const { executionId } = params;
    const executionsDir = options.runtime.executionsDir;
    await markDaemonRun(executionsDir, executionId, {
      ownerBound: ownerBound && hostActions !== undefined,
      modelSteps: ownerRun !== undefined,
      commitHooks: commitHooksPending,
    });
    const state = await loadExecutionState(executionId, executionsDir);
    if (!state) throw pipelineStartFailedError(new Error(NO_STORED_STATE));
    const host = await import('./pipeline-worker-host');
    const dispatch = await import('./pipeline-worker-dispatch');
    const notifications = await daemonPipelineNotifications();
    const openEvents = async (
      onFrame: (frame: DaemonPipelineEventsFrame) => void,
    ): Promise<DaemonPipelineEventsSubscription> =>
      openDaemonPipelineEvents(
        session.signal.aborted ? await client() : session,
        executionId,
        onFrame,
      );
    const handle = new DaemonPipelineExecutionHandle({
      executionId,
      initialState: state,
      executionsDir,
      openEvents,
      cancel: (): Promise<WorkerPipelineExecution> =>
        cancelPipelineInDaemon(executionId, 'finalize'),
      deliverEvent: (event): void =>
        host.deliverDaemonPipelineEvent(event, { executionsDir }),
      deliverOutput: (event): void => host.deliverDaemonPipelineOutput(event),
      deliverNotification: notifications(state),
      commitHooks: await daemonCommitHooks(state),
      sweep: async (id): Promise<void> => {
        await dispatch.sweepOrphanedPipelinesThroughLocalWorker([id]);
      },
      ...(options.runtime.lifecycle && {
        lifecycle: options.runtime.lifecycle,
      }),
      ...(ownerBound &&
        hostActions && {
          ownerBound: true,
          hostSteps: {
            context: hostStepsContext(options, state.pipeline_snapshot.name),
            actions: hostActions,
          },
        }),
      ...(detachOwner && { detachOwner }),
    });
    handedOff = true;
    registerDaemonPipelineExecution(handle);
    if (options.onEvent || options.onStepOutput)
      handle.addObservers({
        ...(options.onEvent && { onEvent: options.onEvent }),
        ...(options.onStepOutput && { onStepOutput: options.onStepOutput }),
      });
    try {
      await options.beforeStart?.(state);
    } finally {
      // The run is in the daemon either way; keep following it.
      handle.follow();
    }
    return { kind: 'daemon', handle };
  } finally {
    release();
    // A start that never reached a mirror releases what its steps were given.
    if (!handedOff) void detachOwner?.(null);
  }
}

const DAEMON_RUN_MARKER = 'daemon-run.json';
const NO_STORED_STATE = 'The background workflow run has no stored state.';

/**
 * What the app recorded when the daemon took a run: that it ran there, and
 * whether its steps ask this app as their owner (host steps, model steps), so
 * a later control restores those bindings, after an app restart too.
 */
interface DaemonRunMark {
  readonly ownerBound: boolean;
  readonly modelSteps: boolean;
  /** The app runs its commit steps' precommit-failure hooks (CAN-6012 D3). */
  readonly commitHooks: boolean;
}

/** `<executionsDir>/<executionId>/host/daemon-run.json`: this app sent the run to the daemon. */
function daemonRunMarkerPath(
  executionsDir: string,
  executionId: string,
): string {
  return path.join(executionsDir, executionId, 'host', DAEMON_RUN_MARKER);
}

/**
 * Records, in the run's main-owned host folder, that the daemon runs this
 * execution (CAN-9910 S3), so its recovery controls go to the daemon after an
 * app restart too, and never to a second writer in this app.
 */
async function markDaemonRun(
  executionsDir: string,
  executionId: string,
  mark: DaemonRunMark,
): Promise<void> {
  const file = daemonRunMarkerPath(executionsDir, executionId);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({ version: 1, ...mark })}\n`, {
    mode: 0o600,
  });
}

/** The run's mark, from its durable file; null when this app never sent it to the daemon. */
export async function readDaemonRunMark(
  executionsDir: string,
  executionId: string,
): Promise<DaemonRunMark | null> {
  const parsed: unknown = await readFile(
    daemonRunMarkerPath(executionsDir, executionId),
    'utf8',
  )
    .then((text): unknown => JSON.parse(text))
    .catch(() => null);
  if (typeof parsed !== 'object' || parsed === null) return null;
  const flag = (name: string): boolean => Reflect.get(parsed, name) === true;
  return {
    ownerBound: flag('ownerBound'),
    modelSteps: flag('modelSteps'),
    commitHooks: flag('commitHooks'),
  };
}

/** Drops the mark of a run the app took over from the daemon. */
export async function forgetDaemonRun(
  executionsDir: string,
  executionId: string,
): Promise<void> {
  await rm(daemonRunMarkerPath(executionsDir, executionId), { force: true });
}

/**
 * Whether a run this app sent to the daemon takes its recovery controls
 * there (CAN-9910 S3): the platforms its start goes to, Windows included
 * (#13001 gives every daemon spawn its owner credential), while the daemon
 * is not latched unreachable.
 */
export function selectDaemonPipelineControl(): boolean {
  return (
    isDaemonPipelinePlatformEligible(hostPlatform()) &&
    !getElectronDaemonHealth().isLatched()
  );
}

/** A control's params without its secret bindings, which never cross. */
function withoutBindings<P extends { readonly secrets?: unknown }>(
  params: P,
): Omit<P, 'secrets'> {
  const { secrets: _bindings, ...rest } = params;
  void _bindings;
  return rest;
}

/** What one daemon control carries besides its request (CAN-9910 S3). */
export interface DaemonPipelineControlCarry {
  /** The execution secrets core redeemed for this control alone. */
  readonly secretEnv: Readonly<Record<string, string>>;
  /**
   * The run's current public environment, as the app's own resume uses;
   * absent for a held control, which starts nothing.
   */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * The app admitted no new start: a variant cancel is recorded and a run
   * it would continue stays paused.
   */
  readonly holdPaused?: boolean;
}

/**
 * The Codex app-server profile a control's run uses, resolved now, as a
 * start resolves it: the daemon keeps no earlier one, whose values may
 * include a secret revoked since (CAN-9910 S3).
 */
function controlCodexEnvironment(
  projectId: string | undefined,
): NonNullable<WorkerPipelineHostLaunch['codexEnvironment']> {
  const profile = resolveCodexRuntimeEnvironmentProfile({
    runtime: 'pipeline',
    ...(projectId ? { workspaceId: projectId } : {}),
  });
  return {
    environment: definedEntries(profile.environment),
    logicalWorkspaceEnvironmentId: profile.logicalWorkspaceEnvironmentId,
  };
}

/**
 * Sends one recovery control with the secrets redeemed for it. Bindings
 * never cross: the daemon redeems nothing, so the values travel in
 * `_execution.pipelineControl` for this control only.
 */
async function sendPipelineControl(
  control: PipelineControlRequest,
  carry: DaemonPipelineControlCarry,
  codexEnvironment: WorkerPipelineHostLaunch['codexEnvironment'],
): Promise<WorkerPipelineControlResult> {
  let session: ElectronDaemonClient;
  try {
    session = await client();
  } catch (error) {
    noteDaemonPipelineFallback(error);
    throw answerOf(error);
  }
  const options = {
    metadata: { idempotencyKey: control.params.requestId },
    execution: {
      childEnvironment: {},
      pipelineControl: {
        secretEnv: { ...carry.secretEnv },
        ...(carry.env && { env: { ...carry.env } }),
        ...(codexEnvironment && { codexEnvironment }),
        ...(carry.holdPaused && { holdPaused: true as const }),
      },
    },
  };
  const send = (
    target: ElectronDaemonClient,
  ): Promise<WorkerPipelineControlResult> => {
    switch (control.operation) {
      case 'worker.pipeline.execution.resume':
        return target.instruction(
          control.operation,
          withoutBindings(control.params),
          options,
        );
      case 'worker.pipeline.execution.retry':
        return target.instruction(
          control.operation,
          withoutBindings(control.params),
          options,
        );
      case 'worker.pipeline.matrixJob.retry':
        return target.instruction(
          control.operation,
          withoutBindings(control.params),
          options,
        );
      case 'worker.pipeline.matrixVariant.cancel':
        return target.instruction(control.operation, control.params, options);
    }
  };
  try {
    return await send(session);
  } catch (error) {
    const dropped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    if (daemonUnreachableReason(dropped) === null) {
      noteDaemonPipelineFallback(dropped);
      throw answerOf(error);
    }
    // The control may have reached the daemon and started work: resend it
    // once, keyed by the same request id, so the daemon's receipt answers
    // with what it did (an identical resend replays, one still under way is
    // joined). A daemon that restarted meanwhile no longer holds the run and
    // answers executionNotFound, so the app takes over a run nothing runs.
    // The resend waits for the dropped session to reconnect.
    try {
      return await send(await reconnectedClient());
    } catch (resendError) {
      noteDaemonPipelineFallback(resendError);
      throw answerOf(resendError);
    }
  }
}

/**
 * Sends a Resume, Retry, matrix job retry or matrix variant cancel of a run
 * this app started in the daemon (CAN-9910 S3). The caller authorized it and
 * core redeemed `secretEnv` for this control alone. A paused run lost its
 * follower, and with it the host steps and model owner context its steps
 * ask; the daemon can restart the run as soon as the control arrives, so both
 * are registered first. A run that runs again gets a new follower, carrying
 * them, that streams its events until it pauses or ends. Resolves null when
 * the daemon no longer holds the run (it restarted since), so the app may
 * take over a run nothing executes.
 */
export async function controlPipelineInDaemon(
  control: PipelineControlRequest,
  carry: DaemonPipelineControlCarry,
  executionsDir: string,
): Promise<{
  readonly outcome: WorkerPipelineControlOutcome;
  readonly state: ExecutionState;
} | null> {
  const { executionId } = control.params;
  const target =
    control.operation === 'worker.pipeline.execution.retry' &&
    control.params.mode === 'from_start' &&
    control.params.newExecutionId !== undefined
      ? control.params.newExecutionId
      : executionId;
  // The run's bindings, rebuilt from what its start stored: its follower
  // released them when it paused, and an app restart forgets them.
  const mark = (await readDaemonRunMark(executionsDir, executionId)) ?? {
    ownerBound: false,
    modelSteps: false,
    commitHooks: false,
  };
  const stored = await loadExecutionState(executionId, executionsDir);
  const actions =
    mark.ownerBound && stored
      ? desktopPipelineHostActionsOf(
          (
            await import('./execution-runtime')
          ).createElectronExecutionRuntime(),
        )
      : undefined;
  const hostSteps =
    stored && actions
      ? {
          context: {
            pipelineId: stored.pipeline_id,
            pipelineName: stored.pipeline_snapshot.name,
            executionContext: stored.execution_context,
            initiationSource: stored.initiation_source,
            agentOrigin: stored.agent_origin,
            initiator: stored.initiator,
          },
          actions,
        }
      : undefined;
  const ownerRun: PipelineOwnerRun | undefined =
    mark.modelSteps && stored
      ? {
          executionId: target,
          scope: () => ({
            projectId: stored.project_id,
            worktreeId: stored.worktree_id,
            executionContext: stored.execution_context,
            folder: stored.execution_checkout_root ?? stored.cwd,
          }),
          secretValues: getSecretValues(carry.secretEnv),
        }
      : undefined;
  if (hostSteps) {
    registerDaemonDefinitionOwnerRequests();
    await ensureDaemonPipelineOwnerSettlement();
  }
  const release = hostSteps
    ? expectDaemonPipelineHostSteps(target, { executionsDir, hostSteps })
    : (): void => undefined;
  const detachOwner = ownerRun
    ? attachDaemonPipelineOwnerRun(ownerRun)
    : undefined;
  let handedOff = false;
  try {
    // The paused follower's scans cleared the hooks' pending mark: once they
    // have run, the run that goes on is marked before the control is sent,
    // so startup catches up after a crash too.
    if (mark.commitHooks) {
      await daemonCommitHookScansSettled(executionId);
      await markDaemonCommitHooksPending(executionsDir, target);
    }
    let result: WorkerPipelineControlResult;
    try {
      result = await sendPipelineControl(
        control,
        carry,
        // Only a run with model steps can reach Codex, and a held control
        // starts nothing.
        mark.modelSteps && stored && !carry.holdPaused
          ? controlCodexEnvironment(stored.project_id)
          : undefined,
      );
    } catch (error) {
      // The daemon lost the run, for one when it restarted since.
      if (
        error instanceof CanopyOperationError &&
        error.payload.code === 'worker.pipeline.executionNotFound'
      )
        return null;
      throw error;
    }
    const id = result.execution.executionId;
    if (id !== executionId) await markDaemonRun(executionsDir, id, mark);
    const state = await loadExecutionState(id, executionsDir);
    if (!state) throw pipelineControlFailedError(new Error(NO_STORED_STATE));
    // A new follower carries the run on, or, for a run the control left
    // paused or ended, reports that state to every window and subscriber
    // once and settles. Its commit hooks come from the mark: the previous
    // follower cleared their pending file when it paused. Only a run the
    // daemon started again is Workflow Advisor's to watch.
    if (!getDaemonPipelineExecutionHandle(id)) {
      await followResumedDaemonRun(
        state,
        executionsDir,
        true,
        {
          ...(hostSteps && { ownerBound: true, hostSteps }),
          ...(detachOwner && { detachOwner }),
          ...(mark.commitHooks && {
            commitHooks: await daemonCommitHooks(state),
          }),
        },
        { attach: true, advise: result.outcome === 'started' },
      );
      handedOff = true;
    }
    return { outcome: result.outcome, state };
  } finally {
    release();
    // Nothing runs again here, so its steps ask nothing until the next control.
    if (!handedOff) void detachOwner?.(null).catch(() => undefined);
  }
}

/** Cancel or drain a daemon run Electron main follows (D11). */
export async function cancelPipelineInDaemon(
  executionId: string,
  mode: WorkerPipelineCancelMode,
): Promise<WorkerPipelineExecution> {
  try {
    const result = await (
      await client()
    ).instruction(
      'worker.pipeline.execution.cancel',
      { executionId, mode },
      { metadata: { idempotencyKey: randomUUID() } },
    );
    return result.execution;
  } catch (error) {
    const code = clientErrorCode(error);
    if (code === 'worker.pipeline.drainTimedOut')
      throw new PipelineDrainTimeoutError();
    if (code === 'worker.pipeline.executionNotFound')
      throw pipelineExecutionNotFoundError();
    throw answerOf(error);
  }
}

function isLiveOtherProcess(pid: number | undefined): boolean {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrnoException(error) && error.code === 'EPERM';
  }
}

/**
 * Whether another live process, such as the daemon's pipeline host after an
 * app restart, still executes this stored run (D10, CAN-9910 S3): the app
 * then takes no recovery control of it, so it never becomes a second writer.
 */
export function isExecutedElsewhere(state: ExecutionState): boolean {
  return (
    (state.status === 'running' || state.status === 'pending') &&
    isLiveOtherProcess(state.owner_pid)
  );
}

/**
 * A resumed run skips the start lifecycle, so it takes only the wake lock
 * that start would have taken. Its settle reports a save that failed, as an
 * in-process run's does (CAN-7095).
 */
function resumedRunLifecycle(executionId: string): ExecutionLifecycleHooks {
  const release = getExecutionAccounting().keepAwake('pipeline', executionId);
  return {
    onExecutionSettled: (state): void => {
      release();
      reportPipelinePersistFailure(state);
    },
  };
}

/**
 * Runs an earlier launch left running under another live owner, such as the
 * daemon's pipeline host, stay active work after a restart (CAN-5086). Main
 * reopens each one's events on the daemon, so its output and step events
 * stream again (CAN-5869); a run the daemon is not running, or any run on a
 * host without daemon workflows, is followed through the store until it
 * settles.
 */
export async function followSurvivingDaemonRuns(
  executionIds: readonly string[],
  executionsDir: string,
): Promise<void> {
  const daemonServes = isDaemonPipelinePlatformEligible(hostPlatform());
  for (const executionId of executionIds) {
    const state = await loadExecutionState(executionId, executionsDir).catch(
      () => null,
    );
    if (
      !state ||
      (state.status !== 'running' && state.status !== 'pending') ||
      !isLiveOtherProcess(state.owner_pid)
    )
      continue;
    await followResumedDaemonRun(state, executionsDir, daemonServes);
  }
}

/**
 * Follows a daemon run this launch did not start, or one a recovery control
 * restarted (CAN-9910 S3), carrying `extra` (its owner bindings, if any).
 */
async function followResumedDaemonRun(
  state: ExecutionState,
  executionsDir: string,
  daemonServes: boolean,
  extra: Pick<
    DaemonPipelineExecutionHandleOptions,
    'ownerBound' | 'hostSteps' | 'detachOwner' | 'commitHooks'
  > = {},
  join: {
    /** Joins the run's existing subscribers, which outlive its paused follower. */
    readonly attach: boolean;
    /**
     * Workflow Advisor watches it: only a run a control started again. A
     * control that left it paused or ended adds no Advisor turn.
     */
    readonly advise: boolean;
  } = { attach: false, advise: false },
): Promise<void> {
  const { attach, advise } = join;
  const executionId = state.id;
  const host = await import('./pipeline-worker-host');
  const dispatch = await import('./pipeline-worker-dispatch');
  const notifications = await daemonPipelineNotifications();
  const handle = new DaemonPipelineExecutionHandle({
    executionId,
    initialState: state,
    executionsDir,
    ...(daemonServes && {
      openEvents: async (
        onFrame: (frame: DaemonPipelineEventsFrame) => void,
      ): Promise<DaemonPipelineEventsSubscription> =>
        openDaemonPipelineEvents(await client(), executionId, onFrame),
    }),
    cancel: (): Promise<WorkerPipelineExecution> =>
      cancelPipelineInDaemon(executionId, 'finalize'),
    deliverEvent: (event): void =>
      host.deliverDaemonPipelineEvent(event, { executionsDir }),
    deliverOutput: (event): void => host.deliverDaemonPipelineOutput(event),
    deliverNotification: notifications(state),
    // Only a run this app marked is its to hook (CAN-6012 D3).
    ...((await hasDaemonCommitHooksPending(executionsDir, executionId)) && {
      commitHooks: await daemonCommitHooks(state),
    }),
    sweep: async (id): Promise<void> => {
      await dispatch.sweepOrphanedPipelinesThroughLocalWorker([id]);
    },
    lifecycle: resumedRunLifecycle(executionId),
    ...extra,
  });
  registerDaemonPipelineExecution(handle);
  if (attach) {
    // As a start's daemon run: its subscribers and its core run record
    // follow the new handle.
    dispatch.followExecutionHandle(handle);
  }
  if (advise) {
    // As a start's: Workflow Advisor's reports and ETA follow a run that
    // goes on.
    const [{ getPipelineAdvisorService }, runtime, { getMainWindow }] =
      await Promise.all([
        import('./pipeline-advisor'),
        import('./execution-runtime'),
        import('../lib/main-window-focus'),
      ]);
    getPipelineAdvisorService().watchExecution({
      handle,
      runtime: runtime.createElectronExecutionRuntime(getMainWindow),
      getWindow: getMainWindow,
    });
  }
  // A run a control resumed that already ended still reports what its steps
  // notified meanwhile (CAN-9910 S3).
  handle.follow({ resumed: true, drain: attach });
}

/**
 * The pipeline workflow daemon route gateway returned by the Lane 7 seam
 * (CAN-9913). Each field is a function already owned by this module; callers
 * resolve it through `resolvePipelineDaemonRoute()`.
 */
export interface PipelineDaemonRouteGateway {
  selectDaemonPipeline: typeof selectDaemonPipeline;
  buildDaemonPipelineLaunch: typeof buildDaemonPipelineLaunch;
  noteDaemonPipelineIneligible: typeof noteDaemonPipelineIneligible;
  startPipelineInDaemon: typeof startPipelineInDaemon;
  cancelPipelineInDaemon: typeof cancelPipelineInDaemon;
  drainDaemonCommitHooksBeforeTakeover: typeof drainDaemonCommitHooksBeforeTakeover;
  catchUpDaemonCommitHooksFor: typeof catchUpDaemonCommitHooksFor;
  followSurvivingDaemonRuns: typeof followSurvivingDaemonRuns;
  controlPipelineInDaemon: typeof controlPipelineInDaemon;
  readDaemonRunMark: typeof readDaemonRunMark;
  forgetDaemonRun: typeof forgetDaemonRun;
  isExecutedElsewhere: typeof isExecutedElsewhere;
  selectDaemonPipelineControl: typeof selectDaemonPipelineControl;
}

/**
 * Lazy handle registered under `DAEMON_DOMAIN_IDS.pipelines` (CAN-9913) so
 * `desktop-runtime.ts` registers the pipelines domain at startup without
 * pulling `daemon-pipeline-route.ts` (and `@canopy/execution-engine`) into its
 * static boot graph.
 */
export interface PipelineDaemonRoute {
  load(): Promise<PipelineDaemonRouteGateway | null>;
}

/**
 * Returns the pipeline daemon route gateway when this platform hosts
 * workflows in the daemon, or `null` on ineligible platforms (CAN-9913).
 */
export function createPipelineDaemonRoute(): PipelineDaemonRouteGateway | null {
  if (!isDaemonPipelinePlatformEligible(hostPlatform())) return null;
  return {
    selectDaemonPipeline,
    buildDaemonPipelineLaunch,
    noteDaemonPipelineIneligible,
    startPipelineInDaemon,
    cancelPipelineInDaemon,
    drainDaemonCommitHooksBeforeTakeover,
    catchUpDaemonCommitHooksFor,
    followSurvivingDaemonRuns,
    controlPipelineInDaemon,
    readDaemonRunMark,
    forgetDaemonRun,
    isExecutedElsewhere,
    selectDaemonPipelineControl,
  };
}
