import { cp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { getBundledActionsDir } from '@canopy/execution-engine/node/pipelines/config-paths';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import type {
  ChatSendMessageRequest,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { waitForExecution } from '../../__tests__/pipeline-golden/executions';
import {
  GOLDEN_WORKSPACE_ID,
  GOLDEN_WORKTREE_ID,
  type GoldenWorld,
} from '../../__tests__/pipeline-golden/world';
import * as work from '../../canopy-runtime/daemon-chat-work';
import * as usage from '../../ipc/usage-limited-chats';
import { getExecutionAccounting } from '../../execution-accounting';
import * as committed from '../../lib/committed-chat-scope';
import { getDataDir } from '../../lib/paths';
import * as resumeReads from '../../lib/resume-chat-reads';
import * as limited from '../../lib/usage-limited-chats-registry';
import { continueNotedRunsAtStartup } from '../../pipelines/chat-resume-continues-run';
import { createElectronExecutionRuntime } from '../../pipelines/execution-runtime';
import * as hostSend from '../../pipelines/host-send-agent-message';
import * as hostTasks from '../../pipelines/host-task-resolution';
import * as ownerPolicy from '../../pipelines/pipeline-owner-policy';
import * as registry from '../../pipelines/pipeline-execution-registry';
import { startPipelineExecutionFromMain } from '../../pipelines/pipeline-handlers';
import * as chatTarget from '../../project-discovery/chat-target';
import * as turnReply from '../../project-discovery/reads/turn-reply';
import * as chats from '../../services/chat-service';
import * as gate from '../../services/chat-state-construction-gate';
import * as turnEnds from '../../services/daemon-chat-turn-ends';
import * as outcomes from '../../services/daemon-chat-turn-outcome';
import * as hostChat from '../../services/main-hosted-host-chat';
import * as served from '../../services/served-chat-dispatch';

const SCOPE = {
  projectId: GOLDEN_WORKSPACE_ID,
  worktreeId: GOLDEN_WORKTREE_ID,
};
const CHAT = 'golden-resumed-chat';
const CUT_OFF_AT = Date.parse('2026-12-30T01:15:16.000Z');
const REPLY = 'The report is ready.';
const getWindow = (): null => null;

const workflow = (chatId: string): string => `pipeline:
  name: Golden scheduled message
  on: dispatch
  jobs:
    chat:
      steps:
        - id: send
          uses: builtin/send-agent-message
          with:
            project_id: ${SCOPE.projectId}
            task_id: ${SCOPE.worktreeId}
            chat_id: ${chatId}
            text: Write the report
        - id: reply
          uses: builtin/wait-for-agent-reply
          with:
            project_id: ${SCOPE.projectId}
            task_id: ${SCOPE.worktreeId}
            chat_id: ${chatId}
            message_id: \${{ steps.send.outputs.message_id }}
            reply_timeout_minutes: 5
        - id: after
          env:
            REPLY: \${{ steps.reply.outputs.reply_text }}
          run: echo "$REPLY" >> "$AFTER"
`;

async function until(what: string, done: () => unknown): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Still waiting: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const quiet = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 1_000));

export function registerChatResumeContinuesRunSuite(
  goldenWorld: () => GoldenWorld,
): void {
  const posix = process.platform === 'win32' ? describe.skip : describe;
  posix('a run whose chat turn was cut off when the app quit', () => {
    let tab: Pick<PersistedChatTab, 'interruptedTurns' | 'turnEnds'>;
    let messages: PersistedChatMessage[];
    let sends: string[];
    let started: string[];
    let resumes: ChatSendMessageRequest[];
    let counter = 0;
    const listeners = new Set<() => void>();
    const executionsDir = (): string =>
      createElectronExecutionRuntime().executionsDir;
    const after = (): string => join(goldenWorld().root, 'resumed-after.txt');
    const notes = (): string => join(getDataDir(), 'chat-resume-runs.json');

    const chatChanged = (): void => {
      for (const listener of [...listeners]) listener();
    };
    const say = (id: string): void => {
      messages.push({
        id,
        role: 'user',
        timestamp: CUT_OFF_AT - 1_000,
        userMessageSource: 'human',
        blocks: [{ type: 'text', text: 'Write the report' }],
      });
    };
    const accept = (id: string, of: string): void => {
      tab.interruptedTurns = {
        ...tab.interruptedTurns,
        [of]: { resumedBy: id },
      };
      chatChanged();
    };
    const end = (id: string): void => {
      tab.turnEnds = {
        ...tab.turnEnds,
        [id]: { outcome: 'completed', endedAt: Date.now() },
      };
      chatChanged();
    };

    const stateOf = (id: string): Promise<ExecutionState> =>
      waitForExecution(executionsDir(), id, [
        'pending',
        'running',
        'paused',
        'success',
        'failure',
        'cancelled',
      ]);
    const replyStep = (
      state: ExecutionState,
    ): ExecutionState['jobs'][string]['steps'][string] | undefined =>
      state.jobs.chat?.steps.reply;
    const pinned = async (id: string): Promise<boolean> => {
      const host = join(executionsDir(), id, 'host');
      const steps = await readdir(host).catch(() => []);
      const found = await Promise.all(
        steps.map((step) =>
          readFile(join(host, step, 'binding.json')).then(
            () => true,
            () => false,
          ),
        ),
      );
      return found.includes(true);
    };
    const quit = async (id: string): Promise<ExecutionState> => {
      await registry.getActiveExecutionHandle(id)?.pauseForShutdown?.();
      await until(`${id} left the app`, () => !registry.hasActiveExecution(id));
      const state = await stateOf(id);
      expect(state.status).toBe('paused');
      return state;
    };
    const cutOffRun = async (
      options: { chatId?: string; beforePin?: true } = {},
    ): Promise<{ id: string; turnId: string; state: ExecutionState }> => {
      const source = workflow(options.chatId ?? CHAT);
      const result = await startPipelineExecutionFromMain({
        pipeline: parsePipelineText(source),
        getWindow,
        options: {
          pipelineId: await goldenWorld().saveUserPipeline(
            source,
            `chat-resume-${(counter += 1)}`,
          ),
          cwd: goldenWorld().worktreePath,
          scope: 'worktree',
          ...SCOPE,
          target: {
            scope: 'worktree',
            workspace_id: SCOPE.projectId,
            worktree_id: SCOPE.worktreeId,
            path: goldenWorld().worktreePath,
            created: false,
          },
          env: { AFTER: after() },
        },
      });
      if (!result.success) throw new Error(result.error);
      const { id } = result.data;
      started.push(id);
      await until('the message is sent', () =>
        sends.some((sent) => sent.startsWith(id)),
      );
      const turnId = `${id}-message`;
      if (options.beforePin)
        await until('the reply step runs', async () =>
          ['running'].includes(replyStep(await stateOf(id))?.status ?? ''),
        );
      else await until('the reply step knows its turn', () => pinned(id));
      const state = await quit(id);
      tab.interruptedTurns = { ...tab.interruptedTurns, [turnId]: {} };
      if (!messages.some((message) => message.id === turnId)) say(turnId);
      return { id, turnId, state };
    };
    const target = { ...SCOPE, chatId: CHAT };
    const pressResume = (): ReturnType<
      typeof usage.handleResumeUsageLimitedChats
    > => usage.handleResumeUsageLimitedChats({ targets: [target] }, getWindow);
    const resumeTurn = (): string => {
      const id = resumes.at(-1)?.userMessageId;
      if (!id) throw new Error('No Resume was sent.');
      return id;
    };
    const acceptsResumes = (): jest.SpyInstance =>
      jest
        .spyOn(chats, 'dispatchLocalWorktreeChatMessage')
        .mockImplementation((request) => {
          resumes.push(request);
          const of = request.autoResume?.resumesUserMessageId;
          if (!of) throw new Error('The Resume names no turn.');
          accept(request.userMessageId, of);
          return Promise.resolve();
        });
    const lines = async (): Promise<string[]> =>
      (await readFile(after(), 'utf8').catch(() => ''))
        .split('\n')
        .filter(Boolean);
    const expectWentOnOnce = async (id: string): Promise<void> => {
      await until(
        'the run goes on',
        async () =>
          registry.getActiveExecutionHandle(id) !== undefined &&
          (await stateOf(id)).status === 'running',
      );
      await until('the run takes one place', () => {
        const places = getExecutionAccounting().familyStatus().pipeline;
        return places.active + places.pending === 1;
      });
      end(resumeTurn());
      const done = await waitForExecution(executionsDir(), id, [
        'success',
        'failure',
      ]);
      expect(replyStep(done)?.outputs).toMatchObject({
        reply_state: 'completed',
        reply_text: REPLY,
      });
      expect(done.status).toBe('success');
      await quiet();
      expect(sends.filter((sent) => sent.startsWith(id))).toHaveLength(1);
      expect(await lines()).toEqual([REPLY]);
      expect(resumes).toHaveLength(1);
    };
    const expectStaysPaused = async (before: ExecutionState): Promise<void> => {
      await quiet();
      expect(registry.hasActiveExecution(before.id)).toBe(false);
      const now = await stateOf(before.id);
      expect(now.status).toBe('paused');
      expect(now.status_reasons).toEqual(before.status_reasons);
      expect(await lines()).toEqual([]);
    };
    const change = async (
      id: string,
      edit: (state: ExecutionState) => void,
    ): Promise<ExecutionState> => {
      const file = join(executionsDir(), `${id}.json`);
      const state = JSON.parse(await readFile(file, 'utf8')) as ExecutionState;
      edit(state);
      await writeFile(file, JSON.stringify(state));
      return stateOf(id);
    };

    const actions = ['send-agent-message', 'wait-for-agent-reply'];
    beforeAll(async () => {
      for (const action of actions)
        await cp(
          resolve('packages/desktop-shared/resources/actions', action),
          join(getBundledActionsDir(), action),
          { recursive: true },
        );
    });
    afterAll(async () => {
      for (const action of actions)
        await rm(join(getBundledActionsDir(), action), { recursive: true });
    });

    beforeEach(async () => {
      tab = {};
      messages = [];
      sends = [];
      started = [];
      resumes = [];
      await rm(after(), { force: true });
      await rm(notes(), { force: true });
      const readChat = (): ReturnType<
        typeof committed.readCommittedChatTurns
      > =>
        Promise.resolve({
          revision: 1,
          tabsFile: {
            version: 1,
            activeTabId: CHAT,
            tabs: [
              {
                id: CHAT,
                title: 'Report',
                providerType: 'claude',
                messages: [],
                ...tab,
              } as unknown as PersistedChatTab,
            ],
          },
          runtimeByChatId: {},
          archivedTabs: [],
          launchAttempts: [],
          attemptsDropped: false,
        });
      jest
        .spyOn(committed, 'readCommittedChatTurns')
        .mockImplementation(readChat);
      jest
        .spyOn(outcomes.electronDaemonTurnReads, 'committed')
        .mockImplementation(readChat);
      jest
        .spyOn(outcomes.electronDaemonTurnReads, 'transcript')
        .mockImplementation(() => Promise.resolve(messages));
      jest
        .spyOn(outcomes.electronDaemonTurnReads, 'queue')
        .mockResolvedValue({ snapshots: [], runningChatIds: new Set() });
      jest
        .spyOn(turnEnds, 'onDaemonChatScopeChanged')
        .mockImplementation((_scope, listener) => {
          listeners.add(listener);
          return (): void => {
            listeners.delete(listener);
          };
        });
      jest
        .spyOn(ownerPolicy, 'assertPipelineHostTargetOwner')
        .mockResolvedValue(undefined);
      jest.spyOn(hostTasks, 'resolveTask').mockResolvedValue({
        target: {
          kind: 'project',
          projectId: SCOPE.projectId,
          taskId: SCOPE.worktreeId,
          workspaceType: 'single-repo',
        },
        scope: null,
      });
      jest
        .spyOn(chatTarget, 'resolveAuthorizedChatRead')
        .mockImplementation((address) =>
          Promise.resolve({
            scope: {
              workspaceId: SCOPE.projectId,
              worktreeId: SCOPE.worktreeId,
              chatId: address.chatId,
            },
          } as unknown as chatTarget.AuthorizedChatRead),
        );
      jest.spyOn(turnReply, 'readTurnReply').mockResolvedValue({
        kind: 'reply',
        reply: {
          messageId: 'reply-1',
          text: REPLY,
          fullText: REPLY,
          truncated: false,
        },
      });
      jest
        .spyOn(hostSend, 'runSendAgentMessageHostAction')
        .mockImplementation((inputs, { executionId }) => {
          const messageId = `${executionId}-message`;
          const chatId = 'chatId' in inputs ? String(inputs.chatId) : CHAT;
          sends.push(messageId);
          if (!holdPins) say(messageId);
          return Promise.resolve({
            status: 'success',
            outputs: { state: 'sent', chat_id: chatId, message_id: messageId },
            chatSend: {
              version: 1,
              address: {
                kind: 'project',
                projectId: SCOPE.projectId,
                taskId: SCOPE.worktreeId,
                chatId,
              },
              userMessageId: messageId,
              state: 'sent',
              chatCreated: false,
              acceptedAt: new Date().toISOString(),
            },
          });
        });
      jest
        .spyOn(gate, 'isChatStateConstructionAdmitted')
        .mockReturnValue(false);
      jest.spyOn(limited, 'readUsageLimitedChats').mockImplementation(() => {
        const cutOff = Object.entries(tab.interruptedTurns ?? {}).findLast(
          ([, turn]) => !turn.resumedBy && !turn.abandoned,
        )?.[0];
        return Promise.resolve(
          cutOff === undefined
            ? []
            : [
                {
                  ...target,
                  provider: 'claude' as const,
                  detectedAt: CUT_OFF_AT,
                  resumeReason: 'app_shutdown' as const,
                  interruptedUserMessageId: cutOff,
                  workspaceName: 'Golden',
                  chatTitle: 'Report',
                },
              ],
        );
      });
      jest.spyOn(limited, 'clearUsageLimitedChat').mockResolvedValue(undefined);
      jest.spyOn(served, 'mainSendsIntoServedChats').mockReturnValue(false);
      jest.spyOn(hostChat, 'hasMainHostedLiveSession').mockReturnValue(true);
      jest.spyOn(hostChat, 'readMainHostedHostChat').mockResolvedValue({
        tab: { id: CHAT, providerType: 'claude' } as PersistedChatTab,
        options: { providerType: 'claude', model: 'claude-sonnet-4-5' },
      });
      jest.spyOn(hostChat, 'readMainHostedChatTail').mockImplementation(() => {
        const cutOff = Object.entries(tab.interruptedTurns ?? {}).findLast(
          ([, turn]) => !turn.resumedBy && !turn.abandoned,
        )?.[0];
        return Promise.resolve(messages.filter(({ id }) => id === cutOff));
      });
      jest.spyOn(resumeReads, 'daemonResumeChatBusy').mockResolvedValue(false);
      jest
        .spyOn(resumeReads, 'expiredResumeSession')
        .mockResolvedValue(undefined);
      jest.spyOn(work, 'readDaemonStartingTurns').mockResolvedValue({
        runningChatIds: [],
        backgroundWorkChatIds: [],
        launchingChatIds: [],
        anyChatLaunching: false,
      });
    });
    let holdPins = false;
    afterEach(async () => {
      holdPins = false;
      for (const id of started) {
        await until(`${id} ended`, async () => {
          await registry.getActiveExecutionHandle(id)?.cancel();
          return !registry.hasActiveExecution(id);
        });
      }
      listeners.clear();
      jest.restoreAllMocks();
    });

    it('goes on after Resume in the chat and gets the reply of the resumed turn once', async () => {
      const { id } = await cutOffRun();
      acceptsResumes();
      expect(await pressResume()).toMatchObject({ resumedCount: 1 });
      await expectWentOnOnce(id);
    });

    it('goes on when the app quit before the reply step had saved its turn', async () => {
      holdPins = true;
      const { id } = await cutOffRun({ beforePin: true });
      expect(await pinned(id)).toBe(false);
      acceptsResumes();
      await pressResume();
      await expectWentOnOnce(id);
    });

    it.each(['the chat first', 'the workflow first', 'both at once'])(
      'runs no step twice when both are resumed from Home, %s',
      async (order) => {
        const { id, state } = await cutOffRun();
        acceptsResumes();
        const chat = { kind: 'chat' as const, ...target };
        const run = {
          kind: 'pipeline' as const,
          executionId: id,
          statusReasonIds: state.status_reasons.map((reason) => reason.id),
        };
        const resume = (
          ...targets: (typeof chat | typeof run)[]
        ): ReturnType<typeof usage.handleResumeUsageLimitedSessions> =>
          usage.handleResumeUsageLimitedSessions({ targets }, getWindow);
        const results =
          order === 'both at once'
            ? await Promise.all([resume(chat), resume(run)])
            : [
                order === 'the chat first'
                  ? await resume(chat, run)
                  : await resume(run, chat),
              ];
        expect(results.flatMap(({ failedTargets }) => failedTargets)).toEqual(
          [],
        );
        await expectWentOnOnce(id);
      },
    );

    it.each<[string, (state: ExecutionState) => void]>([
      [
        'a person paused',
        (state): void => {
          for (const reason of state.status_reasons) {
            reason.kind = 'action_paused';
            reason.code = 'action_requested_pause';
          }
        },
      ],
      [
        'also waits for a usage limit',
        (state): void => {
          const [first] = state.status_reasons;
          if (first)
            state.status_reasons.push({
              ...first,
              id: '3f0c1d9e-6a0b-4c55-9d0e-0a7e5f1c2b3d',
              kind: 'provider_usage_limit',
              code: 'usage_limit_exceeded',
            });
        },
      ],
    ])('leaves a run that %s paused', async (_what, edit) => {
      const { id } = await cutOffRun();
      const before = await change(id, edit);
      acceptsResumes();
      expect(await pressResume()).toMatchObject({ resumedCount: 1 });
      await expectStaysPaused(before);
    });

    it('goes on with only the run that waits on the resumed turn', async () => {
      const earlier = await cutOffRun();
      tab.interruptedTurns = { [earlier.turnId]: { abandoned: true } };
      const elsewhere = await cutOffRun({ chatId: 'golden-other-chat' });
      delete tab.interruptedTurns[elsewhere.turnId];
      const { id } = await cutOffRun();
      acceptsResumes();
      await pressResume();
      await expectWentOnOnce(id);
      for (const { state } of [earlier, elsewhere]) {
        expect(registry.hasActiveExecution(state.id)).toBe(false);
        expect((await stateOf(state.id)).status_reasons).toEqual(
          state.status_reasons,
        );
      }
    });

    it('stays paused after a refused Resume and one that never starts, and goes on with the next', async () => {
      const { id, turnId, state } = await cutOffRun();
      const send = jest
        .spyOn(chats, 'dispatchLocalWorktreeChatMessage')
        .mockRejectedValueOnce(new Error('The chat was not resumed.'))
        .mockResolvedValue(undefined);
      expect(await pressResume()).toMatchObject({ resumedCount: 0 });
      chatChanged();
      await expectStaysPaused(state);
      expect(await pressResume()).toMatchObject({ resumedCount: 1 });
      chatChanged();
      await expectStaysPaused(state);
      expect(tab.interruptedTurns).toEqual({ [turnId]: {} });
      send.mockRestore();
      acceptsResumes();
      expect(await pressResume()).toMatchObject({ resumedCount: 1 });
      await expectWentOnOnce(id);
    });

    it('goes on at the next start when the app quit between the Resume and the run', async () => {
      const { id, turnId, state } = await cutOffRun();
      jest
        .spyOn(chats, 'dispatchLocalWorktreeChatMessage')
        .mockImplementation((request) => {
          resumes.push(request);
          return Promise.resolve();
        });
      await pressResume();
      listeners.clear();
      accept(resumeTurn(), turnId);
      await expectStaysPaused(state);
      await continueNotedRunsAtStartup(getWindow);
      await expectWentOnOnce(id);
      expect(JSON.parse(await readFile(notes(), 'utf8'))).toEqual({
        version: 1,
        runs: [],
      });
    });

    it('starts no run at the next start that nobody asked to go on', async () => {
      const { turnId, state } = await cutOffRun();
      accept('resumed-long-ago', turnId);
      end('resumed-long-ago');
      await continueNotedRunsAtStartup(getWindow);
      await expectStaysPaused(state);
    });
  });
}
