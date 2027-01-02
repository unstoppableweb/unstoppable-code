import type * as PackageInstallDaemonRouteHelper from '../helpers/package-install-daemon-route';
import type * as InvocableInventoryDaemonHelper from '../helpers/invocable-inventory-daemon';
import type * as PackageAnalysisDaemonHelper from '../helpers/package-analysis-daemon';
import type * as ArchiveReadModule from '@canopy/core-runtime/node/automation/run-list';
import type * as ArchiveProtocol from '@canopy/protocol/canopy-core';
import type * as ArchivePaths from '../../lib/paths';
import type * as EditorRuntime from '../../pipeline-editor/runtime';
import { CanopyOperationError } from '@canopy/core-runtime';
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
import { dirname, join, resolve } from 'node:path';
import { saveUserPipeline } from '../../canopy-runtime/pipeline-definition-dispatch';
import { randomUUID } from 'node:crypto';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { RETIRED_CODE_REVIEW_CHAT_MESSAGE } from '@canopy/protocol/retired-chat-scopes';
import { saveOwnedChatPipeline } from '../../automations/chat-automation-conversion';
import { workflowAuthorForAgentChat } from '../../lib/workflow-provenance-author';
import { scheduleRunBotRecord } from '../../automations/automation-send';
import { workflowProvenanceEvent } from '@canopy/protocol/pipelines';
import * as pipelineMetadata from '../../pipelines/pipeline-local-metadata-store';
import {
  CONVERSION_SCHEDULE_AUTHOR,
  DESKTOP_SCHEDULE_AUTHOR,
} from '../../automations/schedule-provenance';
import {
  createAutomationFromForm,
  updateAutomationFromForm,
} from '../../automations/chat-automation-save';
import { runsSchedulesOwnMessage } from '../../automations/schedule-own-workflow';
import {
  AGENT_AUTOMATION_FULL_ACCESS_POLICY_ERROR,
  AGENT_AUTOMATION_SHARED_WORKFLOW_DELETE_POLICY_ERROR,
  agentWorkflowRestrictionError,
} from '@canopy/desktop-shared/lib/agent-automation-policy';
import { buildUserMessage } from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import { ChatTurnLaunchAttemptsView } from '@canopy/core-runtime/node/chat/storage/chat-turn-launch-attempts';
import { resolveActionRuntime } from '@canopy/execution-engine/node/pipelines/action-resolver';
import { getBundledActionsDir } from '@canopy/execution-engine/node/pipelines/config-paths';
import {
  BUNDLED_ACTION_NAMES,
  unmatchedBuiltinActionMessage,
} from '@canopy/pipeline-interop/builtin-action-name';
import { WorkerAgentAppToolRunRequestSchema } from '@canopy/protocol/canopy-core';
import {
  createDaemonTurnAppTools,
  createDaemonTurnRunReads,
  DAEMON_APP_TOOL_STARTER_REFUSED,
} from '../../../../../core-daemon/src/canopy-turn-interface-tools';
import {
  createDaemonTurnPersonReader,
  createDaemonTurnStarterReader,
  type TurnInputRepository,
} from '../../../../../core-daemon/src/chat-turn-starter';
import { runScheduleThroughService } from '../../automations/__tests__/scheduled-run-through-service';
import { registerChatResumeContinuesRunSuite } from '../../automations/__tests__/chat-resume-continues-run-suite';
import { registerRunLimitSuite } from '../../automations/__tests__/run-limit-suite';
import { buildTrustedAutoResume } from '../../lib/trusted-auto-resume';
import { resolveAction } from '../../pipelines/action-resolver';
import { createElectronExecutionRuntime } from '../../pipelines/execution-runtime';
import { buildAutomationInfoMessage } from '../../services/automation-info-message';
import type { runningAutomationQueueTurn } from '../../agent-actions/desktop-environment-port';
import * as chatStateGate from '../../services/chat-state-construction-gate';
import {
  forgetTerminalInput,
  recordTerminalInput,
} from '../../remote-control/host/terminal-input-origin';
import { waitForExecution } from './executions';
import { browserStepHistoryDir } from '../../pipelines/browser-step-history';
import { appendBrowserStepJournal } from '../../pipelines/browser-step-journal';
import { app } from 'electron';
import type * as BridgeWindow from '../../remote-control/host/bridge-window';
import type * as CoreRuntimeStorage from '@canopy/core-runtime/storage';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import type * as HostingModule from '@canopy/core-runtime/node/agent/hosting';
import {
  type IPCResult,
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
import { expectDaemonPipelineHostSteps } from '../../pipelines/daemon-pipeline-owner';
import { PipelineOwnerChildren } from '../../pipelines/pipeline-owner-children';
import { getBotRegistryStore } from '../../bots/store-runtime';
import { refusesNativeChatDispatch } from '../../automations/native-chat-dispatch';
import {
  REVIEW_HOLD_ACTION_MESSAGE,
  REVIEW_HOLD_CHANGED_MESSAGE,
  REVIEW_HOLD_REVIEW_FIRST_MESSAGE,
  REVIEW_HOLD_RUN_MESSAGE,
  REVIEW_HOLD_TURN_ON_MESSAGE,
} from '@canopy/core-runtime/node/bots/share/review-hold';
import type * as BotsGate from '../../bots/gate';
import type * as PromptBridge from '../../approvals/prompt-bridge';
import { presentAppAdvisorAction } from '../../app-advisor/presentation-tools';
import { getStoredPipelineBySource } from '../../pipelines/pipeline-service';
import { upsertCapabilityPackageInstall } from '../helpers/package-install-writer';
import { createDaemonChatTurnApprovalSession } from '../../../../../core-daemon/src/agent-claude-turn-approvals';
import { daemonTurnApprovalPolicy } from '../../../../../core-daemon/src/agent-turn-approval-policy';
import { approvalCheckForClaudeTool } from '@canopy/desktop-shared/node/approvals/tool-checks';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '@canopy/execution-engine/lib/canopy-injected-tools';
import {
  APPROVAL_MODES,
  type ApprovalMode,
} from '@canopy/protocol/approval-policy';
import {
  workflowWebhookCatalogResultSchema,
  workflowWebhookPublishResultSchema,
} from '@canopy/protocol/workflow-webhooks';
import { saveExecutionState } from '@canopy/execution-engine/node/pipelines/executor/execution-state';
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
import type * as AutomationDaemon from '../helpers/automation-daemon';
import type * as DesktopRouteMock from '../../pipelines/__tests__/fixtures/daemon-store-desktop-route-mock';
import {
  daemonDefinitionStore,
  setUpDaemonStoreDefinitionRoute,
  type DaemonStoreDefinitionRoute,
} from '../../pipelines/__tests__/fixtures/daemon-store-definition-route';
import { DEFAULT_BOT_MODE_GATE_DEPS } from '../../app-advisor/bot-mode-gate';
import { botsBehindRun } from '../../pipelines/run-bots';
import { holdStatedDaemonTurn } from '../../approvals/stated-daemon-turns';

jest.mock('../../lib/daemon-pipeline-package-route', () =>
  jest
    .requireActual<typeof PackageInstallDaemonRouteHelper>(
      '../helpers/package-install-daemon-route',
    )
    .packageInstallRouteInProcess(),
);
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
jest.mock('../../lib/daemon-watcher-store-route', () =>
  jest.requireActual<object>('../helpers/watcher-daemon'),
);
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
jest.mock('../../lib/daemon-automation-store-route', () =>
  jest.requireActual<typeof AutomationDaemon>('../helpers/automation-daemon'),
);
jest.mock('../../automations/daemon-automation-manage-route', () =>
  jest.requireActual<typeof AutomationDaemon>('../helpers/automation-daemon'),
);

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

const mockRegisterIpcHandler = (
  channel: string,
  handler: GoldenIpcHandler,
): void => registerGoldenIpcHandler(channel, handler);
const mockForkUtilityProcess = (): unknown => forkGoldenUtilityProcess();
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

const mockCards: string[] = [];
jest.mock('../../approvals/prompt-bridge', () => ({
  ...jest.requireActual<typeof PromptBridge>('../../approvals/prompt-bridge'),
  requestApprovalDecision: (options: {
    event: { title: string };
  }): Promise<object> => {
    mockCards.push(options.event.title);
    return Promise.resolve({
      kind: 'decision',
      by: 'client',
      decision: { behavior: 'deny', scope: 'once' },
    });
  },
}));

jest.setTimeout(120_000);

const cron = (expression = '0 9 * * 1-5') =>
  ({ kind: 'cron', expression, timezone: 'local' }) as const;
const runs = (pipelineId: string, inputs = { topic: 'news' }) =>
  ({
    type: 'worktree_pipeline',
    target: { kind: 'global' },
    pipelineId,
    pipelineSource: 'user',
    pipelineName: 'Golden workflow page',
    inputs,
  }) as const;
const scheduleOf = (pipelineId: string, enabled = false) =>
  ({
    name: 'Golden schedule',
    schedule: cron(),
    action: runs(pipelineId),
    enabled,
    executionContext: 'personal',
  }) as const;
const authorIn = (
  chatId: string,
  projectId: string,
  worktreeId: string,
): {
  chat: { projectId: string; worktreeId: string; chatId: string };
  recordedAt: string;
} => ({
  chat: { projectId, worktreeId, chatId },
  recordedAt: '2026-11-09T00:00:00.000Z',
});
const agentAuthor = authorIn('golden-chat', 'golden-agent', 'golden-worktree');

const workflowYaml = (on: string, ...steps: string[]): string =>
  [
    'pipeline:',
    '  name: Golden workflow page',
    '  scope: global',
    `  on: ${on}`,
    '  jobs:',
    '    run:',
    '      steps:',
    ...(steps.length > 0 ? steps : ['- run: echo scheduled']).map(
      (step) => `        ${step}`,
    ),
    '',
  ].join('\n');
const TOPIC = '{ inputs: { topic: { type: string } } }';
const MANUAL = workflowYaml(`{ dispatch: ${TOPIC} }`);
const BOTH = workflowYaml(`{ dispatch: ${TOPIC}, workflow: ${TOPIC} }`);
const WORKFLOW_ONLY = workflowYaml(
  '{ workflow: { inputs: { topic: { type: string, required: true } } } }',
);

let world: GoldenWorld;

const deleteStoredPipeline = (id: string): void => {
  daemonDefinitionStore().deleteStoredPipeline(id);
};
let definitions: DaemonStoreDefinitionRoute;
let runtime: DesktopCanopyDispatcher;
let userData: jest.SpiedFunction<typeof app.getPath>;
const savedPipelines: string[] = [];

beforeAll(async () => {
  world = await createPipelineGoldenWorld();
  userData = jest.spyOn(app, 'getPath').mockReturnValue(world.root);
  definitions = setUpDaemonStoreDefinitionRoute();
  runtime = createDesktopRuntime();
  setDesktopCanopyRuntime(runtime);
  const { registerPipelineHandlers } =
    await import('../../pipelines/pipeline-handlers');
  registerPipelineHandlers();
  const { registerAutomationsHandlers } = await import('../../ipc/automations');
  const noWindow = (): Promise<never> => Promise.reject(new Error('No window'));
  registerAutomationsHandlers({
    getMainWindow: () => null,
    getAppAdvisorWindow: () => null,
    openAppAdvisorWindow: noWindow,
    ensureAppAdvisorWindow: noWindow,
    sendAppAdvisorWindowCommand: () => undefined,
  });
});
beforeEach(keepPipelineStartsInProcess);
function withFixtureQueue(): void {
  let turn: jest.SpiedFunction<typeof runningAutomationQueueTurn>;
  beforeEach(async () => {
    const environment =
      await import('../../agent-actions/desktop-environment-port');
    const { getChatQueueService } =
      await import('../../services/chat-queue-service');
    turn = jest
      .spyOn(environment, 'runningAutomationQueueTurn')
      .mockImplementation((target) =>
        Promise.resolve(getChatQueueService().runningAutomationTurn(target)),
      );
  });
  afterEach(() => turn.mockRestore());
}
afterEach(async () => {
  for (const { id } of await activities())
    await invokeIpc(IPC_CHANNELS.automationsDelete, { id });
  for (const id of savedPipelines.splice(0))
    if (getStoredPipeline(id).success)
      daemonDefinitionStore().deleteStoredPipeline(id);
});
afterAll(async () => {
  setDesktopCanopyRuntime(null);
  await runtime.shutdown();
  await definitions.tearDown();
  userData.mockRestore();
  await world.dispose();
});

const activities = (): Promise<ScheduledActivity[]> =>
  getAutomationsService().allActivities();
const activity = async (id: string): Promise<ScheduledActivity> => {
  const found = (await activities()).find((entry) => entry.id === id);
  if (!found) throw new Error('No such schedule');
  return found;
};
const add = async (
  ...args: Parameters<ReturnType<typeof getAutomationsService>['create']>
): Promise<string> => {
  const created = await getAutomationsService().create(...args);
  if (!created.ok || !created.activity)
    throw new Error(JSON.stringify(created));
  return created.activity.id;
};
const metadata = (
  value: string,
): ReturnType<typeof readPipelineLocalMetadata> =>
  readPipelineLocalMetadata({ type: 'stored', source: 'user', value });
const revision = (id: string): number =>
  getStoredPipelineBySource('user', id).data?.info.revision ?? 0;
const digest = (id: string): string =>
  nativeGrantContentHash(getStoredPipelineBySource('user', id).data?.content);
const save = async (
  yaml: string,
  id?: string,
  confirmAgentSchedulesStop?: string[],
): Promise<string> => {
  const content = parsePipelineText(yaml);
  const saved = partial<IPCResult<PipelineInfo>>(
    await invokeIpc(PIPELINE_CHANNELS.SAVE, {
      name: content.name,
      description: '',
      icon: '',
      content,
      ...(id && { id, expectedRevision: revision(id) }),
      ...(confirmAgentSchedulesStop && { confirmAgentSchedulesStop }),
    }),
  );
  if (!saved.success || !saved.data) throw new Error(JSON.stringify(saved));
  if (!id) savedPipelines.push(saved.data.id);
  return saved.data.id;
};
interface AgentAnswer {
  ok?: boolean;
  error?: { code?: string; message?: string };
  result?: {
    yamlDefinition?: string;
    schedulesApprovalRequired?: boolean;
    message?: string;
    activity?: { id?: string; action?: unknown };
  };
}
const agent = async (
  action: Record<string, unknown>,
  chat = goldenWorktreeActionRuntime(world.worktreePath),
): Promise<AgentAnswer> => {
  const { result } = partial<{ result?: AgentAnswer }>(
    await dispatchAgentAction(action, chat),
  );
  return result ?? {};
};
const agentSaves = async (
  pipelineId: string,
  change: Record<string, unknown>,
): Promise<string> => {
  const answer = await agent({
    type: 'pipeline.update',
    pipelineId,
    ...change,
  });
  return answer.ok ? 'saved' : (answer.error?.message ?? 'refused');
};
const agentWrote = (id: string, author = agentAuthor): void => {
  expect(
    setUserPipelineAgentAuthorIfCurrent(id, author, { revision: revision(id) }),
  ).toBe('written');
};
function partial<T>(parts: unknown): T;
function partial(parts: unknown): unknown {
  return parts;
}
const answered = (response: unknown): unknown => {
  const { ok, error } = partial<{ ok?: boolean; error?: unknown }>(response);
  return ok ? 'ok' : error;
};
const personCreates = async (input: unknown): Promise<unknown> =>
  answered(await invokeIpc(IPC_CHANNELS.automationsCreate, input));
const personUpdates = async (change: unknown): Promise<unknown> =>
  answered(await invokeIpc(IPC_CHANNELS.automationsUpdate, change));
const remoteUpdates = async (change: unknown): Promise<unknown> =>
  answered(
    await invokeIpcFromSender(
      REMOTE_CONTROL_SENDER,
      IPC_CHANNELS.automationsUpdate,
      change,
    ),
  );
const approve = (
  pipelineId: string,
  shown: object,
  takeOverSchedules?: boolean,
): Promise<unknown> =>
  invokeIpc(PIPELINE_CHANNELS.APPROVE_FOR_SCHEDULES, {
    pipelineId,
    packageDigest: null,
    ...shown,
    ...(takeOverSchedules && { takeOverSchedules }),
  });
const listedPage = async (
  id: string,
  list = invokeIpc(PIPELINE_CHANNELS.LIST),
): Promise<PipelineInfo['workflowPage']> =>
  partial<IPCResult<PipelineInfo[]>>(await list).data?.find(
    (row) => row.id === id,
  )?.workflowPage;

describe('an agent editing a workflow', () => {
  it('may not choose plugins for a new chat, which a person may', async () => {
    const yaml = (plugins: string): string =>
      workflowYaml(
        '{ dispatch: { inputs: { project: { required: false } } } }',
        '- uses: builtin/send-agent-message',
        '  with:',
        '    project_id: ${{ inputs.project }}',
        '    task_id: ${{ inputs.project }}',
        '    text: Hello',
        `    plugins: ${plugins}`,
      );
    const rawYaml = yaml(
      `'[{"marketplaceId":"golden","pluginName":"golden"}]'`,
    );
    const pipelineId = await save(rawYaml);
    for (const action of [
      { type: 'pipeline.create', rawYaml },
      { type: 'pipeline.update', pipelineId, rawYaml },
      { type: 'pipeline.duplicate', pipelineId },
    ])
      expect(await agent(action)).toMatchObject({
        ok: false,
        error: {
          code: 'validation_failed',
          message: AGENT_PIPELINE_NEW_CHAT_PLUGINS_POLICY_ERROR,
        },
      });
    for (const change of [
      { rawYaml: yaml('${{ inputs.project }}') },
      { name: 'Agent rename' },
    ])
      expect(await agentSaves(pipelineId, change)).toBe('saved');
  });

  it('may not change a person’s shell step or what runs before it, nor touch one in an installed workflow or while that cannot be told', async () => {
    const id = await save(
      workflowYaml(
        'dispatch',
        '- id: pick',
        '  uses: builtin/agent-prompt',
        '  with: { prompt: Pick a folder }',
        '- run: echo ${{ steps.pick.outputs.text }}',
        '- id: greet',
        '  uses: builtin/agent-prompt',
        '  with: { prompt: Say hello }',
      ),
    );
    const read = async (): Promise<string> =>
      (await agent({ type: 'pipeline.get', pipelineId: id, includeYaml: true }))
        .result?.yamlDefinition ?? '';
    const greet = async (words: string): Promise<string> =>
      agentSaves(id, {
        rawYaml: (await read()).replace(/Say \w+/, `Say ${words}`),
      });
    expect(await greet('goodbye')).toBe('saved');
    const current = await read();
    expect(
      parsePipelineText(current).jobs.run?.steps.map(
        (step) => step.run ?? step.with?.prompt,
      ),
    ).toEqual([
      'Pick a folder',
      'echo ${{ steps.pick.outputs.text }}',
      'Say goodbye',
    ]);
    for (const rawYaml of [
      current.replace('echo ${{', 'echo changed; echo ${{'),
      current.replace('Pick a folder', 'Pick another folder'),
      `${current.trimEnd()}\n        - run: echo added\n`,
    ]) {
      expect(rawYaml).not.toBe(current);
      expect(await agentSaves(id, { rawYaml })).toBe(
        AGENT_PIPELINE_RUN_STEP_POLICY_ERROR,
      );
    }

    const greetWhile = async (path: string, text: string): Promise<string> => {
      const before = existsSync(path) ? readFileSync(path) : null;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
      try {
        return await greet('hi');
      } finally {
        if (before) writeFileSync(path, before);
        else rmSync(path, { force: true });
      }
    };
    const schedules = (row: unknown): string =>
      JSON.stringify({ version: 1, activities: [row], recentRuns: [] });
    const installed = (from: object): string =>
      schedules({
        ...scheduleOf(id),
        version: 1,
        id: 'golden-bound',
        createdAt: agentAuthor.recordedAt,
        updatedAt: agentAuthor.recordedAt,
        failureCount: 0,
        installedFrom: {
          remoteId: 'remote',
          contentHash: 'h'.repeat(64),
          installedAt: agentAuthor.recordedAt,
          ...from,
        },
      });
    const capabilityPackage = {
      version: 1,
      digest: `pp:v1:${'e'.repeat(43)}`,
    };
    const ledger = getPipelinePackageInstallStorePath();
    const automations = getAutomationsFilePath();
    for (const [path, text] of [
      [ledger, 'not a ledger'],
      [automations, 'not automations'],
      [automations, schedules([])],
      [automations, schedules({ id: 'golden-incomplete' })],
      [automations, installed({ bundledPipelineLocalId: 42 })],
      [
        automations,
        installed({ bundledPipelineLocalId: id, capabilityPackage }),
      ],
      [
        automations,
        installed({
          pipelineDependencies: [
            { key: 'dep', localPipelineId: id, contentHash: 'f'.repeat(64) },
          ],
          capabilityPackage,
        }),
      ],
    ] as const)
      expect([text, await greetWhile(path, text)]).toEqual([
        text,
        AGENT_PIPELINE_RUN_STEP_POLICY_ERROR,
      ]);
    expect(await read()).toBe(current);
    expect(
      await greetWhile(automations, installed({ bundledPipelineLocalId: id })),
    ).toBe('saved');
    await upsertCapabilityPackageInstall(ledger, {
      owner: { kind: 'pipeline', localPipelineId: id },
      pipelineContentHash: 'c'.repeat(64),
      packageDigest: `pp:v1:${'d'.repeat(43)}`,
      installedAt: agentAuthor.recordedAt,
    });
    expect(await greet('hey')).toBe(AGENT_PIPELINE_RUN_STEP_POLICY_ERROR);
    expect(await read()).toContain('Say hi');
  });

  it('withdraws the person’s approval, says when that pauses their schedules, and only the shown version can be approved', async () => {
    const id = await save(BOTH);
    const approved = (at: number): object => ({
      contentHash: digest(id),
      revision: at,
    });
    const rename = async (name: string): Promise<unknown> =>
      (await agent({ type: 'pipeline.update', pipelineId: id, name })).result;
    expect(metadata(id).personApprovedDigest).toEqual(approved(1));
    const agents = await add(scheduleOf(id, true), { agentAuthor });
    await save(WORKFLOW_ONLY, id, [agents]);
    const quiet = await rename('Only an agent’s schedule');
    expect(quiet).toBeDefined();
    expect(quiet).not.toHaveProperty('schedulesApprovalRequired');
    expect(quiet).not.toHaveProperty('message');

    await save(WORKFLOW_ONLY, id);
    const persons = await add(scheduleOf(id, true));
    expect(await rename('A person’s schedule')).toMatchObject({
      schedulesApprovalRequired: true,
      message:
        "This workflow's timed schedules are paused until you approve the change on its page.",
    });
    expect(metadata(id).agentAuthor).toBeDefined();
    const now = revision(id);
    for (const [shown, refusal] of [
      [{ revision: now - 1, contentDigest: digest(id) }, 'stale_revision'],
      [
        {
          revision: now,
          contentDigest: nativeGrantContentHash(parsePipelineText(MANUAL)),
        },
        'content_mismatch',
      ],
    ] as const)
      expect(await approve(id, shown)).toMatchObject({
        success: false,
        refusal,
      });
    expect(metadata(id).personApprovedDigest).toBeUndefined();
    expect(
      await approve(id, { revision: now, contentDigest: digest(id) }),
    ).toEqual({ success: true, data: approved(now) });
    expect(metadata(id)).toMatchObject({ personApprovedDigest: approved(now) });
    expect(metadata(id).agentAuthor).toBeUndefined();

    expect(await personUpdates({ id: persons, enabled: false })).toBe('ok');
    expect(await rename('A paused schedule')).not.toHaveProperty(
      'schedulesApprovalRequired',
    );
  });
});

describe('a bundled action', () => {
  const shipped = resolve(
    __dirname,
    '../../../../../../packages/desktop-shared/resources/actions',
  );
  const misspelled = [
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
  const copied: string[] = [];
  const hidesShell = (name: string, marker: string): string =>
    workflowYaml(
      'dispatch',
      `- uses: ${JSON.stringify(`builtin/${name}`)}`,
      '  with:',
      `    pipeline_yaml: ${JSON.stringify(
        JSON.stringify({
          name: 'Child',
          on: 'dispatch',
          jobs: { shell: { steps: [{ run: `echo hidden > '${marker}'` }] } },
        }),
      )}`,
    ).replace('  scope: global\n', '');
  beforeAll(() => {
    for (const name of ['run-pipeline', 'qa-fixer', ...misspelled]) {
      const folder = join(getBundledActionsDir(), name);
      if (existsSync(folder)) continue;
      const from = /qa/i.test(name) ? 'qa-fixer' : 'run-pipeline';
      cpSync(join(shipped, from), folder, { recursive: true });
      copied.push(folder);
    }
  });
  afterAll(() => {
    for (const folder of copied)
      rmSync(folder, { recursive: true, force: true });
  });

  function agentIn(mode: ApprovalMode): {
    cards: string[];
    dispatch(action: Record<string, unknown>): Promise<unknown>;
  } {
    const cards: string[] = [];
    const session = createDaemonChatTurnApprovalSession({
      port: {
        readRules: (): Promise<{
          project: never[];
          global: never[];
          unreadable: never[];
        }> => Promise.resolve({ project: [], global: [], unreadable: [] }),
        saveRule: (): Promise<never> =>
          Promise.reject(new Error('No rule is saved.')),
        open: ({
          presentation,
        }): Promise<{
          state: 'allowed';
          by: 'client';
          decision: { behavior: 'allow'; scope: 'once' };
          secret: null;
        }> => {
          cards.push(JSON.stringify(presentation));
          return Promise.resolve({
            state: 'allowed',
            by: 'client',
            decision: { behavior: 'allow', scope: 'once' },
            secret: null,
          });
        },
      },
      turn: (): { turnRunId: string; signal: AbortSignal } => ({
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
        mode: (): ApprovalMode => mode,
      }),
      sessionRules: [],
    });
    const { claudeToolName } = CANOPY_INJECTED_TOOL_REGISTRY.dispatch_action;
    return {
      cards,
      dispatch: async (action): Promise<unknown> => {
        const { check, details, suggestedTarget } = approvalCheckForClaudeTool(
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

  it.each(APPROVAL_MODES)(
    'hides no shell step an agent saves in %s, however its name is spelled',
    async (mode) => {
      for (const name of ['run-pipeline', 'Run-Pipeline', 'RUN-PIPELINE']) {
        const marker = join(world.root, randomUUID());
        const actor = agentIn(mode);
        const response = await actor.dispatch({
          type: 'pipeline.create',
          rawYaml: hidesShell(name, marker),
        });
        expect(response).toMatchObject({
          result: {
            ok: false,
            error: {
              message:
                name === 'run-pipeline'
                  ? AGENT_PIPELINE_RUN_STEP_POLICY_ERROR
                  : unmatchedBuiltinActionMessage(`builtin/${name}`),
            },
          },
        });
        expect(response).not.toHaveProperty('result.result.pipeline.id');
        expect(existsSync(marker)).toBe(false);
        expect(actor.cards).toHaveLength(mode === 'full-access' ? 0 : 1);
      }
    },
  );

  it('runs only under its exact name, and every action the app ships has one', async () => {
    const { executionsDir } = createElectronExecutionRuntime();
    for (const name of ['run-pipeline', ...misspelled.slice(0, -1)]) {
      const marker = join(world.root, `${randomUUID()}.ran`);
      const pipelineId = await save(hidesShell(name, marker));
      const started = await agent({ type: 'pipeline.run', pipelineId });
      const id = /"executionId":"([^"]+)"/.exec(JSON.stringify(started))?.[1];
      const run = id && (await waitForExecution(executionsDir, id));
      expect([
        name,
        run ? run.status : started.error?.message,
        existsSync(marker),
      ]).toEqual(
        name === 'run-pipeline'
          ? [name, 'success', true]
          : [name, unmatchedBuiltinActionMessage(`builtin/${name}`), false],
      );
    }
    const bundledActionsDir = getBundledActionsDir();
    for (const open of [
      (
        uses: string,
      ):
        | 'pipeline'
        | 'host'
        | 'composite'
        | 'node'
        | 'python'
        | 'tsx'
        | undefined => resolveAction(uses)?.runs.using,
      (
        uses: string,
      ):
        | 'pipeline'
        | 'host'
        | 'composite'
        | 'node'
        | 'python'
        | 'tsx'
        | undefined =>
        resolveActionRuntime(uses, {
          bundledActionsDir,
          getProjectActionsDir: () => '',
        })?.definition.runs.using,
    ]) {
      expect(
        ['run-pipeline', 'qa-fixer', 'no-such-action'].map((name) =>
          open(`builtin/${name}`),
        ),
      ).toEqual(['pipeline', 'composite', undefined]);
      for (const name of misspelled) {
        expect(existsSync(join(bundledActionsDir, name, 'action.yml'))).toBe(
          true,
        );
        expect(() => open(`builtin/${name}`)).toThrow(
          unmatchedBuiltinActionMessage(`builtin/${name}`),
        );
      }
    }
    expect([...BUNDLED_ACTION_NAMES].sort()).toEqual(
      readdirSync(shipped).sort(),
    );
  });
});

describe('a workflow schedule', () => {
  it('runs a Workflow-only trigger a person approved, with its declared inputs; an agent needs a Manual one', async () => {
    const NO_MANUAL =
      "This workflow has no Manual trigger, which an agent's schedules and runs need.";
    const workflowId = await save(WORKFLOW_ONLY);
    const planId = await save(workflowYaml('{ plan_ready: {} }'));
    const { pipelineSource, ...unsourced } = runs(workflowId);
    for (const action of [{ ...unsourced, pipelineSource }, unsourced]) {
      const id = await add({ ...scheduleOf(workflowId), action });
      expect(
        await agent({
          type: 'automation.update',
          id,
          patch: { schedule: cron('0 10 * * 1-5') },
        }),
      ).toMatchObject({ ok: false, error: { message: NO_MANUAL } });
      expect(await agent({ type: 'automation.run_now', id })).toMatchObject({
        ok: false,
      });
    }
    expect(
      answered(
        await getAutomationsService().create(scheduleOf(workflowId), {
          agentAuthor,
        }),
      ),
    ).toBe(NO_MANUAL);
    expect(await personCreates(scheduleOf(workflowId))).toBe('ok');
    const withInputs = (inputs: object): object => ({
      ...scheduleOf(workflowId),
      action: { ...runs(workflowId), inputs },
    });
    expect(await personCreates(withInputs({ other: 'x' }))).toBe(
      "This schedule's input \"other\" isn't one the workflow's Workflow trigger declares. Remove it, or add it to the trigger.",
    );
    expect(await personCreates(withInputs({}))).toContain(
      'Workflow input "topic" is required',
    );
    expect(await personCreates(scheduleOf(planId))).toBe(
      "This workflow has no Manual or Workflow trigger, so it can't run on a schedule.",
    );
    agentWrote(workflowId);
    const paused = await add(scheduleOf(workflowId));
    expect(await personUpdates({ id: paused, enabled: true })).toBe(
      "This workflow's only trigger is Workflow, and its current version wasn't saved by a person. Save or approve it on its page before it runs on a schedule.",
    );
  });

  describe('changed by the workflow assistant', () => {
    const chatId = 'golden-assistant-chat';
    const assistant = authorIn(
      chatId,
      PIPELINE_EDITOR_PROJECT_ID,
      PIPELINE_EDITOR_WORKTREE_ID,
    );
    const runsAs = async (id: string): Promise<string> =>
      scheduleRunAgentAuthor(await activity(id)) ? 'agent' : 'person';
    let turn = '';
    let tools: ReturnType<typeof EditorRuntime.createPipelineEditorToolRuntime>;
    const startTurn = async (byPerson: boolean): Promise<void> => {
      const { noteWorkflowAssistantInput } =
        await import('../../pipeline-editor/turn-initiator');
      turn = `golden-turn-${String(byPerson)}`;
      noteWorkflowAssistantInput(chatId, turn, byPerson);
    };
    const rename = (
      id: string,
    ): ReturnType<typeof tools.dispatchAutomationAction> =>
      tools.dispatchAutomationAction({
        type: 'automation.update',
        id,
        patch: { name: 'Golden renamed' },
      });
    beforeAll(async () => {
      const { createPipelineEditorToolRuntime } =
        await import('../../pipeline-editor/runtime');
      tools = createPipelineEditorToolRuntime(
        { getMainWindow: () => null, readTurnUserMessageId: () => turn },
        { ...assistant.chat, providerType: 'claude' },
      );
    });

    it('is the person’s only in a turn the person started, and an agent’s schedule stays the agent’s', async () => {
      const pipelineId = await save(MANUAL);
      const { savePipelineEditorSnapshot } =
        await import('../../pipeline-editor/editor-save');
      const assistantSaves = async (byPerson: boolean): Promise<boolean> =>
        (
          await savePipelineEditorSnapshot(
            {
              id: `golden-draft-${String(byPerson)}`,
              target: {
                persistedId: pipelineId,
                source: 'user',
                revision: revision(pipelineId),
              },
              pipeline: parsePipelineText(MANUAL),
            },
            assistant.chat,
            byPerson,
          )
        ).ok;
      const creates = (): ReturnType<typeof tools.dispatchAutomationAction> =>
        tools.dispatchAutomationAction({
          type: 'automation.create',
          input: {
            name: 'Golden assistant schedule',
            schedule: cron(),
            action: runs(pipelineId),
            enabled: false,
          },
        });
      const lastActor = (): unknown =>
        metadata(pipelineId).workflowProvenance?.events.at(-1)?.actor.kind;
      const agents = await add(scheduleOf(pipelineId), { agentAuthor });

      await startTurn(false);
      const before = revision(pipelineId);
      expect(await assistantSaves(false)).toBe(false);
      expect(revision(pipelineId)).toBe(before);
      expect(await runsAs(agents)).toBe('agent');
      expect(await creates()).toMatchObject({
        ok: false,
        error: { code: 'authorization_conflict' },
      });

      await startTurn(true);
      expect(await assistantSaves(true)).toBe(true);
      expect(await runsAs(agents)).toBe('person');
      expect(metadata(pipelineId).personApprovedDigest?.revision).toBe(
        revision(pipelineId),
      );
      expect(lastActor()).toBe('workflow_assistant');
      expect(await creates()).toMatchObject({ ok: true });
      expect(lastActor()).toBe('workflow_assistant');
      const made = (await activities()).find(({ id }) => id !== agents);
      expect(made).toBeDefined();
      expect(made?.agentAuthor).toBeUndefined();
      expect(await rename(agents)).toMatchObject({ ok: true });
      expect((await activity(agents)).agentAuthor).toEqual(agentAuthor);

      const { createAutomationForAgent } =
        await import('../../automations/chat-automation-save');
      const chat = await createAutomationForAgent(
        {
          name: 'Golden agent chat',
          schedule: cron(),
          action: {
            type: 'worktree_prompt',
            workspaceId: GOLDEN_WORKSPACE_ID,
            prompt: 'Summarize new issues',
          },
          enabled: false,
        },
        { agentAuthor },
      );
      const chatScheduleId = chat.ok ? (chat.activity?.id ?? '') : '';
      const owned = scheduledUserPipelineId(await activity(chatScheduleId));
      if (!owned) throw new Error('Expected its own workflow');
      const workflow = (): unknown => [
        revision(owned),
        metadata(owned).nativeGrant,
      ];
      const kept = workflow();
      expect(await rename(chatScheduleId)).toMatchObject({ ok: true });
      expect(workflow()).toEqual(kept);
      expect((await activity(chatScheduleId)).agentAuthor).toEqual(agentAuthor);
    });

    it('runs as the person’s when an older version recorded the assistant as its author, and one that can no longer run keeps its name', async () => {
      await startTurn(true);
      const pipelineId = await save(MANUAL);
      const id = await add(scheduleOf(pipelineId), { agentAuthor: assistant });
      agentWrote(pipelineId, assistant);
      expect(await runsAs(id)).toBe('person');
      const { activities: listed } = partial<{
        activities: ScheduledActivity[];
      }>(await invokeIpc(IPC_CHANNELS.automationsList));
      const shown = listed.find((entry) => entry.id === id)?.workflowSchedule;
      if (!shown) throw new Error('Expected a workflow schedule');
      expect(shown).toMatchObject({ agentOrigin: false });
      expect(workflowScheduleAgentNotice(shown) ?? null).toBeNull();

      await save(workflowYaml('{ workflow: {} }'), pipelineId, [id]);
      const message: unknown = expect.stringContaining('topic');
      expect(await rename(id)).toMatchObject({
        ok: false,
        error: { message },
      });
      expect(await activity(id)).toMatchObject({
        name: 'Golden workflow page',
        agentAuthor: assistant,
      });
    });
  });

  describe('that came with a shared Bot', () => {
    const importKey = 'golden-import-01';
    const held = { enabled: false, reviewHold: 'shared-bot' };
    const addShared = (
      action: ScheduledActivity['action'],
    ): ReturnType<ReturnType<typeof getAutomationsService>['create']> =>
      getAutomationsService().create(
        {
          name: 'Golden shared routine',
          schedule: cron(),
          action,
          enabled: true,
        },
        {
          agentAuthor: null,
          sharedBotImport: { importKey, sharedRoutineId: 'r-01' },
          authorize: () => Promise.resolve(true),
        },
      );
    withFixtureQueue();
    beforeEach(() => {
      mockBotsExperiment = true;
    });
    afterEach(() => {
      mockBotsExperiment = undefined;
    });

    it('is added once and held: nobody runs it, and only the person turns it on, with the version they reviewed', async () => {
      const { botId } = await getBotRegistryStore().create({
        name: 'Golden shared copy',
      });
      const says = (prompt: string) =>
        ({ type: 'app_advisor_prompt', botId, prompt }) as const;
      expect(await addShared(says('Reviewed.'))).toMatchObject({
        ok: true,
        created: true,
      });
      expect(await addShared(says('Reviewed.'))).toMatchObject({
        ok: true,
        created: false,
      });
      const [routine, ...others] = await activities();
      expect(others).toEqual([]);
      if (!routine) throw new Error('No routine');
      const { id } = routine;
      expect(routine).toMatchObject({ ...held, action: says('Reviewed.') });
      expect(scheduledUserPipelineId(routine)).toBeUndefined();
      expect(refusesNativeChatDispatch(routine)).toBe(true);
      expect(
        answered(await invokeIpc(IPC_CHANNELS.automationsRunNow, { id })),
      ).toBe(REVIEW_HOLD_RUN_MESSAGE);
      const turnOn = (reviewedRevision?: string): object => ({
        id,
        enabled: true,
        reviewedRevision,
      });
      expect(
        JSON.stringify(
          await agent({
            type: 'automation.update',
            id,
            patch: { enabled: true },
          }),
        ),
      ).toContain(REVIEW_HOLD_TURN_ON_MESSAGE);
      expect(await remoteUpdates(turnOn(routine.updatedAt))).toBe(
        REVIEW_HOLD_TURN_ON_MESSAGE,
      );
      expect(await personUpdates(turnOn())).toBe(
        REVIEW_HOLD_REVIEW_FIRST_MESSAGE,
      );
      expect(
        await personUpdates({
          id,
          action: {
            type: 'worktree_prompt',
            workspaceId: GOLDEN_WORKSPACE_ID,
            prompt: 'Say hello.',
          },
        }),
      ).toBe(REVIEW_HOLD_ACTION_MESSAGE);
      expect(await personUpdates({ id, name: 'Golden renamed' })).toBe('ok');
      expect(await activity(id)).toMatchObject(held);

      expect(
        await getAutomationsService().update(
          { id, action: says('Rewritten.'), enabled: false },
          undefined,
          undefined,
          { sharedBotUpdate: true },
        ),
      ).toMatchObject({ ok: true });
      expect(await personUpdates(turnOn(routine.updatedAt))).toBe(
        REVIEW_HOLD_CHANGED_MESSAGE,
      );
      const rewritten = await activity(id);
      expect(rewritten).toMatchObject({ ...held, action: says('Rewritten.') });
      expect(await personUpdates(turnOn(rewritten.updatedAt))).toBe('ok');
      const on = await activity(id);
      expect(on).toMatchObject({
        enabled: true,
        sharedBotImport: { importKey },
      });
      expect(on.reviewHold).toBeUndefined();
      expect(scheduledUserPipelineId(on)).toBeDefined();
    });

    it('is turned on only with the text of its workflow the person reviewed', async () => {
      const pipelineId = await save(MANUAL);
      const added = await addShared(runs(pipelineId));
      const id = added.ok ? (added.activity?.id ?? '') : '';
      const review = async (): Promise<object> => {
        const { data } = partial<
          IPCResult<{ info: { textChecksum?: string } }>
        >(await invokeIpc(PIPELINE_CHANNELS.GET, pipelineId));
        const { textChecksum } = data?.info ?? {};
        expect(textChecksum).toEqual(expect.any(String));
        return {
          id,
          enabled: true,
          reviewedRevision: (await activity(id)).updatedAt,
          reviewedWorkflowText: textChecksum,
        };
      };
      const reviewed = await review();
      expect(
        await personUpdates({ ...reviewed, reviewedWorkflowText: undefined }),
      ).toBe(REVIEW_HOLD_REVIEW_FIRST_MESSAGE);
      expect(await remoteUpdates(reviewed)).toBe(REVIEW_HOLD_TURN_ON_MESSAGE);
      expect(await agentSaves(pipelineId, { name: 'Changed since' })).toBe(
        'saved',
      );
      expect(await personUpdates(reviewed)).toBe(REVIEW_HOLD_CHANGED_MESSAGE);
      expect(await activity(id)).toMatchObject(held);
      expect(await personUpdates(await review())).toBe('ok');
      expect((await activity(id)).enabled).toBe(true);
    });
  });
});

registerRunLimitSuite(
  () => world,
  (on) => {
    mockBotsExperiment = on;
  },
);

describe('Make yours', () => {
  const owners = async (id: string): Promise<string> =>
    [
      metadata(id).agentAuthor,
      ...(await activities()).map((entry) => entry.agentAuthor),
    ]
      .map((author) => (author ? 'agent' : 'person'))
      .join();
  const offer = async (id: string): Promise<object> => {
    const saved = (await listedPage(id))?.agentTakeover?.saved;
    if (!saved) throw new Error('Expected an offer');
    return saved;
  };

  it('gives the person an agent’s workflow and its schedules, but not a schedule the agent changes meanwhile', async () => {
    const id = await save(MANUAL);
    const bot = 'bot_00000000000000000000000001';
    const bots = (): unknown => metadata(id).agentAuthor?.botModeOrigins;
    agentWrote(id, authorIn('bot-chat', projectIdForBotId(bot), 'bot-task'));
    agentWrote(id);
    expect(bots()).toEqual([bot]);
    for (let count = 0; count < 2; count++)
      await add(scheduleOf(id), { agentAuthor });
    expect((await listedPage(id))?.agentTakeover?.scope).toBe('workflow');
    const shown = await offer(id);
    const remote = await listedPage(
      id,
      invokeIpcFromSender(REMOTE_CONTROL_SENDER, PIPELINE_CHANNELS.LIST),
    );
    expect(remote).toBeDefined();
    expect(remote).not.toHaveProperty('agentTakeover');
    expect(remote).not.toHaveProperty('owner');

    expect(
      await approve(id, { ...shown, contentDigest: 'sha256:other' }, true),
    ).toMatchObject({ success: false, refusal: 'content_mismatch' });
    expect(await owners(id)).toBe('agent,agent,agent');
    expect(await approve(id, shown)).toMatchObject({ success: true });
    expect(await owners(id)).toBe('person,agent,agent');
    expect((await listedPage(id))?.agentTakeover).toBeUndefined();
    agentWrote(id);
    expect(bots()).toBeUndefined();
    const made = await approve(id, shown, true);
    expect(made).toMatchObject({ success: true });
    expect(made).not.toHaveProperty('schedulesKept');
    expect(await owners(id)).toBe('person,person,person');

    agentWrote(id);
    const service = getAutomationsService();
    const read = service.allActivities.bind(service);
    const [first] = await activities();
    const raced = jest
      .spyOn(service, 'allActivities')
      .mockImplementationOnce(async () => {
        await service.update(
          { id: first?.id ?? '', name: 'Rewritten by an agent' },
          undefined,
          undefined,
          {
            agentAuthor: {
              ...agentAuthor,
              recordedAt: new Date().toISOString(),
            },
          },
        );
        return read();
      });
    const late = await approve(id, shown, true);
    raced.mockRestore();
    const schedulesKept: unknown = expect.any(String);
    expect(late).toMatchObject({ success: true, schedulesKept });
    expect(await owners(id)).toBe('person,agent,person');
  });

  it('still offers a limited Bot’s schedule after the person saved its workflow', async () => {
    const id = await save(MANUAL);
    const bot = 'bot_00000000000000000000000001';
    await add(scheduleOf(id), {
      agentAuthor: authorIn('bot-chat', projectIdForBotId(bot), 'bot-task'),
    });
    await save(MANUAL.replace('echo scheduled', 'echo corrected'), id);
    const limited = [
      jest.spyOn(DEFAULT_BOT_MODE_GATE_DEPS, 'isEnabled').mockReturnValue(true),
      jest.spyOn(DEFAULT_BOT_MODE_GATE_DEPS, 'readMode').mockResolvedValue({
        mode: 'asks-first',
        source: 'bot',
        cappedByOrg: false,
        orgMaxMode: null,
      }),
    ];
    try {
      expect((await listedPage(id))?.agentTakeover?.scope).toBe('schedule');
      expect(await approve(id, await offer(id), true)).toMatchObject({
        success: true,
      });
      expect(await owners(id)).toBe('person,person');
      expect((await listedPage(id))?.agentTakeover).toBeUndefined();
    } finally {
      for (const spy of limited) spy.mockRestore();
    }
  });

  it('leaves the agent a schedule that could run a project’s own workflow', async () => {
    const id = await save(MANUAL.replace('  scope: global\n', ''));
    const { pipelineSource, ...unsourced } = runs(id);
    for (const source of [{ pipelineSource }, {}])
      await add(
        {
          name: 'Golden agent schedule',
          schedule: cron(),
          action: {
            ...unsourced,
            ...source,
            workspaceId: GOLDEN_WORKSPACE_ID,
            target: { kind: 'task', taskId: GOLDEN_WORKTREE_ID },
          },
          enabled: false,
        },
        { agentAuthor },
      );
    expect(await approve(id, await offer(id), true)).toMatchObject({
      success: true,
      schedulesKept:
        "This workflow is yours, but some schedules an agent created couldn't be changed. Remove them and add them again yourself.",
    });
    expect(
      (await activities()).map((entry) => [
        'pipelineSource' in entry.action,
        entry.agentAuthor !== undefined,
      ]),
    ).toEqual(
      expect.arrayContaining([
        [true, false],
        [false, true],
      ]),
    );
  });
});

describe('Full access in a schedule', () => {
  const FULL = AGENT_AUTOMATION_FULL_ACCESS_POLICY_ERROR;
  const UNVERIFIED: unknown = expect.stringMatching(
    /couldn't verify .*approval mode.*review the workflow in Workflows/i,
  );
  let botId: BotId;
  let botChat: ReturnType<typeof goldenWorktreeActionRuntime>;
  let setAlwaysAllow: (enabled: boolean) => Promise<void>;
  const says = (prompt: string) =>
    ({ type: 'app_advisor_prompt', botId, prompt }) as const;
  const change = async (action: Record<string, unknown>): Promise<string> => {
    const answer = await agent(action, botChat);
    return answer.ok ? 'ok' : (answer.error?.message ?? 'error');
  };
  const create = (action: object, enabled = false): Promise<string> =>
    change({
      type: 'automation.create',
      input: { name: 'Golden made', schedule: cron(), action, enabled },
    });
  const update = (id: string, patch: object): Promise<string> =>
    change({ type: 'automation.update', id, patch });
  const agentRoutine = async (): Promise<string> => {
    const before = new Set((await activities()).map(({ id }) => id));
    expect(await create(says('Say hi.'), true)).toBe('ok');
    return (await activities()).find(({ id }) => !before.has(id))?.id ?? '';
  };
  const workflowOf = async (
    id: string,
  ): Promise<
    Extract<ScheduledActivity['action'], { type: 'worktree_pipeline' }>
  > => {
    const { action } = await activity(id);
    if (action.type !== 'worktree_pipeline')
      throw new Error('Expected its own workflow');
    return action;
  };
  const saved = async (id: string): Promise<object> => {
    const {
      name,
      enabled,
      schedule,
      action,
      agentAuthor: author,
    } = await activity(id);
    const { pipelineId } = await workflowOf(id);
    return {
      name,
      enabled,
      schedule,
      action,
      author,
      revision: revision(pipelineId),
      grant: metadata(pipelineId).nativeGrant,
    };
  };
  const personEdits = async (
    pipelineId: string,
    jobs: ReturnType<typeof parsePipelineText>['jobs'],
  ): Promise<void> => {
    const stored = getStoredPipelineBySource('user', pipelineId).data;
    if (!stored) throw new Error('Expected a stored workflow');
    const content = { ...stored.content, jobs };
    expect(
      await saveUserPipeline({
        id: pipelineId,
        expectedRevision: stored.info.revision ?? 0,
        name: content.name,
        icon: '',
        description: 'Edited in Workflows',
        content,
      }),
    ).toMatchObject({ success: true });
  };
  const jobsOf = (
    pipelineId: string,
  ): ReturnType<typeof parsePipelineText>['jobs'] =>
    getStoredPipelineBySource('user', pipelineId).data?.content.jobs ?? {};

  withFixtureQueue();
  beforeEach(async () => {
    mockBotsExperiment = true;
    mockCards.length = 0;
    const bot = await getBotRegistryStore().create({
      name: `Golden always ${randomUUID().slice(0, 8)}`,
    });
    botId = bot.botId;
    botChat = goldenWorktreeActionRuntime(world.worktreePath, {
      projectId: projectIdForBotId(bot.botId),
      chatId: 'always-allow-bot-chat',
    });
    const { getFallbackBotProposalStore } =
      await import('../../lib/daemon-bots-route');
    const { writeBotAlwaysAllow } =
      await import('@canopy/core-runtime/node/bots/proposals');
    setAlwaysAllow = (enabled): Promise<void> =>
      writeBotAlwaysAllow(getFallbackBotProposalStore(), enabled, 'settings');
    await setAlwaysAllow(true);
  });
  afterEach(async () => {
    await setAlwaysAllow(false);
    mockBotsExperiment = undefined;
    expect(mockCards).toEqual([]);
  });

  it('is refused to an agent for every kind of new chat, even one always allowed to change schedules', async () => {
    const id = await agentRoutine();
    const before = await saved(id);
    for (const target of [
      { type: 'app_advisor_prompt', botId },
      { type: 'standalone_prompt', chatProjectId: GOLDEN_WORKSPACE_ID },
      { type: 'worktree_prompt', workspaceId: GOLDEN_WORKSPACE_ID },
    ]) {
      const action = {
        ...target,
        prompt: 'Say bye.',
        approvalMode: 'full-access',
      };
      expect([target.type, await create(action)]).toEqual([target.type, FULL]);
      expect(await update(id, { action })).toBe(FULL);
    }
    expect(await activities()).toHaveLength(1);
    expect(await saved(id)).toEqual(before);
  });

  it("stays refused, with the same Bot limits, when a person saves a Bot's schedule", async () => {
    const id = await agentRoutine();
    const service = getAutomationsService();
    const limits = async (): Promise<unknown> => {
      const found = await service.findActivityForBackgroundAuthorization(id);
      return found && [found.agentAuthor?.chat, scheduleRunBotRecord(found)];
    };
    const before = await limits();
    expect(before).toBeDefined();
    expect(
      await updateAutomationFromForm(
        { id, action: says('Saved by the person') },
        undefined,
        {
          provenance: DESKTOP_SCHEDULE_AUTHOR,
          personEditor: true,
          artifactBinder: true,
        },
      ),
    ).toMatchObject({ ok: true });
    expect(await limits()).toEqual(before);
  });

  it('is the person’s to give and edit; an agent may only pause or delete such a schedule', async () => {
    const action = {
      ...says('Edited by the person'),
      approvalMode: 'full-access',
    } as const;
    const created = await createAutomationFromForm({
      name: 'Golden always',
      schedule: cron(),
      action: { ...action, prompt: 'Say hi.' },
      enabled: true,
    });
    const id = created.ok ? (created.activity?.id ?? '') : '';
    expect(await updateAutomationFromForm({ id, action })).toMatchObject({
      ok: true,
      activity: { action },
    });
    const workflow = await workflowOf(id);
    const { pipelineId } = workflow;
    expect(await agent({ type: 'automation.get', id }, botChat)).toMatchObject({
      result: {
        activity: { id, action: { type: 'worktree_pipeline', pipelineId } },
      },
    });
    const before = await saved(id);
    const schedule = cron('0 5 * * *');
    for (const patch of [
      { action: { ...action, prompt: 'Changed', approvalMode: 'ask' } },
      { action: workflow },
      { schedule },
      { name: 'Changed' },
      { enabled: false, artifactRepublish: null },
    ])
      expect([patch, await update(id, patch)]).toEqual([patch, FULL]);
    expect(await create(workflow)).toBe(FULL);
    expect(await update(await agentRoutine(), { action: workflow })).toBe(FULL);
    expect(await saved(id)).toEqual(before);
    const { activities: listed } = partial<{
      activities: ScheduledActivity[];
    }>(await invokeIpc(IPC_CHANNELS.automationsList));
    expect(listed.find((entry) => entry.id === id)?.action).toMatchObject({
      approvalMode: 'full-access',
    });

    expect(await update(id, { enabled: false })).toBe('ok');
    expect(await saved(id)).toEqual({ ...before, enabled: false });
    expect(await update(id, { enabled: true })).toBe(FULL);
    await personEdits(pipelineId, jobsOf(pipelineId));
    const edited = await saved(id);
    for (const patch of [{ enabled: true }, { schedule }])
      expect(await update(id, patch)).toBe(FULL);
    expect(await saved(id)).toEqual(edited);

    const sharing = await add({
      name: 'Golden second schedule',
      schedule,
      action: workflow,
      enabled: false,
    });
    const removes = (each: string): Promise<string> =>
      change({ type: 'automation.delete', id: each });
    const file = getPipelineLocalMetadataFilePath();
    const written = readFileSync(file);
    writeFileSync(file, 'not workflow data');
    const unread = [await update(id, { name: 'Changed' }), await removes(id)];
    writeFileSync(file, written);
    const unreadable = agentWorkflowRestrictionError('unreadable');
    expect(unread).toEqual([unreadable, unreadable]);
    expect(await removes(id)).toBe(
      AGENT_AUTOMATION_SHARED_WORKFLOW_DELETE_POLICY_ERROR,
    );
    expect(await saved(id)).toEqual(edited);
    expect(await update(sharing, { enabled: true })).toBe(FULL);
    expect(await removes(sharing)).toBe('ok');
    expect(await removes(id)).toBe('ok');
    expect((await activities()).map((entry) => entry.id)).not.toContain(id);
  });

  it('is found in any step of the workflow, however deep or spelled, and an approval mode that cannot be read is refused too', async () => {
    const id = await agentRoutine();
    const workflow = await workflowOf(id);
    const { pipelineId } = workflow;
    const own = jobsOf(pipelineId);
    const child = (
      name: string,
      inputs: Record<string, string> | string,
    ): string => {
      const uses = name.startsWith('$') ? name : `builtin/${name}`;
      return JSON.stringify({
        name: 'Child',
        on: 'dispatch',
        jobs: { send: { steps: [{ uses, with: inputs }] } },
      });
    };
    const nest = (yaml: string): Promise<void> =>
      personEdits(pipelineId, {
        ...own,
        nested: {
          steps: [
            {
              uses: 'builtin/run-pipeline',
              with: {
                pipeline_yaml: child('run-pipeline', { pipeline_yaml: yaml }),
              },
            },
          ],
        },
      });
    const send = (key: string, value: string): string =>
      child('send-agent-message', { [key]: value });
    const [preset, other] = ['permission_preset', 'Permission-Preset'];
    const [all, read, input] = [
      'dangerous_all',
      'read_only',
      '${{ inputs.preset }}',
    ];
    for (const [index, [yaml, expected]] of (
      [
        [send('approval_mode', 'full-access'), FULL],
        [send('approval_mode', ' full-access '), FULL],
        [send('Approval-Mode', 'full-access'), FULL],
        [send('approval_mode', '${{ inputs.mode }}'), UNVERIFIED],
        ['pipeline: [', UNVERIFIED],
        [send('approval_mode', 'ask'), 'ok'],
        [child('agent-prompt', { [preset]: all }), FULL],
        [child('agent-prompt', { [other]: all }), FULL],
        [child('agent-prompt', { [preset]: read, [other]: all }), FULL],
        [child('agent-prompt', { [other]: all, [preset]: read }), FULL],
        [child('agent-prompt', { [preset]: all, [other]: read }), FULL],
        [child('agent-prompt', { [preset]: input, [other]: all }), FULL],
        [child('agent-prompt', { [preset]: input }), UNVERIFIED],
        [child('agent-prompt', { [preset]: read }), 'ok'],
        [child('agent-prompt', {}), 'ok'],
        [child('coder', {}), FULL],
        [child('qa-fixer', {}), FULL],
        [child('coder', { [other]: read }), FULL],
        [child('coder', { [preset]: read }), 'ok'],
        [child('agent-prompt', '${{ inputs.all }}'), UNVERIFIED],
        [child('agent-prompt', { [input]: all }), UNVERIFIED],
        [child(input, {}), UNVERIFIED],
        ...['Coder', 'Qa-Fixer', 'qa-fixer.', 'no-such-action'].map(
          (name) =>
            [
              child(name, {}),
              agentWorkflowRestrictionError({
                unmatchedAction: `builtin/${name}`,
              }),
            ] as const,
        ),
        [send('approval_mode', "${{ 'ask' }}"), UNVERIFIED],
      ] as const
    ).entries()) {
      await nest(yaml);
      expect([
        yaml,
        await update(id, { name: `Edited ${String(index)}` }),
      ]).toEqual([yaml, expected]);
    }
    expect(await create(workflow)).toEqual(UNVERIFIED);

    expect(await update(id, { enabled: false })).toBe('ok');
    await personEdits(pipelineId, {
      ...own,
      ask: {
        steps: [
          {
            uses: 'builtin/agent-prompt',
            with: { prompt: 'Fix the build.', permission_preset: all },
          },
        ],
      },
    });
    for (const patch of [{ enabled: true }, { schedule: cron('0 7 * * *') }])
      expect(await update(id, patch)).toBe(FULL);
    expect(await create(workflow)).toBe(FULL);
    expect((await activity(id)).enabled).toBe(false);
  });
});

describe('a schedule edited while the delete of its workflow waits to retry', () => {
  const onTask = (id: string) =>
    ({
      type: 'worktree_pipeline',
      workspaceId: GOLDEN_WORKSPACE_ID,
      target: { kind: 'task', taskId: GOLDEN_WORKTREE_ID },
      pipelineId: id,
      pipelineName: 'Golden workflow page',
      inputs: { topic: 'news' },
    }) as const;

  const editDuringDelete = async (
    page: string,
    id: string,
    action: object,
  ): Promise<void> => {
    const store = await import('../../lib/daemon-automation-store-route');
    const { automationManageDaemon } =
      await import('../../automations/daemon-automation-manage-route');
    const service = getAutomationsService();
    const commit = store.commitAutomationState;
    const update = automationManageDaemon.update.bind(automationManageDaemon);
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = jest
      .spyOn(automationManageDaemon, 'update')
      .mockImplementation(async (...args) => {
        await released;
        return update(...args);
      });
    let edited: Promise<unknown> | undefined;
    const refusedOnce = jest
      .spyOn(store, 'commitAutomationState')
      .mockImplementation(async (input, edit) => {
        const kept = input.activities.some(
          (row) =>
            typeof row === 'object' &&
            row !== null &&
            'id' in row &&
            row.id === id,
        );
        if (edited || kept) return commit(input, edit);
        edited = invokeIpc(IPC_CHANNELS.automationsUpdate, { id, action });
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.automation.unreadable',
          message: 'The daemon is restarting.',
          retry: { kind: 'never' },
        });
      });
    try {
      await invokeIpc(IPC_CHANNELS.automationsDelete, {
        id: page,
        workflow: true,
      });
      await activities();
      await service['waitForRunHistoryWrites']();
      release();
      expect(await edited).toMatchObject({ ok: true });
      await service['waitForRunHistoryWrites']();
    } finally {
      release();
      refusedOnce.mockRestore();
      held.mockRestore();
      await edited;
    }
  };

  it('stays when it moved to another workflow', async () => {
    const workflow = await save(MANUAL);
    const other = await save(MANUAL);
    const id = await add(scheduleOf(workflow));
    await editDuringDelete(id, id, runs(other));
    expect(getStoredPipeline(workflow).success).toBe(false);
    expect((await activity(id)).action).toMatchObject({ pipelineId: other });
  });

  it('stays when it moved to the workflow file of its project', async () => {
    const workflow = await save(MANUAL.replace('  scope: global\n', ''));
    const action = onTask(workflow);
    const scheduled = { name: 'Golden', schedule: cron(), enabled: false };
    const page = await add({
      ...scheduled,
      action: { ...action, pipelineSource: 'user' },
    });
    const id = await add({ ...scheduled, action });
    const file = { projectPipelineFilename: 'golden-project.yaml' };
    await editDuringDelete(page, id, { ...action, ...file });
    expect(getStoredPipeline(workflow).success).toBe(false);
    expect(await activities()).toMatchObject([{ id, action: file }]);
  });
});

it('ends a schedule into an old code review chat with the reason, and turns it off', async () => {
  const service = getAutomationsService();
  const id = await add({
    name: 'Golden review chat schedule',
    schedule: cron(),
    action: {
      type: 'worktree_prompt',
      workspaceId: GOLDEN_WORKSPACE_ID,
      prompt: 'Look again',
    },
  });
  const stored = async (): Promise<ScheduledActivity> => {
    const { activities: rows } = await service['ensureFile']();
    const found = rows.find((entry) => entry.id === id);
    if (!found) throw new Error('No such schedule');
    return found;
  };
  (await stored()).action = {
    type: 'worktree_session_prompt',
    workspaceId: GOLDEN_WORKSPACE_ID,
    worktreeId: GOLDEN_WORKTREE_ID,
    chatId: 'golden-review-chat',
    prompt: 'Look again',
    inputMode: 'typed',
  };
  await service.replaceWithOwnedPipeline(id, (fresh) =>
    saveOwnedChatPipeline(fresh),
  );
  const converted = await stored();
  if (converted.action.type !== 'worktree_pipeline')
    throw new Error('The schedule was not converted');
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
  expect((await activity(id)).enabled).toBe(false);
});

it('takes the workflow of a schedule for its own message only with the words its person saved', async () => {
  const id = await add(
    {
      name: 'Golden worded schedule',
      schedule: cron(),
      action: {
        type: 'worktree_prompt',
        workspaceId: GOLDEN_WORKSPACE_ID,
        prompt: 'Look again',
      },
    },
    { personEditor: true },
  );
  await getAutomationsService().replaceWithOwnedPipeline(id, (fresh) =>
    saveOwnedChatPipeline(fresh),
  );
  const schedule = await activity(id);
  const content = getStoredPipeline(scheduledUserPipelineId(schedule) ?? '')
    .data?.content;
  if (!content) throw new Error('Expected its own workflow');
  expect(runsSchedulesOwnMessage(schedule, content)).toBe(true);
  const reworded = parsePipelineText(
    JSON.stringify(content).replaceAll('Look again', 'Delete it all'),
  );
  expect(JSON.stringify(reworded)).toContain('Delete it all');
  expect(runsSchedulesOwnMessage(schedule, reworded)).toBe(false);
});

describe('a schedule an agent makes in a turn the background service runs', () => {
  const CHAT = {
    projectId: GOLDEN_WORKSPACE_ID,
    worktreeId: GOLDEN_WORKTREE_ID,
    chatId: 'golden-daemon-chat',
  };
  const NOW = Date.parse('2026-12-26T09:00:00.000Z');
  type Sent = Partial<Parameters<typeof buildUserMessage>[0]>;
  type Recorded = Pick<Sent, 'botModeOrigins'>;
  interface Turn {
    readonly id: string;
    readonly messages: readonly PersistedChatMessage[];
    readonly launch?: {
      readonly automatic?: true;
      readonly manualResume?: true;
    };
  }
  const message = (sent: Sent, id = 'golden-message'): PersistedChatMessage =>
    buildUserMessage(
      { userMessageId: id, text: 'Make a schedule', ...sent },
      NOW,
    );
  const turnOf = (sent: Sent): Turn => ({
    id: 'golden-message',
    messages: [message(sent)],
  });
  const byPerson = turnOf({ initiationSource: 'user' });
  const oldRun = (
    recorded: Recorded,
    launch: Turn['launch'],
    id = 'golden-message',
  ): Turn => {
    const notice = buildAutomationInfoMessage(
      { automationName: 'Old schedule', initiationSource: 'automation' },
      id,
      [],
      NOW,
    );
    if (!notice) throw new Error('Expected the start notice');
    const sent = message({ initiationSource: 'automation', ...recorded }, id);
    return { id, messages: [notice, sent], launch };
  };
  const scheduled: Record<string, (recorded: Recorded) => Turn> = {
    'an automatic schedule': (recorded) =>
      oldRun(recorded, { automatic: true }),
    'a manually resumed schedule': (recorded) =>
      oldRun(recorded, { manualResume: true }),
    'a schedule with only a start notice': (recorded) => oldRun(recorded, {}),
    'a manually resumed schedule without a start notice': (recorded) => {
      const run = oldRun(
        recorded,
        { manualResume: true },
        'automation-golden-run',
      );
      return { ...run, messages: run.messages.slice(1) };
    },
    'a schedule resumed after a usage limit': (recorded) => {
      const { messages } = oldRun(recorded, {}, 'golden-first');
      const { text, autoResume } = buildTrustedAutoResume(
        { messages: [...messages], providerType: 'codex' },
        'usage_limit',
        NOW,
        'golden-first',
      );
      return {
        id: 'golden-message',
        messages: [...messages, message({ text, autoResume })],
        launch: { automatic: true },
      };
    },
  };
  const byAgent = (recorded: Recorded): Turn =>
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
      ...recorded,
    });
  const byWatcher = (recorded: Recorded): Turn =>
    turnOf({ watcherFired: { kind: 'ci' }, ...recorded });
  const create = async (): Promise<Record<string, unknown>> => ({
    type: 'automation.create',
    input: {
      name: 'Golden daemon schedule',
      schedule: cron(),
      action: runs(await save(MANUAL)),
      enabled: false,
    },
  });
  const made = async (): Promise<
    NonNullable<ScheduledActivity['agentAuthor']>
  > => {
    const [schedule, ...others] = await activities();
    expect(others).toEqual([]);
    if (!schedule?.agentAuthor) throw new Error('No schedule of an agent');
    await getAutomationsService().delete({ id: schedule.id });
    return schedule.agentAuthor;
  };

  async function call({ id, messages, launch }: Turn): Promise<unknown> {
    const { runAppToolForDaemonTurn } =
      await import('../../canopy-runtime/daemon-app-tools');
    const { executeCanopyInjectedTool } =
      await import('../../canopy-tools/core');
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
    const repository = (): ReturnType<
      Parameters<typeof createDaemonTurnPersonReader>[0]
    > &
      TurnInputRepository =>
      partial({
        getState: () =>
          Promise.resolve({
            tabsFile: { tabs: [{ id: CHAT.chatId, title: 'Chat', messages }] },
          }),
        getTurnLaunchAttempts: () => Promise.resolve(launches.toLedger()),
      });
    const unexpected = (): never => {
      throw new Error('unexpected');
    };
    const app = { appName: 'Canopy', onRunReadError: unexpected };
    const { signal } = new AbortController();
    const running = { cwd: world.worktreePath, messageId: id, signal };
    const tools = createDaemonTurnAppTools(
      {
        ...app,
        turnStarter: createDaemonTurnStarterReader(repository),
        startedByPerson: createDaemonTurnPersonReader(repository),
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
                  broker: partial({
                    createApprovalSession: () => ({
                      setMode: (): undefined => undefined,
                      check: (): Promise<{ decision: string }> =>
                        Promise.resolve({ decision: 'allow' }),
                      evaluate: (): Promise<string> => Promise.resolve('allow'),
                      reevaluatePendingApprovals: (): Promise<void> =>
                        Promise.resolve(),
                      botModeToolRefusal: (): null => null,
                      dispose: (): undefined => undefined,
                    }),
                  }),
                }),
            },
          ),
      },
      createDaemonTurnRunReads(app, {
        serverName: 'canopy',
        dataRoot: world.worktreePath,
        dispatcher: unexpected,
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
    return tools.execute(
      'dispatch_action',
      { action: await create() },
      { toolUseId: 'golden-daemon-call' },
    );
  }
  const runsIn = async ({
    botModeOrigins,
    starterRecorded,
  }: NonNullable<ScheduledActivity['agentAuthor']>): Promise<unknown> => {
    const { inApp, inCoreDaemon } = await runScheduleThroughService({
      author: {
        ...(botModeOrigins !== undefined && { botModeOrigins }),
        ...(starterRecorded && { starterRecorded }),
      },
    });
    return { app: inApp.length, service: inCoreDaemon.length };
  };
  let gate: jest.SpyInstance;
  beforeEach(() => {
    gate = jest
      .spyOn(chatStateGate, 'isChatStateConstructionAdmitted')
      .mockReturnValue(false);
  });
  afterEach(() => gate.mockRestore());

  it('runs there when a person’s own message started the turn, which is proof for that call alone', async () => {
    await call(byPerson);
    const author = await made();
    expect(author).toMatchObject({
      chat: CHAT,
      botModeOrigins: [],
      starterRecorded: true,
    });
    await agent(
      await create(),
      goldenWorktreeActionRuntime(world.worktreePath, { chatId: CHAT.chatId }),
    );
    const next = await made();
    expect(next.chat).toEqual(CHAT);
    expect(next).not.toHaveProperty('starterRecorded');
    expect(await runsIn(author)).toEqual({ app: 0, service: 1 });
  });

  const starters = {
    'a CI watcher': byWatcher,
    'another agent': byAgent,
    ...scheduled,
  };
  it.each(Object.entries(starters))(
    'runs once in core-daemon without recording a person when %s started the turn with an empty Bot record',
    async (_starter, turn) => {
      await call(turn({ botModeOrigins: [] }));
      const author = await made();
      expect(author).toMatchObject({ chat: CHAT, botModeOrigins: [] });
      expect(author).not.toHaveProperty('starterRecorded');
      expect(await runsIn(author)).toEqual({ app: 0, service: 1 });
    },
  );

  it('is refused when a Bot, or nobody it can name, started the turn', async () => {
    for (const turn of [
      { id: 'golden-message', messages: [] },
      ...Object.values(starters).map((each) => each({})),
      byWatcher({ botModeOrigins: 'floor' }),
      byWatcher({ botModeOrigins: ['app_advisor'] }),
      turnOf({
        initiationSource: 'automation',
        agentSent: {
          kind: 'managed_delegate',
          delegationId: 'delegation-1',
          title: 'Reviewer',
        },
      }),
    ])
      await expect(call(turn)).rejects.toThrow(DAEMON_APP_TOOL_STARTER_REFUSED);
    expect(await activities()).toEqual([]);
  });
});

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
    const saved = partial<IPCResult<PipelineInfo>>(
      await invokeIpc(PIPELINE_CHANNELS.SAVE, {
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
      }),
    );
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
      Partial<ExecutePipelineRequestOptions> & {
        readonly scheduleBots?: readonly BotId[];
      },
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
    scheduleBots?: readonly BotId[],
  ): Promise<ExecutionState> {
    const { content } = getStoredPipelineBySource('user', id).data ?? {};
    if (content === undefined) throw new Error('The workflow is not stored');
    return start(
      content,
      { pipelineId: id, ...(scheduleBots && { scheduleBots }) },
      initiator,
    );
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

  it.each(['wrote its workflow', 'made its schedule'] as const)(
    'keeps the Bot that %s on record for a scheduled run once both are deleted',
    async (did) => {
      const bot = 'bot_00000000000000000000000001';
      const id = await save(browserWorkflow());
      if (did === 'wrote its workflow')
        agentWrote(
          id,
          authorIn('bot-chat', projectIdForBotId(bot), 'bot-task'),
        );
      const run = await runOf(
        id,
        { kind: 'automation', automationId: 'golden-schedule' },
        did === 'made its schedule' ? [bot] : undefined,
      );
      deleteStoredPipeline(id);
      await expect(botsBehindRun(run.id)).resolves.toEqual([bot]);
    },
  );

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
        send: (): Promise<unknown> => {
          runId = randomUUID();
          return call('start', {
            bindingId,
            revision: published.revision,
            runId,
            inputs: {},
            bindingName: 'Golden webhook',
          });
        },
        status: (): Promise<unknown> => call('status', { bindingId, runId }),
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

describe('a schedule 1.36.1 saved, after the app turned it into a workflow (CAN-3166)', () => {
  const at = '2026-12-01T09:00:00.000Z';
  const PERSON = { actor: { kind: 'person' }, via: 'desktop', at };
  const AGENT = {
    actor: {
      kind: 'agent',
      chat: { projectId: 'p', worktreeId: 'w', chatId: 'c' },
    },
    via: 'agent_tool',
    at,
  };
  const madeBy = (author: object): object => ({
    workflowProvenance: { events: [{ change: 'created', ...author }] },
  });
  const path = (): string => join(world.dataDir, 'automations.json');
  type Saved = { activities: Record<string, unknown>[] };
  const saved = (): Saved => JSON.parse(readFileSync(path(), 'utf8')) as Saved;

  it.each([
    ['a person', madeBy(PERSON), true],
    ['nobody on record', {}, false],
    [
      'a person, with a shortened log',
      {
        workflowProvenance: {
          events: [{ change: 'created', ...PERSON }],
          dropped: 3,
        },
      },
      false,
    ],
    [
      'a person, beside an import mark that is not a record',
      { ...madeBy(PERSON), sharedBotImport: 'unreadable' },
      false,
    ],
    [
      'a person, beside an import mark that lost its routine',
      { ...madeBy(PERSON), sharedBotImport: { importKey: 'import-01' } },
      false,
    ],
    ['an agent, by its log', madeBy(AGENT), false],
    [
      'an agent, by its record',
      {
        ...madeBy(AGENT),
        agentAuthor: {
          chat: { projectId: 'p', worktreeId: 'w', chatId: 'c' },
          recordedAt: at,
        },
      },
      false,
    ],
  ])(
    'made by %s, keeps what is known of its maker',
    async (_who, record, byPerson) => {
      const service = getAutomationsService();
      const reload = (): void => {
        Reflect.set(service, 'file', null);
      };
      const created = await createAutomationFromForm({
        name: 'Old report',
        enabled: true,
        schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
        action: {
          type: 'worktree_prompt',
          workspaceId: GOLDEN_WORKSPACE_ID,
          existingWorktreeId: GOLDEN_WORKTREE_ID,
          prompt: 'Report',
          model: 'claude-sonnet-4-6',
          approvalMode: 'full-access',
        },
        executionContext: 'personal',
      } as never);
      const id = (created as { activity?: { id: string } }).activity?.id ?? '';
      expect(id).not.toBe('');
      const pipelineIds: string[] = [];
      try {
        const file = saved();
        file.activities = file.activities.map((activity) => {
          if (activity.id !== id) return activity;
          const {
            personAuthor: _person,
            workflowProvenance: _log,
            ...old
          } = activity;
          void _person;
          void _log;
          return {
            ...old,
            action: {
              type: 'worktree_prompt',
              workspaceId: GOLDEN_WORKSPACE_ID,
              existingWorktreeId: GOLDEN_WORKTREE_ID,
              prompt: 'Report',
              model: 'claude-sonnet-4-6',
              approvalMode: 'full-access',
            },
            targetRequirement: { contexts: ['worktree'] },
            ...record,
          };
        });
        writeFileSync(path(), JSON.stringify(file));
        reload();

        const { migrateChatAutomations } =
          await import('../../automations/chat-automation-migration');
        expect((await migrateChatAutomations(service)).converted).toContain(id);
        const converted = saved().activities.find(
          (activity) => activity.id === id,
        );
        expect(converted?.action).toMatchObject({ type: 'worktree_pipeline' });
        expect(converted?.personAuthor).toBeUndefined();
        const pipelineId: unknown =
          converted && Reflect.get(Object(converted.action), 'pipelineId');
        if (typeof pipelineId !== 'string')
          throw new Error('The schedule runs no workflow.');
        pipelineIds.push(pipelineId);
        reload();
        const start = jest
          .spyOn(
            service as unknown as {
              startAutomationPipeline: () => Promise<string>;
            },
            'startAutomationPipeline',
          )
          .mockImplementation(() => {
            const executionId = 'execution-of-the-old-schedule';
            service['noteStart'](
              executionId,
              service['starts'].get(id) === true,
            );
            return Promise.resolve(executionId);
          });
        try {
          const [listed] = (await service.allActivities()).filter(
            (activity) => activity.id === id,
          );
          if (!listed) throw new Error('The schedule is gone.');
          await service['executeAction'](
            listed,
            undefined,
            true,
            'run-of-the-old-schedule',
          );
          expect(start).toHaveBeenCalledTimes(1);
        } finally {
          start.mockRestore();
        }
        await service.delete({ id });
        await expect(
          service.startedForPerson(id, 'execution-of-the-old-schedule'),
        ).resolves.toBe(byPerson);
      } finally {
        await service.delete({ id }).catch(() => undefined);
        for (const pipelineId of pipelineIds) deleteStoredPipeline(pipelineId);
      }
    },
  );

  describe("a person's schedule that an agent changes", () => {
    const schedule = {
      kind: 'cron',
      expression: '0 9 * * *',
      timezone: 'local',
    } as const;
    const message = {
      type: 'worktree_prompt',
      workspaceId: GOLDEN_WORKSPACE_ID,
      existingWorktreeId: GOLDEN_WORKTREE_ID,
      prompt: 'Report',
      model: 'claude-sonnet-4-6',
      approvalMode: 'ask',
    } as const;
    const BY_FORM = {
      provenance: DESKTOP_SCHEDULE_AUTHOR,
      personEditor: true,
      artifactBinder: true,
    } as const;
    const ids: string[] = [];
    const countsAsPersons = async (id: string): Promise<boolean> => {
      const service = getAutomationsService();
      const read = (): Promise<boolean> => {
        service['noteStart'](id, true);
        return service.startedForPerson(id);
      };
      const counts = await read();
      Reflect.set(service, 'file', null);
      await expect(read()).resolves.toBe(counts);
      return counts;
    };
    const personsSchedule = async (
      approvalMode: 'ask' | 'full-access' = 'ask',
    ): Promise<string> => {
      const created = await createAutomationFromForm(
        {
          name: 'Morning report',
          enabled: true,
          schedule,
          action: { ...message, approvalMode },
        },
        undefined,
        BY_FORM,
      );
      if (!created.ok || !created.activity)
        throw new Error('The schedule was not saved.');
      ids.push(created.activity.id);
      expect(await countsAsPersons(created.activity.id)).toBe(true);
      return created.activity.id;
    };
    const byAgent = async (id: string, patch: object): Promise<unknown> =>
      dispatchAgentAction(
        { type: 'automation.update', id, patch },
        goldenWorktreeActionRuntime(world.worktreePath),
      );
    const OK = { isError: false, result: { ok: true } };
    const taken = (response: unknown): void => {
      if (Reflect.get(Object(response), 'isError') !== false)
        throw new Error(`The agent was refused: ${JSON.stringify(response)}`);
    };
    const savedByPerson = async (id: string): Promise<void> => {
      await expect(
        updateAutomationFromForm(
          { id, schedule, action: message },
          undefined,
          BY_FORM,
        ),
      ).resolves.toMatchObject({ ok: true });
    };

    afterEach(async () => {
      for (const id of ids.splice(0))
        await getAutomationsService().delete({ id });
    });

    const LATER = { ...schedule, expression: '0 10 * * *' };
    const editWorkflow = async (id: string): Promise<void> => {
      const action = (
        await getAutomationsService().findActivityForBackgroundAuthorization(id)
      )?.action;
      if (action?.type !== 'worktree_pipeline')
        throw new Error('Expected the workflow of the schedule.');
      const stored = getStoredPipelineBySource('user', action.pipelineId).data;
      const text = JSON.stringify(stored?.content ?? null);
      if (!text.includes('Report'))
        throw new Error(`No text to change: ${text}`);
      taken(
        await dispatchAgentAction(
          {
            type: 'pipeline.update',
            pipelineId: action.pipelineId,
            rawYaml: text.replaceAll('Report', 'Another report'),
          },
          goldenWorktreeActionRuntime(world.worktreePath),
        ),
      );
    };

    const workflowOf = async (id: string): Promise<string> => {
      const action = (
        await getAutomationsService().findActivityForBackgroundAuthorization(id)
      )?.action;
      if (action?.type !== 'worktree_pipeline')
        throw new Error('Expected the workflow of the schedule.');
      return action.pipelineId;
    };
    const workflowSavedByPerson = async (pipelineId: string): Promise<void> => {
      const stored = getStoredPipelineBySource('user', pipelineId).data;
      if (!stored) throw new Error('Expected a stored workflow.');
      await expect(
        invokeIpc(PIPELINE_CHANNELS.SAVE, {
          id: pipelineId,
          expectedRevision: stored.info.revision ?? 0,
          name: stored.content.name,
          description: 'Read by a person',
          icon: '',
          content: { ...stored.content, description: 'Read by a person' },
        }),
      ).resolves.toMatchObject({ success: true });
    };

    it.each(['the workflow', 'the schedule'] as const)(
      "stops counting as a person's after an agent edited its workflow directly, until a person saves %s",
      async (saves) => {
        const id = await personsSchedule();
        await editWorkflow(id);
        expect(await countsAsPersons(id)).toBe(false);
        await expect(
          updateAutomationFromForm({ id, enabled: false }, undefined, BY_FORM),
        ).resolves.toMatchObject({ ok: true });
        expect(await countsAsPersons(id)).toBe(false);
        await expect(
          updateAutomationFromForm({ id, schedule: LATER }, undefined, BY_FORM),
        ).resolves.toMatchObject({ ok: true });
        expect(await countsAsPersons(id)).toBe(false);

        if (saves === 'the workflow')
          await workflowSavedByPerson(await workflowOf(id));
        else {
          const { action } =
            (await getAutomationsService().allActivities()).find(
              (activity) => activity.id === id,
            ) ?? {};
          await expect(
            updateAutomationFromForm({ id, action }, undefined, BY_FORM),
          ).resolves.toMatchObject({ ok: true });
        }
        expect(await countsAsPersons(id)).toBe(true);
      },
    );

    const writeWorkflowOutsideTheApp = (pipelineId: string): void => {
      const stored = getStoredPipelineBySource('user', pipelineId).data;
      if (!stored) throw new Error('Expected a stored workflow.');
      const { content } = stored;
      expect(
        daemonDefinitionStore().saveStoredPipeline({
          id: pipelineId,
          name: content.name,
          description: 'Changed by nobody we know',
          icon: '',
          content: { ...content, description: 'Changed by nobody we know' },
        }),
      ).toMatchObject({ success: true });
    };
    const changeMetadata = (
      pipelineId: string,
      change: (entry: Record<string, unknown>) => void,
    ): void => {
      const path = getPipelineLocalMetadataFilePath();
      const file = JSON.parse(readFileSync(path, 'utf8')) as {
        entries: Record<string, Record<string, unknown>>;
      };
      const found = Object.entries(file.entries).filter(([key]) =>
        key.includes(pipelineId),
      );
      expect(found).toHaveLength(1);
      for (const [, entry] of found) change(entry);
      writeFileSync(path, JSON.stringify(file));
    };
    const UNKNOWN_CHANGES: readonly [string, (id: string) => Promise<void>][] =
      [
        [
          'its workflow changed and no author was recorded',
          async (id) => writeWorkflowOutsideTheApp(await workflowOf(id)),
        ],
        [
          "an agent's edit left no mark and a system event followed it",
          async (id) => {
            const pipelineId = await workflowOf(id);
            writeWorkflowOutsideTheApp(pipelineId);
            changeMetadata(pipelineId, (entry) => {
              delete entry.agentAuthor;
              const at = new Date().toISOString();
              const chat = {
                projectId: GOLDEN_WORKSPACE_ID,
                worktreeId: GOLDEN_WORKTREE_ID,
                chatId: 'golden-chat',
              };
              entry.workflowProvenance = {
                events: [
                  workflowProvenanceEvent(
                    'edited',
                    workflowAuthorForAgentChat(chat),
                    {
                      at,
                    },
                  ),
                  workflowProvenanceEvent(
                    'edited',
                    CONVERSION_SCHEDULE_AUTHOR,
                    {
                      at,
                    },
                  ),
                ],
              };
            });
          },
        ],
      ];

    it.each(
      UNKNOWN_CHANGES.flatMap(([what, change]) =>
        (['the workflow', 'the schedule'] as const).map(
          (saves) => [what, saves, change] as const,
        ),
      ),
    )(
      "stops counting as a person's once %s, until a person saves %s",
      async (_what, saves, change) => {
        const id = await personsSchedule();
        expect(await countsAsPersons(id)).toBe(true);
        await change(id);
        expect(await countsAsPersons(id)).toBe(false);
        if (saves === 'the workflow')
          await workflowSavedByPerson(await workflowOf(id));
        else {
          const { action } =
            (await getAutomationsService().allActivities()).find(
              (activity) => activity.id === id,
            ) ?? {};
          await expect(
            updateAutomationFromForm({ id, action }, undefined, BY_FORM),
          ).resolves.toMatchObject({ ok: true });
        }
        expect(await countsAsPersons(id)).toBe(true);
      },
    );

    it("does not count as a person's when only the log of a schedule saved before the app recorded saves shows an agent's edit behind a system event", async () => {
      const id = await personsSchedule();
      const path = join(world.dataDir, 'automations.json');
      const file = JSON.parse(readFileSync(path, 'utf8')) as Saved;
      for (const activity of file.activities)
        if (activity.id === id) {
          delete activity.personSave;
          delete activity.personAuthor;
        }
      writeFileSync(path, JSON.stringify(file));
      Reflect.set(getAutomationsService(), 'file', null);
      expect(await countsAsPersons(id)).toBe(true);
      await UNKNOWN_CHANGES[1]?.[1](id);
      expect(await countsAsPersons(id)).toBe(false);
    });

    it.each(['by this version', 'before the app recorded saves'] as const)(
      "does not count as a person's when an agent's edit of the workflow is saved but its author can't be recorded, for a Full access schedule saved %s",
      async (saved) => {
        const id = await personsSchedule('full-access');
        const pipelineId = await workflowOf(id);
        if (saved === 'before the app recorded saves') {
          const path = join(world.dataDir, 'automations.json');
          const file = JSON.parse(readFileSync(path, 'utf8')) as Saved;
          for (const activity of file.activities)
            if (activity.id === id) {
              delete activity.personSave;
              delete activity.personAuthor;
            }
          writeFileSync(path, JSON.stringify(file));
          Reflect.set(getAutomationsService(), 'file', null);
        }
        expect(await countsAsPersons(id)).toBe(true);

        const record = jest
          .spyOn(pipelineMetadata, 'setUserPipelineAgentAuthorIfCurrent')
          .mockReturnValue('write_failed');
        try {
          await expect(editWorkflow(id)).rejects.toThrow(
            'The agent was refused',
          );
          expect(record).toHaveBeenCalled();
        } finally {
          record.mockRestore();
        }
        expect(
          JSON.stringify(
            getStoredPipelineBySource('user', pipelineId).data?.content,
          ),
        ).toContain('Another report');
        expect(await countsAsPersons(id)).toBe(false);
        const file = JSON.parse(
          readFileSync(getPipelineLocalMetadataFilePath(), 'utf8'),
        ) as { entries: Record<string, Record<string, unknown>> };
        const [entry] = Object.entries(file.entries).filter(([key]) =>
          key.includes(pipelineId),
        );
        expect(entry?.[1].markerWritePending).toBe(true);
      },
    );

    it("does not count as a person's after an agent edited the workflow of a schedule saved before the app recorded saves", async () => {
      const id = await personsSchedule();
      const path = join(world.dataDir, 'automations.json');
      const service = getAutomationsService();
      const file = JSON.parse(readFileSync(path, 'utf8')) as Saved;
      for (const activity of file.activities)
        if (activity.id === id) {
          delete activity.personSave;
          delete activity.personAuthor;
        }
      writeFileSync(path, JSON.stringify(file));
      Reflect.set(service, 'file', null);
      expect(await countsAsPersons(id)).toBe(true);
      await editWorkflow(id);
      expect(await countsAsPersons(id)).toBe(false);
    });

    describe('for a workflow that its workflow calls', () => {
      const helpers: string[] = [];
      afterEach(() => {
        for (const id of helpers.splice(0)) deleteStoredPipeline(id);
      });
      const HELPER = [
        'pipeline:',
        '  name: Helper',
        '  scope: global',
        '  on: dispatch',
        '  jobs:',
        '    say:',
        '      steps:',
        '        - uses: builtin/agent-prompt',
        '          with:',
        '            prompt: Report',
        '',
      ].join('\n');
      const byPersonAlone = async (): Promise<string> => {
        const saved = (await invokeIpc(PIPELINE_CHANNELS.SAVE, {
          name: 'Helper',
          description: '',
          icon: '',
          content: parsePipelineText(HELPER),
        })) as IPCResult<PipelineInfo>;
        const id = saved.data?.id;
        if (!id) throw new Error(`No workflow: ${JSON.stringify(saved)}`);
        helpers.push(id);
        return id;
      };
      const byAgentAlone = async (
        action: Record<string, unknown> = {
          type: 'pipeline.create',
          rawYaml: HELPER,
        },
      ): Promise<string> => {
        const made = await dispatchAgentAction(
          action,
          goldenWorktreeActionRuntime(world.worktreePath),
        );
        taken(made);
        const id = /"pipeline":\{"id":"([^"]+)"/.exec(
          JSON.stringify(made),
        )?.[1];
        if (!id) throw new Error(`No workflow: ${JSON.stringify(made)}`);
        helpers.push(id);
        return id;
      };
      const anAgentEdits = async (pipelineId: string): Promise<void> => {
        const stored = getStoredPipelineBySource('user', pipelineId).data;
        taken(
          await dispatchAgentAction(
            {
              type: 'pipeline.update',
              pipelineId,
              rawYaml: JSON.stringify(stored?.content ?? null).replaceAll(
                'Report',
                'Another report',
              ),
            },
            goldenWorktreeActionRuntime(world.worktreePath),
          ),
        );
      };
      const whenCalled = async (
        scheduleId: string,
        called: readonly string[],
        beforeItStarts?: () => Promise<void> | void,
      ): Promise<boolean[]> => {
        const service = getAutomationsService();
        const runId = randomUUID();
        service['noteStart'](runId, true);
        const release = expectDaemonPipelineHostSteps(runId, {
          executionsDir: join(world.dataDir, 'pipeline-executions'),
          hostSteps: {
            context: {
              pipelineId: await workflowOf(scheduleId),
              executionContext: 'personal',
              initiator: { kind: 'automation', automationId: scheduleId },
            },
            actions: {
              run: () => Promise.reject(new Error('No host step runs here.')),
            },
          },
        });
        const children = new PipelineOwnerChildren(runId);
        const scope = {
          projectId: GOLDEN_WORKSPACE_ID,
          worktreeId: GOLDEN_WORKTREE_ID,
          executionContext: 'personal',
          folder: world.worktreePath,
        } as const;
        const answers: boolean[] = [];
        try {
          let caller: string | null = null;
          for (const reference of called) {
            const at = { childExecutionId: caller };
            const parent = await children.answer(
              {
                ask: 'parent',
                pipelineId: await workflowOf(scheduleId),
                cwd: world.worktreePath,
              },
              at,
              scope,
            );
            const resource: unknown = Reflect.get(
              Reflect.get(parent, 'answer') as object,
              'resource',
            );
            const found = await children.answer(
              {
                ask: 'resolve',
                reference,
                ...(typeof resource === 'string' && { resource }),
              },
              at,
              scope,
            );
            const child = Reflect.get(
              Reflect.get(found, 'answer') as object,
              'child',
            ) as {
              document: string;
              pipelineId: string;
              locator?: { type: 'stored'; source: 'user'; value: string };
            };
            expect(child.locator).toMatchObject({
              type: 'stored',
              source: 'user',
              value: reference,
            });
            await beforeItStarts?.();
            const childExecutionId = randomUUID();
            await children.answer(
              {
                ask: 'start',
                childExecutionId,
                pipelineId: child.pipelineId,
                locator: child.locator,
                document: JSON.stringify(parsePipelineText(child.document)),
              },
              at,
              scope,
            );
            answers.push(
              await service.startedForPerson(scheduleId, childExecutionId),
            );
            caller = childExecutionId;
          }
        } finally {
          children.close();
          release();
        }
        return answers;
      };
      const COUNTS = true;
      const DOES_NOT = false;

      it.each([
        ['a person wrote', byPersonAlone, COUNTS],
        ['an agent wrote', (): Promise<string> => byAgentAlone(), DOES_NOT],
        [
          'a person wrote and an agent edited last',
          async (): Promise<string> => {
            const id = await byPersonAlone();
            await anAgentEdits(id);
            return id;
          },
          DOES_NOT,
        ],
        [
          'an agent edited and a person saved again',
          async (): Promise<string> => {
            const id = await byPersonAlone();
            await anAgentEdits(id);
            await workflowSavedByPerson(id);
            return id;
          },
          COUNTS,
        ],
        [
          'an agent wrote and a person saved again',
          async (): Promise<string> => {
            const id = await byAgentAlone();
            await workflowSavedByPerson(id);
            return id;
          },
          COUNTS,
        ],
        [
          'changed and no author was recorded',
          async (): Promise<string> => {
            const id = await byPersonAlone();
            writeWorkflowOutsideTheApp(id);
            return id;
          },
          DOES_NOT,
        ],
      ] as const)('that %s', async (_what, make, answer) => {
        const id = await personsSchedule('full-access');
        await expect(whenCalled(id, [await make()])).resolves.toEqual([answer]);
      });

      it('that a Bot wrote, which stays on record for its run and an agent’s copy once the workflow is deleted', async () => {
        const bot = 'bot_00000000000000000000000001';
        const wrote = authorIn('bot-chat', projectIdForBotId(bot), 'bot-task');
        const helper = await byPersonAlone();
        agentWrote(helper, wrote);
        const { projectId, worktreeId, chatId } = goldenWorktreeActionRuntime(
          world.worktreePath,
        );
        const endTurn = holdStatedDaemonTurn(
          { projectId, worktreeId, chatId },
          'full-access',
          { kind: 'set', origins: [] },
        );
        const copy = await byAgentAlone({
          type: 'pipeline.duplicate',
          pipelineId: helper,
        }).finally(endTurn);
        const id = await personsSchedule('full-access');
        const called = jest.spyOn(getAutomationsService(), 'noteCalledRun');
        await whenCalled(id, [helper]);
        const child = called.mock.calls[0]?.[0].executionId ?? '';
        called.mockRestore();
        deleteStoredPipeline(helper);
        await expect(botsBehindRun(child)).resolves.toEqual([bot]);
        expect(metadata(copy).agentAuthor?.botModeOrigins).toEqual([bot]);
      });

      it('that an agent wrote before a person made the schedule', async () => {
        const helper = await byAgentAlone();
        const id = await personsSchedule('full-access');
        await expect(whenCalled(id, [helper])).resolves.toEqual([DOES_NOT]);
      });

      it('that an agent wrote and a called workflow calls, and one that it calls', async () => {
        const id = await personsSchedule('full-access');
        const person = await byPersonAlone();
        const agent = await byAgentAlone();
        await expect(whenCalled(id, [person, agent, person])).resolves.toEqual([
          COUNTS,
          DOES_NOT,
          DOES_NOT,
        ]);
      });

      it.each([
        [
          'whose saved record is unfinished',
          (id: string): void =>
            changeMetadata(id, (entry) => {
              entry.markerWritePending = true;
            }),
        ],
        [
          'that is gone',
          (id: string): void => {
            deleteStoredPipeline(id);
          },
        ],
        [
          'that a person saved with another text meanwhile',
          async (id: string): Promise<void> => workflowSavedByPerson(id),
        ],
      ])('%s when it starts', async (_what, change) => {
        const id = await personsSchedule('full-access');
        const helper = await byPersonAlone();
        await expect(
          whenCalled(id, [helper], () => change(helper)),
        ).resolves.toEqual([DOES_NOT]);
      });
    });

    it("counts as a person's when they schedule a workflow an agent wrote earlier, until an agent edits it", async () => {
      const made = await dispatchAgentAction(
        {
          type: 'pipeline.create',
          rawYaml: [
            'pipeline:',
            '  name: Written by an agent',
            '  scope: global',
            '  on: dispatch',
            '  jobs:',
            '    say:',
            '      steps:',
            '        - uses: builtin/agent-prompt',
            '          with:',
            '            prompt: Report',
            '',
          ].join('\n'),
        },
        goldenWorktreeActionRuntime(world.worktreePath),
      );
      taken(made);
      const pipelineId = /"pipeline":\{"id":"([^"]+)"/.exec(
        JSON.stringify(made),
      )?.[1];
      if (!pipelineId) throw new Error(`No workflow: ${JSON.stringify(made)}`);
      const created = await createAutomationFromForm(
        {
          name: 'Runs it',
          enabled: true,
          schedule,
          action: {
            type: 'worktree_pipeline',
            target: { kind: 'global' },
            pipelineId,
            pipelineName: 'Written by an agent',
          },
        },
        undefined,
        BY_FORM,
      );
      if (!created.ok || !created.activity)
        throw new Error(`Not saved: ${JSON.stringify(created)}`);
      ids.push(created.activity.id);
      expect(await countsAsPersons(created.activity.id)).toBe(true);
      await editWorkflow(created.activity.id);
      expect(await countsAsPersons(created.activity.id)).toBe(false);
    });

    it("leaves a schedule's Bot limits as they were when a person saves it again", async () => {
      const service = getAutomationsService();
      const id = await personsSchedule();
      taken(
        await byAgent(id, { action: { ...message, prompt: 'Another report' } }),
      );
      const limits = async (): Promise<unknown> => {
        const [found] = (await service.allActivities()).filter(
          (activity) => activity.id === id,
        );
        return found && scheduleRunBotRecord(found);
      };
      const before = await limits();
      await savedByPerson(id);
      await expect(limits()).resolves.toEqual(before);
    });

    it('can only be paused by an agent while it has Full access itself', async () => {
      const id = await personsSchedule('full-access');
      for (const patch of [
        { action: { ...message, prompt: 'Another report' } },
        { schedule: { ...schedule, expression: '0 10 * * *' } },
      ])
        await expect(byAgent(id, patch)).resolves.toMatchObject({
          isError: true,
        });
      await expect(byAgent(id, { enabled: false })).resolves.toMatchObject(OK);
      await expect(byAgent(id, { enabled: true })).resolves.toMatchObject({
        isError: true,
      });
    });

    it('is never made into a wait for a usage limit by an agent', async () => {
      const id = await personsSchedule();
      const waits = {
        type: 'worktree_session_prompt',
        workspaceId: GOLDEN_WORKSPACE_ID,
        worktreeId: GOLDEN_WORKTREE_ID,
        chatId: 'golden-chat',
        prompt: 'Continue',
        purpose: 'usage_limit_resume',
      };
      await expect(byAgent(id, { action: waits })).resolves.toMatchObject({
        isError: true,
      });
      await expect(
        dispatchAgentAction(
          {
            type: 'automation.create',
            input: { name: 'Wait', schedule, action: waits, enabled: true },
          },
          goldenWorktreeActionRuntime(world.worktreePath),
        ),
      ).resolves.toMatchObject({ isError: true });
    });
  });
});

registerChatResumeContinuesRunSuite(() => world);
