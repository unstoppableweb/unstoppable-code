import {
  assertScheduleLaunchAllowed,
  whenRollbackDisabledLoaded,
} from '../automations/schedule-fail-closed-hold';
import type { BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { parseBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { isBotModesEnabled } from '../bots/bot-modes-rollout';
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
  pipelineLaunchRefusedError,
  pipelineStartFailedError,
  type PipelineControlRequest,
} from '@canopy/core-runtime/node/pipeline';
import {
  CanopyChildEnvironmentSchema,
  WORKER_PIPELINE_GRANTS,
  WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES,
  WorkerPipelineEnvironmentSchema,
  WorkerPipelineHostLaunchSchema,
  type CanopyCallerDescriptor,
  type WorkerPipelineCancelMode,
  type WorkerPipelineControlOutcome,
  type WorkerPipelineControlResult,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionResult,
  type WorkerPipelineExecutionStartParams,
  type WorkerPipelineHostLaunch,
  type WorkerPipelineLaunchEvent,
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
import { getWorkspaceType } from '../lib/workspace-registry';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import {
  checkDesktopPipelineChildren,
  desktopPipelineParent,
} from './daemon-pipeline-children';
import { getDesktopNodeRuntime } from '../lib/node-runtime';
import {
  classifyWithDesktopNodeRuntime,
  needsClaudeWorkerFallback,
  type DesktopNodeRuntime,
} from './daemon-pipeline-classification';
import { PIPELINE_OWNER_MCP_ROUTES_MAX } from './pipeline-owner-mcp';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  admitPipelineLaunchFreshPins,
  freshPinModelRegistrySnapshot,
} from '../models/fresh-pin-harness';
import {
  DAEMON_PIPELINE_PLATFORMS,
  daemonPipelineProcessEnvironment,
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
import {
  PIPELINE_DAEMON_UNAVAILABLE_CODE,
  type DaemonPipelineRouteContext,
} from './daemon-pipeline-route-context';
import type { prepareNativePipelineStartAdmission } from './daemon-pipeline-start-setup';
import { desktopPipelineHostActionsOf } from './pipeline-host-requests';
import { isErrnoException } from '../lib/type-guards';
import { attachDaemonPipelineOwnerRun } from './daemon-pipeline-model-owner';
import type { PipelineOwnerRun } from './pipeline-owner-requests';
import { registerDaemonDefinitionOwnerRequests } from './daemon-definition-owner-requests';
import { resolveCodexRuntimeEnvironmentProfile } from '../lib/user-environment-runtime';
import { resolvePipelineMockEnvOverride } from '@canopy/execution-engine/node/e2e-mock-env';
import {
  getBundledClaudeBinaryPath,
  getBundledCodexBinaryPath,
  getBundledSkillsDir,
} from './config-paths';

/**
 * Routing of local workflow starts to the daemon's pipeline host (CAN-5086,
 * CAN-9910 P1). Every local caller goes there: the renderer, agent tools,
 * hooks, automations, App Advisor and recovery. Only Remote Control starts
 * (the bridge's `pipelines:execute`, Portal) stay in process, a named
 * residual of CAN-8398. A daemon that is latched or cannot be reached
 * refuses the start as `unavailable` (Ruling 17:00 Dec 11): nothing runs in
 * process instead. Both hosts run the same executor over the same execution
 * store, so a run either host started needs no repair in the other.
 */

export { DAEMON_PIPELINE_PLATFORMS };

export { PIPELINE_DAEMON_UNAVAILABLE_CODE };

/** No run was started, in the daemon or in process; the same start may be sent again. */
export function daemonPipelineUnavailable(
  reason:
    | 'latched'
    | 'unreachable'
    | 'host_unavailable'
    | 'host_actions'
    | 'owner_unavailable',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: PIPELINE_DAEMON_UNAVAILABLE_CODE,
    message: 'The background service is unavailable. Try again.',
    details: { reason, effects: 'none' },
    retry: { kind: 'same_request' },
  });
}

export interface DaemonPipelineRouteInput {
  readonly platform: PlatformOperatingSystem | null;
  readonly context: DaemonPipelineRouteContext | undefined;
  /** Main's record says the daemon cannot be reached right now. */
  readonly daemonLatched: boolean;
}

/** Why a start stays in process or is refused, or `null` when it goes to the daemon. */
export function daemonPipelineRouteExclusion(
  input: DaemonPipelineRouteInput,
): 'platform' | 'remote_control' | 'latched' | null {
  if (!isDaemonPipelinePlatformEligible(input.platform)) return 'platform';
  if (input.context?.remoteControl === true) return 'remote_control';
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

/**
 * Reads only local state: the platform and the health latch. A latched
 * daemon refuses the start (`daemonPipelineUnavailable`), never running it
 * in process.
 */
export function selectDaemonPipeline(
  context: DaemonPipelineRouteContext | undefined,
): boolean {
  const exclusion = daemonPipelineRouteExclusion({
    platform: hostPlatform(),
    context,
    daemonLatched: getElectronDaemonHealth().isLatched(),
  });
  if (exclusion !== null) recordDaemonRoute('workflows', exclusion);
  if (exclusion === 'latched') throw daemonPipelineUnavailable('latched');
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
  'package',
  // CAN-5095: the Claude terminal worker stays in process.
  'terminal_mode',
  // CAN-10162 R5: a run Bots started needs this app to answer its steps.
  'bot_mode',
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

/**
 * CAN-10162 R5: whether a run's steps ask its owner (any Bot, or the floor).
 * The daemon asks for every step of such a run it holds an owner channel
 * for, so this app answers for it whatever the switch says; with the switch
 * off the answer is "allowed".
 */
function carriesBotModeOrigins(botModeOrigins: unknown): boolean {
  const parsed = parseBotModeOrigins(botModeOrigins);
  return (
    parsed.kind === 'garbled' ||
    (parsed.kind === 'set' && parsed.origins.length > 0)
  );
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
    modelCatalog: freshPinModelRegistrySnapshot('pipeline-launch'),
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
  /** Aliases naming Agents, which their steps resolve again. */
  readonly agents: ReadonlySet<string>;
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
    return { resolutions: {}, agents: new Set() };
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
  const agents = new Set<string>();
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
    if (target.agent) agents.add(alias.id);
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

function refuseLaunch(): never {
  recordDaemonRoute('workflows', 'limits');
  throw pipelineLaunchRefusedError();
}

/**
 * Runtime callers can supply scalars even though the executor consumes strings.
 * Classify and execute the same values. Never run object coercion hooks or
 * let serialization drop a value, change a non-finite number or mask a bad key.
 */
function launchStrings(
  values: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  const prototype: unknown = Object.getPrototypeOf(values);
  if (
    (prototype !== null && prototype !== Object.prototype) ||
    Object.getOwnPropertySymbols(values).length
  )
    refuseLaunch();
  for (const key of Object.keys(values)) {
    const entry = Object.getOwnPropertyDescriptor(values, key);
    if (!entry || !('value' in entry)) refuseLaunch();
    const value: unknown = entry.value;
    if (value === undefined) continue;
    if (key === '__proto__' || key.includes('\0')) refuseLaunch();
    if (typeof value === 'string' && !value.includes('\0')) result[key] = value;
    else if (
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    )
      result[key] = String(value);
    else refuseLaunch();
  }
  return result;
}

function parseLaunch(
  candidate: Record<string, unknown>,
): WorkerPipelineHostLaunch {
  try {
    // Drop optional undefined fields the same way the wire does. Bound the
    // combined payload before copying it, including JSON escaping.
    const json = JSON.stringify(candidate);
    if (Buffer.byteLength(json) <= 32 * 1024 * 1024) {
      const parsed = WorkerPipelineHostLaunchSchema.safeParse(JSON.parse(json));
      if (parsed.success) return parsed.data;
    }
  } catch {
    // A circular or non-JSON launch must not leak its contents into an error.
  }
  return refuseLaunch();
}

/** A trigger file's text, or null when it can't be read or can't cross. */
async function launchEventFileText(file: string): Promise<string | null> {
  const info = await stat(file).catch(() => null);
  if (
    !info?.isFile() ||
    info.size > WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES
  )
    return null;
  return readFile(file, 'utf8').catch(() => null);
}

/**
 * The trigger event a start's launch carries (CAN-9910 P1-G2): undefined for
 * a `dispatch` start, null when the launch can't carry it as the executor
 * runs it in process. Text crosses, as the executor reads it (a path wins
 * over text); a plan read from a path needs its tracked plan, where the
 * run's writes return, and a task run that names its own plan file stays.
 */
async function launchEventOf(
  options: ExecutionOptions,
): Promise<WorkerPipelineLaunchEvent | null | undefined> {
  const { eventName = 'dispatch', eventData, planId } = options;
  if (eventName === 'dispatch')
    return planId === undefined && eventData === undefined ? undefined : null;
  const plan = eventData?.plan_ready;
  const task = eventData?.task_ready;
  if (eventName === 'plan_ready' && task === undefined) {
    const id = planId ?? plan?.planId;
    if (planId && plan?.planId && planId !== plan.planId) return null;
    const planText = plan?.plan_path
      ? id && (await launchEventFileText(plan.plan_path))
      : plan?.plan_text;
    return planText
      ? { name: 'plan_ready', planText, ...(id && { planId: id }) }
      : null;
  }
  if (
    eventName !== 'task_ready' ||
    plan !== undefined ||
    planId !== undefined ||
    task === undefined ||
    task.plan_path !== undefined
  )
    return null;
  const taskText = task.task_path
    ? await launchEventFileText(task.task_path)
    : task.task_text;
  return taskText ? { name: 'task_ready', taskText } : null;
}

export async function buildDaemonPipelineLaunch(
  pipeline: Pipeline,
  options: ExecutionOptions,
): Promise<
  | { readonly ok: true; readonly launch: DaemonPipelineLaunch }
  | { readonly ok: false; readonly reason: DaemonPipelineIneligibleReason }
> {
  // Every local source goes (CAN-9910 P1); a Portal start is Remote
  // Control's (CAN-8398). Its scope is derived as dispatch derives runScope.
  if (options.initiationSource === 'portal')
    return { ok: false, reason: 'initiation' };
  if (options.portalCommandId !== undefined)
    return { ok: false, reason: 'portal' };
  const scope =
    options.scope ??
    (options.worktreeId !== undefined ? 'worktree' : 'directory');
  // The daemon admits a worktree run in its worktree, a directory run only
  // in its cowork folder and a global run, with no checkout, in the data root
  // (CAN-9910 P1-G1). A project-root directory run stays here until G1b.
  const admitted =
    scope === 'global'
      ? options.repoPath === undefined
      : scope === 'directory'
        ? options.projectId !== undefined &&
          getWorkspaceType(options.projectId) === 'cowork'
        : Boolean(options.projectId && options.worktreeId);
  if (!admitted) return { ok: false, reason: 'scope' };
  const event = await launchEventOf(options);
  if (event === null) return { ok: false, reason: 'trigger' };
  if (
    options.pipelinePackage !== undefined ||
    options.pipelinePackageOverlay !== undefined
  )
    return { ok: false, reason: 'package' };
  const parent = desktopPipelineParent(options);
  const env = launchStrings(options.env ?? {});
  const inputs =
    options.inputs === undefined ? undefined : launchStrings(options.inputs);
  // Host steps go to the daemon only when this app spawned it and holds the
  // desktop host the run's steps are applied with (CAN-5771); Claude and
  // Codex model steps only when this app owns it and answers their owner
  // requests (CAN-5095).
  const ownerPossible = isDaemonPipelineOwnerPossible();
  // A plan or task run's plan writes reach its tracked plan through its owner.
  if (event && !ownerPossible) return { ok: false, reason: 'trigger' };
  // While Bot modes are on, such a run is bound to this app, which decides
  // each of its steps; with the switch off its launch is unchanged.
  const botModeSteps =
    isBotModesEnabled() && carriesBotModeOrigins(options.botModeOrigins);
  if (botModeSteps && !ownerPossible) return { ok: false, reason: 'bot_mode' };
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
          inputs: resolveDaemonPipelineInputs(pipeline, inputs),
        }),
        // An action's model preference variable comes from the run's env (CAN-6012).
        ...(ownerPossible && options.env && { env }),
      },
      {
        hostSteps:
          ownerPossible &&
          desktopPipelineHostActionsOf(options.runtime) !== undefined
            ? 'owner'
            : 'refuse',
        modelSteps: ownerPossible ? 'claude_codex' : 'refuse',
        commitHooks: ownerPossible ? 'owner' : 'refuse',
        // A composite's model input resolves as the host resolves it (CAN-6316 G4).
        compositeModels: ownerPossible ? 'resolve' : 'refuse',
        childPipelines:
          options.childPipelineAuthorizations === undefined ? 'refuse' : 'host',
      },
    );
  };
  const firstWalk = classifyWithDesktopNodeRuntime(
    () => options.runtime,
    classify,
  );
  let desktopNodeRuntime: DesktopNodeRuntime | undefined;
  let classification: DaemonPipelineClassification;
  if ('lookup' in firstWalk) {
    // Only a tsx retry awaits; the second walk and the launch share its continuation.
    desktopNodeRuntime = await firstWalk.lookup;
    classification = firstWalk.complete(desktopNodeRuntime);
  } else classification = firstWalk.classification;
  if (!classification.eligible)
    return { ok: false, reason: classification.reason };
  admitPipelineLaunchFreshPins(nativeModelSelections);
  const hasChildren = (classification.childPipelines ?? 0) > 0;
  if (hasChildren) {
    const checked = await checkDesktopPipelineChildren(pipeline, options);
    if (!checked.eligible) return { ok: false, reason: 'child_pipeline' };
    requiresNodeRuntime ||= checked.requiresNodeRuntime;
  }
  const hasModelSteps = classification.modelSteps > 0;
  // D6: the terminal worker runs in Electron main. Plugin collection and
  // model alias preferences reach the host in the launch (CAN-5832). A run
  // whose turned-off worker keeps its strict MCP boundary stays here too: the
  // daemon host has no such option (CAN-9909).
  if (
    hasModelSteps &&
    (options.agentTerminalMode === true ||
      (options.claudeWorkerStrictMcp === true &&
        nativeModelSelections.some((selection) =>
          needsClaudeWorkerFallback(selection, aliases?.agents),
        )))
  )
    return { ok: false, reason: 'terminal_mode' };
  if (requiresNodeRuntime && !desktopNodeRuntime)
    desktopNodeRuntime = await getDesktopNodeRuntime();
  const candidate: Record<string, unknown> = {
    pipeline,
    parent,
    childPipelineAuthorizations: options.childPipelineAuthorizations,
    ...(hasChildren && {
      bundledResourcesDir: path.dirname(getBundledSkillsDir()),
    }),
    // A global run works in its global workspace under the data root.
    cwd: scope === 'global' ? getCanopyDataDir() : options.cwd,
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
    botModeOrigins: options.botModeOrigins,
    env,
    inputs,
    ...(event && { event }),
    ...(desktopNodeRuntime && {
      nodeProcess: desktopNodeRuntime.nodeProcess,
      tsxRuntime: desktopNodeRuntime.tsxCli,
    }),
    secretEnv: {},
    ...(((classification.hostSteps ?? 0) > 0 ||
      hasModelSteps ||
      event ||
      botModeSteps) && {
      ownerBound: true,
    }),
    ...(hasModelSteps &&
      modelStepLaunch(options, classification, Boolean(aliases?.agents.size))),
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
  const parsed = parseLaunch(candidate);
  const processEnvironment = daemonPipelineProcessEnvironment();
  if (!WorkerPipelineEnvironmentSchema.safeParse(processEnvironment).success)
    refuseLaunch();
  // Only the daemon can resolve the selected worktree and admit the paths.
  // A root refusal is the start's answer, never an in-process launch.
  const { secretEnv: _secretEnv, ...pipelineLaunch } = parsed;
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
    ...(options.botModeOrigins !== undefined && {
      botModeOrigins: options.botModeOrigins,
    }),
    ...(options.initiator !== undefined && { initiator: options.initiator }),
  };
}

/** Once staged for the daemon, a start can only return its handle or fail. */
export function startPipelineInDaemon(
  args: Parameters<typeof startPipelineRoute>[0],
): Promise<DaemonPipelineExecutionHandle> {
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
): Promise<DaemonPipelineExecutionHandle> {
  const { params, launch, secrets, options } = args;
  if (!CanopyChildEnvironmentSchema.safeParse(secrets.env).success) {
    note('environment');
    throw pipelineLaunchRefusedError();
  }
  const ownerBound = launch.pipelineLaunch.ownerBound === true;
  const hostActions = desktopPipelineHostActionsOf(options.runtime);
  if (ownerBound) {
    if (!hostActions) {
      note('host_actions');
      throw daemonPipelineUnavailable('host_actions');
    }
    // Nothing was sent: an owner that cannot settle is no background warning.
    try {
      // The subscription says it serves the definitions' requests (CAN-7522).
      registerDaemonDefinitionOwnerRequests();
      await ensureDaemonPipelineOwnerSettlement();
    } catch {
      note('owner_unavailable');
      throw daemonPipelineUnavailable('owner_unavailable');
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
  // A plan or task run's plan writes go to it too (CAN-6327, CAN-9910 P1-G2).
  const { event, providerBinaries } = launch.pipelineLaunch;
  const ownsModelRun = providerBinaries !== undefined || event !== undefined;
  // A run Bots started asks it for each step (CAN-10162 R5); its controls
  // attach it again from the stored set, not from the model-steps mark.
  const ownsRun =
    ownsModelRun ||
    (ownerBound && carriesBotModeOrigins(launch.pipelineLaunch.botModeOrigins));
  const ownerRun: PipelineOwnerRun | undefined = ownsRun
    ? {
        executionId: params.executionId,
        scope: () => ({
          projectId: options.projectId,
          worktreeId: options.worktreeId,
          executionContext: options.executionContext,
          folder: options.executionCheckoutRoot ?? options.cwd,
          ...(event?.name === 'plan_ready' &&
            event.planId !== undefined && { planId: event.planId }),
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
      // Nothing was sent: refused, never run in process (CAN-9910 P1).
      if (noteDaemonPipelineFallback(error)) {
        note('unreachable');
        throw daemonPipelineUnavailable('unreachable');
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
    let sent = false;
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
      // Admission and native setup may have yielded to a rollback. A
      // refusal before the first send has no daemon run to settle its marker.
      try {
        // The failed-rollback records are read before admission checks them.
        await whenRollbackDisabledLoaded();
        assertScheduleLaunchAllowed(
          options.initiator,
          options.pipelinePreferenceLocator?.type === 'file'
            ? undefined
            : options.pipelineId,
        );
      } catch (error) {
        if (commitHooksPending && !sent)
          await clearDaemonCommitHooksPending(
            options.runtime.executionsDir,
            params.executionId,
          );
        throw error;
      }
      sent = true;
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
    // follows the run (CAN-6012 D3).
    const commitHooksPending =
      launch.pipelineLaunch.precommitHooks === 'owner' &&
      hasDaemonCommitSteps(launch.pipelineLaunch.pipeline);
    if (commitHooksPending)
      await markDaemonCommitHooksPending(
        options.runtime.executionsDir,
        params.executionId,
      );
    const refuse = async (
      reason: 'host_unavailable' | 'owner_unavailable',
    ): Promise<never> => {
      note(reason);
      if (commitHooksPending)
        await clearDaemonCommitHooksPending(
          options.runtime.executionsDir,
          params.executionId,
        ).catch(() => {
          // A stale marker must not mask the daemon's definitive refusal.
          logMainProcessWarn(
            'Could not clear the refused workflow start marker.',
            {
              executionId: params.executionId,
            },
          );
        });
      throw daemonPipelineUnavailable(reason);
    };
    try {
      await send(session);
    } catch (error) {
      if (clientErrorCode(error) === 'worker.pipeline.hostUnavailable') {
        getElectronDaemonHealth().noteFallback('pipelines', 'host_unavailable');
        return await refuse('host_unavailable');
      }
      // The subscription can close between settlement and admission.
      if (clientErrorCode(error) === 'worker.pipeline.ownerUnavailable')
        return await refuse('owner_unavailable');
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
      modelSteps: ownsModelRun,
      commitHooks: commitHooksPending,
      ...(launch.pipelineLaunch.nodeProcess !== undefined &&
        launch.pipelineLaunch.tsxRuntime !== undefined && {
          desktopNodeRuntime: true,
        }),
    });
    // The catalog the daemon resolves this run's models with (CAN-9909).
    await (
      await import('./daemon-pipeline-launch-catalog')
    ).recordDaemonLaunchCatalog(
      executionsDir,
      executionId,
      launch.pipelineLaunch.modelCatalog,
    );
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
    return handle;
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
  /**
   * The launch carried the desktop's own Node/TSX runtime (CAN-9909): the
   * daemon runs the run's Node and TSX steps with it, also after a control.
   * Absent on a mark written before this flag, which is then not trusted to
   * carry one.
   */
  readonly desktopNodeRuntime?: true;
  /**
   * The mark exists but can't be read as one this app writes (CAN-9909):
   * its flags are then all false, never trusted, and the run is still the
   * daemon's.
   */
  readonly damaged?: true;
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
  const { ownerBound, modelSteps, commitHooks, desktopNodeRuntime } = mark;
  await writeFile(
    file,
    `${JSON.stringify({
      version: 1,
      ownerBound,
      modelSteps,
      commitHooks,
      ...(desktopNodeRuntime && { desktopNodeRuntime }),
    })}\n`,
    { mode: 0o600 },
  );
}

/** The keys `markDaemonRun` writes. */
const DAEMON_RUN_MARK_KEYS: ReadonlySet<string> = new Set([
  'version',
  'ownerBound',
  'modelSteps',
  'commitHooks',
  'desktopNodeRuntime',
]);

const DAMAGED_DAEMON_RUN_MARK: DaemonRunMark = {
  ownerBound: false,
  modelSteps: false,
  commitHooks: false,
  damaged: true,
};

/**
 * The run's mark, from its durable file; null only when the file is absent,
 * when this app never sent the run to the daemon. A mark that can't be read
 * or isn't exactly the shape `markDaemonRun` writes is damaged (CAN-9909).
 */
export async function readDaemonRunMark(
  executionsDir: string,
  executionId: string,
): Promise<DaemonRunMark | null> {
  let text: string;
  try {
    text = await readFile(
      daemonRunMarkerPath(executionsDir, executionId),
      'utf8',
    );
  } catch (error) {
    // Only an absent file means unmarked; any other read failure is damage.
    return typeof error === 'object' &&
      error !== null &&
      Reflect.get(error, 'code') === 'ENOENT'
      ? null
      : DAMAGED_DAEMON_RUN_MARK;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return DAMAGED_DAEMON_RUN_MARK;
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    // Only the keys `markDaemonRun` writes: anything else, `damaged`
    // included, is damage, never a flag to trust.
    Object.keys(parsed).some((key) => !DAEMON_RUN_MARK_KEYS.has(key))
  )
    return DAMAGED_DAEMON_RUN_MARK;
  const ownerBound: unknown = Reflect.get(parsed, 'ownerBound');
  const modelSteps: unknown = Reflect.get(parsed, 'modelSteps');
  const commitHooks: unknown = Reflect.get(parsed, 'commitHooks');
  const desktopNodeRuntime: unknown = Reflect.get(parsed, 'desktopNodeRuntime');
  if (
    Reflect.get(parsed, 'version') !== 1 ||
    typeof ownerBound !== 'boolean' ||
    typeof modelSteps !== 'boolean' ||
    typeof commitHooks !== 'boolean' ||
    (desktopNodeRuntime !== undefined && desktopNodeRuntime !== true)
  )
    return DAMAGED_DAEMON_RUN_MARK;
  return {
    ownerBound,
    modelSteps,
    commitHooks,
    ...(desktopNodeRuntime === true && { desktopNodeRuntime }),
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
  admit?: DaemonPipelineControlAdmit,
): Promise<WorkerPipelineControlResult> {
  let session: ElectronDaemonClient;
  try {
    session = await client();
  } catch (error) {
    noteDaemonPipelineFallback(error);
    throw answerOf(error);
  }
  const sendOptions = {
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
  // CAN-9910: a control held since it was prepared starts nothing; its
  // record (a variant cancel's) still goes, paused.
  const heldOptions = {
    metadata: sendOptions.metadata,
    execution: {
      childEnvironment: {},
      pipelineControl: { secretEnv: {}, holdPaused: true as const },
    },
  };
  // Checked synchronously right before each send, the reconnect resend too,
  // outside the send's failure handling: a refusal is the app's, never the
  // daemon's. Nothing awaits between this check and the instruction.
  const admitted = (): typeof sendOptions | typeof heldOptions =>
    !carry.holdPaused && admit?.() === 'holdPaused' ? heldOptions : sendOptions;
  const send = (
    target: ElectronDaemonClient,
    options: typeof sendOptions | typeof heldOptions,
  ): Promise<WorkerPipelineControlResult> => {
    // Each control names its operation, so the route census sees the sender.
    switch (control.operation) {
      case 'worker.pipeline.execution.resume':
        return target.instruction(
          'worker.pipeline.execution.resume',
          withoutBindings(control.params),
          options,
        );
      case 'worker.pipeline.execution.retry':
        return target.instruction(
          'worker.pipeline.execution.retry',
          withoutBindings(control.params),
          options,
        );
      case 'worker.pipeline.matrixJob.retry':
        return target.instruction(
          'worker.pipeline.matrixJob.retry',
          withoutBindings(control.params),
          options,
        );
      case 'worker.pipeline.matrixVariant.cancel':
        return target.instruction(
          'worker.pipeline.matrixVariant.cancel',
          control.params,
          options,
        );
    }
  };
  const firstOptions = admitted();
  try {
    return await send(session, firstOptions);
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
    let reconnected: ElectronDaemonClient;
    try {
      reconnected = await reconnectedClient();
    } catch (resendError) {
      noteDaemonPipelineFallback(resendError);
      throw answerOf(resendError);
    }
    const resendOptions = admitted();
    try {
      return await send(reconnected, resendOptions);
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
/**
 * CAN-9910: the synchronous rollback-hold check before each control send.
 * Throws to refuse it; `holdPaused` sends it held (a variant cancel's record).
 */
export type DaemonPipelineControlAdmit = () => 'send' | 'holdPaused';

export async function controlPipelineInDaemon(
  control: PipelineControlRequest,
  carry: DaemonPipelineControlCarry,
  executionsDir: string,
  admit?: DaemonPipelineControlAdmit,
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
            botModeOrigins: stored.bot_mode_origins,
            initiator: stored.initiator,
          },
          actions,
        }
      : undefined;
  // A run Bots started asks this app for each step (CAN-10162 R5), also one
  // launched before its start marked it.
  const ownerRun: PipelineOwnerRun | undefined =
    (mark.modelSteps ||
      (mark.ownerBound && carriesBotModeOrigins(stored?.bot_mode_origins))) &&
    stored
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
        admit,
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
    if (id !== executionId) {
      await markDaemonRun(executionsDir, id, mark);
      await (
        await import('./daemon-pipeline-launch-catalog')
      ).copyDaemonLaunchCatalog(executionsDir, executionId, id);
    }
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
  daemonPipelineUnavailable: typeof daemonPipelineUnavailable;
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
    daemonPipelineUnavailable,
  };
}
