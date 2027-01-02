import { z } from 'zod';
import {
  assertScheduleLaunchAllowed,
  whenRollbackDisabledLoaded,
} from '../automations/schedule-fail-closed-hold';
import type { BrowserWindow } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { parseBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { isBotModesEnabled } from '../bots/bot-modes-rollout';
import * as path from 'node:path';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  isInsidePipelineRoot,
  networkShareOf,
  pipelineCoworkRunRoot,
  pipelineProjectRunRoot,
  readFilesystemScope,
} from '@canopy/core-runtime/node';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  canopyCancelledError,
  CanopyOperationError,
  DAEMON_LEASE_FENCED_MESSAGES,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';
import {
  CanopyClientError,
  type CanopyClientLease,
  type CanopyLeaseClient,
} from '@canopy/core-client';
import type { RedeemedExecutionSecrets } from '@canopy/core-runtime/node/execution-secrets';
import {
  PipelineDrainTimeoutError,
  pipelineControlFailedError,
  pipelineExecutionNotFoundError,
  pipelineLaunchRefusedError,
  pipelineReviewAccountRefusal,
  pipelineStartFailedError,
  isPipelineWorkflowRefusal,
  type PipelineControlRequest,
} from '@canopy/core-runtime/node/pipeline';
import {
  CANOPY_OVERLOAD_MESSAGE,
  CanopyChildEnvironmentSchema,
  isKeepableWorkerPipelinePlan,
  isWorkerPipelineEventFileName,
  WORKER_PIPELINE_EVENT_FILE_PART_BYTES,
  WORKER_PIPELINE_EVENT_FILES_MAX_BYTES,
  WORKER_PIPELINE_EVENT_FILES_START_REVISION,
  WORKER_PIPELINE_CONTROL_LAUNCH_REVISIONS,
  WORKER_PIPELINE_CONTROL_CLAIM_REVISIONS,
  WORKER_PIPELINE_CONTROL_STARTER_REVISIONS,
  WORKER_PIPELINE_GRANTS,
  WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES,
  WorkerPipelineEnvironmentSchema,
  WorkerPipelineHostLaunchSchema,
  workerPipelineEnvironmentLimit,
  workerPipelineLaunchLimit,
  workerPipelineLaunchSchemaLimit,
  type WorkerPipelineLaunchLimit,
  type CanopyCallerDescriptor,
  type WorkerPipelineCancelMode,
  type WorkerPipelineControlExecution,
  type WorkerPipelineControlOutcome,
  type WorkerPipelineControlResult,
  type WorkerPipelineEventFiles,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionResult,
  type WorkerPipelineExecutionStartParams,
  type WorkerPipelineHostLaunch,
  type WorkerPipelineHostLaunchEvent,
  type WorkerPipelineLaunchPackage,
  type WorkerPipelineStartSetup,
  WORKER_PIPELINE_CHILD_FOLDERS_START_REVISION,
  WORKER_PIPELINE_CHILD_SOURCE_START_REVISION,
  WORKER_PIPELINE_CHILD_WORKFLOWS_START_REVISION,
  WORKER_PIPELINE_EXTENDED_PROJECT_FOLDER_START_REVISION,
  WORKER_PIPELINE_MESSAGE_INPUTS_START_REVISION,
  WORKER_PIPELINE_MODEL_PROVIDERS_START_REVISION,
  WORKER_PIPELINE_MODEL_TURNS_START_REVISION,
  WORKER_PIPELINE_PACKAGE_START_REVISION,
  WORKER_PIPELINE_PROJECT_FOLDER_START_REVISION,
  WORKER_PIPELINE_PLAN_EVENT_START_REVISION,
  WORKER_PIPELINE_PLAN_FILE_START_REVISION,
  WORKER_PIPELINE_STRICT_MCP_START_REVISION,
  WORKER_PIPELINE_CODEX_PLUGINS_START_REVISION,
  WORKER_PIPELINE_BROWSER_ACTIONS_START_REVISION,
  WORKER_PIPELINE_RUNTIME_ACTIONS_START_REVISION,
  WORKER_PIPELINE_RUNTIME_MODELS_START_REVISION,
} from '@canopy/protocol/canopy-core';
import { pipelinePackageCacheSegments } from '@canopy/protocol/pipelines';
import { buildPipelinePackageOverlay } from '@canopy/execution-engine/node/pipelines/package-runtime';
import {
  getCoworkWorkspaceRootDir,
  getPipelinePackagesDir,
} from '../lib/paths';
import {
  classifyDaemonPipeline,
  DAEMON_PIPELINE_REFUSAL_REASONS,
  hasDaemonPublishReviewSteps,
  hasDaemonPullRequestSteps,
  resolveDaemonPipelineInputs,
  type DaemonDeferredStep,
  type DaemonModelAliasResolution,
  type DaemonPipelineClassification,
  type DaemonPipelineAppTurn,
  type DaemonPipelineAppTurnSelection,
  type DaemonPipelineClassifierContext,
  type DaemonPipelineModelSelection,
  type DaemonSendInput,
} from '@canopy/execution-engine/node/pipelines/daemon-eligibility';
import { resolveExecutionModelAliasPreferences } from '@canopy/execution-engine/node/pipelines/executor/model-alias-preferences';
import { resolveExecutionPluginCollections } from '@canopy/execution-engine/node/pipelines/executor/plugin-collection-resolution';
import { normalizePipeline } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import { getTriggerTypes } from '@canopy/execution-engine/types/pipeline';
import { isMissingPathError } from '@canopy/core-runtime/node/path-safety';
import { ChildPipelineRunningError } from '@canopy/execution-engine/node/pipelines/executor/child-retry';
import {
  hasControlReceipt,
  localControlReceipt,
} from '@canopy/execution-engine/node/pipelines/executor/control-receipt';
import {
  childExecutionIdsOf,
  loadExecutionState,
  relativeToExecutionsDir,
} from '@canopy/execution-engine/node/pipelines/executor/execution-state';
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
  readsFromPlainCheckout,
  type ChildWorkflowCapabilities,
} from './daemon-pipeline-children';
import { getDesktopNodeRuntime } from '../lib/node-runtime';
import {
  appOffersModelsOnlyItRuns,
  classifyWithDesktopNodeRuntime,
  needsClaudeWorkerFallback,
  nestsPullRequestStep,
  runsOnClaudeWorker,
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
  PipelinePackageBinding,
  PipelinePackageCapabilityOverlay,
  ResolvedPipelinePluginCollectionSnapshot,
} from '@canopy/execution-engine/types/pipeline';
import {
  daemonUnreachableReason,
  isElectronDaemonPreForwardRefusal,
  isElectronDaemonRefusal,
  markUnreachable,
  type ElectronDaemonSession,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getDaemonScopeResolver } from '../canopy-runtime/daemon-scope-resolver';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  recordDaemonRoute,
  recordDaemonRouteDecision,
  workflowLimitOf,
  type DaemonRouteNote,
} from '../canopy-runtime/daemon-route-telemetry';
import {
  daemonOwnerClaims,
  getDaemonOwnerSession,
} from '../canopy-runtime/electron-daemon-owner';
import {
  DAEMON_DOMAIN_IDS,
  getDaemonDomainRoute,
} from '../canopy-runtime/electron-daemon-runtime-client';
import type { CloudAccountDaemonRoute } from '../canopy-runtime/daemon-cloud-account-cutover';
import { getExecutionAccounting } from '../execution-accounting';
import {
  backgroundExecutionContextEnabled,
  resolveBackgroundTargetContext,
} from '../services/background-execution-context';
import { reportPipelinePersistFailure } from './instrumentation';
import { PipelineControlUnconfirmedError } from './pipeline-control-unconfirmed';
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
  claimDaemonPipelineOwner,
  holdDaemonForAppRun,
  ownsRunningDaemon,
} from './daemon-pipeline-owner-claim';
import {
  ensureDaemonPipelineOwnerSettlement,
  expectDaemonPipelineHostSteps,
  type DaemonPipelineHostStepsTarget,
} from './daemon-pipeline-owner';
import {
  pipelineRunTarget,
  PIPELINE_DAEMON_UNAVAILABLE_CODE,
} from './daemon-pipeline-route-context';
import type { prepareNativePipelineStartAdmission } from './daemon-pipeline-start-setup';
import { nativeRouteEvidenceForTarget } from './daemon-pipeline-evidence-target';
import { desktopPipelineHostActionsOf } from './pipeline-host-requests';
import { isErrnoException } from '../lib/type-guards';
import { attachDaemonPipelineOwnerRun } from './daemon-pipeline-model-owner';
import type { PipelineOwnerRun } from './pipeline-owner-requests';
import { registerDaemonDefinitionOwnerRequests } from './daemon-definition-owner-requests';
import { resolveCodexRuntimeEnvironmentProfile } from '../lib/user-environment-runtime';
import { startedRun, type KnownRun } from './daemon-pipeline-child-steps';
import { resolvePipelineMockEnvOverride } from '@canopy/execution-engine/node/e2e-mock-env';
import {
  getBundledClaudeBinaryPath,
  getBundledCodexBinaryPath,
  getBundledSkillsDir,
} from './config-paths';

export { DAEMON_PIPELINE_PLATFORMS };

export { holdDaemonForAppRun, PIPELINE_DAEMON_UNAVAILABLE_CODE };

export function daemonPipelineUnavailable(
  reason:
    | 'platform'
    | 'latched'
    | 'unreachable'
    | 'reconnecting'
    | 'older_daemon'
    | 'host_unavailable'
    | 'host_actions'
    | 'owner_unavailable',
  effects: 'none' | 'unknown' = 'none',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: PIPELINE_DAEMON_UNAVAILABLE_CODE,
    message: 'The background service is unavailable. Try again.',
    details: { reason, effects },
    retry: { kind: 'same_request' },
  });
}

export interface DaemonPipelineRouteInput {
  readonly platform: PlatformOperatingSystem | null;
  readonly daemonLatched: boolean;
}

export function daemonPipelineRouteExclusion(
  input: DaemonPipelineRouteInput,
): 'platform' | 'latched' | null {
  if (!isDaemonPipelinePlatformEligible(input.platform)) return 'platform';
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

export function selectDaemonPipeline(): boolean {
  const exclusion = daemonPipelineRouteExclusion({
    platform: hostPlatform(),
    daemonLatched: getElectronDaemonHealth().isLatched(),
  });
  if (exclusion === null) return true;
  recordDaemonRoute('workflows', exclusion);
  throw daemonPipelineUnavailable(exclusion);
}

export function noteDaemonPipelineIneligible(
  reason: DaemonPipelineIneligibleReason,
  limit?: WorkerPipelineLaunchLimit,
): void {
  recordDaemonRoute('workflows', reason, limit);
}

export const DAEMON_PIPELINE_INELIGIBLE_REASONS = [
  'scope',
  'trigger',
  'terminal_mode',
  'bot_mode',
  'package',
  ...DAEMON_PIPELINE_REFUSAL_REASONS,
] as const;
export type DaemonPipelineIneligibleReason =
  (typeof DAEMON_PIPELINE_INELIGIBLE_REASONS)[number];

export interface DaemonPipelineLaunch {
  readonly pipelineLaunch: Omit<WorkerPipelineHostLaunch, 'secretEnv'>;
  readonly processEnvironment: Readonly<Record<string, string>>;
  readonly nativeModelSelections?: readonly DaemonPipelineModelSelection[];
  readonly appTurns?: readonly DaemonPipelineAppTurn[];
  readonly folderRevision?: number;
  readonly publishesReviews?: boolean;
  readonly messageInputs?: true;
  readonly browserActions?: true;
}

function carriesBotModeOrigins(botModeOrigins: unknown): boolean {
  const parsed = parseBotModeOrigins(botModeOrigins);
  return (
    parsed.kind === 'garbled' ||
    (parsed.kind === 'set' && parsed.origins.length > 0)
  );
}

function definedEntries(
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const defined: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment))
    if (value !== undefined) defined[key] = value;
  return defined;
}

function modelStepLaunch(
  options: ExecutionOptions,
  classification: { readonly modelHarnesses: readonly string[] },
  needsCodexEnvironment: boolean,
): Record<string, unknown> {
  const codexEnvironment =
    classification.modelHarnesses.includes('codex') || needsCodexEnvironment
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
    bundledResourcesDir: path.dirname(getBundledSkillsDir()),
    modelCatalog: freshPinModelRegistrySnapshot('pipeline-launch'),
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

interface LaunchModelAliases {
  readonly preferences?: Record<string, PipelineModelAliasPreference>;
  readonly resolutions: Record<string, DaemonModelAliasResolution>;
  readonly pluginSources?: Record<
    string,
    PipelineModelAliasTarget['pluginSource']
  >;
  readonly agents: ReadonlySet<string>;
  readonly unreadable?: true;
}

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
  readonly routeCapWarning?: string;
  readonly routeCapLimit?: WorkerPipelineLaunchLimit;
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
    ...(admission.routeCapExceeded && {
      routeCapWarning: `Workflow run keeps its Codex plugin steps in this app: they bring ${admission.routes} plugin MCP servers, more than the ${PIPELINE_OWNER_MCP_ROUTES_MAX} a daemon run can bind.`,
      routeCapLimit: workerPipelineLaunchLimit(
        'plugin_servers_count',
        admission.routes,
        'items',
      ),
    }),
  };
}

async function resolveLaunchModelAliases(
  pipeline: Pick<Pipeline, 'model_aliases'>,
  options: ExecutionOptions,
): Promise<LaunchModelAliases | undefined> {
  if (!pipeline.model_aliases?.length) return undefined;
  let preferences: Record<string, PipelineModelAliasPreference> | undefined;
  try {
    preferences = resolveExecutionModelAliasPreferences(pipeline, options);
  } catch {
    return { resolutions: {}, agents: new Set(), unreadable: true };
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

type LaunchPluginCollections =
  | {
      readonly snapshots: Record<
        string,
        ResolvedPipelinePluginCollectionSnapshot
      >;
    }
  | { readonly snapshots?: undefined; readonly failure: Error };

async function resolveLaunchPluginCollections(
  pipeline: Pipeline,
  options: ExecutionOptions,
): Promise<LaunchPluginCollections | undefined> {
  if (!pipeline.plugin_collections?.length) return undefined;
  try {
    const resolved = await resolveExecutionPluginCollections(
      normalizePipeline(pipeline),
      options,
    );
    return resolved && { snapshots: resolved.snapshots };
  } catch (error) {
    return {
      failure: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

async function daemonServesCodexPlugins(stop?: AbortSignal): Promise<boolean> {
  const target = await connectedClient(claimedClient(), stop);
  if (target === null) return false;
  return (
    target === undefined ||
    servesStartRevision(target, WORKER_PIPELINE_CODEX_PLUGINS_START_REVISION)
  );
}

export async function resolveChildWorkflowCapabilities(
  pipeline: Pick<
    ReturnType<typeof normalizePipeline>,
    'model_aliases' | 'plugin_collections'
  >,
  options: ExecutionOptions,
): Promise<ChildWorkflowCapabilities> {
  const [aliases, collections] = await Promise.all([
    resolveLaunchModelAliases(pipeline, options),
    pipeline.plugin_collections?.length
      ? resolveExecutionPluginCollections(pipeline, options)
      : undefined,
  ]);
  return {
    modelAliases: aliases?.resolutions ?? {},
    agentAliases: aliases?.agents ?? new Set(),
    pluginCollections: collections?.snapshots ?? {},
  };
}

async function childSourceOf(
  options: ExecutionOptions,
): Promise<WorkerPipelineHostLaunch['pipelineSource']> {
  const { pipelineSource, definitionWorktreeId, projectId } = options;
  const { workspaceId, worktreeId } = pipelineRunTarget(options);
  if (
    pipelineSource === undefined ||
    definitionWorktreeId === undefined ||
    workspaceId === undefined ||
    worktreeId === undefined ||
    workspaceId !== projectId ||
    (options.scope ?? 'worktree') !== 'worktree'
  )
    return undefined;
  const context = parseWorkspaceContext(options.executionContext ?? 'personal');
  const scope = {
    workspaceId,
    worktreeId: definitionWorktreeId,
    ...(context?.kind === 'organization' && {
      organizationId: context.organizationId,
    }),
  };
  try {
    const resolveScope = await getDaemonScopeResolver();
    const dependencies = await resolveScope(scope, 'roots');
    if (
      context?.kind === 'personal' &&
      dependencies.organizationId !== undefined &&
      backgroundExecutionContextEnabled()
    )
      return undefined;
    const { roots } = await readFilesystemScope(scope, dependencies, 'roots');
    return roots.some((root) => root.absolutePath === pipelineSource.cwd)
      ? {
          worktreeId: definitionWorktreeId,
          cwd: pipelineSource.cwd,
          filePath: pipelineSource.filePath,
        }
      : undefined;
  } catch {
    return undefined;
  }
}

async function appAnswersChildWorkflows(
  options: ExecutionOptions,
  childSource: WorkerPipelineHostLaunch['pipelineSource'],
  stop?: AbortSignal,
): Promise<boolean> {
  if (
    options.parentExecutionId !== undefined ||
    (options.pipelineSource !== undefined && childSource === undefined) ||
    options.inlinePipelineResource !== undefined ||
    desktopPipelineHostActionsOf(options.runtime) === undefined
  )
    return false;
  if (
    options.childPipelineAuthorizations === undefined &&
    options.allowUnverifiedForegroundChildren !== true &&
    options.executionContext !== undefined &&
    parseWorkspaceContext(options.executionContext)?.kind === 'organization'
  )
    return false;
  const target = await connectedClient(claimedClient(), stop);
  return (
    target === undefined ||
    (target !== null &&
      servesStartRevision(
        target,
        childSource === undefined
          ? WORKER_PIPELINE_CHILD_WORKFLOWS_START_REVISION
          : WORKER_PIPELINE_CHILD_SOURCE_START_REVISION,
      ))
  );
}

export async function checkOwnerAnsweredChildren(
  pipeline: Parameters<typeof checkDesktopPipelineChildren>[0],
  options: ExecutionOptions,
  args: {
    readonly run: KnownRun;
    readonly env: Readonly<Record<string, string>>;
    readonly pullRequestSteps: boolean;
    readonly childSteps?: number;
    readonly childFolders?: boolean;
    readonly packageOverlay?: PipelinePackageCapabilityOverlay;
    readonly desktopNodeRuntime?: DesktopNodeRuntime;
  },
): ReturnType<typeof checkDesktopPipelineChildren> {
  const { run, env, pullRequestSteps, childSteps } = args;
  try {
    const folders = args.childFolders
      ? {
          dataRoot: async (): Promise<string> =>
            (await getElectronDaemonFilesContext()).canonicalDataRoot,
        }
      : undefined;
    return await checkDesktopPipelineChildren(
      pipeline,
      options,
      args.packageOverlay,
      args.desktopNodeRuntime,
      undefined,
      {
        run,
        env,
        pullRequestSteps,
        ...(childSteps !== undefined && { childSteps }),
        ...(folders && { folders }),
        capabilities: (child, pipelineId, pipelinePreferenceLocator, place) =>
          resolveChildWorkflowCapabilities(normalizePipeline(child), {
            cwd: place.cwd,
            runtime: options.runtime,
            projectId: place.projectId,
            worktreeId: place.worktreeId,
            executionContext: options.executionContext,
            pipelineId,
            pipelinePreferenceLocator,
          }),
      },
    );
  } catch (error) {
    const limit = workflowLimitOf(error);
    return { eligible: false, ...(limit && { limit }) };
  }
}

function refuseLaunch(limit: WorkerPipelineLaunchLimit): never {
  recordDaemonRoute('workflows', 'limits', limit);
  throw pipelineLaunchRefusedError();
}

function launchStrings(
  values: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  const prototype: unknown = Object.getPrototypeOf(values);
  if (
    (prototype !== null && prototype !== Object.prototype) ||
    Object.getOwnPropertySymbols(values).length
  )
    refuseLaunch(workerPipelineLaunchLimit('value_container'));
  for (const key of Object.keys(values)) {
    const entry = Object.getOwnPropertyDescriptor(values, key);
    if (!entry || !('value' in entry))
      refuseLaunch(workerPipelineLaunchLimit('value_container'));
    const value: unknown = entry.value;
    if (value === undefined) continue;
    if (key === '__proto__' || key.includes('\0'))
      refuseLaunch(workerPipelineLaunchLimit('value_name'));
    if (typeof value === 'string' && !value.includes('\0')) result[key] = value;
    else if (
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    )
      result[key] = String(value);
    else
      refuseLaunch(
        typeof value === 'string'
          ? workerPipelineLaunchLimit('value_nul', Buffer.byteLength(value))
          : workerPipelineLaunchLimit(
              typeof value === 'number' ? 'value_number' : 'value_type',
            ),
      );
  }
  return result;
}

const LAUNCH_JSON_MAX_BYTES = 32 * 1024 * 1024;

function launchFits(candidate: Record<string, unknown>): boolean {
  try {
    return (
      Buffer.byteLength(JSON.stringify(candidate)) <= LAUNCH_JSON_MAX_BYTES
    );
  } catch {
    return false;
  }
}

function parseLaunch(
  candidate: Record<string, unknown>,
): WorkerPipelineHostLaunch {
  let limit = workerPipelineLaunchLimit('launch_json');
  try {
    const json = JSON.stringify(candidate);
    const bytes = Buffer.byteLength(json);
    if (bytes <= LAUNCH_JSON_MAX_BYTES) {
      const launch: unknown = JSON.parse(json);
      const parsed = WorkerPipelineHostLaunchSchema.safeParse(launch);
      if (parsed.success) return parsed.data;
      limit = workerPipelineLaunchSchemaLimit(launch, parsed.error.issues);
    } else limit = workerPipelineLaunchLimit('launch_bytes', bytes);
  } catch {}
  return refuseLaunch(limit);
}

type LaunchFile =
  | { readonly kind: 'missing' }
  | {
      readonly kind: 'text';
      readonly text: string;
      readonly exact: boolean;
      readonly fitsText: boolean;
      readonly bytes: Buffer;
    };

type SentEventFile = NonNullable<WorkerPipelineEventFiles['plan']>;

interface LaunchTrigger {
  readonly event: WorkerPipelineHostLaunchEvent;
  readonly planPath?: string;
  readonly eventFiles?: WorkerPipelineEventFiles;
}

interface LaunchCopy {
  readonly text?: string;
  readonly copy?: 'missing' | 'empty';
  readonly name?: string;
  readonly file?: SentEventFile;
}

interface LaunchPlan extends LaunchCopy {
  readonly path?: string;
}

async function readLaunchFile(file: string): Promise<LaunchFile | null> {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > WORKER_PIPELINE_EVENT_FILES_MAX_BYTES)
      return null;
    const bytes = await readFile(file);
    const text = bytes.toString('utf8');
    const decoded = Buffer.from(text, 'utf8');
    const size = Math.max(bytes.byteLength, decoded.byteLength);
    return size > WORKER_PIPELINE_EVENT_FILES_MAX_BYTES ||
      !isKeepableWorkerPipelinePlan(text)
      ? null
      : {
          kind: 'text',
          text,
          exact: decoded.equals(bytes),
          fitsText: size <= WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES,
          bytes,
        };
  } catch (error) {
    return isMissingPathError(error) ? { kind: 'missing' } : null;
  }
}

function copyOfLaunchFile(file: LaunchFile): LaunchCopy {
  if (file.kind === 'missing') return { copy: 'missing' };
  return file.text === '' ? { copy: 'empty' } : { text: file.text };
}

function sentFileOf(bytes: Buffer): SentEventFile {
  const parts: string[] = [];
  for (
    let from = 0;
    from < bytes.byteLength;
    from += WORKER_PIPELINE_EVENT_FILE_PART_BYTES
  )
    parts.push(
      bytes
        .subarray(from, from + WORKER_PIPELINE_EVENT_FILE_PART_BYTES)
        .toString('base64'),
    );
  return {
    bytes: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    parts,
  };
}

function handOver(file: string, found: LaunchFile): LaunchCopy | null {
  if (found.kind === 'missing' && !path.isAbsolute(file))
    return isWorkerPipelineEventFileName(file) ? { name: file } : null;
  return found.kind === 'missing' || found.bytes.byteLength === 0
    ? copyOfLaunchFile(found)
    : { file: sentFileOf(found.bytes) };
}

function realFolder(folder: string): Promise<string | null> {
  return realpath(folder).catch(() => null);
}

async function placeByNearestRealFolder(file: string): Promise<string | null> {
  try {
    return await realpath(file);
  } catch (error) {
    const folder = path.dirname(file);
    const name = path.basename(file);
    if (!isMissingPathError(error) || folder === file || name === '..')
      return null;
    const place = await placeByNearestRealFolder(folder);
    return place === null ? null : path.join(place, name);
  }
}

async function taskWorkspaceRoot(
  options: ExecutionOptions,
): Promise<string | null> {
  const { workspaceId, worktreeId } = pipelineRunTarget(options);
  if (options.scope === 'directory' || !workspaceId || !worktreeId) return null;
  const scope = { workspaceId, worktreeId };
  try {
    const resolveScope = await getDaemonScopeResolver();
    const { roots } = await readFilesystemScope(
      scope,
      await resolveScope(scope, 'roots'),
      'roots',
    );
    const root = roots.find(({ kind }) => kind === 'workspace-root');
    return root === undefined ? null : await realFolder(root.absolutePath);
  } catch {
    return null;
  }
}

async function isInRunFolder(
  real: string,
  options: ExecutionOptions,
): Promise<boolean> {
  if (options.scope === 'global') return false;
  const holds = (folder: string | null): boolean =>
    folder !== null && isInsidePipelineRoot(folder, real);
  const folders = await Promise.all(
    [options.cwd, options.repoPath ?? options.cwd].map(realFolder),
  );
  return folders.some(holds) || holds(await taskWorkspaceRoot(options));
}

async function launchPlanFile(
  file: string,
  options: ExecutionOptions,
  tracked: boolean,
  stop?: AbortSignal,
): Promise<LaunchPlan | null> {
  const real = path.isAbsolute(file)
    ? await placeByNearestRealFolder(file)
    : null;
  const found = await readLaunchFile(real ?? file);
  if (found === null) return null;
  const fitsText = found.kind === 'missing' || found.fitsText;
  if (real !== null && fitsText) {
    const executions = await realFolder(options.runtime.executionsDir);
    const kept =
      executions === null ? null : relativeToExecutionsDir(executions, real);
    if (kept?.includes(path.sep)) {
      if (found.kind === 'missing' || found.exact)
        return copyOfLaunchFile(found);
    } else if (await isInRunFolder(real, options)) {
      const text = found.kind === 'text' && found.text ? found.text : undefined;
      const revision =
        text === undefined
          ? WORKER_PIPELINE_PLAN_EVENT_START_REVISION
          : WORKER_PIPELINE_PLAN_FILE_START_REVISION;
      if (!tracked || (await runningDaemonServesStart(revision, stop)))
        return { path: real, ...(text !== undefined && { text }) };
    }
  }
  const asText = tracked && found.kind === 'text' && fitsText;
  if (asText && found.exact) return copyOfLaunchFile(found);
  if (
    await runningDaemonServesStart(
      WORKER_PIPELINE_EVENT_FILES_START_REVISION,
      stop,
    )
  )
    return handOver(file, found);
  return asText ? copyOfLaunchFile(found) : null;
}

async function launchTaskFile(
  file: string,
  stop?: AbortSignal,
): Promise<LaunchCopy | null> {
  const found = await readLaunchFile(file);
  if (found === null) return null;
  const asText =
    found.kind === 'missing' ? path.isAbsolute(file) : found.fitsText;
  if (asText && (found.kind === 'missing' || found.exact))
    return copyOfLaunchFile(found);
  if (
    await runningDaemonServesStart(
      WORKER_PIPELINE_EVENT_FILES_START_REVISION,
      stop,
    )
  )
    return handOver(file, found);
  return asText ? copyOfLaunchFile(found) : null;
}

function eventFilesOf(
  plan: SentEventFile | undefined,
  task?: SentEventFile,
): Pick<LaunchTrigger, 'eventFiles'> | null {
  if (plan === undefined && task === undefined) return {};
  return (plan?.bytes ?? 0) + (task?.bytes ?? 0) >
    WORKER_PIPELINE_EVENT_FILES_MAX_BYTES
    ? null
    : { eventFiles: { ...(plan && { plan }), ...(task && { task }) } };
}

async function launchEventOf(
  pipeline: Pipeline,
  options: ExecutionOptions,
  stop?: AbortSignal,
): Promise<LaunchTrigger | null | undefined> {
  const { eventName = 'dispatch', eventData, planId } = options;
  if (eventName === 'dispatch' || eventName === 'workflow') {
    if (eventData !== undefined) return null;
    if (eventName === 'dispatch')
      return planId ? { event: { name: 'dispatch', planId } } : undefined;
    const triggers = getTriggerTypes(pipeline.on);
    return !planId &&
      triggers.includes('workflow') &&
      !triggers.includes('dispatch')
      ? undefined
      : null;
  }
  const plan = eventData?.plan_ready;
  const task = eventData?.task_ready;
  if (eventName === 'plan_ready' && task === undefined) {
    const id = planId || plan?.planId;
    const brought: LaunchPlan | null = plan?.plan_path
      ? await launchPlanFile(plan.plan_path, options, Boolean(id), stop)
      : { ...(plan?.plan_text && { text: plan.plan_text }) };
    if (brought === null) return null;
    return {
      event: {
        name: 'plan_ready',
        ...(brought.text !== undefined && { planText: brought.text }),
        ...(brought.copy !== undefined && { planCopy: brought.copy }),
        ...(brought.file !== undefined && { planCopy: 'sent' as const }),
        ...(brought.name !== undefined && { planName: brought.name }),
        ...(id && { planId: id }),
      },
      ...(brought.path !== undefined && { planPath: brought.path }),
      ...eventFilesOf(brought.file),
    };
  }
  if (
    eventName !== 'task_ready' ||
    plan !== undefined ||
    planId !== undefined ||
    task === undefined
  )
    return null;
  if (!task.task_path && !task.task_text)
    throw new Error('task_ready event requires either task_text or task_path');
  const brought: LaunchPlan | null = task.plan_path?.trim()
    ? await launchPlanFile(task.plan_path, options, false, stop)
    : { ...(task.plan_text !== undefined && { text: task.plan_text }) };
  if (brought === null) return null;
  const work: LaunchCopy | null = task.task_path
    ? await launchTaskFile(task.task_path, stop)
    : { text: task.task_text };
  if (work === null) return null;
  const eventFiles = eventFilesOf(brought.file, work.file);
  if (eventFiles === null) return null;
  const planText = brought.copy === 'empty' ? '' : brought.text;
  return {
    event: {
      name: 'task_ready',
      ...(work.text !== undefined && { taskText: work.text }),
      ...(work.copy !== undefined && { taskCopy: work.copy }),
      ...(work.file !== undefined && { taskCopy: 'sent' as const }),
      ...(work.name !== undefined && { taskName: work.name }),
      ...(planText !== undefined && { planText }),
      ...(brought.file !== undefined && { planCopy: 'sent' as const }),
      ...(brought.name !== undefined && { planName: brought.name }),
    },
    ...(brought.path !== undefined && { planPath: brought.path }),
    ...eventFiles,
  };
}

function bringsEventFile({
  event,
  eventFiles,
}: Pick<WorkerPipelineHostLaunch, 'event' | 'eventFiles'>): boolean {
  if (eventFiles !== undefined) return true;
  if (event === undefined || event.name === 'dispatch') return false;
  return (
    event.planName !== undefined ||
    (event.name === 'task_ready' && event.taskName !== undefined)
  );
}

async function launchFileLimit({
  eventName,
  eventData,
}: ExecutionOptions): Promise<WorkerPipelineLaunchLimit | undefined> {
  const files =
    eventName === 'plan_ready'
      ? [eventData?.plan_ready?.plan_path]
      : eventName === 'task_ready'
        ? [eventData?.task_ready?.plan_path, eventData?.task_ready?.task_path]
        : [];
  for (const file of files) {
    const info = file ? await stat(file).catch(() => null) : null;
    if (
      info?.isFile() &&
      info.size > WORKER_PIPELINE_LAUNCH_EVENT_TEXT_MAX_BYTES
    )
      return workerPipelineLaunchLimit('event_file_bytes', info.size);
  }
  return undefined;
}

function copiesTriggerFile(
  { eventData }: Pick<ExecutionOptions, 'eventData'>,
  trigger: LaunchTrigger | undefined,
): boolean {
  const task = eventData?.task_ready;
  const planFile = eventData?.plan_ready?.plan_path ?? task?.plan_path;
  return (
    Boolean(task?.task_path) ||
    (Boolean(planFile?.trim()) && trigger?.planPath === undefined)
  );
}

function launchEventRevision({
  event,
  planPath,
  eventFiles,
}: Pick<
  WorkerPipelineHostLaunch,
  'event' | 'planPath' | 'eventFiles'
>): number {
  if (event === undefined) return 1;
  if (bringsEventFile({ event, eventFiles }))
    return WORKER_PIPELINE_EVENT_FILES_START_REVISION;
  if (
    event.name === 'dispatch' ||
    (event.name === 'plan_ready' ? event.planText : event.taskText) ===
      undefined ||
    (planPath !== undefined && event.planText === undefined)
  )
    return WORKER_PIPELINE_PLAN_EVENT_START_REVISION;
  return planPath !== undefined ||
    (event.name === 'task_ready' && event.planText !== undefined)
    ? WORKER_PIPELINE_PLAN_FILE_START_REVISION
    : 1;
}

function trackedPlanOf(
  event: WorkerPipelineHostLaunchEvent | undefined,
): { readonly planId: string } | undefined {
  return event === undefined ||
    event.name === 'task_ready' ||
    event.planId === undefined
    ? undefined
    : { planId: event.planId };
}

function keepsPlan(stored: ExecutionState | null): boolean {
  return (
    stored !== null &&
    (stored.planId !== undefined ||
      stored.event_name === 'plan_ready' ||
      stored.event_name === 'task_ready')
  );
}

function launchPackageOf(
  options: ExecutionOptions,
): WorkerPipelineLaunchPackage | undefined {
  const packaged = options.pipelinePackage;
  if (packaged === undefined) return undefined;
  const { digest, rawPipeline, source } = packaged;
  const root = getPipelinePackagesDir();
  const folder = pipelinePackageCacheSegments(digest);
  const cached = path.relative(root, packaged.cachedPackagePath);
  if (cached === path.join(...folder)) return { digest, rawPipeline, source };
  const [lanes, cacheLane, ...rest] = cached.split(path.sep);
  if (
    lanes === 'lanes' &&
    cacheLane !== undefined &&
    path.join(...rest) === path.join(...folder)
  )
    return { digest, rawPipeline, source, cacheLane };
  return refuseLaunch(workerPipelineLaunchLimit('package_folder'));
}

function needsOwnedDaemon({
  pipelinePackage,
  planPath,
  codexPlugins,
  childWorkflows,
  runtimeModels,
  modelProviders,
  modelTurns,
  event,
  eventFiles,
}: Pick<
  WorkerPipelineHostLaunch,
  | 'pipelinePackage'
  | 'planPath'
  | 'codexPlugins'
  | 'childWorkflows'
  | 'runtimeModels'
  | 'modelProviders'
  | 'modelTurns'
  | 'event'
  | 'eventFiles'
>): boolean {
  const kind = pipelinePackage?.source.kind;
  return (
    kind === 'shared' ||
    kind === 'curated' ||
    planPath !== undefined ||
    codexPlugins !== undefined ||
    childWorkflows !== undefined ||
    runtimeModels !== undefined ||
    modelProviders !== undefined ||
    modelTurns !== undefined ||
    bringsEventFile({ event, eventFiles })
  );
}

function launchPackageOverlay(
  options: ExecutionOptions,
): PipelinePackageCapabilityOverlay | undefined {
  const packaged = options.pipelinePackage;
  return packaged === undefined
    ? undefined
    : buildPipelinePackageOverlay(
        packaged.digest,
        packaged.cachedPackagePath,
        packaged.manifest,
      );
}

export interface DaemonPipelineSavedRun {
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly run?: KnownRun;
  readonly depth?: number;
  readonly copiedTriggerFile?: boolean;
  readonly pluginCollections?: Record<
    string,
    ResolvedPipelinePluginCollectionSnapshot
  >;
  readonly package?: {
    readonly overlay: PipelinePackageCapabilityOverlay;
    readonly bindings: readonly PipelinePackageBinding[];
  };
}

const OWNER_STEP_REFUSALS: ReadonlySet<string> = new Set([
  'model_step',
  'host_step',
  'child_pipeline',
]);

const RUNTIME_MODEL_REFUSALS: ReadonlySet<string> = new Set([
  'dynamic_model',
  'model_alias',
  'model_action',
]);

async function daemonServesRuntimeModels(stop?: AbortSignal): Promise<boolean> {
  const target = await connectedClient(claimedClient(), stop);
  return (
    target !== null &&
    target !== undefined &&
    servesStartRevision(target, WORKER_PIPELINE_RUNTIME_MODELS_START_REVISION)
  );
}

function isProjectFolderRun(
  scope: WorkerPipelineExecutionStartParams['runScope'],
  workspaceId: string | null | undefined,
): boolean {
  if (scope !== 'directory' || !workspaceId) return false;
  const type = getWorkspaceType(workspaceId);
  return type === 'single-repo' || type === 'multi-repo';
}

async function projectFolderStartRevision(
  options: ExecutionOptions,
  claims: boolean,
  stop?: AbortSignal,
): Promise<number | null> {
  const { projectId, worktreeId, cwd, repoPath, executionContext } = options;
  if (
    !projectId ||
    worktreeId !== undefined ||
    options.parentExecutionId !== undefined
  )
    return null;
  const revision = await getElectronDaemonFilesContext()
    .then(async ({ canonicalDataRoot }) =>
      pipelineProjectRunRoot({
        workspaceId: projectId,
        owner: executionContext ?? 'personal',
        paths: repoPath === undefined ? [cwd] : [cwd, repoPath],
        dataRoot: canonicalDataRoot,
        resolveScope: await getDaemonScopeResolver(),
        owners: {
          organizationProjectsAvailable: backgroundExecutionContextEnabled,
          isLinked: (workspaceId, organizationId) =>
            resolveBackgroundTargetContext(
              { projectId: workspaceId },
              { kind: 'organization', organizationId },
            ).then(
              ({ matches }) => matches,
              () => false,
            ),
        },
      }),
    )
    .then(
      (run) => {
        if (run.kind !== 'project') return null;
        return run.extended
          ? WORKER_PIPELINE_EXTENDED_PROJECT_FOLDER_START_REVISION
          : WORKER_PIPELINE_PROJECT_FOLDER_START_REVISION;
      },
      () => WORKER_PIPELINE_PROJECT_FOLDER_START_REVISION,
    );
  if (revision === null) return null;
  return (await ownsOrClaimsDaemon(claims, stop))
    ? servedFolderRevision(revision, claimedClient(), stop)
    : null;
}

async function ownsOrClaimsDaemon(
  claims: boolean,
  stop?: AbortSignal,
): Promise<boolean> {
  return (
    (await ownsRunningDaemon(stop)) ||
    (claims && (await claimDaemonPipelineOwner(stop)))
  );
}

async function connectedClient(
  connecting: Promise<ElectronDaemonClient | null>,
  stop?: AbortSignal,
): Promise<ElectronDaemonClient | null | undefined> {
  const target = await unlessAborted(connecting, stop).catch(() => undefined);
  if (stop?.aborted) throw canopyCancelledError();
  return target;
}

async function servedFolderRevision(
  revision: number,
  connecting: Promise<ElectronDaemonClient | null>,
  stop?: AbortSignal,
): Promise<number | null> {
  const target = await connectedClient(connecting, stop);
  if (target === null) return null;
  return target === undefined || servesStartRevision(target, revision)
    ? revision
    : null;
}

async function coworkFolderStartRevision(
  workspaceId: string,
  { worktreeId, executionContext }: ExecutionOptions,
  stop?: AbortSignal,
): Promise<number | null | undefined> {
  const folder = getCoworkWorkspaceRootDir(workspaceId);
  const real = await realpath(folder).catch(() => folder);
  if (real === folder && networkShareOf(folder) === null) return undefined;
  const context = parseWorkspaceContext(executionContext ?? 'personal');
  const scope = {
    workspaceId,
    ...(worktreeId !== undefined && { worktreeId }),
    ...(context?.kind === 'organization' && {
      organizationId: context.organizationId,
    }),
  };
  const place = await getElectronDaemonFilesContext()
    .then(async ({ canonicalDataRoot }) => {
      const resolveScope = await getDaemonScopeResolver();
      const { byId } = await readFilesystemScope(
        scope,
        await resolveScope(scope, 'roots'),
        'roots',
      );
      const recorded = byId.get(COWORK_WORKSPACE_FILE_ROOT_ID)?.absolutePath;
      return recorded === undefined
        ? null
        : pipelineCoworkRunRoot(recorded, canonicalDataRoot);
    })
    .catch(() => undefined);
  if (place === null) return null;
  return place?.extended
    ? servedFolderRevision(
        WORKER_PIPELINE_EXTENDED_PROJECT_FOLDER_START_REVISION,
        sessionFor(false).then((session) => session.client),
        stop,
      )
    : undefined;
}

async function folderStartRevision(
  scope: WorkerPipelineExecutionStartParams['runScope'],
  options: ExecutionOptions,
  claims: boolean,
  stop?: AbortSignal,
): Promise<number | null | undefined> {
  const { projectId } = options;
  if (isProjectFolderRun(scope, projectId))
    return projectFolderStartRevision(options, claims, stop);
  if (scope !== 'directory' || projectId === undefined) return undefined;
  return getWorkspaceType(projectId) === 'cowork'
    ? coworkFolderStartRevision(projectId, options, stop)
    : undefined;
}

async function runningDaemonServesStart(
  revision: number,
  stop?: AbortSignal,
): Promise<boolean> {
  const target = await connectedClient(client(), stop);
  return !target || servesStartRevision(target, revision);
}

function servesLaunchMembers(
  target: ElectronDaemonClient,
  { pipelineLaunch, messageInputs, browserActions }: DaemonPipelineLaunch,
): boolean {
  const eventRevision = launchEventRevision(pipelineLaunch);
  return (
    (pipelineLaunch.claudeWorkerStrictMcp !== true ||
      servesStartRevision(target, WORKER_PIPELINE_STRICT_MCP_START_REVISION)) &&
    (eventRevision === 1 || servesStartRevision(target, eventRevision)) &&
    (pipelineLaunch.codexPlugins === undefined ||
      servesStartRevision(
        target,
        WORKER_PIPELINE_CODEX_PLUGINS_START_REVISION,
      )) &&
    (pipelineLaunch.childWorkflows === undefined ||
      servesStartRevision(
        target,
        WORKER_PIPELINE_CHILD_WORKFLOWS_START_REVISION,
      )) &&
    (pipelineLaunch.childFolders === undefined ||
      servesStartRevision(
        target,
        WORKER_PIPELINE_CHILD_FOLDERS_START_REVISION,
      )) &&
    (pipelineLaunch.pipelineSource === undefined ||
      servesStartRevision(
        target,
        WORKER_PIPELINE_CHILD_SOURCE_START_REVISION,
      )) &&
    (pipelineLaunch.runtimeActions === undefined ||
      servesStartRevision(
        target,
        WORKER_PIPELINE_RUNTIME_ACTIONS_START_REVISION,
      )) &&
    (messageInputs === undefined ||
      servesStartRevision(
        target,
        WORKER_PIPELINE_MESSAGE_INPUTS_START_REVISION,
      )) &&
    (browserActions === undefined ||
      servesStartRevision(
        target,
        WORKER_PIPELINE_BROWSER_ACTIONS_START_REVISION,
      )) &&
    (pipelineLaunch.runtimeModels === undefined ||
      servesStartRevision(
        target,
        WORKER_PIPELINE_RUNTIME_MODELS_START_REVISION,
      )) &&
    (pipelineLaunch.modelProviders === undefined ||
      servesStartRevision(
        target,
        WORKER_PIPELINE_MODEL_PROVIDERS_START_REVISION,
      )) &&
    (pipelineLaunch.modelTurns === undefined ||
      servesStartRevision(target, WORKER_PIPELINE_MODEL_TURNS_START_REVISION))
  );
}

async function daemonTakesModels(
  revision: number,
  stop?: AbortSignal,
): Promise<boolean> {
  const served = await servedFolderRevision(revision, claimedClient(), stop);
  return served !== null;
}

function sendInputRefusal(
  used: readonly DaemonSendInput[],
): DaemonPipelineIneligibleReason {
  if (used.includes('unknown_action')) return 'host_step';
  return used.includes('paths') ? 'host_paths' : 'host_inputs';
}

export async function buildDaemonPipelineLaunch(
  pipeline: Pipeline,
  options: ExecutionOptions,
  stop?: AbortSignal,
  saved?: DaemonPipelineSavedRun,
): Promise<
  | { readonly ok: true; readonly launch: DaemonPipelineLaunch }
  | {
      readonly ok: false;
      readonly reason: DaemonPipelineIneligibleReason;
      readonly limit?: WorkerPipelineLaunchLimit;
    }
> {
  const scope =
    options.scope ??
    (options.worktreeId !== undefined ? 'worktree' : 'directory');
  const runTarget = pipelineRunTarget(options);
  const claimsOwner = saved?.depth === undefined;
  const folderRevision = await folderStartRevision(
    scope,
    options,
    claimsOwner,
    stop,
  );
  const admitted =
    scope === 'global'
      ? options.repoPath === undefined
      : scope === 'directory'
        ? folderRevision !== undefined
          ? folderRevision !== null
          : options.projectId !== undefined &&
            getWorkspaceType(options.projectId) === 'cowork'
        : Boolean(runTarget.workspaceId && runTarget.worktreeId);
  if (
    !admitted ||
    (options.pipelineSource &&
      !(await readsFromPlainCheckout(options.pipelineSource)))
  )
    return { ok: false, reason: 'scope' };
  const trigger = await launchEventOf(pipeline, options, stop);
  if (trigger === null) {
    const limit = await launchFileLimit(options);
    return { ok: false, reason: 'trigger', ...(limit && { limit }) };
  }
  const event = trigger?.event;
  const pipelinePackage = launchPackageOf(options);
  const packageOverlay = saved
    ? saved.package?.overlay
    : launchPackageOverlay(options);
  const parent = desktopPipelineParent(options);
  const env = launchStrings(options.env ?? {});
  const inputs =
    options.inputs === undefined ? undefined : launchStrings(options.inputs);
  const botModeSteps =
    isBotModesEnabled() && carriesBotModeOrigins(options.botModeOrigins);
  const ownerPossible =
    (await ownsRunningDaemon(stop)) ||
    (claimsOwner &&
      (event !== undefined || botModeSteps) &&
      (await claimDaemonPipelineOwner(stop)));
  if (event && !ownerPossible) return { ok: false, reason: 'trigger' };
  const eventRevision = trigger ? launchEventRevision(trigger) : 1;
  if (
    eventRevision > 1 &&
    !(await runningDaemonServesStart(eventRevision, stop))
  )
    return { ok: false, reason: 'trigger' };
  if (botModeSteps && !ownerPossible) return { ok: false, reason: 'bot_mode' };
  const aliases = ownerPossible
    ? await resolveLaunchModelAliases(pipeline, options)
    : undefined;
  const collections = !ownerPossible
    ? undefined
    : saved
      ? saved.pluginCollections && { snapshots: saved.pluginCollections }
      : await resolveLaunchPluginCollections(pipeline, options);
  const codexServing = ownerPossible
    ? await codexPluginServing(collections?.snapshots, aliases)
    : undefined;
  const codexCollections = codexServing?.collections;
  const aliasResolutions = codexServing?.aliasResolutions;
  let childSource: WorkerPipelineHostLaunch['pipelineSource'];
  let appAnswersChildren = false;
  let placesChildren = false;
  const ownRepositoryActions =
    ownerPossible && hasDaemonPullRequestSteps(pipeline)
      ? 'brokered'
      : undefined;
  let requiresNodeRuntime = false;
  let nativeModelSelections: DaemonPipelineModelSelection[] = [];
  let codexPlugins = false;
  let messageFiles = false;
  let deferredSteps: DaemonDeferredStep[] = [];
  let startsChild = false;
  let runtimeModels = false;
  let unresolvedModelActions: string[] = [];
  let modelProviders: 'owner' | undefined;
  let modelTurns: 'owner' | undefined;
  let appTurns: DaemonPipelineAppTurnSelection[] = [];
  const classify = (
    runtime: DaemonPipelineClassifierContext['runtime'],
  ): DaemonPipelineClassification => {
    nativeModelSelections = [];
    messageFiles = false;
    deferredSteps = [];
    startsChild = false;
    unresolvedModelActions = [];
    appTurns = [];
    return classifyDaemonPipeline(
      pipeline,
      {
        runtime,
        onStepDeferred: (deferred): void => {
          deferredSteps.push(deferred);
        },
        onChildPipeline: (): void => {
          startsChild = true;
        },
        onNodeRuntimeRequired: () => {
          requiresNodeRuntime = true;
        },
        onMessageFiles: (): void => {
          messageFiles = true;
        },
        onModelSelection: (selection): void => {
          nativeModelSelections.push(selection);
        },
        onAppTurn: (turn): void => {
          appTurns.push(turn);
        },
        onRuntimeModel: (action): void => {
          unresolvedModelActions.push(action);
        },
        repoPath: options.repoPath ?? options.cwd,
        ...(aliasResolutions && { modelAliases: aliasResolutions }),
        ...(collections?.snapshots && {
          pluginCollections: new Set(Object.keys(collections.snapshots)),
        }),
        ...(codexCollections && { codexPluginCollections: codexCollections }),
        ...(codexServing && { codexPluginAdmission: codexServing.admits }),
        ...(ownerPossible && {
          inputs:
            saved?.inputs ?? resolveDaemonPipelineInputs(pipeline, inputs),
        }),
        ...(ownerPossible && options.env && { env }),
        ...(packageOverlay && {
          packageOverlay,
          packageBindings:
            saved?.package?.bindings ??
            options.pipelinePackage?.manifest.bindings,
        }),
      },
      {
        hostSteps:
          ownerPossible &&
          desktopPipelineHostActionsOf(options.runtime) !== undefined
            ? 'owner'
            : 'refuse',
        modelSteps: ownerPossible ? 'claude_codex' : 'refuse',
        commitHooks: ownerPossible ? 'owner' : 'refuse',
        ...(ownRepositoryActions && {
          repositoryActions: ownRepositoryActions,
        }),
        ...(modelProviders && { modelProviders }),
        ...(modelTurns && { modelTurns }),
        compositeModels: ownerPossible ? 'resolve' : 'refuse',
        sendInputs: ownerPossible ? 'owner' : 'refuse',
        childPipelines:
          options.childPipelineAuthorizations === undefined &&
          !appAnswersChildren
            ? 'refuse'
            : 'host',
        ...(codexPlugins && { codexPlugins: 'owner' as const }),
        ...(runtimeModels && { runtimeModels: 'owner' as const }),
        childTargets: placesChildren ? 'checked' : 'refuse',
      },
    );
  };
  let desktopNodeRuntime: DesktopNodeRuntime | undefined;
  let classification: DaemonPipelineClassification;
  let runtimeRefusal: DaemonPipelineIneligibleReason | null = null;
  let childrenAsked = false;
  const codexPluginCap = (): typeof codexServing =>
    appTurns.some(({ bringsPlugins }) => bringsPlugins)
      ? undefined
      : codexServing;
  for (;;) {
    const walk = classifyWithDesktopNodeRuntime(
      () => ({ ...options.runtime, ...desktopNodeRuntime }),
      classify,
    );
    if ('lookup' in walk) {
      desktopNodeRuntime = await walk.lookup;
      classification = walk.complete(desktopNodeRuntime);
    } else classification = walk.classification;
    if (startsChild && deferredSteps.length > 0)
      return { ok: false, reason: 'child_pipeline' };
    if (startsChild && claimsOwner && ownerPossible && !childrenAsked) {
      childrenAsked = true;
      childSource = options.pipelineSource && (await childSourceOf(options));
      appAnswersChildren = await appAnswersChildWorkflows(
        options,
        childSource,
        stop,
      );
      placesChildren =
        appAnswersChildren &&
        (await servedFolderRevision(
          WORKER_PIPELINE_CHILD_FOLDERS_START_REVISION,
          claimedClient(),
          stop,
        )) !== null;
      continue;
    }
    const refusal = !classification.eligible
      ? classification.reason
      : nestsPullRequestStep(pipeline, [...nativeModelSelections, ...appTurns])
        ? 'model_action'
        : null;
    if (!ownerPossible || refusal === null) break;
    if (refusal === 'plugin_collections' && !codexPlugins) {
      if (collections && 'failure' in collections) throw collections.failure;
      if (!(await daemonServesCodexPlugins(stop))) {
        const cap = codexPluginCap();
        if (cap?.routeCapWarning) logMainProcessWarn(cap.routeCapWarning);
        return {
          ok: false,
          reason: refusal,
          ...(cap?.routeCapLimit && { limit: cap.routeCapLimit }),
        };
      }
      codexPlugins = true;
    } else if (RUNTIME_MODEL_REFUSALS.has(refusal) && !runtimeModels) {
      if (aliases?.unreadable || !(await daemonServesRuntimeModels(stop)))
        return { ok: false, reason: refusal };
      runtimeModels = true;
      runtimeRefusal = refusal;
    } else if (
      refusal === 'model_provider' &&
      modelProviders === undefined &&
      (await daemonTakesModels(
        WORKER_PIPELINE_MODEL_PROVIDERS_START_REVISION,
        stop,
      ))
    )
      modelProviders = 'owner';
    else if (
      refusal === 'model_provider' &&
      modelProviders !== undefined &&
      modelTurns === undefined &&
      (await daemonTakesModels(
        WORKER_PIPELINE_MODEL_TURNS_START_REVISION,
        stop,
      ))
    )
      modelTurns = 'owner';
    else break;
  }
  if (
    runtimeRefusal !== null &&
    unresolvedModelActions.length > 0 &&
    (modelTurns !== undefined || appOffersModelsOnlyItRuns())
  )
    return { ok: false, reason: runtimeRefusal };
  if (!classification.eligible) {
    if (
      claimsOwner &&
      !ownerPossible &&
      OWNER_STEP_REFUSALS.has(classification.reason) &&
      !(
        classification.reason === 'model_step' &&
        options.agentTerminalMode === true
      ) &&
      (await claimDaemonPipelineOwner(stop))
    )
      return buildDaemonPipelineLaunch(pipeline, options, stop, saved);
    const limit = codexPluginCap()?.routeCapLimit;
    return {
      ok: false,
      reason: classification.reason,
      ...(classification.reason === 'plugin_collections' &&
        packageOverlay === undefined &&
        limit && { limit }),
    };
  }
  if (
    messageFiles &&
    (saved?.copiedTriggerFile || copiesTriggerFile(options, trigger))
  )
    return { ok: false, reason: 'host_paths' };
  const { sendInputs } = classification;
  const sendsModel = sendInputs?.includes('model') === true;
  const sendsPlugins = sendInputs?.includes('plugins') === true;
  if (
    sendInputs &&
    ((sendsModel && aliases?.unreadable) ||
      !(await runningDaemonServesStart(
        WORKER_PIPELINE_MESSAGE_INPUTS_START_REVISION,
        stop,
      )))
  )
    return { ok: false, reason: sendInputRefusal(sendInputs) };
  const [firstDeferred] = deferredSteps;
  const uncheckedSteps = deferredSteps.some((deferred) => deferred.unchecked);
  if (firstDeferred) {
    if (modelTurns) return { ok: false, reason: firstDeferred.reason };
    if (uncheckedSteps) {
      if (
        options.agentTerminalMode === true ||
        options.claudeWorkerStrictMcp === true
      )
        return { ok: false, reason: 'terminal_mode' };
      if (desktopPipelineHostActionsOf(options.runtime) === undefined)
        return { ok: false, reason: firstDeferred.reason };
      if (!ownerPossible)
        return claimsOwner && (await claimDaemonPipelineOwner(stop))
          ? buildDaemonPipelineLaunch(pipeline, options, stop, saved)
          : { ok: false, reason: firstDeferred.reason };
      if (aliases?.unreadable)
        return { ok: false, reason: firstDeferred.reason };
    }
    if (
      !(await runningDaemonServesStart(
        WORKER_PIPELINE_RUNTIME_ACTIONS_START_REVISION,
        stop,
      ))
    )
      return { ok: false, reason: firstDeferred.reason };
  }
  admitPipelineLaunchFreshPins(nativeModelSelections);
  const hasChildren = (classification.childPipelines ?? 0) > 0;
  let childWorkflows: 'owner' | undefined;
  let childFolders: 'checked' | undefined;
  let repositoryActions = ownRepositoryActions;
  let childModelSteps = false;
  let childClaudeWorkerSteps = false;
  let browserActions = classification.browserActions === true;
  if (hasChildren) {
    let checked: Awaited<ReturnType<typeof checkDesktopPipelineChildren>> = {
      eligible: false,
    };
    if (
      options.childPipelineAuthorizations !== undefined &&
      options.pipelineSource === undefined
    ) {
      const checking = checkDesktopPipelineChildren(
        pipeline,
        saved?.depth === undefined
          ? options
          : { ...options, depth: saved.depth },
        packageOverlay,
        desktopNodeRuntime,
      );
      checked = await (saved
        ? checking.catch(() => ({ eligible: false as const }))
        : checking);
    }
    if (!checked.eligible && appAnswersChildren) {
      checked = await checkOwnerAnsweredChildren(pipeline, options, {
        run:
          saved?.run ??
          startedRun(
            pipeline,
            event?.name === 'dispatch' ? undefined : event?.name,
            inputs,
          ),
        env,
        pullRequestSteps: true,
        childSteps: classification.childPipelines,
        childFolders: placesChildren,
        packageOverlay,
        desktopNodeRuntime,
      });
      childWorkflows = 'owner';
      if (checked.eligible && checked.movesFolder) childFolders = 'checked';
      if (checked.eligible && checked.pullRequestSteps)
        repositoryActions = 'brokered';
    }
    if (!checked.eligible) {
      if (
        claimsOwner &&
        !ownerPossible &&
        (await claimDaemonPipelineOwner(stop))
      )
        return buildDaemonPipelineLaunch(pipeline, options, stop, saved);
      return {
        ok: false,
        reason: 'child_pipeline',
        ...(checked.limit && { limit: checked.limit }),
      };
    }
    requiresNodeRuntime ||= checked.requiresNodeRuntime;
    desktopNodeRuntime = checked.desktopNodeRuntime;
    childModelSteps = checked.modelSteps;
    childClaudeWorkerSteps = checked.claudeWorkerSteps;
    browserActions ||= checked.browserActions;
  }
  if (
    browserActions &&
    !(await runningDaemonServesStart(
      WORKER_PIPELINE_BROWSER_ACTIONS_START_REVISION,
      stop,
    ))
  )
    return { ok: false, reason: 'host_step' };
  const hasModelSteps = classification.modelSteps > 0;
  const strictMcp =
    hasModelSteps &&
    options.claudeWorkerStrictMcp === true &&
    (nativeModelSelections.some((selection) =>
      needsClaudeWorkerFallback(selection, aliases?.agents),
    ) ||
      appTurns.some(
        ({ aliasId }) =>
          aliasId !== undefined && aliases?.agents.has(aliasId) === true,
      ));
  if (
    ((hasModelSteps || childModelSteps) &&
      options.agentTerminalMode === true) ||
    (options.claudeWorkerStrictMcp === true &&
      (childClaudeWorkerSteps ||
        unresolvedModelActions.some(runsOnClaudeWorker))) ||
    (strictMcp &&
      !(await runningDaemonServesStart(
        WORKER_PIPELINE_STRICT_MCP_START_REVISION,
        stop,
      )))
  )
    return { ok: false, reason: 'terminal_mode' };
  if (
    needsOwnedDaemon({ pipelinePackage, childWorkflows, ...trigger }) &&
    !(
      (await ownsOrClaimsDaemon(claimsOwner, stop)) &&
      (await connectedClient(claimedClient(), stop)) !== null
    )
  )
    return {
      ok: false,
      reason: needsOwnedDaemon({ pipelinePackage })
        ? 'package'
        : childWorkflows
          ? 'child_pipeline'
          : 'trigger',
    };
  const carriesModels = hasModelSteps || uncheckedSteps;
  const ownerBound =
    (classification.hostSteps ?? 0) > 0 ||
    carriesModels ||
    childWorkflows !== undefined ||
    event !== undefined ||
    botModeSteps;
  if (ownerBound && unprovenSessionInUse()) {
    if (event) return { ok: false, reason: 'trigger' };
    if (botModeSteps) return { ok: false, reason: 'bot_mode' };
    if (childWorkflows) return { ok: false, reason: 'child_pipeline' };
    return { ok: false, reason: carriesModels ? 'model_step' : 'host_step' };
  }
  if (requiresNodeRuntime && !desktopNodeRuntime)
    desktopNodeRuntime = await getDesktopNodeRuntime();
  if (uncheckedSteps && !desktopNodeRuntime)
    desktopNodeRuntime = await getDesktopNodeRuntime().catch(() => undefined);
  const candidate: Record<string, unknown> = {
    pipeline,
    parent,
    childPipelineAuthorizations: options.childPipelineAuthorizations,
    ...(hasChildren && {
      bundledResourcesDir: path.dirname(getBundledSkillsDir()),
    }),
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
    ...(pipelinePackage && { pipelinePackage }),
    ...(strictMcp && { claudeWorkerStrictMcp: true }),
    ...trigger,
    ...(desktopNodeRuntime && {
      nodeProcess: desktopNodeRuntime.nodeProcess,
      tsxRuntime: desktopNodeRuntime.tsxCli,
    }),
    secretEnv: {},
    ...(ownerBound && { ownerBound: true }),
    ...(firstDeferred && { runtimeActions: 'check' }),
    ...((carriesModels || childWorkflows || sendsModel) &&
      modelStepLaunch(
        options,
        classification,
        childWorkflows !== undefined ||
          uncheckedSteps ||
          runtimeModels ||
          modelProviders !== undefined ||
          (hasModelSteps && Boolean(aliases?.agents.size)),
      )),
    ...(childWorkflows && { childWorkflows }),
    ...(childFolders && { childFolders }),
    ...(childWorkflows && childSource && { pipelineSource: childSource }),
    ...(codexPlugins && { codexPlugins: 'owner' }),
    ...(runtimeModels && { runtimeModels: 'owner' }),
    ...(modelProviders && { modelProviders }),
    ...(modelTurns && { modelTurns }),
    ...(repositoryActions && { repositoryActions }),
    ...((carriesModels || sendsModel) &&
      aliases && {
        ...(aliases.preferences && {
          modelAliasPreferences: aliases.preferences,
        }),
        modelAliasResolutions: aliasResolutions ?? aliases.resolutions,
      }),
    ...((carriesModels || sendsPlugins) &&
      collections?.snapshots && {
        ...(options.pluginCollectionPreferences !== undefined && {
          pluginCollectionPreferences: options.pluginCollectionPreferences,
        }),
        pluginCollectionSnapshots: collections.snapshots,
      }),
  };
  if (trigger?.eventFiles && !launchFits(candidate))
    return { ok: false, reason: 'trigger' };
  const parsed = parseLaunch(candidate);
  const processEnvironment = daemonPipelineProcessEnvironment();
  if (!WorkerPipelineEnvironmentSchema.safeParse(processEnvironment).success)
    refuseLaunch(
      workerPipelineEnvironmentLimit('processEnv', processEnvironment),
    );
  const { secretEnv: _secretEnv, ...pipelineLaunch } = parsed;
  void _secretEnv;
  return {
    ok: true,
    launch: {
      pipelineLaunch,
      processEnvironment,
      ...(typeof folderRevision === 'number' && {
        folderRevision,
      }),
      ...(sendInputs && { messageInputs: true }),
      ...(hasModelSteps && {
        nativeModelSelections:
          codexPlugins || runtimeModels
            ? []
            : structuredClone(nativeModelSelections),
      }),
      ...(modelTurns && {
        appTurns: appTurns.map(
          ({ step: _step, bringsPlugins: _bringsPlugins, ...turn }) => {
            void _step;
            void _bringsPlugins;
            return turn;
          },
        ),
      }),
      ...(ownerPossible &&
        hasDaemonPublishReviewSteps(pipeline) && { publishesReviews: true }),
      ...(browserActions && { browserActions: true }),
    },
  };
}

export function noteDaemonPipelineFallback(error: unknown): boolean {
  const reason = daemonUnreachableReason(error);
  if (reason === null) return false;
  getElectronDaemonHealth().noteFallback('pipelines', reason);
  return true;
}

const owner = new AbortController();
const attachedBeforeClaim = new WeakSet<object>();
const claimsWhenOpened = new WeakMap<object, number>();
const claimChecks = new WeakMap<object, Promise<void>>();
let latestSession: ElectronDaemonSession<ElectronDaemonClient> | undefined;
const workflowUses = new WeakMap<object, number>();

function startUse(): () => void {
  const session = latestSession;
  if (!session) return () => undefined;
  const count = (change: number): void => {
    workflowUses.set(session, (workflowUses.get(session) ?? 0) + change);
  };
  let used = true;
  count(1);
  return () => {
    if (used) count(-1);
    used = false;
  };
}

const SERVED_ONLY_AFTER_OWNER_PROOF = 'core.automation.manage.list';

function carriesOwnerProof(
  session: Pick<ElectronDaemonSession<ElectronDaemonClient>, 'client'>,
): boolean {
  try {
    return session.client.manifest.has(
      'operations',
      SERVED_ONLY_AFTER_OWNER_PROOF,
    );
  } catch {
    const nextHandshakeCarriesProof = true;
    return nextHandshakeCarriesProof;
  }
}

function unprovenSessionInUse(): boolean {
  const session = latestSession;
  return (
    session !== undefined &&
    !session.signal.aborted &&
    Boolean(workflowUses.get(session)) &&
    !carriesOwnerProof(session)
  );
}

function duringUse<T>(work: Promise<T>): Promise<T> {
  return work.finally(startUse());
}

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
  const claims = daemonOwnerClaims();
  const owned = ownsRunningDaemon();
  const session = await getElectronDaemonConnections().get(
    caller,
    owner.signal,
  );
  if (!claimsWhenOpened.has(session)) claimsWhenOpened.set(session, claims);
  const earlier = claimChecks.get(session);
  const checked = owned.then((claimed) => {
    if (!claimed) attachedBeforeClaim.add(session);
    return earlier;
  });
  claimChecks.set(session, checked);
  latestSession = session;
  return session;
}

async function client(): Promise<ElectronDaemonClient> {
  return (await pipelineSession()).client;
}

async function claimedSession(
  wantsProof = false,
): Promise<ElectronDaemonSession<ElectronDaemonClient> | null> {
  const session = await pipelineSession();
  await claimChecks.get(session);
  const claimedSince = claimsWhenOpened.get(session) !== daemonOwnerClaims();
  const unproven = wantsProof && !carriesOwnerProof(session);
  if (!claimedSince && !unproven && !attachedBeforeClaim.has(session))
    return session;
  if (!(await ownsRunningDaemon())) return session;
  if (workflowUses.get(session)) return null;
  await session.close().catch(() => undefined);
  return pipelineSession();
}

async function claimedClient(): Promise<ElectronDaemonClient | null> {
  return (await claimedSession())?.client ?? null;
}

async function sessionFor(
  needsOwner: boolean,
  effects: 'none' | 'unknown' = 'none',
  proof?: 'wanted' | 'required',
): Promise<ElectronDaemonSession<ElectronDaemonClient>> {
  const session = await claimedSession(proof !== undefined);
  if (session) return session;
  if (needsOwner) throw daemonPipelineUnavailable('owner_unavailable', effects);
  const kept = await pipelineSession();
  if (proof === 'required' && !carriesOwnerProof(kept))
    throw daemonPipelineUnavailable('owner_unavailable', effects);
  return kept;
}

const DAEMON_PIPELINE_LEASE_WAIT_MS = 30_000;

async function waitForLiveLease<C extends CanopyLeaseClient>(
  session: {
    readonly signal: AbortSignal;
    readonly lease: Pick<CanopyClientLease<C>, 'state' | 'register'>;
  },
  stop?: AbortSignal,
): Promise<void> {
  if (stop?.aborted) throw canopyCancelledError();
  if (!session.signal.aborted && session.lease.state === 'active') return;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let unregister: (() => void) | undefined;
    const settle = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.signal.removeEventListener('abort', ended);
      stop?.removeEventListener('abort', stopped);
      unregister?.();
      if (error === undefined) resolve();
      else reject(error);
    };
    const lost = (message: string): void => {
      const error = new CanopyClientError({
        kind: 'unavailable',
        message,
        retry: { kind: 'never' },
      });
      markUnreachable(error, 'connection_lost');
      settle(error);
    };
    const ended = (): void =>
      lost('The background service session ended before it reconnected.');
    const stopped = (): void => settle(canopyCancelledError());
    const timer = setTimeout(
      () => lost('The background service did not reconnect in time.'),
      DAEMON_PIPELINE_LEASE_WAIT_MS,
    );
    if (session.signal.aborted) {
      ended();
      return;
    }
    session.signal.addEventListener('abort', ended, { once: true });
    stop?.addEventListener('abort', stopped, { once: true });
    const remove = session.lease.register(
      `pipeline-lease:${randomUUID()}`,
      (_lease, connected) => {
        if (!connected.signal.aborted) settle();
      },
    );
    if (settled) remove();
    else unregister = remove;
  });
}

async function reconnectedClient(
  needsOwner: boolean,
  proof?: 'wanted' | 'required',
): Promise<ElectronDaemonClient> {
  const session = await sessionFor(needsOwner, 'unknown', proof);
  await duringUse(waitForLiveLease(session));
  return session.client;
}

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

async function withDescendants(
  executionId: string,
  executionsDir: string,
): Promise<string[]> {
  const found = new Set([executionId]);
  for (const id of found) {
    const state = await loadExecutionState(id, executionsDir).catch(() => null);
    if (state) for (const child of childExecutionIdsOf(state)) found.add(child);
  }
  return [...found];
}

export async function drainDaemonCommitHooksBeforeTakeover(
  executionId: string,
  executionsDir: string,
  drain: typeof catchUpDaemonCommitHooksFor = catchUpDaemonCommitHooksFor,
): Promise<void> {
  const failed = await drain(
    await withDescendants(executionId, executionsDir),
    executionsDir,
  );
  if (failed.length > 0)
    throw new Error(DAEMON_COMMIT_HOOK_TAKEOVER_REFUSED_MESSAGE);
}

async function openDaemonPipelineEvents(
  target: ElectronDaemonClient,
  executionId: string,
  onFrame: (frame: DaemonPipelineEventsFrame) => void,
): Promise<DaemonPipelineEventsSubscription> {
  const endUse = startUse();
  try {
    const stream = await target.openStream('worker.pipeline.execution.events', {
      executionId,
    });
    stream.onFrame((frame) => {
      if (frame.kind === 'end') endUse();
      onFrame(frame);
    });
    return {
      close: (): void => {
        endUse();
        stream.close();
      },
    };
  } catch (error) {
    endUse();
    throw error;
  }
}

function clientErrorCode(error: unknown): string | undefined {
  return error instanceof CanopyClientError ? error.payload.code : undefined;
}

function isDaemonOverload(error: unknown): boolean {
  return (
    error instanceof CanopyClientError &&
    error.payload.kind === 'resource_exhausted' &&
    error.payload.message === CANOPY_OVERLOAD_MESSAGE
  );
}

function answerOf(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

function workflowRefusalOf(error: unknown): Error | undefined {
  if (
    !(error instanceof CanopyClientError) ||
    !isPipelineWorkflowRefusal(error.payload)
  )
    return undefined;
  const refusal = new Error(error.payload.message);
  Object.defineProperty(refusal, 'cause', {
    value: error,
    configurable: true,
    writable: true,
  });
  return refusal;
}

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

function servesStartRevision(
  target: ElectronDaemonClient,
  revision: number,
): boolean {
  try {
    return (
      (target.manifest.schemaRevisions?.get(
        'worker.pipeline.execution.start',
      ) ?? 1) >= revision
    );
  } catch {
    return false;
  }
}

function jsonCopy(value: WorkerPipelineStartSetup): unknown {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

function carriedNativeSurvival(
  admission: NativeStartAdmission,
): NativeSurvivalLaunchMembers {
  const blockers = (...extra: NativeRouteBlocker[]): NativeRouteBlocker[] => [
    ...new Set([
      ...admission.routes.blockers.map((blocker): NativeRouteBlocker =>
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

const FIRST_SEND_REFUSALS: ReadonlySet<string> = new Set([
  'worker.pipeline.modelStepsUnsupported',
  'worker.pipeline.packageRefused',
  'worker.pipeline.packageUnavailable',
]);

function daemonPackagesUnsupported(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'worker.pipeline.packageUnavailable',
    message:
      "Couldn't run this workflow because the background service is still on an older version. Restart the app, then run it again.",
    retry: { kind: 'never' },
  });
}

async function startPipelineRoute(
  args: {
    readonly params: WorkerPipelineExecutionStartParams;
    readonly launch: DaemonPipelineLaunch;
    readonly secrets: RedeemedExecutionSecrets;
    readonly options: ExecutionOptions;
    readonly signal: AbortSignal;
  },
  note: DaemonRouteNote<'workflows'>,
): Promise<DaemonPipelineExecutionHandle> {
  const { params, launch, secrets, options, signal } = args;
  if (!CanopyChildEnvironmentSchema.safeParse(secrets.env).success) {
    note(
      'environment',
      workerPipelineEnvironmentLimit('secretEnv', secrets.env),
    );
    throw pipelineLaunchRefusedError();
  }
  const ownerBound = launch.pipelineLaunch.ownerBound === true;
  const hostActions = desktopPipelineHostActionsOf(options.runtime);
  if (ownerBound) {
    if (!hostActions) {
      note('host_actions');
      throw daemonPipelineUnavailable('host_actions');
    }
    let reason: 'owner_unavailable' | 'reconnecting' = 'owner_unavailable';
    try {
      const ownerSession = await getDaemonOwnerSession();
      reason = 'reconnecting';
      await waitForLiveLease(ownerSession, signal);
      reason = 'owner_unavailable';
      registerDaemonDefinitionOwnerRequests();
      await ensureDaemonPipelineOwnerSettlement();
    } catch {
      if (signal.aborted) throw canopyCancelledError();
      note('owner_unavailable');
      throw daemonPipelineUnavailable(reason);
    }
  }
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
  const { event, providerBinaries } = launch.pipelineLaunch;
  const ownsModelRun = providerBinaries !== undefined || event !== undefined;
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
          ...trackedPlanOf(event),
        }),
        secretValues: getSecretValues(secrets.env),
        ...(launch.appTurns && {
          appTurns: {
            runtime: options.runtime,
            turns: launch.appTurns,
            secretEnv: secrets.env,
          },
        }),
        claudeWorkerStrictMcp:
          launch.pipelineLaunch.claudeWorkerStrictMcp === true,
        executionsDir: options.runtime.executionsDir,
      }
    : undefined;
  const detachOwner = ownerRun
    ? attachDaemonPipelineOwnerRun(ownerRun)
    : undefined;
  const needsOwner =
    needsOwnedDaemon(launch.pipelineLaunch) ||
    isProjectFolderRun(params.runScope, params.workspaceId);
  const proof = ownerBound ? 'required' : undefined;
  let handedOff = false;
  try {
    const leasedClient = async (): Promise<ElectronDaemonClient> => {
      let reason: 'unreachable' | 'reconnecting' = 'unreachable';
      try {
        const leased = await unlessAborted(
          sessionFor(needsOwner, 'none', proof),
          signal,
        );
        reason = 'reconnecting';
        await duringUse(waitForLiveLease(leased, signal));
        return leased.client;
      } catch (error) {
        if (noteDaemonPipelineFallback(error)) {
          note('unreachable');
          throw daemonPipelineUnavailable(reason);
        }
        if (
          error instanceof CanopyOperationError &&
          error.payload.code === PIPELINE_DAEMON_UNAVAILABLE_CODE
        )
          note('owner_unavailable');
        throw error;
      }
    };
    let session = await leasedClient();
    const { secrets: _bindings, ...paramsWithoutSecrets } = params;
    void _bindings;
    const nativeEnvironment = {
      ...launch.processEnvironment,
      ...launch.pipelineLaunch.codexEnvironment?.environment,
      ...secrets.env,
      ...launch.pipelineLaunch.env,
    };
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
                const { inspectNativePipelineLaunchForAccount } =
                  await import('./daemon-pipeline-native-admission');
                return inspectNativePipelineLaunchForAccount(
                  {
                    params,
                    selections,
                    environment: nativeEnvironment,
                    modelCatalog: launch.pipelineLaunch.modelCatalog,
                  },
                  async () =>
                    getDaemonDomainRoute<CloudAccountDaemonRoute>(
                      DAEMON_DOMAIN_IDS.cloudAccount,
                    )?.admissionIdentity(session),
                );
              },
            }),
          )
          .catch((): NativeStartAdmission => ({
            routes: { blockers: ['unknown'] },
            blockers: [],
            failure: 'setup-inspection',
          }))
          .finally(startUse())
      : undefined;
    const nativeSurvival = admission && carriedNativeSurvival(admission);
    const folderRevision =
      launch.folderRevision ??
      (isProjectFolderRun(params.runScope, params.workspaceId)
        ? WORKER_PIPELINE_PROJECT_FOLDER_START_REVISION
        : undefined);
    let sent = false;
    const send = async (
      target: ElectronDaemonClient,
    ): Promise<WorkerPipelineExecutionResult> => {
      if (
        launch.pipelineLaunch.pipelinePackage !== undefined &&
        !servesStartRevision(target, WORKER_PIPELINE_PACKAGE_START_REVISION)
      )
        throw daemonPackagesUnsupported();
      if (
        (folderRevision !== undefined &&
          !servesStartRevision(target, folderRevision)) ||
        !servesLaunchMembers(target, launch)
      )
        throw daemonPipelineUnavailable('older_daemon');
      const targetSurvival = { ...nativeSurvival };
      if (targetSurvival.nativeRouteEvidence)
        targetSurvival.nativeRouteEvidence = nativeRouteEvidenceForTarget(
          targetSurvival.nativeRouteEvidence,
          {
            provisioned:
              getDaemonDomainRoute<CloudAccountDaemonRoute>(
                DAEMON_DOMAIN_IDS.cloudAccount,
              )?.provisioned(target) ?? false,
            gatewayRouteEvidence: servesStartRevision(target, 2),
          },
        );
      const reviewAccountId = launch.publishesReviews
        ? await getDaemonDomainRoute<CloudAccountDaemonRoute>(
            DAEMON_DOMAIN_IDS.cloudAccount,
          )
            ?.admissionIdentity(target)
            .catch(() => undefined)
        : undefined;
      try {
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
          metadata: {
            idempotencyKey: params.executionId,
            ...(reviewAccountId !== undefined && {
              expectedCloudAccountId: reviewAccountId,
            }),
          },
          execution: {
            childEnvironment: { ...launch.processEnvironment },
            pipelineLaunch: {
              ...launch.pipelineLaunch,
              env: {
                ...launch.pipelineLaunch.env,
                ...((launch.nativeModelSelections ||
                  launch.pipelineLaunch.childWorkflows) &&
                  resolvePipelineMockEnvOverride()),
              },
              secretEnv: { ...secrets.env },
              ...targetSurvival,
            },
          },
        },
      );
    };
    const commitHooksPending =
      launch.pipelineLaunch.precommitHooks === 'owner' &&
      hasDaemonCommitSteps(launch.pipelineLaunch.pipeline);
    if (commitHooksPending)
      await markDaemonCommitHooksPending(
        options.runtime.executionsDir,
        params.executionId,
      );
    const clearRefusedMarker = async (): Promise<void> => {
      if (commitHooksPending)
        await clearDaemonCommitHooksPending(
          options.runtime.executionsDir,
          params.executionId,
        ).catch(() => {
          logMainProcessWarn(
            'Could not clear the refused workflow start marker.',
            {
              executionId: params.executionId,
            },
          );
        });
    };
    const refuse = async (
      reason: 'host_unavailable' | 'owner_unavailable',
    ): Promise<never> => {
      note(reason);
      await clearRefusedMarker();
      throw daemonPipelineUnavailable(reason);
    };
    try {
      session = await leasedClient();
    } catch (error) {
      await clearRefusedMarker();
      throw error;
    }
    try {
      await duringUse(send(session));
    } catch (error) {
      if (clientErrorCode(error) === 'worker.pipeline.hostUnavailable') {
        getElectronDaemonHealth().noteFallback('pipelines', 'host_unavailable');
        return await refuse('host_unavailable');
      }
      if (clientErrorCode(error) === 'worker.pipeline.ownerUnavailable')
        return await refuse('owner_unavailable');
      if (
        FIRST_SEND_REFUSALS.has(clientErrorCode(error) ?? '') ||
        (error instanceof CanopyClientError &&
          pipelineReviewAccountRefusal(error.payload))
      ) {
        await clearRefusedMarker();
        throw answerOf(error);
      }
      const refusal = workflowRefusalOf(error);
      if (refusal) {
        await clearRefusedMarker();
        throw refusal;
      }
      if (!sent) {
        await clearRefusedMarker();
        throw error;
      }
      const dropped =
        session.signal.aborted && !owner.signal.aborted
          ? markUnreachable(error, 'connection_lost')
          : error;
      if (daemonUnreachableReason(dropped) === null) {
        if (isDaemonOverload(error))
          note('refused', workerPipelineLaunchLimit('daemon_requests'));
        throw answerOf(error);
      }
      try {
        session = await reconnectedClient(needsOwner, proof);
        await duringUse(send(session));
      } catch (resendError) {
        const resendRefusal = workflowRefusalOf(resendError);
        if (resendRefusal) {
          await clearRefusedMarker();
          throw resendRefusal;
        }
        throw pipelineStartFailedError(resendError);
      }
    }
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
      ...(launch.pipelineLaunch.repositoryActions !== undefined && {
        repositoryActions: true,
      }),
      ...(launch.pipelineLaunch.codexPlugins !== undefined && {
        codexPlugins: true,
      }),
      ...(launch.pipelineLaunch.childWorkflows !== undefined && {
        childWorkflows: true,
      }),
      ...(launch.pipelineLaunch.childFolders !== undefined && {
        childFolders: true,
      }),
      ...(launch.pipelineLaunch.runtimeActions !== undefined && {
        runtimeActions: true,
      }),
      ...(launch.pipelineLaunch.runtimeModels !== undefined && {
        runtimeModels: true,
      }),
      ...(launch.pipelineLaunch.modelProviders !== undefined && {
        modelProviders: true,
      }),
      ...(launch.appTurns && { appTurns: launch.appTurns }),
    });
    await (
      await import('./daemon-pipeline-launch-catalog')
    ).recordDaemonLaunchCatalog(
      executionsDir,
      executionId,
      launch.pipelineLaunch.modelCatalog,
      launch.pipelineLaunch.claudeWorkerStrictMcp,
      true,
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
      handle.follow();
    }
    return handle;
  } finally {
    release();
    if (!handedOff) void detachOwner?.(null);
  }
}

const DAEMON_RUN_MARKER = 'daemon-run.json';
const NO_STORED_STATE = 'The background workflow run has no stored state.';

export interface DaemonRunMark {
  readonly ownerBound: boolean;
  readonly modelSteps: boolean;
  readonly commitHooks: boolean;
  readonly desktopNodeRuntime?: true;
  readonly repositoryActions?: true;
  readonly codexPlugins?: true;
  readonly childWorkflows?: true;
  readonly childFolders?: true;
  readonly runtimeActions?: true;
  readonly runtimeModels?: true;
  readonly modelProviders?: true;
  readonly appTurns?: readonly DaemonPipelineAppTurn[];
  readonly damaged?: true;
}

const DaemonAppTurnsSchema = z.array(
  z.strictObject({
    jobId: z.string(),
    stepIndex: z.number().int().min(0),
    stepId: z.string(),
    action: z.string(),
    model: z.string(),
    aliasId: z.string().optional(),
  }),
);

function daemonRunMarkerPath(
  executionsDir: string,
  executionId: string,
): string {
  return path.join(executionsDir, executionId, 'host', DAEMON_RUN_MARKER);
}

async function markDaemonRun(
  executionsDir: string,
  executionId: string,
  mark: DaemonRunMark,
): Promise<void> {
  const file = daemonRunMarkerPath(executionsDir, executionId);
  await mkdir(path.dirname(file), { recursive: true });
  const {
    ownerBound,
    modelSteps,
    commitHooks,
    desktopNodeRuntime,
    repositoryActions,
    codexPlugins,
    childWorkflows,
    childFolders,
    runtimeActions,
    runtimeModels,
    modelProviders,
    appTurns,
  } = mark;
  await writeFile(
    file,
    `${JSON.stringify({
      version: 1,
      ownerBound,
      modelSteps,
      commitHooks,
      ...(desktopNodeRuntime && { desktopNodeRuntime }),
      ...(repositoryActions && { repositoryActions }),
      ...(codexPlugins && { codexPlugins }),
      ...(childWorkflows && { childWorkflows }),
      ...(childFolders && { childFolders }),
      ...(runtimeActions && { runtimeActions }),
      ...(runtimeModels && { runtimeModels }),
      ...(modelProviders && { modelProviders }),
      ...(appTurns && { appTurns }),
    })}\n`,
    { mode: 0o600 },
  );
}

const DAEMON_RUN_MARK_KEYS: ReadonlySet<string> = new Set([
  'version',
  'ownerBound',
  'modelSteps',
  'commitHooks',
  'desktopNodeRuntime',
  'repositoryActions',
  'codexPlugins',
  'childWorkflows',
  'childFolders',
  'runtimeActions',
  'runtimeModels',
  'modelProviders',
  'appTurns',
]);

const DAMAGED_DAEMON_RUN_MARK: DaemonRunMark = {
  ownerBound: false,
  modelSteps: false,
  commitHooks: false,
  damaged: true,
};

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
    Object.keys(parsed).some((key) => !DAEMON_RUN_MARK_KEYS.has(key))
  )
    return DAMAGED_DAEMON_RUN_MARK;
  const ownerBound: unknown = Reflect.get(parsed, 'ownerBound');
  const modelSteps: unknown = Reflect.get(parsed, 'modelSteps');
  const commitHooks: unknown = Reflect.get(parsed, 'commitHooks');
  const desktopNodeRuntime: unknown = Reflect.get(parsed, 'desktopNodeRuntime');
  const repositoryActions: unknown = Reflect.get(parsed, 'repositoryActions');
  const codexPlugins: unknown = Reflect.get(parsed, 'codexPlugins');
  const childWorkflows: unknown = Reflect.get(parsed, 'childWorkflows');
  const childFolders: unknown = Reflect.get(parsed, 'childFolders');
  const runtimeActions: unknown = Reflect.get(parsed, 'runtimeActions');
  const runtimeModels: unknown = Reflect.get(parsed, 'runtimeModels');
  const modelProviders: unknown = Reflect.get(parsed, 'modelProviders');
  const appTurns = DaemonAppTurnsSchema.optional().safeParse(
    Reflect.get(parsed, 'appTurns'),
  );
  if (
    Reflect.get(parsed, 'version') !== 1 ||
    typeof ownerBound !== 'boolean' ||
    typeof modelSteps !== 'boolean' ||
    typeof commitHooks !== 'boolean' ||
    (desktopNodeRuntime !== undefined && desktopNodeRuntime !== true) ||
    (repositoryActions !== undefined && repositoryActions !== true) ||
    (codexPlugins !== undefined && codexPlugins !== true) ||
    (childWorkflows !== undefined && childWorkflows !== true) ||
    (runtimeActions !== undefined && runtimeActions !== true) ||
    (runtimeModels !== undefined && runtimeModels !== true) ||
    (childFolders !== undefined && childFolders !== true) ||
    (modelProviders !== undefined && modelProviders !== true) ||
    !appTurns.success
  )
    return DAMAGED_DAEMON_RUN_MARK;
  return {
    ownerBound,
    modelSteps,
    commitHooks,
    ...(desktopNodeRuntime === true && { desktopNodeRuntime }),
    ...(repositoryActions === true && { repositoryActions }),
    ...(codexPlugins === true && { codexPlugins }),
    ...(childWorkflows === true && { childWorkflows }),
    ...(childFolders === true && { childFolders }),
    ...(runtimeActions === true && { runtimeActions }),
    ...(runtimeModels === true && { runtimeModels }),
    ...(modelProviders === true && { modelProviders }),
    ...(appTurns.data && { appTurns: appTurns.data }),
  };
}

export async function forgetDaemonRun(
  executionsDir: string,
  executionId: string,
): Promise<void> {
  await rm(daemonRunMarkerPath(executionsDir, executionId), { force: true });
}

export function selectDaemonPipelineControl(): boolean {
  return (
    isDaemonPipelinePlatformEligible(hostPlatform()) &&
    !getElectronDaemonHealth().isLatched()
  );
}

function withoutBindings<P extends { readonly secrets?: unknown }>(
  params: P,
): Omit<P, 'secrets'> {
  const { secrets: _bindings, ...rest } = params;
  void _bindings;
  return rest;
}

export interface DaemonPipelineControlCarry {
  readonly secretEnv: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly holdPaused?: boolean;
  readonly remoteCommand?: true;
  readonly observers?: Pick<ExecutionOptions, 'onEvent' | 'onStepOutput'>;
  readonly cwd?: string;
  readonly repoPath?: string;
  readonly inputs?: ExecutionOptions['inputs'];
  readonly inputAnswers?: ExecutionOptions['inputAnswers'];
  readonly keepsStarter?: { readonly onUnproven: () => Promise<void> };
  readonly launch?: DaemonPipelineLaunch;
  readonly relaunch?: () => Promise<DaemonPipelineLaunch | null>;
  readonly claimRevision?: string;
  readonly onLeftToApp?: (reason: DaemonControlLeftReason) => void;
}

export type DaemonControlLeftReason =
  | 'version_skew'
  | 'unreachable'
  | 'refused';

function revision2Members(
  carry: DaemonPipelineControlCarry,
): Pick<
  WorkerPipelineControlExecution,
  'remoteCommand' | 'cwd' | 'repoPath' | 'inputs' | 'inputAnswers'
> {
  return {
    ...(carry.remoteCommand && { remoteCommand: true as const }),
    ...(carry.cwd !== undefined && { cwd: carry.cwd }),
    ...(carry.repoPath !== undefined && { repoPath: carry.repoPath }),
    ...(carry.inputs && { inputs: launchStrings(carry.inputs) }),
    ...(carry.inputAnswers && { inputAnswers: { ...carry.inputAnswers } }),
  };
}

class DaemonControlUnservedError extends Error {
  constructor(readonly reason: DaemonControlLeftReason = 'version_skew') {
    super('The background service did not take the control.');
  }
}

function servesControlRevision(
  target: ElectronDaemonClient,
  operation: PipelineControlRequest['operation'],
  needed: number,
): boolean {
  let revision = 1;
  try {
    revision = target.manifest.schemaRevisions?.get(operation) ?? 1;
  } catch {}
  return revision >= needed;
}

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

function isSameDaemonProcess(
  { identity: before }: ElectronDaemonClient,
  { identity: after }: ElectronDaemonClient,
): boolean {
  return (
    before.runtimeId === after.runtimeId &&
    before.daemonEpoch === after.daemonEpoch
  );
}

function controlLaunchOf({
  pipelineLaunch,
}: DaemonPipelineLaunch): WorkerPipelineHostLaunch {
  const { codexEnvironment, ...rest } = pipelineLaunch;
  return {
    ...rest,
    secretEnv: {},
    ...(codexEnvironment && {
      codexEnvironment: { ...codexEnvironment, environment: {} },
    }),
  };
}

async function sendPipelineControl(
  control: PipelineControlRequest,
  carry: DaemonPipelineControlCarry,
  codexEnvironment: WorkerPipelineHostLaunch['codexEnvironment'],
  needsOwner: boolean,
  proof: 'wanted' | undefined,
  admit?: DaemonPipelineControlAdmit,
  onResend?: (sameDaemon: boolean) => void,
  onSend?: (withLaunch: boolean) => void,
): Promise<WorkerPipelineControlResult> {
  const members = revision2Members(carry);
  const { claimRevision } = carry;
  const unsent = (error: unknown): unknown =>
    claimRevision === undefined
      ? answerOf(error)
      : new DaemonControlUnservedError('unreachable');
  let session: ElectronDaemonClient;
  try {
    session = (await sessionFor(needsOwner, 'none', proof)).client;
  } catch (error) {
    if (
      carry.launch &&
      error instanceof CanopyOperationError &&
      error.payload.code === PIPELINE_DAEMON_UNAVAILABLE_CODE
    )
      throw new DaemonControlUnservedError('unreachable');
    noteDaemonPipelineFallback(error);
    throw unsent(error);
  }
  const sendOptions = {
    metadata: { idempotencyKey: control.params.requestId },
    execution: {
      childEnvironment: { ...carry.launch?.processEnvironment },
      ...(carry.launch && {
        pipelineLaunch: controlLaunchOf(carry.launch),
      }),
      pipelineControl: {
        secretEnv: { ...carry.secretEnv },
        ...(carry.env && { env: { ...carry.env } }),
        ...(codexEnvironment && { codexEnvironment }),
        ...(carry.holdPaused && { holdPaused: true as const }),
        ...(claimRevision !== undefined && { claimRevision }),
        ...members,
      },
    },
  };
  const heldOptions = {
    metadata: sendOptions.metadata,
    execution: {
      childEnvironment: {},
      pipelineControl: { secretEnv: {}, holdPaused: true as const },
    },
  };
  const admitted = (): typeof sendOptions | typeof heldOptions =>
    !carry.holdPaused && admit?.() === 'holdPaused' ? heldOptions : sendOptions;
  const send = async (
    target: ElectronDaemonClient,
    options: typeof sendOptions | typeof heldOptions,
  ): Promise<WorkerPipelineControlResult> => {
    const launch = options === sendOptions ? carry.launch : undefined;
    const keepsStarter =
      options === sendOptions &&
      carry.keepsStarter &&
      control.operation !== 'worker.pipeline.matrixVariant.cancel' &&
      servesControlRevision(
        target,
        control.operation,
        WORKER_PIPELINE_CONTROL_STARTER_REVISIONS[control.operation],
      );
    const sent = keepsStarter
      ? {
          ...sendOptions,
          execution: {
            ...sendOptions.execution,
            pipelineControl: {
              ...sendOptions.execution.pipelineControl,
              keepsStarter: true as const,
            },
          },
        }
      : options;
    const needed = launch
      ? (claimRevision === undefined
          ? WORKER_PIPELINE_CONTROL_LAUNCH_REVISIONS
          : WORKER_PIPELINE_CONTROL_CLAIM_REVISIONS
        )[control.operation]
      : Object.keys(members).length > 0
        ? 2
        : 1;
    const served =
      servesControlRevision(target, control.operation, needed) &&
      (launch === undefined ||
        ((launch.folderRevision === undefined ||
          servesStartRevision(target, launch.folderRevision)) &&
          servesLaunchMembers(target, launch)));
    onSend?.(served && launch !== undefined);
    if (!served) throw new DaemonControlUnservedError();
    if (
      carry.keepsStarter &&
      !keepsStarter &&
      control.operation !== 'worker.pipeline.execution.resume'
    )
      await carry.keepsStarter.onUnproven();
    switch (control.operation) {
      case 'worker.pipeline.execution.resume':
        return target.instruction(
          'worker.pipeline.execution.resume',
          withoutBindings(control.params),
          sent,
        );
      case 'worker.pipeline.execution.retry':
        return target.instruction(
          'worker.pipeline.execution.retry',
          withoutBindings(control.params),
          sent,
        );
      case 'worker.pipeline.matrixJob.retry':
        return target.instruction(
          'worker.pipeline.matrixJob.retry',
          withoutBindings(control.params),
          sent,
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
    return await duringUse(send(session, firstOptions));
  } catch (error) {
    if (error instanceof DaemonControlUnservedError) throw error;
    const dropped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    if (daemonUnreachableReason(dropped) === null) {
      noteDaemonPipelineFallback(dropped);
      throw isElectronDaemonPreForwardRefusal(error)
        ? unsent(error)
        : answerOf(error);
    }
    const forwarded = !isElectronDaemonPreForwardRefusal(error);
    let reconnected: ElectronDaemonClient;
    try {
      reconnected = await reconnectedClient(needsOwner, proof);
    } catch (resendError) {
      noteDaemonPipelineFallback(resendError);
      throw forwarded
        ? new PipelineControlUnconfirmedError(resendError)
        : unsent(resendError);
    }
    const resendOptions = admitted();
    if (forwarded) {
      const sameDaemon = isSameDaemonProcess(session, reconnected);
      onResend?.(sameDaemon);
      if (carry.launch && !sameDaemon) throw pipelineExecutionNotFoundError();
    }
    try {
      return await duringUse(send(reconnected, resendOptions));
    } catch (resendError) {
      if (resendError instanceof DaemonControlUnservedError) throw resendError;
      const lost =
        reconnected.signal.aborted && !owner.signal.aborted
          ? markUnreachable(resendError, 'connection_lost')
          : resendError;
      const unanswered = noteDaemonPipelineFallback(lost);
      throw unanswered &&
        (forwarded || !isElectronDaemonPreForwardRefusal(resendError))
        ? new PipelineControlUnconfirmedError(resendError)
        : !forwarded && isElectronDaemonPreForwardRefusal(resendError)
          ? unsent(resendError)
          : answerOf(resendError);
    }
  }
}

export type DaemonPipelineControlAdmit = () => 'send' | 'holdPaused';

type DaemonPipelineControlSettlement = {
  readonly outcome: WorkerPipelineControlOutcome;
  readonly state: ExecutionState;
} | null;

function controlNeedsOwnedDaemon(
  { operation }: PipelineControlRequest,
  carry: DaemonPipelineControlCarry,
  stored: ExecutionState | null,
): boolean {
  const scope = stored?.scope ?? stored?.target?.scope ?? 'directory';
  return (
    carry.launch !== undefined ||
    isProjectFolderRun(scope, stored?.project_id) ||
    (operation === 'worker.pipeline.execution.resume' &&
      (carry.cwd !== undefined ||
        carry.repoPath !== undefined ||
        carry.inputs !== undefined))
  );
}

async function isControlRecorded(
  { operation, params }: PipelineControlRequest,
  target: string,
  remoteCommand: boolean,
  executionsDir: string,
): Promise<boolean> {
  const state = await loadExecutionState(target, executionsDir);
  if (!state) return false;
  if (
    operation === 'worker.pipeline.execution.retry' &&
    params.mode === 'from_start'
  )
    return state.rerun_source_id === params.executionId;
  return hasControlReceipt(
    state,
    remoteCommand ? params.requestId : localControlReceipt(params.requestId),
  );
}

function childRunningRefusal(
  error: unknown,
): ChildPipelineRunningError | undefined {
  if (!(error instanceof CanopyOperationError)) return undefined;
  const { details } = error.payload;
  return typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'errorName') === 'ChildPipelineRunningError'
    ? new ChildPipelineRunningError()
    : undefined;
}

export async function controlPipelineInDaemon(
  control: PipelineControlRequest,
  carry: DaemonPipelineControlCarry,
  executionsDir: string,
  admit?: DaemonPipelineControlAdmit,
): Promise<DaemonPipelineControlSettlement> {
  const settled = await controlHeldRun(control, carry, executionsDir, admit);
  if (settled || carry.launch || !carry.relaunch) return settled;
  const launch = await carry.relaunch();
  return (
    launch &&
    controlHeldRun(control, { ...carry, launch }, executionsDir, admit)
  );
}

async function isRunUntouched(
  before: ExecutionState | null,
  target: string,
  executionsDir: string,
): Promise<boolean> {
  if (!before) return false;
  const after = await loadExecutionState(before.id, executionsDir);
  return (
    isDeepStrictEqual(
      { ...after, portal_command_ids: undefined },
      { ...before, portal_command_ids: undefined },
    ) &&
    (target === before.id ||
      (await loadExecutionState(target, executionsDir)) === null)
  );
}

function launchMarkOf({
  pipelineLaunch,
  appTurns,
}: DaemonPipelineLaunch): DaemonRunMark {
  const { ownerBound, providerBinaries, event, precommitHooks, pipeline } =
    pipelineLaunch;
  return {
    ownerBound: ownerBound === true,
    modelSteps: providerBinaries !== undefined || event !== undefined,
    commitHooks: precommitHooks === 'owner' && hasDaemonCommitSteps(pipeline),
    ...(pipelineLaunch.nodeProcess !== undefined &&
      pipelineLaunch.tsxRuntime !== undefined && {
        desktopNodeRuntime: true as const,
      }),
    ...(pipelineLaunch.repositoryActions !== undefined && {
      repositoryActions: true as const,
    }),
    ...(pipelineLaunch.codexPlugins !== undefined && {
      codexPlugins: true as const,
    }),
    ...(pipelineLaunch.childWorkflows !== undefined && {
      childWorkflows: true as const,
    }),
    ...(pipelineLaunch.childFolders !== undefined && {
      childFolders: true as const,
    }),
    ...(pipelineLaunch.runtimeActions !== undefined && {
      runtimeActions: true as const,
    }),
    ...(pipelineLaunch.runtimeModels !== undefined && {
      runtimeModels: true as const,
    }),
    ...(pipelineLaunch.modelProviders !== undefined && {
      modelProviders: true as const,
    }),
    ...(appTurns && { appTurns }),
  };
}

async function controlHeldRun(
  control: PipelineControlRequest,
  carry: DaemonPipelineControlCarry,
  executionsDir: string,
  admit: DaemonPipelineControlAdmit | undefined,
): Promise<DaemonPipelineControlSettlement> {
  const { executionId } = control.params;
  const target =
    control.operation === 'worker.pipeline.execution.retry' &&
    control.params.mode === 'from_start' &&
    control.params.newExecutionId !== undefined
      ? control.params.newExecutionId
      : executionId;
  const { launch } = carry;
  const mark = (launch
    ? launchMarkOf(launch)
    : await readDaemonRunMark(executionsDir, executionId)) ?? {
    ownerBound: false,
    modelSteps: false,
    commitHooks: false,
  };
  const stored = await loadExecutionState(executionId, executionsDir);
  const runtime =
    mark.ownerBound && stored
      ? (await import('./execution-runtime')).createElectronExecutionRuntime()
      : undefined;
  const actions = runtime && desktopPipelineHostActionsOf(runtime);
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
  const claudeWorkerStrictMcp = launch
    ? launch.pipelineLaunch.claudeWorkerStrictMcp === true
    : (await (
        await import('./daemon-pipeline-launch-catalog')
      ).readDaemonLaunchStrictMcp(executionsDir, executionId)) === true;
  const ownerRun: PipelineOwnerRun | undefined =
    (mark.modelSteps ||
      (mark.ownerBound &&
        (keepsPlan(stored) ||
          carriesBotModeOrigins(stored?.bot_mode_origins)))) &&
    stored
      ? {
          executionId: target,
          scope: () => ({
            projectId: stored.project_id,
            worktreeId: stored.worktree_id,
            executionContext: stored.execution_context,
            folder: stored.execution_checkout_root ?? stored.cwd,
            ...(stored.planId !== undefined && { planId: stored.planId }),
          }),
          secretValues: getSecretValues(carry.secretEnv),
          ...(mark.appTurns &&
            runtime && {
              appTurns: {
                runtime,
                turns: mark.appTurns,
                secretEnv: carry.secretEnv,
              },
            }),
          claudeWorkerStrictMcp,
          executionsDir,
        }
      : undefined;
  const needsOwner = controlNeedsOwnedDaemon(control, carry, stored);
  if (hostSteps) {
    registerDaemonDefinitionOwnerRequests();
    await ensureDaemonPipelineOwnerSettlement();
  } else if (needsOwner && !(await ownsRunningDaemon()))
    await claimDaemonPipelineOwner();
  const release = hostSteps
    ? expectDaemonPipelineHostSteps(target, { executionsDir, hostSteps })
    : (): void => undefined;
  const detachOwner = ownerRun
    ? attachDaemonPipelineOwnerRun(ownerRun)
    : undefined;
  let handedOff = false;
  try {
    if (mark.commitHooks) {
      await daemonCommitHookScansSettled(executionId);
      await markDaemonCommitHooksPending(executionsDir, target);
    }
    let result: {
      readonly outcome: WorkerPipelineControlOutcome;
      readonly execution: Pick<WorkerPipelineExecution, 'executionId'>;
    };
    const resent: { sameDaemon?: boolean } = {};
    const sent: { launch?: boolean; everLaunch?: boolean } = {};
    const listedAppTurns =
      launch !== undefined &&
      (await (
        await import('./daemon-pipeline-launch-catalog')
      ).readDaemonLaunchListsAppTurns(executionsDir, executionId));
    const restoreRecord =
      launch && carry.claimRevision === undefined
        ? await (
            await import('./daemon-pipeline-launch-catalog')
          ).unsettleDaemonLaunch(executionsDir, executionId)
        : undefined;
    try {
      result = await sendPipelineControl(
        control,
        carry,
        mark.modelSteps && stored && !carry.holdPaused
          ? controlCodexEnvironment(stored.project_id)
          : undefined,
        needsOwner,
        hostSteps && 'wanted',
        admit,
        (sameDaemon) => {
          resent.sameDaemon = sameDaemon;
        },
        (withLaunch) => {
          sent.launch = withLaunch;
          sent.everLaunch ||= withLaunch;
        },
      );
    } catch (error) {
      const code =
        error instanceof CanopyOperationError ? error.payload.code : undefined;
      if (
        !(error instanceof DaemonControlUnservedError) &&
        code !== 'worker.pipeline.executionNotFound' &&
        !(launch && code === 'worker.pipeline.launchRefused')
      )
        throw childRunningRefusal(error) ?? error;
      if (
        await isControlRecorded(
          control,
          target,
          carry.remoteCommand === true,
          executionsDir,
        )
      )
        result = { outcome: 'started', execution: { executionId: target } };
      else if (
        resent.sameDaemon !== undefined &&
        (launch ||
          !resent.sameDaemon ||
          !(await isRunUntouched(stored, target, executionsDir)))
      )
        throw new PipelineControlUnconfirmedError(error);
      else {
        carry.onLeftToApp?.(
          error instanceof DaemonControlUnservedError
            ? error.reason
            : 'refused',
        );
        return null;
      }
    } finally {
      if (!sent.everLaunch) await restoreRecord?.().catch(() => undefined);
    }
    const id = result.execution.executionId;
    if (
      launch &&
      sent.launch &&
      (carry.claimRevision === undefined || result.outcome === 'started')
    ) {
      const { recordDaemonLaunchCatalog } =
        await import('./daemon-pipeline-launch-catalog');
      const runsKeepingLaunch =
        control.operation === 'worker.pipeline.matrixVariant.cancel' &&
        result.outcome !== 'started'
          ? []
          : carry.claimRevision === undefined
            ? [...new Set([id, executionId])]
            : [id];
      for (const heldId of runsKeepingLaunch)
        await recordDaemonLaunchCatalog(
          executionsDir,
          heldId,
          launch.pipelineLaunch.modelCatalog,
          launch.pipelineLaunch.claudeWorkerStrictMcp,
          heldId === id || listedAppTurns,
        );
      await markDaemonRun(executionsDir, id, mark);
    } else if (id !== executionId) {
      await markDaemonRun(executionsDir, id, mark);
      await (
        await import('./daemon-pipeline-launch-catalog')
      ).copyDaemonLaunchCatalog(executionsDir, executionId, id);
    }
    const state = await loadExecutionState(id, executionsDir);
    if (!state) throw pipelineControlFailedError(new Error(NO_STORED_STATE));
    const followed = getDaemonPipelineExecutionHandle(id);
    if (followed) {
      if (carry.observers) followed.addObservers(carry.observers);
    } else {
      await followResumedDaemonRun(
        state,
        executionsDir,
        true,
        {
          ...(hostSteps && { ownerBound: true, hostSteps }),
          ...(detachOwner && { detachOwner }),
          ...((mark.commitHooks || mark.childWorkflows) && {
            commitHooks: await daemonCommitHooks(state),
          }),
        },
        {
          attach: true,
          ...(carry.observers && { observers: carry.observers }),
        },
      );
      handedOff = true;
    }
    return { outcome: result.outcome, state };
  } finally {
    release();
    if (!handedOff) void detachOwner?.(null).catch(() => undefined);
  }
}

export async function cancelPipelineInDaemon(
  executionId: string,
  mode: WorkerPipelineCancelMode,
): Promise<WorkerPipelineExecution> {
  const options = { metadata: { idempotencyKey: randomUUID() } };
  const send = async (
    target: ElectronDaemonClient,
  ): Promise<WorkerPipelineExecution> =>
    (
      await target.instruction(
        'worker.pipeline.execution.cancel',
        { executionId, mode },
        options,
      )
    ).execution;
  if (mode === 'drain') {
    try {
      return await duringUse(send(await client()));
    } catch (error) {
      throw cancelAnswerOf(error);
    }
  }
  let sent = false;
  for (let attempt = 1; ; attempt += 1) {
    let target: ElectronDaemonClient | undefined;
    try {
      const session = await pipelineSession();
      await duringUse(waitForLiveLease(session));
      target = session.client;
      return await duringUse(send(target));
    } catch (error) {
      if (
        target !== undefined &&
        !isElectronDaemonPreForwardRefusal(error) &&
        !isLeaseRequired(error)
      )
        sent = true;
      const lost =
        target !== undefined &&
        !owner.signal.aborted &&
        (target.signal.aborted || isLeaseRequired(error))
          ? markUnreachable(error, 'connection_lost')
          : error;
      if (
        attempt === 1 &&
        target !== undefined &&
        daemonUnreachableReason(lost) !== null
      )
        continue;
      const effects = sent ? 'unknown' : 'none';
      if (noteDaemonPipelineFallback(lost))
        throw daemonPipelineUnavailable('unreachable', effects);
      if (clientErrorCode(error) === 'worker.pipeline.hostUnavailable') {
        getElectronDaemonHealth().noteFallback('pipelines', 'host_unavailable');
        throw daemonPipelineUnavailable('host_unavailable', effects);
      }
      if (isElectronDaemonRefusal(error) || isLeaseFenced(error))
        throw daemonPipelineUnavailable('unreachable', effects);
      throw cancelAnswerOf(error);
    }
  }
}

function unlessAborted<T>(
  pending: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return pending;
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(canopyCancelledError());
    void pending
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

const LEASE_FENCED: ReadonlySet<string> = new Set(
  Object.values(DAEMON_LEASE_FENCED_MESSAGES),
);

function isLeaseFenced(error: unknown): boolean {
  return (
    error instanceof CanopyClientError &&
    error.payload.code === undefined &&
    LEASE_FENCED.has(error.payload.message)
  );
}

function isLeaseRequired(error: unknown): boolean {
  return (
    error instanceof CanopyClientError &&
    error.payload.kind === 'not_found' &&
    error.payload.message === DAEMON_LEASE_REQUIRED_MESSAGE
  );
}

function cancelAnswerOf(error: unknown): unknown {
  const code = clientErrorCode(error);
  if (code === 'worker.pipeline.drainTimedOut')
    return new PipelineDrainTimeoutError();
  if (code === 'worker.pipeline.executionNotFound')
    return pipelineExecutionNotFoundError();
  return answerOf(error);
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

export function isExecutedElsewhere(state: ExecutionState): boolean {
  return (
    (state.status === 'running' || state.status === 'pending') &&
    isLiveOtherProcess(state.owner_pid)
  );
}

function resumedRunLifecycle(executionId: string): ExecutionLifecycleHooks {
  const release = getExecutionAccounting().keepAwake('pipeline', executionId);
  return {
    onExecutionSettled: (state): void => {
      release();
      reportPipelinePersistFailure(state);
    },
  };
}

export async function followSurvivingDaemonRuns(
  executionIds: readonly string[],
  executionsDir: string,
): Promise<void> {
  const daemonServes = isDaemonPipelinePlatformEligible(hostPlatform());
  const surviving: ExecutionState[] = [];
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
    surviving.push(state);
  }
  const depth = (state: ExecutionState): number =>
    state.parent_execution_id === undefined ? 0 : (state.nesting_depth ?? 1);
  surviving.sort((left, right) => depth(left) - depth(right));
  for (const state of surviving)
    await followResumedDaemonRun(state, executionsDir, daemonServes);
}

async function followResumedDaemonRun(
  state: ExecutionState,
  executionsDir: string,
  daemonServes: boolean,
  extra: Pick<
    DaemonPipelineExecutionHandleOptions,
    'ownerBound' | 'hostSteps' | 'detachOwner' | 'commitHooks'
  > = {},
  join: {
    readonly attach: boolean;
    readonly observers?: Pick<ExecutionOptions, 'onEvent' | 'onStepOutput'>;
  } = { attach: false },
): Promise<void> {
  const { attach, observers } = join;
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
  if (observers) handle.addObservers(observers);
  if (attach) {
    dispatch.followExecutionHandle(handle);
  }
  handle.follow({ resumed: true, drain: attach });
}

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
  holdDaemonForAppRun: typeof holdDaemonForAppRun;
}

export interface PipelineDaemonRoute {
  load(): Promise<PipelineDaemonRouteGateway | null>;
}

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
    holdDaemonForAppRun,
  };
}
