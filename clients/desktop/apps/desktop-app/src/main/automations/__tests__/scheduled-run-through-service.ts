import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { remoteControlDeviceIdForPublicKey } from '@canopy/core-runtime/node/vault/remote-control-device-id-record';
import type {
  AgentScheduledSend,
  ApprovalMode,
  ChatSendMessageRequest,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type { StoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import type { Pipeline } from '@canopy/execution-engine/types/pipeline';
import {
  PAIRED_DEVICE_AUTHOR,
  workflowProvenanceEvent,
} from '@canopy/protocol/pipelines';
import type { AgentRunNow } from '../automation-send';
import { notePersonCreated } from '../schedule-person-author';
import type { startPipelineExecutionFromMain } from '../../pipelines/pipeline-handlers';

const AT = '2026-12-26T09:00:00.000Z';

function deviceOf(fill: number): { deviceId: string; publicKey: string } {
  const key = Buffer.alloc(32, fill);
  const deviceId = remoteControlDeviceIdForPublicKey(key);
  if (deviceId === null) throw new Error('The test key is invalid.');
  return { deviceId, publicKey: key.toString('base64url') };
}

export const PHONE = deviceOf(7);

export async function savePairedDevice(
  workspaceIds: readonly string[] | undefined,
): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'paired-run-')));
  await writePairedDevice(root, workspaceIds);
  return root;
}

export async function writePairedDevice(
  root: string,
  workspaceIds: readonly string[] | undefined,
): Promise<void> {
  await mkdir(join(root, 'remote-control'), { recursive: true, mode: 0o700 });
  await writeFile(
    join(root, 'remote-control', 'host.json'),
    JSON.stringify({
      version: 1,
      enabled: true,
      host: { ...deviceOf(1), createdAt: AT },
      devices:
        workspaceIds === undefined
          ? []
          : [{ ...PHONE, label: 'Phone', pairedAt: AT, workspaceIds }],
    }),
    { mode: 0o600 },
  );
}
const RUN_ID = 'run-1';
const REPORT = { name: 'Report', jobs: {} } as Pipeline;

export const SCHEDULED_CHAT = {
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};

export function scheduledAppMessage(
  botModeOrigins: StoredBotModeOrigins,
): Pick<
  ChatSendMessageRequest,
  | 'text'
  | 'initiationSource'
  | 'automationName'
  | 'nativeAutomationScheduleId'
  | 'approvalMode'
  | 'botModeOrigins'
> {
  return {
    text: 'Write the report',
    initiationSource: 'automation',
    automationName: 'Morning report',
    nativeAutomationScheduleId: 'schedule-1',
    approvalMode: 'ask',
    botModeOrigins,
  };
}

export interface ScheduledRunSetup {
  readonly author?: AgentRunNow;
  readonly savedByPerson?: true;
  readonly runNow?: AgentRunNow;
  readonly agentScheduledSend?: AgentScheduledSend;
  readonly coreDaemonTakesAgentSchedule?: true;
  readonly runsWorkflow?: true;
  readonly keptInApp?: true;
  readonly startsNewChat?: true;
  readonly takenOver?: 'same schedule' | 'changed schedule';
  readonly pairedDevice?: {
    readonly script?: string;
    readonly picksProject?: true;
    readonly where?: string;
    readonly projects?: readonly string[];
    readonly saved?: 'without the device' | 'made in the app';
    readonly startsNewTask?: true;
  };
  readonly scheduleRemoved?: true;
  readonly fromWebhook?: true;
  readonly names?: ApprovalMode | 'no mode';
}

type WorkflowRunOptions = Parameters<
  typeof startPipelineExecutionFromMain
>[0]['options'];

export interface ScheduledRunOutcome {
  readonly inApp: readonly ChatSendMessageRequest[];
  readonly inCoreDaemon: readonly ChatSendMessageRequest[];
  readonly savedModes: readonly ApprovalMode[];
  readonly workflows: readonly WorkflowRunOptions[];
  readonly ends: readonly unknown[];
  readonly tasksCreated: number;
}

export async function runScheduleThroughService({
  author,
  savedByPerson,
  runNow,
  keptInApp,
  startsNewChat,
  agentScheduledSend,
  coreDaemonTakesAgentSchedule,
  runsWorkflow,
  takenOver,
  pairedDevice,
  scheduleRemoved,
  fromWebhook,
  names = 'ask',
}: ScheduledRunSetup): Promise<ScheduledRunOutcome> {
  const [
    { AutomationsService },
    chats,
    daemonSend,
    gate,
    settings,
    { PICKED_ROUTE },
    owner,
    owners,
    policy,
    billing,
    reads,
    approvals,
    registry,
    overlay,
    prompts,
    override,
    readers,
    preferences,
    { DEFAULT_PREFERENCES },
    models,
    projects,
    pipelines,
    holds,
    metadata,
    agentSchedules,
    paths,
    sidebar,
    { workflowWebhookDefinitionRevision },
  ] = await Promise.all([
    import('../service'),
    import('../../services/chat-service'),
    import('../../canopy-runtime/daemon-automation-run-send'),
    import('../../services/chat-state-construction-gate'),
    import('../../lib/stored-send-settings'),
    import('../../canopy-runtime/chat-send-route-facts'),
    import('../../canopy-runtime/electron-daemon-owner'),
    import('../../agents/work-owner'),
    import('../../lib/model-policy-state'),
    import('../../lib/send-billing-refusal'),
    import('../../services/session-chat-scope-reads'),
    import('../../lib/approval-mode-resolution'),
    import('../../lib/usage-limited-chats-registry'),
    import('../../plugins/global-plugin-overlay'),
    import('../../lib/configured-prompt-resolution'),
    import('../../agent-messaging/turn-override'),
    import('../../lib/chat-tabs-reader'),
    import('../../lib/preferences-store'),
    import('@canopy/desktop-shared/node/preferences/defaults'),
    import('../../agents/agent-default-model'),
    import('../../agent-actions/desktop-project-bot-port'),
    import('../../pipelines/pipeline-handlers'),
    import('../schedule-fail-closed-hold'),
    import('../../pipelines/pipeline-local-metadata-store'),
    import('../agent-schedule-send'),
    import('../../lib/paths'),
    import('../../lib/sidebar-items'),
    import('@canopy/core-runtime/node/pipeline/workflow-webhooks'),
  ]);
  const chat = SCHEDULED_CHAT;
  const inApp: ChatSendMessageRequest[] = [];
  const inCoreDaemon: ChatSendMessageRequest[] = [];
  const savedModes: ApprovalMode[] = [];
  const workflows: WorkflowRunOptions[] = [];
  const ends: unknown[] = [];
  let tasksCreated = 0;
  const spies = [
    jest.spyOn(gate, 'isChatStateConstructionAdmitted').mockReturnValue(false),
    jest.spyOn(settings, 'withStoredSendSettings').mockImplementation((send) =>
      Promise.resolve({
        ...send,
        [PICKED_ROUTE]: keptInApp ? 'main' : 'daemon',
      }),
    ),
    jest
      .spyOn(daemonSend, 'savedSecretsKeepInMain')
      .mockResolvedValue(undefined),
    jest
      .spyOn(daemonSend, 'daemonServesAutomationRuns')
      .mockResolvedValue(true),
    jest
      .spyOn(daemonSend, 'sendAutomationRunThroughDaemon')
      .mockImplementation(({ request, savedApprovalMode }) => {
        inCoreDaemon.push(request);
        savedModes.push(savedApprovalMode);
        return Promise.resolve();
      }),
    jest.spyOn(owner, 'unservedTurnBilling').mockResolvedValue(undefined),
    jest.spyOn(owners, 'prepareSessionWorkOwner').mockReturnValue({
      owner: Promise.resolve({ kind: 'personal' }),
      commit: () => true,
    }),
    jest.spyOn(policy, 'isModelBlockedByStoredPolicy').mockResolvedValue(false),
    jest.spyOn(billing, 'resolveSendBillingRefusal').mockResolvedValue(null),
    jest
      .spyOn(reads, 'readSessionChatScope')
      .mockResolvedValue({ tabsFile: { tabs: [] } } as never),
    jest
      .spyOn(approvals, 'resolvePersistedApprovalMode')
      .mockResolvedValue('ask'),
    jest.spyOn(registry, 'clearUsageLimitedChat').mockResolvedValue(undefined),
    jest
      .spyOn(chats, 'assertWorktreeChatSendNotSplitLocked')
      .mockReturnValue(chat),
    jest.spyOn(chats, 'buildExistingTabDispatchOptions').mockResolvedValue({
      providerType: 'codex',
      executionHarness: 'codex',
      model: 'gpt-5.3-codex',
      deferredToolsAllowed: false,
      planMode: false,
    }),
    jest
      .spyOn(chats, 'sendWorktreeChatMessage')
      .mockImplementation((request) => {
        inApp.push(request as ChatSendMessageRequest);
        return Promise.resolve({ ok: true, chatId: chat.chatId });
      }),
    jest.spyOn(override, 'resolveChatTurnOverride').mockResolvedValue({
      version: 1,
      ...(names !== 'no mode' && { approvalMode: names }),
    }),
    jest
      .spyOn(overlay, 'resolveBackgroundChatPluginSelections')
      .mockResolvedValue(undefined),
    jest
      .spyOn(prompts, 'resolveConfiguredPrompt')
      .mockImplementation(({ prompt }) => Promise.resolve({ prompt })),
    jest
      .spyOn(readers, 'withMainHostedChatReads')
      .mockImplementation((_chat, read) => Promise.resolve(read())),
    jest
      .spyOn(projects, 'admitScheduledProjectMessage')
      .mockResolvedValue(undefined),
    jest.spyOn(holds, 'isRollbackBlocked').mockReturnValue(false),
    jest
      .spyOn(pipelines, 'startPipelineExecutionFromMain')
      .mockImplementation(({ options }) => {
        workflows.push(options);
        return Promise.resolve({
          success: true,
          data: { id: 'execution-1' },
        } as never);
      }),
  ];
  if (coreDaemonTakesAgentSchedule)
    spies.push(
      jest
        .spyOn(agentSchedules, 'sendAgentScheduleInCoreDaemon')
        .mockImplementation((request) => {
          inCoreDaemon.push(request as ChatSendMessageRequest);
          return Promise.resolve({ chatId: chat.chatId });
        }) as never,
    );
  if (startsNewChat)
    spies.push(
      jest
        .spyOn(preferences, 'readPreferencesFile')
        .mockResolvedValue(DEFAULT_PREFERENCES) as never,
      jest
        .spyOn(models, 'assertAgentModelAdmission')
        .mockResolvedValue(undefined) as never,
    );
  const service = new AutomationsService();
  service.configure({ getMainWindow: () => null } as never);
  const internal = service as unknown as Record<string, () => Promise<unknown>>;
  for (const [name, answer] of [
    ['ensureFile', { activities: [], recentRuns: [] }],
    ['assertTargetCompatibility', undefined],
    ['authorizePromptPlugins', undefined],
    ['resolveExistingWorktreeTarget', chat.worktreeId],
    ['automationPipelinePackage', undefined],
    ['resolvePipelineSelection', { pipeline: REPORT }],
  ] as const)
    spies.push(jest.spyOn(internal, name).mockResolvedValue(answer) as never);
  spies.push(
    jest
      .spyOn(internal, 'isActivityHeldFailClosed')
      .mockReturnValue(false as never) as never,
    jest
      .spyOn(internal, 'assertRunnableTriggers')
      .mockReturnValue(undefined as never) as never,
    jest
      .spyOn(internal, 'nativeDispatchCommitGuard')
      .mockReturnValue((() => undefined) as never) as never,
  );
  const activity: ScheduledActivity = {
    id: 'schedule-1',
    name: 'Morning report',
    enabled: true,
    schedule: { kind: 'one_time', runAt: AT, timezone: 'local' },
    action: startsNewChat
      ? {
          type: 'worktree_prompt',
          workspaceId: chat.projectId,
          existingWorktreeId: chat.worktreeId,
          prompt: 'Write the report',
          purpose: 'scheduled_task',
          model: 'gpt-6-luna',
          approvalMode: 'ask',
        }
      : runsWorkflow
        ? {
            type: 'worktree_pipeline',
            ...(pairedDevice?.startsNewTask
              ? {
                  workspaceId: chat.projectId,
                  target: { kind: 'new_worktree' },
                }
              : { target: { kind: 'global' } }),
            pipelineId: 'report',
            pipelineSource: takenOver ? 'user' : 'bundled',
            ...(pairedDevice !== undefined && {
              inputs: {
                who: '$(touch pwned)',
                ...(pairedDevice.where !== undefined && {
                  where: pairedDevice.where,
                }),
              },
            }),
          }
        : {
            type: 'worktree_session_prompt',
            workspaceId: chat.projectId,
            worktreeId: chat.worktreeId,
            chatId: chat.chatId,
            prompt: 'Write the report',
            purpose: 'scheduled_send',
            ...(author && { approvalMode: 'ask' }),
          },
    ...(!author &&
      !agentScheduledSend && { targetRequirement: { contexts: ['cowork'] } }),
    ...(agentScheduledSend && { agentScheduledSend }),
    createdAt: AT,
    updatedAt: AT,
    ...(author && {
      agentAuthor: {
        chat: {
          projectId: 'author-project',
          worktreeId: 'author-worktree',
          chatId: 'author-chat',
        },
        recordedAt: AT,
        ...author,
      },
    }),
  } as never;
  if (runsWorkflow && !scheduleRemoved)
    spies.push(
      jest
        .spyOn(internal, 'ensureFile')
        .mockResolvedValue({ activities: [activity], recentRuns: [] }) as never,
    );
  if (takenOver)
    spies.push(
      jest.spyOn(metadata, 'readPipelineLocalMetadata').mockReturnValue({
        personAuthoredAt: '2026-12-26T10:00:00.000Z',
      }) as never,
      jest.spyOn(internal, 'ensureFile').mockResolvedValue({
        activities:
          takenOver === 'same schedule'
            ? [{ ...activity, action: structuredClone(activity.action) }]
            : [{ ...activity, action: { ...activity.action, inputs: {} } }],
        recentRuns: [],
      }) as never,
    );
  let dataRoot: string | undefined;
  if (pairedDevice !== undefined) {
    dataRoot = await savePairedDevice(pairedDevice.projects);
    const { script = 'ls', picksProject, saved } = pairedDevice;
    const where = picksProject
      ? '{ type: string, hint-picker: project }'
      : '{ type: string }';
    const stored = {
      ...activity,
      ...(saved !== 'made in the app' && {
        workflowProvenance: {
          events: [workflowProvenanceEvent('created', PAIRED_DEVICE_AUTHOR)],
        },
        ...(saved === undefined && { createdByDeviceId: PHONE.deviceId }),
      }),
    };
    spies.push(
      jest.spyOn(paths, 'getDataDir').mockReturnValue(dataRoot) as never,
      jest.spyOn(internal, 'resolvePipelineSelection').mockResolvedValue({
        pipeline: parsePipelineText(
          [
            'name: Report',
            'scope: global',
            'on:',
            '  dispatch:',
            '    inputs:',
            '      who: { type: string }',
            `      where: ${where}`,
            'jobs:',
            '  report:',
            '    steps:',
            `      - { env: { WHO: "\${{ inputs.who }}" }, run: ${JSON.stringify(script)} }`,
          ].join('\n'),
        ),
      }) as never,
      jest.spyOn(internal, 'ensureFile').mockResolvedValue({
        activities: [stored],
        recentRuns: [],
      }) as never,
      jest.spyOn(sidebar, 'readAllSidebarItems').mockResolvedValue({
        items: [
          {
            id: chat.projectId,
            type: 'single-repo',
            repoPath: dataRoot,
            worktrees: [],
          },
        ],
      } as never) as never,
      jest.spyOn(internal, 'createReadyWorktree').mockImplementation(() => {
        tasksCreated += 1;
        return Promise.reject(new Error('The task stops here.'));
      }) as never,
      jest
        .spyOn(internal, 'authorizeBackgroundRun')
        .mockResolvedValue(undefined) as never,
      jest
        .spyOn(internal, 'refuseRetiredChatSchedule')
        .mockResolvedValue(undefined) as never,
      jest
        .spyOn(internal, 'completeRun')
        .mockImplementation((...args: unknown[]) => {
          ends.push(args[2]);
          return Promise.resolve(null);
        }) as never,
      jest
        .spyOn(internal, 'markRunAwaitingWorkflow')
        .mockResolvedValue(null) as never,
    );
  }
  if (savedByPerson) notePersonCreated(activity, { personEditor: true });
  const execute = async (background: boolean): Promise<void> => {
    await service['executeAction'](activity, undefined, background, RUN_ID);
  };
  try {
    if (runNow) {
      const run = { id: RUN_ID, status: 'success' };
      spies.push(
        jest.spyOn(internal, 'enqueueMutation').mockResolvedValue({
          ok: true,
          activityId: activity.id,
          runId: RUN_ID,
          enabledIntentRevision: 0,
          releaseTarget: () => undefined,
        }) as never,
        jest
          .spyOn(internal, 'finishRun')
          .mockImplementation(() => execute(false).then(() => run)) as never,
      );
      const caller = { agent: true as const, ...runNow };
      const answer = await service.runNow(
        { id: activity.id },
        undefined,
        undefined,
        caller,
      );
      if (!answer.ok) throw new Error(answer.error);
    } else if (fromWebhook)
      await service.startWebhookWorkflow({
        action: activity.action,
        executionId: 'execution-1',
        definitionRevision: workflowWebhookDefinitionRevision(REPORT, null),
        initiator: { kind: 'webhook', bindingId: 'binding', runId: RUN_ID },
      } as never);
    else if (pairedDevice !== undefined)
      await service['finishRun'](activity.id, RUN_ID, 0, false);
    else await execute(true);
    return { inApp, inCoreDaemon, savedModes, workflows, ends, tasksCreated };
  } finally {
    if (dataRoot !== undefined)
      await rm(dataRoot, { recursive: true, force: true });
    for (const spy of spies) spy.mockRestore();
    await service.dispose();
  }
}
