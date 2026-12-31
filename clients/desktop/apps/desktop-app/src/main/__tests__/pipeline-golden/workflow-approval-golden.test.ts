import type * as PackageInstallDaemonRouteHelper from '../helpers/package-install-daemon-route';
import type * as ArchiveReadModule from '@canopy/core-runtime/node/automation/run-list';
import type * as ArchiveProtocol from '@canopy/protocol/canopy-core';
import type * as ArchivePaths from '../../lib/paths';
import {
  GOLDEN_NO_JOBS_YAML,
  GOLDEN_USER_PIPELINE_YAML,
} from '@canopy/execution-engine/node/pipelines/__tests__/golden-fixtures';
import { getStoredPipeline } from '@canopy/execution-engine/pipelines/store';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import type * as InvocableInventoryDaemonHelper from '../helpers/invocable-inventory-daemon';
import type * as PackageAnalysisDaemonHelper from '../helpers/package-analysis-daemon';
import { join, resolve } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import { saveUserPipeline } from '../../canopy-runtime/pipeline-definition-dispatch';
import { randomUUID } from 'node:crypto';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  isBotId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { RETIRED_CODE_REVIEW_CHAT_MESSAGE } from '@canopy/protocol/retired-chat-scopes';
import { saveOwnedChatPipeline } from '../../automations/chat-automation-conversion';
import { runsSchedulesOwnMessage } from '../../automations/schedule-own-workflow';
import {
  createAutomationFromForm,
  updateAutomationFromForm,
} from '../../automations/chat-automation-save';
import {
  AGENT_AUTOMATION_FULL_ACCESS_POLICY_ERROR,
  AGENT_AUTOMATION_SHARED_WORKFLOW_DELETE_POLICY_ERROR,
  agentWorkflowRestrictionError,
} from '@canopy/desktop-shared/lib/agent-automation-policy';
import { app } from 'electron';
import type * as BridgeWindow from '../../remote-control/host/bridge-window';
import type * as CoreRuntimeStorage from '@canopy/core-runtime/storage';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import type * as HostingModule from '@canopy/core-runtime/node/agent/hosting';
import {
  type IPCResult,
  type IPCResultWithOutcome,
  type Pipeline,
  type ExecutionState,
  type PipelineExecutionInitiator,
  type PipelineInfo,
  type PipelinePreferenceLocator,
} from '@canopy/execution-engine/types/pipeline';
import type { ExecutePipelineRequestOptions } from '@canopy/execution-engine/node/pipelines/executor';
import {
  markUserPipelineInstalledCopy,
  readPipelineLocalMetadata,
  setUserPipelineAgentAuthorIfCurrent,
} from '../../pipelines/pipeline-local-metadata-store';
import {
  IPC_CHANNELS,
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
  type PersistedChatMessage,
  type ScheduledActivity,
} from '@canopy/desktop-shared/types';
import { workflowScheduleAgentNotice } from '@canopy/desktop-shared/lib/workflow-schedule-destination';
import {
  scheduledUserPipelineId,
  scheduleRunAgentAuthor,
} from '../../automations/workflow-schedules';
import { nativeGrantContentHash } from '../../automations/chat-automation-native-grant';
import { getAutomationsService } from '../../automations/service';
import { getBotRegistryStore } from '../../bots/store-runtime';
import { refusesNativeChatDispatch } from '../../automations/native-chat-dispatch';
import {
  REVIEW_HOLD_ACTION_MESSAGE,
  REVIEW_HOLD_CHANGED_MESSAGE,
  REVIEW_HOLD_REVIEW_FIRST_MESSAGE,
  REVIEW_HOLD_RUN_MESSAGE,
  REVIEW_HOLD_TURN_ON_MESSAGE,
} from '../../automations/review-hold';
import type * as BotsGate from '../../bots/gate';
import type * as PromptBridge from '../../approvals/prompt-bridge';
import { presentAppAdvisorAction } from '../../app-advisor/presentation-tools';
import { getStoredPipelineBySource } from '../../pipelines/pipeline-service';
import { upsertCapabilityPackageInstall } from '../helpers/package-install-writer';
import {
  getAutomationsFilePath,
  getPipelineLocalMetadataFilePath,
  getPipelinePackageInstallStorePath,
} from '../../lib/paths';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import { PIPELINE_CHANNELS } from '@canopy/desktop-shared/constants/ipc-channels';
import {
  AGENT_PIPELINE_NEW_CHAT_PLUGINS_POLICY_ERROR,
  AGENT_PIPELINE_RUN_STEP_POLICY_ERROR,
} from '@canopy/desktop-shared/lib/agent-pipeline-policy';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../../canopy-runtime/desktop-runtime';
import { setDesktopCanopyRuntime } from '../../canopy-runtime/desktop-runtime-access';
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
  GOLDEN_PROJECT_PIPELINE_FILE,
  GOLDEN_WORKSPACE_ID,
  GOLDEN_WORKTREE_ID,
  keepPipelineStartsInProcess,
  type GoldenWorld,
} from './world';
import { buildUserMessage } from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import { ChatTurnLaunchAttemptsView } from '@canopy/core-runtime/node/chat/storage/chat-turn-launch-attempts';
import { WorkerAgentAppToolRunRequestSchema } from '@canopy/protocol/canopy-core';
import {
  workflowWebhookCatalogResultSchema,
  workflowWebhookPublishResultSchema,
} from '@canopy/protocol/workflow-webhooks';
import {
  createDaemonTurnAppTools,
  createDaemonTurnRunReads,
  DAEMON_APP_TOOL_STARTER_REFUSED,
  type DaemonTurnAppToolPorts,
} from '../../../../../core-daemon/src/canopy-turn-interface-tools';
import {
  createDaemonTurnPersonReader,
  createDaemonTurnStarterReader,
} from '../../../../../core-daemon/src/chat-turn-starter';
import { createDaemonChatTurnApprovalSession } from '../../../../../core-daemon/src/agent-claude-turn-approvals';
import { daemonTurnApprovalPolicy } from '../../../../../core-daemon/src/agent-turn-approval-policy';
import { approvalCheckForClaudeTool } from '@canopy/desktop-shared/node/approvals/tool-checks';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '@canopy/execution-engine/lib/canopy-injected-tools';
import { saveExecutionState } from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import { resolveActionRuntime } from '@canopy/execution-engine/node/pipelines/action-resolver';
import { getBundledActionsDir } from '@canopy/execution-engine/node/pipelines/config-paths';
import {
  BUNDLED_ACTION_NAMES,
  builtinActionName,
  unmatchedBuiltinActionMessage,
} from '@canopy/pipeline-interop/builtin-action-name';
import { resolveAction } from '../../pipelines/action-resolver';
import {
  APPROVAL_MODES,
  type ApprovalMode,
} from '@canopy/protocol/approval-policy';
import { createElectronExecutionRuntime } from '../../pipelines/execution-runtime';
import {
  forgetTerminalInput,
  recordTerminalInput,
} from '../../remote-control/host/terminal-input-origin';
import { waitForExecution } from './executions';
import { browserStepHistoryDir } from '../../pipelines/browser-step-history';
import { appendBrowserStepJournal } from '../../pipelines/browser-step-journal';
import { runScheduleThroughService } from '../../automations/__tests__/scheduled-run-through-service';
import { registerRunLimitSuite } from '../../automations/__tests__/run-limit-suite';
import { buildTrustedAutoResume } from '../../lib/trusted-auto-resume';
import { registerChatResumeContinuesRunSuite } from '../../automations/__tests__/chat-resume-continues-run-suite';
import { buildAutomationInfoMessage } from '../../services/automation-info-message';
import * as chatStateGate from '../../services/chat-state-construction-gate';
import type * as AutomationDaemon from '../helpers/automation-daemon';
import type * as DesktopRouteMock from '../../pipelines/__tests__/fixtures/daemon-store-desktop-route-mock';
import {
  daemonDefinitionStore,
  setUpDaemonStoreDefinitionRoute,
  type DaemonStoreDefinitionRoute,
} from '../../pipelines/__tests__/fixtures/daemon-store-definition-route';

jest.mock('../../lib/daemon-pipeline-package-route', () =>
  jest
    .requireActual<typeof PackageInstallDaemonRouteHelper>(
      '../helpers/package-install-daemon-route',
    )
    .packageInstallRouteInProcess(),
);
jest.mock('../../canopy-runtime/daemon-pipeline-definition-route', () =>
  jest
    .requireActual<typeof DesktopRouteMock>(
      '../../pipelines/__tests__/fixtures/daemon-store-desktop-route-mock',
    )
    .desktopRouteThroughDaemonStore(),
);
jest.mock('../../lib/daemon-automation-store-route', () =>
  jest.requireActual<typeof AutomationDaemon>('../helpers/automation-daemon'),
);
jest.mock('../../automations/daemon-automation-manage-route', () =>
  jest.requireActual<typeof AutomationDaemon>('../helpers/automation-daemon'),
);
jest.mock('../../lib/daemon-watcher-store-route', () =>
  jest.requireActual<object>('../helpers/watcher-daemon'),
);

jest.mock('../../collections/collection-store', () => ({
  ...jest.requireActual<object>('../../collections/collection-store'),
  listCollectionSharedSourcesForBackfill: (): Promise<[]> =>
    Promise.resolve([]),
}));
jest.mock('../../agents/agent-model-store', () => ({
  ...jest.requireActual<object>('../../agents/agent-model-store'),
  listAgentModelsForInstallBackfill: (): Promise<[]> => Promise.resolve([]),
}));

jest.mock('@canopy/core-runtime/storage', () => {
  const actual = jest.requireActual<typeof CoreRuntimeStorage>(
    '@canopy/core-runtime/storage',
  );
  let inProcess: readonly StorageOwnershipRow[] | undefined;
  return {
    ...actual,
    get STORAGE_OWNERSHIP(): readonly StorageOwnershipRow[] {
      if (!inProcess) {
        const chatWriters: ReadonlySet<string> = new Set(
          jest.requireActual<typeof HostingModule>(
            '@canopy/core-runtime/node/agent/hosting',
          ).CHAT_STORAGE_WRITER_NAMESPACES,
        );
        inProcess = actual.STORAGE_OWNERSHIP.filter(
          (row) => !chatWriters.has(row.id),
        );
      }
      return inProcess;
    },
  };
});
jest.mock('@canopy/core-runtime/node/cloud-account/activation', (): object => ({
  ...jest.requireActual<object>(
    '@canopy/core-runtime/node/cloud-account/activation',
  ),
  CLOUD_ACCOUNT_AUTHORITY_ACTIVATION_SELECTED: false,
  CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED: false,
}));

const mockRegisterIpcHandler = (
  channel: string,
  handler: GoldenIpcHandler,
): void => registerGoldenIpcHandler(channel, handler);
const mockForkUtilityProcess = (): unknown => forkGoldenUtilityProcess();
jest.mock('../../lib/daemon-invocable-inventory-route', () =>
  jest
    .requireActual<typeof InvocableInventoryDaemonHelper>(
      '../helpers/invocable-inventory-daemon',
    )
    .inProcessInvocableInventoryRoute(),
);
jest.mock('../../lib/daemon-package-analysis-route', () =>
  jest
    .requireActual<typeof PackageAnalysisDaemonHelper>(
      '../helpers/package-analysis-daemon',
    )
    .inProcessPackageAnalysisRoute(),
);
jest.mock('../../lib/helper-process', () => ({
  forkHelperProcess: (): unknown => mockForkUtilityProcess(),
}));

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
const REMOTE_CONTROL_SENDER = 7;
jest.mock('../../remote-control/host/bridge-window', () => ({
  ...jest.requireActual<typeof BridgeWindow>(
    '../../remote-control/host/bridge-window',
  ),
  resolveRemoteBridgeSender: (sender: { id: number }): string | null =>
    sender.id === REMOTE_CONTROL_SENDER ? 'golden-controller' : null,
}));

let mockBotsExperiment: boolean | undefined;
jest.mock('../../bots/gate', () => {
  const actual = jest.requireActual<typeof BotsGate>('../../bots/gate');
  return {
    ...actual,
    isBotsExperimentEnabled: (): boolean =>
      mockBotsExperiment ?? actual.isBotsExperimentEnabled(),
  };
});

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

jest.setTimeout(120_000);

let world: GoldenWorld;

const deleteStoredPipeline = (id: string): void => {
  daemonDefinitionStore().deleteStoredPipeline(id);
};

let definitions: DaemonStoreDefinitionRoute;
let runtime: DesktopCanopyDispatcher;
let userData: jest.SpiedFunction<typeof app.getPath>;

beforeEach(keepPipelineStartsInProcess);

beforeAll(async () => {
  world = await createPipelineGoldenWorld();
  userData = jest.spyOn(app, 'getPath').mockReturnValue(world.root);
  definitions = setUpDaemonStoreDefinitionRoute();
  runtime = createDesktopRuntime();
  setDesktopCanopyRuntime(runtime);
  const { registerPipelineHandlers } =
    await import('../../pipelines/pipeline-handlers');
  registerPipelineHandlers();
});

afterAll(async () => {
  setDesktopCanopyRuntime(null);
  await runtime.shutdown();
  await definitions.tearDown();
  userData.mockRestore();
  await world.dispose();
});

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

describe("agent edits of a person's shell workflow", () => {
  const shellYaml = [
    'pipeline:',
    '  name: Golden shell workflow',
    '  on: dispatch',
    '  jobs:',
    '    build:',
    '      steps:',
    '        - id: pick',
    '          uses: builtin/agent-prompt',
    '          with:',
    '            prompt: Pick a folder',
    '        - run: echo ${{ steps.pick.outputs.text }}',
    '        - id: greet',
    '          uses: builtin/agent-prompt',
    '          with:',
    '            prompt: Say hello',
    '',
  ].join('\n');
  const refusal = {
    isError: true,
    result: {
      ok: false,
      error: {
        code: 'validation_failed',
        message: AGENT_PIPELINE_RUN_STEP_POLICY_ERROR,
      },
    },
  };
  const yamlDefinition = (response: unknown): string => {
    const read = (value: unknown, key: string): unknown =>
      typeof value === 'object' && value !== null && key in value
        ? Object.entries(value).find(([name]) => name === key)?.[1]
        : undefined;
    const text = read(
      read(read(response, 'result'), 'result'),
      'yamlDefinition',
    );
    if (typeof text !== 'string') throw new Error('pipeline.get sent no YAML');
    return text;
  };

  it('keeps unchanged shell steps through an agent edit and refuses changing one or what runs before it', async () => {
    const runtime = goldenWorktreeActionRuntime(world.worktreePath);
    const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: 'Golden shell workflow',
      description: '',
      icon: '',
      content: parsePipelineText(shellYaml),
    })) as IPCResult<PipelineInfo>;
    expect(saved).toMatchObject({ success: true });
    const id = saved.data?.id ?? '';
    const read = async (): Promise<string> =>
      yamlDefinition(
        await dispatchAgentAction(
          { type: 'pipeline.get', pipelineId: id, includeYaml: true },
          runtime,
        ),
      );

    const edited = (await read()).replace('Say hello', 'Say goodbye');
    expect(edited).toContain('Say goodbye');
    expect(
      await dispatchAgentAction(
        { type: 'pipeline.update', pipelineId: id, rawYaml: edited },
        runtime,
      ),
    ).toMatchObject({ isError: false, result: { ok: true } });
    const stored = parsePipelineText(await read());
    expect(
      stored.jobs.build?.steps.map((step) => step.run ?? step.with?.prompt),
    ).toEqual([
      'Pick a folder',
      'echo ${{ steps.pick.outputs.text }}',
      'Say goodbye',
    ]);

    const current = await read();
    for (const rawYaml of [
      current.replace('echo ${{', 'echo changed; echo ${{'),
      current.replace('Pick a folder', 'Pick another folder'),
      `${current.trimEnd()}\n        - run: echo added\n`,
    ]) {
      expect(rawYaml).not.toBe(current);
      expect(
        await dispatchAgentAction(
          { type: 'pipeline.update', pipelineId: id, rawYaml },
          runtime,
        ),
      ).toMatchObject(refusal);
    }
    expect(await read()).toBe(current);

    const ledger = getPipelinePackageInstallStorePath();
    const ledgerBefore = ((): string | undefined => {
      try {
        return readFileSync(ledger, 'utf8');
      } catch {
        return undefined;
      }
    })();
    mkdirSync(join(ledger, '..'), { recursive: true });
    writeFileSync(ledger, 'not a ledger');
    const afterEdit = current.replace('Say goodbye', 'Say hi');
    expect(
      await dispatchAgentAction(
        { type: 'pipeline.update', pipelineId: id, rawYaml: afterEdit },
        runtime,
      ),
    ).toMatchObject(refusal);
    if (ledgerBefore === undefined) rmSync(ledger, { force: true });
    else writeFileSync(ledger, ledgerBefore);

    const automations = getAutomationsFilePath();
    const automationsBefore = ((): string | undefined => {
      try {
        return readFileSync(automations, 'utf8');
      } catch {
        return undefined;
      }
    })();
    const existingActivities = (): unknown[] => {
      try {
        const parsed: unknown = JSON.parse(automationsBefore ?? '');
        return typeof parsed === 'object' &&
          parsed !== null &&
          'activities' in parsed &&
          Array.isArray(parsed.activities)
          ? parsed.activities
          : [];
      } catch {
        return [];
      }
    };
    const withRow = (row: unknown): string =>
      JSON.stringify({
        version: 1,
        activities: [row, ...existingActivities()],
        recentRuns: [],
      });
    const validActivity = (
      installedFrom: unknown,
    ): Record<string, unknown> => ({
      version: 1,
      id: 'golden-bound',
      name: 'Golden bound',
      enabled: false,
      schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
      action: {
        type: 'worktree_pipeline',
        target: { kind: 'global' },
        pipelineId: id,
        pipelineSource: 'user',
      },
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      failureCount: 0,
      installedFrom,
    });
    mkdirSync(join(automations, '..'), { recursive: true });
    for (const written of [
      'not automations',
      withRow([]),
      withRow({ id: 'golden-incomplete' }),
      withRow(validActivity({ bundledPipelineLocalId: 42 })),
      withRow(
        validActivity({
          remoteId: 'remote-bound',
          contentHash: 'h'.repeat(64),
          installedAt: '2026-12-01T00:00:00.000Z',
          bundledPipelineLocalId: id,
          capabilityPackage: { version: 1, digest: `pp:v1:${'e'.repeat(43)}` },
        }),
      ),
      withRow(
        validActivity({
          remoteId: 'remote-dep',
          contentHash: 'h'.repeat(64),
          installedAt: '2026-12-01T00:00:00.000Z',
          pipelineDependencies: [
            { key: 'dep', localPipelineId: id, contentHash: 'f'.repeat(64) },
          ],
          capabilityPackage: { version: 1, digest: `pp:v1:${'e'.repeat(43)}` },
        }),
      ),
    ]) {
      writeFileSync(automations, written);
      expect(
        await dispatchAgentAction(
          { type: 'pipeline.update', pipelineId: id, rawYaml: afterEdit },
          runtime,
        ),
      ).toMatchObject(refusal);
    }
    writeFileSync(
      automations,
      withRow(
        validActivity({
          remoteId: 'remote-def-only',
          contentHash: 'h'.repeat(64),
          installedAt: '2026-12-01T00:00:00.000Z',
          bundledPipelineLocalId: id,
        }),
      ),
    );
    expect(
      await dispatchAgentAction(
        { type: 'pipeline.update', pipelineId: id, rawYaml: afterEdit },
        runtime,
      ),
    ).toMatchObject({ isError: false, result: { ok: true } });
    if (automationsBefore === undefined) rmSync(automations, { force: true });
    else writeFileSync(automations, automationsBefore);
    const afterAutomations = await read();
    expect(afterAutomations).toContain('Say hi');

    await upsertCapabilityPackageInstall(getPipelinePackageInstallStorePath(), {
      owner: { kind: 'pipeline', localPipelineId: id },
      pipelineContentHash: 'c'.repeat(64),
      packageDigest: `pp:v1:${'d'.repeat(43)}`,
      installedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(
      await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          rawYaml: afterAutomations.replace('Say hi', 'Say hey'),
        },
        runtime,
      ),
    ).toMatchObject(refusal);
    expect(await read()).toBe(afterAutomations);
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });

  describe('bundled action names (CAN-9909)', () => {
    const REAL_ACTIONS = resolve(
      __dirname,
      '../../../../../../packages/desktop-shared/resources/actions',
    );
    const AGENT_NAMES = ['run-pipeline', 'Run-Pipeline', 'RUN-PIPELINE'];
    const OTHER_NAMES = [
      'Run-Pipeline',
      'RUN-PIPELINE',
      'run-pipeline.',
      'run-pipeline..',
      'run-pipeline ',
      'run-pipeline /',
      'RUN-PI~1',
      'run-pipeline::$INDEX_ALLOCATION',
      '..\\actions\\run-pipeline',
      './run-pipeline',
      'run-pipeline/',
      'Qa-Fixer',
    ];
    const addedFolders: string[] = [];

    beforeAll(() => {
      for (const actionName of ['run-pipeline', 'qa-fixer', ...OTHER_NAMES]) {
        const folder = join(getBundledActionsDir(), actionName);
        if (existsSync(folder)) continue;
        cpSync(
          join(
            REAL_ACTIONS,
            actionName.toLowerCase() === 'qa-fixer'
              ? 'qa-fixer'
              : 'run-pipeline',
          ),
          folder,
          { recursive: true },
        );
        addedFolders.push(folder);
      }
    });

    afterAll(() => {
      for (const folder of addedFolders)
        rmSync(folder, { recursive: true, force: true });
    });

    const field = (value: unknown, ...names: string[]): unknown =>
      names.reduce<unknown>(
        (at, name) =>
          typeof at === 'object' && at !== null
            ? Reflect.get(at, name)
            : undefined,
        value,
      );

    function agentIn(mode: ApprovalMode): {
      cards: string[];
      dispatch(action: Record<string, unknown>): Promise<unknown>;
    } {
      const cards: string[] = [];
      const session = createDaemonChatTurnApprovalSession({
        port: {
          readRules: () =>
            Promise.resolve({ project: [], global: [], unreadable: [] }),
          saveRule: () => Promise.reject(new Error('No rule is saved.')),
          open: ({ presentation }) => {
            cards.push(JSON.stringify(presentation));
            return Promise.resolve({
              state: 'allowed',
              by: 'client',
              decision: { behavior: 'allow', scope: 'once' },
              secret: null,
            });
          },
        },
        turn: () => ({
          turnRunId: 'golden-run',
          signal: new AbortController().signal,
        }),
        projectId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
        chatId: 'golden-chat',
        workspaceRoot: world.worktreePath,
        provider: 'claude',
        policy: daemonTurnApprovalPolicy({
          dataRoot: world.dataDir,
          workspaceId: GOLDEN_WORKSPACE_ID,
          cwd: world.worktreePath,
          mode: () => mode,
        }),
        sessionRules: [],
      });
      const { claudeToolName } = CANOPY_INJECTED_TOOL_REGISTRY.dispatch_action;
      return {
        cards,
        dispatch: async (action) => {
          const { check, details, suggestedTarget } =
            approvalCheckForClaudeTool(
              claudeToolName,
              { action },
              world.worktreePath,
            );
          const outcome = await session.check(check, {
            title: `Claude wants to use ${claudeToolName}`,
            details,
            suggestedTarget,
            toolUseId: randomUUID(),
          });
          return outcome.decision === 'allow'
            ? dispatchAgentAction(
                action,
                goldenWorktreeActionRuntime(world.worktreePath),
              )
            : outcome;
        },
      };
    }

    const nestedShell = (actionName: string, marker: string): string =>
      JSON.stringify({
        name: 'Golden bundled action name',
        on: 'dispatch',
        jobs: {
          build: {
            steps: [
              {
                uses: `builtin/${actionName}`,
                with: {
                  pipeline_yaml: JSON.stringify({
                    name: 'Child',
                    on: 'dispatch',
                    jobs: {
                      shell: { steps: [{ run: `echo hidden > '${marker}'` }] },
                    },
                  }),
                },
              },
            ],
          },
        },
      });

    async function runAs(
      agent: ReturnType<typeof agentIn>,
      pipelineId: string,
    ): Promise<{ refusal: unknown; status: unknown }> {
      const started = await agent.dispatch({
        type: 'pipeline.run',
        pipelineId,
      });
      const executionId = /"executionId":"([^"]+)"/.exec(
        JSON.stringify(started),
      )?.[1];
      const run =
        executionId === undefined
          ? undefined
          : await waitForExecution(
              createElectronExecutionRuntime().executionsDir,
              executionId,
            );
      return {
        refusal: field(started, 'result', 'error', 'message'),
        status: run?.status,
      };
    }

    it.each(
      APPROVAL_MODES.flatMap((mode) =>
        AGENT_NAMES.map((actionName) => [mode, actionName] as const),
      ),
    )(
      'in %s, an agent saves and runs no shell step inside a bundled action, name %#',
      async (mode, actionName) => {
        const marker = join(world.root, `${mode}-${actionName}.ran`);
        const agent = agentIn(mode);
        const created = await agent.dispatch({
          type: 'pipeline.create',
          rawYaml: nestedShell(actionName, marker),
        });
        const id = field(created, 'result', 'result', 'pipeline', 'id');
        const run = typeof id === 'string' ? await runAs(agent, id) : undefined;
        if (typeof id === 'string')
          await invokeIpc(PIPELINE_CHANNELS.DELETE, id);

        expect({
          saved: typeof id === 'string',
          refusal: field(created, 'result', 'error', 'message'),
          run,
          shellStepRan: existsSync(marker),
          cards: agent.cards.length,
        }).toEqual({
          saved: false,
          refusal:
            actionName === 'run-pipeline'
              ? AGENT_PIPELINE_RUN_STEP_POLICY_ERROR
              : unmatchedBuiltinActionMessage(`builtin/${actionName}`),
          run: undefined,
          shellStepRan: false,
          cards: mode === 'full-access' ? 0 : 1,
        });
      },
    );

    it.each([
      'run-pipeline',
      ...OTHER_NAMES.filter((actionName) => actionName !== 'Qa-Fixer'),
    ])(
      'runs a saved workflow only with the exact name of a bundled action, name %#',
      async (actionName) => {
        const exact = actionName === 'run-pipeline';
        const marker = join(world.root, `saved-${randomUUID()}.ran`);
        const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
          name: 'Golden bundled action name',
          description: '',
          icon: '',
          content: parsePipelineText(nestedShell(actionName, marker)),
        })) as IPCResult<PipelineInfo>;
        expect(saved).toMatchObject({ success: true });
        const id = saved.data?.id ?? '';

        const run = await runAs(agentIn('full-access'), id);
        await invokeIpc(PIPELINE_CHANNELS.DELETE, id);

        expect({ ...run, shellStepRan: existsSync(marker) }).toEqual({
          refusal: exact
            ? undefined
            : unmatchedBuiltinActionMessage(`builtin/${actionName}`),
          status: exact ? 'success' : undefined,
          shellStepRan: exact,
        });
      },
    );

    const resolvers: ReadonlyArray<
      readonly [string, (uses: string) => string | undefined]
    > = [
      [
        'the runner',
        (uses) =>
          resolveActionRuntime(uses, {
            bundledActionsDir: getBundledActionsDir(),
            getProjectActionsDir: () => '',
          })?.definition.runs.using,
      ],
      ['the app', (uses) => resolveAction(uses)?.runs.using],
    ];

    it.each(
      resolvers.flatMap(([name, using]) =>
        OTHER_NAMES.map((actionName) => [name, actionName, using] as const),
      ),
    )(
      '%s opens a bundled action only by its exact name, name %#',
      (_resolver, actionName, using) => {
        expect(
          existsSync(join(getBundledActionsDir(), actionName, 'action.yml')),
        ).toBe(true);
        const uses = `builtin/${actionName}`;
        expect(() => using(uses)).toThrow(unmatchedBuiltinActionMessage(uses));
      },
    );

    it.each(resolvers)(
      '%s opens exact names, and finds no action for an unknown one',
      (_name, using) => {
        expect([
          using('builtin/run-pipeline'),
          using('builtin/qa-fixer'),
          using('builtin/no-such-action'),
        ]).toEqual(['pipeline', 'composite', undefined]);
      },
    );

    it('knows every action the app ships', () => {
      const shipped = readdirSync(REAL_ACTIONS).sort();
      expect([...BUNDLED_ACTION_NAMES].sort()).toEqual(shipped);
      expect(
        shipped.map((name) => builtinActionName(`builtin/${name}`)),
      ).toEqual(shipped);
    });
  });

  it('warns when an agent update clears person approval needed by enabled timed schedules', async () => {
    const runtime = goldenWorktreeActionRuntime(world.worktreePath);
    const workflowOnlyShellYaml = [
      'pipeline:',
      '  name: Golden scheduled shell workflow',
      '  scope: global',
      '  on: workflow',
      '  jobs:',
      '    build:',
      '      steps:',
      '        - id: script',
      '          run: echo ok',
      '        - id: follow',
      '          uses: builtin/agent-prompt',
      '          with:',
      '            prompt: Say hello',
      '',
    ].join('\n');
    const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: 'Golden scheduled shell workflow',
      description: '',
      icon: '',
      content: parsePipelineText(workflowOnlyShellYaml),
    })) as IPCResult<PipelineInfo>;
    expect(saved).toMatchObject({ success: true });
    const id = saved.data?.id ?? '';
    let scheduleId = '';
    let agentScheduleId = '';
    try {
      const created = await getAutomationsService().create({
        name: 'Golden timed shell',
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
        },
        enabled: true,
        executionContext: 'personal',
      });
      expect(created.ok).toBe(true);
      scheduleId = created.ok ? (created.activity?.id ?? '') : '';

      const updated = await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          rawYaml: workflowOnlyShellYaml.replace(
            'Golden scheduled shell workflow',
            'Golden scheduled shell workflow renamed',
          ),
        },
        runtime,
      );
      expect(updated).toMatchObject({
        isError: false,
        result: {
          ok: true,
          result: {
            schedulesApprovalRequired: true,
            message:
              "This workflow's timed schedules are paused until you approve the change on its page.",
          },
        },
      });
      expect(
        readPipelineLocalMetadata({
          type: 'stored',
          source: 'user',
          value: id,
        }).personApprovedDigest,
      ).toBeUndefined();

      const disabled = await getAutomationsService().update({
        id: scheduleId,
        enabled: false,
      });
      expect(disabled.ok).toBe(true);
      const afterDisable = await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          name: 'Golden scheduled shell workflow quiet',
        },
        runtime,
      );
      expect(afterDisable).toMatchObject({
        isError: false,
        result: { ok: true },
      });
      const readKey = (value: unknown, key: string): unknown =>
        typeof value === 'object' && value !== null && key in value
          ? Object.entries(value).find(([name]) => name === key)?.[1]
          : undefined;
      const quietPayload = readKey(readKey(afterDisable, 'result'), 'result');
      expect(quietPayload).not.toHaveProperty('schedulesApprovalRequired');
      expect(quietPayload).not.toHaveProperty('message');

      const personSave = (
        yaml: string,
        extra: Record<string, unknown> = {},
      ): Promise<unknown> => {
        const next = parsePipelineText(yaml);
        return invokeIpc(PIPELINE_CHANNELS.SAVE, {
          id,
          expectedRevision:
            getStoredPipelineBySource('user', id).data?.info.revision ?? 0,
          name: next.name,
          description: '',
          icon: '',
          content: next,
          ...extra,
        });
      };
      const withManual = workflowOnlyShellYaml.replace(
        '  on: workflow',
        '  on:\n    dispatch: {}\n    workflow: {}',
      );
      expect(await personSave(withManual)).toMatchObject({ success: true });
      const agentSchedule = await getAutomationsService().create(
        {
          name: 'Golden agent timed shell',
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
      agentScheduleId = agentSchedule.ok
        ? (agentSchedule.activity?.id ?? '')
        : '';
      expect(agentScheduleId).not.toBe('');
      expect(
        await personSave(workflowOnlyShellYaml, {
          confirmAgentSchedulesStop: [agentScheduleId],
        }),
      ).toMatchObject({ success: true });
      const afterAgentSchedule = await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          name: 'Golden scheduled shell workflow agent-only',
        },
        runtime,
      );
      expect(afterAgentSchedule).toMatchObject({
        isError: false,
        result: { ok: true },
      });
      const agentOnlyPayload = readKey(
        readKey(afterAgentSchedule, 'result'),
        'result',
      );
      expect(agentOnlyPayload).not.toHaveProperty('schedulesApprovalRequired');
      expect(agentOnlyPayload).not.toHaveProperty('message');
    } finally {
      if (scheduleId) await getAutomationsService().delete({ id: scheduleId });
      if (agentScheduleId)
        await getAutomationsService().delete({ id: agentScheduleId });
      await invokeIpc(PIPELINE_CHANNELS.DELETE, id);
    }
  });
});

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
    expect(metadata(id).agentAuthor).toBeUndefined();
    expect(await invokeIpc(PIPELINE_CHANNELS.DELETE, id)).toEqual({
      success: true,
    });
  });
});

async function shownWorkflowText(
  pipelineId: string,
): Promise<string | undefined> {
  const read = await invokeIpc(PIPELINE_CHANNELS.GET, pipelineId);
  if (
    typeof read !== 'object' ||
    read === null ||
    !('data' in read) ||
    typeof read.data !== 'object' ||
    read.data === null ||
    !('info' in read.data) ||
    typeof read.data.info !== 'object' ||
    read.data.info === null ||
    !('textChecksum' in read.data.info)
  )
    return undefined;
  const { textChecksum } = read.data.info;
  return typeof textChecksum === 'string' ? textChecksum : undefined;
}

async function reviewedTurnOn(id: string): Promise<{
  id: string;
  enabled: true;
  reviewedRevision?: string;
  reviewedWorkflowText?: string;
}> {
  const stored = (await getAutomationsService().allActivities()).find(
    (entry) => entry.id === id,
  );
  const workflowText =
    stored?.action.type === 'worktree_pipeline'
      ? await shownWorkflowText(stored.action.pipelineId)
      : undefined;
  return {
    id,
    enabled: true,
    reviewedRevision: stored?.updatedAt,
    ...(workflowText === undefined
      ? {}
      : { reviewedWorkflowText: workflowText }),
  };
}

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
  const createdPipelineId = (result: unknown): string =>
    typeof result === 'object' &&
    result !== null &&
    'data' in result &&
    typeof result.data === 'object' &&
    result.data !== null &&
    'id' in result.data &&
    typeof result.data.id === 'string'
      ? result.data.id
      : '';
  const savedId = async (): Promise<string> => {
    const content = parsePipelineText(SCHEDULED_YAML);
    return createdPipelineId(
      await invokeIpc(PIPELINE_CHANNELS.SAVE, {
        name: content.name,
        description: '',
        icon: '',
        content,
      }),
    );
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

  afterEach(() => {
    mockBotsExperiment = undefined;
  });

  const editPastOwedRemoval = async (
    pageId: string,
    id: string,
    action: unknown,
  ): Promise<{ answer: unknown; left: ScheduledActivity[] }> => {
    const port = await import('../../lib/daemon-automation-store-route');
    const { automationManageDaemon } =
      await import('../../automations/daemon-automation-manage-route');
    const service = getAutomationsService();
    const commit = port.commitAutomationState;
    const update = automationManageDaemon.update.bind(automationManageDaemon);
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const roundTrip = jest
      .spyOn(automationManageDaemon, 'update')
      .mockImplementation(async (request, caller) => {
        await released;
        return update(request, caller);
      });
    let edited: Promise<unknown> | undefined;
    const send = jest
      .spyOn(port, 'commitAutomationState')
      .mockImplementation(async (input, edit) => {
        const keepsSchedule = input.activities.some(
          (row) =>
            typeof row === 'object' &&
            row !== null &&
            'id' in row &&
            row.id === id,
        );
        if (edited === undefined && !keepsSchedule) {
          edited = invokeIpc(IPC_CHANNELS.automationsUpdate, { id, action });
          throw new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.automation.unreadable',
            message: 'The daemon is restarting.',
            retry: { kind: 'never' },
          });
        }
        return commit(input, edit);
      });
    try {
      await invokeIpc(IPC_CHANNELS.automationsDelete, {
        id: pageId,
        workflow: true,
      }).catch(() => undefined);
      expect(edited).toBeDefined();
      await service.allActivities();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await service['waitForRunHistoryWrites']();
      release();
      const answer = await edited;
      await service['waitForRunHistoryWrites']();
      return { answer, left: await service.allActivities() };
    } finally {
      release();
      await edited?.catch(() => undefined);
      send.mockRestore();
      roundTrip.mockRestore();
    }
  };

  it('keeps a schedule moved to another workflow while a refused workflow delete waits to retry', async () => {
    const pipelineId = await savedId();
    const otherId = await savedId();
    const id = createdId(
      await invokeIpc(
        IPC_CHANNELS.automationsCreate,
        schedule(pipelineId, { topic: 'moved' }),
      ),
    );
    expect(id).not.toBe('');
    try {
      const { answer, left } = await editPastOwedRemoval(
        id,
        id,
        schedule(otherId, { topic: 'moved' }).action,
      );
      expect(answer).toMatchObject({ ok: true });
      expect(getStoredPipeline(pipelineId).success).toBe(false);
      expect(left.find((row) => row.id === id)?.action).toMatchObject({
        pipelineId: otherId,
      });
    } finally {
      await invokeIpc(IPC_CHANNELS.automationsDelete, { id }).catch(
        () => undefined,
      );
      if (getStoredPipelineBySource('user', otherId).success)
        deleteStoredPipeline(otherId);
    }
  });

  it("keeps a sourceless schedule an edit pointed at its project's workflow while a refused workflow delete waits to retry", async () => {
    const content = parsePipelineText(
      SCHEDULED_YAML.replace('  scope: global\n', ''),
    );
    const pipelineId = createdPipelineId(
      await invokeIpc(PIPELINE_CHANNELS.SAVE, {
        name: content.name,
        description: '',
        icon: '',
        content,
      }),
    );
    expect(pipelineId).not.toBe('');
    const action = {
      type: 'worktree_pipeline',
      workspaceId: GOLDEN_WORKSPACE_ID,
      target: { kind: 'task', taskId: GOLDEN_WORKTREE_ID },
      pipelineId,
      pipelineName: 'Golden workflow page',
      inputs: { topic: 'retargeted' },
    };
    const create = async (
      scheduleAction: Record<string, unknown>,
    ): Promise<string> =>
      createdId(
        await invokeIpc(IPC_CHANNELS.automationsCreate, {
          ...schedule(pipelineId, {}),
          action: scheduleAction,
        }),
      );
    const pageId = await create({ ...action, pipelineSource: 'user' });
    const id = await create(action);
    expect(pageId).not.toBe('');
    expect(id).not.toBe('');
    try {
      const { answer, left } = await editPastOwedRemoval(pageId, id, {
        ...action,
        projectPipelineFilename: GOLDEN_PROJECT_PIPELINE_FILE,
      });
      expect(answer).toMatchObject({ ok: true });
      expect(getStoredPipeline(pipelineId).success).toBe(false);
      expect(left.some((row) => row.id === pageId)).toBe(false);
      expect(left.find((row) => row.id === id)?.action).toMatchObject({
        pipelineId,
        projectPipelineFilename: GOLDEN_PROJECT_PIPELINE_FILE,
      });
    } finally {
      for (const scheduleId of [pageId, id])
        await invokeIpc(IPC_CHANNELS.automationsDelete, {
          id: scheduleId,
        }).catch(() => undefined);
    }
  });

  it('schedules a workflow-only pipeline a person approved, and keeps agents on dispatch (CAN-5782)', async () => {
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
      const person = await invokeIpc(
        IPC_CHANNELS.automationsCreate,
        schedule(workflowId, { topic: 'news' }),
      );
      created.push(createdId(person));
      expect(createdId(person)).not.toBe('');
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
      expect(
        errorOf(
          await invokeIpc(
            IPC_CHANNELS.automationsCreate,
            schedule(workflowId, {}),
          ),
        ),
      ).toContain('Workflow input "topic" is required');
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
      expect(
        await dispatchAgentAction(
          { type: 'automation.run_now', id: createdId(person) },
          goldenWorktreeActionRuntime(world.worktreePath),
        ),
      ).toMatchObject({ result: { ok: false } });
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

  it("counts a workflow assistant's edits as the person's only in a turn they started, and never runs from an assistant chat", async () => {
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
    let runningTurn = 'golden-automation-message';
    const assistantTools = createPipelineEditorToolRuntime(
      { getMainWindow: () => null, readTurnUserMessageId: () => runningTurn },
      { ...assistantChat, providerType: 'claude' },
    );
    const createdIds: string[] = [];
    let stoppedPipelineId = '';
    try {
      const agentCreated = await getAutomationsService().create(
        { ...scheduleInput, executionContext: 'personal' },
        { agentAuthor: agent },
      );
      const agentScheduleId = agentCreated.ok
        ? (agentCreated.activity?.id ?? '')
        : '';
      createdIds.push(agentScheduleId);
      const agentWrote = await runsAs(agentScheduleId);
      noteWorkflowAssistantInput(assistantChat.chatId, runningTurn, false);
      const revisionBefore = storedRevision();
      const unattendedSaved = await assistantSave(false);
      const afterUnattendedSave = await runsAs(agentScheduleId);
      const unattendedWroteNothing = storedRevision() === revisionBefore;
      const unattendedCreate = await assistantTools.dispatchAutomationAction({
        type: 'automation.create',
        input: scheduleInput,
      });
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
      const personCreateActor = lastActor();
      if (personSchedule) createdIds.push(personSchedule.id);
      const agentRename = await assistantTools.dispatchAutomationAction({
        type: 'automation.update',
        id: agentScheduleId,
        patch: { name: 'Golden agent schedule renamed' },
      });
      const agentRenamedAuthor = (await findSchedule(agentScheduleId))
        ?.agentAuthor;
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
      const legacy = await getAutomationsService().create(
        { ...scheduleInput, executionContext: 'personal' },
        { agentAuthor: assistantAuthor },
      );
      const legacyId = legacy.ok ? (legacy.activity?.id ?? '') : '';
      createdIds.push(legacyId);
      const legacyRunsAs = await runsAs(legacyId);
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
      expect(scheduledUserPipelineId(held)).toBeUndefined();
      expect(refusesNativeChatDispatch(held)).toBe(true);
      expect(
        errorOf(await invokeIpc(IPC_CHANNELS.automationsRunNow, { id })),
      ).toBe(REVIEW_HOLD_RUN_MESSAGE);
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
      expect(
        await invokeIpc(
          IPC_CHANNELS.automationsUpdate,
          await reviewedTurnOn(id),
        ),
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

  it('turns on a held routine only with the revision the person reviewed; an Update between review and turn-on refuses it', async () => {
    mockBotsExperiment = true;
    const bot = await getBotRegistryStore().create({
      name: 'Golden reviewed copy',
    });
    const service = getAutomationsService();
    const reviewedPrompt = 'Golden reviewed prompt.';
    const updatedPrompt = 'Golden prompt an Update wrote.';
    const action = (prompt: string) =>
      ({ type: 'app_advisor_prompt', botId: bot.botId, prompt }) as const;
    const created = await service.create(
      {
        name: 'Golden reviewed routine',
        schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'local' },
        action: action(reviewedPrompt),
        enabled: false,
      },
      {
        agentAuthor: null,
        sharedBotImport: {
          importKey: 'golden-import-10514',
          sharedRoutineId: 'r-01',
        },
        authorize: () => Promise.resolve(true),
      },
    );
    const id = created.ok ? (created.activity?.id ?? '') : '';
    const read = async (): Promise<ScheduledActivity | undefined> =>
      (await service.allActivities()).find((entry) => entry.id === id);
    const errorOf = (response: unknown): unknown =>
      (response as { error?: unknown }).error;
    try {
      const reviewed = await read();
      if (!reviewed) throw new Error('No held routine.');
      expect(reviewed).toMatchObject({
        enabled: false,
        reviewHold: 'shared-bot',
      });
      expect(
        errorOf(
          await invokeIpc(IPC_CHANNELS.automationsUpdate, {
            id,
            enabled: true,
          }),
        ),
      ).toBe(REVIEW_HOLD_REVIEW_FIRST_MESSAGE);
      expect(
        await service.update(
          { id, action: action(updatedPrompt), enabled: false },
          undefined,
          undefined,
          { sharedBotUpdate: true },
        ),
      ).toMatchObject({ ok: true });
      const rewritten = await read();
      if (!rewritten) throw new Error('No routine.');
      expect(rewritten.updatedAt > reviewed.updatedAt).toBe(true);
      const stale = errorOf(
        await invokeIpc(IPC_CHANNELS.automationsUpdate, {
          id,
          enabled: true,
          reviewedRevision: reviewed.updatedAt,
        }),
      );
      expect(stale).toBe(REVIEW_HOLD_CHANGED_MESSAGE);
      expect(String(stale)).not.toContain(reviewedPrompt);
      expect(String(stale)).not.toContain(updatedPrompt);
      expect(await read()).toMatchObject({
        enabled: false,
        reviewHold: 'shared-bot',
        action: { prompt: updatedPrompt },
        updatedAt: rewritten.updatedAt,
      });
      expect(
        await invokeIpc(IPC_CHANNELS.automationsUpdate, {
          id,
          enabled: true,
          reviewedRevision: rewritten.updatedAt,
        }),
      ).toMatchObject({ ok: true });
      const on = await read();
      expect(on?.enabled).toBe(true);
      expect(on?.reviewHold).toBeUndefined();
    } finally {
      if (id) await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
    }
  });

  it("turns on a held workflow routine only for this computer's person, with the workflow text they reviewed", async () => {
    mockBotsExperiment = true;
    const pipelineId = await savedId();
    const service = getAutomationsService();
    const created = await service.create(
      {
        name: 'Golden held workflow',
        schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'local' },
        action: {
          type: 'worktree_pipeline',
          target: { kind: 'global' },
          pipelineId,
          pipelineSource: 'user',
          pipelineName: 'Golden workflow page',
          inputs: { topic: 'reviewed' },
        },
        enabled: false,
      },
      {
        agentAuthor: null,
        sharedBotImport: {
          importKey: 'golden-import-workflow',
          sharedRoutineId: 'r-01',
        },
        authorize: () => Promise.resolve(true),
      },
    );
    const id = created.ok ? (created.activity?.id ?? '') : '';
    const read = async (): Promise<ScheduledActivity | undefined> =>
      (await service.allActivities()).find((entry) => entry.id === id);
    const errorOf = (response: unknown): unknown =>
      (response as { error?: unknown }).error;
    try {
      expect(await read()).toMatchObject({
        enabled: false,
        reviewHold: 'shared-bot',
      });
      const reviewed = await reviewedTurnOn(id);
      expect(reviewed.reviewedWorkflowText).toBeDefined();
      const withoutText = {
        id,
        enabled: true,
        reviewedRevision: reviewed.reviewedRevision,
      };
      expect(
        errorOf(await invokeIpc(IPC_CHANNELS.automationsUpdate, withoutText)),
      ).toBe(REVIEW_HOLD_REVIEW_FIRST_MESSAGE);
      expect(
        errorOf(
          await invokeIpcFromSender(
            REMOTE_CONTROL_SENDER,
            IPC_CHANNELS.automationsUpdate,
            reviewed,
          ),
        ),
      ).toBe(REVIEW_HOLD_TURN_ON_MESSAGE);
      expect(
        await dispatchAgentAction(
          { type: 'pipeline.update', pipelineId, name: 'Changed after review' },
          goldenWorktreeActionRuntime(world.worktreePath),
        ),
      ).toMatchObject({ isError: false });
      expect(
        errorOf(await invokeIpc(IPC_CHANNELS.automationsUpdate, reviewed)),
      ).toBe(REVIEW_HOLD_CHANGED_MESSAGE);
      expect(await read()).toMatchObject({
        enabled: false,
        reviewHold: 'shared-bot',
      });
      expect(
        await invokeIpc(
          IPC_CHANNELS.automationsUpdate,
          await reviewedTurnOn(id),
        ),
      ).toMatchObject({ ok: true });
      expect((await read())?.enabled).toBe(true);
    } finally {
      if (id) await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
      deleteStoredPipeline(pipelineId);
    }
  });

  it("makes an agent's workflow and its schedules the person's in one Make yours", async () => {
    const author = {
      chat: {
        projectId: 'golden-agent-project',
        worktreeId: 'golden-agent-worktree',
        chatId: 'golden-agent-chat',
      },
      recordedAt: '2026-11-09T00:00:00.000Z',
    };
    const pipelineId = await savedId();
    const agentAuthors = async (): Promise<{
      workflow: boolean;
      schedules: boolean[];
    }> => ({
      workflow:
        readPipelineLocalMetadata({
          type: 'stored',
          source: 'user',
          value: pipelineId,
        }).agentAuthor !== undefined,
      schedules: (await getAutomationsService().allActivities())
        .filter((activity) => scheduledUserPipelineId(activity) === pipelineId)
        .map((activity) => activity.agentAuthor !== undefined),
    });
    const takeover = async (): Promise<
      NonNullable<PipelineInfo['workflowPage']>['agentTakeover']
    > => {
      const listed = (await invokeIpc(PIPELINE_CHANNELS.LIST)) as IPCResult<
        PipelineInfo[]
      >;
      return listed.data?.find((row) => row.id === pipelineId)?.workflowPage
        ?.agentTakeover;
    };
    const agentWrites = (): void => {
      const revision = getStoredPipelineBySource('user', pipelineId).data?.info
        .revision;
      if (revision === undefined) throw new Error('Workflow missing');
      expect(
        setUserPipelineAgentAuthorIfCurrent(pipelineId, author, { revision }),
      ).toBe('written');
    };
    const scheduleIds: string[] = [];
    try {
      agentWrites();
      for (const topic of ['first', 'second']) {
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
              inputs: { topic },
            },
            enabled: false,
            executionContext: 'personal',
          },
          { agentAuthor: author },
        );
        scheduleIds.push(created.ok ? (created.activity?.id ?? '') : '');
      }
      const offered = await takeover();
      expect(offered?.scope).toBe('workflow');
      const saved = offered?.saved;
      if (saved === undefined) throw new Error('Expected saved content');
      const remote = (await invokeIpcFromSender(
        REMOTE_CONTROL_SENDER,
        PIPELINE_CHANNELS.LIST,
      )) as IPCResult<PipelineInfo[]>;
      const remotePage = remote.data?.find(
        (row) => row.id === pipelineId,
      )?.workflowPage;
      expect(remotePage).toBeDefined();
      expect(remotePage).not.toHaveProperty('agentTakeover');
      expect(remotePage).not.toHaveProperty('owner');

      expect(
        await invokeIpc(PIPELINE_CHANNELS.APPROVE_FOR_SCHEDULES, {
          pipelineId,
          ...saved,
          contentDigest: 'sha256:other',
          takeOverSchedules: true,
        }),
      ).toMatchObject({ success: false, refusal: 'content_mismatch' });
      expect(await agentAuthors()).toEqual({
        workflow: true,
        schedules: [true, true],
      });

      expect(
        await invokeIpc(PIPELINE_CHANNELS.APPROVE_FOR_SCHEDULES, {
          pipelineId,
          ...saved,
        }),
      ).toMatchObject({ success: true });
      expect(await agentAuthors()).toEqual({
        workflow: false,
        schedules: [true, true],
      });
      expect(await takeover()).toBeUndefined();

      agentWrites();
      const made = await invokeIpc(PIPELINE_CHANNELS.APPROVE_FOR_SCHEDULES, {
        pipelineId,
        ...saved,
        takeOverSchedules: true,
      });
      expect(made).toMatchObject({ success: true });
      expect(made).not.toHaveProperty('schedulesKept');
      expect(await agentAuthors()).toEqual({
        workflow: false,
        schedules: [false, false],
      });
      expect(await takeover()).toBeUndefined();

      agentWrites();
      const service = getAutomationsService();
      const read = service.allActivities.bind(service);
      const agentUpdate = async (): Promise<void> => {
        const [id = ''] = scheduleIds;
        const updated = await service.update(
          { id, name: 'Rewritten by an agent' },
          undefined,
          undefined,
          { agentAuthor: { ...author, recordedAt: new Date().toISOString() } },
        );
        expect(updated).toMatchObject({ ok: true });
      };
      const raced = jest
        .spyOn(service, 'allActivities')
        .mockImplementationOnce(async () => {
          await agentUpdate();
          return read();
        });
      try {
        const late = await invokeIpc(PIPELINE_CHANNELS.APPROVE_FOR_SCHEDULES, {
          pipelineId,
          ...saved,
          takeOverSchedules: true,
        });
        expect(late).toMatchObject({ success: true });
        expect(late).toHaveProperty('schedulesKept');
        expect(late).not.toHaveProperty('authorship');
      } finally {
        raced.mockRestore();
      }
      expect(await agentAuthors()).toEqual({
        workflow: false,
        schedules: [true, false],
      });
    } finally {
      for (const id of scheduleIds)
        if (id) await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
      if (getStoredPipeline(pipelineId).success)
        deleteStoredPipeline(pipelineId);
    }
  });

  it("keeps an agent's schedule that could run a project workflow the agent's on Make yours", async () => {
    const content = parsePipelineText(
      SCHEDULED_YAML.replace('  scope: global\n', ''),
    );
    const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: content.name,
      description: '',
      icon: '',
      content,
    })) as IPCResult<PipelineInfo>;
    const pipelineId = saved.data?.id ?? '';
    const agentAuthor = {
      chat: {
        projectId: 'golden-agent-project',
        worktreeId: 'golden-agent-worktree',
        chatId: 'golden-agent-chat',
      },
      recordedAt: new Date().toISOString(),
    };
    const ids: string[] = [];
    try {
      for (const source of [{ pipelineSource: 'user' as const }, {}]) {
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
              workspaceId: GOLDEN_WORKSPACE_ID,
              target: { kind: 'task', taskId: GOLDEN_WORKTREE_ID },
              pipelineId,
              pipelineName: 'Golden workflow page',
              inputs: { topic: 'agent' },
              ...source,
            },
            enabled: false,
          },
          { agentAuthor },
        );
        expect(created).toMatchObject({ ok: true });
        ids.push(created.ok ? (created.activity?.id ?? '') : '');
      }
      const listed = (await invokeIpc(PIPELINE_CHANNELS.LIST)) as IPCResult<
        PipelineInfo[]
      >;
      const offered = listed.data?.find((row) => row.id === pipelineId)
        ?.workflowPage?.agentTakeover?.saved;
      if (offered === undefined) throw new Error('Expected a takeover offer');
      expect(
        await invokeIpc(PIPELINE_CHANNELS.APPROVE_FOR_SCHEDULES, {
          pipelineId,
          ...offered,
          takeOverSchedules: true,
        }),
      ).toMatchObject({
        success: true,
        schedulesKept:
          "This workflow is yours, but some schedules an agent created couldn't be changed. Remove them and add them again yourself.",
      });
      const stored = await getAutomationsService().allActivities();
      expect(
        ids.map(
          (id) =>
            stored.find((activity) => activity.id === id)?.agentAuthor !==
            undefined,
        ),
      ).toEqual([false, true]);
    } finally {
      for (const id of ids)
        if (id) await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
      if (pipelineId && getStoredPipeline(pipelineId).success)
        deleteStoredPipeline(pipelineId);
    }
  });

  it('ends a converted schedule into an old code review chat with the reason and turns it off (CAN-3166)', async () => {
    const service = getAutomationsService();
    const created = await service.create({
      name: 'Golden review chat schedule',
      schedule: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'local' },
      action: {
        type: 'worktree_prompt',
        workspaceId: GOLDEN_WORKSPACE_ID,
        prompt: 'Look again',
      },
    });
    if (!created.ok || !created.activity)
      throw new Error(`Not created: ${JSON.stringify(created)}`);
    const { id } = created.activity;
    const stored = async (): Promise<ScheduledActivity> => {
      const file = await service['ensureFile']();
      const activity = file.activities.find((entry) => entry.id === id);
      if (!activity) throw new Error('The schedule is gone.');
      return activity;
    };
    try {
      (await stored()).action = {
        type: 'worktree_session_prompt',
        workspaceId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
        chatId: 'golden-review-chat',
        prompt: 'Look again',
        inputMode: 'typed',
      };
      expect(
        await service.replaceWithOwnedPipeline(id, (fresh) =>
          saveOwnedChatPipeline(fresh),
        ),
      ).toMatchObject({ ok: true });
      const converted = await stored();
      if (converted.action.type !== 'worktree_pipeline')
        throw new Error('The schedule was not converted.');
      converted.action = {
        ...converted.action,
        inputs: {
          ...converted.action.inputs,
          project_id: CODE_REVIEW_CHAT_PROJECT_ID,
          task_id: 'cr2-1review-1wt',
        },
      };
      expect(await service.runNow({ id })).toMatchObject({
        ok: true,
        run: { status: 'failure', error: RETIRED_CODE_REVIEW_CHAT_MESSAGE },
      });
      expect((await stored()).enabled).toBe(false);
    } finally {
      await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
    }
  });

  it('takes the saved workflow of a schedule for its own message only with the words its person saved (CAN-9908)', async () => {
    const service = getAutomationsService();
    const created = await service.create(
      {
        name: 'Golden worded schedule',
        schedule: {
          kind: 'cron',
          expression: '0 9 * * 1-5',
          timezone: 'local',
        },
        action: {
          type: 'worktree_prompt',
          workspaceId: GOLDEN_WORKSPACE_ID,
          prompt: 'Look again',
        },
      },
      { personEditor: true },
    );
    if (!created.ok || !created.activity)
      throw new Error(`Not created: ${JSON.stringify(created)}`);
    const { id } = created.activity;
    const stored = async (): Promise<ScheduledActivity> => {
      const file = await service['ensureFile']();
      const activity = file.activities.find((entry) => entry.id === id);
      if (!activity) throw new Error('The schedule is gone.');
      return activity;
    };
    try {
      if ((await stored()).action.type !== 'worktree_pipeline')
        expect(
          await service.replaceWithOwnedPipeline(id, (fresh) =>
            saveOwnedChatPipeline(fresh),
          ),
        ).toMatchObject({ ok: true });
      const converted = await stored();
      if (converted.action.type !== 'worktree_pipeline')
        throw new Error('The schedule was not converted.');
      const { data } = getStoredPipeline(converted.action.pipelineId);
      if (!data) throw new Error('The workflow was not saved.');
      expect(runsSchedulesOwnMessage(converted, data.content)).toBe(true);
      const reworded = structuredClone(data.content);
      const sends = Object.values(reworded.jobs)
        .flatMap((job) => job.steps)
        .filter((step) => step.with?.text === 'Look again');
      expect(sends).toHaveLength(1);
      for (const step of sends)
        step.with = { ...step.with, text: 'Delete it all' };
      expect(runsSchedulesOwnMessage(converted, reworded)).toBe(false);
    } finally {
      await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
    }
  });

  describe('Full access stays with the person (CAN-9909)', () => {
    const STOPPED =
      'The turn stopped before this schedule change, so nothing changed.';
    const CHANGED =
      'The schedule changed while this change was being made, so nothing changed. Read it again before changing it.';
    const DENIED = 'authorization_conflict';
    type Action = Record<string, unknown>;
    let bot: { botId: string };
    let botChat: ReturnType<typeof goldenWorktreeActionRuntime>;
    let proposals: {
      setAlwaysAllowBotChanges: (enabled: boolean) => Promise<void>;
    };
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
        enabled: action.plugins === undefined,
      },
    });
    const update = (id: string, patch: Action): Action => ({
      type: 'automation.update',
      id,
      patch,
    });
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
    const fullAccessRoutine = async (): Promise<string> => {
      if (!isBotId(bot.botId)) throw new Error('Not a Bot ID');
      const created = await createAutomationFromForm({
        name: 'Golden always',
        schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
        action: {
          type: 'app_advisor_prompt',
          botId: bot.botId,
          prompt: 'Say hi.',
          approvalMode: 'full-access',
        },
        enabled: true,
      });
      if (!created.ok || !created.activity)
        throw new Error('Expected a Full access routine');
      made.push(created.activity.id);
      return created.activity.id;
    };
    const names = async (): Promise<string[]> =>
      (await getAutomationsService().allActivities()).map(({ name }) => name);
    const saved = async (id: string): Promise<Action> => {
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
      botChat = chatOf(bot.botId);
      const { getFallbackBotProposalStore } =
        await import('../../lib/daemon-bots-route');
      const { writeBotAlwaysAllow } =
        await import('@canopy/core-runtime/node/bots/proposals');
      proposals = {
        setAlwaysAllowBotChanges: (enabled): Promise<void> =>
          writeBotAlwaysAllow(
            getFallbackBotProposalStore(),
            enabled,
            'settings',
          ),
      };
      await proposals.setAlwaysAllowBotChanges(true);
    });
    afterEach(async () => {
      await proposals.setAlwaysAllowBotChanges(false);
      for (const id of made.splice(0))
        await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
    });

    const fullAccessRefusal = [
      AGENT_AUTOMATION_FULL_ACCESS_POLICY_ERROR,
      'no card',
    ];
    const unverifiedWorkflowRefusal = [
      expect.stringMatching(
        /couldn't verify .*approval mode.*review the workflow in Workflows/i,
      ),
      'no card',
    ];

    it('refuses Full access on agent creates and updates for all three new chat destinations', async () => {
      const id = await make();
      const before = await saved(id);
      const namesBefore = await names();
      for (const target of [
        { type: 'app_advisor_prompt', botId: bot.botId },
        { type: 'standalone_prompt', chatProjectId: GOLDEN_WORKSPACE_ID },
        { type: 'worktree_prompt', workspaceId: GOLDEN_WORKSPACE_ID },
      ]) {
        const action = {
          ...target,
          prompt: 'Say bye.',
          approvalMode: 'full-access',
        };
        const input = {
          name: 'Golden refused',
          schedule: {
            kind: 'cron',
            expression: '0 9 * * *',
            timezone: 'local',
          },
          action,
          enabled: false,
        };
        expect(await change({ type: 'automation.create', input })).toEqual(
          fullAccessRefusal,
        );
        expect(await change(update(id, { action }))).toEqual(fullAccessRefusal);
      }
      expect(await names()).toEqual(namesBefore);
      expect(await saved(id)).toEqual(before);
    });

    it('lets the person save and edit Full access and protects the owned workflow after an agent reads it', async () => {
      const id = await fullAccessRoutine();
      if (!isBotId(bot.botId)) throw new Error('Not a Bot ID');
      const action = {
        type: 'app_advisor_prompt',
        botId: bot.botId,
        prompt: 'Edited by the person',
        approvalMode: 'full-access',
      } as const;
      expect(await updateAutomationFromForm({ id, action })).toMatchObject({
        ok: true,
        activity: { action },
      });
      const service = getAutomationsService();
      const stored = await service.findActivityForBackgroundAuthorization(id);
      if (stored?.action.type !== 'worktree_pipeline')
        throw new Error('Expected an owned workflow');
      expect(
        await dispatchAgentAction({ type: 'automation.get', id }, botChat),
      ).toMatchObject({
        result: {
          ok: true,
          result: {
            activity: {
              id,
              action: {
                type: 'worktree_pipeline',
                pipelineId: stored.action.pipelineId,
              },
            },
          },
        },
      });
      const before = await saved(id);
      const schedule = {
        kind: 'cron',
        expression: '0 5 * * *',
        timezone: 'local',
      } as const;
      for (const patch of [
        { action: { ...action, prompt: 'Changed', approvalMode: 'ask' } },
        { action: stored.action },
        { schedule },
        { name: 'Changed' },
        { enabled: false, artifactRepublish: null },
      ]) {
        expect(await change(update(id, patch))).toEqual(fullAccessRefusal);
      }
      expect(
        await change({
          type: 'automation.create',
          input: { name: 'Another schedule', schedule, action: stored.action },
        }),
      ).toEqual(fullAccessRefusal);
      const otherId = await make();
      expect(await change(update(otherId, { action: stored.action }))).toEqual(
        fullAccessRefusal,
      );
      expect(await saved(id)).toEqual(before);
      expect(await change(update(id, { enabled: false }))).toEqual([
        'ok',
        'no card',
      ]);
      expect(await change(update(id, { enabled: true }))).toEqual(
        fullAccessRefusal,
      );
      expect(await saved(id)).toEqual({ ...before, enabled: false });
      expect(
        (await service.findActivityForBackgroundAuthorization(id))?.agentAuthor,
      ).toBeUndefined();
      expect(await promptOf(id)).toContain('full-access');
      expect(await change({ type: 'automation.delete', id })).toEqual([
        'ok',
        'no card',
      ]);
      expect(
        await service.findActivityForBackgroundAuthorization(id),
      ).toBeUndefined();
    });

    const routineWorkflow = async (
      id: string,
    ): Promise<
      Extract<ScheduledActivity['action'], { type: 'worktree_pipeline' }>
    > => {
      const owner =
        await getAutomationsService().findActivityForBackgroundAuthorization(
          id,
        );
      if (owner?.action.type !== 'worktree_pipeline')
        throw new Error('Expected an owned workflow');
      return owner.action;
    };

    const editAsPerson = async (
      pipelineId: string,
      edit?: (workflow: ReturnType<typeof parsePipelineText>) => void,
    ): Promise<void> => {
      const stored = getStoredPipelineBySource('user', pipelineId).data;
      if (!stored) throw new Error('Expected a stored workflow');
      const { content, info } = stored;
      content.description = 'Edited in Workflows';
      edit?.(content);
      expect(
        await saveUserPipeline({
          id: pipelineId,
          expectedRevision: info.revision ?? 0,
          name: content.name,
          icon: content.icon ?? '',
          description: content.description,
          content,
        }),
      ).toMatchObject({ success: true });
    };

    it('keeps Full access protected after a person edits the workflow and preserves authorship on pause', async () => {
      const id = await fullAccessRoutine();
      const action = await routineWorkflow(id);
      await editAsPerson(action.pipelineId);
      const service = getAutomationsService();
      const { agentPolicyAction } =
        await import('../../automations/owned-chat-projection');
      const owner = await service.findActivityForBackgroundAuthorization(id);
      if (!owner) throw new Error('Expected the workflow owner');
      expect(agentPolicyAction(owner)).toEqual(action);
      const before = await saved(id);
      expect(await change(update(id, { enabled: false }))).toEqual([
        'ok',
        'no card',
      ]);
      expect(await saved(id)).toEqual({ ...before, enabled: false });
      expect(
        (await service.findActivityForBackgroundAuthorization(id))?.agentAuthor,
      ).toBeUndefined();
      const write = jest.spyOn(service, 'update');
      try {
        expect(await change(update(id, { enabled: true }))).toEqual(
          fullAccessRefusal,
        );
        expect(write).not.toHaveBeenCalled();
      } finally {
        write.mockRestore();
      }
      expect(
        await change(
          update(id, {
            schedule: {
              kind: 'cron',
              expression: '0 6 * * *',
              timezone: 'local',
            },
          }),
        ),
      ).toEqual(fullAccessRefusal);

      const second = (await invokeIpc(IPC_CHANNELS.automationsCreate, {
        name: 'Golden second schedule',
        schedule: { kind: 'cron', expression: '0 7 * * *', timezone: 'local' },
        action,
        enabled: false,
      })) as { activity?: { id: string } };
      const other = second.activity?.id;
      if (other === undefined) throw new Error('Expected a second schedule');
      made.push(other);
      const file = getPipelineLocalMetadataFilePath();
      const written = readFileSync(file, 'utf8');
      const unreadable = [
        agentWorkflowRestrictionError('unreadable'),
        'no card',
      ];
      writeFileSync(file, 'not workflow data');
      try {
        expect(await change(update(id, { name: 'Edited unread' }))).toEqual(
          unreadable,
        );
        expect(await change({ type: 'automation.delete', id })).toEqual(
          unreadable,
        );
      } finally {
        writeFileSync(file, written);
      }
      expect(await change({ type: 'automation.delete', id })).toEqual([
        AGENT_AUTOMATION_SHARED_WORKFLOW_DELETE_POLICY_ERROR,
        'no card',
      ]);
      expect(await saved(id)).toEqual({ ...before, enabled: false });
      expect(await change(update(other, { enabled: true }))).toEqual(
        fullAccessRefusal,
      );
      expect(await change({ type: 'automation.delete', id: other })).toEqual([
        'ok',
        'no card',
      ]);
      expect(await change({ type: 'automation.delete', id })).toEqual([
        'ok',
        'no card',
      ]);
      expect(
        await service.findActivityForBackgroundAuthorization(id),
      ).toBeUndefined();
    });

    it('checks nested inline steps for Full access and approval expressions', async () => {
      const id = await make();
      const action = await routineWorkflow(id);
      const ok = ['ok', 'no card'];
      const steps: ReadonlyArray<
        readonly [
          action: string,
          inputs: Record<string, string> | string,
          expected: unknown,
        ]
      > = [
        [
          'send-agent-message',
          { approval_mode: 'full-access' },
          fullAccessRefusal,
        ],
        [
          'send-agent-message',
          { approval_mode: ' full-access ' },
          fullAccessRefusal,
        ],
        [
          'send-agent-message',
          { 'Approval-Mode': 'full-access' },
          fullAccessRefusal,
        ],
        [
          'send-agent-message',
          { approval_mode: '${{ inputs.mode }}' },
          unverifiedWorkflowRefusal,
        ],
        [
          'send-agent-message',
          { approval_mode: "${{ 'ask' }}" },
          unverifiedWorkflowRefusal,
        ],
        ['send-agent-message', 'unparseable', unverifiedWorkflowRefusal],
        ['agent-prompt', '${{ inputs.all }}', unverifiedWorkflowRefusal],
        ['${{ inputs.action }}', {}, unverifiedWorkflowRefusal],
        [
          'agent-prompt',
          { '${{ inputs.name }}': 'dangerous_all' },
          unverifiedWorkflowRefusal,
        ],
        [
          'agent-prompt',
          { permission_preset: 'dangerous_all' },
          fullAccessRefusal,
        ],
        [
          'agent-prompt',
          { 'Permission-Preset': 'dangerous_all' },
          fullAccessRefusal,
        ],
        [
          'agent-prompt',
          {
            permission_preset: 'read_only',
            'Permission-Preset': 'dangerous_all',
          },
          fullAccessRefusal,
        ],
        [
          'agent-prompt',
          {
            'Permission-Preset': 'dangerous_all',
            permission_preset: 'read_only',
          },
          fullAccessRefusal,
        ],
        [
          'agent-prompt',
          {
            permission_preset: 'dangerous_all',
            'Permission-Preset': 'read_only',
          },
          fullAccessRefusal,
        ],
        [
          'agent-prompt',
          {
            permission_preset: '${{ inputs.preset }}',
            'Permission-Preset': 'dangerous_all',
          },
          fullAccessRefusal,
        ],
        [
          'agent-prompt',
          { permission_preset: '${{ inputs.preset }}' },
          unverifiedWorkflowRefusal,
        ],
        ['agent-prompt', { permission_preset: 'read_only' }, ok],
        ['agent-prompt', {}, ok],
        ['coder', {}, fullAccessRefusal],
        ['qa-fixer', {}, fullAccessRefusal],
        ...['Coder', 'Qa-Fixer', 'qa-fixer.', 'no-such-action'].map(
          (step) =>
            [
              step,
              {},
              [
                agentWorkflowRestrictionError({
                  unmatchedAction: `builtin/${step}`,
                }),
                'no card',
              ],
            ] as const,
        ),
        ['coder', { 'Permission-Preset': 'read_only' }, fullAccessRefusal],
        ['coder', { permission_preset: 'read_only' }, ok],
        ['send-agent-message', { approval_mode: 'ask' }, ok],
      ];
      for (const [index, [step, inputs, expected]] of steps.entries()) {
        await editAsPerson(action.pipelineId, (workflow) => {
          const child = (
            uses: string,
            inputs: Record<string, string> | string,
          ): string =>
            JSON.stringify({
              name: 'Child',
              on: 'dispatch',
              jobs: { send: { steps: [{ uses, with: inputs }] } },
            });
          workflow.jobs.nested = {
            steps: [
              {
                uses: 'builtin/run-pipeline',
                with: {
                  pipeline_yaml: child('builtin/run-pipeline', {
                    pipeline_yaml:
                      inputs === 'unparseable'
                        ? 'pipeline: ['
                        : child(
                            step.startsWith('$') ? step : `builtin/${step}`,
                            inputs,
                          ),
                  }),
                },
              },
            ],
          };
        });
        expect({
          step,
          inputs,
          result: await change(update(id, { name: `Edited ${String(index)}` })),
        }).toEqual({ step, inputs, result: expected });
        if (
          typeof inputs !== 'string' &&
          inputs.approval_mode === "${{ 'ask' }}"
        ) {
          expect(
            await change({
              type: 'automation.create',
              input: {
                name: 'Golden expression schedule',
                schedule: {
                  kind: 'cron',
                  expression: '0 7 * * *',
                  timezone: 'local',
                },
                action,
                enabled: false,
              },
            }),
          ).toEqual(unverifiedWorkflowRefusal);
        }
      }

      expect(await change(update(id, { enabled: false }))).toEqual(ok);
      await editAsPerson(action.pipelineId, (workflow) => {
        delete workflow.jobs.nested;
        workflow.jobs.ask = {
          steps: [
            {
              uses: 'builtin/agent-prompt',
              with: {
                prompt: 'Fix the build.',
                permission_preset: 'dangerous_all',
              },
            },
          ],
        };
      });
      const schedule = {
        kind: 'cron',
        expression: '0 7 * * *',
        timezone: 'local',
      };
      for (const patch of [{ enabled: true }, { schedule }])
        expect(await change(update(id, patch))).toEqual(fullAccessRefusal);
      expect(
        await change({
          type: 'automation.create',
          input: { name: 'Golden second schedule', schedule, action },
        }),
      ).toEqual(fullAccessRefusal);
      expect((await saved(id)).enabled).toBe(false);
    });
  });
});

describe('CAN-9911: a schedule an agent makes in a turn core-daemon runs', () => {
  const CHAT = {
    projectId: GOLDEN_WORKSPACE_ID,
    worktreeId: GOLDEN_WORKTREE_ID,
    chatId: 'golden-daemon-chat',
  };
  const NOW = Date.parse('2026-12-26T09:00:00.000Z');
  type Sent = Partial<Parameters<typeof buildUserMessage>[0]>;
  interface Turn {
    readonly id: string;
    readonly messages: readonly PersistedChatMessage[];
    readonly launch?: {
      readonly automatic?: true;
      readonly manualResume?: true;
    };
  }
  let pipelineId = '';
  let chatsInCoreDaemon: jest.SpyInstance;

  const saved = (sent: Sent, id = 'golden-message'): PersistedChatMessage =>
    buildUserMessage(
      { userMessageId: id, text: 'Make a schedule', ...sent },
      NOW,
    );
  const turnOf = (sent: Sent, launch?: Turn['launch']): Turn => ({
    id: 'golden-message',
    messages: [saved(sent)],
    ...(launch && { launch }),
  });
  type SavedRecord = Pick<Sent, 'botModeOrigins'>;
  const oldRun = (
    id: string,
    withNotice: boolean,
    launch: NonNullable<Turn['launch']>,
    record: SavedRecord,
  ): Turn => {
    const message = saved({ initiationSource: 'automation', ...record }, id);
    const notice = buildAutomationInfoMessage(
      {
        automationName: 'Old schedule',
        initiationSource: 'automation',
      },
      id,
      [],
      NOW,
    );
    if (withNotice && !notice) throw new Error('Expected the start notice');
    return {
      id,
      messages: withNotice && notice ? [notice, message] : [message],
      launch,
    };
  };
  const resumeOfOldRun = (record: SavedRecord): Turn => {
    const { messages } = oldRun('golden-first', true, {}, record);
    const { text, autoResume } = buildTrustedAutoResume(
      { messages: [...messages], providerType: 'codex' },
      'usage_limit',
      NOW,
      'golden-first',
    );
    return {
      id: 'golden-message',
      messages: [...messages, saved({ text, autoResume })],
      launch: { automatic: true },
    };
  };
  const SCHEDULED: ReadonlyArray<
    readonly [string, (record: SavedRecord) => Turn]
  > = [
    [
      'an old scheduled message',
      (record) => oldRun('golden-message', true, { automatic: true }, record),
    ],
    ['the resume of an old scheduled message', resumeOfOldRun],
    [
      'an old scheduled message with its notice, started again',
      (record) =>
        oldRun('golden-message', true, { manualResume: true }, record),
    ],
    [
      'an old scheduled message with its notice, sent again',
      (record) => oldRun('golden-message', true, {}, record),
    ],
    [
      'an old scheduled message with only its ID, started again',
      (record) =>
        oldRun('automation-golden-run', false, { manualResume: true }, record),
    ],
  ];
  const fromAnotherAgent = (record: SavedRecord): Turn =>
    turnOf({
      agentSent: {
        sender: {
          kind: 'project',
          projectType: 'code',
          projectId: CHAT.projectId,
          taskId: CHAT.worktreeId,
          chatId: 'golden-sender',
        },
        chatTitle: 'Sender',
        projectLabel: 'Golden',
      },
      ...record,
    });
  const schedules = async (): Promise<ScheduledActivity[]> =>
    (await getAutomationsService().allActivities()).filter(
      ({ name }) => name === 'Golden daemon schedule',
    );
  const createSchedule = (): Record<string, unknown> => ({
    type: 'automation.create',
    input: {
      name: 'Golden daemon schedule',
      schedule: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'local' },
      action: {
        type: 'worktree_pipeline',
        target: { kind: 'global' },
        pipelineId,
        pipelineSource: 'user',
        pipelineName: 'Golden daemon workflow',
      },
      enabled: false,
    },
  });

  function startersOf({
    id,
    messages,
    launch,
  }: Turn): Pick<DaemonTurnAppToolPorts, 'startedByPerson' | 'turnStarter'> {
    const launches = new ChatTurnLaunchAttemptsView(undefined, 0);
    launches.put({
      attemptRef: 'golden-launch',
      admissionGeneration: 1,
      chatId: CHAT.chatId,
      messageId: id,
      eventNamespace: 'initial',
      state: 'admitted',
      ...launch,
    });
    const repository = {
      getState: () =>
        Promise.resolve({
          tabsFile: { tabs: [{ id: CHAT.chatId, title: 'Chat', messages }] },
        }),
      getTurnLaunchAttempts: () => Promise.resolve(launches.toLedger()),
    } as never;
    return {
      turnStarter: createDaemonTurnStarterReader(() => repository),
      startedByPerson: createDaemonTurnPersonReader(() => repository),
    };
  }

  async function madeIn(
    turn: Turn,
  ): Promise<NonNullable<ScheduledActivity['agentAuthor']>> {
    const { id } = turn;
    const { runAppToolForDaemonTurn } =
      await import('../../canopy-runtime/daemon-app-tools');
    const { executeCanopyInjectedTool } =
      await import('../../canopy-tools/core');
    const { signal } = new AbortController();
    const running = { cwd: world.worktreePath, messageId: id, signal };
    const notARunRead = (): never => {
      throw new Error('unexpected');
    };
    const app = { appName: 'Canopy', onRunReadError: notARunRead };
    const tools = createDaemonTurnAppTools(
      {
        ...app,
        ...startersOf(turn),
        custody: 'desktop',
        appConnected: () => true,
        appSetsBaseBranch: () => true,
        holdsScopedInput: () => Promise.resolve(false),
        runAppTool: (request, until) =>
          runAppToolForDaemonTurn(
            WorkerAgentAppToolRunRequestSchema.parse({
              kind: 'owner.appTool.run',
              ...request,
            }),
            until,
            {
              execute: executeCanopyInjectedTool,
              runEditorTool: () => Promise.reject(new Error('unexpected')),
              chatOrigins: () => Promise.resolve({ kind: 'set', origins: [] }),
              runningTurn: () => Promise.resolve(id),
              projectType: () => 'single-repo',
              readAuthority: () =>
                Promise.resolve({
                  approvalMode: 'full-access',
                  chatApprovalMode: 'full-access',
                  sessionApprovalRules: [],
                }),
              interfacePort: () =>
                Promise.resolve({
                  worktreeActionRuntime: (fields) =>
                    goldenWorktreeActionRuntime(world.worktreePath, fields),
                  broker: {
                    createApprovalSession: () => ({
                      setMode: (): void => undefined,
                      check: (): Promise<object> =>
                        Promise.resolve({ decision: 'allow' }),
                      evaluate: (): Promise<string> => Promise.resolve('allow'),
                      reevaluatePendingApprovals: (): Promise<void> =>
                        Promise.resolve(),
                      botModeToolRefusal: (): null => null,
                      dispose: (): void => undefined,
                    }),
                  } as never,
                }),
            },
          ),
      },
      createDaemonTurnRunReads(app, {
        serverName: 'canopy',
        dataRoot: world.worktreePath,
        dispatcher: notARunRead,
        caller: { clientInstanceId: 'golden', authorityId: 'golden' },
      }),
      {
        ...CHAT,
        cwdRootId: CHAT.projectId,
        active: () => true,
        turn: () => running,
        appToolGrants: {
          take: () => 'full-access',
          stillHolds: (approvedIn) => approvedIn === 'full-access',
        },
      },
    );
    const answer = await tools.execute(
      'dispatch_action',
      { action: createSchedule() },
      { toolUseId: 'golden-daemon-call' },
    );
    const [made, ...others] = await schedules();
    expect(others).toEqual([]);
    if (!made?.agentAuthor)
      throw new Error(`No schedule: ${JSON.stringify(answer)}`);
    return made.agentAuthor;
  }

  const runsIn = async ({
    botModeOrigins,
    starterRecorded,
  }: NonNullable<ScheduledActivity['agentAuthor']>): Promise<string[]> => {
    const { inApp, inCoreDaemon } = await runScheduleThroughService({
      author: {
        ...(botModeOrigins !== undefined && { botModeOrigins }),
        ...(starterRecorded && { starterRecorded }),
      },
    });
    return [
      ...inApp.map(() => 'the app'),
      ...inCoreDaemon.map(() => 'core-daemon'),
    ];
  };

  beforeEach(async () => {
    chatsInCoreDaemon = jest
      .spyOn(chatStateGate, 'isChatStateConstructionAdmitted')
      .mockReturnValue(false);
    const content = parsePipelineText(
      [
        'pipeline:',
        '  name: Golden daemon workflow',
        '  scope: global',
        '  on:',
        '    dispatch: {}',
        '  jobs:',
        '    run:',
        '      steps:',
        '        - run: echo scheduled',
        '',
      ].join('\n'),
    );
    const workflow = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: 'Golden daemon workflow',
      description: '',
      icon: '',
      content,
    })) as IPCResult<PipelineInfo>;
    pipelineId = workflow.data?.id ?? '';
    expect(pipelineId).not.toBe('');
  });

  afterEach(async () => {
    chatsInCoreDaemon.mockRestore();
    for (const { id } of await schedules())
      await getAutomationsService().delete({ id });
    if (getStoredPipeline(pipelineId).success) deleteStoredPipeline(pipelineId);
  });

  it("saves the proof in a turn a person's own message started, and core-daemon runs the schedule", async () => {
    const author = await madeIn(turnOf({ initiationSource: 'user' }));
    expect(author).toMatchObject({
      chat: CHAT,
      botModeOrigins: [],
      starterRecorded: true,
    });
    await expect(runsIn(author)).resolves.toEqual(['core-daemon']);
  });

  const NOT_A_PERSONS: ReadonlyArray<readonly [string, () => Turn]> = [
    [
      'a watcher with a checked, empty record',
      () => turnOf({ watcherFired: { kind: 'ci' }, botModeOrigins: [] }),
    ],
    [
      "another agent's message with an empty list nobody checked",
      () => fromAnotherAgent({ botModeOrigins: [] }),
    ],
    ...SCHEDULED.map(
      ([name, turn]) =>
        [
          `${name}, with an empty record`,
          () => turn({ botModeOrigins: [] }),
        ] as const,
    ),
  ];

  it.each(NOT_A_PERSONS)(
    'makes the schedule without proof in a turn started by %s, and the app runs it',
    async (_name, turn) => {
      const author = await madeIn(turn());
      expect(author).toMatchObject({ chat: CHAT, botModeOrigins: [] });
      expect(author).not.toHaveProperty('starterRecorded');
      await expect(runsIn(author)).resolves.toEqual(['the app']);
    },
  );

  it.each([
    ['nothing in the chat', { id: 'golden-message', messages: [] }],
    ['a watcher with no record', turnOf({ watcherFired: { kind: 'ci' } })],
    [
      'a watcher with an unreadable record',
      turnOf({ watcherFired: { kind: 'ci' }, botModeOrigins: 'floor' }),
    ],
    ["another agent's message with no record", fromAnotherAgent({})],
    ...SCHEDULED.map(([name, turn]) => [name, turn({})] as const),
    [
      'a delegate with no record',
      turnOf({
        initiationSource: 'automation',
        agentSent: {
          kind: 'managed_delegate',
          delegationId: 'delegation-1',
          title: 'Reviewer',
        },
      }),
    ],
    [
      'a Bot',
      turnOf({ watcherFired: { kind: 'ci' }, botModeOrigins: ['app_advisor'] }),
    ],
  ] as ReadonlyArray<readonly [string, Turn]>)(
    'still refuses the call, and makes no schedule, in a turn started by %s',
    async (_name, turn) => {
      await expect(
        startersOf(turn).startedByPerson(
          {
            workspaceId: CHAT.projectId,
            worktreeId: CHAT.worktreeId,
            chatId: CHAT.chatId,
          },
          turn.id,
        ),
      ).resolves.toBe(false);
      await expect(madeIn(turn)).rejects.toThrow(
        DAEMON_APP_TOOL_STARTER_REFUSED,
      );
      await expect(schedules()).resolves.toEqual([]);
    },
  );

  it("doesn't carry the proof past the call core-daemon vouched for", async () => {
    await madeIn(turnOf({ initiationSource: 'user' }));
    for (const { id } of await schedules())
      await getAutomationsService().delete({ id });
    await dispatchAgentAction(
      createSchedule(),
      goldenWorktreeActionRuntime(world.worktreePath, { chatId: CHAT.chatId }),
    );
    const [made] = await schedules();
    expect(made?.agentAuthor?.chat).toEqual(CHAT);
    expect(made?.agentAuthor).not.toHaveProperty('starterRecorded');
  });
});

registerRunLimitSuite(() => world);

describe('browser steps (CAN-11164)', () => {
  const SITE = 'https://example.com';
  const REFUSED = 'approval_required';
  const PASSED_EVERY_CHECK = 'target_not_ready';
  const ACTIONS = ['browser-actions', 'run-pipeline'];
  const addedFolders: string[] = [];
  const savedIds: string[] = [];

  beforeAll(() => {
    for (const name of ACTIONS) {
      const folder = join(getBundledActionsDir(), name);
      if (existsSync(folder)) continue;
      cpSync(
        resolve(
          __dirname,
          '../../../../../../packages/desktop-shared/resources/actions',
          name,
        ),
        folder,
        { recursive: true },
      );
      addedFolders.push(folder);
    }
  });

  afterEach(async () => {
    for (const id of savedIds.splice(0))
      await invokeIpc(PIPELINE_CHANNELS.DELETE, id);
  });

  afterAll(() => {
    for (const folder of addedFolders)
      rmSync(folder, { recursive: true, force: true });
  });

  const workflow = (name: string, step: Record<string, unknown>): Pipeline =>
    parsePipelineText(
      JSON.stringify({
        name,
        on: { dispatch: {}, workflow: {} },
        jobs: { post: { steps: [{ id: 'step', ...step }] } },
      }),
    );
  const browserWorkflow = (page = '/', site = SITE): Pipeline =>
    workflow('Golden browser step', {
      uses: 'builtin/browser-actions',
      with: {
        sites: SITE,
        actions: JSON.stringify([
          { type: 'browser.open', url: `${site}${page}` },
        ]),
      },
    });

  async function save(
    content: Pipeline,
    id?: string,
    agentSaveRequestId?: string,
  ): Promise<string> {
    const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      ...(agentSaveRequestId !== undefined && {
        agentRequestedSave: true,
        agentSaveRequestId,
      }),
      ...(id === undefined
        ? {}
        : {
            id,
            expectedRevision:
              getStoredPipelineBySource('user', id).data?.info.revision ?? 0,
          }),
      name: content.name,
      description: '',
      icon: '',
      content,
    })) as IPCResult<PipelineInfo>;
    if (!saved.success || !saved.data)
      throw new Error(saved.error ?? 'The workflow was not saved');
    if (id === undefined) savedIds.push(saved.data.id);
    return saved.data.id;
  }

  async function agentsAskToSave(
    asks: readonly {
      readonly remote: boolean;
      readonly content: Pipeline;
      readonly id?: string;
    }[],
  ): Promise<string[]> {
    const { InterfaceToolRegistry } =
      await import('@canopy/core-runtime/node/client');
    const { getSessionInterfaceToolRegistry, setSessionInterfaceToolRegistry } =
      await import('@canopy/desktop-shared/node/agent/interface-tool-binding');
    const chat = {
      projectId: GOLDEN_WORKSPACE_ID,
      worktreeId: GOLDEN_WORKTREE_ID,
      chatId: 'golden-saving-chat',
    };
    const registry = new InterfaceToolRegistry();
    const invoke = jest.spyOn(registry, 'invoke');
    const previous = getSessionInterfaceToolRegistry();
    setSessionInterfaceToolRegistry(registry);
    const waiting: {
      readonly callId: string;
      readonly answer: () => void;
      readonly asked: Promise<unknown>;
    }[] = [];
    try {
      for (const { remote } of asks) {
        recordTerminalInput(chat, remote);
        waiting.push(
          await new Promise((delivered) => {
            invoke.mockImplementationOnce(
              ({ callId = 'none' }) =>
                new Promise((resolve) => {
                  delivered({
                    callId,
                    answer: () =>
                      resolve({
                        ok: true,
                        reply: { requestId: callId, ok: true },
                        servedBy: { leaseId: 'main-window', surface: 'main' },
                      }),
                    asked,
                  });
                }),
            );
            const asked = presentAppAdvisorAction({
              action: { type: 'pipeline.save' },
              destination: chat,
              boundTools: ['ui.app_advisor.present'],
            });
          }),
        );
      }
      const saved: string[] = [];
      for (const [index, { callId, answer, asked }] of waiting.entries()) {
        const ask = asks[index];
        if (ask) saved.push(await save(ask.content, ask.id, callId));
        answer();
        await asked;
      }
      return saved;
    } finally {
      forgetTerminalInput(chat);
      setSessionInterfaceToolRegistry(previous);
    }
  }

  async function agentAsksToSave(
    remote: boolean,
    content: Pipeline,
    id?: string,
  ): Promise<string> {
    const [saved] = await agentsAskToSave([
      { remote, content, ...(id !== undefined && { id }) },
    ]);
    if (saved === undefined) throw new Error('The editor was not asked');
    return saved;
  }

  async function install(content: Pipeline): Promise<string> {
    const id = await save(content);
    await markUserPipelineInstalledCopy(id);
    return id;
  }

  async function approveAsShown(id: string): Promise<void> {
    const listed = (await invokeIpc(PIPELINE_CHANNELS.LIST)) as IPCResult<
      PipelineInfo[]
    >;
    const shown = listed.data?.find((row) => row.id === id)?.workflowPage
      ?.browserStepApproval;
    expect(shown).toMatchObject({ approved: false, sites: [SITE] });
    expect(
      await invokeIpc(PIPELINE_CHANNELS.APPROVE_BROWSER_STEPS, {
        pipelineId: id,
        revision: shown?.revision,
        contentDigest: shown?.contentDigest,
        packageDigest: shown?.packageDigest,
      }),
    ).toEqual({ success: true });
  }

  async function endedRun(started: unknown): Promise<ExecutionState> {
    const id = /"(?:executionId|id)":"([^"]+)"/.exec(
      JSON.stringify(started),
    )?.[1];
    if (id === undefined) throw new Error(JSON.stringify(started));
    const { executionsDir } = createElectronExecutionRuntime();
    const run = await waitForExecution(executionsDir, id);
    const child = run.jobs.post?.steps.step?.child_execution_id;
    return child === undefined ? run : waitForExecution(executionsDir, child);
  }

  const reasonOf = (run: ExecutionState): unknown =>
    run.jobs.post?.steps.step?.outputs?.failure_reason;

  const outcomeOf = async (started: unknown): Promise<unknown> =>
    reasonOf(await endedRun(started));

  async function start(
    pipeline: Pipeline,
    options: Pick<ExecutePipelineRequestOptions, 'pipelineId'> &
      Partial<ExecutePipelineRequestOptions>,
    initiator: PipelineExecutionInitiator = { kind: 'user' },
  ): Promise<ExecutionState> {
    const { startPipelineExecutionFromMain } =
      await import('../../pipelines/pipeline-handlers');
    return endedRun(
      await startPipelineExecutionFromMain({
        pipeline,
        options: {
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
          initiator,
          ...options,
        },
        getWindow: () => null,
      }),
    );
  }

  function runOf(
    id: string,
    initiator?: PipelineExecutionInitiator,
  ): Promise<ExecutionState> {
    const { content } = getStoredPipelineBySource('user', id).data ?? {};
    if (content === undefined) throw new Error('The workflow is not stored');
    return start(content, { pipelineId: id }, initiator);
  }

  const runs = async (
    id: string,
    initiator?: PipelineExecutionInitiator,
  ): Promise<unknown> => reasonOf(await runOf(id, initiator));

  async function retry({ id }: Pick<ExecutionState, 'id'>): Promise<unknown> {
    const { retryPipelineExecutionFromMain } =
      await import('../../pipelines/pipeline-handlers');
    const { hasActiveExecution } =
      await import('../../pipelines/pipeline-execution-registry');
    while (hasActiveExecution(id))
      await new Promise((resolve) => setTimeout(resolve, 20));
    const retried = await retryPipelineExecutionFromMain({
      executionId: id,
      getWindow: () => null,
    });
    if (!retried.success) throw new Error(retried.error);
    return outcomeOf(retried);
  }

  it('refuses a run an agent started in a turn from another computer', async () => {
    const chat = {
      projectId: GOLDEN_WORKSPACE_ID,
      worktreeId: GOLDEN_WORKTREE_ID,
      chatId: 'golden-remote-chat',
    };
    const id = await save(browserWorkflow());
    recordTerminalInput(chat, true);
    try {
      expect(
        await outcomeOf(
          await dispatchAgentAction(
            { type: 'pipeline.run', pipelineId: id },
            goldenWorktreeActionRuntime(world.worktreePath, {
              chatId: chat.chatId,
            }),
          ),
        ),
      ).toBe(REFUSED);
    } finally {
      forgetTerminalInput(chat);
    }
  });

  it("keeps refusing another computer's change until the person saves", async () => {
    const chat = {
      projectId: GOLDEN_WORKSPACE_ID,
      worktreeId: GOLDEN_WORKTREE_ID,
      chatId: 'golden-remote-chat',
    };
    const id = await save(browserWorkflow());
    recordTerminalInput(chat, true);
    try {
      await dispatchAgentAction(
        {
          type: 'pipeline.update',
          pipelineId: id,
          rawYaml: JSON.stringify(browserWorkflow('/remote')),
        },
        goldenWorktreeActionRuntime(world.worktreePath, {
          chatId: chat.chatId,
        }),
      );
    } finally {
      forgetTerminalInput(chat);
    }
    expect(await runs(id)).toBe(REFUSED);
    await agentAsksToSave(false, browserWorkflow('/typed'), id);
    expect(await runs(id)).toBe(REFUSED);
    await save(browserWorkflow('/person'), id);
    expect(await runs(id)).toBe(PASSED_EVERY_CHECK);
  });

  it('refuses a workflow saved at the request of an agent used from another computer', async () => {
    const id = await save(browserWorkflow());
    await agentAsksToSave(false, browserWorkflow('/local'), id);
    expect(await runs(id)).toBe(PASSED_EVERY_CHECK);
    await agentAsksToSave(true, browserWorkflow('/remote'), id);
    expect(await runs(id)).toBe(REFUSED);
    await save(browserWorkflow('/person'), id);
    expect(await runs(id)).toBe(PASSED_EVERY_CHECK);
    expect(await runs(await agentAsksToSave(false, browserWorkflow()))).toBe(
      PASSED_EVERY_CHECK,
    );
    expect(await runs(await agentAsksToSave(true, browserWorkflow()))).toBe(
      REFUSED,
    );
  });

  it('keeps overlapping save requests from agents apart', async () => {
    const id = await save(browserWorkflow());
    await agentsAskToSave([
      { remote: true, content: browserWorkflow('/first'), id },
      { remote: true, content: browserWorkflow('/second'), id },
    ]);
    expect(await runs(id)).toBe(REFUSED);
    const [local = '', remote = ''] = await agentsAskToSave([
      { remote: false, content: browserWorkflow() },
      { remote: true, content: browserWorkflow() },
    ]);
    expect(await runs(local)).toBe(PASSED_EVERY_CHECK);
    expect(await runs(remote)).toBe(REFUSED);
  });

  it('stores nothing when it no longer knows which agent asked', async () => {
    const id = await agentAsksToSave(true, browserWorkflow());
    await expect(save(browserWorkflow('/lost'), id, 'lost')).rejects.toThrow(
      'nothing was saved',
    );
    expect(await runs(id)).toBe(REFUSED);
  });

  it.each<[string, PipelineExecutionInitiator]>([
    ['an assistant with no known chat', { kind: 'app_advisor' }],
    [
      'a webhook',
      {
        kind: 'webhook',
        bindingId: 'golden-binding',
        runId: 'golden-delivery',
      },
    ],
  ])('refuses a run started by %s', async (_, initiator) => {
    const id = await save(browserWorkflow());
    expect(await runs(id)).toBe(PASSED_EVERY_CHECK);
    expect(await runs(id, initiator)).toBe(REFUSED);
  });

  it('runs for a webhook only as its binding was reviewed, also in a workflow it calls (CAN-11165)', async () => {
    const { getFeatureFlagService } =
      await import('../../feature-flags/service');
    const { reviewedWebhookBrowserUse, serveDesktopWorkflowWebhookCall } =
      await import('../../workflow-webhooks/desktop-workflow-webhooks');
    const flags = jest
      .spyOn(getFeatureFlagService(), 'isEnabled')
      .mockReturnValue(true);
    getAutomationsService().configure({
      getMainWindow: () => null,
      ensureAppAdvisorWindow: jest.fn(),
      sendAppAdvisorWindowCommand: jest.fn(),
    });
    const call = (channel: string, argument: object): Promise<unknown> =>
      serveDesktopWorkflowWebhookCall(`workflow-webhooks:${channel}`, {
        schemaVersion: 1,
        ...argument,
      });
    const bind = async (
      wanted: string,
    ): Promise<{
      readonly sites: readonly string[] | undefined;
      readonly send: () => Promise<unknown>;
      readonly status: () => Promise<unknown>;
    }> => {
      const { workflows } = workflowWebhookCatalogResultSchema.parse(
        await call('catalog', {}),
      );
      const shown = workflows.find(({ ref }) =>
        [ref.pipelineId, 'fileName' in ref && ref.fileName].includes(wanted),
      );
      const bindingId = randomUUID();
      let runId = '';
      const published = workflowWebhookPublishResultSchema.parse(
        await call('publish', {
          bindingId,
          publicationKey: randomUUID(),
          definitionRevision: shown?.definitionRevision,
          config: {
            name: 'Golden webhook',
            workflow: shown?.ref,
            destination: {
              kind: 'task',
              projectId: GOLDEN_WORKSPACE_ID,
              taskId: GOLDEN_WORKTREE_ID,
            },
            inputs: { exposed: [], fixed: {} },
            outputs: {},
            queue: { busy: 'queue', offline: 'refuse', deadlineMs: 60_000 },
          },
          retainedFixed: [],
        }),
      );
      if (!published.ok) throw new Error(published.message);
      return {
        sites: shown?.browserSites,
        send: () => {
          runId = randomUUID();
          return call('start', {
            bindingId,
            revision: published.revision,
            runId,
            inputs: {},
            bindingName: 'Golden webhook',
          });
        },
        status: () => call('status', { bindingId, runId }),
      };
    };
    const file = 'golden-webhook-browser.yaml';
    const copies = [world.sourceRepo, world.worktreePath].map((root) =>
      join(root, '.canopy', 'pipelines', file),
    );
    const inRepository = (page: string): void => {
      for (const copy of copies)
        writeFileSync(copy, JSON.stringify(browserWorkflow(page)));
    };
    try {
      inRepository('/');
      const repository = await bind(file);
      expect(repository.sites).toEqual([SITE]);
      expect(await outcomeOf(await repository.send())).toBe(PASSED_EVERY_CHECK);
      inRepository('/other');
      expect(await repository.send()).toMatchObject({
        ok: false,
        reason: 'binding_needs_review',
      });

      const called = await save(browserWorkflow());
      const caller = await save(
        workflow('Golden browser caller', {
          uses: 'builtin/run-pipeline',
          with: { pipeline: called },
        }),
      );
      const hidden = await save(
        workflow('Golden hidden browser caller', {
          uses: 'builtin/run-pipeline',
          with: { pipeline_yaml: JSON.stringify(browserWorkflow()) },
        }),
      );
      const [direct, nested, unseen] = [
        await bind(called),
        await bind(caller),
        await bind(hidden),
      ];
      expect([direct.sites, nested.sites, unseen.sites]).toEqual([
        [SITE],
        [SITE],
        undefined,
      ]);
      const run = await endedRun(await direct.send());
      expect(reasonOf(run)).toBe(PASSED_EVERY_CHECK);
      const child = await endedRun(await nested.send());
      expect(reasonOf(child)).toBe(PASSED_EVERY_CHECK);
      expect(await nested.status()).not.toHaveProperty('failureReason');
      const step = child.jobs.post?.steps.step;
      if (step === undefined) throw new Error('The browser step did not run');
      await saveExecutionState(
        {
          ...child,
          jobs: {
            ...child.jobs,
            post: {
              ...child.jobs.post,
              steps: {
                step: {
                  ...step,
                  outputs: { ...step.outputs, failure_reason: 'needs_sign_in' },
                },
              },
            },
          },
        },
        createElectronExecutionRuntime().executionsDir,
      );
      expect(await nested.status()).toMatchObject({
        execution: 'failure',
        failureReason: 'needs_sign_in',
      });
      const parent = { id: child.parent_execution_id ?? '' };
      expect(await retry(parent)).toBe(PASSED_EVERY_CHECK);
      expect(await outcomeOf(await unseen.send())).toBe(REFUSED);

      await save(browserWorkflow('/other'), called);
      expect(await reviewedWebhookBrowserUse(run.id)).toBeNull();
      expect(await retry(run)).toBe(REFUSED);
      expect(await retry(parent)).toBe(REFUSED);
      for (const { send } of [direct, nested])
        expect(await send()).toMatchObject({
          ok: false,
          reason: 'binding_needs_review',
        });
    } finally {
      flags.mockRestore();
      for (const copy of copies) rmSync(copy, { force: true });
    }
  });

  it('runs an installed workflow only at the version the person approved', async () => {
    const id = await install(browserWorkflow());
    expect(await runs(id)).toBe(REFUSED);
    await approveAsShown(id);
    expect(await runs(id)).toBe(PASSED_EVERY_CHECK);
    await save(browserWorkflow('/other'), id);
    expect(await runs(id)).toBe(REFUSED);
  });

  it('asks again when a workflow the approved one calls changes', async () => {
    const called = await save(browserWorkflow());
    const id = await install(
      workflow('Golden browser caller', {
        uses: 'builtin/run-pipeline',
        with: { pipeline: called },
      }),
    );
    await approveAsShown(id);
    expect(await runs(id)).toBe(PASSED_EVERY_CHECK);
    await save(browserWorkflow('/other'), called);
    expect(await runs(id)).toBe(REFUSED);
  });

  it("doesn't retry a version the person has since replaced", async () => {
    const id = await save(browserWorkflow('/before'));
    const old = await runOf(id);
    expect(reasonOf(old)).toBe(PASSED_EVERY_CHECK);
    expect(await retry(old)).toBe(PASSED_EVERY_CHECK);
    await save(browserWorkflow('/after'), id);
    expect(await retry(old)).toBe(REFUSED);
    expect(await runs(id)).toBe(PASSED_EVERY_CHECK);
  });

  it.each<[string, () => PipelinePreferenceLocator]>([
    [
      'a workflow that comes with the app',
      (): PipelinePreferenceLocator => ({
        type: 'stored',
        source: 'bundled',
        value: 'golden-unsaved',
      }),
    ],
    [
      'a repository file',
      (): PipelinePreferenceLocator => ({
        type: 'file',
        value: join(
          world.worktreePath,
          '.canopy',
          'pipelines',
          GOLDEN_PROJECT_PIPELINE_FILE,
        ),
      }),
    ],
  ])('refuses content sent as %s', async (_, locator) => {
    const sent = await start(browserWorkflow(), {
      pipelineId: 'golden-unsaved',
      pipelinePreferenceLocator: locator(),
    });
    expect(reasonOf(sent)).toBe(REFUSED);
  });

  it('refuses content sent as a saved workflow it differs from', async () => {
    const value = await save(browserWorkflow());
    const sent = await start(browserWorkflow('/other'), {
      pipelineId: 'golden-unsaved',
      pipelinePreferenceLocator: { type: 'stored', source: 'user', value },
    });
    expect(reasonOf(sent)).toBe(REFUSED);
  });

  it("refuses an address outside the step's sites", async () => {
    const id = await save(browserWorkflow('/', 'https://example.org'));
    expect(await runs(id)).toBe('navigation_blocked');
  });

  it('never sends a click again when its outcome is unknown', async () => {
    const run = await runOf(await save(browserWorkflow()));
    expect(await retry(run)).toBe(PASSED_EVERY_CHECK);
    const { executionsDir } = createElectronExecutionRuntime();
    await appendBrowserStepJournal(
      await browserStepHistoryDir(join(executionsDir, run.id, 'host', 'step'), {
        executionId: run.id,
        jobId: 'post',
        stepId: 'step',
        iteration: 1,
        attempt: 1,
        idempotencyKey: 'golden',
      }),
      { event: 'begin', action: 1, type: 'browser.click' },
    );
    expect(await retry(run)).toBe('outcome_unknown');
  });
});

registerChatResumeContinuesRunSuite(() => world);
