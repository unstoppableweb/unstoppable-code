import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { createServer } from 'node:net';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  promises as fsPromises,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { text as readText } from 'node:stream/consumers';
import { inspect } from 'node:util';
import log from 'electron-log/main.js';
import { CanopyClientError } from '@canopy/core-client';
import { createFilesystemScopeResolver } from '@canopy/core-runtime/node';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import { createPlanEngine } from '@canopy/core-runtime/node/plans';
import {
  executionSecretFingerprints,
  refusingExecutionSecretSource,
} from '@canopy/core-runtime/node/execution-secrets';
import {
  pipelineExecutionNotFoundError,
  pipelineOwnerUnavailableError,
  pipelinePackageRefusedError,
  pipelineServiceLoginRefusedError,
} from '@canopy/core-runtime/node/pipeline';
import {
  createPipelineHostModule,
  type PipelineHostModule,
} from '@canopy/core-runtime/node/pipeline/host';
import { DESKTOP_DISPATCH_TAG_PRINCIPAL } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import {
  canopyCancelledError,
  DAEMON_LEASE_FENCED_MESSAGES,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';
import { PIPELINE_CHANNELS } from '@canopy/desktop-shared/constants/ipc-channels';
import { createDefaultEnvironmentConfig } from '@canopy/desktop-shared/lib/user-environment';
import {
  computePipelinePackageDigestSync,
  hashPipelinePackageYaml,
  installPipelinePackageAtomically,
} from '@canopy/desktop-shared/node';
import { backgroundExecutionDeniedMessage } from '@canopy/desktop-shared/node/background-execution-context';
import {
  IPC_CHANNELS,
  initClaudeModels,
  initCodexModels,
} from '@canopy/desktop-shared/types';
import { toCopilotModelId } from '@canopy/execution-engine/lib/copilot-models';
import { initCopilotModels } from '@canopy/execution-engine/model-catalog';
import { brandEnvName } from '@canopy/execution-engine/brand/env';
import { createDaemonHostStepPort } from '@canopy/execution-engine/node/pipelines/daemon-host/host-steps';
import type { ResolvePipelineTargetResult } from '@canopy/execution-engine/node/pipelines/executor/types';
import * as aliasPreferences from '@canopy/execution-engine/node/pipelines/executor/model-alias-preferences';
import { childPipelineAuthorization } from '@canopy/execution-engine/node/pipelines/executor/child-pipeline-resolver';
import * as executionStore from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import { MAX_NESTED_STEP_DEPTH } from '@canopy/execution-engine/node/pipelines/executor/nesting-limit';
import {
  nestedChildRefusedMessage,
  reachedStepAdmissionFor,
  reachedStepRefusedMessage,
} from '@canopy/execution-engine/node/pipelines/daemon-host/runtime-actions';
import { createOwnerChildren } from '@canopy/execution-engine/node/pipelines/daemon-host/owner-children';
import { savedRunStaysInside } from '@canopy/execution-engine/node/pipelines/daemon-host/saved-run-paths';
import { createPipelineLaunchSecrets } from '@canopy/execution-engine/node/pipelines/executor/launch-secrets';
import { getEnvironmentConfigFilePath } from '@canopy/execution-engine/canopy-paths';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '@canopy/execution-engine/lib/canopy-injected-tools';
import { toOpenCodeModelId } from '@canopy/execution-engine/lib/opencode-models';
import { redactStructuredValue } from '@canopy/execution-engine/lib/redaction';
import { DisplacedClaudeLaunchRefusedError } from '@canopy/execution-engine/node/lib/displaced-claude-launch';
import { runSecretRedactionValues } from '@canopy/core-runtime/node/jira/run-secrets';
import { resolveActionRuntime } from '@canopy/execution-engine/node/pipelines/action-resolver';
import { servePipelineHost } from '@canopy/execution-engine/node/pipelines/daemon-host/server';
import * as pipelineExecutor from '@canopy/execution-engine/node/pipelines/executor/pipeline-executor';
import type {
  ExecutionHandle,
  ExecutionOptions,
  ExecutionRuntime,
  PipelineHostActionRequest,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import { buildPipelineHostIdempotencyKey } from '@canopy/execution-engine/pipelines/host-actions';
import { createMatrixPhysicalJobId } from '@canopy/pipeline-interop/matrix';
import { encodeJiraConnections } from '@canopy/protocol/canopy-core/core/integration/jira-connections-document';
import { toAntigravityModelId } from '@canopy/protocol/models';
import { runAntigravityPipelinePrompt } from '@canopy/desktop-shared/node/pipelines/antigravity-prompt-runner';
import { createAppTurnRunners } from '@canopy/execution-engine/node/pipelines/daemon-host/app-turns';
import { encodeAppTurnRecord } from '@canopy/execution-engine/node/pipelines/daemon-host/app-turn-text';
import { applyPortableHostRequest } from '@canopy/desktop-shared/node/pipelines/host-request-apply';
import { normalizePipeline } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import {
  CANOPY_PIPELINE_CONTROL_OPERATIONS,
  WORKER_PIPELINE_CONTROL_LAUNCH_REVISIONS,
  WORKER_PIPELINE_CONTROL_SCHEMA_REVISIONS,
  WORKER_PIPELINE_EXECUTION_START_SCHEMA_REVISIONS,
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  WORKER_PIPELINE_TURN_READ_MAX_CHARS,
  WorkerPipelineChildWorkflowQuestionSchema,
  isWorkerPipelineHostWithdrawal,
  WorkerPipelineHostRequestSchema,
  WorkerPipelineHostLaunchSchema,
  workerPipelineLaunchSchemaLimit,
  type CanopyCallerDescriptor,
  type WorkerPipelineChildWorkflowAnswer,
  type WorkerPipelineExecutionStartParams,
  type WorkerPipelineHostLaunch,
  type WorkerPipelineHostRequest,
  type WorkerPipelineHostResult,
} from '@canopy/protocol/canopy-core';
import type { PipelinePackageManifestV1 } from '@canopy/protocol/pipelines';
import {
  setUpDaemonStoreDefinitionRoute,
  type DaemonStoreDefinitionRoute,
} from '../../pipelines/__tests__/fixtures/daemon-store-definition-route';
import type * as DesktopRouteMock from '../../pipelines/__tests__/fixtures/daemon-store-desktop-route-mock';
import type * as BridgeWindow from '../../remote-control/host/bridge-window';
import { useFakeSplitLockKeys } from '../split-lock-key-fixture';
import { waitForExecution } from './executions';
import {
  forkGoldenUtilityProcess,
  invokeIpc,
  invokeIpcFromSender,
  registerGoldenIpcHandler,
  type GoldenIpcHandler,
} from './harness';
import {
  cancelAsPipelineHost,
  createPipelineGoldenWorld,
  GOLDEN_WORKSPACE_ID,
  GOLDEN_WORKTREE_ID,
  keepPipelineStartsInProcess,
  type GoldenWorld,
} from './world';
import { registerPairedRunContinueSuite } from './paired-run-continue-suite';

const mockForkUtilityProcess = (): unknown => forkGoldenUtilityProcess();
jest.mock('../../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: GoldenIpcHandler): void =>
    registerGoldenIpcHandler(channel, handler),
}));
const WINDOW_SENDER = 1;
const REMOTE_CONTROL_SENDER = 2;
jest.mock('../../remote-control/host/bridge-window', () => {
  const actual = jest.requireActual<typeof BridgeWindow>(
    '../../remote-control/host/bridge-window',
  );
  return {
    ...actual,
    resolveRemoteBridgeSender: (sender: { id: number }): string | null =>
      sender.id === 2
        ? 'golden-controller'
        : actual.resolveRemoteBridgeSender(sender),
  };
});
jest.mock('../../lib/helper-process', () => ({
  forkHelperProcess: (): unknown => mockForkUtilityProcess(),
}));
jest.mock('../../lib/user-environment-store', () => ({
  readEnvironmentConfig: jest.fn(),
}));
jest.mock('../../lib/github-pat-env', () => ({
  readGitHubPatForExecution: jest.fn(),
}));
jest.mock('../../canopy-runtime/daemon-issue-tracker-read-route', () => ({
  readProjectIssueTrackerInEffect: jest.fn(() =>
    Promise.resolve({ kind: 'automatic' }),
  ),
}));
jest.mock('../../canopy-runtime/daemon-linear-token-route', () => ({
  readIssueTrackerCredentialPresenceOnDaemon: jest.fn(),
  readIssueTrackerCredentialForExecutionOnDaemon: jest.fn(),
}));
jest.mock('../../canopy-runtime/core-pipeline-definition-adapter', () =>
  jest
    .requireActual<typeof DesktopRouteMock>(
      '../../pipelines/__tests__/fixtures/daemon-store-desktop-route-mock',
    )
    .inProcessDefinitionAdapter(),
);
jest.mock('../../canopy-runtime/daemon-pipeline-definition-route', () =>
  jest
    .requireActual<typeof DesktopRouteMock>(
      '../../pipelines/__tests__/fixtures/daemon-store-desktop-route-mock',
    )
    .desktopRouteThroughDaemonStore(),
);
jest.mock('../../organization-capabilities/pipeline-gate', () => ({
  ...jest.requireActual<object>(
    '../../organization-capabilities/pipeline-gate',
  ),
  assertOrganizationPipelineAllowed: jest.fn(() => Promise.resolve()),
}));

import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import { stalledStartFailure } from '../../../../../core-daemon/src/__tests__/pipeline-stalled-start-fixture';
import { refuseForeignPipelineResumeChanges } from '../../../../../core-daemon/src/pipeline-resume-admission';
import * as agentModelRuntime from '../../agents/agent-model-runtime';
import { getExecutionAccounting } from '../../execution-accounting';
import {
  getPerformanceLimits,
  updatePerformanceLimits,
} from '../../lib/performance-limits';
import {
  releaseExecutionReservation,
  reserveExecution,
} from '../../pipelines/pipeline-execution-registry';
import * as workOwner from '../../agents/work-owner';
import * as modelGateway from '../../lib/model-gateway-state';
import * as modelPolicy from '../../lib/model-policy-state';
import {
  PipelineOwnerRunContext,
  type PipelineOwnerRunScope,
} from '../../pipelines/pipeline-owner-requests';
import {
  PIPELINE_OWNER_EARLIER_TURN_WAIT_MS,
  PipelineOwnerTurns,
} from '../../pipelines/pipeline-owner-turns';
import * as cursorRunner from '../../pipelines/cursor-prompt-runner';
import * as hostPublishReview from '../../pipelines/host-publish-review';
import {
  createDesktopPipelineLedgerPort,
  openPipelineLedgerCodexTools,
} from '../../pipelines/pipeline-ledger';
import * as ownerPolicy from '../../pipelines/pipeline-owner-policy';
import * as ledgerTools from '../../canopy-tools/ledger-tools-runtime';
import * as planWriters from '../../canopy-runtime/plan-host-writers';
import { getFeatureFlagService } from '../../feature-flags';
import * as precommitHook from '../../lib/worktree-precommit-failure-hook';
import * as plansService from '../../services/plans-service';
import {
  createPipelineOwnerClient,
  PIPELINE_OWNER_DEADLINE_MS,
  PIPELINE_OWNER_NOT_ANSWERING,
} from '@canopy/execution-engine/node/pipelines/daemon-host/owner-client';
import { createPipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline/execution/owner-channel';
import {
  createDaemonPipelineOwnerPorts,
  createDaemonPipelinePlanPorts,
  createDaemonPrecommitReporter,
} from '@canopy/execution-engine/node/pipelines/daemon-host/owner-ports';
import { createCoreOperationAdapter } from '../../../__tests__/local-core-operation-adapter';
import type { CoreOperationAdapter } from '../../canopy-runtime/core-operation-adapter';
import { DaemonSelfCustodyHelperError } from '../../canopy-runtime/daemon-agent-custody';
import { readProjectIssueTrackerInEffect } from '../../canopy-runtime/daemon-issue-tracker-read-route';
import {
  readIssueTrackerCredentialPresenceOnDaemon,
  readIssueTrackerCredentialForExecutionOnDaemon,
} from '../../canopy-runtime/daemon-linear-token-route';
import { setDaemonChatWorkSourceForTests } from '../../canopy-runtime/daemon-chat-work';
import { otherAppCopyRunsWorkflows } from '../../canopy-runtime/daemon-owner-refusal';
import * as desktopInstrumentation from '@canopy/desktop-instrumentation/node';
import { DESKTOP_OPERATIONS } from '@canopy/desktop-instrumentation/operations';
import * as routeTelemetry from '../../canopy-runtime/daemon-route-telemetry';
import * as daemonScopeResolver from '../../canopy-runtime/daemon-scope-resolver';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../../canopy-runtime/desktop-runtime';
import { setDesktopCanopyRuntime } from '../../canopy-runtime/desktop-runtime-access';
import * as daemonAccess from '../../canopy-runtime/electron-daemon-access';
import * as daemonConnection from '../../canopy-runtime/electron-daemon-connection';
import {
  createElectronDaemonConnectionService,
  electronDaemonRefusal,
  markUnreachable,
} from '../../canopy-runtime/electron-daemon-connection';
import type { ElectronDaemonClient } from '../../canopy-runtime/electron-daemon-host';
import { getElectronDaemonHealth } from '../../canopy-runtime/electron-daemon-health';
import * as daemonOwner from '../../canopy-runtime/electron-daemon-owner';
import { createWorkerPipelineAdapter } from '../../canopy-runtime/worker-pipeline-adapter';
import { preservesLegacyErrorText } from '../../ipc/legacy-error-text-contracts';
import { buildPipelineSecretBindings } from '../../execution-secrets/bindings';
import { resetDesktopExecutionSecretsForTests } from '../../execution-secrets/owner';
import * as errorPolicy from '../../ipc/app-error-policy';
import { toIpcRejection } from '../../ipc/app-error-rejection';
import { registerGitHubHandlers } from '../../ipc/github';
import { getLedgerPipelineAgentOwners } from '@canopy/core-runtime/node/ledger/pipeline-agent-owners';
import * as claudeWorkers from '../../lib/claude-tui-workers';
import * as commitModels from '../../lib/commit-generation-model-candidates';
import * as commitMessages from '../../lib/daemon-commit-messages-route';
import * as splitWorkflow from '../../lib/daemon-split-workflow-route';
import { readGitHubPatForExecution } from '../../lib/github-pat-env';
import * as githubPoller from '../../lib/github-poller';
import * as nodeRuntime from '../../lib/node-runtime';
import {
  getCoworkWorkspaceRootDir,
  getPipelinePackagesDir,
} from '../../lib/paths';
import * as splitPlanner from '../../lib/pr-split-planner';
import * as preferences from '../../lib/preferences-store';
import * as userEnvironment from '../../lib/user-environment-runtime';
import { readEnvironmentConfig } from '../../lib/user-environment-store';
import {
  getWorkspaceType,
  listRegisteredWorkspaceIds,
  registerWorkspaceExternalPaths,
  registerWorkspaceTypes,
} from '../../lib/workspace-registry';
import { isWorkspaceTargetRuntimeStartReserved } from '../../lib/workspace-target-exclusion';
import * as baseBranches from '../../lib/worktree-base-branches';
import * as worktrees from '../../lib/worktree-service';
import { freshPinModelRegistrySnapshot } from '../../models/fresh-pin-harness';
import * as helperOwner from '../../ollama/helper-invocation';
import { assertOrganizationPipelineAllowed } from '../../organization-capabilities/pipeline-gate';
import * as sharedWorkflows from '../../pipelines/canopy-server-client';
import * as definitionOwner from '../../pipelines/daemon-definition-owner-requests';
import { hasDaemonCommitHooksPending } from '../../pipelines/daemon-pipeline-commit-hooks';
import {
  DAEMON_NO_APP_RUN_APP_ONLY_MESSAGE,
  DAEMON_NO_APP_RUN_LOST_MESSAGE,
  DAEMON_PIPELINE_CONTROL_REFUSED_MESSAGE,
  DaemonPipelineExecutionHandle,
  getDaemonPipelineExecutionHandle,
} from '../../pipelines/daemon-pipeline-execution';
import {
  copyDaemonLaunchCatalog,
  readDaemonLaunchListsAppTurns,
  readDaemonLaunchStrictMcp,
  recordDaemonLaunchCatalog,
} from '../../pipelines/daemon-pipeline-launch-catalog';
import * as modelOwner from '../../pipelines/daemon-pipeline-model-owner';
import * as pipelineOwner from '../../pipelines/daemon-pipeline-owner';
import { PipelineOwnerChildren } from '../../pipelines/pipeline-owner-children';
import * as pluginResolver from '../../plugins/plugin-resolver';
import * as mcpProxy from '../../mcp/http-proxy-service';
import * as codexRuntime from '../../codex/runtime-service';
import { CodexCapabilityStore } from '@canopy/execution-engine/node/codex-runtime';
import { emptyCursorCapabilityProjection } from '@canopy/desktop-shared/lib/cursor-capabilities';
import { unionStoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import * as ownerClaim from '../../pipelines/daemon-pipeline-owner-claim';
import * as daemonRoute from '../../pipelines/daemon-pipeline-route';
import * as daemonRouteContext from '../../pipelines/daemon-pipeline-route-context';
import * as relaunches from '../../pipelines/daemon-pipeline-relaunch';
import {
  daemonAppTurnsTarget,
  daemonChildWorkflowsTarget,
  DAEMON_WORKER_CONTROL_CHILD_WORKFLOWS_MESSAGE,
  DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
  DAEMON_WORKER_CONTROL_SHARED_RETRY_MESSAGE,
  DaemonWorkerControlRefusedError,
} from '../../pipelines/daemon-pipeline-worker-control';
import { createElectronExecutionRuntime } from '../../pipelines/execution-runtime';
import { unmovedAttachments } from '../../pipelines/host-send-agent-message';
import * as instrumentation from '../../pipelines/instrumentation';
import {
  PIPELINE_CONTROL_UNCONFIRMED_MESSAGE,
  PipelineControlUnconfirmedError,
} from '../../pipelines/pipeline-control-unconfirmed';
import * as executionRegistry from '../../pipelines/pipeline-execution-registry';
import {
  cancelMatrixVariantFromMain,
  cancelPipelineExecutionFromMain,
  registerExecutionHandlers,
  rerunPipelineExecutionFromMain,
  retryMatrixJobFromMain,
  retryPipelineExecutionFromMain,
  startPipelineExecutionFromMain,
} from '../../pipelines/pipeline-handlers';
import * as resumeService from '../../pipelines/pipeline-resume-service';
import {
  checkpointPipelinesThroughLocalWorker,
  controlPipelineThroughLocalWorker,
  drainPipelineThroughLocalWorker,
  startPipelineThroughLocalWorker,
  type PipelineControlBrings,
} from '../../pipelines/pipeline-worker-dispatch';
import * as host from '../../pipelines/pipeline-worker-host';
import { shutdownPipelineProcessHost } from '../../pipelines/process-host-runner';
import {
  PIPELINE_REFUSED_RETRY_DELAY_MS,
  PipelineTransientRetries,
} from '../../pipelines/transient-error-retry-scheduler';
import { saveUnsentPipelineCancel } from '../../pipelines/unsent-pipeline-cancels';
import {
  getResourceMonitorService,
  ResourceGuardError,
} from '../../resource-monitor';
import * as backgroundContext from '../../services/background-execution-context';
import * as splitLock from '../../services/split-lock-service';
import { clearSplitPrRuntimeProjection } from '../../services/split-pr-runtime-projection';

jest.setTimeout(120_000);

const { getActiveExecutionHandle } = executionRegistry;
const { buildDaemonPipelineRelaunch, buildSavedRunLaunch } = relaunches;

type StartOptions = Parameters<
  typeof startPipelineExecutionFromMain
>[0]['options'];
type StartResult = Awaited<ReturnType<typeof startPipelineExecutionFromMain>>;
type LaunchOptions = Parameters<
  typeof daemonRoute.buildDaemonPipelineLaunch
>[1];
type Step = Readonly<Record<string, unknown>>;
type Steps = readonly Step[];
type OwnerAnswer = Awaited<ReturnType<PipelineOwnerRunContext['apply']>>;
type Turn = Parameters<
  NonNullable<ExecutionRuntime['cursorPromptRunner']>['runCursorPrompt']
>[0];
type TurnResult = Awaited<
  ReturnType<
    NonNullable<ExecutionRuntime['cursorPromptRunner']>['runCursorPrompt']
  >
>;

const canaries = [
  'secret-canary-env-7f3a',
  'secret-canary-pat-91c2',
  'secret-canary-linear-cd44',
  'secret-canary-env-new-88f0',
];
const UNAVAILABLE = 'The background service is unavailable. Try again.';
const NO_TSX = 'Bundled Node/TSX runtime is unavailable';
const linearName = brandEnvName('LINEAR_API_KEY');
const logs: unknown[][] = [];
const everyLog = (): string =>
  inspect(logs, { depth: null, maxArrayLength: null, maxStringLength: null });
const starts: WorkerPipelineExecutionStartParams[] = [];
const config = createDefaultEnvironmentConfig('2026-11-05T00:00:00.000Z');
const secret = { key: 'SECRET_KEY', value: canaries[0], secret: true };
const send = jest.fn<
  ReturnType<typeof daemonRoute.controlPipelineInDaemon>,
  Parameters<typeof daemonRoute.controlPipelineInDaemon>
>();
const inDaemon = jest.fn<
  ReturnType<typeof daemonRoute.startPipelineInDaemon>,
  Parameters<typeof daemonRoute.startPipelineInDaemon>
>();
const cleanups: (() => void)[] = [];
let world: GoldenWorld;
let definitions: DaemonStoreDefinitionRoute;
let runtime: DesktopCanopyDispatcher;
let operations: CoreOperationAdapter;
let executionsDir: string;
let tsxRuntime: Awaited<ReturnType<typeof nodeRuntime.getDesktopNodeRuntime>>;
let nodeLookup: jest.SpiedFunction<typeof nodeRuntime.getDesktopNodeRuntime>;
let ownerPossible: jest.SpiedFunction<
  typeof daemonOwner.isDaemonPipelineOwnerPossible
>;
let latched: jest.SpyInstance<boolean, []>;
let holdDaemon: jest.SpiedFunction<typeof ownerClaim.holdDaemonForAppRun>;

function swap<T extends { mockRestore(): void }>(spy: T): T {
  cleanups.push(() => spy.mockRestore());
  return spy;
}
function partial<T>(parts: unknown): T;
function partial(parts: unknown): unknown {
  return parts;
}
const unexpectedAsk = (what: string): never => {
  throw new Error(`Unexpected ${what}`);
};
const withoutDeadline = <T extends { deadlineMs?: number }>(step: T): T => {
  const kept = { ...step };
  Reflect.deleteProperty(kept, 'deadlineMs');
  return kept;
};
const applyTo = (
  app: PipelineOwnerRunContext,
  request: WorkerPipelineHostRequest['request'],
  step: Partial<WorkerPipelineHostRequest> = {},
): Promise<OwnerAnswer> =>
  app.apply(
    WorkerPipelineHostRequestSchema.parse({
      requestId: `owner:${randomUUID()}`,
      executionId: 'owner-run',
      jobId: 'run',
      stepId: 'invoke',
      childExecutionId: null,
      attempt: 0,
      iteration: 1,
      owner: 'personal',
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      request,
      ...step,
    }),
    new AbortController().signal,
  );
const answered = (text: string, transcript = ''): TurnResult => ({
  status: 'success',
  sessionId: 'session-1',
  rawText: text,
  transcript,
  usage: {},
});
const rows = <Row>(list: readonly Row[]): readonly Row[] => list;
const anyString: unknown = expect.any(String);
const anyObject: unknown = expect.any(Object);
const textWith = (text: string): unknown => expect.stringContaining(text);
const pause = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));
async function eventually(assertion: () => void): Promise<void> {
  for (let left = 250; ; left -= 1)
    try {
      return assertion();
    } catch (error) {
      if (left === 0) throw error;
      await pause(20);
    }
}
const outcome = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => 'done',
    (error: unknown) =>
      error instanceof Error ? error.message : String(error),
  );

function undoAll(): void {
  for (const undo of cleanups.splice(0).reverse()) undo();
}

function compose(): void {
  operations = createCoreOperationAdapter({
    ledgerPath: (): string => join(world.root, 'ledger', 'operations.sqlite'),
  });
  const adapter = createWorkerPipelineAdapter();
  const start = adapter.instructions['worker.pipeline.execution.start'];
  adapter.instructions['worker.pipeline.execution.start'] = (
    params,
    context,
  ): ReturnType<typeof start> => {
    starts.push(params);
    return start(params, context);
  };
  runtime = createDesktopRuntime({
    operationAdapter: operations,
    workerPipelineAdapter: adapter,
  });
  setDesktopCanopyRuntime(runtime);
}
const recorded = async (): ReturnType<typeof operations.service.list> =>
  operations.service.list({ kinds: ['core.pipeline.run'], limit: 500 });
const recordOf = async (
  id: string,
): Promise<Awaited<ReturnType<typeof recorded>>['items'][number]> => {
  const found = (await recorded()).items.find(
    (item) => item.scope.executionId === id,
  );
  if (!found) throw new Error('Missing pipeline operation');
  return found;
};

function expectNoSecretStored(): void {
  for (const dir of [join(world.root, 'ledger'), executionsDir])
    for (const entry of readdirSync(dir, {
      withFileTypes: true,
      recursive: true,
    })) {
      if (!entry.isFile()) continue;
      const bytes = readFileSync(join(entry.parentPath, entry.name));
      for (const canary of canaries) expect(bytes.includes(canary)).toBe(false);
    }
  const logged = everyLog();
  for (const canary of canaries) expect(logged).not.toContain(canary);
}

const workflow = (jobs: object, on: unknown = 'dispatch'): string =>
  JSON.stringify({ name: 'Golden workflow', on, jobs });
const child = (steps: Steps, defaults?: object): string =>
  workflow({ run: { steps, ...(defaults && { defaults }) } }, 'workflow');
const invoke = (source: string): Step => ({
  id: 'invoke',
  uses: 'builtin/run-pipeline',
  with: { pipeline_yaml: source },
});
const printSecrets = `printf '%s\\n' "$SECRET_KEY" "$${linearName}" "$GH_TOKEN"`;
const writesSecrets = (id: string, target: string): Step => ({
  id,
  run: `${printSecrets} > "$${target}"\n${printSecrets}\n`,
});
const plain = workflow({
  run: { steps: [writesSecrets('before', 'OBSERVED')] },
});
const scoped = (scope: string): string =>
  JSON.stringify({ ...parsePipelineText(plain), scope: [scope] });
const asks: Steps = [
  {
    id: 'ask',
    run: `echo 'CANOPY_INPUT_REQUEST={"title":"Approve","fields":[{"key":"approved","label":"Approved","type":"boolean","required":true}]}' >> "$CANOPY_OUTPUT"
echo 'CANOPY_PAUSE=true' >> "$CANOPY_OUTPUT"
`,
  },
];
const pausing = (later: Steps = [], on?: object): string =>
  workflow(
    {
      run: {
        steps: [
          writesSecrets('before', 'OBSERVED'),
          ...asks,
          writesSecrets('after', 'AFTER'),
          ...later.map((step, at) => ({ id: `later_${at}`, ...step })),
        ],
      },
    },
    on,
  );
const observed = (name: string): string => join(world.root, `${name}.env`);
const readObserved = (name: string): string[] =>
  readFileSync(observed(name), 'utf8').trim().split('\n');
const inWorktree = (): Partial<StartOptions> => ({
  cwd: world.worktreePath,
  scope: 'worktree',
  projectId: GOLDEN_WORKSPACE_ID,
  worktreeId: GOLDEN_WORKTREE_ID,
  target: {
    scope: 'worktree',
    workspace_id: GOLDEN_WORKSPACE_ID,
    worktree_id: GOLDEN_WORKTREE_ID,
    path: world.worktreePath,
    created: false,
  },
});
async function start(
  name: string,
  source = plain,
  extra: Partial<StartOptions> = {},
  place = inWorktree(),
): Promise<StartResult> {
  return startPipelineExecutionFromMain({
    pipeline: parsePipelineText(source),
    options: {
      pipelineId: await world.saveUserPipeline(source, name),
      env: { OBSERVED: observed(name), AFTER: observed(`${name}-after`) },
      ...place,
      ...extra,
    },
    getWindow: () => null,
  });
}
async function run(
  name: string,
  source = plain,
  status: ExecutionState['status'] = 'success',
): Promise<ExecutionState> {
  const result = await start(name, source);
  if (!result.success) throw new Error(result.error);
  const state = await waitForExecution(executionsDir, result.data.id, [status]);
  await getActiveExecutionHandle(state.id)?.waitForCompletion();
  return state;
}
const pausedRun = (name: string, later?: Steps): Promise<ExecutionState> =>
  run(name, pausing(later), 'paused');

const fileOf = (id: string): string => join(executionsDir, `${id}.json`);
function change(id: string, fields: object): Buffer {
  const state = partial<object>(JSON.parse(readFileSync(fileOf(id), 'utf8')));
  writeFileSync(fileOf(id), JSON.stringify({ ...state, ...fields }));
  return readFileSync(fileOf(id));
}
const copyRun = (from: string, to: string, fields: object = {}): Buffer => {
  writeFileSync(
    fileOf(to),
    readFileSync(fileOf(from), 'utf8').replaceAll(from, to),
  );
  return change(to, fields);
};
async function storedRun(id: string): Promise<ExecutionState> {
  const state = await host.readStoredPipelineExecution(id);
  if (!state) throw new Error('Missing stored run');
  return state;
}
async function nest(
  parentId: string,
  stepId: string,
  childId: string,
): Promise<void> {
  change(childId, { parent_execution_id: parentId });
  const { jobs } = await storedRun(parentId);
  const job = jobs.run;
  const step = { ...job?.steps[stepId], child_execution_id: childId };
  change(parentId, {
    jobs: { run: { ...job, steps: { ...job?.steps, [stepId]: step } } },
  });
}
const plainMark = { ownerBound: false, modelSteps: false, commitHooks: false };
function mark(id: string, flags: object | string = {}): void {
  const path = join(executionsDir, id, 'host', 'daemon-run.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    typeof flags === 'string'
      ? flags
      : `${JSON.stringify({ version: 1, ...plainMark, ...flags })}\n`,
  );
}
const readMark = (
  id: string,
): ReturnType<typeof daemonRoute.readDaemonRunMark> =>
  daemonRoute.readDaemonRunMark(executionsDir, id);
function action(
  name: string,
  runs: object,
  extra: object = {},
  repo?: string,
): Step {
  const dir = join(repo ?? world.worktreePath, '.canopy', 'actions', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'action.yml'),
    JSON.stringify({ name, description: name, runs, ...extra }),
  );
  return {
    id: `uses_${name.replaceAll('-', '_')}`,
    uses: `project/${name}`,
  };
}
const composite = (name: string, steps: Steps): Step =>
  action(name, { using: 'composite', steps });

function route(
  overrides: Partial<
    Awaited<ReturnType<typeof daemonRouteContext.resolvePipelineDaemonRoute>>
  >,
): void {
  jest
    .mocked(daemonRouteContext.resolvePipelineDaemonRoute)
    .mockResolvedValue({ ...daemonRoute, ...overrides });
}
const unavailable = (reason: string): { readonly payload: object } => ({
  payload: {
    code: daemonRoute.PIPELINE_DAEMON_UNAVAILABLE_CODE,
    details: { reason, effects: 'none' },
  },
});
function serveSharedWorkflow(id: string): void {
  swap(
    jest.spyOn(sharedWorkflows, 'getSharedPipeline').mockResolvedValue(
      partial({
        id,
        name: 'Shared fixture',
        owner: { type: 'user', id: 'acct-golden', name: 'Golden' },
        distributionMode: 'definition_only',
        rawPipeline: plain,
      }),
    ),
  );
}
async function prefer(setting: string, value: string): Promise<void> {
  const current = await preferences.readPreferencesFile();
  swap(
    jest
      .spyOn(preferences, 'readPreferencesFile')
      .mockResolvedValue({ ...current, [setting]: value }),
  );
}

type Registration = (lease: unknown, client: unknown) => void;
type SentCall = [
  string,
  { readonly executionId: string },
  {
    readonly execution?: {
      readonly pipelineLaunch?: Partial<WorkerPipelineHostLaunch>;
      readonly pipelineControl?: object;
    };
  },
];
type Reply = (
  name: string,
  params: { readonly executionId: string },
  attempt: number,
) => Promise<unknown>;
interface DaemonDouble {
  readonly session: unknown;
  readonly sent: SentCall[];
  readonly registrations: ReadonlyMap<string, Registration>;
  readonly waiting: Promise<void>;
  readonly followers: Set<(frame: unknown) => void>;
  onLeaseCheck: (checked: number) => void;
  leased(): boolean;
  sleep(): void;
  grant(): void;
  drop(again?: boolean): Promise<never>;
  restart(again?: boolean): Promise<never>;
  end(): void;
}
const refusedBy = (payload: {
  readonly kind: 'not_found' | 'unavailable' | 'conflict';
  readonly message: string;
  readonly code?: `worker.${string}.${string}`;
  readonly details?: Readonly<Record<string, string>>;
}): CanopyClientError =>
  new CanopyClientError({ ...payload, retry: { kind: 'never' } });

function daemon(
  reply: Reply,
  revisions: Readonly<Record<string, number>> = {
    ...WORKER_PIPELINE_EXECUTION_START_SCHEMA_REVISIONS,
    ...WORKER_PIPELINE_CONTROL_SCHEMA_REVISIONS,
  },
): DaemonDouble {
  const lifetime = new AbortController();
  const registrations = new Map<string, Registration>();
  const waiting = Promise.withResolvers<void>();
  const sent: SentCall[] = [];
  const followers = new Set<(frame: unknown) => void>();
  let connection = new AbortController();
  let leased = true;
  let checked = 0;
  let daemonEpoch = 'epoch-1';
  const connected = (): object => ({
    identity: { runtimeId: 'golden', daemonEpoch },
    signal: connection.signal,
    get manifest(): object {
      return { schemaRevisions: new Map(Object.entries(revisions)) };
    },
    instruction: (...args: SentCall): Promise<unknown> => {
      sent.push(args);
      return leased
        ? reply(args[0], args[1], sent.length)
        : Promise.reject(
            refusedBy({
              kind: 'not_found',
              message: DAEMON_LEASE_REQUIRED_MESSAGE,
            }),
          );
    },
    openStream: () =>
      Promise.resolve({
        onFrame: (report: (frame: unknown) => void) => followers.add(report),
        close: () => undefined,
      }),
  });
  let client = connected();
  const double: DaemonDouble = {
    sent,
    registrations,
    followers,
    waiting: waiting.promise,
    onLeaseCheck: () => undefined,
    leased: () => leased,
    sleep: () => {
      leased = false;
    },
    grant: () => {
      if (connection.signal.aborted) {
        connection = new AbortController();
        client = connected();
      }
      leased = true;
      for (const issue of Array.from(registrations.values())) issue({}, client);
    },
    drop: (again = true) => {
      leased = false;
      connection.abort();
      if (again) setTimeout(() => double.grant(), 50);
      return Promise.reject(new Error('The connection closed.'));
    },
    restart: (again) => {
      daemonEpoch = `epoch-${randomUUID()}`;
      return double.drop(again);
    },
    end: () => lifetime.abort(),
    session: {
      signal: lifetime.signal,
      get client(): unknown {
        if (connection.signal.aborted)
          throw markUnreachable(new Error('Down.'), 'connection_lost');
        return client;
      },
      lease: {
        get state(): string {
          double.onLeaseCheck((checked += 1));
          return leased ? 'active' : 'reconnecting';
        },
        register: (key: string, issue: Registration): (() => void) => {
          registrations.set(key, issue);
          if (leased) issue({}, client);
          waiting.resolve();
          return () => {
            registrations.delete(key);
          };
        },
      },
    },
  };
  return double;
}
function connect(
  own: DaemonDouble,
  options: {
    readonly owner?: DaemonDouble;
    readonly dataRoot?: string;
    readonly opened?: () => Promise<void>;
  } = {},
): void {
  swap(
    jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue(
      partial({
        get: async (caller: { clientInstanceId: string }): Promise<unknown> => {
          if (caller.clientInstanceId === 'electron-main:pipelines')
            await options.opened?.();
          return own.session;
        },
      }),
    ),
  );
  swap(
    jest
      .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: 'golden-authority',
        canonicalDataRoot: options.dataRoot ?? world.root,
      }),
  );
  swap(
    jest
      .spyOn(daemonOwner, 'getDaemonOwnerSession')
      .mockResolvedValue(partial((options.owner ?? own).session)),
  );
}

async function reuseGoldenWorktree(): Promise<void> {
  const { getWorktreeCliRecord: read } = worktrees;
  const { resolveEffectiveBaseBranchesForWorktree: resolveBranches } =
    baseBranches;
  const record = await read(GOLDEN_WORKSPACE_ID, GOLDEN_WORKTREE_ID);
  const { workspaceId: projectId, uuid: worktreeId, path: cwd } = record;
  const branches = await resolveBranches({ projectId, worktreeId, cwd });
  jest
    .spyOn(worktrees, 'getWorktreeCliRecord')
    .mockImplementation((project, tree) =>
      project === projectId && tree === worktreeId
        ? Promise.resolve(record)
        : read(project, tree),
    );
  jest
    .spyOn(baseBranches, 'resolveEffectiveBaseBranchesForWorktree')
    .mockImplementation((request) =>
      request.projectId === projectId &&
      request.worktreeId === worktreeId &&
      request.cwd === cwd
        ? Promise.resolve(branches)
        : resolveBranches(request),
    );
}

beforeAll(async () => {
  world = await createPipelineGoldenWorld();
  definitions = setUpDaemonStoreDefinitionRoute();
  process.env.CANOPY_BUNDLED_RESOURCES_DIR = join(
    process.cwd(),
    'packages/desktop-shared/resources',
  );
  mkdirSync(join(world.root, 'ledger'));
  for (const name of ['debug', 'info', 'warn', 'error', 'log'] as const)
    for (const target of [console, log])
      jest
        .spyOn(target, name)
        .mockImplementation((...args: unknown[]): void => {
          logs.push(args);
        });
  config.environments.push({
    id: 'secrets',
    name: 'Secrets',
    parentId: null,
    isDefault: false,
    uiMode: 'key-value',
    createdAt: '2026-11-05T00:00:00.000Z',
    updatedAt: '2026-11-05T00:00:00.000Z',
    variables: [secret],
  });
  config.globalRuntimes.pipeline = 'secrets';
  jest
    .mocked(readEnvironmentConfig)
    .mockImplementation(() =>
      Promise.resolve({ data: config, encryptionAvailable: true }),
    );
  jest.mocked(readGitHubPatForExecution).mockReturnValue(canaries[1]);
  jest
    .mocked(readIssueTrackerCredentialPresenceOnDaemon)
    .mockResolvedValue('stored');
  jest
    .mocked(readIssueTrackerCredentialForExecutionOnDaemon)
    .mockResolvedValue({
      status: 'ok',
      value: canaries[2],
    });
  initClaudeModels([
    { id: 'haiku', label: 'Haiku' },
    { id: 'sonnet', label: 'Sonnet' },
  ]);
  initCodexModels([{ id: 'gpt-5.5', label: 'GPT 5.5' }]);
  tsxRuntime = {
    nodeProcess: { command: process.execPath },
    tsxCli: join(world.root, 'tsx-cli.mjs'),
  };
  await backgroundContext.captureBackgroundExecutionContext();
  compose();
  executionsDir = createElectronExecutionRuntime().executionsDir;
  mkdirSync(executionsDir, { recursive: true });
  registerExecutionHandlers(() => null);
  await reuseGoldenWorktree();
});
afterAll(async () => {
  try {
    await shutdownPipelineProcessHost();
    await runtime.shutdown();
    expectNoSecretStored();
  } finally {
    initClaudeModels([]);
    initCodexModels([]);
    setDesktopCanopyRuntime(null);
    jest.restoreAllMocks();
    await definitions.tearDown();
    await world.dispose();
  }
});
useFakeSplitLockKeys();
beforeEach(async () => {
  await keepPipelineStartsInProcess();
  send.mockReset();
  inDaemon.mockReset();
  inDaemon.mockRejectedValue(
    daemonRoute.daemonPipelineUnavailable('unreachable'),
  );
  nodeLookup = swap(
    jest
      .spyOn(nodeRuntime, 'getDesktopNodeRuntime')
      .mockResolvedValue(tsxRuntime),
  );
  holdDaemon = swap(
    jest.spyOn(ownerClaim, 'holdDaemonForAppRun').mockResolvedValue(undefined),
  );
  ownerPossible = swap(
    jest
      .spyOn(daemonOwner, 'isDaemonPipelineOwnerPossible')
      .mockReturnValue(true),
  );
  latched = swap(
    jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false),
  );
  swap(
    jest
      .spyOn(getElectronDaemonHealth(), 'noteFallback')
      .mockImplementation(() => undefined),
  );
});
afterEach(undoAll);

describe('secrets of a pipeline run', () => {
  it('reach a step only through the launch that redeems them, recorded by fingerprint alone', async () => {
    const staged = swap(jest.spyOn(host, 'stagePipelineLaunch'));
    const { id } = await run('start');
    expect(readObserved('start')).toEqual([
      canaries[0],
      canaries[2],
      canaries[1],
    ]);
    expect(staged.mock.calls.at(-1)?.[1].options.secretEnv).toBeUndefined();
    const { secrets } = starts.at(-1) ?? {};
    expect(secrets).toHaveLength(3);
    const [delegation] = await runtime.localWorker.listDelegations(
      (await recordOf(id)).operationId,
    );
    expect(delegation?.secrets).toEqual(executionSecretFingerprints(secrets));
    expectNoSecretStored();
  });

  it('are read again when a run resumes after a restart, so a changed value is the one it gets', async () => {
    const state = await pausedRun('restart');
    await runtime.shutdown();
    resetDesktopExecutionSecretsForTests();
    secret.value = canaries[3] ?? '';
    compose();
    await resume(state);
    await waitForExecution(executionsDir, state.id, ['success']);
    expect(readObserved('restart-after')).toEqual([
      canaries[3],
      canaries[2],
      canaries[1],
    ]);
    expectNoSecretStored();
  });

  it('are refused to a control nobody staged them for, before anything runs', async () => {
    const { id } = await pausedRun('no-grant');
    const before = readFileSync(fileOf(id));
    const launch = jest.fn();
    const staged = host.stagePipelineControl('resume-no-grant', launch);
    const result = await runtime.pipelineRuns.control({
      control: {
        operation: 'worker.pipeline.execution.resume',
        params: {
          requestId: 'resume-no-grant',
          executionId: id,
          initiationSource: 'user',
          secrets: await buildPipelineSecretBindings({
            workspaceId: GOLDEN_WORKSPACE_ID,
          }),
        },
      },
      origin: { kind: 'client', sourceId: 'fixture' },
      owner: { kind: 'principal', id: 'fixture' },
    });
    staged.take();
    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'worker.executionSecret.notGranted' },
    });
    expect(launch).not.toHaveBeenCalled();
    expect(readFileSync(fileOf(id))).toEqual(before);
    for (const summary of await executionStore.listExecutionSummaries(
      executionsDir,
    ))
      if (summary.status === 'paused')
        change(summary.id, { status: 'cancelled' });
  });
});

type ResumeRequest = Parameters<
  typeof resumeService.resumePipelineExecutionFromMain
>[0];
const resume = (
  state: ExecutionState,
  extra: Partial<ResumeRequest> = {},
): Promise<unknown> =>
  resumeService.resumePipelineExecutionFromMain({
    executionId: state.id,
    initiationSource: 'user',
    getWindow: () => null,
    pauseResponses: state.pending_pauses.map((asked) => ({
      checkpoint_id: asked.id,
      job_id: asked.job_id,
      step_id: asked.step_id,
      answers: { approved: true },
    })),
    ...extra,
  });
const retry = (
  executionId: string,
  portalCommandId?: string,
): ReturnType<typeof retryPipelineExecutionFromMain> =>
  retryPipelineExecutionFromMain({
    executionId,
    getWindow: () => null,
    ...(portalCommandId !== undefined && { portalCommandId }),
  });
function matrixRun(
  name: string,
  target: readonly string[],
  { fail = false, later = [] }: { fail?: boolean; later?: Steps } = {},
): Promise<ExecutionState> {
  return run(
    name,
    workflow({
      check: {
        strategy: { matrix: { target } },
        steps: [
          {
            id: 'hold',
            run: fail
              ? 'exit 1'
              : `echo 'CANOPY_PAUSE=true' >> "$CANOPY_OUTPUT"`,
          },
        ],
      },
      after: {
        needs: ['check'],
        if: 'always()',
        steps: [{ id: 'mark', run: 'true' }, ...later],
      },
    }),
    fail ? 'failure' : 'paused',
  );
}
const variantOf = (state: ExecutionState): string =>
  state.job_groups.check?.variant_job_ids[0] ?? '';
const cancelVariant = (state: ExecutionState): Promise<ExecutionState> =>
  cancelMatrixVariantFromMain({
    request: {
      executionId: state.id,
      jobId: 'check',
      variantJobId: variantOf(state),
    },
    getWindow: () => null,
  });
const retryJob = (executionId: string): Promise<ExecutionState> =>
  retryMatrixJobFromMain({
    request: { executionId, jobId: 'check', mode: 'failed' },
    getWindow: () => null,
  });
const everyControl = [
  [
    'resume',
    false,
    (state): Promise<unknown> => resume(state, { pauseResponses: undefined }),
  ],
  ['retry', true, ({ id }): Promise<unknown> => retry(id)],
  [
    'start over',
    true,
    ({ id }): Promise<unknown> =>
      rerunPipelineExecutionFromMain({
        executionId: id,
        rerunExecutionId: `${id}-over`,
        getWindow: () => null,
      }),
  ],
  ['matrix job retry', true, ({ id }): Promise<ExecutionState> => retryJob(id)],
  ['matrix job cancel', false, cancelVariant],
] as const satisfies readonly (readonly [
  string,
  boolean,
  (state: ExecutionState) => Promise<unknown>,
])[];
const lockForSplit = (): Promise<void> =>
  splitLock.acquireSplitLock(GOLDEN_WORKSPACE_ID, GOLDEN_WORKTREE_ID);
const unlockSplit = (): void =>
  splitLock.releaseSplitLock(GOLDEN_WORKSPACE_ID, GOLDEN_WORKTREE_ID);
const isSplitLocked = (): boolean =>
  splitLock.isSplitLocked(GOLDEN_WORKSPACE_ID, GOLDEN_WORKTREE_ID);

it('tells each step of a run which project it belongs to', async () => {
  const project = observed('project-id');
  await run(
    'project',
    workflow({
      run: {
        steps: [
          { run: `printf %s "$${brandEnvName('PROJECT_ID')}" > '${project}'` },
        ],
      },
    }),
  );
  expect(readFileSync(project, 'utf8')).toBe(GOLDEN_WORKSPACE_ID);
});

it('tells each step of a run the issue tracker of its project, read again when the run is retried', async () => {
  const name = brandEnvName('ISSUE_TRACKER_IN_EFFECT');
  const inEffect = jest.mocked(readProjectIssueTrackerInEffect);
  const look = workflow({
    run: {
      steps: [
        {
          id: 'look',
          run: `printf '%s' "$${name}" > "$OBSERVED"; test "$${name}" != unreadable`,
        },
      ],
    },
  });
  const seen = (run: string): string => readFileSync(observed(run), 'utf8');
  inEffect.mockResolvedValueOnce({
    kind: 'provider',
    providerId: 'test-tracker',
    site: 'acme',
  });
  await run('tracker-chosen', look);
  expect(JSON.parse(seen('tracker-chosen'))).toEqual({
    providerId: 'test-tracker',
    site: 'acme',
  });
  expect(inEffect).toHaveBeenLastCalledWith(GOLDEN_WORKSPACE_ID, false);
  inEffect.mockResolvedValueOnce(null);
  const { id } = await run('tracker-retried', look, 'failure');
  expect(seen('tracker-retried')).toBe('unreadable');
  expect(await retry(id)).toMatchObject({ success: true });
  await waitForExecution(executionsDir, id, ['success']);
  expect(seen('tracker-retried')).toBe('');
});

registerPairedRunContinueSuite({
  startRun: async (name, source) => {
    const result = await start(name, source);
    if (!result.success) throw new Error(result.error);
    return result.data;
  },
  root: () => world.root,
  executionsDir: () => executionsDir,
});

describe('a run from a plan', () => {
  const planId = 'plan-of-the-run';
  const TEXT = '# Plan\n\nThe text of the person.\n';
  const WRITTEN = '# Plan\n\nThe text of the run.\n';
  const scope = {
    projectId: GOLDEN_WORKSPACE_ID,
    worktreeId: GOLDEN_WORKTREE_ID,
  };
  const dismissed = (at: string): object => ({
    planId,
    reviewStatus: 'dismissed',
    dismissedAt: `2026-12-26T${at}:00.000Z`,
  });
  type Update = Parameters<
    typeof planWriters.pipelineRuntimePlanPersistence.updateTrackedPlan
  >[0];
  let store: ReturnType<typeof createPlanEngine>;
  let writes: object[];
  const update = async (request: Update): Promise<void> => {
    const { content, source, reviewStatus, dismissedAt } = request;
    writes.push({
      ...(content !== undefined && { content }),
      ...(source !== undefined && { source }),
      ...(reviewStatus !== undefined && { reviewStatus }),
      ...(dismissedAt !== undefined && { dismissedAt }),
    });
    await store.update(request);
  };
  beforeEach(async () => {
    writes = [];
    const file = join(world.root, `plans-${randomUUID()}.json`);
    store = createPlanEngine({ statePath: () => file });
    await store.create({
      ...scope,
      id: planId,
      source: 'claude',
      content: TEXT,
    });
    await store.update({ ...scope, ...partial(dismissed('09:00')) });
    swap(
      jest
        .spyOn(plansService, 'readTrackedPlanData')
        .mockImplementation(async () =>
          partial(await store.get(scope, planId)),
        ),
    );
    swap(
      jest
        .spyOn(planWriters.pipelineRuntimePlanPersistence, 'updateTrackedPlan')
        .mockImplementation(async (request) => {
          await update(request);
          return partial(await store.get(scope, planId));
        }),
    );
  });
  const approvals = (): object[] =>
    writes.filter(
      (write) => 'reviewStatus' in write && write.reviewStatus === 'approved',
    );
  async function runPlan(
    name: string,
    step: string,
    status: ExecutionState['status'] = 'success',
    file?: string,
  ): Promise<ExecutionState> {
    const result = await start(
      name,
      workflow(
        { run: { steps: [{ id: 'work', run: step }] } },
        { plan_ready: {} },
      ),
      {
        planId,
        eventName: 'plan_ready',
        eventData: { plan_ready: { plan_text: TEXT, plan_path: file } },
      },
    );
    if (!result.success) throw new Error(result.error);
    const { id } = result.data;
    if (status === 'cancelled') await getActiveExecutionHandle(id)?.cancel();
    const ended = await waitForExecution(executionsDir, id, [status]);
    await getActiveExecutionHandle(id)?.waitForCompletion();
    return ended;
  }

  it('is approved by its start alone, however the run ends, and by its end only for a text the run wrote', async () => {
    for (const [step, status] of [
      ['exit 1', 'failure'],
      ['sleep 60', 'cancelled'],
      ['echo done', 'success'],
    ] as const) {
      writes = [];
      await runPlan(`plan-${status}`, step, status);
      expect(approvals()).toEqual([
        { reviewStatus: 'approved', dismissedAt: null },
      ]);
    }
    const file = join(world.worktreePath, 'plan-of-the-run.md');
    writeFileSync(file, TEXT);
    cleanups.push(() => rmSync(file));
    writes = [];
    await runPlan(
      'plan-written',
      `printf 'Of the run.' > '${file}'`,
      'success',
      file,
    );
    expect(approvals()).toMatchObject([
      {},
      { source: 'pipeline', reviewStatus: 'approved', dismissedAt: null },
    ]);
  });

  it('keeps the links of both runs and the mark of the person when it is started over and writes no text', async () => {
    ownerPossible.mockReturnValue(false);
    const { id } = await runPlan('plan-over', 'echo done');
    const before = await store.update({
      ...scope,
      ...partial<{ planId: string }>(dismissed('10:00')),
    });
    expect(before).toMatchObject({
      reviewStatus: 'dismissed',
      linkedExecutionIds: [id],
    });
    const over = `${id}-over`;
    expect(
      await rerunPipelineExecutionFromMain({
        executionId: id,
        rerunExecutionId: over,
        getWindow: () => null,
      }),
    ).toMatchObject({ success: true });
    await waitForExecution(executionsDir, over, ['success']);
    await getActiveExecutionHandle(over)?.waitForCompletion();
    const after = await store.get(scope, planId);
    expect(after).toEqual({
      ...before,
      updatedAt: after?.updatedAt,
      linkedExecutionIds: [id, over],
    });
  });

  it('in the daemon approves at its end only a text the run wrote, and keeps a status the person set meanwhile', async () => {
    const executionId = 'plan-in-daemon';
    const app = new PipelineOwnerRunContext(
      {
        executionId,
        scope: (): PipelineOwnerRunScope => ({
          ...scope,
          folder: world.worktreePath,
          planId,
        }),
        secretValues: [],
      },
      undefined,
      {
        createTrackedPlan: (): Promise<{ id: string }> =>
          Promise.resolve({ id: 'plan-it-made' }),
        updateTrackedPlan: update,
      },
    );
    const plans = createDaemonPipelinePlanPorts(
      {
        request: (body, step) => applyTo(app, body, withoutDeadline(step)),
      },
      { executionId, owner: 'personal' },
    );
    await plans.updatePlan({ planId, approve: false, starting: true });
    const byPerson = await store.update({
      ...scope,
      ...partial<{ planId: string }>(dismissed('11:00')),
    });
    writes = [];
    await plans.updatePlan({ planId, approve: true });
    const made = await plans.createPlan({ content: TEXT });
    await plans.updatePlan({ planId: made?.id ?? '', approve: true });
    expect(writes).toEqual([{}, {}]);
    const after = await store.get(scope, planId);
    expect(after).toEqual({ ...byPerson, updatedAt: after?.updatedAt });
    expect(after?.linkedExecutionIds).toEqual([executionId]);
    await plans.updatePlan({ planId, approve: true, content: WRITTEN });
    expect(writes.at(-1)).toEqual({
      content: WRITTEN,
      source: 'pipeline',
      reviewStatus: 'approved',
      dismissedAt: null,
    });
  });
});

describe('Split PR beside pipeline runs', () => {
  const target = {
    projectId: GOLDEN_WORKSPACE_ID,
    worktreeId: GOLDEN_WORKTREE_ID,
  };
  const startSplit = (): Promise<unknown> =>
    invokeIpc(IPC_CHANNELS.githubSplitWorkflowStart, {
      ...target,
      mode: 'review',
    });
  const blocked = {
    name: 'SplitStartBlockedError',
    blocker: 'running-pipeline',
  };
  const daemonChats = (turns: () => readonly string[] = () => []): void => {
    const work = { backgroundWorkChatIds: [] };
    setDaemonChatWorkSourceForTests({
      hostsChats: () => true,
      routesToDaemon: () => true,
      queuedChats: () => Promise.resolve([]),
      runnableQueuedChats: () => Promise.resolve([]),
      runningWork: () => Promise.resolve({ ...work, runningChatIds: turns() }),
      startingTurns: () =>
        Promise.resolve({
          ...work,
          runningChatIds: turns(),
          launchingChatIds: [],
          anyChatLaunching: false,
        }),
    });
  };
  let exited: jest.SpyInstance;
  let entered: jest.SpyInstance;
  beforeEach(() => {
    daemonChats();
    cleanups.push(() => setDaemonChatWorkSourceForTests());
    entered = swap(
      jest
        .spyOn(splitWorkflow, 'startSplitWorkflowInDaemon')
        .mockResolvedValue({
          mode: 'review',
          locked: true,
          phase: 'ready',
          executing: false,
          runId: null,
          statusMessage: 'Waiting for your plan approval',
        }),
    );
    exited = swap(
      jest.spyOn(splitWorkflow, 'exitSplitWorkflowInDaemon').mockResolvedValue({
        exited: true,
        releasedLock: true,
        cancelledExecution: false,
        settledExecution: false,
      }),
    );
    swap(
      jest
        .spyOn(githubPoller, 'startPolling')
        .mockImplementation(() => undefined),
    );
    registerGitHubHandlers(() => null, {
      dispatcher: runtime,
      resolveCaller: () => ({
        principalId: 'local-desktop-user',
        clientInstanceId: 'review',
        authorityId: 'local',
        interfaceKind: 'desktop',
        grants: [],
      }),
    });
    cleanups.push(unlockSplit);
  });

  it('is refused while the daemon answers a chat in the worktree, or starts to just before the lock is taken', async () => {
    let reads = 0;
    for (const turns of [
      (): string[] => ['chat'],
      (): string[] => ((reads += 1) > 1 ? ['chat'] : []),
    ]) {
      daemonChats(turns);
      await expect(startSplit()).rejects.toMatchObject({
        ...blocked,
        blocker: 'active-chat',
      });
      expect(isSplitLocked()).toBe(false);
    }
    expect(reads).toBe(2);
    expect(entered).not.toHaveBeenCalled();
  });

  it('says the background service holds the login, unlocks the split, and never shows a private error', async () => {
    const custody = new DaemonSelfCustodyHelperError();
    const { message } = custody;
    custody.message = 'private diagnostic';
    swap(
      jest.spyOn(errorPolicy, 'ipcShowsRawErrorDetail').mockReturnValue(false),
    );
    swap(
      jest
        .spyOn(commitModels, 'resolveCommitGenerationModelCandidates')
        .mockResolvedValue({ model: 'haiku', fallbackModels: [] }),
    );
    swap(
      jest
        .spyOn(helperOwner, 'resolveHelperWorkOwner')
        .mockResolvedValue({ kind: 'personal' }),
    );
    swap(
      jest
        .spyOn(commitMessages, 'withCommitMessageProxyTickets')
        .mockRejectedValueOnce(custody)
        .mockRejectedValueOnce(new Error('private diagnostic')),
    );
    swap(jest.spyOn(splitPlanner, 'planPrSplit').mockRejectedValue(custody));
    const invokeStable = (channel: string): Promise<unknown> =>
      invokeIpc(channel, target).catch((error: unknown) => {
        throw toIpcRejection(channel, error);
      });
    const commit = IPC_CHANNELS.githubGenerateCommitMessages;
    await expect(invokeStable(commit)).rejects.toThrow(message);
    const unrelated = await outcome(invokeStable(commit));
    expect(unrelated).not.toContain(message);
    expect(unrelated).not.toMatch(/done|private diagnostic/);
    const refused = { status: 'refused', code: 'service_login', message };
    expect(await invokeStable(IPC_CHANNELS.githubSplitPrPlan)).toEqual(refused);
    exited.mockClear();
    expect(await invokeStable(IPC_CHANNELS.githubSplitWorkflowStart)).toEqual({
      mode: 'plan',
      result: refused,
    });
    expect(exited).toHaveBeenCalledTimes(1);
    expect(isSplitLocked()).toBe(false);
  });

  it('is refused while a rerun still waits to be saved as running, even when no run is listed', async () => {
    const source = await run('split-pending');
    const id = 'split-pending-rerun';
    const writing = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const save = executionStore.saveExecutionStateIfUnchanged;
    swap(
      jest
        .spyOn(executionStore, 'saveExecutionStateIfUnchanged')
        .mockImplementation(async (...args) => {
          if (args[0].id === id && args[0].status === 'running') {
            writing.resolve();
            await proceed.promise;
          }
          return save(...args);
        }),
    );
    try {
      expect(
        await rerunPipelineExecutionFromMain({
          executionId: source.id,
          rerunExecutionId: id,
          getWindow: () => null,
        }),
      ).toMatchObject({ success: true, data: { id, status: 'running' } });
      await writing.promise;
      expect((await storedRun(id)).status).toBe('pending');
      await expect(startSplit()).rejects.toMatchObject(blocked);
      swap(
        jest
          .spyOn(executionStore, 'listExecutionSummaries')
          .mockResolvedValueOnce([]),
      );
      await expect(startSplit()).rejects.toMatchObject(blocked);
      expect(isSplitLocked()).toBe(false);
    } finally {
      proceed.resolve();
      await waitForExecution(executionsDir, id, ['success']);
    }
  });

  it('is refused while another live process has a pending run, and starts past an abandoned one', async () => {
    const { id } = await run('split-orphan');
    const original = readFileSync(fileOf(id));
    const pending = {
      status: 'pending',
      completed_at: undefined,
      owner_start_identity: undefined,
    };
    try {
      change(id, { ...pending, owner_pid: process.ppid });
      await expect(startSplit()).rejects.toMatchObject(blocked);
      change(id, { ...pending, owner_pid: undefined });
      expect(await startSplit()).toEqual({
        mode: 'review',
        result: { status: 'locked' },
      });
    } finally {
      clearSplitPrRuntimeProjection(GOLDEN_WORKSPACE_ID, GOLDEN_WORKTREE_ID);
      writeFileSync(fileOf(id), original);
    }
  });

  it('lists the locks of the app and the daemon, and those of the app when the daemon is down', async () => {
    const local = { workspaceId: 'ws-local', worktreeId: 'wt-local' };
    const remote = { workspaceId: 'ws-daemon', worktreeId: 'wt-daemon' };
    await splitLock.acquireSplitLock(local.workspaceId, local.worktreeId);
    cleanups.push(() =>
      splitLock.releaseSplitLock(local.workspaceId, local.worktreeId),
    );
    swap(
      jest
        .spyOn(splitWorkflow, 'readSplitLockStateFromDaemon')
        .mockResolvedValueOnce({
          locked: [
            {
              ...remote,
              executing: true,
              runId: 'run-1',
              acquisitionId: 'acq-1',
              executionAcquisitionId: 'acq-2',
            },
          ],
          activeExecutions: [],
        })
        .mockRejectedValueOnce(new Error('core-daemon is unreachable.')),
    );
    const own = { ...local, executing: false };
    expect(await invokeIpc(IPC_CHANNELS.githubSplitLockState)).toEqual({
      locked: [{ ...remote, executing: true }, own],
    });
    expect(await invokeIpc(IPC_CHANNELS.githubSplitLockState)).toEqual({
      locked: [own],
    });
  });
});

describe('a control of a run the app sent to the daemon', () => {
  const TURNED_OFF = 'Your organization turned this workflow off.';
  const TOO_MANY = 'Too many workflows are running.';
  const RESUME = 'worker.pipeline.execution.resume';
  const refuseByOrganization = (): unknown =>
    jest
      .mocked(assertOrganizationPipelineAllowed)
      .mockRejectedValueOnce(new Error(TURNED_OFF));
  const atCapacity = (): jest.SpyInstance =>
    jest
      .spyOn(getResourceMonitorService(), 'reservePipelineExecutionStart')
      .mockImplementation(() => {
        throw new ResourceGuardError(TOO_MANY, 'limit');
      });
  const reserved = (): boolean =>
    isWorkspaceTargetRuntimeStartReserved(
      GOLDEN_WORKSPACE_ID,
      GOLDEN_WORKTREE_ID,
    );
  let selected = true;
  beforeEach(() => {
    selected = true;
    route({
      selectDaemonPipeline: () => false,
      selectDaemonPipelineControl: () => selected,
      controlPipelineInDaemon: send,
    });
    cleanups.push(unlockSplit);
  });

  it('goes there with the secrets redeemed for it, one at a time, holding its worktree against starts and Split PR', async () => {
    const state = await pausedRun('control');
    mark(state.id);
    const before = readFileSync(fileOf(state.id));
    const held: unknown = expect.stringContaining('is resuming or retrying');
    for (const control of [
      (): Promise<unknown> => retry(state.id),
      (): Promise<unknown> => resume(state),
    ]) {
      const prepared = await splitLock.prepareSplitLock(
        GOLDEN_WORKSPACE_ID,
        GOLDEN_WORKTREE_ID,
      );
      let during: unknown;
      send.mockImplementationOnce(async () => {
        during = [
          reserved(),
          await outcome(lockForSplit()),
          await outcome(prepared.acquire()),
          await outcome(resume(state)),
        ];
        return { outcome: 'updated', state };
      });
      await control();
      expect(during).toEqual([
        true,
        held,
        held,
        'Another control of this workflow run is under way.',
      ]);
      expect(reserved()).toBe(false);
    }
    expect(send).toHaveBeenCalledTimes(2);
    const [control, carry, dir] = send.mock.calls[1] ?? [];
    expect(control).toMatchObject({
      operation: RESUME,
      params: { executionId: state.id },
    });
    expect(dir).toBe(executionsDir);
    expect(carry?.env).toEqual(anyObject);
    expect(carry?.holdPaused).toBeUndefined();
    expect(Object.values(carry?.secretEnv ?? {})).toEqual(
      expect.arrayContaining([canaries[2], canaries[1]]),
    );

    const capacity = atCapacity();
    await expect(resume(state)).rejects.toThrow(TOO_MANY);
    capacity.mockRestore();
    await lockForSplit();
    const locked = 'resuming a workflow execution is unavailable';
    await expect(resume(state)).rejects.toThrow(locked);
    await expect(resume(state, { cwd: world.worktreePath })).rejects.toThrow(
      locked,
    );
    await daemonRoute.forgetDaemonRun(executionsDir, state.id);
    await expect(resume(state)).rejects.toThrow(locked);
    expect(send).toHaveBeenCalledTimes(2);
    expect(existsSync(observed('control-after'))).toBe(false);
    expect(readFileSync(fileOf(state.id))).toEqual(before);
  });

  type RemoteRetry = Parameters<typeof retryPipelineExecutionFromMain>[0];
  it("brings a new launch once the app is stricter about Claude's tools than when it started, or less, from the window or Remote Control", async () => {
    connect(daemon(() => Promise.reject(new Error('Unexpected daemon call'))));
    for (const [launched, now] of [
      [true, true],
      [true, false],
      [false, true],
    ] as const) {
      const strict = swap(
        jest
          .spyOn(claudeWorkers, 'isClaudePipelineWorkerTurnedOff')
          .mockReturnValue(now),
      );
      const state = await pausedRun(`strict-${launched}-${now}`, [
        { ...agent, if: 'failure()' },
      ]);
      send.mockReset().mockResolvedValue({ outcome: 'updated', state });
      const portal = (command: string): RemoteRetry => ({
        executionId: state.id,
        portalCommandId: `strict-${command}-${launched}-${now}`,
        getWindow: () => null,
      });
      for (const control of [
        (): Promise<unknown> => resume(state),
        (): Promise<unknown> =>
          resumeService.resumePipelineExecutionFromMain({
            ...portal('resume'),
            initiationSource: 'portal',
            inputAnswers: { approved: true },
          }),
        (): Promise<unknown> => retryPipelineExecutionFromMain(portal('retry')),
      ]) {
        mark(state.id, { ownerBound: true, modelSteps: true });
        await recordDaemonLaunchCatalog(executionsDir, state.id, {}, launched);
        await outcome(control());
      }
      const brought = send.mock.calls.map(
        ([, { launch }]) =>
          launch && (launch.pipelineLaunch.claudeWorkerStrictMcp ?? false),
      );
      const expected = launched === now ? undefined : now;
      expect([launched, now, brought]).toEqual([
        launched,
        now,
        [expected, expected, expected],
      ]);
      expect(await readMark(state.id)).not.toBeNull();
      strict.mockRestore();
    }
  });

  it("holds the worktree against Split PR while the app's own retry or matrix job retry starts, for a run stored without a scope too", async () => {
    const { id } = await matrixRun('app-split', ['alpha'], { fail: true });
    change(id, { scope: undefined });
    const seen: string[] = [];
    const during = async (): Promise<never> => {
      seen.push(await outcome(lockForSplit()));
      throw new Error('Stopped before the run went on.');
    };
    for (const name of ['retry', 'retryMatrixJob'] as const)
      swap(
        jest
          .spyOn(host.pipelineExecutorControls, name)
          .mockImplementation(during),
      );
    expect(await retry(id)).toMatchObject({ success: false });
    await expect(
      retryMatrixJobFromMain({
        request: { executionId: id, jobId: 'check', mode: 'failed' },
        getWindow: () => null,
      }),
    ).rejects.toThrow('Stopped before the run went on.');
    expect(seen).toEqual([
      expect.stringContaining('is resuming or retrying'),
      expect.stringContaining('is resuming or retrying'),
    ]);
    expect(await outcome(lockForSplit())).toBe('done');
  });

  it('takes one run place while a retry, a matrix job retry, a start over and a resume are under way, in the app and in the daemon', async () => {
    const failed = await matrixRun('one-place-failed', ['alpha'], {
      fail: true,
    });
    const over = `${failed.id}-over`;
    const paused = await pausedRun('one-place-paused');
    const taken = (): number => {
      const { active, pending } =
        getExecutionAccounting().familyStatus().pipeline;
      return active + pending;
    };
    const seen: number[] = [];
    const during = (): Promise<never> => {
      seen.push(taken());
      return Promise.reject(new Error('Stopped before the run went on.'));
    };
    for (const name of ['retry', 'retryMatrixJob', 'rerun', 'resume'] as const)
      swap(
        jest
          .spyOn(host.pipelineExecutorControls, name)
          .mockImplementation(during),
      );
    const limits = getPerformanceLimits();
    cleanups.push(() => updatePerformanceLimits(limits));
    const startOver = (): Promise<unknown> =>
      rerunPipelineExecutionFromMain({
        executionId: failed.id,
        rerunExecutionId: over,
        getWindow: () => null,
      });
    await eventually(() => expect(taken()).toBe(0));
    updatePerformanceLimits({ ...limits, maxActivePipelineExecutions: 1 });
    selected = false;
    await outcome(retry(failed.id));
    await outcome(retryJob(failed.id));
    await outcome(startOver());
    await outcome(resume(paused));
    expect(seen).toEqual([1, 1, 1, 1]);
    expect(taken()).toBe(0);

    selected = true;
    mark(failed.id);
    send.mockImplementation(() => {
      reserveExecution(over);
      seen.push(taken());
      releaseExecutionReservation(over);
      return Promise.resolve({
        outcome: 'started',
        state: { ...failed, id: over },
      });
    });
    await expect(startOver()).resolves.toMatchObject({ success: true });
    expect(seen).toEqual([1, 1, 1, 1, 1]);
    expect(taken()).toBe(0);
  });

  it.each([
    ...everyControl.filter(([name]) => name !== 'matrix job cancel'),
    ['start over in the app', true, everyControl[2][2]] as const,
  ])(
    'gives its run place back before the hook queue hears of it when a %s fails',
    async (name, fail, act) => {
      const id = `place-back-${name.replaceAll(' ', '-')}`;
      const state = fail
        ? await matrixRun(id, ['alpha'], { fail })
        : await pausedRun(id);
      const inApp = name === 'start over in the app';
      if (inApp) {
        selected = false;
        const path = join(world.root, 'gone');
        change(state.id, {
          worktree_id: 'gone',
          target: { ...inWorktree().target, worktree_id: 'gone', path },
        });
      } else mark(state.id);
      send.mockRejectedValue(new Error('The control failed.'));
      const { hasFreeExecutionSlot, subscribeToActiveCountChange } =
        executionRegistry;
      let queueCouldStart = false;
      cleanups.push(
        subscribeToActiveCountChange((count) => {
          void Promise.resolve().then(() => {
            queueCouldStart = count === 0 && hasFreeExecutionSlot();
          });
        }),
      );
      const service = getResourceMonitorService();
      const reserve = service.reservePipelineExecutionStart.bind(service);
      const taken = swap(
        jest.spyOn(service, 'reservePipelineExecutionStart'),
      ).mockImplementation((slot) => {
        const place = reserve(slot);
        queueCouldStart = false;
        expect(hasFreeExecutionSlot()).toBe(false);
        return place;
      });
      const limits = getPerformanceLimits();
      cleanups.push(() => updatePerformanceLimits(limits));
      updatePerformanceLimits({ ...limits, maxActivePipelineExecutions: 1 });
      await outcome(act(state));
      expect(taken).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(inApp ? 0 : 1);
      await eventually(() => expect(queueCouldStart).toBe(true));
    },
  );

  it.each([
    ['commitGenerationModel', 'COMMIT', 'builtin/git-commit-push'],
    ['prGenerationModel', 'PR', 'builtin/github-create-pr'],
  ])(
    'stays there while the daemon can run the model the %s setting names, with a new launch for Codex, then goes on in the app',
    async (setting, name, uses) => {
      connect(
        daemon(() => Promise.reject(new Error('Unexpected daemon call'))),
      );
      await prefer(setting, 'sonnet');
      const key = brandEnvName(`PREF_${name}_GENERATION_MODEL`);
      const state = await pausedRun(setting, [{ if: 'failure()', uses }]);
      mark(state.id, { ownerBound: true, modelSteps: true, commitHooks: true });
      send.mockResolvedValue({ outcome: 'updated', state });
      await resume(state);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]?.[1].env?.[key]).toBe('sonnet');
      expect(send.mock.calls[0]?.[1].launch).toBeUndefined();
      await prefer(setting, 'gpt-5.5');
      await resume(state);
      expect(send).toHaveBeenCalledTimes(2);
      const { env } = send.mock.calls[1]?.[1].launch?.pipelineLaunch ?? {};
      expect(env?.[key]).toBe('gpt-5.5');
      for (const canary of canaries)
        expect(JSON.stringify(env)).not.toContain(canary);
      await prefer(setting, 'cursor-default');
      await resume(state);
      expect(send).toHaveBeenCalledTimes(2);
      const finished = await waitForExecution(executionsDir, state.id, [
        'success',
      ]);
      expect(finished.env[key]).toBe('cursor-default');
      expect(await readMark(state.id)).toBeNull();
    },
  );

  it.each(everyControl)(
    'goes there once by a %s with a launch for Codex, and no secret in it, when commits changed to it, and stays here with an older daemon',
    async (name, fail, act) => {
      const key = brandEnvName('PREF_COMMIT_GENERATION_MODEL');
      const later = [{ ...commit, if: false }];
      for (const older of act === cancelVariant ? [false] : [false, true]) {
        await prefer('commitGenerationModel', 'haiku');
        const state = await matrixRun(
          `commit-${name.replaceAll(' ', '-')}-${older}`,
          ['only'],
          { fail, later },
        );
        mark(state.id, { ownerBound: true, modelSteps: true });
        await prefer('commitGenerationModel', 'gpt-5.5');
        const revisions: Record<string, number> = {
          ...WORKER_PIPELINE_EXECUTION_START_SCHEMA_REVISIONS,
          ...WORKER_PIPELINE_CONTROL_SCHEMA_REVISIONS,
        };
        if (older) revisions['worker.pipeline.execution.start'] = 18;
        connect(
          daemon(
            () => Promise.reject(new Error('Unexpected daemon call')),
            revisions,
          ),
        );
        const id = name === 'start over' ? `${state.id}-over` : state.id;
        send
          .mockReset()
          .mockResolvedValue({ outcome: 'started', state: { ...state, id } });
        await act(state);
        expect([name, older, send.mock.calls.length]).toEqual([
          name,
          older,
          older ? 0 : 1,
        ]);
        if (older) {
          const ended = await waitForExecution(executionsDir, id, [
            'success',
            'failure',
          ]);
          await getActiveExecutionHandle(id)?.waitForCompletion();
          expect(ended.env[key]).toBe('gpt-5.5');
          expect(await readMark(id)).toBeNull();
          continue;
        }
        const carry = send.mock.calls[0]?.[1];
        expect(carry?.holdPaused).toBeUndefined();
        expect(carry?.launch?.pipelineLaunch).toMatchObject({
          env: { [key]: 'gpt-5.5' },
          precommitHooks: 'owner',
          modelProviders: 'owner',
          codexEnvironment: { environment: anyObject },
        });
        const env = JSON.stringify(carry?.launch?.pipelineLaunch.env);
        for (const canary of canaries) expect(env).not.toContain(canary);
        expect((await storedRun(state.id)).status).toBe(state.status);
        expect(await readMark(state.id)).not.toBeNull();
      }
    },
  );

  it('is refused, with the run left as it was, when the organization turned the workflow off or another live process runs it', async () => {
    const state = await pausedRun('refused');
    mark(state.id);
    const off = change(state.id, { pipeline_id: 'shared:server-1:remote-1' });
    for (const extra of [{}, { cwd: world.worktreePath }]) {
      refuseByOrganization();
      await expect(resume(state, extra)).rejects.toThrow(TURNED_OFF);
    }
    expect(readFileSync(fileOf(state.id))).toEqual(off);
    const live = change(state.id, {
      status: 'running',
      owner_pid: process.ppid,
      owner_start_identity: undefined,
    });
    for (selected of [true, false])
      await expect(resume(state)).rejects.toThrow(
        DAEMON_PIPELINE_CONTROL_REFUSED_MESSAGE,
      );
    expect(readFileSync(fileOf(state.id))).toEqual(live);
    expect(send).not.toHaveBeenCalled();
    expect(await readMark(state.id)).not.toBeNull();
    change(state.id, { status: 'paused' });
  });

  it('says a child workflow still runs when that is why a retry is refused, by the app or by the daemon', async () => {
    const STILL =
      'The child workflow is still running. Retry once it has ended.';
    const state = await matrixRun('beside-child', ['alpha'], { fail: true });
    const variant = variantOf(state);
    const childId = `${state.id}-child`;
    const job = state.jobs[variant];
    const hold = { ...job?.steps.hold, child_execution_id: childId };
    const before = change(state.id, {
      jobs: { ...state.jobs, [variant]: { ...job, steps: { hold } } },
    });
    copyRun(state.id, childId, {
      parent_execution_id: state.id,
      parent_step_id: 'hold',
      status: 'running',
      owner_pid: process.ppid,
      owner_start_identity: undefined,
    });
    const retryJob = (): Promise<unknown> =>
      retryMatrixJobFromMain({
        request: { executionId: state.id, jobId: 'check', mode: 'failed' },
        getWindow: () => null,
      });
    selected = false;
    expect(await retry(state.id)).toEqual({ success: false, error: STILL });
    await expect(retryJob()).rejects.toThrow(STILL);
    expect(readFileSync(fileOf(state.id))).toEqual(before);
    rmSync(fileOf(childId));

    selected = true;
    mark(state.id);
    send.mockImplementation(daemonRoute.controlPipelineInDaemon);
    connect(
      daemon(() =>
        Promise.reject(
          refusedBy({
            kind: 'not_found',
            code: 'worker.pipeline.controlFailed',
            message: 'The workflow run could not be changed.',
            details: { errorName: 'ChildPipelineRunningError' },
          }),
        ),
      ),
    );
    expect(await retry(state.id)).toEqual({ success: false, error: STILL });
  });

  it('is refused while the daemon is out of use, never taken over by the app, and is sent once it is back', async () => {
    const state = await pausedRun('latched');
    const matrix = await matrixRun('latched-matrix', ['alpha'], { fail: true });
    mark(state.id);
    mark(matrix.id);
    const before = readFileSync(fileOf(state.id));
    const request = { executionId: matrix.id, jobId: 'check', mode: 'failed' };
    const retryMatrix = (): Promise<unknown> =>
      invokeIpc(PIPELINE_CHANNELS.RETRY_MATRIX_JOB, request);
    selected = false;
    for (const refused of [
      (): Promise<unknown> => resume(state),
      (): Promise<unknown> =>
        resume(state, {
          portalCommandId: 'latched',
          initiationSource: 'portal',
        }),
      retryMatrix,
    ])
      await expect(refused()).rejects.toMatchObject(unavailable('latched'));
    expect(
      await invokeIpc(PIPELINE_CHANNELS.RERUN_EXECUTION, state.id),
    ).toMatchObject({ success: false, error: UNAVAILABLE });
    expect(send).not.toHaveBeenCalled();
    expect(existsSync(observed('latched-after'))).toBe(false);
    expect(readFileSync(fileOf(state.id))).toEqual(before);
    expect(await readMark(state.id)).not.toBeNull();
    selected = true;
    send.mockResolvedValue({ outcome: 'started', state: matrix });
    expect(await retryMatrix()).toEqual(matrix);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      operation: 'worker.pipeline.matrixJob.retry',
      params: request,
    });
  });

  it.each(['automation', 'portal'] as const)(
    'starts a finished run over in the daemon as a run of its own, for %s',
    async (initiationSource) => {
      const state = await run(`rerun-${initiationSource}`);
      mark(state.id);
      rmSync(observed(`rerun-${initiationSource}`));
      const id = `${state.id}-over`;
      send.mockResolvedValueOnce({
        outcome: 'started',
        state: { ...state, id },
      });
      const rerun = (
        rerunExecutionId: string,
      ): ReturnType<typeof rerunPipelineExecutionFromMain> =>
        rerunPipelineExecutionFromMain({
          executionId: state.id,
          rerunExecutionId,
          initiationSource,
          getWindow: () => null,
        });
      expect(await rerun(id)).toMatchObject({ success: true, data: { id } });
      expect(send.mock.calls[0]?.[0]).toMatchObject({
        operation: 'worker.pipeline.execution.retry',
        params: {
          executionId: state.id,
          mode: 'from_start',
          newExecutionId: id,
          initiationSource,
        },
      });
      expect(send.mock.calls[0]?.[1].holdPaused).toBeUndefined();
      expect(existsSync(observed(`rerun-${initiationSource}`))).toBe(false);
      expect(existsSync(fileOf(id))).toBe(false);
      if (initiationSource === 'automation') {
        send.mockResolvedValueOnce(null);
        expect(await rerun(`${id}-app`)).toMatchObject({ success: true });
        await waitForExecution(executionsDir, `${id}-app`, ['success']);
        await getActiveExecutionHandle(`${id}-app`)?.waitForCompletion();
      }
      expect(await readMark(state.id)).not.toBeNull();
    },
  );

  describe('that cancels one matrix job', () => {
    it('is never refused for capacity when nothing starts, and leaves the run paused and marked', async () => {
      const state = await matrixRun('variant-of-two', ['alpha', 'beta']);
      mark(state.id);
      const admission = swap(atCapacity());
      send.mockResolvedValueOnce({ outcome: 'updated', state });
      expect(await cancelVariant(state)).toEqual(state);
      send.mockResolvedValueOnce(null);
      await cancelVariant(state);
      expect(
        send.mock.calls.map(([control, carry]) => [
          control.operation,
          carry.holdPaused,
        ]),
      ).toEqual([
        ['worker.pipeline.matrixVariant.cancel', true],
        ['worker.pipeline.matrixVariant.cancel', true],
      ]);
      expect(admission).not.toHaveBeenCalled();
      expect((await storedRun(state.id)).status).toBe('paused');
      expect(await readMark(state.id)).not.toBeNull();
    });

    it.each([
      [TOO_MANY, (): unknown => swap(atCapacity())],
      [
        TURNED_OFF,
        (): void => {
          const allowed = jest.mocked(assertOrganizationPipelineAllowed);
          allowed.mockRejectedValue(new Error(TURNED_OFF));
          cleanups.push(() => allowed.mockResolvedValue());
        },
      ],
      [
        'The environment could not be read.',
        (): unknown =>
          swap(
            jest
              .spyOn(resumeService, 'currentPipelineControlEnv')
              .mockRejectedValue(
                new Error('The environment could not be read.'),
              ),
          ),
      ],
    ])(
      'records the cancel, held and without secrets, when the run may not go on: %s',
      async (reason, refuse) => {
        const state = await matrixRun('variant-held', ['only']);
        mark(state.id);
        change(state.id, { pipeline_id: 'shared:server-1:remote-1' });
        refuse();
        send.mockResolvedValue(null);
        await expect(cancelVariant(state)).rejects.toThrow(reason);
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0]?.[1]).toEqual({
          secretEnv: {},
          holdPaused: true,
        });
        const saved = await storedRun(state.id);
        expect(saved.status).toBe('paused');
        expect(saved.jobs[variantOf(state)]?.status).toBe('cancelled');
        expect(await readMark(state.id)).not.toBeNull();
      },
    );

    it('changes nothing when a later step cannot be checked, even if the daemon no longer has the run', async () => {
      const state = await matrixRun('variant-unchecked', ['only'], {
        later: [{ id: 'tsx', run: 'console.log(1)', shell: 'tsx' }],
      });
      mark(state.id);
      const before = readFileSync(fileOf(state.id));
      nodeLookup.mockRejectedValue(new Error(NO_TSX));
      send.mockResolvedValue(null);
      await expect(cancelVariant(state)).rejects.toThrow(
        DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
      );
      expect(send.mock.calls.map(([, carry]) => carry.holdPaused)).toEqual([
        true,
      ]);
      expect(readFileSync(fileOf(state.id))).toEqual(before);
      expect(await readMark(state.id)).not.toBeNull();
    });

    it('goes on in the app when the daemon no longer has the run, its worktree reserved while asking', async () => {
      const state = await matrixRun('variant-takeover', ['only']);
      mark(state.id);
      let during = false;
      send.mockImplementation(() => {
        during = reserved();
        return Promise.resolve(null);
      });
      await cancelVariant(state);
      expect([during, reserved()]).toEqual([true, false]);
      expect(send.mock.calls[0]?.[1].holdPaused).toBeUndefined();
      await waitForExecution(executionsDir, state.id, ['success', 'cancelled']);
      expect(await readMark(state.id)).toBeNull();
    });

    it('is recorded by the daemon that still has the run before the app goes on with a model only it can run', async () => {
      await prefer('commitGenerationModel', 'haiku');
      const state = await matrixRun('variant-model', ['only'], {
        later: [
          { id: 'commit', if: 'failure()', uses: 'builtin/git-commit-push' },
        ],
      });
      mark(state.id);
      change(state.id, {
        owner_pid: process.ppid,
        owner_start_identity: undefined,
      });
      await prefer('commitGenerationModel', 'gpt-5.5');
      ownerPossible.mockReturnValue(false);
      send.mockImplementation(async (control, carry) => {
        if (control.operation !== 'worker.pipeline.matrixVariant.cancel')
          throw new Error('Unexpected daemon continuation');
        expect(carry).toEqual({ secretEnv: {}, holdPaused: true });
        const stored = await storedRun(state.id);
        expect(stored.owner_pid).toBe(process.ppid);
        const cancelled = executionStore.prepareMatrixVariantCancellation(
          stored,
          control.params,
        );
        cancelled.status = 'paused';
        await executionStore.saveExecutionState(cancelled, executionsDir);
        return { outcome: 'updated', state: cancelled };
      });
      await cancelVariant(state);
      expect(send).toHaveBeenCalledTimes(1);
      const finished = await waitForExecution(executionsDir, state.id, [
        'success',
        'cancelled',
      ]);
      expect(finished.jobs[variantOf(state)]?.status).toBe('cancelled');
      expect(finished.jobs.after?.status).toBe('success');
      expect(finished.env[brandEnvName('PREF_COMMIT_GENERATION_MODEL')]).toBe(
        'gpt-5.5',
      );
      expect(await readMark(state.id)).toBeNull();
    });
  });

  describe('from Remote Control, or over a connection that drops', () => {
    const unfollowed = (id: string): Promise<void> =>
      eventually(() =>
        expect(getDaemonPipelineExecutionHandle(id)).toBeUndefined(),
      );
    const command = (
      executionId: string,
      requestId: string,
      carry: Partial<daemonRoute.DaemonPipelineControlCarry> = {},
    ): ReturnType<typeof daemonRoute.controlPipelineInDaemon> =>
      daemonRoute.controlPipelineInDaemon(
        {
          operation: RESUME,
          params: { requestId, executionId, initiationSource: 'portal' },
        },
        { secretEnv: {}, env: {}, remoteCommand: true, ...carry },
        executionsDir,
      );

    it('carries its answers, inputs, folders and environment to the daemon, and none of them into a record or a log', async () => {
      const state = await pausedRun('remote-resume');
      mark(state.id);
      send.mockResolvedValue({ outcome: 'started', state });
      const carried = {
        inputAnswers: { approved: true, note: 'private-answer' },
        inputs: { target: 'private-input' },
        cwd: world.worktreePath,
        repoPath: world.worktreePath,
        env: { OWN_VALUE: 'private-value' },
      };
      const observers = { onEvent: jest.fn(), onStepOutput: jest.fn() };
      expect(
        await resume(state, {
          ...carried,
          ...observers,
          initiationSource: 'portal',
          portalCommandId: 'remote-resume-1',
          pauseResponses: undefined,
        }),
      ).toMatchObject({ status: 'started' });
      const [control, carry] = send.mock.calls[0] ?? [];
      expect(control?.params.requestId).toBe('remote-resume-1');
      expect(carry).toMatchObject({
        ...carried,
        observers,
        remoteCommand: true,
      });
      expect(JSON.stringify(control)).not.toMatch(/private-/);
      expect(everyLog()).not.toMatch(/private-/);
      expect(existsSync(observed('remote-resume-after'))).toBe(false);
      expect(await readMark(state.id)).not.toBeNull();
    });

    it('answers a repeated retry command from its receipt without acting again', async () => {
      const state = await pausedRun('remote-retry');
      mark(state.id);
      send.mockResolvedValue({ outcome: 'started', state });
      expect(await retry(state.id, 'retry-1')).toMatchObject({ success: true });
      expect(send.mock.calls.map(([, carry]) => carry.remoteCommand)).toEqual([
        true,
      ]);
      change(state.id, {
        status: 'running',
        owner_pid: process.ppid,
        portal_command_ids: ['retry-1'],
      });
      selected = false;
      expect(await retry(state.id, 'retry-1')).toMatchObject({
        success: true,
        data: { id: state.id, status: 'running' },
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(await readMark(state.id)).not.toBeNull();
    });

    it("gives the caller the resumed run's output and end, in order", async () => {
      const { id } = await pausedRun('remote-events');
      mark(id);
      const double = daemon(() => {
        change(id, { status: 'running', owner_pid: process.pid });
        return Promise.resolve({
          outcome: 'started',
          execution: { executionId: id },
        });
      });
      connect(double);
      const seen: string[] = [];
      expect(
        await command(id, 'remote-events-1', {
          inputs: { target: 'web' },
          observers: {
            onEvent: (event) => seen.push(event.type),
            onStepOutput: (event) => seen.push(event.data),
          },
        }),
      ).toMatchObject({ outcome: 'started' });
      await eventually(() => expect(double.followers.size).toBe(1));
      const [report] = double.followers;
      const output = { kind: 'output', jobId: 'run', stepId: 'after' };
      for (const text of ['one', 'two'])
        report?.({ kind: 'item', item: { ...output, stream: 'stdout', text } });
      change(id, { status: 'success' });
      report?.({
        kind: 'item',
        item: {
          kind: 'execution',
          event: 'execution.completed',
          execution: { executionId: id, status: 'success' },
        },
      });
      await unfollowed(id);
      expect(seen).toEqual(['one', 'two', 'execution.completed']);
      expect(double.sent[0]?.[2]).toMatchObject({
        execution: {
          pipelineControl: { remoteCommand: true, inputs: { target: 'web' } },
        },
      });
    });

    it('is run by the app, once and with all it carries, when the daemon is too old to take it', async () => {
      const own = join(world.root, 'remote-outdated-own');
      const repoPath = join(world.root, 'remote-outdated-repo');
      mkdirSync(repoPath);
      const { id } = await run(
        'remote-outdated',
        pausing(
          [
            {
              env: { TARGET: '${{ inputs.target }}' },
              run: `printf '%s %s\\n' "$TARGET" "$OWN_VALUE" >> '${own}'`,
            },
          ],
          { dispatch: { inputs: { target: { type: 'string' } } } },
        ),
        'paused',
      );
      mark(id);
      const double = daemon(() => Promise.resolve({}), {});
      connect(double);
      for (const carry of [
        { inputs: { target: 'web' } },
        { inputAnswers: { approved: true } },
        { repoPath },
      ])
        expect(
          await command(id, 'outdated-1', {
            remoteCommand: undefined,
            ...carry,
          }),
        ).toBeNull();
      send.mockImplementation(daemonRoute.controlPipelineInDaemon);
      const commanded = async (): Promise<unknown> =>
        resume(await storedRun(id), {
          initiationSource: 'portal',
          portalCommandId: 'outdated-2',
          pauseResponses: undefined,
          inputAnswers: { approved: true },
          inputs: { target: 'web' },
          repoPath,
          env: { OWN_VALUE: 'own' },
        });
      expect(await commanded()).toMatchObject({ status: 'started' });
      expect(
        await waitForExecution(executionsDir, id, ['success']),
      ).toMatchObject({
        portal_command_ids: ['outdated-2'],
        repo_path: repoPath,
      });
      await commanded();
      expect(double.sent).toEqual([]);
      expect(readFileSync(own, 'utf8')).toBe('web own\n');
    });

    it('is sent again unchanged under the same key when its reply was lost, with the current Codex profile only for a run with model steps', async () => {
      const state = await matrixRun('resend', ['alpha', 'beta']);
      const profile = {
        environment: { SECRET_KEY: 'rotated-at-control' },
        logicalWorkspaceEnvironmentId: 'pipeline:secrets',
      };
      swap(
        jest
          .spyOn(userEnvironment, 'resolveCodexRuntimeEnvironmentProfile')
          .mockReturnValue(profile),
      );
      for (const modelSteps of [false, true]) {
        mark(state.id, { modelSteps });
        const double = daemon((_name, _params, attempt) =>
          attempt === 1
            ? double.drop()
            : Promise.resolve({
                outcome: 'updated',
                execution: { executionId: state.id },
              }),
        );
        connect(double);
        const requestId = `resend-${modelSteps}`;
        expect(
          await daemonRoute.controlPipelineInDaemon(
            {
              operation: 'worker.pipeline.matrixVariant.cancel',
              params: {
                requestId,
                executionId: state.id,
                jobId: 'check',
                variantJobId: variantOf(state),
              },
            },
            { secretEnv: {}, env: {} },
            executionsDir,
          ),
        ).toMatchObject({ outcome: 'updated' });
        expect(double.sent).toHaveLength(2);
        expect(double.sent[1]).toEqual(double.sent[0]);
        expect(double.sent[0]?.[2]).toMatchObject({
          metadata: { idempotencyKey: requestId },
          execution: {
            pipelineControl: {
              secretEnv: {},
              env: {},
              ...(modelSteps && { codexEnvironment: profile }),
            },
          },
        });
        expect(JSON.stringify(double.sent).includes('codexEnvironment')).toBe(
          modelSteps,
        );
        await unfollowed(state.id);
        expect(double.registrations.size).toBe(0);
      }
    });
  });
});

describe('a control the daemon may not have acted on', () => {
  type Control = Parameters<typeof daemonRoute.controlPipelineInDaemon>[0];
  const RESUME = 'worker.pipeline.execution.resume';
  const RETRY = 'worker.pipeline.execution.retry';
  const UNCONFIRMED = {
    success: false,
    error: PIPELINE_CONTROL_UNCONFIRMED_MESSAGE,
  };
  const CONTROL_FAILED = { payload: { code: 'worker.pipeline.controlFailed' } };
  const refuses = (
    code: `worker.pipeline.${string}`,
    details?: Readonly<Record<string, string>>,
  ): Promise<never> =>
    Promise.reject(
      refusedBy({ kind: 'not_found', code, message: 'Refused.', details }),
    );
  const lost = (): Promise<never> =>
    refuses('worker.pipeline.executionNotFound');
  const refusesLaunch = (): Promise<never> =>
    refuses('worker.pipeline.launchRefused');
  const updated = (executionId: string): Promise<unknown> =>
    Promise.resolve({ outcome: 'updated', execution: { executionId } });
  const outdated = { [RESUME]: 2 };

  function answering(
    answers: readonly ((double: DaemonDouble) => Promise<unknown>)[],
    revisions?: Record<string, number>,
  ): DaemonDouble {
    const double: DaemonDouble = daemon(
      (_name, _params, attempt) =>
        answers[attempt - 1]?.(double) ??
        Promise.reject(new Error('Unexpected daemon call')),
      revisions,
    );
    connect(double);
    return double;
  }
  const launchOf = (call?: SentCall): unknown =>
    call?.[2].execution?.pipelineLaunch;
  async function lostRun(
    name: string,
    later: Steps = [],
    marked = true,
  ): Promise<{
    readonly state: ExecutionState;
    readonly ran: () => string;
    readonly untouched: () => Promise<void>;
    readonly ranHereOnce: () => Promise<ExecutionState>;
  }> {
    const file = join(world.root, `${name}.ran`);
    const state = await pausedRun(name, [
      { run: `echo ran >> '${file}'` },
      ...later,
    ]);
    if (marked) mark(state.id);
    const before = readFileSync(fileOf(state.id));
    const ran = (): string =>
      existsSync(file) ? readFileSync(file, 'utf8') : '';
    return {
      state,
      ran,
      untouched: async (): Promise<void> => {
        expect(ran()).toBe('');
        expect(readFileSync(fileOf(state.id))).toEqual(before);
        expect(await readMark(state.id)).toEqual(marked ? plainMark : null);
      },
      ranHereOnce: async (): Promise<ExecutionState> => {
        const ended = await waitForExecution(executionsDir, state.id, [
          'success',
        ]);
        expect(ran()).toBe('ran\n');
        expect(await readMark(state.id)).toBeNull();
        return ended;
      },
    };
  }
  const settled = (id: string): Promise<void> =>
    eventually(() =>
      expect(getDaemonPipelineExecutionHandle(id)).toBeUndefined(),
    );
  const direct = (
    id: string,
    carry: Partial<daemonRoute.DaemonPipelineControlCarry> = {},
    params: object = {},
    admit?: Parameters<typeof daemonRoute.controlPipelineInDaemon>[3],
  ): ReturnType<typeof daemonRoute.controlPipelineInDaemon> =>
    daemonRoute.controlPipelineInDaemon(
      {
        operation: RESUME,
        params: {
          requestId: randomUUID(),
          executionId: id,
          initiationSource: 'user',
          ...params,
        },
      },
      { secretEnv: {}, env: {}, ...carry },
      executionsDir,
      admit,
    );
  function ownsDaemon(): void {
    swap(
      jest
        .spyOn(pipelineOwner, 'ensureDaemonPipelineOwnerSettlement')
        .mockResolvedValue(undefined),
    );
    swap(
      jest
        .spyOn(definitionOwner, 'registerDaemonDefinitionOwnerRequests')
        .mockImplementation(() => undefined),
    );
  }
  async function launchFor(
    extra: Partial<daemonRoute.DaemonPipelineLaunch['pipelineLaunch']>,
  ): Promise<daemonRoute.DaemonPipelineLaunch> {
    const built = await build([{ run: 'true' }]);
    if (!built.ok) throw new Error(built.reason);
    const { pipelineLaunch } = built.launch;
    return { ...built.launch, pipelineLaunch: { ...pipelineLaunch, ...extra } };
  }
  beforeEach(() => {
    route({
      selectDaemonPipeline: () => false,
      selectDaemonPipelineControl: () => true,
      controlPipelineInDaemon: send,
    });
    send.mockImplementation(daemonRoute.controlPipelineInDaemon);
  });

  it('goes to a daemon that lost the run again, with a launch built from what the app knows now and no secret in it', async () => {
    const { state, untouched } = await lostRun('lost-resume');
    const double = answering([lost, (): Promise<unknown> => updated(state.id)]);
    await resume(state);
    await settled(state.id);
    expect(double.sent).toHaveLength(2);
    const [first, second] = double.sent;
    expect(second?.slice(0, 2)).toEqual(first?.slice(0, 2));
    expect(launchOf(first)).toBeUndefined();
    const launch = launchOf(second);
    expect(launch).toMatchObject({ cwd: world.worktreePath, secretEnv: {} });
    for (const canary of canaries)
      expect(JSON.stringify(launch)).not.toContain(canary);
    await untouched();
  });

  it('is run by the app once the daemon refuses its launch or is too old for one, in the current folder of a moved checkout', async () => {
    const retained = join(world.root, 'lost-retained');
    mkdirSync(retained);
    for (const [name, answers, revisions, moved] of [
      ['refused', [lost, refusesLaunch], undefined, false],
      ['old', [lost], outdated, false],
      ['moved', [], outdated, true],
    ] as const) {
      const { state, ranHereOnce } = await lostRun(`lost-${name}`);
      if (moved)
        change(state.id, {
          cwd: retained,
          repo_path: retained,
          execution_checkout_root: retained,
          target: { ...state.target, path: retained },
        });
      const double = answering(answers, revisions);
      await resume(state);
      expect(await ranHereOnce()).toMatchObject({
        cwd: state.cwd,
        target: state.target,
      });
      expect(double.sent).toHaveLength(answers.length);
      undoAll();
      send.mockImplementation(daemonRoute.controlPipelineInDaemon);
    }
  });

  it('is refused, the run left as it was, when the daemon refuses its folders or may have acted before the connection was lost', async () => {
    for (const [name, answers, error] of [
      [
        'other-folders',
        [lost, (): Promise<never> => refuses('worker.pipeline.controlFailed')],
        CONTROL_FAILED,
      ],
      [
        'drops-twice',
        [
          (double: DaemonDouble): Promise<never> => double.drop(),
          (double: DaemonDouble): Promise<never> => double.drop(false),
        ],
        { message: PIPELINE_CONTROL_UNCONFIRMED_MESSAGE },
      ],
      [
        'never-back',
        [
          (double: DaemonDouble): Promise<never> => {
            swap(
              jest
                .spyOn(daemonAccess, 'getElectronDaemonConnections')
                .mockReturnValue(
                  partial({
                    get: () =>
                      Promise.reject(
                        markUnreachable(new Error('Down.'), 'connection_lost'),
                      ),
                  }),
                ),
            );
            return double.drop(false);
          },
        ],
        { message: PIPELINE_CONTROL_UNCONFIRMED_MESSAGE },
      ],
    ] as const) {
      const { state, untouched } = await lostRun(`lost-${name}`);
      const double = answering(answers);
      await expect(resume(state)).rejects.toMatchObject(error);
      expect(double.sent).toHaveLength(answers.length);
      await untouched();
    }
    const { state, untouched } = await lostRun('lost-older-now');
    const revisions: Record<string, number> = {
      ...WORKER_PIPELINE_CONTROL_SCHEMA_REVISIONS,
    };
    const double = answering(
      [
        (self): Promise<never> => {
          revisions[RESUME] = 1;
          return self.restart();
        },
      ],
      revisions,
    );
    await expect(
      direct(state.id, {
        remoteCommand: true,
        inputAnswers: { approved: true },
      }),
    ).rejects.toThrow(PIPELINE_CONTROL_UNCONFIRMED_MESSAGE);
    expect(double.sent).toHaveLength(1);
    await untouched();
  });

  it.each([
    ['a window', WINDOW_SENDER, false],
    ['Remote Control', REMOTE_CONTROL_SENDER, false],
    ['a window, with an older daemon now', WINDOW_SENDER, true],
  ])(
    'is refused to %s when the daemon restarted before it answered',
    async (_from, sender, older) => {
      const { state, untouched } = await lostRun(
        `lost-reply-${sender}-${older}`,
      );
      const revisions: Record<string, number> = {
        ...WORKER_PIPELINE_EXECUTION_START_SCHEMA_REVISIONS,
        ...WORKER_PIPELINE_CONTROL_SCHEMA_REVISIONS,
      };
      const double = answering(
        [
          (self): Promise<never> => {
            if (older) revisions[RESUME] = 1;
            return self.restart();
          },
          lost,
        ],
        revisions,
      );
      const [asked] = state.pending_pauses;
      expect(
        await invokeIpcFromSender(sender, PIPELINE_CHANNELS.RESUME, state.id, {
          pauseResponses: [
            {
              checkpoint_id: asked?.id,
              job_id: asked?.job_id,
              step_id: asked?.step_id,
              answers: { approved: true },
            },
          ],
        }),
      ).toEqual(UNCONFIRMED);
      expect(double.sent).toHaveLength(2);
      await untouched();
    },
  );

  it('keeps the words of that refusal in a call for one matrix job, which rejects', () => {
    const refused = String(new PipelineControlUnconfirmedError(undefined));
    for (const channel of [
      PIPELINE_CHANNELS.RETRY_MATRIX_JOB,
      PIPELINE_CHANNELS.CANCEL_MATRIX_VARIANT,
    ])
      expect(preservesLegacyErrorText(channel, refused)).toBe(true);
  });

  it('is run by the app after a short drop only while the saved run is as it was, and never starts over twice', async () => {
    const drops = (double: DaemonDouble): Promise<never> => double.drop();
    const same = await lostRun('short-drop');
    const first = answering([drops, lost, refusesLaunch]);
    await resume(same.state);
    await same.ranHereOnce();
    expect(first.sent).toHaveLength(3);

    const changed = await lostRun('short-drop-changed');
    const second = answering([
      (double): Promise<never> => {
        change(changed.state.id, { hidden: true });
        return double.drop();
      },
      lost,
    ]);
    await expect(resume(changed.state)).rejects.toThrow(
      PIPELINE_CONTROL_UNCONFIRMED_MESSAGE,
    );
    expect(second.sent).toHaveLength(2);
    expect(changed.ran()).toBe('');

    const { state, untouched } = await lostRun('short-drop-over');
    rmSync(observed('short-drop-over'));
    const over = `${state.id}-over`;
    const third = answering([
      (double): Promise<never> => {
        copyRun(state.id, over);
        return double.drop();
      },
      lost,
    ]);
    expect(
      await rerunPipelineExecutionFromMain({
        executionId: state.id,
        rerunExecutionId: over,
        getWindow: () => null,
      }),
    ).toEqual(UNCONFIRMED);
    expect(third.sent).toHaveLength(2);
    expect(existsSync(observed('short-drop-over'))).toBe(false);
    await untouched();
  });

  it('sends a launch whose reply was lost again only to the same daemon', async () => {
    const launch = await launchFor({ repositoryActions: 'brokered' });
    const again = await lostRun('launch-reply');
    const same = answering([
      (double): Promise<never> => double.drop(),
      (): Promise<unknown> => updated(again.state.id),
    ]);
    expect(await direct(again.state.id, { launch })).toMatchObject({
      outcome: 'updated',
    });
    expect(same.sent).toHaveLength(2);
    expect(await readMark(again.state.id)).toEqual({
      ...plainMark,
      repositoryActions: true,
    });
    await settled(again.state.id);

    const restarted = await lostRun('launch-restarted');
    const other = answering([(double): Promise<never> => double.restart()]);
    await expect(direct(restarted.state.id, { launch })).rejects.toMatchObject(
      CONTROL_FAILED,
    );
    expect(other.sent).toHaveLength(1);
    await restarted.untouched();
  });

  it('keeps its plan, and what its launch brought, for the next control and for the run that one starts', async () => {
    const { state } = await lostRun('two-controls');
    change(state.id, { planId: 'plan-1' });
    const again = `${state.id}-again`;
    const attach = swap(
      jest
        .spyOn(modelOwner, 'attachDaemonPipelineOwnerRun')
        .mockReturnValue(() => Promise.resolve()),
    );
    const double = answering([
      (): Promise<unknown> => updated(state.id),
      (): Promise<unknown> => {
        copyRun(state.id, again);
        return updated(again);
      },
    ]);
    const launch = await launchFor({
      providerBinaries: { claude: '/claude', codex: '/codex' },
      modelCatalog: freshPinModelRegistrySnapshot('pipeline-launch'),
      claudeWorkerStrictMcp: true,
      codexPlugins: 'owner',
    });
    const appTurns = [
      {
        jobId: 'run',
        stepIndex: 0,
        stepId: 'before',
        action: 'agent-prompt',
        model: 'cursor-default',
      },
    ];
    await direct(state.id, { launch: { ...launch, appTurns } });
    await settled(state.id);
    await daemonRoute.controlPipelineInDaemon(
      {
        operation: RETRY,
        params: {
          requestId: randomUUID(),
          executionId: state.id,
          mode: 'from_start',
          newExecutionId: again,
        },
      },
      { secretEnv: {}, env: {} },
      executionsDir,
    );
    await settled(again);
    expect(double.sent.map((args) => launchOf(args) !== undefined)).toEqual([
      true,
      false,
    ]);
    expect(
      attach.mock.calls.map(([owned]) => [
        owned.executionId,
        owned.claudeWorkerStrictMcp,
        owned.scope().planId,
      ]),
    ).toEqual([
      [state.id, true, 'plan-1'],
      [again, true, 'plan-1'],
    ]);
    for (const id of [state.id, again])
      expect(await readMark(id)).toEqual({
        ...plainMark,
        modelSteps: true,
        codexPlugins: true,
        appTurns,
      });
    expect(await readDaemonLaunchStrictMcp(executionsDir, again)).toBe(true);
    expect(await readDaemonLaunchListsAppTurns(executionsDir, again)).toBe(
      true,
    );

    ownsDaemon();
    mark(state.id, { ownerBound: true });
    attach.mockClear();
    answering([(): Promise<unknown> => updated(state.id)]);
    await direct(state.id);
    await settled(state.id);
    expect(attach.mock.calls.map(([owned]) => owned.scope().planId)).toEqual([
      'plan-1',
    ]);
  });

  it('is left to the app when the daemon is too old for the children, actions, files, models or folders its launch brings', async () => {
    const { state } = await lostRun('launch-members');
    const base = await launchFor({});
    for (const [name, launch, kept, serving] of [
      [
        'children',
        await launchFor({ childWorkflows: 'owner' }),
        { childWorkflows: true },
        15,
      ],
      [
        'actions',
        await launchFor({ runtimeActions: 'check' }),
        { runtimeActions: true },
        16,
      ],
      ['files', { ...base, messageInputs: true as const }, {}, 17],
      [
        'runtime models',
        await launchFor({ runtimeModels: 'owner' }),
        { runtimeModels: true },
        18,
      ],
      [
        'model providers',
        await launchFor({ modelProviders: 'owner' }),
        { modelProviders: true },
        19,
      ],
      ['model turns', await launchFor({ modelTurns: 'owner' }), {}, 20],
      [
        'child folders',
        await launchFor({ childFolders: 'checked' }),
        { childFolders: true },
        21,
      ],
    ] as const)
      for (const revision of [serving - 1, serving]) {
        mark(state.id);
        const served = revision === serving;
        const double = answering([(): Promise<unknown> => updated(state.id)], {
          ...WORKER_PIPELINE_CONTROL_SCHEMA_REVISIONS,
          'worker.pipeline.execution.start': revision,
        });
        const result = await direct(state.id, { launch });
        expect([name, revision, result?.outcome]).toEqual([
          name,
          revision,
          served ? 'updated' : undefined,
        ]);
        expect(double.sent).toHaveLength(served ? 1 : 0);
        expect(await readMark(state.id)).toEqual({
          ...plainMark,
          ...(served && kept),
        });
        await settled(state.id);
      }
  });

  it("sends a launch without the values of its Codex environment, which only the control itself carries, and no control that brings a launch it can't take", async () => {
    const { state, ran } = await lostRun('launch-codex-secrets');
    const logicalWorkspaceEnvironmentId = 'pipeline:secrets';
    const double = answering([(): Promise<unknown> => updated(state.id)]);
    await direct(state.id, {
      launch: await launchFor({
        codexEnvironment: {
          environment: { SECRET_KEY: canaries[0] ?? '' },
          logicalWorkspaceEnvironmentId,
        },
      }),
    });
    await settled(state.id);
    expect(double.sent).toHaveLength(1);
    expect(launchOf(double.sent[0])).toMatchObject({
      codexEnvironment: { environment: {}, logicalWorkspaceEnvironmentId },
    });
    expect(JSON.stringify(launchOf(double.sent[0]))).not.toContain(canaries[0]);

    const launch = { ...(await launchFor({})), messageInputs: true as const };
    const sent = { requestId: 'too-old', executionId: state.id };
    const older = answering([], {
      ...WORKER_PIPELINE_CONTROL_SCHEMA_REVISIONS,
      'worker.pipeline.execution.start': 16,
    });
    for (const control of [
      { operation: RETRY, params: { ...sent, mode: 'failed_only' } },
      {
        operation: 'worker.pipeline.matrixJob.retry',
        params: { ...sent, jobId: 'check', mode: 'failed' },
      },
      {
        operation: 'worker.pipeline.matrixVariant.cancel',
        params: { ...sent, jobId: 'check', variantJobId: 'check-0' },
      },
    ] as const)
      expect(
        await daemonRoute.controlPipelineInDaemon(
          control,
          { secretEnv: {}, env: {}, launch },
          executionsDir,
        ),
      ).toBeNull();
    expect(older.sent).toEqual([]);
    expect(ran()).toBe('');
  });

  it('is answered from its receipt or the run it started when the daemon had acted, and otherwise left to the app', async () => {
    const { state } = await lostRun('acted-on');
    const over = `${state.id}-again`;
    const receipt = (id: string): unknown =>
      change(state.id, { portal_command_ids: [id] });
    const local = (): unknown => receipt('local:sent');
    const sent = { requestId: 'sent', executionId: state.id };
    const failedOnly: Control = {
      operation: RETRY,
      params: { ...sent, mode: 'failed_only' },
    };
    const rows: readonly (readonly [
      Control,
      () => unknown,
      string | null,
      true?,
    ])[] = [
      [failedOnly, local, state.id],
      [
        { operation: RESUME, params: { ...sent, initiationSource: 'user' } },
        local,
        state.id,
      ],
      [
        {
          operation: 'worker.pipeline.matrixJob.retry',
          params: { ...sent, jobId: 'run', mode: 'failed' },
        },
        local,
        state.id,
      ],
      [
        {
          operation: RETRY,
          params: { ...sent, mode: 'from_start', newExecutionId: over },
        },
        (): unknown => copyRun(state.id, over, { rerun_source_id: state.id }),
        over,
      ],
      [
        { operation: RESUME, params: { ...sent, initiationSource: 'portal' } },
        (): unknown => receipt('sent'),
        state.id,
        true,
      ],
      [failedOnly, (): unknown => receipt('local:earlier'), null],
      [failedOnly, (): unknown => receipt('sent'), null],
    ];
    for (const [control, acts, target, remoteCommand] of rows) {
      change(state.id, { portal_command_ids: [] });
      const double = answering([
        (self): Promise<never> => {
          acts();
          return target === null ? self.drop() : self.restart();
        },
        lost,
      ]);
      const answer = await daemonRoute.controlPipelineInDaemon(
        control,
        { secretEnv: {}, env: {}, ...(remoteCommand && { remoteCommand }) },
        executionsDir,
      );
      if (target === null) expect(answer).toBeNull();
      else
        expect(answer).toMatchObject({
          outcome: 'started',
          state: { id: target },
        });
      expect(double.sent).toHaveLength(2);
      expect(double.sent[1]).toEqual(double.sent[0]);
      await settled(target ?? state.id);
    }
  });

  describe('that may keep who started the run', () => {
    const noting = (
      id: string,
      order: string[],
      operation: string,
      revision: number,
    ): DaemonDouble =>
      answering(
        [
          (): Promise<unknown> => {
            order.push('sent');
            return updated(id);
          },
        ],
        { [operation]: revision },
      );

    it.each([
      ['execution', 5, true],
      ['execution', 4, undefined],
      ['matrixJob', 4, true],
      ['matrixJob', 3, undefined],
    ] as const)(
      "takes a %s retry at revision %i, and the run no longer counts as a person's when the daemon is too old to know who may keep the starter",
      async (what, revision, keeps) => {
        const { state } = await lostRun(`starter-${what}-${revision}`);
        const order: string[] = [];
        const double = noting(
          state.id,
          order,
          `worker.pipeline.${what}.retry`,
          revision,
        );
        const target = { requestId: randomUUID(), executionId: state.id };
        await daemonRoute.controlPipelineInDaemon(
          what === 'execution'
            ? {
                operation: RETRY,
                params: { ...target, mode: 'failed_only' },
              }
            : {
                operation: 'worker.pipeline.matrixJob.retry',
                params: { ...target, jobId: 'check', mode: 'failed' },
              },
          {
            secretEnv: {},
            env: {},
            keepsStarter: {
              onUnproven: async (): Promise<void> => {
                await new Promise((resolve) => setTimeout(resolve, 20));
                order.push('noted');
              },
            },
          },
          executionsDir,
        );
        await settled(state.id);
        expect(double.sent).toHaveLength(1);
        expect(
          partial<{ keepsStarter?: true }>(
            double.sent[0]?.[2].execution?.pipelineControl,
          ).keepsStarter,
        ).toBe(keeps);
        expect(order).toEqual(keeps ? ['sent'] : ['noted', 'sent']);
      },
    );

    it.each([
      ['execution', 4, 'notes it first'],
      ['matrixJob', 3, 'notes it first'],
      ['execution', 4, 'cannot note it'],
      ['matrixJob', 3, 'cannot note it'],
    ] as const)(
      'sends a %s retry at revision %i, too old to know who may keep the starter, only once the app %s',
      async (what, revision, notes) => {
        const canNote = notes === 'notes it first';
        const { state, ran } = await lostRun(
          `noted-${what}-${canNote ? 'first' : 'never'}`,
        );
        change(state.id, {
          initiator: {
            kind: 'automation',
            automationId: 'schedule-1',
            startedWithoutAgent: 'proof',
          },
        });
        const order: string[] = [];
        const { getAutomationsService } =
          await import('../../automations/service');
        swap(
          jest
            .spyOn(getAutomationsService(), 'noteUnprovenResume')
            .mockImplementation((id) => {
              order.push(`noted ${id}`);
              if (!canNote) throw new Error('The note was not written.');
            }),
        );
        const double = noting(
          state.id,
          order,
          `worker.pipeline.${what}.retry`,
          revision,
        );
        const asked = {
          keepsStarter: true as const,
          getWindow: (): null => null,
        };
        const pressed = async (): Promise<void> => {
          if (what === 'matrixJob') {
            await retryMatrixJobFromMain({
              request: {
                executionId: state.id,
                jobId: 'check',
                mode: 'failed',
              },
              ...asked,
            });
            return;
          }
          const result = await retryPipelineExecutionFromMain({
            executionId: state.id,
            ...asked,
          });
          if (!result.success) throw new Error(result.error);
        };
        if (canNote) {
          await pressed();
          await settled(state.id);
          expect(order).toEqual([`noted ${state.id}`, 'sent']);
        } else {
          await expect(pressed()).rejects.toThrow();
          expect(order).not.toContain('sent');
          expect(order).toContain(`noted ${state.id}`);
        }
        expect(double.sent).toHaveLength(canNote ? 1 : 0);
        expect(ran()).toBe('');
      },
    );
  });

  describe('of a child of a run the daemon executed', () => {
    async function childRun(name: string): Promise<
      Awaited<ReturnType<typeof lostRun>> & {
        readonly parentId: string;
      }
    > {
      const { id: parentId } = await pausedRun(`${name}-parent`);
      mark(parentId);
      const child = await lostRun(name);
      await daemonRoute.forgetDaemonRun(executionsDir, child.state.id);
      change(child.state.id, {
        parent_execution_id: parentId,
        nesting_depth: 1,
      });
      return { ...child, parentId };
    }

    it('resumes it there with a launch, the first time and the next, and never retries it or starts it over', async () => {
      const { state, ran } = await childRun('child-there');
      const before = readFileSync(fileOf(state.id));
      expect(await retry(state.id)).toEqual({
        success: false,
        error: 'Only root executions can be retried',
      });
      expect(
        await rerunPipelineExecutionFromMain({
          executionId: state.id,
          getWindow: () => null,
        }),
      ).toEqual({
        success: false,
        error: 'Only root executions can be rerun',
      });
      const resumed = (): Promise<unknown> => updated(state.id);
      const double = answering([resumed, resumed]);
      for (const sent of [1, 2]) {
        await resume(state);
        await settled(state.id);
        expect(double.sent).toHaveLength(sent);
        const [operation, , options] = double.sent[sent - 1] ?? [];
        expect(operation).toBe(RESUME);
        expect(options?.execution?.pipelineLaunch).toMatchObject({
          cwd: world.worktreePath,
          secretEnv: {},
        });
        expect(options?.execution?.pipelineLaunch).not.toHaveProperty(
          'ownerBound',
        );
      }
      expect(ran()).toBe('');
      expect(readFileSync(fileOf(state.id))).toEqual(before);
      expect(await readMark(state.id)).toEqual(plainMark);
    });

    it.each([
      ['that knows who may keep the starter', 5, true],
      ['too old to know who may keep the starter', 4, undefined],
    ] as const)(
      'goes to a daemon %s, claimed at its saved state, when it has a parent the app ran',
      async (_which, revision, keeps) => {
        const { state, parentId, ran } = await childRun(
          `child-app-parent-${revision}`,
        );
        change(state.id, {
          initiator: { kind: 'automation', automationId: 'schedule-1' },
        });
        await daemonRoute.forgetDaemonRun(executionsDir, parentId);
        const double = answering([(): Promise<unknown> => updated(state.id)], {
          [RESUME]: revision,
        });
        await resume(state, { keepsStarter: true });
        await settled(state.id);
        expect(double.sent).toHaveLength(1);
        const execution = double.sent[0]?.[2].execution;
        const control = partial<{
          claimRevision?: string;
          keepsStarter?: true;
        }>(execution?.pipelineControl);
        expect(control.claimRevision).toEqual(expect.any(String));
        expect(control.keepsStarter).toBe(keeps);
        expect(execution?.pipelineLaunch).toMatchObject({
          cwd: world.worktreePath,
          secretEnv: {},
        });
        expect(ran()).toBe('');
      },
    );

    it('goes on in the app, with the daemon never claimed, when the daemon could not take the child', async () => {
      const folder = {
        cwd: world.sourceRepo,
        repo_path: world.sourceRepo,
        scope: 'directory',
        target: { scope: 'directory', path: world.sourceRepo },
        execution_checkout_root: undefined,
        worktree_id: undefined,
      };
      for (const [name, fields, parentFields, how] of [
        ['no-depth', { nesting_depth: undefined }, {}],
        ['running-parent', {}, { status: 'running' }],
        ['saved-no-depth', { nesting_depth: undefined }, {}, 'saved'],
        ['saved-running-parent', {}, { status: 'running' }, 'saved'],
        [
          'trigger',
          {
            event_name: 'task_ready',
            rerun_context: {
              event_data: { task_ready: { task_text: 'Do it' } },
            },
          },
          {},
        ],
        ['folder', folder, folder],
        ['older-daemon', {}, {}, 'refuses'],
      ] as const) {
        const { state, parentId, ranHereOnce } = await childRun(
          `child-${name}`,
        );
        change(state.id, fields);
        change(parentId, parentFields);
        if (how === 'saved')
          await daemonRoute.forgetDaemonRun(executionsDir, parentId);
        const double = answering([refusesLaunch]);
        ownerPossible.mockReturnValue(false);
        const claim = swap(
          jest
            .spyOn(daemonOwner, 'getDaemonOwnerSession')
            .mockRejectedValue(new Error('Nothing may claim the daemon.')),
        );
        claim.mockClear();
        await resume(state);
        await ranHereOnce();
        if (how !== 'refuses') expect(claim).not.toHaveBeenCalled();
        expect([name, double.sent.length]).toEqual([
          name,
          how === 'refuses' ? 1 : 0,
        ]);
        change(parentId, { status: 'cancelled' });
      }
    });
  });

  describe('of a saved run no daemon has had', () => {
    let routes: jest.SpyInstance;
    beforeEach(() => {
      ownsDaemon();
      routes = swap(
        jest
          .spyOn(routeTelemetry, 'recordDaemonRoute')
          .mockImplementation(() => undefined),
      );
    });
    const started = (executionId: string): Promise<unknown> =>
      Promise.resolve({ outcome: 'started', execution: { executionId } });
    const savedRun = (
      name: string,
      later?: Steps,
    ): ReturnType<typeof lostRun> => lostRun(name, later, false);

    it.each([
      ...everyControl.map((control) => [...control, false] as const),
      ...everyControl
        .filter(([name]) => name !== 'retry' && name !== 'start over')
        .map((control) => [...control, true] as const),
    ])(
      'goes there by a %s with the revision the app checked, and is never run here (failed: %s, %p, child: %s)',
      async (name, fail, act, isChild) => {
        const state = await matrixRun(
          `saved-${name.replaceAll(' ', '-')}-${isChild}`,
          ['only'],
          { fail },
        );
        if (isChild) {
          const { id } = await pausedRun('saved-parent');
          change(state.id, { parent_execution_id: id, nesting_depth: 1 });
        }
        const tracker = brandEnvName('ISSUE_TRACKER_IN_EFFECT');
        const before = change(state.id, {
          env: { ...state.env, [tracker]: 'unreadable' },
        });
        const target = name === 'start over' ? `${state.id}-over` : state.id;
        const checked = await executionStore.loadExecutionClaim(
          state.id,
          executionsDir,
        );
        expect(checked?.claim).toEqual(anyString);
        const double = answering([
          (): Promise<unknown> => {
            if (target !== state.id) copyRun(state.id, target);
            return started(target);
          },
        ]);
        await act(state);
        await settled(target);
        expect(double.sent).toHaveLength(1);
        expect(double.sent[0]?.[2].execution).toMatchObject({
          pipelineControl: { claimRevision: checked?.claim },
          pipelineLaunch: {
            cwd: world.worktreePath,
            secretEnv: {},
            env: { [tracker]: '' },
          },
        });
        if (isChild)
          expect(launchOf(double.sent[0])).not.toHaveProperty('ownerBound');
        expect(readFileSync(fileOf(state.id))).toEqual(before);
        expect(await readMark(target)).not.toBeNull();
        if (target !== state.id) expect(await readMark(state.id)).toBeNull();
        expect(routes.mock.calls).toEqual([['saved_workflows', 'served']]);
      },
    );

    it('is run here once when the daemon is too old for that, refuses it or cannot be reached', async () => {
      for (const [name, answers, revisions, reason] of [
        ['old', [], WORKER_PIPELINE_CONTROL_LAUNCH_REVISIONS, 'version_skew'],
        ['refused', [refusesLaunch], undefined, 'refused'],
        ['unreachable', [], undefined, 'unreachable'],
      ] as const) {
        const { state, ranHereOnce } = await savedRun(`saved-${name}`);
        const double = answering(answers, revisions);
        if (name === 'unreachable')
          jest
            .mocked(daemonAccess.getElectronDaemonConnections)
            .mockReturnValue(
              partial({
                get: () =>
                  Promise.reject(
                    markUnreachable(new Error('No daemon.'), 'connect_timeout'),
                  ),
              }),
            );
        routes.mockClear();
        await resume(state);
        await ranHereOnce();
        expect(double.sent).toHaveLength(answers.length);
        expect(routes.mock.calls).toEqual([['saved_workflows', reason]]);
      }
    });

    it('is sent again unchanged to the same daemon when its answer was lost, and refused once that restarted', async () => {
      const again = await savedRun('saved-answer-lost');
      const same = answering([
        (double): Promise<never> => double.drop(),
        (): Promise<unknown> => started(again.state.id),
      ]);
      await resume(again.state);
      await settled(again.state.id);
      expect(same.sent).toHaveLength(2);
      expect(same.sent[1]).toEqual(same.sent[0]);
      expect(again.ran()).toBe('');
      expect(await readMark(again.state.id)).not.toBeNull();

      const refused = await savedRun('saved-daemon-restarted');
      const other = answering([(double): Promise<never> => double.restart()]);
      await expect(resume(refused.state)).rejects.toThrow(
        PIPELINE_CONTROL_UNCONFIRMED_MESSAGE,
      );
      expect(other.sent).toHaveLength(1);
      await refused.untouched();
    });

    it('is sent once for a double click, and refused when the run changed after the app checked it', async () => {
      const twice = await savedRun('saved-double-click');
      const answer = Promise.withResolvers<void>();
      const double = answering([
        async (): Promise<unknown> => {
          await answer.promise;
          return started(twice.state.id);
        },
      ]);
      const first = resume(twice.state);
      await eventually(() => expect(double.sent).toHaveLength(1));
      await expect(resume(twice.state)).rejects.toThrow(
        'Another control of this workflow run is under way.',
      );
      answer.resolve();
      await first;
      await settled(twice.state.id);
      expect(double.sent).toHaveLength(1);
      expect(twice.ran()).toBe('');

      const changed = await savedRun('saved-changed');
      const message = 'This workflow run changed, so nothing was started.';
      answering([
        (): Promise<never> =>
          Promise.reject(
            refusedBy({
              kind: 'conflict',
              code: 'worker.pipeline.controlFailed',
              message,
              details: { claim: 'run-changed' },
            }),
          ),
      ]);
      await expect(resume(changed.state)).rejects.toThrow(message);
      await changed.untouched();
    });

    it('runs nowhere once it is stopped while its launch is built', async () => {
      for (const [act, build] of [
        [cancelVariant, 'throws'],
        [cancelVariant, 'gives up'],
        [resume, 'gives up'],
      ] as const) {
        const state = await matrixRun('saved-stopped', ['only']);
        const before = readFileSync(fileOf(state.id));
        const stop = new AbortController();
        const stage = host.stagePipelineControl;
        const staged = swap(
          jest
            .spyOn(host, 'stagePipelineControl')
            .mockImplementation((requestId, launch) =>
              stage(requestId, (dispatched, signal, secrets) =>
                launch(
                  dispatched,
                  AbortSignal.any([signal, stop.signal]),
                  secrets,
                ),
              ),
            ),
        );
        const built = swap(
          jest
            .spyOn(relaunches, 'buildSavedRunLaunch')
            .mockImplementation(() => {
              stop.abort();
              return build === 'throws'
                ? Promise.reject(new Error('Stopped while building.'))
                : Promise.resolve({ ok: false, reason: 'launch_failed' });
            }),
        );
        const double = answering([]);
        await expect(act(state)).rejects.toThrow(
          'The operation was cancelled.',
        );
        staged.mockRestore();
        built.mockRestore();
        expect(double.sent).toEqual([]);
        expect(readFileSync(fileOf(state.id))).toEqual(before);
        expect(await readMark(state.id)).toBeNull();
      }
    });

    const withStep = (state: ExecutionState, step: object): ExecutionState => {
      const { run: job } = state.jobs;
      if (!job?.steps.before) throw new Error('Missing step');
      const before = { ...job.steps.before, ...step };
      return {
        ...state,
        jobs: { run: { ...job, steps: { ...job.steps, before } } },
      };
    };
    const checkpoint = (harness: string): object => ({
      agent_recovery: {
        version: 2,
        reason_id: randomUUID(),
        action: 'agent-prompt',
        provider: harness,
        harness,
        session_id: 'session-1',
        had_agent_activity: true,
        strategy: 'continue_session',
        recovery_count: 0,
        paused_at: new Date(0).toISOString(),
        failure_message: 'Usage limit',
      },
    });

    it('stays here while this app runs it, or when only the app can go on with it, as with a Claude session of the terminal', async () => {
      const { state, ranHereOnce } = await savedRun('saved-kept');
      const { id: parentId } = await pausedRun('saved-kept-parent');
      const double = answering([]);
      executionRegistry.reserveExecution(state.id);
      try {
        expect(await resume(state)).toMatchObject({
          status: 'already-running',
        });
        change(state.id, { parent_execution_id: parentId, nesting_depth: 1 });
        mark(state.id);
        expect(await resume(state)).toMatchObject({
          status: 'already-running',
        });
      } finally {
        executionRegistry.releaseExecutionReservation(state.id);
      }
      const inTerminal = withStep(state, { agentTerminalMode: true });
      const shared = {
        shared_pipeline_source: { cachedPipelinePath: 'shared.yml' },
      };
      for (const [fields, reason, failedOnly = false] of rows<
        [object, string | null, boolean?]
      >([
        [{}, null, true],
        [inTerminal, 'terminal_mode'],
        [{ execution_context: undefined }, 'no_owner'],
        [{ project_id: undefined }, 'scope'],
        [{ worktree_id: undefined }, 'scope'],
        [{ parent_execution_id: 'parent' }, 'child_run'],
        [shared, 'shared_retry', true],
        [shared, null],
        [withStep(state, checkpoint('claude')), 'terminal_mode'],
        [
          withStep(state, {
            ...checkpoint('claude'),
            agentTerminalMode: false,
          }),
          null,
        ],
        [withStep(state, checkpoint('codex')), null],
      ]))
        expect([
          fields,
          relaunches.savedRunKeptInApp({ ...state, ...fields }, failedOnly),
        ]).toEqual([fields, reason]);
      await daemonRoute.forgetDaemonRun(executionsDir, state.id);
      change(state.id, {
        jobs: inTerminal.jobs,
        parent_execution_id: undefined,
        nesting_depth: undefined,
      });
      await resume(state);
      await ranHereOnce();
      expect(double.sent).toEqual([]);
    });

    it('never takes a missing launch record as proof that the daemon ran a child with a Claude session', async () => {
      const { id: parentId } = await pausedRun('saved-session-parent');
      mark(parentId);
      for (const agentTerminalMode of [undefined, false]) {
        const { state } = await savedRun('saved-session');
        change(state.id, {
          ...withStep(state, { ...checkpoint('claude'), agentTerminalMode }),
          parent_execution_id: parentId,
          nesting_depth: 1,
        });
        const inApp = swap(
          jest
            .spyOn(host.pipelineExecutorControls, 'resume')
            .mockRejectedValue(new Error('Stopped before the run went on.')),
        );
        const double = answering([(): Promise<unknown> => started(state.id)]);
        await outcome(resume(state));
        await settled(state.id);
        const there = agentTerminalMode === false;
        expect([inApp.mock.calls.length, double.sent.length]).toEqual(
          there ? [0, 1] : [1, 0],
        );
        inApp.mockRestore();
      }
    });

    it('is taken only when every path in its file is inside the folders the daemon verified', async () => {
      const { state } = await savedRun('saved-paths');
      const outside = resolve(realpathSync(world.root), '..');
      const link = join(world.worktreePath, 'saved-paths-link');
      symlinkSync(outside, link, 'junction');
      cleanups.push(() => rmSync(link));
      const place = {
        params: {
          runScope: 'worktree' as const,
          workspaceId: GOLDEN_WORKSPACE_ID,
          worktreeId: GOLDEN_WORKTREE_ID,
        },
        launch: { cwd: world.worktreePath },
        savedRoots: [world.worktreePath, world.root].map((path) =>
          realpathSync(path),
        ),
      };
      expect(await savedRunStaysInside(state, place)).toBe(true);
      for (const moved of [
        { pipeline_file_dir: outside },
        { pipeline_file_dir: link },
        { global_workspace_dir: outside },
        { worktree_id: 'another-worktree', target: undefined },
      ])
        expect([
          moved,
          await savedRunStaysInside({ ...state, ...moved }, place),
        ]).toEqual([moved, false]);
      expect(
        await savedRunStaysInside(state, { ...place, savedRoots: undefined }),
      ).toBe(false);
    });

    const at = (revision: number): Record<string, number> => ({
      ...WORKER_PIPELINE_CONTROL_SCHEMA_REVISIONS,
      'worker.pipeline.execution.start': revision,
    });

    it('goes there strict about the tools of Claude, or with its plan file, only from the revision that takes them', async () => {
      const plan = join(world.worktreePath, 'saved-plan.md');
      writeFileSync(plan, '# Edited since\n');
      cleanups.push(() => rmSync(plan));
      turnOffClaudeWorkers();
      for (const [name, needed, reason, later, fields, brings] of [
        [
          'strict',
          12,
          'terminal_mode',
          [{ ...agent, if: 'failure()' }],
          {},
          { claudeWorkerStrictMcp: true },
        ],
        [
          'plan',
          13,
          'trigger',
          [],
          {
            event_name: 'plan_ready',
            event_data: { plan_ready: { plan_path: plan } },
            rerun_context: {
              event_data: { plan_ready: { plan_text: '# Plan\n' } },
            },
          },
          { planPath: realpathSync(plan) },
        ],
      ] as const)
        for (const revision of [needed - 1, needed]) {
          const { state, ran, ranHereOnce } = await savedRun(
            `saved-${name}-${revision}`,
            later,
          );
          change(state.id, fields);
          const taken = revision === needed;
          const double = answering(
            taken ? [(): Promise<unknown> => started(state.id)] : [],
            at(revision),
          );
          routes.mockClear();
          await resume(state);
          expect(routes.mock.calls).toEqual([
            ['saved_workflows', taken ? 'served' : reason],
          ]);
          if (!taken) {
            await ranHereOnce();
            continue;
          }
          await settled(state.id);
          expect(launchOf(double.sent[0])).toMatchObject(brings);
          expect(ran()).toBe('');
        }
    });

    it('goes there with the Codex plugins the app prepares only from the revision that takes them, remembered for its next control', async () => {
      const { state } = await savedRun('saved-plugins');
      const built = (
        revision: number,
      ): ReturnType<typeof buildSavedRunLaunch> => {
        answering([], { 'worker.pipeline.execution.start': revision });
        return buildSavedRunLaunch(
          {
            ...state,
            pipeline_snapshot: normalizePipeline(
              parsePipelineText(
                JSON.stringify({
                  ...parsePipelineText(
                    workflow({
                      run: {
                        steps: [
                          {
                            ...codex,
                            with: {
                              ...codex.with,
                              plugin_collection_id: 'review',
                            },
                          },
                        ],
                      },
                    }),
                  ),
                  plugin_collections: [
                    { id: 'review', name: 'Review', defaults: [] },
                  ],
                }),
              ),
            ),
            resolved_plugin_collections: {
              review: {
                selections: {
                  collectionIds: [],
                  skillRefs: [
                    { sourceId: 'builtin:app', skillName: 'code-review' },
                  ],
                  pluginRefs: [],
                },
                missingOptionalDefaults: [],
                unresolvedRequiredDefaults: [],
              },
            },
          },
          {
            runtime: createElectronExecutionRuntime(),
            env: {},
            claudeWorkerStrictMcp: false,
          },
        );
      };
      expect(await built(13)).toEqual({
        ok: false,
        reason: 'plugin_collections',
      });
      const taken = await built(14);
      if (!taken.ok) throw new Error(taken.reason);
      expect(taken.launch.pipelineLaunch).toMatchObject({
        ownerBound: true,
        codexPlugins: 'owner',
      });
      answering([(): Promise<unknown> => started(state.id)]);
      expect(await direct(state.id, { launch: taken.launch })).toMatchObject({
        outcome: 'started',
      });
      await settled(state.id);
      expect(await readMark(state.id)).toMatchObject({ codexPlugins: true });
    });

    it('is run here when its models are known only as it runs and commits now prefer Codex, which its launch could not cover', async () => {
      await prefer('commitGenerationModel', 'gpt-5.5');
      const model = '${{ steps.before.outputs.model }}';
      const { state, ranHereOnce } = await savedRun('saved-commit-model', [
        { ...agent, if: 'failure()', with: { prompt: 'hi', model } },
      ]);
      const double = answering([]);
      await resume(state);
      await ranHereOnce();
      expect(double.sent).toEqual([]);
      expect(routes.mock.calls).toEqual([
        ['saved_workflows', 'commit_preference'],
      ]);
    });
  });

  describe('of a run with a Claude step, as strict about its tools as the app now is', () => {
    const START = 'worker.pipeline.execution.start';
    const at = (revision: number): Record<string, number> => ({
      ...WORKER_PIPELINE_CONTROL_SCHEMA_REVISIONS,
      [START]: revision,
    });
    const owners: (boolean | undefined)[] = [];
    let onOwner: () => void;
    let turnedOff: jest.SpyInstance<boolean>;
    beforeEach(() => {
      ownsDaemon();
      owners.length = 0;
      onOwner = (): void => undefined;
      swap(
        jest
          .spyOn(modelOwner, 'attachDaemonPipelineOwnerRun')
          .mockImplementation(({ claudeWorkerStrictMcp }) => {
            owners.push(claudeWorkerStrictMcp);
            onOwner();
            return (): Promise<void> => Promise.resolve();
          }),
      );
      turnedOff = swap(
        jest.spyOn(claudeWorkers, 'isClaudePipelineWorkerTurnedOff'),
      );
    });
    async function agentRun(
      name: string,
      saved: boolean,
    ): ReturnType<typeof lostRun> {
      const lostOne = await lostRun(name, [{ ...agent, if: 'failure()' }]);
      const { id } = lostOne.state;
      mark(id, { modelSteps: true, desktopNodeRuntime: true });
      await recordDaemonLaunchCatalog(executionsDir, id, {}, saved);
      return lostOne;
    }
    const savedStrict = (id: string): Promise<boolean | null> =>
      readDaemonLaunchStrictMcp(executionsDir, id);
    const brought = ({ sent }: DaemonDouble): (boolean | undefined)[] =>
      sent.map((call) => {
        const launch = call[2].execution?.pipelineLaunch;
        return launch && launch.claudeWorkerStrictMcp === true;
      });
    async function strictLaunch(
      state: ExecutionState,
      claudeWorkerStrictMcp: boolean,
      ranInDaemon?: boolean,
    ): Promise<daemonRoute.DaemonPipelineLaunch | null> {
      return buildDaemonPipelineRelaunch(state, {
        runtime: createElectronExecutionRuntime(),
        env: {},
        claudeWorkerStrictMcp,
        ...(ranInDaemon !== undefined && { ranInDaemon }),
      });
    }

    it('stays strict when a new launch brings it back, for its next control too', async () => {
      const { state, ran } = await agentRun('strict-lost', true);
      const answer = (): Promise<unknown> => updated(state.id);
      const double = answering([lost, answer, answer], at(12));
      turnedOff.mockReturnValue(true);
      for (const calls of [2, 3]) {
        await resume(state);
        await settled(state.id);
        expect(double.sent).toHaveLength(calls);
        expect(await savedStrict(state.id)).toBe(true);
      }
      expect(brought(double)).toEqual([undefined, true, undefined]);
      expect(owners).toEqual([true, true, true]);
      expect(ran()).toBe('');
    });

    it('answers what the run asks by the launch the daemon got: the one a control brought, or the saved one when a hold kept that back', async () => {
      for (const [strict, admitted] of [
        [true, 'send'],
        [false, 'send'],
        [true, 'holdPaused'],
      ] as const) {
        const { state } = await agentRun('strict-owner', !strict);
        const before = await readMark(state.id);
        const double = answering(
          [(): Promise<unknown> => updated(state.id)],
          at(12),
        );
        const launch = await strictLaunch(state, strict);
        if (!launch) throw new Error('Missing launch');
        owners.length = 0;
        expect(
          await direct(state.id, { launch }, {}, () => admitted),
        ).toMatchObject({ outcome: 'updated' });
        await settled(state.id);
        const held = admitted === 'holdPaused';
        expect(brought(double)).toEqual([held ? undefined : strict]);
        expect(await savedStrict(state.id)).toBe(held ? !strict : strict);
        if (held) expect(await readMark(state.id)).toEqual(before);
        else expect(owners).toEqual([strict]);
      }
    });

    it('is run here once when a daemon that cannot be strict takes the place of the one it was meant for', async () => {
      turnedOff.mockReturnValue(true);
      for (const during of [false, true]) {
        const { state, ranHereOnce } = await agentRun(
          `strict-replaced-${during}`,
          true,
        );
        const revisions = at(12);
        const older = (): void => {
          revisions[START] = 11;
        };
        swap(
          jest
            .spyOn(daemonConnection, 'isElectronDaemonPreForwardRefusal')
            .mockReturnValue(during),
        );
        owners.length = 0;
        onOwner = (): void => {
          if (!during && owners.length === 2) older();
        };
        const double = answering(
          [
            lost,
            (self): Promise<never> => {
              older();
              return self.restart();
            },
          ],
          revisions,
        );
        await resume(state);
        await ranHereOnce();
        expect(owners).toHaveLength(2);
        expect(double.sent).toHaveLength(during ? 2 : 1);
      }
    });

    it('is no longer vouched for once nobody knows which launch the daemon holds, or the app takes it over', async () => {
      const { state } = await agentRun('strict-unsettled', true);
      const double = answering(
        [
          (): Promise<never> => refuses('worker.pipeline.controlFailed'),
          (): Promise<unknown> => updated(state.id),
        ],
        at(12),
      );
      turnedOff.mockReturnValue(false);
      await expect(resume(state)).rejects.toMatchObject(CONTROL_FAILED);
      expect(await savedStrict(state.id)).toBeNull();
      turnedOff.mockReturnValue(true);
      await resume(state);
      await settled(state.id);
      expect(brought(double)).toEqual([false, true]);
      expect(await savedStrict(state.id)).toBe(true);

      const taken = await agentRun('strict-taken-over', false);
      swap(
        jest
          .spyOn(host.pipelineExecutorControls, 'resume')
          .mockRejectedValue(new Error('Stopped before the run went on.')),
      );
      const older = answering([], at(11));
      await expect(resume(taken.state)).rejects.toThrow(
        'Stopped before the run went on.',
      );
      expect(older.sent).toEqual([]);
      expect(await savedStrict(taken.state.id)).toBeNull();
    });

    it('is saved for both runs of a start over, and for a cancelled matrix job only when that started the run', async () => {
      const { state } = await agentRun('strict-start-over', true);
      const over = `${state.id}-over`;
      copyRun(state.id, over);
      answering(
        [over, state.id].map((id) => (): Promise<unknown> => updated(id)),
        at(12),
      );
      const launch = await strictLaunch(state, false);
      if (!launch) throw new Error('Missing launch');
      const sent = { requestId: over, executionId: state.id };
      const control = async (asked: Control): Promise<void> => {
        await daemonRoute.controlPipelineInDaemon(
          asked,
          { secretEnv: {}, env: {}, launch },
          executionsDir,
        );
        await settled(over);
        await settled(state.id);
      };
      await control({
        operation: RETRY,
        params: { ...sent, mode: 'from_start', newExecutionId: over },
      });
      expect(await savedStrict(over)).toBe(false);
      expect(await savedStrict(state.id)).toBe(false);
      await control({
        operation: 'worker.pipeline.matrixVariant.cancel',
        params: {
          ...sent,
          requestId: `${over}-cancel`,
          jobId: 'run',
          variantJobId: 'run',
        },
      });
      expect(await savedStrict(state.id)).toBeNull();
    });

    it('continues a saved Claude session there only when that cannot be from the terminal', async () => {
      const { state } = await agentRun('strict-session', true);
      const { run: job } = state.jobs;
      if (!job) throw new Error('Missing job');
      connect(daemon(() => Promise.reject(new Error('Unexpected.')), at(12)));
      for (const [ranInDaemon, agentTerminalMode, taken] of [
        [true, undefined, true],
        [false, undefined, false],
        [true, true, false],
        [false, false, true],
      ] as const) {
        const paused = partial<ExecutionState>({
          ...state,
          jobs: {
            run: {
              ...job,
              steps: {
                ...job.steps,
                agent: {
                  status: 'paused',
                  outputs: {},
                  dynamic_env: {},
                  agentTerminalMode,
                  agent_recovery: {
                    version: 2,
                    reason_id: 'usage_limit',
                    action: 'agent-prompt',
                    provider: 'claude',
                    harness: 'claude',
                    step_id: 'agent',
                    session_id: 'session-1',
                    had_agent_activity: true,
                    strategy: 'continue_session',
                    recovery_count: 0,
                    paused_at: new Date(0).toISOString(),
                    failure_message: 'Usage limit',
                  },
                },
              },
            },
          },
        });
        for (const strict of [true, false])
          expect([
            ranInDaemon,
            agentTerminalMode,
            (await strictLaunch(paused, strict, ranInDaemon)) !== null,
          ]).toEqual([ranInDaemon, agentTerminalMode, taken]);
      }
    });
  });

  it.each(['resume', 'retry'] as const)(
    'gives the daemon the model turns the app runs for it after a %s, with its secrets by name alone',
    async (kind) => {
      ownsDaemon();
      turnOffClaudeWorkers();
      const secretText = canaries[1] ?? '';
      const model = 'cursor-default';
      const { state } = await lostRun(
        `turns-${kind}`,
        [{ ...agent, with: { prompt: 'hi', model } }],
        false,
      );
      const { id: executionId } = state;
      const appTurns = [
        {
          jobId: 'run',
          stepIndex: 4,
          stepId: agent.id,
          action: 'agent-prompt',
          model,
        },
      ];
      mark(executionId, {
        ownerBound: true,
        modelSteps: true,
        desktopNodeRuntime: true,
        modelProviders: true,
        appTurns,
      });
      const turns: Turn[] = [];
      const results: TurnResult[] = [];
      const raised: WorkerPipelineHostRequest[] = [];
      swap(
        jest
          .spyOn(cursorRunner, 'runCursorPipelinePrompt')
          .mockImplementation((turn) => {
            turns.push(turn);
            return Promise.resolve(answered(`saw ${secretText}`));
          }),
      );
      const client = createPipelineOwnerClient({
        raise: (request): void => {
          const sent = WorkerPipelineHostRequestSchema.parse(
            JSON.parse(JSON.stringify(request)),
          );
          raised.push(sent);
          void pipelineOwner
            .routeDaemonPipelineHostRequest(sent, new AbortController().signal)
            .then(({ result }) =>
              client.settle(sent.requestId, {
                kind: 'owner',
                settlement: { result },
              }),
            );
        },
        withdraw: () => undefined,
      });
      const double = answering([
        async (): Promise<unknown> => {
          const { cursorPromptRunner } = createDaemonPipelineOwnerPorts(
            client,
            {
              executionId,
              owner: 'personal',
              modelTurns: true,
            },
          );
          if (!cursorPromptRunner) throw new Error('No runner.');
          const secretEnv = { GH_TOKEN: secretText };
          results.push(
            await cursorPromptRunner.runCursorPrompt({
              cwd: world.worktreePath,
              prompt: `Use ${secretText}`,
              environment: secretEnv,
              secretEnv,
              model,
              totalTimeoutMs: 60_000,
              permissionPreset: 'read_only',
              executionsDir,
              executionId,
              jobId: 'run',
              stepId: agent.id,
              attempt: 0,
            }),
          );
          return updated(executionId);
        },
      ]);
      if (kind === 'resume') await resume(state);
      else expect(await retry(executionId)).toMatchObject({ success: true });
      expect(
        double.sent.map(([name, , { execution }]) => [name, execution]),
      ).toMatchObject([
        [
          kind === 'resume' ? RESUME : RETRY,
          { pipelineControl: { secretEnv: { GH_TOKEN: secretText } } },
        ],
      ]);
      expect(results).toMatchObject([{ status: 'success' }]);
      expect(turns).toMatchObject([
        {
          prompt: `Use ${secretText}`,
          environment: { GH_TOKEN: secretText },
        },
      ]);
      expect(
        raised.find(({ request }) => request.action === 'owner.turn.start')
          ?.request,
      ).toMatchObject({
        prompt: ['Use ', { secret: 'GH_TOKEN' }],
        secretNames: ['GH_TOKEN'],
      });
      await settled(executionId);
      const kept = [
        JSON.stringify([double.sent[0]?.[1], raised, results]),
        readFileSync(fileOf(executionId), 'utf8'),
        JSON.stringify(await readMark(executionId)),
      ].join();
      for (const canary of canaries) expect(kept).not.toContain(canary);
      expect(await readMark(executionId)).toMatchObject({ appTurns });
    },
  );

  it('is its own request at every press of Retry', async () => {
    const state = await pausedRun('presses');
    mark(state.id);
    send.mockResolvedValue({ outcome: 'started', state });
    await retry(state.id);
    await retry(state.id);
    const ids = send.mock.calls.map(([{ params }]) => params.requestId);
    expect(new Set(ids).size).toBe(2);
  });
});

describe('cancelling a run', () => {
  type Cancel = typeof daemonRoute.cancelPipelineInDaemon;
  const cancel = jest.fn<ReturnType<Cancel>, Parameters<Cancel>>();
  const GONE = 2_147_483_000;
  let settled: string[] = [];
  let told: string[] = [];
  let live: string[] = [];
  let finished: jest.SpyInstance;
  beforeEach(() => {
    settled = [];
    told = [];
    live = [];
    cancel.mockReset().mockImplementation((id) => cancelAsPipelineHost(id));
    route({
      selectDaemonPipeline: () => false,
      cancelPipelineInDaemon: cancel,
    });
    finished = swap(
      jest.spyOn(instrumentation, 'finishPipelineExecutionTelemetry'),
    );
    cleanups.push(
      () => registerExecutionHandlers(() => null),
      () =>
        rmSync(join(world.dataDir, 'pipeline-unsent-cancels'), {
          recursive: true,
          force: true,
        }),
    );
  });
  afterEach(async () => {
    undoAll();
    for (const id of live) await getActiveExecutionHandle(id)?.cancel();
  });
  function watchEnds(): void {
    finished.mockClear();
    host.setPipelineExecutionFanOut({
      onEvent: ({ state }) => {
        if (state.status === 'cancelled') told.push(state.id);
      },
      onStepOutput: () => undefined,
      onSettled: ({ state }) => {
        if (state.status === 'cancelled') settled.push(state.id);
      },
    });
  }
  const ends = (): string[][] => [
    [...settled].sort(),
    [...told].sort(),
    finished.mock.calls.map(([state]: ExecutionState[]) => state.id).sort(),
  ];
  async function expectEndedOnce(...ids: string[]): Promise<void> {
    const expected = ids.sort();
    await eventually(() =>
      expect(ends()).toEqual([expected, expected, expected]),
    );
    for (const id of ids)
      expect((await storedRun(id)).status).toBe('cancelled');
  }
  const cancelRun = (id: string): Promise<unknown> =>
    invokeIpc(PIPELINE_CHANNELS.CANCEL_EXECUTION, id);
  const ended = (id: string, status = 'cancelled'): object => ({
    success: true,
    data: { id, status },
  });
  const failed = (message: string): object => ({
    success: false,
    error: textWith(message),
  });
  const unreachable = (): Error =>
    daemonRoute.daemonPipelineUnavailable('unreachable');
  const unsent = (id: string): boolean =>
    existsSync(join(world.dataDir, 'pipeline-unsent-cancels', id));
  const requested = (id: string): boolean =>
    existsSync(join(executionsDir, `${id}.cancel`));
  const asked = (id: string): Promise<unknown> =>
    executionStore.requestExecutionCancellation(id, executionsDir);
  const projected = async (id: string): ReturnType<Cancel> =>
    host.projectPipelineExecution(await storedRun(id));
  function endInStore(id: string): ReturnType<Cancel> {
    change(id, {
      status: 'cancelled',
      completed_at: new Date().toISOString(),
    });
    return projected(id);
  }
  async function endInApp(executionId: string): Promise<unknown> {
    const { result } = await pipelineOwner.answerDaemonPipelineRunEnd(
      {
        requestId: `end-${executionId}`,
        executionId: 'core:pipeline-cancel',
        jobId: '_run',
        stepId: '_run_end',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        request: { action: 'owner.pipeline.run.end', executionId },
      },
      new AbortController().signal,
    );
    return result.status === 'owner'
      ? Reflect.get(result.value, 'outcome')
      : result;
  }
  async function startLive(
    name: string,
  ): Promise<{ readonly id: string; readonly handle: ExecutionHandle }> {
    const result = await start(
      name,
      workflow({ run: { steps: [{ id: 'wait', run: 'sleep 60' }] } }),
    );
    if (!result.success) throw new Error(result.error);
    const { id } = result.data;
    live.push(id);
    const handle = getActiveExecutionHandle(id);
    if (!handle) throw new Error('The app does not execute the run');
    await waits(id);
    return { id, handle };
  }
  const waits = (id: string): Promise<void> =>
    eventually(() =>
      expect(JSON.parse(readFileSync(fileOf(id), 'utf8'))).toMatchObject({
        jobs: { run: { steps: { wait: { status: 'running' } } } },
      }),
    );
  const hangExecutor = (): unknown =>
    swap(
      jest
        .spyOn(executionStore, 'isExecutionCancellationRequested')
        .mockResolvedValue(false),
    );
  function offerAgent(executionId: string): () => string | undefined {
    const owners = getLedgerPipelineAgentOwners();
    const agentSessionId = `${executionId}-agent`;
    owners.notePaused({
      agentSessionId,
      displayName: 'Golden agent',
      executionId,
      jobId: 'run',
      stepId: 'ask',
      attempt: 0,
      container: {
        kind: 'code_worktree',
        workspaceId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
      },
      checkpointId: 'checkpoint',
      pausedAt: null,
    });
    cleanups.push(() => owners.noteRunning(agentSessionId));
    return () => owners.find(agentSessionId)?.executionId;
  }
  function runElsewhere(id: string, owner_pid: number): void {
    change(id, {
      status: 'running',
      owner_pid,
      owner_start_identity: undefined,
    });
    cleanups.push(() => change(id, { status: 'paused' }));
  }

  it.each([false, true])(
    "ends the app's own live run through the daemon alone, once (hung: %s)",
    async (hung) => {
      const { id, handle } = await startLive('cancel-live');
      const stopped = swap(jest.spyOn(handle, 'cancel'));
      if (hung) {
        hangExecutor();
        cancel.mockImplementation(async (executionId) => {
          await asked(executionId);
          expect(await endInApp(executionId)).toBe('ended');
          const saved = readFileSync(fileOf(executionId));
          expect(await endInApp(executionId)).toBe('ended');
          expect(readFileSync(fileOf(executionId))).toEqual(saved);
          return projected(executionId);
        });
      }
      watchEnds();
      const seen: string[] = [];
      const unobserve = host.desktopPipelineWorker.observe(id, {
        onExecution: (_type, execution) => {
          if (execution.status === 'cancelled') seen.push(id);
        },
        onOutput: () => undefined,
      });
      expect(await cancelRun(id)).toMatchObject(ended(id));
      if (!hung) expect(stopped).not.toHaveBeenCalled();
      expect(cancel.mock.calls).toEqual([[id, 'finalize']]);
      await expectEndedOnce(id);
      expect(seen).toEqual([id]);
      unobserve?.();
    },
  );

  it('ends for the daemon only a run the app executes and was asked to stop, and says so when the daemon could not end it', async () => {
    const { id } = await startLive('cancel-not-asked');
    const elsewhere = await pausedRun('end-elsewhere');
    runElsewhere(elsewhere.id, process.ppid);
    await asked(elsewhere.id);
    cleanups.push(() =>
      rmSync(join(executionsDir, `${elsewhere.id}.cancel`), { force: true }),
    );
    const before = readFileSync(fileOf(elsewhere.id));
    for (const executionId of [elsewhere.id, id, 'end-missing'])
      expect(await endInApp(executionId)).toBe('not_executed_here');
    expect(readFileSync(fileOf(elsewhere.id))).toEqual(before);
    expect((await storedRun(id)).status).toBe('running');
    cancel.mockImplementation(projected);
    expect(await cancelRun(id)).toMatchObject(failed('still stopping'));
    expect(unsent(id)).toBe(false);
  });

  it.each([
    ['the app', false, false],
    ['the daemon', true, false],
    ['the daemon, whose reply is lost,', true, true],
  ])(
    'ends a run %s paused in the daemon, reports it here once, and leaves its temporary folder to the daemon',
    async (_label, marked, lost) => {
      const { id } = await pausedRun('cancel-paused');
      if (marked) mark(id);
      const temp = join(createElectronExecutionRuntime().tempRootDir, id);
      mkdirSync(temp, { recursive: true });
      cancel.mockImplementation(async () => {
        const answer = await endInStore(id);
        if (lost) throw unreachable();
        return answer;
      });
      watchEnds();
      expect(await cancelRun(id)).toMatchObject(ended(id));
      expect(cancel).toHaveBeenCalledTimes(1);
      await expectEndedOnce(id);
      expect(existsSync(temp)).toBe(true);
      rmSync(temp, { recursive: true });
    },
  );

  it.each([
    ['the app executes', 'live'],
    ['the app paused', 'app'],
    ['the daemon paused', 'daemon'],
    ['another process executes', 'elsewhere'],
    ['whose process is gone', 'orphan'],
  ])(
    'keeps the cancel of a run %s until the daemon is back, changing nothing and letting nothing continue the run meanwhile',
    async (_label, kind) => {
      const { id } =
        kind === 'live'
          ? await startLive('cancel-waits')
          : await pausedRun('cancel-waits');
      if (kind === 'daemon') mark(id);
      if (kind === 'orphan') runElsewhere(id, GONE);
      if (kind === 'elsewhere') runElsewhere(id, process.ppid);
      const paused = kind === 'app' || kind === 'daemon';
      const going = kind === 'live' || kind === 'elsewhere';
      const offered = offerAgent(id);
      const before = readFileSync(fileOf(id));
      let whileAsked: string | undefined;
      cancel.mockImplementation(() => {
        whileAsked = offered();
        return Promise.reject(unreachable());
      });
      watchEnds();
      expect(await cancelRun(id)).toMatchObject(
        failed(
          going
            ? host.PIPELINE_CANCEL_WAITING_MESSAGE
            : host.PIPELINE_PAUSED_CANCEL_WAITING_MESSAGE,
        ),
      );
      expect(whileAsked).toBeUndefined();
      if (kind !== 'live') expect(offered()).toBe(id);
      if (paused)
        await expect(resume(await storedRun(id))).rejects.toThrow(
          host.PIPELINE_CONTROL_CANCEL_WAITING_MESSAGE,
        );
      else expect(await retry(id)).toMatchObject({ success: false });
      expect(readFileSync(fileOf(id))).toEqual(before);
      expect([unsent(id), requested(id)]).toEqual([true, false]);
      expect(ends()).toEqual([[], [], []]);
      if (kind === 'elsewhere' || kind === 'orphan') return;
      cancel.mockReset().mockImplementation((run) => cancelAsPipelineHost(run));
      await host.sendUnsentPipelineCancels();
      await expectEndedOnce(id);
      expect([unsent(id), offered()]).toEqual([false, undefined]);
      if (kind !== 'live') return;
      expect(await retry(id)).toMatchObject({ success: true });
      await waits(id);
      await host.sendUnsentPipelineCancels();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect((await storedRun(id)).status).toBe('running');
    },
  );

  it('offers a waiting agent again when the cancel fails before the daemon can be asked', async () => {
    const { id } = await pausedRun('cancel-no-route');
    const offered = offerAgent(id);
    jest
      .mocked(daemonRouteContext.resolvePipelineDaemonRoute)
      .mockRejectedValue(new Error('The route could not be loaded.'));
    expect(await cancelRun(id)).toMatchObject({ success: false });
    expect(cancel).not.toHaveBeenCalled();
    expect(offered()).toBe(id);
  });

  it('never resumes a run after a restart while its own cancel, or that of its parent or child, waits', async () => {
    const parent = await pausedRun('cancel-kept-parent');
    const nested = await pausedRun('cancel-kept-child');
    await nest(parent.id, 'before', nested.id);
    cancel.mockRejectedValue(unreachable());
    for (const waiting of [parent, nested]) {
      await saveUnsentPipelineCancel(waiting.id);
      for (const state of [parent, nested]) {
        await expect(resume(state)).rejects.toThrow(
          host.PIPELINE_CONTROL_CANCEL_WAITING_MESSAGE,
        );
        expect((await storedRun(state.id)).status).toBe('paused');
      }
      expect(unsent(waiting.id)).toBe(true);
      rmSync(join(world.dataDir, 'pipeline-unsent-cancels', waiting.id));
    }
    await saveUnsentPipelineCancel(parent.id);
    cancel.mockImplementation((id) => cancelAsPipelineHost(id));
    expect(await outcome(resume(parent))).not.toBe('done');
    for (const { id } of [parent, nested])
      expect((await storedRun(id)).status).toBe('cancelled');
    expect(unsent(parent.id)).toBe(false);
  });

  it('forgets a waiting cancel only once the daemon says the run ended or is gone, and keeps the result of a run that finished', async () => {
    const { id } = await run('cancel-kept-finished');
    for (const waiting of [id, 'cancel-kept-gone']) {
      await saveUnsentPipelineCancel(waiting);
      cancel.mockRejectedValue(unreachable());
      await host.sendUnsentPipelineCancels();
      expect(unsent(waiting)).toBe(true);
      cancel.mockImplementation((run) =>
        run === id
          ? cancelAsPipelineHost(run)
          : Promise.reject(pipelineExecutionNotFoundError()),
      );
      await host.sendUnsentPipelineCancels();
      expect(unsent(waiting)).toBe(false);
    }
    const { id: late } = await pausedRun('cancel-finished');
    runElsewhere(late, process.pid);
    let saved: Buffer | undefined;
    cancel.mockImplementation(() => {
      saved = change(late, {
        status: 'success',
        completed_at: new Date().toISOString(),
      });
      return Promise.reject(unreachable());
    });
    expect(await cancelRun(late)).toMatchObject(ended(late, 'success'));
    expect(readFileSync(fileOf(late))).toEqual(saved);
    expect([(await storedRun(id)).status, unsent(late)]).toEqual([
      'success',
      false,
    ]);
  });

  it("stops the app's own live run even when its saved state cannot be read", async () => {
    const { id, handle } = await startLive('cancel-unreadable');
    const saved = readFileSync(fileOf(id));
    writeFileSync(fileOf(id), '{');
    cancel.mockImplementation(async () => {
      await asked(id);
      throw new Error('The state could not be read.');
    });
    await cancelRun(id);
    expect((await handle.waitForCompletion()).status).toBe('cancelled');
    writeFileSync(fileOf(id), saved);
    change(id, { status: 'cancelled' });
  });

  it('only passes a drain on, and leaves the run alone when that fails', async () => {
    const { id } = await startLive('drain-live');
    cancel.mockRejectedValue(unreachable());
    await expect(drainPipelineThroughLocalWorker(id)).rejects.toThrow();
    expect((await storedRun(id)).status).toBe('running');
    expect([requested(id), unsent(id)]).toEqual([false, false]);
    cancel.mockReset().mockImplementation((run) => cancelAsPipelineHost(run));
    await drainPipelineThroughLocalWorker(id);
    expect(cancel.mock.calls).toEqual([[id, 'drain']]);
    expect((await storedRun(id)).status).toBe('cancelled');
  });

  it('counts once who ended a run the daemon started, and never one that was refused, had ended or was not its own', async () => {
    const routes = swap(
      jest
        .spyOn(routeTelemetry, 'recordDaemonRoute')
        .mockImplementation(() => undefined),
    );
    const marked = async (name: string): Promise<string> => {
      const { id } = await pausedRun(name);
      mark(id);
      return id;
    };
    const counts = async (
      expected: readonly string[],
      act: () => Promise<unknown>,
    ): Promise<void> => {
      routes.mockClear();
      await act();
      cancel.mockImplementation(endInStore);
      await cancelRun(await marked('counted-last'));
      const calls = [...expected, 'served'].map((reason) => [
        'workflow_controls',
        reason,
      ]);
      await eventually(() => expect(routes.mock.calls).toEqual(calls));
    };
    const served = await marked('counted-served');
    cancel.mockImplementation(endInStore);
    await counts(['served'], async () => {
      await Promise.all([cancelRun(served), cancelRun(served)]);
      await cancelRun(served);
    });
    const own = await startLive('counted-own');
    mark(own.id);
    cancel.mockImplementation((id) => cancelAsPipelineHost(id));
    await counts(['cancelled_in_app'], () => cancelRun(own.id));
    const hung = await marked('counted-hung');
    runElsewhere(hung, process.pid);
    cancel.mockImplementation(async (id) => {
      await asked(id);
      expect(await endInApp(id)).toBe('ended');
      return projected(id);
    });
    await counts(['cancelled_in_app'], () => cancelRun(hung));
    const waited = await marked('counted-waited');
    const over = await marked('counted-over');
    const { id: unmarked } = await pausedRun('counted-unmarked');
    await counts(['served'], async () => {
      cancel.mockRejectedValue(unreachable());
      expect(await cancelRun(waited)).toMatchObject({ success: false });
      cancel.mockImplementation((id) => cancelAsPipelineHost(id));
      await host.sendUnsentPipelineCancels();
      await cancelRun(unmarked);
      change(over, { status: 'success' });
      await cancelRun(over);
    });
    const drained = await marked('counted-drained');
    runElsewhere(drained, process.ppid);
    cancel.mockImplementation((id) => cancelAsPipelineHost(id));
    await counts(['served'], async () => {
      const draining = host.desktopPipelineWorker.cancel(drained, 'drain');
      await eventually(() => expect(requested(drained)).toBe(true));
      change(drained, { status: 'paused', owner_pid: undefined });
      expect(await draining).toMatchObject({ status: 'cancelled' });
    });
    const unrecorded = await marked('counted-fails');
    routes.mockImplementation(() => {
      throw new Error('No telemetry.');
    });
    expect(await cancelRun(unrecorded)).toMatchObject(ended(unrecorded));
  });

  it.each(['alone', 'child first', 'child last'])(
    'ends a paused parent and its paused child once each: %s',
    async (order) => {
      const parent = await pausedRun('cancel-parent');
      const nested = await pausedRun('cancel-child');
      const beside = await pausedRun('cancel-beside');
      await nest(parent.id, 'before', nested.id);
      watchEnds();
      const [both, tree, answered] = [0, 1, 2].map(() =>
        Promise.withResolvers<void>(),
      );
      if (order !== 'alone')
        cancel.mockImplementation(async (id) => {
          if (id === beside.id) return cancelAsPipelineHost(id);
          if (cancel.mock.calls.length === 2) both?.resolve();
          await both?.promise;
          if (id === parent.id) {
            const answer = await cancelAsPipelineHost(id);
            tree?.resolve();
            if (order === 'child first') await answered?.promise;
            return answer;
          }
          await tree?.promise;
          if (order === 'child last') await answered?.promise;
          return cancelAsPipelineHost(id);
        });
      const ofParent = cancelRun(parent.id);
      if (order !== 'alone') {
        const ofChild = cancelRun(nested.id);
        await tree?.promise;
        if (order === 'child first') void ofChild.finally(answered?.resolve);
        else {
          const answeredParent = jest.fn();
          void ofParent.then(answeredParent);
          expect(await cancelRun(beside.id)).toMatchObject(ended(beside.id));
          expect(answeredParent).not.toHaveBeenCalled();
          answered?.resolve();
        }
        expect(await ofChild).toMatchObject(ended(nested.id));
      }
      expect(await ofParent).toMatchObject(ended(parent.id));
      await expectEndedOnce(
        parent.id,
        nested.id,
        ...(order === 'child last' ? [beside.id] : []),
      );
    },
  );

  it('reports a run and its child that paused only after the cancel began', async () => {
    const nested = await pausedRun('cancel-late-child');
    const { id, handle } = await startLive('cancel-late-parent');
    await nest(id, 'wait', nested.id);
    change(nested.id, { status: 'running' });
    cancel.mockImplementation(async () => {
      swap(
        jest
          .spyOn(handle, 'getState')
          .mockReturnValue({ ...handle.getState(), status: 'paused' }),
      );
      await endInStore(nested.id);
      return endInStore(id);
    });
    watchEnds();
    expect(await cancelRun(id)).toMatchObject(ended(id));
    await expectEndedOnce(id, nested.id);
  });

  describe('over a session that comes and goes', () => {
    let double: DaemonDouble;
    let reply: Reply;
    let opened: () => Promise<void>;
    const answer: Reply = async (_name, { executionId }) => ({
      execution: await cancelAsPipelineHost(executionId),
    });
    beforeEach(() => {
      reply = answer;
      opened = (): Promise<void> => Promise.resolve();
      double = daemon((...args) => reply(...args));
      connect(double, { opened: () => opened() });
      cancel.mockImplementation(daemonRoute.cancelPipelineInDaemon);
    });

    it('waits for the lease, then is sent again under the same key if its reply is lost, the waiting agent offered to nobody meanwhile', async () => {
      const { id } = await pausedRun('cancel-lease');
      const offered = offerAgent(id);
      const during: (string | undefined)[] = [];
      reply = (name, params, attempt): Promise<unknown> => {
        during.push(offered());
        return attempt === 1 ? double.drop() : answer(name, params, attempt);
      };
      watchEnds();
      double.sleep();
      const cancelled = cancelRun(id);
      await Promise.race([double.waiting, cancelled]);
      expect(double.sent).toEqual([]);
      double.grant();
      expect(await cancelled).toMatchObject(ended(id));
      expect(double.sent).toHaveLength(2);
      expect(double.sent[1]).toEqual(double.sent[0]);
      expect(double.sent[0]?.[2]).toMatchObject({
        metadata: { idempotencyKey: anyString },
      });
      expect([...during, offered()]).toEqual([undefined, undefined, undefined]);
      await expectEndedOnce(id);
      expect(double.registrations.size).toBe(0);
    });

    it.each([
      ['its pipeline host cannot start', 1, 'unknown'],
      ['the connection drops twice', 2, 'unknown'],
      ['the app takes no calls to it', 0, 'none'],
      ['the lease ends meanwhile', 1, 'unknown'],
    ])(
      'says the background service is unavailable when %s, and leaves the run paused',
      async (why, times, effects) => {
        const { id } = await pausedRun('cancel-unavailable');
        const before = readFileSync(fileOf(id));
        if (times === 0)
          opened = (): Promise<void> => Promise.reject(electronDaemonRefusal());
        reply = (): Promise<unknown> =>
          times === 2
            ? double.drop()
            : Promise.reject(
                refusedBy(
                  why === 'the lease ends meanwhile'
                    ? {
                        kind: 'not_found',
                        message: DAEMON_LEASE_FENCED_MESSAGES.evicted,
                      }
                    : {
                        kind: 'unavailable',
                        code: 'worker.pipeline.hostUnavailable',
                        message: 'The workflow service could not start.',
                      },
                ),
              );
        expect(await cancelRun(id)).toMatchObject(
          failed(host.PIPELINE_PAUSED_CANCEL_WAITING_MESSAGE),
        );
        expect(double.sent).toHaveLength(times);
        await expect(cancel.mock.results[0]?.value).rejects.toMatchObject({
          payload: {
            code: daemonRoute.PIPELINE_DAEMON_UNAVAILABLE_CODE,
            details: { effects },
          },
        });
        expect(readFileSync(fileOf(id))).toEqual(before);
      },
    );

    it('finishes a cancel once when the daemon restarts in the middle of it, the paused child included', async () => {
      const parent = await pausedRun('cancel-restart-parent');
      const nested = await pausedRun('cancel-restart-child');
      await nest(parent.id, 'ask', nested.id);
      const saved = Promise.withResolvers<void>();
      const save = executionStore.saveExecutionStateIfUnchanged;
      swap(
        jest
          .spyOn(executionStore, 'saveExecutionStateIfUnchanged')
          .mockImplementationOnce(async (...args) => {
            await save(...args);
            saved.resolve();
            return new Promise<boolean>(() => undefined);
          }),
      );
      reply = async (name, params, attempt): Promise<unknown> => {
        if (attempt > 1) return answer(name, params, attempt);
        void cancelAsPipelineHost(params.executionId);
        await saved.promise;
        return double.drop();
      };
      watchEnds();
      expect(await cancelRun(parent.id)).toMatchObject(ended(parent.id));
      expect(double.sent).toHaveLength(2);
      await expectEndedOnce(parent.id, nested.id);
      expect([parent.id, nested.id].map(requested)).toEqual([false, false]);
    });

    it('never stops the retry of a run whose cancel is still being answered, and starts it only afterwards', async () => {
      const { id, handle } = await startLive('cancel-retry');
      const gate = Promise.withResolvers<void>();
      const older = daemon((...args) => reply(...args), {});
      connect(older);
      reply = async (...args): Promise<unknown> => {
        const answered = await answer(...args);
        await gate.promise;
        return answered;
      };
      const cancelled = cancelRun(id);
      await eventually(() => expect(older.sent).toHaveLength(1));
      await handle.waitForCompletion();
      let started = false;
      const retried = retry(id).finally(() => {
        started = true;
      });
      await run('cancel-retry-beside');
      expect(started).toBe(false);
      gate.resolve();
      expect(await cancelled).toMatchObject(ended(id));
      expect(await retried).toMatchObject({ success: true });
      await waits(id);
      expect(requested(id)).toBe(false);
      expect((await storedRun(id)).status).toBe('running');
      expect(older.sent).toHaveLength(1);
    });
  });
});

describe('claiming the daemon before the app runs a workflow itself', () => {
  const OTHER = `Another copy of the app (process ${process.ppid}) is open and runs the workflows, so this one can't run here. Quit that copy, then try again.`;
  const REFUSED = { success: false, error: OTHER };
  let claim: jest.SpiedFunction<
    typeof pipelineOwner.ensureDaemonPipelineOwnerSettlement
  >;
  let other: jest.SpiedFunction<typeof daemonOwner.otherDaemonOwner>;
  const claimFails = (owner?: daemonOwner.OtherDaemonOwner): void => {
    claim.mockRejectedValue(new Error('The daemon was not claimed.'));
    other.mockReturnValue(owner);
  };
  const storedRuns = (): string[] =>
    readdirSync(executionsDir)
      .filter((name) => name.endsWith('.json'))
      .sort();
  const getWindow = (): null => null;
  beforeEach(() => {
    holdDaemon.mockRestore();
    claim = swap(
      jest
        .spyOn(pipelineOwner, 'ensureDaemonPipelineOwnerSettlement')
        .mockResolvedValue(undefined),
    );
    other = swap(
      jest.spyOn(daemonOwner, 'otherDaemonOwner').mockReturnValue(undefined),
    );
    send.mockResolvedValue(null);
    route({
      buildDaemonPipelineLaunch: () =>
        Promise.resolve({ ok: false, reason: 'terminal_mode' }),
      controlPipelineInDaemon: send,
    });
  });

  it('refuses a start while another copy of the app runs workflows, with nothing saved, a copy of a shared workflow included', async () => {
    const executionId = 'other-copy-shared';
    serveSharedWorkflow('shared-other-copy');
    claimFails({ pid: process.ppid });
    const before = [storedRuns(), starts.length, (await recorded()).items];
    let copied = false;
    claim.mockImplementation(() => {
      copied ||= existsSync(join(executionsDir, executionId));
      return Promise.reject(new Error('The daemon was not claimed.'));
    });
    expect(await start('other-copy')).toEqual(REFUSED);
    expect(
      await start('other-copy', plain, {
        executionId,
        sharedPipeline: {
          serverId: 'canopy-cloud',
          remoteId: 'shared-other-copy',
        },
      }),
    ).toEqual(REFUSED);
    expect(copied).toBe(true);
    expect(existsSync(join(executionsDir, executionId))).toBe(false);
    expect([storedRuns(), starts.length, (await recorded()).items]).toEqual(
      before,
    );
    expect(existsSync(observed('other-copy'))).toBe(false);
  });

  it.each([false, true])(
    'refuses to continue or start over a run while another copy runs workflows, and changes nothing (the daemon took the run: %s)',
    async (marked) => {
      const state = await pausedRun('other-copy-controls');
      const { id } = state;
      if (marked) mark(id);
      claimFails({ pid: process.ppid });
      const before = [readFileSync(fileOf(id)), storedRuns()];
      await expect(resume(state)).rejects.toThrow(OTHER);
      expect(send).toHaveBeenCalledTimes(marked ? 1 : 0);
      await expect(
        retryMatrixJobFromMain({
          request: { executionId: id, jobId: 'run', mode: 'failed' },
          getWindow,
        }),
      ).rejects.toThrow(OTHER);
      for (const again of [
        retryPipelineExecutionFromMain,
        rerunPipelineExecutionFromMain,
      ])
        expect(await again({ executionId: id, getWindow })).toEqual(REFUSED);
      expect([readFileSync(fileOf(id)), storedRuns()]).toEqual(before);
      expect((await readMark(id)) !== null).toBe(marked);
    },
  );

  it('still answers a run this copy executes, and refuses one that stopped just before', async () => {
    const idle = await pausedRun('other-copy-idle');
    const result = await start(
      'other-copy-live',
      workflow({
        wait: { steps: [{ id: 'wait', run: 'sleep 60' }] },
        ask: { steps: asks },
      }),
    );
    if (!result.success) throw new Error(result.error);
    const { id } = result.data;
    const live = getActiveExecutionHandle(id);
    if (!live) throw new Error('The app does not execute the run');
    try {
      await eventually(() =>
        expect(live.getState().pending_pauses).toHaveLength(1),
      );
      claimFails({ pid: process.ppid });
      expect(await resume(live.getState())).toMatchObject({
        status: 'started',
      });
      await eventually(() =>
        expect(live.getState()).toMatchObject({
          pending_pauses: [],
          jobs: { ask: { status: 'success' }, wait: { status: 'running' } },
        }),
      );
      expect(
        await rerunPipelineExecutionFromMain({ executionId: id, getWindow }),
      ).toEqual(REFUSED);
      const before = readFileSync(fileOf(idle.id));
      swap(
        jest
          .spyOn(executionRegistry, 'getActiveExecutionHandle')
          .mockReturnValueOnce(live),
      );
      await expect(resume(idle)).rejects.toThrow(OTHER);
      expect(readFileSync(fileOf(idle.id))).toEqual(before);
    } finally {
      await live.cancel();
    }
  });

  it.each([
    ['this copy claims the daemon', undefined],
    ['a crashed copy left its lock behind', { pid: 2_147_483_000 }],
    ['the claim fails and no other copy is known', null],
  ])(
    'runs a workflow, saved only after the claim, when %s',
    async (_when, owner) => {
      if (owner !== undefined) claimFails(owner ?? undefined);
      const answer = claim.getMockImplementation();
      let whenClaimed: string[] | undefined;
      claim.mockImplementation(() => {
        whenClaimed ??= storedRuns();
        return answer ? answer() : Promise.resolve();
      });
      const { id } = await run('claim');
      expect(whenClaimed).toEqual(expect.any(Array));
      expect(whenClaimed).not.toContain(`${id}.json`);
    },
  );

  it.each([
    [
      { pid: null },
      "Another copy of the app is open and runs the workflows, so this one can't run here. Quit that copy, then try again.",
    ],
    [undefined, 'done'],
  ])(
    'waits for a claim no longer than its limit (other copy: %j)',
    async (owner, expected) => {
      claim.mockReturnValue(new Promise<void>(() => undefined));
      other.mockReturnValue(owner);
      jest.useFakeTimers();
      try {
        const held: string[] = [];
        void outcome(ownerClaim.holdDaemonForAppRun()).then((text) =>
          held.push(text),
        );
        await jest.advanceTimersByTimeAsync(
          ownerClaim.DAEMON_PIPELINE_CLAIM_WAIT_MS - 1,
        );
        expect(held).toEqual([]);
        await jest.advanceTimersByTimeAsync(1);
        expect(held).toEqual([expected]);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it('tries a refused automatic retry again after a fixed wait without using up an attempt, and any other failure never', async () => {
    const state: ExecutionState = {
      ...(await pausedRun('other-copy-retry')),
      status_reasons: [
        {
          id: randomUUID(),
          kind: 'provider_temporarily_unavailable',
          code: 'server_overloaded',
          detected_at: new Date().toISOString(),
          source: { job_id: 'run', step_id: 'ask', attempt: 0, iteration: 0 },
        },
      ],
    };
    const occurrences: (string | undefined)[] = [];
    const retriesOf = (resumed: jest.Mock): PipelineTransientRetries => {
      let accepted = 0;
      const retries = new PipelineTransientRetries(
        partial({
          acceptOccurrence: ({
            runs,
          }: {
            runs: { origin: { occurrenceKey?: string } }[];
          }): Promise<unknown> => {
            if (resumed === refused)
              occurrences.push(runs[0]?.origin.occurrenceKey);
            return Promise.resolve([
              { status: 'accepted', operationId: `retry-${(accepted += 1)}` },
            ]);
          },
          runAccepted: (
            operationId: string,
            { execute }: { execute: (control: unknown) => Promise<unknown> },
          ) =>
            execute({
              operationId,
              signal: new AbortController().signal,
              recordArtifact: () => undefined,
            }),
          cancelWhere: () => Promise.resolve(),
          liveRuns: () => [],
          registerResumer: () => undefined,
          whenRecovered: () => Promise.resolve(),
          waitForRun: () => new Promise(() => undefined),
        }),
      );
      retries.start({
        resume: resumed,
        readPreferences: () =>
          Promise.resolve({ autoRetryTransientErrorsPipelines: true }),
        listRetryRuns: () => Promise.resolve([]),
        listExecutionControls: () => Promise.resolve([]),
        readExecution: () => Promise.resolve(state),
        listPausedExecutions: () => Promise.resolve([]),
        getWindow,
      });
      retries.noteEvent(
        {
          executionId: state.id,
          type: 'execution.paused',
          state,
          timestamp: new Date().toISOString(),
        },
        getWindow,
      );
      return retries;
    };
    const refused = jest
      .fn()
      .mockRejectedValueOnce(otherAppCopyRunsWorkflows(process.ppid))
      .mockRejectedValueOnce(otherAppCopyRunsWorkflows(process.ppid))
      .mockResolvedValue({ status: 'started', state });
    const failed = jest.fn().mockRejectedValue(new Error('Something else.'));
    jest.useFakeTimers();
    try {
      const again = retriesOf(refused);
      const once = retriesOf(failed);
      await jest.advanceTimersByTimeAsync(30_000);
      for (const calls of [1, 2]) {
        expect(refused).toHaveBeenCalledTimes(calls);
        expect(again.withDisplay(state).transient_retry).toMatchObject({
          attempt: 1,
          exhausted: false,
          nextRetryAt: Date.now() + PIPELINE_REFUSED_RETRY_DELAY_MS,
        });
        await jest.advanceTimersByTimeAsync(
          PIPELINE_REFUSED_RETRY_DELAY_MS - 1,
        );
        expect(refused).toHaveBeenCalledTimes(calls);
        await jest.advanceTimersByTimeAsync(1);
      }
      await jest.advanceTimersByTimeAsync(PIPELINE_REFUSED_RETRY_DELAY_MS * 3);
      expect(refused).toHaveBeenCalledTimes(3);
      expect(occurrences).toEqual([anyString, anyString, anyString]);
      expect(new Set(occurrences).size).toBe(3);
      expect(failed).toHaveBeenCalledTimes(1);
      expect(once.withDisplay(state).transient_retry).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });
});

async function workflowRouteEvents(
  action: () => Promise<unknown>,
): Promise<Record<string, unknown>[]> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  const started = jest.spyOn(desktopInstrumentation, 'startDesktopOperation');
  try {
    await action();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    return started.mock.calls
      .filter(([name]) => name === 'canopy.daemon_route')
      .map(([, options]) => ({ ...options?.context }))
      .filter(({ route_family: family }) =>
        ['workflows', 'workflow_controls'].includes(String(family)),
      );
  } finally {
    started.mockRestore();
  }
}
function refusedRoute(
  reason: string,
  name: string,
  size: string,
): Record<string, unknown> {
  return {
    route_family: 'workflows',
    route_host: 'in_process',
    route_reason: reason,
    route_limit_name: name,
    route_limit_size: size,
  };
}
const manyEntries = <T>(count: number, value: T): Record<string, T> =>
  Object.fromEntries(
    Array.from({ length: count }, (_, index): [string, T] => [
      `k${index}`,
      value,
    ]),
  );

describe('starting a run', () => {
  const START = 'worker.pipeline.execution.start';
  const AUTOMATED = { initiationSource: 'automation' } as const;
  const GLOBAL = { scope: 'global', target: { scope: 'global' } } as const;
  const notRun = (name: string): void =>
    expect(existsSync(observed(name))).toBe(false);
  const refused = (error = UNAVAILABLE): object => ({ success: false, error });
  const callOf = (at = 0): Parameters<typeof inDaemon>[0] => {
    const [call] = inDaemon.mock.calls[at] ?? [];
    if (!call) throw new Error('Nothing was sent to the daemon');
    return call;
  };
  beforeEach(() => route({ startPipelineInDaemon: inDaemon }));

  it("sends every caller's start to the daemon, and runs nothing here when it cannot be reached", async () => {
    const sources = ['user', 'automation', 'hook', 'app_advisor', 'portal'];
    for (const source of [undefined, ...sources] as const) {
      const extra = partial<Partial<StartOptions>>({
        initiationSource: source,
      });
      const portal = source === 'portal' && { initiator: { kind: 'portal' } };
      expect(
        await start('caller', plain, partial({ ...extra, ...portal })),
      ).toMatchObject(refused());
    }
    for (const sender of [WINDOW_SENDER, REMOTE_CONTROL_SENDER]) {
      const { cwd, scope, target } = inWorktree();
      expect(
        await invokeIpcFromSender(
          sender,
          PIPELINE_CHANNELS.EXECUTE,
          parsePipelineText(plain),
          {
            cwd,
            scope,
            target,
            pipelineId: await world.saveUserPipeline(plain, 'caller'),
            env: { OBSERVED: observed('caller') },
            initiator: {
              kind: 'automation',
              automationId: 'forged',
              startedWithoutAgent: 'f'.repeat(64),
              provenPausedMs: 5,
              provenRetried: true,
            },
          },
        ),
      ).toEqual(refused());
    }
    notRun('caller');
    expect(
      inDaemon.mock.calls.map(([{ params }]) => params.initiationSource),
    ).toEqual(['unknown', ...sources, 'unknown', 'unknown']);
    for (const at of [6, 7])
      expect(callOf(at).options.initiator).toEqual({ kind: 'user' });
    const [asUser, asPortal] = [callOf(1), callOf(5)];
    expect(asUser.launch.pipelineLaunch.initiator).toEqual({ kind: 'user' });
    const { pipelineDataDir, pipelinePreferenceLocator } =
      asPortal.launch.pipelineLaunch;
    expect(asPortal.launch.pipelineLaunch).toEqual({
      ...asUser.launch.pipelineLaunch,
      pipelineDataDir,
      pipelinePreferenceLocator,
      initiator: { kind: 'portal' },
    });
  });

  it.each([
    ['a worktree', plain, undefined],
    ['the global', scoped('global'), GLOBAL],
  ] as const)(
    'refuses %s run before it is recorded while the daemon is out of use',
    async (_label, source, place) => {
      latched.mockReturnValue(true);
      const before = [(await recorded()).items.length, starts.length];
      expect(await start('out-of-use', source, AUTOMATED, place)).toMatchObject(
        refused(),
      );
      expect([(await recorded()).items.length, starts.length]).toEqual(before);
      expect(inDaemon).not.toHaveBeenCalled();
      notRun('out-of-use');
    },
  );

  it('runs nothing here when the folder of a run cannot be checked because the daemon is down', async () => {
    inDaemon.mockImplementation(daemonRoute.startPipelineInDaemon);
    const files = swap(
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockRejectedValue(
          markUnreachable(new Error('offline'), 'connection_lost'),
        ),
    );
    for (const repoPath of ['/outside/worktree', 'D:\\outside\\worktree']) {
      inDaemon.mockClear();
      files.mockClear();
      route({
        startPipelineInDaemon: inDaemon,
        buildDaemonPipelineLaunch: (pipeline, options) =>
          daemonRoute.buildDaemonPipelineLaunch(pipeline, {
            ...options,
            repoPath,
          }),
      });
      expect(await start('unchecked')).toMatchObject(refused());
      expect(callOf().launch.pipelineLaunch.repoPath).toBe(repoPath);
      expect(files).toHaveBeenCalled();
    }
    notRun('unchecked');
  });

  it('goes to the daemon on macOS, Linux and Windows, and nowhere else or while it is out of use', () => {
    const excluded = (
      platform: 'darwin' | 'linux' | 'win32' | null,
      daemonLatched = false,
    ): unknown =>
      daemonRoute.daemonPipelineRouteExclusion({ platform, daemonLatched });
    for (const platform of ['darwin', 'linux', 'win32'] as const)
      expect([excluded(platform), excluded(platform, true)]).toEqual([
        null,
        'latched',
      ]);
    expect(excluded(null)).toBe('platform');
  });

  it('sends environment values and inputs of any normal width as text, and refuses data a process cannot take before staging, reporting none of it', async () => {
    const reported = swap(
      jest.spyOn(desktopInstrumentation, 'startDesktopOperation'),
    );
    const secretName = canaries[1] ?? '';
    const dispatch = (value: unknown, text = 'a'): Promise<unknown> => {
      const pipeline = parsePipelineText(plain);
      pipeline.on = {
        dispatch: {
          inputs: { text: { type: 'string' }, enabled: { type: 'boolean' } },
        },
      };
      const env: Record<string, string> = { OBSERVED: observed('data') };
      const inputs: Record<string, string> = { text };
      Object.assign(env, { VALUE: value, ZERO: 0, OMIT: undefined });
      if (typeof value === 'object')
        Object.assign(env, { [secretName]: value });
      Object.assign(inputs, { enabled: false });
      return startPipelineThroughLocalWorker(pipeline, {
        ...inWorktree(),
        cwd: world.worktreePath,
        pipelineId: 'data',
        executionId: `data-${starts.length}-${Math.random()}`,
        executionContext: 'personal',
        env,
        inputs,
        secretBindings: [],
        runtime: createElectronExecutionRuntime(),
      });
    };
    const wide = 'a'.repeat(65_537);
    for (const value of ['b'.repeat(1024 * 1024 - 2048), false])
      await expect(dispatch(value, wide)).rejects.toMatchObject({
        payload: { code: daemonRoute.PIPELINE_DAEMON_UNAVAILABLE_CODE },
      });
    expect(inDaemon).toHaveBeenCalledTimes(2);
    const { env, inputs } = callOf(1).launch.pipelineLaunch;
    expect(env).toMatchObject({ VALUE: 'false', ZERO: '0' });
    expect(env).not.toHaveProperty('OMIT');
    expect(inputs).toEqual({ text: wide, enabled: 'false' });
    const before = starts.length;
    for (const value of [
      { nested: canaries[0] },
      Infinity,
      `${canaries[0]}\0value`,
      (canaries[0] ?? '').repeat(1024 * 64),
    ])
      await expect(dispatch(value)).rejects.toMatchObject({
        payload: {
          kind: 'invalid_argument',
          code: 'worker.pipeline.launchRefused',
          retry: { kind: 'never' },
        },
      });
    expect(starts).toHaveLength(before);
    expect(inDaemon).toHaveBeenCalledTimes(2);
    const reports = inspect(
      reported.mock.calls.map(([name, options]) => [name, options?.context]),
      { depth: null, maxStringLength: null, maxArrayLength: null },
    );
    expect(reports).toContain('route_limit_name');
    for (const hidden of [...canaries, world.root, 'data-'])
      expect(reports).not.toContain(hidden);
    notRun('data');
  });

  describe('workflow launch limits', (): void => {
    const MIB = 1024 * 1024;
    interface Start {
      readonly pipeline: ReturnType<typeof parsePipelineText>;
      readonly env: Record<string, string>;
      readonly inputs: Record<string, string>;
      readonly options: object;
    }
    const authorization = {
      request: 'request',
      identity: 'identity',
      contentHash: 'a'.repeat(64),
    };
    const parent = { parentExecutionId: 'parent', parentStepId: 'invoke' };

    async function attempt(
      change: (start: Start) => void,
    ): Promise<Record<string, unknown>[]> {
      const pipeline = parsePipelineText(plain);
      const env: Record<string, string> = {};
      const inputs: Record<string, string> = {};
      const options = {
        pipelineId: 'limits',
        executionId: `limits-${randomUUID()}`,
        executionContext: 'personal',
        cwd: world.worktreePath,
        scope: 'worktree' as const,
        projectId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
        env,
        inputs,
        secretBindings: [],
        runtime: createElectronExecutionRuntime(),
      };
      change({ pipeline, env, inputs, options });
      return workflowRouteEvents(async (): Promise<void> =>
        expect(
          startPipelineThroughLocalWorker(pipeline, options),
        ).rejects.toThrow(),
      );
    }

    it.each<[string, string, (start: Start) => void]>([
      [
        'value_container',
        'not_measured',
        ({ env }): void => {
          Object.defineProperty(env, 'READ', {
            enumerable: true,
            get: (): string => 'x',
          });
        },
      ],
      [
        'value_name',
        'not_measured',
        ({ env }): void => {
          env['bad\0name'] = 'x';
        },
      ],
      [
        'value_type',
        'not_measured',
        ({ env }): void => {
          Object.assign(env, { VALUE: {} });
        },
      ],
      [
        'value_number',
        'not_measured',
        ({ env }): void => {
          Object.assign(env, { VALUE: Infinity });
        },
      ],
      [
        'value_nul',
        'up_to_4_kib',
        ({ env }): void => {
          env['VALUE'] = 'bad\0value';
        },
      ],
      [
        'env_count',
        'over_4096_items',
        ({ env }): void => {
          Object.assign(env, manyEntries(4097, 'x'));
        },
      ],
      [
        'env_bytes',
        '1_to_2_mib',
        ({ env }): void => {
          env['VALUE'] = 'x'.repeat(MIB);
        },
      ],
      [
        'env_entry',
        'not_measured',
        ({ env }): void => {
          env['A=B'] = 'x';
        },
      ],
      [
        'inputs_count',
        '1024_to_4096_items',
        ({ inputs }): void => {
          Object.assign(inputs, manyEntries(1025, 'x'));
        },
      ],
      [
        'input_name',
        'up_to_4_kib',
        ({ inputs }): void => {
          inputs['n'.repeat(1025)] = 'x';
        },
      ],
      [
        'input_length',
        '1_to_2_mib',
        ({ inputs }): void => {
          inputs['text'] = 'x'.repeat(MIB + 1);
        },
      ],
      [
        'inputs_length',
        '16_to_32_mib',
        ({ inputs }): void => {
          Object.assign(inputs, manyEntries(17, 'x'.repeat(MIB)));
        },
      ],
      [
        'definition_bytes',
        '8_to_16_mib',
        ({ pipeline }): void => {
          pipeline.description = 'x'.repeat(8 * MIB);
        },
      ],
      [
        'definition_depth',
        'not_measured',
        ({ pipeline }): void => {
          let nested: unknown = 'x';
          for (let depth = 0; depth < 70; depth += 1) nested = [nested];
          Object.assign(pipeline, { nested });
        },
      ],
      [
        'launch_bytes',
        '32_to_64_mib',
        ({ pipeline }): void => {
          pipeline.description = 'x'.repeat(32 * MIB);
        },
      ],
      [
        'launch_json',
        'not_measured',
        ({ pipeline }): void => {
          Object.assign(pipeline, { big: BigInt(1) });
        },
      ],
      [
        'launch_schema',
        'not_measured',
        ({ options }): void => {
          Object.assign(options, { pipelineDataDir: 'relative' });
        },
      ],
      [
        'path_length',
        '4_to_32_kib',
        ({ options }): void => {
          Object.assign(options, { pipelineDataDir: `/${'p'.repeat(4096)}` });
        },
      ],
      [
        'asset_paths_count',
        '256_to_1024_items',
        ({ options }): void => {
          Object.assign(options, { assetPaths: manyEntries(257, '/asset') });
        },
      ],
      [
        'package_folder',
        'not_measured',
        ({ options }): void => {
          Object.assign(options, {
            pipelinePackage: {
              digest: `pp:v1:${'A'.repeat(43)}`,
              rawPipeline: '{}',
              source: { kind: 'pipeline', localPipelineId: 'limits' },
              cachedPackagePath: join(world.root, 'elsewhere'),
            },
          });
        },
      ],
    ])(
      'records %s once, with the range %s, when the start is refused',
      async (name, size, change): Promise<void> => {
        await expect(attempt(change)).resolves.toEqual([
          refusedRoute('limits', name, size),
        ]);
        expect(inDaemon).not.toHaveBeenCalled();
      },
    );

    it.each<[string, string, object]>([
      [
        'child_depth',
        'up_to_64_items',
        {
          ...parent,
          depth: 10,
          childPipelineAuthorizations: [authorization],
        },
      ],
      [
        'child_authorizations_count',
        '1024_to_4096_items',
        {
          childPipelineAuthorizations: Array.from(
            { length: 1025 },
            (): typeof authorization => authorization,
          ),
        },
      ],
      [
        'child_authorizations_bytes',
        '2_to_4_mib',
        {
          childPipelineAuthorizations: Array.from(
            { length: 2 },
            (): typeof authorization => ({
              ...authorization,
              request: 'x'.repeat(1.5 * MIB),
            }),
          ),
        },
      ],
    ])(
      'records %s once, apart from the limits count',
      async (name, size, extra): Promise<void> => {
        await expect(
          attempt(({ options }): void => {
            Object.assign(options, extra);
          }),
        ).resolves.toEqual([refusedRoute('refused', name, size)]);
      },
    );

    it.each<[string, string, Record<string, string>]>([
      ['secret_env_count', '1024_to_4096_items', manyEntries(1025, 'x')],
      [
        'secret_env_bytes',
        '256_kib_to_1_mib',
        { TOKEN: 'x'.repeat(256 * 1024) },
      ],
      ['secret_env_entry', 'not_measured', { 'A=B': 'x' }],
    ])(
      'records %s once for a start with too much',
      async (name, size, env): Promise<void> => {
        const events = await workflowRouteEvents(async (): Promise<void> =>
          expect(
            daemonRoute.startPipelineInDaemon({
              params: {
                executionId: 'limits-secrets',
                pipelineId: 'limits',
                definitionSource: 'inline',
                runScope: 'worktree',
                workspaceId: GOLDEN_WORKSPACE_ID,
                worktreeId: GOLDEN_WORKTREE_ID,
                owner: 'personal',
                initiationSource: 'user',
              },
              signal: new AbortController().signal,
              secrets: { env },
              options: {
                pipelineId: 'limits',
                cwd: world.worktreePath,
                runtime: createElectronExecutionRuntime(),
              },
              launch: {
                processEnvironment: {},
                pipelineLaunch: {
                  cwd: world.worktreePath,
                  bundledActionsDir: world.root,
                  env: {},
                  pipeline: { jobs: {} },
                },
              },
            }),
          ).rejects.toMatchObject({
            payload: { code: 'worker.pipeline.launchRefused' },
          }),
        );
        expect(events).toEqual([refusedRoute('environment', name, size)]);
      },
    );

    const text = (length: number): { text: string } => ({
      text: 'x'.repeat(length),
    });
    const codexEnvironment = (
      environment: Record<string, string>,
    ): Record<string, unknown> => ({
      codexEnvironment: { environment, logicalWorkspaceEnvironmentId: 'w' },
    });
    it.each<[string, string, Record<string, unknown>]>([
      [
        'event_text_bytes',
        '1_to_2_mib',
        { event: { name: 'plan_ready', planText: 'x'.repeat(MIB + 1) } },
      ],
      [
        'package_yaml_bytes',
        '8_to_16_mib',
        {
          pipelinePackage: {
            digest: `pp:v1:${'A'.repeat(43)}`,
            rawPipeline: 'x'.repeat(10 * MIB + 1),
            source: { kind: 'pipeline', localPipelineId: 'limits' },
          },
        },
      ],
      [
        'model_catalog_bytes',
        '1_to_2_mib',
        {
          modelCatalog: {
            MODEL_CATALOG: 'x'.repeat(700_000),
            MODEL_HARNESS_ASSIGNMENTS: 'x'.repeat(700_000),
          },
        },
      ],
      [
        'model_aliases_count',
        '1024_to_4096_items',
        {
          modelAliasResolutions: manyEntries(1025, {
            base: 'model',
            plugins: false,
          }),
        },
      ],
      ['model_config', '1_to_2_mib', { modelConfig: text(MIB) }],
      [
        'model_alias_preferences',
        '1_to_2_mib',
        { modelAliasPreferences: text(MIB) },
      ],
      [
        'plugin_preferences',
        '1_to_2_mib',
        { pluginCollectionPreferences: text(MIB) },
      ],
      [
        'plugin_collections_count',
        '256_to_1024_items',
        { pluginCollectionSnapshots: manyEntries(257, {}) },
      ],
      [
        'plugin_collection',
        '1_to_2_mib',
        { pluginCollectionSnapshots: { one: text(MIB) } },
      ],
      [
        'plugin_collections_bytes',
        '8_to_16_mib',
        { pluginCollectionSnapshots: manyEntries(9, text(950_000)) },
      ],
      ['run_target', '32_to_256_kib', { target: text(33_000) }],
      [
        'preference_locator',
        '32_to_256_kib',
        { pipelinePreferenceLocator: text(33_000) },
      ],
      [
        'shared_source',
        '32_to_256_kib',
        { sharedPipelineSource: text(33_000) },
      ],
      [
        'curated_source',
        '32_to_256_kib',
        { curatedPipelineSource: text(33_000) },
      ],
      ['run_initiator', '32_to_256_kib', { initiator: text(33_000) }],
      ['agent_origin', '32_to_256_kib', { agentOrigin: text(33_000) }],
      ['bot_mode_origins', '32_to_256_kib', { botModeOrigins: text(33_000) }],
      [
        'codex_env_count',
        '1024_to_4096_items',
        codexEnvironment(manyEntries(1025, 'x')),
      ],
      [
        'codex_env_bytes',
        '256_kib_to_1_mib',
        codexEnvironment({ VALUE: 'x'.repeat(256 * 1024) }),
      ],
      ['codex_env_entry', 'not_measured', codexEnvironment({ 'A=B': 'x' })],
    ])(
      'names %s from what the launch schema refuses',
      (name, size, extra): void => {
        const launch = {
          pipeline: {},
          cwd: '/run',
          bundledActionsDir: '/actions',
          env: {},
          secretEnv: {},
        };
        expect(WorkerPipelineHostLaunchSchema.safeParse(launch).success).toBe(
          true,
        );
        const refused = { ...launch, ...extra };
        const parsed = WorkerPipelineHostLaunchSchema.safeParse(refused);
        if (parsed.success) throw new Error('The launch fits its limits.');
        expect(
          workerPipelineLaunchSchemaLimit(refused, parsed.error.issues),
        ).toEqual({ name, size });
      },
    );
    it('records only known workflow limit labels and no private fields', async (): Promise<void> => {
      const secret = canaries[0] ?? 'hidden-value';
      const name = canaries[1] ?? 'hidden-name';
      const changes: readonly ((start: Start) => void)[] = [
        ({ env }): void => {
          Object.assign(env, { [name]: { nested: secret } });
        },
        ({ env }): void => {
          env[`${name}\0`] = secret;
        },
        ({ inputs }): void => {
          inputs[name] = secret.repeat(MIB / 16);
        },
        ({ options }): void => {
          Object.assign(options, {
            pipelineDataDir: join(world.root, secret.repeat(300)),
          });
        },
      ];
      const events: Record<string, unknown>[] = [];
      for (const change of changes) events.push(...(await attempt(change)));
      expect(events).toHaveLength(changes.length);
      const sent = JSON.stringify(events);
      for (const hidden of [secret, name, world.root, 'limits-'])
        expect(sent).not.toContain(hidden);
      const allowed: readonly string[] =
        DESKTOP_OPERATIONS['canopy.daemon_route'].contextKeys;
      for (const event of events)
        expect(Object.keys(event).sort()).toEqual([...allowed].sort());
      expect(
        routeTelemetry.daemonRouteLabels('workflows', 'limits', {
          name: secret,
          size: name,
        }),
      ).toEqual(refusedRoute('limits', 'other', 'other'));
    });
  });

  const hostLaunch = (
    { options }: Parameters<typeof inDaemon>[0],
    extra: object = {},
  ): Parameters<typeof inDaemon>[0]['launch'] => ({
    processEnvironment: {},
    pipelineLaunch: {
      cwd: options.cwd,
      bundledActionsDir: options.runtime.bundledActionsDir,
      env: {},
      ownerBound: true,
      precommitHooks: 'owner',
      event: options.planId
        ? { name: 'plan_ready', planText: 'Fixture', planId: options.planId }
        : { name: 'task_ready', taskText: 'Fixture' },
      pipeline: {
        jobs: { run: { steps: [{ uses: 'builtin/git-commit-push' }] } },
      },
      ...extra,
    },
  });
  const buildsHostLaunch = (): void =>
    route({
      startPipelineInDaemon: inDaemon,
      buildDaemonPipelineLaunch: (_pipeline, options) =>
        Promise.resolve({
          ok: true,
          launch: {
            processEnvironment: {},
            pipelineLaunch: {
              cwd: options.cwd,
              bundledActionsDir: options.runtime.bundledActionsDir,
              env: {},
              pipeline: { jobs: {} },
            },
          },
        }),
    });

  const invalid = {
    kind: 'invalid_argument',
    code: 'worker.pipeline.launchRefused',
    retry: { kind: 'never' },
  };
  const gone = (reason: string): object => ({
    kind: 'unavailable',
    code: 'worker.pipeline.daemonUnavailable',
    retry: { kind: 'same_request' },
    details: { reason, effects: 'none' },
  });
  it.each([
    ['its environment cannot be passed on', 'environment', 0, invalid],
    [
      'the app cannot host its actions',
      'host_actions',
      0,
      gone('host_actions'),
    ],
    [
      'nothing answers for the app',
      'owner_unavailable',
      0,
      gone('owner_unavailable'),
    ],
    [
      'the app is lost before admission',
      'owner_lost',
      1,
      gone('owner_unavailable'),
    ],
    [
      'the service holds the login',
      'login',
      1,
      pipelineServiceLoginRefusedError().payload,
    ],
    [
      'a resend is refused',
      'resent',
      2,
      { code: 'worker.pipeline.startFailed' },
    ],
    [
      'its workflow process hung before it said whether the run began',
      'stalled',
      1,
      { code: 'worker.pipeline.hostLost', retry: { kind: 'never' } },
    ],
    [
      'the daemon predates packages',
      'older',
      0,
      { code: 'worker.pipeline.packageUnavailable' },
    ],
    [
      'its package changed',
      'package',
      1,
      pipelinePackageRefusedError('changed').payload,
    ],
  ])(
    'fails without running here when %s',
    async (_label, gate, sends, payload) => {
      const stalled =
        gate === 'stalled' ? await stalledStartFailure('malformed') : undefined;
      const local = swap(
        jest
          .spyOn(pipelineExecutor, 'executePipeline')
          .mockRejectedValue(new Error('Unexpected in-process launch')),
      );
      const settlement = swap(
        jest
          .spyOn(pipelineOwner, 'ensureDaemonPipelineOwnerSettlement')
          .mockResolvedValue(undefined),
      );
      if (gate === 'owner_unavailable')
        settlement.mockRejectedValue(new Error('Subscription closed'));
      const refusal =
        gate === 'package'
          ? pipelinePackageRefusedError('changed')
          : gate === 'owner_lost'
            ? pipelineOwnerUnavailableError()
            : (stalled ?? pipelineServiceLoginRefusedError());
      const double = daemon(
        (_name, _params, attempt) =>
          Promise.reject(
            gate === 'resent' && attempt === 1
              ? markUnreachable(new Error('Dropped.'), 'connection_lost')
              : new CanopyClientError(refusal.payload),
          ),
        { [START]: gate === 'older' ? 2 : 3 },
      );
      connect(double);
      buildsHostLaunch();
      inDaemon.mockImplementation((args) =>
        daemonRoute.startPipelineInDaemon({
          ...args,
          ...(gate === 'host_actions' && {
            options: { ...args.options, runtime: { ...args.options.runtime } },
          }),
          ...(gate === 'environment' && {
            secrets: { env: { SECRET_KEY: 'invalid\0value' } },
          }),
          launch: hostLaunch(args, {
            event: undefined,
            ...((gate === 'package' || gate === 'older') && {
              pipelinePackage: {
                digest: `pp:v1:${'A'.repeat(43)}`,
                rawPipeline: 'name: Packaged',
                source: {
                  kind: 'pipeline',
                  localPipelineId: args.options.pipelineId,
                },
              },
            }),
          }),
        }),
      );
      expect((await start('gate')).success).toBe(false);
      expect(inDaemon).toHaveBeenCalledTimes(1);
      expect(local).not.toHaveBeenCalled();
      notRun('gate');
      expect(double.sent).toHaveLength(sends);
      const { executionId } = callOf().params;
      expect(
        await hasDaemonCommitHooksPending(executionsDir, executionId),
      ).toBe(gate === 'resent' || gate === 'stalled');
      expect((await recordOf(executionId)).status).toBe('failed');
      await expect(inDaemon.mock.results[0]?.value).rejects.toMatchObject({
        payload,
      });
      if (stalled) {
        await expect(inDaemon.mock.results[0]?.value).rejects.toMatchObject({
          name: 'CanopyOperationError',
          payload: { message: stalled.payload.message },
        });
        await expect(
          inDaemon.mock.results[0]?.value,
        ).rejects.not.toHaveProperty('payload.details.effects', 'none');
      }
    },
  );

  describe('over sessions that get their lease back after a sleep', () => {
    const CANCEL = 'worker.pipeline.execution.cancel';
    let template: ExecutionState;
    let running: boolean;
    let drops: boolean;
    let own: DaemonDouble;
    let owner: DaemonDouble;
    let attached: jest.SpiedFunction<
      typeof modelOwner.attachDaemonPipelineOwnerRun
    >;
    const detach = jest.fn<Promise<void>, [ExecutionState | null]>();
    const namesOf = (double: DaemonDouble): unknown[] =>
      double.sent.map(([name]) => name);
    beforeEach(async () => {
      if (!template) {
        await keepPipelineStartsInProcess();
        template = await run('lease-template');
      }
      running = drops = false;
      const reply: Reply = (name, { executionId }, attempt) => {
        if (drops && attempt === 1) return own.drop();
        const status = name === CANCEL ? 'cancelled' : 'running';
        writeFileSync(
          fileOf(executionId),
          JSON.stringify(
            name === CANCEL || running ? { ...template, status } : template,
          ).replaceAll(template.id, executionId),
        );
        if (name === CANCEL)
          for (const report of Array.from(own.followers))
            report({
              kind: 'item',
              item: {
                kind: 'execution',
                executionId,
                event: 'execution.cancelled',
                execution: { executionId, status },
              },
            });
        return Promise.resolve({ execution: { executionId } });
      };
      own = daemon(reply);
      owner = daemon(reply);
      detach.mockReset().mockResolvedValue(undefined);
      connect(own, { owner });
      swap(
        jest
          .spyOn(pipelineOwner, 'ensureDaemonPipelineOwnerSettlement')
          .mockImplementation(() =>
            owner.leased()
              ? Promise.resolve()
              : Promise.reject(new Error(DAEMON_LEASE_REQUIRED_MESSAGE)),
          ),
      );
      swap(
        jest
          .spyOn(definitionOwner, 'registerDaemonDefinitionOwnerRequests')
          .mockImplementation(() => undefined),
      );
      attached = swap(
        jest
          .spyOn(modelOwner, 'attachDaemonPipelineOwnerRun')
          .mockReturnValue(detach),
      );
      buildsHostLaunch();
      inDaemon.mockImplementation((args) =>
        daemonRoute.startPipelineInDaemon({
          ...args,
          launch: hostLaunch(args),
        }),
      );
    });
    const asleep = (which: string): DaemonDouble => {
      const late = which === 'owner' ? owner : own;
      late.sleep();
      return late;
    };
    async function expectNothingStarted(): Promise<void> {
      own.grant();
      owner.grant();
      await outcome(Promise.resolve(inDaemon.mock.results[0]?.value));
      expect(own.sent).toEqual([]);
      expect(own.registrations.size + owner.registrations.size).toBe(0);
      expect(inDaemon).toHaveBeenCalledTimes(1);
      const { executionId } = callOf().params;
      expect(
        await hasDaemonCommitHooksPending(executionsDir, executionId),
      ).toBe(false);
      expect(existsSync(fileOf(executionId))).toBe(false);
      notRun('lease');
    }

    it.each(['own', 'owner', 'own, lost while the launch was prepared'])(
      'waits for the lease of the %s session, then starts the run once',
      async (which) => {
        const prepared = which.includes('prepared');
        const late = prepared ? own : asleep(which);
        if (prepared)
          own.onLeaseCheck = (checked): void => {
            if (checked === 2) own.sleep();
          };
        const started = start('lease');
        await Promise.race([late.waiting, started]);
        expect(own.sent).toEqual([]);
        late.grant();
        expect(await started).toMatchObject({ success: true });
        expect(namesOf(own)).toEqual([START]);
        expect(late.registrations.size).toBe(0);
        notRun('lease');
      },
    );

    it.each([
      ['runs out', 'own'],
      ['runs out on the owner session', 'owner'],
      ['ends with its session', 'own'],
    ])(
      'fails a start whose wait %s as one to try again, with nothing sent',
      async (how, which) => {
        const late = asleep(which);
        if (how !== 'ends with its session')
          late.onLeaseCheck = (checked): void => {
            if (checked !== 1) return;
            const real = globalThis.setTimeout;
            const clock = swap(jest.spyOn(globalThis, 'setTimeout'));
            clock.mockImplementation((work: () => void, ms?: number) => {
              clock.mockRestore();
              return real(work, ms === 30_000 ? 0 : ms);
            });
          };
        const started = start('lease');
        await Promise.race([late.waiting, started]);
        if (how === 'ends with its session') late.end();
        expect(await started).toMatchObject({
          ...refused(),
          errorCode: 'service_unavailable',
        });
        await expect(inDaemon.mock.results[0]?.value).rejects.toMatchObject(
          unavailable('reconnecting'),
        );
        expect(detach.mock.calls).toEqual(which === 'own' ? [[null]] : []);
        await expectNothingStarted();
      },
    );

    it.each([
      ['run', 'own'],
      ['operation', 'own'],
      ['run', 'owner'],
    ])(
      'never starts a run when a person cancels its %s while the %s session sleeps',
      async (by, which) => {
        const late = asleep(which);
        const started = start('lease');
        await Promise.race([late.waiting, started]);
        const { executionId } = callOf().params;
        if (by === 'run')
          await expect(
            cancelPipelineExecutionFromMain({
              executionId,
              getWindow: () => null,
            }),
          ).rejects.toThrow();
        else
          await operations.service.cancel(
            (await recordOf(executionId)).operationId,
            { reason: 'Stopped by the user.', requestedBy: 'golden' },
          );
        const result = await started;
        expect(result).toMatchObject(refused('The operation was cancelled.'));
        expect(result).not.toHaveProperty('errorCode');
        expect((await recordOf(executionId)).status).toBe(
          by === 'run' ? 'failed' : 'cancelled',
        );
        await expectNothingStarted();
      },
    );

    it('starts on live leases, sent again under the same key when its connection drops, for the plan it was asked for, and is cancelled there by the window or Remote Control', async () => {
      running = true;
      for (const [sender, dropped] of [
        [WINDOW_SENDER, false],
        [REMOTE_CONTROL_SENDER, false],
        [WINDOW_SENDER, true],
      ] as const) {
        drops = dropped;
        inDaemon.mockClear();
        own.sent.length = 0;
        expect(await start('lease', plain, { planId: 'plan-1' })).toMatchObject(
          { success: true, data: { status: 'running' } },
        );
        const { executionId } = callOf().params;
        expect(attached.mock.lastCall?.[0].executionId).toBe(executionId);
        expect(attached.mock.lastCall?.[0].scope().planId).toBe('plan-1');
        const follower = getDaemonPipelineExecutionHandle(executionId);
        expect(
          await invokeIpcFromSender(
            sender,
            PIPELINE_CHANNELS.CANCEL_EXECUTION,
            executionId,
          ),
        ).toMatchObject({
          success: true,
          data: { id: executionId, status: 'cancelled' },
        });
        expect(namesOf(own)).toEqual(
          dropped ? [START, START, CANCEL] : [START, CANCEL],
        );
        if (dropped) expect(own.sent[1]).toEqual(own.sent[0]);
        expect(own.sent[0]?.[2]).toMatchObject({
          metadata: { idempotencyKey: executionId },
        });
        expect((await follower?.waitForCompletion())?.status).toBe('cancelled');
        expect(own.registrations.size).toBe(0);
      }
      notRun('lease');
    });

    it.each([true, false])(
      'remembers whether the daemon took its pull request steps, and that its launch listed what only the app runs: %s',
      async (taken) => {
        inDaemon.mockImplementation((args) =>
          daemonRoute.startPipelineInDaemon({
            ...args,
            launch: hostLaunch(args, {
              precommitHooks: undefined,
              repositoryActions: taken ? 'brokered' : undefined,
              modelCatalog: {
                MODEL_CATALOG: '[]',
                MODEL_HARNESS_ASSIGNMENTS: '{}',
              },
              pipeline: {
                jobs: {
                  run: { steps: [{ uses: 'builtin/github-create-pr' }] },
                },
              },
            }),
          }),
        );
        expect(await start('lease')).toMatchObject({ success: true });
        const { executionId } = callOf().params;
        expect(await readMark(executionId)).toEqual({
          ...plainMark,
          ownerBound: true,
          modelSteps: true,
          ...(taken && { repositoryActions: true }),
        });
        const copy = `${executionId}-copy`;
        await copyDaemonLaunchCatalog(executionsDir, executionId, copy);
        for (const id of [executionId, copy])
          expect(await readDaemonLaunchListsAppTurns(executionsDir, id)).toBe(
            true,
          );
      },
    );
  });

  it("removes a shared workflow's saved copy when a person stops the start before it is sent", async () => {
    const executionId = 'shared-stopped-start';
    const folder = join(executionsDir, executionId);
    serveSharedWorkflow('shared-stopped');
    const building = Promise.withResolvers<void>();
    route({
      startPipelineInDaemon: inDaemon,
      buildDaemonPipelineLaunch: (_pipeline, _options, stop) =>
        new Promise((_resolve, reject) => {
          stop?.addEventListener('abort', () => reject(canopyCancelledError()));
          building.resolve();
        }),
    });
    const started = start('shared-stopped', plain, {
      executionId,
      sharedPipeline: { serverId: 'canopy-cloud', remoteId: 'shared-stopped' },
    });
    await Promise.race([building.promise, started]);
    expect(existsSync(join(folder, 'shared-pipeline.yaml'))).toBe(true);
    expect(
      await cancelPipelineExecutionFromMain({
        executionId,
        getWindow: () => null,
      }),
    ).toMatchObject({ id: executionId, status: 'cancelled' });
    expect(await started).toEqual(refused('The operation was cancelled.'));
    expect(existsSync(folder)).toBe(false);
    expect(inDaemon).not.toHaveBeenCalled();
  });

  describe('outside a worktree', () => {
    const COWORK_ID = 'golden-cowork';
    const ORGANIZATION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const manifestOf = (id: string): string =>
      join(world.dataDir, 'workspaces', id, 'workspace.json');
    let double: DaemonDouble;
    function daemonIs(revision: number): void {
      double = daemon(() => Promise.resolve({}), { [START]: revision });
      connect(double, { dataRoot: world.dataDir });
    }
    function organizationMatches(matches: boolean): void {
      swap(
        jest
          .spyOn(backgroundContext, 'resolveBackgroundTargetContext')
          .mockResolvedValue({
            matches,
            target: { workspaceOwner: { kind: 'personal' } },
            targetOwner: { kind: 'personal' },
            ownershipTransferred: false,
          }),
      );
    }
    const folder = (cwd = world.sourceRepo): Partial<StartOptions> => ({
      cwd,
      projectId: GOLDEN_WORKSPACE_ID,
      scope: 'directory',
      target: { scope: 'directory', path: cwd },
    });
    const cowork = (
      cwd = getCoworkWorkspaceRootDir(COWORK_ID),
    ): Partial<StartOptions> => ({
      ...folder(cwd),
      projectId: COWORK_ID,
    });
    const built = (
      place: object,
      signal?: AbortSignal,
    ): ReturnType<typeof build> =>
      build(
        [{ id: 'only', run: 'true' }],
        {
          cwd: world.sourceRepo,
          repoPath: undefined,
          scope: undefined,
          projectId: undefined,
          worktreeId: undefined,
          ...place,
        },
        {},
        'dispatch',
        {},
        signal,
      );
    const stays = { ok: false, reason: 'scope' };
    beforeEach(() => {
      const index = join(world.dataDir, 'workspaces', 'index.json');
      const files = [index, manifestOf(GOLDEN_WORKSPACE_ID)].map(
        (path) => [path, readFileSync(path, 'utf8')] as const,
      );
      const types = new Map(
        listRegisteredWorkspaceIds().map((id) => [
          id,
          partial<WorkspaceType>(getWorkspaceType(id)),
        ]),
      );
      cleanups.push(() => {
        for (const [path, text] of files) writeFileSync(path, text);
        registerWorkspaceTypes(types);
        registerWorkspaceExternalPaths(new Map());
      });
      const known = partial<{ workspaces: object[] }>(
        JSON.parse(readFileSync(index, 'utf8')),
      );
      known.workspaces.push({
        id: COWORK_ID,
        name: 'Cowork',
        type: 'cowork',
        color: '#38BDF8',
        collapsed: false,
        order: 1,
      });
      writeFileSync(index, JSON.stringify(known));
      mkdirSync(dirname(manifestOf(COWORK_ID)), { recursive: true });
      writeFileSync(
        manifestOf(COWORK_ID),
        JSON.stringify({ version: 1, type: 'cowork', repos: [] }),
      );
      registerWorkspaceTypes(
        new Map([
          ...types,
          [GOLDEN_WORKSPACE_ID, 'single-repo'],
          [COWORK_ID, 'cowork'],
        ]),
      );
      mkdirSync(getCoworkWorkspaceRootDir(COWORK_ID), { recursive: true });
      swap(
        jest
          .spyOn(daemonScopeResolver, 'getDaemonScopeResolver')
          .mockImplementation(() =>
            createFilesystemScopeResolver({
              canonicalDataRoot: world.dataDir,
              authorityId: 'golden-authority',
              targetId: 'in_process_worker',
              coworkManagedDirName: '.canopy',
              paths: { join, resolve, isAbsolute, sep, basename },
              rootIdentity: (value) => Promise.resolve(value),
            }),
          ),
      );
    });

    it('sends a global, Cowork or project folder run to the daemon with its own place, and runs nothing here when it is down', async () => {
      daemonIs(4);
      const { cwd: treeCwd, scope: treeScope, target } = inWorktree();
      const byTarget = { cwd: treeCwd, scope: treeScope, target };
      for (const [scope, place, ids, cwd] of [
        ['global', GLOBAL, [null, null], world.dataDir],
        [
          'directory',
          { ...cowork(), worktreeId: 'home' },
          [COWORK_ID, 'home'],
          getCoworkWorkspaceRootDir(COWORK_ID),
        ],
        ['directory', folder(), [GOLDEN_WORKSPACE_ID, null], world.sourceRepo],
        [
          'worktree',
          byTarget,
          [GOLDEN_WORKSPACE_ID, GOLDEN_WORKTREE_ID],
          world.worktreePath,
        ],
      ] as const) {
        inDaemon.mockClear();
        expect(
          await start('place', scoped(scope), AUTOMATED, place),
        ).toMatchObject(refused());
        expect(callOf().params).toMatchObject({
          runScope: scope,
          workspaceId: ids[0],
          worktreeId: ids[1],
        });
        expect(callOf().launch.pipelineLaunch.cwd).toBe(cwd);
      }
      notRun('place');
    });

    it('runs a project folder in this app, and lets it go on there, while the daemon is too old for it', async () => {
      daemonIs(3);
      const result = await start(
        'older',
        scoped('directory'),
        AUTOMATED,
        folder(),
      );
      if (!result.success) throw new Error(result.error);
      const state = await waitForExecution(executionsDir, result.data.id, [
        'success',
      ]);
      expect(inDaemon).not.toHaveBeenCalled();
      expect(existsSync(observed('older'))).toBe(true);
      const again = (
        repoPath?: string,
      ): ReturnType<typeof buildDaemonPipelineRelaunch> =>
        buildDaemonPipelineRelaunch(state, {
          runtime: createElectronExecutionRuntime(),
          env: {},
          repoPath,
          claudeWorkerStrictMcp: false,
        });
      expect(await again()).toBeNull();
      daemonIs(4);
      expect((await again())?.pipelineLaunch.cwd).toBe(world.sourceRepo);
      expect(await again(world.worktreePath)).toBeNull();
    });

    it('keeps a run in this app wherever the daemon would refuse its place', async () => {
      organizationMatches(false);
      daemonIs(11);
      expect(await built(folder())).toMatchObject({ ok: true });
      const { target } = inWorktree();
      const tree = { cwd: world.worktreePath, scope: 'worktree' };
      for (const place of [
        folder(world.worktreePath),
        { ...folder(), repoPath: world.worktreePath },
        { ...folder(), worktreeId: GOLDEN_WORKTREE_ID },
        { ...folder(), projectId: undefined },
        { ...folder(), executionContext: `org:${ORGANIZATION}` },
        tree,
        { ...tree, projectId: GOLDEN_WORKSPACE_ID },
        { ...tree, worktreeId: GOLDEN_WORKTREE_ID },
        { ...tree, target, projectId: COWORK_ID },
        { scope: 'global', repoPath: world.sourceRepo },
      ])
        expect(await built(place)).toEqual(stays);
      ownerPossible.mockReturnValue(false);
      expect(await built(folder())).toEqual(stays);
    });

    it('sends a linked folder, one that holds the data root, or another owner only to a daemon new enough to check it', async () => {
      organizationMatches(true);
      const link = join(world.root, 'linked-source');
      symlinkSync(world.sourceRepo, link, 'junction');
      cleanups.push(() => rmSync(link));
      const save = (id: string, fields: object): void =>
        writeFileSync(
          manifestOf(id),
          JSON.stringify({
            version: 1,
            type: 'single-repo',
            repos: [],
            ...fields,
          }),
        );
      const needsNewDaemon = async (place: object): Promise<void> => {
        daemonIs(11);
        expect(await built(place)).toMatchObject({
          ok: true,
          launch: { folderRevision: 11 },
        });
        daemonIs(10);
        expect(await built(place)).toEqual(stays);
      };
      await needsNewDaemon({
        ...folder(),
        executionContext: `org:${ORGANIZATION}`,
      });
      for (const repoPath of [link, world.root]) {
        save(GOLDEN_WORKSPACE_ID, { repoPath });
        await needsNewDaemon(folder(repoPath));
      }
      save(COWORK_ID, { type: 'cowork', externalPath: link });
      registerWorkspaceExternalPaths(new Map([[COWORK_ID, link]]));
      await needsNewDaemon(cowork(link));
      save(GOLDEN_WORKSPACE_ID, {
        repoPath: world.sourceRepo,
        owner: {
          type: 'organization',
          organizationId: ORGANIZATION,
          projectId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          instanceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          bindingGeneration: 0,
        },
      });
      expect(await built(folder())).toMatchObject({ ok: false });
      swap(
        jest
          .spyOn(backgroundContext, 'backgroundExecutionContextEnabled')
          .mockReturnValue(false),
      );
      await needsNewDaemon(folder());
    });

    it.each(
      rows<
        [
          string,
          number,
          Partial<daemonRoute.DaemonPipelineLaunch>,
          Partial<WorkerPipelineHostLaunch>,
        ]
      >([
        ['an ordinary folder', 3, {}, {}],
        ['a linked folder', 10, { folderRevision: 11 }, {}],
        ['a strict run', 11, {}, { claudeWorkerStrictMcp: true }],
        [
          'a task that brings a plan',
          12,
          {},
          { event: { name: 'task_ready', taskText: 'x', planText: '# Plan' } },
        ],
        [
          'Codex plugins',
          13,
          { folderRevision: 11 },
          { codexPlugins: 'owner' },
        ],
        [
          'strict Codex plugins',
          13,
          {},
          { claudeWorkerStrictMcp: true, codexPlugins: 'owner' },
        ],
        ['children the app answers for', 14, {}, { childWorkflows: 'owner' }],
        ['an action still missing', 15, {}, { runtimeActions: 'check' }],
        ['a message with a file', 16, { messageInputs: true }, {}],
        ['a model known only as it runs', 17, {}, { runtimeModels: 'owner' }],
        [
          'a child in another folder',
          20,
          {},
          { childWorkflows: 'owner', childFolders: 'checked' },
        ],
        [
          'a plan that is gone',
          23,
          {},
          { event: { name: 'plan_ready', planCopy: 'missing' } },
        ],
        [
          'a plan file the daemon may not open',
          24,
          {},
          { event: { name: 'plan_ready', planName: 'docs/plan.md' } },
        ],
      ]),
    )(
      'sends nothing for %s to an older daemon that took over after the launch was built',
      async (_needs, revision, launch, needs) => {
        daemonIs(revision);
        const executionRuntime = createElectronExecutionRuntime();
        await expect(
          daemonRoute.startPipelineInDaemon({
            params: {
              executionId: 'replaced',
              pipelineId: 'folder-run',
              definitionSource: 'inline',
              runScope: 'directory',
              workspaceId: GOLDEN_WORKSPACE_ID,
              worktreeId: null,
              owner: 'personal',
              initiationSource: 'user',
            },
            signal: new AbortController().signal,
            secrets: { env: {} },
            options: {
              pipelineId: 'folder-run',
              cwd: world.sourceRepo,
              runtime: executionRuntime,
            },
            launch: {
              processEnvironment: {},
              ...launch,
              pipelineLaunch: {
                cwd: world.sourceRepo,
                bundledActionsDir: executionRuntime.bundledActionsDir,
                env: {},
                pipeline: { jobs: {} },
                ...needs,
              },
            },
          }),
        ).rejects.toMatchObject({
          payload: {
            ...unavailable('older_daemon').payload,
            retry: { kind: 'same_request' },
          },
        });
        expect(double.sent).toEqual([]);
      },
    );

    describe('while another copy of the app may own the daemon', () => {
      type Process = { readonly pid: number; readonly startIdentity: string };
      type Client = ElectronDaemonClient;
      type Control = Parameters<typeof daemonRoute.controlPipelineInDaemon>[0];
      const OURS: Process = { pid: 4101, startIdentity: 'ours' };
      const THEIRS: Process = { pid: 4102, startIdentity: 'theirs' };
      const CANCEL = 'worker.pipeline.execution.cancel';
      const RESUME = 'worker.pipeline.execution.resume';
      const REFUSED = { payload: { code: 'worker.pipeline.launchRefused' } };
      const TRY_AGAIN = {
        payload: {
          ...unavailable('owner_unavailable').payload,
          retry: { kind: 'same_request' },
        },
      };
      const ONLY: Steps = [{ id: 'only', run: 'true' }];
      let owned: Process;
      let running: Process | null;
      let events: string[];
      let instructions: unknown[][];
      let attaching: number;
      let proves: boolean | undefined;
      let claims: number;
      let held: Promise<void> | undefined;
      let opening: Promise<void> | undefined;
      let streams: ((frame: unknown) => void)[];
      let descriptor: jest.Mock<Promise<unknown>, []>;
      let inspected: jest.Mock<Promise<Process | null>, []>;
      let claim: jest.SpiedFunction<typeof daemonOwner.getDaemonOwnerSession>;
      let settle: jest.SpiedFunction<
        typeof pipelineOwner.ensureDaemonPipelineOwnerSettlement
      >;
      let saved: ExecutionState;

      const session = (
        fields: object,
      ): Awaited<ReturnType<typeof daemonOwner.getDaemonOwnerSession>> =>
        partial({
          signal: new AbortController().signal,
          lease: { state: 'active' },
          ...fields,
        });
      function takeOver(): void {
        if (running?.pid !== owned.pid) claims += 1;
        owned = running ?? owned;
      }
      async function attach(): Promise<Client> {
        attaching += 1;
        await opening;
        const proven = proves ?? running?.pid === owned.pid;
        const life = new AbortController();
        events.push('connect');
        const client = {
          identity: { authorityId: 'golden-authority', profile: 'core+worker' },
          signal: life.signal,
          manifest: {
            has: (): boolean => proven,
            schemaRevisions: new Map(
              Object.entries({
                ...WORKER_PIPELINE_EXECUTION_START_SCHEMA_REVISIONS,
                ...WORKER_PIPELINE_CONTROL_SCHEMA_REVISIONS,
              }),
            ),
          },
          instruction: async (
            name: string,
            ...args: unknown[]
          ): Promise<unknown> => {
            if (name.startsWith('core.client.lease.'))
              return {
                leaseId: 'lease',
                revision: 1,
                renewAfterMs: 60_000,
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
              };
            events.push(name);
            instructions.push([name, ...args]);
            await held;
            throw new CanopyClientError({
              kind: 'failed_precondition',
              code: 'worker.pipeline.launchRefused',
              message: 'Refused.',
              retry: { kind: 'never' },
            });
          },
          openStream: (): Promise<object> =>
            Promise.resolve({
              onFrame: (report: (frame: unknown) => void) =>
                streams.push(report),
              close: () => undefined,
            }),
          close: (): Promise<void> => {
            if (!life.signal.aborted) events.push('close');
            life.abort();
            return Promise.resolve();
          },
        };
        return partial(client);
      }
      beforeEach(async () => {
        route({ selectDaemonPipeline: () => false });
        saved ??= await run('claimed');
        daemonIs(11);
        [owned, running, claims, events, streams] = [OURS, OURS, 0, [], []];
        instructions = [];
        [attaching, proves] = [0, undefined];
        held = opening = undefined;
        descriptor = jest.fn(() =>
          Promise.resolve(
            running && {
              version: 1,
              ...running,
              endpoint: { kind: 'socket', path: '/run/core.sock' },
              protocolRange: { min: 1, max: 1 },
              buildVersion: '1.0.0',
              tokenRef: '/run/core.token',
            },
          ),
        );
        inspected = jest.fn(() => Promise.resolve(running));
        const service = createElectronDaemonConnectionService<Client>({
          enabled: true,
          authorityId: 'golden-authority',
          attach,
        });
        cleanups.push(() => void service.dispose());
        jest.mocked(daemonAccess.getElectronDaemonConnections).mockReturnValue({
          ...service,
          get: (caller, ...rest) =>
            caller.clientInstanceId === 'electron-main:pipelines'
              ? service.get(caller, ...rest)
              : Promise.reject(
                  markUnreachable(new Error('Down.'), 'connection_lost'),
                ),
        });
        claim = jest
          .mocked(daemonOwner.getDaemonOwnerSession)
          .mockImplementation(() => {
            events.push('claim');
            takeOver();
            return Promise.resolve(session({}));
          });
        settle = swap(
          jest
            .spyOn(pipelineOwner, 'ensureDaemonPipelineOwnerSettlement')
            .mockImplementation(() => Promise.resolve(takeOver())),
        );
        swap(
          jest
            .spyOn(daemonOwner, 'daemonOwnerClaims')
            .mockImplementation(() => claims),
        );
        swap(
          jest.spyOn(daemonAccess, 'peekElectronDaemonHost').mockReturnValue(
            partial({
              owner: {
                hasSpawned: () => true,
                isSpawnedDaemon: async () => {
                  await descriptor();
                  return (
                    running?.pid === owned.pid && (await inspected()) !== null
                  );
                },
              },
              launch: {
                ports: {
                  descriptor: { read: descriptor },
                  supervisor: { inspectProcess: inspected },
                },
              },
            }),
          ),
        );
      });
      const claimFails = (): unknown =>
        claim.mockRejectedValueOnce(new Error('Another app owns it.'));
      const packaged = (source: object): object => ({
        pipelinePackage: {
          digest: `pp:v1:${'A'.repeat(43)}`,
          rawPipeline: plain,
          manifest: {
            version: 1,
            pipelineContentHash: 'unowned',
            resources: [],
            bindings: [],
            environmentRequirements: [],
            totalFiles: 0,
            totalBytes: 0,
          },
          cachedPackagePath: join(
            getPipelinePackagesDir(),
            'packages',
            'A'.repeat(43),
          ),
          source,
        },
      });
      const task = {
        eventName: 'task_ready',
        eventData: { task_ready: { task_text: 'Fix it.' } },
      };
      const needsClaim: readonly (readonly [string, () => object])[] = [
        [
          'scope',
          () => ({ ...folder(), repoPath: undefined, worktreeId: undefined }),
        ],
        ['trigger', () => task],
        [
          'trigger',
          () => {
            const plan = join(world.worktreePath, 'claimed-plan.md');
            writeFileSync(plan, '# Plan');
            return {
              eventName: 'plan_ready',
              eventData: { plan_ready: { plan_path: plan } },
            };
          },
        ],
        [
          'trigger',
          () => ({
            eventName: 'task_ready',
            eventData: { task_ready: { task_path: 'claimed-docs/task.md' } },
          }),
        ],
        [
          'trigger',
          () => {
            const plan = join(world.root, 'claimed-outside-plan.md');
            writeFileSync(plan, '# Outside');
            return {
              eventName: 'plan_ready',
              eventData: { plan_ready: { plan_path: plan } },
            };
          },
        ],
        ['package', () => packaged({ kind: 'shared', remoteId: 'w1' })],
        ['package', () => packaged({ kind: 'curated', key: 'w1' })],
      ];
      const inUse = async (): Promise<() => Promise<unknown>> => {
        const answer = Promise.withResolvers<void>();
        held = answer.promise;
        const using = outcome(
          daemonRoute.cancelPipelineInDaemon('in-use', 'drain'),
        );
        await eventually(() => expect(events).toContain(CANCEL));
        held = undefined;
        return () => {
          answer.resolve();
          return using;
        };
      };
      const control = (
        request: Control,
        carry: object = {},
      ): Promise<unknown> =>
        daemonRoute.controlPipelineInDaemon(
          request,
          { secretEnv: {}, env: {}, ...carry },
          executionsDir,
        );
      const controls = (executionId: string): readonly Control[] => {
        const requestId = randomUUID();
        const job = { requestId, executionId, jobId: 'run' };
        return [
          {
            operation: RESUME,
            params: { requestId, executionId, initiationSource: 'user' },
          },
          {
            operation: 'worker.pipeline.execution.retry',
            params: {
              requestId,
              executionId,
              mode: 'from_start',
              newExecutionId: `${executionId}-over`,
            },
          },
          {
            operation: 'worker.pipeline.matrixJob.retry',
            params: { ...job, mode: 'failed' },
          },
          {
            operation: 'worker.pipeline.matrixVariant.cancel',
            params: { ...job, variantJobId: 'run-1' },
          },
        ];
      };
      const inFolder = (id: string): string => {
        copyRun(saved.id, id, {
          scope: 'directory',
          target: { scope: 'directory', path: world.sourceRepo },
          cwd: world.sourceRepo,
          worktree_id: undefined,
        });
        mark(id);
        return id;
      };

      it('claims it once before a run that needs its owner, which stays in this app when that fails', async () => {
        for (const [reason, needs] of needsClaim) {
          [owned, running] = [OURS, THEIRS];
          events = [];
          claimFails();
          expect(await build(ONLY, needs())).toEqual({ ok: false, reason });
          expect(events).toEqual([]);
          for (let again = 0; again < 2; again += 1)
            expect(await build(ONLY, needs())).toMatchObject({ ok: true });
          expect(events.filter((event) => event === 'claim')).toHaveLength(1);
        }
        claim.mockClear();
        events = [];
        [owned, running] = [OURS, THEIRS];
        const curated = {
          ...packaged({ kind: 'curated', key: 'w1' }),
          agentTerminalMode: true,
        };
        expect(await build([agent], curated)).toEqual({
          ok: false,
          reason: 'model_step',
        });
        const named = { id: 'any', uses: 'project/${{ inputs.action }}' };
        expect(await build([named], curated)).toEqual({
          ok: false,
          reason: 'terminal_mode',
        });
        const childOf = { inputs: {}, depth: 1 };
        expect(
          await daemonRoute.buildDaemonPipelineLaunch(
            parsePipelineText(plain),
            partial({
              pipelineId: 'claimed-child',
              runtime: createElectronExecutionRuntime(),
              ...inWorktree(),
              ...packaged({ kind: 'shared', remoteId: 'w1' }),
            }),
            undefined,
            childOf,
          ),
        ).toEqual({ ok: false, reason: 'package' });
        expect(events).toEqual([]);
        for (const place of [
          {},
          packaged({ kind: 'pipeline', localPipelineId: 'installed' }),
        ])
          expect(await build(ONLY, place)).toMatchObject({ ok: true });
        for (const now of [OURS, null]) {
          running = now;
          expect(await built(folder())).toMatchObject({ ok: true });
        }
        expect(claim).not.toHaveBeenCalled();
      });

      it('keeps its connection while preparing a model run during takeover', async (): Promise<void> => {
        const START = 'worker.pipeline.execution.start';
        const setup =
          await import('../../pipelines/daemon-pipeline-start-setup');
        const admission =
          await import('../../pipelines/daemon-pipeline-native-admission');
        const domains =
          await import('../../canopy-runtime/electron-daemon-runtime-client');
        const executionRuntime = createElectronExecutionRuntime();
        const identity = Promise.withResolvers<string>();
        const admissionIdentity = jest.fn(
          (): Promise<string> => identity.promise,
        );
        const accountRoute = swap(
          jest
            .spyOn(domains, 'getDaemonDomainRoute')
            .mockReturnValue({ admissionIdentity }),
        );
        swap(
          jest
            .spyOn(setup, 'prepareNativePipelineStartAdmission')
            .mockImplementation(
              async ({
                inspectRoutes,
              }): Promise<
                Awaited<
                  ReturnType<typeof setup.prepareNativePipelineStartAdmission>
                >
              > => ({
                routes: await inspectRoutes(),
                blockers: [],
              }),
            ),
        );
        swap(
          jest
            .spyOn(admission, 'inspectNativePipelineLaunchForAccount')
            .mockImplementation(
              async (
                _input,
                read,
              ): Promise<
                Awaited<
                  ReturnType<
                    typeof admission.inspectNativePipelineLaunchForAccount
                  >
                >
              > => ({
                blockers: (await read()) === undefined ? ['policy'] : [],
              }),
            ),
        );
        running = THEIRS;
        const started = Promise.allSettled([
          daemonRoute.startPipelineInDaemon({
            params: {
              executionId: 'being-prepared',
              pipelineId: 'model-run',
              definitionSource: 'inline',
              runScope: 'worktree',
              workspaceId: GOLDEN_WORKSPACE_ID,
              worktreeId: GOLDEN_WORKTREE_ID,
              owner: 'personal',
              initiationSource: 'user',
            },
            signal: new AbortController().signal,
            secrets: { env: {} },
            options: {
              pipelineId: 'model-run',
              cwd: world.worktreePath,
              runtime: executionRuntime,
            },
            launch: {
              processEnvironment: {},
              nativeModelSelections: [],
              pipelineLaunch: {
                cwd: world.worktreePath,
                bundledActionsDir: executionRuntime.bundledActionsDir,
                env: {},
                pipeline: { jobs: {} },
              },
            },
          }),
        ]);
        try {
          await eventually(() =>
            expect(admissionIdentity).toHaveBeenCalledTimes(1),
          );
          takeOver();
          expect(await built(folder())).toEqual(stays);
          expect(events).toEqual(['connect']);
        } finally {
          identity.resolve('account-1');
          await started;
          accountRoute.mockRestore();
        }
        expect(await started).toMatchObject([
          { status: 'rejected', reason: REFUSED },
        ]);
        expect(instructions).toMatchObject([
          [
            START,
            { executionId: 'being-prepared' },
            {
              execution: {
                pipelineLaunch: { nativeRouteBlockers: ['setup-lease'] },
              },
            },
          ],
        ]);
        expect(await built(folder())).toMatchObject({ ok: true });
        expect(events).toEqual(['connect', 'close', 'connect', START]);
      });

      it('replaces the connection it had before a claim, but never while a workflow uses it', async () => {
        for (const uses of ['a request', 'a run it follows']) {
          [owned, running] = [OURS, OURS];
          expect(await built(folder())).toMatchObject({ ok: true });
          let end: () => Promise<unknown>;
          if (uses === 'a request') end = await inUse();
          else {
            copyRun(saved.id, 'followed', {
              status: 'running',
              completed_at: undefined,
              owner_pid: process.ppid,
            });
            await daemonRoute.followSurvivingDaemonRuns(
              ['followed'],
              executionsDir,
            );
            await eventually(() => expect(streams).toHaveLength(1));
            end = async (): Promise<void> => {
              copyRun(saved.id, 'followed');
              streams[0]?.({
                kind: 'item',
                item: {
                  kind: 'execution',
                  executionId: 'followed',
                  event: 'execution.completed',
                  execution: { executionId: 'followed', status: 'success' },
                },
              });
              await eventually(() =>
                expect(
                  getDaemonPipelineExecutionHandle('followed'),
                ).toBeUndefined(),
              );
            };
          }
          running = THEIRS;
          events = [];
          expect(await built(folder())).toEqual(stays);
          expect(events).toEqual(['claim']);
          await end();
          expect(await built(folder())).toMatchObject({ ok: true });
          expect(events).toEqual(['claim', 'close', 'connect']);
        }
      });

      it('gives a parent, its child and its grandchild one run place together when the app reopens while the daemon runs them', async () => {
        const taken = (): number => {
          const { active, pending } =
            getExecutionAccounting().familyStatus().pipeline;
          return active + pending;
        };
        const family = [
          ['reopen-a', 'reopen-b', 2],
          ['reopen-b', 'reopen-c', 1],
          ['reopen-c', undefined, undefined],
          ['reopen-other', undefined, undefined],
        ] as const;
        const store = (fields: object): void => {
          for (const [id, parent, depth] of family)
            copyRun(saved.id, id, {
              parent_execution_id: parent,
              nesting_depth: depth,
              ...fields,
            });
        };
        const before = taken();
        store({
          status: 'running',
          completed_at: undefined,
          owner_pid: process.ppid,
        });
        await daemonRoute.followSurvivingDaemonRuns(
          family.map(([id]) => id),
          executionsDir,
        );
        await eventually(() => expect(streams).toHaveLength(4));
        expect(taken() - before).toBe(2);
        store({});
        for (const report of streams)
          report({ kind: 'end', outcome: 'error', error: null });
        await eventually(() => {
          for (const [id] of family)
            expect(getDaemonPipelineExecutionHandle(id)).toBeUndefined();
        });
        expect(taken()).toBe(before);
      });

      it('claims it once before a control that needs its owner, and leaves that to the daemon to refuse when the claim fails', async () => {
        const id = inFolder('folder-control');
        for (const request of controls(id))
          for (const fails of [false, true]) {
            await outcome(
              daemonRoute.cancelPipelineInDaemon('before', 'drain'),
            );
            [owned, running] = [OURS, THEIRS];
            events = [];
            claim.mockClear();
            if (fails) claimFails();
            await expect(control(request)).rejects.toMatchObject(REFUSED);
            expect(claim).toHaveBeenCalledTimes(1);
            expect(events).toEqual(
              fails
                ? [request.operation]
                : ['claim', 'close', 'connect', request.operation],
            );
          }
        const [resumeFolder] = controls(id);
        const [resume, ...others] = controls(saved.id);
        if (!resume || !resumeFolder) throw new Error('No resume');
        mark(saved.id);
        for (const [request, carry, claimed] of [
          [resume, { cwd: world.worktreePath }, 1],
          [resume, { repoPath: world.worktreePath }, 1],
          [resume, { inputs: { target: 'web' } }, 1],
          ...[resume, ...others].map((each) => [each, {}, 0] as const),
        ] as const) {
          [owned, running] = [OURS, THEIRS];
          claim.mockClear();
          await expect(control(request, carry)).rejects.toMatchObject(REFUSED);
          expect(claim).toHaveBeenCalledTimes(claimed);
        }
        mark(id, { ownerBound: true });
        [owned, running] = [OURS, THEIRS];
        settle.mockClear();
        await expect(control(resumeFolder)).rejects.toMatchObject(REFUSED);
        expect(settle).toHaveBeenCalledTimes(1);
        expect(claim).not.toHaveBeenCalled();
      });

      it('refuses a start or control that needs its owner, to be tried again, while a workflow uses the older connection', async () => {
        const id = inFolder('folder-in-use');
        const starting = async (
          needs: object,
          extra: object = {},
        ): Promise<() => Promise<unknown>> => {
          const launch = await build(ONLY, needs);
          if (!launch.ok) throw new Error(launch.reason);
          const runScope = 'cwd' in needs ? 'directory' : 'worktree';
          return () =>
            daemonRoute.startPipelineInDaemon({
              params: {
                executionId: 'needs-owner',
                pipelineId: 'build',
                definitionSource: 'inline',
                runScope,
                workspaceId: GOLDEN_WORKSPACE_ID,
                worktreeId: 'cwd' in needs ? null : GOLDEN_WORKTREE_ID,
                owner: 'personal',
                initiationSource: 'user',
              },
              signal: new AbortController().signal,
              secrets: { env: {} },
              options: {
                pipelineId: 'build',
                cwd: world.worktreePath,
                runtime: createElectronExecutionRuntime(),
                ...needs,
              },
              launch: {
                ...launch.launch,
                pipelineLaunch: { ...launch.launch.pipelineLaunch, ...extra },
              },
            });
        };
        mark(saved.id);
        const refusedOnes: (() => Promise<unknown>)[] = [];
        for (const [, needs] of needsClaim) {
          const place = needs();
          if (place !== task) refusedOnes.push(await starting(place));
        }
        for (const needs of [
          { codexPlugins: 'owner' },
          { runtimeModels: 'owner' },
          { modelProviders: 'owner' },
        ])
          refusedOnes.push(await starting({}, needs));
        for (const request of controls(id))
          refusedOnes.push(() => control(request));
        const sentOnes = [
          await starting({}),
          ...controls(saved.id).map(
            (request) => (): Promise<unknown> => control(request),
          ),
        ];
        events = [];
        const operations = (): string[] =>
          events.filter((event) => event.startsWith('worker.'));
        const end = await inUse();
        claims += 1;
        for (const ask of refusedOnes)
          await expect(ask()).rejects.toMatchObject(TRY_AGAIN);
        expect(operations()).toEqual([CANCEL]);
        for (const ask of sentOnes)
          await expect(ask()).rejects.toMatchObject(REFUSED);
        expect(operations()).toHaveLength(1 + sentOnes.length);
        expect(events).not.toContain('close');
        await end();
        events = [];
        for (const ask of refusedOnes)
          await expect(ask()).rejects.toMatchObject(REFUSED);
        expect(operations()).toHaveLength(refusedOnes.length);
        expect(
          events.filter((event) => ['close', 'connect'].includes(event)),
        ).toEqual(['close', 'connect']);
      });

      it('answers for a run only over a connection that proves it owns the daemon, and keeps such a run here while a workflow uses one that does not', async () => {
        const retired = { ...agent, with: { prompt: 'hi', model: 'retired' } };
        mark(saved.id, { ownerBound: true });
        const [resume] = controls(saved.id);
        if (!resume) throw new Error('No resume');
        const needsProof = [
          ['trigger', (): Promise<unknown> => build(ONLY, task)],
          ['model_provider', (): Promise<unknown> => build([retired])],
        ] as const;
        for (const [reason, starting] of needsProof) {
          proves = false;
          const end = await inUse();
          proves = undefined;
          expect(await starting()).toEqual({ ok: false, reason });
          expect(events).not.toContain('close');
          await end();
          expect(await starting()).toMatchObject({ ok: true });
          [owned, running, events] = [OURS, THEIRS, []];
          takeOver();
        }
        proves = false;
        await outcome(daemonRoute.cancelPipelineInDaemon('before', 'drain'));
        [proves, events] = [undefined, []];
        await expect(control(resume)).rejects.toMatchObject(REFUSED);
        expect(events).toEqual(['close', 'connect', RESUME]);
      });

      it('sends a control again over the connection opened after a claim made meanwhile, and says a request may have arrived when only an older connection is left', async () => {
        const lose = (answer: PromiseWithResolvers<void>): void =>
          answer.reject(
            markUnreachable(
              new Error('The answer was lost.'),
              'connection_lost',
            ),
          );
        const asked = async (
          sending: Promise<unknown>,
          name: string,
          meanwhile: () => void,
        ): Promise<unknown> => {
          const failed = sending.catch((error: unknown) => error);
          await eventually(() => expect(events).toContain(name));
          meanwhile();
          return failed;
        };
        mark(saved.id);
        const [resume] = controls(saved.id);
        const [resumeFolder] = controls(inFolder('folder-lost'));
        if (!resume || !resumeFolder) throw new Error('No resume');
        [owned, running, events] = [OURS, THEIRS, []];
        const first = Promise.withResolvers<void>();
        held = first.promise;
        expect(
          await asked(control(resume), RESUME, () => {
            takeOver();
            held = undefined;
            lose(first);
          }),
        ).toMatchObject(REFUSED);
        expect(events).toEqual(['connect', RESUME, 'close', 'connect', RESUME]);

        const end = await inUse();
        const second = Promise.withResolvers<void>();
        [held, events] = [second.promise, []];
        expect(
          await asked(control(resumeFolder), RESUME, () => {
            claims += 1;
            lose(second);
          }),
        ).toMatchObject({
          payload: { code: 'worker.pipeline.controlFailed' },
          runtimeCause: {
            payload: {
              details: { reason: 'owner_unavailable', effects: 'unknown' },
            },
          },
        });
        expect(events).toEqual([RESUME]);
        await end();
      });

      it('never counts it as its own when it cannot tell which one runs, and stops a run or a wait at once', async () => {
        claim.mockResolvedValue(session({}));
        const unreadable = Promise.reject(new Error('unreadable'));
        inspected.mockReturnValue(unreadable);
        expect(await built(folder())).toEqual(stays);
        owned = THEIRS;
        for (const read of [Promise.resolve({}), unreadable]) {
          descriptor.mockReturnValue(read);
          expect(await built(folder())).toEqual(stays);
        }
        descriptor.mockReturnValue(new Promise(() => undefined));
        const asked = performance.now();
        await expect(
          daemonRoute.cancelPipelineInDaemon('stuck', 'finalize'),
        ).rejects.toMatchObject(REFUSED);
        const stop = new AbortController();
        const owns = ownerClaim.ownsRunningDaemon(stop.signal);
        stop.abort();
        expect(await owns).toBe(false);
        expect(performance.now() - asked).toBeLessThan(2_500);
      });

      it('counts a Stop while the connection opens as a cancel', async () => {
        const open = Promise.withResolvers<void>();
        opening = open.promise;
        const link = join(world.root, 'linked-stop');
        symlinkSync(world.sourceRepo, link, 'junction');
        cleanups.push(() => rmSync(link));
        writeFileSync(
          manifestOf(COWORK_ID),
          JSON.stringify({ version: 1, type: 'cowork', externalPath: link }),
        );
        registerWorkspaceExternalPaths(new Map([[COWORK_ID, link]]));
        organizationMatches(true);
        running = THEIRS;
        const stop = new AbortController();
        const building = built(cowork(link), stop.signal);
        await eventually(() => expect(attaching).toBe(1));
        stop.abort();
        await expect(building).rejects.toMatchObject({
          payload: { kind: 'cancelled' },
        });
        open.resolve();
        await eventually(() => expect(events).toEqual(['connect']));
        expect(await built(cowork(link))).toMatchObject({ ok: true });
        expect(events).toEqual(['connect']);
      });

      it('waits for an owner session that is reconnecting, and no longer once that is refused', async () => {
        running = THEIRS;
        claim.mockResolvedValue(
          session({
            signal: new AbortController().signal,
            lease: {
              state: 'reconnecting',
              register: (_key: string, issue: () => void): (() => void) => {
                setImmediate(() => {
                  takeOver();
                  issue();
                });
                return () => undefined;
              },
            },
          }),
        );
        expect(await built(folder())).toMatchObject({ ok: true });
        for (const already of [false, true]) {
          owned = OURS;
          const life = new AbortController();
          const refuse = (): void => life.abort(new Error('Refused.'));
          if (already) refuse();
          claim.mockImplementation(() => {
            setImmediate(refuse);
            return Promise.resolve(
              session({
                signal: life.signal,
                lease: {
                  state: 'reconnecting',
                  register: () => (): void => undefined,
                },
              }),
            );
          });
          const asked = performance.now();
          expect(await built(folder())).toEqual(stays);
          expect(performance.now() - asked).toBeLessThan(2_500);
        }
      });
    });
  });
});

function build(
  steps: Steps,
  extra: object = {},
  job: object = {},
  on: unknown = 'dispatch',
  fields: object = {},
  signal?: AbortSignal,
): ReturnType<typeof daemonRoute.buildDaemonPipelineLaunch> {
  const options: LaunchOptions = {
    pipelineId: 'build',
    runtime: createElectronExecutionRuntime(),
    cwd: world.worktreePath,
    repoPath: world.worktreePath,
    scope: 'worktree',
    projectId: GOLDEN_WORKSPACE_ID,
    worktreeId: GOLDEN_WORKTREE_ID,
  };
  return daemonRoute.buildDaemonPipelineLaunch(
    parsePipelineText(
      JSON.stringify({
        name: 'Golden workflow',
        on,
        jobs: { run: { steps, ...job } },
        ...fields,
      }),
    ),
    Object.assign(options, extra),
    signal,
  );
}
type Grant = NonNullable<
  ExecutionState['child_pipeline_authorizations']
>[number];
const authorize = (source: string, from: object = {}): Grant =>
  childPipelineAuthorization(
    { cwd: world.worktreePath, pipelineYaml: source, ...from },
    { pipeline: parsePipelineText(source), pipelineId: 'inline-pipeline' },
  );
const bash = { id: 'bash', run: 'echo ok', shell: 'bash' };
const tsx = { id: 'tsx', run: 'console.log(1)', shell: 'tsx' };
const agent = {
  id: 'agent',
  uses: 'builtin/agent-prompt',
  with: { prompt: 'hi' },
};
const codex = {
  id: 'codex',
  uses: 'builtin/agent-prompt',
  with: { prompt: 'hi', model: 'gpt-5.5' },
};
const commit = { id: 'commit', uses: 'builtin/git-commit-push' };
const pullRequest = { id: 'pull', uses: 'builtin/github-create-pr' };
const groupStep = {
  id: 'group',
  uses: 'builtin/move-to-group',
  with: { group: 'Strict' },
};
const unresolved = { id: 'missing', uses: 'builtin/no-such-action' };
const dynamic = { id: 'dynamic', uses: '${{ inputs.action }}' };
const nodeStep = { id: 'node', uses: 'builtin/hello-world-js' };
const tsxChild = child([{ run: 'console.log(1)', shell: 'tsx' }]);
const turnOffClaudeWorkers = (): unknown =>
  swap(
    jest
      .spyOn(claudeWorkers, 'isClaudePipelineWorkerTurnedOff')
      .mockReturnValue(true),
  );

describe('which workflows a new run sends to the daemon', () => {
  const on = (model: string, step: Step, input: string): Step => ({
    ...step,
    with: { [input]: model },
  });

  it('sends a workflow that commits and opens a pull request, saying which work the app answers for', async () => {
    const built = await build([commit, pullRequest]);
    if (!built.ok) throw new Error(`Refused: ${built.reason}`);
    expect(built.launch.pipelineLaunch).toMatchObject({
      ownerBound: true,
      precommitHooks: 'owner',
      repositoryActions: 'brokered',
    });
    expect(built.launch.nativeModelSelections).toMatchObject([
      { action: 'git-commit-push', model: 'haiku' },
      { action: 'github-create-pr', model: 'sonnet' },
    ]);
    for (const step of [commit, agent, bash]) {
      const other = await build([step]);
      if (!other.ok) throw new Error(`Refused: ${other.reason}`);
      expect(other.launch.pipelineLaunch).not.toHaveProperty(
        'repositoryActions',
      );
    }
    expect(
      await build([
        {
          id: 'assess',
          uses: 'builtin/complexity-assessor',
          with: { model: 'sonnet' },
        },
      ]),
    ).toMatchObject({
      ok: true,
      launch: {
        pipelineLaunch: { ownerBound: true },
        nativeModelSelections: [
          { harness: 'claude', model: 'sonnet', action: 'agent-prompt' },
        ],
      },
    });
  });

  const strict = { claudeWorkerStrictMcp: true };
  const inTerminal = { agentTerminalMode: true };
  const CURRENT =
    WORKER_PIPELINE_EXECUTION_START_SCHEMA_REVISIONS[
      'worker.pipeline.execution.start'
    ];
  const servedBy = (revision: number, owned = true): DaemonDouble => {
    ownerPossible.mockReturnValue(owned);
    const double = daemon(() => Promise.resolve({}), {
      'worker.pipeline.execution.start': revision,
    });
    connect(double);
    return double;
  };
  const reasonOf = async (
    work: ReturnType<typeof build>,
  ): Promise<string | null> => {
    const built = await work;
    return built.ok ? null : built.reason;
  };

  const CURSOR = 'cursor-default';
  const RETIRED = 'retired-model';
  const commitModel = brandEnvName('PREF_COMMIT_GENERATION_MODEL');
  const pullRequestModel = brandEnvName('PREF_PR_GENERATION_MODEL');
  const router = { id: 'route', uses: 'builtin/router' };
  const picked = '${{ steps.bash.outputs.model }}';
  const byRuntime = [bash, on(picked, agent, 'model')];
  const later = {
    id: 'later',
    uses: 'project/not-there-yet',
    skip_on_missing_action: true,
  };
  const aliasOf = (id: string, defaults?: object): object => ({
    model_aliases: [{ id, name: 'House', ...(defaults && { defaults }) }],
  });
  const sentLaunch = async (
    work: ReturnType<typeof build>,
  ): Promise<daemonRoute.DaemonPipelineLaunch> => {
    const built = await work;
    if (!built.ok) throw new Error(`Refused: ${built.reason}`);
    return built.launch;
  };

  it('sends the model work of a workflow, alone or beside a pull request, only to a daemon new enough to be told of it', async () => {
    action(
      'node-agent',
      { using: 'node', main: 'index.js' },
      { log_format_hint: 'agent' },
    );
    const matrix = { strategy: { matrix: { model: ['haiku'] } } };
    const onCodex = { harness: 'codex', model: 'gpt-5.5' };
    type Row = [
      Step,
      { job?: object; env?: object; fields?: object }?,
      (object | string)?,
    ];
    const known = rows<Row>([
      ...[
        'router',
        'condenser',
        'agent-loop',
        'plan-with-review',
        'quality-gate',
        'parallel-agents',
      ].map((uses): Row => [
        on('gpt-5.5', { uses: `builtin/${uses}` }, 'model'),
      ]),
      [on('gpt-5.5', commit, 'commit_model')],
      [on('gpt-5.5', pullRequest, 'pr_model')],
      [commit, { env: { [commitModel]: 'gpt-5.5' } }],
      [pullRequest, { env: { [pullRequestModel]: 'gpt-5.5' } }],
      [
        on('ollama-local-model', router, 'model'),
        {},
        { harness: 'codex', model: 'ollama-local-model' },
      ],
      [on(RETIRED, agent, 'model'), {}, { harness: 'claude', model: RETIRED }],
    ]);
    const byApp = rows<Row>([
      [on(CURSOR, agent, 'model')],
      [on(CURSOR, router, 'model')],
      [on(CURSOR, commit, 'commit_model')],
      [commit, { env: { [commitModel]: CURSOR } }],
      [pullRequest, { env: { [pullRequestModel]: CURSOR } }],
    ]);
    const unknown = rows<Row>([
      [on(picked, agent, 'model'), {}, 'dynamic_model'],
      [on(picked, commit, 'commit_model'), {}, 'dynamic_model'],
      [
        on('${{ matrix.model }}', pullRequest, 'pr_model'),
        { job: matrix },
        'dynamic_model',
      ],
      [
        on('house', router, 'model'),
        { fields: aliasOf('house') },
        'model_alias',
      ],
      [
        on('house', agent, 'model'),
        { fields: aliasOf('house') },
        'model_alias',
      ],
      [{ uses: 'project/node-agent' }, {}, 'model_action'],
      [{ ...bash, log_format_hint: 'agent' }, {}, 'model_action'],
      [composite('ship', [commit]), {}, 'model_action'],
      [composite('open-pull-request', [pullRequest]), {}, 'model_action'],
    ]);
    const other = { ...pullRequest, id: 'other' };
    for (const [list, revision, member] of [
      [unknown, 18, 'runtimeModels'],
      [known, 19, 'modelProviders'],
      [byApp, 20, 'modelTurns'],
    ] as const)
      for (const [step, { job, env, fields } = {}, about = onCodex] of list) {
        const start = (steps: Steps): ReturnType<typeof build> =>
          build(steps, { env }, job, 'dispatch', fields);
        servedBy(revision - 1);
        const reason = typeof about === 'string' ? about : 'model_provider';
        for (const steps of [[step], [step, other]])
          expect([step, await start(steps)]).toEqual([
            step,
            { ok: false, reason },
          ]);
        servedBy(revision);
        const { nativeModelSelections, pipelineLaunch, appTurns } =
          await sentLaunch(start([step]));
        expect([step, pipelineLaunch]).toMatchObject([
          step,
          {
            ownerBound: true,
            [member]: 'owner',
            codexEnvironment: { environment: anyObject },
          },
        ]);
        if (list === unknown)
          expect(pipelineLaunch).toMatchObject({
            precommitHooks: 'owner',
            providerBinaries: anyObject,
          });
        if (list === known)
          expect(nativeModelSelections).toMatchObject([about]);
        else if (list === unknown) expect(nativeModelSelections).toEqual([]);
        else
          expect(appTurns).toMatchObject([
            { jobId: 'run', stepIndex: 0, model: CURSOR },
          ]);
        expect([step, await reasonOf(start([step, other]))]).toEqual([
          step,
          null,
        ]);
      }
    servedBy(20);
    const plainly = await sentLaunch(build([codex, commit, agent]));
    for (const member of ['runtimeModels', 'modelProviders', 'modelTurns'])
      expect(plainly.pipelineLaunch).not.toHaveProperty(member);
    jest
      .mocked(daemonAccess.getElectronDaemonConnections)
      .mockReturnValue(
        partial({ get: () => Promise.reject(new Error('No daemon.')) }),
      );
    expect(
      (await sentLaunch(build([commit], { env: { [commitModel]: 'gpt-5.5' } })))
        .pipelineLaunch,
    ).toMatchObject({ modelProviders: 'owner', precommitHooks: 'owner' });
    ownerPossible.mockReturnValue(false);
    expect(await build([pullRequest])).toEqual({
      ok: false,
      reason: 'model_step',
    });
    nodeLookup.mockRejectedValue(new Error(NO_TSX));
    expect(await build([composite('model-then-tsx', [agent, tsx])])).toEqual({
      ok: false,
      reason: 'model_step',
    });
  });

  it('sends that work beside other work only to a daemon that takes both, and never while an unknown model could be one only the app runs', async () => {
    const nested = composite('ship-beside', [commit]);
    const onCursor = { ...on(CURSOR, agent, 'model'), id: 'cursor' };
    const matrixPull = on('${{ matrix.model }}', pullRequest, 'pr_model');
    const matrix = { strategy: { matrix: { model: ['haiku'] } } };
    const appOnly = aliasOf('app', { base: toCopilotModelId('gpt-5.5') });
    const onCodex = { env: { [commitModel]: 'gpt-5.5' } };
    const both = {
      precommitHooks: 'owner',
      repositoryActions: 'brokered',
      runtimeModels: 'owner',
      modelProviders: 'owner',
    };
    for (const [steps, revision, answer, extra, job, fields] of rows<
      [Steps, number, string | object, object?, object?, object?]
    >([
      [
        [nested, later],
        18,
        { runtimeActions: 'check', runtimeModels: 'owner' },
      ],
      [[nested, on('gpt-5.5', router, 'model')], 18, 'model_provider'],
      [
        [nested, on('gpt-5.5', router, 'model')],
        19,
        { modelProviders: 'owner', runtimeModels: 'owner' },
      ],
      ...[
        [commit, matrixPull],
        [matrixPull, commit],
      ].flatMap((each) =>
        rows<[Steps, number, string | object, object, object]>([
          [each, 18, 'model_provider', onCodex, matrix],
          [each, 19, both, onCodex, matrix],
        ]),
      ),
      [[...byRuntime, onCursor], 20, 'dynamic_model'],
      [[later, onCursor], 20, 'unresolved_action'],
      [byRuntime, 18, 'model_provider', {}, {}, appOnly],
      [byRuntime, 20, 'model_provider', {}, {}, appOnly],
      [byRuntime, 18, 'terminal_mode', strict],
    ])) {
      servedBy(revision);
      const built = await build(steps, extra, job, 'dispatch', fields);
      expect([steps, built]).toMatchObject([
        steps,
        typeof answer === 'string'
          ? { ok: false, reason: answer }
          : { ok: true, launch: { pipelineLaunch: answer } },
      ]);
    }
    cleanups.push(() => initCopilotModels([]));
    initCopilotModels([
      {
        id: toCopilotModelId('gpt-5.5'),
        rawModelId: 'gpt-5.5',
        label: 'GPT 5.5',
        supportsVision: false,
        supportedThinkingLevels: [],
      },
    ]);
    servedBy(18);
    expect(await reasonOf(build(byRuntime))).toBe('dynamic_model');
    expect(await reasonOf(build([nested]))).toBeNull();
  });

  it('follows a model alias of the workflow to what it stands for when a commit prefers it', async () => {
    for (const [id, env, defaults, reasons] of rows<
      [string, object, object | undefined, (string | null)[]]
    >([
      [
        'haiku',
        {},
        { base: 'gpt-5.5' },
        ['model_alias', 'model_provider', null],
      ],
      [
        'house',
        { [commitModel]: 'house' },
        { base: 'gpt-5.5' },
        ['model_alias', 'model_provider', null],
      ],
      ['haiku', {}, { base: 'sonnet' }, ['model_alias', null, null]],
      [
        'house',
        { [commitModel]: 'house' },
        undefined,
        ['model_alias', null, null],
      ],
      [
        'house',
        { [commitModel]: 'house' },
        { base: CURSOR },
        ['model_alias', 'model_provider', 'model_provider'],
      ],
    ]))
      for (const [at, revision] of [17, 18, CURRENT].entries()) {
        servedBy(revision);
        const built = await build(
          [commit],
          { env },
          {},
          'dispatch',
          aliasOf(id, defaults),
        );
        expect([
          id,
          defaults,
          revision,
          built.ok ? null : built.reason,
        ]).toEqual([id, defaults, revision, reasons[at]]);
        if (!built.ok || !defaults) continue;
        expect(built.launch.pipelineLaunch).toMatchObject({
          runtimeModels: 'owner',
          modelAliasResolutions: { [id]: { ...defaults, plugins: false } },
        });
        expect(built.launch.pipelineLaunch.modelProviders).toBe(
          'base' in defaults && defaults.base === 'gpt-5.5'
            ? 'owner'
            : undefined,
        );
      }
  });

  it('sends a step the app runs for the daemon from one action deep, not two, and strict when its Agent could change to Claude', async () => {
    servedBy(20);
    const ask = composite('ask-the-app', [on(CURSOR, agent, 'model')]);
    const { pipelineLaunch, appTurns } = await sentLaunch(build([ask]));
    expect(pipelineLaunch.modelTurns).toBe('owner');
    expect(appTurns).toMatchObject([
      { jobId: 'run', stepIndex: 0, stepId: ask.id, model: CURSOR },
    ]);
    expect(
      await reasonOf(build([composite('ask-the-app-deeper', [ask])])),
    ).toBe('model_provider');
    const runtime = Object.assign(createElectronExecutionRuntime(), {
      resolvePipelineAgentModelAlias: (agentId: string): Promise<object> =>
        Promise.resolve({ agentId, name: 'Helper', base: CURSOR }),
    });
    for (const [defaults, strictly] of [
      [{ agent_id: 'agent-helper' }, true],
      [{ base: CURSOR }, undefined],
    ] as const) {
      const launch = await sentLaunch(
        build(
          [on('helper', agent, 'model')],
          { runtime, ...strict },
          {},
          'dispatch',
          aliasOf('helper', defaults),
        ),
      );
      expect(launch.pipelineLaunch.modelTurns).toBe('owner');
      expect(launch.pipelineLaunch.claudeWorkerStrictMcp).toBe(strictly);
    }
  });

  it('keeps a Claude workflow in the app while it needs the terminal or the daemon cannot run it strictly, and still sends a Codex one', async () => {
    servedBy(11);
    expect(await reasonOf(build([agent], strict))).toBe('terminal_mode');
    servedBy(12);
    expect(await build([agent], strict)).toMatchObject({
      ok: true,
      launch: { pipelineLaunch: strict },
    });
    expect(await reasonOf(build([agent], inTerminal))).toBe('terminal_mode');
    const source = {
      ...parsePipelineText(
        workflow({
          run: {
            steps: [
              codex,
              { ...codex, id: 'alias', with: { prompt: 'hi', model: 'fixed' } },
            ],
          },
        }),
      ),
      model_aliases: [
        { id: 'fixed', name: 'Fixed', defaults: { base: 'gpt-5.5' } },
      ],
    };
    expect(
      await daemonRoute.buildDaemonPipelineLaunch(
        parsePipelineText(JSON.stringify(source)),
        {
          pipelineId: 'strict-codex',
          runtime: createElectronExecutionRuntime(),
          cwd: world.worktreePath,
          scope: 'worktree',
          projectId: GOLDEN_WORKSPACE_ID,
          worktreeId: GOLDEN_WORKTREE_ID,
          ...strict,
        },
      ),
    ).toMatchObject({
      ok: true,
      launch: {
        nativeModelSelections: [
          { harness: 'codex' },
          { harness: 'codex', aliasId: 'fixed' },
        ],
      },
    });
  });

  it('sends an action that may appear later with all it may turn out to need, unless the daemon or the app could not answer for it', async () => {
    const optional = {
      id: 'later',
      uses: 'project/not-there-yet',
      skip_on_missing_action: true,
    };
    servedBy(16);
    const built = await build([optional]);
    if (!built.ok) throw new Error(`Refused: ${built.reason}`);
    expect(built.launch.nativeModelSelections).toBeUndefined();
    expect(built.launch.pipelineLaunch).toMatchObject({
      runtimeActions: 'check',
      ownerBound: true,
      precommitHooks: 'owner',
      nodeProcess: tsxRuntime.nodeProcess,
      tsxRuntime: tsxRuntime.tsxCli,
      providerBinaries: anyObject,
      modelCatalog: anyObject,
    });
    const aliases = {
      model_aliases: [
        { id: 'fast', name: 'Fast', defaults: { base: 'haiku' } },
      ],
    };
    const bySettings = (step: Step): ReturnType<typeof build> =>
      build([step], {}, {}, 'dispatch', aliases);
    for (const settings of [inTerminal, strict]) {
      expect(await reasonOf(build([optional], settings))).toBe('terminal_mode');
      expect(await reasonOf(build([unresolved], settings))).toBeNull();
    }
    expect(await reasonOf(bySettings(optional))).toBeNull();
    swap(
      jest
        .spyOn(aliasPreferences, 'resolveExecutionModelAliasPreferences')
        .mockImplementation(() => {
          throw new Error('unreadable');
        }),
    );
    expect(await reasonOf(bySettings(optional))).toBe('unresolved_action');
    expect(await reasonOf(bySettings(unresolved))).toBeNull();
    servedBy(16, false);
    expect(await reasonOf(build([optional]))).toBe('unresolved_action');
    expect(await reasonOf(build([unresolved]))).toBeNull();
    servedBy(15);
    for (const [step, reason] of [
      [optional, 'unresolved_action'],
      [unresolved, 'unresolved_action'],
      [dynamic, 'dynamic_action'],
    ] as const)
      expect(await reasonOf(build([bash, step]))).toBe(reason);
  });

  describe('that send a message', () => {
    const collection = { id: 'tools', name: 'Tools', defaults: [] };
    const snapshot = {
      selections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
      missingOptionalDefaults: [],
      unresolvedRequiredDefaults: [],
    };
    const message = (inputs: object = {}): Step => ({
      id: 'send',
      uses: 'builtin/send-agent-message',
      with: {
        project_id: 'golden',
        task_id: 'task',
        chat_id: 'chat',
        text: 'Hello',
        ...inputs,
      },
    });
    const files = { attachments: '["a.txt"]' };
    const withTools = (resolves = true): object => ({
      runtime: Object.assign(createElectronExecutionRuntime(), {
        resolvePipelinePluginCollections: (): Promise<object> =>
          resolves
            ? Promise.resolve({
                previewItems: [],
                messages: [],
                snapshots: { tools: snapshot },
              })
            : Promise.reject(new Error('No plugin catalog.')),
      }),
    });
    const named = message({ plugin_collection_id: 'tools' });
    const collections = { plugin_collections: [collection] };

    it('carry the files, model or collection the message names to a daemon new enough for them, and only those', async () => {
      const later = {
        id: 'later',
        uses: 'project/later',
        skip_on_missing_action: true,
      };
      for (const [inputs, reason] of [
        [files, 'host_paths'],
        [{ attachment_paths: '["/a"]' }, 'host_paths'],
        [{ attachment_prompt_contexts: '[]' }, 'host_paths'],
        [{ file_references: '[]' }, 'host_paths'],
        [{ model: 'haiku' }, 'host_inputs'],
      ] as const) {
        servedBy(17);
        const built = await build([message(inputs)]);
        if (!built.ok) throw new Error(`Refused: ${built.reason}`);
        expect(built.launch).toMatchObject({
          messageInputs: true,
          pipelineLaunch: { ownerBound: true },
        });
        expect('modelCatalog' in built.launch.pipelineLaunch).toBe(
          'model' in inputs,
        );
        expect(await build([message(inputs), later])).toMatchObject({
          ok: true,
          launch: {
            messageInputs: true,
            pipelineLaunch: { runtimeActions: 'check' },
          },
        });
        servedBy(16);
        expect(await reasonOf(build([message(inputs)]))).toBe(reason);
      }
      servedBy(17);
      const bare = await build([message()]);
      if (!bare.ok) throw new Error(`Refused: ${bare.reason}`);
      expect(bare.launch.messageInputs).toBeUndefined();
      expect(
        await build([named], withTools(), {}, 'dispatch', collections),
      ).toMatchObject({
        ok: true,
        launch: {
          pipelineLaunch: { pluginCollectionSnapshots: { tools: snapshot } },
        },
      });
      expect(
        await reasonOf(
          build([named], withTools(false), {}, 'dispatch', collections),
        ),
      ).toBe('host_inputs');
    });

    it('stay in the app when the message reads files and the task or plan file that started them would become a copy', async () => {
      servedBy(17);
      const file = join(world.worktreePath, 'message-trigger.md');
      const earlier = join(executionsDir, 'message-earlier', 'plan.md');
      mkdirSync(dirname(earlier), { recursive: true });
      for (const path of [file, earlier]) writeFileSync(path, '# Brought\n');
      cleanups.push(() => rmSync(file));
      const on = { dispatch: {}, plan_ready: {}, task_ready: {} };
      for (const [eventName, data, copied] of [
        ['task_ready', { task_path: file }, true],
        ['plan_ready', { plan_path: earlier }, true],
        ['plan_ready', { plan_path: file }, false],
        ['task_ready', { task_text: 'Do it.' }, false],
      ] as const) {
        const by = (inputs: object): Promise<string | null> =>
          reasonOf(
            build(
              [message(inputs)],
              { eventName, eventData: { [eventName]: data } },
              {},
              on,
            ),
          );
        for (const inputs of [files, { text: undefined, text_file: 'a.txt' }])
          expect(await by(inputs)).toBe(copied ? 'host_paths' : null);
        expect(await by({})).toBeNull();
      }
      servedBy(CURRENT);
      const base = await run('message-saved');
      const copy = join(executionsDir, base.id, 'copied.md');
      mkdirSync(dirname(copy), { recursive: true });
      writeFileSync(copy, '# Brought\n');
      const texts = {
        task_ready: { task_text: 'Do it.' },
        plan_ready: { plan_text: '# Brought\n' },
      };
      for (const [event_name, event_data, copied] of [
        [
          'task_ready',
          { task_ready: { task_path: copy, plan_path: copy } },
          true,
        ],
        ['plan_ready', { plan_ready: { plan_path: copy } }, true],
        ['plan_ready', { plan_ready: { plan_path: file } }, false],
      ] as const)
        for (const inputs of [files, {}])
          expect(
            await buildSavedRunLaunch(
              {
                ...savedWith(base, [message(inputs)]),
                event_name,
                event_data,
                rerun_context: { event_data: texts },
              },
              {
                runtime: createElectronExecutionRuntime(),
                env: {},
                claudeWorkerStrictMcp: false,
              },
            ),
          ).toMatchObject(
            copied && inputs === files
              ? { ok: false, reason: 'host_paths' }
              : { ok: true },
          );
      writeFileSync(file, 'x'.repeat(1024 * 1024 + 1));
      for (const inputs of [files, {}])
        expect(
          await reasonOf(
            build(
              [message(inputs)],
              {
                eventName: 'plan_ready',
                eventData: { plan_ready: { plan_path: file } },
              },
              {},
              on,
            ),
          ),
        ).toBe(inputs === files ? 'host_paths' : null);
    });

    it('hand its files to the app as the step named them, and none to a cloud owner', async () => {
      const ids = {
        executionId: 'message-run',
        jobId: 'send',
        stepId: 'only',
        attempt: 0,
        iteration: 1,
      };
      const caller = {
        ...ids,
        idempotencyKey: buildPipelineHostIdempotencyKey(ids),
        executionContext: 'personal',
      };
      const request: PipelineHostActionRequest = {
        action: 'send-agent-message',
        inputs: {
          target: {
            kind: 'project',
            projectId: 'golden',
            taskId: 'task',
            chatId: 'chat',
          },
          text: 'Hello',
          mode: 'queue',
          settings: {},
          attachments: ['/work/notes.txt'],
          attachmentPromptContexts: [
            { attachmentPath: '/work/notes.txt', promptKind: 'linear-ticket' },
          ],
          fileReferences: [],
        },
      };
      const controls = {
        deadlineAt: Date.now() + 60_000,
        artifactsDir: join(world.root, 'message-artifacts'),
        registerTimeoutFinalizer: (): void => undefined,
      };
      const { signal } = new AbortController();
      const raised: WorkerPipelineHostRequest[] = [];
      const channel = {
        raise: (sent: WorkerPipelineHostRequest): void => {
          raised.push(sent);
        },
        withdraw: (): void => undefined,
      };
      const local = createDaemonHostStepPort(channel, { carryHostPaths: true });
      const running = local.run(request, caller, signal, controls);
      const [sent] = raised;
      if (!sent) throw new Error('No request was raised.');
      const parses = (value: unknown): boolean =>
        WorkerPipelineHostRequestSchema.safeParse(value).success;
      expect(parses(sent)).toBe(true);
      expect(
        parses({ ...sent, request: { ...sent.request, attachmentCount: 2 } }),
      ).toBe(false);
      const received: PipelineHostActionRequest[] = [];
      const answer = await applyPortableHostRequest({
        request: sent,
        host: {
          run: (asked) => {
            received.push(asked);
            return Promise.resolve({
              status: 'success',
              outputs: { state: 'sent' },
            });
          },
        },
        run: {
          executionsDir: join(world.root, 'message-executions'),
          executionContext: 'personal',
        },
        signal,
      });
      expect(received).toEqual([request]);
      if (answer.result.status === 'owner') throw new Error('Not a host step.');
      local.settle(sent.requestId, {
        kind: 'settled',
        result: answer.result,
        values: answer.values,
      });
      expect(await running).toMatchObject({ status: 'success' });
      expect(
        await createDaemonHostStepPort(channel).run(
          request,
          caller,
          signal,
          controls,
        ),
      ).toMatchObject({ failureReason: 'validation_failed' });
      expect(raised).toHaveLength(1);
    });

    it('refuse a file that became a link or is gone since the step checked it', async () => {
      const folder = realpathSync(world.root);
      const [kept, swapped, gone] = ['kept', 'swapped', 'gone'].map((name) =>
        join(folder, `${name}.txt`),
      );
      if (!kept || !swapped || !gone) throw new Error('Missing path');
      writeFileSync(kept, 'kept');
      symlinkSync(kept, swapped);
      const refused = { failureReason: 'validation_failed' };
      expect(await unmovedAttachments([kept], false)).toEqual([kept]);
      expect(await unmovedAttachments([gone], true)).toEqual([gone]);
      await expect(unmovedAttachments([gone], false)).rejects.toMatchObject(
        refused,
      );
      for (const resuming of [false, true])
        await expect(
          unmovedAttachments([kept, swapped], resuming),
        ).rejects.toMatchObject(refused);
    });
  });

  it('brings the desktop runtime for TypeScript steps of a workflow or its children, and fails the start without one', async () => {
    ownerPossible.mockReturnValue(false);
    const inherited = child([{ run: 'console.log(1)' }], {
      run: { shell: 'tsx' },
    });
    const viaAction = child([{ uses: 'builtin/hello-world-ts' }, bash]);
    const parent = child([bash, invoke(tsxChild)]);
    const withChildren = (
      steps: Steps,
      children: readonly string[],
    ): ReturnType<typeof build> =>
      build(steps, {
        executionContext: 'personal',
        childPipelineAuthorizations: children.map((source) =>
          authorize(source),
        ),
      });
    const brought = {
      nodeProcess: tsxRuntime.nodeProcess,
      tsxRuntime: tsxRuntime.tsxCli,
    };
    for (const [steps, children] of rows<[Steps, string[]]>([
      [[bash, tsx], []],
      [[invoke(tsxChild)], [tsxChild]],
      [[invoke(inherited)], [inherited]],
      [[invoke(viaAction)], [viaAction]],
      [[invoke(parent)], [parent, tsxChild]],
    ])) {
      const built = await withChildren(steps, children);
      expect(built).toMatchObject({
        ok: true,
        launch: { pipelineLaunch: brought },
      });
      if (built.ok && children.length)
        expect(built.launch.pipelineLaunch.childPipelineAuthorizations).toEqual(
          children.map((source) => authorize(source)),
        );
    }
    for (const step of [agent, pullRequest, groupStep, unresolved]) {
      const alone = child([step]);
      for (const children of [
        [child([step, tsx])],
        [child([tsx, step])],
        [tsxChild, alone],
      ])
        expect(
          await withChildren(
            children.map((source, at) => ({
              ...invoke(source),
              id: `child-${at}`,
            })),
            children,
          ),
        ).toEqual({ ok: false, reason: 'child_pipeline' });
    }
    nodeLookup.mockResolvedValueOnce({ ...tsxRuntime, tsxCli: '' });
    expect(await build([tsx])).toEqual({ ok: false, reason: 'tsx_runtime' });
    nodeLookup.mockRejectedValue(new Error(NO_TSX));
    for (const steps of [[tsx], [invoke(tsxChild)]])
      await expect(withChildren(steps, [tsxChild])).rejects.toThrow(NO_TSX);
    const quiet = child([bash]);
    const built = await withChildren([invoke(quiet)], [quiet]);
    if (!built.ok) throw new Error(`Refused: ${built.reason}`);
    expect(built.launch.pipelineLaunch).not.toHaveProperty('tsxRuntime');
  });

  const planOf = (id: string, text: string | Buffer): string => {
    const file = join(executionsDir, id, 'plan.md');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  const triggers = { dispatch: {}, plan_ready: {}, task_ready: {} };
  const fire = (
    eventName: string,
    data: object,
    extra: object = {},
  ): ReturnType<typeof build> =>
    build(
      [bash],
      { eventName, eventData: { [eventName]: data }, ...extra },
      {},
      triggers,
    );
  const relaunch = (
    state: ExecutionState,
    extra: Partial<Parameters<typeof buildDaemonPipelineRelaunch>[1]> = {},
  ): ReturnType<typeof buildDaemonPipelineRelaunch> =>
    buildDaemonPipelineRelaunch(state, {
      runtime: createElectronExecutionRuntime(),
      env: {},
      claudeWorkerStrictMcp: false,
      ...extra,
    });
  const savedWith = (state: ExecutionState, steps: Steps): ExecutionState => ({
    ...state,
    pipeline_source: undefined,
    pipeline_snapshot: normalizePipeline(
      parsePipelineText(workflow({ run: { steps } })),
    ),
  });

  it('carries the plan or task that started it, and keeps in the app a trigger it cannot carry', async () => {
    const file = join(world.root, 'trigger.md');
    writeFileSync(file, '# From a file\n');
    const earlierGone = join(executionsDir, 'gone', 'plan.md');
    servedBy(24);
    for (const [built, event] of [
      [
        fire('plan_ready', { plan_text: '# Plan' }, { planId: 'plan-1' }),
        { name: 'plan_ready', planText: '# Plan', planId: 'plan-1' },
      ],
      [
        fire('plan_ready', { plan_path: file, planId: 'plan-2' }),
        { name: 'plan_ready', planText: '# From a file\n', planId: 'plan-2' },
      ],
      [
        fire('task_ready', { task_text: 'Fix it.' }),
        { name: 'task_ready', taskText: 'Fix it.' },
      ],
      [
        fire('task_ready', { task_path: file }),
        { name: 'task_ready', taskText: '# From a file\n' },
      ],
      [
        fire('plan_ready', { plan_path: planOf('earlier', '# Earlier\n') }),
        { name: 'plan_ready', planText: '# Earlier\n' },
      ],
      [
        build([bash], { initiationSource: 'portal', planId: 'plan-3' }),
        { name: 'dispatch', planId: 'plan-3' },
      ],
      [
        fire('plan_ready', { planId: 'plan-4' }),
        { name: 'plan_ready', planId: 'plan-4' },
      ],
      [
        fire('plan_ready', { plan_text: 'x', planId: 'b' }, { planId: 'a' }),
        { name: 'plan_ready', planText: 'x', planId: 'a' },
      ],
      [
        fire('plan_ready', { plan_path: earlierGone }),
        { name: 'plan_ready', planCopy: 'missing' },
      ],
      [
        fire('plan_ready', { plan_path: planOf('unwritten', '') }),
        { name: 'plan_ready', planCopy: 'empty' },
      ],
      [
        fire('task_ready', {
          task_path: join(world.worktreePath, 'no-task.md'),
          plan_path: earlierGone,
        }),
        { name: 'task_ready', taskCopy: 'missing' },
      ],
      [
        fire('task_ready', { task_path: planOf('unwritten-task', '') }),
        { name: 'task_ready', taskCopy: 'empty' },
      ],
      ...['# Its plan\n', ''].map(
        (planText) =>
          [
            fire('task_ready', {
              task_text: 'Fix it.',
              plan_path: planOf(
                planText ? 'earlier-full' : 'earlier-empty',
                planText,
              ),
            }),
            { name: 'task_ready', taskText: 'Fix it.', planText },
          ] as const,
      ),
    ] as const) {
      const result = await built;
      if (!result.ok) throw new Error(`Refused: ${result.reason}`);
      expect(result.launch.pipelineLaunch.event).toEqual(event);
      expect(result.launch.pipelineLaunch.ownerBound).toBe(true);
    }
    const byWorkflow = await build(
      [bash],
      { eventName: 'workflow' },
      {},
      { workflow: {} },
    );
    if (!byWorkflow.ok) throw new Error(`Refused: ${byWorkflow.reason}`);
    expect(byWorkflow.launch.pipelineLaunch.event).toBeUndefined();
    expect(byWorkflow.launch.pipelineLaunch.pipeline['on']).toHaveProperty(
      'workflow',
    );
    const kept = { ok: false, reason: 'trigger' };
    const outside = join(world.root, 'trigger-outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'plan.md'), '# Outside\n');
    const links = [
      join(executionsDir, 'linked-plan'),
      join(world.worktreePath, 'linked-plan'),
    ];
    for (const link of links) {
      symlinkSync(outside, link, 'junction');
      cleanups.push(() => rmSync(link));
    }
    const beside = join(executionsDir, 'beside-plan.md');
    writeFileSync(beside, '# Beside\n');
    cleanups.push(() => rmSync(beside));
    for (const path of [
      file,
      beside,
      join(outside, 'gone.md'),
      ...links.map((link) => join(link, 'plan.md')),
      ...links.slice(1).map((link) => join(link, 'gone.md')),
      join(executionsDir, 'earlier-empty', '..', '..', '..', 'trigger.md'),
      'plan.md',
      planOf('binary', Buffer.from([0x23, 0xff, 0xfe])),
      planOf('large', 'x'.repeat(1024 * 1024 + 1)),
    ])
      for (const built of [
        fire('plan_ready', { plan_path: path }),
        fire('task_ready', { task_text: 'x', plan_path: path }),
      ])
        expect([path, await built]).toMatchObject([path, kept]);
    for (const built of [
      fire(
        'plan_ready',
        { plan_path: join(outside, 'gone.md') },
        { planId: 'a' },
      ),
      fire('task_ready', { task_path: 'relative.md' }),
      build([bash], { eventData: { plan_ready: { plan_text: 'x' } } }),
      build([bash], { eventName: 'workflow' }),
    ])
      expect(await built).toEqual(kept);
    servedBy(23);
    for (const built of [
      build([bash], { planId: 'a' }),
      fire('plan_ready', { planId: 'a' }),
      fire('plan_ready', { plan_path: earlierGone }),
    ])
      expect(await built).toEqual(kept);
    ownerPossible.mockReturnValue(false);
    expect(await fire('task_ready', { task_text: 'x' })).toEqual(kept);
  });

  it('names a plan file in the folder of the run by its real path, for the run to edit, also when it goes on, and never one that leads elsewhere', async () => {
    const docs = join(world.worktreePath, 'plan-docs');
    const link = join(world.worktreePath, 'plan-link');
    mkdirSync(docs);
    const plan = join(realpathSync(docs), 'plan.md');
    writeFileSync(plan, '# In the checkout\n');
    symlinkSync(docs, link, 'junction');
    cleanups.push(() => {
      rmSync(link);
      rmSync(docs, { recursive: true, force: true });
    });
    const planText = '# In the checkout\n';
    servedBy(13);
    for (const [event, data, extra] of [
      ['plan_ready', { plan_path: plan }],
      [
        'plan_ready',
        { plan_path: join(link, 'plan.md') },
        { planId: 'plan-1' },
      ],
      ['task_ready', { task_text: 'x', plan_path: plan }],
    ] as const)
      expect(await fire(event, data, extra)).toMatchObject({
        ok: true,
        launch: {
          pipelineLaunch: { planPath: plan, event: { name: event, planText } },
        },
      });
    for (const revision of [11, 12]) {
      servedBy(revision);
      expect(await reasonOf(fire('plan_ready', { plan_path: plan }))).toBe(
        'trigger',
      );
      const { pipelineLaunch } = await sentLaunch(
        fire('plan_ready', { plan_path: plan }, { planId: 'plan-1' }),
      );
      expect(pipelineLaunch).not.toHaveProperty('planPath');
      expect(pipelineLaunch.event).toMatchObject({ planText });
    }

    servedBy(13);
    const base = await run('saved-plan');
    const saved: ExecutionState = {
      ...base,
      event_name: 'plan_ready',
      event_data: { plan_ready: { plan_path: plan } },
      rerun_context: { event_data: { plan_ready: { plan_text: '# Old' } } },
    };
    expect((await relaunch(saved))?.pipelineLaunch).toMatchObject({
      planPath: plan,
      event: { name: 'plan_ready', planText },
    });
    expect(
      (
        await relaunch({
          ...base,
          event_name: 'task_ready',
          event_data: { task_ready: { task_path: '', plan_path: plan } },
          rerun_context: { event_data: { task_ready: { task_text: 'x' } } },
        })
      )?.pipelineLaunch,
    ).toMatchObject({
      planPath: plan,
      event: { name: 'task_ready', taskText: 'x' },
    });
    const own = join(executionsDir, base.id, 'plan.md');
    const kept = await relaunch({
      ...saved,
      event_data: { plan_ready: { plan_path: own } },
    });
    expect(kept?.pipelineLaunch.event).toMatchObject({ planText: '# Old' });
    expect(kept?.pipelineLaunch).not.toHaveProperty('planPath');
    rmSync(plan);
    expect(await relaunch(saved)).toBeNull();
    servedBy(24);
    expect((await relaunch(saved))?.pipelineLaunch).toMatchObject({
      planPath: plan,
      event: { name: 'plan_ready' },
    });
    const elsewhere = join(world.worktreePath, 'plan-elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'plan.md'), '# Not its plan\n');
    rmSync(docs, { recursive: true });
    symlinkSync(elsewhere, docs, 'junction');
    expect(await relaunch(saved)).toBeNull();
  });

  describe('from a plan or task file the daemon may not open', () => {
    const MIB = 1024 * 1024;
    const raw = Buffer.from([0x23, 0xff, 0xfe]);
    const tooLarge = (size: string): object => ({
      ok: false,
      reason: 'trigger',
      limit: { name: 'event_file_bytes', size },
    });
    let away: string;
    beforeEach(() => {
      away = join(world.root, 'brought');
      mkdirSync(away);
      cleanups.push(() => rmSync(away, { recursive: true, force: true }));
      servedBy(CURRENT);
    });
    const awayFile = (name: string, content: string | Buffer): string => {
      const file = join(away, name);
      writeFileSync(file, content);
      return file;
    };
    const byPlan = (file: string, extra?: object): ReturnType<typeof build> =>
      fire('plan_ready', { plan_path: file }, extra);
    const byTask = (file: string, plan?: string): ReturnType<typeof build> =>
      fire('task_ready', { task_path: file, plan_path: plan });

    it('send its bytes unchanged, in parts with a length and a hash, and never its path', async () => {
      const large = Buffer.alloc(2 * MIB, 'plan ');
      const carries = (
        sent: WorkerPipelineHostLaunch['eventFiles'],
        kind: 'plan' | 'task',
        bytes: Buffer,
      ): void => {
        expect(sent?.[kind]).toMatchObject({
          bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        });
        const parts = sent?.[kind]?.parts ?? [];
        expect(
          Buffer.concat(
            parts.map((part) => Buffer.from(part, 'base64')),
          ).equals(bytes),
        ).toBe(true);
      };
      for (const [file, bytes] of [
        [awayFile('plan.md', '# Outside\n'), Buffer.from('# Outside\n')],
        [awayFile('large.md', large), large],
        [planOf('raw-plan', raw), raw],
        [planOf('large-plan', large), large],
      ] as const) {
        const { pipelineLaunch } = await sentLaunch(byPlan(file));
        expect(pipelineLaunch.event).toEqual({
          name: 'plan_ready',
          planCopy: 'sent',
        });
        expect(pipelineLaunch.planPath).toBeUndefined();
        carries(pipelineLaunch.eventFiles, 'plan', bytes);
        expect(JSON.stringify(pipelineLaunch)).not.toContain(file);
      }
      const both = await sentLaunch(
        byTask(awayFile('task.md', large), awayFile('its-plan.md', raw)),
      );
      expect(both.pipelineLaunch.event).toEqual({
        name: 'task_ready',
        taskCopy: 'sent',
        planCopy: 'sent',
      });
      carries(both.pipelineLaunch.eventFiles, 'task', large);
      carries(both.pipelineLaunch.eventFiles, 'plan', raw);
    });

    it('give the run a missing file for a missing one, its text for a tracked plan, and a relative name as it was given', async () => {
      const planId = 'plan-1';
      for (const [built, event] of [
        [byPlan(join(away, 'gone.md')), { planCopy: 'missing' }],
        [
          byPlan(join(away, 'gone.md'), { planId }),
          { planCopy: 'missing', planId },
        ],
        [
          byPlan(awayFile('tracked.md', '# T\n'), { planId }),
          { planText: '# T\n', planId },
        ],
        [
          byPlan('docs/plan.md', { planId }),
          { planName: 'docs/plan.md', planId },
        ],
        [
          byTask('task.md', 'plan.md'),
          { name: 'task_ready', taskName: 'task.md', planName: 'plan.md' },
        ],
      ] as const)
        expect((await sentLaunch(built)).pipelineLaunch.event).toEqual({
          name: 'plan_ready',
          ...event,
        });
    });

    it.each(['plan', 'task', 'task-plan'])(
      'keeps oversized %s files intact in the app and sends an exact-limit task to the daemon',
      async (kind): Promise<void> => {
        route({ startPipelineInDaemon: inDaemon });
        servedBy(12);
        const persistence = planWriters.pipelineRuntimePlanPersistence;
        const saved = swap(
          jest
            .spyOn(persistence, 'createTrackedPlan')
            .mockResolvedValue(partial({ id: 'limits-plan' })),
        );
        swap(
          jest.spyOn(persistence, 'updateTrackedPlan').mockResolvedValue(null),
        );
        const source = workflow({ run: { steps: [bash] } }, triggers);
        const name = `limits-file-${kind}`;
        const text = 'x'.repeat(MIB + 1);
        const file = planOf(name, text);
        const extra: Partial<StartOptions> =
          kind === 'plan'
            ? {
                eventName: 'plan_ready',
                eventData: { plan_ready: { plan_path: file } },
              }
            : {
                eventName: 'task_ready',
                eventData: {
                  task_ready:
                    kind === 'task'
                      ? { task_path: file }
                      : { task_text: 'x', plan_path: file },
                },
              };
        const events = await workflowRouteEvents(async (): Promise<void> => {
          const result = await start(name, source, extra);
          if (!result.success) throw new Error(result.error);
          await waitForExecution(executionsDir, result.data.id, ['success']);
        });
        expect(events).toEqual([
          refusedRoute('trigger', 'event_file_bytes', '1_to_2_mib'),
        ]);
        expect(inDaemon).not.toHaveBeenCalled();
        expect(saved.mock.calls.map(([plan]) => plan.content === text)).toEqual(
          kind === 'task' ? [] : [true],
        );
        if (kind !== 'task') return;
        servedBy(CURRENT);
        inDaemon.mockImplementation(daemonRoute.startPipelineInDaemon);
        const task = awayFile('exact.md', 'x'.repeat(MIB));
        const exact = await workflowRouteEvents(() =>
          start('limits-exact', source, {
            eventName: 'task_ready',
            eventData: { task_ready: { task_path: task } },
          }),
        );
        expect(inDaemon).toHaveBeenCalledTimes(1);
        expect(exact).toHaveLength(1);
        expect(exact[0]).not.toHaveProperty('route_limit_name');
        expect(exact[0]).not.toHaveProperty('route_limit_size');
      },
    );

    it('stay in the app for a folder, for more than 4 MiB together, and with an older daemon', async () => {
      const half = awayFile('half.md', 'x'.repeat(2 * MIB));
      expect(await reasonOf(byTask(half, half))).toBeNull();
      for (const [built, answer] of [
        [
          byTask(half, awayFile('over.md', 'x'.repeat(2 * MIB + 1))),
          tooLarge('2_to_4_mib'),
        ],
        [
          byPlan(awayFile('all.md', 'x'.repeat(4 * MIB + 1))),
          tooLarge('4_to_8_mib'),
        ],
        [
          byPlan(awayFile('grown.md', Buffer.alloc(2 * MIB, 0xff))),
          tooLarge('1_to_2_mib'),
        ],
        [
          byPlan(awayFile('escaped.md', '\u0001'.repeat(2 * MIB))),
          tooLarge('1_to_2_mib'),
        ],
        [byPlan(away), { ok: false, reason: 'trigger' }],
      ] as const)
        expect(await built).toEqual(answer);
      const outside = awayFile('plan.md', '# Outside\n');
      servedBy(24);
      for (const built of [
        byPlan(outside),
        byPlan(join(away, 'gone.md')),
        byPlan('docs/plan.md'),
        byTask('task.md'),
      ])
        expect(await built).toEqual({ ok: false, reason: 'trigger' });
      expect(await byTask(half)).toEqual(tooLarge('1_to_2_mib'));
    });

    it('go on from the copy a saved run kept when its text is not saved or too long, never from a file outside its folder', async () => {
      const base = await run('saved-copy');
      const own = join(executionsDir, base.id);
      const large = 'x'.repeat(MIB + 1);
      mkdirSync(own, { recursive: true });
      writeFileSync(join(own, 'empty.md'), '');
      writeFileSync(join(own, 'large.md'), large);
      const byItsTask = (file: string, text?: string): object => ({
        event_name: 'task_ready',
        event_data: {
          task_ready: { task_path: file, plan_path: join(own, 'plan.md') },
        },
        ...(text !== undefined && {
          rerun_context: { event_data: { task_ready: { task_text: text } } },
        }),
      });
      for (const [change, event] of [
        [byItsTask(join(own, 'gone.md')), { taskCopy: 'missing' }],
        [byItsTask(join(own, 'empty.md'), ''), { taskCopy: 'empty' }],
        [byItsTask(join(own, 'large.md'), large), { taskCopy: 'sent' }],
        [byItsTask('saved/task.md'), { taskName: 'saved/task.md' }],
        [
          {
            event_name: 'plan_ready',
            event_data: { plan_ready: { plan_path: join(own, 'large.md') } },
            rerun_context: { event_data: { plan_ready: { plan_text: large } } },
          },
          { name: 'plan_ready', planCopy: 'sent' },
        ],
        [{ planId: 'plan-1' }, { name: 'dispatch', planId: 'plan-1' }],
      ] as const) {
        const launch = await relaunch({ ...base, ...change });
        expect(launch?.pipelineLaunch.ownerBound).toBe(true);
        expect(launch?.pipelineLaunch.event).toEqual({
          name: 'task_ready',
          ...event,
        });
      }
      expect(
        await relaunch({
          ...base,
          ...byItsTask(awayFile('task.md', '# Outside\n')),
        }),
      ).toBeNull();
      servedBy(23);
      expect(await relaunch({ ...base, planId: 'plan-1' })).toBeNull();
    });
  });

  it('leaves a plan file in the folder of the run that is missing, empty or not text for the daemon to read', async () => {
    const docs = join(realpathSync(world.worktreePath), 'plan-odd');
    const nowhere = join(realpathSync(world.worktreePath), 'plan-nowhere');
    mkdirSync(docs);
    symlinkSync(join(world.root, 'no-such-folder'), nowhere, 'junction');
    cleanups.push(() => {
      rmSync(docs, { recursive: true, force: true });
      rmSync(nowhere);
    });
    const files = {
      'empty.md': '',
      'raw.md': Buffer.from([0x23, 0xff, 0xfe]),
      'large.md': 'x'.repeat(1024 * 1024 + 1),
    };
    for (const [name, content] of Object.entries(files))
      writeFileSync(join(docs, name), content);
    const byFile = (file: string, extra?: object): ReturnType<typeof build> =>
      fire('plan_ready', { plan_path: file }, extra);
    servedBy(24);
    for (const [file, planText] of [
      [join(docs, 'gone.md')],
      [join(docs, 'empty.md')],
      [join(nowhere, 'plan.md')],
      [join(docs, 'raw.md'), '#\uFFFD\uFFFD'],
    ] as const) {
      const { pipelineLaunch } = await sentLaunch(byFile(file));
      expect(pipelineLaunch.planPath).toBe(file);
      expect(pipelineLaunch.event).toEqual({
        name: 'plan_ready',
        ...(planText && { planText }),
      });
    }
    expect(
      await reasonOf(byFile(join(docs, 'large.md'), { planId: 'plan-1' })),
    ).toBe('trigger');
    servedBy(23);
    for (const name of ['gone.md', 'empty.md'])
      for (const extra of [{}, { planId: 'plan-1' }])
        expect(await reasonOf(byFile(join(docs, name), extra))).toBe('trigger');
    expect(await reasonOf(byFile(join(docs, 'raw.md')))).toBeNull();
  });

  it('names a plan in another repository of the same task by its path, and sends one of another task only by its bytes', async () => {
    const dataRoot = join(realpathSync(world.root), 'several-repositories');
    const base = join(dataRoot, 'workspaces', 'multi');
    const home = join(base, 'worktrees', 'task');
    const plans = [
      join(home, 'repos', 'web', 'plan.md'),
      join(base, 'worktrees', 'other', 'plan.md'),
    ] as const;
    mkdirSync(join(home, 'repos', 'api'), { recursive: true });
    for (const [file, content] of [
      ...plans.map((plan) => [plan, '# Beside\n'] as const),
      [
        join(dataRoot, 'workspaces', 'index.json'),
        JSON.stringify({
          version: 1,
          workspaces: [
            { id: 'multi', name: 'multi', type: 'multi-repo', color: '#fff' },
          ],
        }),
      ],
      [
        join(base, 'workspace.json'),
        JSON.stringify({
          version: 1,
          type: 'multi-repo',
          sourceRepoPath: '/source',
          repos: [{ id: 'api', name: 'API', repoPath: '/untrusted' }],
        }),
      ],
      [
        join(base, 'worktrees.json'),
        JSON.stringify({
          version: 1,
          worktrees: [{ id: 'task', branchName: 'topic', createdAt: 'now' }],
        }),
      ],
    ] as const) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
    swap(
      jest
        .spyOn(daemonScopeResolver, 'getDaemonScopeResolver')
        .mockImplementation(() =>
          createFilesystemScopeResolver({
            canonicalDataRoot: dataRoot,
            authorityId: 'golden-authority',
            targetId: 'in_process_worker',
            coworkManagedDirName: '.canopy',
            paths: { join, resolve, isAbsolute, sep, basename },
            rootIdentity: (value) => Promise.resolve(value),
          }),
        ),
    );
    servedBy(CURRENT);
    const [beside, other] = await Promise.all(
      plans.map((plan) =>
        sentLaunch(
          fire(
            'plan_ready',
            { plan_path: plan },
            {
              cwd: join(home, 'repos', 'api'),
              projectId: 'multi',
              worktreeId: deriveWorktreeUuid('multi', 'task', 'now'),
            },
          ),
        ),
      ),
    );
    expect(beside?.pipelineLaunch).toMatchObject({
      planPath: plans[0],
      event: { name: 'plan_ready', planText: '# Beside\n' },
    });
    expect(other?.pipelineLaunch.planPath).toBeUndefined();
    expect(other?.pipelineLaunch.event).toEqual({
      name: 'plan_ready',
      planCopy: 'sent',
    });
  });

  it('shows the steps of a task that brings a plan both, when an older daemon leaves the run to the app', async () => {
    const double = servedBy(12);
    route({});
    const result = await start(
      'task-and-plan',
      workflow(
        {
          run: {
            steps: [
              {
                id: 'look',
                env: {
                  TASK: '${{ canopy.event.task_ready.task_path }}',
                  PLAN: '${{ canopy.event.task_ready.plan_path }}',
                },
                run: `printf '%s|%s' "$(cat "$TASK")" "$(cat "$PLAN")" > "$OBSERVED"`,
              },
            ],
          },
        },
        triggers,
      ),
      {
        eventName: 'task_ready',
        eventData: {
          task_ready: {
            task_text: 'Fix it.',
            plan_path: planOf('task-and-plan', '# Older\n'),
          },
        },
      },
    );
    if (!result.success) throw new Error(result.error);
    await waitForExecution(executionsDir, result.data.id, ['success']);
    expect(readFileSync(observed('task-and-plan'), 'utf8')).toBe(
      'Fix it.|# Older',
    );
    expect(
      await start('no-task', workflow({ run: { steps: [bash] } }, triggers), {
        eventName: 'task_ready',
        eventData: { task_ready: {} },
      }),
    ).toMatchObject({
      success: false,
      error: 'task_ready event requires either task_text or task_path',
    });
    expect(double.sent).toEqual([]);
  });

  it('sends a run that goes on by the rules of a new one: its own pull request step, never one inside an action or a model the daemon lacks', async () => {
    const base = await run('saved-pull-request');
    const inAction = composite('saved-pull-request', [pullRequest]);
    expect(
      (await relaunch(savedWith(base, [commit, pullRequest])))?.pipelineLaunch,
    ).toMatchObject({
      ownerBound: true,
      precommitHooks: 'owner',
      repositoryActions: 'brokered',
    });
    expect(
      (await relaunch(savedWith(base, [commit])))?.pipelineLaunch,
    ).not.toHaveProperty('repositoryActions');
    const onCodex = { env: { [pullRequestModel]: 'gpt-5.5' } };
    servedBy(17);
    for (const steps of [[inAction], [inAction, pullRequest]])
      expect(await relaunch(savedWith(base, steps))).toBeNull();
    expect(await relaunch(savedWith(base, [pullRequest]), onCodex)).toBeNull();
    servedBy(CURRENT);
    expect(
      (await relaunch(savedWith(base, [pullRequest]), onCodex))?.pipelineLaunch,
    ).toMatchObject({
      repositoryActions: 'brokered',
      modelProviders: 'owner',
      codexEnvironment: { environment: anyObject },
    });
    const ship = composite('saved-commit', [commit]);
    for (const [revision, step, model, stays] of [
      [18, ship, 'haiku', true],
      [18, ship, 'gpt-5.5', false],
      [CURRENT, ship, 'gpt-5.5', true],
      [CURRENT, ship, CURSOR, false],
      [CURRENT, inAction, 'haiku', true],
      [CURRENT, inAction, 'gpt-5.5', false],
    ] as const) {
      servedBy(revision);
      const launch = await relaunch(savedWith(base, [step]), {
        env: { [commitModel]: model },
      });
      expect([revision, model, launch?.pipelineLaunch.runtimeModels]).toEqual([
        revision,
        model,
        stays ? 'owner' : undefined,
      ]);
    }
  });

  describe('with a child workflow the app answers for', () => {
    const claude = child([agent]);
    const personally = (
      steps: Steps,
      extra: object = {},
    ): ReturnType<typeof build> =>
      build(steps, { executionContext: 'personal', ...extra });
    const OTHER = { workspace_id: 'other-project', worktree_id: 'other-task' };
    const inOther = {
      target: {
        scope: 'worktree',
        workspace_id: OTHER.workspace_id,
        worktree: { id: OTHER.worktree_id },
      },
    };
    const own = (): Extract<
      NonNullable<ExecutionState['target']>,
      { scope: 'worktree' }
    > => ({
      scope: 'worktree',
      workspace_id: GOLDEN_WORKSPACE_ID,
      worktree_id: GOLDEN_WORKTREE_ID,
      path: realpathSync(world.worktreePath),
      created: false,
    });
    const runtimeWith = (ports: object): ExecutionRuntime =>
      Object.assign(createElectronExecutionRuntime(), {
        resolvePipelineContextResource: () =>
          Promise.resolve({ owner: { shareScope: 'private' } }),
        resolvePipelineResource: () => Promise.resolve(undefined),
        ...ports,
      });
    const otherWorktree = (
      folder: string,
      authorizeTarget: () => Promise<void> = () => Promise.resolve(),
    ): ExecutionRuntime =>
      runtimeWith({
        resolvePipelineContextResource: () => Promise.resolve(undefined),
        pipelineOwnership: {
          authorizeTarget,
          readAgentAuthor: () => undefined,
        },
        resolvePipelineTarget: ({
          requested,
        }: {
          readonly requested: { readonly workspace_id?: string };
        }) => {
          const target =
            requested.workspace_id === OTHER.workspace_id
              ? { ...own(), ...OTHER, path: folder }
              : own();
          return Promise.resolve({
            cwd: target.path,
            scope: 'worktree',
            target,
            projectId: target.workspace_id,
            worktreeId: target.worktree_id,
            repoPath: target.path,
          });
        },
      });
    const childrenOf = (
      state: ExecutionState,
      runtime: ExecutionRuntime,
      inputs?: Readonly<Record<string, string>>,
    ): ReturnType<typeof daemonChildWorkflowsTarget> =>
      daemonChildWorkflowsTarget(state, runtime, {
        mark: {
          ownerBound: true,
          modelSteps: true,
          commitHooks: false,
          childWorkflows: true,
        },
        ...(inputs && { replayAt: { inputs } }),
      });

    it('send whatever the child runs, giving pull request rights only to one that opens one', async () => {
      servedBy(15);
      for (const steps of [
        [bash],
        [agent],
        [groupStep],
        [commit],
        [invoke(claude)],
        [pullRequest],
      ]) {
        const built = await personally([invoke(child(steps))]);
        if (!built.ok) throw new Error(`Refused: ${built.reason}`);
        const { pipelineLaunch } = built.launch;
        expect(pipelineLaunch).toMatchObject({
          ownerBound: true,
          childWorkflows: 'owner',
          precommitHooks: 'owner',
          providerBinaries: anyObject,
          modelCatalog: anyObject,
        });
        expect(pipelineLaunch.repositoryActions).toBe(
          steps[0] === pullRequest ? 'brokered' : undefined,
        );
        expect(pipelineLaunch).not.toHaveProperty(
          'childPipelineAuthorizations',
        );
      }
    });

    it('stay in the app when an earlier step picks the child or its model, or the child needs what the daemon refuses, and with a daemon, start or connection that cannot answer for it', async () => {
      const onRouter = on('gpt-5.5', router, 'model');
      const onCursor = { ...on(CURSOR, agent, 'model'), id: 'cursor' };
      for (const [steps, revisions] of rows<[Steps, number[]]>([
        [[invoke('${{ steps.bash.outputs.child }}')], [15, CURRENT]],
        [
          [
            {
              uses: 'builtin/run-pipeline',
              with: { pipeline: 'missing.yaml' },
            },
          ],
          [15, CURRENT],
        ],
        [[invoke(child([on(picked, agent, 'model')]))], [15, CURRENT]],
        [[invoke(child([onRouter]))], [15, CURRENT]],
        [
          [
            invoke(
              child([
                {
                  uses: 'builtin/send-agent-message',
                  with: { text: 'Hi', attachments: '["a.txt"]' },
                },
              ]),
            ),
          ],
          [15, CURRENT],
        ],
        [[invoke(child([later]))], [15, CURRENT]],
        [[onRouter, invoke(child([onRouter]))], [19]],
        [[onCursor, invoke(child([onCursor]))], [20]],
      ]))
        for (const revision of revisions) {
          servedBy(revision);
          expect([steps, await reasonOf(personally(steps))]).toEqual([
            steps,
            'child_pipeline',
          ]);
        }
      for (const [step, revision, member] of [
        [onRouter, 19, 'modelProviders'],
        [onCursor, 20, 'modelTurns'],
      ] as const) {
        servedBy(revision);
        expect(
          (await sentLaunch(personally([step, invoke(claude)]))).pipelineLaunch,
        ).toMatchObject({ childWorkflows: 'owner', [member]: 'owner' });
      }

      const claims = swap(
        jest.spyOn(daemonOwner, 'daemonOwnerClaims').mockReturnValue(1),
      );
      const answer = Promise.withResolvers<unknown>();
      const older = daemon(() => answer.promise, {
        'worker.pipeline.execution.start': 15,
      });
      connect(older);
      const started = (): Promise<string | null> =>
        reasonOf(personally([invoke(claude)]));
      expect(await started()).toBeNull();
      const using = daemonRoute.cancelPipelineInDaemon('in-use', 'drain');
      await eventually(() => expect(older.sent).toHaveLength(1));
      claims.mockReturnValue(2);
      expect(await started()).toBe('child_pipeline');
      answer.resolve({ execution: { executionId: 'in-use' } });
      await using;
      expect(await started()).toBeNull();
      expect(
        await reasonOf(
          build([invoke(claude)], {
            executionContext: 'org:00000000-0000-4000-8000-000000000001',
          }),
        ),
      ).toBe('child_pipeline');
      servedBy(15, false);
      expect(await started()).toBe('child_pipeline');
      servedBy(14);
      expect(await started()).toBe('child_pipeline');
    });

    it('go to a daemon that checks the folder of a child that runs elsewhere, started, saved or going on, and stay in the app when it could not', async () => {
      const root = realpathSync(world.root);
      const checkout = realpathSync(world.worktreePath);
      const folder = join(root, 'other-task');
      const link = join(root, 'other-task-link');
      const escape = join(checkout, 'child-escape');
      const flow = join(checkout, 'saved-flow.yaml');
      mkdirSync(folder, { recursive: true });
      for (const path of [link, escape]) symlinkSync(folder, path, 'junction');
      writeFileSync(flow, 'name: Flow');
      cleanups.push(() => {
        for (const path of [link, escape, flow]) rmSync(path);
      });
      const inFolder = (path: string): object => ({
        target: { scope: 'directory', path },
      });
      const at = (cwd: string): Step => ({
        ...invoke(claude),
        with: { pipeline_yaml: claude, cwd },
      });
      const computed = '${{ steps.bash.outputs.dir }}';
      const hidden = (): Promise<void> =>
        Promise.reject(new Error('This project is not available.'));
      const elsewhere = otherWorktree(folder);
      for (const [step, runtime, sent] of rows<
        [Step, ExecutionRuntime, boolean]
      >([
        [at('packages/app'), elsewhere, true],
        [at('../elsewhere'), elsewhere, true],
        [{ ...invoke(claude), ...inFolder('packages') }, elsewhere, true],
        [{ ...invoke(claude), target: { scope: 'global' } }, elsewhere, true],
        [{ ...invoke(claude), ...inOther }, elsewhere, true],
        [at(computed), elsewhere, false],
        [at('child-escape'), elsewhere, false],
        ...['..', folder, 'child-escape', computed].map(
          (path): [Step, ExecutionRuntime, boolean] => [
            { ...invoke(claude), ...inFolder(path) },
            elsewhere,
            false,
          ],
        ),
        [
          { ...invoke(claude), ...inOther },
          otherWorktree(folder, hidden),
          false,
        ],
        [{ ...invoke(claude), ...inOther }, otherWorktree(link), false],
        [
          { ...invoke(claude), ...inOther },
          otherWorktree(join(root, 'no-such-task')),
          false,
        ],
      ])) {
        servedBy(21);
        const built = await personally([step], { runtime });
        expect([step, built.ok]).toEqual([step, sent]);
        if (!built.ok) {
          expect(built.reason).toBe('child_pipeline');
          continue;
        }
        expect(built.launch.pipelineLaunch).toMatchObject({
          childWorkflows: 'owner',
          childFolders: 'checked',
        });
        servedBy(20);
        expect(await reasonOf(personally([step], { runtime }))).toBe(
          'child_pipeline',
        );
      }
      servedBy(21);
      const unread = await sentLaunch(
        personally([{ ...invoke(claude), cwd: 'packages' }]),
      );
      expect(unread.pipelineLaunch.childWorkflows).toBe('owner');
      expect(unread.pipelineLaunch).not.toHaveProperty('childFolders');

      const base = await run('saved-elsewhere');
      const goesOn = savedWith(base, [at('packages')]);
      expect((await relaunch(goesOn))?.pipelineLaunch).toMatchObject({
        childWorkflows: 'owner',
        childFolders: 'checked',
      });
      servedBy(20);
      expect(await relaunch(goesOn)).toBeNull();
      const saved = (
        place: string,
        extra: Partial<ExecutionState> = {},
      ): ReturnType<typeof buildSavedRunLaunch> =>
        buildSavedRunLaunch(
          {
            ...savedWith(base, [{ ...invoke(claude), ...inOther }]),
            cwd: checkout,
            target: own(),
            execution_context: 'personal',
            ...extra,
          },
          {
            runtime: otherWorktree(place),
            env: {},
            claudeWorkerStrictMcp: false,
          },
        );
      for (const [revision, built, answer] of [
        [
          21,
          (): ReturnType<typeof saved> => saved(folder),
          {
            ok: true,
            launch: { pipelineLaunch: { childFolders: 'checked' } },
          },
        ],
        [
          21,
          (): Promise<relaunches.SavedRunLaunch> => saved(link),
          { reason: 'child_pipeline' },
        ],
        [
          20,
          (): Promise<relaunches.SavedRunLaunch> => saved(folder),
          { reason: 'child_pipeline' },
        ],
        [
          23,
          (): Promise<relaunches.SavedRunLaunch> =>
            saved(folder, {
              pipeline_source: { cwd: checkout, filePath: flow },
            }),
          { reason: 'child_pipeline' },
        ],
      ] as const) {
        servedBy(revision);
        expect(await built()).toMatchObject(answer);
      }
    });

    it('claim the daemon again when another copy of the app took it over while the child was checked, and stay in the app only when that fails', async () => {
      servedBy(15);
      const runtime = Object.assign(createElectronExecutionRuntime(), {
        resolvePipelineAgentModelAlias: (agentId: string): Promise<object> => {
          ownerPossible.mockReturnValue(false);
          return Promise.resolve({ agentId, name: 'Writer', base: 'gpt-5.5' });
        },
      });
      const claim = jest
        .mocked(daemonOwner.getDaemonOwnerSession)
        .mockImplementation(() => {
          ownerPossible.mockReturnValue(true);
          return Promise.resolve(partial({ lease: { state: 'active' } }));
        })
        .mockRejectedValueOnce(new Error('Another app owns the daemon.'));
      const byAgent = JSON.stringify({
        ...parsePipelineText(child([on('writer', agent, 'model')])),
        ...aliasOf('writer', { agent_id: 'agent_model_writer' }),
      });
      for (const reason of ['child_pipeline', null]) {
        ownerPossible.mockReturnValue(true);
        claim.mockClear();
        expect(await reasonOf(personally([invoke(byAgent)], { runtime }))).toBe(
          reason,
        );
        expect(claim).toHaveBeenCalledTimes(1);
      }
    });

    describe('that the start has to work out', () => {
      const refusedStep = on('gpt-5.5', router, 'model');
      const calls = (
        pipeline: string,
        inputs?: string,
        extra: object = {},
      ): Step => ({
        uses: 'builtin/run-pipeline',
        with: { pipeline, ...(inputs !== undefined && { inputs }) },
        ...extra,
      });
      const triggered = (steps: Steps, trigger: object): string =>
        workflow({ run: { steps } }, trigger);
      const takes = (name: string, value?: string): object => ({
        inputs: { [name]: { type: 'string', default: value } },
      });
      const given = {
        dispatch: takes('child', 'late-good.yaml'),
      };
      const next = [calls('${{ inputs.next }}')];
      const starts = (steps: Steps): string =>
        JSON.stringify({
          name: 'Starts a child',
          scope: 'worktree',
          inputs: { child: { default: 'late-good.yaml' } },
          runs: { using: 'composite', steps },
        });
      const handsOn = (name: string, input: string): Step => ({
        uses: `project/${name}`,
        with: { [input]: '${{ inputs.child }}' },
      });
      const counted = (length: number): number[] =>
        Array.from({ length }, (_, index) => index);
      beforeEach(() => {
        servedBy(CURRENT);
        const good = child([{ run: 'true' }]);
        const files = {
          'late-good.yaml': good,
          'late-other.yaml': good,
          'late-refused.yaml': child([refusedStep]),
          'late-sub/late-there.yaml': good,
          'late-parent.yaml': triggered(next, { dispatch: takes('next') }),
          'late-noted.yaml': triggered(next, {
            dispatch: {
              inputs: { next: { type: 'string' }, note: { type: 'string' } },
            },
          }),
          'late-workflow-good.yaml': triggered(next, {
            dispatch: takes('next', 'late-refused.yaml'),
            workflow: takes('next', 'late-good.yaml'),
          }),
          'late-workflow-refused.yaml': triggered(next, {
            dispatch: takes('next', 'late-good.yaml'),
            workflow: takes('next', 'late-refused.yaml'),
          }),
          'late-model.yaml': triggered(
            [on('${{ inputs.model }}', agent, 'model')],
            { dispatch: takes('model') },
          ),
          'late-wide.yaml': workflow(
            {
              run: {
                strategy: { matrix: { n: counted(17) } },
                steps: [calls('late-good.yaml', '{"n":${{ matrix.n }}}')],
              },
            },
            'workflow',
          ),
          '.canopy/actions/late-start/action.yml': starts([
            calls('${{ inputs.child }}'),
          ]),
          '.canopy/actions/late-text/action.yml': JSON.stringify({
            name: 'Starts the child it is given',
            scope: 'worktree',
            inputs: { pipeline_yaml: { required: true } },
            runs: {
              using: 'composite',
              steps: [invoke('${{ inputs.pipeline_yaml }}')],
            },
          }),
          '.canopy/actions/late-handed/action.yml': starts([
            handsOn('late-text', 'pipeline_yaml'),
          ]),
          '.canopy/actions/late-outer/action.yml': starts([
            handsOn('late-start', 'child'),
          ]),
          '.canopy/actions/late-maybe/action.yml': starts([
            calls('late-refused.yaml', undefined, {
              if: "inputs.child == 'yes'",
            }),
          ]),
          '.canopy/actions/late-own/action.yml': JSON.stringify({
            name: 'Starts a child its own way',
            scope: 'worktree',
            runs: { using: 'pipeline' },
          }),
        };
        for (const [name, text] of Object.entries(files)) {
          const file = join(world.worktreePath, name);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, text);
          cleanups.push(() => rmSync(file));
        }
      });
      const works = (
        job: object,
        extra: object = {},
        trigger: unknown = given,
      ): ReturnType<typeof build> =>
        build(
          [],
          {
            executionContext: 'personal',
            runtime: runtimeWith({}),
            ...extra,
          },
          job,
          trigger,
        );

      it('go to the daemon as they were written when every child it can start is one the daemon takes, and otherwise stay in the app', async () => {
        const titled = child([{ run: 'true', name: '${{ inputs.child }}' }]);
        const quoted = {
          inputs: {
            child: `Go"},${JSON.stringify(refusedStep).slice(0, -1)},"name":"End`,
          },
        };
        const oneOf = (kind: string, extra?: object): object => ({
          strategy: { matrix: { kind: ['good', kind] } },
          steps: [calls('late-${{ matrix.kind }}.yaml', undefined, extra)],
        });
        const only = (...steps: Steps): object => ({ steps });
        const uses = (name: string, inputs?: object): Step => ({
          uses: `project/${name}`,
          ...(inputs && { with: inputs }),
        });
        const refuses = { inputs: { child: 'late-refused.yaml' } };
        for (const [job, sent, extra] of rows<[object, boolean, object?]>([
          [only(calls('${{ inputs.child }}')), true],
          [only(calls('${{ inputs.child }}')), false, refuses],
          [oneOf('other'), true],
          [oneOf('refused'), false],
          [oneOf('refused', { if: "matrix.kind != 'refused'" }), true],
          [only(uses('late-start')), true],
          [only(uses('late-outer', { child: '${{ inputs.child }}' })), true],
          [only(uses('late-outer', { child: 'late-refused.yaml' })), false],
          [
            only(
              calls('late-parent.yaml', '{"next":"${{ inputs.child }}"}'),
              calls('late-model.yaml', '{"model":"sonnet"}'),
            ),
            true,
          ],
          [
            only(calls('late-parent.yaml', '{"next":"late-refused.yaml"}')),
            false,
          ],
          [
            {
              defaults: { run: { working_directory: 'late-sub' } },
              steps: [calls('late-there.yaml')],
            },
            true,
          ],
          [only(invoke(titled)), true, quoted],
          [only(uses('late-text', { pipeline_yaml: titled })), true, quoted],
          [only(uses('late-handed', { child: titled })), true, quoted],
          [only(uses('late-handed', { child: child([refusedStep]) })), false],
          [
            only(
              calls(
                'late-noted.yaml',
                '{"next":"late-good.yaml","note":"${{ inputs.child }}"}',
              ),
            ),
            true,
            { inputs: { child: 'Go","next":"late-refused.yaml' } },
          ],
          [only(calls('late-good${{ steps.pick.outputs.end }}.yaml')), false],
          [
            {
              env: { END: '' },
              steps: [calls('late-good${{ env.END }}.yaml')],
            },
            false,
          ],
          [
            {
              strategy: { matrix: { end: '${{ parseJson(inputs.child) }}' } },
              steps: [calls('late-good${{ matrix.end }}.yaml')],
            },
            false,
          ],
          [
            only(uses('late-maybe', { child: '${{ steps.pick.outputs.go }}' })),
            false,
          ],
          [
            only(
              calls(
                'late-model.yaml',
                '{"model":"${{ steps.pick.outputs.model }}"}',
              ),
            ),
            false,
          ],
          [
            only(
              uses('late-own', { pipeline: 'late-good.yaml' }),
              calls('late-good.yaml'),
            ),
            false,
          ],
          [
            {
              strategy: { matrix: { m: counted(16) } },
              steps: [calls('late-wide.yaml', '{"m":${{ matrix.m }}}')],
            },
            false,
          ],
        ])) {
          const built = await works(job, extra);
          expect([job, built.ok]).toEqual([job, sent]);
          expect(built).toMatchObject(
            sent
              ? {
                  launch: {
                    pipelineLaunch: {
                      childWorkflows: 'owner',
                      pipeline: { jobs: { run: job } },
                    },
                  },
                }
              : { reason: 'child_pipeline' },
          );
        }
      });

      it('read the inputs of a child as the run does: its own, never the one its step hands on, and those of the trigger the daemon runs it with', async () => {
        const inline = triggered([on('${{ inputs.model }}', agent, 'model')], {
          workflow: takes('model'),
        });
        const step = {
          ...invoke(inline),
          with: { pipeline_yaml: inline, inputs: '{"model":"sonnet"}' },
        };
        for (const [trigger, sent] of [
          ['dispatch', true],
          [{ dispatch: takes('model', 'haiku') }, true],
          [{ dispatch: takes('model', CURSOR) }, false],
        ] as const)
          expect((await works({ steps: [step] }, {}, trigger)).ok).toBe(sent);
        servedBy(24);
        for (const [name, sent] of [
          ['late-workflow-good.yaml', true],
          ['late-workflow-refused.yaml', false],
        ] as const)
          expect(
            (
              await works(
                { steps: [calls(name)] },
                { planId: 'plan-linked' },
                'workflow',
              )
            ).ok,
          ).toBe(sent);
      });

      it('stay in the app, without claiming the daemon, beside an action the start cannot find', async () => {
        servedBy(16);
        const missing = { uses: 'project/not-there-yet' };
        const inline = child([{ run: 'true' }]);
        const authorized = { childPipelineAuthorizations: [authorize(inline)] };
        const claim = jest
          .mocked(daemonOwner.getDaemonOwnerSession)
          .mockRejectedValue(new Error('No daemon to claim.'));
        expect((await works({ steps: [missing] })).ok).toBe(true);
        for (const [starting, extra] of [
          [calls('late-good.yaml'), {}],
          [{ uses: 'project/late-start' }, {}],
          [invoke(inline), authorized],
        ] as const)
          for (const owned of [true, false]) {
            ownerPossible.mockReturnValue(owned);
            if (owned)
              expect((await works({ steps: [starting] }, extra)).ok).toBe(true);
            else if (extra !== authorized) continue;
            for (const steps of [
              [missing, starting],
              [starting, missing],
              [starting, { ...missing, skip_on_missing_action: true }],
            ])
              expect(await works({ steps }, extra)).toEqual({
                ok: false,
                reason: 'child_pipeline',
              });
          }
        expect(claim).not.toHaveBeenCalled();
      });

      it('are checked again before a control or a new launch, with the inputs the run then has', async () => {
        const base = await run('late-control');
        const saved = (chosen: string): ExecutionState => ({
          ...base,
          pipeline_source: undefined,
          execution_context: 'personal',
          inputs: { child: chosen },
          pipeline_snapshot: normalizePipeline(
            parsePipelineText(
              triggered(
                [
                  {
                    uses: 'project/late-start',
                    with: { child: '${{ inputs.child }}' },
                  },
                ],
                given,
              ),
            ),
          ),
        });
        const runtime = otherWorktree(world.worktreePath);
        const good = 'late-good.yaml';
        const refuses = 'late-refused.yaml';
        for (const [chosen, brought, sent] of [
          [good, undefined, true],
          [refuses, undefined, false],
          [good, refuses, false],
          [refuses, good, true],
        ] as const) {
          const inputs = brought && { child: brought };
          expect([
            chosen,
            brought,
            await childrenOf(saved(chosen), runtime, inputs),
            (
              await relaunch(saved(chosen), {
                runtime,
                ...(inputs && { inputs }),
              })
            )?.pipelineLaunch.childWorkflows,
          ]).toEqual([
            chosen,
            brought,
            sent ? 'daemon' : 'app',
            sent ? 'owner' : undefined,
          ]);
        }
      });
    });

    describe('whose file comes from another worktree of the project', () => {
      const CREATED_AT = '2026-12-25T00:00:00.000Z';
      const SOURCE_ID = deriveWorktreeUuid(
        GOLDEN_WORKSPACE_ID,
        'source-wt',
        CREATED_AT,
      );
      const named = (pipeline: string, extra: object = {}): Step => ({
        id: 'invoke',
        uses: 'builtin/run-pipeline',
        with: { pipeline },
        ...extra,
      });
      const refusedChild = child([on('gpt-5.5', router, 'model')]);
      let source: string;
      let team: string;
      let flow: string;
      let outside: string;
      let pipelines: string;
      const fromSource = (extra: object = {}): object => ({
        pipelineId: 'project--team/flow.yaml',
        pipelineFileDir: team,
        pipelineSource: { cwd: source, filePath: flow },
        definitionWorktreeId: SOURCE_ID,
        runtime: runtimeWith({}),
        ...extra,
      });
      beforeEach(() => {
        servedBy(23);
        const dataRoot = realpathSync(world.dataDir);
        const project = join(dataRoot, 'workspaces', GOLDEN_WORKSPACE_ID);
        const records = join(project, 'worktrees.json');
        const before = readFileSync(records, 'utf8');
        const recorded = partial<{ worktrees: object[] }>(JSON.parse(before));
        writeFileSync(
          records,
          JSON.stringify({
            ...recorded,
            worktrees: [
              ...recorded.worktrees,
              { id: 'source-wt', branchName: 'source', createdAt: CREATED_AT },
            ],
          }),
        );
        source = join(project, 'worktrees', 'source-wt');
        team = join(source, '.canopy', 'pipelines', 'team');
        flow = join(team, 'flow.yaml');
        outside = join(realpathSync(world.root), 'outside-pipelines');
        pipelines = join(world.worktreePath, '.canopy', 'pipelines');
        for (const folder of [team, outside, join(pipelines, 'team')])
          mkdirSync(folder, { recursive: true });
        const good = child([{ run: 'true' }]);
        for (const [file, text] of [
          [flow, 'name: Flow'],
          [join(source, '.canopy', 'pipelines', 'child.yaml'), good],
          [join(outside, 'linked.yaml'), good],
          [join(pipelines, 'child.yaml'), refusedChild],
          [join(pipelines, 'grand.yaml'), good],
          [join(pipelines, 'team', 'moved.yaml'), child([named('grand.yaml')])],
        ] as const)
          writeFileSync(file, text);
        cleanups.push(() => {
          writeFileSync(records, before);
          for (const made of [
            source,
            outside,
            ...['team', 'child.yaml', 'grand.yaml'].map((name) =>
              join(pipelines, name),
            ),
          ])
            rmSync(made, { recursive: true });
        });
        swap(
          jest
            .spyOn(daemonScopeResolver, 'getDaemonScopeResolver')
            .mockImplementation(() =>
              createFilesystemScopeResolver({
                canonicalDataRoot: world.dataDir,
                authorityId: 'golden-authority',
                targetId: 'in_process_worker',
                coworkManagedDirName: '.canopy',
                paths: { join, resolve, isAbsolute, sep, basename },
                rootIdentity: (value) => Promise.resolve(value),
              }),
            ),
        );
      });

      it('go to a new enough daemon with that worktree named, checked there, and go on there only while the file is still there', async () => {
        const { pipelineLaunch } = await sentLaunch(
          personally([named('child.yaml')], fromSource()),
        );
        expect(pipelineLaunch).toMatchObject({
          ownerBound: true,
          childWorkflows: 'owner',
          cwd: world.worktreePath,
          pipelineFileDir: team,
          pipelineSource: {
            worktreeId: SOURCE_ID,
            cwd: source,
            filePath: flow,
          },
        });
        expect(
          (await sentLaunch(personally([bash], fromSource()))).pipelineLaunch,
        ).not.toHaveProperty('pipelineSource');
        const saved: ExecutionState = {
          ...savedWith(await run('from-source'), [named('child.yaml')]),
          execution_context: 'personal',
          pipeline_file_dir: team,
          pipeline_source: { cwd: source, filePath: flow },
        };
        const runtime = Object.assign(otherWorktree(world.worktreePath), {
          resolvePipelineContextResource: () =>
            Promise.resolve({ owner: { shareScope: 'private' } }),
          resolvePipelineResource: () => Promise.resolve(undefined),
        });
        expect(await childrenOf(saved, runtime)).toBe('daemon');
        rmSync(flow);
        expect(await childrenOf(saved, runtime)).toBe('app');
        writeFileSync(flow, 'name: Flow');
        servedBy(22);
        expect(
          await reasonOf(personally([named('child.yaml')], fromSource())),
        ).toBe('child_pipeline');
      });

      it('stay in the app when that worktree cannot be confirmed or a link leads out of it', async () => {
        for (const definitionWorktreeId of [
          undefined,
          GOLDEN_WORKTREE_ID,
          randomUUID(),
        ])
          expect(
            await reasonOf(
              personally(
                [named('child.yaml')],
                fromSource({ definitionWorktreeId }),
              ),
            ),
          ).toBe('child_pipeline');
        const second = join(source, '.unstoppable-code');
        const linked = join(second, 'pipelines');
        mkdirSync(second);
        symlinkSync(outside, linked, 'junction');
        expect(
          await reasonOf(personally([named('linked.yaml')], fromSource())),
        ).toBe('child_pipeline');
        for (const step of [named('child.yaml'), bash])
          expect(
            await reasonOf(
              personally(
                [step],
                fromSource({
                  pipelineFileDir: linked,
                  pipelineSource: {
                    cwd: source,
                    filePath: join(linked, 'linked.yaml'),
                  },
                }),
              ),
            ),
          ).toBe('scope');
      });

      it('go with a plan file and a child in another folder only to a daemon that takes all of it, and find a child of a moved child where its parent came from', async () => {
        const plan = join(realpathSync(world.worktreePath), 'child-plan.md');
        const theirs = join(source, 'plan.md');
        for (const file of [plan, theirs]) writeFileSync(file, '# Plan\n');
        cleanups.push(() => rmSync(plan));
        const started = (file: string): ReturnType<typeof build> =>
          build(
            [
              named('child.yaml'),
              {
                ...invoke(claude),
                id: 'moved',
                target: { scope: 'directory', path: 'packages' },
              },
            ],
            {
              executionContext: 'personal',
              ...fromSource(),
              eventName: 'plan_ready',
              eventData: { plan_ready: { plan_path: file } },
            },
            {},
            'plan_ready',
          );
        const checked = {
          childFolders: 'checked',
          pipelineSource: { worktreeId: SOURCE_ID },
        };
        servedBy(25);
        expect((await sentLaunch(started(plan))).pipelineLaunch).toMatchObject({
          ...checked,
          planPath: plan,
        });
        const copied = (await sentLaunch(started(theirs))).pipelineLaunch;
        expect(copied).toMatchObject({
          ...checked,
          event: { name: 'plan_ready', planCopy: 'sent' },
        });
        expect(copied).not.toHaveProperty('planPath');
        servedBy(24);
        expect(await reasonOf(started(theirs))).toBe('trigger');
        expect(await reasonOf(started(plan))).toBeNull();
        servedBy(22);
        expect(await reasonOf(started(plan))).toBe('child_pipeline');

        servedBy(CURRENT);
        const folder = join(realpathSync(world.root), 'other-task');
        const decoy = join(folder, '.canopy', 'pipelines');
        mkdirSync(decoy, { recursive: true });
        writeFileSync(join(decoy, 'grand.yaml'), refusedChild);
        cleanups.push(() => rmSync(decoy, { recursive: true }));
        const runtime = Object.assign(otherWorktree(folder), {
          resolvePipelineContextResource: () =>
            Promise.resolve({ owner: { shareScope: 'private' } }),
          resolvePipelineResource: () => Promise.resolve(undefined),
        });
        expect(
          (
            await sentLaunch(
              personally([named('team/moved.yaml', inOther)], { runtime }),
            )
          ).pipelineLaunch,
        ).toMatchObject({ childWorkflows: 'owner', childFolders: 'checked' });
      });
    });

    it('stay in the app for a Claude step anywhere below them while Claude needs the terminal, starting or going on', async () => {
      const aliased = (defaults: object): string =>
        JSON.stringify({
          ...parsePipelineText(child([on('writer', agent, 'model')])),
          model_aliases: [{ id: 'writer', name: 'Writer', defaults }],
        });
      const middle = child([bash, invoke(claude)]);
      const plainChild = child([bash]);
      const byCodex = [child([codex]), aliased({ base: 'gpt-5.5' })];
      const runtime = Object.assign(createElectronExecutionRuntime(), {
        resolvePipelineAgentModelAlias: (agentId: string): Promise<object> =>
          Promise.resolve({ agentId, name: 'Writer', base: 'gpt-5.5' }),
      });
      const byAgent = aliased({ agent_id: 'agent_model_writer' });
      servedBy(15);
      for (const [children, settings, extra, reason] of [
        [[claude], strict, {}, 'terminal_mode'],
        [[claude], inTerminal, {}, 'terminal_mode'],
        [[middle, claude], strict, {}, 'terminal_mode'],
        [[aliased({ base: 'sonnet' })], strict, {}, 'terminal_mode'],
        [[byAgent], strict, { runtime }, 'terminal_mode'],
        [[byAgent], {}, { runtime }, null],
        ...byCodex.flatMap(
          (yaml) =>
            [
              [[yaml], inTerminal, {}, 'terminal_mode'],
              [[yaml], strict, {}, null],
            ] as const,
        ),
        [[plainChild], strict, {}, null],
        [[plainChild], inTerminal, {}, null],
      ] as const)
        for (const saved of 'runtime' in extra
          ? [{}]
          : [
              {},
              {
                childPipelineAuthorizations: children.map((yaml) =>
                  authorize(yaml),
                ),
              },
            ])
          expect([
            children,
            settings,
            await reasonOf(
              personally([invoke(children[0])], {
                ...settings,
                ...extra,
                ...saved,
              }),
            ),
          ]).toEqual([children, settings, reason]);
      const own = await personally([agent, invoke(plainChild)], strict);
      const below = await personally([invoke(plainChild)], strict);
      if (!own.ok || !below.ok) throw new Error('Refused.');
      expect(own.launch.pipelineLaunch).toMatchObject(strict);
      expect(below.launch.pipelineLaunch).not.toHaveProperty(
        'claudeWorkerStrictMcp',
      );
      servedBy(15, false);
      expect(
        await reasonOf(
          personally([invoke(claude)], {
            ...strict,
            childPipelineAuthorizations: [authorize(claude)],
          }),
        ),
      ).toBe('child_pipeline');

      servedBy(15);
      const base = await run('saved-child');
      const parent = savedWith(base, [invoke(claude)]);
      expect((await relaunch(parent))?.pipelineLaunch).toMatchObject({
        childWorkflows: 'owner',
        ownerBound: true,
      });
      expect(await relaunch(parent, strict)).toBeNull();
      servedBy(14);
      expect(await relaunch(parent)).toBeNull();
      const reasons: string[] = [];
      const target = (
        yaml: string,
        claudeWorkerStrictMcp: boolean,
      ): Promise<unknown> =>
        daemonChildWorkflowsTarget(
          savedWith(base, [invoke(yaml)]),
          createElectronExecutionRuntime(),
          {
            mark: {
              ownerBound: true,
              modelSteps: true,
              commitHooks: false,
              desktopNodeRuntime: true,
              childWorkflows: true,
            },
            claudeWorkerStrictMcp,
            onApp: (reason) => {
              reasons.push(reason);
            },
          },
        );
      expect(await target(claude, false)).toBe('daemon');
      expect(await target(claude, true)).toBe('app');
      expect(await target(plainChild, true)).toBe('daemon');
      expect(reasons).toEqual(['strict_mcp']);
    });
  });

  describe('from a package', () => {
    interface Packaged {
      readonly kind: PipelinePackageManifestV1['resources'][number]['kind'];
      readonly key: string;
      readonly path: string;
      readonly text: string;
    }
    type Package = NonNullable<ExecutionOptions['pipelinePackage']>;
    const greet = { id: 'greet', uses: 'project/greet' };
    const greeting: Packaged = {
      kind: 'pipeline_action',
      key: 'project/greet',
      path: 'action.yml',
      text: JSON.stringify({
        name: 'Greet',
        description: 'Only in the package.',
        runs: {
          using: 'composite',
          steps: [{ id: 'run', run: 'touch greeted', shell: 'bash' }],
        },
      }),
    };
    async function packageOf(
      step: Step,
      files: Readonly<Record<string, Packaged>>,
      {
        boundTo = String(step.id),
        bound = Object.keys(files),
        source = { kind: 'pipeline', localPipelineId: 'build' },
        packagesRoot = getPipelinePackagesDir(),
      }: {
        readonly boundTo?: string;
        readonly bound?: string[];
        readonly source?: Package['source'];
        readonly packagesRoot?: string;
      } = {},
    ): Promise<Package> {
      const rawPipeline = workflow({ run: { steps: [step] } });
      const blobs = new Map<string, Buffer>();
      const resources = Object.entries(files).map(
        ([id, { kind, key, path, text }]) => {
          const bytes = Buffer.from(text);
          const sha256 = createHash('sha256').update(bytes).digest('hex');
          blobs.set(sha256, bytes);
          const size = bytes.byteLength;
          return {
            id,
            kind,
            displayName: id,
            sourceLabel: 'Local',
            sourceVisibility: 'local' as const,
            invocationKeys: [key],
            dependencyResourceIds: [],
            trees: [
              {
                provider: 'claude' as const,
                runtimeKind: 'plugin_fragment' as const,
                rootName: id,
                entries: [{ path, sha256, size, mode: 'read' as const }],
              },
            ],
          };
        },
      );
      const manifest: PipelinePackageManifestV1 = {
        version: 1,
        pipelineContentHash: hashPipelinePackageYaml(rawPipeline),
        resources,
        bindings: [{ jobId: 'run', stepId: boundTo, resourceIds: bound }],
        environmentRequirements: [],
        totalFiles: blobs.size,
        totalBytes: Array.from(blobs.values()).reduce(
          (total, { byteLength }) => total + byteLength,
          0,
        ),
      };
      const digest = computePipelinePackageDigestSync(manifest);
      const cachedPackagePath = await installPipelinePackageAtomically({
        packagesRoot,
        digest,
        manifest,
        fetchBlob: (sha256) =>
          Promise.resolve(new Uint8Array(blobs.get(sha256) ?? [])),
      });
      return { digest, rawPipeline, manifest, cachedPackagePath, source };
    }

    it('go with their package, each step checked against what the package binds to it, and never from outside the cache', async () => {
      const packaged = async (
        options: Parameters<typeof packageOf>[2],
      ): ReturnType<typeof build> =>
        build([greet], {
          repoPath: undefined,
          pipelinePackage: await packageOf(greet, { greet: greeting }, options),
        });
      swap(
        jest
          .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
          .mockRejectedValue(new Error('No background service.')),
      );
      const { digest, rawPipeline } = await packageOf(greet, {
        greet: greeting,
      });
      const installed = { kind: 'pipeline', localPipelineId: 'build' } as const;
      const shared = { kind: 'shared', remoteId: 'w1' } as const;
      const lane = 'c'.repeat(64);
      for (const [source, packagesRoot, extra] of [
        [installed, undefined, {}],
        [
          shared,
          join(getPipelinePackagesDir(), 'lanes', lane),
          { cacheLane: lane },
        ],
      ] as const) {
        ownerPossible.mockReturnValue(source === shared);
        const built = await packaged({ source, packagesRoot });
        if (!built.ok) throw new Error(`Refused: ${built.reason}`);
        expect(built.launch.pipelineLaunch.pipelinePackage).toEqual({
          digest,
          rawPipeline,
          source,
          ...extra,
        });
      }
      ownerPossible.mockReturnValue(false);
      expect(await reasonOf(packaged({ boundTo: 'other' }))).toBe(
        'unresolved_action',
      );
      await expect(
        packaged({ packagesRoot: join(world.root, 'other-packages') }),
      ).rejects.toMatchObject({
        payload: { code: 'worker.pipeline.launchRefused' },
      });
    });

    const helper = {
      id: 'invoke',
      uses: 'builtin/run-pipeline',
      with: { pipeline: 'helper.yaml' },
    };
    const packageWith = (steps: Steps, bound?: string[]): Promise<Package> =>
      packageOf(
        helper,
        {
          helper: {
            kind: 'child_pipeline',
            key: 'helper.yaml',
            path: 'helper.yaml',
            text: child(steps),
          },
          greet: greeting,
        },
        { bound },
      );

    it('go with a child whose package carries all it uses', async () => {
      servedBy(15);
      for (const [steps, reason] of [
        [[greet], null],
        [[greet, { uses: 'project/missing' }], 'child_pipeline'],
      ] as const) {
        const built = await build([helper], {
          executionContext: 'personal',
          pipelinePackage: await packageWith(steps),
        });
        expect(built.ok ? null : built.reason).toBe(reason);
        if (built.ok)
          expect(built.launch.pipelineLaunch).toMatchObject({
            childWorkflows: 'owner',
            pipelinePackage: { digest: anyString },
          });
      }
    });

    async function runInDaemon(
      name: string,
      steps: Steps,
      bound?: string[],
    ): Promise<{
      readonly folder: string;
      readonly admitted: readonly unknown[];
      readonly state: ExecutionState;
      readonly resumed: () => Promise<ExecutionState>;
    }> {
      const folder = join(world.root, 'packaged-children', name);
      mkdirSync(folder, { recursive: true });
      const executionId = `packaged-child-${name}`;
      const admitted: unknown[] = [];
      const children = createOwnerChildren(
        {
          request: (body) => {
            if (body.action !== 'owner.pipeline.childWorkflow')
              return Promise.reject(new Error(`Unexpected ${body.action}`));
            const { ask } = WorkerPipelineChildWorkflowQuestionSchema.parse(
              body.question,
            );
            const answer: WorkerPipelineChildWorkflowAnswer =
              ask === 'parent'
                ? { ask, resource: randomUUID() }
                : ask === 'resolve'
                  ? { ask, child: null }
                  : ask === 'worktree'
                    ? unexpectedAsk(ask)
                    : { ask };
            return Promise.resolve({
              result: {
                status: 'owner',
                value: { kind: 'pipeline.childWorkflow', answer },
              },
            });
          },
        },
        { executionId, owner: 'personal' },
      );
      const { bundledActionsDir } = createElectronExecutionRuntime();
      const childRuntime: ExecutionRuntime = {
        executionsDir: join(folder, 'executions'),
        tempRootDir: join(folder, 'tmp'),
        bundledActionsDir,
        getProjectActionsDir: (repo) => join(repo, '.canopy/actions'),
        getProjectPipelinesDir: (repo) => join(repo, '.canopy/pipelines'),
        isModelBlockedByOrgPolicy: () => Promise.resolve(false),
        isOrgModelPolicyActive: () => Promise.resolve(false),
        ...children.ports,
        admitChildPipeline: (request) => {
          admitted.push([
            request.kind,
            request.packageOverlay?.resources.map(
              ({ resourceId }) => resourceId,
            ),
          ]);
          return children.admit(request, {
            runtime: childRuntime,
            repoPath: folder,
            env: {},
            options: {
              childPipelines: 'host',
              hostSteps: 'owner',
              modelSteps: 'claude_codex',
              sendInputs: 'owner',
              runtimeModels: 'owner',
              modelProviders: 'owner',
              modelTurns: 'owner',
            },
            modelsReady: false,
            codexReady: false,
          });
        },
      };
      const pipelinePackage = await packageWith(steps, bound);
      const handle = await pipelineExecutor.executePipeline(
        parsePipelineText(pipelinePackage.rawPipeline),
        {
          cwd: folder,
          pipelineId: 'with-a-child',
          executionId,
          runtime: childRuntime,
          pipelinePackage,
        },
      );
      return {
        folder,
        admitted,
        state: await handle.waitForCompletion(),
        resumed: async (): Promise<ExecutionState> =>
          (
            await pipelineExecutor.resumePipeline(executionId, {
              cwd: folder,
              runtime: childRuntime,
            })
          ).waitForCompletion(),
      };
    }

    it('run a child in the daemon only with what the package binds to its step, again when they go on', async () => {
      const mark = { id: 'mark', run: 'touch child-ran' };
      const ok = await runInDaemon('resumed', [
        greet,
        { id: 'hold', run: 'echo "CANOPY_PAUSE=true" >> "$CANOPY_OUTPUT"' },
        mark,
      ]);
      const has = (folder: string, name: string): boolean =>
        existsSync(join(folder, name));
      const bound = ['helper', 'greet'];
      expect(ok.state.status).toBe('paused');
      expect(has(ok.folder, 'greeted')).toBe(true);
      expect(has(ok.folder, 'child-ran')).toBe(false);
      expect((await ok.resumed()).status).toBe('success');
      expect(has(ok.folder, 'child-ran')).toBe(true);
      expect(ok.admitted).toEqual([
        ['start', bound],
        ['resume', bound],
      ]);
      const tell = {
        id: 'tell',
        uses: 'builtin/send-agent-message',
        with: { text: 'Hi' },
      };
      const withFile = {
        ...tell,
        with: { ...tell.with, attachments: '["a"]' },
      };
      for (const [name, steps, ran] of [
        ['unbound', [mark, greet], false],
        ['file-message', [mark, withFile], false],
        [
          'runtime-model',
          [mark, on('${{ steps.mark.outputs.model }}', agent, 'model')],
          false,
        ],
        ['model-provider', [mark, on('gpt-5.5', router, 'model')], false],
        ['model-turn', [mark, on(CURSOR, agent, 'model')], false],
        ['text-message', [mark, tell], true],
      ] as const) {
        const { folder, state } = await runInDaemon(name, steps, ['helper']);
        expect(state.status).toBe('failure');
        expect([name, has(folder, 'child-ran')]).toEqual([name, ran]);
        const error = state.jobs.run?.steps.invoke?.error ?? '';
        expect(
          error.includes("needs something this run wasn't started with"),
        ).toBe(!ran);
      }
    });
  });

  it.each([
    ['at once', bash],
    ['after it found the TypeScript runtime', tsx],
  ])(
    'runs the workflow where it was checked, even if its folder changes %s',
    async (_label, first) => {
      ownerPossible.mockReturnValue(false);
      const probe = action('probe', { using: 'python', main: 'probe.py' });
      const executionRuntime = createElectronExecutionRuntime();
      const options: LaunchOptions = {
        pipelineId: 'moved',
        cwd: world.worktreePath,
        scope: 'worktree',
        projectId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
        runtime: {
          ...executionRuntime,
          getProjectActionsDirCandidates: (): string[] => {
            queueMicrotask(() => {
              options.cwd = join(world.worktreePath, 'moved');
            });
            return [executionRuntime.getProjectActionsDir(world.worktreePath)];
          },
        },
      };
      const built = await daemonRoute.buildDaemonPipelineLaunch(
        parsePipelineText(workflow({ run: { steps: [first, probe] } })),
        options,
      );
      expect(options.cwd).not.toBe(world.worktreePath);
      expect(built).toMatchObject({
        ok: true,
        launch: { pipelineLaunch: { cwd: world.worktreePath } },
      });
    },
  );
});

describe('what a run in the daemon asks the app', () => {
  const ORGANIZATION = '11111111-1111-4111-8111-111111111111';
  const CONTEXT = `organization:${ORGANIZATION}`;
  const OWN = { projectId: 'own-project', worktreeId: 'own-task' };
  const AGENT = 'agent_model_reviewer';
  const personal = { kind: 'personal' } as const;
  const organization = {
    kind: 'organization',
    organizationId: ORGANIZATION,
  } as const;
  let gateway: jest.SpiedFunction<typeof modelGateway.checkModelGatewayRoute>;
  let agents: jest.SpiedFunction<
    typeof agentModelRuntime.resolveAgentModelRuntime
  >;

  beforeEach(() => {
    swap(
      jest
        .spyOn(workOwner, 'resolveBackgroundWorkOwner')
        .mockImplementation(({ projectId }) =>
          Promise.resolve(
            projectId === OWN.projectId ? personal : organization,
          ),
        ),
    );
    gateway = swap(
      jest
        .spyOn(modelGateway, 'checkModelGatewayRoute')
        .mockResolvedValue({ ok: true, orgRoute: false }),
    );
    agents = swap(
      jest
        .spyOn(agentModelRuntime, 'resolveAgentModelRuntime')
        .mockImplementation(({ model }) =>
          Promise.resolve({
            selectedModel: model,
            runtimeModel: 'haiku',
            providerType: 'claude',
            executionHarness: 'claude',
            agent: {
              id: model,
              name: 'Reviewer',
              baseModel: 'haiku',
              instructions: 'Review it.',
              pluginSelections: {
                collectionIds: [],
                skillRefs: [],
                pluginRefs: [],
              },
              createdAt: '2026-12-24T00:00:00.000Z',
              updatedAt: '2026-12-24T00:00:00.000Z',
            },
            systemPromptAppend: undefined,
            pluginSelections: undefined,
          }),
        ),
    );
  });

  function askingRun(remoteOwner = false): {
    readonly ports: ReturnType<typeof createDaemonPipelineOwnerPorts>;
    readonly asked: unknown[];
  } {
    const executionId = 'asking-run';
    const app = new PipelineOwnerRunContext({
      executionId,
      scope: (): PipelineOwnerRunScope => ({
        ...OWN,
        executionContext: CONTEXT,
        folder: world.worktreePath,
      }),
      secretValues: [],
    });
    const asked: unknown[] = [];
    const ports = createDaemonPipelineOwnerPorts(
      {
        request: (body, { deadlineMs, ...step }, signal) => {
          const request = WorkerPipelineHostRequestSchema.parse({
            ...step,
            requestId: `owner:${executionId}:${asked.length}`,
            deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
            request: body,
          });
          asked.push(request.request);
          return app.apply(request, signal);
        },
      },
      { executionId, owner: 'personal', ...OWN, remoteOwner },
    );
    return { ports, asked };
  }

  it('is whether its own project may use a model, passing a refusal on, and never from a cloud owner', async () => {
    const { ports, asked } = askingRun();
    const check = ports.checkNativeModelGatewayRoute;
    if (!check) throw new Error('No gateway check.');
    expect(await check('ollama:llama3', {})).toEqual({ ok: true });
    expect(asked).toEqual([
      { action: 'owner.model.gatewayRoute', modelId: 'ollama:llama3' },
    ]);
    expect(workOwner.resolveBackgroundWorkOwner).toHaveBeenLastCalledWith(
      OWN,
      CONTEXT,
    );
    expect(gateway).toHaveBeenLastCalledWith('ollama:llama3', personal);
    const refused = { ok: false, message: 'Another AI gateway.' } as const;
    gateway.mockResolvedValue(refused);
    expect(await check('ollama:llama3', {})).toEqual(refused);
    gateway.mockRejectedValue(new Error('No gateway settings.'));
    await expect(check('ollama:llama3', {})).rejects.toThrow(
      'The app could not answer this workflow step.',
    );
    expect(askingRun(true).ports.checkNativeModelGatewayRoute).toBeUndefined();
  });

  it('is an Agent of the project a message goes to, under the policy of that project, which a cloud owner is never told', async () => {
    const other = { projectId: 'other-project', executionContext: CONTEXT };
    const { ports } = askingRun();
    const find = ports.resolvePipelineAgentModelAlias;
    if (!find) throw new Error('No Agent lookup.');
    const lookedUp = (projectId: string, owner: object): void =>
      expect(agents).toHaveBeenLastCalledWith({
        model: AGENT,
        projectId,
        inheritDefaultFrom: { projectId },
        owner,
      });
    expect(await find(AGENT, other)).toMatchObject({
      agentId: AGENT,
      base: 'haiku',
    });
    lookedUp('other-project', organization);
    swap(
      jest
        .spyOn(modelPolicy, 'isModelBlockedByStoredPolicy')
        .mockImplementation((_model, owner) =>
          Promise.resolve(owner?.kind === 'organization'),
        ),
    );
    await expect(find(AGENT, other)).rejects.toThrow(
      'is blocked by your organization policy',
    );
    expect(
      await find(AGENT, { ...OWN, executionContext: CONTEXT }),
    ).toMatchObject({ agentId: AGENT });
    lookedUp(OWN.projectId, personal);

    const cloud = askingRun(true);
    await cloud.ports.resolvePipelineAgentModelAlias?.(AGENT, other);
    expect(cloud.asked).toEqual([
      { action: 'owner.model.agentAlias', agentId: AGENT },
    ]);
  });

  it("is what a child needs only once the child is admitted, under its parent's and its author's Bot limits", async () => {
    const executionId = 'asking-parent';
    const planUpdates: object[] = [];
    const childId = randomUUID();
    const authorBot = 'bot_01arz3ndektsv4rrffq69g5fav';
    const chat = { ...OWN, chatId: 'author-chat' };
    const place = {
      projectId: GOLDEN_WORKSPACE_ID,
      worktreeId: GOLDEN_WORKTREE_ID,
      executionContext: 'personal',
      folder: world.worktreePath,
    };
    const runtime = Object.assign(createElectronExecutionRuntime(), {
      assertChildPipelineStart: (id: string) =>
        id === 'held-child'
          ? Promise.reject(new Error('This workflow is held.'))
          : Promise.resolve(),
      assertChildPipelineStartNow: () => undefined,
      pipelineOwnership: {
        authorizeTarget: () => Promise.resolve(),
        readAgentAuthor: () => ({
          chat,
          recordedAt: '2026-12-24T00:00:00.000Z',
          botModeOrigins: unionStoredBotModeOrigins([authorBot]),
        }),
      },
    });
    const app = new PipelineOwnerRunContext(
      {
        executionId,
        scope: (): PipelineOwnerRunScope => place,
        secretValues: [],
      },
      undefined,
      {
        createTrackedPlan: (): Promise<{ id: string }> =>
          Promise.resolve({ id: 'plan-of-the-parent' }),
        updateTrackedPlan: (update): Promise<null> => {
          planUpdates.push(update);
          return Promise.resolve(null);
        },
      },
      new PipelineOwnerChildren(executionId, () => Promise.resolve(runtime)),
    );
    cleanups.push(
      pipelineOwner.expectDaemonPipelineHostSteps(executionId, {
        executionsDir,
        hostSteps: {
          context: {
            pipelineId: 'with-a-child',
            executionContext: 'personal',
            botModeOrigins: unionStoredBotModeOrigins(['app_advisor']),
          },
          actions: { run: () => Promise.reject(new Error('No host step.')) },
        },
      }),
    );
    const ask = async (
      request: Parameters<typeof app.apply>[0]['request'],
      childExecutionId: string | null = null,
    ): Promise<unknown> =>
      (
        await app.apply(
          {
            requestId: `owner:${randomUUID()}`,
            executionId,
            jobId: 'run',
            stepId: 'invoke',
            childExecutionId,
            attempt: 0,
            iteration: 1,
            owner: 'personal',
            deadlineAt: new Date(Date.now() + 60_000).toISOString(),
            request,
          },
          new AbortController().signal,
        )
      ).result;
    const own = (): Promise<unknown> =>
      ask(
        {
          action: 'owner.model.release',
          routeSessionId: `pipeline:${childId}:run:ask:0`,
        },
        childId,
      );
    const begin = (pipelineId: string): Promise<unknown> =>
      ask({
        action: 'owner.pipeline.childWorkflow',
        question: {
          ask: 'start',
          childExecutionId: childId,
          pipelineId,
          locator: { type: 'stored', source: 'user', value: pipelineId },
          document: child([commit]),
        },
      });
    expect(await own()).toMatchObject({ status: 'failure' });
    expect(await begin('held-child')).toMatchObject({
      status: 'failure',
      message: 'This workflow is held.',
    });
    expect(await own()).toMatchObject({ status: 'failure' });
    expect(await begin('saved-child')).toMatchObject({ status: 'owner' });
    expect(await own()).toMatchObject({ status: 'owner' });
    await ask({ action: 'owner.plan.create', content: '# Plan\n' });
    expect(
      await ask(
        {
          action: 'owner.plan.update',
          planId: 'plan-of-the-parent',
          approve: true,
        },
        childId,
      ),
    ).toMatchObject({ status: 'owner', value: { kind: 'plan.update' } });
    expect(planUpdates).toEqual([
      {
        projectId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
        planId: 'plan-of-the-parent',
        linkedExecutionId: executionId,
      },
    ]);
    expect(pipelineOwner.daemonPipelineHostStepsContext(childId)).toMatchObject(
      {
        pipelineId: 'saved-child',
        agentOrigin: chat,
        botModeOrigins: ['app_advisor', authorBot],
      },
    );
    expect(await hasDaemonCommitHooksPending(executionsDir, childId)).toBe(
      true,
    );
    await app.close(null);
    expect(
      pipelineOwner.daemonPipelineHostStepsContext(childId),
    ).toBeUndefined();
  });

  it("is about a child in another worktree with that worktree's project, task and folder, and nothing for one the project hides", async () => {
    const executionId = 'parent-elsewhere';
    const folder = join(realpathSync(world.root), 'other-task');
    const other = { workspaceId: 'other-project', worktreeId: 'other-task' };
    const authorizeTarget = jest.fn(() => Promise.resolve());
    const target = {
      scope: 'worktree' as const,
      workspace_id: other.workspaceId,
      worktree_id: other.worktreeId,
      path: folder,
      created: false,
    };
    const children = new PipelineOwnerChildren(executionId, () =>
      Promise.resolve(
        Object.assign(createElectronExecutionRuntime(), {
          assertChildPipelineStart: () => Promise.resolve(),
          assertChildPipelineStartNow: () => undefined,
          resolvePipelineContextResource: () => Promise.resolve(undefined),
          pipelineOwnership: {
            authorizeTarget,
            readAgentAuthor: () => undefined,
          },
          resolvePipelineTarget: () =>
            Promise.resolve({
              cwd: folder,
              scope: 'worktree' as const,
              target,
              projectId: other.workspaceId,
              worktreeId: other.worktreeId,
              repoPath: folder,
            }),
        }),
      ),
    );
    cleanups.push(
      pipelineOwner.expectDaemonPipelineHostSteps(executionId, {
        executionsDir,
        hostSteps: {
          context: { pipelineId: 'with-a-child', executionContext: 'personal' },
          actions: { run: () => Promise.reject(new Error('No host step.')) },
        },
      }),
    );
    type Question = Parameters<typeof children.answer>[0];
    const ask = (question: Question): Promise<unknown> =>
      children.answer(
        question,
        { childExecutionId: null },
        {
          projectId: GOLDEN_WORKSPACE_ID,
          worktreeId: GOLDEN_WORKTREE_ID,
          executionContext: 'personal',
          folder: world.worktreePath,
        },
      );
    const elsewhere = { scope: 'worktree', ...other, cwd: folder } as const;
    const begin = async (
      place: Extract<Question, { ask: 'start' }>['place'],
    ): Promise<string> => {
      const childExecutionId = randomUUID();
      await ask({
        ask: 'start',
        childExecutionId,
        pipelineId: 'inline-pipeline',
        document: child([bash]),
        place,
      });
      return childExecutionId;
    };
    expect(await ask({ ask: 'worktree', ...other })).toMatchObject({
      answer: { worktreeId: other.worktreeId, path: folder },
    });
    const moved = await begin(elsewhere);
    expect(children.scopeOf(moved)).toMatchObject({
      projectId: other.workspaceId,
      worktreeId: other.worktreeId,
      folder,
    });
    const packages = join(world.worktreePath, 'packages');
    expect(
      children.scopeOf(
        await begin({
          scope: 'directory',
          workspaceId: null,
          worktreeId: null,
          cwd: packages,
        }),
      ),
    ).toMatchObject({
      projectId: undefined,
      worktreeId: undefined,
      folder: packages,
    });
    authorizeTarget.mockRejectedValue(new Error('No such project here.'));
    await expect(begin(elsewhere)).rejects.toThrow('No such project here.');
    children.close();
    expect(children.scopeOf(moved)).toBeUndefined();
  });

  it('is to report a failed commit inside an action, once and only for a folder of the run, while the app reports one of its own steps itself', async () => {
    const fired = swap(
      jest
        .spyOn(precommitHook, 'triggerWorktreePrecommitFailureHook')
        .mockResolvedValue(undefined),
    );
    const executionId = 'asking-commit';
    const app = new PipelineOwnerRunContext({
      executionId,
      scope: (): PipelineOwnerRunScope => ({
        projectId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
        folder: world.worktreePath,
      }),
      secretValues: [],
      executionsDir,
    });
    const requests: WorkerPipelineHostRequest['request'][] = [];
    const report = createDaemonPrecommitReporter(
      {
        request: (body, step) => {
          requests.push(body);
          return applyTo(app, body, {
            ...withoutDeadline(step),
            requestId: 'owner:commit',
          });
        },
      },
      { executionId, owner: 'personal', nested: true },
    );
    const step = normalizePipeline(
      parsePipelineText(workflow({ run: { steps: [commit] } })),
    ).jobs.run?.steps[0];
    if (!step) throw new Error('No commit step.');
    const failed = {
      status: 'failed',
      failurePhase: 'commit',
      repoName: 'app',
      repoPath: world.worktreePath,
      commitMessage: 'Change',
      error: 'failed',
      precommitFailureError: 'lint failed',
    };
    const at = async (depth: number, result: object): Promise<void> => {
      await report({
        step,
        depth,
        jobId: 'run',
        executionId,
        outputs: { results_json: JSON.stringify([result]) },
      });
    };
    await at(0, failed);
    await at(1, { ...failed, failurePhase: 'other' });
    expect(requests).toEqual([]);
    await at(1, failed);
    await at(1, failed);
    expect(fired).toHaveBeenCalledTimes(1);
    expect(fired).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
        error: 'lint failed',
        commitMessage: 'Change',
      }),
    );
    const [body] = requests;
    if (body?.action !== 'owner.precommit.failure')
      throw new Error('Nothing was reported.');
    const top = { ...body };
    Reflect.deleteProperty(top, 'nested');
    for (const [request, answer] of [
      [top, { value: { recorded: false } }],
      [
        {
          ...body,
          repositories: body.repositories.map((repository) => ({
            ...repository,
            repoPath: world.root,
          })),
        },
        { status: 'failure' },
      ],
    ] as const)
      expect(
        (await applyTo(app, request, { executionId })).result,
      ).toMatchObject(answer);
    expect(fired).toHaveBeenCalledTimes(1);
    await app.close(null);
  });

  it('is which plugins of Claude stay off because their marketplace gives them a module, never the hooks themselves', async () => {
    swap(
      jest.spyOn(getFeatureFlagService(), 'isEnabled').mockReturnValue(true),
    );
    const config = join(world.worktreePath, 'claude-config');
    cleanups.push(() => rmSync(config, { recursive: true }));
    const market = join(config, 'plugins', 'market');
    const hooks = {
      plain: undefined,
      ordinary: {
        SessionStart: [{ hooks: [{ type: 'command', command: 'true' }] }],
      },
      module: { modules: ['./mod.js'] },
    };
    const names = Object.keys(hooks);
    const folderOf = (name: string): string => join(config, 'installed', name);
    const byName = (value: (name: string) => unknown): object =>
      Object.fromEntries(names.map((name) => [`${name}@market`, value(name)]));
    for (const [file, content] of [
      ...names.map(
        (name) =>
          [
            join(folderOf(name), '.claude-plugin', 'plugin.json'),
            { name },
          ] as const,
      ),
      [join(config, 'settings.json'), { enabledPlugins: byName(() => true) }],
      [
        join(config, 'plugins', 'installed_plugins.json'),
        {
          version: 2,
          plugins: byName((name) => [
            { scope: 'user', installPath: folderOf(name) },
          ]),
        },
      ],
      [
        join(config, 'plugins', 'known_marketplaces.json'),
        {
          market: {
            source: { source: 'github', repo: 'a/b' },
            installLocation: market,
          },
        },
      ],
      [
        join(market, '.claude-plugin', 'marketplace.json'),
        {
          name: 'market',
          plugins: Object.entries(hooks).map(([name, each]) => ({
            name,
            source: `./${name}`,
            ...(each && { hooks: each }),
          })),
        },
      ],
    ] as const) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(content));
    }
    const app = new PipelineOwnerRunContext({
      executionId: 'asking-mods',
      scope: (): PipelineOwnerRunScope => ({
        projectId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
        folder: world.worktreePath,
      }),
      secretValues: [],
      executionsDir,
    });
    const { result } = await applyTo(
      app,
      {
        action: 'owner.claude.modAdmission',
        cwd: world.worktreePath,
        settingSources: ['user'],
        claudeConfigDir: config,
      },
      { executionId: 'asking-mods' },
    );
    await app.close(null);
    expect(result).toMatchObject({
      value: {
        context: {
          ambientPlugins: [
            { pluginId: 'module@market', installPath: null },
            { pluginId: 'ordinary@market', installPath: folderOf('ordinary') },
            { pluginId: 'plain@market', installPath: folderOf('plain') },
          ],
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain('entryHooks');
  });
});

describe('a model turn the app runs for a run in the daemon', () => {
  const TOKEN = 'line one "quoted"\nturn-secret-4711';
  const LOOKALIKE = '{"secret":"TOKEN"} ${{ secrets.TOKEN }}';
  const model = 'cursor-default';
  const appTurn = (stepId: string, stepIndex: number): object => ({
    jobId: 'ship',
    stepIndex,
    stepId,
    action: 'agent-prompt',
    model,
  });
  type Context = ConstructorParameters<typeof PipelineOwnerRunContext>[0];

  function turnWorld(
    runTurn: (turn: Turn) => Promise<TurnResult> = () =>
      Promise.resolve(answered('ok')),
    secretEnv: Readonly<Record<string, string>> = { TOKEN },
  ): {
    readonly raised: WorkerPipelineHostRequest[];
    readonly turns: Turn[];
    readonly ask: (change?: Partial<Turn>) => Promise<TurnResult>;
    readonly apply: (
      request: WorkerPipelineHostRequest,
    ) => Promise<WorkerPipelineHostResult>;
    readonly startOf: () => WorkerPipelineHostRequest & {
      readonly request: { readonly action: 'owner.turn.start' };
    };
    readonly restartApp: () => void;
  } {
    const executionId = randomUUID();
    const raised: WorkerPipelineHostRequest[] = [];
    const turns: Turn[] = [];
    const took = (turn: Turn): Promise<TurnResult> => {
      turns.push(turn);
      return runTurn(turn);
    };
    const open = (): PipelineOwnerRunContext =>
      new PipelineOwnerRunContext(
        partial<Context>({
          executionId,
          scope: () => ({ folder: world.worktreePath }),
          secretValues: Object.values(secretEnv),
          appTurns: {
            runtime: {
              executionsDir,
              cursorPromptRunner: { runCursorPrompt: took },
              opencodePromptRunner: { runOpenCodePrompt: took },
            },
            turns: [appTurn('ask', 0)],
            secretEnv,
          },
        }),
      );
    let context = open();
    const client = createPipelineOwnerClient({
      raise: (request): void => {
        const sent = WorkerPipelineHostRequestSchema.parse(
          JSON.parse(JSON.stringify(request)),
        );
        raised.push(sent);
        void context
          .apply(sent, new AbortController().signal)
          .then((settlement) =>
            client.settle(sent.requestId, { kind: 'owner', settlement }),
          );
      },
      withdraw: () => undefined,
    });
    const { cursorPromptRunner } = createDaemonPipelineOwnerPorts(client, {
      executionId,
      owner: 'personal',
      modelTurns: true,
    });
    if (!cursorPromptRunner) throw new Error('The daemon has no runner.');
    return {
      raised,
      turns,
      ask: (change) =>
        cursorPromptRunner.runCursorPrompt({
          cwd: world.worktreePath,
          prompt: 'Go',
          environment: secretEnv,
          secretEnv,
          model,
          totalTimeoutMs: 60_000,
          permissionPreset: 'read_only',
          executionsDir,
          executionId,
          jobId: 'ship',
          stepId: 'ask',
          attempt: 1,
          ...change,
        }),
      apply: (request) =>
        context
          .apply(request, new AbortController().signal)
          .then(({ result }) => result),
      startOf: () => {
        for (const sent of raised) {
          const { request } = sent;
          if (request.action === 'owner.turn.start')
            return { ...sent, request };
        }
        throw new Error('No turn was started.');
      },
      restartApp: () => {
        context = open();
      },
    };
  }

  it('is told its secrets by name, a token of one Jira site too, gets them back whole, and shows none of them', async () => {
    const email = 'ada@example.test';
    const sites = ['acme', 'beta'].map((site) => ({
      email,
      linkHost: null,
      site: `${site}.atlassian.net`,
      token: `mock-jira-token-${site}-4711`,
    }));
    const [site] = sites;
    const basic = Buffer.from(`${email}:${site?.token}`).toString('base64');
    const secretEnv = { TOKEN, JIRA: encodeJiraConnections(sites) };
    const inJson = JSON.stringify(TOKEN).slice(1, -1);
    const said = `saw ${TOKEN} and ${site?.token} and ${basic}`;
    const app = turnWorld((request) => {
      const line = JSON.stringify({ type: 'text', text: said });
      request.onTranscriptLine?.(line);
      return Promise.resolve(answered(said, `${line}\ntail\n`));
    }, secretEnv);
    const lines: string[] = [];
    const asked = {
      prompt: `Use ${TOKEN}, then ${inJson}, ${site?.token} or Basic ${basic}, not JIRA#1 or ${LOOKALIKE}`,
      environment: {
        PLAIN: LOOKALIKE,
        URL: `https://${TOKEN}@host`,
        ...secretEnv,
      },
    };
    const result = await app.ask({
      ...asked,
      onTranscriptLine: (line) => {
        lines.push(line);
      },
    });
    expect(app.turns).toMatchObject([asked]);
    expect(lines).toHaveLength(1);
    expect(result).toMatchObject({
      status: 'success',
      sessionId: 'session-1',
      transcript: `${lines[0]}\ntail\n`,
    });
    const shown = JSON.stringify([app.raised, lines, result]);
    for (const hidden of [
      'turn-secret-4711',
      basic,
      ...sites.map(({ token }) => token),
    ])
      expect(shown).not.toContain(hidden);
  });

  it('runs once, found again when it is repeated and never started again by a restarted app, and stops with its step or before it began', async () => {
    const step = new AbortController();
    const { ask, apply, startOf, restartApp, turns } = turnWorld(
      (request) =>
        new Promise((resolve) => {
          request.signal?.addEventListener('abort', () =>
            resolve({
              status: 'cancelled',
              transcript: '',
              failure: {
                version: 1,
                provider: 'cursor',
                agent_harness: 'cursor',
                session_id: 'session-1',
                had_agent_activity: true,
                message: 'stopped in the app',
              },
            }),
          );
          step.abort();
        }),
    );
    expect(await ask({ signal: step.signal })).toMatchObject({
      status: 'cancelled',
      failure: { session_id: 'session-1', message: 'stopped in the app' },
    });
    const began = startOf();
    const turnId = randomUUID();
    await apply({ ...began, request: { action: 'owner.turn.stop', turnId } });
    expect(
      await apply({ ...began, request: { ...began.request, turnId } }),
    ).toMatchObject({
      value: { refusal: textWith('stopped before it began') },
    });
    expect(await apply(began)).toMatchObject({
      value: { kind: 'turn.start', refusal: null },
    });
    restartApp();
    expect(await apply(began)).toMatchObject({
      value: { refusal: textWith('was not started again') },
    });
    expect(turns).toHaveLength(1);
  });

  it('is refused for a step, model, folder, secret or Ledger attempt its launch does not hold', async () => {
    swap(
      jest
        .spyOn(ledgerTools, 'openLedgerPipelineAgentTools')
        .mockResolvedValue(
          partial({ systemPrompt: () => 'Ledger', dispose: () => undefined }),
        ),
    );
    const { ask, apply, startOf, turns } = turnWorld();
    expect(await ask({ stepId: 'ask/leaf' })).toMatchObject({
      status: 'success',
    });
    expect(await ask({ stepId: 'inner/leaf' })).toMatchObject({
      status: 'failure',
    });
    await ask();
    const began = startOf();
    const { request } = began;
    const attemptOf = async (
      stepId: string,
      physicalJobId = 'ship',
    ): Promise<string> => {
      const opened = await apply({
        ...began,
        jobId: physicalJobId,
        stepId,
        request: {
          action: 'owner.ledger.open',
          physicalJobId,
          logicalJobId: 'ship',
          jobName: 'ship',
          stepId,
          stepName: stepId,
          attempt: 1,
          iteration: 1,
          harness: 'opencode',
          permissionPreset: 'read_only',
        },
      });
      if (
        opened.status !== 'owner' ||
        opened.value.kind !== 'ledger.open' ||
        opened.value.attempt === null
      )
        throw new Error('No Ledger attempt was opened.');
      return opened.value.attempt.attemptKey;
    };
    const started = (
      change: object,
      step: object = { stepId: 'ask' },
    ): Promise<WorkerPipelineHostResult> =>
      apply({
        ...began,
        ...step,
        request: { ...request, ...change, turnId: randomUUID() },
      });
    const before = turns.length;
    for (const [change, step] of [
      [{}, { jobId: 'other' }],
      [{}, { stepId: 'other' }],
      [{ model: 'cursor-other' }],
      [{ cwd: world.root }],
      [{ policyRoot: world.root }],
      [{ secretNames: ['OTHER'] }],
      [{ prompt: [{ secret: 'OTHER' }] }],
      [{ ledgerAttemptKey: 'not-open' }],
      [{ harness: 'opencode', ledgerAttemptKey: await attemptOf('other') }],
      [
        {
          harness: 'opencode',
          ledgerAttemptKey: await attemptOf('ask', 'other'),
        },
      ],
    ])
      expect([change, step, await started(change ?? {}, step)]).toMatchObject([
        {},
        step === undefined ? undefined : {},
        { value: { kind: 'turn.start', refusal: anyString } },
      ]);
    expect(await started({}, { childExecutionId: 'child' })).toMatchObject({
      status: 'failure',
    });
    expect(turns).toHaveLength(before);
    const own = await attemptOf('ask');
    expect(
      await started({ harness: 'opencode', ledgerAttemptKey: own }),
    ).toMatchObject({ value: { kind: 'turn.start', refusal: null } });
    expect(turns.at(-1)).toMatchObject({ ledgerAttemptKey: own });
  });

  it('is read in order when its output is longer than one read, a record split across two reads included', async () => {
    const sent = Array.from({ length: 6 }, (_, index) =>
      JSON.stringify({ index, text: String(index).repeat(100_000) }),
    );
    let length = 0;
    const ends = sent.map(
      (line) => (length += encodeAppTurnRecord({ line }).length),
    );
    expect(length).toBeGreaterThan(2 * WORKER_PIPELINE_TURN_READ_MAX_CHARS);
    expect(ends).not.toContain(WORKER_PIPELINE_TURN_READ_MAX_CHARS);
    const transcript = `${sent.join('\n')}\ntail\n`;
    const { ask, raised } = turnWorld((request) => {
      for (const line of sent) request.onTranscriptLine?.(line);
      return Promise.resolve(answered('done', transcript));
    });
    const lines: string[] = [];
    const result = await ask({
      onTranscriptLine: (line) => {
        lines.push(line);
      },
    });
    expect(
      raised
        .flatMap(({ request }) =>
          request.action === 'owner.turn.read' ? [request.offset] : [],
        )
        .slice(0, 3),
    ).toEqual([0, 1, 2].map((at) => at * WORKER_PIPELINE_TURN_READ_MAX_CHARS));
    expect(lines.join('\n') === sent.join('\n')).toBe(true);
    expect(result).toMatchObject({ status: 'success', rawText: 'done' });
    expect(result.transcript === transcript).toBe(true);
  });

  it('waits for the pause when the app is gone, and is never started twice', async () => {
    const run = new AbortController();
    const begun: string[] = [];
    let reads = 0;
    const gone = (): Promise<never> =>
      Promise.reject(new Error(PIPELINE_OWNER_NOT_ANSWERING));
    const { cursorPromptRunner } = createAppTurnRunners(
      {
        preflight: gone,
        start: ({ turnId }) => {
          begun.push(turnId);
          return Promise.resolve(null);
        },
        read: () => {
          reads += 1;
          if (reads === 3) run.abort();
          return gone();
        },
        stop: gone,
      },
      { executionId: 'app-gone', signal: run.signal },
      { stopDrainMs: 50, lostAppMs: 5_000, retryMs: 1 },
    );
    expect(
      await cursorPromptRunner?.runCursorPrompt({
        cwd: world.worktreePath,
        prompt: 'Go',
        environment: {},
        model,
        totalTimeoutMs: 60_000,
        permissionPreset: 'read_only',
        executionsDir,
        executionId: 'app-gone',
        jobId: 'ship',
        stepId: 'ask',
        attempt: 1,
      }),
    ).toMatchObject({ status: 'cancelled' });
    expect(begun).toHaveLength(1);
  });

  describe('while an earlier agent of its job still works', () => {
    interface Asked {
      readonly turnId: string;
      readonly started: Promise<string | null>;
    }
    function held(waitMs?: number): {
      readonly open: () => PipelineOwnerTurns;
      readonly ask: (
        turns: PipelineOwnerTurns,
        change?: {
          readonly attempt?: number;
          readonly childId?: string;
          readonly jobId?: string;
          readonly stepId?: string;
        },
        turnId?: string,
      ) => Asked;
      readonly claimed: (asked: Asked) => boolean;
      readonly called: Turn[];
      readonly stopped: () => (boolean | undefined)[];
      readonly end: (() => void)[];
    } {
      const executionId = randomUUID();
      const called: Turn[] = [];
      const end: (() => void)[] = [];
      const runCursorPrompt = (turn: Turn): Promise<TurnResult> => {
        called.push(turn);
        return new Promise((resolve) => {
          end.push(() => resolve(answered('ok')));
        });
      };
      return {
        called,
        end,
        stopped: () => called.map(({ signal }) => signal?.aborted),
        open: () =>
          new PipelineOwnerTurns(
            executionId,
            partial({
              runtime: {
                executionsDir,
                cursorPromptRunner: { runCursorPrompt },
              },
              turns: ['ask', 'review'].map(appTurn),
              secretEnv: {},
            }),
            waitMs,
          ),
        ask: (
          turns,
          { attempt = 1, childId, jobId = 'ship', stepId = 'ask' } = {},
          turnId = randomUUID(),
        ) => ({
          turnId,
          started: turns.start(
            {
              action: 'owner.turn.start',
              turnId,
              harness: 'cursor',
              model,
              cwd: world.worktreePath,
              prompt: ['Go'],
              environment: [],
              secretNames: [],
              totalTimeoutMs: 60_000,
              budgetStartedAt: 1,
              permissionPreset: 'read_only',
              ...(childId !== undefined && { childId }),
            },
            { jobId, stepId, attempt },
            {},
            () => Promise.resolve(null),
          ),
        }),
        claimed: ({ turnId }) =>
          existsSync(
            join(
              executionsDir,
              executionId,
              'host',
              'model-turns',
              `${turnId}.json`,
            ),
          ),
      };
    }

    it.each([
      ['a retry of its step', {}, { attempt: 2 }, { childId: 'other' }],
      [
        'the next step of its matrix job',
        { jobId: createMatrixPhysicalJobId('ship', 0), stepId: 'review' },
        { jobId: createMatrixPhysicalJobId('ship', 0), attempt: 2 },
        { jobId: createMatrixPhysicalJobId('ship', 1) },
      ],
    ])(
      'waits, as %s, until that agent was stopped and has ended, and holds up no other work',
      async (_as, first, next, beside) => {
        const { open, ask, claimed, called, stopped, end } = held();
        const turns = open();
        expect(await ask(turns, first).started).toBeNull();
        const waiting = ask(turns, next);
        expect(stopped()).toEqual([true]);
        expect(await ask(turns, beside).started).toBeNull();
        expect(called).toHaveLength(2);
        expect(called[1]).toMatchObject(beside);
        expect(claimed(waiting)).toBe(false);
        expect(ask(turns, next, waiting.turnId).started).toBe(waiting.started);
        end[0]?.();
        expect(await waiting.started).toBeNull();
        expect(called[2]).toMatchObject(next);
        expect(claimed(waiting)).toBe(true);
        expect(stopped()).toEqual([true, false, false]);
        for (const each of end) each();
        await turns.close();
      },
    );

    it('waits for the agent of an attachment that is closing when the run is attached again', async () => {
      const { open, ask, claimed, called, end } = held();
      const before = open();
      expect(await ask(before).started).toBeNull();
      const closed = before.close();
      const after = open();
      const resumed = ask(after, { attempt: 2 });
      expect(await ask(after, { childId: 'other' }).started).toBeNull();
      expect(called).toHaveLength(2);
      expect(claimed(resumed)).toBe(false);
      end[0]?.();
      await closed;
      expect(await resumed.started).toBeNull();
      expect(called).toHaveLength(3);
      for (const each of end) each();
      await after.close();
    });

    it('is refused when that agent never stops, before the daemon gives up, and when it is stopped or the run closed meanwhile', async () => {
      expect(PIPELINE_OWNER_EARLIER_TURN_WAIT_MS).toBeLessThan(
        PIPELINE_OWNER_DEADLINE_MS.short,
      );
      const { open, ask, claimed, called, end } = held(1_000);
      const turns = open();
      const together = [ask(turns), ask(turns, { attempt: 2 })] as const;
      turns.stop(together[0].turnId);
      expect(await together[0].started).toContain('stopped before it began');
      expect(await together[1].started).toBeNull();
      expect(called.map(({ attempt }) => attempt)).toEqual([2]);
      const late = ask(turns, { attempt: 3 });
      expect(await late.started).toContain(
        'An earlier model turn of this job has not stopped yet',
      );
      const waiting = ask(turns, { attempt: 4 });
      turns.stop(waiting.turnId);
      expect(await waiting.started).toContain('stopped before it began');
      const closing = ask(turns, { attempt: 5 });
      const closed = turns.close();
      expect(await closing.started).toContain('stopped before it began');
      expect([late, waiting, closing].map(claimed)).toEqual([
        false,
        false,
        false,
      ]);
      expect(called).toHaveLength(1);
      end[0]?.();
      await closed;
    });
  });

  it('on a Google model ends when it is stopped only after the commands its agent started are gone', async () => {
    type Host = Parameters<typeof runAntigravityPipelinePrompt>[1];
    const step = new AbortController();
    const order: string[] = [];
    const asked = Promise.withResolvers<void>();
    const reaped = Promise.withResolvers<'reaped'>();
    const settled = runAntigravityPipelinePrompt(
      {
        cwd: world.worktreePath,
        prompt: 'Go',
        environment: {},
        model: toAntigravityModelId('gemini-2.5-pro'),
        totalTimeoutMs: 60_000,
        permissionPreset: 'read_only',
        executionsDir,
        executionId: randomUUID(),
        jobId: 'ship',
        stepId: 'ask',
        attempt: 1,
        signal: step.signal,
      },
      partial<Host>({
        assertEnabled: () => undefined,
        authorize: () => Promise.resolve('deny'),
        open: () =>
          Promise.resolve({
            client: {
              newSession: () => {
                step.abort();
                return new Promise(() => undefined);
              },
            },
            close: () => {
              order.push('agent exited');
              return Promise.resolve();
            },
            descendantCleanup: () => {
              asked.resolve();
              return reaped.promise;
            },
          }),
        dispose: () => order.push('released'),
      }),
    );
    await Promise.race([asked.promise, settled]);
    order.push('commands gone');
    reaped.resolve('reaped');
    expect(await settled).toMatchObject({ status: 'cancelled' });
    expect(order).toEqual(['agent exited', 'commands gone', 'released']);
  });
});

describe('a Claude step in the daemon while Claude terminal workers are off', () => {
  const PAT = 'fake-pat-for-strict-0123456789';
  const TERMINAL_SECRET = 'fake-terminal-secret-for-strict-98765';
  const ADMIT = 'owner.claude.displacedLaunch.admit';
  const SECRETS = 'owner.claude.displacedLaunch.secrets';
  const ADMITTED = 'claude.displacedLaunch.admit';
  type OwnerClient = ReturnType<typeof createPipelineOwnerClient>;
  const refusal = (reason: string): object => ({
    status: 'owner',
    value: { kind: ADMITTED, outcome: { kind: 'refused', reason } },
  });

  async function strictStep(app: 'admits' | 'refuses' | 'predates'): Promise<{
    readonly step: ExecutionState['jobs'][string]['steps'][string] | undefined;
    readonly shown: string;
    readonly asked: readonly string[];
    readonly started: boolean;
  }> {
    const executionId = `strict-step-${app}`;
    const folder = join(world.root, executionId);
    const dir = join(folder, 'actions', 'agent-prompt');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'action.yml'),
      JSON.stringify({
        name: 'Agent Prompt',
        inputs: { prompt: {}, permission_preset: {} },
        runs: { using: 'node', main: 'index.js' },
      }),
    );
    writeFileSync(
      join(dir, 'index.js'),
      `const fs = require('node:fs');
const { env } = process;
const strict = Object.keys(env).some((key) => key.endsWith('PIPELINE_CLAUDE_STRICT_MCP') && env[key] === '1');
fs.writeFileSync('started', '');
console.log('token ' + env.GH_TOKEN + ' registry ' + env.REGISTRY_TOKEN);
fs.appendFileSync(env.PIPELINE_OUTPUT, 'strict=' + strict + '\\nlengths=' + env.GH_TOKEN.length + ',' + env.REGISTRY_TOKEN.length + '\\nworkflow=' + (env.WORKFLOW_ONLY ?? '-') + '\\n');
`,
    );
    const asked: string[] = [];
    const { broker } = createPipelineOwnerChannel();
    const unsubscribe = broker.subscribe(
      (item) => {
        if (isWorkerPipelineHostWithdrawal(item)) return;
        const { requestId } = item;
        asked.push(item.request.action);
        if (item.request.action === SECRETS)
          broker.respond(
            executionId,
            requestId,
            {
              status: 'owner',
              value: { kind: 'claude.displacedLaunch.secrets' },
            },
            { requestId, env: { GH_TOKEN: PAT } },
          );
        else if (app === 'admits')
          broker.respond(
            executionId,
            requestId,
            {
              status: 'owner',
              value: {
                kind: ADMITTED,
                outcome: {
                  kind: 'admitted',
                  launchKey: 'launch-1',
                  localMemoryEnabled: false,
                  agentActions: false,
                },
              },
            },
            {
              requestId,
              displacedLaunch: {
                env: {
                  PATH: process.env.PATH ?? '',
                  REGISTRY_TOKEN: TERMINAL_SECRET,
                },
                terminalSecretValues: [TERMINAL_SECRET],
              },
            },
          );
        else
          broker.respond(executionId, requestId, {
            status: 'owner',
            value: {
              kind: ADMITTED,
              outcome: { kind: 'refused', reason: 'host_approval_unavailable' },
            },
          });
      },
      app === 'predates'
        ? {}
        : {
            serves: Object.entries(WORKER_PIPELINE_OWNER_SERVED_REVISIONS).map(
              ([kind, revision]) => ({ kind, revision }),
            ),
          },
    );
    const failures: unknown[] = [];
    const client: OwnerClient = createPipelineOwnerClient({
      raise: (request) => {
        void broker.raiseOwner(request, new AbortController().signal).then(
          (settlement) =>
            client.settle(request.requestId, { kind: 'owner', settlement }),
          (error: unknown): void => {
            failures.push(error);
            client.settle(request.requestId, { kind: 'unavailable' });
          },
        );
      },
      withdraw: () => undefined,
    });
    cleanups.push(() => {
      unsubscribe();
      client.close();
    });
    const { admitDisplacedClaudeLaunch } = createDaemonPipelineOwnerPorts(
      client,
      { executionId, owner: 'personal' },
    );
    const output: string[] = [];
    const handle = await pipelineExecutor.executePipeline(
      parsePipelineText(
        workflow({
          run: {
            steps: [
              {
                ...agent,
                with: { prompt: 'hi', permission_preset: 'dangerous_all' },
              },
            ],
          },
        }),
      ),
      {
        cwd: folder,
        pipelineId: 'strict',
        executionId,
        env: { WORKFLOW_ONLY: 'workflow' },
        claudeWorkerStrictMcp: true,
        onStepOutput: ({ data }) => {
          output.push(data);
        },
        runtime: {
          executionsDir: join(folder, 'executions'),
          tempRootDir: join(folder, 'tmp'),
          bundledActionsDir: join(folder, 'actions'),
          nodeProcess: { command: process.execPath },
          getProjectActionsDir: (repo) => join(repo, '.canopy/actions'),
          getProjectPipelinesDir: (repo) => join(repo, '.canopy/pipelines'),
          isModelBlockedByOrgPolicy: () => Promise.resolve(false),
          isOrgModelPolicyActive: () => Promise.resolve(false),
          admitDisplacedClaudeLaunch,
        },
      },
    );
    const state = await handle.waitForCompletion();
    expect(failures).toEqual(
      app === 'predates'
        ? [
            expect.objectContaining({
              name: 'PipelineHostUnavailableError',
              message: 'No core is settling host requests.',
            }),
          ]
        : [],
    );
    const step = state.jobs.run?.steps.agent;
    return {
      step,
      shown: [
        step?.log_file ? readFileSync(step.log_file, 'utf8') : '',
        ...output,
        JSON.stringify(state),
      ].join('\n'),
      asked,
      started: existsSync(join(folder, 'started')),
    };
  }

  it("runs with the app's launch and shows none of its secrets, and never starts when the app refuses it or is too old to ask", async () => {
    const { step, shown, asked } = await strictStep('admits');
    expect(step?.error).toBeUndefined();
    expect(step?.outputs).toMatchObject({
      strict: 'true',
      lengths: `${PAT.length},${TERMINAL_SECRET.length}`,
      workflow: '-',
    });
    expect(asked).toEqual([ADMIT, SECRETS]);
    expect(shown).toContain('token ');
    for (const value of [PAT, TERMINAL_SECRET])
      expect(shown).not.toContain(value);
    for (const [app, error, asks] of [
      [
        'refuses',
        "Couldn't start this Claude step because Claude terminal workers are off",
        [ADMIT],
      ],
      ['predates', 'is not answering', []],
    ] as const)
      expect(await strictStep(app)).toMatchObject({
        step: { status: 'failure', error: textWith(error) },
        asked: asks,
        started: false,
      });
  });

  it('is admitted by the app only for a strict run, with full access, in its own folder', async () => {
    const admit = {
      action: ADMIT,
      site: 'workflow_step',
      cwd: world.worktreePath,
      fullAccess: true,
      planMode: false,
    } as const;
    for (const [request, claudeWorkerStrictMcp, answer] of [
      [admit, false, refusal('host_gate_unavailable')],
      [
        { ...admit, fullAccess: false },
        true,
        refusal('host_approval_unavailable'),
      ],
      [
        { ...admit, cwd: world.root },
        true,
        {
          status: 'failure',
          message: 'This step folder is outside the workflow run.',
        },
      ],
      [
        { action: SECRETS, launchKey: 'launch-of-another-run' },
        true,
        {
          status: 'failure',
          message: 'This Claude launch belongs to another workflow step.',
        },
      ],
    ] as const) {
      const context = new PipelineOwnerRunContext({
        executionId: 'strict-owner-run',
        scope: (): PipelineOwnerRunScope => ({
          projectId: GOLDEN_WORKSPACE_ID,
          worktreeId: GOLDEN_WORKTREE_ID,
          folder: world.worktreePath,
        }),
        secretValues: [],
        claudeWorkerStrictMcp,
      });
      const { result } = await context.apply(
        {
          requestId: 'owner:strict-owner-run',
          executionId: 'strict-owner-run',
          jobId: 'run',
          stepId: 'ask',
          childExecutionId: null,
          attempt: 0,
          iteration: 1,
          owner: 'personal',
          deadlineAt: new Date(Date.now() + 60_000).toISOString(),
          request,
        },
        new AbortController().signal,
      );
      await context.close(null);
      expect(result).toMatchObject(answer);
    }
  });
});

describe('a review an agent step posts carries no secret', () => {
  const executionId = 'masked-review-run';
  const email = 'person@acme.example';
  const terminalSecret = 'fake-terminal-secret-11208';
  const launchSecret = 'fake-launch-secret-11208';
  const NOTE =
    "[secrets] Couldn't read the secrets an earlier agent step used. They may not be hidden in";
  const NOT_POSTED = "This review wasn't posted.";
  const jira = (...tokens: readonly string[]): string =>
    encodeJiraConnections(
      tokens.map((token, index) => ({
        site: `site${index}.atlassian.net`,
        email,
        token,
        linkHost: null,
      })),
    );
  const jiraForms = (token: string): string[] => [
    token,
    JSON.stringify(token).slice(1, -1),
    encodeURIComponent(token),
    Buffer.from(`${email}:${token}`).toString('base64'),
  ];
  const LINEAR = 'lin_api_FAKE0123456789abcdef';
  const tokens = ['fake+jira/alpha"token=1', 'fake+jira/beta"token=2'];
  const secretEnv = { LINEAR, JIRA: jira(...tokens) };
  const runForms = [LINEAR, ...tokens.flatMap(jiraForms)];
  const review = (
    forms: readonly string[],
  ): Record<'body' | 'comments' | 'replies', unknown> => ({
    body: forms.map((form) => `Saw ${form} here.`).join('\n'),
    comments: forms.map((form, index) => ({
      path: 'src/widget.ts',
      line: index + 1,
      side: 'RIGHT',
      body: `Remove ${form} now.`,
    })),
    replies: forms.map((form, index) => ({
      comment_id: index + 1,
      body: `Still ${form} there.`,
    })),
  });
  const masked = (forms: readonly string[]): Record<string, unknown> =>
    review(forms.map(() => '***'));
  const hides = (forms: readonly string[], secrets: readonly string[]): void =>
    expect(redactStructuredValue(review(forms), [...secrets])).toEqual(
      masked(forms),
    );
  const published = (forms: readonly string[]): object => ({
    action: 'github-publish-review',
    inputs: { payload: masked(forms) },
  });
  const listName = JSON.stringify(brandEnvName('AGENT_SECRET_VALUES'));
  const savesList = (file: string): string =>
    `fs.writeFileSync('${file}', process.env[${listName}] ?? '[]');`;
  const strictLaunch = (
    projectId: string | undefined,
    terminal: readonly string[] = [],
    env: Readonly<Record<string, string>> = {},
  ): Awaited<
    ReturnType<NonNullable<ExecutionRuntime['admitDisplacedClaudeLaunch']>>
  > =>
    partial({
      projectId,
      env: { PATH: process.env.PATH ?? '' },
      hostPreferences: { localMemoryEnabled: false },
      terminalSecretValues: terminal,
      readLaunchSecretEnv: () => env,
    });
  type Site = ConstructorParameters<
    typeof DisplacedClaudeLaunchRefusedError
  >[1];
  const refusesLaunch = (site: Site): Promise<never> =>
    Promise.reject(
      new DisplacedClaudeLaunchRefusedError('host_gate_unavailable', site),
    );

  function posting(
    name: string,
    runtimeWith: Partial<ExecutionRuntime>,
    extra: object = {},
  ): {
    readonly folder: string;
    readonly executions: string;
    readonly write: (file: string, text?: string) => void;
    readonly script: (action: string, body: string, inputs?: object) => void;
    readonly list: (file: string) => string[];
    readonly start: (jobs: object, id?: string) => Promise<ExecutionState>;
    readonly retrying: () => Promise<ExecutionHandle>;
    readonly retry: () => Promise<ExecutionState>;
  } {
    const folder = join(world.root, name);
    const executions = join(folder, 'executions');
    const actions = join(folder, 'actions');
    const write = (file: string, text = ''): void => {
      mkdirSync(dirname(join(folder, file)), { recursive: true });
      writeFileSync(join(folder, file), text);
    };
    for (const action of [
      'agent-prompt',
      'run-pipeline',
      'github-publish-review',
    ])
      write(
        join('actions', action, 'action.yml'),
        readFileSync(
          resolve(
            'packages/desktop-shared/resources/actions',
            action,
            'action.yml',
          ),
          'utf8',
        ),
      );
    const target = {
      scope: 'worktree' as const,
      workspace_id: 'other',
      worktree_id: 'other-task',
      path: folder,
      created: false,
    };
    const options = {
      cwd: folder,
      secretEnv,
      scope: 'directory' as const,
      target: { scope: 'directory' as const, path: folder },
      ...extra,
      runtime: {
        executionsDir: executions,
        tempRootDir: join(folder, 'tmp'),
        bundledActionsDir: actions,
        nodeProcess: { command: process.execPath },
        getProjectActionsDir: (repo: string): string =>
          join(repo, '.canopy/actions'),
        getProjectPipelinesDir: (repo: string): string =>
          join(repo, '.canopy/pipelines'),
        isModelBlockedByOrgPolicy: (): Promise<boolean> =>
          Promise.resolve(false),
        isOrgModelPolicyActive: (): Promise<boolean> => Promise.resolve(false),
        resolvePipelineTarget: (): Promise<ResolvePipelineTargetResult> =>
          Promise.resolve({
            cwd: folder,
            scope: 'worktree' as const,
            target,
            projectId: 'other',
            worktreeId: 'other-task',
            repoPath: folder,
          }),
        ...runtimeWith,
      },
    };
    const retrying = (): Promise<ExecutionHandle> =>
      pipelineExecutor.retryPipelineExecution(name, options);
    return {
      folder,
      executions,
      write,
      script: (action, body, inputs = {}) => {
        write(
          join('actions', action, 'action.yml'),
          JSON.stringify({
            name: 'Text',
            inputs,
            runs: { using: 'node', main: 'index.js' },
          }),
        );
        write(
          join('actions', action, 'index.js'),
          `const fs = require('node:fs'); ${body}`,
        );
      },
      list: (file) =>
        partial<string[]>(JSON.parse(readFileSync(join(folder, file), 'utf8'))),
      start: async (jobs, id = name) =>
        (
          await pipelineExecutor.executePipeline(
            parsePipelineText(workflow(jobs)),
            {
              ...options,
              projectId: GOLDEN_WORKSPACE_ID,
              worktreeId: GOLDEN_WORKTREE_ID,
              pipelineId: 'review',
              executionId: id,
            },
          )
        ).waitForCompletion(),
      retrying,
      retry: async () => (await retrying()).waitForCompletion(),
    };
  }
  const elsewhere = (steps: Steps): Step => {
    const yaml = JSON.stringify({
      ...parsePipelineText(child(steps)),
      scope: 'worktree',
    });
    return {
      id: 'child',
      uses: 'builtin/run-pipeline',
      target: {
        scope: 'worktree',
        workspace_id: 'other',
        worktree: { id: 'other-task' },
      },
      with: { pipeline_yaml: yaml },
    };
  };
  const publish = {
    id: 'publish',
    uses: 'builtin/github-publish-review',
    with: { pr_url: 'acme/widgets#7', review_json_file: 'review.json' },
  };
  const fullAccess = { prompt: 'hi', permission_preset: 'dangerous_all' };
  const logOf = (state: ExecutionState, job: string, step: string): string =>
    readFileSync(state.jobs[job]?.steps[step]?.log_file ?? '', 'utf8');

  it('while a strict launch of a resumed child, or one whose place was not saved, still has to be read', async () => {
    const place = { project_id: 'other' };
    const saved: string[] = [];
    const run: Pick<ExecutionState, 'strict_claude_launches'> = {};
    const secrets = createPipelineLaunchSecrets(run, () => {
      saved.push(JSON.stringify(run));
      return Promise.resolve();
    });
    const ofChild = createPipelineLaunchSecrets(
      { strict_claude_launches: [place] },
      () => Promise.resolve(),
      secrets,
    );
    expect([secrets.unreadPlaces, ofChild.unreadPlaces]).toEqual([
      [place],
      [place],
    ]);
    await ofChild.add({ project_id: 'posting' }, [terminalSecret]);
    expect(ofChild.unread).toBe(true);
    await ofChild.add(place, [launchSecret]);
    expect([secrets.unread, ofChild.unread]).toEqual([false, false]);
    expect([...secrets.values]).toEqual([terminalSecret, launchSecret]);
    expect(saved).toEqual([
      JSON.stringify({
        strict_claude_launches: [place, { project_id: 'posting' }],
      }),
    ]);
    for (const outer of [undefined, secrets]) {
      let full = true;
      const save = jest.fn(() =>
        full ? Promise.reject(new Error('disk full')) : Promise.resolve(),
      );
      const own = createPipelineLaunchSecrets({}, save, outer);
      const add = (): Promise<void> => own.add(place, [launchSecret]);
      expect(await Promise.all([outcome(add()), outcome(add())])).toEqual([
        'disk full',
        'disk full',
      ]);
      full = false;
      save.mockClear();
      await add();
      await add();
      expect(save).toHaveBeenCalledTimes(1);
    }
  });

  it("when a retry posts what a strict Claude step wrote in another project's child, and posts nothing while those secrets cannot be read", async () => {
    const theirs = 'fake-other-project-secret-11208';
    const forms = [...runForms, launchSecret, theirs];
    const toolSecrets: (readonly string[])[] = [];
    const requests: PipelineHostActionRequest[] = [];
    let admits: 'all' | 'refused' | 'misread' = 'all';
    const { folder, write, script, list, start, retry } = posting(
      'strict-review',
      {
        admitDisplacedClaudeLaunch: ({ site, projectId }) =>
          admits === 'refused' && projectId === 'other'
            ? refusesLaunch(site)
            : Promise.resolve(
                strictLaunch(
                  admits === 'misread' ? 'posting' : projectId,
                  [projectId === 'other' ? theirs : terminalSecret],
                  { GH_TOKEN: launchSecret },
                ),
              ),
        pipelineLedger: partial({
          noteResuming: () => Promise.resolve(),
          openAttempt: ({
            launchSecrets,
          }: {
            readonly launchSecrets: { readonly values: ReadonlySet<string> };
          }) =>
            Promise.resolve({
              attemptKey: 'attempt',
              agentSessionId: 'agent',
              instructions: '',
              openSubprocessTools: () => {
                toolSecrets.push([...launchSecrets.values]);
                return Promise.resolve({
                  mcpServers: {},
                  allowedTools: [],
                  secretValues: [],
                });
              },
              close: () => undefined,
            }),
        }),
        pipelineHostActions: {
          run: (request) => {
            requests.push(request);
            return Promise.resolve(
              requests.length === 1
                ? {
                    status: 'failure',
                    failureReason: 'validation_failed',
                    error: 'GitHub is down.',
                    outputs: {},
                  }
                : { status: 'success', outputs: {} },
            );
          },
        },
      },
      { claudeWorkerStrictMcp: true },
    );
    script(
      'agent-prompt',
      `fs.writeFileSync('review.json', ${JSON.stringify(JSON.stringify(review(forms)))});`,
    );
    script(
      'git-commit-push',
      `${savesList('commit.json')} process.exit(fs.existsSync('broken') ? 1 : 0);`,
    );
    script('github-post-review-comment', savesList('comment.json'));
    write('broken');
    const first = await start({
      run: {
        steps: [elsewhere([{ ...agent, with: fullAccess }])],
      },
      post: {
        needs: 'run',
        steps: [
          commit,
          publish,
          { id: 'comment', uses: 'builtin/github-post-review-comment' },
        ],
      },
    });
    expect(first.jobs.run?.steps.child?.error).toBeUndefined();
    expect(first.strict_claude_launches).toEqual([
      { project_id: 'other', worktree_id: 'other-task' },
    ]);
    hides(forms, list('commit.json'));
    admits = 'refused';
    expect(logOf(await retry(), 'post', 'commit')).toContain(
      `${NOTE} the text this step posted.`,
    );
    expect(list('commit.json')).not.toContain(theirs);
    rmSync(join(folder, 'broken'));
    for (const mode of ['refused', 'misread'] as const) {
      admits = mode;
      const { jobs } = await retry();
      expect(jobs.post?.steps.publish?.error).toContain(NOT_POSTED);
    }
    expect(requests).toEqual([]);
    admits = 'all';
    expect((await retry()).jobs.post?.steps.publish?.error).toContain(
      'GitHub is down.',
    );
    for (const mode of ['refused', 'misread'] as const) {
      admits = mode;
      expect((await retry()).jobs.post?.steps.publish?.error).toContain(
        NOT_POSTED,
      );
      expect(requests).toHaveLength(1);
    }
    admits = 'all';
    const { jobs } = await retry();
    expect(jobs.post?.steps.comment?.error).toBeUndefined();
    expect(requests).toMatchObject([published(forms), published(forms)]);
    expect(toolSecrets).toEqual([[launchSecret, theirs]]);
    hides(forms, list('comment.json'));
  });

  it("when the agent of a commit helper is the first given another project's secrets, and holds up a step once for a launch it cannot read", async () => {
    const theirs = 'fake-other-project-key-11221';
    let answers = true;
    let asked = 0;
    const says = (): Promise<TurnResult> =>
      Promise.resolve({ ...answered('{}'), structured: {} });
    const { folder, executions, write, script, list, start, retry, retrying } =
      posting('helper-review', {
        readAgentEnvironmentSecretValues: () => Promise.resolve([theirs]),
        admitDisplacedClaudeLaunch: ({ site }) => {
          asked += 1;
          return answers ? refusesLaunch(site) : new Promise(() => undefined);
        },
        cursorPromptRunner: { runCursorPrompt: says },
        codexPromptRunner: { runCodexPrompt: says },
        pipelineLedger: partial({
          noteResuming: () => Promise.resolve(),
          openAttempt: () => Promise.resolve(null),
        }),
      });
    const prepare = JSON.stringify(brandEnvName('HELPER_MODEL_PREPARE_FILE'));
    const prepared = JSON.stringify({
      version: 1,
      requests: [
        {
          digest: 'a'.repeat(64),
          systemPrompt: 'Write',
          userMessage: 'a message',
          schema: { type: 'object' },
        },
      ],
    });
    script(
      'git-commit-push',
      `const file = process.env[${prepare}]; if (file) fs.writeFileSync(file, ${JSON.stringify(prepared)}); else { ${savesList('commit.json')} }`,
      { commit_model: { required: false } },
    );
    const first = await start({
      run: {
        steps: [
          { ...commit, with: { commit_model: 'cursor-default' } },
          { id: 'gate', run: 'test -e open' },
          { ...codex, with: { ...codex.with, ...fullAccess } },
          { id: 'last', run: 'false' },
        ],
      },
    });
    expect(first.jobs.run?.steps.commit?.error).toBeUndefined();
    expect(list('commit.json')).toContain(theirs);

    const stored = await executionStore.loadExecutionState(
      'helper-review',
      executions,
    );
    if (!stored) throw new Error('The run was not saved.');
    stored.strict_claude_launches = [{ project_id: 'strict' }];
    await executionStore.saveExecutionState(stored, executions);
    write('open');
    const noted = await retry();
    expect(noted.jobs.run?.steps.codex?.error).toBeUndefined();
    expect(logOf(noted, 'run', 'codex')).toContain(
      `${NOTE} this log. This step couldn't post reviews.`,
    );
    const before = asked;
    answers = false;
    const held = await retrying();
    await eventually(() => expect(asked).toBe(before + 1));
    await held.cancel();
    expect((await held.waitForCompletion()).status).toBe('cancelled');
    expect(existsSync(join(folder, 'open'))).toBe(true);
  });

  describe('while the app is open', () => {
    let proxy: mcpProxy.McpHttpProxyService;
    let app: PipelineOwnerRunContext;
    let publishes: jest.SpiedFunction<
      typeof hostPublishReview.publishReviewOverWebCore
    >;
    const secretValues = Object.values(secretEnv).flatMap(
      runSecretRedactionValues,
    );
    const resolved = userEnvironment.resolveRuntimeEnvironmentSecretValues;
    beforeEach(async () => {
      const port = await new Promise<number>((done, fail) => {
        const server = createServer();
        server.once('error', fail);
        server.listen(0, '127.0.0.1', () => {
          const address = server.address();
          server.close(() =>
            done(typeof address === 'object' && address ? address.port : 0),
          );
        });
      });
      proxy = new mcpProxy.McpHttpProxyService();
      await proxy.ensureStarted(port);
      publishes = swap(
        jest
          .spyOn(hostPublishReview, 'publishReviewOverWebCore')
          .mockResolvedValue({ status: 'failed', reason: 'outcome_unknown' }),
      );
      swap(
        jest.spyOn(mcpProxy, 'getMcpHttpProxyService').mockReturnValue(proxy),
      );
      swap(
        jest
          .spyOn(ownerPolicy, 'agentPipelineOwnerContext')
          .mockResolvedValue({ owner: 'personal' }),
      );
      swap(
        jest
          .spyOn(userEnvironment, 'resolveRuntimeEnvironmentSecretValues')
          .mockReturnValue([terminalSecret]),
      );
      swap(
        jest
          .spyOn(ledgerTools, 'openLedgerPipelineAgentTools')
          .mockResolvedValue(
            partial({ systemPrompt: () => 'Ledger', dispose: () => undefined }),
          ),
      );
      app = new PipelineOwnerRunContext({
        executionId,
        scope: (): PipelineOwnerRunScope => ({
          projectId: GOLDEN_WORKSPACE_ID,
          worktreeId: GOLDEN_WORKTREE_ID,
          folder: world.worktreePath,
        }),
        secretValues,
        claudeWorkerStrictMcp: true,
        executionsDir,
      });
    });
    afterEach(async () => {
      await app.close(null);
      await proxy.shutdown();
    });

    const ask = (
      request: Parameters<typeof applyTo>[1],
    ): Promise<OwnerAnswer> =>
      applyTo(app, request, {
        requestId: `owner:${executionId}`,
        executionId,
        stepId: 'ask',
        attempt: 1,
      });
    const valueOf = <Kind extends string>(
      { result }: OwnerAnswer,
      kind: Kind,
    ): Extract<
      Extract<WorkerPipelineHostResult, { status: 'owner' }>['value'],
      { kind: Kind }
    > => {
      if (result.status !== 'owner' || result.value.kind !== kind)
        throw new Error(`No ${kind}: ${JSON.stringify(result)}`);
      return partial(result.value);
    };
    const dispatch = (
      forms: readonly string[],
      extra: object = {},
    ): { readonly action: object } => ({
      action: {
        type: 'pull_request.review.publish',
        pullRequest: 'acme/widgets#7',
        reviewedHead: 'a'.repeat(40),
        reviewedUncommitted: false,
        verdict: 'pass',
        score: 9,
        complete: true,
        ...review(forms),
        ...extra,
      },
    });
    const claudePosts = async (
      mcpServers: Readonly<Record<string, unknown>> | undefined,
      args: object,
    ): Promise<string> => {
      const { url, headers } = partial<{
        url: string;
        headers: Record<string, string>;
      }>(Object.values(mcpServers ?? {})[0]);
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: CANOPY_INJECTED_TOOL_REGISTRY.dispatch_action.displayName,
          arguments: args,
        },
      });
      const answer = await new Promise<IncomingMessage>((done, fail) =>
        httpRequest(
          url,
          {
            method: 'POST',
            headers: {
              ...headers,
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
            },
          },
          done,
        )
          .on('error', fail)
          .end(body),
      );
      return readText(answer);
    };
    const expectMasked = (forms: readonly string[]): void =>
      expect(publishes.mock.calls.map(([request]) => request)).toMatchObject([
        {
          pr: { owner: 'acme', repo: 'widgets', number: 7 },
          payload: masked(forms),
        },
      ]);
    const attempt = {
      physicalJobId: 'run',
      logicalJobId: 'run',
      jobName: 'run',
      stepId: 'ask',
      stepName: 'ask',
      attempt: 1,
      iteration: 1,
      permissionPreset: 'dangerous_all',
    } as const;
    const admission = async (): Promise<
      ReturnType<typeof valueOf<'claude.displacedLaunch.admit'>>['outcome']
    > =>
      valueOf(
        await ask({
          action: 'owner.claude.displacedLaunch.admit',
          site: 'workflow_step',
          cwd: world.worktreePath,
          fullAccess: true,
          planMode: false,
        }),
        'claude.displacedLaunch.admit',
      ).outcome;
    const admittedKey = async (): Promise<string> => {
      const admitted = await admission();
      if (admitted.kind !== 'admitted') throw new Error('Not admitted.');
      return admitted.launchKey;
    };

    it('and Codex asks the app to post it', async () => {
      const opened = valueOf(
        await ask({
          action: 'owner.ledger.open',
          ...attempt,
          harness: 'codex',
        }),
        'ledger.open',
      );
      const { tools } = valueOf(
        await ask({
          action: 'owner.agentActions.open',
          attemptKey: opened.attempt?.attemptKey ?? '',
          cwd: world.worktreePath,
        }),
        'agentActions.open',
      );
      await ask({
        action: 'owner.agentActions.call',
        toolsKey: tools?.toolsKey ?? '',
        key: 'dispatch_action',
        arguments: partial(dispatch(runForms)),
        invocationId: 'call-1',
      });
      expectMasked(runForms);
    });

    it('and Claude posts it with the tool the app serves, the secrets of strict launches so far and later hidden too', async () => {
      const numeric = '11208112';
      const launched = new Set<string>();
      const opened = await createDesktopPipelineLedgerPort().openAttempt({
        ...attempt,
        executionId,
        projectId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
        target: {
          kind: 'task',
          projectId: GOLDEN_WORKSPACE_ID,
          worktreeId: GOLDEN_WORKTREE_ID,
        },
        harness: 'claude',
        secretValues,
        launchSecrets: { values: launched, unread: false },
      });
      if (opened === null) throw new Error('No Ledger attempt was opened.');
      cleanups.push(() => opened.close({ kind: 'settled' }));
      const tools = await opened.openSubprocessTools(world.worktreePath);
      const forms = [...runForms, launchSecret, terminalSecret];
      for (const value of [launchSecret, terminalSecret, numeric])
        launched.add(value);
      await claudePosts(tools.mcpServers, dispatch(forms));
      expect(
        await claudePosts(
          tools.mcpServers,
          dispatch([], {
            body: 'Hi',
            replies: [{ comment_id: Number(numeric), body: 'Hi' }],
          }),
        ),
      ).toContain('nothing was posted');
      expectMasked(forms);
    });

    it('and a strict Claude step posts it with the secrets of its own launch hidden too, never started while the terminal environment cannot be read', async () => {
      const later = 'fake-later-launch-secret-11208';
      const forms = [...runForms, canaries[1] ?? '', terminalSecret, later];
      const { values } = await ask({
        action: 'owner.claude.displacedLaunch.openTools',
        launchKey: await admittedKey(),
        cwd: world.worktreePath,
      });
      const fromTerminal = jest.mocked(
        userEnvironment.resolveRuntimeEnvironmentSecretValues,
      );
      fromTerminal.mockReturnValue([later]);
      await ask({
        action: 'owner.claude.displacedLaunch.secrets',
        launchKey: await admittedKey(),
      });
      await claudePosts(
        values?.ledgerSubprocessTools?.mcpServers,
        dispatch(forms),
      );
      expectMasked(forms);
      fromTerminal.mockImplementation(resolved);
      const file = environmentFile();
      file.save('{');
      expect(await admission()).toMatchObject({
        kind: 'refused',
        reason: 'host_gate_unavailable',
      });
      file.restore();
      expect(await admission()).toMatchObject({ kind: 'admitted' });
    });

    function environmentFile(): {
      readonly save: (text: string) => void;
      readonly restore: () => void;
    } {
      const path = getEnvironmentConfigFilePath();
      expect(path.startsWith(`${world.root}${sep}`)).toBe(true);
      const before = existsSync(path) ? readFileSync(path) : null;
      const put = (text: string | Buffer | null): void => {
        mkdirSync(dirname(path), { recursive: true });
        if (text === null) rmSync(path, { force: true });
        else writeFileSync(path, text);
        userEnvironment.invalidateUserEnvironmentInjectionCache();
      };
      const restore = (): void => put(before);
      cleanups.push(restore);
      return { save: put, restore };
    }

    it("and a Codex, Cursor, Copilot or OpenCode step in another project's child hides what that project gave it, in every log and file, and posts nothing while that cannot be read", async () => {
      const token = 'fake+jira/other"token=11221';
      const key = 'fake-other-project-key-11221';
      const url = `postgres://admin:${LINEAR}@db.example.test`;
      const environment = {
        OTHER_KEY: key,
        OTHER_DATABASE: url,
        OTHER_JIRA: jira(token),
      };
      const forms = [...runForms, url, key, ...jiraForms(token)];
      const said = forms.map((form) => `Saw ${form} here.`).join('\n');
      const now = '2026-12-28T00:00:00.000Z';
      const defaults = createDefaultEnvironmentConfig(now);
      const saved = JSON.stringify({
        version: 2,
        data: {
          ...defaults,
          environments: [
            ...defaults.environments,
            {
              id: 'other-secrets',
              name: 'Other',
              parentId: null,
              isDefault: false,
              uiMode: 'key-value',
              createdAt: now,
              updatedAt: now,
              variables: Object.entries(environment).map(([name, value]) => ({
                key: name,
                value,
                secret: true,
              })),
            },
          ],
          workspaceAssignments: [
            {
              workspaceId: 'other',
              runtimes: {
                canopy: null,
                agent: null,
                pipeline: 'other-secrets',
              },
            },
          ],
        },
      });
      const file = environmentFile();
      jest
        .mocked(userEnvironment.resolveRuntimeEnvironmentSecretValues)
        .mockImplementation(resolved);

      const handed: object[] = [];
      const live: string[] = [];
      const requests: PipelineHostActionRequest[] = [];
      const reported = jest.fn();
      const electron = createElectronExecutionRuntime();
      let strictReadable = false;
      const answer = (
        request: Pick<Turn, 'projectId' | 'environment' | 'onTranscriptLine'>,
      ): Promise<TurnResult> => {
        handed.push({
          ...userEnvironment.resolveCodexRuntimeEnvironmentProfile({
            runtime: 'pipeline',
            ...(request.projectId && { workspaceId: request.projectId }),
          }).environment,
          ...request.environment,
        });
        const line = JSON.stringify({ type: 'message', text: said });
        request.onTranscriptLine?.(line);
        return Promise.resolve(answered(said, `${line}\n${line}\n`));
      };
      const name = 'cross-project-review';
      const made = posting(
        name,
        {
          pipelineLedger: electron.pipelineLedger,
          reportEngineError: reported,
          readAgentEnvironmentSecretValues:
            electron.readAgentEnvironmentSecretValues,
          admitDisplacedClaudeLaunch: ({ site, projectId }) =>
            strictReadable
              ? Promise.resolve(strictLaunch(projectId))
              : refusesLaunch(site),
          codexPromptRunner: {
            runCodexPrompt: async (request) => {
              const result = await answer(request);
              made.write('review.json', JSON.stringify(review(forms)));
              const tools = openPipelineLedgerCodexTools(
                request.ledgerAttemptKey,
                made.folder,
              );
              if (tools === undefined) throw new Error('Codex got no tools.');
              hides(
                forms,
                jest.mocked(ledgerTools.openLedgerPipelineAgentTools).mock
                  .lastCall?.[0].pipelineAgent?.secretValues ?? [],
              );
              await tools.policy('thread').execute(
                {
                  threadId: 'thread',
                  turnId: 'turn',
                  callId: 'call-1',
                  namespace: null,
                  tool: CANOPY_INJECTED_TOOL_REGISTRY.dispatch_action
                    .codexToolName,
                  arguments: partial(dispatch(forms)),
                },
                new AbortController().signal,
              );
              tools.dispose();
              return result;
            },
          },
          cursorPromptRunner: { runCursorPrompt: answer },
          copilotPromptRunner: { runCopilotPrompt: answer },
          opencodePromptRunner: { runOpenCodePrompt: answer },
          pipelineHostActions: {
            run: (request) => {
              requests.push(request);
              return Promise.resolve({ status: 'success', outputs: {} });
            },
          },
        },
        {
          onStepOutput: ({ data }: { readonly data: string }) =>
            live.push(data),
        },
      );
      made.script('condenser', savesList('condensed.json'));
      made.script(
        'git-commit-push',
        `${savesList('commit.json')} process.exit(fs.existsSync('held') ? 1 : 0);`,
      );
      made.script(
        'github-create-pr',
        "if (fs.existsSync('broken')) console.log(fs.readFileSync('review.json', 'utf8')); process.exit(1);",
        { pr_model: { required: false } },
      );
      for (const flag of ['held', 'broken']) made.write(flag);
      const agents = {
        codex: 'gpt-5.5',
        cursor: 'cursor-default',
        copilot: toCopilotModelId('gpt-5.5'),
        opencode: toOpenCodeModelId('openai/gpt-5.5'),
      };
      const jobs = {
        run: {
          steps: [
            elsewhere(
              Object.entries(agents).map(([id, model]) => ({
                id,
                uses: 'builtin/agent-prompt',
                with: { ...fullAccess, model },
              })),
            ),
          ],
        },
        save: {
          needs: 'run',
          steps: [{ id: 'condense', uses: 'builtin/condenser' }, commit],
        },
        propose: {
          needs: 'run',
          steps: [{ ...pullRequest, with: { pr_model: 'cursor-default' } }],
        },
        post: {
          needs: 'run',
          steps: [
            { id: 'show', run: 'cat review.json' },
            { id: 'gate', run: 'test ! -e broken' },
            publish,
          ],
        },
      };
      const leaks = (text: string): string[] =>
        [...forms, 'postgres://admin:'].filter((form) => text.includes(form));
      const written = (): [string, string[]][] =>
        readdirSync(made.executions, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry): [string, string[]] => {
            const path = join(entry.parentPath, entry.name);
            return [path, leaks(readFileSync(path, 'utf8'))];
          })
          .filter(([, found]) => found.length > 0);

      file.save(saved);
      const first = await made.start(jobs);
      expect(first.jobs.run?.steps.child?.error).toBeUndefined();
      expect(first.jobs.propose?.steps.pull?.error).toContain(
        'The helper could not prepare its model requests',
      );
      expect(first.strict_claude_launches).toEqual([
        { project_id: 'other', runtime: 'pipeline' },
      ]);
      expect(handed).toMatchObject(Object.keys(agents).map(() => environment));
      expect([
        leaks(live.join('')),
        leaks(JSON.stringify(publishes.mock.calls)),
        written(),
      ]).toEqual([[], [], []]);
      expectMasked(forms);
      hides(forms, made.list('condensed.json'));

      file.save('{');
      rmSync(join(made.folder, 'broken'));
      const unread = await made.retry();
      expect(unread.jobs.post?.steps.publish?.error).toContain(NOT_POSTED);
      expect(logOf(unread, 'post', 'gate')).toContain(`${NOTE} this log.`);
      expect(reported).toHaveBeenCalledTimes(1);
      const refused = await made.start(jobs, `${name}-unread`);
      expect(refused.jobs.run?.steps.child?.status).toBe('failure');
      expect(handed).toHaveLength(Object.keys(agents).length);

      file.save(saved);
      const stored = await executionStore.loadExecutionState(
        name,
        made.executions,
      );
      if (!stored) throw new Error('The run was not saved.');
      stored.strict_claude_launches = [
        { project_id: 'strict' },
        ...(stored.strict_claude_launches ?? []),
      ];
      await executionStore.saveExecutionState(stored, made.executions);
      rmSync(join(made.folder, 'held'));
      const partly = await made.retry();
      expect(partly.jobs.post?.steps.publish?.error).toContain(NOT_POSTED);
      expect(requests).toEqual([]);
      hides(forms, made.list('commit.json'));

      strictReadable = true;
      const posted = await made.retry();
      expect(posted.jobs.post?.steps.publish?.error).toBeUndefined();
      expect(requests).toMatchObject([published(forms)]);
      expect(written()).toEqual([]);
    });
  });
});

describe('a Codex step whose skills and plugins the app prepares', () => {
  const RUN = 'codex-plugins-run';
  const routeSessionId = `pipeline:${RUN}:run:review:1`;
  const contentId = 'c'.repeat(64);
  const selections = {
    collectionIds: [],
    skillRefs: [{ sourceId: 'builtin:app', skillName: 'code-review' }],
    pluginRefs: [],
  };
  const open = {
    action: 'owner.codex.plugins',
    routeSessionId,
    selections,
  } as const;
  const refused = { result: { status: 'failure' } };
  type Resolved = Awaited<ReturnType<typeof pluginResolver.resolvePlugins>>;
  let resolvePlugins: jest.SpiedFunction<typeof pluginResolver.resolvePlugins>;
  let ended: string[];
  const launcher = ['__codex-mcp-stdio-launcher', 'd'.repeat(64), 'route'];
  const revoke = jest.fn<Promise<void>, [string]>();
  const prompt = (): Parameters<
    NonNullable<
      ReturnType<
        typeof createDaemonPipelineOwnerPorts
      >['codex']['resolvePlugins']
    >
  >[0] => ({
    cwd: world.worktreePath,
    prompt: 'hi',
    environment: {},
    fastMode: false,
    totalTimeoutMs: 60_000,
    permissionPreset: 'none',
    executionId: RUN,
    jobId: 'run',
    stepId: 'review',
    attempt: 1,
    stepLabel: 'Review',
    pluginSelections: selections,
  });
  let context: PipelineOwnerRunContext;
  const resolved: Resolved = {
    sdkPlugins: [],
    skillPluginDir: null,
    selectedCapabilityRoots: [
      {
        id: contentId,
        location: {
          type: 'environment',
          environmentId: 'local',
          path: 'file:///published',
        },
      },
    ],
    codexMcpServers: {
      files: { command: '/app/launcher', args: launcher },
      docs: { url: 'http://127.0.0.1:1/mcp/proxy/secret-route' },
    },
    mcpServers: {},
    mcpServerBindings: {},
    warnings: ['Skill "gone" not found, skipping.'],
    cursorNotices: [],
    cursorCapabilities: emptyCursorCapabilityProjection(),
  };
  beforeEach(() => {
    ended = [];
    revoke.mockReset().mockResolvedValue(undefined);
    resolvePlugins = swap(
      jest
        .spyOn(pluginResolver, 'resolvePlugins')
        .mockImplementation(() => Promise.resolve(resolved)),
    );
    swap(
      jest.spyOn(mcpProxy, 'getMcpHttpProxyService').mockReturnValue(
        partial({
          unregisterRoutesForSession: (session: string) => ended.push(session),
          getCodexCapabilityAuthorityIds: () => ['docs:plugin-1'],
          getLegacyCodexCapabilityAuthorityIds: () => ['docs:codex-1'],
        }),
      ),
    );
    swap(
      jest.spyOn(codexRuntime, 'getCodexRuntimeService').mockReturnValue(
        partial({
          revokeStdioMcpRoutes: revoke,
        }),
      ),
    );
    context = new PipelineOwnerRunContext({
      executionId: RUN,
      scope: (): PipelineOwnerRunScope => ({
        projectId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
        folder: world.worktreePath,
      }),
      secretValues: [],
      executionsDir,
    });
  });
  afterEach(() => context.close(null));
  const apply = (
    request: Parameters<typeof context.apply>[0]['request'],
    signal = new AbortController().signal,
  ): ReturnType<typeof context.apply> =>
    context.apply(
      {
        requestId: `owner:${RUN}`,
        executionId: RUN,
        jobId: 'run',
        stepId: 'review',
        childExecutionId: null,
        attempt: 1,
        iteration: 0,
        owner: 'personal',
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        request,
      },
      signal,
    );

  it('goes to the daemon with them named, except to an older one, and fails the start when a required skill is missing', async () => {
    let revision: number | null = 14;
    swap(
      jest
        .spyOn(daemonAccess, 'getElectronDaemonConnections')
        .mockImplementation(() =>
          partial({
            get: () =>
              revision === null
                ? Promise.reject(new Error('Down.'))
                : Promise.resolve(
                    daemon(() => Promise.resolve({}), {
                      'worker.pipeline.execution.start': revision,
                    }).session,
                  ),
          }),
        ),
    );
    const review = (
      model: string,
      extra: object = {},
      missing: object[] = [],
    ): ReturnType<typeof build> =>
      build(
        [
          {
            ...agent,
            with: { prompt: 'hi', model, plugin_collection_id: 'review' },
          },
          ...('claudeWorkerStrictMcp' in extra
            ? [
                {
                  ...agent,
                  id: 'claude',
                  with: { prompt: 'x', model: 'sonnet' },
                },
              ]
            : []),
        ],
        {
          runtime: Object.assign(createElectronExecutionRuntime(), {
            resolvePipelinePluginCollections: () =>
              Promise.resolve({
                snapshots: {
                  review: {
                    selections,
                    missingOptionalDefaults: [],
                    unresolvedRequiredDefaults: missing,
                  },
                },
              }),
          }),
          ...extra,
        },
        {},
        'dispatch',
        {
          plugin_collections: [{ id: 'review', name: 'Review', defaults: [] }],
        },
      );
    const strict = { claudeWorkerStrictMcp: true };
    for (const extra of [{}, strict]) {
      revision = 13;
      expect(await review('gpt-5.5', extra)).toEqual({
        ok: false,
        reason: 'plugin_collections',
      });
      for (revision of [14, null])
        expect(await review('gpt-5.5', extra)).toMatchObject({
          ok: true,
          launch: {
            pipelineLaunch: {
              ...extra,
              ownerBound: true,
              codexPlugins: 'owner',
              pluginCollectionSnapshots: { review: { selections } },
            },
          },
        });
    }
    revision = 14;
    const claude = await review('sonnet');
    if (!claude.ok) throw new Error(claude.reason);
    expect(claude.launch.pipelineLaunch).not.toHaveProperty('codexPlugins');
    revision = 20;
    expect(await review('cursor-default')).toEqual({
      ok: false,
      reason: 'plugin_collections',
    });
    await expect(
      review('gpt-5.5', {}, [
        { defaultKey: 'skill:a', error: 'Required skill "a" is missing.' },
      ]),
    ).rejects.toThrow('Required skill "a" is missing.');
  });

  it('gets them for its own run only, with no route secret in the answer, and loses the routes when it ends, fails or is cancelled', async () => {
    const { result, values } = await apply(open);
    expect(result).toEqual({
      status: 'owner',
      value: {
        kind: 'codex.plugins',
        resolved: {
          rootContentIds: [contentId],
          mcpAuthorityIds: ['docs:plugin-1'],
          legacyMcpAuthorityIds: ['docs:codex-1'],
          warnings: resolved.warnings,
        },
      },
    });
    expect(values?.codexPlugins?.mcpServers).toEqual({
      ...resolved.codexMcpServers,
      files: {
        command: '/app/launcher',
        args: launcher,
        env: { TMPDIR: anyString, TMP: anyString, TEMP: anyString },
      },
    });
    const sessionOf = (call: number): string | undefined =>
      resolvePlugins.mock.calls[call]?.[4]?.sessionId;
    expect(ended).toEqual([]);
    await apply({ action: 'owner.model.release', routeSessionId });
    expect(ended).toEqual([sessionOf(0)]);
    expect(revoke.mock.calls).toEqual([[sessionOf(0)]]);

    expect(
      await apply({ ...open, routeSessionId: 'pipeline:other:run:review:1' }),
    ).toMatchObject(refused);
    expect(resolvePlugins).toHaveBeenCalledTimes(1);
    const message = 'Account MCP connection is unavailable. Connect again.';
    resolvePlugins.mockRejectedValueOnce(new Error(message));
    expect(await apply(open)).toMatchObject({
      result: { status: 'failure', message },
    });
    expect(ended).toEqual([sessionOf(0), sessionOf(1)]);

    const late = Promise.withResolvers<Resolved>();
    resolvePlugins.mockReturnValueOnce(late.promise);
    const cancelled = new AbortController();
    const answer = apply(open, cancelled.signal);
    await eventually(() => expect(resolvePlugins).toHaveBeenCalledTimes(3));
    cancelled.abort();
    expect(await answer).toMatchObject(refused);
    late.resolve(resolved);
    await eventually(() => expect(ended).toHaveLength(3));
    expect(ended[2]).toBe(sessionOf(2));
    const { desktopCodexPipelinePromptPorts } =
      await import('../../pipelines/codex-pipeline-prompt-ports');
    await desktopCodexPipelinePromptPorts.resolvePlugins?.(
      {
        ...prompt(),
        projectId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
      },
      routeSessionId,
      codexRuntime.getCodexRuntimeService(),
    );
    const answered = resolvePlugins.mock.calls[0];
    const own = resolvePlugins.mock.calls[3];
    expect(own).toBeDefined();
    const session = answered?.[4]?.sessionId ?? '';
    expect(session).not.toBe(routeSessionId);
    expect(session.startsWith(`${routeSessionId}:`)).toBe(true);
    const comparable = (call: typeof own): unknown => ({
      selections: call?.[0].skillRefs,
      target: call?.slice(1, 4),
      purpose: call?.[4]?.purpose,
      install: call?.[4]?.installExternalPlugins,
      proxied: call?.[4]?.enableHttpMcpProxy,
      accounts: call?.[4]?.accountResolution,
    });
    expect(comparable(answered)).toEqual(comparable(own));
  });

  it("gets only the resources it names, from the run's own unchanged package", async () => {
    const skill = Buffer.from('---\nname: a\ndescription: A\n---\n');
    const resource = (
      id: string,
    ): PipelinePackageManifestV1['resources'][number] => ({
      id,
      kind: 'standalone_skill',
      displayName: id,
      sourceLabel: 'Local',
      sourceVisibility: 'local',
      invocationKeys: [id],
      dependencyResourceIds: [],
      trees: [
        {
          provider: 'codex',
          runtimeKind: 'standalone_skill',
          rootName: id,
          entries: [
            {
              path: 'SKILL.md',
              sha256: createHash('sha256').update(skill).digest('hex'),
              size: skill.byteLength,
              mode: 'read',
            },
          ],
        },
      ],
    });
    const manifest: PipelinePackageManifestV1 = {
      version: 1,
      pipelineContentHash: hashPipelinePackageYaml('{}'),
      resources: [resource('bound'), resource('unbound')],
      bindings: [{ jobId: 'run', stepId: 'review', resourceIds: ['bound'] }],
      environmentRequirements: [],
      totalFiles: 2,
      totalBytes: skill.byteLength * 2,
    };
    const digest = computePipelinePackageDigestSync(manifest);
    const cachedPackagePath = await installPipelinePackageAtomically({
      packagesRoot: join(world.root, 'codex-packages'),
      digest,
      manifest,
      fetchBlob: () => Promise.resolve(new Uint8Array(skill)),
    });
    copyRun((await run('codex-packaged')).id, RUN, {
      pipeline_package_snapshot: {
        digest,
        pipelineContentHash: manifest.pipelineContentHash,
        cachedPackagePath,
        bindings: manifest.bindings,
        capturedAt: '2026-12-24T00:00:00.000Z',
      },
    });
    const packaged = (
      resourceIds: string[],
      wanted = digest,
    ): ReturnType<typeof apply> =>
      apply({
        action: 'owner.codex.plugins',
        routeSessionId,
        package: { digest: wanted, resourceIds },
      });
    expect(await packaged(['bound'])).toMatchObject({
      result: { status: 'owner' },
    });
    const overlay = resolvePlugins.mock.calls[0]?.[4]?.packageOverlay;
    expect(overlay?.packageDigest).toBe(digest);
    expect(overlay?.resources.map((entry) => entry.resourceId)).toEqual([
      'bound',
    ]);
    expect(await packaged(['bound', 'other'])).toMatchObject(refused);
    expect(await packaged(['bound'], `pp:v1:${'a'.repeat(43)}`)).toMatchObject(
      refused,
    );
    const file = join(overlay?.resources[0]?.rootPath ?? '', 'SKILL.md');
    chmodSync(file, 0o600);
    writeFileSync(file, 'changed');
    expect(await packaged(['bound'])).toMatchObject(refused);
    expect(resolvePlugins).toHaveBeenCalledTimes(1);
  });

  it('loads in the daemon only the published copies the app names, unchanged', async () => {
    const store = new CodexCapabilityStore(world.dataDir);
    const published = await store.publishRoot({
      files: { 'skills/a/SKILL.md': 'A skill' },
    });
    const file = join(published.path, 'skills', 'a', 'SKILL.md');
    cleanups.push(() => {
      for (const dir of [
        published.path,
        join(published.path, 'skills'),
        dirname(file),
      ])
        chmodSync(dir, 0o700);
      rmSync(published.path, { recursive: true, force: true });
    });
    let named = published.contentId;
    const requests: unknown[] = [];
    const digest = `pp:v1:${'a'.repeat(43)}`;
    const { codex: ports } = createDaemonPipelineOwnerPorts(
      {
        request: (
          body,
          step,
        ): ReturnType<
          Parameters<typeof createDaemonPipelineOwnerPorts>[0]['request']
        > => {
          requests.push({ body, step });
          return Promise.resolve({
            result: {
              status: 'owner',
              value: {
                kind: 'codex.plugins',
                resolved: {
                  rootContentIds: [named],
                  mcpAuthorityIds: [],
                  legacyMcpAuthorityIds: [],
                  warnings: ['kept'],
                },
              },
            },
            values: {
              requestId: 'request-1',
              codexPlugins: {
                mcpServers: { docs: { url: 'http://127.0.0.1:1' } },
              },
            },
          });
        },
      },
      { executionId: RUN, owner: 'personal', codexPlugins: 'owner' },
    );
    const loads = async (): Promise<unknown> =>
      ports.resolvePlugins?.(
        {
          ...prompt(),
          packageOverlay: { packageDigest: digest, resources: [] },
        },
        routeSessionId,
        codexRuntime.getCodexRuntimeService(),
      );
    expect(await loads()).toMatchObject({
      warnings: ['kept'],
      selectedCapabilityRoots: [{ id: published.contentId }],
      codexMcpServers: { docs: { url: 'http://127.0.0.1:1' } },
    });
    expect(requests).toMatchObject([
      {
        body: {
          action: 'owner.codex.plugins',
          routeSessionId,
          selections,
          package: { digest },
        },
        step: { jobId: 'run', stepId: 'review', attempt: 1 },
      },
    ]);
    named = 'e'.repeat(64);
    await expect(loads()).rejects.toThrow();
    named = published.contentId;
    chmodSync(file, 0o600);
    writeFileSync(file, 'Another skill');
    chmodSync(file, 0o400);
    await expect(loads()).rejects.toThrow('digest mismatch');
  });

  it('is refused in a child workflow that needs plugins only its parent was started for', async () => {
    const children = createOwnerChildren(
      {
        request: () =>
          Promise.resolve({
            result: {
              status: 'owner',
              value: {
                kind: 'pipeline.childWorkflow',
                answer: { ask: 'start' },
              },
            },
          }),
      },
      { executionId: RUN, owner: 'personal' },
    );
    for (const kind of ['start', 'resume'] as const) {
      const admitted = (extra: object): Promise<unknown> =>
        children.admit(
          {
            kind,
            depth: 1,
            childExecutionId: randomUUID(),
            step: {
              executionId: RUN,
              jobId: 'run',
              stepId: 'invoke',
              attempt: 0,
              iteration: 1,
            },
            pipelineId: 'codex-child',
            pipeline: parsePipelineText(child([codex])),
            inputs: {},
            ...extra,
          },
          {
            runtime: createElectronExecutionRuntime(),
            repoPath: world.worktreePath,
            env: {},
            options: {
              childPipelines: 'host',
              modelSteps: 'claude_codex',
              codexPlugins: 'owner',
            },
            modelsReady: true,
            codexReady: true,
          },
        );
      expect(await admitted({})).toEqual({});
      const packageDigest = `pp:v1:${'A'.repeat(43)}`;
      await expect(
        admitted({ packageOverlay: { packageDigest, resources: [] } }),
      ).rejects.toThrow("needs something this run wasn't started with");
    }
  });
});

describe('the workflow host in the daemon', () => {
  type Launch = WorkerPipelineHostLaunch;
  const RESUME = 'worker.pipeline.execution.resume';
  const START = 'worker.pipeline.execution.start';
  const REFUSED = { payload: { code: 'worker.pipeline.launchRefused' } };
  const CONTROL_FAILED = { payload: { code: 'worker.pipeline.controlFailed' } };
  const holds = `printf '%s=true\\n' '${brandEnvName('PAUSE')}' >> "$PIPELINE_OUTPUT"`;
  const OWNED: Partial<Launch> = { ownerBound: true, runtimeActions: 'check' };
  let current: PipelineHostModule | undefined;

  const copyOf = (message: unknown): unknown =>
    JSON.parse(JSON.stringify(message));
  function startHost(): void {
    const owner = createPipelineOwnerChannel();
    owner.broker.subscribe(() => undefined);
    current = createPipelineHostModule({
      secrets: refusingExecutionSecretSource,
      serveControls: true,
      owner: { ...owner, ownerSubscribed: () => true },
      supervisor: {
        launch: () => {
          const toHost = new EventEmitter();
          const toCore = new EventEmitter();
          const post = (name: string, value: unknown): void => {
            setImmediate(() => toCore.emit(name, value));
          };
          servePipelineHost({
            inspectProcess: null,
            channel: Object.assign(toHost, {
              postMessage: (message: unknown): void =>
                post('message', copyOf(message)),
              exit: (code: number): void => post('exit', code),
              congested: (): boolean => false,
              onceDrained: (listener: () => void): void => listener(),
              onDisconnect: (): void => undefined,
            }),
          });
          return Object.assign(toCore, {
            postMessage: (message: unknown): void => {
              const data = copyOf(message);
              setImmediate(() => toHost.emit('message', { data }));
            },
            kill: (): boolean => false,
          });
        },
        configure: { dataRoot: dirname(executionsDir) },
        resolveLaunch: (params, execution) =>
          Promise.resolve({
            params,
            launch: execution.pipelineLaunch,
            processEnvironment: execution.childEnvironment,
            ...(params.runScope === 'directory' && {
              projectFolder: world.sourceRepo,
            }),
          }),
      },
    });
  }
  async function restart(): Promise<void> {
    await current?.supervisor.stop();
    startHost();
  }
  beforeEach(startHost);
  afterEach(async () => {
    await current?.supervisor.stop();
    current = undefined;
  });

  const launchOf = (overrides: Partial<Launch> = {}): Launch => ({
    pipeline: { ...parsePipelineText(child([{ run: 'exit 9' }])) },
    cwd: world.worktreePath,
    repoPath: world.worktreePath,
    bundledActionsDir: createElectronExecutionRuntime().bundledActionsDir,
    env: {},
    secretEnv: {},
    ...overrides,
  });
  const context = (operation: string, pipelineLaunch: Launch): unknown => ({
    requestId: randomUUID(),
    metadata: { idempotencyKey: randomUUID() },
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:pipelines',
      authorityId: 'golden',
      interfaceKind: 'desktop',
      grants: [],
    },
    signal: new AbortController().signal,
    execution: {
      childEnvironment: { PATH: process.env.PATH ?? '', LANG: 'C' },
      pipelineLaunch,
      ...(operation !== START && {
        pipelineControl: { secretEnv: {}, env: {} },
      }),
    },
  });
  function ask(
    operation: string,
    params: object,
    launch: Launch,
  ): Promise<unknown> {
    const handlers = new Map<string, unknown>(
      Object.entries(current?.module.handlers.instructions ?? {}),
    );
    const handler = handlers.get(operation);
    if (typeof handler !== 'function') throw new Error(`No ${operation}`);
    return Promise.resolve(
      Reflect.apply(handler, undefined, [params, context(operation, launch)]),
    );
  }
  const resumeIn = (
    executionId: string,
    overrides?: Partial<Launch>,
    requestId: string = randomUUID(),
  ): Promise<unknown> =>
    ask(
      RESUME,
      { requestId, executionId, initiationSource: 'user' },
      launchOf(overrides),
    );
  async function runIn(
    steps: Steps,
    status: ExecutionState['status'],
    overrides: Partial<Launch> = {},
    place: object = {
      runScope: 'worktree',
      workspaceId: GOLDEN_WORKSPACE_ID,
      worktreeId: GOLDEN_WORKTREE_ID,
    },
  ): Promise<ExecutionState> {
    const executionId = randomUUID();
    await ask(
      START,
      {
        executionId,
        pipelineId: 'pipeline',
        definitionSource: 'inline',
        owner: 'personal',
        initiationSource: 'user',
        ...place,
      },
      launchOf({
        pipeline: { ...parsePipelineText(workflow({ run: { steps } })) },
        ...overrides,
      }),
    );
    return waitForExecution(executionsDir, executionId, [status]);
  }
  const once = (name: string): Step => {
    const file = join(world.root, `${name}-${randomUUID()}.once`);
    return {
      id: 'hold',
      run: `if [ ! -f '${file}' ]; then touch '${file}'; ${holds}; fi`,
    };
  };
  const adds = (name: string, steps: Steps): Step => {
    const dir = join(world.worktreePath, '.canopy', 'actions', name);
    return {
      id: 'add',
      run: `mkdir -p '${dir}' && printf '%s' "$ACTION" > '${dir}/action.yml'`,
      env: {
        ACTION: JSON.stringify({ name, runs: { using: 'composite', steps } }),
      },
    };
  };
  const late = (id: string): Step => ({
    id,
    uses: `project/${id}`,
    skip_on_missing_action: true,
  });
  const statusOf = async (id: string): Promise<string> =>
    (await storedRun(id)).status;

  const pausedPair = async (
    after: Step,
    other: object,
  ): Promise<{
    parent: ExecutionState;
    id: string;
    launch: Partial<Launch>;
  }> => {
    const nested = child([once('child'), after]);
    const launch = { childPipelineAuthorizations: [authorize(nested)] };
    const parent = await runIn([invoke(nested)], 'paused', {
      ...launch,
      pipeline: {
        ...parsePipelineText(
          workflow({
            run: { steps: [invoke(nested)] },
            other,
          }),
        ),
      },
    });
    const id = parent.jobs.run?.steps.invoke?.child_execution_id;
    if (!id) throw new Error('Missing paused child');
    await restart();
    return { parent, id, launch };
  };
  const waitOn = (file: string): Step => ({
    id: 'wait',
    run: `echo began >> '${file}'; while [ ! -f '${file}.go' ]; do sleep 0.1; done`,
  });

  it.each([
    ['failed only', 'worker.pipeline.execution.retry', { mode: 'failed_only' }],
    [
      'from the start',
      'worker.pipeline.execution.retry',
      { mode: 'from_start' },
    ],
    [
      'matrix job',
      'worker.pipeline.matrixJob.retry',
      { jobId: 'other', mode: 'failed' },
    ],
  ] as const)(
    'refuses a cancelled parent retry while its child runs: %s',
    async (_name, operation, params): Promise<void> => {
      const file = join(world.root, randomUUID());
      const checked = `${file}.checked`;
      const { parent, id, launch } = await pausedPair(waitOn(file), {
        strategy: { matrix: { target: ['only'] } },
        steps: [
          once('matrix'),
          { id: 'mark', run: `echo ran >> '${checked}'` },
        ],
      });
      const savedRuns = (): string[] =>
        readdirSync(executionsDir)
          .filter((name) => name.endsWith('.json'))
          .sort();
      const retry = (): Promise<unknown> =>
        ask(
          operation,
          { requestId: randomUUID(), executionId: parent.id, ...params },
          launchOf(launch),
        );
      await expect(resumeIn(id, launch)).resolves.toMatchObject({
        outcome: 'started',
      });
      let before: Buffer;
      try {
        await eventually(() => expect(existsSync(file)).toBe(true));
        before = change(
          parent.id,
          pipelineExecutor.cancelPausedExecutionState(parent),
        );
        expect(await statusOf(parent.id)).toBe('cancelled');
        const runs = savedRuns();
        await expect(retry()).rejects.toMatchObject(CONTROL_FAILED);
        expect(await statusOf(id)).toBe('running');
        expect(readFileSync(fileOf(parent.id))).toEqual(before);
        expect(savedRuns()).toEqual(runs);
        expect(existsSync(checked)).toBe(false);
        expect(readFileSync(file, 'utf8')).toBe('began\n');
      } finally {
        writeFileSync(`${file}.go`, '');
        await waitForExecution(executionsDir, id, ['success']);
      }
      expect(readFileSync(fileOf(parent.id))).toEqual(before);
      await expect(retry()).resolves.toMatchObject({ outcome: 'started' });
      await eventually(() => expect(existsSync(checked)).toBe(true));
      expect(readFileSync(checked, 'utf8')).toBe('ran\n');
      await eventually(() =>
        expect(readFileSync(file, 'utf8')).toBe(
          'jobId' in params ? 'began\n' : 'began\nbegan\n',
        ),
      );
    },
  );

  it('refuses to resume a child while another job in its parent runs', async (): Promise<void> => {
    const file = join(world.root, randomUUID());
    const ran = `${file}.ran`;
    const { parent, id, launch } = await pausedPair(
      { id: 'after', run: `echo ran >> '${ran}'` },
      { steps: [once('other'), waitOn(file)] },
    );
    const reason = parent.status_reasons.find(
      ({ source }) => source.job_id === 'other',
    );
    if (!reason) throw new Error('Missing paused job');
    await expect(
      ask(
        RESUME,
        {
          requestId: randomUUID(),
          executionId: parent.id,
          initiationSource: 'user',
          statusReasonIds: [reason.id],
        },
        launchOf(launch),
      ),
    ).resolves.toMatchObject({ outcome: 'started' });
    try {
      await eventually(() => expect(existsSync(file)).toBe(true));
      expect(await statusOf(parent.id)).toBe('running');
      const before = readFileSync(fileOf(id));
      await expect(resumeIn(id, launch)).rejects.toMatchObject(CONTROL_FAILED);
      expect(readFileSync(fileOf(id))).toEqual(before);
      expect(existsSync(ran)).toBe(false);
    } finally {
      writeFileSync(`${file}.go`, '');
      await waitForExecution(executionsDir, parent.id, ['paused']);
    }
    await restart();
    await expect(resumeIn(id, launch)).resolves.toMatchObject({
      outcome: 'started',
    });
    await waitForExecution(executionsDir, id, ['success']);
    expect(readFileSync(ran, 'utf8')).toBe('ran\n');
  });

  it('resumes a child once under its paused parent, counting on from the depth it was saved with', async () => {
    for (const [name, depth, status] of [
      ['shallow', 1, 'success'],
      ['deepest', MAX_NESTED_STEP_DEPTH - 1, 'failure'],
    ] as const) {
      const file = join(world.root, `host-${name}`);
      const leaf = child([{ run: `echo ran >> '${file}'` }]);
      const nested = child([
        once(name),
        {
          id: 'wait',
          run: `echo began >> '${file}'; while [ ! -f '${file}.go' ]; do sleep 0.1; done`,
        },
        invoke(leaf),
      ]);
      const childPipelineAuthorizations = [authorize(nested), authorize(leaf)];
      const parent = await runIn([invoke(nested)], 'paused', {
        childPipelineAuthorizations,
      });
      const id = parent.jobs.run?.steps.invoke?.child_execution_id ?? '';
      expect(await storedRun(id)).toMatchObject({
        status: 'paused',
        parent_execution_id: parent.id,
        nesting_depth: 1,
      });
      await restart();
      change(id, { nesting_depth: depth });
      const before = readFileSync(fileOf(parent.id));
      const requestId = randomUUID();
      const sent = (): Promise<unknown> =>
        resumeIn(id, { childPipelineAuthorizations }, requestId);
      expect(await sent()).toMatchObject({
        outcome: 'started',
        execution: { executionId: id, parentExecutionId: parent.id },
      });
      await eventually(() => expect(existsSync(file)).toBe(true));
      await expect(
        resumeIn(parent.id, { childPipelineAuthorizations }),
      ).rejects.toMatchObject(CONTROL_FAILED);
      writeFileSync(`${file}.go`, '');
      const ended = await waitForExecution(executionsDir, id, [status]);
      await sent();
      expect(readFileSync(file, 'utf8')).toBe(
        status === 'success' ? 'began\nran\n' : 'began\n',
      );
      expect(readFileSync(fileOf(parent.id))).toEqual(before);
      if (status === 'success')
        expect(
          await storedRun(
            ended.jobs.run?.steps.invoke?.child_execution_id ?? '',
          ),
        ).toMatchObject({ parent_execution_id: id, nesting_depth: 2 });
    }
  });

  it('leaves a child as it was when its depth or parent is in doubt, or its launch brings more than its parent gave', async () => {
    const file = join(world.root, 'host-doubt');
    const nested = child([once('doubt'), { run: `echo ran >> '${file}'` }]);
    const childPipelineAuthorizations = [authorize(nested)];
    const parent = await runIn([invoke(nested)], 'paused', {
      childPipelineAuthorizations,
    });
    const id = parent.jobs.run?.steps.invoke?.child_execution_id ?? '';
    await restart();
    const saved = [id, parent.id].map(
      (one) => [fileOf(one), readFileSync(fileOf(one))] as const,
    );
    const stranger = randomUUID();
    for (const [fields, parentFields = {}, launch = {}] of rows<
      [object, object?, Partial<Launch>?]
    >([
      [{ nesting_depth: undefined }],
      [{ nesting_depth: '1' }],
      [{ nesting_depth: MAX_NESTED_STEP_DEPTH }],
      [{ parent_execution_id: stranger }],
      [{}, { parent_execution_id: stranger }],
      [{}, { nesting_depth: 1, parent_execution_id: stranger }],
      [{}, { worktree_id: 'another-worktree' }],
      [{}, { status: 'running' }],
      [
        {},
        {},
        {
          childPipelineAuthorizations: [
            ...childPipelineAuthorizations,
            authorize(child([bash])),
          ],
        },
      ],
      [{}, {}, { ownerBound: true }],
    ])) {
      const before = change(id, fields);
      change(parent.id, parentFields);
      await expect(resumeIn(id, launch)).rejects.toMatchObject(REFUSED);
      expect(readFileSync(fileOf(id))).toEqual(before);
      for (const [path, bytes] of saved) writeFileSync(path, bytes);
    }
    expect(existsSync(file)).toBe(false);
    await resumeIn(id, { childPipelineAuthorizations });
    await waitForExecution(executionsDir, id, ['success']);
    expect(readFileSync(file, 'utf8')).toBe('ran\n');
    expect(await statusOf(parent.id)).toBe('paused');
  });

  it('runs an action an earlier step adds, skips one that never appears, and starts nothing when a job names one that is missing', async () => {
    const [added, never] = ['added', 'never'].map((name) =>
      join(world.root, `host-${name}`),
    );
    const ended = await runIn(
      [
        adds('added', [{ id: 'mark', run: `echo ran > '${added}'` }]),
        late('added'),
        late('gone'),
        { ...late('named'), uses: 'project/${{ inputs.name }}' },
      ],
      'success',
      OWNED,
    );
    expect(ended.jobs.run?.steps).toMatchObject({
      added: { status: 'success' },
      gone: { status: 'skipped' },
      named: { status: 'skipped' },
    });
    expect(existsSync(added ?? '')).toBe(true);
    const runs = readdirSync(executionsDir);
    await expect(
      runIn([{ run: `echo ran > '${never}'` }, unresolved], 'failure', OWNED),
    ).rejects.toMatchObject({
      message: 'Unable to resolve action "builtin/no-such-action"',
    });
    expect(existsSync(never ?? '')).toBe(false);
    expect(readdirSync(executionsDir)).toEqual(runs);
  });

  it('fails a step whose action turned out to need what the run was not started with, before anything after it', async () => {
    const after = join(world.root, 'host-after');
    for (const [name, step, error] of [
      [
        'model',
        { uses: 'builtin/agent-prompt' },
        reachedStepRefusedMessage('builtin/agent-prompt'),
      ],
      [
        'child',
        { uses: 'builtin/run-pipeline' },
        nestedChildRefusedMessage('builtin/run-pipeline'),
      ],
      [
        'typescript',
        { run: 'console.log(1)', shell: 'tsx' },
        reachedStepRefusedMessage('inner'),
      ],
      [
        'message',
        {
          uses: 'builtin/send-agent-message',
          with: { text: 'Hi', model: 'sonnet' },
        },
        reachedStepRefusedMessage('builtin/send-agent-message'),
      ],
      [
        'missing',
        { uses: 'builtin/no-such-action' },
        'Unable to resolve action "builtin/no-such-action"',
      ],
      [
        'itself',
        { uses: 'project/itself' },
        'Nested workflow or composite action depth exceeds maximum depth of 10',
      ],
    ] as const) {
      const marks = { id: 'after', run: `echo ran >> '${after}'` };
      const ended = await runIn(
        [adds(name, [{ id: 'inner', ...step }, marks]), late(name), marks],
        'failure',
        OWNED,
      );
      expect(ended.jobs.run?.steps).toMatchObject({
        add: { status: 'success' },
        [name]: { status: 'failure', error },
      });
    }
    expect(existsSync(after)).toBe(false);
  });

  it('takes a commit, a pull request or an unknown model inside an action only in a run started for models known as it runs, with the model setup', () => {
    const executionRuntime = createElectronExecutionRuntime();
    for (const step of [
      commit,
      pullRequest,
      {
        ...agent,
        with: { prompt: 'hi', model: '${{ steps.pick.outputs.model }}' },
      },
    ]) {
      const refusal = (
        runtimeModels: 'owner' | 'refuse',
        modelsReady: boolean,
      ): string | null =>
        reachedStepAdmissionFor({
          executionId: 'reached',
          pipeline: normalizePipeline(
            parsePipelineText(workflow({ run: { steps: [bash] } })),
          ),
          context: { runtime: executionRuntime, repoPath: world.worktreePath },
          options: {
            hostSteps: 'owner',
            modelSteps: 'claude_codex',
            commitHooks: 'owner',
            runtimeModels,
          },
          nodeReady: true,
          modelsReady,
          codexReady: true,
        })({
          executionId: 'reached',
          step: {
            shell: 'bash',
            continue_on_error: false,
            timeout_minutes: 5,
            skip_on_missing_action: false,
            ...step,
          },
          action: resolveActionRuntime(
            step.uses,
            executionRuntime,
            world.worktreePath,
          ),
          nested: true,
        });
      expect(refusal('owner', true)).toBeNull();
      for (const refused of [refusal('owner', false), refusal('refuse', true)])
        expect(refused).toBe(reachedStepRefusedMessage(step.uses));
    }
  });

  it('retries only the failed work of a shared workflow from its saved copy, checked and read once, and starts nothing when that fails the check or is gone', async () => {
    const executionId = randomUUID();
    const copy = join(executionsDir, executionId, 'shared-pipeline.yaml');
    const output = (name: string): string => join(world.root, `shared-${name}`);
    const writes = (name: string): Step => ({
      id: 'flaky',
      run: `echo ran >> '${output(name)}'`,
    });
    const passing = { id: 'later', run: 'true' };
    const saveCopy = (steps: Steps): void =>
      writeFileSync(copy, workflow({ run: { steps } }));
    const steps = [{ id: 'flaky', run: 'exit 1' }, passing];
    mkdirSync(dirname(copy), { recursive: true });
    saveCopy(steps);
    await ask(
      START,
      {
        executionId,
        pipelineId: 'shared-run',
        definitionSource: 'inline',
        owner: 'personal',
        initiationSource: 'user',
        runScope: 'worktree',
        workspaceId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
      },
      launchOf({
        pipeline: { ...parsePipelineText(workflow({ run: { steps } })) },
        sharedPipelineSource: {
          type: 'shared',
          serverId: 'server-1',
          serverName: 'Cloud',
          remoteId: 'remote-1',
          cachedPipelinePath: copy,
          fetchedAt: new Date(0).toISOString(),
        },
      }),
    );
    await waitForExecution(executionsDir, executionId, ['failure']);
    const failedOnly = (requestId: string = randomUUID()): Promise<unknown> =>
      ask(
        'worker.pipeline.execution.retry',
        { requestId, executionId, mode: 'failed_only' },
        launchOf(),
      );
    const before = readFileSync(fileOf(executionId));
    for (const restarted of [false, true]) {
      if (restarted) await restart();
      saveCopy([writes('unchecked'), { ...agent, id: 'later' }]);
      await expect(failedOnly()).rejects.toMatchObject(REFUSED);
      rmSync(copy);
      await expect(failedOnly()).rejects.toMatchObject(CONTROL_FAILED);
      expect(existsSync(output('unchecked'))).toBe(false);
      expect(readFileSync(fileOf(executionId))).toEqual(before);
    }
    saveCopy([writes('checked'), passing]);
    const { readFile } = fsPromises;
    let reads = 0;
    swap(
      jest.spyOn(fsPromises, 'readFile').mockImplementation(async (...args) => {
        const content = await readFile(...args);
        if (args[0] === copy) {
          reads += 1;
          saveCopy([writes('changed'), { ...agent, id: 'later' }]);
        }
        return content;
      }),
    );
    const answered = { outcome: 'started', execution: { executionId } };
    expect(await failedOnly('shared-retry')).toMatchObject(answered);
    await waitForExecution(executionsDir, executionId, ['success']);
    expect(reads).toBe(1);
    await restart();
    expect(await failedOnly('shared-retry')).toMatchObject(answered);
    expect(existsSync(output('changed'))).toBe(false);
    expect(readFileSync(output('checked'), 'utf8')).toBe('ran\n');
  });

  it('never changes how strict a run is about the tools of Claude while it executes', async () => {
    const done = join(world.root, 'host-strict.go');
    const strict = { ownerBound: true, claudeWorkerStrictMcp: true } as const;
    const { id } = await runIn(
      [{ run: `while [ ! -f '${done}' ]; do sleep 0.05; done` }],
      'running',
      strict,
    );
    try {
      await expect(resumeIn(id, { ownerBound: true })).rejects.toMatchObject(
        CONTROL_FAILED,
      );
      expect(await resumeIn(id, strict)).toMatchObject({
        outcome: 'already_running',
      });
    } finally {
      writeFileSync(done, '');
      await waitForExecution(executionsDir, id, ['success']);
    }
  });

  it('takes a launch for a control only from the desktop that started the daemon', () => {
    for (const operation of CANOPY_PIPELINE_CONTROL_OPERATIONS) {
      const bring = (caller: Partial<CanopyCallerDescriptor>): void =>
        refuseForeignPipelineResumeChanges(operation, {
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:pipelines',
            authorityId: 'golden',
            interfaceKind: 'desktop',
            grants: [],
            ...caller,
          },
          execution: { childEnvironment: {}, pipelineLaunch: launchOf() },
        });
      bring({ dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL });
      for (const other of [
        {},
        { interfaceKind: 'cli', clientInstanceId: 'cli:child' },
        { dispatchTagPrincipal: 'local-desktop-user' },
      ] as const)
        expect(() => bring(other)).toThrow(
          'This workflow run cannot run in the background service.',
        );
    }
  });

  it('resumes a project folder run or starts it over only in the folder it was saved with, and only naming the plan it edits there', async () => {
    const place = {
      runScope: 'directory',
      workspaceId: GOLDEN_WORKSPACE_ID,
      worktreeId: null,
    };
    const here = { cwd: world.sourceRepo, repoPath: world.sourceRepo };
    const file = join(world.root, 'host-folder');
    const { id } = await runIn(
      [{ run: `echo ran >> '${file}'` }],
      'success',
      here,
      place,
    );
    const held = await runIn([once('folder')], 'paused', here, place);
    await restart();
    const paused = readFileSync(fileOf(held.id));
    await expect(resumeIn(held.id)).rejects.toMatchObject(CONTROL_FAILED);
    expect(readFileSync(fileOf(held.id))).toEqual(paused);
    await resumeIn(held.id, here);
    await waitForExecution(executionsDir, held.id, ['success']);
    const before = readFileSync(fileOf(id));
    const startOver = async (over: string, cwd: string): Promise<unknown> =>
      ask(
        'worker.pipeline.execution.retry',
        {
          requestId: over,
          executionId: id,
          mode: 'from_start',
          newExecutionId: over,
        },
        launchOf({ cwd, repoPath: cwd }),
      );
    await expect(
      startOver('elsewhere', world.worktreePath),
    ).rejects.toMatchObject(CONTROL_FAILED);
    change(id, {
      event_data: {
        plan_ready: { plan_path: join(world.sourceRepo, 'plan.md') },
      },
    });
    await expect(
      startOver('unnamed-plan', world.sourceRepo),
    ).rejects.toMatchObject(CONTROL_FAILED);
    writeFileSync(fileOf(id), before);
    for (const refused of ['elsewhere', 'unnamed-plan'])
      expect(existsSync(fileOf(refused))).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('ran\n');
    expect(await startOver('folder-over', world.sourceRepo)).toMatchObject({
      outcome: 'started',
      execution: { executionId: 'folder-over' },
    });
    await waitForExecution(executionsDir, 'folder-over', ['success']);
    expect(readFileSync(file, 'utf8')).toBe('ran\nran\n');
  });
});

describe('where a run the daemon took goes on', () => {
  const REMOTE: PipelineControlBrings = { remoteCommand: true };
  const LAUNCHED = 'daemon, with a new launch';
  const WORKER = { desktopNodeRuntime: true };
  const MODELS = { ...WORKER, ownerBound: true, modelSteps: true };
  const pythonAction = (name: string, repo?: string): Step =>
    action(name, { using: 'python', main: 'main.py' }, {}, repo);
  const noRuntime = (): unknown =>
    nodeLookup.mockRejectedValue(new Error(NO_TSX));
  let paused: ExecutionState;
  let refusal: unknown;
  beforeEach(async () => {
    paused ??= await pausedRun('worker');
    route({
      selectDaemonPipeline: () => false,
      selectDaemonPipelineControl: () => true,
      controlPipelineInDaemon: send,
    });
  });

  interface Control {
    readonly mark?: object | string;
    readonly brings?: PipelineControlBrings;
    readonly stored?: object;
    readonly lost?: boolean;
    readonly failedOnly?: boolean;
    readonly defaults?: object;
    readonly noApp?: string;
  }
  async function control(steps: Steps, how: Control = {}): Promise<string> {
    const { id, pipeline_snapshot } = paused;
    const { run: job } = pipeline_snapshot.jobs;
    writeFileSync(
      fileOf(id),
      JSON.stringify({
        ...paused,
        pipeline_snapshot: {
          ...pipeline_snapshot,
          jobs: {
            run: {
              ...job,
              steps: [...(job?.steps.slice(0, 2) ?? []), ...steps],
              ...(how.defaults && { defaults: how.defaults }),
            },
          },
        },
        ...how.stored,
      }),
    );
    mark(id, how.mark ?? WORKER);
    const noApp = join(executionsDir, id, 'host', 'no-app-run.json');
    rmSync(noApp, { force: true });
    if (how.noApp !== undefined) {
      writeFileSync(noApp, how.noApp);
      await daemonRoute.forgetDaemonRun(executionsDir, id);
    }
    send
      .mockReset()
      .mockResolvedValue(
        how.lost ? null : { outcome: 'updated', state: paused },
      );
    const launch = jest.fn(() =>
      Promise.resolve({ outcome: 'updated' as const, state: paused }),
    );
    refusal = undefined;
    const requestId = `worker-${Math.random()}`;
    const where = await controlPipelineThroughLocalWorker(
      how.failedOnly
        ? {
            operation: 'worker.pipeline.execution.retry',
            params: { requestId, executionId: id, mode: 'failed_only' },
          }
        : {
            operation: 'worker.pipeline.execution.resume',
            params: { requestId, executionId: id, initiationSource: 'user' },
          },
      launch,
      'client',
      [],
      how.brings,
    ).then(
      () => {
        if (launch.mock.calls.length) return 'app';
        return send.mock.calls[0]?.[1].launch ? LAUNCHED : 'daemon';
      },
      (error: unknown) => {
        refusal = error;
        return error instanceof DaemonWorkerControlRefusedError
          ? error.reason
          : String(error);
      },
    );
    expect({
      where,
      sent: send.mock.calls.length,
      ran: launch.mock.calls.length,
      marked: (await readMark(id)) !== null,
    }).toEqual({
      where,
      sent: where.startsWith('daemon') || (how.lost && how.noApp) ? 1 : 0,
      ran: where === 'app' ? 1 : 0,
      marked: where !== 'app' && how.noApp === undefined,
    });
    return where;
  }
  type Row = readonly [steps: Steps, where: string, how?: Control];
  async function expectEach(rows: readonly Row[]): Promise<void> {
    const went: Row[] = [];
    for (const [steps, , how] of rows)
      went.push([steps, await control(steps, how), how]);
    expect(went).toEqual(
      rows.map(([steps, where, how]) => [steps, where, how]),
    );
  }

  const hinted = (hint: string): Step => ({
    ...nodeStep,
    log_format_hint: hint,
  });
  it('stays with plain steps, brings a new launch when needed and keeps the mark if the runtime is missing', async () => {
    const hintedTs = {
      id: 'hinted-ts',
      uses: 'builtin/hello-world-ts',
      log_format_hint: 'agent',
    };
    const hintedAction = action(
      'hinted-tsx',
      { using: 'tsx', main: 'index.ts' },
      { log_format_hint: 'agent' },
    );
    const throughRuntime: Steps = [
      tsx,
      nodeStep,
      agent,
      composite('agent-then-tsx', [agent, tsx]),
      hintedTs,
      hintedAction,
      composite('agent-then-hinted', [agent, hintedTs]),
    ];
    await expectEach([
      [[bash], 'daemon'],
      [[bash, tsx], 'daemon'],
      [
        [{ id: 'inherited', run: 'console.log(1)' }],
        'daemon',
        { defaults: { run: { shell: 'tsx' } } },
      ],
      [[nodeStep], 'daemon'],
      [[bash, agent], LAUNCHED],
      [[agent, tsx], LAUNCHED],
      ...throughRuntime.slice(3).map((step): Row => [[step], LAUNCHED]),
      [[tsx], LAUNCHED, { mark: {} }],
      [[nodeStep], LAUNCHED, { mark: {} }],
      [[composite('hint-padded', [hinted(' agent ')])], LAUNCHED],
      [[unresolved], 'daemon', { mark: { ...WORKER, runtimeActions: true } }],
    ]);
    noRuntime();
    await expectEach([
      [[bash], 'daemon'],
      ...throughRuntime.map((step): Row => [[step], 'unchecked_step']),
      [[agent, tsx], 'unchecked_step'],
      [[nodeStep], 'unchecked_step', { lost: true }],
    ]);
    expect(refusal).toMatchObject({
      message: DAEMON_WORKER_CONTROL_REFUSED_MESSAGE,
      refusalCause: { message: NO_TSX },
    });
  });

  it('refuses unchecked steps and keeps the mark', async () => {
    const steps: Steps = [
      unresolved,
      dynamic,
      { ...dynamic, log_format_hint: 'agent' },
      { ...groupStep, log_format_hint: 'agent' },
      { ...tsx, log_format_hint: 'agent' },
      { id: 'fish', run: 'echo ok', shell: 'fish' },
      { id: 'empty' },
      { id: 'empty-run', run: '' },
      { ...bash, id: 'both', uses: 'builtin/notify' },
      composite('hint-unknown', [hinted('nope')]),
    ];
    await expectEach(steps.map((step): Row => [[step], 'unchecked_step']));
  });

  it.each(
    [unresolved, dynamic, { id: 'empty-run', run: '' }].map((step, at) => ({
      step,
      at,
    })),
  )(
    'refuses unchecked $step.id alongside an agent step',
    async ({ step, at }) => {
      await expectEach([
        [[step, agent], 'unchecked_step'],
        [[agent, step], 'unchecked_step'],
        [[composite(`agent-then-${at}`, [agent, step])], 'unchecked_step'],
      ]);
    },
  );

  it('checks a run that only the app hosts as strictly, and trusts nothing in a damaged mark', async () => {
    const hostOnly = { mark: { ownerBound: true } };
    await expectEach([
      [[bash, groupStep], 'daemon', hostOnly],
      [[groupStep, agent], LAUNCHED, hostOnly],
      [[groupStep, unresolved], 'unchecked_step', hostOnly],
      [[groupStep, dynamic], 'unchecked_step', hostOnly],
    ]);
    for (const text of [
      '{"version":1,"ownerBound":tr',
      '{"version":1,"ownerBound":true}\n',
      '{"version":1,"ownerBound":false,"modelSteps":true,"commitHooks":false,"damaged":true}\n',
      '{"version":2,"ownerBound":true,"modelSteps":false,"commitHooks":false}\n',
      '{"version":1,"ownerBound":true,"modelSteps":true,"commitHooks":false,"codexPlugins":"owner"}\n',
    ]) {
      await expectEach([
        [[unresolved], 'unchecked_step', { mark: text }],
        [[groupStep], 'unchecked_step', { mark: text }],
      ]);
      expect(await readMark(paused.id)).toMatchObject({
        damaged: true,
        ownerBound: false,
      });
    }
  });

  it('checks the checkout it goes on in, and brings a launch for that one when the checkout moved', async () => {
    const at = (path: string, extra: object = {}): object => ({
      repo_path: path,
      cwd: path,
      execution_checkout_root: path,
      target: { ...paused.target, path },
      ...extra,
    });
    const inFolder = (path: string, extra: object = {}): object =>
      at(path, {
        scope: 'directory',
        target: { scope: 'directory', path },
        ...extra,
      });
    const [retained, elsewhere, here] = ['retained', 'elsewhere', 'here'].map(
      (name) => {
        const path = join(world.root, name);
        mkdirSync(path);
        return path;
      },
    );
    const linked = join(world.root, 'linked-checkout');
    symlinkSync(world.worktreePath, linked, 'junction');
    const file = join(world.root, 'not-a-folder');
    writeFileSync(file, '');
    const gone = join(world.root, 'gone');
    const onlyRetained = pythonAction('only-retained', retained);
    const both = pythonAction('both-checkouts', retained);
    pythonAction('both-checkouts');
    const onlyHere = pythonAction('only-here');
    const onlyThere = pythonAction('only-there', elsewhere);
    const there = { brings: { ...REMOTE, repoPath: elsewhere } };
    await expectEach([
      [[onlyRetained], 'unchecked_step', { stored: at(retained ?? '') }],
      [[bash], 'daemon', { stored: at(linked) }],
      [
        [onlyRetained],
        'unchecked_step',
        { brings: REMOTE, stored: { repo_path: undefined, cwd: retained } },
      ],
      [[unresolved], 'unchecked_step', { brings: REMOTE }],
      [[onlyHere], 'unchecked_step', there],
      [[onlyThere], 'daemon', there],
    ]);
    expect(send.mock.calls[0]?.[1]).toMatchObject({
      remoteCommand: true,
      repoPath: elsewhere,
    });
    await expectEach([[[both], LAUNCHED, { stored: at(retained ?? '') }]]);
    const relaunched = send.mock.calls[0]?.[1].launch?.pipelineLaunch;
    expect(relaunched?.cwd).toBe(paused.cwd);
    expect(JSON.stringify(relaunched)).not.toContain(retained);
    const missing = { code: 'ENOENT' };
    for (const [stored, cause, brings] of rows<
      [object, object, PipelineControlBrings?]
    >([
      [inFolder(gone), missing],
      [inFolder(gone), missing, REMOTE],
      [inFolder(here ?? '', { repo_path: gone }), missing],
      [inFolder(here ?? '', { execution_checkout_root: gone }), missing],
      [
        inFolder(here ?? '', { repo_path: file }),
        { message: textWith('Not a folder') },
      ],
      [
        {
          worktree_id: 'no-such-worktree',
          target: { ...paused.target, worktree_id: 'no-such-worktree' },
        },
        {},
      ],
    ])) {
      await expectEach([[[bash], 'unchecked_step', { stored, brings }]]);
      expect(refusal).toMatchObject({ refusalCause: cause });
    }
  });

  it('is counted once by where it went and why, without a word of the run, and not when it was refused', async () => {
    const routes = swap(
      jest
        .spyOn(routeTelemetry, 'recordDaemonRoute')
        .mockImplementation(() => undefined),
    );
    for (const [step, how, reason] of rows<[Step, Control, string?]>([
      [bash, {}, 'served'],
      [tsx, { mark: {} }, 'served'],
      [agent, { mark: { ...WORKER, modelSteps: true } }, 'served'],
      [unresolved, {}],
    ])) {
      routes.mockClear();
      await control([step], how);
      expect([step, routes.mock.calls]).toEqual([
        step,
        reason ? [['workflow_controls', reason]] : [],
      ]);
    }
    expect(
      routeTelemetry.daemonRouteLabels('workflow_controls', world.root),
    ).toMatchObject({ route_reason: 'other' });
  });

  describe('for a failed-only retry of a shared workflow', () => {
    const copy = (): string => join(world.root, 'shared-copy.yaml');
    const save = (steps: Steps, job = 'run'): void =>
      writeFileSync(copy(), workflow({ [job]: { steps } }));
    const retried = (how: Control = {}): Control => ({
      ...how,
      failedOnly: true,
      stored: {
        shared_pipeline_source: {
          type: 'shared',
          serverId: 'server-1',
          serverName: 'Cloud',
          remoteId: 'remote-1',
          cachedPipelinePath: copy(),
          fetchedAt: new Date(0).toISOString(),
        },
        ...how.stored,
      },
    });
    const cursor = {
      ...agent,
      with: { prompt: 'hi', model: 'cursor-default' },
    };

    it('is checked on the saved copy it runs, never on the steps the run had', async () => {
      for (const how of [{}, { brings: REMOTE }, { mark: MODELS }]) {
        save([bash]);
        await expectEach([[[unresolved], 'daemon', retried(how)]]);
        if (how.mark) continue;
        save([unresolved]);
        await expectEach([[[bash], 'unchecked_step', retried(how)]]);
      }
      save([bash, cursor]);
      const appTurns = { ...MODELS, modelProviders: true, appTurns: [] };
      await expectEach([[[bash], 'app', retried({ mark: appTurns })]]);
      const plainChild = child([bash]);
      save([invoke(plainChild)]);
      const stored = {
        child_pipeline_authorizations: [authorize(plainChild)],
      };
      await expectEach([[[invoke(plainChild)], 'app', retried({ stored })]]);
      turnOffClaudeWorkers();
      const owned = { mark: { ...WORKER, modelSteps: true } };
      await recordDaemonLaunchCatalog(
        executionsDir,
        paused.id,
        freshPinModelRegistrySnapshot('pipeline-launch'),
      );
      save([bash, codex]);
      await expectEach([[[bash], 'daemon', retried(owned)]]);
      save([bash, agent]);
      await expectEach([[[bash], LAUNCHED, retried(owned)]]);
      expect(send.mock.calls[0]?.[1].launch?.pipelineLaunch).toMatchObject({
        claudeWorkerStrictMcp: true,
      });
    });

    it('brings a launch built from the copy it checked, even when that file changes after the check', async () => {
      save([tsx]);
      nodeLookup.mockImplementation(() => {
        save([unresolved]);
        return Promise.resolve(tsxRuntime);
      });
      await expectEach([[[bash], LAUNCHED, retried({ mark: {} })]]);
      expect(send.mock.calls[0]?.[1].launch?.pipelineLaunch).toMatchObject({
        nodeProcess: tsxRuntime.nodeProcess,
        pipeline: { jobs: { run: { steps: [{ id: 'tsx' }] } } },
      });
    });

    it('is refused with a clear answer when its copy is missing, damaged or lost a job of the run', async () => {
      for (const [damage, cause] of rows<[() => void, string]>([
        [
          (): void => rmSync(copy(), { force: true }),
          'cached snapshot file is unavailable',
        ],
        [
          (): void => writeFileSync(copy(), 'jobs: [unclosed'),
          'unexpected end of the stream',
        ],
        [(): void => save([bash], 'other'), 'no longer defines job "run"'],
      ]))
        for (const how of [{}, { mark: MODELS }]) {
          damage();
          await expectEach([[[bash], 'shared_workflow_retry', retried(how)]]);
          expect(refusal).toMatchObject({
            message: DAEMON_WORKER_CONTROL_SHARED_RETRY_MESSAGE,
          });
          expect(
            String(Reflect.get(Object(refusal), 'refusalCause')),
          ).toContain(cause);
        }
    });
  });

  it('goes back only to core-daemon when that started the run with no app', async () => {
    const noApp = '{}';
    await expectEach([
      [[groupStep], 'daemon', { noApp }],
      [[groupStep], 'daemon', { noApp, failedOnly: true }],
      [
        [groupStep],
        `Error: ${DAEMON_NO_APP_RUN_LOST_MESSAGE}`,
        { noApp: '{', lost: true },
      ],
      [
        [groupStep],
        `Error: ${DAEMON_NO_APP_RUN_APP_ONLY_MESSAGE}`,
        { noApp, brings: REMOTE },
      ],
    ]);
  });

  describe('with steps of models that only the app runs', () => {
    const model = 'cursor-default';
    const prompt = (named: string): Step => ({
      ...agent,
      id: 'turn',
      with: { prompt: 'hi', model: named },
    });
    const turn = {
      jobId: 'run',
      stepIndex: 2,
      stepId: 'turn',
      action: 'agent-prompt',
      model,
    };
    const listing = (appTurns: readonly object[] = []): Control => ({
      mark: { ...MODELS, modelProviders: true, appTurns },
    });
    const launched = (listsAppTurns: boolean): Promise<void> =>
      recordDaemonLaunchCatalog(
        executionsDir,
        paused.id,
        {},
        false,
        listsAppTurns,
      );
    beforeEach(() => launched(true));

    it('is checked again as those steps now are: one two actions deep goes to the app', async () => {
      const outer = { ...composite('turn-outer', [prompt(model)]), id: 'turn' };
      for (const failedOnly of [false, true])
        await expectEach([
          [[outer], 'daemon', { ...listing([turn]), failedOnly }],
        ]);
      composite('turn-inner', [prompt(model)]);
      composite('turn-outer', [{ id: 'inner', uses: 'project/turn-inner' }]);
      for (const failedOnly of [false, true])
        await expectEach([
          [[outer], 'app', { ...listing([turn]), failedOnly }],
        ]);
    });

    it('is checked with the inputs a resume brings', async () => {
      const step = prompt('${{ inputs.model }}');
      const from = (
        first: string,
        inputs: Record<string, string>,
        listed: readonly object[],
      ): Control => ({
        ...listing(listed),
        stored: { inputs: { model: first, note: 'old' } },
        brings: { ...REMOTE, inputs },
      });
      await expectEach([
        [[step], 'app', from(model, { model: 'cursor:other' }, [turn])],
        [[step], 'daemon', from(model, { model: 'retired' }, [turn])],
        [[step], 'daemon', from(model, { note: 'new' }, [turn])],
        [[step], 'app', from('sonnet', { model }, [])],
        [[step], 'daemon', from('sonnet', { model: 'haiku' }, [])],
      ]);
      await launched(false);
      const older = { ...from('sonnet', { model }, []), mark: MODELS };
      await expectEach([[[step], 'daemon', older]]);
    });

    it('is found behind a child that runs in another folder', async () => {
      const stored: ExecutionState = {
        ...paused,
        pipeline_snapshot: normalizePipeline(
          parsePipelineText(
            workflow({
              run: {
                steps: [
                  {
                    uses: 'builtin/run-pipeline',
                    target: { scope: 'global' },
                    with: { pipeline: 'child.yaml' },
                  },
                  prompt(model),
                ],
              },
            }),
          ),
        ),
      };
      const placed = [];
      for (const appTurns of [undefined, [{ ...turn, stepIndex: 1 }]])
        placed.push(
          await daemonAppTurnsTarget(stored, createElectronExecutionRuntime(), {
            mark: {
              ...plainMark,
              ownerBound: true,
              modelSteps: true,
              childWorkflows: true,
              childFolders: true,
              ...(appTurns && { modelProviders: true, appTurns }),
            },
          }),
        );
      expect(placed).toEqual(['app', 'daemon']);
    });
  });

  it('brings a new launch once commits prefer Codex for a run whose models are known only as it runs', async () => {
    const how = {
      mark: { ...MODELS, commitHooks: true, runtimeModels: true },
    };
    await expectEach([[[bash], 'daemon', how]]);
    await prefer('commitGenerationModel', 'gpt-5.5');
    await expectEach([[[bash], LAUNCHED, how]]);
  });

  describe('with Claude workers moved to the terminal', () => {
    const owned = { mark: { ...WORKER, modelSteps: true } };
    beforeEach(async () => {
      turnOffClaudeWorkers();
      await saveCatalog(freshPinModelRegistrySnapshot('pipeline-launch'));
    });
    const saveCatalog = (
      catalog: Parameters<typeof recordDaemonLaunchCatalog>[2],
    ): Promise<unknown> =>
      recordDaemonLaunchCatalog(executionsDir, paused.id, catalog);

    it('leaves Codex, shell and TypeScript work to the launch the daemon has, and brings a strict one for Claude work', async () => {
      const source = child([bash]);
      const authorized = {
        ...owned,
        stored: {
          child_pipeline_authorizations: [authorize(source)],
        },
      };
      await expectEach([
        [[bash], 'daemon', owned],
        [[bash, tsx], 'daemon', owned],
        [[codex], 'daemon', owned],
        [[bash, codex], 'daemon', authorized],
        [[agent], LAUNCHED, owned],
        [[codex, invoke(source)], LAUNCHED, authorized],
      ]);
      noRuntime();
      await expectEach([[[tsx], 'unchecked_step', owned]]);
    });

    it('goes by the models known when the run started, not only those known now', async () => {
      initCodexModels([]);
      const launched = freshPinModelRegistrySnapshot('pipeline-launch');
      initCodexModels([{ id: 'gpt-5.5', label: 'GPT 5.5' }]);
      for (const catalog of [launched, undefined]) {
        await saveCatalog(catalog);
        await expectEach([[[codex], LAUNCHED, owned]]);
      }
    });

    it('brings a new launch for a Codex run whose saved agent was a Claude one', async () => {
      const recovering = (harness?: string): Control => ({
        ...owned,
        stored: {
          jobs: {
            run: {
              ...paused.jobs.run,
              steps: {
                ...paused.jobs.run?.steps,
                codex: {
                  status: 'paused',
                  outputs: {},
                  agent_recovery: {
                    version: harness ? 2 : 1,
                    reason_id: randomUUID(),
                    action: 'agent-prompt',
                    provider: 'claude',
                    ...(harness && { harness }),
                    step_id: 'codex',
                    session_id: 'session-1',
                    had_agent_activity: true,
                    strategy: 'continue_session',
                    recovery_count: 0,
                    paused_at: new Date(0).toISOString(),
                    failure_message: 'Usage limit',
                  },
                },
              },
            },
          },
        },
      });
      await expectEach([
        [[codex], LAUNCHED, recovering('claude')],
        [[codex], LAUNCHED, recovering()],
        [[codex], 'daemon', recovering('codex')],
      ]);
    });

    it('leaves a pull request step to the launch the daemon has only when that gave it the work', async () => {
      connect(
        daemon(() => Promise.reject(new Error('Unexpected daemon call'))),
      );
      const took = (extra: object = {}): Control => ({
        mark: { ...MODELS, repositoryActions: true, ...extra },
      });
      const pull = { ...pullRequest, with: { pr_model: 'sonnet' } };
      const committed = { ...commit, with: { commit_model: 'haiku' } };
      const nested = composite('nested-pull-request', [pull]);
      await expectEach([
        [[pull], 'daemon', took()],
        [[committed, pull], 'daemon', took({ commitHooks: true })],
        [
          [{ ...pull, with: { pr_model: 'gpt-5.5' } }],
          'daemon',
          took({ modelProviders: true }),
        ],
        [[pull], LAUNCHED, { mark: MODELS }],
        [[committed, pull], LAUNCHED, took()],
        [[nested], LAUNCHED, took()],
        [[pull, nested], LAUNCHED, took()],
        [[{ ...pull, with: { pr_model: 'gpt-5.5' } }], LAUNCHED, took()],
        [
          [{ ...pull, with: { pr_model: '${{ matrix.model }}' } }],
          LAUNCHED,
          took(),
        ],
        [[pull, agent], LAUNCHED, took()],
      ]);
    });
  });

  describe('with child workflows', () => {
    const quiet = child([{ run: 'echo ok', shell: 'bash' }]);
    const parent = child([invoke(tsxChild)]);
    const grant = (source: string, nested = false): Grant =>
      authorize(source, {
        cwd: paused.cwd,
        pipelineFileDir: nested ? undefined : paused.pipeline_file_dir,
      });
    const altered = (source: string, nested = false): Grant => ({
      ...grant(source, nested),
      contentHash: '0'.repeat(64),
    });
    async function expectControls(
      source: string | Step,
      grants: readonly Grant[],
      where: string,
      how: Control = {},
    ): Promise<void> {
      const step = typeof source === 'string' ? invoke(source) : source;
      for (const mark of how.mark ? [how.mark] : [WORKER, MODELS])
        for (const failedOnly of how.brings ? [false] : [false, true])
          await expectEach([
            [
              [step],
              where,
              {
                ...how,
                mark,
                failedOnly,
                stored: {
                  child_pipeline_authorizations: grants,
                  ...how.stored,
                },
              },
            ],
          ]);
    }

    it('stays with children it was authorized to start, unchanged', async () => {
      await expectControls(quiet, [grant(quiet)], 'daemon');
      await expectControls(tsxChild, [grant(tsxChild)], 'daemon');
      const again = await send.mock.calls[0]?.[1].relaunch?.();
      expect(again?.pipelineLaunch).toMatchObject({
        tsxRuntime: anyString,
        childPipelineAuthorizations: [grant(tsxChild)],
      });
      await expectControls(
        parent,
        [grant(parent), grant(tsxChild, true)],
        'daemon',
      );
    });

    it('returns to the app when a child or a nested child no longer matches its authorization', async () => {
      await expectControls(quiet, [altered(quiet)], 'app');
      await expectControls(quiet, [grant(tsxChild)], 'app');
      await expectControls(
        parent,
        [grant(parent), altered(tsxChild, true)],
        'app',
      );
      await expectControls(parent, [grant(parent)], 'app');
    });

    it.each([agent, pullRequest, groupStep, unresolved])(
      'returns to the app for a child using $uses, alone or after TypeScript',
      async (step) => {
        for (const steps of [[step], [tsx, step]]) {
          const source = child(steps);
          await expectControls(source, [grant(source)], 'app');
        }
      },
    );

    it('needs the TypeScript runtime from its launch or a new one, with the same children', async () => {
      const grants = [grant(tsxChild)];
      await expectControls(tsxChild, grants, LAUNCHED, { mark: plainMark });
      expect(send.mock.calls[0]?.[1].launch?.pipelineLaunch).toMatchObject({
        tsxRuntime: anyString,
        childPipelineAuthorizations: grants,
      });
      noRuntime();
      await expectControls(tsxChild, [grant(tsxChild)], 'unchecked_step');
    });

    it('is refused when the child is missing, never authorized, or itself what is resumed', async () => {
      const started = {
        id: 'started',
        uses: 'builtin/run-pipeline',
        with: { pipeline: 'no-such-child.yaml' },
      };
      await expectControls(
        started,
        [grant(quiet)],
        `Error: ${backgroundExecutionDeniedMessage('unsupported-target')}`,
      );
      await expectControls(quiet, [grant(quiet)], 'child_workflows', {
        mark: WORKER,
        stored: { parent_execution_id: 'parent', parent_step_id: 'invoke' },
      });
      const alone = { mark: WORKER };
      const unknown = {
        request: 'child',
        identity: 'user:child',
        contentHash: `sha256:${'0'.repeat(64)}`,
      };
      for (const brings of [undefined, REMOTE])
        await expectEach([
          [
            [bash],
            'child_workflows',
            {
              ...alone,
              brings,
              stored: { child_pipeline_authorizations: [unknown] },
            },
          ],
        ]);
      await expectEach([
        [[invoke(quiet)], 'child_workflows', alone],
        [[unresolved, invoke(quiet)], 'child_workflows', alone],
        [
          [composite('child-inside', [unresolved, started])],
          'child_workflows',
          alone,
        ],
      ]);
      expect(refusal).toMatchObject({
        message: DAEMON_WORKER_CONTROL_CHILD_WORKFLOWS_MESSAGE,
      });
    });

    it('checks children in the folder a resume brings, and moves to the app when that is outside the checkout', async () => {
      const inside = join(world.worktreePath, 'member');
      const outside = join(world.root, 'outside');
      for (const path of [inside, outside]) mkdirSync(path);
      const stored = child([pythonAction('child-stored')]);
      const brought = child([pythonAction('child-brought', inside)]);
      const bring = (brings: object): Control => ({
        brings: { ...REMOTE, ...brings },
      });
      await expectControls(
        stored,
        [grant(stored)],
        'app',
        bring({ repoPath: inside }),
      );
      await expectControls(
        brought,
        [grant(brought)],
        'daemon',
        bring({ repoPath: inside }),
      );
      expect(send.mock.calls[0]?.[1]).toMatchObject({ repoPath: inside });
      for (const [brings, where] of [
        [{ cwd: inside }, 'daemon'],
        [{ cwd: outside }, 'app'],
        [{ repoPath: outside }, 'app'],
        [{ cwd: outside, repoPath: inside }, 'app'],
        [{ repoPath: join(world.worktreePath, 'gone') }, 'app'],
      ] as const)
        await expectControls(quiet, [grant(quiet)], where, {
          ...bring(brings),
          mark: MODELS,
        });
    });
  });
});

it.each(['success', 'running'] as const)(
  'waits before asking the daemon again for the events of a %s run it was refused',
  async (status) => {
    const state: ExecutionState = {
      id: 'refused-events',
      version: 10,
      pipeline_id: 'notifications',
      pipeline_snapshot: normalizePipeline(parsePipelineText(plain)),
      status,
      jobs: {},
      job_definitions: {},
      job_groups: {},
      started_at: new Date().toISOString(),
      cwd: world.worktreePath,
      env: {},
      inputs: {},
      pending_pauses: [],
      status_reasons: [],
    };
    swap(
      jest
        .spyOn(executionStore, 'loadExecutionState')
        .mockResolvedValue({ ...state, status: 'success' }),
    );
    const openEvents = jest
      .fn()
      .mockRejectedValue(new Error('No free registrations'));
    const handle = new DaemonPipelineExecutionHandle({
      executionId: state.id,
      initialState: state,
      executionsDir,
      openEvents,
      cancel: jest.fn(),
      deliverEvent: jest.fn(),
      deliverOutput: jest.fn(),
      sweep: jest.fn(),
      reopenDelayMs: 100,
    });
    jest.useFakeTimers();
    try {
      handle.follow();
      const asked: number[] = [];
      for (const ms of [99, 1, 10_000]) {
        await jest.advanceTimersByTimeAsync(ms);
        asked.push(openEvents.mock.calls.length);
      }
      expect(asked).toEqual([1, 2, status === 'running' ? 3 : 2]);
    } finally {
      jest.useRealTimers();
    }
  },
);

it('gives up saving the runs of the daemon ten seconds into a quit, and a late answer changes nothing', async () => {
  const answer = Promise.withResolvers<unknown>();
  const instruction = jest.fn<Promise<unknown>, unknown[]>(
    () => answer.promise,
  );
  swap(
    jest
      .spyOn(daemonOwner, 'getDaemonPipelineOwnerClient')
      .mockResolvedValue(partial({ instruction })),
  );
  jest.useFakeTimers({
    doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
  });
  const flush = async (): Promise<void> => {
    for (let turn = 0; turn < 50; turn += 1) {
      await jest.advanceTimersByTimeAsync(0);
      await new Promise<void>((done) => setImmediate(done));
    }
  };
  try {
    const outcomes: string[] = [];
    const failures: unknown[] = [];
    const checkpoint = checkpointPipelinesThroughLocalWorker().then(
      () => outcomes.push('saved'),
      (error: unknown): void => {
        failures.push(error);
        outcomes.push('failed');
      },
    );
    for (let turn = 0; turn < 20 && !instruction.mock.calls.length; turn += 1)
      await flush();
    const sentAt = Date.now();
    await jest.advanceTimersByTimeAsync(9_999);
    await flush();
    expect(outcomes).toEqual([]);
    await jest.advanceTimersByTimeAsync(1);
    await flush();
    answer.resolve({ checkpointedCount: 1 });
    await flush();
    await checkpoint;
    expect(failures).toEqual([
      new Error('The background service did not pause workflow runs in time.'),
    ]);
    expect(outcomes).toEqual(['failed']);
    expect(instruction.mock.calls).toEqual([
      [
        'worker.pipeline.recovery.checkpoint',
        { requestId: anyString },
        {
          metadata: {
            idempotencyKey: partial<unknown>(
              Reflect.get(Object(instruction.mock.calls[0]?.[1]), 'requestId'),
            ),
            deadlineAt: new Date(sentAt + 10_000).toISOString(),
          },
        },
      ],
    ]);
  } finally {
    jest.useRealTimers();
  }
});

it('leaves no secret in the ledger, run records or logs, and shows it masked in step output', () => {
  expectNoSecretStored();
  const output = readdirSync(executionsDir, { recursive: true })
    .map(String)
    .filter((file) => file.endsWith('.log'))
    .map((file) => readFileSync(join(executionsDir, file), 'utf8'));
  expect(output.some((text) => text.includes('***'))).toBe(true);
});
