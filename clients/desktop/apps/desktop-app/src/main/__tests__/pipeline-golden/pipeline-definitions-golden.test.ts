import type * as ArchiveRoute from '../../lib/daemon-automation-run-route';
import type * as ArchiveReadModule from '@canopy/core-runtime/node/automation/run-list';
import type * as ArchiveProtocol from '@canopy/protocol/canopy-core';
import type * as ArchivePaths from '../../lib/paths';
// CAN-5061 golden: pipeline definition list, get and validate results and
// error shapes for every source kind (bundled, user, project, shared and
// curated), through desktop IPC and agent actions. Captured
// on unchanged code before CAN-4139 moves definitions to core ownership.
// Real data root, stores, Git checkout and cloud client; only IPC
// registration and `fetch` are replaced (see ./world.ts). Re-record
// deliberately with
// `pnpm test apps/desktop-app/src/main/__tests__/pipeline-golden -u`
// and review the snapshot diff as a behavior change.
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import {
  GOLDEN_AGENT_INVALID_PIPELINE_YAML,
  GOLDEN_BUNDLED_PIPELINE_ID,
  GOLDEN_INVALID_PIPELINE_YAML,
  GOLDEN_NO_JOBS_YAML,
  GOLDEN_PROJECT_PIPELINE_YAML,
  GOLDEN_UNPARSEABLE_YAML,
  GOLDEN_USER_PIPELINE_YAML,
} from '@canopy/execution-engine/node/pipelines/__tests__/golden-fixtures';
import {
  deleteStoredPipeline,
  getStoredPipeline,
  getStoredPipelinePath,
  listStoredPipelines,
  saveStoredPipeline,
} from '@canopy/execution-engine/pipelines/store';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type * as NodeFs from 'node:fs';
import type * as InvocableInventoryDaemonHelper from '../helpers/invocable-inventory-daemon';
import type * as NodeFsPromises from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { hashPipelinePackageYaml } from '@canopy/desktop-shared/node';
import { app, type IpcMainInvokeEvent } from 'electron';
import { readFile, writeFile } from 'node:fs/promises';
import {
  getProjectPipelinesDir,
  getUserPipelinesDir,
} from '@canopy/execution-engine/pipelines/config-paths';
import type * as BridgeWindow from '../../remote-control/host/bridge-window';
import * as storeModule from '@canopy/execution-engine/pipelines/store';
import * as readStoreModule from '@canopy/execution-engine/pipelines/store-read';
import * as pipelineInstallContext from '../../pipelines/pipeline-install-context';
import type * as ProjectPipelineDiscovery from '../../pipelines/project-pipeline-discovery';
import * as resourceLanes from '../../pipelines/resource-lanes';
import {
  PIPELINE_GRANTS,
  type PipelineDefinitionUpsertParams,
  type PipelineDefinitionUpsertResult,
} from '@canopy/protocol/canopy-core';
import type {
  PipelinePackageManifestV1,
  WorkflowHistoryView,
} from '@canopy/protocol/pipelines';
import type { ShareOperationResult } from '@canopy/protocol/sharing';
import type { SharedAutomationDetail } from '@canopy/protocol/automations';
import * as cloudClient from '../../canopy-cloud/client';
import * as resourceShareContext from '../../lib/resource-share-context';
import { CanopyClientError } from '@canopy/core-client';
import * as directoryFlush from '@canopy/core-platform/directory-flush';
import { StorageOutcomeUnknownError } from '@canopy/core-runtime/storage';
import { createCoreOperationAdapter } from '../../../__tests__/local-core-operation-adapter';
import { computePipelinePackageDigestSync } from '@canopy/execution-engine/node/pipelines/package-contract';
import { pipelineDefinitionOwnerKey } from '@canopy/core-runtime/node/pipeline';
import {
  PIPELINE_DEFINITION_DESKTOP_CALLER,
  clearPipelineDefinitionRemoteLinks,
  saveUserPipeline,
  setPipelineDefinitionRemoteLink,
  setPipelineDefinitionRouteProvider,
  type PipelineDefinitionWriteRoute,
} from '../../canopy-runtime/pipeline-definition-dispatch';
import {
  pendingDefinitionOwner,
  registerPendingDefinitionOwner,
  type PendingDefinitionOwnerRelease,
} from '../../pipelines/daemon-definition-pending-owners';
import { answerDaemonDefinitionOwnerRequest } from '../../pipelines/daemon-definition-owner-requests';
import type { WorkflowProvenanceEvent } from '@canopy/protocol/pipelines';
import {
  getPipelinePluginPreferencesFilePath,
  savePipelinePluginCollectionPreferences,
} from '@canopy/execution-engine/node/pipelines/plugin-collection-store';
import { readPreferencesFile } from '../../lib/preferences-store';
import { workflowAuthorForAgentChat } from '../../lib/workflow-provenance-author';
import {
  getTriggerInputDefs,
  setTriggerInputDefs,
  setTriggerTypes,
  type IPCResult,
  type IPCResultWithOutcome,
  type ExecutionState,
  type PipelineExecutionStartResult,
  type PipelineData,
  type PipelineInfo,
  type PipelinePreferenceLocator,
} from '@canopy/execution-engine/types/pipeline';
import {
  markUserPipelineWorkflowPage,
  personTakeoverHolds,
  pipelineMarkerRefusalMessage,
  readPipelineLocalMetadata,
  recordUserPipelineOwner,
  setUserPipelineAgentAuthorIfCurrent,
  setUserPipelineNativeGrant,
  setUserPipelineOwnerAutomation,
  userPipelinePersonAuthorship,
} from '../../pipelines/pipeline-local-metadata-store';
import { withPipelineListMakers } from '../../pipelines/workflow-provenance-reads';
import {
  IPC_CHANNELS,
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
  type AppAdvisorAction,
  type AppAdvisorActionResponse,
  type AutomationTrigger,
  type InstallAutomationPipelinesResponse,
  type ScheduledActivity,
  type ScheduledActivityRun,
} from '@canopy/desktop-shared/types';
import {
  reviewHeldWorkflowRefusal,
  scheduledUserPipelineId,
  scheduleRunAgentAuthor,
  schedulePersonTakeover,
  inheritedInstallOwner,
  scheduleInstall,
  targetsAgentHiddenPipeline,
} from '../../automations/workflow-schedules';
import {
  nativeGrantContentHash,
  resolvePipelineNativeGrant,
} from '../../automations/chat-automation-native-grant';
import {
  AutomationsService,
  getAutomationsService,
} from '../../automations/service';
import { DEFAULT_ARTIFACT_REPUBLISH_GRANT_DEPS } from '../../automations/artifact-republish-grants';
import type { SharedArtifactHostedClient } from '../../shared-artifacts/hosted-client';
import {
  serializeSharedBotForHash,
  type SharedBotDocument,
  type SharedBotRoutine,
  type SharedBotWorkflowRoutineAction,
} from '@canopy/protocol/bots';
import type { BotSharedUpdateDiff } from '@canopy/protocol/canopy-core';
import { checkSharedBotDocumentInstallable } from '@canopy/pipeline-interop/shared-bot-installable';
import type * as PublicShareClient from '../../canopy-cloud/public-share-client';
import {
  readBotSettings,
  updateBotSettings,
  type BotInstalledFrom,
} from '../../bots/bot-settings';
import { sharedRoutineCreateRequest } from '../../bots/share/bot-routines-install';
import { provenance } from '../../bots/share/import-shared-bot';
import { createMainSharedBotUpdateChecker } from '../../bots/share/main-bot-update';
import type * as SharedBotUpdateLogicLazy from '../../bots/share/shared-bot-update-logic-lazy';
import type * as BotProposalsLazy from '../../lib/bot-proposals-lazy';
import type * as BotProposalsLogic from '../../lib/bot-proposals-logic';
import {
  createSharedBotRoutine,
  sharedWorkflowStores,
} from '../../bots/share/main-bot-share-import';
import {
  installSharedBotWorkflowRoutine,
  SHARED_WORKFLOW_OWNER,
  sharedWorkflowPipelineId,
} from '../../bots/share/bot-workflow-routine-install';
import type * as BotsGate from '../../bots/gate';
import type * as DaemonBotsRoute from '../../lib/daemon-bots-route';
import type { BotRoutineUndoView } from '@canopy/desktop-shared/lib/bot-proposals';
import {
  deriveRoutineChangeLineModel,
  readRoutineChangeToolCall,
} from '@canopy/ui-shared/components/bots';
import { botProposalKeepsOwnRow } from '../../../renderer/src/components/chat/bot-proposal-rows';
import type * as BotProposalsIpc from '../../ipc/bot-proposals';
import { getBotProposalsFilePath } from '../../lib/paths';
import type * as PromptBridge from '../../approvals/prompt-bridge';
import { refusesNativeChatDispatch } from '../../automations/native-chat-dispatch';
import {
  REVIEW_HOLD_ACTION_MESSAGE,
  REVIEW_HOLD_DELETE_MESSAGE,
  REVIEW_HOLD_MOVE_MESSAGE,
  REVIEW_HOLD_OWN_RUN_MESSAGE,
  REVIEW_HOLD_OWN_TURN_ON_MESSAGE,
  REVIEW_HOLD_RUN_MESSAGE,
  REVIEW_HOLD_SAVE_MESSAGE,
  REVIEW_HOLD_TURN_ON_MESSAGE,
  REVIEW_HOLD_UNFINISHED_MESSAGE,
  REVIEW_HOLD_WORKFLOW_ACTION_MESSAGE,
  REVIEW_HOLD_WORKFLOW_MESSAGE,
} from '../../automations/review-hold';
import type * as PipelinePackageService from '../../pipelines/pipeline-package-service';
import { getBotRegistryStore } from '../../bots/store-runtime';
import {
  isBotId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  clearProjectPipelineRemoteMetadataByRemoteId,
  getStoredPipelineBySource,
  writeProjectPipelineRemoteMetadata,
} from '../../pipelines/pipeline-service';
import {
  findCapabilityPackageInstallByOwner,
  upsertCapabilityPackageInstall,
} from '../../pipelines/pipeline-package-install-store';
import {
  getAutomationsFilePath,
  getPipelineAssetsDir,
  getPipelineLocalMetadataFilePath,
  getPipelinePackageInstallStorePath,
  getProjectPipelineShareLinksFilePath,
} from '../../lib/paths';
import * as atomicFile from '@canopy/execution-engine/node/lib/atomic-file';
import {
  convertCreatedSharedBotRoutine,
  createAutomationFromForm,
  updateAutomationFromForm,
} from '../../automations/chat-automation-save';
import {
  isPersonApprovedUserPipeline,
  readApprovedStoredUserPipeline,
  scheduleApprovalFacts,
} from '../../pipelines/pipeline-person-approval';
import * as advisorAccess from '../../lib/app-advisor-project-agent-access';
import * as chatTargetModule from '../../project-discovery/chat-target';
import * as chatTabsReader from '../../lib/chat-tabs-reader';
import * as senderContextModule from '../../agent-messaging/sender-context';
import * as backgroundExecutionContext from '../../services/background-execution-context';
import {
  dispatchAppAdvisorPipelineList,
  PIPELINE_LIST_CREATED_BY_TRUNCATED_WARNING,
} from '../../app-advisor/pipeline-list-makers';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import { getTriggerTypes } from '@canopy/execution-engine/types/pipeline';
import { PIPELINE_CHANNELS } from '@canopy/desktop-shared/constants/ipc-channels';
import { AGENT_PIPELINE_NEW_CHAT_PLUGINS_POLICY_ERROR } from '@canopy/desktop-shared/lib/agent-pipeline-policy';
import {
  WORKFLOW_SCHEDULE_STOP_TEXT,
  workflowScheduleAgentNotice,
  workflowScheduleNextRun,
  workflowScheduleStop,
} from '@canopy/desktop-shared/lib/workflow-schedule-destination';
import {
  AUTOMATION_IF_CMD_IDEMPOTENCY_KEY_VAR_NAMES,
  MAX_AUTOMATION_IF_COMMAND_CHARS,
} from '@canopy/desktop-shared/lib/automations';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../../canopy-runtime/desktop-runtime';
import { setDesktopCanopyRuntime } from '../../canopy-runtime/desktop-runtime-access';
import { PAUSE_YAML, SUCCESS_YAML, waitForExecution } from './executions';
import {
  dispatchAgentAction,
  forkGoldenUtilityProcess,
  goldenWorktreeActionRuntime,
  invokeIpc,
  invokeIpcFromSender,
  registerGoldenIpcHandler,
  type GoldenIpcHandler,
} from './harness';
import {
  createPipelineGoldenWorld,
  GOLDEN_AUTOMATION_ENTRY_KEY,
  GOLDEN_AUTOMATION_NOTES,
  GOLDEN_AUTOMATION_REVISED_NOTES,
  GOLDEN_AUTOMATION_SHARE_ID,
  GOLDEN_AUTOMATION_WORKER_KEY,
  type GoldenAutomationPackage,
  GOLDEN_CURATED_KEY,
  GOLDEN_CURATED_YAML,
  GOLDEN_PROJECT_PIPELINE_FILE,
  GOLDEN_PROJECT_PIPELINE_ID,
  GOLDEN_PUBLIC_PACKAGE_SHARE_ID,
  GOLDEN_PUBLIC_SHARE_ID,
  GOLDEN_PUBLIC_UPDATED_YAML,
  GOLDEN_SHARED_DISPATCH_REMOTE_ID,
  GOLDEN_SHARED_DISPATCH_YAML,
  GOLDEN_SHARED_REMOTE_ID,
  GOLDEN_SHARED_YAML,
  GOLDEN_TEAM_SHARE_ID,
  GOLDEN_WORKSPACE_ID,
  GOLDEN_WORKTREE_ID,
  type GoldenWorld,
} from './world';

// CAN-10050: main loads the shared-Bot update logic from its built leaf;
// here the same loader reads the leaf's source instead.
// CAN-6997: these goldens pin Electron main's hosted-client path for shared
// workflows, which unselected (E2E) builds keep. With custody selected the
// shared calls take the daemon route instead (its own goldens cover that).
jest.mock('@canopy/core-runtime/node/cloud-account/activation', (): object => ({
  ...jest.requireActual<object>(
    '@canopy/core-runtime/node/cloud-account/activation',
  ),
  CLOUD_ACCOUNT_AUTHORITY_ACTIVATION_SELECTED: false,
  CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED: false,
}));

jest.mock('../../bots/share/shared-bot-update-logic-lazy', (): object => {
  const actual = jest.requireActual<typeof SharedBotUpdateLogicLazy>(
    '../../bots/share/shared-bot-update-logic-lazy',
  );
  return {
    ...actual,
    sharedBotUpdateLogic: actual.lazySharedBotUpdateLogic(() =>
      jest.requireActual('../../bots/share/shared-bot-update-logic'),
    ),
  };
});
// CAN-10058: main loads the Bot proposals code from its built leaf; here the
// same loader reads the leaf's source instead.
jest.mock('../../lib/bot-proposals-lazy', (): object => {
  const actual = jest.requireActual<typeof BotProposalsLazy>(
    '../../lib/bot-proposals-lazy',
  );
  return {
    ...actual,
    botProposalsLogic: actual.lazyBotProposalsLogic(() =>
      jest.requireActual<typeof BotProposalsLogic>(
        '../../lib/bot-proposals-logic',
      ),
    ),
  };
});
const mockRegisterIpcHandler = (
  channel: string,
  handler: GoldenIpcHandler,
): void => registerGoldenIpcHandler(channel, handler);
// Workflow steps run in the real process host, forked in process.
const mockForkUtilityProcess = (): unknown => forkGoldenUtilityProcess();
// Electron main routes the invocable inventory to core-daemon (CAN-9911);
// jest has no daemon, so the daemon's own module serves it in process.
jest.mock('../../lib/daemon-invocable-inventory-route', () =>
  jest
    .requireActual<
      typeof InvocableInventoryDaemonHelper
    >('../helpers/invocable-inventory-daemon')
    .inProcessInvocableInventoryRoute(),
);
jest.mock('../../lib/helper-process', () => ({
  forkHelperProcess: (): unknown => mockForkUtilityProcess(),
}));

// This in-process golden supplies the daemon read port with the real handler
// and wire schemas. The daemon socket golden separately verifies peer/lease
// admission; history and settlement assertions below remain unchanged.
jest.mock('../../lib/daemon-automation-run-route', () => ({
  listAutomationRunsInDaemon: async (
    params: ArchiveProtocol.CoreAutomationRunListParams,
  ): Promise<ArchiveProtocol.CoreAutomationRunListResult> => {
    const { createCoreAutomationRunListHandlers } = jest.requireActual<
      typeof ArchiveReadModule
    >('@canopy/core-runtime/node/automation/run-list');
    const {
      CoreAutomationRunListParamsSchema,
      CoreAutomationRunListResultSchema,
    } = jest.requireActual<typeof ArchiveProtocol>(
      '@canopy/protocol/canopy-core',
    );
    const { getDataDir } =
      jest.requireActual<typeof ArchivePaths>('../../lib/paths');
    const handlers = createCoreAutomationRunListHandlers({
      dataRoot: getDataDir(),
    });
    return CoreAutomationRunListResultSchema.parse(
      await handlers['core.automation.run.list'](
        CoreAutomationRunListParamsSchema.parse(params),
        {
          requestId: 'golden-archive-history',
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:automation-runs',
            authorityId: 'golden-archive',
            interfaceKind: 'desktop',
            grants: ['core.automation.read'],
          },
          metadata: {},
          signal: new AbortController().signal,
        },
      ),
    );
  },
}));

jest.mock('../../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: GoldenIpcHandler): void =>
    mockRegisterIpcHandler(channel, handler),
}));
/** The bridge window a Remote Control controller's calls reach main from. */
const REMOTE_CONTROL_SENDER = 7;
jest.mock('../../remote-control/host/bridge-window', () => ({
  ...jest.requireActual<typeof BridgeWindow>(
    '../../remote-control/host/bridge-window',
  ),
  resolveRemoteBridgeSender: (sender: { id: number }): string | null =>
    sender.id === REMOTE_CONTROL_SENDER ? 'golden-controller' : null,
}));

/**
 * CAN-8174: the Bots experiment as Labs reads it, unless a case turns it on
 * or off for itself.
 */
let mockBotsExperiment: boolean | undefined;
jest.mock('../../bots/gate', () => {
  const actual = jest.requireActual<typeof BotsGate>('../../bots/gate');
  return {
    ...actual,
    isBotsExperimentEnabled: (): boolean =>
      mockBotsExperiment ?? actual.isBotsExperimentEnabled(),
  };
});

/**
 * CAN-7370: the person at the card an agent's schedule change shows while
 * Bots is on. Only that card is answered here; every other approval goes
 * through the real bridge. Records each card and how each mode a broadcast
 * could widen to re-runs its policy.
 */
/**
 * Headless schedule changes (2026-12-11): no agent schedule change asks the
 * person. Any schedule-change approval request is recorded here and denied,
 * so a test that sees one fails.
 */
interface GoldenScheduleCard {
  toolName: string;
  title: string;
}
const mockScheduleCards: GoldenScheduleCard[] = [];
jest.mock('../../approvals/prompt-bridge', () => {
  const actual = jest.requireActual<typeof PromptBridge>(
    '../../approvals/prompt-bridge',
  );
  return {
    ...actual,
    requestApprovalDecision: async (
      options: Parameters<typeof actual.requestApprovalDecision>[0],
    ): ReturnType<typeof actual.requestApprovalDecision> => {
      if (!options.sessionKey.startsWith('schedule-change/'))
        return actual.requestApprovalDecision(options);
      const { details } = options.event;
      mockScheduleCards.push({
        toolName: details.kind === 'tool' ? details.toolName : details.kind,
        title: options.event.title,
      });
      return {
        kind: 'decision',
        by: 'client',
        decision: { behavior: 'deny', scope: 'once' },
      };
    },
  };
});

jest.setTimeout(120_000);

let world: GoldenWorld;

let runtime: DesktopCanopyDispatcher;
let userData: jest.SpiedFunction<typeof app.getPath>;

beforeAll(async () => {
  world = await createPipelineGoldenWorld();
  // Write effects persist state under userData, which the Electron
  // mock otherwise resolves to the checkout.
  userData = jest.spyOn(app, 'getPath').mockReturnValue(world.root);
  // Definition writes reach core through the desktop dispatcher.
  runtime = createDesktopRuntime();
  setDesktopCanopyRuntime(runtime);
  const { registerPipelineHandlers } =
    await import('../../pipelines/pipeline-handlers');
  registerPipelineHandlers();
});

afterAll(async () => {
  setDesktopCanopyRuntime(null);
  await runtime.shutdown();
  userData.mockRestore();
  await world.dispose();
});

/** Run one call and pin its normalized result with the cloud requests it made. */
async function capture(call: () => Promise<unknown>): Promise<unknown> {
  world.cloudRequests.length = 0;
  let result: unknown;
  try {
    result = await call();
  } catch (error) {
    result = {
      thrown: error instanceof Error ? error.message : String(error),
    };
  }
  return world.normalize({
    result,
    cloudRequests: [...world.cloudRequests],
  });
}

async function captureAll(
  calls: Record<string, () => Promise<unknown>>,
): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {};
  // Sequential: the cloud request log is shared.
  for (const [name, call] of Object.entries(calls))
    results[name] = await capture(call);
  return results;
}

/**
 * CAN-8149: a schedule's projected agent marker as `agentOrigin/scope/notice`,
 * the notice being what the Trigger tab shows from it.
 */
const noticeOf = (
  workflowSchedule: ScheduledActivity['workflowSchedule'],
): string =>
  workflowSchedule === undefined
    ? 'missing'
    : [
        String(workflowSchedule.agentOrigin),
        workflowSchedule.agentOriginScope ?? '-',
        workflowScheduleAgentNotice(workflowSchedule) ?? 'none',
      ].join('/');

const projectFile = (): string =>
  `${world.worktreePath}/.canopy/pipelines/${GOLDEN_PROJECT_PIPELINE_FILE}`;

describe('desktop IPC', () => {
  it('requires readable workflow preferences when resolving collections for Discard', async () => {
    const request = {
      pipeline: { yaml: GOLDEN_USER_PIPELINE_YAML },
      pipelinePreferenceLocator: {
        type: 'stored',
        source: 'user',
        value: world.userPipelineId,
      },
    };
    const resolveForDiscard = (): Promise<unknown> =>
      invokeIpc(PIPELINE_CHANNELS.RESOLVE_PLUGIN_COLLECTIONS, {
        ...request,
        requireReadablePreferences: true,
      });
    await expect(resolveForDiscard()).resolves.toMatchObject({
      success: true,
      data: { effectivePreferences: {} },
    });

    const preferencesPath = getPipelinePluginPreferencesFilePath();
    writeFileSync(preferencesPath, '{', { flag: 'wx' });
    try {
      await expect(resolveForDiscard()).resolves.toEqual({
        success: false,
        error: "Couldn't read the saved workflow preferences.",
      });
      await expect(
        invokeIpc(PIPELINE_CHANNELS.RESOLVE_PLUGIN_COLLECTIONS, request),
      ).resolves.toMatchObject({ success: true });
      for (const collections of [
        'damaged',
        { senders: { extraSelections: { mcpHttpAuthPreferences: 'damaged' } } },
      ]) {
        writeFileSync(
          preferencesPath,
          JSON.stringify({
            version: 2,
            entries: {
              [`stored:user:${world.userPipelineId}`]: {
                plugin_collections: collections,
              },
            },
          }),
        );
        await expect(resolveForDiscard()).resolves.toEqual({
          success: false,
          error: "Couldn't read the saved workflow preferences.",
        });
      }
    } finally {
      rmSync(preferencesPath);
    }
  });

  it('keeps Discard from applying preferences that become unreadable during the coordinated read', async () => {
    const { getPipelineForCaller } =
      await import('../../pipelines/pipeline-handlers');
    const resolver = await import('../../pipelines/plugin-collection-resolver');
    const locator: PipelinePreferenceLocator = {
      type: 'stored',
      source: 'user',
      value: world.userPipelineId,
    };
    const current = await getPipelineForCaller({
      source: 'user',
      id: world.userPipelineId,
    });
    if (!current.data) throw new Error('Missing workflow document');
    const request = {
      pipeline: current.data.content,
      pipelinePreferenceLocator: locator,
      requireReadablePreferences: true,
      expectedSavedWorkflow: {
        content: current.data.content,
        schedules: [],
        info: {
          id: current.data.info.id,
          source: current.data.info.source,
          revision: current.data.info.revision,
          readonly: current.data.info.readonly,
          canUpdate: current.data.info.canUpdate,
        },
      },
    };
    const resolve = (): Promise<unknown> =>
      invokeIpc(PIPELINE_CHANNELS.RESOLVE_PLUGIN_COLLECTIONS, request);
    const originalResolve = resolver.resolvePipelinePluginCollections;
    const preferencesPath = getPipelinePluginPreferencesFilePath();
    const spy = jest
      .spyOn(resolver, 'resolvePipelinePluginCollections')
      .mockImplementationOnce(async (...args) => {
        const result = await originalResolve(...args);
        writeFileSync(preferencesPath, '{', { flag: 'wx' });
        return result;
      });
    try {
      await expect(resolve()).resolves.toEqual({
        success: false,
        error: "Couldn't read the saved workflow preferences.",
      });
    } finally {
      spy.mockRestore();
      rmSync(preferencesPath, { force: true });
    }
    await expect(resolve()).resolves.toMatchObject({
      success: true,
      data: { verifiedSavedWorkflow: true },
    });
    await expect(
      invokeIpc(PIPELINE_CHANNELS.RESOLVE_PLUGIN_COLLECTIONS, {
        ...request,
        pipelinePreferenceLocator: { ...locator, value: 'other-workflow' },
      }),
    ).resolves.toMatchObject({ success: false });
    await expect(
      invokeIpc(PIPELINE_CHANNELS.RESOLVE_PLUGIN_COLLECTIONS, {
        ...request,
        expectedSavedWorkflow: {
          ...request.expectedSavedWorkflow,
          schedules: [
            {
              id: 'no-longer-saved',
              updatedAt: '2026-12-01T00:00:00.000Z',
              enabled: false,
              executionLocation: 'local',
              cloudScheduleId: null,
              cloudRevision: null,
              inputs: { destination: 'old' },
            },
          ],
        },
      }),
    ).resolves.toMatchObject({ success: false });
    const service = getAutomationsService();
    const created = await service.create({
      name: 'Send as schedule',
      enabled: false,
      schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
      action: {
        type: 'worktree_pipeline',
        workspaceId: GOLDEN_WORKSPACE_ID,
        target: { kind: 'project' },
        pipelineId: world.userPipelineId,
        pipelineSource: 'user',
        inputs: { greeting: 'current' },
      },
    });
    if (!created.ok) throw new Error(created.error);
    if (!created.activity) throw new Error('Missing saved schedule');
    const id = created.activity.id;
    try {
      for (const [greeting, success] of [
        ['current', true],
        ['previous', false],
      ] as const)
        await expect(
          invokeIpc(PIPELINE_CHANNELS.RESOLVE_PLUGIN_COLLECTIONS, {
            ...request,
            expectedSavedWorkflow: {
              ...request.expectedSavedWorkflow,
              schedules: [
                {
                  id,
                  updatedAt: created.activity.updatedAt,
                  enabled: false,
                  executionLocation: 'local',
                  cloudScheduleId: null,
                  cloudRevision: null,
                  inputs: { greeting },
                },
              ],
            },
          }),
        ).resolves.toMatchObject({ success });
    } finally {
      await service.delete({ id, keepPipeline: true });
      markUserPipelineWorkflowPage(world.userPipelineId);
    }
  });

  it('reads saved GitHub skill references during Discard', async () => {
    const locator: PipelinePreferenceLocator = {
      type: 'stored',
      source: 'user',
      value: world.userPipelineId,
    };
    const skillRefs = [
      { sourceId: 'github:example/skills', skillName: 'review' },
    ];
    await savePipelinePluginCollectionPreferences(
      locator,
      {
        senders: {
          disabledDefaultKeys: [],
          extraSelections: { collectionIds: [], skillRefs, pluginRefs: [] },
        },
      },
      'electron_main',
    );
    try {
      await expect(
        invokeIpc(PIPELINE_CHANNELS.RESOLVE_PLUGIN_COLLECTIONS, {
          pipeline: { yaml: GOLDEN_USER_PIPELINE_YAML },
          pipelinePreferenceLocator: locator,
          requireReadablePreferences: true,
        }),
      ).resolves.toMatchObject({
        success: true,
        data: {
          effectivePreferences: { senders: { extraSelections: { skillRefs } } },
        },
      });
    } finally {
      rmSync(getPipelinePluginPreferencesFilePath());
    }
  });

  it('lists bundled, user and curated definitions and discovers project ones', async () => {
    expect(
      await captureAll({
        list: () => invokeIpc(PIPELINE_CHANNELS.LIST),
        discoverProject: () =>
          invokeIpc(PIPELINE_CHANNELS.DISCOVER_PROJECT, world.worktreePath),
        discoverRelativeCwd: () =>
          invokeIpc(PIPELINE_CHANNELS.DISCOVER_PROJECT, 'relative/path'),
        discoverMissingCwd: () =>
          invokeIpc(
            PIPELINE_CHANNELS.DISCOVER_PROJECT,
            `${world.root}/missing`,
          ),
        curatedList: () => invokeIpc(PIPELINE_CHANNELS.CURATED_LIST, {}),
        sharedList: () => invokeIpc(PIPELINE_CHANNELS.SHARED_LIST, {}),
        sharedListPlanReady: () =>
          invokeIpc(PIPELINE_CHANNELS.SHARED_LIST, {
            triggerType: 'plan_ready',
          }),
      }),
    ).toMatchSnapshot();
  });

  it('gets each source kind and refuses unknown ones', async () => {
    expect(
      await captureAll({
        userById: () => invokeIpc(PIPELINE_CHANNELS.GET, world.userPipelineId),
        userStored: () =>
          invokeIpc(PIPELINE_CHANNELS.GET, {
            source: 'user',
            id: world.userPipelineId,
          }),
        bundledById: () =>
          invokeIpc(PIPELINE_CHANNELS.GET, GOLDEN_BUNDLED_PIPELINE_ID),
        bundledStored: () =>
          invokeIpc(PIPELINE_CHANNELS.GET, {
            source: 'bundled',
            id: GOLDEN_BUNDLED_PIPELINE_ID,
          }),
        bundledAsUser: () =>
          invokeIpc(PIPELINE_CHANNELS.GET, {
            source: 'user',
            id: GOLDEN_BUNDLED_PIPELINE_ID,
          }),
        project: () =>
          invokeIpc(PIPELINE_CHANNELS.GET, {
            id: GOLDEN_PROJECT_PIPELINE_ID,
            cwd: world.worktreePath,
            filePath: projectFile(),
          }),
        projectOutsideCheckout: () =>
          invokeIpc(PIPELINE_CHANNELS.GET, {
            id: GOLDEN_PROJECT_PIPELINE_ID,
            cwd: world.worktreePath,
            filePath: `${world.root}/resources/pipelines/golden-review.yaml`,
          }),
        shared: () =>
          invokeIpc(PIPELINE_CHANNELS.GET, {
            source: 'shared',
            remoteId: GOLDEN_SHARED_REMOTE_ID,
          }),
        sharedMissing: () =>
          invokeIpc(PIPELINE_CHANNELS.GET, {
            source: 'shared',
            remoteId: 'shared-missing',
          }),
        sharedGet: () =>
          invokeIpc(PIPELINE_CHANNELS.SHARED_GET, {
            remoteId: GOLDEN_SHARED_REMOTE_ID,
          }),
        curated: () =>
          invokeIpc(PIPELINE_CHANNELS.GET, `curated:${GOLDEN_CURATED_KEY}`),
        curatedMissing: () =>
          invokeIpc(PIPELINE_CHANNELS.GET, 'curated:missing-curated'),
        curatedGet: () =>
          invokeIpc(PIPELINE_CHANNELS.CURATED_GET, GOLDEN_CURATED_KEY),
        curatedGetMissing: () =>
          invokeIpc(PIPELINE_CHANNELS.CURATED_GET, 'missing-curated'),
        missing: () => invokeIpc(PIPELINE_CHANNELS.GET, 'missing-pipeline'),
        invalidLookup: () => invokeIpc(PIPELINE_CHANNELS.GET, { nope: true }),
      }),
    ).toMatchSnapshot();
  });

  it('refuses invalid definitions on save without persisting them', async () => {
    const save = (content: unknown): Promise<unknown> =>
      invokeIpc(PIPELINE_CHANNELS.SAVE, {
        name: 'Golden refused',
        description: '',
        icon: '',
        content,
      });
    expect(
      await captureAll({
        unknownDependency: () =>
          save(parsePipelineText(GOLDEN_INVALID_PIPELINE_YAML)),
        noJobs: () => save(parsePipelineText(GOLDEN_NO_JOBS_YAML)),
        notAPipeline: () => save({ name: 'x' }),
        listAfter: () => invokeIpc(PIPELINE_CHANNELS.LIST),
      }),
    ).toMatchSnapshot();
  });
});

describe('agent actions', () => {
  it('lists and gets each source kind and refuses invalid definitions', async () => {
    const runtime = goldenWorktreeActionRuntime(world.worktreePath);
    const directory = goldenWorktreeActionRuntime(world.worktreePath, {
      executionScope: 'directory',
    });
    const get = (pipelineId: string): Promise<unknown> =>
      dispatchAgentAction(
        { type: 'pipeline.get', pipelineId, includeYaml: true },
        runtime,
      );
    expect(
      await captureAll({
        list: () => dispatchAgentAction({ type: 'pipeline.list' }, runtime),
        listDirectory: () =>
          dispatchAgentAction({ type: 'pipeline.list' }, directory),
        listQuery: () =>
          dispatchAgentAction(
            { type: 'pipeline.list', query: 'golden user', limit: 1 },
            runtime,
          ),
        listPlanReady: () =>
          dispatchAgentAction(
            { type: 'pipeline.list', runModes: ['plan_ready'] },
            runtime,
          ),
        getUser: () => get(world.userPipelineId),
        getBundled: () => get(GOLDEN_BUNDLED_PIPELINE_ID),
        getProject: () => get(GOLDEN_PROJECT_PIPELINE_ID),
        getShared: () => get(`shared:canopy-cloud:${GOLDEN_SHARED_REMOTE_ID}`),
        getCurated: () => get(`curated:${GOLDEN_CURATED_KEY}`),
        getMissing: () => get('missing-pipeline'),
        createUnparseable: () =>
          dispatchAgentAction(
            {
              type: 'pipeline.create',
              rawYaml: GOLDEN_UNPARSEABLE_YAML,
            },
            runtime,
          ),
        createShellSteps: () =>
          dispatchAgentAction(
            {
              type: 'pipeline.create',
              rawYaml: GOLDEN_INVALID_PIPELINE_YAML,
            },
            runtime,
          ),
        createInvalid: () =>
          dispatchAgentAction(
            {
              type: 'pipeline.create',
              rawYaml: GOLDEN_AGENT_INVALID_PIPELINE_YAML,
            },
            runtime,
          ),
        createNoJobs: () =>
          dispatchAgentAction(
            { type: 'pipeline.create', rawYaml: GOLDEN_NO_JOBS_YAML },
            runtime,
          ),
        listAfter: () =>
          dispatchAgentAction(
            { type: 'pipeline.list', includeDisabled: true },
            runtime,
          ),
      }),
    ).toMatchSnapshot();
  });
});

// CAN-8135: pipeline.history reads the workflow log under pipeline.get's
// visibility, and pipeline.list's createdBy filters by the logged maker.
describe('workflow history and makers (CAN-8135)', () => {
  const resultOf = (response: unknown): Record<string, unknown> => {
    const parsed = response as { result?: { result?: unknown } };
    return (parsed.result?.result ?? {}) as Record<string, unknown>;
  };
  const errorOf = (response: unknown): unknown =>
    (response as { isError: boolean; result?: { error?: unknown } }).result
      ?.error;
  const contentNamed = (
    name: string,
  ): ReturnType<typeof parsePipelineText> & { name: string } => ({
    ...parsePipelineText(GOLDEN_USER_PIPELINE_YAML),
    name,
  });
  // Titles and times are read now; this world has no chat index to read.
  const anyString: unknown = expect.any(String);

  it('reads history under pipeline.get visibility, filters by maker, and takes no provenance from a payload', async () => {
    const runtime = goldenWorktreeActionRuntime(world.worktreePath, {
      chatId: 'history-chat',
    });
    const otherChat = goldenWorktreeActionRuntime(world.worktreePath, {
      chatId: 'history-other-chat',
    });
    const forged = {
      events: [
        {
          change: 'created',
          actor: { kind: 'person' },
          via: 'desktop',
          at: '2026-01-01T00:00:00.000Z',
        },
      ],
    };
    // An agent's create, with a forged log and actor in its payload.
    const created = await dispatchAgentAction(
      {
        type: 'pipeline.create',
        rawYaml: [
          'pipeline:',
          '  name: History agent made',
          '  on:',
          '    dispatch: {}',
          '  jobs:',
          '    send:',
          '      steps:',
          '        - uses: builtin/send-agent-message',
          '          with:',
          '            text: Hello',
          '',
        ].join('\n'),
        workflowProvenance: forged,
        actor: { kind: 'person' },
      },
      runtime,
    );
    const createdResult = resultOf(created);
    const agentMadeId =
      ((createdResult.pipeline as { id?: string } | undefined)?.id ??
        (createdResult.id as string | undefined)) ||
      '';
    // A person's save through this computer's window.
    const personSaved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: 'History person made',
      description: '',
      icon: '',
      content: contentNamed('History person made'),
      workflowProvenance: forged,
    })) as IPCResult<PipelineInfo>;
    const personMadeId = personSaved.data?.id ?? '';
    // Saved before history was kept: no log.
    const legacy = saveStoredPipeline({
      name: 'History no maker',
      description: '',
      icon: '',
      content: contentNamed('History no maker'),
    });
    const legacyId = legacy.data?.id ?? '';
    const ours = new Set([agentMadeId, personMadeId, legacyId]);
    const makers = async (
      createdBy: string | undefined,
      caller = runtime,
    ): Promise<Record<string, unknown>> => {
      const listed = resultOf(
        await dispatchAgentAction(
          {
            type: 'pipeline.list',
            includeDisabled: true,
            limit: 100,
            ...(createdBy ? { createdBy } : {}),
          },
          caller,
        ),
      );
      const rows = (listed.pipelines ?? []) as Array<{
        id: string;
        createdBy?: unknown;
      }>;
      return Object.fromEntries(
        rows
          .filter((row) => ours.has(row.id))
          .map((row) => [row.id, row.createdBy ?? null]),
      );
    };
    const history = (pipelineId: string): Promise<unknown> =>
      dispatchAgentAction({ type: 'pipeline.history', pipelineId }, runtime);
    try {
      expect(agentMadeId).not.toBe('');
      expect(personMadeId).not.toBe('');
      expect(legacyId).not.toBe('');

      // No payload carried provenance: each log has its host-derived maker.
      const loggedActors = (id: string): string[] =>
        (
          readPipelineLocalMetadata({
            type: 'stored',
            source: 'user',
            value: id,
          }).workflowProvenance?.events ?? []
        ).map(({ actor }) => actor.kind);
      expect(loggedActors(agentMadeId)).toEqual(['agent']);
      expect(loggedActors(personMadeId)).toEqual(['person']);
      expect(loggedActors(legacyId)).toEqual([]);

      const chat = {
        projectId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
        chatId: 'history-chat',
      };
      expect(await makers(undefined)).toEqual({
        [agentMadeId]: { kind: 'agent', chat },
        [personMadeId]: { kind: 'person' },
        [legacyId]: null,
      });
      // CAN-7409: the window's list carries each user workflow's maker for
      // the Library's "Made by" line, derived in main from the same log.
      const windowRows = (
        (await invokeIpc(PIPELINE_CHANNELS.LIST)) as IPCResult<PipelineInfo[]>
      ).data;
      expect(
        Object.fromEntries(
          (windowRows ?? [])
            .filter((row) => ours.has(row.id))
            .map((row) => [row.id, row.madeBy ?? null]),
        ),
      ).toEqual({
        [agentMadeId]: { kind: 'agent', chat },
        [personMadeId]: { kind: 'person' },
        [legacyId]: null,
      });
      // The makers come from one read of the metadata file per list, not
      // one per user workflow row.
      const metadataPath = getPipelineLocalMetadataFilePath();
      const stat = jest.spyOn(
        jest.requireActual<typeof NodeFs>('node:fs'),
        'statSync',
      );
      let reprojected: PipelineInfo[];
      try {
        reprojected = withPipelineListMakers(windowRows ?? []);
        expect(
          stat.mock.calls.filter(([read]) => read === metadataPath),
        ).toHaveLength(1);
      } finally {
        stat.mockRestore();
      }
      expect(
        (windowRows ?? []).filter((row) => row.source === 'user').length,
      ).toBeGreaterThanOrEqual(ours.size);
      expect(reprojected).toEqual(windowRows);
      // D14: the window's rows carry the latest change when an agent made
      // it, for the Library's "Changed by" note. A person's change never
      // shows as an agent's, and agent list rows never carry it.
      const windowChanges = async (): Promise<Record<string, unknown>> =>
        Object.fromEntries(
          (
            (
              (await invokeIpc(PIPELINE_CHANNELS.LIST)) as IPCResult<
                PipelineInfo[]
              >
            ).data ?? []
          )
            .filter((row) => ours.has(row.id))
            .map((row) => [row.id, row.changedBy ?? null]),
        );
      expect(await windowChanges()).toEqual({
        [agentMadeId]: { by: { kind: 'agent', chat }, at: anyString },
        [personMadeId]: null,
        [legacyId]: null,
      });
      expect(
        await dispatchAgentAction(
          {
            type: 'pipeline.update',
            pipelineId: personMadeId,
            name: 'History agent changed',
          },
          runtime,
        ),
      ).toMatchObject({ isError: false });
      expect((await windowChanges())[personMadeId]).toEqual({
        by: { kind: 'agent', chat },
        at: anyString,
      });
      const agentRows = (resultOf(
        await dispatchAgentAction(
          { type: 'pipeline.list', includeDisabled: true, limit: 100 },
          runtime,
        ),
      ).pipelines ?? []) as Array<Record<string, unknown>>;
      expect(
        agentRows.filter((row) => 'changedBy' in row || 'madeBy' in row),
      ).toEqual([]);
      expect(
        await invokeIpc(PIPELINE_CHANNELS.SAVE, {
          id: personMadeId,
          expectedRevision: 2,
          name: 'History person made',
          description: '',
          icon: '',
          content: contentNamed('History person made'),
        }),
      ).toMatchObject({ success: true });
      expect((await windowChanges())[personMadeId]).toBeNull();
      expect(await makers('me')).toEqual({
        [agentMadeId]: { kind: 'agent', chat },
      });
      expect(await makers('me', otherChat)).toEqual({});
      expect(await makers('person')).toEqual({
        [personMadeId]: { kind: 'person' },
      });
      expect(await makers('any_agent')).toEqual({
        [agentMadeId]: { kind: 'agent', chat },
      });
      const badFilter = await dispatchAgentAction(
        { type: 'pipeline.list', createdBy: 'someone' },
        runtime,
      );
      expect((badFilter as { isError: boolean }).isError).toBe(true);

      // Titles are read at read time, from the chat index.
      const agentHistory = resultOf(await history(agentMadeId));
      expect(agentHistory).toEqual({
        pipelineId: agentMadeId,
        madeBy: {
          kind: 'agent',
          chat: { ...chat, title: anyString },
        },
        workflow: {
          events: [
            {
              change: 'created',
              actor: {
                kind: 'agent',
                chat: { ...chat, title: anyString },
              },
              via: 'agent_tool',
              at: anyString,
            },
          ],
          dropped: 0,
        },
        schedules: [],
      });
      expect(resultOf(await history(personMadeId))).toMatchObject({
        madeBy: { kind: 'person' },
      });
      expect(resultOf(await history(legacyId))).toEqual({
        pipelineId: legacyId,
        madeBy: null,
        workflow: { events: [], dropped: 0 },
        schedules: [],
      });
      // A visible workflow from another source has no local log.
      expect(resultOf(await history(GOLDEN_BUNDLED_PIPELINE_ID))).toMatchObject(
        { madeBy: null, workflow: { events: [] } },
      );

      // CAN-7409: the window's Workflow page reads the same log as its
      // History, newest first, through its own read-only channel.
      const windowHistory = async (
        pipelineId: unknown,
      ): Promise<IPCResult<WorkflowHistoryView | null>> =>
        (await invokeIpc(
          PIPELINE_CHANNELS.HISTORY,
          pipelineId,
        )) as IPCResult<WorkflowHistoryView | null>;
      const personHistory = await windowHistory(personMadeId);
      expect(personHistory.success).toBe(true);
      expect(
        personHistory.data?.entries.map(({ change, actor }) => [
          change,
          actor.kind,
        ]),
      ).toEqual([
        ['made_yours', 'person'],
        ['renamed', 'agent'],
        ['created', 'person'],
      ]);
      // This world has no chat index to read, so the agent's chat is left
      // out rather than shown without its title.
      expect(personHistory.data?.entries[1]?.actor).toEqual({ kind: 'agent' });
      expect(personHistory.data?.dropped).toBe(0);
      expect(await windowHistory(legacyId)).toEqual({
        success: true,
        data: { pipelineId: legacyId, entries: [], dropped: 0 },
      });
      // Only this computer's own workflows keep a History.
      expect(await windowHistory(GOLDEN_BUNDLED_PIPELINE_ID)).toEqual({
        success: true,
        data: null,
      });
      expect(await windowHistory('missing-pipeline')).toEqual({
        success: true,
        data: null,
      });
      expect(await windowHistory({ id: personMadeId })).toMatchObject({
        success: false,
      });

      // Unknown and deleted IDs answer alike.
      const unknown = await history('missing-pipeline');
      deleteStoredPipeline(legacyId);
      const deleted = await history(legacyId);
      expect(errorOf(unknown)).toMatchObject({
        code: 'not_found',
        message: 'Workflow missing-pipeline was not found.',
      });
      expect(errorOf(deleted)).toMatchObject({
        code: 'not_found',
        message: `Workflow ${legacyId} was not found.`,
      });

      // The read takes no provenance and writes none.
      const before = readPipelineLocalMetadata({
        type: 'stored',
        source: 'user',
        value: agentMadeId,
      }).workflowProvenance;
      await dispatchAgentAction(
        {
          type: 'pipeline.history',
          pipelineId: agentMadeId,
          workflowProvenance: forged,
          actor: { kind: 'person' },
        },
        runtime,
      );
      expect(
        readPipelineLocalMetadata({
          type: 'stored',
          source: 'user',
          value: agentMadeId,
        }).workflowProvenance,
      ).toEqual(before);
    } finally {
      for (const id of ours) if (id) deleteStoredPipeline(id);
    }
  });

  // A maker's chat shows only to a caller that may read that chat's
  // project. A caller that may not reads the maker's kind and nothing else:
  // the chat key is absent, never an empty object, and no delegate ID.
  it("shows a maker's chat only to a caller that may read its project", async () => {
    const reader = goldenWorktreeActionRuntime(world.worktreePath, {
      chatId: 'hidden-maker-reader',
    });
    // An agent chat in a second project of this owner, removed later.
    const removedProjectId = 'golden-ws-removed';
    const agentChat = {
      projectId: removedProjectId,
      worktreeId: GOLDEN_WORKTREE_ID,
      chatId: 'hidden-maker-agent',
    };
    // A Bot's own chat, which a project chat can't read.
    const botProjectId = 'bot--01j0000000000000000000000b';
    const botChat = {
      projectId: botProjectId,
      worktreeId: GOLDEN_WORKTREE_ID,
      chatId: 'hidden-maker-bot',
    };
    const actualTarget =
      backgroundExecutionContext.resolveBackgroundWorkspaceTarget;
    // The second project, while it exists: owned like this world's.
    const projectExists = (): jest.SpiedFunction<
      typeof backgroundExecutionContext.resolveBackgroundWorkspaceTarget
    > =>
      jest
        .spyOn(backgroundExecutionContext, 'resolveBackgroundWorkspaceTarget')
        .mockImplementation((projectId, worktreeId) =>
          actualTarget(
            projectId === removedProjectId ? GOLDEN_WORKSPACE_ID : projectId,
            worktreeId,
          ),
        );
    const create = async (
      name: string,
      caller: ReturnType<typeof goldenWorktreeActionRuntime>,
    ): Promise<string> =>
      String(
        (
          resultOf(
            await dispatchAgentAction(
              {
                type: 'pipeline.create',
                rawYaml: [
                  'pipeline:',
                  `  name: ${name}`,
                  '  on:',
                  '    dispatch: {}',
                  '  jobs:',
                  '    send:',
                  '      steps:',
                  '        - uses: builtin/send-agent-message',
                  '          with:',
                  '            text: Hello',
                  '',
                ].join('\n'),
              },
              caller,
            ),
          ).pipeline as { id?: string } | undefined
        )?.id ?? '',
      );
    const read = async (
      pipelineId: string,
      caller: ReturnType<typeof goldenWorktreeActionRuntime>,
    ): Promise<{ madeBy: unknown; actors: unknown[]; row: unknown }> => {
      const history = resultOf(
        await dispatchAgentAction(
          { type: 'pipeline.history', pipelineId },
          caller,
        ),
      );
      const listed = resultOf(
        await dispatchAgentAction(
          { type: 'pipeline.list', includeDisabled: true, limit: 200 },
          caller,
        ),
      );
      const row = (
        (listed.pipelines ?? []) as Array<{ id: string; createdBy?: unknown }>
      ).find((candidate) => candidate.id === pipelineId);
      return {
        madeBy: history.madeBy,
        actors: (
          (
            history.workflow as
              | { events?: Array<{ actor: unknown }> }
              | undefined
          )?.events ?? []
        ).map((event) => event.actor),
        row: row && 'createdBy' in row ? row.createdBy : null,
      };
    };
    const ids: string[] = [];
    const exists = projectExists();
    try {
      const agentMadeId = await create(
        'History hidden agent chat',
        goldenWorktreeActionRuntime(world.worktreePath, agentChat),
      );
      ids.push(agentMadeId);
      const botMadeId = await create(
        'History hidden Bot chat',
        goldenWorktreeActionRuntime(world.worktreePath, botChat),
      );
      ids.push(botMadeId);
      expect(agentMadeId).not.toBe('');
      expect(botMadeId).not.toBe('');

      // While the agent's project exists, its owner reads the whole chat.
      const agentFull = {
        kind: 'agent',
        chat: { ...agentChat, title: anyString },
      };
      expect(await read(agentMadeId, reader)).toEqual({
        madeBy: agentFull,
        actors: [agentFull],
        row: { kind: 'agent', chat: agentChat },
      });
      const botId = 'bot_01j0000000000000000000000b';

      // Once the project is removed, and for a Bot's chat, a project chat
      // reads the maker's kind and Bot ID only.
      exists.mockRestore();
      const agentHidden = await read(agentMadeId, reader);
      expect(agentHidden).toEqual({
        madeBy: { kind: 'agent' },
        actors: [{ kind: 'agent' }],
        row: { kind: 'agent' },
      });
      const botHidden = await read(botMadeId, reader);
      expect(botHidden).toEqual({
        madeBy: { kind: 'bot', botId },
        actors: [{ kind: 'bot', botId }],
        row: { kind: 'bot', botId },
      });
      // Absent keys, not empty ones: nothing names a chat or a delegate.
      const keys = (actors: unknown[]): string[][] =>
        actors.map((actor) => Object.keys(actor as object).sort());
      expect(
        keys([agentHidden.madeBy, ...agentHidden.actors, agentHidden.row]),
      ).toEqual([['kind'], ['kind'], ['kind']]);
      expect(
        keys([botHidden.madeBy, ...botHidden.actors, botHidden.row]),
      ).toEqual([
        ['botId', 'kind'],
        ['botId', 'kind'],
        ['botId', 'kind'],
      ]);
    } finally {
      exists.mockRestore();
      for (const id of ids) if (id) deleteStoredPipeline(id);
    }
  });

  // Orchestrator lists in its renderer, which can't read the log: main
  // adds createdBy to the renderer's rows and filters them.
  it("filters Orchestrator's renderer list by maker in main", async () => {
    type ListAction = Extract<AppAdvisorAction, { type: 'pipeline.list' }>;
    const orchestratorChat = {
      projectId: GOLDEN_WORKSPACE_ID,
      worktreeId: GOLDEN_WORKTREE_ID,
      chatId: 'orchestrator-list-chat',
    };
    const otherChat = { ...orchestratorChat, chatId: 'orchestrator-other' };
    const agentCreate = async (
      chatId: string,
      name: string,
    ): Promise<string> => {
      const created = resultOf(
        await dispatchAgentAction(
          {
            type: 'pipeline.create',
            rawYaml: [
              'pipeline:',
              `  name: ${name}`,
              '  on:',
              '    dispatch: {}',
              '  jobs:',
              '    send:',
              '      steps:',
              '        - uses: builtin/send-agent-message',
              '          with:',
              '            text: Hello',
              '',
            ].join('\n'),
          },
          goldenWorktreeActionRuntime(world.worktreePath, { chatId }),
        ),
      );
      return (
        ((created.pipeline as { id?: string } | undefined)?.id ??
          (created.id as string | undefined)) ||
        ''
      );
    };
    const mineId = await agentCreate(
      orchestratorChat.chatId,
      'Orchestrator list mine',
    );
    const otherAgentId = await agentCreate(
      otherChat.chatId,
      'Orchestrator list other chat',
    );
    const personId =
      (
        (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
          name: 'Orchestrator list person',
          description: '',
          icon: '',
          content: contentNamed('Orchestrator list person'),
        })) as IPCResult<PipelineInfo>
      ).data?.id ?? '';
    const legacyId =
      saveStoredPipeline({
        name: 'Orchestrator list no maker',
        description: '',
        icon: '',
        content: contentNamed('Orchestrator list no maker'),
      }).data?.id ?? '';
    const ours = [mineId, otherAgentId, personId, legacyId];
    // What the renderer answers: user rows, a bundled row, and a shared row
    // that reuses a logged user ID (other sources keep no local log).
    const rendererRows = [
      { id: mineId, source: 'user', name: 'Orchestrator list mine' },
      { id: otherAgentId, source: 'user', name: 'Orchestrator list other' },
      { id: personId, source: 'user', name: 'Orchestrator list person' },
      { id: legacyId, source: 'user', name: 'Orchestrator list no maker' },
      { id: GOLDEN_BUNDLED_PIPELINE_ID, source: 'bundled', name: 'Bundled' },
      { id: mineId, source: 'shared', name: 'Shared copy' },
    ];
    const requests: ListAction[] = [];
    const renderer =
      (totalMatches: number) =>
      (listed: ListAction): Promise<AppAdvisorActionResponse> => {
        requests.push(listed);
        return Promise.resolve({
          requestId: 'orchestrator-list',
          ok: true,
          result: {
            pipelines: rendererRows,
            totalMatches,
            returned: rendererRows.length,
            filters: { query: 'Orchestrator', limit: listed.limit ?? 50 },
            warnings: ['renderer warning'],
          },
        });
      };
    const list = (
      action: Omit<ListAction, 'type'>,
      totalMatches = rendererRows.length,
    ): Promise<AppAdvisorActionResponse> =>
      dispatchAppAdvisorPipelineList(
        { type: 'pipeline.list', ...action },
        orchestratorChat,
        renderer(totalMatches),
      );
    const rowsOf = (
      response: AppAdvisorActionResponse,
    ): Array<{ id: string; source: string; createdBy?: unknown }> =>
      (response.result as { pipelines: [] }).pipelines;
    const idsOf = (response: AppAdvisorActionResponse): string[] =>
      rowsOf(response).map((row) => `${row.source}:${row.id}`);
    try {
      expect(ours).not.toContain('');

      // No filter: the renderer's request and rows pass through, with a
      // maker only on user workflows whose log names one.
      const all = await list({ query: 'Orchestrator', limit: 10 });
      expect(requests.at(-1)).toEqual({
        type: 'pipeline.list',
        query: 'Orchestrator',
        limit: 10,
      });
      expect(all.result).toEqual({
        pipelines: [
          {
            ...rendererRows[0],
            createdBy: { kind: 'agent', chat: orchestratorChat },
          },
          {
            ...rendererRows[1],
            createdBy: { kind: 'agent', chat: otherChat },
          },
          { ...rendererRows[2], createdBy: { kind: 'person' } },
          rendererRows[3],
          rendererRows[4],
          rendererRows[5],
        ],
        totalMatches: rendererRows.length,
        returned: rendererRows.length,
        filters: { query: 'Orchestrator', limit: 10 },
        warnings: ['renderer warning'],
      });

      // Each value returns exactly its rows; the renderer is asked for 200
      // without createdBy, and the counts and filters describe the result.
      const person = await list({ createdBy: 'person', limit: 10 });
      expect(requests.at(-1)).toEqual({ type: 'pipeline.list', limit: 200 });
      expect(idsOf(person)).toEqual([`user:${personId}`]);
      const anyAgent = await list({ createdBy: 'any_agent' });
      expect(requests.at(-1)).toEqual({ type: 'pipeline.list', limit: 200 });
      expect(idsOf(anyAgent)).toEqual([
        `user:${mineId}`,
        `user:${otherAgentId}`,
      ]);
      expect(anyAgent.result).toMatchObject({
        totalMatches: 2,
        returned: 2,
        filters: { query: 'Orchestrator', createdBy: 'any_agent', limit: 50 },
        warnings: ['renderer warning'],
      });
      const me = await list({ createdBy: 'me', limit: 500 });
      expect(idsOf(me)).toEqual([`user:${mineId}`]);
      expect(me.result).toMatchObject({
        totalMatches: 1,
        returned: 1,
        filters: { createdBy: 'me', limit: 200 },
      });
      expect(rowsOf(me)[0]?.createdBy).toEqual({
        kind: 'agent',
        chat: orchestratorChat,
      });

      // The caller's limit applies after the filter.
      const firstAgent = await list({ createdBy: 'any_agent', limit: 1 });
      expect(idsOf(firstAgent)).toEqual([`user:${mineId}`]);
      expect(firstAgent.result).toMatchObject({
        totalMatches: 2,
        returned: 1,
        filters: { createdBy: 'any_agent', limit: 1 },
      });

      // More matched in the renderer than it returned: say the filter
      // looked at the first 200 only.
      const truncated = await list({ createdBy: 'person' }, 250);
      expect(idsOf(truncated)).toEqual([`user:${personId}`]);
      expect((truncated.result as { warnings: unknown }).warnings).toEqual([
        'renderer warning',
        PIPELINE_LIST_CREATED_BY_TRUNCATED_WARNING,
      ]);
      expect((person.result as { warnings: unknown }).warnings).toEqual([
        'renderer warning',
      ]);
      const unfilteredOverflow = await list({}, 250);
      expect(
        (unfilteredOverflow.result as { warnings: unknown }).warnings,
      ).toEqual(['renderer warning']);

      // A refused or malformed renderer answer comes back unchanged.
      for (const answer of [
        {
          requestId: 'orchestrator-list',
          ok: false,
          error: { code: 'surface_unavailable' as const, message: 'Refused.' },
        },
        { requestId: 'orchestrator-list', ok: true, result: { rows: [] } },
        { requestId: 'orchestrator-list', ok: true, result: null },
      ] satisfies AppAdvisorActionResponse[]) {
        expect(
          await dispatchAppAdvisorPipelineList(
            { type: 'pipeline.list', createdBy: 'person' },
            orchestratorChat,
            () => Promise.resolve(answer),
          ),
        ).toBe(answer);
      }
    } finally {
      for (const id of ours) if (id) deleteStoredPipeline(id);
    }
  });
});

// CAN-6065 follow-up: an agent's save of a step that starts a new chat with
// plugins is refused, as its runs would be; a person's save is not.
describe('agent saves of new-chat plugins', () => {
  const newChatYaml = (plugins: string): string =>
    [
      'pipeline:',
      '  name: Golden new chat plugins',
      '  on:',
      '    dispatch:',
      '      inputs:',
      '        project:',
      '          required: false',
      '  jobs:',
      '    send:',
      '      steps:',
      '        - uses: builtin/send-agent-message',
      '          with:',
      '            project_id: ${{ inputs.project }}',
      '            task_id: ${{ inputs.project }}',
      '            text: Hello',
      `            plugins: ${plugins}`,
      '',
    ].join('\n');
  const literalPlugins = newChatYaml(
    `'[{"marketplaceId":"golden","pluginName":"golden"}]'`,
  );
  const refusal = {
    isError: true,
    result: {
      ok: false,
      error: {
        code: 'validation_failed',
        message: AGENT_PIPELINE_NEW_CHAT_PLUGINS_POLICY_ERROR,
      },
    },
  };

  it('refuses literal plugins on agent writes, not on a person’s save', async () => {
    const runtime = goldenWorktreeActionRuntime(world.worktreePath);
    expect(
      await dispatchAgentAction(
        { type: 'pipeline.create', rawYaml: literalPlugins },
        runtime,
      ),
    ).toMatchObject(refusal);
    const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: 'Golden new chat plugins',
      description: '',
      icon: '',
      content: parsePipelineText(literalPlugins),
    })) as IPCResult<PipelineInfo>;
    expect(saved).toMatchObject({ success: true });
    const id = saved.data?.id ?? '';
    for (const action of [
      { type: 'pipeline.update', pipelineId: id, rawYaml: literalPlugins },
      { type: 'pipeline.duplicate', pipelineId: id },
    ] as const) {
      expect(await dispatchAgentAction(action, runtime)).toMatchObject(refusal);
    }
    // An expression is left to the run; a rename sends no definition.
    for (const action of [
      {
        type: 'pipeline.update',
        pipelineId: id,
        rawYaml: newChatYaml('${{ inputs.project }}'),
      },
      { type: 'pipeline.update', pipelineId: id, name: 'Agent rename' },
    ] as const) {
      expect(await dispatchAgentAction(action, runtime)).toMatchObject({
        isError: false,
      });
    }
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });
});

// CAN-4139: every caller's writes reach core, which owns user revisions.
describe('core definition writes', () => {
  it("refuses an editor save over another writer's edit, then deletes with its effects", async () => {
    const runtime = goldenWorktreeActionRuntime(world.worktreePath);
    const content = parsePipelineText(GOLDEN_USER_PIPELINE_YAML);
    const save = (input: Record<string, unknown>): Promise<unknown> =>
      invokeIpc(PIPELINE_CHANNELS.SAVE, {
        name: 'Golden conflict',
        description: '',
        icon: '',
        content,
        ...input,
      });
    // Raw bytes the parsed content doesn't match are refused, as before.
    expect(
      await save({
        rawContent: GOLDEN_USER_PIPELINE_YAML.replace('Golden', 'Other'),
      }),
    ).toEqual({
      success: false,
      error: 'Raw pipeline document does not match parsed pipeline content.',
    });
    const created = (await save({})) as IPCResult<PipelineInfo>;
    const id = created.data?.id ?? '';
    expect(created.data).toMatchObject({ source: 'user', revision: 1 });
    expect(
      readPipelineLocalMetadata({ type: 'stored', source: 'user', value: id })
        .owner,
    ).toBe('personal');
    expect(
      await dispatchAgentAction(
        { type: 'pipeline.update', pipelineId: id, name: 'Agent edit' },
        runtime,
      ),
    ).toMatchObject({ isError: false });
    expect(
      await save({ id, expectedRevision: 1, name: 'Editor edit' }),
    ).toEqual({
      success: false,
      error: `Workflow changed since it was loaded: ${id}`,
    });
    expect(getStoredPipeline(id).data?.info).toMatchObject({
      name: 'Agent edit',
      revision: 2,
    });
    expect(
      await save({ id, expectedRevision: 2, name: 'Editor edit' }),
    ).toMatchObject({ success: true, data: { revision: 3 } });
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
    expect(
      readPipelineLocalMetadata({ type: 'stored', source: 'user', value: id }),
    ).toEqual({});
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: false,
      error: `Workflow not found: ${id}`,
    });
  });

  it('creates a definition under the id the caller chose, refuses a taken one or one given with an edit, and writes nothing then (CAN-7524)', async () => {
    const upsert = (
      params: Partial<PipelineDefinitionUpsertParams>,
      key: string,
    ): Promise<PipelineDefinitionUpsertResult> =>
      runtime.instruction(
        'core.pipeline.definition.upsert',
        {
          definitionId: null,
          expectedRevision: null,
          scope: {},
          source: 'user',
          name: 'Golden chosen id',
          format: 'yaml',
          document: GOLDEN_USER_PIPELINE_YAML,
          _meta: { idempotencyKey: key },
          ...params,
        },
        {
          caller: PIPELINE_DEFINITION_DESKTOP_CALLER,
          metadata: { idempotencyKey: key },
        },
      );
    const chosen = randomUUID();
    const created = await upsert(
      { createId: chosen },
      `golden-create-${chosen}`,
    );
    expect(created.definition).toMatchObject({
      definitionId: chosen,
      revision: 1,
    });
    expect(getStoredPipeline(chosen).data?.info.name).toBe('Golden chosen id');
    const before = listStoredPipelines().data?.length;
    // Another request creating the same content under that id is refused
    // too: a chosen id is never taken for the request's own earlier commit.
    await expect(
      upsert({ createId: chosen }, `golden-create-same-${chosen}`),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
    // Another create under the same id is refused; the first copy stays.
    await expect(
      upsert(
        { createId: chosen, name: 'Golden chosen id, again' },
        `golden-create-again-${chosen}`,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
    // The same id in other letter case names the same file on a
    // case-insensitive disk, so it's refused as taken too.
    await expect(
      upsert(
        { createId: chosen.toUpperCase(), name: 'Golden chosen id, upper' },
        `golden-create-upper-${chosen}`,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
    // An edit names its definition; a create id beside it is refused.
    await expect(
      upsert(
        { definitionId: chosen, createId: randomUUID(), name: 'Golden edit' },
        `golden-edit-with-create-${chosen}`,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(listStoredPipelines().data?.length).toBe(before);
    expect(getStoredPipeline(chosen).data?.info).toMatchObject({
      name: 'Golden chosen id',
      revision: 1,
    });
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, chosen)).toEqual({
      success: true,
    });
    // Main's dispatch passes the id through.
    const viaDispatch = randomUUID();
    expect(
      await saveUserPipeline({
        createId: viaDispatch,
        name: 'Golden chosen id, dispatch',
        description: '',
        icon: '',
        content: parsePipelineText(GOLDEN_USER_PIPELINE_YAML),
      }),
    ).toMatchObject({ success: true, data: { id: viaDispatch } });
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, viaDispatch)).toEqual({
      success: true,
    });
  });

  it("records and clears a definition's share link through core, refusing an older link and leaving the definition as it was (CAN-7524)", async () => {
    const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: 'Golden share link',
      description: '',
      icon: '',
      content: parsePipelineText(GOLDEN_USER_PIPELINE_YAML),
    })) as IPCResult<PipelineInfo>;
    const id = saved.data?.id ?? '';
    const remoteId = `golden-share-${randomUUID()}`;
    const link = {
      accountId: 'golden-account',
      remoteId,
      contentHash: 'sha256:golden',
      shareScope: 'private' as const,
      sharedAt: '2026-12-02T10:00:00.000Z',
    };
    const set = await setPipelineDefinitionRemoteLink(id, link);
    expect(set).toMatchObject({ success: true, data: { id, remote: link } });
    expect(getStoredPipeline(id).data?.info.remote).toEqual(link);
    // An older link than the recorded one is refused; the newer one stays.
    const older = await setPipelineDefinitionRemoteLink(id, {
      ...link,
      contentHash: 'sha256:older',
      sharedAt: '2026-12-01T10:00:00.000Z',
    });
    expect(older.success).toBe(false);
    expect(getStoredPipeline(id).data?.info.remote).toEqual(link);
    // A link on a definition that doesn't exist is refused, and writes nothing.
    expect(
      (await setPipelineDefinitionRemoteLink(randomUUID(), link)).success,
    ).toBe(false);
    expect(await clearPipelineDefinitionRemoteLinks(remoteId)).toEqual({
      success: true,
      data: 1,
    });
    expect(getStoredPipeline(id).data?.info.remote).toBeUndefined();
    expect(await clearPipelineDefinitionRemoteLinks(remoteId)).toEqual({
      success: true,
      data: 0,
    });
    expect(getStoredPipeline(id).data?.info).toMatchObject({
      name: 'Golden share link',
      revision: 1,
    });
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  it("reads a project workflow's recorded share link with its document, and only for the project root it was recorded in (CAN-10127)", async () => {
    const remoteId = `golden-project-share-${randomUUID()}`;
    const link = {
      accountId: 'golden-account',
      remoteId,
      contentHash: 'sha256:golden-project',
      shareScope: 'organization' as const,
      sharedAt: '2026-12-13T10:00:00.000Z',
    };
    const request = {
      id: GOLDEN_PROJECT_PIPELINE_ID,
      cwd: world.worktreePath,
      filePath: projectFile(),
    };
    const catalogPath = getProjectPipelineShareLinksFilePath();
    let recorded: string | undefined;
    try {
      expect(writeProjectPipelineRemoteMetadata(projectFile(), link)).toEqual({
        success: true,
      });
      // Share decides create or update from this read; without the link it
      // shares the workflow a second time.
      expect(await invokeIpc(PIPELINE_CHANNELS.GET, request)).toMatchObject({
        success: true,
        data: { info: { source: 'project', remote: link } },
      });
      // A link recorded under another root is not this checkout's, and the
      // read reconciles nothing.
      recorded = readFileSync(catalogPath, 'utf8');
      const foreign = recorded.replace(
        /"rootIdentity": "[^"]*"/g,
        '"rootIdentity": "golden-other-root"',
      );
      expect(foreign).not.toBe(recorded);
      writeFileSync(catalogPath, foreign);
      const unlinked = (await invokeIpc(
        PIPELINE_CHANNELS.GET,
        request,
      )) as IPCResult<PipelineData>;
      expect(unlinked.success).toBe(true);
      expect(unlinked.data?.info.remote).toBeUndefined();
      expect(readFileSync(catalogPath, 'utf8')).toBe(foreign);
    } finally {
      // Undo the forged roots before removing this link, so no other entry
      // is left bound to a root that doesn't exist.
      if (recorded !== undefined) writeFileSync(catalogPath, recorded);
      clearProjectPipelineRemoteMetadataByRemoteId(remoteId);
    }
  });

  // CAN-5239: a stored user pipeline is dated by its first save on this host.
  it('dates a user definition by its first save, keeps that date on edits and lists it on its row only', async () => {
    const input = {
      name: 'Golden dated',
      description: '',
      icon: '',
      content: parsePipelineText(GOLDEN_USER_PIPELINE_YAML),
    };
    const before = Date.now();
    const created = (await invokeIpc(
      PIPELINE_CHANNELS.SAVE,
      input,
    )) as IPCResult<PipelineInfo>;
    const id = created.data?.id ?? '';
    const firstSaved = Date.parse(created.data?.createdAt ?? '');
    expect(firstSaved).toBeGreaterThanOrEqual(before);
    expect(firstSaved).toBeLessThanOrEqual(Date.now());
    // Stand in for a copy installed long ago, so a kept date is told apart
    // from the time of a later save.
    const installedAt = '2020-01-02T03:04:05.000Z';
    const indexPath = join(world.dataDir, 'pipelines', 'index.json');
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as {
      pipelines: { id: string }[];
    };
    writeFileSync(
      indexPath,
      JSON.stringify(
        {
          ...index,
          pipelines: index.pipelines.map((entry) =>
            entry.id === id ? { ...entry, createdAt: installedAt } : entry,
          ),
        },
        null,
        2,
      ),
    );
    // An edit keeps the stored date; the one its caller sends is never read.
    expect(
      await invokeIpc(PIPELINE_CHANNELS.SAVE, {
        ...input,
        id,
        expectedRevision: 1,
        name: 'Golden dated edit',
        createdAt: '1999-01-01T00:00:00.000Z',
      }),
    ).toMatchObject({
      success: true,
      data: { revision: 2, createdAt: installedAt },
    });
    expect(getStoredPipeline(id).data?.info.createdAt).toBe(installedAt);
    // The Remote Control rows carry the date for stored user pipelines only.
    const { listPipelines } = await import('../../services/pipelines-service');
    const rows = await listPipelines({
      projectId: GOLDEN_WORKSPACE_ID,
      worktreeId: GOLDEN_WORKTREE_ID,
    });
    expect(rows.find((row) => row.pipelineId === id)).toMatchObject({
      origin: 'user',
      installedAt,
    });
    const others = rows.filter((row) => row.origin !== 'user');
    expect(others.map((row) => row.origin)).toEqual(
      expect.arrayContaining(['bundled', 'project']),
    );
    expect(others.filter((row) => row.installedAt !== undefined)).toEqual([]);
    // A removal ends the copy: the same id installed again is dated anew.
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
    const reinstalled = saveStoredPipeline(input, { id });
    expect(
      Date.parse(reinstalled.data?.createdAt ?? ''),
    ).toBeGreaterThanOrEqual(before);
    expect(deleteStoredPipeline(id)).toEqual({ success: true });
  });
});

// CAN-5368: duplicates, enablement and replay go through core too.
// CAN-5782: a timed fire of a workflow-only definition needs a person's
// approval of its exact content. A person's save stamps it, an agent's
// write clears it, and Approve for schedules stamps the saved content only
// at the revision and digest the page shows.
describe('person approval for schedules', () => {
  it("stamps a person's save, clears on an agent's write and approves only the shown content", async () => {
    const runtime = goldenWorktreeActionRuntime(world.worktreePath);
    const metadata = (
      id: string,
    ): ReturnType<typeof readPipelineLocalMetadata> =>
      readPipelineLocalMetadata({ type: 'stored', source: 'user', value: id });
    const storedDigest = (id: string): string => {
      const stored = getStoredPipelineBySource('user', id);
      return nativeGrantContentHash(stored.data?.content);
    };
    const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: 'Golden approval',
      description: '',
      icon: '',
      content: parsePipelineText(GOLDEN_USER_PIPELINE_YAML),
    })) as IPCResult<PipelineInfo>;
    const id = saved.data?.id ?? '';
    expect(metadata(id).personApprovedDigest).toEqual({
      contentHash: storedDigest(id),
      revision: 1,
    });
    expect(
      await dispatchAgentAction(
        { type: 'pipeline.update', pipelineId: id, name: 'Agent approval' },
        runtime,
      ),
    ).toMatchObject({ isError: false });
    expect(metadata(id).agentAuthor).toBeDefined();
    expect(metadata(id).personApprovedDigest).toBeUndefined();
    const approve = (
      revision: number,
      contentDigest: string,
    ): Promise<unknown> =>
      invokeIpc(PIPELINE_CHANNELS.APPROVE_FOR_SCHEDULES, {
        pipelineId: id,
        revision,
        contentDigest,
        packageDigest: null,
      });
    expect(await approve(1, storedDigest(id))).toMatchObject({
      success: false,
      refusal: 'stale_revision',
    });
    expect(
      await approve(
        2,
        nativeGrantContentHash(parsePipelineText(GOLDEN_NO_JOBS_YAML)),
      ),
    ).toMatchObject({ success: false, refusal: 'content_mismatch' });
    expect(metadata(id).personApprovedDigest).toBeUndefined();
    expect(await approve(2, storedDigest(id))).toEqual({
      success: true,
      data: { contentHash: storedDigest(id), revision: 2 },
    });
    expect(metadata(id).personApprovedDigest).toEqual({
      contentHash: storedDigest(id),
      revision: 2,
    });
    // The person took the agent's content over, so it now counts as theirs.
    expect(metadata(id).agentAuthor).toBeUndefined();
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });
});

describe('workflow chat scope resolution channel (CAN-8244 phase 01g1)', () => {
  it('serves pipeline-editor:resolve-workflow-chat-scope with the resolver', async () => {
    (
      await import('../../ipc/pipeline-editor')
    ).registerPipelineEditorHandlers();
    // The resolver behind the channel refuses a malformed locator before it
    // reads the owner or the registry.
    const malformed = await invokeIpc(
      IPC_CHANNELS.pipelineEditorResolveWorkflowChatScope,
      { locator: { kind: 'nope' } },
    ).catch((error: unknown) => error);
    expect(malformed).toBeInstanceOf(Error);
    expect(String(malformed)).toContain('Invalid workflow chat locator');
    // An input error the window can show, not an unexpected failure.
    expect(readErrorClassification(malformed)).toMatchObject({
      code: 'input.not_accepted',
    });
    await expect(
      invokeIpc(IPC_CHANNELS.pipelineEditorResolveWorkflowChatScope, {
        locator: { kind: 'user', pipelineId: '../escape' },
      }),
    ).rejects.toThrow('Invalid pipelineId');

    // Phase 02a: acknowledgeWorkflowDraftReconciliation IPC refuses malformed input cleanly.
    const badReconcile = await invokeIpc(
      IPC_CHANNELS.pipelineEditorAcknowledgeWorkflowDraftReconciliation,
      { draftKey: '../escape', definitionId: 'wf-1', reconciledRevision: 1 },
    ).catch((error: unknown) => error);
    expect(badReconcile).toBeInstanceOf(Error);
    expect(String(badReconcile)).toContain('Invalid draftKey');
    expect(readErrorClassification(badReconcile)).toMatchObject({
      code: 'input.not_accepted',
    });
  });
});

describe("an automation change pinned to its turn's owner (CAN-8244)", () => {
  it('acts only while the resolved owner is the pinned one', async () => {
    const { dispatchAgentResourceAction } =
      await import('../../canopy-tools/resource-actions');
    const list = async (
      pinnedCallerOwner: Parameters<
        typeof dispatchAgentResourceAction
      >[1]['pinnedCallerOwner'],
      action: Parameters<typeof dispatchAgentResourceAction>[0] = {
        type: 'automation.list',
        includeRuns: false,
      },
    ): Promise<string> => {
      const response = await dispatchAgentResourceAction(action, {
        ...goldenWorktreeActionRuntime(world.worktreePath),
        ...(pinnedCallerOwner ? { pinnedCallerOwner } : {}),
      });
      return response.ok ? 'ok' : (response.error?.code ?? '');
    };
    // The golden project is Personal's: a turn pinned to it lists, and one
    // pinned to an organization fails closed as an unknown owner.
    expect(await list(undefined)).toBe('ok');
    expect(await list({ kind: 'personal' })).toBe('ok');
    expect(
      await list({
        kind: 'organization',
        organizationId: '3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
      }),
    ).toBe('owner_context_unavailable');
    // The same answer for any schedule id, so a turn whose owner changed
    // cannot tell another owner's schedules from missing ones.
    expect(
      await list(
        {
          kind: 'organization',
          organizationId: '3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
        },
        { type: 'automation.get', id: 'golden-missing-schedule' },
      ),
    ).toBe('owner_context_unavailable');
    expect(
      await list(undefined, {
        type: 'automation.get',
        id: 'golden-missing-schedule',
      }),
    ).toBe('not_found');
  });
});

describe('core definition copies, enablement and replay', () => {
  it('copies a bundled definition under an id core assigns, as a user definition', async () => {
    const before = new Set(
      (listStoredPipelines().data ?? []).map((info) => info.id),
    );
    const copied = (await invokeIpc(
      PIPELINE_CHANNELS.DUPLICATE,
      GOLDEN_BUNDLED_PIPELINE_ID,
    )) as IPCResult<PipelineInfo>;
    expect(copied).toMatchObject({
      success: true,
      data: { source: 'user', readonly: false, revision: 1 },
    });
    const id = copied.data?.id ?? '';
    expect(before.has(id)).toBe(false);
    const stored = getStoredPipeline(id).data;
    expect(stored?.info.name).toBe(`${stored?.content.name ?? ''}`);
    expect(stored?.info.name).toMatch(/ \(Copy\)$/);
    expect(stored?.content.readonly).toBeUndefined();
    expect(
      readPipelineLocalMetadata({ type: 'stored', source: 'user', value: id })
        .owner,
    ).toBe('personal');
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  it("never copies an organization's project workflow out as Personal", async () => {
    const contexts = jest
      .spyOn(resourceLanes, 'pipelineResourceContextEnabled')
      .mockReturnValue(true);
    const owner = jest
      .spyOn(pipelineInstallContext, 'readProjectPipelineOwner')
      .mockResolvedValue({
        type: 'organization',
        id: 'org-golden',
        name: null,
      });
    const before = listStoredPipelines().data?.length;
    try {
      await expect(
        runtime.instruction(
          'core.pipeline.definition.duplicate',
          {
            sourceDefinitionId: GOLDEN_PROJECT_PIPELINE_ID,
            scope: {
              workspaceId: GOLDEN_WORKSPACE_ID,
              worktreeId: GOLDEN_WORKTREE_ID,
            },
            _meta: { idempotencyKey: 'golden-org-copy' },
          },
          {
            caller: {
              principalId: 'local-desktop-user',
              clientInstanceId: 'golden-org-copy',
              authorityId: 'local-desktop',
              interfaceKind: 'test',
              grants: [PIPELINE_GRANTS.read, PIPELINE_GRANTS.write],
            },
            metadata: { idempotencyKey: 'golden-org-copy' },
          },
        ),
      ).rejects.toMatchObject({
        payload: { code: 'core.pipeline.contextMismatch' },
      });
      expect(listStoredPipelines().data?.length).toBe(before);
    } finally {
      owner.mockRestore();
      contexts.mockRestore();
    }
  });

  it('enables and disables read-only definitions through core', async () => {
    const runtime = goldenWorktreeActionRuntime(world.worktreePath);
    for (const pipelineId of [
      GOLDEN_BUNDLED_PIPELINE_ID,
      `curated:${GOLDEN_CURATED_KEY}`,
    ]) {
      expect(
        await dispatchAgentAction(
          { type: 'pipeline.set_enabled', pipelineId, enabled: false },
          runtime,
        ),
      ).toMatchObject({ isError: false });
      expect((await readPreferencesFile()).disabledPipelineIds).toContain(
        pipelineId,
      );
      await dispatchAgentAction(
        { type: 'pipeline.set_enabled', pipelineId, enabled: true },
        runtime,
      );
      expect((await readPreferencesFile()).disabledPipelineIds).not.toContain(
        pipelineId,
      );
    }
  });

  it('reads a bundled definition a user one shadows by its explicit source', async () => {
    const bundled = getStoredPipeline(GOLDEN_BUNDLED_PIPELINE_ID).data;
    expect(bundled?.info.source).toBe('bundled');
    const shadow = saveStoredPipeline(
      {
        name: 'Golden shadow',
        description: '',
        icon: '',
        content: parsePipelineText(GOLDEN_USER_PIPELINE_YAML),
      },
      { id: GOLDEN_BUNDLED_PIPELINE_ID },
    );
    expect(shadow).toMatchObject({
      success: true,
      data: { id: GOLDEN_BUNDLED_PIPELINE_ID },
    });
    try {
      expect(
        await invokeIpc(PIPELINE_CHANNELS.GET, {
          source: 'bundled',
          id: GOLDEN_BUNDLED_PIPELINE_ID,
        }),
      ).toMatchObject({
        success: true,
        data: { info: { source: 'bundled', name: bundled?.info.name } },
      });
      // An unreadable shadow never blocks the bundled read.
      const shadowFile = getStoredPipelinePath(GOLDEN_BUNDLED_PIPELINE_ID).data;
      if (shadowFile) rmSync(shadowFile);
      expect(
        await invokeIpc(PIPELINE_CHANNELS.GET, {
          source: 'bundled',
          id: GOLDEN_BUNDLED_PIPELINE_ID,
        }),
      ).toMatchObject({ success: true, data: { info: { source: 'bundled' } } });
    } finally {
      deleteStoredPipeline(GOLDEN_BUNDLED_PIPELINE_ID);
    }
  });

  it('answers a get with the revision of the document it read', async () => {
    const read = getStoredPipeline(world.userPipelineId).data;
    // A save landing between core's read and the row's index lookup.
    const index = jest
      .spyOn(readStoreModule, 'getStoredPipelineIndexEntry')
      .mockImplementation((id, source) => {
        index.mockRestore();
        const entry = readStoreModule.getStoredPipelineIndexEntry(id, source);
        return entry ? { ...entry, revision: (entry.revision ?? 0) + 1 } : null;
      });
    try {
      expect(
        await invokeIpc(PIPELINE_CHANNELS.GET, world.userPipelineId),
      ).toMatchObject({
        success: true,
        data: { info: { revision: read?.info.revision } },
      });
    } finally {
      index.mockRestore();
    }
  });

  it('replays a committed write for its key after a restart', async () => {
    const caller = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'golden-replay',
      authorityId: 'local-desktop',
      interfaceKind: 'test' as const,
      grants: [PIPELINE_GRANTS.read, PIPELINE_GRANTS.write],
    };
    const params = {
      definitionId: null,
      expectedRevision: null,
      scope: {},
      source: 'user' as const,
      name: 'Golden replay',
      format: 'yaml' as const,
      document: GOLDEN_USER_PIPELINE_YAML,
      _meta: { idempotencyKey: 'golden-replay-key' },
    };
    const upsert = (
      dispatcher: DesktopCanopyDispatcher,
    ): ReturnType<DesktopCanopyDispatcher['instruction']> =>
      dispatcher.instruction('core.pipeline.definition.upsert', params, {
        caller,
        metadata: { idempotencyKey: 'golden-replay-key' },
      });
    const first = await upsert(runtime);
    const count = listStoredPipelines().data?.length;
    const restarted = createDesktopRuntime();
    try {
      expect(await upsert(restarted)).toEqual(first);
      expect(listStoredPipelines().data?.length).toBe(count);
    } finally {
      await restarted.shutdown();
    }
  });
});

// CAN-5076: curated imports and share installs, captured on unchanged code
// before they move behind core definition ownership.
describe('installs from the curated catalog and shares', () => {
  const curatedHash = createHash('sha256')
    .update(GOLDEN_CURATED_YAML)
    .digest('hex');

  /** What an install left behind for one local id. */
  async function installedState(id: string): Promise<unknown> {
    const { flushSharedItemSubscriptions, readSharedItemSubscriptionLedger } =
      await import('../../canopy-cloud/shared-item-subscriptions');
    const { listPackageInstalls } =
      await import('../../pipelines/pipeline-package-service');
    await flushSharedItemSubscriptions();
    const stored = getStoredPipeline(id).data;
    return {
      info: stored?.info,
      text: readFileSync(getStoredPipelinePath(id).data ?? '', 'utf8'),
      owner: readPipelineLocalMetadata({
        type: 'stored',
        source: 'user',
        value: id,
      }).owner,
      context: await pipelineInstallContext
        .readStoredPipelineContext(id)
        .catch((error: unknown) => ({ thrown: String(error) })),
      subscriptions: (await readSharedItemSubscriptionLedger()).installs.filter(
        (install) => install.localIds.includes(id),
      ),
      packageInstalls: (await listPackageInstalls()).filter(
        (install) => install.localPipelineId === id,
      ),
    };
  }

  async function capturedInstall(
    install: () => Promise<unknown>,
    idOf: (result: unknown) => string | undefined,
    keep = false,
  ): Promise<unknown> {
    const before = new Set(
      (listStoredPipelines().data ?? []).map((info) => info.id),
    );
    let installedId: string | undefined;
    const result = await capture(async () => {
      const value = await install();
      installedId = idOf(value);
      return value;
    });
    const added = (listStoredPipelines().data ?? [])
      .map((info) => info.id)
      .filter((id) => !before.has(id));
    const state =
      installedId === undefined
        ? undefined
        : world.normalize(await installedState(installedId));
    if (!keep) for (const id of added) deleteStoredPipeline(id);
    return { result, added: added.length, state };
  }

  const ipcId = (value: unknown): string | undefined => {
    const result = value as IPCResult<PipelineInfo>;
    return result.success ? result.data?.id : undefined;
  };

  const packageShareId = (value: unknown): string | undefined => {
    const result = value as IPCResult<{ localPipelineId: string }>;
    return result.success ? result.data?.localPipelineId : undefined;
  };

  it('imports a curated revision as a user definition and refuses a stale one', async () => {
    expect({
      ipc: await capturedInstall(
        () =>
          invokeIpc(PIPELINE_CHANNELS.CURATED_IMPORT, {
            key: GOLDEN_CURATED_KEY,
            expectedContentHash: curatedHash,
          }),
        ipcId,
      ),
      ipcStale: await capturedInstall(
        () =>
          invokeIpc(PIPELINE_CHANNELS.CURATED_IMPORT, {
            key: GOLDEN_CURATED_KEY,
            expectedContentHash: '0'.repeat(64),
          }),
        ipcId,
      ),
      ipcMissing: await capturedInstall(
        () =>
          invokeIpc(PIPELINE_CHANNELS.CURATED_IMPORT, {
            key: 'missing-curated',
            expectedContentHash: curatedHash,
          }),
        ipcId,
      ),
      ipcInvalid: await capturedInstall(
        () =>
          invokeIpc(PIPELINE_CHANNELS.CURATED_IMPORT, {
            key: GOLDEN_CURATED_KEY,
          }),
        ipcId,
      ),
    }).toMatchSnapshot();
  });

  it('installs a share through pipelines:save with its provenance and refuses a missing one', async () => {
    const contexts = jest
      .spyOn(resourceLanes, 'pipelineResourceContextEnabled')
      .mockReturnValue(true);
    // The fields the share landing page sends: the reviewed snapshot's own.
    const save = (
      sourceRemoteId: string,
      yaml: string,
      id?: string,
    ): Promise<unknown> => {
      const content = parsePipelineText(yaml);
      return invokeIpc(PIPELINE_CHANNELS.SAVE, {
        ...(id === undefined ? {} : { id }),
        sourceRemoteId,
        name: content.name,
        description: content.description ?? '',
        icon: content.icon ?? '',
        content,
      });
    };
    try {
      const reinstallTarget = await world.saveUserPipeline(
        GOLDEN_USER_PIPELINE_YAML,
        'reinstall-target',
      );
      expect({
        install: await capturedInstall(
          () => save(GOLDEN_SHARED_REMOTE_ID, GOLDEN_SHARED_YAML),
          ipcId,
        ),
        missing: await capturedInstall(
          () => save('shared-missing', GOLDEN_SHARED_YAML),
          ipcId,
        ),
        reinstall: await capturedInstall(
          () =>
            save(
              GOLDEN_SHARED_DISPATCH_REMOTE_ID,
              GOLDEN_SHARED_DISPATCH_YAML,
              reinstallTarget,
            ),
          ipcId,
        ),
        reinstallUnknown: await capturedInstall(
          () =>
            save(
              GOLDEN_SHARED_REMOTE_ID,
              GOLDEN_SHARED_YAML,
              'missing-pipeline',
            ),
          ipcId,
        ),
      }).toMatchSnapshot();
      deleteStoredPipeline(reinstallTarget);
    } finally {
      contexts.mockRestore();
    }
  });

  it('installs public package shares through pipelines:install-package-share, and shares without resource contexts through pipelines:save', async () => {
    const installShare = (request: unknown): Promise<unknown> =>
      invokeIpc(PIPELINE_CHANNELS.INSTALL_PACKAGE_SHARE, request);
    const installedIds: string[] = [];
    const kept = async (install: () => Promise<unknown>): Promise<unknown> => {
      const captured = await capturedInstall(
        async () => {
          const result = await install();
          const id = packageShareId(result);
          if (id !== undefined && !installedIds.includes(id))
            installedIds.push(id);
          return result;
        },
        packageShareId,
        true,
      );
      return captured;
    };
    // The fields the share landing page sends: the reviewed snapshot's own.
    const saveShare = (sourceRemoteId: string): Promise<unknown> => {
      const content = parsePipelineText(GOLDEN_SHARED_YAML);
      return invokeIpc(PIPELINE_CHANNELS.SAVE, {
        sourceRemoteId,
        name: content.name,
        description: content.description ?? '',
        icon: content.icon ?? '',
        content,
      });
    };
    const firstPin = world.publicSharePin(GOLDEN_PUBLIC_SHARE_ID);
    const definitionOnly = {
      install: await kept(() => installShare(firstPin)),
      reinstall: await kept(() => installShare(firstPin)),
      stale: await kept(() =>
        installShare({
          ...firstPin,
          expectedPipelineContentHash: '0'.repeat(64),
        }),
      ),
      missing: await kept(() =>
        installShare({ ...firstPin, externalId: 'public-missing' }),
      ),
      update: await (async (): Promise<unknown> => {
        world.publishPublicShare(
          GOLDEN_PUBLIC_SHARE_ID,
          GOLDEN_PUBLIC_UPDATED_YAML,
        );
        return kept(() =>
          installShare(world.publicSharePin(GOLDEN_PUBLIC_SHARE_ID)),
        );
      })(),
    };
    const packagePin = world.publicSharePin(GOLDEN_PUBLIC_PACKAGE_SHARE_ID);
    const packaged = {
      install: await kept(() => installShare(packagePin)),
      reinstall: await kept(() => installShare(packagePin)),
      changedDigest: await kept(() =>
        installShare({
          ...packagePin,
          expectedPackageDigest: `pp:v1:${'A'.repeat(43)}`,
        }),
      ),
    };
    // A team share resolves through the scoped detail; this account has no
    // organization context to receipt it in, so the install is refused and
    // rolled back.
    const scopedRefused = await kept(() =>
      installShare({ ...firstPin, externalId: GOLDEN_TEAM_SHARE_ID }),
    );
    for (const id of installedIds.splice(0)) deleteStoredPipeline(id);
    const contexts = jest
      .spyOn(resourceLanes, 'pipelineResourceContextEnabled')
      .mockReturnValue(false);
    let withoutContexts: unknown;
    try {
      withoutContexts = {
        publicInstall: await kept(() =>
          installShare(world.publicSharePin(GOLDEN_PUBLIC_SHARE_ID)),
        ),
        packageInstall: await kept(() => installShare(packagePin)),
        save: await capturedInstall(
          () => saveShare(GOLDEN_SHARED_REMOTE_ID),
          ipcId,
        ),
        saveMissing: await capturedInstall(
          () => saveShare('shared-missing'),
          ipcId,
        ),
      };
    } finally {
      contexts.mockRestore();
      for (const id of installedIds.splice(0)) deleteStoredPipeline(id);
    }
    expect({
      definitionOnly,
      packaged,
      scopedRefused,
      withoutContexts,
    }).toMatchSnapshot();
  });

  it("installs an automation package's pipelines and files through Stage A, and keeps, updates or refuses them", async () => {
    const { installAutomationPipelines } =
      await import('../../pipelines/automation-pipeline-install');
    const { readPipelineAssetsManifest } =
      await import('../../pipelines/pipeline-asset-install');
    const { v1, v2, tampered } = world.automationPackages;
    const stageA = (
      automationPackage: GoldenAutomationPackage,
      existing?: Record<string, { id: string; hash: string }>,
    ): ReturnType<typeof installAutomationPipelines> =>
      installAutomationPipelines({
        remoteId: GOLDEN_AUTOMATION_SHARE_ID,
        packageRef: { version: 1, digest: automationPackage.digest },
        source: 'public',
        stage: 'pipelines',
        ...(existing
          ? {
              existingPipelines: Object.entries(existing).map(
                ([key, { id, hash }]) => ({
                  key,
                  localPipelineId: id,
                  expectedContentHash: hash,
                }),
              ),
            }
          : {}),
      });
    const ids: Record<string, string> = {};
    // Each call's result and cloud requests, then what every installed
    // pipeline holds after it, files included.
    const step = async (
      call: () => ReturnType<typeof installAutomationPipelines>,
    ): Promise<unknown> => {
      let response: Awaited<ReturnType<typeof call>> | undefined;
      const result = await capture(async () => {
        response = await call();
        return response;
      });
      for (const pipeline of response?.pipelines ?? []) {
        if (ids[pipeline.key] === undefined) {
          ids[pipeline.key] = pipeline.localPipelineId;
          world.replacements.push({
            value: pipeline.localPipelineId,
            token: `<${pipeline.key}>`,
          });
        }
      }
      const state: Record<string, unknown> = {};
      for (const [key, id] of Object.entries(ids))
        state[key] = {
          ...((await installedState(id)) as Record<string, unknown>),
          assets: await readPipelineAssetsManifest(id),
        };
      return { result, state: world.normalize(state) };
    };
    const installed = (
      automationPackage: GoldenAutomationPackage,
    ): Record<string, { id: string; hash: string }> => ({
      [GOLDEN_AUTOMATION_ENTRY_KEY]: {
        id: ids[GOLDEN_AUTOMATION_ENTRY_KEY] ?? '',
        hash:
          automationPackage.contentHashes[GOLDEN_AUTOMATION_ENTRY_KEY] ?? '',
      },
      [GOLDEN_AUTOMATION_WORKER_KEY]: {
        id: ids[GOLDEN_AUTOMATION_WORKER_KEY] ?? '',
        hash:
          automationPackage.contentHashes[GOLDEN_AUTOMATION_WORKER_KEY] ?? '',
      },
    });
    const before = (listStoredPipelines().data ?? []).length;
    const results = {
      install: await step(() => stageA(v1)),
      retry: await step(() => stageA(v1)),
      keep: await step(() => stageA(v1, installed(v1))),
      update: await step(() => stageA(v2, installed(v1))),
      editedRefused: await (async (): Promise<unknown> => {
        const entryId = ids[GOLDEN_AUTOMATION_ENTRY_KEY] ?? '';
        const edited = parsePipelineText(GOLDEN_USER_PIPELINE_YAML);
        saveStoredPipeline({
          id: entryId,
          name: edited.name,
          description: '',
          icon: '',
          content: edited,
        });
        return step(() => stageA(v1, installed(v2)));
      })(),
      tampered: await step(() => stageA(tampered)),
      missing: await step(() =>
        stageA({ digest: `pp:v1:${'A'.repeat(43)}`, contentHashes: {} }),
      ),
    };
    const added = (listStoredPipelines().data ?? []).length - before;
    for (const id of Object.values(ids)) deleteStoredPipeline(id);
    expect({ ...results, added }).toMatchSnapshot();
  });

  /** Stage A of a golden package, over the recorded pipelines when given. */
  async function automationStageA(
    automationPackage: GoldenAutomationPackage,
    existing?: {
      entry: string;
      worker: string;
      from: GoldenAutomationPackage;
    },
  ): Promise<InstallAutomationPipelinesResponse> {
    const { installAutomationPipelines } =
      await import('../../pipelines/automation-pipeline-install');
    return installAutomationPipelines({
      remoteId: GOLDEN_AUTOMATION_SHARE_ID,
      packageRef: { version: 1, digest: automationPackage.digest },
      source: 'public',
      stage: 'pipelines',
      ...(existing
        ? {
            existingPipelines: [
              {
                key: GOLDEN_AUTOMATION_ENTRY_KEY,
                localPipelineId: existing.entry,
                expectedContentHash:
                  existing.from.contentHashes[GOLDEN_AUTOMATION_ENTRY_KEY] ??
                  '',
              },
              {
                key: GOLDEN_AUTOMATION_WORKER_KEY,
                localPipelineId: existing.worker,
                expectedContentHash:
                  existing.from.contentHashes[GOLDEN_AUTOMATION_WORKER_KEY] ??
                  '',
              },
            ],
          }
        : {}),
    });
  }

  /** The local ids a Stage A install reported, by golden pipeline key. */
  const installedIds = (
    response: InstallAutomationPipelinesResponse,
  ): { entry: string; worker: string } => ({
    entry:
      response.pipelines.find(
        (pipeline) => pipeline.key === GOLDEN_AUTOMATION_ENTRY_KEY,
      )?.localPipelineId ?? '',
    worker:
      response.pipelines.find(
        (pipeline) => pipeline.key === GOLDEN_AUTOMATION_WORKER_KEY,
      )?.localPipelineId ?? '',
  });

  it('CAN-7336 a run that starts while an automation installs never sees the new workflow without its complete files', async () => {
    const { pipelineAssetEnvironment } =
      await import('../../pipelines/pipeline-asset-install');
    const { v1, v3 } = world.automationPackages;
    const stageA = automationStageA;
    const sha256 = (text: string): string =>
      createHash('sha256').update(text).digest('hex');
    // What a run that starts now loads: the stored entry workflow, and the
    // supporting file it reads from its asset folder.
    const runStart = (
      id: string,
      revisions: Record<string, GoldenAutomationPackage>,
    ): { workflow: string; notes: string } => {
      const text = storeModule.getStoredPipelineText(id);
      const hash =
        text.success && text.data !== undefined
          ? hashPipelinePackageYaml(text.data)
          : undefined;
      const workflow =
        hash === undefined
          ? 'absent'
          : (Object.entries(revisions).find(
              ([, revision]) =>
                revision.contentHashes[GOLDEN_AUTOMATION_ENTRY_KEY] === hash,
            )?.[0] ?? 'unknown');
      let notes = 'absent';
      try {
        const bytes = readFileSync(
          join(getPipelineAssetsDir(id), 'specialists', 'notes.md'),
          'utf8',
        );
        notes =
          sha256(bytes) === sha256(GOLDEN_AUTOMATION_NOTES)
            ? 'v1'
            : sha256(bytes) === sha256(GOLDEN_AUTOMATION_REVISED_NOTES)
              ? 'v3'
              : 'unknown';
      } catch {
        // Not written yet.
      }
      return { workflow, notes };
    };
    // Stage A installs each pipeline through core.pipeline.definition.import,
    // whose packaged remote writes the files and the document. A run starts
    // beside every file the install moves into place, through the gate every
    // run start passes first (CAN-7359): while the install is live it waits,
    // and it loads the workflow only once the gate lets it.
    const intents = await import('../../pipelines/pipeline-install-intents');
    const realMove = pipelineAssetEnvironment.moveAssetFile;
    const observed: Array<{ at: string; pending: boolean }> = [];
    const gated: Array<
      Promise<{ at: string; outcome: string; workflow: string; notes: string }>
    > = [];
    const gatedStart = async (at: string, id: string): Promise<void> => {
      let settled = false;
      gated.push(
        intents.whenPipelineDefinitionRecovered(id).then((outcome) => {
          settled = true;
          return { at, outcome, ...runStart(id, { v1, v3 }) };
        }),
      );
      for (let turn = 0; turn < 50 && !settled; turn += 1)
        await new Promise((resolve) => setImmediate(resolve));
      observed.push({ at, pending: !settled });
    };
    const move = jest
      .spyOn(pipelineAssetEnvironment, 'moveAssetFile')
      .mockImplementation(async (id, from, to) => {
        await gatedStart('before move', id);
        await realMove(id, from, to);
        await gatedStart('after move', id);
      });
    const created: string[] = [];
    try {
      const { entry, worker } = installedIds(await stageA(v1));
      created.push(entry, worker);
      const createdStarts = observed.splice(0);
      const createdRuns = await Promise.all(gated.splice(0));
      const installedRun = runStart(entry, { v1, v3 });

      await stageA(v3, { entry, worker, from: v1 });
      const updateStarts = observed.splice(0);
      const updateRuns = await Promise.all(gated.splice(0));
      const updatedRun = runStart(entry, { v1, v3 });

      expect({
        // A start during the install waits for it, so no run sees the
        // workflow with only some of its files: not the new document
        // without its file, nor the old document with the new file.
        createdStarts,
        createdRuns,
        installedRun,
        updateMixed: updateRuns.filter(
          (run) => (run.workflow === 'v3') !== (run.notes === 'v3'),
        ),
        updateStarts,
        updateRuns,
        updatedRun,
      }).toEqual({
        createdStarts: [
          { at: 'before move', pending: true },
          { at: 'after move', pending: true },
        ],
        createdRuns: [
          { at: 'before move', outcome: 'ready', workflow: 'v1', notes: 'v1' },
          { at: 'after move', outcome: 'ready', workflow: 'v1', notes: 'v1' },
        ],
        installedRun: { workflow: 'v1', notes: 'v1' },
        updateMixed: [],
        updateStarts: [
          { at: 'before move', pending: true },
          { at: 'after move', pending: true },
        ],
        updateRuns: [
          { at: 'before move', outcome: 'ready', workflow: 'v3', notes: 'v3' },
          { at: 'after move', outcome: 'ready', workflow: 'v3', notes: 'v3' },
        ],
        updatedRun: { workflow: 'v3', notes: 'v3' },
      });
    } finally {
      move.mockRestore();
      for (const id of created) if (id) deleteStoredPipeline(id);
    }
  });

  it('CAN-7336 a kept workflow edited after Stage A planned is refused before any of its files change', async () => {
    const { readPipelineAssetsManifest } =
      await import('../../pipelines/pipeline-asset-install');
    const { v1, v4 } = world.automationPackages;
    const { entry, worker } = installedIds(await automationStageA(v1));
    const notesPath = join(
      getPipelineAssetsDir(entry),
      'specialists',
      'notes.md',
    );
    const before = {
      notes: readFileSync(notesPath, 'utf8'),
      assets: await readPipelineAssetsManifest(entry),
    };
    // v4 keeps both pipelines' YAML, so Stage A only links them, and replaces
    // the entry's file. The person edits the entry once Stage A has planned,
    // as core.pipeline.definition.import starts installing it.
    const edited = parsePipelineText(GOLDEN_USER_PIPELINE_YAML);
    let editedOnce = false;
    setDesktopCanopyRuntime(
      new Proxy(runtime, {
        get: (target, property, receiver): unknown => {
          const value: unknown = Reflect.get(target, property, receiver);
          if (property !== 'instruction' || typeof value !== 'function')
            return value;
          return (
            name: unknown,
            params: unknown,
            ...rest: unknown[]
          ): unknown => {
            if (
              !editedOnce &&
              name === 'core.pipeline.definition.import' &&
              typeof params === 'object' &&
              params !== null &&
              'definitionId' in params &&
              params.definitionId === entry
            ) {
              editedOnce = true;
              saveStoredPipeline({
                id: entry,
                name: edited.name,
                description: '',
                icon: '',
                content: edited,
              });
            }
            const result: unknown = Reflect.apply(value, target, [
              name,
              params,
              ...rest,
            ]);
            return result;
          };
        },
      }),
    );
    try {
      const refused = await automationStageA(v4, {
        entry,
        worker,
        from: v1,
      }).then(
        () => 'installed',
        (error: unknown) =>
          error instanceof Error ? error.message : String(error),
      );
      expect({
        editedOnce,
        refusedAsEdited: refused.includes(
          'could not be saved exactly as shared',
        ),
        notes: readFileSync(notesPath, 'utf8'),
        assets: await readPipelineAssetsManifest(entry),
      }).toEqual({
        editedOnce: true,
        refusedAsEdited: true,
        notes: before.notes,
        assets: before.assets,
      });
    } finally {
      setDesktopCanopyRuntime(runtime);
      for (const id of [entry, worker]) if (id) deleteStoredPipeline(id);
    }
  });

  it('CAN-7364 a kept workflow edited between the check and the file writes is refused with its files put back and no new state', async () => {
    const { pipelineAssetEnvironment, readPipelineAssetsManifest } =
      await import('../../pipelines/pipeline-asset-install');
    const { isPipelineDefinitionClaimed, pipelineDefinitionRecoveryRefusal } =
      await import('../../pipelines/pipeline-install-intents');
    const { v1, v4 } = world.automationPackages;
    const { entry, worker } = installedIds(await automationStageA(v1));
    const notesPath = join(
      getPipelineAssetsDir(entry),
      'specialists',
      'notes.md',
    );
    const before = {
      notes: readFileSync(notesPath, 'utf8'),
      assets: await readPipelineAssetsManifest(entry),
    };
    // v4 keeps both pipelines' YAML, so Stage A only links them and replaces
    // the entry's file. The person edits the entry after the install checked
    // it, as the install writes its first file.
    const edited = parsePipelineText(GOLDEN_USER_PIPELINE_YAML);
    let editedText: string | undefined;
    const realWrite = pipelineAssetEnvironment.writeAssetFile;
    const write = jest
      .spyOn(pipelineAssetEnvironment, 'writeAssetFile')
      .mockImplementation(async (id, relativePath, bytes, mode) => {
        if (id === entry && editedText === undefined) {
          saveStoredPipeline({
            id: entry,
            name: edited.name,
            description: '',
            icon: '',
            content: edited,
          });
          editedText = storeModule.getStoredPipelineText(entry).data;
        }
        await realWrite(id, relativePath, bytes, mode);
      });
    try {
      const refused = await automationStageA(v4, {
        entry,
        worker,
        from: v1,
      }).then(
        () => 'installed',
        (error: unknown) =>
          error instanceof Error ? error.message : String(error),
      );
      expect({
        edited: editedText !== undefined,
        refusedAsEdited: refused.includes(
          'could not be saved exactly as shared. Try installing again.',
        ),
        documentIsTheEdit:
          storeModule.getStoredPipelineText(entry).data === editedText,
        notes: readFileSync(notesPath, 'utf8'),
        assets: await readPipelineAssetsManifest(entry),
        claimed: isPipelineDefinitionClaimed(entry),
        refusal: await pipelineDefinitionRecoveryRefusal(entry),
      }).toEqual({
        edited: true,
        refusedAsEdited: true,
        documentIsTheEdit: true,
        notes: before.notes,
        assets: before.assets,
        claimed: false,
        refusal: null,
      });
    } finally {
      write.mockRestore();
      for (const id of [entry, worker]) if (id) deleteStoredPipeline(id);
    }
  });
});

describe('workflow trigger (CAN-5782)', () => {
  const WORKFLOW_ONLY_YAML = [
    'pipeline:',
    '  name: Golden workflow only',
    '  on:',
    '    workflow:',
    '      inputs:',
    '        topic:',
    '          type: string',
    '          default: news',
    '  jobs:',
    '    run:',
    '      steps:',
    '        - run: echo workflow',
    '',
  ].join('\n');
  const WORKFLOW_AND_DISPATCH_YAML = [
    'pipeline:',
    '  name: Golden workflow and dispatch',
    '  on:',
    '    dispatch: {}',
    '    workflow: {}',
    '  jobs:',
    '    run:',
    '      steps:',
    '        - run: echo both',
    '',
  ].join('\n');

  it('reads and lists a workflow pipeline', async () => {
    const save = (yaml: string): Promise<unknown> => {
      const content = parsePipelineText(yaml);
      return invokeIpc(PIPELINE_CHANNELS.SAVE, {
        name: content.name,
        description: '',
        icon: '',
        content,
      });
    };
    const ids: string[] = [];
    const saved = async (yaml: string): Promise<string> => {
      const result = await save(yaml);
      const id =
        typeof result === 'object' &&
        result !== null &&
        'data' in result &&
        typeof result.data === 'object' &&
        result.data !== null &&
        'id' in result.data &&
        typeof result.data.id === 'string'
          ? result.data.id
          : '';
      ids.push(id);
      return id;
    };
    const workflowOnlyId = await saved(WORKFLOW_ONLY_YAML);
    const mixedId = await saved(WORKFLOW_AND_DISPATCH_YAML);
    const rows = async (): Promise<unknown> => {
      const listed = await invokeIpc(PIPELINE_CHANNELS.LIST);
      const data =
        typeof listed === 'object' &&
        listed !== null &&
        'data' in listed &&
        Array.isArray(listed.data)
          ? listed.data
          : [];
      return data
        .filter(
          (row: PipelineInfo) =>
            row.id === workflowOnlyId || row.id === mixedId,
        )
        .map((row: PipelineInfo) => ({
          name: row.name,
          triggerTypes: row.triggerTypes,
        }));
    };
    // Warm the curated catalog cache, so the captured list makes the same
    // cloud requests whether this test runs alone or after the others.
    await invokeIpc(PIPELINE_CHANNELS.LIST);
    const content = parsePipelineText(WORKFLOW_ONLY_YAML);
    const withDispatch = setTriggerTypes(content.on, ['workflow', 'dispatch']);
    try {
      expect(
        await captureAll({
          list: rows,
          get: () => invokeIpc(PIPELINE_CHANNELS.GET, workflowOnlyId),
          // Shared like any other pipeline (CAN-5782 writer, phase 02): the
          // request is sent (the golden cloud answers writes with a 404).
          // Without resource contexts, so no context check is involved.
          shareCreate: async () => {
            const contexts = jest
              .spyOn(resourceLanes, 'pipelineResourceContextEnabled')
              .mockReturnValue(false);
            try {
              return await invokeIpc(PIPELINE_CHANNELS.SHARED_CREATE, {
                rawPipeline: WORKFLOW_AND_DISPATCH_YAML,
                shareScope: 'private',
              });
            } finally {
              contexts.mockRestore();
            }
          },
          // The share dialog's review no longer blocks a workflow pipeline:
          // it is ready to package, with no blocker.
          packagedShare: async () => {
            const contexts = jest
              .spyOn(resourceLanes, 'pipelineResourceContextEnabled')
              .mockReturnValue(false);
            try {
              const analysis = await invokeIpc(
                PIPELINE_CHANNELS.ANALYZE_PACKAGE,
                { rawPipeline: WORKFLOW_AND_DISPATCH_YAML },
              );
              const summary =
                typeof analysis === 'object' &&
                analysis !== null &&
                'data' in analysis &&
                typeof analysis.data === 'object' &&
                analysis.data !== null
                  ? analysis.data
                  : {};
              return {
                state: 'state' in summary ? summary.state : undefined,
                blockers:
                  'blockers' in summary && Array.isArray(summary.blockers)
                    ? summary.blockers.map((blocker: unknown) =>
                        typeof blocker === 'object' &&
                        blocker !== null &&
                        'code' in blocker
                          ? blocker.code
                          : blocker,
                      )
                    : [],
              };
            } finally {
              contexts.mockRestore();
            }
          },
          // The trigger setters keep the `workflow:` block and its inputs.
          setTriggerTypes: () => Promise.resolve(withDispatch),
          backToWorkflowOnly: () =>
            Promise.resolve(setTriggerTypes(withDispatch, ['workflow'])),
          setWorkflowInputs: () =>
            Promise.resolve(
              getTriggerInputDefs(
                setTriggerInputDefs(content.on, 'workflow', {
                  topic: { type: 'string', default: 'sports' },
                }),
                'workflow',
              ),
            ),
        }),
      ).toMatchSnapshot();
    } finally {
      for (const id of ids) if (id) deleteStoredPipeline(id);
    }
  });
});

describe('workflow schedules (CAN-5782)', () => {
  const SCHEDULED_YAML = [
    'pipeline:',
    '  name: Golden workflow page',
    '  scope: global',
    '  on:',
    '    dispatch:',
    '      inputs:',
    '        topic:',
    '          type: string',
    '  jobs:',
    '    run:',
    '      steps:',
    '        - run: echo scheduled',
    '',
  ].join('\n');
  const savedId = async (): Promise<string> => {
    const content = parsePipelineText(SCHEDULED_YAML);
    const result = await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: content.name,
      description: '',
      icon: '',
      content,
    });
    return typeof result === 'object' &&
      result !== null &&
      'data' in result &&
      typeof result.data === 'object' &&
      result.data !== null &&
      'id' in result.data &&
      typeof result.data.id === 'string'
      ? result.data.id
      : '';
  };
  const schedule = (
    pipelineId: string,
    inputs: Record<string, string>,
  ): Record<string, unknown> => ({
    name: 'Golden schedule',
    schedule: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'local' },
    action: {
      type: 'worktree_pipeline',
      target: { kind: 'global' },
      pipelineId,
      pipelineSource: 'user',
      pipelineName: 'Golden workflow page',
      inputs,
    },
    // Off: the schedule never runs here, and turning it on is not under test.
    enabled: false,
    executionContext: 'personal',
  });
  const createdId = (response: unknown): string =>
    typeof response === 'object' &&
    response !== null &&
    'activity' in response &&
    typeof response.activity === 'object' &&
    response.activity !== null &&
    'id' in response.activity &&
    typeof response.activity.id === 'string'
      ? response.activity.id
      : '';
  const workflowPage = async (pipelineId: string): Promise<unknown> => {
    const listed = (await invokeIpc(PIPELINE_CHANNELS.LIST)) as IPCResult<
      PipelineInfo[]
    >;
    const rows = listed.success ? (listed.data ?? []) : [];
    return rows.find((row) => row.id === pipelineId)?.workflowPage ?? null;
  };

  beforeAll(async () => {
    const { registerAutomationsHandlers } =
      await import('../../ipc/automations');
    registerAutomationsHandlers({
      getMainWindow: () => null,
      getAppAdvisorWindow: () => null,
      // No schedule runs here, so nothing opens a window.
      openAppAdvisorWindow: () =>
        Promise.reject(new Error('No window in this golden.')),
      ensureAppAdvisorWindow: () =>
        Promise.reject(new Error('No window in this golden.')),
      sendAppAdvisorWindowCommand: () => undefined,
    });
  });

  // CAN-8876: Labs turns Bots on by default, so a case that pins the
  // experiment hands Labs its choice back afterwards.
  afterEach(() => {
    mockBotsExperiment = undefined;
  });

  // CAN-8135: automation.list's createdBy and pipeline.history's schedules,
  // read from the committed automations file. CAN-8143: a removed schedule
  // keeps its target and owner beside its history, so the caller that
  // listed it reads that history, marked removed.
  it('filters schedules by maker and reads the history of current and removed schedules', async () => {
    const pipelineId = await savedId();
    const runtime = goldenWorktreeActionRuntime(world.worktreePath, {
      chatId: 'schedule-history-chat',
    });
    const personScheduleId = createdId(
      await invokeIpc(
        IPC_CHANNELS.automationsCreate,
        schedule(pipelineId, { topic: 'person' }),
      ),
    );
    const removedScheduleId = createdId(
      await invokeIpc(
        IPC_CHANNELS.automationsCreate,
        schedule(pipelineId, { topic: 'removed' }),
      ),
    );
    const listed = async (createdBy?: string): Promise<unknown> => {
      const response = (await dispatchAgentAction(
        {
          type: 'automation.list',
          includeRuns: false,
          ...(createdBy ? { createdBy } : {}),
        },
        runtime,
      )) as { result?: { result?: { activities?: unknown[] } } };
      return (response.result?.result?.activities ?? [])
        .filter(
          (activity): activity is { id: string; createdBy?: unknown } =>
            typeof activity === 'object' &&
            activity !== null &&
            'id' in activity &&
            (activity.id === personScheduleId ||
              activity.id === removedScheduleId),
        )
        .map((activity) => [activity.id, activity.createdBy ?? null]);
    };
    try {
      expect(personScheduleId).not.toBe('');
      expect(await listed()).toEqual(
        expect.arrayContaining([
          [personScheduleId, { kind: 'person' }],
          [removedScheduleId, { kind: 'person' }],
        ]),
      );
      expect(await listed('person')).toHaveLength(2);
      expect(await listed('any_agent')).toEqual([]);
      expect(await listed('me')).toEqual([]);
      await invokeIpc(IPC_CHANNELS.automationsDelete, {
        id: removedScheduleId,
      });
      const history = (await dispatchAgentAction(
        { type: 'pipeline.history', pipelineId },
        runtime,
      )) as {
        result?: {
          result?: {
            schedules?: Array<{
              scheduleId: string;
              removed: boolean;
              log: { events: Array<{ change: string }> };
            }>;
          };
        };
      };
      const schedules = history.result?.result?.schedules ?? [];
      expect(
        schedules.map((entry) => [
          entry.scheduleId,
          entry.removed,
          entry.log.events.map((event) => event.change),
        ]),
      ).toEqual([
        [personScheduleId, false, ['created']],
        [removedScheduleId, true, ['created', 'schedule_removed']],
      ]);
      // CAN-7409: the workflow's own History reads a schedule's creation
      // as a schedule added to it, never as the workflow being created.
      const windowHistory = (await invokeIpc(
        PIPELINE_CHANNELS.HISTORY,
        pipelineId,
      )) as IPCResult<WorkflowHistoryView | null>;
      expect(
        (windowHistory.data?.entries ?? [])
          .filter((entry) => entry.schedule !== undefined)
          .map((entry) => [
            entry.schedule?.scheduleId,
            entry.schedule?.removed,
            entry.change,
          ]),
      ).toEqual(
        expect.arrayContaining([
          [personScheduleId, false, 'schedule_added'],
          [removedScheduleId, true, 'schedule_added'],
          [removedScheduleId, true, 'schedule_removed'],
        ]),
      );
      expect(
        (windowHistory.data?.entries ?? []).filter(
          (entry) => entry.schedule !== undefined,
        ),
      ).toHaveLength(3);
    } finally {
      await invokeIpc(IPC_CHANNELS.automationsDelete, {
        id: personScheduleId,
      });
      deleteStoredPipeline(pipelineId);
    }
  });

  // CAN-8147: the install dialog's one step. Main saves the bundled
  // workflow and the schedule, and a failed step leaves both, and their
  // history, exactly as they were.
  describe('installing a shared automation', () => {
    const sharedYaml = (step: string): string =>
      [
        'pipeline:',
        '  name: Golden shared workflow',
        '  scope: global',
        '  on:',
        '    dispatch: {}',
        '  jobs:',
        '    run:',
        '      steps:',
        `        - run: echo ${step}`,
        '',
      ].join('\n');
    const share = (
      step: string,
      expression: string,
      capabilityPackage = false,
    ): Record<string, unknown> => ({
      id: 'golden-shared-automation',
      contentHash: 'a'.repeat(64),
      automation: {
        version: 6,
        name: 'Golden shared schedule',
        description: '',
        trigger: { kind: 'cron', expression, timezone: 'local' },
        action: {
          type: 'worktree_pipeline',
          target: { kind: 'global' },
          pipeline: {
            source: 'inline',
            name: 'Golden shared workflow',
            rawPipeline: sharedYaml(step),
            pipelineContentHash: hashPipelinePackageYaml(sharedYaml(step)),
          },
          inputKeys: [],
        },
        ...(capabilityPackage
          ? {
              capabilityPackage: {
                version: 1,
                digest: `pp:v1:${'A'.repeat(43)}`,
              },
            }
          : {}),
        hasRunCondition: false,
      },
    });
    const install = (
      shared: Record<string, unknown>,
      existingAutomationId?: string,
      verified = true,
    ): Promise<unknown> =>
      invokeIpc(IPC_CHANNELS.automationsInstallShared, {
        share: shared,
        bindings: verified
          ? { pipelineResolution: { status: 'resolved', scopes: ['global'] } }
          : {},
        installedAt: '2026-11-28T00:00:00.000Z',
        // A public share is checked here; a team share asks the cloud.
        source: 'public',
        ...(existingAutomationId ? { existingAutomationId } : {}),
        // Off: the schedule never runs here.
        leaveDisabled: true,
      });
    const installedId = (response: unknown): string =>
      typeof response === 'object' &&
      response !== null &&
      'automationId' in response &&
      typeof response.automationId === 'string'
        ? response.automationId
        : '';
    const storedAutomations = (): {
      activities: ScheduledActivity[];
      removedScheduleHistory?: Array<{ scheduleId: string }>;
    } => {
      try {
        return JSON.parse(readFileSync(getAutomationsFilePath(), 'utf8')) as {
          activities: ScheduledActivity[];
          removedScheduleHistory?: Array<{ scheduleId: string }>;
        };
      } catch {
        return { activities: [] };
      }
    };
    const storedSchedule = (id: string): ScheduledActivity | undefined =>
      storedAutomations().activities.find((activity) => activity.id === id);
    const changes = (
      log:
        | { events: ReadonlyArray<{ change: string; actor: { kind: string } }> }
        | undefined,
    ): Array<[string, string]> =>
      (log?.events ?? []).map((event) => [event.change, event.actor.kind]);
    const workflowLog = (id: string): unknown =>
      readPipelineLocalMetadata({ type: 'stored', source: 'user', value: id })
        .workflowProvenance;
    const bundledId = (scheduleId: string): string =>
      storedSchedule(scheduleId)?.installedFrom?.bundledPipelineLocalId ?? '';
    const sharedWorkflowIds = (): string[] =>
      (listStoredPipelines().data ?? [])
        .filter((pipeline) => pipeline.name === 'Golden shared workflow')
        .map((pipeline) => pipeline.id);
    const archivedIds = (): string[] =>
      (storedAutomations().removedScheduleHistory ?? []).map(
        (entry) => entry.scheduleId,
      );
    const cleanUp = async (
      scheduleId: string,
      pipelineId: string,
    ): Promise<void> => {
      if (scheduleId)
        await invokeIpc(IPC_CHANNELS.automationsDelete, { id: scheduleId });
      if (pipelineId) deleteStoredPipeline(pipelineId);
    };
    let packageService: typeof PipelinePackageService;
    beforeAll(async () => {
      packageService = await import('../../pipelines/pipeline-package-service');
    });

    it('records one event per thing it creates or changes, by the person', async () => {
      const installed = await install(share('first', '0 9 * * 1-5'));
      const scheduleId = installedId(installed);
      const pipelineId = bundledId(scheduleId);
      try {
        expect(installed).toEqual({
          ok: true,
          automationId: scheduleId,
          outcome: 'installed',
        });
        expect(pipelineId).not.toBe('');
        expect(storedSchedule(scheduleId)?.enabled).toBe(false);
        expect(changes(storedSchedule(scheduleId)?.workflowProvenance)).toEqual(
          [['created', 'person']],
        );
        expect(changes(workflowLog(pipelineId) as never)).toEqual([
          ['created', 'person'],
        ]);
        const updated = await install(
          share('second', '0 10 * * 1-5'),
          scheduleId,
        );
        expect(updated).toEqual({
          ok: true,
          automationId: scheduleId,
          outcome: 'updated',
        });
        expect(bundledId(scheduleId)).toBe(pipelineId);
        expect(changes(storedSchedule(scheduleId)?.workflowProvenance)).toEqual(
          [
            ['created', 'person'],
            ['schedule_changed', 'person'],
          ],
        );
        expect(changes(workflowLog(pipelineId) as never)).toEqual([
          ['created', 'person'],
          ['edited', 'person'],
        ]);
        expect(archivedIds()).not.toContain(scheduleId);
      } finally {
        await cleanUp(scheduleId, pipelineId);
      }
    });

    it('leaves no workflow, schedule or history when it fails after the workflow step', async () => {
      const workflowsBefore = sharedWorkflowIds();
      const archivedBefore = archivedIds();
      const schedulesBefore = storedAutomations().activities.length;
      // An unverified workflow refuses the schedule after the workflow saved.
      const failed = await install(
        share('first', '0 9 * * 1-5'),
        undefined,
        false,
      );
      expect(failed).toEqual({
        ok: false,
        error:
          'Verify the selected workflow before installing this automation.',
      });
      expect(sharedWorkflowIds()).toEqual(workflowsBefore);
      expect(storedAutomations().activities).toHaveLength(schedulesBefore);
      expect(archivedIds()).toEqual(archivedBefore);

      // An update puts the workflow back as it was, history included.
      const scheduleId = installedId(
        await install(share('first', '0 9 * * 1-5')),
      );
      const pipelineId = bundledId(scheduleId);
      try {
        // A retry after the failure records one creation each.
        expect(changes(storedSchedule(scheduleId)?.workflowProvenance)).toEqual(
          [['created', 'person']],
        );
        expect(changes(workflowLog(pipelineId) as never)).toEqual([
          ['created', 'person'],
        ]);
        const scheduleBefore = storedSchedule(scheduleId);
        const workflowBefore = getStoredPipelineBySource('user', pipelineId);
        const logBefore = workflowLog(pipelineId);
        const failedUpdate = await install(
          share('second', '0 10 * * 1-5'),
          scheduleId,
          false,
        );
        expect(failedUpdate).toMatchObject({ ok: false });
        // The workflow save renamed the schedule in passing; the undo puts
        // its name and history back, and only the write time moves.
        expect({
          ...storedSchedule(scheduleId),
          updatedAt: scheduleBefore?.updatedAt,
        }).toEqual(scheduleBefore);
        expect(workflowLog(pipelineId)).toEqual(logBefore);
        const workflowAfter = getStoredPipelineBySource('user', pipelineId);
        expect(workflowAfter.data?.rawContent).toBe(
          workflowBefore.data?.rawContent,
        );
      } finally {
        await cleanUp(scheduleId, pipelineId);
      }
    });

    it('leaves no workflow, schedule or history when it fails after the schedule step', async () => {
      const refused = jest
        .spyOn(packageService, 'installAutomationCapabilityPackage')
        .mockRejectedValue(new Error('Golden package refusal.'));
      const workflowsBefore = sharedWorkflowIds();
      const archivedBefore = archivedIds();
      const schedulesBefore = storedAutomations().activities.length;
      let scheduleId = '';
      let pipelineId = '';
      try {
        expect(await install(share('first', '0 9 * * 1-5', true))).toEqual({
          ok: false,
          error: 'Golden package refusal.',
        });
        expect(sharedWorkflowIds()).toEqual(workflowsBefore);
        expect(storedAutomations().activities).toHaveLength(schedulesBefore);
        expect(archivedIds()).toEqual(archivedBefore);

        // An update puts the schedule and the workflow back exactly.
        scheduleId = installedId(await install(share('first', '0 9 * * 1-5')));
        pipelineId = bundledId(scheduleId);
        const scheduleBefore = storedSchedule(scheduleId);
        const logBefore = workflowLog(pipelineId);
        expect(
          await install(share('second', '0 10 * * 1-5', true), scheduleId),
        ).toEqual({ ok: false, error: 'Golden package refusal.' });
        expect({
          ...storedSchedule(scheduleId),
          updatedAt: scheduleBefore?.updatedAt,
        }).toEqual(scheduleBefore);
        expect(workflowLog(pipelineId)).toEqual(logBefore);
        expect(archivedIds()).toEqual(archivedBefore);
      } finally {
        refused.mockRestore();
        await cleanUp(scheduleId, pipelineId);
      }
    });

    it('refuses a share with a malformed origin before it changes anything', async () => {
      const subscriptions =
        await import('../../canopy-cloud/shared-item-subscriptions');
      const malformed = [
        [
          { contentHash: 'not-a-content-hash' },
          'Automation installedFrom.contentHash must be a 64-character hex hash.',
        ],
        [
          { id: 'Not a shared id!' },
          'Automation installedFrom.remoteId must be a valid shared resource id.',
        ],
      ] as const;
      // A fresh install is refused with no workflow or schedule left.
      const workflowsBefore = sharedWorkflowIds();
      const schedulesBefore = storedAutomations().activities.length;
      expect(
        await install({
          ...share('first', '0 9 * * 1-5'),
          ...malformed[0][0],
        }),
      ).toEqual({ ok: false, error: malformed[0][1] });
      expect(sharedWorkflowIds()).toEqual(workflowsBefore);
      expect(storedAutomations().activities).toHaveLength(schedulesBefore);

      const scheduleId = installedId(
        await install(share('first', '0 9 * * 1-5')),
      );
      const pipelineId = bundledId(scheduleId);
      const packageInstall = jest
        .spyOn(packageService, 'installAutomationCapabilityPackage')
        .mockResolvedValue(undefined);
      const subscribed = jest.spyOn(subscriptions, 'recordSharedItemInstall');
      try {
        const scheduleBefore = storedSchedule(scheduleId);
        const workflowBefore = getStoredPipelineBySource('user', pipelineId)
          .data?.rawContent;
        const logBefore = workflowLog(pipelineId);
        const archivedBefore = archivedIds();
        for (const [origin, error] of malformed) {
          expect(
            await install(
              { ...share('second', '0 10 * * 1-5', true), ...origin },
              scheduleId,
            ),
          ).toEqual({ ok: false, error });
          // Nothing was written, so not even the write time moves.
          expect(storedSchedule(scheduleId)).toEqual(scheduleBefore);
          expect(
            getStoredPipelineBySource('user', pipelineId).data?.rawContent,
          ).toBe(workflowBefore);
          expect(workflowLog(pipelineId)).toEqual(logBefore);
          expect(archivedIds()).toEqual(archivedBefore);
        }
        expect(packageInstall).not.toHaveBeenCalled();
        expect(subscribed).not.toHaveBeenCalled();
      } finally {
        packageInstall.mockRestore();
        subscribed.mockRestore();
        await cleanUp(scheduleId, pipelineId);
      }
    });

    it('refuses an update while the workflow it recorded is listed but cannot be read, and creates one only when it is gone', async () => {
      const scheduleId = installedId(
        await install(share('first', '0 9 * * 1-5')),
      );
      const pipelineId = bundledId(scheduleId);
      const indexPath = join(world.dataDir, 'pipelines', 'index.json');
      const workflowFile = getStoredPipelinePath(pipelineId).data ?? '';
      const workflowBytes = readFileSync(workflowFile, 'utf8');
      const indexBytes = readFileSync(indexPath, 'utf8');
      const workflowsBefore = sharedWorkflowIds();
      try {
        const scheduleBefore = storedSchedule(scheduleId);
        const logBefore = workflowLog(pipelineId);
        const archivedBefore = archivedIds();
        const loaderError = (): string =>
          getStoredPipelineBySource('user', pipelineId).error ?? '';
        const damage: Array<() => string> = [
          // The file no longer parses: the loader's own message.
          () => {
            writeFileSync(workflowFile, 'pipeline: [unclosed\n');
            return loaderError();
          },
          // Still listed, but its file is empty.
          () => {
            writeFileSync(workflowFile, '');
            return loaderError();
          },
          // The list itself cannot be read, so it cannot say.
          () => {
            rmSync(indexPath);
            mkdirSync(indexPath);
            return 'The local workflow catalog could not be read. Try again.';
          },
        ];
        for (const breakIt of damage) {
          const error = breakIt();
          expect(error).not.toBe('');
          const refused = await install(
            share('second', '0 10 * * 1-5'),
            scheduleId,
          );
          writeFileSync(workflowFile, workflowBytes);
          rmSync(indexPath, { recursive: true, force: true });
          writeFileSync(indexPath, indexBytes);
          expect(refused).toEqual({ ok: false, error });
          // No new workflow, and the copy still points at the person's.
          expect(sharedWorkflowIds()).toEqual(workflowsBefore);
          expect(storedSchedule(scheduleId)).toEqual(scheduleBefore);
          expect(workflowLog(pipelineId)).toEqual(logBefore);
          expect(archivedIds()).toEqual(archivedBefore);
        }
        // Truly gone, its file or its entry: the update saves the shared
        // workflow as a new one, as before.
        rmSync(workflowFile);
        expect(
          await install(share('second', '0 10 * * 1-5'), scheduleId),
        ).toEqual({ ok: true, automationId: scheduleId, outcome: 'updated' });
        const replacementId = bundledId(scheduleId);
        expect(replacementId).not.toBe('');
        expect(replacementId).not.toBe(pipelineId);
        deleteStoredPipeline(replacementId);
        expect(
          await install(share('third', '0 11 * * 1-5'), scheduleId),
        ).toEqual({ ok: true, automationId: scheduleId, outcome: 'updated' });
        expect(bundledId(scheduleId)).not.toBe('');
        expect(bundledId(scheduleId)).not.toBe(replacementId);
      } finally {
        await cleanUp(scheduleId, pipelineId);
        for (const id of sharedWorkflowIds())
          if (!workflowsBefore.includes(id)) deleteStoredPipeline(id);
      }
    });

    it('keeps a newer save by the person made during the install', async () => {
      let reached: () => void = () => undefined;
      const paused = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const refused = jest
        .spyOn(packageService, 'installAutomationCapabilityPackage')
        .mockImplementation(async () => {
          reached();
          await released;
          throw new Error('Golden package refusal.');
        });
      let scheduleId = '';
      let pipelineId = '';
      try {
        const pending = install(share('first', '0 9 * * 1-5', true));
        await paused;
        scheduleId =
          storedAutomations().activities.find(
            (activity) => activity.name === 'Golden shared schedule',
          )?.id ?? '';
        pipelineId = bundledId(scheduleId);
        // The person edits the workflow and the schedule while it installs.
        const content = parsePipelineText(sharedYaml('mine'));
        const revision = getStoredPipelineBySource('user', pipelineId).data
          ?.info.revision;
        expect(
          await invokeIpc(PIPELINE_CHANNELS.SAVE, {
            id: pipelineId,
            ...(revision === undefined ? {} : { expectedRevision: revision }),
            name: 'Golden shared workflow',
            description: '',
            icon: '',
            content,
          }),
        ).toMatchObject({ success: true });
        expect(
          await invokeIpc(IPC_CHANNELS.automationsUpdate, {
            id: scheduleId,
            name: 'My golden schedule',
          }),
        ).toMatchObject({ ok: true });
        release();
        expect(await pending).toMatchObject({
          ok: false,
          error: 'Golden package refusal.',
        });
        expect(storedSchedule(scheduleId)?.name).toBe('My golden schedule');
        expect(
          getStoredPipelineBySource('user', pipelineId).data?.content.jobs,
        ).toEqual(content.jobs);
        // Both renames are the person's own: their workflow save names the
        // schedule after it, then they rename it.
        expect(changes(storedSchedule(scheduleId)?.workflowProvenance)).toEqual(
          [
            ['created', 'person'],
            ['renamed', 'person'],
            ['renamed', 'person'],
          ],
        );
      } finally {
        refused.mockRestore();
        await cleanUp(scheduleId, pipelineId);
      }
    });
  });

  const historyResult = (response: unknown): Record<string, unknown> =>
    (response as { result?: { result?: Record<string, unknown> } }).result
      ?.result ?? {};
  const listedSchedules = async (
    caller: ReturnType<typeof goldenWorktreeActionRuntime>,
    createdBy?: string,
  ): Promise<Array<[string, unknown]>> => {
    const response = (await dispatchAgentAction(
      {
        type: 'automation.list',
        includeRuns: false,
        ...(createdBy ? { createdBy } : {}),
      },
      caller,
    )) as { result?: { result?: { activities?: unknown[] } } };
    return (response.result?.result?.activities ?? []).flatMap(
      (activity): Array<[string, unknown]> =>
        typeof activity === 'object' && activity !== null && 'id' in activity
          ? [
              [
                String(activity.id),
                'createdBy' in activity ? activity.createdBy : null,
              ],
            ]
          : [],
    );
  };
  const scheduleHistory = (history: Record<string, unknown>): unknown =>
    (
      (history.schedules ?? []) as Array<{
        scheduleId: string;
        removed: boolean;
        log: { events: Array<{ change: string; actor: unknown }> };
      }>
    ).map((entry) => [
      entry.scheduleId,
      entry.removed,
      entry.log.events.map((event) => [event.change, event.actor]),
    ]);

  // The app loads the automations file through start() when it launches.
  // A fresh module registry is a relaunch: its service's first load is
  // start(), and history and maker filters still read what was saved.
  // CAN-8143: a removed schedule's target and owner are read back from disk
  // with its history. One kept before they were recorded has neither, so
  // it stays left out.
  // CAN-7409: a schedule that runs no local user workflow shows "Added by"
  // on its own page and Library row. Main sends the window only who added
  // it, read from the record's own history; a workflow's schedule reads its
  // Workflow page's History instead, and agents never get the field.
  it('names who added a schedule that runs no workflow on the window list only', async () => {
    // CAN-8876: this case covers the Bots-off path, which stays reachable
    // when someone switches Bots off; Bots-on schedule asks have their own
    // cases.
    mockBotsExperiment = false;
    const pipelineId = await savedId();
    const agentCreated = (response: unknown): string =>
      (response as { result?: { result?: { activity?: { id?: string } } } })
        .result?.result?.activity?.id ?? '';
    const agentChat = goldenWorktreeActionRuntime(world.worktreePath, {
      chatId: 'added-by-agent',
    });
    // A project's pipeline is never a local user workflow.
    const projectSchedule = {
      name: 'Golden added by',
      schedule: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'local' },
      action: {
        type: 'worktree_pipeline',
        workspaceId: GOLDEN_WORKSPACE_ID,
        pipelineId: GOLDEN_PROJECT_PIPELINE_ID,
        pipelineSource: 'project',
        projectPipelineFilename: GOLDEN_PROJECT_PIPELINE_FILE,
        pipelineName: 'Golden project pipeline',
      },
      enabled: false,
    };
    const agentResponse = await dispatchAgentAction(
      { type: 'automation.create', input: projectSchedule },
      agentChat,
    );
    const nativeId = agentCreated(agentResponse);
    const personResponse = await invokeIpc(IPC_CHANNELS.automationsCreate, {
      ...projectSchedule,
      executionContext: 'personal',
    });
    const personId = createdId(personResponse);
    const workflowScheduleId = createdId(
      await invokeIpc(
        IPC_CHANNELS.automationsCreate,
        schedule(pipelineId, { topic: 'added by' }),
      ),
    );
    try {
      expect({
        agent: nativeId === '' ? agentResponse : 'created',
        person: personId === '' ? personResponse : 'created',
      }).toEqual({ agent: 'created', person: 'created' });
      expect(workflowScheduleId).not.toBe('');
      const listed = (
        (await invokeIpc(IPC_CHANNELS.automationsList)) as {
          activities?: ScheduledActivity[];
        }
      ).activities?.filter((activity) =>
        [nativeId, personId, workflowScheduleId].includes(activity.id),
      );
      expect(
        Object.fromEntries(
          (listed ?? []).map((activity) => [
            activity.id,
            {
              addedBy: activity.addedBy ?? null,
              workflowSchedule: activity.workflowSchedule !== undefined,
              history: 'workflowProvenance' in activity,
            },
          ]),
        ),
      ).toEqual({
        [nativeId]: {
          addedBy: { kind: 'agent', projectId: GOLDEN_WORKSPACE_ID },
          workflowSchedule: false,
          history: false,
        },
        [personId]: {
          addedBy: { kind: 'person' },
          workflowSchedule: false,
          history: false,
        },
        [workflowScheduleId]: {
          addedBy: null,
          workflowSchedule: true,
          history: false,
        },
      });
      const agentRows = (
        (await dispatchAgentAction(
          { type: 'automation.list', includeRuns: false },
          agentChat,
        )) as { result?: { result?: { activities?: unknown[] } } }
      ).result?.result?.activities;
      expect(
        (agentRows ?? []).filter(
          (activity) =>
            typeof activity === 'object' &&
            activity !== null &&
            'addedBy' in activity,
        ),
      ).toEqual([]);
    } finally {
      for (const id of [nativeId, personId, workflowScheduleId])
        await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
      deleteStoredPipeline(pipelineId);
    }
  });

  it('keeps schedule history and maker filters across a restart', async () => {
    const pipelineId = await savedId();
    const caller = goldenWorktreeActionRuntime(world.worktreePath, {
      chatId: 'restart-history-chat',
    });
    const scheduleId = createdId(
      await invokeIpc(
        IPC_CHANNELS.automationsCreate,
        schedule(pipelineId, { topic: 'restart' }),
      ),
    );
    const removedId = createdId(
      await invokeIpc(
        IPC_CHANNELS.automationsCreate,
        schedule(pipelineId, { topic: 'removed before restart' }),
      ),
    );
    const olderRemovedId = createdId(
      await invokeIpc(
        IPC_CHANNELS.automationsCreate,
        schedule(pipelineId, { topic: 'removed by an older version' }),
      ),
    );
    let relaunched:
      | { history: unknown; person: unknown; anyAgent: unknown }
      | undefined;
    try {
      expect(scheduleId).not.toBe('');
      expect(removedId).not.toBe('');
      expect(olderRemovedId).not.toBe('');
      await invokeIpc(IPC_CHANNELS.automationsDelete, { id: removedId });
      await invokeIpc(IPC_CHANNELS.automationsDelete, { id: olderRemovedId });
      // The same entry as an older version wrote it: history only.
      const automationsPath = getAutomationsFilePath();
      const stored = JSON.parse(readFileSync(automationsPath, 'utf8')) as {
        removedScheduleHistory: Array<Record<string, unknown>>;
      };
      const kept = stored.removedScheduleHistory.map((entry) =>
        entry.scheduleId === olderRemovedId
          ? { scheduleId: entry.scheduleId, log: entry.log }
          : entry,
      );
      expect(
        kept.filter(
          (entry) =>
            entry.scheduleId === removedId &&
            'target' in entry &&
            'owner' in entry,
        ),
      ).toHaveLength(1);
      writeFileSync(
        automationsPath,
        JSON.stringify({ ...stored, removedScheduleHistory: kept }),
      );
      await jest.isolateModulesAsync(async () => {
        const { app: relaunchedApp } = await import('electron');
        const dataRoot = jest
          .spyOn(relaunchedApp, 'getPath')
          .mockReturnValue(world.root);
        (
          await import('../../canopy-runtime/desktop-runtime-access')
        ).setDesktopCanopyRuntime(runtime);
        const service = (
          await import('../../automations/service')
        ).getAutomationsService();
        try {
          await service.start();
          const ours = (rows: Array<[string, unknown]>): unknown =>
            rows.filter(([id]) => id === scheduleId);
          relaunched = {
            history: scheduleHistory(
              historyResult(
                await dispatchAgentAction(
                  { type: 'pipeline.history', pipelineId },
                  caller,
                ),
              ),
            ),
            person: ours(await listedSchedules(caller, 'person')),
            anyAgent: ours(await listedSchedules(caller, 'any_agent')),
          };
        } finally {
          service.stop();
          dataRoot.mockRestore();
        }
      });
      expect(relaunched).toEqual({
        history: [
          [scheduleId, false, [['created', { kind: 'person' }]]],
          [
            removedId,
            true,
            [
              ['created', { kind: 'person' }],
              ['schedule_removed', { kind: 'person' }],
            ],
          ],
        ],
        person: [[scheduleId, { kind: 'person' }]],
        anyAgent: [],
      });
    } finally {
      await invokeIpc(IPC_CHANNELS.automationsDelete, { id: scheduleId });
      deleteStoredPipeline(pipelineId);
    }
  });

  // A workflow's history shows a schedule only to a caller that may read
  // it through automation.get and automation.list. Once this project is
  // owned by an organization it can't read a Personal schedule, and the
  // history reads exactly as if that schedule did not exist.
  it("shows a workflow's schedules only to a caller that may read them", async () => {
    const pipelineId = await savedId();
    const caller = goldenWorktreeActionRuntime(world.worktreePath, {
      chatId: 'schedule-visibility-chat',
    });
    const history = async (): Promise<Record<string, unknown>> =>
      historyResult(
        await dispatchAgentAction(
          { type: 'pipeline.history', pipelineId },
          caller,
        ),
      );
    const actualTarget =
      backgroundExecutionContext.resolveBackgroundWorkspaceTarget;
    // This world's project, as its saved owner reads once an organization
    // owns it.
    const asOrganization = async <T>(read: () => Promise<T>): Promise<T> => {
      const owner = jest
        .spyOn(backgroundExecutionContext, 'resolveBackgroundWorkspaceTarget')
        .mockImplementation(async (projectId, worktreeId) => ({
          ...(await actualTarget(projectId, worktreeId)),
          workspaceOwner: {
            kind: 'organization',
            organizationId: 'org-golden',
          },
        }));
      try {
        return await read();
      } finally {
        owner.mockRestore();
      }
    };
    let scheduleId = '';
    try {
      const beforeSchedule = await asOrganization(history);
      scheduleId = createdId(
        await invokeIpc(
          IPC_CHANNELS.automationsCreate,
          schedule(pipelineId, { topic: 'visibility' }),
        ),
      );
      expect(scheduleId).not.toBe('');
      const get = (): Promise<unknown> =>
        dispatchAgentAction({ type: 'automation.get', id: scheduleId }, caller);
      const listedIds = async (): Promise<boolean> =>
        (await listedSchedules(caller)).some(([id]) => id === scheduleId);

      // The project's own owner reads the schedule and its history.
      expect((await get()) as { isError: boolean }).toMatchObject({
        isError: false,
      });
      expect(await listedIds()).toBe(true);
      expect(scheduleHistory(await history())).toEqual([
        [scheduleId, false, [['created', { kind: 'person' }]]],
      ]);

      // Another owner can't, and its history of the workflow it still
      // reads is the same as before the schedule existed.
      expect((await asOrganization(get)) as { isError: boolean }).toMatchObject(
        { isError: true },
      );
      expect(await asOrganization(listedIds)).toBe(false);
      const hidden = await asOrganization(history);
      expect(hidden.pipelineId).toBe(pipelineId);
      expect(hidden).toEqual(beforeSchedule);

      // CAN-8143: once removed, the same rule decides by the target and
      // owner kept with its history. The owner still reads it, marked
      // removed; another owner still reads nothing of it.
      const removedId = scheduleId;
      await invokeIpc(IPC_CHANNELS.automationsDelete, { id: removedId });
      scheduleId = '';
      expect(await listedSchedules(caller)).not.toContainEqual(
        expect.arrayContaining([removedId]),
      );
      expect(scheduleHistory(await history())).toEqual([
        [
          removedId,
          true,
          [
            ['created', { kind: 'person' }],
            ['schedule_removed', { kind: 'person' }],
          ],
        ],
      ]);
      expect(await asOrganization(history)).toEqual(beforeSchedule);
    } finally {
      if (scheduleId)
        await invokeIpc(IPC_CHANNELS.automationsDelete, { id: scheduleId });
      deleteStoredPipeline(pipelineId);
    }
  });

  // CAN-8174: with Bots on, an agent can't leave a Bot with more than 50
  // enabled schedules that target it or that it made; one that does both
  // counts once. The count is over every stored schedule. A person's save,
  // turning a schedule off, removing and renaming are never refused, and
  // nothing already past the limit changes.
  it('refuses an agent the 51st enabled schedule of a Bot, counted by target and maker', async () => {
    const BOT_YAML = [
      'pipeline:',
      '  name: Golden Bot workflow',
      '  scope: global',
      '  on:',
      '    dispatch:',
      '      inputs:',
      '        bot_id:',
      '          type: string',
      '  jobs:',
      '    run:',
      '      steps:',
      '        - uses: builtin/create-bot-entry',
      '          with:',
      '            bot_id: ${{ inputs.bot_id }}',
      '            title: Golden Bot entry',
      '',
    ].join('\n');
    const LIMIT_REFUSAL =
      'quota_exceeded: A Bot can have at most 50 enabled schedules that target it or that it made. Turn off or remove one of its schedules first.';
    const content = parsePipelineText(BOT_YAML);
    const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: content.name,
      description: '',
      icon: '',
      content,
    })) as { data?: { id?: string } };
    const pipelineId = saved.data?.id ?? '';
    const store = getBotRegistryStore();
    mockBotsExperiment = true;
    mockScheduleCards.length = 0;
    const limited = await store.create({ name: 'Golden limited Bot' });
    const other = await store.create({ name: 'Golden other Bot' });
    const projectAgent = goldenWorktreeActionRuntime(world.worktreePath, {
      chatId: 'bot-limit-agent',
    });
    const botChat = (
      botId: string,
    ): ReturnType<typeof goldenWorktreeActionRuntime> => {
      if (!isBotId(botId)) throw new Error(`Not a Bot ID: ${botId}`);
      return goldenWorktreeActionRuntime(world.worktreePath, {
        projectId: projectIdForBotId(botId),
        chatId: `bot-limit-${botId}`,
      });
    };
    const botSchedule = (
      botId: string,
      enabled: boolean,
    ): Record<string, unknown> => ({
      name: 'Golden Bot schedule',
      schedule: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'local' },
      action: {
        type: 'worktree_pipeline',
        target: { kind: 'global' },
        pipelineId,
        pipelineSource: 'user',
        pipelineName: 'Golden Bot workflow',
        inputs: { bot_id: botId },
      },
      enabled,
    });
    const outcome = (response: unknown): string => {
      const result = (
        response as {
          result?: {
            ok?: boolean;
            error?: { code?: string; message?: string };
          };
        }
      ).result;
      return result?.ok === true
        ? 'ok'
        : `${result?.error?.code ?? ''}: ${result?.error?.message ?? ''}`;
    };
    const agentId = (response: unknown): string =>
      (response as { result?: { result?: { activity?: { id?: string } } } })
        .result?.result?.activity?.id ?? '';
    const agentCreate = (
      botId: string,
      caller: ReturnType<typeof goldenWorktreeActionRuntime>,
      enabled = true,
    ): Promise<unknown> =>
      dispatchAgentAction(
        {
          type: 'automation.create',
          input: botSchedule(botId, enabled),
        },
        caller,
      );
    const stored = async (): Promise<ScheduledActivity[]> =>
      (
        (
          (await invokeIpc(IPC_CHANNELS.automationsList)) as {
            activities?: ScheduledActivity[];
          }
        ).activities ?? []
      ).filter((activity) => scheduledUserPipelineId(activity) === pipelineId);
    try {
      expect(pipelineId).not.toBe('');
      // 47 a person made, which only target the Bot.
      const personIds: string[] = [];
      for (let index = 0; index < 47; index += 1)
        personIds.push(
          createdId(
            await invokeIpc(IPC_CHANNELS.automationsCreate, {
              ...botSchedule(limited.botId, true),
              executionContext: 'personal',
            }),
          ),
        );
      expect(personIds.every(Boolean)).toBe(true);
      // One the Bot made for itself (counts once) and one it made for
      // another Bot (counts by maker): 49.
      const own = await agentCreate(limited.botId, botChat(limited.botId));
      const forOther = await agentCreate(other.botId, botChat(limited.botId));
      // Two at 49 at once: the 50th lands, the 51st is refused.
      const pair = await Promise.all([
        agentCreate(limited.botId, projectAgent),
        agentCreate(limited.botId, projectAgent),
      ]);
      const toOther = await agentCreate(other.botId, projectAgent);
      const toOtherId = agentId(toOther);
      const offCreate = await agentCreate(limited.botId, projectAgent, false);
      const offId = agentId(offCreate);
      const atLimit = {
        own: outcome(own),
        forOther: outcome(forOther),
        pair: pair.map(outcome).sort(),
        // The same refusal for a project chat and for another Bot's chat,
        // neither of which made the Bot's other schedules.
        next: outcome(await agentCreate(limited.botId, projectAgent)),
        fromOtherBot: outcome(
          await agentCreate(limited.botId, botChat(other.botId)),
        ),
        // The Bot itself, for another Bot: it made 50 already.
        byMaker: outcome(
          await agentCreate(other.botId, botChat(limited.botId)),
        ),
        toOther: outcome(toOther),
        retarget: outcome(
          await dispatchAgentAction(
            {
              type: 'automation.update',
              id: toOtherId,
              patch: {
                action: {
                  ...(botSchedule(limited.botId, true).action as object),
                },
              },
            },
            projectAgent,
          ),
        ),
        rename: outcome(
          await dispatchAgentAction(
            {
              type: 'automation.update',
              id: agentId(own),
              patch: { name: 'Golden Bot schedule renamed' },
            },
            botChat(limited.botId),
          ),
        ),
        offCreate: outcome(offCreate),
        enable: outcome(
          await dispatchAgentAction(
            { type: 'automation.update', id: offId, patch: { enabled: true } },
            projectAgent,
          ),
        ),
      };
      // Bots off: unchanged, so the agent goes past the limit; a person's
      // save is never limited either.
      mockBotsExperiment = false;
      const botsOff = outcome(await agentCreate(limited.botId, projectAgent));
      mockBotsExperiment = true;
      const personPast = createdId(
        await invokeIpc(IPC_CHANNELS.automationsCreate, {
          ...botSchedule(limited.botId, true),
          executionContext: 'personal',
        }),
      );
      // 52 now: nothing is turned off, and turning off or removing is
      // allowed; 50 is still not under the limit.
      const pastLimit = {
        botsOff,
        personPast: personPast !== '',
        enabledLeft: (await stored()).filter(
          (activity) =>
            activity.enabled &&
            (activity.action as { inputs?: Record<string, string> }).inputs
              ?.bot_id === limited.botId,
        ).length,
        disable: outcome(
          await dispatchAgentAction(
            { type: 'automation.disable', id: personIds[0] },
            projectAgent,
          ),
        ),
        remove: outcome(
          await dispatchAgentAction(
            { type: 'automation.delete', id: personIds[1] },
            projectAgent,
          ),
        ),
        stillRefused: outcome(await agentCreate(limited.botId, projectAgent)),
      };
      // A removed Bot is not limited, so the refusal tells nothing about it.
      const current = store
        .snapshot()
        .find((record) => record.botId === limited.botId);
      await store.delete(limited.botId, current?.revision ?? 0);
      const removedBot = outcome(
        await agentCreate(limited.botId, projectAgent),
      );
      expect({
        atLimit,
        pastLimit,
        removedBotRefused: removedBot === LIMIT_REFUSAL,
      }).toEqual({
        atLimit: {
          own: 'ok',
          forOther: 'ok',
          pair: [LIMIT_REFUSAL, 'ok'].sort(),
          next: LIMIT_REFUSAL,
          fromOtherBot: LIMIT_REFUSAL,
          byMaker: LIMIT_REFUSAL,
          toOther: 'ok',
          retarget: LIMIT_REFUSAL,
          rename: 'ok',
          offCreate: 'ok',
          enable: LIMIT_REFUSAL,
        },
        pastLimit: {
          botsOff: 'ok',
          personPast: true,
          enabledLeft: 51,
          disable: 'ok',
          remove: 'ok',
          stillRefused: LIMIT_REFUSAL,
        },
        removedBotRefused: false,
      });
      // Headless (2026-12-11): no agent write asked the person first.
      expect(mockScheduleCards).toHaveLength(0);
    } finally {
      for (const activity of await stored())
        await invokeIpc(IPC_CHANNELS.automationsDelete, { id: activity.id });
      mockBotsExperiment = true;
      for (const record of store.snapshot())
        if (
          (record.botId === limited.botId || record.botId === other.botId) &&
          record.deletedAt === null
        )
          await store.delete(record.botId, record.revision);
      mockBotsExperiment = undefined;
      if (pipelineId && getStoredPipeline(pipelineId).success)
        deleteStoredPipeline(pipelineId);
    }
  });

  // CAN-9816: a Bot's wake check reaches a routine only through the
  // person's accept, which re-reads the routine inside the routine store's
  // write queue: still the Bot's, its definition and check as proposed. An
  // agent's own automation.update still can't set a check, even the Bot's.
  it("writes a Bot's wake check only over the routine as proposed, never from an agent", async () => {
    const BOT_YAML = [
      'pipeline:',
      '  name: Golden wake check workflow',
      '  scope: global',
      '  on:',
      '    dispatch:',
      '      inputs:',
      '        bot_id:',
      '          type: string',
      '  jobs:',
      '    run:',
      '      steps:',
      '        - uses: builtin/create-bot-entry',
      '          with:',
      '            bot_id: ${{ inputs.bot_id }}',
      '            title: Golden wake check entry',
      '',
    ].join('\n');
    const content = parsePipelineText(BOT_YAML);
    const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: content.name,
      description: '',
      icon: '',
      content,
    })) as { data?: { id?: string } };
    const pipelineId = saved.data?.id ?? '';
    const store = getBotRegistryStore();
    mockBotsExperiment = true;
    const owner = await store.create({ name: 'Golden wake check Bot' });
    const other = await store.create({ name: 'Golden other wake Bot' });
    const service = getAutomationsService();
    let routineId = '';
    try {
      expect(pipelineId).not.toBe('');
      if (!isBotId(owner.botId)) throw new Error('Not a Bot ID');
      // A routine the person made that runs the Bot: the Bot's own.
      const created = (await invokeIpc(IPC_CHANNELS.automationsCreate, {
        name: 'Golden wake check routine',
        schedule: {
          kind: 'cron',
          expression: '0 9 * * 1-5',
          timezone: 'local',
        },
        action: {
          type: 'worktree_pipeline',
          target: { kind: 'global' },
          pipelineId,
          pipelineSource: 'user',
          pipelineName: 'Golden wake check workflow',
          inputs: { bot_id: owner.botId },
        },
        enabled: false,
        executionContext: 'personal',
      })) as { activity?: { id?: string } };
      routineId = created.activity?.id ?? '';
      expect(routineId).not.toBe('');
      const read = await service.readBotWakeCheckRoutine(
        routineId,
        owner.botId,
      );
      expect(read).toMatchObject({
        ownedByBot: true,
        local: true,
        ifCommand: null,
      });
      expect(
        (await service.readBotWakeCheckRoutine(routineId, other.botId))
          ?.ownedByBot,
      ).toBe(false);
      if (read === null) throw new Error('Routine not read');
      const digest = (command: string): string =>
        createHash('sha256').update(command).digest('hex');
      const base = {
        ifCommandSha256: null,
        definitionSha256: read.definitionSha256,
      };
      let admissions = 0;
      const admitted = (): Promise<void> => {
        admissions += 1;
        return Promise.resolve();
      };
      const write = (
        bot: typeof owner,
        ifCommand: string | null,
        from: {
          ifCommandSha256: string | null;
          definitionSha256: string;
        } = base,
        admit: () => Promise<void> = admitted,
      ): ReturnType<typeof service.writeBotWakeCheck> =>
        service.writeBotWakeCheck(
          {
            automationId: routineId,
            botId: bot.botId,
            ifCommand,
            base: from,
          },
          admit,
        );
      const gate = async (): Promise<string | undefined> =>
        (await service.findActivityForBackgroundAuthorization(routineId))
          ?.ifCommand;
      // The Bot's own agent can't set the check directly.
      const direct = (await dispatchAgentAction(
        {
          type: 'automation.update',
          id: routineId,
          patch: { ifCommand: 'test -s inbox.txt' },
        },
        goldenWorktreeActionRuntime(world.worktreePath, {
          projectId: projectIdForBotId(owner.botId),
          chatId: 'wake-check-direct',
        }),
      )) as { result?: { ok?: boolean; error?: { message?: string } } };
      expect(direct.result?.ok).toBe(false);
      expect(direct.result?.error?.message).toContain(
        'If Command gates cannot be configured',
      );
      expect(await gate()).toBeUndefined();
      // Another Bot's accept writes nothing.
      expect(await write(other, 'test -s inbox.txt')).toBe('not_own_routine');
      expect(await gate()).toBeUndefined();
      // Rule A: the queue admits first; its refusal writes nothing and is
      // the write's own error.
      const refusal = new Error('the Bot is gone');
      await expect(
        write(owner, 'test -s inbox.txt', base, () => Promise.reject(refusal)),
      ).rejects.toBe(refusal);
      expect(await gate()).toBeUndefined();
      admissions = 0;
      // The accept writes once; a lost reply's retry finds it written.
      expect(await write(owner, 'test -s inbox.txt')).toBe('applied');
      expect(await gate()).toBe('test -s inbox.txt');
      expect(await write(owner, 'test -s inbox.txt')).toBe('already_applied');
      // Admitted on each attempt, the retry included.
      expect(admissions).toBe(2);
      // A proposal read before that write is stale now: its check moved.
      expect(await write(owner, 'test -s other.txt')).toBe('routine_changed');
      // The person renames the routine: a proposal over the old
      // definition is refused, and the check stays as it is.
      const renamed = (await invokeIpc(IPC_CHANNELS.automationsUpdate, {
        id: routineId,
        name: 'Golden wake check routine renamed',
      })) as { ok?: boolean };
      expect(renamed.ok).toBe(true);
      expect(
        await write(owner, null, {
          ifCommandSha256: digest('test -s inbox.txt'),
          definitionSha256: base.definitionSha256,
        }),
      ).toBe('routine_changed');
      expect(await gate()).toBe('test -s inbox.txt');
      // Rule W: every attempt screens the command again, inside the queue.
      // A stored command the current screen refuses is never written, even
      // over the routine exactly as proposed.
      const current = await service.readBotWakeCheckRoutine(
        routineId,
        owner.botId,
      );
      if (current === null) throw new Error('Routine not read');
      const now = {
        ifCommandSha256: digest('test -s inbox.txt'),
        definitionSha256: current.definitionSha256,
      };
      const refused = "PASSWORD='literal-secret' test -s inbox.txt";
      expect(await write(owner, refused, now)).toBe('wake_check_secret');
      expect(await write(owner, 'test -s inbox.txt\u202E', now)).toBe(
        'wake_check_invisible',
      );
      expect(await gate()).toBe('test -s inbox.txt');
      // Rule V′: a blank proposal is not a removal; the gate stays.
      expect(await write(owner, ' \t ', now)).toBe('wake_check_blank');
      expect(await gate()).toBe('test -s inbox.txt');
      // Rule M: the queued write admits first, on every path. An overlong
      // command is its own refusal, never a missing routine.
      admissions = 0;
      expect(
        await write(
          owner,
          'x'.repeat(MAX_AUTOMATION_IF_COMMAND_CHARS + 1),
          now,
        ),
      ).toBe('wake_check_too_long');
      expect(admissions).toBe(1);
      expect(await gate()).toBe('test -s inbox.txt');
      // One that already landed (the person set it by hand) still finishes.
      const byHand = (await invokeIpc(IPC_CHANNELS.automationsUpdate, {
        id: routineId,
        ifCommand: refused,
      })) as { ok?: boolean };
      expect(byHand.ok).toBe(true);
      expect(await write(owner, refused, now)).toBe('already_applied');
      expect(await gate()).toBe(refused);
      // A routine the Bot made that runs another Bot is still the Bot's:
      // the guarded recheck reads the stored routine, its maker included.
      const made = await service.create(
        {
          name: 'Golden wake check routine the Bot made',
          schedule: {
            kind: 'cron',
            expression: '0 9 * * 1-5',
            timezone: 'local',
          },
          action: {
            type: 'worktree_pipeline',
            target: { kind: 'global' },
            pipelineId,
            pipelineSource: 'user',
            pipelineName: 'Golden wake check workflow',
            inputs: { bot_id: other.botId },
          },
          enabled: false,
          executionContext: 'personal',
        },
        {
          provenance: workflowAuthorForAgentChat({
            projectId: projectIdForBotId(owner.botId),
            worktreeId: 'home',
            chatId: 'wake-check-maker',
          }),
        },
      );
      const madeId = made.ok ? (made.activity?.id ?? '') : '';
      try {
        expect(madeId).not.toBe('');
        const madeRead = await service.readBotWakeCheckRoutine(
          madeId,
          owner.botId,
        );
        expect(madeRead?.ownedByBot).toBe(true);
        if (madeRead === null) throw new Error('Routine not read');
        expect(
          await service.writeBotWakeCheck(
            {
              automationId: madeId,
              botId: owner.botId,
              ifCommand: 'test -s inbox.txt',
              base: {
                ifCommandSha256: null,
                definitionSha256: madeRead.definitionSha256,
              },
            },
            admitted,
          ),
        ).toBe('applied');
        expect(
          (await service.findActivityForBackgroundAuthorization(madeId))
            ?.ifCommand,
        ).toBe('test -s inbox.txt');
      } finally {
        if (madeId !== '')
          await invokeIpc(IPC_CHANNELS.automationsDelete, { id: madeId });
      }
      // CAN-9960: a Bot's card-free instructions save runs only while the Bot
      // owns no elevated routine (a workflow run is one), and a schedule
      // change waits until it has ended. Its own failure is passed on.
      const save = jest.fn(async () => {
        const rename = invokeIpc(IPC_CHANNELS.automationsUpdate, {
          id: routineId,
          name: 'Golden wake check routine held',
        });
        const first = await Promise.race([
          rename,
          new Promise((resolve) => setTimeout(resolve, 250, 'waiting')),
        ]);
        return { first, rename };
      });
      expect(await service.whileNoElevatedRoutine(owner.botId, save)).toEqual({
        saved: false,
      });
      expect(save).not.toHaveBeenCalled();
      const held = await service.whileNoElevatedRoutine(other.botId, save);
      if (!held.saved) throw new Error('A Bot with no routine was refused');
      expect(held.value.first).toBe('waiting');
      expect(await held.value.rename).toMatchObject({ ok: true });
      await expect(
        service.whileNoElevatedRoutine(other.botId, () =>
          Promise.reject(refusal),
        ),
      ).rejects.toBe(refusal);
      // CAN-9953: the same for a save in the daemon: it holds the queue by
      // asking, until it lets go or, if it died, until the limit.
      const { answerPlainRoutines } =
        await import('../../lib/daemon-bots-route');
      const botIdOf = (id: string): BotId => {
        if (!isBotId(id)) throw new Error('Not a Bot ID');
        return id;
      };
      const ask = (
        botId: string,
        op: 'hold' | 'release',
        holdId: string,
      ): Promise<boolean> =>
        answerPlainRoutines({ botId: botIdOf(botId), holdId, op }, 1_000);
      expect(await ask(owner.botId, 'hold', 'elevated')).toBe(false);
      for (const letsGo of [true, false]) {
        const holdId = `held-${String(letsGo)}`;
        expect(await ask(other.botId, 'hold', holdId)).toBe(true);
        const value = await save();
        expect(value.first).toBe('waiting');
        if (letsGo) await ask(other.botId, 'release', holdId);
        expect(await value.rename).toMatchObject({ ok: true });
      }
      // Deleted: nothing to change, and still admitted first; a refused
      // admission is the write's error there too.
      await invokeIpc(IPC_CHANNELS.automationsDelete, { id: routineId });
      routineId = '';
      const gone = {
        automationId: created.activity?.id ?? '',
        botId: owner.botId,
        ifCommand: null,
        base,
      };
      admissions = 0;
      expect(await service.writeBotWakeCheck(gone, admitted)).toBe(
        'unknown_routine',
      );
      expect(admissions).toBe(1);
      await expect(
        service.writeBotWakeCheck(gone, () => Promise.reject(refusal)),
      ).rejects.toBe(refusal);
    } finally {
      if (routineId !== '')
        await invokeIpc(IPC_CHANNELS.automationsDelete, { id: routineId });
      for (const record of store.snapshot())
        if (
          (record.botId === owner.botId || record.botId === other.botId) &&
          record.deletedAt === null
        )
          await store.delete(record.botId, record.revision);
      mockBotsExperiment = undefined;
      if (pipelineId && getStoredPipeline(pipelineId).success)
        deleteStoredPipeline(pipelineId);
    }
  });

  // Headless schedule changes (2026-12-11, replacing CAN-7370's card): with
  // Bots on, an agent's create, change, turn-off and delete are written with
  // no card, so a windowless turn (a Slack request) schedules work. Only the
  // person's Stop refuses, and then nothing is written.
  it("writes an agent's schedule changes with no card, even with no window, and nothing once its turn stops", async () => {
    const content = parsePipelineText(
      [
        'pipeline:',
        '  name: Golden headless workflow',
        '  scope: global',
        '  on:',
        '    dispatch: {}',
        '  jobs:',
        '    run:',
        '      steps:',
        '        - run: echo golden',
        '',
      ].join('\n'),
    );
    const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: content.name,
      description: '',
      icon: '',
      content,
    })) as { data?: { id?: string } };
    const pipelineId = saved.data?.id ?? '';
    const windowless = goldenWorktreeActionRuntime(world.worktreePath, {
      chatId: 'headless-agent',
    });
    const create = {
      type: 'automation.create',
      input: {
        name: 'Golden headless schedule',
        schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
        action: {
          type: 'worktree_pipeline',
          target: { kind: 'global' },
          pipelineId,
          pipelineSource: 'user',
          pipelineName: content.name,
        },
        enabled: true,
      },
    };
    const outcome = (response: unknown): string => {
      const result = (
        response as {
          result?: {
            ok?: boolean;
            error?: { code?: string; message?: string };
          };
        }
      ).result;
      return result?.ok === true
        ? 'ok'
        : `${result?.error?.code ?? ''}: ${result?.error?.message ?? ''}`;
    };
    const createdId = (response: unknown): string =>
      (response as { result?: { result?: { activity?: { id?: string } } } })
        .result?.result?.activity?.id ?? '';
    const stored = async (): Promise<Array<[string, boolean]>> =>
      (
        (
          (await invokeIpc(IPC_CHANNELS.automationsList)) as {
            activities?: ScheduledActivity[];
          }
        ).activities ?? []
      )
        .filter((activity) => scheduledUserPipelineId(activity) === pipelineId)
        .map((activity) => [activity.name, activity.enabled]);
    mockBotsExperiment = true;
    mockScheduleCards.length = 0;
    let scheduleId = '';
    try {
      const stop = new AbortController();
      stop.abort();
      const stopped = outcome(
        await dispatchAgentAction(create, windowless, stop.signal),
      );
      const afterStop = await stored();
      const created = await dispatchAgentAction(create, windowless);
      scheduleId = createdId(created);
      const afterCreate = await stored();
      const changes: Record<string, string> = {};
      for (const [name, action] of [
        [
          'rename',
          {
            type: 'automation.update',
            id: scheduleId,
            patch: { name: 'Golden headless schedule renamed' },
          },
        ],
        [
          'turnOff',
          {
            type: 'automation.update',
            id: scheduleId,
            patch: { enabled: false },
          },
        ],
        ['disable', { type: 'automation.disable', id: scheduleId }],
      ] as const)
        changes[name] = outcome(await dispatchAgentAction(action, windowless));
      const afterChanges = await stored();
      const removed = outcome(
        await dispatchAgentAction(
          { type: 'automation.delete', id: scheduleId },
          windowless,
        ),
      );
      scheduleId = '';
      const afterRemove = await stored();
      // Bots off: the same, as before.
      mockBotsExperiment = false;
      const botsOff = await dispatchAgentAction(create, windowless);
      scheduleId = createdId(botsOff);
      expect({
        stopped,
        afterStop,
        created: outcome(created),
        afterCreate,
        changes,
        afterChanges,
        removed,
        afterRemove,
        botsOff: outcome(botsOff),
        cards: mockScheduleCards.length,
      }).toEqual({
        stopped:
          'authorization_conflict: The turn stopped before this schedule change, so nothing changed.',
        afterStop: [],
        created: 'ok',
        afterCreate: [['Golden headless schedule', true]],
        changes: { rename: 'ok', turnOff: 'ok', disable: 'ok' },
        afterChanges: [['Golden headless schedule renamed', false]],
        removed: 'ok',
        afterRemove: [],
        botsOff: 'ok',
        cards: 0,
      });
    } finally {
      if (scheduleId)
        await invokeIpc(IPC_CHANNELS.automationsDelete, { id: scheduleId });
      mockBotsExperiment = undefined;
      if (pipelineId && getStoredPipeline(pipelineId).success)
        deleteStoredPipeline(pipelineId);
    }
  });

  // CAN-9959: a routine's saved permission belongs to the content it was
  // given for. An agent's later change keeps it only while that content
  // stands, whether or not Bots shows a card for the change.
  it.each([true, false])(
    "keeps a routine's permission through an agent's rename only while its workflow is unchanged (Bots on: %s)",
    async (botsOn) => {
      const runtime = goldenWorktreeActionRuntime(world.worktreePath, {
        chatId: 'routine-agent',
      });
      const routineIds: string[] = [];
      const routine = async (): Promise<{
        rename: (name: string) => Promise<unknown>;
        changePrompt: (from: string, to: string) => Promise<unknown>;
        permission: () => unknown;
        pipelineId: string;
      }> => {
        const created = await createAutomationFromForm({
          name: 'Golden routine',
          schedule: {
            kind: 'cron',
            expression: '0 9 * * *',
            timezone: 'local',
          },
          action: {
            type: 'worktree_prompt',
            workspaceId: GOLDEN_WORKSPACE_ID,
            prompt: 'Summarize new issues',
            approvalMode: 'full-access',
          },
          enabled: false,
        });
        const id = created.ok ? (created.activity?.id ?? '') : '';
        routineIds.push(id);
        const activity = (await getAutomationsService().allActivities()).find(
          (entry) => entry.id === id,
        );
        const pipelineId =
          (activity === undefined
            ? undefined
            : scheduledUserPipelineId(activity)) ?? '';
        const stored = (): ReturnType<
          typeof getStoredPipelineBySource
        >['data'] => getStoredPipelineBySource('user', pipelineId).data;
        return {
          pipelineId,
          rename: (name) =>
            dispatchAgentAction(
              { type: 'automation.update', id, patch: { name } },
              runtime,
            ),
          changePrompt: (from, to) =>
            dispatchAgentAction(
              {
                type: 'pipeline.update',
                pipelineId,
                rawYaml: JSON.stringify({
                  pipeline: stored()?.content,
                }).replace(from, to),
              },
              runtime,
            ),
          // What its next run could have: the mode its steps ask for, and the
          // recorded permission with whether it is for what is stored now.
          permission: () => {
            const current = stored();
            const text = JSON.stringify(current?.content);
            const grant = readPipelineLocalMetadata({
              type: 'stored',
              source: 'user',
              value: pipelineId,
            }).nativeGrant;
            return {
              prompt: /Summarize [a-z ]*issues/.exec(text)?.[0],
              asksFor: /"approval_mode":"([^"]*)"/.exec(text)?.[1],
              recorded: grant?.approvalMode,
              holds:
                grant !== undefined &&
                grant.pipelineRevision === current?.info.revision &&
                grant.contentHash === nativeGrantContentHash(current.content),
            };
          },
        };
      };
      const done = { isError: false, result: { ok: true } };
      const kept = {
        prompt: 'Summarize new issues',
        asksFor: 'full-access',
        recorded: 'full-access',
        holds: true,
      };
      const gone = {
        prompt: 'Summarize all issues',
        asksFor: undefined,
        recorded: undefined,
        holds: false,
      };
      mockBotsExperiment = botsOn;
      mockScheduleCards.length = 0;
      try {
        const changed = await routine();
        expect(changed.permission()).toEqual(kept);
        // Unchanged: a rename, and another, keep it.
        expect(await changed.rename('Golden routine B')).toMatchObject(done);
        expect(changed.permission()).toEqual(kept);
        expect(await changed.rename('Golden routine C')).toMatchObject(done);
        expect(changed.permission()).toEqual(kept);
        // The agent's prompt: the permission isn't for it, and no later
        // change makes it so.
        expect(
          await changed.changePrompt('new issues', 'all issues'),
        ).toMatchObject(done);
        expect(changed.permission()).toMatchObject({ holds: false });
        expect(await changed.rename('Golden routine D')).toMatchObject(done);
        expect(changed.permission()).toEqual(gone);
        expect(await changed.rename('Golden routine E')).toMatchObject(done);
        expect(changed.permission()).toEqual(gone);
        // No change asks the person, Bots on or off (2026-12-11).
        expect(mockScheduleCards).toHaveLength(0);

        // The exact content it was given for, put back: it applies again.
        const restored = await routine();
        expect(
          await restored.changePrompt('new issues', 'all issues'),
        ).toMatchObject(done);
        expect(restored.permission()).toMatchObject({ holds: false });
        expect(
          await restored.changePrompt('all issues', 'new issues'),
        ).toMatchObject(done);
        expect(await restored.rename('Golden routine F')).toMatchObject(done);
        expect(restored.permission()).toEqual(kept);

        // Stored records, as main parses them from disk.
        const rewrite = (
          pipelineId: string,
          change: (entry: Record<string, unknown>) => void,
        ): void => {
          const path = getPipelineLocalMetadataFilePath();
          const file = JSON.parse(readFileSync(path, 'utf8')) as {
            entries: Record<string, Record<string, unknown>>;
          };
          const entry = Object.entries(file.entries).find(([key]) =>
            key.includes(pipelineId),
          )?.[1];
          if (!entry) throw new Error('Expected the workflow’s record');
          change(entry);
          writeFileSync(path, JSON.stringify(file));
        };
        const withoutHash = (entry: Record<string, unknown>): void => {
          const { contentHash, ...grant } = entry.nativeGrant as Record<
            string,
            unknown
          >;
          expect(contentHash).toBeDefined();
          entry.nativeGrant = grant;
        };
        // One that names no content is none: a workflow only a person wrote
        // keeps its own settings, an agent's keeps nothing.
        const older = await routine();
        rewrite(older.pipelineId, withoutHash);
        expect(older.permission()).toMatchObject({ recorded: undefined });
        expect(await older.rename('Golden routine G')).toMatchObject(done);
        expect(older.permission()).toEqual(kept);
        rewrite(older.pipelineId, withoutHash);
        expect(await older.rename('Golden routine H')).toMatchObject(done);
        expect(older.permission()).toEqual({
          ...gone,
          prompt: 'Summarize new issues',
        });
        // An agent's content whose author was lost, or never confirmed,
        // isn't taken for the person's.
        for (const lose of [
          (entry: Record<string, unknown>): void => {
            delete entry.agentAuthor;
          },
          (entry: Record<string, unknown>): void => {
            delete entry.agentAuthor;
            delete entry.nativeGrant;
            entry.markerWritePending = true;
          },
        ]) {
          const unowned = await routine();
          expect(
            await unowned.changePrompt('new issues', 'all issues'),
          ).toMatchObject(done);
          rewrite(unowned.pipelineId, lose);
          expect(await unowned.rename('Golden routine I')).toMatchObject(done);
          expect(unowned.permission()).toEqual(gone);
        }
      } finally {
        for (const id of routineIds)
          await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
      }
    },
  );

  // CAN-9953: the person's Always allow, for a Bot chat's routines.
  // Headless schedule changes (2026-12-11): every agent change to a Bot's
  // routine applies with no card, Always allow on or off, and is kept for
  // Undo (CAN-9953's record of a card-free change).
  describe("A Bot's routine changes, applied with no card (CAN-9953)", () => {
    const STOPPED =
      'The turn stopped before this schedule change, so nothing changed.';
    const CHANGED =
      'The schedule changed while this change was being made, so nothing changed. Read it again before changing it.';
    const DENIED = 'authorization_conflict';
    type Action = Record<string, unknown>;
    let bot: { botId: string };
    let other: { botId: string };
    let botChat: ReturnType<typeof goldenWorktreeActionRuntime>;
    let proposals: ReturnType<
      typeof DaemonBotsRoute.getFallbackBotProposalService
    >;
    const made: string[] = [];

    const chatOf = (
      botId: string,
    ): ReturnType<typeof goldenWorktreeActionRuntime> => {
      if (!isBotId(botId)) throw new Error('Not a Bot ID');
      return goldenWorktreeActionRuntime(world.worktreePath, {
        projectId: projectIdForBotId(botId),
        chatId: 'always-allow-bot-chat',
      });
    };
    const routine = (action: Action, name = 'Golden always'): Action => ({
      type: 'automation.create',
      input: {
        name,
        schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
        action: {
          type: 'app_advisor_prompt',
          botId: bot.botId,
          prompt: 'Say hi.',
          ...action,
        },
        // Nothing here installs the plugins a turned-on routine needs.
        enabled: action.plugins === undefined,
      },
    });
    const update = (id: string, patch: Action): Action => ({
      type: 'automation.update',
      id,
      patch,
    });
    /**
     * `ok` or the refusal's message, and the card's title without the
     * schedule's name if one asked. `no card` means the approval bridge was
     * never called, and the bridge alone marks a chat as waiting, so a change
     * Always allow applies never lights the orange dot (CAN-9957).
     */
    const change = async (
      action: Action,
      runtime = botChat,
      signal?: AbortSignal,
    ): Promise<[string, string]> => {
      const cards = mockScheduleCards.length;
      const { result } = (await dispatchAgentAction(
        action,
        runtime,
        signal,
      )) as {
        result?: {
          ok?: boolean;
          error?: { code?: string; message?: string };
          result?: { activity?: { id?: string } };
        };
      };
      if (result?.result?.activity?.id) made.push(result.result.activity.id);
      const card = mockScheduleCards.at(-1);
      const denied =
        result?.error?.code === DENIED &&
        result.error.message !== STOPPED &&
        result.error.message !== CHANGED;
      return [
        result?.ok === true
          ? 'ok'
          : denied
            ? DENIED
            : (result?.error?.message ?? 'error'),
        mockScheduleCards.length > cards && card
          ? card.title.replace(/ “.*”/, '')
          : 'no card',
      ];
    };
    /** A new routine the agent made. */
    const make = async (
      action: Action = {},
      runtime = botChat,
    ): Promise<string> => {
      const count = made.length;
      const [result] = await change(routine(action), runtime);
      const id = made.at(-1);
      if (result !== 'ok' || made.length === count || id === undefined)
        throw new Error(`The routine was not created: ${result}`);
      return id;
    };
    const names = async (): Promise<string[]> =>
      (await getAutomationsService().allActivities()).map(({ name }) => name);
    /** The routine's record, and its workflow's revision and grant. */
    const saved = async (id: string): Promise<unknown> => {
      const activity = (await getAutomationsService().allActivities()).find(
        (entry) => entry.id === id,
      );
      const pipelineId = activity && scheduledUserPipelineId(activity);
      if (!activity || pipelineId === undefined)
        throw new Error('Expected a routine that runs its own workflow');
      return {
        name: activity.name,
        enabled: activity.enabled,
        schedule: activity.schedule,
        action: activity.action,
        revision: getStoredPipelineBySource('user', pipelineId).data?.info
          .revision,
        grant: readPipelineLocalMetadata({
          type: 'stored',
          source: 'user',
          value: pipelineId,
        }).nativeGrant,
      };
    };
    /**
     * The agent rewrites the routine's workflow with a new prompt and, unless
     * `keepsSettings`, no approval mode or plugins. Its old grant stays on the
     * workflow.
     */
    const rewriteWorkflow = async (
      id: string,
      runtime = botChat,
      keepsSettings = false,
    ): Promise<void> => {
      const activity = (await getAutomationsService().allActivities()).find(
        (entry) => entry.id === id,
      );
      const pipelineId = activity && scheduledUserPipelineId(activity);
      if (pipelineId === undefined) throw new Error('Expected a workflow');
      const { data } = getStoredPipelineBySource('user', pipelineId);
      const pipeline: unknown = JSON.parse(
        JSON.stringify(data?.content).replaceAll('Say hi.', 'Say bye.'),
        (key, value: unknown) =>
          !keepsSettings && (key === 'approval_mode' || key === 'plugins')
            ? undefined
            : value,
      );
      const { dispatchAgentResourceAction } =
        await import('../../canopy-tools/resource-actions');
      // A Bot's chat reads stored workflows without a project's scope.
      expect(
        await dispatchAgentResourceAction(
          {
            type: 'pipeline.update',
            pipelineId,
            rawYaml: JSON.stringify({ pipeline }),
          },
          { ...runtime, definitionScope: {} },
        ),
      ).toMatchObject({ ok: true });
    };
    const promptOf = async (id: string): Promise<string> =>
      JSON.stringify(
        (
          (await invokeIpc(IPC_CHANNELS.automationsList)) as {
            activities: ScheduledActivity[];
          }
        ).activities.find((activity) => activity.id === id)?.action,
      );

    beforeEach(async () => {
      mockBotsExperiment = true;
      mockScheduleCards.length = 0;
      const store = getBotRegistryStore();
      const tag = randomUUID().slice(0, 8);
      bot = await store.create({ name: `Golden always ${tag}` });
      other = await store.create({ name: `Golden other ${tag}` });
      botChat = chatOf(bot.botId);
      const { getFallbackBotProposalService } =
        await import('../../lib/daemon-bots-route');
      proposals = getFallbackBotProposalService();
      await proposals.setAlwaysAllowBotChanges(true);
    });
    afterEach(async () => {
      await proposals.setAlwaysAllowBotChanges(false);
      for (const id of made.splice(0))
        await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
    });

    // Every change applies with no card: elevated, another Bot's, from a
    // project chat, with inline watchers, and with Always allow off. Only the
    // agent routine policy still refuses (a shell wake check).
    it('applies every agent routine change with no card, Always allow on or off', async () => {
      const create = await change(routine({}));
      const ownId = made.at(-1) ?? '';
      const madeForOther = await make({ botId: other.botId });
      const outcomes = {
        create,
        rename: await change(update(ownId, { name: 'Golden renamed' })),
        pause: await change({ type: 'automation.disable', id: ownId }),
        elevate: await change(
          update(ownId, {
            action: {
              type: 'app_advisor_prompt',
              botId: bot.botId,
              prompt: 'Say hi.',
              approvalMode: 'full-access',
            },
          }),
        ),
        delete: await change({ type: 'automation.delete', id: ownId }),
        approvalMode: await change(routine({ approvalMode: 'full-access' })),
        otherBot: await change(routine({ botId: other.botId })),
        projectChat: await change(
          routine({}),
          goldenWorktreeActionRuntime(world.worktreePath, {
            chatId: 'always-allow-project-chat',
          }),
        ),
        // Inline watchers are outside the rule, so that create asks.
        watched: await change({
          ...routine({}),
          watchers: [{ label: 'Golden always watch' }],
        }),
        // A routine this Bot made for another Bot is its own too (CAN-8174).
        madeForOther: await change({
          type: 'automation.disable',
          id: madeForOther,
        }),
      };
      // A shell wake check the person set: the agent routine policy refuses
      // the change.
      await invokeIpc(IPC_CHANNELS.automationsUpdate, {
        id: ownId,
        ifCommand: 'true',
      });
      const [, withCheck] = await change(update(ownId, { name: 'Checked' }));
      const checkedName = (await names()).includes('Checked');
      await proposals.setAlwaysAllowBotChanges(false);
      const off = await change(routine({}));
      const applied = ['ok', 'no card'];
      expect({ ...outcomes, withCheck, checkedName, off }).toEqual({
        create: applied,
        rename: applied,
        pause: applied,
        elevate: applied,
        delete: applied,
        approvalMode: applied,
        otherBot: applied,
        projectChat: applied,
        watched: applied,
        madeForOther: applied,
        withCheck: 'no card',
        checkedName: false,
        off: applied,
      });
    });

    // R1: an update without an action saves the settings the routine keeps.
    // Each row has its own routine. Once an agent has edited the workflow,
    // the routine keeps none (CAN-9959): the same updates bring nothing back.
    it('saves what each routine change writes, with no card', async () => {
      const plain = {
        type: 'app_advisor_prompt',
        botId: bot.botId,
        prompt: 'Say hi.',
      };
      const mode = { approvalMode: 'full-access' };
      const plugins = {
        plugins: [
          {
            type: 'skill',
            source: { type: 'github', repo: 'golden/skills' },
            skill_name: 'golden',
          },
        ],
      };
      const schedule = {
        kind: 'cron',
        expression: '0 8 * * *',
        timezone: 'local',
      };
      const rows: Array<
        [name: string, made: Action, rewrite: boolean, patch: Action]
      > = [
        ['name', mode, false, { name: 'Renamed' }],
        ['schedule', mode, false, { schedule }],
        ['enabled', mode, false, { enabled: true }],
        ['plugins', plugins, false, { name: 'Renamed' }],
        ['name, rewritten', mode, true, { name: 'Renamed' }],
        ['schedule, rewritten', mode, true, { schedule }],
        ['enabled, rewritten', mode, true, { enabled: true }],
        ['plugins, rewritten', plugins, true, { name: 'Renamed' }],
        ['plain action', mode, false, { action: plain }],
        ['retarget', { botId: other.botId }, false, { action: plain }],
        [
          'model only',
          { model: 'claude-opus-4-8' },
          false,
          { name: 'Renamed' },
        ],
        ['plain rewrite', {}, true, { name: 'Renamed' }],
      ];
      const outcomes: Record<string, unknown> = {};
      for (const [row, action, rewrite, patch] of rows) {
        const id = await make(action);
        if (rewrite) await rewriteWorkflow(id);
        const before = await saved(id);
        const [result, card] = await change(update(id, patch));
        outcomes[row] = [
          result,
          card,
          isDeepStrictEqual(before, await saved(id)) ? 'unchanged' : 'saved',
        ];
        // The control: a grant that holds only a model.
        if (row === 'model only')
          expect(before).toHaveProperty('grant.model', action.model);
        if (rewrite) {
          expect(await promptOf(id)).toContain('Say bye.');
          expect(await saved(id)).not.toHaveProperty('grant.approvalMode');
          expect(await saved(id)).not.toHaveProperty('grant.plugins');
        }
      }
      // Editing a Bot's instructions steers such a routine, so it counts too,
      // until an agent's edit of its workflow leaves it nothing to keep.
      const otherChat = chatOf(other.botId);
      const steered = await make({ botId: other.botId, ...mode }, otherChat);
      const service = getAutomationsService();
      outcomes.instructions = await service.botRunsElevatedRoutine(other.botId);
      await rewriteWorkflow(steered, otherChat);
      outcomes.instructionsRewritten = await service.botRunsElevatedRoutine(
        other.botId,
      );
      const savedRow = ['ok', 'no card', 'saved'];
      expect(outcomes).toEqual({
        name: savedRow,
        schedule: savedRow,
        enabled: savedRow,
        plugins: savedRow,
        'name, rewritten': savedRow,
        'schedule, rewritten': savedRow,
        'enabled, rewritten': savedRow,
        'plugins, rewritten': savedRow,
        'plain action': savedRow,
        retarget: savedRow,
        'model only': savedRow,
        'plain rewrite': savedRow,
        instructions: true,
        instructionsRewritten: false,
      });
    });

    describe('Undo for a routine change applied without a card', () => {
      type Undone = { state: string | null; error: string | null };
      type Applied = { undoId: string; change: string; changed: string[] };
      const UNKNOWN_ID = 'routine_undo_00000000-0000-4000-8000-000000000000';
      const cron = (expression: string): Action => ({
        kind: 'cron',
        expression,
        timezone: 'local',
      });
      const chatId = 'always-allow-bot-chat';
      let trusted: boolean;

      const handlers = async (): Promise<
        ReturnType<typeof BotProposalsIpc.createBotProposalHandlers>
      > => {
        const { createBotProposalHandlers } =
          await import('../../ipc/bot-proposals');
        return createBotProposalHandlers({
          isTrustedSender: () => trusted,
          isEnabled: () => mockBotsExperiment === true,
        });
      };
      const event = {} as IpcMainInvokeEvent;
      const undo = async (undoId: string, chat = chatId): Promise<Undone> =>
        (await (
          await handlers()
        ).answer(event, { chatId: chat, undoId, answer: 'undo' })) as Undone;
      const read = async (undoId: string, chat = chatId): Promise<Undone> =>
        (await (
          await handlers()
        ).get(event, { chatId: chat, undoId })) as Undone;
      /** The agent's change, and what its result says the line shows. */
      const apply = async (
        action: Action,
        runtime = botChat,
      ): Promise<{ id: string; applied: Applied | undefined }> => {
        const { result } = (await dispatchAgentAction(action, runtime)) as {
          result: {
            result?: {
              activity?: { id: string };
              appliedWithoutAsking?: Applied;
            };
          };
        };
        const id = result.result?.activity?.id;
        if (id === undefined) throw new Error(JSON.stringify(result));
        made.push(id);
        return { id, applied: result.result?.appliedWithoutAsking };
      };
      const record = async (id: string): Promise<ScheduledActivity> => {
        const found = (await getAutomationsService().allActivities()).find(
          (entry) => entry.id === id,
        );
        if (!found) throw new Error('Expected the routine');
        return found;
      };
      const undoFile = (): string =>
        join(dirname(getBotProposalsFilePath()), 'bot-change-undo.json');
      const DONE = { state: 'undone', error: null };
      const refused = (error: string): Undone => ({
        state: 'available',
        error,
      });

      beforeEach(() => {
        trusted = true;
      });

      it('takes back a create, edits and a pause, and gives the routine nothing new', async () => {
        const created = await apply(
          routine({ model: 'claude-opus-4-8' }, 'Digest'),
        );
        const { id } = created;
        const shown = (value: unknown): unknown => {
          const { name, enabled, schedule, action } = value as Action;
          return { name, enabled, schedule, action };
        };
        const original = await saved(id);
        const author = (await record(id)).agentAuthor?.chat;
        expect(author).toBeDefined();
        const first = await apply(
          update(id, {
            name: 'Evening digest',
            schedule: cron('0 18 * * *'),
            action: {
              type: 'app_advisor_prompt',
              botId: bot.botId,
              prompt: 'Say bye.',
            },
          }),
        );
        const between = await saved(id);
        const second = await apply(update(id, { name: 'Night digest' }));
        const pause = await apply({ type: 'automation.disable', id });
        expect(
          [created, first, second, pause].map(({ applied }) => [
            applied?.change,
            applied?.changed,
          ]),
        ).toEqual([
          ['create', []],
          ['update', ['name', 'schedule', 'prompt']],
          ['update', ['name']],
          ['pause', ['enabled']],
        ]);
        const ids = [created, first, second, pause].map(
          (c) => c.applied?.undoId ?? '',
        );
        const [createId = '', firstId = '', secondId = '', pauseId = ''] = ids;
        // An older change waits for the newer ones.
        expect(await undo(firstId)).toEqual(refused('undo_changed'));
        expect(await undo(pauseId)).toEqual(DONE);
        expect((await record(id)).enabled).toBe(true);
        expect(await undo(secondId)).toEqual(DONE);
        expect(shown(await saved(id))).toEqual(shown(between));
        expect(await undo(firstId)).toEqual(DONE);
        // The prompt, its model and the grant for that model are back, for
        // the same author; the history names the person.
        const { revision, grant, ...fields } = original as Action;
        const restored = (await saved(id)) as Action;
        expect(restored).toMatchObject(fields);
        expect(restored.revision).not.toBe(revision);
        expect(restored.grant).toMatchObject({
          contentHash: (grant as Action).contentHash,
          model: 'claude-opus-4-8',
        });
        expect(restored.grant).not.toHaveProperty('approvalMode');
        expect(await promptOf(id)).toContain('Say hi.');
        expect((await record(id)).agentAuthor?.chat).toEqual(author);
        // Again: nothing is written, also once another store reads the file.
        expect(await undo(firstId)).toEqual(DONE);
        expect(await saved(id)).toEqual(restored);
        expect(await undo(createId)).toEqual(DONE);
        expect((await record(id)).enabled).toBe(false);
        const file = JSON.parse(await readFile(undoFile(), 'utf8')) as {
          routines: Array<{ undoId: string; undo: unknown }>;
        };
        expect(
          file.routines.flatMap((entry) =>
            ids.includes(entry.undoId) ? [entry.undo] : [],
          ),
        ).toEqual(ids.map(() => null));
        expect(await Promise.all(ids.map((undoId) => read(undoId)))).toEqual(
          ids.map(() => DONE),
        );
      });

      it('writes nothing over a later edit, from elsewhere, or after a day', async () => {
        const outcomes: Record<string, unknown> = {};
        const edited = async (
          row: string,
          then: (id: string, undoId: string) => Promise<unknown>,
        ): Promise<void> => {
          const { id } = await apply(routine({}));
          const { applied } = await apply(
            update(id, { name: 'Renamed', schedule: cron('0 18 * * *') }),
          );
          const undoId = applied?.undoId ?? '';
          const outcome = await then(id, undoId);
          const now = (await getAutomationsService().allActivities()).find(
            (entry) => entry.id === id,
          );
          outcomes[row] = [outcome, now?.schedule];
        };
        const person = (id: string, patch: Action): unknown =>
          invokeIpc(IPC_CHANNELS.automationsUpdate, { id, ...patch });
        await edited('person renamed it', async (id, undoId) => {
          await person(id, { name: 'Mine' });
          return undo(undoId);
        });
        await edited('person put it back', async (id, undoId) => {
          await person(id, {
            name: 'Golden always',
            schedule: cron('0 9 * * *'),
          });
          return undo(undoId);
        });
        await edited('workflow rewritten', async (id, undoId) => {
          await rewriteWorkflow(id);
          return undo(undoId);
        });
        await edited('edited while undo waits', async (id, undoId) => {
          // Both start from the same read; the person's is first in the queue.
          const [, result] = await Promise.all([
            getAutomationsService().update({ id, name: 'Mine' }),
            undo(undoId),
          ]);
          return result;
        });
        await edited('clicked twice', async (_id, undoId) =>
          Promise.all([undo(undoId), undo(undoId)]),
        );
        await edited('deleted', async (id, undoId) => {
          await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
          return undo(undoId);
        });
        await edited('another chat', async (_id, undoId) => [
          await read(undoId, 'another-chat'),
          await undo(undoId, 'another-chat'),
        ]);
        await edited('another sender', async (_id, undoId) => {
          trusted = false;
          const results = await Promise.allSettled([
            undo(undoId),
            read(undoId),
          ]);
          trusted = true;
          return results.map(({ status }) => status);
        });
        await edited('Bots off', async (_id, undoId) => {
          mockBotsExperiment = false;
          const result = await undo(undoId);
          mockBotsExperiment = true;
          return result;
        });
        await edited('over a day old', async (_id, undoId) => {
          const file = JSON.parse(await readFile(undoFile(), 'utf8')) as {
            routines: Array<{ undoId: string; appliedAt: string }>;
          };
          for (const entry of file.routines)
            if (entry.undoId === undoId)
              entry.appliedAt = new Date(Date.now() - 86_400_001).toISOString();
          await writeFile(undoFile(), JSON.stringify(file));
          return [await read(undoId), await undo(undoId)];
        });
        const gone = { state: null, error: 'undo_gone' };
        const none = { state: null, error: null };
        const kept = cron('0 18 * * *');
        const back = cron('0 9 * * *');
        expect(outcomes).toEqual({
          'person renamed it': [refused('undo_changed'), kept],
          'person put it back': [DONE, back],
          'workflow rewritten': [refused('undo_changed'), kept],
          'edited while undo waits': [refused('undo_changed'), kept],
          'clicked twice': [[DONE, DONE], back],
          deleted: [refused('undo_gone'), undefined],
          'another chat': [[none, gone], kept],
          'another sender': [['rejected', 'rejected'], kept],
          'Bots off': [{ state: null, error: 'unavailable' }, kept],
          'over a day old': [[none, gone], kept],
        });
        expect(await undo(UNKNOWN_ID)).toEqual(gone);
      });

      it('opens a paused routine it may not turn on, and keeps a change for Undo only while Bots is on', async () => {
        const outcomes: Record<string, unknown> = {};
        for (const [row, action, schedule] of [
          ['plain', {}, undefined],
          ['full access', { approvalMode: 'full-access' }, undefined],
          [
            'full access, rewritten',
            { approvalMode: 'full-access' },
            undefined,
          ],
          ['other Bot', { botId: other.botId }, undefined],
          [
            'one time, passed',
            {},
            {
              kind: 'one_time',
              runAt: new Date(Date.now() + 1_500).toISOString(),
              timezone: 'local',
            },
          ],
        ] as const) {
          const id = await make(action);
          // Its workflow still asks for full access, which no longer counts.
          if (row === 'full access, rewritten')
            await rewriteWorkflow(id, botChat, true);
          if (schedule !== undefined) {
            await apply(update(id, { schedule }));
            await getAutomationsService().update({ id, enabled: true });
          }
          const { applied } = await apply({ type: 'automation.disable', id });
          if (schedule !== undefined)
            await new Promise((resolve) => setTimeout(resolve, 1_600));
          const undoId = applied?.undoId ?? '';
          outcomes[row] = [
            applied?.change,
            (await read(undoId)).state,
            await undo(undoId),
            (await record(id)).enabled,
          ];
        }
        const opened = ['pause', 'open', refused('undo_gone'), false];
        expect(outcomes).toEqual({
          plain: ['pause', 'available', DONE, true],
          'full access': opened,
          'full access, rewritten': opened,
          'other Bot': opened,
          'one time, passed': opened,
        });

        const allowed = async (): Promise<unknown> => {
          const { id, applied } = await apply(routine({}));
          const renamed = await apply(update(id, { name: 'Renamed' }));
          return [applied, renamed.applied];
        };
        // Always allow off: nothing asks, and the change is kept for Undo.
        await proposals.setAlwaysAllowBotChanges(false);
        expect(await allowed()).toEqual([
          expect.objectContaining({ change: 'create', changed: [] }),
          expect.objectContaining({ change: 'update', changed: ['name'] }),
        ]);
        mockBotsExperiment = false;
        expect(await allowed()).toEqual([undefined, undefined]);
        mockBotsExperiment = true;
        await proposals.setAlwaysAllowBotChanges(true);
        // Nothing changed, so there is no line; saved off, nothing to undo.
        const { id } = await apply(routine({}));
        expect(
          (await apply(update(id, { name: 'Golden always' }))).applied,
        ).toBeUndefined();
        const off = routine({});
        const { applied } = await apply({
          ...off,
          input: { ...(off.input as Action), enabled: false },
        });
        expect(await read(applied?.undoId ?? '')).toEqual({
          state: null,
          error: null,
        });
      });

      it("shows each change as one line from the tool's own result, with the button main offers", async () => {
        type Row = Parameters<ReturnType<typeof botProposalKeepsOwnRow>>[0];
        const block = async (action: Action): Promise<Row> => {
          const { result } = (await dispatchAgentAction(action, botChat)) as {
            result: unknown;
          };
          return {
            type: 'tool_use',
            toolUseId: 'line',
            toolName: 'DispatchAction',
            input: JSON.stringify({ action }),
            result: { output: JSON.stringify(result, null, 2), isError: false },
          } as unknown as Row;
        };
        const lineOf = async (
          action: Action,
        ): Promise<{ id: string; line: unknown[]; after: unknown[] }> => {
          const row = await block(action);
          const call = readRoutineChangeToolCall(
            row.toolName,
            row.input,
            row.result,
            'canopy',
          );
          if (call === null) throw new Error('Expected a line');
          made.push(call.routineId);
          // The row stays out of the turn's fold until a read says otherwise.
          expect(
            [{}, { [call.undoId]: true }, { [call.undoId]: false }].map(
              (reads) => botProposalKeepsOwnRow(reads, 'canopy')(row),
            ),
          ).toEqual([true, true, false]);
          const words = (view: Undone): unknown[] => {
            const { title, undo: button } = deriveRoutineChangeLineModel(call, {
              ...(view as BotRoutineUndoView),
              pending: false,
            });
            return [title, button?.label ?? null];
          };
          const line = words(await read(call.undoId));
          return {
            id: call.routineId,
            line,
            after: words(await undo(call.undoId)),
          };
        };
        const create = await lineOf(routine({}, 'Digest'));
        await getAutomationsService().update({ id: create.id, enabled: true });
        const edit = await lineOf(
          update(create.id, {
            schedule: cron('0 18 * * *'),
            action: {
              type: 'app_advisor_prompt',
              botId: bot.botId,
              prompt: 'Say bye.',
            },
          }),
        );
        const pause = await lineOf({
          type: 'automation.disable',
          id: create.id,
        });
        const elevated = await lineOf({
          type: 'automation.disable',
          id: await make({ approvalMode: 'full-access' }),
        });
        const fields = 'schedule and prompt for Digest';
        expect(
          [create, edit, pause, elevated].map(({ line, after }) => [
            line,
            after,
          ]),
        ).toEqual([
          [
            ['Applied: new routine Digest', 'Turn off'],
            ['Turned off: Digest', null],
          ],
          [
            [`Applied: ${fields}`, 'Undo'],
            [`Undone: ${fields}`, null],
          ],
          [
            ['Applied: paused Digest', 'Resume'],
            ['Resumed: Digest', null],
          ],
          [
            ['Applied: paused Golden always', 'Open routine'],
            ['Applied: paused Golden always', null],
          ],
        ]);
        // With Always allow off the change still applies with no card, and
        // shows its line.
        await proposals.setAlwaysAllowBotChanges(false);
        const renamed = await block(update(create.id, { name: 'Renamed' }));
        expect(botProposalKeepsOwnRow({}, 'canopy')(renamed)).toBe(true);
      });

      it('keeps the undo file at the version older builds read until it holds a routine', async () => {
        const { getFallbackBotProposalStore } =
          await import('../../lib/daemon-bots-route');
        const store = getFallbackBotProposalStore();
        const version = async (): Promise<unknown> =>
          (JSON.parse(await readFile(undoFile(), 'utf8')) as Action).version;
        await store.run((tx) => tx.writeRoutineUndoEntries([]));
        const before = await version();
        await apply(routine({}));
        expect([before, await version()]).toEqual([1, 2]);
      });
    });

    // R3: the queued write goes ahead only while the routine is as it was
    // read and the turn has not been stopped.
    it('refuses a decided change when the turn stops or the routine changes before the write', async () => {
      const service = getAutomationsService();
      const real = {
        create: service.create.bind(service),
        update: service.update.bind(service),
        delete: service.delete.bind(service),
      };
      /** The turn stops once the decided write is on its way to the queue. */
      const stopAt = {
        create: (stop: () => void): void =>
          void jest
            .spyOn(service, 'create')
            .mockImplementationOnce((...args) => {
              stop();
              return real.create(...args);
            }),
        update: (stop: () => void): void =>
          void jest
            .spyOn(service, 'update')
            .mockImplementationOnce((...args) => {
              stop();
              return real.update(...args);
            }),
        delete: (stop: () => void): void =>
          void jest
            .spyOn(service, 'delete')
            .mockImplementationOnce((...args) => {
              stop();
              return real.delete(...args);
            }),
      };
      const stopped = async (
        write: keyof typeof stopAt,
        action: Action,
      ): Promise<[string, string]> => {
        const stop = new AbortController();
        stopAt[write](() => stop.abort());
        try {
          return await change(action, botChat, stop.signal);
        } finally {
          jest.spyOn(service, write).mockRestore();
        }
      };
      /** `meanwhile` lands after the rename read the routine, before its write. */
      const raced = async (
        id: string,
        meanwhile: () => Promise<unknown>,
      ): Promise<[string, string]> => {
        jest
          .spyOn(service, 'update')
          .mockImplementationOnce(async (...args) => {
            await meanwhile();
            return real.update(...args);
          });
        try {
          return await change(update(id, { name: 'Refused' }));
        } finally {
          jest.spyOn(service, 'update').mockRestore();
        }
      };
      const id = await make();
      const deleted = await make();
      const before = await saved(id);
      const rename = update(id, { name: 'Refused' });
      const pause = { type: 'automation.disable', id };
      const outcomes = {
        create: await stopped('create', routine({}, 'Refused')),
        rename: await stopped('update', rename),
        pause: await stopped('update', pause),
        elevate: await stopped(
          'update',
          update(id, {
            name: 'Refused',
            action: {
              type: 'app_advisor_prompt',
              botId: bot.botId,
              prompt: 'Say hi.',
              approvalMode: 'full-access',
            },
          }),
        ),
        delete: await stopped('delete', {
          type: 'automation.delete',
          id: deleted,
        }),
      };
      const unchanged = isDeepStrictEqual(before, await saved(id));
      expect({
        ...outcomes,
        unchanged,
        rewritten: await raced(id, () => rewriteWorkflow(id)),
        shared: await raced(id, () =>
          service.setActivityRemoteMetadata(id, {
            remoteId: 'golden-raced-remote',
            contentHash: 'golden-raced-hash',
            shareScope: 'team',
            sharedAt: new Date().toISOString(),
          }),
        ),
        refusedNames: (await names()).includes('Refused'),
      }).toEqual({
        create: [STOPPED, 'no card'],
        rename: [STOPPED, 'no card'],
        pause: [STOPPED, 'no card'],
        elevate: [STOPPED, 'no card'],
        delete: [STOPPED, 'no card'],
        unchanged: true,
        rewritten: [CHANGED, 'no card'],
        shared: [CHANGED, 'no card'],
        refusedNames: false,
      });
    });
  });

  // Headless (2026-12-11, replacing CAN-7370's card): an agent schedules a
  // message with no card and no window; a stopped turn schedules nothing.
  it('schedules a message with no card or window, and nothing once its turn stops', async () => {
    const target: Awaited<
      ReturnType<typeof chatTargetModule.resolveAuthorizedChatTarget>
    > = {
      address: {
        projectId: GOLDEN_WORKSPACE_ID,
        taskId: GOLDEN_WORKTREE_ID,
        chatId: 'c',
      },
      projectType: 'code',
      scope: {
        workspaceId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
        chatId: 'c',
      },
      // CAN-10128: the target read carries the stored title and whether the
      // chat takes agent input, as the core snapshot projects them.
      title: 'New Chat',
      acceptsInput: true,
    };
    const resolve = jest
      .spyOn(chatTargetModule, 'resolveAuthorizedChatTarget')
      .mockResolvedValue(target);
    // The target chat exists in this world's worktree.
    const tabs = jest
      .spyOn(chatTabsReader, 'readChatTabsFile')
      .mockResolvedValue({
        version: 1,
        tabs: [{ id: 'c', title: 'New Chat', createdAt: '', messages: [] }],
        activeTabId: 'c',
      } as unknown as Awaited<
        ReturnType<typeof chatTabsReader.readChatTabsFile>
      >);
    const sender = jest
      .spyOn(senderContextModule, 'buildAgentSenderRequest')
      .mockResolvedValue({
        agentSent: { sender: 'golden' },
        agentSenderProvenance: { sender: 'golden' },
      } as unknown as Awaited<
        ReturnType<typeof senderContextModule.buildAgentSenderRequest>
      >);
    mockBotsExperiment = true;
    mockScheduleCards.length = 0;
    const ids: string[] = [];
    try {
      // The orchestration the desktop port calls, past the port's
      // cross-chat approval admission, which this world's chats can't pass.
      const { dispatchAgentChatSchedule } =
        await import('../../agent-messaging/schedule-orchestration');
      const schedule = (signal?: AbortSignal): Promise<unknown> =>
        dispatchAgentChatSchedule(
          {
            type: 'projects.schedule_message',
            projectId: GOLDEN_WORKSPACE_ID,
            taskId: GOLDEN_WORKTREE_ID,
            chatId: 'c',
            text: 'Golden check',
            runAt: new Date(Date.now() + 3_600_000).toISOString(),
            name: 'Golden message',
          },
          {
            caller: {
              kind: 'project_root',
              source: {
                projectId: GOLDEN_WORKSPACE_ID,
                worktreeId: GOLDEN_WORKTREE_ID,
                chatId: 'ask-message-agent',
              },
            },
            ...(signal ? { signal } : {}),
          },
        ).then(
          () => 'ok',
          (error: unknown) =>
            error instanceof Error && 'code' in error ? error.code : error,
        );
      const stop = new AbortController();
      stop.abort();
      const stopped = await schedule(stop.signal);
      const outcome = await schedule();
      const listed = (
        (await invokeIpc(IPC_CHANNELS.automationsList)) as {
          activities?: ScheduledActivity[];
        }
      ).activities?.filter((activity) => activity.name === 'Golden message');
      ids.push(...(listed ?? []).map((activity) => activity.id));
      const action = listed?.[0]?.action;
      expect({
        stopped,
        outcome,
        cards: mockScheduleCards.length,
        saved: listed?.length ?? 0,
        // CAN-10128: the schedule labels its send with the target's stored title.
        chatTitle:
          action?.type === 'worktree_session_prompt'
            ? action.chatTitle
            : undefined,
      }).toEqual({
        stopped: 'authorization_conflict',
        outcome: 'ok',
        cards: 0,
        saved: 1,
        chatTitle: 'New Chat',
      });
    } finally {
      for (const id of ids)
        await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
      mockBotsExperiment = undefined;
      resolve.mockRestore();
      sender.mockRestore();
      tabs.mockRestore();
    }
  });

  // A write goes ahead only as the agent read it. With Bots on, a patch with
  // fields the host doesn't check and an invalid trigger refuse before
  // anything is written; a schedule a person edits after the agent read it
  // refuses in the write's queue. Nothing asks the person (2026-12-11).
  it("refuses a patch the host can't check and a change to a schedule edited meanwhile", async () => {
    const content = parsePipelineText(
      [
        'pipeline:',
        '  name: Golden ask match workflow',
        '  scope: global',
        '  on:',
        '    dispatch: {}',
        '  jobs:',
        '    run:',
        '      steps:',
        '        - run: echo golden',
        '',
      ].join('\n'),
    );
    const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: content.name,
      description: '',
      icon: '',
      content,
    })) as { data?: { id?: string } };
    const pipelineId = saved.data?.id ?? '';
    const asking = goldenWorktreeActionRuntime(world.worktreePath, {
      chatId: 'ask-match-agent',
    });
    const createAction = (
      name: string,
      expression = '0 9 * * *',
    ): Record<string, unknown> => ({
      type: 'automation.create',
      input: {
        name,
        schedule: { kind: 'cron', expression, timezone: 'local' },
        action: {
          type: 'worktree_pipeline',
          target: { kind: 'global' },
          pipelineId,
          pipelineSource: 'user',
          pipelineName: content.name,
        },
        enabled: true,
      },
    });
    const outcome = (response: unknown): string => {
      const result = (
        response as {
          result?: {
            ok?: boolean;
            error?: { code?: string; message?: string };
          };
        }
      ).result;
      return result?.ok === true
        ? 'ok'
        : `${result?.error?.code ?? ''}: ${result?.error?.message ?? ''}`;
    };
    const createdId = (response: unknown): string =>
      (response as { result?: { result?: { activity?: { id?: string } } } })
        .result?.result?.activity?.id ?? '';
    const stored = async (): Promise<Array<[string, boolean, string]>> =>
      (
        (
          (await invokeIpc(IPC_CHANNELS.automationsList)) as {
            activities?: ScheduledActivity[];
          }
        ).activities ?? []
      )
        .filter((activity) => scheduledUserPipelineId(activity) === pipelineId)
        .map((activity) => [
          activity.name,
          activity.enabled,
          activity.schedule.kind === 'cron' ? activity.schedule.expression : '',
        ]);
    const ids: string[] = [];
    const service = getAutomationsService();
    mockBotsExperiment = true;
    mockScheduleCards.length = 0;
    try {
      // Two schedules the agent may change.
      const first = createdId(
        await dispatchAgentAction(createAction('Golden first'), asking),
      );
      const second = createdId(
        await dispatchAgentAction(createAction('Golden second'), asking),
      );
      ids.push(first, second);
      // The Orchestrator's tool keeps any patch keys (its schema checks
      // only for an object); this is the call it makes.
      const { dispatchAgentResourceAction } =
        await import('../../canopy-tools/resource-actions');
      const orchestratorOutcome = async (
        action: Parameters<typeof dispatchAgentResourceAction>[0],
      ): Promise<string> => {
        const response = await dispatchAgentResourceAction(action, asking);
        return response.ok
          ? 'ok'
          : `${response.error?.code ?? ''}: ${response.error?.message ?? ''}`;
      };
      const invalidTrigger = {
        kind: 'cron',
        expression: 'not a cron',
        timezone: 'local',
      } as const;
      const retargetPatch = { id: second, name: 'Golden retargeted' };
      const unsupportedPatch = { name: 'Golden renamed', notes: 'unseen' };
      const invalidCreateInput = {
        name: 'Golden invalid',
        schedule: invalidTrigger,
        action: {
          type: 'worktree_pipeline',
          target: { kind: 'global' },
          pipelineId,
          pipelineSource: 'user',
          pipelineName: content.name,
        },
      } as const;
      const retarget = await orchestratorOutcome({
        type: 'automation.update',
        id: first,
        patch: retargetPatch,
      });
      const unsupported = await orchestratorOutcome({
        type: 'automation.update',
        id: first,
        patch: unsupportedPatch,
      });
      const invalidUpdate = await orchestratorOutcome({
        type: 'automation.update',
        id: first,
        patch: { schedule: invalidTrigger },
      });
      const invalidCreate = await orchestratorOutcome({
        type: 'automation.create',
        input: invalidCreateInput,
      });
      const afterRefusals = await stored();
      const turnedOff = outcome(
        await dispatchAgentAction(
          { type: 'automation.disable', id: second },
          asking,
        ),
      );
      // A person's edit lands after the agent read the schedule, before its
      // write: the write changes nothing.
      let editNumber = 0;
      const editFirst = async (): Promise<void> => {
        editNumber += 1;
        await invokeIpc(IPC_CHANNELS.automationsUpdate, {
          id: first,
          schedule: {
            kind: 'cron',
            expression: `0 ${10 + editNumber} * * *`,
            timezone: 'local',
          },
        });
      };
      const real = {
        update: service.update.bind(service),
        delete: service.delete.bind(service),
      };
      const changedMeanwhile: Record<string, string> = {};
      for (const [name, write, action] of [
        [
          'update',
          'update',
          {
            type: 'automation.update',
            id: first,
            patch: { name: 'Golden renamed after edit' },
          },
        ],
        ['disable', 'update', { type: 'automation.disable', id: first }],
        ['delete', 'delete', { type: 'automation.delete', id: first }],
      ] as const) {
        if (write === 'update')
          jest
            .spyOn(service, 'update')
            .mockImplementationOnce(async (...args) => {
              await editFirst();
              return real.update(...args);
            });
        else
          jest
            .spyOn(service, 'delete')
            .mockImplementationOnce(async (...args) => {
              await editFirst();
              return real.delete(...args);
            });
        try {
          changedMeanwhile[name] = outcome(
            await dispatchAgentAction(action, asking),
          );
        } finally {
          jest.spyOn(service, write).mockRestore();
        }
      }
      const afterChangedMeanwhile = await stored();
      expect({
        retarget,
        unsupported,
        invalidUpdate: invalidUpdate.split(':')[0],
        invalidCreate: invalidCreate.split(':')[0],
        afterRefusals,
        turnedOff,
        changedMeanwhile,
        afterChangedMeanwhile,
        cards: mockScheduleCards.length,
      }).toEqual({
        retarget: 'validation_failed: A schedule patch cannot set id.',
        unsupported: 'validation_failed: A schedule patch cannot set notes.',
        invalidUpdate: 'validation_failed',
        invalidCreate: 'validation_failed',
        afterRefusals: [
          ['Golden first', true, '0 9 * * *'],
          ['Golden second', true, '0 9 * * *'],
        ],
        turnedOff: 'ok',
        changedMeanwhile: {
          update:
            'authorization_conflict: The schedule changed while this change was being made, so nothing changed. Read it again before changing it.',
          disable:
            'authorization_conflict: The schedule changed while this change was being made, so nothing changed. Read it again before changing it.',
          delete:
            'authorization_conflict: The schedule changed while this change was being made, so nothing changed. Read it again before changing it.',
        },
        afterChangedMeanwhile: [
          ['Golden first', true, '0 13 * * *'],
          ['Golden second', false, '0 9 * * *'],
        ],
        cards: 0,
      });
    } finally {
      for (const id of ids.filter(Boolean))
        await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
      mockBotsExperiment = undefined;
      if (pipelineId && getStoredPipeline(pipelineId).success)
        deleteStoredPipeline(pipelineId);
    }
  });

  it('keeps a pipeline its other schedules run and hides every Orchestrator schedule', async () => {
    const pipelineId = await savedId();
    const orchestratorId = await savedId();
    try {
      // A converted chat automation owns its pipeline (CAN-4551).
      const owner = createdId(
        await invokeIpc(
          IPC_CHANNELS.automationsCreate,
          schedule(pipelineId, { topic: 'first' }),
        ),
      );
      setUserPipelineOwnerAutomation(pipelineId, owner);
      const second = createdId(
        await invokeIpc(
          IPC_CHANNELS.automationsCreate,
          schedule(pipelineId, { topic: 'second' }),
        ),
      );
      const orchestratorOwner = createdId(
        await invokeIpc(
          IPC_CHANNELS.automationsCreate,
          schedule(orchestratorId, { bot_id: 'app_advisor', prompt: 'Hi' }),
        ),
      );
      setUserPipelineOwnerAutomation(orchestratorId, orchestratorOwner);
      // CAN-6065: an Orchestrator workflow takes a second schedule too.
      const orchestratorSecond = createdId(
        await invokeIpc(
          IPC_CHANNELS.automationsCreate,
          schedule(orchestratorId, { bot_id: 'app_advisor', prompt: 'Hi' }),
        ),
      );
      const orchestratorHidden = (): boolean =>
        readPipelineLocalMetadata({
          type: 'stored',
          source: 'user',
          value: orchestratorId,
        }).agentHidden === true;
      const secondRecord = async (): Promise<ScheduledActivity | null> => {
        const listed = (await invokeIpc(IPC_CHANNELS.automationsList)) as {
          activities?: ScheduledActivity[];
        };
        return (
          (listed.activities ?? []).find(
            (activity) => activity.id === orchestratorSecond,
          ) ?? null
        );
      };
      // Hidden from agents through the pipeline, not one owner record.
      const secondHidden = async (): Promise<boolean> => {
        const record = await secondRecord();
        return record !== null && targetsAgentHiddenPipeline(record);
      };
      // An agent denied the Orchestrator can't add a schedule to it by id.
      const deniedAgentSchedule = async (): Promise<unknown> => {
        const denied = jest
          .spyOn(advisorAccess, 'decideAppAdvisorAccessForCaller')
          .mockResolvedValue({
            allowed: false,
            reason: 'advisor_access_disabled',
          });
        try {
          const scheduled = schedule(orchestratorId, {
            bot_id: 'app_advisor',
            prompt: 'Hi',
          });
          const response = await dispatchAgentAction(
            {
              type: 'automation.create',
              input: {
                name: scheduled.name,
                schedule: scheduled.schedule,
                action: scheduled.action,
                enabled: false,
              },
            },
            goldenWorktreeActionRuntime(world.worktreePath),
          );
          return world.normalize(response);
        } finally {
          denied.mockRestore();
        }
      };
      expect({
        created: [owner, second, orchestratorOwner, orchestratorSecond].every(
          Boolean,
        ),
        sharedPage: await workflowPage(pipelineId),
        orchestratorPage: await workflowPage(orchestratorId),
        orchestratorHidden: orchestratorHidden(),
        orchestratorSecondHidden: await secondHidden(),
        deniedAgentSchedule: await deniedAgentSchedule(),
        schedulesAfterAgent: (
          (
            (await invokeIpc(IPC_CHANNELS.automationsList)) as {
              activities?: ScheduledActivity[];
            }
          ).activities ?? []
        ).filter(
          (activity) => scheduledUserPipelineId(activity) === orchestratorId,
        ).length,
        // Deleting the owner keeps the pipeline its other schedule runs.
        ownerDeleted: (
          (await invokeIpc(IPC_CHANNELS.automationsDelete, {
            id: owner,
          })) as { ok?: unknown }
        ).ok,
        keptAfterOwner: getStoredPipeline(pipelineId).success,
        markerAfterOwner:
          readPipelineLocalMetadata({
            type: 'stored',
            source: 'user',
            value: pipelineId,
          }).ownerAutomationId ?? null,
        // Remove on the last schedule may keep the workflow with its values.
        lastDeleted: (
          (await invokeIpc(IPC_CHANNELS.automationsDelete, {
            id: second,
            keepPipeline: true,
          })) as { ok?: unknown }
        ).ok,
        keptAfterLast: getStoredPipeline(pipelineId).success,
        emptyPage: await workflowPage(pipelineId),
        // Deleting the Orchestrator owner keeps every schedule left hidden.
        orchestratorOwnerDeleted: (
          (await invokeIpc(IPC_CHANNELS.automationsDelete, {
            id: orchestratorOwner,
          })) as { ok?: unknown }
        ).ok,
        orchestratorKeptAfterOwner: getStoredPipeline(orchestratorId).success,
        orchestratorHiddenAfterOwner: orchestratorHidden(),
        orchestratorSecondHiddenAfterOwner: await secondHidden(),
        // Delete on the workflow takes the pipeline along.
        orchestratorDeleted: (
          (await invokeIpc(IPC_CHANNELS.automationsDelete, {
            id: orchestratorSecond,
            workflow: true,
          })) as { ok?: unknown }
        ).ok,
        orchestratorKept: getStoredPipeline(orchestratorId).success,
      }).toEqual({
        created: true,
        sharedPage: {},
        orchestratorPage: {},
        orchestratorHidden: true,
        orchestratorSecondHidden: true,
        deniedAgentSchedule: {
          isError: true,
          result: {
            requestId: '',
            ok: false,
            error: {
              code: 'not_found',
              message: 'Pipeline <uuid> was not found.',
              retryable: false,
            },
          },
        },
        schedulesAfterAgent: 2,
        ownerDeleted: true,
        keptAfterOwner: true,
        markerAfterOwner: null,
        lastDeleted: true,
        keptAfterLast: true,
        emptyPage: {
          lastScheduleValues: {
            inputs: { topic: 'second' },
            target: { kind: 'global' },
          },
        },
        orchestratorOwnerDeleted: true,
        orchestratorKeptAfterOwner: true,
        orchestratorHiddenAfterOwner: true,
        orchestratorSecondHiddenAfterOwner: true,
        orchestratorDeleted: true,
        orchestratorKept: false,
      });
    } finally {
      for (const id of [pipelineId, orchestratorId])
        if (id && getStoredPipeline(id).success) deleteStoredPipeline(id);
    }
  });

  it('lets an agent-created and an installed workflow take more schedules, run each as the first, and keep them on Remove', async () => {
    // CAN-8876: this case covers the Bots-off path, which stays reachable
    // when someone switches Bots off; Bots-on schedule asks have their own
    // cases.
    mockBotsExperiment = false;
    const grantedId = await savedId();
    const installedId = await savedId();
    const author = {
      chat: {
        projectId: 'golden-agent-project',
        worktreeId: 'golden-agent-worktree',
        chatId: 'golden-agent-chat',
      },
      recordedAt: '2026-11-09T00:00:00.000Z',
    };
    const metadata = (
      pipelineId: string,
    ): ReturnType<typeof readPipelineLocalMetadata> =>
      readPipelineLocalMetadata({
        type: 'stored',
        source: 'user',
        value: pipelineId,
      });
    const listedSchedules = async (
      pipelineId: string,
    ): Promise<ScheduledActivity[]> =>
      (
        (
          (await invokeIpc(IPC_CHANNELS.automationsList)) as {
            activities?: ScheduledActivity[];
          }
        ).activities ?? []
      ).filter((activity) => scheduledUserPipelineId(activity) === pipelineId);
    // The grant a top-level run of the stored definition, started by
    // `automationId`, would get; only the executed snapshot is stood in.
    const granted = async (automationId: string): Promise<boolean> =>
      (await resolvePipelineNativeGrant(
        {
          executionId: 'golden-granted-run',
          pipelineId: grantedId,
          agentOrigin: author.chat,
          initiator: {
            kind: 'automation',
            automationId,
            automationName: 'Golden schedule',
          },
        },
        {
          execution: () =>
            Promise.resolve({ pipelineId: grantedId, snapshot: 'stored' }),
          normalize: () => 'stored',
        },
      )) !== undefined;
    const agentCreate = async (pipelineId: string): Promise<unknown> => {
      const scheduled = schedule(pipelineId, { topic: 'agent' });
      return world.normalize(
        await dispatchAgentAction(
          {
            type: 'automation.create',
            input: {
              name: scheduled.name,
              schedule: scheduled.schedule,
              action: scheduled.action,
              enabled: false,
            },
          },
          goldenWorktreeActionRuntime(world.worktreePath),
        ),
      );
    };
    const deleted = async (
      id: string,
      keepPipeline?: true,
    ): Promise<unknown> => {
      const response = (await invokeIpc(IPC_CHANNELS.automationsDelete, {
        id,
        ...(keepPipeline ? { keepPipeline } : {}),
      })) as { ok?: unknown; error?: unknown };
      return response.ok === true ? true : response.error;
    };
    const agentRefused = {
      isError: true,
      result: {
        requestId: '',
        ok: false,
        error: {
          code: 'validation_failed',
          message:
            "Agents can't add schedules to a workflow someone installed or another agent created.",
          retryable: false,
        },
      },
    };
    const digest = `pp:v1:${'a'.repeat(43)}`;
    const installOf = async (automationId: string): Promise<unknown> =>
      (
        await findCapabilityPackageInstallByOwner(
          getPipelinePackageInstallStorePath(),
          { kind: 'automation', localAutomationId: automationId },
        )
      )?.packageDigest ?? null;
    try {
      // An agent's converted automation: its grant is bound to the
      // pipeline's revision and content as stored.
      const agentOwner = await getAutomationsService().create(
        {
          name: 'Golden schedule',
          schedule: {
            kind: 'cron',
            expression: '0 9 * * 1-5',
            timezone: 'local',
          },
          action: {
            type: 'worktree_pipeline',
            target: { kind: 'global' },
            pipelineId: grantedId,
            pipelineSource: 'user',
            pipelineName: 'Golden workflow page',
            inputs: { topic: 'first' },
          },
          enabled: false,
          executionContext: 'personal',
        },
        { agentAuthor: author },
      );
      const grantedOwner = agentOwner.ok ? (agentOwner.activity?.id ?? '') : '';
      setUserPipelineOwnerAutomation(grantedId, grantedOwner);
      const stored = getStoredPipelineBySource('user', grantedId);
      const revision = stored.data?.info.revision;
      if (revision === undefined)
        throw new Error('Expected a saved workflow revision');
      expect(
        setUserPipelineAgentAuthorIfCurrent(grantedId, author, { revision }),
      ).toBe('written');
      setUserPipelineNativeGrant(grantedId, {
        automationId: grantedOwner,
        pipelineRevision: stored.data?.info.revision ?? 0,
        contentHash: nativeGrantContentHash(stored.data?.content),
        model: 'golden-model',
      });
      const grantedSecond = createdId(
        await invokeIpc(
          IPC_CHANNELS.automationsCreate,
          schedule(grantedId, { topic: 'second' }),
        ),
      );

      // An installed automation's converted workflow, with its package.
      const installedOwner = createdId(
        await invokeIpc(IPC_CHANNELS.automationsCreate, {
          ...schedule(installedId, { topic: 'first' }),
          installedFrom: {
            remoteId: 'golden-installed-workflow',
            contentHash: 'c'.repeat(64),
            installedAt: '2026-11-09T00:00:00.000Z',
            sourceKind: 'curated',
            capabilityPackage: { version: 1, digest },
          },
        }),
      );
      setUserPipelineOwnerAutomation(installedId, installedOwner);
      await upsertCapabilityPackageInstall(
        getPipelinePackageInstallStorePath(),
        {
          owner: { kind: 'automation', localAutomationId: installedOwner },
          pipelineContentHash: 'b'.repeat(64),
          packageDigest: digest,
          installedAt: '2026-11-09T00:00:00.000Z',
        },
      );
      // An action with no `pipelineSource` runs the stored pipeline too.
      const unsourced = schedule(installedId, { topic: 'second' });
      const installedSecond = createdId(
        await invokeIpc(IPC_CHANNELS.automationsCreate, {
          ...unsourced,
          action: {
            type: 'worktree_pipeline',
            target: { kind: 'global' },
            pipelineId: installedId,
            pipelineName: 'Golden workflow page',
            inputs: { topic: 'second' },
          },
        }),
      );
      const secondInstall = async (): Promise<unknown> => {
        const all = await getAutomationsService().allActivities();
        const second = all.find((activity) => activity.id === installedSecond);
        const install =
          second === undefined ? undefined : scheduleInstall(all, second);
        // Whose install a background run of it is also authorized as.
        const authorizedAs =
          second === undefined
            ? undefined
            : inheritedInstallOwner(all, second)?.id;
        return install === undefined
          ? null
          : {
              holder:
                install.holder.id === installedOwner
                  ? 'owner'
                  : install.holder.id === installedSecond
                    ? 'second'
                    : 'other',
              digest: install.required.digest,
              authorizedAsOwner: authorizedAs === installedOwner,
            };
      };

      expect({
        created: [
          grantedOwner,
          grantedSecond,
          installedOwner,
          installedSecond,
        ].every(Boolean),
        grantedPage: await workflowPage(grantedId),
        installedPage: await workflowPage(installedId),
        // Every schedule runs with the grant and the install.
        grantedOwnerRun: await granted(grantedOwner),
        grantedSecondRun: await granted(grantedSecond),
        installedSecondRunsWith: await secondInstall(),
        // Another agent takes neither.
        otherAgentOnGranted: await agentCreate(grantedId),
        otherAgentOnInstalled: await agentCreate(installedId),
        grantedSchedulesAfterAgent: (await listedSchedules(grantedId)).length,
        installedSchedulesAfterAgent: (await listedSchedules(installedId))
          .length,
        // Removing the first schedule drops neither.
        grantedOwnerDeleted: await deleted(grantedOwner),
        grantedSecondRunAfterOwner: await granted(grantedSecond),
        installedOwnerDeleted: await deleted(installedOwner),
        installedOwnerAfter:
          metadata(installedId).ownerAutomationId === installedSecond
            ? 'second'
            : (metadata(installedId).ownerAutomationId ?? null),
        installedSecondInstalledFrom:
          (await listedSchedules(installedId))[0]?.installedFrom?.remoteId ??
          null,
        // It names its source, so its own removal can hand the install on.
        installedSecondSource: await (async (): Promise<unknown> => {
          const second = (await getAutomationsService().allActivities()).find(
            (activity) => activity.id === installedSecond,
          );
          return second?.action.type === 'worktree_pipeline'
            ? (second.action.pipelineSource ?? null)
            : null;
        })(),
        installedSecondPackage: await installOf(installedSecond),
        installedOwnerPackage: await installOf(installedOwner),
        installedSecondRunsWithAfterOwner: await secondInstall(),
        // The last schedule's Remove keeps a granted workflow, and refuses to
        // keep an installed one, whose page deletes it instead.
        grantedLastDeleted: await deleted(grantedSecond, true),
        grantedKept: getStoredPipeline(grantedId).success,
        grantedEmptyPage: await workflowPage(grantedId),
        installedLastKept: await deleted(installedSecond, true),
        // What the page's Delete sends instead: the workflow, with its last
        // schedule and that schedule's install.
        installedWorkflowDeleted: (
          (await invokeIpc(IPC_CHANNELS.automationsDelete, {
            id: installedSecond,
            workflow: true,
          })) as { ok?: unknown }
        ).ok,
        installedSchedulesAfterDelete: (
          await getAutomationsService().allActivities()
        ).filter((activity) => activity.id === installedSecond).length,
        installedPackageAfterDelete: await installOf(installedSecond),
        installedPipelineAfterDelete: getStoredPipeline(installedId).success,
      }).toEqual({
        created: true,
        grantedPage: { agentGranted: true },
        installedPage: {},
        grantedOwnerRun: true,
        grantedSecondRun: true,
        installedSecondRunsWith: {
          holder: 'owner',
          digest,
          authorizedAsOwner: true,
        },
        otherAgentOnGranted: agentRefused,
        otherAgentOnInstalled: agentRefused,
        grantedSchedulesAfterAgent: 2,
        installedSchedulesAfterAgent: 2,
        grantedOwnerDeleted: true,
        grantedSecondRunAfterOwner: true,
        installedOwnerDeleted: true,
        installedOwnerAfter: 'second',
        installedSecondSource: 'user',
        installedSecondInstalledFrom: 'golden-installed-workflow',
        installedSecondPackage: digest,
        installedOwnerPackage: null,
        installedSecondRunsWithAfterOwner: {
          holder: 'second',
          digest,
          authorizedAsOwner: false,
        },
        grantedLastDeleted: true,
        grantedKept: true,
        grantedEmptyPage: {
          agentGranted: true,
          lastScheduleValues: {
            inputs: { topic: 'second' },
            target: { kind: 'global' },
          },
        },
        installedLastKept:
          "This workflow can't stay without its schedule. Delete the workflow instead.",
        installedWorkflowDeleted: true,
        installedSchedulesAfterDelete: 0,
        installedPackageAfterDelete: null,
        installedPipelineAfterDelete: false,
      });
    } finally {
      for (const id of [grantedId, installedId])
        if (id && getStoredPipeline(id).success) deleteStoredPipeline(id);
    }
  });

  // CAN-7228: a run takes its agent origin from the schedule's author, so a
  // person's editor save of the workflow after the agent's write makes its
  // runs the person's (they may then choose plugins for a new chat), and an
  // agent's later write makes them the agent's again.
  // CAN-8019, amended 2026-12-11: an agent binds a schedule of a workflow
  // it wrote to a shared artifact itself, and clears it, with no editor
  // step and no person's save of the workflow.
  it('lets an agent keep an artifact updated from a workflow it wrote', async () => {
    mockBotsExperiment = false;
    const artifactId = '11111111-1111-4111-8111-111111111111';
    const calls: string[] = [];
    let grants = 0;
    const client = {
      get: ({ artifactId: id }: { artifactId: string }) => {
        calls.push(`get:${id}`);
        return Promise.resolve({ artifact: { id, title: 'CI cost' } });
      },
      grantCreate: ({
        artifactId: id,
        automation,
      }: {
        artifactId: string;
        automation: { id: string; label: string };
      }) => {
        calls.push(`grant.create:${id}:${automation.label}`);
        grants += 1;
        return Promise.resolve({
          id: `99999999-9999-4999-8999-${String(grants).padStart(12, '0')}`,
          artifactId: id,
          grantedBy: { userId: artifactId, name: 'Owner' },
          automation,
          createdAt: '2026-12-11T00:00:00.000Z',
          lastUsedAt: null,
          revokedAt: null,
        });
      },
      grantRevoke: ({ grantId }: { grantId: string }) => {
        calls.push(`grant.revoke:${grantId}`);
        return Promise.resolve({ id: grantId });
      },
    } as unknown as SharedArtifactHostedClient;
    const service = getAutomationsService();
    service.setArtifactRepublishGrantDeps({
      ...DEFAULT_ARTIFACT_REPUBLISH_GRANT_DEPS,
      requireAccount: () =>
        Promise.resolve({
          accountId: 'golden-account',
          credentials: { baseUrl: 'https://cloud.test', apiKey: 'key' },
        }),
      client: () => client,
    });
    const runtime = goldenWorktreeActionRuntime(world.worktreePath, {
      chatId: 'artifact-agent-chat',
    });
    const resultOf = (response: unknown): Record<string, unknown> =>
      ((response as { result?: { result?: unknown } }).result?.result ??
        {}) as Record<string, unknown>;
    try {
      // The agent writes the workflow, so its markers name the agent.
      const written = resultOf(
        await dispatchAgentAction(
          {
            type: 'pipeline.create',
            rawYaml: [
              'pipeline:',
              '  name: Golden artifact report',
              '  scope: global',
              '  on:',
              '    dispatch: {}',
              '  jobs:',
              '    send:',
              '      steps:',
              '        - uses: builtin/send-agent-message',
              '          with:',
              '            text: Build the report',
              '',
            ].join('\n'),
          },
          runtime,
        ),
      );
      const pipelineId =
        (written.pipeline as { id?: string } | undefined)?.id ??
        (written.id as string | undefined) ??
        '';
      expect(
        readPipelineLocalMetadata({
          type: 'stored',
          source: 'user',
          value: pipelineId,
        }).agentAuthor,
      ).toBeDefined();
      const name = 'Golden artifact schedule';
      const { schedule: when, action } = schedule(pipelineId, {});
      const created = await dispatchAgentAction(
        {
          type: 'automation.create',
          input: {
            name,
            schedule: when,
            action,
            enabled: false,
            artifactRepublish: { artifactId },
          },
        },
        runtime,
      );
      expect(created).toMatchObject({ isError: false });
      const scheduleId = createdId(resultOf(created));
      const bound = (await service.allActivities()).find(
        (activity) => activity.id === scheduleId,
      )?.artifactRepublish;
      expect({
        calls,
        bound: bound && {
          accountId: bound.accountId,
          artifactId: bound.artifactId,
          artifactTitle: bound.artifactTitle,
        },
      }).toEqual({
        calls: [`get:${artifactId}`, `grant.create:${artifactId}:${name}`],
        bound: {
          accountId: 'golden-account',
          artifactId,
          artifactTitle: 'CI cost',
        },
      });
      // The agent turns it off; the dropped grant is owed a revocation.
      const cleared = await dispatchAgentAction(
        {
          type: 'automation.update',
          id: scheduleId,
          patch: { artifactRepublish: null },
        },
        runtime,
      );
      expect(cleared).toMatchObject({ isError: false });
      expect(
        (await service.allActivities()).find(
          (activity) => activity.id === scheduleId,
        )?.artifactRepublish,
      ).toBeUndefined();
      await service.retryGrantRevocations();
      expect(calls.at(-1)).toBe(`grant.revoke:${bound?.grantId ?? ''}`);
    } finally {
      service.setArtifactRepublishGrantDeps(
        DEFAULT_ARTIFACT_REPUBLISH_GRANT_DEPS,
      );
    }
  });

  it("runs an agent's schedule as the person's after they save its workflow, until an agent writes again", async () => {
    const pipelineId = await savedId();
    const author = {
      chat: {
        projectId: 'golden-agent-project',
        worktreeId: 'golden-agent-worktree',
        chatId: 'golden-agent-chat',
      },
      recordedAt: '2026-11-09T00:00:00.000Z',
    };
    let scheduleId = '';
    const runsAs = async (): Promise<string> => {
      const activity = (await getAutomationsService().allActivities()).find(
        (candidate) => candidate.id === scheduleId,
      );
      if (activity === undefined) return 'missing';
      return scheduleRunAgentAuthor(activity) === undefined
        ? 'person'
        : 'agent';
    };
    // CAN-8149: what the schedule's Trigger tab notice says, from the
    // automations list the page reads.
    const notice = async (): Promise<string> =>
      noticeOf(
        (
          (
            (await invokeIpc(IPC_CHANNELS.automationsList)) as {
              activities?: ScheduledActivity[];
            }
          ).activities ?? []
        ).find((activity) => activity.id === scheduleId)?.workflowSchedule,
      );
    const personSave = async (
      id = pipelineId,
      extra: { agentRequestedSave?: true } = {},
    ): Promise<boolean> => {
      const stored = getStoredPipelineBySource('user', id);
      const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
        id,
        name: 'Golden workflow page',
        description: '',
        icon: '',
        content: stored.data?.content,
        ...extra,
      })) as IPCResult<PipelineInfo>;
      return saved.success;
    };
    const provenanceActors = (id: string): string[] =>
      (
        readPipelineLocalMetadata({ type: 'stored', source: 'user', value: id })
          .workflowProvenance?.events ?? []
      ).map(({ actor }) => actor.kind);
    let unrelatedId = '';
    try {
      // An agent wrote the workflow and its schedule.
      const savedRevision = getStoredPipelineBySource('user', pipelineId).data
        ?.info.revision;
      if (savedRevision === undefined)
        throw new Error('Expected a saved workflow revision');
      expect(
        setUserPipelineAgentAuthorIfCurrent(pipelineId, author, {
          revision: savedRevision,
        }),
      ).toBe('written');
      const created = await getAutomationsService().create(
        {
          name: 'Golden schedule',
          schedule: {
            kind: 'cron',
            expression: '0 9 * * 1-5',
            timezone: 'local',
          },
          action: {
            type: 'worktree_pipeline',
            target: { kind: 'global' },
            pipelineId,
            pipelineSource: 'user',
            pipelineName: 'Golden workflow page',
            inputs: { topic: 'agent' },
          },
          enabled: false,
          executionContext: 'personal',
        },
        { agentAuthor: author },
      );
      scheduleId = created.ok ? (created.activity?.id ?? '') : '';
      const agentWrote = await runsAs();
      const agentWroteNotice = await notice();
      const saved = await personSave();
      const afterSave = await runsAs();
      const afterSaveNotice = await notice();
      expect(
        await dispatchAgentAction(
          { type: 'pipeline.update', pipelineId, name: 'Agent edit' },
          goldenWorktreeActionRuntime(world.worktreePath),
        ),
      ).toMatchObject({ isError: false });
      const afterAgentEdit = await runsAs();
      const afterAgentEditNotice = await notice();
      const savedAgain = await personSave();
      const afterSecondSave = await runsAs();
      const afterSecondSaveNotice = await notice();
      // An agent's schedule edit that waited behind the save, with the time
      // it was asked for before it, takes the runs back when it commits.
      const scheduleEdit = await getAutomationsService().update(
        { id: scheduleId, name: 'Golden agent edit' },
        undefined,
        undefined,
        { agentAuthor: author },
      );
      const afterScheduleEdit = await runsAs();
      const afterScheduleEditNotice = await notice();
      // The Pipeline Editor assistant saving its draft in a turn the person
      // didn't start is refused: it writes nothing and takes nothing back.
      await personSave();
      // A run that read this takeover before the assistant's save starts as
      // the agent's: the takeover no longer holds once its definition is
      // resolved.
      const scheduled = (await getAutomationsService().allActivities()).find(
        (activity) => activity.id === scheduleId,
      );
      const takeover =
        scheduled === undefined ? undefined : schedulePersonTakeover(scheduled);
      const storedHash = (): string =>
        nativeGrantContentHash(
          getStoredPipelineBySource('user', pipelineId).data?.content,
        );
      const takeoverHeld =
        takeover !== undefined &&
        personTakeoverHolds(
          takeover.pipelineId,
          takeover.personAuthoredAt,
          storedHash(),
        );
      // It holds only for the content the person saved: another write's
      // content fails it, whenever its writer clears the stamp.
      const otherContentHeld =
        takeover !== undefined &&
        personTakeoverHolds(
          takeover.pipelineId,
          takeover.personAuthoredAt,
          nativeGrantContentHash(parsePipelineText(GOLDEN_NO_JOBS_YAML)),
        );
      const { savePipelineEditorSnapshot, UNATTENDED_ASSISTANT_SAVE_REFUSED } =
        await import('../../pipeline-editor/editor-save');
      // An assistant draft refused as stale, in a turn the person started,
      // writes nothing and takes nothing back.
      const staleAssistantSave = await savePipelineEditorSnapshot(
        {
          id: 'golden-stale-assistant-draft',
          target: { persistedId: pipelineId, source: 'user', revision: 1 },
          pipeline: parsePipelineText(SCHEDULED_YAML),
        },
        undefined,
        true,
      );
      const takeoverHeldAfterStale =
        takeover !== undefined &&
        personTakeoverHolds(
          takeover.pipelineId,
          takeover.personAuthoredAt,
          storedHash(),
        );
      const stored = getStoredPipelineBySource('user', pipelineId);
      const assistantSave = await savePipelineEditorSnapshot({
        id: 'golden-assistant-draft',
        target: {
          persistedId: pipelineId,
          source: 'user',
          revision: stored.data?.info.revision ?? 0,
        },
        pipeline: parsePipelineText(SCHEDULED_YAML),
      });
      const afterAssistantSave = await runsAs();
      // An editor save App Advisor's pipeline.save pressed is the agent's;
      // the person's own next save takes the runs over.
      const { noteAgentRequestedEditorSave } =
        await import('../../pipelines/agent-editor-save');
      unrelatedId = await savedId();
      noteAgentRequestedEditorSave();
      // While App Advisor's save is pending, a save the editor did not raise
      // for it, here of another workflow, stays the person's with its event.
      const unrelatedBefore = provenanceActors(unrelatedId).length;
      const unrelatedSaved = await personSave(unrelatedId);
      const unrelatedEvents =
        provenanceActors(unrelatedId).slice(unrelatedBefore);
      await personSave(pipelineId, { agentRequestedSave: true });
      const afterAdvisorSave = await runsAs();
      await personSave();
      const afterPersonSaveAgain = await runsAs();
      const takeoverHeldAfterAssistant =
        takeover !== undefined &&
        personTakeoverHolds(
          takeover.pipelineId,
          takeover.personAuthoredAt,
          storedHash(),
        );
      expect({
        agentWrote,
        saved,
        afterSave,
        afterAgentEdit,
        savedAgain,
        afterSecondSave,
        scheduleEdited: scheduleEdit.ok,
        afterScheduleEdit,
        assistantSaved: assistantSave.ok,
        afterAssistantSave,
        takeoverHeld,
        otherContentHeld,
        staleAssistantSaved: staleAssistantSave.ok,
        // Refused by the revision check, not as an unattended save.
        staleRefusedAsUnattended:
          !staleAssistantSave.ok &&
          staleAssistantSave.error === UNATTENDED_ASSISTANT_SAVE_REFUSED,
        takeoverHeldAfterStale,
        takeoverHeldAfterAssistant,
        unrelatedSaved,
        unrelatedEvents,
        afterAdvisorSave,
        afterPersonSaveAgain,
        // CAN-8149: the notice says what its runs do, and who wrote what.
        notices: [
          agentWroteNotice,
          afterSaveNotice,
          afterAgentEditNotice,
          afterSecondSaveNotice,
          afterScheduleEditNotice,
        ],
        // The schedule keeps its agent author: only its runs change.
        scheduleAuthor: (await getAutomationsService().allActivities()).find(
          (activity) => activity.id === scheduleId,
        )?.agentAuthor,
      }).toEqual({
        agentWrote: 'agent',
        saved: true,
        afterSave: 'person',
        afterAgentEdit: 'agent',
        savedAgain: true,
        afterSecondSave: 'person',
        scheduleEdited: true,
        afterScheduleEdit: 'agent',
        assistantSaved: false,
        afterAssistantSave: 'person',
        takeoverHeld: true,
        otherContentHeld: false,
        staleAssistantSaved: false,
        staleRefusedAsUnattended: false,
        takeoverHeldAfterStale: true,
        takeoverHeldAfterAssistant: false,
        unrelatedSaved: true,
        unrelatedEvents: ['person'],
        afterAdvisorSave: 'agent',
        afterPersonSaveAgain: 'person',
        notices: [
          'true/workflow/workflow',
          'false/-/none',
          'true/workflow/workflow',
          'false/-/none',
          'true/schedule/schedule',
        ],
        scheduleAuthor: author,
      });
    } finally {
      (
        await import('../../pipelines/agent-editor-save')
      ).endAgentRequestedEditorSave();
      if (scheduleId)
        await invokeIpc(IPC_CHANNELS.automationsDelete, { id: scheduleId });
      if (getStoredPipeline(pipelineId).success)
        deleteStoredPipeline(pipelineId);
      if (unrelatedId && getStoredPipeline(unrelatedId).success)
        deleteStoredPipeline(unrelatedId);
    }
  });

  // 2026-12-02: the workflow assistant's edits are the person's in a turn
  // they started and an agent's otherwise, and no run depends on an
  // assistant chat, whose tab is gone for good once closed.
  it("counts a workflow assistant's edits as the person's only in a turn they started, and never runs from an assistant chat", async () => {
    // CAN-8876: this case covers the Bots-off path, which stays reachable
    // when someone switches Bots off; Bots-on schedule asks have their own
    // cases.
    mockBotsExperiment = false;
    const pipelineId = await savedId();
    const agent = {
      chat: {
        projectId: 'golden-agent-project',
        worktreeId: 'golden-agent-worktree',
        chatId: 'golden-agent-chat',
      },
      recordedAt: '2026-11-09T00:00:00.000Z',
    };
    const assistantChat = {
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: PIPELINE_EDITOR_WORKTREE_ID,
      chatId: 'golden-assistant-chat',
    };
    const assistantAuthor = {
      chat: assistantChat,
      recordedAt: '2026-11-09T00:00:00.000Z',
    };
    const scheduleInput = {
      name: 'Golden assistant schedule',
      schedule: {
        kind: 'cron' as const,
        expression: '0 9 * * 1-5',
        timezone: 'local' as const,
      },
      action: {
        type: 'worktree_pipeline' as const,
        target: { kind: 'global' as const },
        pipelineId,
        pipelineSource: 'user' as const,
        pipelineName: 'Golden workflow page',
        inputs: { topic: 'assistant' },
      },
      enabled: false,
    };
    const findSchedule = async (
      id: string,
    ): Promise<ScheduledActivity | undefined> =>
      (await getAutomationsService().allActivities()).find(
        (activity) => activity.id === id,
      );
    const runsAs = async (id: string): Promise<string> => {
      const activity = await findSchedule(id);
      if (activity === undefined) return 'missing';
      return scheduleRunAgentAuthor(activity) === undefined
        ? 'person'
        : 'agent';
    };
    const metadata = (): ReturnType<typeof readPipelineLocalMetadata> =>
      readPipelineLocalMetadata({
        type: 'stored',
        source: 'user',
        value: pipelineId,
      });
    const storedRevision = (): number | undefined =>
      getStoredPipelineBySource('user', pipelineId).data?.info.revision;
    const approved = (): boolean =>
      metadata().personApprovedDigest?.revision === storedRevision();
    const lastActor = (): string | undefined =>
      metadata().workflowProvenance?.events.at(-1)?.actor.kind;
    const { savePipelineEditorSnapshot } =
      await import('../../pipeline-editor/editor-save');
    const { noteWorkflowAssistantInput } =
      await import('../../pipeline-editor/turn-initiator');
    const { createPipelineEditorToolRuntime } =
      await import('../../pipeline-editor/runtime');
    const assistantSave = async (personTurn: boolean): Promise<boolean> =>
      (
        await savePipelineEditorSnapshot(
          {
            id: `golden-assistant-draft-${String(personTurn)}`,
            target: {
              persistedId: pipelineId,
              source: 'user',
              revision: storedRevision() ?? 0,
            },
            pipeline: parsePipelineText(SCHEDULED_YAML),
          },
          assistantChat,
          personTurn,
        )
      ).ok;
    // The root message of the turn the assistant chat has running.
    let runningTurn = 'golden-automation-message';
    const assistantTools = createPipelineEditorToolRuntime(
      { getMainWindow: () => null, readTurnUserMessageId: () => runningTurn },
      { ...assistantChat, providerType: 'claude' },
    );
    const createdIds: string[] = [];
    let stoppedPipelineId = '';
    try {
      // An agent wrote a schedule of the workflow.
      const agentCreated = await getAutomationsService().create(
        { ...scheduleInput, executionContext: 'personal' },
        { agentAuthor: agent },
      );
      const agentScheduleId = agentCreated.ok
        ? (agentCreated.activity?.id ?? '')
        : '';
      createdIds.push(agentScheduleId);
      const agentWrote = await runsAs(agentScheduleId);
      // A turn nobody started from the assistant's composer: it can't save
      // the workflow or write a schedule, so nothing changes or is approved.
      noteWorkflowAssistantInput(assistantChat.chatId, runningTurn, false);
      const revisionBefore = storedRevision();
      const unattendedSaved = await assistantSave(false);
      const afterUnattendedSave = await runsAs(agentScheduleId);
      const unattendedWroteNothing = storedRevision() === revisionBefore;
      const unattendedCreate = await assistantTools.dispatchAutomationAction({
        type: 'automation.create',
        input: scheduleInput,
      });
      // The person's own turn: the save is theirs and approves, and a
      // schedule it writes carries no agent author.
      runningTurn = 'golden-person-message';
      noteWorkflowAssistantInput(assistantChat.chatId, runningTurn, true);
      const personSaved = await assistantSave(true);
      const afterPersonSave = await runsAs(agentScheduleId);
      const personApproved = approved();
      const personSaveActor = lastActor();
      const before = new Set(
        (await getAutomationsService().allActivities()).map(({ id }) => id),
      );
      const personCreate = await assistantTools.dispatchAutomationAction({
        type: 'automation.create',
        input: scheduleInput,
      });
      const personSchedule = (
        await getAutomationsService().allActivities()
      ).find((activity) => !before.has(activity.id));
      // The workflow's history records the schedule it gained.
      const personCreateActor = lastActor();
      if (personSchedule) createdIds.push(personSchedule.id);
      // The person's rename through the assistant keeps another agent's
      // author, as their own Trigger tab edit does.
      const agentRename = await assistantTools.dispatchAutomationAction({
        type: 'automation.update',
        id: agentScheduleId,
        patch: { name: 'Golden agent schedule renamed' },
      });
      const agentRenamedAuthor = (await findSchedule(agentScheduleId))
        ?.agentAuthor;
      // Another agent's converted chat schedule: the person's rename keeps
      // its workflow, and the grant bound to it, as their Trigger tab does.
      const { createAutomationForAgent } =
        await import('../../automations/chat-automation-save');
      const convertedCreated = await createAutomationForAgent(
        {
          name: 'Golden agent chat',
          schedule: {
            kind: 'cron',
            expression: '0 9 * * 1-5',
            timezone: 'local',
          },
          action: {
            type: 'worktree_prompt',
            workspaceId: GOLDEN_WORKSPACE_ID,
            prompt: 'Summarize new issues',
          },
          enabled: false,
        },
        { agentAuthor: agent },
      );
      const convertedId = convertedCreated.ok
        ? (convertedCreated.activity?.id ?? '')
        : '';
      createdIds.push(convertedId);
      const convertedActivity = await findSchedule(convertedId);
      const convertedWorkflowId =
        (convertedActivity === undefined
          ? undefined
          : scheduledUserPipelineId(convertedActivity)) ?? '';
      const convertedRevision = (): number | undefined =>
        getStoredPipelineBySource('user', convertedWorkflowId).data?.info
          .revision;
      const convertedGrant = (): unknown =>
        readPipelineLocalMetadata({
          type: 'stored',
          source: 'user',
          value: convertedWorkflowId,
        }).nativeGrant;
      const convertedBefore = {
        revision: convertedRevision(),
        grant: convertedGrant(),
      };
      const convertedRename = await assistantTools.dispatchAutomationAction({
        type: 'automation.update',
        id: convertedId,
        patch: { name: 'Golden agent chat renamed' },
      });
      const convertedAfter = {
        revision: convertedRevision(),
        grant: convertedGrant(),
      };
      // A schedule an earlier assistant turn wrote, stopped by a person's
      // save that dropped Manual: the rename clears its author, so it would
      // run as Workflow, whose trigger doesn't declare its input.
      stoppedPipelineId = await savedId();
      const stoppedCreated = await getAutomationsService().create(
        {
          ...scheduleInput,
          action: { ...scheduleInput.action, pipelineId: stoppedPipelineId },
          executionContext: 'personal',
        },
        { agentAuthor: assistantAuthor },
      );
      const stoppedId = stoppedCreated.ok
        ? (stoppedCreated.activity?.id ?? '')
        : '';
      createdIds.push(stoppedId);
      const workflowOnly = parsePipelineText(
        SCHEDULED_YAML.replace(
          [
            '  on:',
            '    dispatch:',
            '      inputs:',
            '        topic:',
            '          type: string',
          ].join('\n'),
          ['  on:', '    workflow: {}'].join('\n'),
        ),
      );
      const dropManual = async (
        confirm: string[] = [],
      ): Promise<IPCResultWithOutcome<PipelineInfo>> =>
        (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
          id: stoppedPipelineId,
          name: workflowOnly.name,
          description: '',
          icon: '',
          content: workflowOnly,
          ...(confirm.length ? { confirmAgentSchedulesStop: confirm } : {}),
        })) as IPCResultWithOutcome<PipelineInfo>;
      const firstDrop = await dropManual();
      const dropped =
        firstDrop.success ||
        (await dropManual(firstDrop.stoppingScheduleIds ?? [])).success;
      const nameBeforeRename = (await findSchedule(stoppedId))?.name;
      const renameRefusal = await assistantTools.dispatchAutomationAction({
        type: 'automation.update',
        id: stoppedId,
        patch: { name: 'Golden renamed' },
      });
      const stoppedAfter = await findSchedule(stoppedId);
      // A schedule an earlier assistant turn wrote runs as the person's.
      const legacy = await getAutomationsService().create(
        { ...scheduleInput, executionContext: 'personal' },
        { agentAuthor: assistantAuthor },
      );
      const legacyId = legacy.ok ? (legacy.activity?.id ?? '') : '';
      createdIds.push(legacyId);
      const legacyRunsAs = await runsAs(legacyId);
      // So does a workflow one wrote: the schedule list shows no agent.
      const legacyRevision = storedRevision();
      if (legacyRevision === undefined)
        throw new Error('Expected a saved workflow revision');
      expect(
        setUserPipelineAgentAuthorIfCurrent(pipelineId, assistantAuthor, {
          revision: legacyRevision,
        }),
      ).toBe('written');
      const listed = (
        (await invokeIpc(IPC_CHANNELS.automationsList)) as {
          activities?: ScheduledActivity[];
        }
      ).activities?.find((activity) => activity.id === personSchedule?.id);
      expect({
        agentWrote,
        unattendedSaved,
        afterUnattendedSave,
        unattendedWroteNothing,
        unattendedCreate: unattendedCreate.ok
          ? 'created'
          : unattendedCreate.error?.code,
        personSaved,
        afterPersonSave,
        personApproved,
        personSaveActor,
        personCreated: personCreate.ok,
        personScheduleAuthor: personSchedule?.agentAuthor,
        personCreateActor,
        legacyRunsAs,
        legacyWorkflowNotice: noticeOf(listed?.workflowSchedule),
        agentRenamed: agentRename.ok,
        agentRenamedAuthor,
        convertedWorkflow: convertedWorkflowId !== '',
        convertedRenamed: convertedRename.ok,
        convertedKept:
          JSON.stringify(convertedAfter) === JSON.stringify(convertedBefore),
        convertedAuthor: (await findSchedule(convertedId))?.agentAuthor,
        dropped,
        renameRefused: renameRefusal.ok
          ? 'renamed'
          : /topic/.test(renameRefusal.error?.message ?? ''),
        stoppedKeptAuthor: stoppedAfter?.agentAuthor,
        stoppedKeptName: stoppedAfter?.name === nameBeforeRename,
      }).toEqual({
        agentWrote: 'agent',
        unattendedSaved: false,
        afterUnattendedSave: 'agent',
        unattendedWroteNothing: true,
        unattendedCreate: 'authorization_conflict',
        personSaved: true,
        afterPersonSave: 'person',
        personApproved: true,
        personSaveActor: 'workflow_assistant',
        personCreated: true,
        personScheduleAuthor: undefined,
        personCreateActor: 'workflow_assistant',
        legacyRunsAs: 'person',
        legacyWorkflowNotice: 'false/-/none',
        agentRenamed: true,
        agentRenamedAuthor: agent,
        convertedWorkflow: true,
        convertedRenamed: true,
        convertedKept: true,
        convertedAuthor: agent,
        dropped: true,
        renameRefused: true,
        stoppedKeptAuthor: assistantAuthor,
        stoppedKeptName: true,
      });
    } finally {
      for (const id of createdIds)
        if (id) await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
      for (const id of [pipelineId, stoppedPipelineId])
        if (id && getStoredPipeline(id).success) deleteStoredPipeline(id);
    }
  });

  it("says an agent's schedule on a person's workflow is the agent's until the person saves it", async () => {
    // CAN-8149: the person made the workflow; an agent added a schedule.
    const pipelineId = await savedId();
    const author = {
      chat: {
        projectId: 'golden-agent-project',
        worktreeId: 'golden-agent-worktree',
        chatId: 'golden-agent-chat',
      },
      recordedAt: new Date().toISOString(),
    };
    let scheduleId = '';
    const notice = async (): Promise<string> =>
      noticeOf(
        (
          (
            (await invokeIpc(IPC_CHANNELS.automationsList)) as {
              activities?: ScheduledActivity[];
            }
          ).activities ?? []
        ).find((activity) => activity.id === scheduleId)?.workflowSchedule,
      );
    const personSave = async (
      extra: { expectedRevision?: number } = {},
    ): Promise<boolean> => {
      const stored = getStoredPipelineBySource('user', pipelineId);
      const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
        id: pipelineId,
        name: 'Golden workflow page',
        description: '',
        icon: '',
        content: stored.data?.content,
        ...extra,
      })) as IPCResult<PipelineInfo>;
      return saved.success;
    };
    try {
      const created = await getAutomationsService().create(
        {
          name: 'Golden agent schedule',
          schedule: {
            kind: 'cron',
            expression: '0 9 * * 1-5',
            timezone: 'local',
          },
          action: {
            type: 'worktree_pipeline',
            target: { kind: 'global' },
            pipelineId,
            pipelineSource: 'user',
            pipelineName: 'Golden workflow page',
            inputs: { topic: 'agent' },
          },
          enabled: false,
          executionContext: 'personal',
        },
        { agentAuthor: author },
      );
      scheduleId = created.ok ? (created.activity?.id ?? '') : '';
      const agentScheduled = await notice();
      // A save refused as stale writes nothing and takes nothing over.
      const staleSaved = await personSave({ expectedRevision: 0 });
      const afterStale = await notice();
      const saved = await personSave();
      const afterSave = await notice();
      expect({
        agentScheduled,
        staleSaved,
        afterStale,
        saved,
        afterSave,
      }).toEqual({
        agentScheduled: 'true/schedule/schedule',
        staleSaved: false,
        afterStale: 'true/schedule/schedule',
        saved: true,
        afterSave: 'false/-/none',
      });
      // A host older than CAN-8149 sends only the boolean: the notice keeps
      // the workflow wording it showed before.
      expect(noticeOf({ pipelineId, owner: false, agentOrigin: true })).toBe(
        'true/-/workflow',
      );
    } finally {
      if (scheduleId)
        await invokeIpc(IPC_CHANNELS.automationsDelete, { id: scheduleId });
      if (getStoredPipeline(pipelineId).success)
        deleteStoredPipeline(pipelineId);
    }
  });

  it("keeps a save served over Remote Control the agent's while App Advisor's save is pending", async () => {
    const pipelineId = await savedId();
    const author = {
      chat: {
        projectId: 'golden-agent-project',
        worktreeId: 'golden-agent-worktree',
        chatId: 'golden-agent-chat',
      },
      recordedAt: '2026-11-09T00:00:00.000Z',
    };
    let scheduleId = '';
    const runsAs = async (): Promise<string> => {
      const activity = (await getAutomationsService().allActivities()).find(
        (candidate) => candidate.id === scheduleId,
      );
      if (activity === undefined) return 'missing';
      return scheduleRunAgentAuthor(activity) === undefined
        ? 'person'
        : 'agent';
    };
    const events = (): string[] =>
      (
        readPipelineLocalMetadata({
          type: 'stored',
          source: 'user',
          value: pipelineId,
        }).workflowProvenance?.events ?? []
      ).map(({ actor, via }) => `${actor.kind}/${via}`);
    // One save of the workflow from a sender, and the runs and provenance
    // events it left.
    const save = async (
      senderId: number,
      extra: { agentRequestedSave?: true } = {},
    ): Promise<{ saved: boolean; runsAs: string; events: string[] }> => {
      const before = events().length;
      const stored = getStoredPipelineBySource('user', pipelineId);
      const saved = (await invokeIpcFromSender(
        senderId,
        PIPELINE_CHANNELS.SAVE,
        {
          id: pipelineId,
          name: 'Golden workflow page',
          description: '',
          icon: '',
          content: stored.data?.content,
          ...extra,
        },
      )) as IPCResult<PipelineInfo>;
      return {
        saved: saved.success,
        runsAs: await runsAs(),
        events: events().slice(before),
      };
    };
    const LOCAL = 1;
    const { noteAgentRequestedEditorSave, endAgentRequestedEditorSave } =
      await import('../../pipelines/agent-editor-save');
    try {
      const savedRevision = getStoredPipelineBySource('user', pipelineId).data
        ?.info.revision;
      if (savedRevision === undefined)
        throw new Error('Expected a saved workflow revision');
      expect(
        setUserPipelineAgentAuthorIfCurrent(pipelineId, author, {
          revision: savedRevision,
        }),
      ).toBe('written');
      const created = await getAutomationsService().create(
        {
          name: 'Golden schedule',
          schedule: {
            kind: 'cron',
            expression: '0 9 * * 1-5',
            timezone: 'local',
          },
          action: {
            type: 'worktree_pipeline',
            target: { kind: 'global' },
            pipelineId,
            pipelineSource: 'user',
            pipelineName: 'Golden workflow page',
            inputs: { topic: 'agent' },
          },
          enabled: false,
          executionContext: 'personal',
        },
        { agentAuthor: author },
      );
      scheduleId = created.ok ? (created.activity?.id ?? '') : '';
      // With no agent save pending, a controller's save is the person's.
      const remoteIdle = await save(REMOTE_CONTROL_SENDER);
      // App Advisor driven from a controller presses Save there: the
      // controller's editor marks it, and its bridge replays it here.
      noteAgentRequestedEditorSave();
      const remoteMarked = await save(REMOTE_CONTROL_SENDER, {
        agentRequestedSave: true,
      });
      // This computer's own unmarked save stays the person's meanwhile.
      const localUnmarked = await save(LOCAL);
      // A controller build that never sends the mark still saves as the
      // agent while the request is pending.
      const remoteUnmarked = await save(REMOTE_CONTROL_SENDER);
      // Neither controller save ended the request: the editor save this
      // computer ran for it is still the agent's.
      const localMarked = await save(LOCAL, { agentRequestedSave: true });
      // That save ended it: the next controller save is the person's again.
      const remoteAfter = await save(REMOTE_CONTROL_SENDER);
      expect({
        remoteIdle,
        remoteMarked,
        localUnmarked,
        remoteUnmarked,
        localMarked,
        remoteAfter,
      }).toEqual({
        remoteIdle: {
          saved: true,
          runsAs: 'person',
          events: ['person/remote_control'],
        },
        remoteMarked: { saved: true, runsAs: 'agent', events: [] },
        localUnmarked: {
          saved: true,
          runsAs: 'person',
          events: ['person/desktop'],
        },
        remoteUnmarked: { saved: true, runsAs: 'agent', events: [] },
        localMarked: { saved: true, runsAs: 'agent', events: [] },
        remoteAfter: {
          saved: true,
          runsAs: 'person',
          events: ['person/remote_control'],
        },
      });
    } finally {
      endAgentRequestedEditorSave();
      if (scheduleId)
        await invokeIpc(IPC_CHANNELS.automationsDelete, { id: scheduleId });
      if (getStoredPipeline(pipelineId).success)
        deleteStoredPipeline(pipelineId);
    }
  });

  it('deletes a whole workflow page in one request from any of its schedules', async () => {
    const pipelineId = await savedId();
    try {
      const owner = createdId(
        await invokeIpc(
          IPC_CHANNELS.automationsCreate,
          schedule(pipelineId, { topic: 'first' }),
        ),
      );
      setUserPipelineOwnerAutomation(pipelineId, owner);
      const second = createdId(
        await invokeIpc(
          IPC_CHANNELS.automationsCreate,
          schedule(pipelineId, { topic: 'second' }),
        ),
      );
      const deleted = (await invokeIpc(IPC_CHANNELS.automationsDelete, {
        id: second,
        workflow: true,
      })) as { ok?: unknown };
      const listed = (await invokeIpc(IPC_CHANNELS.automationsList)) as {
        activities?: readonly { id: string }[];
      };
      expect({
        created: [owner, second].every(Boolean),
        deleted: deleted.ok,
        schedulesLeft: (listed.activities ?? []).filter(
          (activity) => activity.id === owner || activity.id === second,
        ).length,
        pipelineKept: getStoredPipeline(pipelineId).success,
      }).toEqual({
        created: true,
        deleted: true,
        schedulesLeft: 0,
        pipelineKept: false,
      });
    } finally {
      if (pipelineId && getStoredPipeline(pipelineId).success)
        deleteStoredPipeline(pipelineId);
    }
  });

  it('folds an installed workflow into its automation: one row on install, update and restart, deleted with it (CAN-7285)', async () => {
    const pipelineId = await savedId();
    const sharedId = await savedId();
    const ownerOf = (id: string): string | null =>
      readPipelineLocalMetadata({ type: 'stored', source: 'user', value: id })
        .ownerAutomationId ?? null;
    // The install modal saves the bundled pipeline, then creates the
    // automation that records it.
    const install = (
      id: string,
      contentHash: string,
    ): Record<string, unknown> => ({
      ...schedule(id, { topic: 'installed' }),
      installedFrom: {
        remoteId: 'golden-installed-share',
        contentHash,
        sourceKind: 'curated',
        installedAt: '2026-11-18T00:00:00.000Z',
        bundledPipelineLocalId: id,
        bundledPipelineContentHash: 'b'.repeat(64),
      },
    });
    try {
      const installed = createdId(
        await invokeIpc(
          IPC_CHANNELS.automationsCreate,
          install(pipelineId, 'c'.repeat(64)),
        ),
      );
      const ownedOnInstall = ownerOf(pipelineId) === installed;
      const pageOnInstall = await workflowPage(pipelineId);
      // Applying the share's next revision keeps the one row.
      const updated = (await invokeIpc(IPC_CHANNELS.automationsUpdate, {
        id: installed,
        ...install(pipelineId, 'd'.repeat(64)),
      })) as { ok?: unknown };
      const ownedAfterUpdate = ownerOf(pipelineId) === installed;
      // A copy installed before the marker was recorded folds on restart,
      // in the mutation queue ahead of the next write.
      setUserPipelineOwnerAutomation(pipelineId, null);
      const service = getAutomationsService();
      await service.start();
      service.stop();
      // A pipeline another record already runs stays its own workflow.
      const other = createdId(
        await invokeIpc(
          IPC_CHANNELS.automationsCreate,
          schedule(sharedId, { topic: 'first' }),
        ),
      );
      const ownedAfterRestart = ownerOf(pipelineId) === installed;
      const sharedInstall = createdId(
        await invokeIpc(
          IPC_CHANNELS.automationsCreate,
          install(sharedId, 'e'.repeat(64)),
        ),
      );
      const sharedOwner = ownerOf(sharedId);
      const removed = (await invokeIpc(IPC_CHANNELS.automationsDelete, {
        id: installed,
      })) as { ok?: unknown };
      for (const id of [other, sharedInstall])
        await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
      expect({
        created: [installed, other, sharedInstall].every(Boolean),
        ownedOnInstall,
        pageOnInstall: pageOnInstall !== null,
        updated: updated.ok,
        ownedAfterUpdate,
        ownedAfterRestart,
        sharedOwner,
        removed: removed.ok,
        pipelineKept: getStoredPipeline(pipelineId).success,
      }).toEqual({
        created: true,
        ownedOnInstall: true,
        pageOnInstall: true,
        updated: true,
        ownedAfterUpdate: true,
        ownedAfterRestart: true,
        sharedOwner: null,
        removed: true,
        pipelineKept: false,
      });
    } finally {
      for (const id of [pipelineId, sharedId])
        if (id && getStoredPipeline(id).success) deleteStoredPipeline(id);
    }
  });

  // One page for every user workflow (Hassan Ali, 2026-11-24): a converted
  // caller and one made as a workflow both count.
  it('counts every user workflow that calls a pipeline through run-pipeline', async () => {
    const saveYaml = async (yaml: string): Promise<string> => {
      const content = parsePipelineText(yaml);
      const result = await invokeIpc(PIPELINE_CHANNELS.SAVE, {
        name: content.name,
        description: '',
        icon: '',
        content,
      });
      return typeof result === 'object' &&
        result !== null &&
        'data' in result &&
        typeof result.data === 'object' &&
        result.data !== null &&
        'id' in result.data &&
        typeof result.data.id === 'string'
        ? result.data.id
        : '';
    };
    const callerYaml = (name: string, childId: string): string =>
      [
        'pipeline:',
        `  name: ${name}`,
        '  scope: global',
        '  on: dispatch',
        '  env:',
        `    CHILD: ${childId}`,
        '  jobs:',
        '    run:',
        '      steps:',
        '        - uses: builtin/run-pipeline',
        '          with:',
        '            pipeline: ${{ env.CHILD }}',
        '',
      ].join('\n');
    const childId = await savedId();
    const pageId = await saveYaml(callerYaml('Golden caller page', childId));
    const plainId = await saveYaml(callerYaml('Golden plain caller', childId));
    try {
      const owner = createdId(
        await invokeIpc(
          IPC_CHANNELS.automationsCreate,
          schedule(pageId, { topic: 'first' }),
        ),
      );
      setUserPipelineOwnerAutomation(pageId, owner);
      const listed = (await invokeIpc(PIPELINE_CHANNELS.LIST)) as IPCResult<
        PipelineInfo[]
      >;
      const rows = listed.success ? (listed.data ?? []) : [];
      const callers = (id: string): number | null =>
        rows.find((row) => row.id === id)?.workflowCallers ?? null;
      expect({
        saved: [childId, pageId, plainId, owner].every(Boolean),
        child: callers(childId),
        page: callers(pageId),
        plain: callers(plainId),
      }).toEqual({ saved: true, child: 2, page: null, plain: null });
    } finally {
      for (const id of [childId, pageId, plainId])
        if (id && getStoredPipeline(id).success) deleteStoredPipeline(id);
    }
  });

  it('checks a schedule that names no source, as the scheduler runs it (CAN-5782 phase 05)', async () => {
    const yaml = (on: string[]): string =>
      [
        'pipeline:',
        '  name: Golden sourceless',
        '  scope: global',
        '  on:',
        ...on,
        '  jobs:',
        '    run:',
        '      steps:',
        '        - run: echo scheduled',
        '',
      ].join('\n');
    const first = parsePipelineText(
      yaml([
        '    dispatch:',
        '      inputs:',
        '        topic:',
        '          type: string',
      ]),
    );
    const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: first.name,
      description: '',
      icon: '',
      content: first,
    })) as IPCResult<PipelineInfo>;
    const id = saved.data?.id ?? '';
    let scheduleId = '';
    try {
      const created = await invokeIpc(IPC_CHANNELS.automationsCreate, {
        ...schedule(id, { topic: 'news' }),
        enabled: true,
        action: {
          type: 'worktree_pipeline',
          target: { kind: 'global' },
          pipelineId: id,
          pipelineName: 'Golden sourceless',
          inputs: { topic: 'news' },
        },
      });
      scheduleId = createdId(created);
      expect(scheduleId).not.toBe('');
      const next = parsePipelineText(yaml(['    workflow: {}']));
      const stored = getStoredPipelineBySource('user', id);
      expect(
        await invokeIpc(PIPELINE_CHANNELS.SAVE, {
          id,
          expectedRevision: stored.data?.info.revision ?? 0,
          name: next.name,
          description: '',
          icon: '',
          content: next,
        }),
      ).toMatchObject({ success: false, scheduleRefusal: 'blocked' });
    } finally {
      if (scheduleId)
        await invokeIpc(IPC_CHANNELS.automationsDelete, { id: scheduleId });
      if (id && getStoredPipelineBySource('user', id).success)
        deleteStoredPipeline(id);
    }
  });

  it('refuses a save that would break or stop its enabled schedules (CAN-5782 phase 05)', async () => {
    const yamlWith = (on: string[]): string =>
      [
        'pipeline:',
        '  name: Golden save guard',
        '  scope: global',
        '  on:',
        ...on,
        '  jobs:',
        '    run:',
        '      steps:',
        '        - run: echo scheduled',
        '',
      ].join('\n');
    const BOTH = yamlWith([
      '    dispatch:',
      '      inputs:',
      '        topic:',
      '          type: string',
      '    workflow: {}',
    ]);
    const content = parsePipelineText(BOTH);
    const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: content.name,
      description: '',
      icon: '',
      content,
    })) as IPCResult<PipelineInfo>;
    const id = saved.data?.id ?? '';
    const created: string[] = [];
    const resave = (
      yaml: string,
      extra: Record<string, unknown> = {},
    ): Promise<
      IPCResult<PipelineInfo> & {
        scheduleRefusal?: string;
        stoppingScheduleIds?: string[];
      }
    > => {
      const next = parsePipelineText(yaml);
      const stored = getStoredPipelineBySource('user', id);
      return invokeIpc(PIPELINE_CHANNELS.SAVE, {
        id,
        expectedRevision: stored.data?.info.revision ?? 0,
        name: next.name,
        description: '',
        icon: '',
        content: next,
        ...extra,
      }) as Promise<IPCResult<PipelineInfo> & { scheduleRefusal?: string }>;
    };
    try {
      const person = await invokeIpc(IPC_CHANNELS.automationsCreate, {
        ...schedule(id, { topic: 'news' }),
        enabled: true,
      });
      created.push(createdId(person));
      expect(createdId(person)).not.toBe('');
      // Dropping Manual leaves its saved input undeclared under Workflow.
      const dropped = await resave(yamlWith(['    workflow: {}']));
      expect(dropped).toMatchObject({
        success: false,
        scheduleRefusal: 'blocked',
      });
      expect(dropped.error).toContain('“Golden schedule”');
      // With the schedule's edited inputs, which the page writes right after
      // the pipeline, the same trigger change saves.
      expect(
        await resave(yamlWith(['    workflow: {}']), {
          pendingScheduleInputs: { [createdId(person)]: {} },
        }),
      ).toMatchObject({ success: true });
      expect(await resave(BOTH)).toMatchObject({ success: true });
      // Leaving neither Manual nor Workflow is refused too.
      expect(await resave(yamlWith(['    plan_ready: {}']))).toMatchObject({
        success: false,
        scheduleRefusal: 'blocked',
      });
      // The stored definition is unchanged, and an unrelated edit saves.
      expect(
        getTriggerTypes(getStoredPipelineBySource('user', id).data?.content.on),
      ).toEqual(['dispatch', 'workflow']);
      expect(await resave(BOTH)).toMatchObject({ success: true });
      // An agent's enabled schedule would stop without Manual: the person
      // is asked first, and their confirmation saves.
      const agent = await getAutomationsService().create(
        {
          name: 'Golden agent schedule',
          schedule: {
            kind: 'cron',
            expression: '0 9 * * 1-5',
            timezone: 'local',
          },
          action: {
            type: 'worktree_pipeline',
            target: { kind: 'global' },
            pipelineId: id,
            pipelineSource: 'user',
            pipelineName: 'Golden save guard',
            inputs: { topic: 'news' },
          },
          enabled: true,
          executionContext: 'personal',
        },
        {
          agentAuthor: {
            chat: {
              projectId: 'golden-agent-project',
              worktreeId: 'golden-agent-worktree',
              chatId: 'golden-agent-chat',
            },
            recordedAt: '2026-11-09T00:00:00.000Z',
          },
        },
      );
      created.push(createdId(agent));
      expect(createdId(agent)).not.toBe('');
      // The agent's schedule stops without Manual, so its input, which only
      // Manual declares, isn't checked against Workflow: the person is
      // asked, not blocked.
      expect(
        await resave(yamlWith(['    workflow: {}']), {
          pendingScheduleInputs: { [createdId(person)]: {} },
        }),
      ).toMatchObject({
        success: false,
        scheduleRefusal: 'needs_confirmation',
        stoppingScheduleIds: [createdId(agent)],
      });
      const WORKFLOW_ONLY = yamlWith([
        '    workflow:',
        '      inputs:',
        '        topic:',
        '          type: string',
      ]);
      expect(await resave(WORKFLOW_ONLY)).toMatchObject({
        success: false,
        scheduleRefusal: 'needs_confirmation',
        stoppingScheduleIds: [createdId(agent)],
      });
      // A confirmation that names other schedules than would stop asks again.
      expect(
        await resave(WORKFLOW_ONLY, { confirmAgentSchedulesStop: ['other'] }),
      ).toMatchObject({
        success: false,
        scheduleRefusal: 'needs_confirmation',
      });
      expect(
        await resave(WORKFLOW_ONLY, {
          confirmAgentSchedulesStop: [createdId(agent)],
        }),
      ).toMatchObject({ success: true });
      // CAN-8150: the lists show what the fires do. The agent's schedule
      // stops, by the rule its fires apply, with its switch left on and no
      // next run time; the person's runs on as Workflow.
      const stopsOf = async (): Promise<string> => {
        const { activities = [] } = (await invokeIpc(
          IPC_CHANNELS.automationsList,
        )) as { activities?: ScheduledActivity[] };
        return [createdId(agent), createdId(person)]
          .map((scheduleId) => {
            const activity = activities.find(({ id: a }) => a === scheduleId);
            if (activity === undefined) return 'missing';
            const stop = workflowScheduleStop(activity);
            return [
              String(activity.enabled),
              activity.workflowSchedule?.triggerStop ?? '-',
              stop === undefined
                ? 'running'
                : WORKFLOW_SCHEDULE_STOP_TEXT[stop].attention,
              workflowScheduleNextRun(activity, new Date()) === null
                ? 'no next run'
                : 'next run',
            ].join('/');
          })
          .join(' | ');
      };
      expect(await stopsOf()).toBe(
        'true/manual_missing/Stopped: needs a Manual trigger/no next run | true/-/running/next run',
      );
      // Its Run now is skipped with the same rule, in Manual's own words.
      expect(
        await getAutomationsService().runNow({ id: createdId(agent) }),
      ).toMatchObject({
        ok: false,
        error:
          "This workflow has no Manual trigger, which an agent's schedules and runs need.",
      });
      // The person switches it off: it reads as off, not stopped.
      expect(
        await invokeIpc(IPC_CHANNELS.automationsUpdate, {
          id: createdId(agent),
          enabled: false,
        }),
      ).toMatchObject({ ok: true });
      expect(await stopsOf()).toBe(
        'false/manual_missing/running/no next run | true/-/running/next run',
      );
      // Turning it back on while Manual is gone is refused, so it can't
      // read as on and running.
      expect(
        await invokeIpc(IPC_CHANNELS.automationsUpdate, {
          id: createdId(agent),
          enabled: true,
        }),
      ).toMatchObject({
        ok: false,
        error:
          "This workflow has no Manual trigger, which an agent's schedules and runs need.",
      });
      // With Manual back, it can be switched on and runs again.
      expect(await resave(BOTH)).toMatchObject({ success: true });
      expect(
        await invokeIpc(IPC_CHANNELS.automationsUpdate, {
          id: createdId(agent),
          enabled: true,
        }),
      ).toMatchObject({ ok: true });
      expect(await stopsOf()).toBe(
        'true/-/running/next run | true/-/running/next run',
      );
      // Removing Manual again stops it again, and restoring Manual alone
      // brings it back with its switch untouched.
      expect(
        await resave(WORKFLOW_ONLY, {
          confirmAgentSchedulesStop: [createdId(agent)],
        }),
      ).toMatchObject({ success: true });
      expect(await stopsOf()).toBe(
        'true/manual_missing/Stopped: needs a Manual trigger/no next run | true/-/running/next run',
      );
      expect(await resave(BOTH)).toMatchObject({ success: true });
      expect(await stopsOf()).toBe(
        'true/-/running/next run | true/-/running/next run',
      );
    } finally {
      for (const activity of created)
        if (activity)
          await invokeIpc(IPC_CHANNELS.automationsDelete, { id: activity });
      if (id && getStoredPipelineBySource('user', id).success)
        deleteStoredPipeline(id);
    }
  });

  it('refuses a grouped Bot entry step while a schedule runs it in a custom Bot (CAN-7401)', async () => {
    const CUSTOM_BOT = 'bot_01jzzzzzzzzzzzzzzzzzzzzzzz';
    const yamlWith = (group: string[]): string =>
      [
        'pipeline:',
        '  name: Golden Bot group guard',
        '  scope: global',
        '  on:',
        '    dispatch:',
        '      inputs:',
        '        bot_id:',
        '          type: string',
        '  jobs:',
        '    run:',
        '      steps:',
        '        - id: entry',
        '          uses: builtin/create-bot-entry',
        '          with:',
        '            bot_id: ${{ inputs.bot_id }}',
        '            title: Daily review',
        ...group,
        '',
      ].join('\n');
    const UNGROUPED = yamlWith([]);
    const GROUPED = yamlWith(['            group: Daily']);
    const content = parsePipelineText(UNGROUPED);
    const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: content.name,
      description: '',
      icon: '',
      content,
    })) as IPCResult<PipelineInfo>;
    const id = saved.data?.id ?? '';
    let scheduleId = '';
    const resave = (
      yaml: string,
      extra: Record<string, unknown> = {},
    ): Promise<IPCResult<PipelineInfo> & { scheduleRefusal?: string }> => {
      const next = parsePipelineText(yaml);
      const stored = getStoredPipelineBySource('user', id);
      return invokeIpc(PIPELINE_CHANNELS.SAVE, {
        id,
        expectedRevision: stored.data?.info.revision ?? 0,
        name: next.name,
        description: '',
        icon: '',
        content: next,
        ...extra,
      }) as Promise<IPCResult<PipelineInfo> & { scheduleRefusal?: string }>;
    };
    const grouped = (): boolean =>
      JSON.stringify(
        getStoredPipelineBySource('user', id).data?.content.jobs,
      ).includes('"group"');
    try {
      scheduleId = createdId(
        await invokeIpc(IPC_CHANNELS.automationsCreate, {
          ...schedule(id, { bot_id: CUSTOM_BOT }),
          enabled: true,
        }),
      );
      expect(scheduleId).not.toBe('');
      // A save that leaves the schedule alone (a Raw YAML edit) and adds a
      // sidebar group to the step that runs in its custom Bot is refused.
      const refused = await resave(GROUPED);
      expect(refused).toMatchObject({
        success: false,
        scheduleRefusal: 'blocked',
      });
      expect(refused.error).toContain('“Golden schedule”');
      expect(refused.error).toContain('sidebar group');
      expect(grouped()).toBe(false);
      // The page's edited inputs, written right after the save, put it on
      // the default Bot: the same change saves.
      expect(
        await resave(GROUPED, {
          pendingScheduleInputs: { [scheduleId]: { bot_id: 'app_advisor' } },
        }),
      ).toMatchObject({ success: true });
      expect(grouped()).toBe(true);
      expect(
        await invokeIpc(IPC_CHANNELS.automationsUpdate, {
          id: scheduleId,
          action: schedule(id, { bot_id: 'app_advisor' }).action,
        }),
      ).toMatchObject({ ok: true });
      // The schedule can't move back to a custom Bot while the step groups.
      const moved = (await invokeIpc(IPC_CHANNELS.automationsUpdate, {
        id: scheduleId,
        action: schedule(id, { bot_id: CUSTOM_BOT }).action,
      })) as { ok?: unknown; error?: unknown };
      expect(moved.ok).toBe(false);
      expect(String(moved.error)).toContain('sidebar group');
      // On the default Bot, a later save of the grouped step goes through.
      expect(await resave(GROUPED)).toMatchObject({ success: true });
    } finally {
      if (scheduleId)
        await invokeIpc(IPC_CHANNELS.automationsDelete, { id: scheduleId });
      if (id && getStoredPipelineBySource('user', id).success)
        deleteStoredPipeline(id);
    }
  });

  it('schedules a workflow-only pipeline a person approved, and keeps agents on dispatch (CAN-5782)', async () => {
    // CAN-8876: this case covers the Bots-off path, which stays reachable
    // when someone switches Bots off; Bots-on schedule asks have their own
    // cases.
    mockBotsExperiment = false;
    const workflowYaml = (on: string[]): string =>
      [
        'pipeline:',
        '  name: Golden workflow only',
        '  scope: global',
        '  on:',
        ...on,
        '  jobs:',
        '    run:',
        '      steps:',
        '        - run: echo scheduled',
        '',
      ].join('\n');
    const WORKFLOW_ONLY = workflowYaml([
      '    workflow:',
      '      inputs:',
      '        topic:',
      '          type: string',
      '          required: true',
    ]);
    const PLAN_ONLY = workflowYaml(['    plan_ready: {}']);
    const save = async (yaml: string): Promise<string> => {
      const content = parsePipelineText(yaml);
      const result = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
        name: content.name,
        description: '',
        icon: '',
        content,
      })) as IPCResult<PipelineInfo>;
      return result.data?.id ?? '';
    };
    const author = {
      chat: {
        projectId: 'golden-agent-project',
        worktreeId: 'golden-agent-worktree',
        chatId: 'golden-agent-chat',
      },
      recordedAt: '2026-11-09T00:00:00.000Z',
    };
    const errorOf = (response: unknown): unknown =>
      typeof response === 'object' && response !== null && 'error' in response
        ? response.error
        : null;
    const workflowId = await save(WORKFLOW_ONLY);
    const planId = await save(PLAN_ONLY);
    const created: string[] = [];
    try {
      // A person saved it: their schedule saves.
      const person = await invokeIpc(
        IPC_CHANNELS.automationsCreate,
        schedule(workflowId, { topic: 'news' }),
      );
      created.push(createdId(person));
      expect(createdId(person)).not.toBe('');
      // An input its Workflow trigger doesn't declare is refused up front.
      expect(
        errorOf(
          await invokeIpc(
            IPC_CHANNELS.automationsCreate,
            schedule(workflowId, { other: 'x' }),
          ),
        ),
      ).toBe(
        "This schedule's input \"other\" isn't one the workflow's Workflow trigger declares. Remove it, or add it to the trigger.",
      );
      // So is one the executor would refuse: a required input left out.
      expect(
        errorOf(
          await invokeIpc(
            IPC_CHANNELS.automationsCreate,
            schedule(workflowId, {}),
          ),
        ),
      ).toContain('Workflow input "topic" is required');
      // An agent's update that keeps the target, a cron change only, would
      // make the agent its author, so it is refused too.
      expect(
        await dispatchAgentAction(
          {
            type: 'automation.update',
            id: createdId(person),
            patch: {
              schedule: {
                kind: 'cron',
                expression: '0 10 * * 1-5',
                timezone: 'local',
              },
            },
          },
          goldenWorktreeActionRuntime(world.worktreePath),
        ),
      ).toMatchObject({
        result: {
          ok: false,
          error: {
            message:
              "This workflow has no Manual trigger, which an agent's schedules and runs need.",
          },
        },
      });
      // An agent's Run now of it is refused, and the agent is told so.
      expect(
        await dispatchAgentAction(
          { type: 'automation.run_now', id: createdId(person) },
          goldenWorktreeActionRuntime(world.worktreePath),
        ),
      ).toMatchObject({ result: { ok: false } });
      // The same holds for a schedule whose action names no source: its
      // stored target is resolved as the scheduler resolves it.
      const unsourced = await invokeIpc(IPC_CHANNELS.automationsCreate, {
        ...schedule(workflowId, { topic: 'news' }),
        action: {
          type: 'worktree_pipeline',
          target: { kind: 'global' },
          pipelineId: workflowId,
          pipelineName: 'Golden workflow only',
          inputs: { topic: 'news' },
        },
      });
      created.push(createdId(unsourced));
      expect(createdId(unsourced)).not.toBe('');
      expect(
        await dispatchAgentAction(
          {
            type: 'automation.update',
            id: createdId(unsourced),
            patch: {
              schedule: {
                kind: 'cron',
                expression: '0 11 * * 1-5',
                timezone: 'local',
              },
            },
          },
          goldenWorktreeActionRuntime(world.worktreePath),
        ),
      ).toMatchObject({
        result: {
          ok: false,
          error: {
            message:
              "This workflow has no Manual trigger, which an agent's schedules and runs need.",
          },
        },
      });
      // An agent's schedule runs only as dispatch.
      const agent = await getAutomationsService().create(
        {
          name: 'Golden schedule',
          schedule: {
            kind: 'cron',
            expression: '0 9 * * 1-5',
            timezone: 'local',
          },
          action: {
            type: 'worktree_pipeline',
            target: { kind: 'global' },
            pipelineId: workflowId,
            pipelineSource: 'user',
            pipelineName: 'Golden workflow only',
            inputs: { topic: 'news' },
          },
          enabled: false,
          executionContext: 'personal',
        },
        { agentAuthor: author },
      );
      expect(errorOf(agent)).toBe(
        "This workflow has no Manual trigger, which an agent's schedules and runs need.",
      );
      // After an agent's edit, a person's schedule waits for a person: it
      // saves paused, and turning it on is refused.
      const editedRevision = getStoredPipelineBySource('user', workflowId).data
        ?.info.revision;
      if (editedRevision === undefined) throw new Error('Workflow missing');
      expect(
        setUserPipelineAgentAuthorIfCurrent(workflowId, author, {
          revision: editedRevision,
        }),
      ).toBe('written');
      const paused = await invokeIpc(
        IPC_CHANNELS.automationsCreate,
        schedule(workflowId, { topic: 'news' }),
      );
      created.push(createdId(paused));
      expect(createdId(paused)).not.toBe('');
      expect(
        errorOf(
          await invokeIpc(IPC_CHANNELS.automationsUpdate, {
            id: createdId(paused),
            enabled: true,
          }),
        ),
      ).toBe(
        "This workflow's only trigger is Workflow, and its current version wasn't saved by a person. Save or approve it on its page before it runs on a schedule.",
      );
      // A pipeline with neither trigger is still refused.
      expect(
        errorOf(
          await invokeIpc(IPC_CHANNELS.automationsCreate, schedule(planId, {})),
        ),
      ).toBe(
        "This workflow has no Manual or Workflow trigger, so it can't run on a schedule.",
      );
    } finally {
      for (const id of created)
        if (id) await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
      for (const id of [workflowId, planId])
        if (id && getStoredPipeline(id).success) deleteStoredPipeline(id);
    }
  });

  // CAN-9833: a routine a shared Bot's Add wrote is one record, off and
  // held: it stays a chat routine, nothing runs it, and only the person's
  // own editor turns it on, which clears the hold and converts it.
  it("holds a shared Bot's routine for review: one keyed record, never run or turned on by anyone but the person, converted when the person turns it on", async () => {
    mockBotsExperiment = true;
    const bot = await getBotRegistryStore().create({
      name: 'Golden shared copy',
    });
    const service = getAutomationsService();
    const key = { importKey: 'golden-import-01', sharedRoutineId: 'r-01' };
    const request = {
      name: 'Golden shared routine',
      schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'local' },
      action: {
        type: 'app_advisor_prompt',
        botId: bot.botId,
        prompt: 'Say hello.',
      },
      enabled: true,
    } as const;
    const add = (): ReturnType<typeof service.create> =>
      service.create(request, {
        agentAuthor: null,
        sharedBotImport: key,
        authorize: () => Promise.resolve(true),
      });
    const first = await add();
    const id = first.ok ? (first.activity?.id ?? '') : '';
    const read = async (): Promise<ScheduledActivity | undefined> =>
      (await service.allActivities()).find((entry) => entry.id === id);
    const errorOf = (response: unknown): unknown =>
      (response as { error?: unknown }).error;
    try {
      expect(first).toMatchObject({ ok: true, created: true });
      // A retry, a restart or a lost reply finds it by its key alone.
      expect(await add()).toMatchObject({
        ok: true,
        created: false,
        activity: { id },
      });
      const held = await read();
      expect(held).toMatchObject({
        enabled: false,
        reviewHold: 'shared-bot',
        sharedBotImport: key,
        action: { type: 'app_advisor_prompt', botId: bot.botId },
      });
      expect(
        (await service.allActivities()).filter(
          (entry) => entry.sharedBotImport?.importKey === key.importKey,
        ),
      ).toHaveLength(1);
      if (!held) throw new Error('No held routine.');
      // Rule W and R: no workflow while held, and every chat run refuses.
      expect(scheduledUserPipelineId(held)).toBeUndefined();
      expect(refusesNativeChatDispatch(held)).toBe(true);
      expect(
        errorOf(await invokeIpc(IPC_CHANNELS.automationsRunNow, { id })),
      ).toBe(REVIEW_HOLD_RUN_MESSAGE);
      // Rule C: no agent and no Remote Control controller turns it on.
      const agentEnable = await dispatchAgentAction(
        { type: 'automation.update', id, patch: { enabled: true } },
        goldenWorktreeActionRuntime(world.worktreePath, {
          chatId: 'golden-held-agent',
        }),
      );
      expect(JSON.stringify(agentEnable)).toContain(
        REVIEW_HOLD_TURN_ON_MESSAGE,
      );
      expect(
        errorOf(
          await invokeIpcFromSender(
            REMOTE_CONTROL_SENDER,
            IPC_CHANNELS.automationsUpdate,
            { id, enabled: true },
          ),
        ),
      ).toBe(REVIEW_HOLD_TURN_ON_MESSAGE);
      // It stays a chat routine until it is on.
      expect(
        errorOf(
          await invokeIpc(IPC_CHANNELS.automationsUpdate, {
            id,
            action: {
              type: 'worktree_prompt',
              workspaceId: GOLDEN_WORKSPACE_ID,
              prompt: 'Say hello.',
            },
          }),
        ),
      ).toBe(REVIEW_HOLD_ACTION_MESSAGE);
      // The person's edit that leaves it off keeps it held, unconverted.
      expect(
        await invokeIpc(IPC_CHANNELS.automationsUpdate, {
          id,
          name: 'Golden shared routine, read',
        }),
      ).toMatchObject({ ok: true });
      expect(await read()).toMatchObject({
        enabled: false,
        reviewHold: 'shared-bot',
        action: { type: 'app_advisor_prompt' },
      });
      // The person turns it on: the hold goes in that write, and the save
      // converts it as any chat routine.
      expect(
        await invokeIpc(IPC_CHANNELS.automationsUpdate, { id, enabled: true }),
      ).toMatchObject({ ok: true });
      const on = await read();
      expect(on?.enabled).toBe(true);
      expect(on?.reviewHold).toBeUndefined();
      expect(on?.sharedBotImport).toEqual(key);
      if (!on) throw new Error('No routine.');
      expect(scheduledUserPipelineId(on)).toBeDefined();
    } finally {
      if (id) await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
    }
  });

  // CAN-9819: with the person's consent from the Add dialog, the same one
  // keyed write saves the routine on and not held, and it converts as the
  // form's create does. A key already there still returns it unchanged.
  it("turns on a shared Bot's routine the person consented to in its one keyed write; a held one and a returned one are left as they are", async () => {
    mockBotsExperiment = true;
    const bot = await getBotRegistryStore().create({
      name: 'Golden consented copy',
    });
    const service = getAutomationsService();
    const request = (name: string) =>
      ({
        name,
        schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'local' },
        action: {
          type: 'app_advisor_prompt',
          botId: bot.botId,
          prompt: 'Say hello.',
        },
        enabled: false,
      }) as const;
    const consented = {
      importKey: 'golden-import-02',
      sharedRoutineId: 'r-01',
    };
    const notConsented = { ...consented, sharedRoutineId: 'r-02' };
    const create = (
      name: string,
      key: { importKey: string; sharedRoutineId: string; turnOn?: true },
    ): ReturnType<typeof service.create> =>
      service.create(request(name), {
        agentAuthor: null,
        sharedBotImport: key,
        authorize: () => Promise.resolve(true),
      });
    const ids: string[] = [];
    const read = async (id: string): Promise<ScheduledActivity | undefined> =>
      (await service.allActivities()).find((entry) => entry.id === id);
    try {
      const on = await create('Golden on', { ...consented, turnOn: true });
      const onId = on.ok ? (on.activity?.id ?? '') : '';
      ids.push(onId);
      expect(on).toMatchObject({ ok: true, created: true });
      expect(await read(onId)).toMatchObject({ enabled: true });
      expect((await read(onId))?.reviewHold).toBeUndefined();
      expect(await convertCreatedSharedBotRoutine(on, service)).toMatchObject({
        ok: true,
      });
      const converted = await read(onId);
      if (!converted) throw new Error('No routine.');
      expect(scheduledUserPipelineId(converted)).toBeDefined();
      expect(converted.sharedBotImport).toEqual(consented);
      // A retry with the key, unticked, returns it as it is.
      expect(await create('Golden on', consented)).toMatchObject({
        ok: true,
        created: false,
        activity: { id: onId, enabled: true },
      });
      // Without consent: off and held, and the conversion leaves it.
      const held = await create('Golden held', notConsented);
      const heldId = held.ok ? (held.activity?.id ?? '') : '';
      ids.push(heldId);
      await convertCreatedSharedBotRoutine(held, service);
      const stored = await read(heldId);
      expect(stored).toMatchObject({
        enabled: false,
        reviewHold: 'shared-bot',
        action: { type: 'app_advisor_prompt' },
      });
      // A retried consent never lifts the hold of a record already there.
      expect(
        await create('Golden held', { ...notConsented, turnOn: true }),
      ).toMatchObject({ ok: true, created: false });
      expect(await read(heldId)).toMatchObject({
        enabled: false,
        reviewHold: 'shared-bot',
      });
    } finally {
      for (const id of ids)
        if (id) await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
    }
  });
  // CAN-9529 S7b: Update rewrites a shared Bot's routine the creator changed
  // in one write: the creator's name, schedule and prompt over the stored
  // routine, turned off and held for review again, its id and key kept.
  it("rewrites a shared Bot's changed routine off and held in one write, keeping the rest of it, and never turns one on", async () => {
    mockBotsExperiment = true;
    const bot = await getBotRegistryStore().create({
      name: 'Golden updated copy',
    });
    const service = getAutomationsService();
    const key = {
      importKey: 'golden-import-03',
      sharedRoutineId: 'r-01',
      turnOn: true,
    } as const;
    const created = await service.create(
      {
        name: 'Golden routine',
        schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'local' },
        action: {
          type: 'app_advisor_prompt',
          botId: bot.botId,
          prompt: 'Say hello.',
        },
        enabled: false,
      },
      {
        agentAuthor: null,
        sharedBotImport: key,
        authorize: () => Promise.resolve(true),
      },
    );
    const id = created.ok ? (created.activity?.id ?? '') : '';
    const read = async (): Promise<ScheduledActivity | undefined> =>
      (await service.allActivities()).find((entry) => entry.id === id);
    const rewrite = (
      enabled: boolean,
      authorize: () => Promise<boolean> = () => Promise.resolve(true),
    ): ReturnType<typeof service.update> =>
      service.update(
        {
          id,
          name: 'Golden routine, updated',
          schedule: {
            kind: 'cron',
            expression: '0 10 * * 2',
            timezone: 'local',
          },
          action: {
            type: 'app_advisor_prompt',
            botId: bot.botId,
            prompt: 'Say hello again.',
          },
          enabled,
        },
        authorize,
        undefined,
        { sharedBotUpdate: true },
      );
    try {
      expect(await read()).toMatchObject({ enabled: true });
      // Never on, and nothing written when the gate refuses.
      expect(await rewrite(true)).toMatchObject({ ok: false });
      expect(await rewrite(false, () => Promise.resolve(false))).toMatchObject({
        ok: false,
      });
      expect(await read()).toMatchObject({
        enabled: true,
        name: 'Golden routine',
      });
      expect(await rewrite(false)).toMatchObject({ ok: true });
      const updated = await read();
      expect(updated).toMatchObject({
        id,
        name: 'Golden routine, updated',
        enabled: false,
        reviewHold: 'shared-bot',
        sharedBotImport: {
          importKey: key.importKey,
          sharedRoutineId: key.sharedRoutineId,
        },
        schedule: { expression: '0 10 * * 2' },
        action: {
          type: 'app_advisor_prompt',
          botId: bot.botId,
          prompt: 'Say hello again.',
        },
      });
      if (!updated) throw new Error('No routine.');
      expect(scheduledUserPipelineId(updated)).toBeUndefined();
      expect(refusesNativeChatDispatch(updated)).toBe(true);
    } finally {
      if (id) await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
    }
  });

  // CAN-9550 slice 3: a shared Bot's workflow routine, added through main's
  // own stores and keyed create: its text saved once under a stable id as
  // Personal and owned by its routine, which is off, held and runs it for
  // the copy. A retry writes nothing more.
  it("adds a shared Bot's workflow routine held for review: its pipeline saved once and owned by its routine, which runs it for the copy", async () => {
    mockBotsExperiment = true;
    const bot = await getBotRegistryStore().create({
      name: 'Golden workflow copy',
    });
    const service = getAutomationsService();
    const rawPipeline = [
      'name: Golden shared digest',
      'scope: global',
      'on:',
      '  dispatch:',
      '    inputs:',
      '      bot_id:',
      '        type: string',
      '        required: true',
      'jobs:',
      '  digest:',
      '    steps:',
      '      - id: start',
      '        uses: builtin/create-bot-entry',
      '        with:',
      "          bot_id: '${{ inputs.bot_id }}'",
      '          title: Digest',
      '',
    ].join('\n');
    const importKey = 'golden-import-03';
    const routine: SharedBotRoutine & {
      action: SharedBotWorkflowRoutineAction;
    } = {
      id: 'r-wf-01',
      name: 'Golden shared workflow',
      schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'local' },
      action: {
        kind: 'workflow',
        pipeline: {
          source: 'inline',
          rawPipeline,
          pipelineContentHash: createHash('sha256')
            .update(rawPipeline, 'utf8')
            .digest('hex'),
        },
        inputNames: [],
      },
    };
    const install = (): Promise<boolean> =>
      installSharedBotWorkflowRoutine(bot.botId, importKey, routine, {
        ...sharedWorkflowStores,
        createRoutine: createSharedBotRoutine,
      });
    const pipelineId = sharedWorkflowPipelineId(bot.botId, routine.id);
    const added = async (): Promise<ScheduledActivity[]> =>
      (await service.allActivities()).filter(
        (entry) => entry.sharedBotImport?.importKey === importKey,
      );
    const errorOf = (response: unknown): unknown =>
      (response as { error?: unknown }).error;
    const ownerOf = (): string | undefined =>
      readPipelineLocalMetadata({
        type: 'stored',
        source: 'user',
        value: pipelineId,
      }).ownerAutomationId;
    let id = '';
    try {
      // A claim whose marker write fails is no outcome: that attempt stops
      // unfinished, and the next one claims again.
      const real = atomicFile.writeFileAtomicallySync;
      const failing = jest.spyOn(atomicFile, 'writeFileAtomicallySync');
      const failedClaim = installSharedBotWorkflowRoutine(
        bot.botId,
        importKey,
        routine,
        {
          ...sharedWorkflowStores,
          createRoutine: createSharedBotRoutine,
          claimPipeline: async (key, claimed) => {
            failing.mockImplementation((file, data, options) => {
              if (String(file) !== getPipelineLocalMetadataFilePath())
                return real(file, data, options);
              throw Object.assign(new Error('ENOSPC: no space left'), {
                code: 'ENOSPC',
              });
            });
            try {
              await sharedWorkflowStores.claimPipeline(key, claimed);
            } finally {
              failing.mockRestore();
            }
          },
        },
      );
      await expect(failedClaim).rejects.toThrow(
        "The routine's claim on its workflow wasn't recorded.",
      );
      id = (await added())[0]?.id ?? '';
      expect(id).not.toBe('');
      expect(ownerOf()).toBeUndefined();
      expect(await install()).toBe(true);
      const stored = getStoredPipelineBySource('user', pipelineId);
      expect(stored.data?.rawContent).toBe(rawPipeline);
      const [held, ...more] = await added();
      expect(more).toEqual([]);
      id = held?.id ?? '';
      expect(held).toMatchObject({
        enabled: false,
        reviewHold: 'shared-bot',
        sharedBotImport: { importKey, sharedRoutineId: routine.id },
        action: {
          type: 'worktree_pipeline',
          pipelineId,
          pipelineSource: 'user',
          inputs: { bot_id: bot.botId },
        },
      });
      // Owned by Personal from its save, and by its routine once claimed.
      expect(
        readPipelineLocalMetadata({
          type: 'stored',
          source: 'user',
          value: pipelineId,
        }),
      ).toMatchObject({ owner: SHARED_WORKFLOW_OWNER, ownerAutomationId: id });
      expect(
        errorOf(await invokeIpc(IPC_CHANNELS.automationsRunNow, { id })),
      ).toBe(REVIEW_HOLD_RUN_MESSAGE);
      // A retry, a restart or a lost reply finds both: nothing is written.
      expect(await install()).toBe(true);
      expect(
        getStoredPipelineBySource('user', pipelineId).data?.info.revision,
      ).toBe(stored.data?.info.revision);
      expect(await added()).toHaveLength(1);
      // The person's toggle turns it on and lifts the hold.
      expect(
        await invokeIpc(IPC_CHANNELS.automationsUpdate, { id, enabled: true }),
      ).toMatchObject({ ok: true });
      const [on] = await added();
      expect(on?.enabled).toBe(true);
      expect(on?.reviewHold).toBeUndefined();
    } finally {
      if (id) await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
      if (getStoredPipelineBySource('user', pipelineId).data)
        deleteStoredPipeline(pipelineId);
    }
  });
});

// CAN-9550 slice 3b: Update through main's real checker, over the real
// settings, automations and pipeline stores; only the cloud read is replaced.
describe("updating a shared Bot's workflow routines (CAN-9550)", () => {
  const service = getAutomationsService();
  const shareClient = jest.requireActual<typeof PublicShareClient>(
    '../../canopy-cloud/public-share-client',
  );
  let botId: BotId;
  let checker: ReturnType<typeof createMainSharedBotUpdateChecker>;
  let share: Version;
  /** Writes pass these points; the one numbered `stopAt` throws. */
  let points = 0;
  let stopAt: number | null = null;
  let atPoint: ((label: string) => Promise<void>) | null = null;

  interface Version {
    readonly document: SharedBotDocument;
    readonly contentHash: string;
  }

  const textOf = (title: string): string =>
    [
      `name: ${title}`,
      'scope: global',
      'on:',
      '  dispatch:',
      '    inputs:',
      '      bot_id:',
      '        type: string',
      '        required: true',
      'jobs:',
      '  digest:',
      '    steps:',
      '      - id: start',
      '        uses: builtin/create-bot-entry',
      '        with:',
      "          bot_id: '${{ inputs.bot_id }}'",
      `          title: ${title}`,
      '',
    ].join('\n');

  const shared = (
    id: string,
    name: string,
    action: SharedBotRoutine['action'],
  ): SharedBotRoutine => ({
    id,
    name,
    schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'local' },
    action,
  });
  const workflow = (id: string, title: string): SharedBotRoutine => {
    const rawPipeline = textOf(title);
    return shared(id, title, {
      kind: 'workflow',
      pipeline: {
        source: 'inline',
        rawPipeline,
        pipelineContentHash: createHash('sha256')
          .update(rawPipeline, 'utf8')
          .digest('hex'),
      },
      inputNames: [],
    });
  };
  const chat = (id: string, prompt: string): SharedBotRoutine =>
    shared(id, prompt, { kind: 'chat', prompt, plugins: [] });

  async function version(
    routines: readonly SharedBotRoutine[],
  ): Promise<Version> {
    const checked = await checkSharedBotDocumentInstallable({
      version: 1,
      id: 'bot_01m989c9m0zc6vwdz24r4730bx',
      name: 'Shared helper',
      description: null,
      glyph: { kind: 'default' },
      instructions: 'Help.',
      plugins: [],
      routines,
    });
    if (!checked.ok) throw new Error(checked.error);
    return {
      document: checked.document,
      contentHash: createHash('sha256')
        .update(serializeSharedBotForHash(checked.document))
        .digest('hex'),
    };
  }

  const pipelineOf = (id: string): string =>
    sharedWorkflowPipelineId(botId, id);
  const storedText = (id: string): string | undefined =>
    getStoredPipelineBySource('user', pipelineOf(id)).data?.rawContent;
  const metadataOf = (
    id: string,
  ): ReturnType<typeof readPipelineLocalMetadata> =>
    readPipelineLocalMetadata({
      type: 'stored',
      source: 'user',
      value: pipelineOf(id),
    });
  const routinesOf = async (id: string): Promise<ScheduledActivity[]> =>
    (await service.allActivities()).filter(
      ({ sharedBotImport, action }) =>
        sharedBotImport?.sharedRoutineId === id &&
        (action.type === 'worktree_pipeline'
          ? action.pipelineId === pipelineOf(id)
          : action.type === 'app_advisor_prompt' && action.botId === botId),
    );
  const only = async (id: string): Promise<ScheduledActivity> => {
    const [routine, ...more] = await routinesOf(id);
    if (routine === undefined || more.length > 0)
      throw new Error(`Not one ${id}: ${more.length}`);
    return routine;
  };
  const turnOn = async (id: string): Promise<void> => {
    expect(
      await invokeIpc(IPC_CHANNELS.automationsUpdate, { id, enabled: true }),
    ).toMatchObject({ ok: true });
  };
  /** Another schedule the person made of `id`'s workflow, on. */
  const schedule = async (id: string, sourceless = false): Promise<string> => {
    const made = await service.create(
      {
        name: 'My own schedule',
        schedule: { kind: 'cron', expression: '0 7 * * 5', timezone: 'local' },
        action: {
          type: 'worktree_pipeline',
          target: { kind: 'global' },
          pipelineId: pipelineOf(id),
          ...(sourceless ? {} : { pipelineSource: 'user' as const }),
          inputs: { bot_id: botId },
        },
        enabled: true,
        executionContext: 'personal',
      },
      { agentAuthor: null },
    );
    if (!made.ok || !made.activity)
      throw new Error(made.ok ? 'Not scheduled.' : made.error);
    return made.activity.id;
  };
  const byId = async (id: string): Promise<ScheduledActivity | undefined> =>
    (await service.allActivities()).find((entry) => entry.id === id);

  /** A copy of `added` on this computer, its workflow routines turned on. */
  async function copyOf(added: Version, on = true): Promise<void> {
    mockBotsExperiment = true;
    const bot = await getBotRegistryStore().create({
      name: `Helper ${randomUUID().slice(0, 8)}`,
    });
    botId = bot.botId;
    for (const routine of added.document.routines) {
      const { action } = routine;
      if (action.kind === 'workflow')
        await installSharedBotWorkflowRoutine(
          botId,
          `add-${botId}`,
          { ...routine, action },
          { ...sharedWorkflowStores, createRoutine: createSharedBotRoutine },
        );
      else
        await createSharedBotRoutine(
          sharedRoutineCreateRequest(botId, { ...routine, action }),
          { importKey: `add-${botId}`, sharedRoutineId: routine.id },
        );
      if (on && action.kind === 'workflow')
        await turnOn((await only(routine.id)).id);
    }
    await updateBotSettings(botId, {
      installedFrom: provenance(
        botId,
        { ...added, source: { kind: 'public', externalId: 'share-3b' } },
        bot.name,
        new Date('2026-12-11T00:00:00.000Z'),
      ),
    });
    share = added;
    checker = createMainSharedBotUpdateChecker();
  }

  const update = async (next: Version): Promise<string> => {
    share = next;
    const result = await checker.apply(botId, next.contentHash);
    return result.status === 'refused' ? result.reason : result.status;
  };
  const review = async (
    next: Version,
  ): Promise<BotSharedUpdateDiff['routines']> => {
    share = next;
    const result = await checker.review(botId);
    if (result.status !== 'ready') throw new Error(JSON.stringify(result));
    return result.diff.routines;
  };
  const installedFrom = async (): Promise<BotInstalledFrom | null> =>
    (await readBotSettings(botId)).installedFrom;

  beforeAll(async () => {
    const { registerAutomationsHandlers } =
      await import('../../ipc/automations');
    registerAutomationsHandlers({
      getMainWindow: () => null,
      getAppAdvisorWindow: () => null,
      openAppAdvisorWindow: () =>
        Promise.reject(new Error('No window in this golden.')),
      ensureAppAdvisorWindow: () =>
        Promise.reject(new Error('No window in this golden.')),
      sendAppAdvisorWindowCommand: () => undefined,
    });
  });
  beforeEach(() => {
    points = 0;
    stopAt = null;
    atPoint = null;
    jest
      .spyOn(shareClient, 'getPublicBotShareSnapshot')
      .mockImplementation((externalId) =>
        Promise.resolve({
          entity: 'bot',
          updatedAt: '2026-12-11T00:00:00.000Z',
          externalId,
          bot: share.document,
          contentHash: share.contentHash,
          authorUsername: null,
        }),
      );
    const point = async (label: string): Promise<void> => {
      const index = points;
      points += 1;
      await atPoint?.(label);
      if (index === stopAt) throw new Error(`stopped at ${label}`);
    };
    const real = {
      update: service.update.bind(service),
      create: service.create.bind(service),
      delete: service.delete.bind(service),
    };
    // Only the Update's own writes pass points, not the test's.
    jest
      .spyOn(service, 'update')
      .mockImplementation(async (request, authorize, context, trusted) => {
        if (trusted?.sharedBotUpdate !== true)
          return real.update(request, authorize, context, trusted);
        const write = trusted.writesHeldWorkflow;
        await point(write ? 'before rewrite' : 'before hold');
        const answer = await real.update(request, authorize, context, {
          ...trusted,
          ...(write && {
            writesHeldWorkflow: async (...args): Promise<boolean> => {
              const wrote = await write(...args);
              await point('text written, routine not');
              return wrote;
            },
          }),
        });
        await point('after update');
        return answer;
      });
    jest
      .spyOn(service, 'create')
      .mockImplementation(async (request, trusted) => {
        const key = trusted?.sharedBotImport?.importKey;
        if (key === undefined || key.startsWith('add-'))
          return real.create(request, trusted);
        await point('before create');
        const answer = await real.create(request, trusted);
        await point('after create');
        return answer;
      });
    jest
      .spyOn(service, 'delete')
      .mockImplementation(async (request, authorize, ...rest) => {
        if (authorize === undefined)
          return real.delete(request, authorize, ...rest);
        await point('before delete');
        const answer = await real.delete(request, authorize, ...rest);
        await point('after delete');
        return answer;
      });
  });
  const cleanUp = async (): Promise<void> => {
    stopAt = null;
    atPoint = null;
    for (const { id, action } of await service.allActivities())
      if (
        (action.type === 'worktree_pipeline' &&
          action.inputs?.bot_id === botId) ||
        (action.type === 'app_advisor_prompt' && action.botId === botId)
      )
        await service.delete({
          id,
          workflow: action.type === 'worktree_pipeline',
        });
    for (const id of ['r1', 'r2', 'r3', 'r4'])
      if (storedText(id) !== undefined) deleteStoredPipeline(pipelineOf(id));
  };
  afterEach(async () => {
    await cleanUp();
    jest.restoreAllMocks();
    mockBotsExperiment = undefined;
  });

  const V1 = [
    workflow('r1', 'One'),
    workflow('r2', 'Two'),
    workflow('r3', 'Three'),
  ];
  const V2 = [
    workflow('r1', 'One again'),
    workflow('r2', 'Two'),
    workflow('r4', 'Four'),
  ];

  it('replaces, adds and removes workflow routines, each changed or new one off and held with every schedule of it; an unchanged one stays on', async () => {
    const [v1, v2] = [await version(V1), await version(V2)];
    await copyOf(v1);
    const before = await only('r1');
    const mine = await schedule('r1');
    expect(await review(v2)).toEqual({
      added: [],
      changed: [],
      removed: [],
      locallyEdited: [],
      workflows: {
        added: ['Four'],
        changed: ['One again'],
        removed: ['Three'],
        textChanged: true,
      },
    });
    expect(await update(v2)).toBe('applied');
    expect(await only('r1')).toMatchObject({
      id: before.id,
      name: 'One again',
      enabled: false,
      reviewHold: 'shared-bot',
      action: before.action,
    });
    expect(storedText('r1')).toBe(textOf('One again'));
    expect(await byId(mine)).toMatchObject({
      name: 'My own schedule',
      enabled: false,
      reviewHold: 'shared-bot',
    });
    // It didn't come with the share, so its refusals say what did.
    expect(
      await invokeIpc(IPC_CHANNELS.automationsRunNow, { id: mine }),
    ).toMatchObject({ ok: false, error: REVIEW_HOLD_OWN_RUN_MESSAGE });
    expect(
      await invokeIpcFromSender(
        REMOTE_CONTROL_SENDER,
        IPC_CHANNELS.automationsUpdate,
        { id: mine, enabled: true },
      ),
    ).toMatchObject({ ok: false, error: REVIEW_HOLD_OWN_TURN_ON_MESSAGE });
    const two = await only('r2');
    expect(two.enabled).toBe(true);
    expect(two.reviewHold).toBeUndefined();
    expect(await routinesOf('r3')).toEqual([]);
    expect(storedText('r3')).toBeUndefined();
    const four = await only('r4');
    expect(four).toMatchObject({ enabled: false, reviewHold: 'shared-bot' });
    expect(storedText('r4')).toBe(textOf('Four'));
    expect(metadataOf('r4')).toMatchObject({
      owner: SHARED_WORKFLOW_OWNER,
      ownerAutomationId: four.id,
    });
    // The version recorded has a baseline for each, so Review can tell the
    // person's edits from the creator's.
    const recorded = await installedFrom();
    expect(recorded?.pendingUpdate).toBeUndefined();
    expect(Object.keys(recorded?.copyBaseline?.routines ?? {})).toEqual([
      'r1',
      'r2',
      'r4',
    ]);
    expect(await checker.check(botId)).toEqual({ status: 'none' });
  });

  it("Review lists a workflow routine only when Update turns it off, and the person's own schedules only when its workflow's text changes", async () => {
    const oneText = textOf('One').replace(
      'jobs:',
      '      topic:\n        type: string\n        default: news\njobs:',
    );
    const one = (inputNames: string[]): SharedBotRoutine =>
      shared('r1', 'One', {
        kind: 'workflow',
        pipeline: {
          source: 'inline',
          rawPipeline: oneText,
          pipelineContentHash: createHash('sha256')
            .update(oneText, 'utf8')
            .digest('hex'),
        },
        inputNames,
      });
    const two = workflow('r2', 'Two');
    await copyOf(
      await version([one([]), two, chat('r3', 'Ask.'), chat('r4', 'Go.')]),
    );
    const mine = await schedule('r2');
    // r1 only sets an input now, r2 runs the same text at another time, and
    // r3 became a workflow the person has no schedule of.
    const next = await version([
      one(['topic']),
      { ...two, schedule: { ...two.schedule, expression: '0 8 * * 1' } },
      workflow('r3', 'Three'),
      chat('r4', 'Go on.'),
    ]);
    expect(await review(next)).toEqual({
      added: [],
      changed: ['Go on.'],
      removed: [],
      locallyEdited: [],
      workflows: {
        added: [],
        changed: ['Two', 'Three'],
        removed: [],
        textChanged: false,
      },
    });
    expect(await update(next)).toBe('applied');
    expect((await only('r1')).enabled).toBe(true);
    expect((await byId(mine))?.enabled).toBe(true);
    expect(await only('r2')).toMatchObject({
      enabled: false,
      reviewHold: 'shared-bot',
    });
  });

  it('stopped at any automations write, no schedule that is on runs new text, and Update again finishes that version or the next one', async () => {
    const [v1, v2] = [await version(V1), await version(V2)];
    // r4 had another text in the stopped version, and r3 comes back.
    const v3 = await version([
      workflow('r1', 'One, third'),
      workflow('r2', 'Two'),
      workflow('r3', 'Three'),
      workflow('r4', 'Four, third'),
    ]);
    const titles = async (): Promise<unknown> => {
      const seen: Record<string, unknown> = {};
      for (const id of ['r1', 'r2', 'r3', 'r4'])
        seen[id] = [
          storedText(id),
          ...(await routinesOf(id)).map(({ name }) => name),
        ];
      return seen;
    };
    const wanted = (next: Version): unknown =>
      Object.fromEntries(
        ['r1', 'r2', 'r3', 'r4'].map((id) => {
          const routine = next.document.routines.find((r) => r.id === id);
          return [
            id,
            routine ? [textOf(routine.name), routine.name] : [undefined],
          ];
        }),
      );
    await copyOf(v1);
    await schedule('r1');
    expect(await update(v2)).toBe('applied');
    const total = points;
    expect(total).toBeGreaterThan(8);
    for (const next of [v2, v3, v1])
      for (let stop = 0; stop < total; stop += 1) {
        await cleanUp();
        await copyOf(v1);
        const mine = await schedule('r1');
        points = 0;
        stopAt = stop;
        expect({ stop, result: await update(v2) }).toEqual({
          stop,
          result: 'failed',
        });
        stopAt = null;
        for (const { enabled, action } of await service.allActivities())
          if (
            enabled &&
            action.type === 'worktree_pipeline' &&
            action.pipelineId === pipelineOf('r1')
          )
            expect({ stop, text: storedText('r1') }).toEqual({
              stop,
              text: textOf('One'),
            });
        expect(await checker.check(botId)).toMatchObject({
          status: 'available',
        });
        expect({ stop, result: await update(next) }).toEqual({
          stop,
          result: 'applied',
        });
        expect({ stop, seen: await titles() }).toEqual({
          stop,
          seen: wanted(next),
        });
        const one = await only('r1');
        if (next !== v1) {
          expect(one).toMatchObject({
            enabled: false,
            reviewHold: 'shared-bot',
          });
          expect((await byId(mine))?.enabled).toBe(false);
        }
        for (const id of ['r1', 'r4'])
          for (const routine of await routinesOf(id))
            expect(metadataOf(id).ownerAutomationId).toBe(routine.id);
        expect((await only('r2')).enabled).toBe(true);
        expect((await installedFrom())?.pendingUpdate).toBeUndefined();
      }
  }, 120_000);

  it("a schedule turned on while Update runs keeps the old text: the Update doesn't finish, and Try again does", async () => {
    const [v1, v2] = [await version(V1), await version(V2)];
    await copyOf(v1);
    const mine = await schedule('r1');
    atPoint = async (label): Promise<void> => {
      if (label !== 'before rewrite') return;
      atPoint = null;
      await turnOn(mine);
    };
    expect(await update(v2)).toBe('failed');
    expect(storedText('r1')).toBe(textOf('One'));
    expect((await byId(mine))?.enabled).toBe(true);
    expect(await update(v2)).toBe('applied');
    expect(storedText('r1')).toBe(textOf('One again'));
    expect((await byId(mine))?.enabled).toBe(false);
  });

  it('marks a workflow the person edited or moved to another owner, replaces it and keeps its owner; one the creator left alone keeps the edit', async () => {
    const [v1, v2] = [await version(V1), await version(V2)];
    await copyOf(v1);
    const edit = (id: string, title: string): void => {
      const saved = saveStoredPipeline({
        id: pipelineOf(id),
        name: title,
        description: 'Mine.',
        icon: '',
        content: parsePipelineText(textOf(title)),
        rawContent: textOf(title),
      });
      expect(saved.success).toBe(true);
    };
    const organization = 'org:6f1c2a5e-0b7d-4c1e-9a43-2f8d6b0c7e11';
    edit('r1', 'One, mine');
    recordUserPipelineOwner(pipelineOf('r1'), organization);
    edit('r2', 'Two, mine');
    edit('r3', 'Three, mine');
    expect((await review(v2)).locallyEdited).toEqual(['One', 'Three']);
    expect(await update(v2)).toBe('applied');
    expect(storedText('r1')).toBe(textOf('One again'));
    expect(metadataOf('r1').owner).toBe(organization);
    expect(
      getStoredPipelineBySource('user', pipelineOf('r1')).data?.info
        .description,
    ).toBe('Mine.');
    expect(storedText('r2')).toBe(textOf('Two, mine'));
    expect((await only('r2')).enabled).toBe(true);
    expect(storedText('r3')).toBeUndefined();
    // After an Update that stopped: its own text is no edit, the person's is.
    const v3 = await version(V1);
    atPoint = (label): Promise<void> =>
      label === 'before create' || label === 'before delete'
        ? Promise.reject(new Error('stopped'))
        : Promise.resolve();
    expect(await update(v3)).toBe('failed');
    atPoint = null;
    recordUserPipelineOwner(pipelineOf('r1'), SHARED_WORKFLOW_OWNER);
    expect((await review(v2)).locallyEdited).toEqual([]);
    await service.update({ id: (await only('r1')).id, name: 'One, renamed' });
    expect((await review(v2)).locallyEdited).toEqual(['One, renamed']);
    edit('r1', 'One, mine again');
    expect(await review(v2)).toMatchObject({
      workflows: { changed: ['One again'], textChanged: true },
      locallyEdited: ['One, renamed'],
    });
  });

  it('a routine that changes kind is made anew before the old one goes; one the person deleted stays deleted', async () => {
    const v1 = await version([
      chat('r1', 'Ask.'),
      workflow('r2', 'Two'),
      workflow('r3', 'Three'),
    ]);
    const v2 = await version([
      workflow('r1', 'One'),
      chat('r2', 'Ask two.'),
      workflow('r3', 'Three again'),
    ]);
    await copyOf(v1);
    await service.delete({ id: (await only('r3')).id });
    const passed: string[] = [];
    atPoint = (label): Promise<void> => {
      passed.push(label);
      return Promise.resolve();
    };
    expect(await update(v2)).toBe('applied');
    expect(passed).toEqual([
      'before create',
      'after create',
      'before create',
      'after create',
      'before delete',
      'after delete',
      'before delete',
      'after delete',
    ]);
    expect((await only('r1')).action.type).toBe('worktree_pipeline');
    expect(storedText('r1')).toBe(textOf('One'));
    expect(await only('r2')).toMatchObject({
      enabled: false,
      reviewHold: 'shared-bot',
      action: { type: 'app_advisor_prompt', prompt: 'Ask two.' },
    });
    expect(storedText('r2')).toBeUndefined();
    expect(await routinesOf('r3')).toEqual([]);
  });

  it('Review after an Update that stopped lists what the next one still turns off or deletes', async () => {
    const v1 = await version([chat('r1', 'Ask.'), workflow('r3', 'Three')]);
    const v2 = await version([workflow('r1', 'One'), workflow('r4', 'Four')]);
    await copyOf(v1);
    const beforeDelete = (label: string): Promise<void> =>
      label === 'before delete'
        ? Promise.reject(new Error('stopped'))
        : Promise.resolve();
    atPoint = beforeDelete;
    expect(await update(v2)).toBe('failed');
    atPoint = null;
    // r1's workflow is here and its old chat routine isn't gone yet.
    expect(await routinesOf('r1')).toHaveLength(2);
    expect((await review(v2)).workflows).toEqual({
      added: ['Four'],
      changed: ['One'],
      removed: ['Three'],
      textChanged: false,
    });
    // r4 was never recorded as added, but the person has a schedule of it.
    await turnOn((await only('r4')).id);
    const mine = await schedule('r4');
    const v3 = await version([
      workflow('r1', 'One'),
      workflow('r4', 'Four, third'),
    ]);
    expect((await review(v3)).workflows).toEqual({
      added: [],
      changed: ['One', 'Four, third'],
      removed: ['Three'],
      textChanged: true,
    });
    expect(await update(v3)).toBe('applied');
    expect((await byId(mine))?.enabled).toBe(false);
    expect(await routinesOf('r1')).toHaveLength(1);
  });

  it("a removed routine leaves its workflow to the person's own schedule; the creator's next one with that id is skipped and offered again", async () => {
    const v1 = await version([workflow('r1', 'One')]);
    const v2 = await version([]);
    const v3 = await version([workflow('r1', 'One, third')]);
    const v4 = await version([workflow('r1', 'One, fourth')]);
    await copyOf(v1);
    const mine = await schedule('r1');
    const sourceless = await schedule('r1', true);
    expect(await update(v2)).toBe('applied');
    expect(await routinesOf('r1')).toEqual([]);
    expect(storedText('r1')).toBe(textOf('One'));
    expect((await byId(mine))?.enabled).toBe(true);
    expect((await byId(sourceless))?.enabled).toBe(true);
    expect(await update(v3)).toBe('applied');
    expect(await routinesOf('r1')).toEqual([]);
    expect(storedText('r1')).toBe(textOf('One'));
    // Once the person's schedule and its workflow are gone, it installs.
    await service.delete({ id: mine, workflow: true });
    expect((await review(v4)).workflows.added).toEqual(['One, fourth']);
    expect(await update(v4)).toBe('applied');
    expect(storedText('r1')).toBe(textOf('One, fourth'));
  });

  it('a chat routine whose workflow version is skipped stays, recorded as it was', async () => {
    await copyOf(await version([workflow('r1', 'One')]));
    const mine = await schedule('r1');
    expect(await update(await version([chat('r1', 'Ask.')]))).toBe('applied');
    const before = await only('r1');
    const recorded = (await installedFrom())?.partHashes.routines;
    expect(await update(await version([workflow('r1', 'One, third')]))).toBe(
      'applied',
    );
    expect(await only('r1')).toEqual(before);
    expect((await installedFrom())?.partHashes.routines).toEqual(recorded);
    expect((await byId(mine))?.enabled).toBe(true);
    // So its removal is listed, not silent.
    expect((await review(await version([]))).removed).toEqual(['Ask.']);
  });

  it('a routine left without its workflow gets it again, and a half-deleted document never blocks one', async () => {
    const [v1, v2] = [await version(V1), await version(V2)];
    await copyOf(v1);
    deleteStoredPipeline(pipelineOf('r1'));
    // A removal that stopped between the workflow and its routine.
    deleteStoredPipeline(pipelineOf('r3'));
    // What a process that died inside the store's own write leaves.
    writeFileSync(
      join(getUserPipelinesDir(), `${pipelineOf('r4')}.yaml`),
      textOf('Four, from a dead write'),
    );
    expect(await update(v2)).toBe('applied');
    expect(storedText('r1')).toBe(textOf('One again'));
    expect(metadataOf('r1')).toMatchObject({
      owner: SHARED_WORKFLOW_OWNER,
      ownerAutomationId: (await only('r1')).id,
    });
    expect(storedText('r4')).toBe(textOf('Four'));
    await only('r4');
    expect(await routinesOf('r3')).toEqual([]);
  });

  // CAN-9550 slice 4: nothing runs a shared workflow before the person has
  // reviewed it and turned a routine of it on.
  describe('held for review', () => {
    const one = (title: string): SharedBotRoutine => workflow('r1', title);
    const made: string[] = [];
    let executionsDir: string;
    let runRuntime: DesktopCanopyDispatcher;
    let parentId: string;
    let bundled: string | undefined;

    beforeAll(async () => {
      // The steps run for real: the fixture catalog has no built-in actions.
      bundled = process.env.CANOPY_BUNDLED_RESOURCES_DIR;
      process.env.CANOPY_BUNDLED_RESOURCES_DIR = join(
        process.cwd(),
        'packages/desktop-shared/resources',
      );
      // Own the ledger so held-workflow execution needs no external daemon.
      runRuntime = createDesktopRuntime({
        operationAdapter: createCoreOperationAdapter({
          ledgerPath: (): string =>
            join(world.root, 'held-workflow-ledger', 'operations.sqlite'),
        }),
      });
      setDesktopCanopyRuntime(runRuntime);
      const { createElectronExecutionRuntime } =
        await import('../../pipelines/execution-runtime');
      executionsDir = createElectronExecutionRuntime().executionsDir;
      service.configure({
        getMainWindow: () => null,
        ensureAppAdvisorWindow: () => Promise.reject(new Error('No window.')),
        sendAppAdvisorWindowCommand: () => undefined,
      });
    });
    afterAll(async () => {
      setDesktopCanopyRuntime(runtime);
      await runRuntime.shutdown();
      process.env.CANOPY_BUNDLED_RESOURCES_DIR = bundled;
    });
    afterEach(() => {
      for (const id of made.splice(0)) deleteStoredPipeline(id);
    });

    /** What the Run button, an agent, a hook and a schedule all call. */
    const run = async (
      pipelineId: string,
      inputs: Record<string, string> = { bot_id: botId },
    ): Promise<PipelineExecutionStartResult> => {
      const { startPipelineExecutionFromMain } =
        await import('../../pipelines/pipeline-handlers');
      const pipeline = getStoredPipelineBySource('user', pipelineId).data
        ?.content;
      if (!pipeline) throw new Error('No workflow.');
      return startPipelineExecutionFromMain({
        pipeline,
        options: {
          pipelineId,
          inputs,
          scope: 'global',
          initiationSource: 'automation',
          executionContext: 'personal',
        },
        getWindow: () => null,
      });
    };
    /** The person's own workflow, run by hand, with r1's as its child. */
    const runParent = async (): Promise<ExecutionState> => {
      const started = await run(parentId, {});
      if (!started.success) throw new Error(started.error);
      return waitForExecution(executionsDir, started.data.id);
    };
    const parentOf = async (): Promise<void> => {
      parentId = await world.saveUserPipeline(
        [
          'pipeline:',
          '  name: My own workflow',
          '  scope: global',
          '  on: dispatch',
          '  jobs:',
          '    call:',
          '      steps:',
          '        - id: child',
          '          uses: builtin/run-pipeline',
          '          with:',
          `            pipeline: ${pipelineOf('r1')}`,
          `            inputs: '{"bot_id":"${botId}"}'`,
          '',
        ].join('\n'),
        `own-${randomUUID().slice(0, 8)}`,
      );
      made.push(parentId);
    };
    const expectHeld = async (
      error = REVIEW_HOLD_WORKFLOW_MESSAGE,
    ): Promise<void> => {
      expect(await run(pipelineOf('r1'))).toEqual({ success: false, error });
      const parent = await runParent();
      expect(parent.status).toBe('failure');
      expect(JSON.stringify(parent)).toContain(error);
    };
    const expectRuns = async (): Promise<void> => {
      expect(await run(pipelineOf('r1'))).toMatchObject({ success: true });
      // The child started; its step needs an app window, which isn't here.
      expect(JSON.stringify(await runParent())).toContain(
        '"error":"Child workflow failed"',
      );
    };
    const formSave = async (
      id: string,
      change: Record<string, unknown>,
    ): Promise<unknown> => {
      const { name, schedule: at, action } = (await byId(id)) ?? {};
      return invokeIpc(IPC_CHANNELS.automationsUpdate, {
        id,
        name,
        schedule: at,
        action,
        ifCommand: '',
        enabled: false,
        ...change,
      });
    };

    it('after Add and after an Update, its workflow runs neither directly nor as a child until the person turns a routine of it on', async () => {
      const [v1, v2] = [
        await version([one('One')]),
        await version([one('Two')]),
      ];
      await copyOf(v1, false);
      await parentOf();
      await expectHeld();
      const { id } = await only('r1');
      expect(
        await invokeIpc(IPC_CHANNELS.automationsRunNow, { id }),
      ).toMatchObject({ ok: false, error: REVIEW_HOLD_RUN_MESSAGE });
      await turnOn(id);
      await expectRuns();
      // Off is the person's own choice by now, not the hold.
      await service.update({ id, enabled: false });
      await expectRuns();

      const mine = await schedule('r1');
      expect(await update(v2)).toBe('applied');
      await expectHeld();
      // What a restarted app reads says the same.
      expect(
        reviewHeldWorkflowRefusal(
          await new AutomationsService().allActivities(),
          pipelineOf('r1'),
        ),
      ).toBe(REVIEW_HOLD_WORKFLOW_MESSAGE);
      // Any one routine of it is enough: they run the same text.
      await turnOn(mine);
      await expectRuns();
      expect((await byId(id))?.reviewHold).toBe('shared-bot');
    }, 60_000);

    it('a workflow an Add saved before it stopped is held by its id alone, and the retry finishes it', async () => {
      const v1 = await version([one('One')]);
      await copyOf(v1, false);
      await parentOf();
      const { id } = await only('r1');
      await service.delete({ id, workflow: true });
      const [routine] = v1.document.routines;
      if (routine?.action.kind !== 'workflow') throw new Error('No workflow.');
      await sharedWorkflowStores.savePipeline({
        pipelineId: pipelineOf('r1'),
        name: 'One',
        rawContent: routine.action.pipeline.rawPipeline,
      });
      await expectHeld(REVIEW_HOLD_UNFINISHED_MESSAGE);
      await installSharedBotWorkflowRoutine(
        botId,
        `add-${botId}`,
        { ...routine, action: routine.action },
        { ...sharedWorkflowStores, createRoutine: createSharedBotRoutine },
      );
      await expectHeld();
      await turnOn((await only('r1')).id);
      await expectRuns();
    }, 60_000);

    it('nothing but the turn-on ends the hold: no new schedule, retarget, duplicate, cloud move or delete that keeps the workflow', async () => {
      const [v1, v2] = [
        await version([one('One')]),
        await version([one('Two')]),
      ];
      await copyOf(v1);
      const mine = await schedule('r1');
      await parentOf();
      const other = await service.create({
        name: 'My other schedule',
        schedule: { kind: 'cron', expression: '0 8 * * 1', timezone: 'local' },
        action: {
          type: 'worktree_pipeline',
          target: { kind: 'global' },
          pipelineId: parentId,
          pipelineSource: 'user',
        },
        enabled: false,
        executionContext: 'personal',
      });
      const otherId = other.ok ? (other.activity?.id ?? '') : '';
      expect(await update(v2)).toBe('applied');
      const { id, action } = await only('r1');
      const refused = { ok: false, error: REVIEW_HOLD_WORKFLOW_MESSAGE };
      try {
        await expect(schedule('r1')).rejects.toThrow(
          REVIEW_HOLD_WORKFLOW_MESSAGE,
        );
        await expect(schedule('r1', true)).rejects.toThrow(
          REVIEW_HOLD_WORKFLOW_MESSAGE,
        );
        expect(await formSave(otherId, { action })).toEqual(refused);
        expect(
          await invokeIpc(PIPELINE_CHANNELS.DUPLICATE, pipelineOf('r1')),
        ).toEqual({ success: false, error: REVIEW_HOLD_WORKFLOW_MESSAGE });
        expect(await service.moveScheduleToCloud(mine)).toMatchObject({
          ok: false,
          error: REVIEW_HOLD_MOVE_MESSAGE,
        });
        // The routine may go while the person's own held schedule stays.
        expect(await service.delete({ id })).toMatchObject({ ok: true });
        expect(await service.delete({ id: mine })).toEqual({
          ok: false,
          error: REVIEW_HOLD_DELETE_MESSAGE,
        });
        expect(await service.delete({ id: mine, keepPipeline: true })).toEqual({
          ok: false,
          error: REVIEW_HOLD_DELETE_MESSAGE,
        });
        await expectHeld();
        // Its workflow's own Delete removes both.
        expect(
          await service.delete({ id: mine, workflow: true }),
        ).toMatchObject({ ok: true });
        expect(storedText('r1')).toBeUndefined();
      } finally {
        await service.delete({ id: otherId });
      }
    }, 60_000);

    it('deletes a held workflow before its last routine, so a delete that stops leaves both', async () => {
      await copyOf(await version([one('One')]));
      const mine = await schedule('r1');
      expect(await update(await version([one('Two')]))).toBe('applied');
      const { id } = await only('r1');
      await service.delete({ id: mine });
      const dispatch =
        await import('../../canopy-runtime/pipeline-definition-dispatch');
      const stopped = jest
        .spyOn(dispatch, 'deleteUserPipeline')
        .mockResolvedValueOnce({ success: false, error: 'stopped' });
      expect(await service.delete({ id })).toMatchObject({ ok: false });
      expect(stopped).toHaveBeenCalledTimes(1);
      expect(await byId(id)).toMatchObject({ reviewHold: 'shared-bot' });
      expect(storedText('r1')).toBe(textOf('Two'));
      expect(await service.delete({ id })).toMatchObject({ ok: true });
      expect(storedText('r1')).toBeUndefined();
      expect(await byId(id)).toBeUndefined();
      // One that stopped once the workflow was gone is finished by a retry.
      expect(
        await update(await version([one('One'), workflow('r2', 'Two')])),
      ).toBe('applied');
      const left = await only('r2');
      deleteStoredPipeline(pipelineOf('r2'));
      expect(await service.delete({ id: left.id })).toMatchObject({ ok: true });
      expect(await byId(left.id)).toBeUndefined();
    });

    it("the edit form saves a held workflow's schedules, off and held; only the switch turns one on", async () => {
      await copyOf(await version([one('One')]));
      const mine = await schedule('r1');
      const sourceless = await schedule('r1', true);
      expect(await update(await version([one('Two')]))).toBe('applied');
      await parentOf();
      const { id } = await only('r1');
      const later = {
        kind: 'cron',
        expression: '30 6 * * 2',
        timezone: 'local',
      };
      for (const held of [id, mine]) {
        const before = await byId(held);
        if (before?.action.type !== 'worktree_pipeline')
          throw new Error('No workflow schedule.');
        const inputs = { bot_id: botId, extra: 'mine' };
        expect(
          await formSave(held, {
            name: 'Renamed',
            schedule: later,
            action: { ...before.action, inputs },
          }),
        ).toMatchObject({ ok: true });
        const saved = {
          name: 'Renamed',
          schedule: later,
          enabled: false,
          reviewHold: 'shared-bot',
          action: { ...before.action, inputs },
        };
        expect(await byId(held)).toMatchObject(saved);
        // A form opened before the Update still says on.
        for (const change of [{}, { action: undefined }])
          expect(await formSave(held, { enabled: true, ...change })).toEqual({
            ok: false,
            error: REVIEW_HOLD_SAVE_MESSAGE,
          });
        for (const action of [
          { ...before.action, pipelineId: parentId },
          { ...before.action, pipelineSource: undefined },
        ])
          expect(await formSave(held, { action })).toEqual({
            ok: false,
            error: REVIEW_HOLD_WORKFLOW_ACTION_MESSAGE,
          });
        expect(
          await service.update({
            id: held,
            action: { type: 'app_advisor_prompt', botId, prompt: 'Hello.' },
          }),
        ).toEqual({ ok: false, error: REVIEW_HOLD_WORKFLOW_ACTION_MESSAGE });
        expect(await byId(held)).toMatchObject(saved);
      }
      // One saved with no source may name this workflow, and only this one.
      const { action } = (await byId(sourceless)) ?? {};
      for (const [pipelineSource, ok] of [
        ['project', false],
        ['user', true],
      ])
        expect(
          await formSave(sourceless, { action: { ...action, pipelineSource } }),
        ).toMatchObject({ ok });
      await turnOn(id);
      expect(
        await formSave(id, { enabled: true, name: 'Again' }),
      ).toMatchObject({ ok: true });
      expect(await byId(id)).toMatchObject({ name: 'Again', enabled: true });
    });
  });
});

describe('packaged installs shared as their workflow (CAN-6455)', () => {
  const REMOTE_ID = 'public-golden-chat-package';
  const PUBLIC_PREFIX = `/api/v1/public-shares/automations/${REMOTE_ID}/package`;
  const UPLOADS = '/api/v1/pipeline-packages/uploads';
  const hex = (text: string): string =>
    createHash('sha256').update(text, 'utf8').digest('hex');
  const blobs = new Map<string, Uint8Array>();
  const blob = (text: string): { sha256: string; size: number } => {
    const bytes = new TextEncoder().encode(text);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    blobs.set(sha256, bytes);
    return { sha256, size: bytes.byteLength };
  };
  const skill = blob(
    '---\nname: triage\ndescription: Triage issues\n---\nTriage the issues.\n',
  );
  // A chat automation's package: one skill its native prompt binds.
  const installed: PipelinePackageManifestV1 = {
    version: 1,
    pipelineContentHash: 'a'.repeat(64),
    resources: [
      {
        id: 'skill-triage',
        kind: 'standalone_skill',
        displayName: 'triage',
        sourceLabel: 'Custom',
        sourceVisibility: 'private',
        invocationKeys: ['triage'],
        dependencyResourceIds: [],
        trees: [
          {
            provider: 'claude',
            runtimeKind: 'standalone_skill',
            rootName: 'triage',
            entries: [{ path: 'SKILL.md', ...skill, mode: 'read' }],
          },
        ],
      },
    ],
    bindings: [
      { jobId: 'automation', stepId: 'action', resourceIds: ['skill-triage'] },
    ],
    environmentRequirements: [],
    totalFiles: 1,
    totalBytes: skill.size,
  };
  const installedDigest = computePipelinePackageDigestSync(installed);
  /** What the golden cloud was asked to publish, in order. */
  const prepared: PipelinePackageManifestV1[] = [];
  const uploadedBlobs: Array<{ sha256: string; bytes: Uint8Array }> = [];
  let restoreFetch: (() => void) | undefined;

  beforeAll(async () => {
    const { registerAutomationsHandlers } =
      await import('../../ipc/automations');
    registerAutomationsHandlers({
      getMainWindow: () => null,
      getAppAdvisorWindow: () => null,
      openAppAdvisorWindow: () =>
        Promise.reject(new Error('No window in this golden.')),
      ensureAppAdvisorWindow: () =>
        Promise.reject(new Error('No window in this golden.')),
      sendAppAdvisorWindowCommand: () => undefined,
    });
    // The golden cloud also serves this public share's package and accepts
    // package uploads, which no other case here reaches.
    const goldenFetch = global.fetch;
    const reply = (status: number, body: unknown): Response =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    global.fetch = async (input, init): Promise<Response> => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname;
      if (method === 'GET' && path === PUBLIC_PREFIX)
        return url.searchParams.get('expectedPackageDigest') === installedDigest
          ? reply(200, { digest: installedDigest, manifest: installed })
          : reply(404, { error: 'Not found' });
      if (method === 'GET' && path.startsWith(`${PUBLIC_PREFIX}/blobs/`)) {
        const bytes = blobs.get(path.slice(PUBLIC_PREFIX.length + 7));
        return bytes
          ? new Response(Buffer.from(bytes), { status: 200 })
          : reply(404, { error: 'Not found' });
      }
      if (method === 'POST' && path === UPLOADS) {
        const body = JSON.parse(
          typeof init?.body === 'string' ? init.body : '{}',
        ) as {
          manifest: PipelinePackageManifestV1;
        };
        prepared.push(body.manifest);
        // The cloud holds none of the files yet.
        return reply(200, {
          uploadId: `golden-upload-${prepared.length}`,
          expiresAt: '2099-01-01T00:00:00.000Z',
          missingBlobs: [
            ...new Set(
              body.manifest.resources.flatMap((resource) =>
                resource.trees.flatMap((tree) =>
                  tree.entries.map((entry) => entry.sha256),
                ),
              ),
            ),
          ],
        });
      }
      const blobPut =
        /^\/api\/v1\/pipeline-packages\/uploads\/[^/]+\/blobs\/([^/]+)$/.exec(
          path,
        );
      if (method === 'PUT' && blobPut) {
        const body = init?.body;
        uploadedBlobs.push({
          sha256: decodeURIComponent(blobPut[1] ?? ''),
          bytes: new Uint8Array(body instanceof Uint8Array ? body : []),
        });
        return new Response(null, { status: 204 });
      }
      const commit =
        /^\/api\/v1\/pipeline-packages\/uploads\/([^/]+)\/commit$/.exec(path);
      if (method === 'POST' && commit) {
        const manifest = prepared[prepared.length - 1];
        // The cloud computes the digest from what it was given.
        return manifest
          ? reply(200, {
              uploadId: decodeURIComponent(commit[1] ?? ''),
              digest: computePipelinePackageDigestSync(manifest),
              package: {},
            })
          : reply(409, { error: 'Nothing prepared' });
      }
      return goldenFetch(input, init);
    };
    restoreFetch = (): void => {
      global.fetch = goldenFetch;
    };
  });

  afterAll(() => restoreFetch?.());

  it('shares a packaged install as its workflow through automations:capability-package:commit (CAN-6455)', async () => {
    const packageRef = { version: 1 as const, digest: installedDigest };
    let automationId = '';
    let workflowId = '';
    try {
      // Installing a shared chat automation with a package, as the install
      // dialog does: create it (it converts to a workflow it owns,
      // CAN-5479), then install its package pinned to the chat it shows.
      const created = (await invokeIpc(IPC_CHANNELS.automationsCreate, {
        name: 'Golden packaged chat',
        schedule: { kind: 'cron', expression: '0 * * * *', timezone: 'local' },
        action: {
          type: 'worktree_prompt',
          workspaceId: GOLDEN_WORKSPACE_ID,
          prompt: 'Run /triage on new issues',
        },
        enabled: false,
        installedFrom: {
          remoteId: REMOTE_ID,
          contentHash: 'c'.repeat(64),
          installedAt: '2026-11-13T00:00:00.000Z',
          sourceKind: 'public',
          capabilityPackage: packageRef,
        },
      })) as { ok: boolean; error?: string; activity?: ScheduledActivity };
      expect(created.error).toBeUndefined();
      const shown = created.activity;
      automationId = shown?.id ?? '';
      expect(shown?.action.type).toBe('worktree_prompt');
      const chatHash = hex(
        JSON.stringify({ name: shown?.name, action: shown?.action }),
      );
      await invokeIpc(IPC_CHANNELS.automationsCapabilityPackageInstall, {
        remoteId: REMOTE_ID,
        localAutomationId: automationId,
        packageRef,
        localContentHash: chatHash,
        source: 'public',
        publicShare: true,
      });
      const saved = (await getAutomationsService().allActivities()).find(
        (activity) => activity.id === automationId,
      );
      expect(saved?.action.type).toBe('worktree_pipeline');
      workflowId =
        (saved === undefined ? undefined : scheduledUserPipelineId(saved)) ??
        '';
      const workflow = readFileSync(
        getStoredPipelinePath(workflowId).data ?? '',
        'utf8',
      );

      const commit = async (
        request: Record<string, unknown>,
      ): Promise<{
        result: ShareOperationResult<unknown>;
        uploads: number;
      }> => {
        prepared.length = 0;
        uploadedBlobs.length = 0;
        const result = (await invokeIpc(
          IPC_CHANNELS.automationsCapabilityPackageCommit,
          {
            localAutomationId: automationId,
            packageRef,
            expectedPackageContentHash: chatHash,
            ...request,
          },
        )) as ShareOperationResult<unknown>;
        return { result, uploads: prepared.length };
      };

      // The installed files, bound to the workflow's send step and keyed to
      // its YAML, published as a new package.
      const on = await commit({ reboundWorkflow: workflow });
      expect(on.result.ok).toBe(true);
      expect(prepared).toHaveLength(1);
      const rebound = prepared[0];
      expect(rebound?.bindings).toEqual([
        { jobId: 'chat', stepId: 'send', resourceIds: ['skill-triage'] },
      ]);
      expect(rebound?.resources).toEqual(installed.resources);
      expect(rebound?.pipelineContentHash).toBe(hex(workflow));
      // Its files came from the install's cache, byte for byte.
      expect(uploadedBlobs).toEqual([
        { sha256: skill.sha256, bytes: blobs.get(skill.sha256) },
      ]);
      const reboundDigest = on.result.ok
        ? (on.result.value as { capabilityPackage: { digest: string } })
            .capabilityPackage.digest
        : '';
      expect(reboundDigest).toBe(
        rebound ? computePipelinePackageDigestSync(rebound) : '',
      );
      expect(reboundDigest).not.toBe(installedDigest);

      // A workflow one character off the stored one is refused.
      const edited = await commit({ reboundWorkflow: `${workflow} ` });
      expect(edited).toMatchObject({ result: { ok: false }, uploads: 0 });

      // Without a workflow, the install's own package is shared unchanged.
      const chat = await commit({});
      expect(chat.result).toMatchObject({
        ok: true,
        value: { capabilityPackage: packageRef },
      });
      expect(prepared).toEqual([installed]);
    } finally {
      if (automationId)
        await invokeIpc(IPC_CHANNELS.automationsDelete, { id: automationId });
      if (workflowId) deleteStoredPipeline(workflowId);
    }
  });
});

describe('the inventory sync reads each checkout pipeline once (CAN-9395)', () => {
  // The very module objects discovery and the service call through, so the
  // spies below count their real calls.
  const fsPromises = jest.requireActual<typeof NodeFs>('node:fs').promises;
  const parseModule = jest.requireActual<{
    parsePipelineText: (text: string) => unknown;
  }>('@canopy/execution-engine/pipelines/parse-pipeline');
  const budgetModule = jest.requireActual<{
    measureSerializedBytes: (
      value: unknown,
      maxBytes: number,
    ) => { bytes: number; exceeded: boolean };
  }>('../../lib/serialized-size-budget');
  const realParse = parseModule.parsePipelineText;
  const spies: jest.SpyInstance[] = [];
  const written: string[] = [];

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    for (const file of written.splice(0)) rmSync(file, { force: true });
  });

  const pipelineYaml = (name: string, trigger: string, extra = ''): string =>
    [
      'pipeline:',
      `  name: ${name}`,
      '  on:',
      `    ${trigger}:`,
      '      inputs:',
      '        topic:',
      '          type: string',
      '          required: true',
      '  jobs:',
      '    build:',
      '      name: Build',
      '      steps:',
      '        - id: greet',
      '          name: Greet',
      '          run: echo "${{ inputs.topic }}"',
      extra,
      '',
    ].join('\n');

  /**
   * The golden worktree's checkout, holding `files` (prefixed so they sort
   * before its own pipelines) until the case ends. Only a registered
   * worktree's checkout passes the inventory's project check.
   */
  const checkout = (files: Record<string, string>): string => {
    const dir = join(world.worktreePath, '.canopy', 'pipelines');
    mkdirSync(dir, { recursive: true });
    for (const [file, text] of Object.entries(files)) {
      const target = join(dir, `can-9395-${file}`);
      writeFileSync(target, text);
      written.push(target);
    }
    return world.worktreePath;
  };

  const listStrict = async (
    cwd: string,
  ): Promise<{
    rows: { name: string }[];
    truncated: boolean;
  }> => {
    const { createStrictPipelineListPass, listPipelinesStrict } =
      await import('../../services/pipelines-service');
    // One inventory pass, as the sync runs it.
    const { pipelines, truncated } = await listPipelinesStrict(
      {
        workspaceLocalId: GOLDEN_WORKSPACE_ID,
        worktreeLocalId: GOLDEN_WORKTREE_ID,
        cwd,
      },
      createStrictPipelineListPass(),
    );
    return {
      rows: pipelines.filter((row) =>
        String(row.source).startsWith('can-9395-'),
      ),
      truncated,
    };
  };

  /** `run` values that serialize to about 1.5 MB from about 100 KB of YAML. */
  const sharedRunSteps = (count: number): string =>
    [
      '    amplified:',
      '      name: Amplified',
      '      steps:',
      `        - id: s0`,
      `          run: &long "${'x'.repeat(100_000)}"`,
      ...Array.from({ length: count - 1 }, (_, index) => [
        `        - id: s${index + 1}`,
        '          run: *long',
      ]).flat(),
    ].join('\n');

  const fixtures = {
    'alpha.yaml': pipelineYaml('Alpha', 'dispatch'),
    'beta.yaml': pipelineYaml('Beta', 'plan_ready'),
  };

  it('reads, parses and measures each listed document once, with the same rows', async () => {
    const cwd = checkout(fixtures);
    const texts = new Set(Object.values(fixtures));
    const parsed = new Set<unknown>();
    const read = jest.spyOn(fsPromises, 'readFile');
    spies.push(read);
    let parses = 0;
    spies.push(
      jest
        .spyOn(parseModule, 'parsePipelineText')
        .mockImplementation((text) => {
          const pipeline = realParse(text);
          if (texts.has(text)) {
            parses += 1;
            parsed.add(pipeline);
          }
          return pipeline;
        }),
    );
    const measure = jest.spyOn(budgetModule, 'measureSerializedBytes');
    spies.push(measure);

    const { rows, truncated } = await listStrict(cwd);

    const reads = read.mock.calls
      .map(([file]) => (typeof file === 'string' ? file : ''))
      .filter((file) => file.includes('can-9395-'));
    expect(truncated).toBe(false);
    expect(reads.sort()).toEqual([
      join(cwd, '.canopy', 'pipelines', 'can-9395-alpha.yaml'),
      join(cwd, '.canopy', 'pipelines', 'can-9395-beta.yaml'),
    ]);
    expect(parses).toBe(2);
    expect(
      measure.mock.calls.filter(([value]) => parsed.has(value)),
    ).toHaveLength(2);
    // Every listed row carries its definition: none is missing its document.
    expect(rows).toHaveLength(2);
    expect(rows).toMatchObject([
      {
        pipelineId: 'project--can-9395-alpha.yaml',
        name: 'Alpha',
        hasRequiredInputs: true,
        origin: 'project',
        triggerTypes: ['dispatch'],
      },
      {
        pipelineId: 'project--can-9395-beta.yaml',
        name: 'Beta',
        hasRequiredInputs: false,
        origin: 'project',
        triggerTypes: ['plan_ready'],
        planReadyInputs: { topic: { type: 'string', required: true } },
      },
    ]);
  });

  it('summarizes and normalizes the deep-frozen document discovery measured', async () => {
    const cwd = checkout(fixtures);
    const texts = new Set(Object.values(fixtures));
    const deepFreeze = (value: unknown): void => {
      if (value === null || typeof value !== 'object' || Object.isFrozen(value))
        return;
      Object.freeze(value);
      for (const child of Object.values(value)) deepFreeze(child);
    };
    spies.push(
      jest
        .spyOn(parseModule, 'parsePipelineText')
        .mockImplementation((text) => {
          const pipeline = realParse(text);
          if (texts.has(text)) deepFreeze(pipeline);
          return pipeline;
        }),
    );
    const frozen = await listStrict(cwd);
    spies.splice(0).forEach((spy) => spy.mockRestore());
    const plain = await listStrict(checkout(fixtures));

    expect(frozen.truncated).toBe(false);
    expect(frozen.rows).toHaveLength(2);
    expect(JSON.stringify(frozen.rows)).toBe(JSON.stringify(plain.rows));
  });

  it('refuses an alias-amplified document before it is listed', async () => {
    const env = Array.from(
      { length: 10 },
      (_, index) => `            K${index}: "${'y'.repeat(10_000)}"`,
    );
    const steps = Array.from({ length: 45 }, (_, index) => [
      `        - id: s${index}`,
      '          run: echo',
      index === 0 ? '          env: &env' : '          env: *env',
      ...(index === 0 ? env : []),
    ]).flat();
    const cwd = checkout({
      'alpha.yaml': pipelineYaml('Alpha', 'dispatch'),
      'bomb.yaml': [
        pipelineYaml('Bomb', 'dispatch'),
        '    amplified:',
        '      name: Amplified',
        '      steps:',
        ...steps,
        '',
      ].join('\n'),
    });

    const { rows, truncated } = await listStrict(cwd);

    expect(truncated).toBe(true);
    expect(rows.map((row) => row.name)).toEqual(['Alpha']);
  });

  it('stops listing once the scan-wide serialized budget is spent', async () => {
    // Workflow-only documents never reach the summary, so only discovery's
    // budget can stop the small pipeline that sorts after them.
    const amplified = (name: string): string =>
      [
        'pipeline:',
        `  name: ${name}`,
        '  on:',
        '    workflow: {}',
        '  jobs:',
        sharedRunSteps(15),
        '',
      ].join('\n');
    const cwd = checkout({
      'a1.yaml': amplified('A1'),
      'a2.yaml': amplified('A2'),
      'a3.yaml': amplified('A3'),
      'z.yaml': pipelineYaml('Zed', 'dispatch'),
    });

    const { rows, truncated } = await listStrict(cwd);

    expect(truncated).toBe(true);
    expect(rows.map((row) => row.name)).toEqual([]);
  });

  it('charges each summarized definition the size discovery recorded', async () => {
    const amplified = (name: string): string =>
      [pipelineYaml(name, 'dispatch'), sharedRunSteps(15), ''].join('\n');
    const cwd = checkout({
      'a1.yaml': amplified('A1'),
      'a2.yaml': amplified('A2'),
      'a3.yaml': amplified('A3'),
    });

    const { rows, truncated } = await listStrict(cwd);

    expect(truncated).toBe(true);
    expect(rows.map((row) => row.name)).toEqual(['A1', 'A2']);
  });

  it('drops a summary over the synced size limit', async () => {
    const inputs = Array.from({ length: 300 }, (_, index) => [
      `        input_${String(index).padStart(3, '0')}:`,
      '          type: string',
      `          description: "${'d'.repeat(60)}"`,
    ]).flat();
    const cwd = checkout({
      'alpha.yaml': pipelineYaml('Alpha', 'dispatch'),
      'wide.yaml': [
        'pipeline:',
        '  name: Wide',
        '  on:',
        '    plan_ready:',
        '      inputs:',
        ...inputs,
        '  jobs:',
        '    build:',
        '      name: Build',
        '      steps:',
        '        - id: done',
        '          run: echo done',
        '',
      ].join('\n'),
    });

    const { rows, truncated } = await listStrict(cwd);

    expect(truncated).toBe(true);
    expect(rows.map((row) => row.name)).toEqual(['Alpha']);
  });
});

describe("Electron main's owners (CAN-6003 part B)", () => {
  beforeAll(async () => {
    const { registerAutomationsHandlers } =
      await import('../../ipc/automations');
    registerAutomationsHandlers({
      getMainWindow: () => null,
      getAppAdvisorWindow: () => null,
      openAppAdvisorWindow: () =>
        Promise.reject(new Error('No window in this golden.')),
      ensureAppAdvisorWindow: () =>
        Promise.reject(new Error('No window in this golden.')),
      sendAppAdvisorWindowCommand: () => undefined,
    });
    (await import('../../ipc/open-in')).registerOpenInHandlers();
    (await import('../../ipc/workspaces')).registerWorkspaceHandlers(
      () => null,
      {
        dispatcher: runtime,
        resolveCaller: () => {
          throw new Error('No dispatcher read in these handlers.');
        },
      },
    );
  });

  it("answers App Advisor's workflow and automation reads exactly as the window's handlers", async () => {
    const pipelines = await import('../../pipelines/pipeline-handlers');
    const automations = await import('../../ipc/automations');
    const openIn = await import('../../ipc/open-in');
    const workspaces = await import('../../ipc/workspaces');
    const cases: Array<[string, unknown[], () => Promise<unknown>]> = [
      [PIPELINE_CHANNELS.LIST, [], () => pipelines.listPipelinesForCaller()],
      [
        PIPELINE_CHANNELS.GET,
        [world.userPipelineId],
        () => pipelines.getPipelineForCaller(world.userPipelineId),
      ],
      [
        PIPELINE_CHANNELS.GET,
        [{ source: 'bundled', id: GOLDEN_BUNDLED_PIPELINE_ID }],
        () =>
          pipelines.getPipelineForCaller({
            source: 'bundled',
            id: GOLDEN_BUNDLED_PIPELINE_ID,
          }),
      ],
      [
        PIPELINE_CHANNELS.GET,
        [
          {
            id: GOLDEN_PROJECT_PIPELINE_ID,
            cwd: world.worktreePath,
            filePath: projectFile(),
          },
        ],
        () =>
          pipelines.getPipelineForCaller({
            id: GOLDEN_PROJECT_PIPELINE_ID,
            cwd: world.worktreePath,
            filePath: projectFile(),
          }),
      ],
      [
        PIPELINE_CHANNELS.GET,
        ['missing-pipeline'],
        () => pipelines.getPipelineForCaller('missing-pipeline'),
      ],
      [
        PIPELINE_CHANNELS.SHARED_GET,
        [{ remoteId: GOLDEN_SHARED_REMOTE_ID }],
        () =>
          pipelines.getSharedPipelineForCaller({
            remoteId: GOLDEN_SHARED_REMOTE_ID,
          }),
      ],
      [
        PIPELINE_CHANNELS.DISCOVER_PROJECT,
        [world.worktreePath],
        () => pipelines.discoverProjectPipelinesForCaller(world.worktreePath),
      ],
      [
        PIPELINE_CHANNELS.DISCOVER_PROJECT,
        ['relative/path'],
        () => pipelines.discoverProjectPipelinesForCaller('relative/path'),
      ],
      [
        IPC_CHANNELS.worktreeGetPath,
        [{ projectId: GOLDEN_WORKSPACE_ID, worktreeId: GOLDEN_WORKTREE_ID }],
        () =>
          Promise.resolve(
            openIn.getWorktreePathForCaller({
              projectId: GOLDEN_WORKSPACE_ID,
              worktreeId: GOLDEN_WORKTREE_ID,
            }),
          ),
      ],
      [
        IPC_CHANNELS.workspaceReadSettingsData,
        [{ workspaceId: GOLDEN_WORKSPACE_ID }],
        () =>
          workspaces.readWorkspaceSettingsDataForCaller({
            workspaceId: GOLDEN_WORKSPACE_ID,
          }),
      ],
      [
        IPC_CHANNELS.automationsList,
        [{ scope: 'selected-context' }],
        () =>
          automations.listAutomationsForCaller({ scope: 'selected-context' }),
      ],
      [
        IPC_CHANNELS.automationsSharedList,
        [{}],
        () => automations.listSharedAutomationsForCaller({}),
      ],
      [
        IPC_CHANNELS.automationsSharedGet,
        [GOLDEN_AUTOMATION_SHARE_ID],
        () =>
          automations.getSharedAutomationForCaller(GOLDEN_AUTOMATION_SHARE_ID),
      ],
      [
        IPC_CHANNELS.automationsSharedPipelinePinResolve,
        [{ remoteId: GOLDEN_SHARED_REMOTE_ID }],
        () =>
          automations.resolveSharedPipelinePinForCaller({
            remoteId: GOLDEN_SHARED_REMOTE_ID,
          }),
      ],
    ];
    // The first list starts the once-only curated catalog sync; settle it so
    // both calls see the same catalog.
    await invokeIpc(PIPELINE_CHANNELS.LIST);
    for (const [channel, args, owner] of cases) {
      const fromWindow = await capture(() => invokeIpc(channel, ...args));
      expect([channel, await capture(owner)]).toEqual([channel, fromWindow]);
    }
  });

  it('changes a shared automation audience without publishing its edited schedule or prompt', async () => {
    const service = getAutomationsService();
    const schedule: AutomationTrigger = {
      kind: 'cron',
      expression: '0 16 * * *',
      timezone: 'local',
    };
    const action = {
      type: 'app_advisor_prompt' as const,
      prompt: 'Local v2',
      plugins: [],
    };
    const name = 'Golden automation with unpublished edits';
    const created = await service.create({
      name,
      action,
      schedule,
      enabled: false,
    });
    if (!created.ok) throw new Error(created.error);
    const activity = created.activity;
    if (!activity) throw new Error('Schedule was not created.');
    const remoteId = randomUUID();
    const owner = {
      type: 'organization' as const,
      id: randomUUID(),
      name: 'Golden organization',
    };
    const updatedAt = '2026-12-10T00:00:00.000Z';
    const share: SharedAutomationDetail = {
      id: remoteId,
      contentHash: 'a'.repeat(64),
      shareScope: 'private',
      owner: { type: 'user', id: 'golden-author', name: null },
      createdBy: { id: 'golden-author', name: null, email: null },
      name: 'Published v1',
      description: '',
      actionType: 'app_advisor_prompt',
      triggerKind: 'cron',
      createdAt: updatedAt,
      updatedAt,
      canUpdate: true,
      canDelete: true,
      automation: {
        version: 1,
        name: 'Published v1',
        description: '',
        hasRunCondition: false,
        trigger: { ...schedule, expression: '0 9 * * *' },
        action: { ...action, prompt: 'Published v1' },
      },
    };
    const moved: SharedAutomationDetail = {
      ...share,
      shareScope: 'organization',
      owner,
    };
    const link = {
      remoteId,
      contentHash: share.contentHash,
      localContentHash: 'b'.repeat(64),
      shareScope: share.shareScope,
      sharedAt: updatedAt,
    };
    const capability = jest
      .spyOn(cloudClient, 'assertCanopyCloudCapability')
      .mockResolvedValue(undefined);
    const cloud = jest
      .spyOn(cloudClient, 'requestCanopyCloudJson')
      .mockResolvedValueOnce(share)
      .mockResolvedValueOnce(moved);
    const destination = jest
      .spyOn(resourceShareContext, 'assertResourceShareDestination')
      .mockResolvedValue({ kind: 'organization', organizationId: owner.id });
    try {
      expect(await service.setActivityRemoteMetadata(activity.id, link)).toBe(
        true,
      );
      expect(
        await invokeIpc(IPC_CHANNELS.automationsSharedUpdate, {
          activityId: activity.id,
          automationId: remoteId,
          keepsPublishedContent: true,
          expectedContentHash: share.contentHash,
          shareScope: 'organization',
          organizationId: owner.id,
          automation: { ...share.automation, name, trigger: schedule, action },
        }),
      ).toEqual({ ok: true, value: moved });
      expect(
        cloud.mock.calls.map(([path, options]) => [
          path.split('/').at(-1),
          options?.method ?? 'GET',
        ]),
      ).toEqual([
        [remoteId, 'GET'],
        [remoteId, 'PUT'],
      ]);
      const body = cloud.mock.calls[1]?.[1]?.body;
      if (typeof body !== 'string')
        throw new Error('Expected a JSON PUT body.');
      expect(JSON.parse(body)).toEqual({
        automation: share.automation,
        expectedContentHash: share.contentHash,
        shareScope: 'organization',
        organizationId: owner.id,
      });
      expect(
        (await service.allActivities()).find(
          (entry) => entry.id === activity.id,
        ),
      ).toMatchObject({
        name,
        schedule: activity.schedule,
        action: activity.action,
        remote: { ...link, shareScope: 'organization' },
      });
    } finally {
      destination.mockRestore();
      cloud.mockRestore();
      capability.mockRestore();
      await service.delete({ id: activity.id });
    }
  });
});

// The route provider is set once per process, so the two route describes
// below share it, and each case sets the route it sends to.
let goldenRoute: PipelineDefinitionWriteRoute | null = null;
beforeAll(() => {
  setPipelineDefinitionRouteProvider(() => goldenRoute);
});

type ProvenanceRow = Pick<WorkflowProvenanceEvent, 'change' | 'actor' | 'via'>;

/** A log's rows without their times, which differ between twin saves. */
function provenanceRows(
  events: readonly WorkflowProvenanceEvent[] | undefined,
): ProvenanceRow[] {
  return (events ?? []).map(({ change, actor, via }) => ({
    change,
    actor,
    via,
  }));
}

/** A person's new workflow, saved in process; its id. */
async function savedPipeline(name: string): Promise<string> {
  const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
    name,
    description: '',
    icon: '',
    content: parsePipelineText(GOLDEN_USER_PIPELINE_YAML),
  })) as IPCResult<PipelineInfo>;
  return saved.data?.id ?? '';
}

describe("the workflow page's copy on a daemon route (CAN-7507)", () => {
  const seen: unknown[] = [];
  const keyOf = (params: { _meta?: { idempotencyKey?: string } }): string =>
    params._meta?.idempotencyKey ?? '';
  const unused = (): Promise<never> =>
    Promise.reject(new Error('Not sent in this case.'));

  beforeEach(() => {
    seen.length = 0;
    goldenRoute = {
      serves: (operation): boolean =>
        operation === 'duplicate' || operation === 'upsert',
      claimsOwnerBeforeCommit: (operation): boolean =>
        operation === 'duplicate' || operation === 'upsert',
      clientInstanceId: 'golden-route',
      upsert: (
        params,
        options,
      ): ReturnType<PipelineDefinitionWriteRoute['upsert']> => {
        seen.push(
          pendingDefinitionOwner(
            pipelineDefinitionOwnerKey('golden-route', keyOf(params)),
          ),
        );
        return runtime.instruction('core.pipeline.definition.upsert', params, {
          caller: PIPELINE_DEFINITION_DESKTOP_CALLER,
          metadata: options?.metadata ?? {},
        });
      },
      duplicate: (
        params,
        options,
      ): ReturnType<PipelineDefinitionWriteRoute['duplicate']> => {
        seen.push(
          pendingDefinitionOwner(
            pipelineDefinitionOwnerKey('golden-route', keyOf(params)),
          ),
        );
        return runtime.instruction(
          'core.pipeline.definition.duplicate',
          params,
          {
            caller: PIPELINE_DEFINITION_DESKTOP_CALLER,
            metadata: options?.metadata ?? {},
          },
        );
      },
      delete: unused,
      setEnabled: unused,
      import: unused,
    };
  });
  afterEach(() => {
    goldenRoute = null;
  });

  it('registers the owner it records for a routed copy, before the copy commits', async () => {
    const copied = (await invokeIpc(
      PIPELINE_CHANNELS.DUPLICATE,
      GOLDEN_BUNDLED_PIPELINE_ID,
    )) as IPCResult<PipelineInfo>;
    expect(copied).toMatchObject({ success: true });
    expect(seen).toEqual([{ owner: 'personal', agentAuthor: null }]);
    goldenRoute = null;
    const id = copied.data?.id ?? '';
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  it('registers the owner it records for a routed copy of a project file, before the save commits', async () => {
    const copied = (await invokeIpc(PIPELINE_CHANNELS.DUPLICATE, {
      id: GOLDEN_PROJECT_PIPELINE_ID,
      cwd: world.worktreePath,
      filePath: projectFile(),
    })) as IPCResult<PipelineInfo>;
    expect(copied).toMatchObject({ success: true });
    expect(seen).toEqual([{ owner: 'personal', agentAuthor: null }]);
    goldenRoute = null;
    const id = copied.data?.id ?? '';
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  it("records a routed copy's provenance as the same copy records it in process (CAN-7507)", async () => {
    const copy = async (): Promise<string> => {
      const copied = (await invokeIpc(
        PIPELINE_CHANNELS.DUPLICATE,
        GOLDEN_BUNDLED_PIPELINE_ID,
      )) as IPCResult<PipelineInfo>;
      expect(copied).toMatchObject({ success: true });
      return copied.data?.id ?? '';
    };
    const logged = (id: string): ProvenanceRow[] =>
      provenanceRows(
        readPipelineLocalMetadata({ type: 'stored', source: 'user', value: id })
          .workflowProvenance?.events,
      );
    const route = goldenRoute;
    goldenRoute = null;
    const localId = await copy();
    goldenRoute = route;
    let routedId = '';
    try {
      routedId = await copy();
    } finally {
      goldenRoute = null;
    }
    expect(logged(routedId)).toEqual(logged(localId));
    expect(logged(routedId)).toMatchObject([
      { change: 'created', actor: { kind: 'person' } },
    ]);
    expect(
      readPipelineLocalMetadata({
        type: 'stored',
        source: 'user',
        value: routedId,
      }).owner,
    ).toBe('personal');
    for (const id of [routedId, localId])
      expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
        success: true,
      });
  });
});

describe('share links on a route that serves them without the method (CAN-7524)', () => {
  afterEach(() => {
    goldenRoute = null;
  });

  it('refuses a share link set or clear definitely, sends nothing and leaves the link as it was', async () => {
    const id = await savedPipeline('Golden unserved share link');
    const remoteId = `golden-share-${randomUUID()}`;
    const link = {
      accountId: 'golden-account',
      remoteId,
      contentHash: 'sha256:golden',
      shareScope: 'private' as const,
      sharedAt: '2026-12-02T10:00:00.000Z',
    };
    expect(await setPipelineDefinitionRemoteLink(id, link)).toMatchObject({
      success: true,
    });
    const sent: string[] = [];
    const unused = (operation: string) => (): Promise<never> => {
      sent.push(operation);
      return Promise.reject(new Error('Not sent in this case.'));
    };
    goldenRoute = {
      serves: (operation): boolean =>
        operation === 'remoteSet' || operation === 'remoteClear',
      clientInstanceId: 'golden-route',
      upsert: unused('upsert'),
      duplicate: unused('duplicate'),
      delete: unused('delete'),
      setEnabled: unused('setEnabled'),
      import: unused('import'),
    };
    const refusal = {
      success: false,
      error: 'This host cannot record share links.',
    };
    expect(
      await setPipelineDefinitionRemoteLink(id, {
        ...link,
        contentHash: 'sha256:newer',
        sharedAt: '2026-12-03T10:00:00.000Z',
      }),
    ).toEqual(refusal);
    expect(await clearPipelineDefinitionRemoteLinks(remoteId)).toEqual(refusal);
    expect(sent).toEqual([]);
    goldenRoute = null;
    expect(getStoredPipeline(id).data?.info.remote).toEqual(link);
    expect(await clearPipelineDefinitionRemoteLinks(remoteId)).toEqual({
      success: true,
      data: 1,
    });
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });
});

describe("an agent's writes and a rollback on a daemon route (CAN-7507)", () => {
  let golden: PipelineDefinitionWriteRoute;
  const registered: unknown[] = [];
  let afterCommit: (() => void) | undefined;
  const keyOf = (params: { _meta?: { idempotencyKey?: string } }): string =>
    params._meta?.idempotencyKey ?? '';
  const unused = (): Promise<never> =>
    Promise.reject(new Error('Not sent in this case.'));
  // Built in each case: the golden world exists only once its beforeAll ran.
  const agent = (): ReturnType<typeof goldenWorktreeActionRuntime> =>
    goldenWorktreeActionRuntime(world.worktreePath);
  const metadata = (id: string): ReturnType<typeof readPipelineLocalMetadata> =>
    readPipelineLocalMetadata({ type: 'stored', source: 'user', value: id });

  beforeEach(() => {
    registered.length = 0;
    afterCommit = undefined;
    // A daemon serving revision 2: it raises an edit's owner effect with the
    // write's key before it commits through this process's core.
    golden = {
      serves: (operation): boolean => operation === 'upsert',
      claimsOwnerBeforeCommit: (operation): boolean => operation === 'upsert',
      clientInstanceId: 'golden-route',
      upsert: async (
        params,
        options,
      ): ReturnType<PipelineDefinitionWriteRoute['upsert']> => {
        const ownerKey = pipelineDefinitionOwnerKey(
          'golden-route',
          keyOf(params),
        );
        registered.push(pendingDefinitionOwner(ownerKey));
        if (params.definitionId !== null)
          await answerDaemonDefinitionOwnerRequest(
            {
              requestId: `golden-effects-${keyOf(params)}`,
              executionId: 'core:pipeline-definitions',
              jobId: '_run',
              stepId: '_run',
              childExecutionId: null,
              attempt: 0,
              iteration: 0,
              owner: null,
              deadlineAt: new Date(Date.now() + 60_000).toISOString(),
              request: {
                action: 'owner.definition.effects',
                op: 'upsert',
                phase: 'beforeCommit',
                definitionId: params.definitionId,
                ownerKey,
              },
            },
            new AbortController().signal,
          );
        const result = await runtime.instruction(
          'core.pipeline.definition.upsert',
          params,
          {
            caller: PIPELINE_DEFINITION_DESKTOP_CALLER,
            metadata: options?.metadata ?? {},
          },
        );
        afterCommit?.();
        return result;
      },
      duplicate: unused,
      delete: unused,
      setEnabled: unused,
      import: unused,
    };
  });
  afterEach(() => {
    goldenRoute = null;
  });

  it("answers unknown when an agent edit's record after the answer fails, and the pending mark set before the commit keeps its content refused for runs and schedules (CAN-7507)", async () => {
    const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: 'Golden routed approval',
      description: '',
      icon: '',
      content: parsePipelineText(GOLDEN_USER_PIPELINE_YAML),
    })) as IPCResult<PipelineInfo>;
    const id = saved.data?.id ?? '';
    expect(metadata(id).personApprovedDigest).toBeDefined();
    const personHash = metadata(id).personApprovedDigest?.contentHash;
    let failing: jest.SpyInstance | undefined;
    afterCommit = (): void => {
      const real = atomicFile.writeFileAtomicallySync;
      failing = jest
        .spyOn(atomicFile, 'writeFileAtomicallySync')
        .mockImplementation((file, data, options) => {
          if (String(file) !== getPipelineLocalMetadataFilePath())
            return real(file, data, options);
          throw Object.assign(new Error('ENOSPC: no space left on device'), {
            code: 'ENOSPC',
          });
        });
    };
    goldenRoute = golden;
    let result: unknown;
    try {
      // The name is part of the content, so the agent's edit changes its hash.
      result = await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          name: 'Agent edit, author unconfirmed',
        },
        agent(),
      );
    } finally {
      failing?.mockRestore();
      goldenRoute = null;
    }
    expect(JSON.stringify(result)).not.toContain(
      'could not be recorded by its writer',
    );
    expect(registered).toEqual([{ agentAuthor: expect.anything() as unknown }]);
    expect(result).toMatchObject({ isError: true });
    expect(metadata(id).markerWritePending).toBe(true);
    expect(pipelineMarkerRefusalMessage(id)).toBeDefined();
    const stored = getStoredPipelineBySource('user', id).data;
    const agentHash = nativeGrantContentHash(stored?.content);
    expect(agentHash).not.toBe(personHash);
    expect(
      await isPersonApprovedUserPipeline(id, stored?.content, undefined),
    ).toBe(false);
    expect(userPipelinePersonAuthorship(id)?.contentHash).not.toBe(agentHash);
    expect(await scheduleApprovalFacts(id)).toMatchObject({
      approved: false,
      contentDigest: agentHash,
    });
    expect(await readApprovedStoredUserPipeline(id)).toMatchObject({
      approved: false,
    });
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  it('clears a pending agent write once a routed agent save records its author (CAN-7507)', async () => {
    const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: 'Golden routed pending',
      description: '',
      icon: '',
      content: parsePipelineText(GOLDEN_USER_PIPELINE_YAML),
    })) as IPCResult<PipelineInfo>;
    const id = saved.data?.id ?? '';
    expect(
      setUserPipelineAgentAuthorIfCurrent(id, null, {
        revision: saved.data?.revision ?? 0,
        preservePending: true,
      }),
    ).toBe('written');
    expect(pipelineMarkerRefusalMessage(id)).toBeDefined();
    goldenRoute = golden;
    const result = await dispatchAgentAction(
      {
        type: 'pipeline.update',
        pipelineId: id,
        name: 'Agent edit, author confirmed',
      },
      agent(),
    );
    goldenRoute = null;
    expect(JSON.stringify(result)).not.toContain(
      'could not be recorded by its writer',
    );
    expect(registered).toEqual([{ agentAuthor: expect.anything() as unknown }]);
    expect(result).toMatchObject({ isError: false });
    expect(metadata(id).agentAuthor).toBeDefined();
    expect(metadata(id).markerWritePending).toBeUndefined();
    expect(pipelineMarkerRefusalMessage(id)).toBeUndefined();
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  it('rolls back an in-place automation edit that fails after its routed save: the old content comes back with its pending agent write, the failure is typed and runs stay refused (CAN-7507)', async () => {
    const created = await createAutomationFromForm({
      name: 'Golden routed chat',
      schedule: { kind: 'cron', expression: '0 * * * *', timezone: 'local' },
      action: {
        type: 'worktree_prompt',
        workspaceId: GOLDEN_WORKSPACE_ID,
        prompt: 'Summarize new issues',
      },
      enabled: false,
    });
    expect(created).toMatchObject({ ok: true });
    const automationId = created.ok ? (created.activity?.id ?? '') : '';
    const service = getAutomationsService();
    const activity = (await service.allActivities()).find(
      (entry) => entry.id === automationId,
    );
    const workflowId =
      (activity === undefined
        ? undefined
        : scheduledUserPipelineId(activity)) ?? '';
    const before = getStoredPipelineBySource('user', workflowId).data;
    const owner = metadata(workflowId).owner;
    // An earlier agent write whose author never confirmed: runs are refused
    // until a save confirms it.
    expect(
      setUserPipelineAgentAuthorIfCurrent(workflowId, null, {
        revision: before?.info.revision ?? 0,
        preservePending: true,
      }),
    ).toBe('written');
    expect(pipelineMarkerRefusalMessage(workflowId)).toBeDefined();
    const write = jest
      .spyOn(
        service as unknown as { writeFile(file: unknown): Promise<void> },
        'writeFile',
      )
      .mockRejectedValueOnce(new Error('Golden automations write failed'));
    goldenRoute = golden;
    let outcome: { ok: boolean; error?: string };
    try {
      outcome = await updateAutomationFromForm({
        id: automationId,
        action: {
          type: 'worktree_prompt',
          workspaceId: GOLDEN_WORKSPACE_ID,
          prompt: 'Summarize every new issue',
        },
      }).catch((error: unknown) => ({ ok: false, error: String(error) }));
    } finally {
      write.mockRestore();
      goldenRoute = null;
    }
    expect(registered).toEqual([
      { owner: expect.any(String) as unknown, agentAuthor: null },
      { owner, agentAuthor: null },
    ]);
    expect(outcome).toMatchObject({ ok: false });
    expect(outcome.error).toContain('Golden automations write failed');
    expect(outcome.error).not.toContain('could not be restored');
    const after = getStoredPipelineBySource('user', workflowId).data;
    expect(nativeGrantContentHash(after?.content)).toBe(
      nativeGrantContentHash(before?.content),
    );
    expect(metadata(workflowId).markerWritePending).toBe(true);
    expect(pipelineMarkerRefusalMessage(workflowId)).toBeDefined();
    await invokeIpc(IPC_CHANNELS.automationsDelete, { id: automationId });
  });

  it("records a routed agent edit's provenance as the same edit records it in process (CAN-7507)", async () => {
    const routedId = await savedPipeline('Golden routed provenance');
    const localId = await savedPipeline('Golden local provenance');
    const rename = (pipelineId: string, name: string): Promise<unknown> =>
      dispatchAgentAction(
        { type: 'pipeline.update', pipelineId, name },
        agent(),
      );
    expect(await rename(localId, 'Agent rename, in process')).toMatchObject({
      isError: false,
    });
    goldenRoute = golden;
    let result: unknown;
    try {
      result = await rename(routedId, 'Agent rename, routed');
    } finally {
      goldenRoute = null;
    }
    expect(JSON.stringify(result)).not.toContain(
      'could not be recorded by its writer',
    );
    expect(result).toMatchObject({ isError: false });
    const logged = (id: string): ProvenanceRow[] =>
      provenanceRows(metadata(id).workflowProvenance?.events);
    expect(logged(routedId)).toEqual(logged(localId));
    expect(logged(routedId)[logged(routedId).length - 1]).toMatchObject({
      change: 'renamed',
      actor: { kind: 'agent' },
    });
    for (const id of [routedId, localId])
      expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
        success: true,
      });
  });

  it("seeds a legacy workflow's provenance from its stored author when a route that marks the write pending first saves an agent's edit (CAN-7507)", async () => {
    const older = goldenWorktreeActionRuntime(world.worktreePath, {
      chatId: 'provenance-older-chat',
    });
    // An agent-made workflow from before provenance: an agent author, no log.
    const legacy = async (name: string): Promise<string> => {
      const id = await savedPipeline(name);
      expect(
        await dispatchAgentAction(
          { type: 'pipeline.update', pipelineId: id, name: `${name}, older` },
          older,
        ),
      ).toMatchObject({ isError: false });
      const revision =
        getStoredPipelineBySource('user', id).data?.info.revision ?? 0;
      expect(
        setUserPipelineAgentAuthorIfCurrent(
          id,
          metadata(id).agentAuthor ?? null,
          { revision, restoreProvenance: {} },
        ),
      ).toBe('written');
      expect(metadata(id).workflowProvenance).toBeUndefined();
      expect(metadata(id).agentAuthor).toBeDefined();
      return id;
    };
    const localId = await legacy('Golden legacy local');
    const routedId = await legacy('Golden legacy routed');
    const pendingBeforeCommit: boolean[] = [];
    // A daemon that raises the write's key before its commit, as this change's does.
    const recordingFirst: PipelineDefinitionWriteRoute = {
      ...golden,
      upsert: async (
        params,
        options,
      ): ReturnType<PipelineDefinitionWriteRoute['upsert']> => {
        const ownerKey = pipelineDefinitionOwnerKey(
          'golden-route',
          keyOf(params),
        );
        await answerDaemonDefinitionOwnerRequest(
          {
            requestId: 'golden-provenance-effects',
            executionId: 'core:pipeline-definitions',
            jobId: '_run',
            stepId: '_run',
            childExecutionId: null,
            attempt: 0,
            iteration: 0,
            owner: null,
            deadlineAt: new Date(Date.now() + 60_000).toISOString(),
            request: {
              action: 'owner.definition.effects',
              op: 'upsert',
              phase: 'beforeCommit',
              definitionId: params.definitionId,
              ownerKey,
            },
          },
          new AbortController().signal,
        );
        pendingBeforeCommit.push(
          metadata(params.definitionId ?? '').markerWritePending === true,
        );
        return runtime.instruction('core.pipeline.definition.upsert', params, {
          caller: PIPELINE_DEFINITION_DESKTOP_CALLER,
          metadata: options?.metadata ?? {},
        });
      },
    };
    expect(
      await dispatchAgentAction(
        { type: 'pipeline.update', pipelineId: localId, name: 'Legacy, local' },
        agent(),
      ),
    ).toMatchObject({ isError: false });
    goldenRoute = recordingFirst;
    let result: unknown;
    try {
      result = await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: routedId,
          name: 'Legacy, routed',
        },
        agent(),
      );
    } finally {
      goldenRoute = null;
    }
    expect(JSON.stringify(result)).not.toContain(
      'could not be recorded by its writer',
    );
    expect(result).toMatchObject({ isError: false });
    expect(pendingBeforeCommit).toEqual([true]);
    const logged = (id: string): ProvenanceRow[] =>
      provenanceRows(metadata(id).workflowProvenance?.events);
    expect(logged(routedId)).toEqual(logged(localId));
    expect(logged(routedId).map(({ actor }) => actor.kind)).toEqual([
      'system',
      'agent',
      'agent',
    ]);
    for (const id of [routedId, localId])
      expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
        success: true,
      });
  });

  it("keeps a person's approval for runs and schedules when the daemon refuses a routed agent edit's commit (CAN-7507)", async () => {
    const id = await savedPipeline('Golden refused routed edit');
    const storedBefore = getStoredPipelineBySource('user', id).data;
    const metadataBefore = metadata(id);
    expect(metadataBefore.personApprovedDigest).toBeDefined();
    // A daemon whose revision check refuses the edit after its owner effect.
    const refusing: PipelineDefinitionWriteRoute = {
      ...golden,
      upsert: (params, options) =>
        golden.upsert(
          { ...params, expectedRevision: (params.expectedRevision ?? 0) + 1 },
          options,
        ),
    };
    goldenRoute = refusing;
    let result: unknown;
    try {
      result = await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          name: 'Agent edit, refused',
        },
        agent(),
      );
    } finally {
      goldenRoute = null;
    }
    expect(result).toMatchObject({ isError: true });
    expect(registered).toEqual([{ agentAuthor: expect.anything() as unknown }]);
    expect(getStoredPipelineBySource('user', id).data).toEqual(storedBefore);
    expect(metadata(id)).toEqual(metadataBefore);
    expect(pipelineMarkerRefusalMessage(id)).toBeUndefined();
    expect(await scheduleApprovalFacts(id)).toMatchObject({ approved: true });
    expect(await readApprovedStoredUserPipeline(id)).toMatchObject({
      approved: true,
    });
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  it("keeps a routed agent edit whose answer is lost after its commit refused for runs, with the person's approval not naming its content (CAN-7507)", async () => {
    const id = await savedPipeline('Golden lost routed answer');
    const personHash = metadata(id).personApprovedDigest?.contentHash;
    expect(personHash).toBeDefined();
    afterCommit = (): void => {
      throw new CanopyClientError({
        kind: 'unavailable',
        message: 'The daemon connection closed before the reply.',
        retry: { kind: 'never' },
      });
    };
    goldenRoute = golden;
    let result: unknown;
    try {
      result = await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          name: 'Agent edit, answer lost',
        },
        agent(),
      );
    } finally {
      goldenRoute = null;
    }
    expect(result).toMatchObject({ isError: true });
    expect(registered).toEqual([{ agentAuthor: expect.anything() as unknown }]);
    const stored = getStoredPipelineBySource('user', id).data;
    expect(stored?.info.name).toBe('Agent edit, answer lost');
    expect(metadata(id).markerWritePending).toBe(true);
    expect(pipelineMarkerRefusalMessage(id)).toBeDefined();
    expect(nativeGrantContentHash(stored?.content)).not.toBe(personHash);
    expect(await scheduleApprovalFacts(id)).toMatchObject({ approved: false });
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  it('keeps the pending mark a later routed agent write set before its commit when an earlier routed write answers (CAN-7507)', async () => {
    const id = await savedPipeline('Golden overlapping routed writes');
    const laterKey = pipelineDefinitionOwnerKey('golden-route', 'golden-later');
    let releaseLater: PendingDefinitionOwnerRelease | undefined;
    // The earlier write commits; a later agent write's owner effect reaches
    // main before the earlier write's answer does.
    const overlapping: PipelineDefinitionWriteRoute = {
      ...golden,
      upsert: async (
        params,
        options,
      ): ReturnType<PipelineDefinitionWriteRoute['upsert']> => {
        const answer = await golden.upsert(params, options);
        const earlier = pendingDefinitionOwner(
          pipelineDefinitionOwnerKey('golden-route', keyOf(params)),
        );
        if (!earlier?.agentAuthor)
          throw new Error('The earlier write registered no agent author.');
        releaseLater = registerPendingDefinitionOwner(laterKey, {
          agentAuthor: earlier.agentAuthor,
        });
        await answerDaemonDefinitionOwnerRequest(
          {
            requestId: 'golden-later-effects',
            executionId: 'core:pipeline-definitions',
            jobId: '_run',
            stepId: '_run',
            childExecutionId: null,
            attempt: 0,
            iteration: 0,
            owner: null,
            deadlineAt: new Date(Date.now() + 60_000).toISOString(),
            request: {
              action: 'owner.definition.effects',
              op: 'upsert',
              phase: 'beforeCommit',
              definitionId: id,
              ownerKey: laterKey,
            },
          },
          new AbortController().signal,
        );
        return answer;
      },
    };
    goldenRoute = overlapping;
    let result: unknown;
    try {
      result = await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          name: 'Agent edit, earlier of two',
        },
        agent(),
      );
    } finally {
      goldenRoute = null;
    }
    expect(result).toMatchObject({ isError: false });
    expect(metadata(id).markerWritePending).toBe(true);
    expect(pipelineMarkerRefusalMessage(id)).toBeDefined();
    releaseLater?.('settled');
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  it('keeps a routed agent edit refused for runs when the record after its answer is installed unflushed and its restore fails (CAN-7507)', async () => {
    const id = await savedPipeline('Golden routed restore unconfirmed');
    const metadataFolder = dirname(getPipelineLocalMetadataFilePath());
    let installs: jest.SpyInstance | undefined;
    let flushes: jest.SpyInstance | undefined;
    afterCommit = (): void => {
      const realWrite = atomicFile.writeFileAtomicallySync;
      const realFlush = directoryFlush.flushDirectorySync;
      let writes = 0;
      installs = jest
        .spyOn(atomicFile, 'writeFileAtomicallySync')
        .mockImplementation((file, data, options) => {
          if (String(file) !== getPipelineLocalMetadataFilePath())
            return realWrite(file, data, options);
          writes += 1;
          if (writes > 1)
            throw Object.assign(new Error('ENOSPC: no space left on device'), {
              code: 'ENOSPC',
            });
          realWrite(file, data, options);
          throw new StorageOutcomeUnknownError(
            'directory_flush',
            new Error('EIO'),
          );
        });
      flushes = jest
        .spyOn(directoryFlush, 'flushDirectorySync')
        .mockImplementation((folder) => {
          if (folder === metadataFolder) throw new Error('EIO');
          return realFlush(folder);
        });
    };
    goldenRoute = golden;
    let result: unknown;
    try {
      result = await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          name: 'Agent edit, restore unconfirmed',
        },
        agent(),
      );
    } finally {
      installs?.mockRestore();
      flushes?.mockRestore();
      goldenRoute = null;
    }
    expect(result).toMatchObject({ isError: true });
    expect(pipelineMarkerRefusalMessage(id)).toBeDefined();
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  it('keeps a routed agent edit whose record after the answer fails refused for runs when an overlapping write is refused after it (CAN-7507)', async () => {
    const id = await savedPipeline('Golden failed record, late refusal');
    let openLater!: () => void;
    const laterMayCommit = new Promise<void>((resolve) => {
      openLater = resolve;
    });
    let laterMarked!: () => void;
    const laterMarkedFirst = new Promise<void>((resolve) => {
      laterMarked = resolve;
    });
    let writes = 0;
    // The later write's owner effect marks the workflow pending before the
    // earlier write commits; the daemon refuses the later write only after
    // the earlier one answered, on a stale expected revision.
    const overlapping: PipelineDefinitionWriteRoute = {
      ...golden,
      upsert: async (
        params,
        options,
      ): ReturnType<PipelineDefinitionWriteRoute['upsert']> => {
        writes += 1;
        if (writes === 1) {
          await answerDaemonDefinitionOwnerRequest(
            {
              requestId: `golden-effects-${keyOf(params)}`,
              executionId: 'core:pipeline-definitions',
              jobId: '_run',
              stepId: '_run',
              childExecutionId: null,
              attempt: 0,
              iteration: 0,
              owner: null,
              deadlineAt: new Date(Date.now() + 60_000).toISOString(),
              request: {
                action: 'owner.definition.effects',
                op: 'upsert',
                phase: 'beforeCommit',
                definitionId: params.definitionId,
                ownerKey: pipelineDefinitionOwnerKey(
                  'golden-route',
                  keyOf(params),
                ),
              },
            },
            new AbortController().signal,
          );
          laterMarked();
          await laterMayCommit;
          // Its owner effect was raised once, above; the commit is refused.
          return runtime.instruction(
            'core.pipeline.definition.upsert',
            {
              ...params,
              expectedRevision: (params.expectedRevision ?? 0) + 1000,
            },
            {
              caller: PIPELINE_DEFINITION_DESKTOP_CALLER,
              metadata: options?.metadata ?? {},
            },
          );
        }
        return golden.upsert(params, options);
      },
    };
    let failing: jest.SpyInstance | undefined;
    afterCommit = (): void => {
      if (writes !== 2 || failing) return;
      const real = atomicFile.writeFileAtomicallySync;
      failing = jest
        .spyOn(atomicFile, 'writeFileAtomicallySync')
        .mockImplementation((file, data, options) => {
          if (String(file) !== getPipelineLocalMetadataFilePath())
            return real(file, data, options);
          throw Object.assign(new Error('ENOSPC: no space left on device'), {
            code: 'ENOSPC',
          });
        });
    };
    goldenRoute = overlapping;
    let later: Promise<unknown> | undefined;
    let earlier: unknown;
    let refused: unknown;
    try {
      later = dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          name: 'Agent edit, refused late',
        },
        agent(),
      );
      await laterMarkedFirst;
      try {
        earlier = await dispatchAgentAction(
          {
            type: 'pipeline.update',
            pipelineId: id,
            name: 'Agent edit, record failed',
          },
          agent(),
        );
      } finally {
        failing?.mockRestore();
      }
      openLater();
      refused = await later;
    } finally {
      openLater();
      await later;
      goldenRoute = null;
    }
    expect(earlier).toMatchObject({ isError: true });
    expect(refused).toMatchObject({ isError: true });
    // On disk, so the refusal outlasts a restart.
    expect(metadata(id).markerWritePending).toBe(true);
    expect(pipelineMarkerRefusalMessage(id)).toBeDefined();
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  it('lets a workflow run again once a routed save after a failed record is confirmed (CAN-7507)', async () => {
    const id = await savedPipeline('Golden failed record, then confirmed');
    let failing: jest.SpyInstance | undefined;
    afterCommit = (): void => {
      if (failing) return;
      const real = atomicFile.writeFileAtomicallySync;
      failing = jest
        .spyOn(atomicFile, 'writeFileAtomicallySync')
        .mockImplementation((file, data, options) => {
          if (String(file) !== getPipelineLocalMetadataFilePath())
            return real(file, data, options);
          throw Object.assign(new Error('ENOSPC: no space left on device'), {
            code: 'ENOSPC',
          });
        });
    };
    goldenRoute = golden;
    let failed: unknown;
    let confirmed: unknown;
    try {
      try {
        failed = await dispatchAgentAction(
          {
            type: 'pipeline.update',
            pipelineId: id,
            name: 'Agent edit, record failed',
          },
          agent(),
        );
      } finally {
        failing?.mockRestore();
      }
      expect(pipelineMarkerRefusalMessage(id)).toBeDefined();
      afterCommit = undefined;
      confirmed = await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          name: 'Agent edit, confirmed',
        },
        agent(),
      );
    } finally {
      goldenRoute = null;
    }
    expect(failed).toMatchObject({ isError: true });
    expect(confirmed).toMatchObject({ isError: false });
    expect(metadata(id).markerWritePending).toBeUndefined();
    expect(pipelineMarkerRefusalMessage(id)).toBeUndefined();
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  it('lets a workflow run once the later of two overlapping routed writes is confirmed before the earlier one answers, superseded (CAN-7507)', async () => {
    const id = await savedPipeline('Golden superseded, later confirmed first');
    let writes = 0;
    let later: unknown;
    // The earlier write commits; the later one commits and is confirmed
    // before the earlier one's answer arrives.
    const overlapping: PipelineDefinitionWriteRoute = {
      ...golden,
      upsert: async (
        params,
        options,
      ): ReturnType<PipelineDefinitionWriteRoute['upsert']> => {
        writes += 1;
        if (writes !== 1) return golden.upsert(params, options);
        const answer = await golden.upsert(params, options);
        later = await dispatchAgentAction(
          {
            type: 'pipeline.update',
            pipelineId: id,
            name: 'Agent edit, later',
          },
          agent(),
        );
        return answer;
      },
    };
    goldenRoute = overlapping;
    try {
      await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          name: 'Agent edit, earlier',
        },
        agent(),
      );
    } finally {
      goldenRoute = null;
    }
    expect(later).toMatchObject({ isError: false });
    expect(metadata(id).markerWritePending).toBeUndefined();
    expect(pipelineMarkerRefusalMessage(id)).toBeUndefined();
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  it('lets a workflow run once the earlier of two overlapping routed writes answers, superseded, before the later one is confirmed (CAN-7507)', async () => {
    const id = await savedPipeline('Golden superseded, earlier answers first');
    let writes = 0;
    let laterCommitted!: () => void;
    const committed = new Promise<void>((resolve) => {
      laterCommitted = resolve;
    });
    let openLater!: () => void;
    const laterMayAnswer = new Promise<void>((resolve) => {
      openLater = resolve;
    });
    let later: Promise<unknown> | undefined;
    // The later write commits before the earlier one answers, so the
    // earlier one's record finds a newer revision; the later one answers
    // only after that.
    const overlapping: PipelineDefinitionWriteRoute = {
      ...golden,
      upsert: async (
        params,
        options,
      ): ReturnType<PipelineDefinitionWriteRoute['upsert']> => {
        writes += 1;
        const answer = await golden.upsert(params, options);
        if (writes === 1) {
          later = dispatchAgentAction(
            {
              type: 'pipeline.update',
              pipelineId: id,
              name: 'Agent edit, later',
            },
            agent(),
          );
          await committed;
        } else {
          laterCommitted();
          await laterMayAnswer;
        }
        return answer;
      },
    };
    goldenRoute = overlapping;
    let confirmed: unknown;
    try {
      await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          name: 'Agent edit, earlier',
        },
        agent(),
      );
      openLater();
      confirmed = await later;
    } finally {
      openLater();
      await later;
      goldenRoute = null;
    }
    expect(confirmed).toMatchObject({ isError: false });
    expect(metadata(id).markerWritePending).toBeUndefined();
    expect(pipelineMarkerRefusalMessage(id)).toBeUndefined();
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  it('keeps a routed agent edit whose record after the answer fails pending on disk when an earlier write answers late, superseded (CAN-7507)', async () => {
    const id = await savedPipeline('Golden failed record, late supersede');
    let writes = 0;
    let failing: jest.SpyInstance | undefined;
    let later: unknown;
    // The earlier write commits; a later one commits and its record fails
    // before the earlier write's answer arrives.
    const overlapping: PipelineDefinitionWriteRoute = {
      ...golden,
      upsert: async (
        params,
        options,
      ): ReturnType<PipelineDefinitionWriteRoute['upsert']> => {
        writes += 1;
        if (writes !== 1) return golden.upsert(params, options);
        const answer = await golden.upsert(params, options);
        try {
          later = await dispatchAgentAction(
            {
              type: 'pipeline.update',
              pipelineId: id,
              name: 'Agent edit, record failed',
            },
            agent(),
          );
        } finally {
          failing?.mockRestore();
        }
        return answer;
      },
    };
    afterCommit = (): void => {
      if (writes !== 2 || failing) return;
      const real = atomicFile.writeFileAtomicallySync;
      failing = jest
        .spyOn(atomicFile, 'writeFileAtomicallySync')
        .mockImplementation((file, data, options) => {
          if (String(file) !== getPipelineLocalMetadataFilePath())
            return real(file, data, options);
          throw Object.assign(new Error('ENOSPC: no space left on device'), {
            code: 'ENOSPC',
          });
        });
    };
    goldenRoute = overlapping;
    try {
      await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          name: 'Agent edit, earlier',
        },
        agent(),
      );
    } finally {
      goldenRoute = null;
    }
    expect(later).toMatchObject({ isError: true });
    expect(metadata(id).markerWritePending).toBe(true);
    expect(pipelineMarkerRefusalMessage(id)).toBeDefined();
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  it('keeps the pending mark a rollback kept when an earlier routed write answers late, superseded (CAN-7507)', async () => {
    const id = await savedPipeline('Golden kept rollback, late supersede');
    let writes = 0;
    let rollback: Awaited<ReturnType<typeof saveUserPipeline>> | undefined;
    // The earlier agent write commits; a rollback that keeps the pending
    // mark commits and is recorded before the earlier write's answer arrives.
    const overlapping: PipelineDefinitionWriteRoute = {
      ...golden,
      upsert: async (
        params,
        options,
      ): ReturnType<PipelineDefinitionWriteRoute['upsert']> => {
        writes += 1;
        if (writes !== 1) return golden.upsert(params, options);
        const answer = await golden.upsert(params, options);
        const earlier = pendingDefinitionOwner(
          pipelineDefinitionOwnerKey('golden-route', keyOf(params)),
        );
        if (!earlier?.agentAuthor)
          throw new Error('The earlier write registered no agent author.');
        rollback = await saveUserPipeline(
          {
            id,
            name: 'Rolled back',
            description: '',
            icon: '',
            content: parsePipelineText(GOLDEN_USER_PIPELINE_YAML),
          },
          PIPELINE_DEFINITION_DESKTOP_CALLER,
          { author: earlier.agentAuthor, preservePending: true },
        );
        return answer;
      },
    };
    goldenRoute = overlapping;
    try {
      await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          name: 'Agent edit, earlier',
        },
        agent(),
      );
    } finally {
      goldenRoute = null;
    }
    expect(rollback).toMatchObject({ success: true });
    expect(metadata(id).markerWritePending).toBe(true);
    expect(pipelineMarkerRefusalMessage(id)).toBeDefined();
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  it('lets a workflow run once the later of two overlapping routed writes, which found it pending, is refused after the earlier one is confirmed (CAN-7507)', async () => {
    const id = await savedPipeline('Golden later write refused after earlier');
    let writes = 0;
    let laterMarked!: () => void;
    const laterMarkedFirst = new Promise<void>((resolve) => {
      laterMarked = resolve;
    });
    let openLater!: () => void;
    const laterMayCommit = new Promise<void>((resolve) => {
      openLater = resolve;
    });
    let later: Promise<unknown> | undefined;
    // The earlier write marks the workflow and commits; the later write's
    // owner effect finds it pending before the earlier one answers, and the
    // daemon refuses the later write on a stale revision after that.
    const overlapping: PipelineDefinitionWriteRoute = {
      ...golden,
      upsert: async (
        params,
        options,
      ): ReturnType<PipelineDefinitionWriteRoute['upsert']> => {
        writes += 1;
        if (writes === 1) {
          const answer = await golden.upsert(params, options);
          later = dispatchAgentAction(
            {
              type: 'pipeline.update',
              pipelineId: id,
              name: 'Agent edit, later, refused',
            },
            agent(),
          );
          await laterMarkedFirst;
          return answer;
        }
        await answerDaemonDefinitionOwnerRequest(
          {
            requestId: `golden-effects-${keyOf(params)}`,
            executionId: 'core:pipeline-definitions',
            jobId: '_run',
            stepId: '_run',
            childExecutionId: null,
            attempt: 0,
            iteration: 0,
            owner: null,
            deadlineAt: new Date(Date.now() + 60_000).toISOString(),
            request: {
              action: 'owner.definition.effects',
              op: 'upsert',
              phase: 'beforeCommit',
              definitionId: params.definitionId,
              ownerKey: pipelineDefinitionOwnerKey(
                'golden-route',
                keyOf(params),
              ),
            },
          },
          new AbortController().signal,
        );
        laterMarked();
        await laterMayCommit;
        return runtime.instruction(
          'core.pipeline.definition.upsert',
          {
            ...params,
            expectedRevision: (params.expectedRevision ?? 0) + 1000,
          },
          {
            caller: PIPELINE_DEFINITION_DESKTOP_CALLER,
            metadata: options?.metadata ?? {},
          },
        );
      },
    };
    goldenRoute = overlapping;
    let earlier: unknown;
    let refused: unknown;
    try {
      earlier = await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          name: 'Agent edit, earlier, confirmed',
        },
        agent(),
      );
      openLater();
      refused = await later;
    } finally {
      openLater();
      await later;
      goldenRoute = null;
    }
    expect(earlier).toMatchObject({ isError: false });
    expect(refused).toMatchObject({ isError: true });
    expect(metadata(id).markerWritePending).toBeUndefined();
    expect(pipelineMarkerRefusalMessage(id)).toBeUndefined();
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  it('keeps the pending mark while an earlier routed write whose answer was lost can still commit, through a later confirmed save (CAN-7507)', async () => {
    const id = await savedPipeline('Golden lost answer, later confirmed');
    let writes = 0;
    let lost: Parameters<PipelineDefinitionWriteRoute['upsert']>[0] | undefined;
    // The earlier write's owner effect marks the workflow; its reply is lost
    // before the daemon commits it, so it may still commit later.
    const losing: PipelineDefinitionWriteRoute = {
      ...golden,
      upsert: async (
        params,
        options,
      ): ReturnType<PipelineDefinitionWriteRoute['upsert']> => {
        writes += 1;
        if (writes !== 1) return golden.upsert(params, options);
        lost = params;
        await answerDaemonDefinitionOwnerRequest(
          {
            requestId: `golden-effects-${keyOf(params)}`,
            executionId: 'core:pipeline-definitions',
            jobId: '_run',
            stepId: '_run',
            childExecutionId: null,
            attempt: 0,
            iteration: 0,
            owner: null,
            deadlineAt: new Date(Date.now() + 60_000).toISOString(),
            request: {
              action: 'owner.definition.effects',
              op: 'upsert',
              phase: 'beforeCommit',
              definitionId: params.definitionId,
              ownerKey: pipelineDefinitionOwnerKey(
                'golden-route',
                keyOf(params),
              ),
            },
          },
          new AbortController().signal,
        );
        throw new CanopyClientError({
          kind: 'unavailable',
          message: 'The daemon connection closed before the reply.',
          retry: { kind: 'never' },
        });
      },
    };
    goldenRoute = losing;
    let unknown: unknown;
    let confirmed: unknown;
    try {
      unknown = await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          name: 'Agent edit, answer lost',
        },
        agent(),
      );
      confirmed = await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          name: 'Agent edit, confirmed after',
        },
        agent(),
      );
    } finally {
      goldenRoute = null;
    }
    expect(unknown).toMatchObject({ isError: true });
    expect(confirmed).toMatchObject({ isError: false });
    // The lost write may still commit, so the confirmed save keeps the mark.
    expect(metadata(id).markerWritePending).toBe(true);
    expect(pipelineMarkerRefusalMessage(id)).toBeDefined();
    if (!lost) throw new Error('The lost write was never sent.');
    // It commits late, with no further owner effect before the commit.
    await runtime.instruction(
      'core.pipeline.definition.upsert',
      { ...lost, expectedRevision: null },
      {
        caller: PIPELINE_DEFINITION_DESKTOP_CALLER,
        metadata: { idempotencyKey: keyOf(lost) },
      },
    );
    expect(getStoredPipelineBySource('user', id).data?.info.name).toBe(
      'Agent edit, answer lost',
    );
    expect(metadata(id).markerWritePending).toBe(true);
    expect(pipelineMarkerRefusalMessage(id)).toBeDefined();
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  it("refuses an agent edit on an older daemon's route, typed, sends nothing, and leaves the workflow as it was (CAN-7507)", async () => {
    const id = await savedPipeline('Golden older daemon');
    const storedBefore = getStoredPipelineBySource('user', id).data;
    const metadataBefore = metadata(id);
    const older: PipelineDefinitionWriteRoute = {
      ...golden,
      claimsOwnerBeforeCommit: (): boolean => false,
    };
    goldenRoute = older;
    let result: unknown;
    try {
      result = await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          name: 'Agent edit on an older daemon',
        },
        agent(),
      );
    } finally {
      goldenRoute = null;
    }
    expect(JSON.stringify(result)).toContain(
      'could not be recorded by its writer',
    );
    expect(registered).toEqual([]);
    expect(getStoredPipelineBySource('user', id).data).toEqual(storedBefore);
    expect(metadata(id)).toEqual(metadataBefore);
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });
});

describe('draft save promotion, interruptedUpsertConflict reconciliation, and shared import guards (CAN-8244 phase 02a)', () => {
  const createdIds: string[] = [];

  beforeEach(async () => {
    const { setWorkflowScopeSelectedOwnerReader } =
      await import('../../pipeline-editor/workflow-scope-access');
    setWorkflowScopeSelectedOwnerReader(
      () => ({ kind: 'personal' }),
      () => 1,
    );
  });

  afterEach(async () => {
    const { setWorkflowScopeSelectedOwnerReader } =
      await import('../../pipeline-editor/workflow-scope-access');
    setWorkflowScopeSelectedOwnerReader(null);
    for (const id of createdIds.splice(0)) {
      deleteStoredPipeline(id);
    }
  });

  function makeDraftYaml(name: string, cmd: string): string {
    return [
      'pipeline:',
      `  name: ${name}`,
      '  on: dispatch',
      '  jobs:',
      '    run:',
      '      steps:',
      `        - run: ${cmd}`,
      '',
    ].join('\n');
  }

  /** Records the operations the desktop runtime dispatches until restored. */
  function observeDispatch(): { names: string[]; restore: () => void } {
    const names: string[] = [];
    setDesktopCanopyRuntime(
      new Proxy(runtime, {
        get: (target, property, receiver): unknown => {
          const value: unknown = Reflect.get(target, property, receiver);
          if (
            (property !== 'query' && property !== 'instruction') ||
            typeof value !== 'function'
          )
            return value;
          return (name: unknown, ...rest: unknown[]): unknown => {
            if (typeof name === 'string') names.push(name);
            return Reflect.apply(value, target, [name, ...rest]);
          };
        },
      }),
    );
    return { names, restore: () => setDesktopCanopyRuntime(runtime) };
  }

  async function registerDraftScope(draftKey: string): Promise<string> {
    (
      await import('../../ipc/pipeline-editor')
    ).registerPipelineEditorHandlers();
    const resolved = (await invokeIpc(
      IPC_CHANNELS.pipelineEditorResolveWorkflowChatScope,
      { locator: { kind: 'draft', draftKey } },
    )) as { scopeId: string };
    return resolved.scopeId;
  }

  it('holds core.pipeline.definition.upsert, core.pipeline.definition.import and core.pipeline.definition.delete for one definition behind its schedule guard', async () => {
    const { saveUserPipeline, importRemotePipeline, deleteUserPipeline } =
      await import('../../canopy-runtime/pipeline-definition-dispatch');
    const { buildSharedPipelineId } =
      await import('@canopy/desktop-shared/pipelines/shared-pipeline-id');
    const { CANOPY_CLOUD_SERVER_ID } =
      await import('@canopy/desktop-shared/constants/canopy-cloud');
    const { withPipelineScheduleGuard } =
      await import('../../pipelines/pipeline-schedule-guard');
    const yaml = makeDraftYaml('Guarded workflow', 'echo v1');
    const created = await saveUserPipeline({
      name: 'Guarded workflow',
      description: '',
      icon: '',
      content: parsePipelineText(yaml),
      rawContent: yaml,
    });
    const id = created.data?.id;
    if (!created.success || !id) throw new Error('Expected a created workflow');
    createdIds.push(id);
    // Another holder of this definition's guard, such as an approval stamp.
    const holdGuard = async (): Promise<() => Promise<void>> => {
      let release!: () => void;
      let entered!: () => void;
      const holding = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const held = withPipelineScheduleGuard(id, async () => {
        entered();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      });
      await holding;
      return async () => {
        release();
        await held;
      };
    };
    const settle = async (): Promise<void> => {
      for (let turn = 0; turn < 20; turn += 1)
        await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const writes = [
      {
        operation: 'core.pipeline.definition.upsert',
        start: (): Promise<{ success: boolean }> => {
          const next = makeDraftYaml('Guarded workflow', 'echo v2');
          return saveUserPipeline({
            id,
            name: 'Guarded workflow',
            description: '',
            icon: '',
            content: parsePipelineText(next),
            rawContent: next,
          });
        },
      },
      {
        operation: 'core.pipeline.definition.import',
        start: (): Promise<{ success: boolean }> =>
          importRemotePipeline({
            remoteDefinitionId: buildSharedPipelineId(
              CANOPY_CLOUD_SERVER_ID,
              GOLDEN_SHARED_REMOTE_ID,
            ),
            expectedRemoteVersion: null,
            nameOverride: 'Guarded workflow',
            definitionId: id,
          }).then(() => ({ success: true })),
      },
      {
        operation: 'core.pipeline.definition.delete',
        start: (): Promise<{ success: boolean }> =>
          deleteUserPipeline(id, null),
      },
    ];
    for (const { operation, start } of writes) {
      const release = await holdGuard();
      const dispatched = observeDispatch();
      try {
        const write = start();
        await settle();
        // Nothing reaches core while another holder has the guard.
        expect(dispatched.names).not.toContain(operation);
        await release();
        expect(await write).toMatchObject({ success: true });
        expect(dispatched.names).toContain(operation);
      } finally {
        dispatched.restore();
      }
    }
    expect(
      listStoredPipelines().data?.some((pipeline) => pipeline.id === id),
    ).toBe(false);
  });

  it('promotes draft:<draftKey> to user:<id> on first save, replays identical retries without duplicating, refuses invalid/unregistered draftKeys, and reconciles Case 3 amended staged creates', async () => {
    const { getWorkflowChatRegistry } =
      await import('../../pipeline-editor/workflow-chat-registry');
    const { saveEditorPipeline } =
      await import('../../pipelines/pipeline-handlers');
    const registry = getWorkflowChatRegistry();

    // Unregistered draftKey fails closed without creating a definition.
    const unregistered = await saveEditorPipeline({
      draftKey: 'draft-unregistered-02a',
      name: 'Unregistered',
      description: '',
      icon: '',
      content: parsePipelineText(makeDraftYaml('Unregistered', 'echo nope')),
    });
    expect(unregistered.success).toBe(false);
    expect(unregistered.error).toContain('no longer active');

    // Invalid draftKey fails closed.
    const invalid = await saveEditorPipeline({
      draftKey: '../bad-draft',
      name: 'Bad',
      description: '',
      icon: '',
      content: parsePipelineText(makeDraftYaml('Bad', 'echo bad')),
    });
    expect(invalid.success).toBe(false);

    // First draft save stages, commits, and promotes keeping the same scopeId.
    const draftKey = 'draft-promote-02a';
    const draftScopeId = await registerDraftScope(draftKey);
    const v1Yaml = makeDraftYaml('Draft Promote V1', 'echo v1');
    const v1Content = parsePipelineText(v1Yaml);

    const first = await saveEditorPipeline({
      draftKey,
      name: v1Content.name,
      description: '',
      icon: '',
      content: v1Content,
      rawContent: v1Yaml,
    });
    expect(first.success).toBe(true);
    expect(first.data?.id).toBeTruthy();
    const id = first.data?.id ?? '';
    createdIds.push(id);

    const userScope = (await invokeIpc(
      IPC_CHANNELS.pipelineEditorResolveWorkflowChatScope,
      { locator: { kind: 'user', pipelineId: id } },
    )) as { scopeId: string };
    expect(userScope.scopeId).toBe(draftScopeId);

    const promotedState = await registry.getDraftWorkflowState(draftKey, {
      kind: 'personal',
    });
    expect(promotedState.kind).toBe('promoted');
    if (promotedState.kind !== 'promoted') throw new Error('Expected promoted');
    expect(promotedState.promotedDefinitionId).toBe(id);
    const originalPromotedRev = promotedState.promotedRevision;

    // Identical retry of original create replays cleanly without bumping revision.
    const retry = await saveEditorPipeline({
      draftKey,
      name: v1Content.name,
      description: '',
      icon: '',
      content: v1Content,
      rawContent: v1Yaml,
    });
    expect(retry.success).toBe(true);
    expect(retry.data?.id).toBe(id);
    expect(retry.data?.revision).toBe(originalPromotedRev);

    // The editor must load the saved revision before changing a promoted draft.
    const v2Yaml = makeDraftYaml('Draft Promote V2', 'echo v2');
    const v2Content = parsePipelineText(v2Yaml);
    const updated = await saveEditorPipeline({
      draftKey,
      expectedRevision: originalPromotedRev,
      name: v2Content.name,
      description: '',
      icon: '',
      content: v2Content,
      rawContent: v2Yaml,
    });
    expect(updated.success).toBe(true);
    expect(updated.data?.id).toBe(id);
    expect(updated.data?.revision).toBe(originalPromotedRev + 1);

    const afterUpdateState = await registry.getDraftWorkflowState(draftKey, {
      kind: 'personal',
    });
    expect(afterUpdateState.kind).toBe('promoted');
    if (afterUpdateState.kind !== 'promoted')
      throw new Error('Expected promoted');
    expect(afterUpdateState.promotedRevision).toBe(originalPromotedRev);

    // Identical retry of the post-promotion update replays from postPromotionReceipts.
    const retryUpdated = await saveEditorPipeline({
      draftKey,
      name: v2Content.name,
      description: '',
      icon: '',
      content: v2Content,
      rawContent: v2Yaml,
    });
    expect(retryUpdated.success).toBe(true);
    expect(retryUpdated.data?.revision).toBe(originalPromotedRev + 1);

    // Case 3: Unpromoted draft with staged non-committed key mints fresh key on amended payload.
    const case3Key = 'draft-case3-amend-02a';
    await registerDraftScope(case3Key);
    await registry.stageDraftWorkflowCreate(
      case3Key,
      { kind: 'personal' },
      {
        createIdempotencyKey: 'staged-never-committed-key',
        callerKey: 'b'.repeat(64),
        kind: 'upsert',
        stagedPayload: { name: 'Old Draft' },
        requestFingerprint: 'c'.repeat(64),
      },
    );
    const amendedYaml = makeDraftYaml('Case 3 Amended', 'echo amended');
    const amendedContent = parsePipelineText(amendedYaml);
    const amendedSave = await saveEditorPipeline({
      draftKey: case3Key,
      name: amendedContent.name,
      description: '',
      icon: '',
      content: amendedContent,
      rawContent: amendedYaml,
    });
    expect(amendedSave.success).toBe(true);
    if (amendedSave.data?.id) createdIds.push(amendedSave.data.id);
    const case3Promoted = await registry.getDraftWorkflowState(case3Key, {
      kind: 'personal',
    });
    expect(case3Promoted.kind).toBe('promoted');
    if (case3Promoted.kind === 'promoted') {
      expect(case3Promoted.stagedCreate.createIdempotencyKey).not.toBe(
        'staged-never-committed-key',
      );
    }
  });

  it('reloads the newer saved workflow after a staged first save conflicts', async () => {
    const { saveEditorPipeline } =
      await import('../../pipelines/pipeline-handlers');
    const { getWorkflowChatRegistry } =
      await import('../../pipeline-editor/workflow-chat-registry');
    const { getPipelineUpsertIntentStore } =
      await import('../../pipelines/pipeline-upsert-intents');
    const draftKey = 'draft-staged-reload-round11';
    const scopeId = await registerDraftScope(draftKey);
    const draft = parsePipelineText(makeDraftYaml('First save', 'echo first'));
    const other = parsePipelineText(makeDraftYaml('Newer save', 'echo newer'));
    const intents = getPipelineUpsertIntentStore();
    const recoverIntent = intents.recoverIntent.bind(intents);
    const advanceBeforeSettlement = jest
      .spyOn(intents, 'recoverIntent')
      .mockImplementationOnce(async (callerKey) => {
        const intent = await intents.readIntent(callerKey);
        if (!intent) throw new Error('Expected create intent');
        createdIds.push(intent.definitionId);
        const advanced = saveStoredPipeline({
          id: intent.definitionId,
          name: other.name,
          description: '',
          icon: '',
          content: other,
        });
        if (!advanced.success)
          throw new Error(advanced.error ?? 'Competing save failed');
        return recoverIntent(callerKey);
      });
    try {
      const result = await saveEditorPipeline({
        draftKey,
        name: draft.name,
        description: '',
        icon: '',
        content: draft,
      });
      expect(result).toMatchObject({
        success: false,
        promotedPipeline: { latestRevision: 2, reason: 'revision_conflict' },
      });
      const id = result.promotedPipeline?.id;
      if (!id) throw new Error('Expected saved definition ID');
      const registry = getWorkflowChatRegistry();
      expect(
        await registry.getDraftWorkflowState(draftKey, { kind: 'personal' }),
      ).toMatchObject({ kind: 'staged', scopeId });
      // The saved-ID opener has no copy of the first save's renderer result.
      await expect(
        invokeIpc(IPC_CHANNELS.pipelineEditorResolveWorkflowChatScope, {
          locator: { kind: 'user', pipelineId: id },
          expectedOwner: 'personal',
        }),
      ).resolves.toMatchObject({ scopeId });
      const { getPipelineForCaller } =
        await import('../../pipelines/pipeline-handlers');
      expect(
        await getPipelineForCaller({ id, includeDraftReconciliation: true }),
      ).toMatchObject({
        success: true,
        data: {
          draftReconciliation: {
            id,
            draftKey,
            baseRevision: 1,
            latestRevision: 2,
            reconciliationRequired: true,
          },
        },
      });
      await expect(
        invokeIpc(
          IPC_CHANNELS.pipelineEditorAcknowledgeWorkflowDraftReconciliation,
          {
            draftKey,
            definitionId: id,
            reconciledRevision: 1,
          },
        ),
      ).rejects.toThrow('Stored workflow revision changed');
      expect(
        await registry.getDraftWorkflowState(draftKey, { kind: 'personal' }),
      ).toMatchObject({ kind: 'staged', scopeId });
      await expect(
        invokeIpc(
          IPC_CHANNELS.pipelineEditorAcknowledgeWorkflowDraftReconciliation,
          {
            draftKey,
            definitionId: id,
            reconciledRevision: 2,
          },
        ),
      ).resolves.toMatchObject({ definitionId: id, promotedRevision: 1 });
      expect(
        await registry.getDraftWorkflowState(draftKey, { kind: 'personal' }),
      ).toMatchObject({ kind: 'promoted', scopeId, promotedDefinitionId: id });
      expect(getStoredPipeline(id).data?.info.name).toBe('Newer save');
    } finally {
      advanceBeforeSettlement.mockRestore();
    }
  });

  it.each([false, true])(
    'reconciles the first save through a later edit when create intent removal fails: %s',
    async (cleanupInterrupted) => {
      const { saveEditorPipeline } =
        await import('../../pipelines/pipeline-handlers');
      const { getWorkflowChatRegistry } =
        await import('../../pipeline-editor/workflow-chat-registry');
      const { getPipelineUpsertIntentStore } =
        await import('../../pipelines/pipeline-upsert-intents');
      const registry = getWorkflowChatRegistry();
      const intents = getPipelineUpsertIntentStore();
      const owner = { kind: 'personal' } as const;
      const draftKey = `draft-first-save-reconcile-${cleanupInterrupted}`;
      await registerDraftScope(draftKey);
      const failPromotion = jest
        .spyOn(intents, 'recoverIntent')
        .mockImplementationOnce(async (callerKey) => {
          const pending = await intents.readIntent(callerKey);
          if (!pending) throw new Error('Expected a committed create intent');
          return {
            kind: 'unresolved',
            callerKey,
            reason: 'registry_failed',
            intent: pending,
          };
        });
      const draft = parsePipelineText(
        makeDraftYaml('First save', 'echo first'),
      );
      try {
        expect(
          await saveEditorPipeline({
            draftKey,
            name: draft.name,
            description: '',
            icon: '',
            content: draft,
          }),
        ).toMatchObject({ success: false, outcome: 'unknown' });
      } finally {
        failPromotion.mockRestore();
      }
      const staged = await registry.getDraftWorkflowState(draftKey, owner);
      if (staged.kind !== 'staged') throw new Error('Expected a staged save');
      const { callerKey } = staged.stagedCreate;
      const intent = await intents.readIntent(callerKey);
      if (!intent) throw new Error('Expected its create intent');
      const id = intent.definitionId;
      createdIds.push(id);
      const savedLocator = { kind: 'user', pipelineId: id } as const;
      const { getDesktopCanopyRuntime } =
        await import('../../canopy-runtime/desktop-runtime-access');
      const unsettled = jest
        .spyOn(
          getDesktopCanopyRuntime().pipelineDefinitionReplays,
          'isReceiptStored',
        )
        .mockReturnValue(false);
      try {
        await expect(
          invokeIpc(IPC_CHANNELS.pipelineEditorResolveWorkflowChatScope, {
            locator: savedLocator,
            expectedOwner: 'personal',
          }),
        ).resolves.toMatchObject({ scopeId: staged.scopeId });
      } finally {
        unsettled.mockRestore();
      }
      // Simulate a saved-ID chat created by a build without the intent check.
      const duplicate = await registry.resolveOrCreateWorkflowChatScope(
        savedLocator,
        owner,
      );
      expect(duplicate.scopeId).not.toBe(staged.scopeId);
      const remove = jest.spyOn(intents, 'removeIntent');
      if (cleanupInterrupted)
        remove.mockRejectedValueOnce(new Error('Cleanup interrupted'));
      try {
        await expect(
          invokeIpc(
            IPC_CHANNELS.pipelineEditorAcknowledgeWorkflowDraftReconciliation,
            {
              draftKey,
              definitionId: id,
              reconciledRevision: intent.targetRevision,
            },
          ),
        ).resolves.toMatchObject({ definitionId: id });
      } finally {
        remove.mockRestore();
      }
      if (!cleanupInterrupted)
        expect(await intents.readIntent(callerKey)).toBeNull();
      await expect(
        registry.resolveOrCreateWorkflowChatScope(savedLocator, owner),
      ).resolves.toMatchObject({ scopeId: staged.scopeId, created: false });
      await expect(
        registry.getWorkflowChatScope(duplicate.scopeId),
      ).resolves.toMatchObject({
        scopeId: duplicate.scopeId,
        owner,
        locator: savedLocator,
      });

      // A later writer can commit before recovery gets another turn to clean up.
      const next = parsePipelineText(makeDraftYaml('Later save', 'echo later'));
      expect(
        saveStoredPipeline({
          id,
          name: next.name,
          description: '',
          icon: '',
          content: next,
        }).success,
      ).toBe(true);
      await intents.recoverIntent(callerKey);
      expect(await intents.readIntent(callerKey)).toBeNull();
      expect(
        await registry.getDraftWorkflowState(draftKey, owner),
      ).toMatchObject({
        kind: 'promoted',
        promotedDefinitionId: id,
      });
      expect(
        await registry.getDraftReconciliationCandidates(id, owner),
      ).toMatchObject({ kind: 'staged' });
    },
  );

  it('unconditionally rejects every save while interruptedUpsertConflict is latched until acknowledgeWorkflowDraftReconciliation clears it, keeping promotedRevision immutable', async () => {
    const { getWorkflowChatRegistry } =
      await import('../../pipeline-editor/workflow-chat-registry');
    const { getPipelineForCaller, saveEditorPipeline } =
      await import('../../pipelines/pipeline-handlers');
    const registry = getWorkflowChatRegistry();

    const draftKey = 'draft-conflict-02a';
    await registerDraftScope(draftKey);
    const v1Yaml = makeDraftYaml('Conflict Draft V1', 'echo v1');
    const first = await saveEditorPipeline({
      draftKey,
      name: 'Conflict Draft V1',
      description: '',
      icon: '',
      content: parsePipelineText(v1Yaml),
      rawContent: v1Yaml,
    });
    expect(first.success).toBe(true);
    const id = first.data?.id ?? '';
    createdIds.push(id);
    const promotedRev = first.data?.revision ?? 0;

    // Simulate an older build writing different YAML at promotedRev + 1 and
    // recovery latching interruptedUpsertConflict on draft:<draftKey>.
    const olderBuildYaml = makeDraftYaml('Older Build Edit', 'echo older');
    const externalWrite = saveStoredPipeline({
      id,
      name: 'Older Build Edit',
      description: '',
      icon: '',
      content: parsePipelineText(olderBuildYaml),
      rawContent: olderBuildYaml,
    });
    expect(externalWrite.success).toBe(true);
    const observedRevision = externalWrite.data?.revision ?? promotedRev + 1;

    await registry.recordDraftInterruptedUpsertConflict(
      draftKey,
      { kind: 'personal' },
      {
        requestFingerprint: 'd'.repeat(64),
        baseRevision: promotedRev,
        observedRevision,
      },
    );

    const lookup = { id, includeDraftReconciliation: true } as const;
    const pendingById = {
      id,
      draftKey,
      kind: 'upsert',
      baseRevision: promotedRev,
      latestRevision: observedRevision,
      reconciliationRequired: true,
      reason: 'revision_conflict',
    };
    // The editor's opted-in read goes through core.pipeline.definition.get.
    const editorRead = observeDispatch();
    try {
      expect(await getPipelineForCaller(lookup)).toMatchObject({
        success: true,
        data: { draftReconciliation: pendingById },
      });
    } finally {
      editorRead.restore();
    }
    expect(editorRead.names).toContain('core.pipeline.definition.get');
    expect(
      (await getPipelineForCaller(id)).data?.draftReconciliation,
    ).toBeUndefined();
    for (const writer of ['person', 'agent'] as const) {
      const blocked = await saveEditorPipeline(
        {
          id,
          expectedRevision: observedRevision,
          name: 'Attempted overwrite',
          description: '',
          icon: '',
          content: parsePipelineText(v1Yaml),
        },
        writer,
      );
      expect(blocked).toMatchObject({
        success: false,
        promotedPipeline: pendingById,
      });
    }

    // 1. Unchanged retry is rejected with promotedPipeline reconciliationRequired.
    const unchangedRetry = await saveEditorPipeline({
      draftKey,
      name: 'Conflict Draft V1',
      description: '',
      icon: '',
      content: parsePipelineText(v1Yaml),
      rawContent: v1Yaml,
    });
    expect(unchangedRetry.success).toBe(false);
    expect(unchangedRetry.promotedPipeline).toEqual({
      id,
      kind: 'upsert',
      baseRevision: promotedRev,
      latestRevision: observedRevision,
      reconciliationRequired: true,
      reason: 'revision_conflict',
    });

    // 2. Even a mutating save passing expectedRevision === observedRevision is
    // unconditionally rejected while interruptedUpsertConflict exists.
    const reconciledYaml = makeDraftYaml('Reconciled Edit', 'echo reconciled');
    const blockedBeforeAck = await saveEditorPipeline({
      draftKey,
      expectedRevision: observedRevision,
      name: 'Reconciled Edit',
      description: '',
      icon: '',
      content: parsePipelineText(reconciledYaml),
      rawContent: reconciledYaml,
    });
    expect(blockedBeforeAck.success).toBe(false);
    expect(blockedBeforeAck.promotedPipeline).toEqual({
      id,
      kind: 'upsert',
      baseRevision: promotedRev,
      latestRevision: observedRevision,
      reconciliationRequired: true,
      reason: 'revision_conflict',
    });
    // Older build YAML was not overwritten.
    expect(getStoredPipeline(id).data?.info.name).toBe('Older Build Edit');

    // 3. Stale reconciledRevision is refused by IPC handler.
    await expect(
      invokeIpc(
        IPC_CHANNELS.pipelineEditorAcknowledgeWorkflowDraftReconciliation,
        {
          draftKey,
          definitionId: id,
          reconciledRevision: promotedRev,
        },
      ),
    ).rejects.toThrow();

    // 4. Main-verified acknowledgement clears interruptedUpsertConflict while
    // keeping promotedRevision strictly immutable.
    const ack = (await invokeIpc(
      IPC_CHANNELS.pipelineEditorAcknowledgeWorkflowDraftReconciliation,
      {
        draftKey,
        definitionId: id,
        reconciledRevision: observedRevision,
      },
    )) as { cleared: boolean; definitionId: string; promotedRevision: number };
    expect(ack).toEqual({
      cleared: true,
      definitionId: id,
      promotedRevision: promotedRev,
    });
    const reloaded = await getPipelineForCaller(lookup);
    expect(reloaded.success).toBe(true);
    expect(reloaded.data?.draftReconciliation).toBeUndefined();

    // 5. A stale caller omitting expectedRevision STILL conflicts against
    // immutable promotedRevision!
    const staleCallerYaml = makeDraftYaml('Stale Caller', 'echo stale');
    const staleAttempt = await saveEditorPipeline({
      draftKey,
      name: 'Stale Caller',
      description: '',
      icon: '',
      content: parsePipelineText(staleCallerYaml),
      rawContent: staleCallerYaml,
    });
    expect(staleAttempt.success).toBe(false);
    expect(staleAttempt.promotedPipeline).toEqual({
      id,
      kind: 'upsert',
      baseRevision: promotedRev,
      latestRevision: observedRevision,
      reconciliationRequired: true,
      reason: 'revision_conflict',
    });

    // 6. A reconciled save carrying draftKey + expectedRevision === observedRevision
    // succeeds cleanly!
    const reconciledSave = await saveEditorPipeline({
      draftKey,
      expectedRevision: observedRevision,
      name: 'Reconciled Edit',
      description: '',
      icon: '',
      content: parsePipelineText(reconciledYaml),
      rawContent: reconciledYaml,
    });
    expect(reconciledSave.success).toBe(true);
    expect(reconciledSave.data?.id).toBe(id);
    expect(reconciledSave.data?.revision).toBe(observedRevision + 1);
  });

  it('returns receipt_mismatch on identical retry when workflow was disabled via preferences, and enforces expectedRemoteVersion + import_unreconciled on shared-to-local draft imports', async () => {
    const { saveEditorPipeline } =
      await import('../../pipelines/pipeline-handlers');
    const { recordPipelineEnabled } =
      await import('../../pipelines/pipeline-enablement-commit');

    // 1. Receipt mismatch when workflow is disabled after promotion.
    const disableDraftKey = 'draft-disable-mismatch-02a';
    await registerDraftScope(disableDraftKey);
    const yaml = makeDraftYaml('Disable Check', 'echo check');
    const created = await saveEditorPipeline({
      draftKey: disableDraftKey,
      name: 'Disable Check',
      description: '',
      icon: '',
      content: parsePipelineText(yaml),
      rawContent: yaml,
    });
    expect(created.success).toBe(true);
    const id = created.data?.id ?? '';
    createdIds.push(id);

    await recordPipelineEnabled(id, false);
    const retryAfterDisable = await saveEditorPipeline({
      draftKey: disableDraftKey,
      name: 'Disable Check',
      description: '',
      icon: '',
      content: parsePipelineText(yaml),
      rawContent: yaml,
    });
    expect(retryAfterDisable.success).toBe(false);
    expect(retryAfterDisable.promotedPipeline).toEqual({
      id,
      kind: 'upsert',
      baseRevision: created.data?.revision ?? 0,
      latestRevision: created.data?.revision ?? 0,
      reconciliationRequired: true,
      reason: 'receipt_mismatch',
    });
    // Preserves enabled === false without re-enabling.
    expect((await readPreferencesFile()).disabledPipelineIds).toContain(id);

    // 2. Shared-to-local draft import enforces expectedRemoteVersion and
    // refuses unreconciled post-import edits with import_unreconciled.
    const importDraftKey = 'draft-shared-import-02a';
    await registerDraftScope(importDraftKey);
    const sharedContent = parsePipelineText(GOLDEN_SHARED_YAML);
    const wrongHash = await saveEditorPipeline({
      draftKey: importDraftKey,
      sourceRemoteId: GOLDEN_SHARED_REMOTE_ID,
      expectedRemoteVersion: '0'.repeat(64),
      name: sharedContent.name,
      description: sharedContent.description ?? '',
      icon: sharedContent.icon ?? '',
      content: sharedContent,
    });
    expect(wrongHash.success).toBe(false);
    expect(wrongHash.error).not.toContain('Workflow not found');

    const exactHash = createHash('sha256')
      .update(GOLDEN_SHARED_YAML, 'utf8')
      .digest('hex');
    const imported = await saveEditorPipeline({
      draftKey: importDraftKey,
      sourceRemoteId: GOLDEN_SHARED_REMOTE_ID,
      expectedRemoteVersion: exactHash,
      name: sharedContent.name,
      description: sharedContent.description ?? '',
      icon: sharedContent.icon ?? '',
      content: sharedContent,
    });
    expect(imported.success).toBe(true);
    const importedId = imported.data?.id ?? '';
    createdIds.push(importedId);

    // Identical retry of the import succeeds without creating a duplicate.
    const retryImport = await saveEditorPipeline({
      draftKey: importDraftKey,
      sourceRemoteId: GOLDEN_SHARED_REMOTE_ID,
      expectedRemoteVersion: exactHash,
      name: sharedContent.name,
      description: sharedContent.description ?? '',
      icon: sharedContent.icon ?? '',
      content: sharedContent,
    });
    expect(retryImport.success).toBe(true);
    expect(retryImport.data?.id).toBe(importedId);

    // Unreconciled post-import payload without expectedRevision returns
    // import_unreconciled without overwriting the imported workflow.
    const editedYaml = makeDraftYaml('Unreconciled Edit', 'echo edited');
    const unreconciled = await saveEditorPipeline({
      draftKey: importDraftKey,
      name: 'Unreconciled Edit',
      description: '',
      icon: '',
      content: parsePipelineText(editedYaml),
      rawContent: editedYaml,
    });
    expect(unreconciled.success).toBe(false);
    expect(unreconciled.promotedPipeline).toEqual({
      id: importedId,
      kind: 'import',
      baseRevision: imported.data?.revision ?? 0,
      latestRevision: imported.data?.revision ?? 0,
      reconciliationRequired: true,
      reason: 'import_unreconciled',
    });
    expect(getStoredPipeline(importedId).data?.info.name).toBe(
      sharedContent.name,
    );
  });

  it('opens a saved workflow assistant after a live import releases its claim', async () => {
    const journal = await import('../../pipelines/pipeline-install-intents');
    const { registerPipelineEditorHandlers } =
      await import('../../ipc/pipeline-editor');
    registerPipelineEditorHandlers();
    const yaml = makeDraftYaml('Assistant waits for install', 'echo ready');
    const saved = saveStoredPipeline({
      name: 'Assistant waits for install',
      description: '',
      icon: '',
      content: parsePipelineText(yaml),
      rawContent: yaml,
    });
    const id = saved.data?.id;
    if (!id) throw new Error('Expected saved workflow');
    createdIds.push(id);
    const intent = await journal.beginPipelineInstallIntent('shared');
    const claimed = journal.isPipelineDefinitionClaimed;
    let checked: () => void = () => undefined;
    const claimChecked = new Promise<void>((resolve) => {
      checked = resolve;
    });
    const checkSpy = jest
      .spyOn(journal, 'isPipelineDefinitionClaimed')
      .mockImplementation((definitionId) => {
        if (definitionId === id) checked();
        return claimed(definitionId);
      });
    let result: Promise<unknown>;
    try {
      await intent.noteDefinition({
        definitionId: id,
        change: 'linked',
        contentHash: hashPipelinePackageYaml(yaml),
      });
      result = invokeIpc(IPC_CHANNELS.pipelineEditorResolveWorkflowChatScope, {
        locator: { kind: 'user', pipelineId: id },
        expectedOwner: 'personal',
      }).catch((error: unknown) => error);
      await Promise.race([claimChecked, result]);
    } finally {
      checkSpy.mockRestore();
      await intent.finish();
    }
    const resolved = await result;
    if (resolved instanceof Error) throw resolved;
    if (
      typeof resolved !== 'object' ||
      resolved === null ||
      !('scopeId' in resolved)
    ) {
      throw new Error('Expected a resolved workflow scope');
    }
    expect(resolved.scopeId).toMatch(/^wf-/);
  });

  it('retries an imported draft reconciliation until the install claim is released', async () => {
    const { getPipelineForCaller, saveEditorPipeline } =
      await import('../../pipelines/pipeline-handlers');
    const { getWorkflowChatRegistry } =
      await import('../../pipeline-editor/workflow-chat-registry');
    const {
      findUnresolvedCommittedImport,
      isPipelineDefinitionClaimed,
      recoverInterruptedPipelineInstalls,
      setCommittedImportReceiptRecoveryDependencies,
    } = await import('../../pipelines/pipeline-install-intents');
    const draftKey = 'draft-import-reconciliation-claim';
    const scopeId = await registerDraftScope(draftKey);
    const registry = getWorkflowChatRegistry();
    const sharedContent = parsePipelineText(GOLDEN_SHARED_YAML);
    setCommittedImportReceiptRecoveryDependencies({
      registry: () => ({
        ...registry,
        promoteDraftWorkflowChatScope: (): Promise<never> =>
          Promise.reject(new Error('Import finalization interrupted')),
      }),
    });
    try {
      await saveEditorPipeline({
        draftKey,
        sourceRemoteId: GOLDEN_SHARED_REMOTE_ID,
        expectedRemoteVersion: createHash('sha256')
          .update(GOLDEN_SHARED_YAML, 'utf8')
          .digest('hex'),
        name: sharedContent.name,
        description: '',
        icon: '',
        content: sharedContent,
      });
      const pending = await findUnresolvedCommittedImport({
        draftKey,
        owner: 'personal',
      });
      if (!pending?.payload)
        throw new Error('Expected a committed import intent');
      const { definitionId: id, revision } = pending.payload;
      createdIds.push(id);
      await recoverInterruptedPipelineInstalls();
      expect(isPipelineDefinitionClaimed(id)).toBe(true);
      const acknowledge = (): Promise<unknown> =>
        invokeIpc(
          IPC_CHANNELS.pipelineEditorAcknowledgeWorkflowDraftReconciliation,
          { draftKey, definitionId: id, reconciledRevision: revision },
        );
      await expect(acknowledge()).rejects.toThrow();
      expect(
        await registry.getDraftWorkflowState(draftKey, { kind: 'personal' }),
      ).toMatchObject({
        kind: 'promoted',
        scopeId,
      });
      expect(
        (await getPipelineForCaller({ id, includeDraftReconciliation: true }))
          .data?.draftReconciliation,
      ).toMatchObject({ draftKey, reason: 'import_unreconciled' });
      setCommittedImportReceiptRecoveryDependencies(null);
      await expect(acknowledge()).resolves.toMatchObject({ definitionId: id });
      expect(isPipelineDefinitionClaimed(id)).toBe(false);
      expect(
        await findUnresolvedCommittedImport({ draftKey, owner: 'personal' }),
      ).toBeNull();
      const edited = parsePipelineText(
        makeDraftYaml('Edited imported workflow', 'echo later'),
      );
      await expect(
        saveEditorPipeline({
          id,
          expectedRevision: revision,
          name: edited.name,
          description: '',
          icon: '',
          content: edited,
        }),
      ).resolves.toMatchObject({ success: true });
    } finally {
      setCommittedImportReceiptRecoveryDependencies(null);
    }
  });

  it('refuses unpromoted draft imports targeting an existing id, serializes concurrent draft saves, retains sealed intents when post-promotion receipt fails, and keeps conflict latch intact when owner changes before reconciliation commit (CAN-8244 phase 02a)', async () => {
    const { saveEditorPipeline } =
      await import('../../pipelines/pipeline-handlers');
    const workflowChatRegistry =
      await import('../../pipeline-editor/workflow-chat-registry');
    const { getPipelineUpsertIntentStore } =
      await import('../../pipelines/pipeline-upsert-intents');
    const { acknowledgeWorkflowDraftReconciliationForRenderer } =
      await import('../../pipeline-editor/workflow-draft-reconciliation');
    const { setWorkflowScopeSelectedOwnerReader } =
      await import('../../pipeline-editor/workflow-scope-access');
    const { WorkflowChatScopeOwnerChangedError } =
      await import('../../pipeline-editor/workflow-scope-resolution');
    const { recordUserPipelineOwner } =
      await import('../../pipelines/pipeline-local-metadata-store');

    // 1. Unpromoted draft import with an existing destination id is refused
    // without touching the existing workflow or its owner.
    const existingId = await world.saveUserPipeline(
      makeDraftYaml('Other Owner Workflow', 'echo original'),
      'other-owner-existing',
    );
    createdIds.push(existingId);
    recordUserPipelineOwner(existingId, 'org:other-org');
    const badImportDraftKey = 'draft-existing-id-import-02a';
    await registerDraftScope(badImportDraftKey);
    const sharedContent = parsePipelineText(GOLDEN_SHARED_YAML);
    const rejectedImport = await saveEditorPipeline({
      draftKey: badImportDraftKey,
      id: existingId,
      sourceRemoteId: GOLDEN_SHARED_REMOTE_ID,
      name: sharedContent.name,
      description: sharedContent.description ?? '',
      icon: sharedContent.icon ?? '',
      content: sharedContent,
    });
    expect(rejectedImport.success).toBe(false);
    expect(rejectedImport.error).toContain('cannot target an existing');
    expect(getStoredPipeline(existingId).data?.info.name).toBe(
      'Other Owner Workflow',
    );
    expect(
      readPipelineLocalMetadata({
        type: 'stored',
        source: 'user',
        value: existingId,
      }).owner,
    ).toBe('org:other-org');

    // 2. Concurrent first saves through the same draft create one workflow.
    // The other editor did not load the resulting revision.
    const concurrentDraftKey = 'draft-concurrent-save-02a';
    await registerDraftScope(concurrentDraftKey);
    const beforeIds = new Set(
      (listStoredPipelines().data ?? []).map((row) => row.id),
    );
    const firstYaml = makeDraftYaml('Concurrent First', 'echo first');
    const secondYaml = makeDraftYaml('Concurrent Second', 'echo second');
    const [resA, resB] = await Promise.all([
      saveEditorPipeline({
        draftKey: concurrentDraftKey,
        name: 'Concurrent First',
        description: '',
        icon: '',
        content: parsePipelineText(firstYaml),
        rawContent: firstYaml,
      }),
      saveEditorPipeline({
        draftKey: concurrentDraftKey,
        name: 'Concurrent Second',
        description: '',
        icon: '',
        content: parsePipelineText(secondYaml),
        rawContent: secondYaml,
      }),
    ]);
    const committed = resA.success ? resA : resB;
    const stale = resA.success ? resB : resA;
    expect(committed.success).toBe(true);
    const committedId = committed.data?.id ?? '';
    expect(committedId).toBeTruthy();
    expect(stale).toMatchObject({
      success: false,
      promotedPipeline: { id: committedId, reconciliationRequired: true },
    });
    expect(getStoredPipeline(committedId).data?.info.name).toBe(
      committed.data?.name,
    );
    const addedIds = (listStoredPipelines().data ?? [])
      .map((row) => row.id)
      .filter((candidate) => !beforeIds.has(candidate));
    expect(addedIds).toEqual([committedId]);
    createdIds.push(committedId);

    // 3. When post-promotion receipt persistence fails after a committed
    // update, the sealed upsert intent stays on disk, save returns
    // outcome: 'unknown', and the next identical retry recovers and succeeds.
    const intentDraftKey = 'draft-post-promo-intent-02a';
    await registerDraftScope(intentDraftKey);
    const baseYaml = makeDraftYaml('Intent Base', 'echo base');
    const baseCreated = await saveEditorPipeline({
      draftKey: intentDraftKey,
      name: 'Intent Base',
      description: '',
      icon: '',
      content: parsePipelineText(baseYaml),
      rawContent: baseYaml,
    });
    expect(baseCreated.success).toBe(true);
    const intentWorkflowId = baseCreated.data?.id ?? '';
    createdIds.push(intentWorkflowId);

    const realRegistry = workflowChatRegistry.getWorkflowChatRegistry();
    let failOnce = true;
    const registrySpy = jest
      .spyOn(workflowChatRegistry, 'getWorkflowChatRegistry')
      .mockImplementation(() => ({
        ...realRegistry,
        recordDraftPostPromotionReceipt: (
          ...args
        ): ReturnType<typeof realRegistry.recordDraftPostPromotionReceipt> => {
          if (failOnce) {
            failOnce = false;
            return Promise.reject(
              new Error('simulated post-promotion receipt write failure'),
            );
          }
          return realRegistry.recordDraftPostPromotionReceipt(...args);
        },
      }));
    const updatedYaml = makeDraftYaml('Intent Updated', 'echo updated');
    try {
      const unknownOutcome = await saveEditorPipeline({
        draftKey: intentDraftKey,
        expectedRevision: baseCreated.data?.revision,
        name: 'Intent Updated',
        description: '',
        icon: '',
        content: parsePipelineText(updatedYaml),
        rawContent: updatedYaml,
      });
      expect(unknownOutcome.success).toBe(false);
      expect(unknownOutcome.outcome).toBe('unknown');
      // Sealed upsert intent remains on disk until registry receipt commits.
      const remainingKeys =
        await getPipelineUpsertIntentStore().listCallerKeys();
      expect(remainingKeys.length).toBeGreaterThan(0);
    } finally {
      registrySpy.mockRestore();
    }

    // Identical retry recovers the retained sealed intent, records the
    // post-promotion receipt, clears the intent, and returns success (not a
    // false revision_conflict).
    const recoveredRetry = await saveEditorPipeline({
      draftKey: intentDraftKey,
      name: 'Intent Updated',
      description: '',
      icon: '',
      content: parsePipelineText(updatedYaml),
      rawContent: updatedYaml,
    });
    expect(recoveredRetry.success).toBe(true);
    expect(recoveredRetry.data?.id).toBe(intentWorkflowId);
    expect(await getPipelineUpsertIntentStore().listCallerKeys()).toEqual([]);

    // 4. If workspace selection changes before the reconciliation commit
    // installs, the acknowledgment rejects and leaves interruptedUpsertConflict
    // intact on disk.
    const raceDraftKey = 'draft-reconcile-commit-race-02a';
    await registerDraftScope(raceDraftKey);
    const raceYaml = makeDraftYaml('Race Initial', 'echo race');
    const raceCreated = await saveEditorPipeline({
      draftKey: raceDraftKey,
      name: 'Race Initial',
      description: '',
      icon: '',
      content: parsePipelineText(raceYaml),
      rawContent: raceYaml,
    });
    expect(raceCreated.success).toBe(true);
    const raceId = raceCreated.data?.id ?? '';
    const raceRev = raceCreated.data?.revision ?? 0;
    createdIds.push(raceId);

    const raceOtherYaml = makeDraftYaml('Race External', 'echo external');
    const raceExternal = saveStoredPipeline({
      id: raceId,
      name: 'Race External',
      description: '',
      icon: '',
      content: parsePipelineText(raceOtherYaml),
      rawContent: raceOtherYaml,
    });
    expect(raceExternal.success).toBe(true);
    const raceObservedRev = raceExternal.data?.revision ?? raceRev + 1;
    await realRegistry.recordDraftInterruptedUpsertConflict(
      raceDraftKey,
      { kind: 'personal' },
      {
        requestFingerprint: 'f'.repeat(64),
        baseRevision: raceRev,
        observedRevision: raceObservedRev,
      },
    );

    let selectionRev = 1;
    setWorkflowScopeSelectedOwnerReader(
      () => ({ kind: 'personal' }),
      () => selectionRev,
    );
    await expect(
      acknowledgeWorkflowDraftReconciliationForRenderer(
        {
          draftKey: raceDraftKey,
          definitionId: raceId,
          reconciledRevision: raceObservedRev,
        },
        {
          readStoredRevision: (): number => {
            // Simulate workspace selection changing right before commit.
            selectionRev += 1;
            return raceObservedRev;
          },
        },
      ),
    ).rejects.toBeInstanceOf(WorkflowChatScopeOwnerChangedError);

    // Conflict latch must still be intact on disk and continue blocking saves.
    const stateAfterRejectedAck = await realRegistry.getDraftWorkflowState(
      raceDraftKey,
      { kind: 'personal' },
    );
    expect(stateAfterRejectedAck.kind).toBe('promoted');
    if (stateAfterRejectedAck.kind === 'promoted') {
      expect(stateAfterRejectedAck.interruptedUpsertConflict).toEqual({
        requestFingerprint: 'f'.repeat(64),
        baseRevision: raceRev,
        observedRevision: raceObservedRev,
      });
    }
    const stillBlocked = await saveEditorPipeline({
      draftKey: raceDraftKey,
      expectedRevision: raceObservedRev,
      name: 'Race After Rejected Ack',
      description: '',
      icon: '',
      content: parsePipelineText(raceOtherYaml),
      rawContent: raceOtherYaml,
    });
    expect(stillBlocked.success).toBe(false);
    expect(stillBlocked.promotedPipeline?.reason).toBe('revision_conflict');
  });

  it('preserves live concurrent imports during draft saves, enforces core share reauthorization and revision-guarded replay, syncs cloud schedules on recovered updates, and aborts reconciliation if stored revision advances before commit (CAN-8244 phase 02a round 2)', async () => {
    const { saveEditorPipeline } =
      await import('../../pipelines/pipeline-handlers');
    const workflowChatRegistry =
      await import('../../pipeline-editor/workflow-chat-registry');
    const { beginPipelineInstallIntent } =
      await import('../../pipelines/pipeline-install-intents');
    const { acknowledgeWorkflowDraftReconciliationForRenderer } =
      await import('../../pipeline-editor/workflow-draft-reconciliation');
    const { setWorkflowScopeSelectedOwnerReader } =
      await import('../../pipeline-editor/workflow-scope-access');
    const preferencesStore = await import('../../lib/preferences-store');
    const { inspectStoredPipelineDocument } =
      await import('@canopy/execution-engine/pipelines/store');
    const { saveUserPipeline } =
      await import('../../canopy-runtime/pipeline-definition-dispatch');
    const { getPipelineUpsertIntentStore } =
      await import('../../pipelines/pipeline-upsert-intents');

    // 1. Draft save recovery must NOT roll back a live concurrent import.
    const liveImportIntent = await beginPipelineInstallIntent('shared');
    const liveImportYaml = makeDraftYaml('Live Concurrent Import', 'echo live');
    const liveImportSaved = saveStoredPipeline({
      name: 'Live Concurrent Import',
      description: '',
      icon: '',
      content: parsePipelineText(liveImportYaml),
      rawContent: liveImportYaml,
    });
    expect(liveImportSaved.success).toBe(true);
    const liveImportId = liveImportSaved.data?.id ?? '';
    createdIds.push(liveImportId);
    try {
      await liveImportIntent.noteDefinition({
        definitionId: liveImportId,
        change: 'created',
        contentHash: hashPipelinePackageYaml(liveImportYaml),
      });
      const concurrentDraftKey = 'draft-live-import-safe-02a';
      await registerDraftScope(concurrentDraftKey);
      const otherYaml = makeDraftYaml('Unrelated Draft Save', 'echo other');
      const otherSaved = await saveEditorPipeline({
        draftKey: concurrentDraftKey,
        name: 'Unrelated Draft Save',
        description: '',
        icon: '',
        content: parsePipelineText(otherYaml),
        rawContent: otherYaml,
      });
      expect(otherSaved.success).toBe(true);
      createdIds.push(otherSaved.data?.id ?? '');
      // Live concurrent import must still be intact on disk!
      expect(getStoredPipeline(liveImportId).success).toBe(true);
      expect(getStoredPipeline(liveImportId).data?.info.name).toBe(
        'Live Concurrent Import',
      );
    } finally {
      await liveImportIntent.finish();
    }

    // 2. Identical replay of a shared-to-local draft import reauthorizes
    // through core and refuses when share access has been revoked.
    const contextsSpy = jest
      .spyOn(resourceLanes, 'pipelineResourceContextEnabled')
      .mockReturnValue(true);
    const revokedDraftKey = 'draft-revoked-share-replay-02a';
    await registerDraftScope(revokedDraftKey);
    const sharedContent = parsePipelineText(GOLDEN_SHARED_YAML);
    const exactHash = createHash('sha256')
      .update(GOLDEN_SHARED_YAML, 'utf8')
      .digest('hex');
    const origFetch = global.fetch;
    try {
      const imported = await saveEditorPipeline({
        draftKey: revokedDraftKey,
        sourceRemoteId: GOLDEN_SHARED_REMOTE_ID,
        expectedRemoteVersion: exactHash,
        name: sharedContent.name,
        description: sharedContent.description ?? '',
        icon: sharedContent.icon ?? '',
        content: sharedContent,
      });
      expect(imported.success).toBe(true);
      const importedId = imported.data?.id ?? '';
      createdIds.push(importedId);

      // Revoke access to the remote share.
      global.fetch = (input, init): Promise<Response> => {
        const href =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (href.includes(GOLDEN_SHARED_REMOTE_ID)) {
          return Promise.resolve(
            new Response(JSON.stringify({ error: 'Not found' }), {
              status: 404,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }
        return origFetch(input, init);
      };

      const revokedRetry = await saveEditorPipeline({
        draftKey: revokedDraftKey,
        sourceRemoteId: GOLDEN_SHARED_REMOTE_ID,
        expectedRemoteVersion: exactHash,
        name: sharedContent.name,
        description: sharedContent.description ?? '',
        icon: sharedContent.icon ?? '',
        content: sharedContent,
      });
      expect(revokedRetry.success).toBe(false);
      expect(revokedRetry.data).toBeUndefined();
    } finally {
      global.fetch = origFetch;
      contextsSpy.mockRestore();
    }

    // 3. Replay detects an intervening revision during async preferences read
    // and refuses to approve the newer revision with the older receipt.
    const raceReplayDraftKey = 'draft-replay-revision-race-02a';
    await registerDraftScope(raceReplayDraftKey);
    const v1Yaml = makeDraftYaml('Replay V1', 'echo v1');
    const v1Created = await saveEditorPipeline({
      draftKey: raceReplayDraftKey,
      name: 'Replay V1',
      description: '',
      icon: '',
      content: parsePipelineText(v1Yaml),
      rawContent: v1Yaml,
    });
    expect(v1Created.success).toBe(true);
    const raceReplayId = v1Created.data?.id ?? '';
    createdIds.push(raceReplayId);
    const v1PersonAuthoredContentHash = readPipelineLocalMetadata({
      type: 'stored',
      source: 'user',
      value: raceReplayId,
    }).personAuthoredContentHash;

    const realReadPrefs = preferencesStore.readPreferencesFile;
    let injectEditDuringReplayPrefs = false;
    let readPrefsCount = 0;
    const prefsSpy = jest
      .spyOn(preferencesStore, 'readPreferencesFile')
      .mockImplementation(async () => {
        const prefs = await realReadPrefs();
        readPrefsCount += 1;
        // Inject an intervening write during the replay helper's prefs await
        // (2nd call inside saveEditorPipeline after handlePromotedDraftSave's initial live read).
        if (injectEditDuringReplayPrefs && readPrefsCount >= 2) {
          injectEditDuringReplayPrefs = false;
          const v2Yaml = makeDraftYaml('Intervening Agent Edit', 'echo agent');
          saveStoredPipeline({
            id: raceReplayId,
            name: 'Intervening Agent Edit',
            description: '',
            icon: '',
            content: parsePipelineText(v2Yaml),
            rawContent: v2Yaml,
          });
        }
        return prefs;
      });
    try {
      injectEditDuringReplayPrefs = true;
      const raceRetry = await saveEditorPipeline({
        draftKey: raceReplayDraftKey,
        name: 'Replay V1',
        description: '',
        icon: '',
        content: parsePipelineText(v1Yaml),
        rawContent: v1Yaml,
      });
      expect(raceRetry.success).toBe(false);
      expect(raceRetry.promotedPipeline?.reason).toBe('receipt_mismatch');
      // Must NOT have stamped personAuthoredContentHash for the intervening revision 2.
      expect(
        readPipelineLocalMetadata({
          type: 'stored',
          source: 'user',
          value: raceReplayId,
        }).personAuthoredContentHash,
      ).toBe(v1PersonAuthoredContentHash);
    } finally {
      prefsSpy.mockRestore();
    }

    // 4. Recovered post-promotion update replay invokes cloud schedule sync.
    const syncDraftKey = 'draft-recovered-sync-02a';
    await registerDraftScope(syncDraftKey);
    const syncV1Yaml = makeDraftYaml('Sync V1', 'echo sync1');
    const syncCreated = await saveEditorPipeline({
      draftKey: syncDraftKey,
      name: 'Sync V1',
      description: '',
      icon: '',
      content: parsePipelineText(syncV1Yaml),
      rawContent: syncV1Yaml,
    });
    expect(syncCreated.success).toBe(true);
    const syncId = syncCreated.data?.id ?? '';
    createdIds.push(syncId);

    const realRegistry = workflowChatRegistry.getWorkflowChatRegistry();
    let failReceiptOnce = true;
    const registrySpy = jest
      .spyOn(workflowChatRegistry, 'getWorkflowChatRegistry')
      .mockImplementation(() => ({
        ...realRegistry,
        recordDraftPostPromotionReceipt: (
          ...args
        ): ReturnType<typeof realRegistry.recordDraftPostPromotionReceipt> => {
          if (failReceiptOnce) {
            failReceiptOnce = false;
            return Promise.reject(new Error('transient registry failure'));
          }
          return realRegistry.recordDraftPostPromotionReceipt(...args);
        },
      }));
    const syncCloudSpy = jest
      .spyOn(getAutomationsService(), 'syncCloudSchedulesAfterPipelineSave')
      .mockResolvedValue(undefined);
    const syncV2Yaml = makeDraftYaml('Sync V2', 'echo sync2');
    try {
      const unknownSave = await saveEditorPipeline({
        draftKey: syncDraftKey,
        expectedRevision: syncCreated.data?.revision,
        name: 'Sync V2',
        description: '',
        icon: '',
        content: parsePipelineText(syncV2Yaml),
        rawContent: syncV2Yaml,
      });
      expect(unknownSave.success).toBe(false);
      expect(unknownSave.outcome).toBe('unknown');
      expect(syncCloudSpy).not.toHaveBeenCalledWith(syncId, 'Sync V2');
    } finally {
      registrySpy.mockRestore();
    }

    try {
      const recoveredReplay = await saveEditorPipeline({
        draftKey: syncDraftKey,
        name: 'Sync V2',
        description: '',
        icon: '',
        content: parsePipelineText(syncV2Yaml),
        rawContent: syncV2Yaml,
      });
      expect(recoveredReplay.success).toBe(true);
      expect(syncCloudSpy).toHaveBeenCalledWith(syncId, 'Sync V2');
    } finally {
      syncCloudSpy.mockRestore();
    }

    // 5. Reconciliation aborts before commit if stored revision advances
    // between the initial check and registry install, keeping the latch intact.
    const revRaceDraftKey = 'draft-reconcile-rev-race-02a';
    await registerDraftScope(revRaceDraftKey);
    const revInitialYaml = makeDraftYaml('Rev Race Initial', 'echo r1');
    const revCreated = await saveEditorPipeline({
      draftKey: revRaceDraftKey,
      name: 'Rev Race Initial',
      description: '',
      icon: '',
      content: parsePipelineText(revInitialYaml),
      rawContent: revInitialYaml,
    });
    expect(revCreated.success).toBe(true);
    const revId = revCreated.data?.id ?? '';
    const revBase = revCreated.data?.revision ?? 0;
    createdIds.push(revId);

    const revExternalYaml = makeDraftYaml('Rev Race External', 'echo r2');
    const revExternal = saveStoredPipeline({
      id: revId,
      name: 'Rev Race External',
      description: '',
      icon: '',
      content: parsePipelineText(revExternalYaml),
      rawContent: revExternalYaml,
    });
    expect(revExternal.success).toBe(true);
    const observedRev = revExternal.data?.revision ?? revBase + 1;
    await realRegistry.recordDraftInterruptedUpsertConflict(
      revRaceDraftKey,
      { kind: 'personal' },
      {
        requestFingerprint: 'e'.repeat(64),
        baseRevision: revBase,
        observedRevision: observedRev,
      },
    );

    setWorkflowScopeSelectedOwnerReader(
      () => ({ kind: 'personal' }),
      () => 1,
    );
    let revisionReads = 0;
    await expect(
      acknowledgeWorkflowDraftReconciliationForRenderer(
        {
          draftKey: revRaceDraftKey,
          definitionId: revId,
          reconciledRevision: observedRev,
        },
        {
          readStoredRevision: (): number => {
            revisionReads += 1;
            // First read matches observedRev; commit-point recheck observes a newer revision.
            return revisionReads === 1 ? observedRev : observedRev + 1;
          },
        },
      ),
    ).rejects.toThrow(
      'Stored workflow revision changed before reconciliation committed.',
    );

    const afterRevRace = await realRegistry.getDraftWorkflowState(
      revRaceDraftKey,
      { kind: 'personal' },
    );
    expect(afterRevRace.kind).toBe('promoted');
    if (afterRevRace.kind === 'promoted') {
      expect(afterRevRace.interruptedUpsertConflict).toEqual({
        requestFingerprint: 'e'.repeat(64),
        baseRevision: revBase,
        observedRevision: observedRev,
      });
    }

    // 6. Recovered draft save keeps its sealed intent and returns recoverable
    // outcome: unknown when another window created a conflicting user:<id>
    // chat scope before promotion; retrying after retirement preserves draft
    // chat history and removes the intent.
    const conflictScopeDraftKey = 'draft-conflict-scope-02a';
    const conflictDraftScope = await registerDraftScope(conflictScopeDraftKey);
    const conflictYaml = makeDraftYaml('Conflict Scope Save', 'echo scope');
    const conflictIntentStore = getPipelineUpsertIntentStore();
    let competingScopeId = '';
    let conflictDefId = '';
    let injectedConflict = false;
    const competeOnceSpy = jest
      .spyOn(workflowChatRegistry, 'getWorkflowChatRegistry')
      .mockImplementation(() => ({
        ...realRegistry,
        promoteDraftWorkflowChatScope: async (
          args,
        ): ReturnType<typeof realRegistry.promoteDraftWorkflowChatScope> => {
          if (!injectedConflict) {
            injectedConflict = true;
            conflictDefId = args.receipt.definitionId;
            const competing =
              await realRegistry.resolveOrCreateWorkflowChatScope(
                { kind: 'user', pipelineId: args.receipt.definitionId },
                { kind: 'personal' },
              );
            competingScopeId = competing.scopeId;
          }
          return realRegistry.promoteDraftWorkflowChatScope(args);
        },
      }));
    try {
      const refusedRecoverySave = await saveEditorPipeline({
        draftKey: conflictScopeDraftKey,
        name: 'Conflict Scope Save',
        description: '',
        icon: '',
        content: parsePipelineText(conflictYaml),
        rawContent: conflictYaml,
      });
      expect(refusedRecoverySave.success).toBe(false);
      expect(refusedRecoverySave.outcome).toBe('unknown');
      expect(conflictDefId).not.toBe('');
      createdIds.push(conflictDefId);
      expect(competingScopeId).not.toBe('');
      expect(competingScopeId).not.toBe(conflictDraftScope);
      expect(
        await conflictIntentStore.findUnresolvedIntent({
          draftKey: conflictScopeDraftKey,
          owner: 'personal',
        }),
      ).not.toBeNull();
    } finally {
      competeOnceSpy.mockRestore();
    }

    // Once the conflicting scope is retired, retrying recovery promotes the
    // draft scope cleanly, preserving draft chat history and removing the intent.
    await realRegistry.retireWorkflowChatScope(competingScopeId);
    const recoveredSave = await saveEditorPipeline({
      draftKey: conflictScopeDraftKey,
      name: 'Conflict Scope Save',
      description: '',
      icon: '',
      content: parsePipelineText(conflictYaml),
      rawContent: conflictYaml,
    });
    expect(recoveredSave.success).toBe(true);
    expect(recoveredSave.data?.id).toBe(conflictDefId);
    expect(
      await conflictIntentStore.findUnresolvedIntent({
        draftKey: conflictScopeDraftKey,
        owner: 'personal',
      }),
    ).toBeNull();
    const resolvedUserScope =
      await realRegistry.resolveOrCreateWorkflowChatScope(
        { kind: 'user', pipelineId: conflictDefId },
        { kind: 'personal' },
      );
    expect(resolvedUserScope.scopeId).toBe(conflictDraftScope);

    // 7. Reconciliation serializes its final check and registry publication
    // against both workspace selection changes (selection lock) and core
    // workflow writes (schedule guard).
    const order: string[] = [];
    let selectionChain: Promise<void> = Promise.resolve();
    let activeSelectionRev = 1;
    const runSerializedSelection = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = selectionChain.then(fn);
      selectionChain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };
    setWorkflowScopeSelectedOwnerReader(
      () => ({ kind: 'personal' }),
      () => activeSelectionRev,
      runSerializedSelection,
    );
    const revWriteYaml = makeDraftYaml('Rev Race Serialized Write', 'echo r3');
    let releaseAckHook: (() => void) | null = null;
    const ackInsideLock = new Promise<void>((resolve) => {
      releaseAckHook = resolve;
    });
    let ackReads = 0;
    let selectionRevAtCommit = -1;
    const ackPromise = acknowledgeWorkflowDraftReconciliationForRenderer(
      {
        draftKey: revRaceDraftKey,
        definitionId: revId,
        reconciledRevision: observedRev,
      },
      {
        readStoredRevision: async (id: string): Promise<number | null> => {
          ackReads += 1;
          if (ackReads === 1) {
            order.push('ack-check');
            releaseAckHook?.();
            await new Promise((r) => setTimeout(r, 25));
          } else {
            selectionRevAtCommit = activeSelectionRev;
            order.push('ack-before-commit');
          }
          const doc = inspectStoredPipelineDocument(id);
          return doc.kind === 'stored' ? doc.revision : null;
        },
      },
    );
    await ackInsideLock;
    const queuedSelectionSwitch = runSerializedSelection((): Promise<void> => {
      activeSelectionRev += 1;
      order.push('selection-switched');
      return Promise.resolve();
    });
    const queuedCoreWrite = saveUserPipeline({
      id: revId,
      expectedRevision: observedRev,
      name: 'Rev Race Serialized Write',
      description: '',
      icon: '',
      content: parsePipelineText(revWriteYaml),
      rawContent: revWriteYaml,
    }).then((res) => {
      order.push('core-write-done');
      return res;
    });
    const [ackResult, , writeResult] = await Promise.all([
      ackPromise,
      queuedSelectionSwitch,
      queuedCoreWrite,
    ]);
    expect(ackResult.cleared).toBe(true);
    expect(writeResult.success).toBe(true);
    expect(selectionRevAtCommit).toBe(1);
    expect(order.lastIndexOf('ack-before-commit')).toBeLessThan(
      order.indexOf('selection-switched'),
    );
    expect(order.lastIndexOf('ack-before-commit')).toBeLessThan(
      order.indexOf('core-write-done'),
    );
  });
});

// CAN-9466: a repository pipeline file is read contained to its project
// pipelines directory and bounded like discovery, on every caller that holds
// a repository path; the app's own store files keep the plain loader.
describe('bounded project pipeline file reads (CAN-9466)', () => {
  type DiscoveryModule = typeof ProjectPipelineDiscovery;
  type FsPromises = typeof NodeFsPromises;
  const actualFs = (): FsPromises =>
    jest.requireActual<FsPromises>('node:fs/promises');
  const BOUNDED_YAML = GOLDEN_PROJECT_PIPELINE_YAML.replace(
    'Golden project pipeline',
    'Golden bounded pipeline',
  );
  const SMALL: { maxBytes: number; maxSerializedBytes: number } = {
    maxBytes: 4_096,
    maxSerializedBytes: 4_096,
  };
  let discovery: DiscoveryModule;
  let base: string;
  let checkout: string;
  let pipelinesDir: string;
  let outsideDir: string;

  const write = (name: string, text: string): string => {
    const filePath = join(pipelinesDir, name);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, text);
    return filePath;
  };
  const refusalOf = async (read: Promise<unknown>): Promise<Error> => {
    try {
      await read;
    } catch (error) {
      if (error instanceof Error) return error;
      throw error;
    }
    throw new Error('The read was expected to be refused.');
  };
  const reasonOf = (error: Error): string =>
    error instanceof discovery.ProjectPipelineFileRefusal
      ? error.reason
      : `not a refusal: ${error.message}`;
  /**
   * Make the second real-path read of `target` (the loader's recheck with
   * the file held open) report `replacement`, as a swap between the
   * containment check and the open would.
   */
  const swapOnRecheck = (
    target: string,
    replacement: string,
  ): jest.SpiedFunction<FsPromises['realpath']> => {
    const original = actualFs().realpath;
    let reads = 0;
    return jest
      .spyOn(actualFs(), 'realpath')
      .mockImplementation(async (candidate, options) => {
        if (String(candidate) === target) {
          reads += 1;
          if (reads === 2) return replacement;
        }
        return original(candidate, options);
      });
  };

  beforeAll(async () => {
    discovery = await import('../../pipelines/project-pipeline-discovery');
    const { registerAutomationsHandlers } =
      await import('../../ipc/automations');
    registerAutomationsHandlers({
      getMainWindow: () => null,
      getAppAdvisorWindow: () => null,
      // No schedule starts here, so nothing opens a window.
      openAppAdvisorWindow: () =>
        Promise.reject(new Error('No window in this golden.')),
      ensureAppAdvisorWindow: () =>
        Promise.reject(new Error('No window in this golden.')),
      sendAppAdvisorWindowCommand: () => undefined,
    });
    base = join(world.root, 'can-9466');
    checkout = join(base, 'checkout');
    pipelinesDir = getProjectPipelinesDir(checkout);
    outsideDir = join(base, 'outside');
    mkdirSync(pipelinesDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
  });

  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reads an ordinary file and a symlink inside the directory as before', async () => {
    const filePath = write('ordinary.yaml', BOUNDED_YAML);
    const linked = join(pipelinesDir, 'linked.yaml');
    symlinkSync(filePath, linked);
    const expected = parsePipelineText(BOUNDED_YAML);
    expect(
      await discovery.loadProjectPipelineWithinBounds(checkout, filePath),
    ).toEqual(expected);
    expect(
      await discovery.loadProjectPipelineWithinBounds(checkout, linked),
    ).toEqual(expected);
  });

  it('refuses a symlink out of the pipelines directory without naming its target', async () => {
    const target = join(outsideDir, 'secret-target.yaml');
    writeFileSync(target, BOUNDED_YAML);
    const linked = join(pipelinesDir, 'escape.yaml');
    symlinkSync(target, linked);
    const error = await refusalOf(
      discovery.loadProjectPipelineWithinBounds(checkout, linked),
    );
    expect(reasonOf(error)).toBe('outside-pipelines-directory');
    expect(error.message).toBe(
      'Workflow file is outside the project pipelines directory',
    );
    expect(error.message).not.toContain('secret-target');
    expect(error.message).not.toContain(base);
    if (process.platform === 'win32') return;
    // Refused before the open: an outside FIFO is never opened, so the
    // reason is still containment, not the file's type.
    const outsideFifo = join(outsideDir, 'secret-fifo');
    execFileSync('mkfifo', [outsideFifo]);
    const fifoLink = join(pipelinesDir, 'escape-fifo.yaml');
    symlinkSync(outsideFifo, fifoLink);
    expect(
      reasonOf(
        await refusalOf(
          discovery.loadProjectPipelineWithinBounds(checkout, fifoLink),
        ),
      ),
    ).toBe('outside-pipelines-directory');
  });

  it('refuses a path outside every pipelines directory', async () => {
    const stray = join(checkout, 'stray.yaml');
    writeFileSync(stray, BOUNDED_YAML);
    expect(
      reasonOf(
        await refusalOf(
          discovery.loadProjectPipelineWithinBounds(checkout, stray),
        ),
      ),
    ).toBe('outside-pipelines-directory');
  });

  it('refuses a pipelines directory that resolves outside the checkout', async () => {
    const linkedCheckout = join(base, 'linked-checkout');
    const linkedPipelines = getProjectPipelinesDir(linkedCheckout);
    const outsideConfig = join(outsideDir, 'config');
    mkdirSync(join(outsideConfig, 'pipelines'), { recursive: true });
    writeFileSync(join(outsideConfig, 'pipelines', 'a.yaml'), BOUNDED_YAML);
    mkdirSync(linkedCheckout, { recursive: true });
    symlinkSync(outsideConfig, dirname(linkedPipelines));
    expect(
      reasonOf(
        await refusalOf(
          discovery.loadProjectPipelineWithinBounds(
            linkedCheckout,
            join(linkedPipelines, 'a.yaml'),
          ),
        ),
      ),
    ).toBe('outside-pipelines-directory');
  });

  (process.platform === 'win32' ? it.skip : it)(
    'refuses a FIFO as not a file without blocking on it',
    async () => {
      const fifo = join(pipelinesDir, 'fifo.yaml');
      execFileSync('mkfifo', [fifo]);
      expect(
        reasonOf(
          await refusalOf(
            discovery.loadProjectPipelineWithinBounds(checkout, fifo),
          ),
        ),
      ).toBe('not-a-file');
    },
    10_000,
  );

  it('refuses a file over the byte bound without reading it in full', async () => {
    const filePath = write(
      'large.yaml',
      `${BOUNDED_YAML}#${'x'.repeat(SMALL.maxBytes)}\n`,
    );
    const original = actualFs().open;
    let bytesRead = 0;
    jest
      .spyOn(actualFs(), 'open')
      .mockImplementation(async (...args: Parameters<FsPromises['open']>) => {
        const handle = await original(...args);
        const read = handle.read.bind(handle);
        jest
          .spyOn(handle, 'read')
          .mockImplementation(async (...readArgs: Parameters<typeof read>) => {
            const result = await read(...readArgs);
            bytesRead += result.bytesRead;
            return result;
          });
        return handle;
      });
    expect(
      reasonOf(
        await refusalOf(
          discovery.loadProjectPipelineWithinBounds(checkout, filePath, SMALL),
        ),
      ),
    ).toBe('too-large');
    expect(bytesRead).toBeLessThanOrEqual(SMALL.maxBytes + 1);
  });

  it('refuses an alias-amplified document once parsed', async () => {
    const levels = ['a0: &a0 ["xxxxxxxxxxxxxxxx"]'];
    for (let level = 1; level <= 9; level += 1)
      levels.push(
        `a${level}: &a${level} [${Array(10)
          .fill(`*a${level - 1}`)
          .join(', ')}]`,
      );
    const filePath = write(
      'amplified.yaml',
      [
        'name: Golden amplified',
        'on: dispatch',
        'jobs: {}',
        'x-amplified:',
        ...levels.map((line) => `  ${line}`),
        '',
      ].join('\n'),
    );
    expect(
      reasonOf(
        await refusalOf(
          discovery.loadProjectPipelineWithinBounds(checkout, filePath),
        ),
      ),
    ).toBe('too-large-when-parsed');
  });

  it('refuses a final symlink swapped in before the open', async () => {
    const filePath = write('final.yaml', BOUNDED_YAML);
    const swapped = join(pipelinesDir, 'final-link.yaml');
    symlinkSync(filePath, swapped);
    const original = actualFs().realpath;
    let reads = 0;
    jest
      .spyOn(actualFs(), 'realpath')
      .mockImplementation(async (candidate, options) => {
        if (String(candidate) === filePath) {
          reads += 1;
          // The containment check sees a path that is a link by the open.
          if (reads === 1) return swapped;
        }
        return original(candidate, options);
      });
    expect(
      reasonOf(
        await refusalOf(
          discovery.loadProjectPipelineWithinBounds(checkout, filePath),
        ),
      ),
    ).toBe('changed-during-read');
  });

  it('refuses a file swapped between the containment check and the open', async () => {
    const filePath = write('held.yaml', BOUNDED_YAML);
    const other = write('other.yaml', BOUNDED_YAML);
    swapOnRecheck(filePath, other);
    expect(
      reasonOf(
        await refusalOf(
          discovery.loadProjectPipelineWithinBounds(checkout, filePath),
        ),
      ),
    ).toBe('changed-during-read');
  });

  it('refuses a held file that its fresh real path places outside the directory', async () => {
    const filePath = write('hardlinked.yaml', BOUNDED_YAML);
    // The same file, so only the containment recheck can tell.
    const outsideLink = join(outsideDir, 'hardlinked.yaml');
    linkSync(filePath, outsideLink);
    swapOnRecheck(filePath, outsideLink);
    expect(
      reasonOf(
        await refusalOf(
          discovery.loadProjectPipelineWithinBounds(checkout, filePath),
        ),
      ),
    ).toBe('outside-pipelines-directory');
  });

  it('reports a YAML syntax error by position only', async () => {
    const filePath = write(
      'broken.yaml',
      'name: [unclosed\njobs: secret-line-content\n',
    );
    const error = await refusalOf(
      discovery.loadProjectPipelineWithinBounds(checkout, filePath),
    );
    expect(reasonOf(error)).toBe('invalid-yaml');
    expect(error.message).toMatch(
      /^Workflow file is not valid YAML \(line \d+, column \d+\)$/,
    );
    expect(error.message).not.toContain('secret-line-content');
  });

  it('closes the file on every path', async () => {
    const original = actualFs().open;
    const closes: jest.SpiedFunction<() => Promise<void>>[] = [];
    jest
      .spyOn(actualFs(), 'open')
      .mockImplementation(async (...args: Parameters<FsPromises['open']>) => {
        const handle = await original(...args);
        closes.push(jest.spyOn(handle, 'close'));
        return handle;
      });
    const swapped = write('closed-swapped.yaml', BOUNDED_YAML);
    const reads: Array<[string, typeof SMALL | undefined]> = [
      [write('closed-ordinary.yaml', BOUNDED_YAML), undefined],
      [
        write(
          'closed-large.yaml',
          `${BOUNDED_YAML}#${'x'.repeat(SMALL.maxBytes)}\n`,
        ),
        SMALL,
      ],
      [write('closed-broken.yaml', 'name: [unclosed\n'), undefined],
      [write('closed-incomplete.yaml', 'name: Incomplete\n'), undefined],
      [swapped, undefined],
    ];
    swapOnRecheck(swapped, write('closed-other.yaml', BOUNDED_YAML));
    // Each outcome is pinned by its own case above; this one only counts
    // that every file the loader opened was closed exactly once.
    for (const [filePath, limits] of reads)
      await discovery
        .loadProjectPipelineWithinBounds(checkout, filePath, limits)
        .catch((): void => undefined);
    expect(closes).toHaveLength(reads.length);
    for (const close of closes) expect(close).toHaveBeenCalledTimes(1);
  });

  describe('each repository caller', () => {
    const OVERSIZE_NAME = 'can-9466-oversize.yaml';
    const OVERSIZE_ID = `project--${OVERSIZE_NAME}`;
    const INCOMPLETE_NAME = 'can-9466-incomplete.yaml';
    const REFUSED = 'Workflow file is too large';
    let worktreeOversize: string;
    let repoOversize: string;
    let worktreeIncomplete: string;
    const oversizeYaml = (): string =>
      `${GOLDEN_PROJECT_PIPELINE_YAML.replace(
        'Golden project pipeline',
        'Golden oversize pipeline',
      )}#${'x'.repeat(discovery.PROJECT_PIPELINE_FILE_LIMITS.maxBytes)}\n`;
    /** No refusal or passed-through error names a path under the golden root. */
    const expectNoPath = (value: unknown): void => {
      const text =
        value instanceof Error ? value.message : JSON.stringify(value);
      expect(text).not.toContain(world.root);
      expect(text).not.toContain(OVERSIZE_NAME);
      expect(text).not.toContain(INCOMPLETE_NAME);
    };
    const runtime = (): ReturnType<typeof goldenWorktreeActionRuntime> =>
      goldenWorktreeActionRuntime(world.worktreePath);

    beforeAll(() => {
      worktreeOversize = join(
        getProjectPipelinesDir(world.worktreePath),
        OVERSIZE_NAME,
      );
      repoOversize = join(
        getProjectPipelinesDir(world.sourceRepo),
        OVERSIZE_NAME,
      );
      worktreeIncomplete = join(
        getProjectPipelinesDir(world.worktreePath),
        INCOMPLETE_NAME,
      );
      writeFileSync(worktreeOversize, oversizeYaml());
      writeFileSync(repoOversize, oversizeYaml());
      writeFileSync(worktreeIncomplete, 'name: Golden incomplete\n');
    });

    afterAll(() => {
      for (const filePath of [
        worktreeOversize,
        repoOversize,
        worktreeIncomplete,
      ])
        rmSync(filePath, { force: true });
    });

    it('fails the IPC read of a project pipeline (row 5)', async () => {
      const refused = await invokeIpc(PIPELINE_CHANNELS.GET, {
        id: OVERSIZE_ID,
        cwd: world.worktreePath,
        filePath: worktreeOversize,
      });
      expect(refused).toEqual({ success: false, error: REFUSED });
      expectNoPath(refused);
      // A parse error the loader passes through names no path either.
      const incomplete = await invokeIpc(PIPELINE_CHANNELS.GET, {
        id: `project--${INCOMPLETE_NAME}`,
        cwd: world.worktreePath,
        filePath: worktreeIncomplete,
      });
      expect(incomplete).toMatchObject({ success: false });
      expectNoPath(incomplete);
    });

    it("fails an agent's read of a project workflow (row 2)", async () => {
      const refused = await dispatchAgentAction(
        { type: 'pipeline.get', pipelineId: OVERSIZE_ID, includeYaml: true },
        runtime(),
      );
      expect(refused).toMatchObject({
        isError: true,
        result: {
          ok: false,
          error: { code: 'validation_failed', message: REFUSED },
        },
      });
      expectNoPath(refused);
    });

    it("skips the refused row in an agent's workflow list and lists the others (row 3)", async () => {
      const listed = await dispatchAgentAction(
        { type: 'pipeline.list' },
        runtime(),
      );
      expect(listed).not.toMatchObject({ isError: true });
      const text = JSON.stringify(listed);
      // The good project file and a stored user row are listed; the
      // refused project file is left out.
      expect(text).toContain(GOLDEN_PROJECT_PIPELINE_ID);
      expect(text).toContain(world.userPipelineId);
      expect(text).not.toContain(OVERSIZE_ID);
    });

    it("still fails an agent's workflow list on a read failure that is not a refusal (row 3)", async () => {
      // Fail the loader's own open of the good file: the list's earlier
      // authorization check resolves the path too, and a failure there only
      // filters the row out before any read.
      const goodFile = jest
        .requireActual<typeof NodeFs>('node:fs')
        .realpathSync(
          join(
            getProjectPipelinesDir(world.worktreePath),
            GOLDEN_PROJECT_PIPELINE_FILE,
          ),
        );
      const original = actualFs().open;
      jest
        .spyOn(actualFs(), 'open')
        .mockImplementation(async (...args: Parameters<FsPromises['open']>) => {
          if (String(args[0]) === goodFile)
            throw new Error('Plain read failure');
          return original(...args);
        });
      const error = await refusalOf(
        dispatchAgentAction({ type: 'pipeline.list' }, runtime()),
      );
      expect(error.message).toBe('Plain read failure');
    });

    it('fails a hook-started project workflow (row 4)', async () => {
      const hooks = await import('../../lib/hook-pipeline');
      const launch = (
        id: string,
      ): ReturnType<typeof hooks.launchHookPipeline> =>
        hooks.launchHookPipeline({
          identity: {
            operationId: `can-9466-${id.replace(/[^a-z0-9]+/g, '-')}`,
            actionIndex: 0,
          },
          action: { type: 'pipeline', source: 'project', id },
          cwd: world.worktreePath,
          projectId: GOLDEN_WORKSPACE_ID,
          worktreeId: GOLDEN_WORKTREE_ID,
          env: {},
          triggerSource: {
            kind: 'hook',
            hook_key: 'project:pr:create',
            hook_label: 'Review',
            trigger_name: 'pr:create',
            target: 'project',
            action_index: 0,
            triggered_at: '2026-12-08T00:00:00Z',
          },
          getWindow: () => null,
        });
      // The hook queue needs an accepting runtime and a real ledger. The
      // production default reaches the daemon; this fixture owns its ledger
      // so the call reaches the project-file refusal without a daemon process.
      const hookRuntime = createDesktopRuntime({
        operationAdapter: createCoreOperationAdapter({
          ledgerPath: (): string =>
            join(world.root, 'hook-ledger', 'operations.sqlite'),
        }),
      });
      try {
        const refused = await refusalOf(launch(OVERSIZE_NAME));
        expect(refused.message).toBe(REFUSED);
        expectNoPath(refused);
        const incomplete = await refusalOf(launch(INCOMPLETE_NAME));
        expectNoPath(incomplete);
      } finally {
        await hookRuntime.shutdown();
      }
    });

    it('fails a Remote Control run of a project workflow (row 6)', async () => {
      const service = await import('../../services/pipelines-service');
      const refused = await refusalOf(
        service.runPipeline({
          pipelineId: OVERSIZE_ID,
          projectId: GOLDEN_WORKSPACE_ID,
          worktreeId: GOLDEN_WORKTREE_ID,
        }),
      );
      expect(refused.message).toBe(REFUSED);
      expectNoPath(refused);
    });

    it("makes a refusal the scheduled project workflow's error (row 1)", async () => {
      const created = await invokeIpc(IPC_CHANNELS.automationsCreate, {
        name: 'Golden bounded schedule',
        schedule: {
          kind: 'cron',
          expression: '0 9 * * 1-5',
          timezone: 'local',
        },
        action: {
          type: 'worktree_pipeline',
          workspaceId: GOLDEN_WORKSPACE_ID,
          pipelineId: OVERSIZE_ID,
          pipelineSource: 'project',
          projectPipelineFilename: OVERSIZE_NAME,
          pipelineName: 'Golden oversize pipeline',
        },
        enabled: false,
        executionContext: 'personal',
      });
      expect(created).toEqual({ ok: false, error: REFUSED });
      expectNoPath(created);
    });

    it('skips a refused file among webhook sources (row 7)', async () => {
      const webhooks =
        await import('../../workflow-webhooks/desktop-workflow-webhooks');
      const listed = async (): Promise<Record<string, boolean>> =>
        Object.fromEntries(
          (
            await webhooks
              .createDesktopWorkflowWebhookPorts(() => true)
              .listWorkflows()
          )
            .filter((source) => source.ref.source === 'project')
            .map((source) => [source.ref.pipelineId, source.pipeline !== null]),
        );
      // Bounded discovery already leaves the oversize file out, so the
      // refusal here is a file swapped once discovery listed it.
      expect(await listed()).toEqual({
        [GOLDEN_PROJECT_PIPELINE_ID]: true,
      });
      swapOnRecheck(
        join(
          getProjectPipelinesDir(world.sourceRepo),
          GOLDEN_PROJECT_PIPELINE_FILE,
        ),
        write('webhook-swapped.yaml', BOUNDED_YAML),
      );
      expect(await listed()).toEqual({
        [GOLDEN_PROJECT_PIPELINE_ID]: false,
      });
    });
  });

  // Option (a): the plain loader stays only for files the app wrote or
  // ships. A new production caller of it is a repository read that skipped
  // the bounds, so it fails here until it moves to the bounded loader.
  it('keeps the plain loader to store reads', () => {
    const mainDir = join(__dirname, '..', '..');
    const callers: string[] = [];
    const visit = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const entryPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__' && entry.name !== '__scratch__')
            visit(entryPath);
          continue;
        }
        if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name))
          continue;
        const lines = readFileSync(entryPath, 'utf8').split('\n');
        lines.forEach((line, index) => {
          if (!/\bloadProjectPipelineFromDisk\(/.test(line)) return;
          if (/export async function loadProjectPipelineFromDisk/.test(line))
            return;
          // The enclosing store read, named within a few lines above.
          const context = lines.slice(Math.max(0, index - 8), index).join('\n');
          const reader = /loadStoredDefinition\(/.test(context)
            ? 'loadStoredDefinition'
            : /function loadDefinitionFromDisk\(/.test(context)
              ? 'loadDefinitionFromDisk'
              : 'unlisted';
          callers.push(
            `${relative(mainDir, entryPath).split('\\').join('/')}:${reader}`,
          );
        });
      }
    };
    visit(mainDir);
    expect(callers.sort()).toEqual([
      'services/pipelines-service.ts:loadDefinitionFromDisk',
      'services/pipelines-service.ts:loadStoredDefinition',
    ]);
  });
});

// CAN-9951: the run of a schedule that starts a workflow follows that
// workflow to its end. The real executor runs each one; nothing here fakes
// the order its end and the run's own record arrive in.
describe('a routine run follows the workflow it started (CAN-9951)', () => {
  const FAIL_YAML = [
    'pipeline:',
    '  name: Golden run fails first',
    '  on: dispatch',
    '  jobs:',
    '    first:',
    '      steps:',
    '        - id: boom',
    '          run: exit 3',
    '',
  ].join('\n');
  const routineIds: string[] = [];
  const pipelineIds: string[] = [];
  let executionsDir: string;
  let runRuntime: DesktopCanopyDispatcher;

  beforeAll(async () => {
    // Own the operation ledger so routine execution exercises the real worker
    // without depending on an external daemon or an earlier case's runtime.
    runRuntime = createDesktopRuntime({
      operationAdapter: createCoreOperationAdapter({
        ledgerPath: (): string =>
          join(world.root, 'routine-ledger', 'operations.sqlite'),
      }),
    });
    setDesktopCanopyRuntime(runRuntime);
    const { createElectronExecutionRuntime } =
      await import('../../pipelines/execution-runtime');
    executionsDir = createElectronExecutionRuntime().executionsDir;
    getAutomationsService().configure({
      getMainWindow: () => null,
      ensureAppAdvisorWindow: () => Promise.reject(new Error('No window.')),
      sendAppAdvisorWindowCommand: () => undefined,
    });
  });

  afterAll(async () => {
    for (const id of routineIds)
      await getAutomationsService().delete({ id, keepPipeline: true });
    for (const id of pipelineIds) deleteStoredPipeline(id);
    const { shutdownPipelineProcessHost } =
      await import('../../pipelines/process-host-runner');
    await shutdownPipelineProcessHost();
    setDesktopCanopyRuntime(runtime);
    await runRuntime.shutdown();
  });

  async function routine(
    yaml: string,
    { ifCommand, taskId }: { ifCommand?: string; taskId?: string } = {},
  ): Promise<string> {
    const pipelineId = await world.saveUserPipeline(
      yaml,
      `run-outcome-${pipelineIds.length}`,
    );
    pipelineIds.push(pipelineId);
    const created = await getAutomationsService().create({
      name: 'Run outcome',
      enabled: false,
      schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
      action: {
        type: 'worktree_pipeline',
        workspaceId: GOLDEN_WORKSPACE_ID,
        target: taskId ? { kind: 'task', taskId } : { kind: 'project' },
        pipelineId,
        pipelineSource: 'user',
      },
      ...(ifCommand === undefined ? {} : { ifCommand }),
    });
    if (!created.ok || !created.activity)
      throw new Error(created.ok ? 'Missing routine' : created.error);
    routineIds.push(created.activity.id);
    return created.activity.id;
  }

  /** Run the routine now; its run and the workflow execution it started. */
  async function start(id: string): Promise<{ runId: string; exec: string }> {
    const response = await getAutomationsService().runNow({ id });
    if (!response.ok || !response.run)
      throw new Error(response.ok ? 'Missing run' : response.error);
    const exec = response.run.result?.pipelineExecutionId;
    if (exec === undefined)
      throw new Error(response.run.error ?? 'No workflow was started.');
    return { runId: response.run.id, exec };
  }

  async function runOf(
    runId: string,
    service = getAutomationsService(),
  ): Promise<ScheduledActivityRun> {
    const run = (await service.list()).recentRuns.find(
      (entry) => entry.id === runId,
    );
    if (!run) throw new Error('The run is gone.');
    return run;
  }

  async function ended(runId: string): Promise<ScheduledActivityRun> {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const run = await runOf(runId);
      if (run.status !== 'running' || Date.now() > deadline) return run;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async function activity(id: string): Promise<ScheduledActivity> {
    const found = (await getAutomationsService().list()).activities.find(
      (entry) => entry.id === id,
    );
    if (!found) throw new Error('The routine is gone.');
    return found;
  }

  async function cancel(executionId: string): Promise<void> {
    const { cancelPipelineExecutionFromMain } =
      await import('../../pipelines/pipeline-handlers');
    await cancelPipelineExecutionFromMain({
      executionId,
      getWindow: () => null,
    });
  }

  it('settles a workflow while daemon history reads are unavailable (CAN-9910)', async () => {
    const archiveRoute = jest.requireMock<typeof ArchiveRoute>(
      '../../lib/daemon-automation-run-route',
    );
    const offline = jest
      .spyOn(archiveRoute, 'listAutomationRunsInDaemon')
      .mockRejectedValue(new Error('archive daemon offline'));
    try {
      const id = await routine(FAIL_YAML);
      const run = await start(id);
      expect(await ended(run.runId)).toMatchObject({ status: 'failure' });
      await expect(
        getAutomationsService().listRuns({ activityId: id }),
      ).rejects.toThrow('archive daemon offline');
      expect(await runOf(run.runId)).toMatchObject({ status: 'failure' });
    } finally {
      offline.mockRestore();
    }
  });

  it('shows failure when the first step fails, success when it succeeds', async () => {
    const failing = await routine(FAIL_YAML);
    const failed = await start(failing);
    expect(await ended(failed.runId)).toMatchObject({
      status: 'failure',
      result: { pipelineExecutionId: failed.exec },
    });
    expect(await activity(failing)).toMatchObject({
      failureCount: 1,
      lastResult: { status: 'failure' },
    });

    const passing = await routine(SUCCESS_YAML);
    const passed = await ended((await start(passing)).runId);
    expect(passed).toMatchObject({ status: 'success', cancellable: false });
    expect(passed.error).toBeUndefined();
    expect(await activity(passing)).toMatchObject({
      failureCount: 0,
      lastResult: { status: 'success' },
    });
  });

  it('takes the outcome of a workflow that ended before its run recorded it', async () => {
    const id = await routine(FAIL_YAML);
    interface Dispatch {
      executeAction: (
        this: AutomationsService,
        ...args: unknown[]
      ) => Promise<NonNullable<ScheduledActivityRun['result']>>;
    }
    const prototype = AutomationsService.prototype as unknown as Dispatch;
    const executeAction = prototype.executeAction;
    const settled = jest.spyOn(
      AutomationsService.prototype,
      'settleWorkflowRun',
    );
    const dispatch = jest
      .spyOn(prototype, 'executeAction')
      .mockImplementationOnce(async function (
        this: AutomationsService,
        ...args
      ) {
        const result = await executeAction.apply(this, args);
        while (settled.mock.results.length === 0)
          await new Promise((resolve) => setTimeout(resolve, 20));
        await settled.mock.results[0]?.value;
        return result;
      });
    try {
      expect(await getAutomationsService().runNow({ id })).toMatchObject({
        ok: true,
        run: { status: 'failure' },
      });
      expect(await activity(id)).toMatchObject({ failureCount: 1 });
    } finally {
      dispatch.mockRestore();
      settled.mockRestore();
    }
  });

  it('keeps the key of a run whose workflow failed', async () => {
    const id = await routine(FAIL_YAML, {
      ifCommand: `echo ${AUTOMATION_IF_CMD_IDEMPOTENCY_KEY_VAR_NAMES[0]}=can-9951`,
    });
    expect(await ended((await start(id)).runId)).toMatchObject({
      status: 'failure',
    });
    expect(await getAutomationsService().runNow({ id })).toMatchObject({
      ok: true,
      run: { status: 'skipped', skipReason: 'idempotency' },
    });
  });

  it('stays running while its workflow waits, then shows canceled', async () => {
    const id = await routine(PAUSE_YAML);
    const older = await start(id);
    await waitForExecution(executionsDir, older.exec, ['paused']);
    expect(await runOf(older.runId)).toMatchObject({
      status: 'running',
      cancellable: false,
    });
    // The waiting workflow doesn't hold the routine: it still runs and edits.
    const newer = await start(id);
    await waitForExecution(executionsDir, newer.exec, ['paused']);
    expect(
      await getAutomationsService().update({ id, name: 'Renamed' }),
    ).toMatchObject({ ok: true });

    await cancel(newer.exec);
    expect(await ended(newer.runId)).toMatchObject({
      status: 'canceled',
    });
    const latest = (await activity(id)).lastResult;
    expect(latest).toMatchObject({
      status: 'canceled',
      result: { pipelineExecutionId: newer.exec },
    });
    // The older run ends last and shows its own outcome, but the routine's
    // last result stays the newer run's.
    await cancel(older.exec);
    expect(await ended(older.runId)).toMatchObject({ status: 'canceled' });
    expect(await activity(id)).toMatchObject({
      failureCount: 0,
      lastResult: latest,
    });
  });

  it('keeps a run waiting when its end cannot be saved, and counts in start order', async () => {
    const id = await routine(PAUSE_YAML);
    const older = await start(id);
    const newer = await start(id);
    await waitForExecution(executionsDir, older.exec, ['paused']);
    const state = await waitForExecution(executionsDir, newer.exec, ['paused']);
    const service = getAutomationsService();
    const write = jest
      .spyOn(
        AutomationsService.prototype as unknown as {
          writeFile: () => Promise<void>;
        },
        'writeFile',
      )
      .mockRejectedValueOnce(new Error('disk full'));
    await expect(
      service.settleWorkflowRun(newer.exec, { ...state, status: 'failure' }),
    ).rejects.toThrow('disk full');
    write.mockRestore();
    expect(await runOf(newer.runId)).toMatchObject({ status: 'running' });
    expect(await activity(id)).toMatchObject({ failureCount: 0 });

    await service.settleWorkflowRun(newer.exec, {
      ...state,
      status: 'failure',
    });
    // Only the first end counts, and an older run's success doesn't clear the
    // failure of the run that started after it.
    await service.settleWorkflowRun(newer.exec, {
      ...state,
      status: 'success',
    });
    await service.settleWorkflowRun(older.exec, {
      ...state,
      status: 'success',
    });
    expect(await runOf(newer.runId)).toMatchObject({ status: 'failure' });
    expect(await runOf(older.runId)).toMatchObject({ status: 'success' });
    expect(await activity(id)).toMatchObject({
      failureCount: 1,
      lastResult: { status: 'failure' },
    });
    await cancel(older.exec);
    await cancel(newer.exec);
  });

  it("ends the run of a paused workflow deleted with its task's checkout", async () => {
    const run = await start(
      await routine(PAUSE_YAML, { taskId: GOLDEN_WORKTREE_ID }),
    );
    await waitForExecution(executionsDir, run.exec, ['paused']);
    const { createElectronExecutionRuntime } =
      await import('../../pipelines/execution-runtime');
    const { cleanupWorktreePipelines } =
      await import('../../pipelines/worktree-cleanup');
    await cleanupWorktreePipelines(
      GOLDEN_WORKSPACE_ID,
      GOLDEN_WORKTREE_ID,
      createElectronExecutionRuntime(),
    );
    expect(await ended(run.runId)).toMatchObject({ status: 'canceled' });
  });

  it('settles a run left running once the app is back', async () => {
    const id = await routine(PAUSE_YAML);
    const runs = [
      await start(id),
      await start(id),
      await start(id),
      await start(id),
    ];
    const [missed, lost, waiting, archived] = runs;
    if (!missed || !lost || !waiting || !archived)
      throw new Error('Missing runs');
    for (const { exec } of runs)
      await waitForExecution(executionsDir, exec, ['paused']);
    await cancel(archived.exec);
    await ended(archived.runId);
    // Its end reaches no one: the app had quit.
    const record = jest
      .spyOn(AutomationsService.prototype, 'settleWorkflowRun')
      .mockResolvedValue(undefined);
    await cancel(missed.exec);
    await waitForExecution(executionsDir, missed.exec, ['cancelled']);
    rmSync(join(executionsDir, `${lost.exec}.json`));
    record.mockRestore();
    expect(await runOf(missed.runId)).toMatchObject({ status: 'running' });
    // The app quit between the history's write and this file's.
    const automationsPath = getAutomationsFilePath();
    const stored = JSON.parse(readFileSync(automationsPath, 'utf8')) as {
      recentRuns: Array<Record<string, unknown>>;
    };
    for (const row of stored.recentRuns)
      if (row.id === archived.runId) {
        row.status = 'running';
        delete row.completedAt;
      }
    writeFileSync(automationsPath, JSON.stringify(stored));

    const after: ScheduledActivityRun[] = [];
    let failureCount: number | undefined;
    await jest.isolateModulesAsync(async () => {
      const { app: relaunchedApp } = await import('electron');
      const dataRoot = jest
        .spyOn(relaunchedApp, 'getPath')
        .mockReturnValue(world.root);
      const service = (
        await import('../../automations/service')
      ).getAutomationsService();
      try {
        await service.start();
        for (const { runId } of runs) after.push(await runOf(runId, service));
        failureCount = (await service.list()).activities.find(
          (entry) => entry.id === id,
        )?.failureCount;
      } finally {
        service.stop();
        dataRoot.mockRestore();
      }
    });
    expect(
      after.map(({ status, error, recovered }) => [status, error, recovered]),
    ).toEqual([
      ['canceled', undefined, undefined],
      ['failure', "The workflow's run record is missing.", undefined],
      ['running', undefined, undefined],
      ['canceled', undefined, undefined],
    ]);
    expect(failureCount).toBe(1);
    await cancel(waiting.exec);
  });

  it("wakes a routine's watcher with the workflow's outcome", async () => {
    const { getAppAdvisorWatcherService } =
      await import('../../app-advisor/watchers');
    const watchers = getAppAdvisorWatcherService();
    const delivered: string[] = [];
    watchers.configure(
      {
        getMainWindow: () => null,
        getAppAdvisorWindow: () => null,
        ensureAppAdvisorWindow: () => Promise.reject(new Error('No window.')),
        sendAppAdvisorWindowCommand: () => undefined,
        sendChatWindowCommand: () => false,
        deliverWatcherMessage: (delivery) => {
          delivered.push(delivery.hiddenContextText ?? '');
          return Promise.resolve('submitted');
        },
      },
      { deferStartupRecovery: true },
    );
    const eventOf = (context: string): unknown => {
      const [, body = ''] =
        /<canopy_watcher_event>([\s\S]*)<\/canopy_watcher_event>/.exec(
          context,
        ) ?? [];
      return (JSON.parse(body) as { event?: unknown }).event;
    };
    try {
      const woken = async (yaml: string): Promise<string> => {
        const id = await routine(yaml);
        const before = delivered.length;
        expect(
          await watchers.setup(
            {
              watchers: [
                {
                  trigger: 'automation_run',
                  target: { kind: 'automation', automationId: id },
                  label: 'Routine',
                },
              ],
            },
            {
              projectId: GOLDEN_WORKSPACE_ID,
              worktreeId: GOLDEN_WORKTREE_ID,
              chatId: 'routine-watcher-chat',
            },
          ),
        ).toMatchObject({ ok: true });
        await ended((await start(id)).runId);
        const deadline = Date.now() + 30_000;
        while (delivered.length === before && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 50));
        expect(delivered).toHaveLength(before + 1);
        return delivered.at(-1) ?? '';
      };
      expect(eventOf(await woken(FAIL_YAML))).toMatchObject({
        status: 'failure',
        note: 'The workflow the automation started did not succeed.',
      });
      expect(eventOf(await woken(SUCCESS_YAML))).toMatchObject({
        status: 'success',
      });
    } finally {
      watchers.shutdown();
      await watchers.drain();
    }
  });
});
