import type { WorkerAgentAppToolRunRequest } from '@canopy/protocol/canopy-core';
import type { AgentBrokerPort } from '../../agents/agent-broker-port';
import {
  APP_ADVISOR_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
} from '@canopy/protocol/chat-targets';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setChatSecretStoreForTests } from '../../agent-secrets/chat-secret-store';
import { secretStoreIn } from '../../approvals/__tests__/daemon-turn-requests-suite';
import {
  evaluateChatApproval,
  requestChatApproval,
} from '../../approvals/approval-session-registry';
import { DAEMON_TURN_REQUEST_UNHIDDEN } from '../../approvals/daemon-turn-requests';
import {
  callerBoundingApprovalMode,
  clearLiveApprovalMode,
  setLiveApprovalMode,
} from '../../approvals/live-approval-modes';
import { daemonStatedOrigins } from '../../approvals/stated-daemon-turns';
import { requestAnswersFromRenderer } from '../../canopy-tools/session-runtime';
import { setDesktopChatWaitPresence } from '../../chat-waits/desktop-chat-waits';
import { runEditorToolForDaemonTurn } from '../../pipeline-editor/daemon-editor-tools';
import { setWorkflowScopeOwnerSourcesForTesting } from '../../pipeline-editor/workflow-scope-access';
import { readTurnBotModeOrigins } from '../../bots/bot-mode-origins';
import {
  botModeHarnessRefusal,
  botModeToolRefusal,
  botModeWatchRefusal,
  worktreeToolBotModeRefusal,
  DEFAULT_BOT_MODE_GATE_DEPS,
  type BotModeGateDeps,
} from '../../app-advisor/bot-mode-gate';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '@canopy/execution-engine/lib/canopy-injected-tools';
import {
  checkHarnessForDaemonTurn,
  checkToolForDaemonTurn,
  losesFollowUpWorkInCoreDaemon,
  type DaemonTurnHarnessCheckRequest,
  type DaemonTurnToolCheckRequest,
} from '../daemon-turn-tool-check';
import { chatHasFullAccessReader } from '../../canopy-tools/set-base-branch-runtime';
import * as heldQuestions from '../main-held-questions';
import {
  DAEMON_APP_TOOL_BASE_BRANCH_NEEDS_WORKTREE,
  DAEMON_APP_TOOL_CANNOT_ASK,
  DAEMON_APP_TOOL_FAILED,
  DAEMON_APP_TOOL_LIMITS_UNKNOWN,
  DAEMON_APP_TOOL_NEEDS_WORKTREE,
  DAEMON_APP_TOOL_PROJECT_UNKNOWN,
  DAEMON_APP_TOOL_RESULT_TOO_LARGE,
  DAEMON_APP_TOOL_TURN_OVER,
  DAEMON_APP_TOOL_TURN_UNKNOWN,
  DAEMON_APP_TOOL_WRONG_CHAT,
  DAEMON_EDITOR_TOOL_WRONG_CHAT,
  runAppToolForDaemonTurn,
  type DaemonAppToolDeps,
} from '../daemon-app-tools';

const CHAT = {
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};
const REQUEST: WorkerAgentAppToolRunRequest = {
  kind: 'owner.appTool.run',
  ...CHAT,
  messageId: 'message-1',
  toolUseId: 'call-1',
  cwd: '/wt',
  approvalMode: 'ask',
  startedBy: 'person',
  botModeOrigins: [],
  tool: 'dispatch_action',
  input: { action: { type: 'models.list' } },
};

const LIMITING_BOT = `bot_${'0'.repeat(26)}` as const;

type Mode = Awaited<ReturnType<BotModeGateDeps['readMode']>>['mode'];
const depsFor = (
  mode: Mode | Error,
  change: Partial<BotModeGateDeps> = {},
): BotModeGateDeps => ({
  ...DEFAULT_BOT_MODE_GATE_DEPS,
  isEnabled: () => true,
  isShellEnabled: () => true,
  resolveActingBot: () => Promise.resolve(LIMITING_BOT),
  readContext: () => Promise.resolve({ kind: 'personal' }),
  readMode: () =>
    mode instanceof Error
      ? Promise.reject(mode)
      : Promise.resolve({
          mode,
          source: 'built-in',
          cappedByOrg: false,
          orgMaxMode: null,
        }),
  readTurnOrigins: () => Promise.reject(new Error('unexpected read')),
  readTabHoldsEgress: () => Promise.resolve(false),
  readChatAccessMode: () => Promise.resolve(null),
  isFullAccessUnconfirmed: () => Promise.resolve(false),
  ...change,
});

function registerTurnToolCheckSuite(): void {
  describe('CAN-9910: a tool that a core-daemon project turn asks the app about', () => {
    const LIMITED: DaemonTurnToolCheckRequest['turn'] = {
      kind: 'set',
      origins: [LIMITING_BOT],
    };
    const NOBODY: DaemonTurnToolCheckRequest['turn'] = {
      kind: 'set',
      origins: [],
    };
    const ask = (
      toolName: string,
      toolInput: Record<string, string | { type: string }>,
      deps: BotModeGateDeps,
      change: Partial<DaemonTurnToolCheckRequest> = {},
    ): Promise<string | null> =>
      checkToolForDaemonTurn(
        {
          action: 'owner.bots.turnToolCheck',
          chat: CHAT,
          toolName,
          toolInput,
          toolUseId: 'call-1',
          turn: LIMITED,
          approvalMode: 'ask',
          cwd: '/wt',
          ...change,
        },
        deps,
      );
    const DELEGATE = CANOPY_INJECTED_TOOL_REGISTRY.delegate_task.claudeToolName;
    const WATCH = CANOPY_INJECTED_TOOL_REGISTRY.watch_command.claudeToolName;
    const SEARCH = CANOPY_INJECTED_TOOL_REGISTRY.search_actions.claudeToolName;
    const DISPATCH =
      CANOPY_INJECTED_TOOL_REGISTRY.dispatch_action.claudeToolName;
    const EDIT = { file_path: '/wt/a.txt' };
    const TOUCH = { command: 'touch a.txt' };

    it('lets a Bot make the calls its mode allows, and no other', async () => {
      const autopilot = depsFor('autopilot');
      const reading = depsFor('read-only');
      await expect(ask('Read', EDIT, reading)).resolves.toBeNull();
      await expect(ask(SEARCH, {}, reading)).resolves.toBeNull();
      await expect(
        ask(DISPATCH, { action: { type: 'skills.list' } }, reading),
      ).resolves.toBeNull();
      await expect(
        ask(DISPATCH, { action: { type: 'pipeline.run' } }, reading),
      ).resolves.not.toBeNull();
      await expect(ask(DISPATCH, {}, reading)).resolves.not.toBeNull();
      await expect(ask('CodexGrant', {}, reading)).resolves.not.toBeNull();
      await expect(ask('Edit', EDIT, reading)).resolves.toContain('Read-only');
      await expect(ask('Bash', TOUCH, reading)).resolves.not.toBeNull();
      await expect(ask(WATCH, TOUCH, reading)).resolves.not.toBeNull();
      await expect(ask('Edit', EDIT, autopilot)).resolves.toBeNull();
      await expect(ask(DELEGATE, {}, autopilot)).resolves.toBeNull();
      await expect(
        ask(DELEGATE, {}, depsFor('decides-small-things')),
      ).resolves.not.toBeNull();
    });

    it.each<[string, Record<string, string>]>([
      ['Read', EDIT],
      ['Edit', EDIT],
      ['Bash', TOUCH],
      ['mcp__linear__create_issue', {}],
      [DELEGATE, {}],
    ])('answers %s as the check of an app turn does', async (tool, input) => {
      for (const mode of ['read-only', 'autopilot'] as const) {
        const deps = depsFor(mode, {
          readTurnOrigins: () => Promise.resolve(LIMITED),
        });
        const inApp = await botModeToolRefusal(
          { ...CHAT, chatTurn: true, cwd: '/wt', toolUseId: 'call-1' },
          tool,
          input,
          deps,
        );
        await expect(ask(tool, input, depsFor(mode))).resolves.toBe(inApp);
      }
    });

    describe('CAN-9909: a whole turn on an agent that asks about only some calls', () => {
      const SEND = {
        ...CHAT,
        userMessageId: 'm-1',
        text: 'Go on',
        botModeOrigins: [LIMITING_BOT],
      };
      const whole = (
        deps: BotModeGateDeps,
        change: Partial<DaemonTurnHarnessCheckRequest> = {},
      ): Promise<string | null> =>
        checkHarnessForDaemonTurn(
          {
            action: 'owner.bots.turnHarnessCheck',
            chat: CHAT,
            harness: 'codex',
            turn: LIMITED,
            approvalMode: 'ask',
            ...change,
          },
          deps,
        );

      it.each([
        'read-only',
        'decides-small-things',
        'autopilot',
        new Error('unread'),
      ] as const)(
        'gets the answer an app turn gets while the Bot mode is %s',
        async (mode) => {
          const deps = depsFor(mode, {
            readSendAccessMode: () => Promise.resolve('ask'),
          });
          for (const harness of ['codex', 'antigravity'] as const) {
            const inApp = await botModeHarnessRefusal(
              SEND,
              harness,
              { chatTurn: true },
              deps,
            );
            await expect(whole(depsFor(mode), { harness })).resolves.toBe(
              inApp,
            );
            expect(inApp === null).toBe(mode === 'autopilot');
          }
        },
      );

      it('starts nothing for Bots nobody can read, and sets no limit where no Bot is behind it', async () => {
        const autopilot = depsFor('autopilot');
        await expect(
          whole(autopilot, { turn: { kind: 'floor' } }),
        ).resolves.not.toBeNull();
        await expect(
          whole(depsFor('read-only'), { turn: NOBODY }),
        ).resolves.toBeNull();
        await expect(
          whole(autopilot, { chat: { ...CHAT, projectId: 'app-advisor' } }),
        ).rejects.toThrow("A Bot's own chat has another check.");
      });

      it('lifts the limit only when both the chat and the running turn are on Full access', async () => {
        const saved = (mode: 'ask' | 'full-access' | null): BotModeGateDeps =>
          depsFor('read-only', {
            readChatAccessMode: () => Promise.resolve(mode),
          });
        const full = { approvalMode: 'full-access' } as const;
        await expect(whole(saved('full-access'), full)).resolves.toBeNull();
        await expect(whole(saved('full-access'))).resolves.not.toBeNull();
        await expect(whole(saved('ask'), full)).resolves.not.toBeNull();
        await expect(whole(saved(null), full)).resolves.not.toBeNull();
      });
    });

    it('sets no limit on an unproven author that no Bot is behind, and only reads once that is unknown', async () => {
      const deps = depsFor('read-only');
      const calls: readonly [string, Record<string, string>][] = [
        ['Bash', TOUCH],
        [DELEGATE, {}],
        [WATCH, TOUCH],
      ];
      for (const [tool, input] of calls) {
        await expect(
          ask(tool, input, deps, { turn: NOBODY }),
        ).resolves.toBeNull();
        await expect(
          ask(tool, input, deps, { turn: { kind: 'floor' } }),
        ).resolves.not.toBeNull();
      }
    });

    it('refuses while the mode of the Bot cannot be read', async () => {
      const deps = depsFor(new Error('The Bot is gone.'));
      await expect(ask('Edit', EDIT, deps)).resolves.not.toBeNull();
      await expect(ask(DELEGATE, {}, deps)).resolves.not.toBeNull();
    });

    it('changes nothing for another turn of the chat that runs meanwhile', async () => {
      const seen: unknown[] = [];
      const deps = depsFor('read-only', {
        readContext: async (botId) => {
          seen.push(
            botId,
            callerBoundingApprovalMode(
              CHAT.projectId,
              CHAT.worktreeId,
              CHAT.chatId,
              'full-access',
            ),
            daemonStatedOrigins(CHAT),
          );
          return Promise.resolve({ kind: 'personal' });
        },
      });
      await expect(ask('Edit', EDIT, deps)).resolves.not.toBeNull();
      expect(seen).toEqual([
        null,
        'full-access',
        undefined,
        LIMITING_BOT,
        'full-access',
        undefined,
      ]);
    });

    it('lifts the limits on Full access only while the turn itself has it', async () => {
      const deps = depsFor('read-only', {
        readChatAccessMode: () => Promise.resolve('full-access'),
      });
      await expect(ask('Edit', EDIT, deps)).resolves.not.toBeNull();
      await expect(
        ask('Edit', EDIT, deps, { approvalMode: 'full-access' }),
      ).resolves.toBeNull();
    });

    const loses = (
      mode: Mode | Error,
      botModeOrigins?: readonly [typeof LIMITING_BOT] | readonly [],
      change?: Partial<BotModeGateDeps>,
    ): Promise<boolean> =>
      losesFollowUpWorkInCoreDaemon(
        {
          ...CHAT,
          userMessageId: 'message-1',
          text: 'Check the build',
          initiationSource: 'automation',
          ...(botModeOrigins && { botModeOrigins }),
          ...(!botModeOrigins && { botModeOriginsUnrecorded: true }),
        },
        depsFor(mode, change),
      );

    it.each(['autopilot', 'decides-small-things', 'read-only'] as const)(
      'keeps a message of a Bot on %s in the app, which lets its turn start watchers',
      async (mode) => {
        await expect(loses(mode, [LIMITING_BOT])).resolves.toBe(true);
      },
    );

    it('keeps it there while the mode cannot be read or Bot modes are off, and no message without a Bot', async () => {
      const gone = new Error('The Bot is gone.');
      await expect(loses(gone, [LIMITING_BOT])).resolves.toBe(true);
      await expect(
        loses('read-only', [LIMITING_BOT], { isEnabled: () => false }),
      ).resolves.toBe(true);
      await expect(loses(gone, [])).resolves.toBe(false);
      await expect(loses(gone)).resolves.toBe(false);
    });

    it('lets a Read-only Bot wake itself and start no delegate, which takes Autopilot', async () => {
      const { claudeToolName: wake } =
        CANOPY_INJECTED_TOOL_REGISTRY.schedule_wakeup;
      const { claudeToolName: github } =
        CANOPY_INJECTED_TOOL_REGISTRY.watch_github_items;
      const low = depsFor('read-only');
      await expect(ask(wake, {}, low)).resolves.toBeNull();
      await expect(ask(github, {}, low)).resolves.toBeNull();
      await expect(ask(DELEGATE, {}, low)).resolves.not.toBeNull();
      await expect(ask(DELEGATE, {}, depsFor('autopilot'))).resolves.toBeNull();
    });

    it('stops the command of a saved watcher once its Bot is lowered', async () => {
      const watcher = {
        projectId: CHAT.projectId,
        botModeOrigins: [LIMITING_BOT],
      };
      await expect(
        botModeWatchRefusal(watcher, depsFor('autopilot')),
      ).resolves.toBeNull();
      await expect(
        botModeWatchRefusal(watcher, depsFor('read-only')),
      ).resolves.not.toBeNull();
    });

    it("never answers for a Bot's own chat", async () => {
      await expect(
        ask('Read', EDIT, depsFor('autopilot'), {
          chat: { ...CHAT, projectId: APP_ADVISOR_PROJECT_ID },
        }),
      ).rejects.toThrow();
    });
  });
}

export function registerDaemonAppToolsSuite(): void {
  registerTurnToolCheckSuite();
  describe('a tool the app runs for a core-daemon turn (CAN-9909)', () => {
    const execute = jest.fn<
      ReturnType<DaemonAppToolDeps['execute']>,
      Parameters<DaemonAppToolDeps['execute']>
    >();
    const runEditorTool = jest.fn<
      ReturnType<DaemonAppToolDeps['runEditorTool']>,
      Parameters<DaemonAppToolDeps['runEditorTool']>
    >();
    const runningTurn = jest.fn<Promise<string | undefined>, []>();
    const chatOrigins = jest.fn<
      ReturnType<DaemonAppToolDeps['chatOrigins']>,
      Parameters<DaemonAppToolDeps['chatOrigins']>
    >();
    const { signal } = new AbortController();
    const projectType = jest.fn<
      ReturnType<DaemonAppToolDeps['projectType']>,
      []
    >();
    const readAuthority = jest.fn<
      ReturnType<DaemonAppToolDeps['readAuthority']>,
      Parameters<DaemonAppToolDeps['readAuthority']>
    >();
    const ask = jest.fn<Promise<{ decision: 'allow' | 'deny' }>, [string]>();
    const requestAnswers = jest.fn<
      ReturnType<AgentBrokerPort['requestUserAnswers']>,
      Parameters<AgentBrokerPort['requestUserAnswers']>
    >();
    const opened: string[] = [];
    const interfacePort: DaemonAppToolDeps['interfacePort'] = () =>
      Promise.resolve({
        broker: {
          requestUserAnswers: requestAnswers,
          requestSecrets: () => Promise.reject(new Error('unexpected')),
          createApprovalSession: (session) => {
            let { mode } = session;
            let live = true;
            opened.push(`${session.chatId} in ${session.workspaceRoot}`);
            return {
              setMode: (next) => {
                mode = next;
              },
              check: async () => {
                const answer = await ask(mode);
                return live ? answer : { decision: 'deny' };
              },
              evaluate: () =>
                Promise.resolve(mode === 'full-access' ? 'allow' : 'prompt'),
              reevaluatePendingApprovals: () => Promise.resolve(),
              botModeToolRefusal: () => null,
              dispose: () => {
                live = false;
                opened.push('closed');
              },
            };
          },
        },
        worktreeActionRuntime: (fields) => ({
          ...fields,
          getWindow: () => null,
          interfacePort: {} as never,
        }),
      });
    const deps: DaemonAppToolDeps = {
      execute,
      runEditorTool,
      runningTurn,
      chatOrigins,
      projectType,
      readAuthority,
      interfacePort,
    };
    const run = (
      change: Partial<WorkerAgentAppToolRunRequest> = {},
      until = signal,
    ): ReturnType<typeof runAppToolForDaemonTurn> =>
      runAppToolForDaemonTurn({ ...REQUEST, ...change }, until, deps);
    const askPerson = (): ReturnType<typeof requestChatApproval> =>
      requestChatApproval(
        CHAT.projectId,
        CHAT.worktreeId,
        CHAT.chatId,
        { kind: 'file-write', path: '/wt/a.txt' },
        {
          title: 'Save a.txt?',
          details: { kind: 'file-write', path: '/wt/a.txt' },
        },
      );
    const evaluated = (): ReturnType<typeof evaluateChatApproval> =>
      evaluateChatApproval(CHAT.projectId, CHAT.worktreeId, CHAT.chatId, {
        kind: 'file-write',
        path: '/wt/a.txt',
      });
    const bound = (): string =>
      callerBoundingApprovalMode(
        CHAT.projectId,
        CHAT.worktreeId,
        CHAT.chatId,
        'full-access',
      );
    const origins = (
      hosted: readonly never[] | undefined,
    ): ReturnType<typeof readTurnBotModeOrigins> =>
      readTurnBotModeOrigins(CHAT, {
        enabled: () => true,
        hosted: () => Promise.resolve(hosted),
        load: () => Promise.reject(new Error('unexpected load')),
      });

    beforeEach(() => {
      execute.mockReset().mockResolvedValue({ text: 'Done.' });
      runEditorTool.mockReset().mockResolvedValue({ text: 'Edited.' });
      runningTurn.mockReset().mockResolvedValue('message-1');
      chatOrigins.mockReset().mockResolvedValue({ kind: 'floor' });
      projectType.mockReset().mockReturnValue('single-repo');
      readAuthority.mockReset().mockImplementation(({ approvalMode = 'ask' }) =>
        Promise.resolve({
          approvalMode,
          chatApprovalMode: approvalMode,
          sessionApprovalRules: [],
        }),
      );
      ask.mockReset().mockResolvedValue({ decision: 'allow' });
      requestAnswers.mockReset().mockRejectedValue(new Error('unexpected'));
      opened.length = 0;
    });

    it('CAN-9910: lets an automation republish only its own shared artifact, and only through an action', async () => {
      const ranAs = async (
        change: Partial<WorkerAgentAppToolRunRequest>,
      ): Promise<unknown> => {
        execute.mockClear();
        await run(change);
        return execute.mock.calls[0]?.[2].worktreeActionRuntime?.automationRun;
      };
      const republishAutomationId = 'schedule-1';
      expect(await ranAs({ republishAutomationId })).toEqual({
        automationId: 'schedule-1',
      });
      expect(await ranAs({})).toBeUndefined();
      expect(
        await ranAs({ republishAutomationId, tool: 'search_actions' }),
      ).toBeUndefined();
    });

    it('checks again that the very turn still runs', async () => {
      runningTurn.mockResolvedValueOnce(undefined);
      await expect(run()).rejects.toThrow(DAEMON_APP_TOOL_TURN_OVER);
      runningTurn.mockResolvedValueOnce('message-2');
      await expect(run()).rejects.toThrow(DAEMON_APP_TOOL_TURN_OVER);
      runningTurn.mockRejectedValueOnce(new Error('/private/socket'));
      await expect(run()).rejects.toThrow(DAEMON_APP_TOOL_TURN_UNKNOWN);
      expect(execute).not.toHaveBeenCalled();
      await expect(run()).resolves.toEqual({ text: 'Done.' });
    });

    it("runs the workflow editor's tools only in a workflow's own chat and running turn, and no other tool there", async () => {
      const inWorkflow = {
        projectId: 'pipeline-editor',
        worktreeId: 'wf-0a1b2c3d-1111-4111-8111-000000000001',
      };
      const save = { tool: 'pipeline_save', input: {} } as const;
      await expect(run(save)).rejects.toThrow(DAEMON_EDITOR_TOOL_WRONG_CHAT);
      await expect(
        run({ ...save, projectId: inWorkflow.projectId }),
      ).rejects.toThrow(DAEMON_EDITOR_TOOL_WRONG_CHAT);
      await expect(run(inWorkflow)).rejects.toThrow(DAEMON_APP_TOOL_WRONG_CHAT);
      runningTurn.mockResolvedValueOnce('message-2');
      await expect(run({ ...inWorkflow, ...save })).rejects.toThrow(
        DAEMON_APP_TOOL_TURN_OVER,
      );
      await expect(
        run({
          ...inWorkflow,
          ...save,
          startedBy: 'other',
          botModeOrigins: undefined,
          origins: { kind: 'set', origins: [LIMITING_BOT] },
        }),
      ).rejects.toThrow(DAEMON_APP_TOOL_LIMITS_UNKNOWN);
      expect(runEditorTool).not.toHaveBeenCalled();
      await expect(run({ ...inWorkflow, ...save })).resolves.toEqual({
        text: 'Edited.',
      });
      expect(runEditorTool).toHaveBeenCalledTimes(1);
      expect(execute).not.toHaveBeenCalled();
    });

    it('answers with an error when the owner changes during an editor call, and changes no schedule without a person', async () => {
      const personal = { kind: 'personal' } as const;
      const other = {
        kind: 'organization',
        organizationId: '0a1b2c3d-3333-4333-8333-000000000001',
      } as const;
      const inWorkflow = {
        ...REQUEST,
        projectId: 'pipeline-editor',
        worktreeId: 'wf-0a1b2c3d-1111-4111-8111-000000000001',
      };
      let checks = 0;
      const ownerAfter = (changes: number): void => {
        checks = 0;
        setWorkflowScopeOwnerSourcesForTesting({
          pinnedOwner: () => Promise.resolve(personal),
          selectedOwner: () => {
            checks += 1;
            return Promise.resolve(checks > changes ? other : personal);
          },
        });
      };
      try {
        ownerAfter(1);
        await expect(
          runEditorToolForDaemonTurn(
            { ...inWorkflow, tool: 'pipeline_list', input: {} },
            signal,
          ),
        ).resolves.toEqual({
          text: 'This workflow assistant chat is not available.',
          isError: true,
        });
        expect(checks).toBeGreaterThan(1);
        ownerAfter(Number.POSITIVE_INFINITY);
        const refused = await runEditorToolForDaemonTurn(
          {
            ...inWorkflow,
            toolUseId: 'call-2',
            startedBy: 'other',
            tool: 'automation_update',
            input: { id: 'schedule-1', patch: { name: 'Renamed' } },
          },
          signal,
        );
        expect(refused.isError).toBe(true);
        expect(refused.text).toContain('only in a turn the person started');
      } finally {
        setWorkflowScopeOwnerSourcesForTesting(null);
      }
    });

    it('runs nothing when the turn stops during that check', async () => {
      const stopping = new AbortController();
      runningTurn.mockImplementationOnce(() => {
        stopping.abort();
        return Promise.resolve('message-1');
      });
      await expect(run({}, stopping.signal)).rejects.toThrow();
      expect(execute).not.toHaveBeenCalled();
    });

    it('serves only chats of a project it knows, and never a Bot or Home chat', async () => {
      for (const change of [
        { projectId: APP_ADVISOR_PROJECT_ID },
        { worktreeId: COWORK_HOME_WORKTREE_ID },
      ])
        await expect(run(change)).rejects.toThrow(DAEMON_APP_TOOL_WRONG_CHAT);
      projectType.mockReturnValue(null);
      await expect(run()).rejects.toThrow(DAEMON_APP_TOOL_PROJECT_UNKNOWN);
      expect(execute).not.toHaveBeenCalled();
    });

    it('runs a Cowork call in the folder, whatever the request says, and starts no branch there', async () => {
      const scopeOf = (): unknown =>
        execute.mock.calls.at(-1)?.[2].worktreeActionRuntime?.executionScope;
      await run();
      expect(scopeOf()).toBeUndefined();
      projectType.mockReturnValue('cowork');
      await run();
      expect(scopeOf()).toBe('directory');
      await run({ tool: 'start_forked_agent' });
      expect(scopeOf()).toBe('directory');
      expect(execute).toHaveBeenCalledTimes(3);
      await expect(run({ tool: 'start_branched_agent' })).rejects.toThrow(
        DAEMON_APP_TOOL_NEEDS_WORKTREE,
      );
      await expect(run({ tool: 'set_base_branch' })).rejects.toThrow(
        DAEMON_APP_TOOL_BASE_BRANCH_NEEDS_WORKTREE,
      );
      expect(execute).toHaveBeenCalledTimes(3);
    });

    it('asks the person in the chat while an action runs, in the stated mode, and not after', async () => {
      await expect(askPerson()).resolves.toMatchObject({ decision: 'deny' });
      expect(ask).not.toHaveBeenCalled();
      execute.mockImplementation(async () => ({
        text: (await askPerson()).decision,
      }));
      await expect(run()).resolves.toEqual({ text: 'allow' });
      expect(ask.mock.calls).toEqual([['ask']]);
      expect(opened).toEqual(['chat-1 in /wt', 'closed']);
      await expect(run({ tool: 'search_actions' })).resolves.toEqual({
        text: 'deny',
      });
      await expect(askPerson()).resolves.toMatchObject({ decision: 'deny' });
      expect(ask).toHaveBeenCalledTimes(1);
    });

    it('CAN-9905: hides a saved secret in what an action asks, and says why when it cannot', async () => {
      const secret = 'canary-value-1234567890';
      const dir = await mkdtemp(join(tmpdir(), 'daemon-app-tools-'));
      const asked: unknown[] = [];
      const keeping = jest
        .spyOn(heldQuestions, 'upsertChatPendingQuestion')
        .mockImplementation((_scope, { questions }) => {
          asked.push(questions);
          return Promise.reject(new Error('Kept.'));
        });
      setDesktopChatWaitPresence({
        getMainWindow: () => null,
        remoteControllerAttached: () => true,
      });
      execute.mockImplementation(() =>
        requestAnswersFromRenderer({
          ...CHAT,
          sessionKey: 'session-1',
          questions: [{ question: `Use ${secret}?`, options: ['Yes', 'No'] }],
          getWindow: () => null,
        }).then(
          () => ({ text: 'Answered.' }),
          () => ({ text: 'Not answered.' }),
        ),
      );
      try {
        const store = secretStoreIn(dir);
        await store.put(CHAT, { API_KEY: secret });
        setChatSecretStoreForTests(store);
        await expect(run()).resolves.toEqual({ text: 'Not answered.' });
        expect(asked).toEqual([
          [{ question: 'Use [secret:API_KEY]?', options: ['Yes', 'No'] }],
        ]);
        await writeFile(join(dir, 'chat-secrets.json'), '{"version":2}');
        setChatSecretStoreForTests(secretStoreIn(dir));
        await expect(run()).resolves.toEqual({
          text: `Not answered.\n${DAEMON_TURN_REQUEST_UNHIDDEN}`,
          isError: true,
        });
        expect(asked).toHaveLength(1);
      } finally {
        keeping.mockRestore();
        setDesktopChatWaitPresence(null);
        setChatSecretStoreForTests(null);
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('holds that question to a mode that gets stricter during the call', async () => {
      const { projectId, worktreeId, chatId } = CHAT;
      const seen: unknown[] = [];
      execute.mockImplementationOnce(async () => {
        seen.push(await evaluated());
        setLiveApprovalMode(projectId, worktreeId, chatId, 'ask');
        seen.push(await evaluated());
        return { text: 'Done.' };
      });
      try {
        await run({ approvalMode: 'full-access' });
      } finally {
        clearLiveApprovalMode(projectId, worktreeId, chatId);
      }
      expect(seen).toEqual(['allow', 'prompt']);
    });

    it("keeps one call's question open when another call of the turn ends", async () => {
      let answer = (): void => undefined;
      ask.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answer = (): void => resolve({ decision: 'allow' });
          }),
      );
      execute.mockImplementationOnce(async () => ({
        text: (await askPerson()).decision,
      }));
      const asking = run();
      while (ask.mock.calls.length === 0)
        await new Promise((resolve) => setTimeout(resolve, 1));
      await run({ toolUseId: 'call-2' });
      answer();
      await expect(asking).resolves.toEqual({ text: 'allow' });
      expect(opened).toEqual(['chat-1 in /wt', 'closed']);
    });

    it('drops the question when the turn stops', async () => {
      const stopping = new AbortController();
      ask.mockImplementationOnce(async () => {
        stopping.abort();
        await new Promise((resolve) => setTimeout(resolve, 1));
        return { decision: 'allow' };
      });
      execute.mockImplementationOnce(async () => ({
        text: (await askPerson()).decision,
      }));
      await expect(run({}, stopping.signal)).resolves.toEqual({ text: 'deny' });
    });

    it('runs no action when the approval settings of the chat cannot be read', async () => {
      readAuthority.mockRejectedValueOnce(new Error('/private/socket'));
      await expect(run()).rejects.toThrow(DAEMON_APP_TOOL_TURN_UNKNOWN);
      expect(execute).not.toHaveBeenCalled();
      await expect(run()).resolves.toEqual({ text: 'Done.' });
    });

    it.each(['person', 'other'] as const)(
      'gives the tool the stated chat for a turn started by %s',
      async (startedBy) => {
        await run({ startedBy, repoId: 'repo-1' });
        const [tool, input, runtime, context] = execute.mock.calls[0] ?? [];
        expect([tool, input]).toEqual([REQUEST.tool, REQUEST.input]);
        expect(runtime?.botModeChat).toEqual({ ...CHAT, chatTurn: true });
        expect(runtime?.worktreeActionRuntime).toMatchObject({
          ...CHAT,
          cwd: '/wt',
          repoId: 'repo-1',
        });
        expect(runtime?.worktreeActionRuntime?.mayOpenExternal?.()).toBe(
          startedBy === 'person',
        );
        expect(context).toMatchObject({
          toolUseId: 'call-1',
          toolUseIdStable: true,
        });
        await expect(runtime?.requestUserAnswers([])).rejects.toThrow();
      },
    );

    it('gives a base branch change the chat and its worktree, and no watchers', async () => {
      await run({ tool: 'set_base_branch' });
      const runtime = execute.mock.calls[0]?.[2];
      expect(runtime?.worktreeActionRuntime).toMatchObject(CHAT);
      expect(runtime?.worktreeWatcherRuntime).toBeUndefined();
    });

    it('counts Full access for a base branch change only while the turn states it and nobody narrowed it', async () => {
      const { projectId, worktreeId, chatId } = CHAT;
      const hasFullAccess = await chatHasFullAccessReader(CHAT);
      const seen: boolean[] = [];
      execute.mockImplementation(() => {
        seen.push(hasFullAccess());
        return Promise.resolve({ text: 'Done.' });
      });
      const change = { tool: 'set_base_branch' } as const;
      await run({ ...change, approvalMode: 'ask' });
      await run({ ...change, approvalMode: 'auto' });
      await run({ ...change, approvalMode: 'full-access' });
      seen.push(hasFullAccess());
      setLiveApprovalMode(projectId, worktreeId, chatId, 'ask');
      try {
        await run({ ...change, approvalMode: 'full-access' });
      } finally {
        clearLiveApprovalMode(projectId, worktreeId, chatId);
      }
      expect(seen).toEqual([false, false, true, false, false]);
    });

    it('says why a base branch change that needs a person was not made', async () => {
      const asking: DaemonAppToolDeps['execute'] = async (
        _tool,
        _input,
        runtime,
      ) => {
        await runtime.requestUserAnswers([]).catch(() => undefined);
        return { text: 'Needs your confirmation.', isError: true };
      };
      execute.mockImplementationOnce(asking);
      await expect(run({ tool: 'set_base_branch' })).resolves.toEqual({
        text: DAEMON_APP_TOOL_CANNOT_ASK,
        isError: true,
      });
      requestAnswers.mockRejectedValueOnce(new Error('ask_user_timeout'));
      execute.mockImplementationOnce(asking);
      await expect(run({ tool: 'set_base_branch' })).resolves.toEqual({
        text: 'Needs your confirmation.',
        isError: true,
      });
      const failed = { text: 'Unknown branch.', isError: true };
      execute.mockResolvedValueOnce(failed);
      await expect(run({ tool: 'set_base_branch' })).resolves.toEqual(failed);
    });

    it.each([
      ['saved', 'Merge into [secret:API_KEY]?'],
      ['unreadable', undefined],
      ['no', 'Merge into canary-value-1234567890?'],
    ] as const)(
      'CAN-9905: asks about a base branch without a saved value, and says why when it cannot, with %s secrets',
      async (state, question) => {
        const secret = 'canary-value-1234567890';
        const dir = await mkdtemp(join(tmpdir(), 'daemon-app-tools-'));
        const asked: unknown[] = [];
        const keeping = jest
          .spyOn(heldQuestions, 'upsertChatPendingQuestion')
          .mockImplementation((_scope, { questions }) => {
            asked.push(...questions.map((each) => each.question));
            return Promise.reject(new Error('Kept.'));
          });
        setDesktopChatWaitPresence({
          getMainWindow: () => null,
          remoteControllerAttached: () => true,
        });
        requestAnswers.mockImplementation(({ questions }) =>
          requestAnswersFromRenderer({
            ...CHAT,
            sessionKey: 'session-1',
            questions,
            getWindow: () => null,
          }),
        );
        execute.mockImplementationOnce(async (_tool, _input, runtime) => {
          await runtime
            .requestUserAnswers([
              { question: `Merge into ${secret}?`, options: ['Yes', 'No'] },
            ])
            .catch(() => undefined);
          return { text: 'Needs your confirmation.', isError: true };
        });
        try {
          const store = secretStoreIn(dir);
          if (state !== 'no') await store.put(CHAT, { API_KEY: secret });
          if (state === 'unreadable')
            await writeFile(join(dir, 'chat-secrets.json'), '{"version":2}');
          setChatSecretStoreForTests(
            state === 'unreadable' ? secretStoreIn(dir) : store,
          );
          await expect(run({ tool: 'set_base_branch' })).resolves.toEqual({
            text:
              state === 'unreadable'
                ? `Needs your confirmation.\n${DAEMON_TURN_REQUEST_UNHIDDEN}`
                : DAEMON_APP_TOOL_CANNOT_ASK,
            isError: true,
          });
          expect(asked).toEqual(question === undefined ? [] : [question]);
        } finally {
          keeping.mockRestore();
          setDesktopChatWaitPresence(null);
          setChatSecretStoreForTests(null);
          await rm(dir, { recursive: true, force: true });
        }
      },
    );

    it.each([
      ['codex', 'codex-call-1'],
      ['claude', 'toolu_1'],
      [undefined, 'call-1'],
    ] as const)(
      'says which agent asks about a base branch change, or none if the call does not tell: %s',
      async (providerType, toolUseId) => {
        execute.mockImplementationOnce(async (_tool, _input, runtime) => {
          await runtime.requestUserAnswers([]).catch(() => undefined);
          return { text: 'Asked.' };
        });
        const change = { tool: 'set_base_branch', toolUseId } as const;
        await run(change);
        expect(requestAnswers).toHaveBeenCalledTimes(1);
        expect(requestAnswers.mock.calls[0]?.[0]).toMatchObject({
          ...CHAT,
          toolUseId,
          personOnly: true,
          daemonTurnMessageId: 'message-1',
        });
        expect(requestAnswers.mock.calls[0]?.[0].providerType).toBe(
          providerType,
        );
        runningTurn.mockResolvedValueOnce('message-2');
        await expect(run(change)).rejects.toThrow(DAEMON_APP_TOOL_TURN_OVER);
        expect(execute).toHaveBeenCalledTimes(1);
      },
    );

    it('takes the decision about an open pull request only from a person at this computer', async () => {
      const [
        { requestAnswersFromRenderer },
        { mainHeldChatQuestion },
        { answerChatQuestionFromRenderer, respondToChatQuestion },
        { resetDesktopChatWaitsForTest },
        { askUserBaseBranchConfirmation, WORKTREE_BASE_BRANCH_TEXTS },
      ] = await Promise.all([
        import('../../canopy-tools/session-runtime'),
        import('../main-held-questions'),
        import('../../chat-questions/respond'),
        import('../../chat-waits/desktop-chat-waits'),
        import('../../lib/worktree-base-branch'),
      ]);
      const { projectId, worktreeId, chatId } = CHAT;
      const asked = async (toolUseId: string): Promise<string> => {
        for (;;) {
          const held = mainHeldChatQuestion(toolUseId, chatId);
          if (held) return held.question.requestId;
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
      };
      const selectedOptions = [WORKTREE_BASE_BRANCH_TEXTS.updatePullRequest];
      const answer = { question: 'Which base?', selectedOptions };
      const claimed = { ...answer, answeredBy: 'person' as const };
      resetDesktopChatWaitsForTest({ noClientMode: 'wait' });
      requestAnswers.mockImplementation((request) =>
        requestAnswersFromRenderer({ ...request, getWindow: () => null }),
      );
      execute.mockImplementation(async (_tool, _input, runtime) => ({
        text: String(
          await askUserBaseBranchConfirmation((questions) =>
            runtime.requestUserAnswers(questions),
          )({
            projectId,
            worktreeId,
            repoName: 'app',
            baseBranch: 'main',
            prNumber: 7,
          }),
        ),
      }));
      try {
        let settled = false;
        const changing = run({ tool: 'set_base_branch' }).finally(() => {
          settled = true;
        });
        const questionId = await asked('call-1');
        const agentSent = {
          kind: 'external_agent' as const,
          connectionId: '22222222-2222-4222-8222-222222222222',
          clientName: 'agent',
          verified: true,
          userId: '33333333-3333-4333-8333-333333333333',
        };
        for (const executionOptions of [
          undefined,
          {},
          { agentSent, answeredByPerson: true as const },
          { answeredByPerson: true as const, remoteController: true as const },
        ]) {
          const { status } = await respondToChatQuestion({
            scope: { projectId, worktreeId },
            chatId,
            questionId,
            response: { kind: 'answer', answers: [claimed] },
            commandId: 'answer-1',
            port: null,
            ...(executionOptions && { executionOptions }),
          });
          expect(['invalid', 'not_found']).toContain(status);
        }
        expect(settled).toBe(false);
        await expect(
          answerChatQuestionFromRenderer(questionId, [answer]),
        ).resolves.toEqual({ accepted: true });
        await expect(changing).resolves.toEqual({ text: 'update-pr' });

        const stopping = new AbortController();
        const stopped = run(
          { tool: 'set_base_branch', toolUseId: 'call-2' },
          stopping.signal,
        );
        await asked('call-2');
        stopping.abort();
        await expect(stopped).resolves.toEqual({ text: 'null' });
      } finally {
        resetDesktopChatWaitsForTest();
      }
    });

    it("holds the call to the turn's mode and starter, only while it runs", async () => {
      const seen: unknown[] = [];
      execute.mockImplementationOnce(async () => {
        seen.push(bound(), await origins(undefined));
        return { text: 'Done.' };
      });
      expect(bound()).toBe('full-access');
      expect(await origins(undefined)).toMatchObject({ kind: 'floor' });
      await run();
      expect(seen).toEqual(['ask', { kind: 'set', origins: [] }]);
      execute.mockRejectedValueOnce(new Error('broken'));
      await expect(run()).rejects.toThrow(DAEMON_APP_TOOL_FAILED);
      expect(bound()).toBe('full-access');
      expect(await origins(undefined)).toMatchObject({ kind: 'floor' });
    });

    it.each(['person', 'other'] as const)(
      'CAN-9907: holds a call that names no Bots to the ones its whole chat records (started by %s)',
      async (startedBy) => {
        const seen: unknown[] = [];
        execute.mockImplementation(async () => {
          seen.push(await origins(undefined));
          return { text: 'Done.' };
        });
        await run({ startedBy });
        expect(chatOrigins).not.toHaveBeenCalled();
        const recorded = [
          { kind: 'set' as const, origins: [] },
          { kind: 'floor' as const },
        ];
        for (const each of recorded) {
          chatOrigins.mockResolvedValueOnce(each);
          await run({ startedBy, botModeOrigins: undefined });
        }
        expect(seen).toMatchObject([{ kind: 'set', origins: [] }, ...recorded]);
        expect(chatOrigins).toHaveBeenCalledTimes(2);
      },
    );

    it.each([
      ['hook', 'call-1'],
      ['Claude', 'toolu_1'],
      ['Codex', 'codex-call-1'],
    ] as const)(
      'runs a %s tool with Bot modes off',
      async (source, toolUseId) => {
        const recorded = { kind: 'set' as const, origins: [LIMITING_BOT] };
        if (source === 'hook') chatOrigins.mockResolvedValueOnce(recorded);
        execute.mockImplementationOnce(async (tool, input, runtime) => {
          expect(await origins(undefined)).toMatchObject(recorded);
          const refusal = await worktreeToolBotModeRefusal(
            runtime.botModeChat ?? null,
            tool,
            input,
            depsFor('read-only', { isEnabled: () => false }),
          );
          expect(refusal).toBeNull();
          return { text: 'Done.' };
        });
        await expect(
          run({
            tool: 'set_base_branch',
            toolUseId,
            startedBy: 'other',
            botModeOrigins: undefined,
            ...(source !== 'hook' && { origins: recorded }),
          }),
        ).resolves.toEqual({ text: 'Done.' });
        expect(chatOrigins).toHaveBeenCalledTimes(source === 'hook' ? 1 : 0);
        expect(execute).toHaveBeenCalledTimes(1);
      },
    );

    it('holds a tool to a read-only Bot when Bot modes are on', async () => {
      execute.mockImplementationOnce(async (tool, input, runtime) => {
        const refusal = await worktreeToolBotModeRefusal(
          runtime.botModeChat ?? null,
          tool,
          input,
          depsFor('read-only', { readTurnOrigins: () => origins(undefined) }),
        );
        return refusal
          ? { text: refusal.error.mode ?? refusal.error.code, isError: true }
          : { text: 'Done.' };
      });
      await expect(
        run({
          tool: 'set_base_branch',
          startedBy: 'other',
          botModeOrigins: undefined,
          origins: { kind: 'set', origins: [LIMITING_BOT] },
        }),
      ).resolves.toMatchObject({
        isError: true,
        text: 'read-only',
      });
    });

    it.each([
      ['runs', 'says nobody recorded who started', true],
      ['refuses', 'is too old to say who started', undefined],
    ] as const)(
      '%s the tool call of a wake-up that messages another chat, where a Read-only Bot started an earlier turn, when core-daemon %s it',
      async (outcome, _says, starterUnrecorded) => {
        const { sendingTurnBotRecord } =
          await import('../../agent-messaging/sender-context');
        const records: unknown[] = [];
        chatOrigins.mockResolvedValue({ kind: 'set', origins: [LIMITING_BOT] });
        execute.mockImplementationOnce(async (tool, input, runtime) => {
          records.push(
            await sendingTurnBotRecord(CHAT, () => origins(undefined)),
          );
          const refusal = await worktreeToolBotModeRefusal(
            runtime.botModeChat ?? null,
            tool,
            input,
            depsFor('read-only', { readTurnOrigins: () => origins(undefined) }),
          );
          return refusal
            ? { text: refusal.error.mode ?? refusal.error.code, isError: true }
            : { text: 'Sent.' };
        });
        const sent = await run({
          startedBy: 'other',
          botModeOrigins: undefined,
          ...(starterUnrecorded && { starterUnrecorded }),
          input: {
            action: {
              type: 'projects.send_message',
              projectId: CHAT.projectId,
              taskId: CHAT.worktreeId,
              chatId: 'coder',
              text: 'Go on',
            },
          },
        });
        expect(sent).toEqual(
          outcome === 'runs'
            ? { text: 'Sent.' }
            : { text: 'read-only', isError: true },
        );
        expect(records).toEqual([
          outcome === 'runs' ? undefined : [LIMITING_BOT],
        ]);
      },
    );

    it('CAN-9910: holds the call to the Bots that core-daemon names', async () => {
      const seen: unknown[] = [];
      execute.mockImplementationOnce(async () => {
        seen.push(await origins(undefined));
        return { text: 'Done.' };
      });
      await run({
        startedBy: 'other',
        origins: { kind: 'set', origins: [LIMITING_BOT] },
      });
      expect(seen).toMatchObject([{ kind: 'set', origins: [LIMITING_BOT] }]);
    });

    it.each(['cowork', 'single-repo'] as const)(
      'requires readable Bot limits before an app tool runs in %s',
      async (kind) => {
        projectType.mockReturnValue(kind);
        const turn = { startedBy: 'other', botModeOrigins: undefined } as const;
        const limited = { kind: 'set' as const, origins: [LIMITING_BOT] };
        await expect(
          run({ ...turn, origins: { kind: 'floor' } }),
        ).rejects.toThrow(DAEMON_APP_TOOL_LIMITS_UNKNOWN);
        await expect(
          run({ ...turn, origins: { kind: 'set', origins: [] } }),
        ).rejects.toThrow(DAEMON_APP_TOOL_LIMITS_UNKNOWN);
        await expect(run({ origins: limited })).rejects.toThrow(
          DAEMON_APP_TOOL_LIMITS_UNKNOWN,
        );
        for (const mixed of [
          { ...turn, origins: limited },
          { ...turn, botModeOrigins: REQUEST.botModeOrigins },
          { ...turn, startedBy: 'person' as const },
        ])
          await expect(
            run({ ...mixed, starterUnrecorded: true }),
          ).rejects.toThrow(DAEMON_APP_TOOL_LIMITS_UNKNOWN);
        expect(execute).not.toHaveBeenCalled();
        expect(opened).toEqual([]);
        execute.mockImplementation(async (_tool, _input, runtime) => {
          expect(await origins(undefined)).toMatchObject(limited);
          expect(runtime.worktreeActionRuntime?.mayOpenExternal?.()).toBe(
            false,
          );
          return { text: 'Done.' };
        });
        await expect(run({ ...turn, origins: limited })).resolves.toEqual({
          text: 'Done.',
        });
        chatOrigins.mockResolvedValueOnce(limited);
        await expect(run(turn)).resolves.toEqual({ text: 'Done.' });
        expect(daemonStatedOrigins(CHAT)).toBeUndefined();
      },
    );

    it('keeps the strictest mode of two calls at once', async () => {
      let first = (): void => undefined;
      execute.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            first = (): void => resolve({ text: 'First.' });
          }),
      );
      const asking = run();
      while (execute.mock.calls.length === 0)
        await new Promise((resolve) => setTimeout(resolve, 1));
      let during = '';
      execute.mockImplementationOnce(() => {
        during = bound();
        return Promise.resolve({ text: 'Second.' });
      });
      await run({ approvalMode: 'full-access' });
      expect(during).toBe('ask');
      first();
      await asking;
      expect(bound()).toBe('full-access');
    });

    it('names the calling chat to the auto-delete tool, and to no tool that does not need it', async () => {
      projectType.mockReturnValue('cowork');
      await run({
        tool: 'set_work_entry_auto_delete',
        input: { enabled: true, workspaceId: 'other', targetId: 'other' },
      });
      await run({ tool: 'search_actions' });
      expect(
        execute.mock.calls.map(
          ([, , runtime]) => runtime.worktreeWatcherRuntime,
        ),
      ).toEqual([{ ...CHAT, chatTurn: true }, undefined]);
    });

    it('says when a result is too large to return', async () => {
      execute.mockResolvedValueOnce({ text: 'x'.repeat(7 * 1024 * 1024) });
      await expect(run()).resolves.toEqual({
        text: DAEMON_APP_TOOL_RESULT_TOO_LARGE,
        isError: true,
      });
    });
  });
}
