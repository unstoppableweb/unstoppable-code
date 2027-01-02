import { AMBIENT_TURN_TOOL_REFUSAL } from '@canopy/protocol/bots/ambient-turn-tools';
import { BOT_DAEMON_TOOL_RULES } from '@canopy/protocol/bots/daemon-bot-tools';
import { APP_ADVISOR_TOOL_REGISTRY } from '@canopy/desktop-shared/lib/app-advisor-tools';
import { BOT_TOOL_CLASSES } from '@canopy/desktop-shared/lib/bot-mode-action-classes';
import { capturePresentationTurn } from '@canopy/desktop-shared/node/lib/presentation-state';
import {
  BotApprovalRowSchema,
  WORKER_AGENT_BOT_DAEMON_TOOLS,
  type BotApprovalRequest,
  type BotApprovalRow,
  type WorkerAgentBotToolRunRequest,
} from '@canopy/protocol/canopy-core';
import { chatSecretHiding } from '@canopy/desktop-shared/node/agent-secrets/storage-redaction';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBotApprovalStore } from '@canopy/core-runtime/node/bots/approval-store';
import { createDaemonTurnBotTools } from '../../../../../core-daemon/src/canopy-turn-bot-tools';
import { setChatSecretStoreForTests } from '../../agent-secrets/chat-secret-store';
import { chatSecretValues } from '../../agent-secrets/storage-redaction';
import { isAmbientTurnActive } from '../../app-advisor/ambient-turn-policy';
import {
  botModeRefusal,
  botModeToolRefusal,
  type BotModeGateDeps,
  type BotModeRefusal,
} from '../../app-advisor/bot-mode-gate';
import { isMailTurnToolRead } from '../../app-advisor/bot-mode-mail-turn';
import { realCallOf } from '../../app-advisor/held-real-calls';
import { runApprovedAction } from '../../app-advisor/run-approved-action';
import { createAppAdvisorToolRuntime } from '../../app-advisor/runtime';
import { secretStoreIn } from '../../approvals/__tests__/daemon-turn-requests-suite';
import { DAEMON_TURN_REQUEST_UNHIDDEN } from '../../approvals/daemon-turn-requests';
import { approveBotUpload } from '../../browser/bot-upload-approval';
import * as appAdvisorIpc from '../../ipc/app-advisor';
import { createBotApprovalHandlers } from '../../ipc/bot-approvals';
import * as githubPatEnv from '../../lib/github-pat-env';
import * as userEnvironment from '../../lib/user-environment-runtime';
import * as observability from '../../observability/ingest';
import { callerBoundingApprovalMode } from '../../approvals/live-approval-modes';
import { readTurnBotModeOrigins } from '../../bots/bot-mode-origins';
import {
  captureBotChatMemorySession,
  isLocalPersonBotChatTurn,
  markLocalPersonBotMessage,
} from '../../bots/memory-session';
import type * as MemorySessionModule from '../../bots/memory-session';
import {
  DAEMON_APP_TOOL_TURN_OVER,
  DAEMON_APP_TOOL_TURN_UNKNOWN,
} from '../daemon-app-tools';
import * as turnPauses from '../daemon-chat-ingest-route';
import {
  DAEMON_BOT_TOOL_NO_WINDOWS,
  DAEMON_BOT_TOOL_WRONG_CHAT,
  runBotToolForDaemonTurn,
  type DaemonBotToolDeps,
} from '../daemon-bot-tools';

const SECRET = 'canary-value-1234567890';
const HIDDEN = '[secret:API_KEY]';
const CHAT = { projectId: 'app-advisor', worktreeId: 'work', chatId: 'chat-1' };
const OTHER = `bot_${'0'.repeat(26)}` as const;
const REQUEST: WorkerAgentBotToolRunRequest = {
  kind: 'owner.botTool.run',
  ...CHAT,
  messageId: 'message-1',
  toolUseId: 'call-1',
  harness: 'claude',
  invocationId: 'claude:call-1',
  approvalMode: 'ask',
  startedBy: 'other',
  ambient: false,
  personInputs: null,
  origins: { kind: 'set', origins: [OTHER] },
  tool: 'dispatch_action',
  input: { action: { type: 'projects.list' } },
};

export function registerDaemonBotToolsSuite(): void {
  describe('a Bot tool the app runs for a core-daemon turn (CAN-9905)', () => {
    const execute = jest.fn<
      ReturnType<DaemonBotToolDeps['execute']>,
      Parameters<DaemonBotToolDeps['execute']>
    >();
    const runningTurn = jest.fn<Promise<string | undefined>, []>();
    const run = (
      change: Partial<WorkerAgentBotToolRunRequest> = {},
      surfaces: ReturnType<DaemonBotToolDeps['surfaces']> = {} as never,
    ): ReturnType<typeof runBotToolForDaemonTurn> =>
      runBotToolForDaemonTurn(
        { ...REQUEST, ...change },
        new AbortController().signal,
        {
          execute,
          runningTurn,
          surfaces: () => surfaces,
          runtime: () => Promise.resolve({ watcherDestination: CHAT } as never),
        },
      );
    const origins = (): ReturnType<typeof readTurnBotModeOrigins> =>
      readTurnBotModeOrigins(CHAT, {
        enabled: () => true,
        hosted: () => Promise.resolve(undefined),
        load: () => Promise.reject(new Error('unexpected load')),
      });

    beforeEach(() => {
      execute.mockReset().mockResolvedValue({ text: 'Done.' });
      runningTurn.mockReset().mockResolvedValue('message-1');
    });

    it.each(WORKER_AGENT_BOT_DAEMON_TOOLS)(
      'core-daemon holds %s to the rule the app has for it',
      (tool) => {
        expect(BOT_DAEMON_TOOL_RULES[tool]).toEqual({
          name: APP_ADVISOR_TOOL_REGISTRY[tool].displayName,
          actionClass: BOT_TOOL_CLASSES[tool],
          mailTurnRead: isMailTurnToolRead(tool),
        });
      },
    );

    it("runs the Bot's whole check with the stated origins and mode, only while the call runs", async () => {
      const seen: unknown[] = [];
      execute.mockImplementation(async () => {
        seen.push(
          await origins(),
          callerBoundingApprovalMode(
            CHAT.projectId,
            CHAT.worktreeId,
            CHAT.chatId,
            'full-access',
          ),
        );
        return { text: 'Done.' };
      });
      await run();
      await run({ origins: { kind: 'floor', egress: 'held' } });
      await run({ origins: { kind: 'set', origins: [] } });
      expect(seen).toEqual([
        { kind: 'set', origins: [OTHER], unrecorded: true },
        'ask',
        { kind: 'floor', egress: 'held' },
        'ask',
        { kind: 'set', origins: [], unrecorded: true },
        'ask',
      ]);
      await expect(origins()).resolves.toMatchObject({ kind: 'floor' });
      const [tool, input, , context] = execute.mock.calls[0] ?? [];
      expect([tool, input]).toEqual([REQUEST.tool, REQUEST.input]);
      expect(context).toMatchObject({ toolUseId: 'call-1' });
    });

    it('serves only live Bot chats, and only while that very turn runs', async () => {
      for (const change of [{ projectId: 'project' }, { worktreeId: 'global' }])
        await expect(run(change)).rejects.toThrow(DAEMON_BOT_TOOL_WRONG_CHAT);
      runningTurn.mockResolvedValueOnce('message-2');
      await expect(run()).rejects.toThrow(DAEMON_APP_TOOL_TURN_OVER);
      runningTurn.mockRejectedValueOnce(new Error('/private/socket'));
      await expect(run()).rejects.toThrow(DAEMON_APP_TOOL_TURN_UNKNOWN);
      await expect(
        runBotToolForDaemonTurn(REQUEST, new AbortController().signal, {
          execute,
          runningTurn,
          surfaces: () => undefined,
          runtime: () => Promise.reject(new Error('unexpected runtime')),
        }),
      ).rejects.toThrow(DAEMON_BOT_TOOL_NO_WINDOWS);
      expect(execute).not.toHaveBeenCalled();
    });

    it("keeps the rule for someone else's Slack message", async () => {
      await expect(
        run({
          ambient: true,
          input: { action: { type: 'projects.create_task' } },
        }),
      ).resolves.toEqual({ text: AMBIENT_TURN_TOOL_REFUSAL, isError: true });
      expect(execute).not.toHaveBeenCalled();
      const active: boolean[] = [];
      execute.mockImplementation(() => {
        active.push(isAmbientTurnActive(CHAT));
        return Promise.resolve({ text: 'Done.' });
      });
      await run({ ambient: true });
      await run();
      expect(active).toEqual([true, false]);
      expect(isAmbientTurnActive(CHAT)).toBe(false);
    });

    it('counts the turn as the local person’s only while the call runs, and only if every input was typed here', async () => {
      const turn = { ...CHAT, botId: 'app_advisor' };
      const local: boolean[] = [];
      execute.mockImplementation(() => {
        local.push(isLocalPersonBotChatTurn(turn));
        return Promise.resolve({ text: 'Done.' });
      });
      markLocalPersonBotMessage({ ...CHAT, userMessageId: 'message-1' });
      await run({ startedBy: 'person', personInputs: ['message-1'] });
      expect(isLocalPersonBotChatTurn(turn)).toBe(false);
      await run({
        startedBy: 'person',
        personInputs: ['message-1', 'from-a-phone'],
      });
      await run();
      expect(local).toEqual([true, false, false]);
    });

    it.each([
      ['person', 'user'],
      ['other', 'automation'],
    ] as const)(
      'records a turn started by %s for what may change on screen',
      async (startedBy, source) => {
        await run({ startedBy });
        expect(
          capturePresentationTurn({
            projectId: CHAT.projectId,
            worktreeId: CHAT.worktreeId,
            chatTabId: CHAT.chatId,
          }),
        ).toEqual({ turnId: 'message-1', source });
      },
    );

    it.each([
      ['claude', 'claude', 'claude'],
      ['codex', undefined, 'codex'],
      ['claude', 'ollama', 'ollama'],
      ['codex', 'ollama', 'ollama'],
    ] as const)(
      'saves a memory from a turn through %s in a chat stored as %s under %s',
      async (harness, providerType, provider) => {
        captureBotChatMemorySession({
          ...CHAT,
          startsNewSession: true,
          experimentOn: true,
          memoryOn: true,
          executionHarness: harness,
        });
        await runBotToolForDaemonTurn(
          { ...REQUEST, harness, tool: 'save_memory', input: {} },
          new AbortController().signal,
          {
            execute,
            runningTurn,
            surfaces: () => ({}) as never,
            runtime: () =>
              Promise.resolve({
                watcherDestination: CHAT,
                deferredToolsRuntime: { providerType },
              } as never),
          },
        );
        expect(execute.mock.calls[0]?.[3]).toMatchObject({
          memoryTools: { provider },
        });
      },
    );

    it('gives an agent that takes small images only a small one', async () => {
      for (const change of [
        { harness: 'opencode' as const, smallImages: true as const },
        { harness: 'opencode' as const },
      ])
        await run(change);
      const budgets = execute.mock.calls.map(
        ([, , , context]) => context?.imageBudgetBytes,
      );
      expect(budgets).toEqual([expect.any(Number), undefined]);
    });

    describe('with a secret saved in the chat', () => {
      const removal = {
        action: {
          type: 'installed_items.uninstall',
          target: { kind: 'mcp-server', serverId: SECRET },
        },
      };
      const hiddenRemoval = {
        action: {
          type: 'installed_items.uninstall',
          target: { kind: 'mcp-server', serverId: HIDDEN },
        },
      };
      let dir: string;
      let rows: BotApprovalRow[];
      const during = async <T>(call: () => Promise<T>): Promise<T> => {
        let result: { readonly value: T } | undefined;
        execute.mockImplementationOnce(async () => {
          result = { value: await call() };
          return { text: 'Done.' };
        });
        await run();
        if (!result) throw new Error('The call gave nothing.');
        return result.value;
      };
      const resolve: BotModeGateDeps['approvals']['resolve'] = (request) => {
        const known = rows.find(
          ({ fingerprint }) => fingerprint === request.fingerprint,
        );
        const row =
          known ??
          ({
            ...request,
            approvalId: `bot_approval_${randomUUID()}`,
            state: 'pending',
          } as BotApprovalRow);
        if (!known) rows.push(row);
        return Promise.resolve({
          kind: row.state === 'approved' ? 'approved' : 'awaiting',
          approvalId: row.approvalId,
        } as never);
      };
      const gate = {
        isEnabled: () => true,
        isShellEnabled: () => false,
        resolveActingBot: () => Promise.resolve('app_advisor'),
        readContext: () => Promise.resolve({ kind: 'personal' }),
        readMode: () =>
          Promise.resolve({
            mode: 'decides-small-things',
            source: 'bot',
            cappedByOrg: false,
            orgMaxMode: null,
          }),
        exceptions: { isAlwaysAllowed: () => Promise.resolve(false) },
        readAccountId: () => Promise.resolve('acct-1'),
        approvals: {
          resolve,
          list: () => Promise.resolve(rows),
          claim: ({ approvalId }: { approvalId: string }) =>
            Promise.resolve({
              kind: 'claimed',
              row: rows.find((row) => row.approvalId === approvalId),
            }),
        },
        readTurnOrigins: () => Promise.resolve({ kind: 'set', origins: [] }),
      } as unknown as BotModeGateDeps;
      const hold = (input: unknown = removal): Promise<BotModeRefusal | null> =>
        during(async () =>
          botModeRefusal(CHAT, 'dispatch_action', input, gate, {
            toolUseId: 'call-1',
          }),
        );
      const runApproved = async (): Promise<{
        ran: unknown[];
        text: string;
      }> => {
        const [row] = rows;
        if (!row) throw new Error('Nothing was held.');
        rows[0] = { ...row, state: 'approved' };
        const ran: unknown[] = [];
        const { text } = await runApprovedAction(
          CHAT,
          { approvalId: row.approvalId },
          'call-2',
          (_key, args, grant) => {
            ran.push(args);
            expect(grant.args).toBe(args);
            return Promise.resolve({ text: 'Ran.' });
          },
          gate,
        );
        return { ran, text };
      };

      beforeEach(async () => {
        rows = [];
        dir = await mkdtemp(join(tmpdir(), 'daemon-bot-tools-'));
        const store = secretStoreIn(dir);
        await store.put(CHAT, { API_KEY: SECRET });
        setChatSecretStoreForTests(store);
      });
      afterEach(async () => {
        setChatSecretStoreForTests(null);
        await rm(dir, { recursive: true, force: true });
      });
      const unreadable = async (): Promise<void> => {
        await writeFile(join(dir, 'chat-secrets.json'), '{"version":2}');
        setChatSecretStoreForTests(secretStoreIn(dir));
      };

      it('keeps the value out of the stored approval, and runs the approved action with it', async () => {
        await expect(hold()).resolves.toMatchObject({
          error: { reason: 'awaiting_approval' },
        });
        expect(rows.map(({ call }) => call)).toEqual([hiddenRemoval]);
        expect(JSON.stringify(rows)).not.toContain(SECRET);
        await expect(runApproved()).resolves.toEqual({
          ran: [removal],
          text: 'Ran.',
        });
      });

      it('runs an approved action of a turn in core-daemon with the real value, which its card and what is stored never show', async () => {
        const ran: unknown[] = [];
        execute.mockImplementation(async (tool, input, _runtime, context) => {
          if (tool === 'run_approved_action')
            return runApprovedAction(
              CHAT,
              input,
              context?.toolUseId,
              (_key, args) => {
                ran.push(args);
                return Promise.resolve({ text: 'Ran.' });
              },
              gate,
            );
          const refusal = await botModeRefusal(CHAT, tool, input, gate, {
            toolUseId: context?.toolUseId,
          });
          return { text: refusal?.error.reason ?? 'Ran at once.' };
        });
        const { signal } = new AbortController();
        const bot = createDaemonTurnBotTools(
          {
            hide: (chat) => chatSecretHiding(chatSecretValues, chat),
            offered: () =>
              (
                [
                  ['dispatch_action', 'DispatchAction'],
                  ['run_approved_action', 'RunApprovedAction'],
                ] as const
              ).map(([key, name]) => ({
                key,
                name,
                description: name,
                inputSchema: { type: 'object' },
              })),
            botTurn: () =>
              Promise.resolve({
                origins: { kind: 'set', origins: [] },
                ambient: false,
                personInputs: ['message-1'],
              }),
            startedByPerson: () => Promise.resolve(true),
            runBotTool: (request, stop) =>
              runBotToolForDaemonTurn(
                {
                  ...request,
                  kind: 'owner.botTool.run',
                } as WorkerAgentBotToolRunRequest,
                stop,
                {
                  execute,
                  runningTurn,
                  surfaces: () => ({}) as never,
                  runtime: () =>
                    Promise.resolve({ watcherDestination: CHAT } as never),
                },
              ),
          },
          {
            ...CHAT,
            active: () => true,
            turn: () => ({ cwd: dir, messageId: 'message-1', signal }),
            botToolGrants: { take: () => 'auto' },
          },
        );
        await expect(
          bot?.execute('DispatchAction', removal, { toolUseId: 'call-1' }),
        ).resolves.toEqual({ text: 'awaiting_approval' });
        const [row] = rows;
        if (!row) throw new Error('Nothing was held.');
        expect(row.call).toEqual(hiddenRemoval);
        rows[0] = { ...row, state: 'approved' };
        await expect(
          bot?.execute(
            'RunApprovedAction',
            { approvalId: row.approvalId },
            { toolUseId: 'call-2' },
          ),
        ).resolves.toEqual({ text: 'Ran.' });
        expect(ran).toEqual([removal]);
        expect(JSON.stringify(rows)).not.toContain(SECRET);
      });

      it('runs no approved action whose value is gone, until the action is called again', async () => {
        await hold();
        const [row] = rows;
        if (!row) throw new Error('Nothing was held.');
        rows = [{ ...row, approvalId: `bot_approval_${randomUUID()}` }];
        await expect(runApproved()).resolves.toEqual({
          ran: [],
          text: expect.stringContaining('Call the action again') as string,
        });
        await expect(hold()).resolves.toMatchObject({
          error: { reason: 'approved_use_run' },
        });
        await expect(runApproved()).resolves.toMatchObject({ ran: [removal] });
      });

      const heldRow = async (): Promise<BotApprovalRow> => {
        await hold();
        const [row] = rows;
        if (!row) throw new Error('Nothing was held.');
        expect(realCallOf(row)).toEqual(removal);
        return row;
      };

      const answered = (
        row: BotApprovalRow,
        decision: 'approved' | 'declined',
      ): BotApprovalRow => {
        const at = '2026-12-27T00:00:00.000Z';
        const later = '2026-12-27T01:00:00.000Z';
        return BotApprovalRowSchema.parse({
          ...row,
          revision: 2,
          state: decision,
          createdAt: at,
          expiresAt: later,
          answer: { decision, alwaysAllow: false, at },
          grantExpiresAt: decision === 'approved' ? later : null,
          claimedBy: null,
          closedAt: decision === 'approved' ? null : at,
          notices: [],
        });
      };

      it('lets go of the real value once the approval is claimed, so a second claim runs nothing', async () => {
        const row = await heldRow();
        rows[0] = { ...row, state: 'approved' };
        const ran: unknown[] = [];
        const claim = (): ReturnType<typeof runApprovedAction> =>
          runApprovedAction(
            CHAT,
            { approvalId: row.approvalId },
            'call-2',
            (_key, args) => {
              ran.push(args, realCallOf(row));
              return Promise.resolve({ text: 'Ran.' });
            },
            gate,
          );
        const both = await Promise.all([claim(), claim()]);
        expect(ran).toEqual([removal, undefined]);
        expect(both.map(({ text }) => text)).toEqual([
          'Ran.',
          expect.stringContaining('already used by an earlier call'),
        ]);
        rows[0] = {
          ...row,
          state: 'claimed',
          claimedBy: { toolUseId: 'call-2' },
        } as BotApprovalRow;
        await expect(claim()).resolves.toMatchObject({
          text: expect.stringContaining(
            'already used by an earlier call',
          ) as string,
          isError: true,
        });
        expect(ran).toHaveLength(2);
      });

      it('lets go of the real value when a claim may have gone through', async () => {
        const row = await heldRow();
        rows[0] = { ...row, state: 'approved' };
        const ran = jest.fn();
        for (const claim of [
          (): Promise<never> => Promise.reject(new Error('Cut off.')),
          (): Promise<{ kind: 'outcome_unknown' }> =>
            Promise.resolve({ kind: 'outcome_unknown' }),
        ]) {
          await hold();
          expect(realCallOf(row)).toEqual(removal);
          await runApprovedAction(
            CHAT,
            { approvalId: row.approvalId },
            'call-2',
            ran,
            { ...gate, approvals: { ...gate.approvals, claim } },
          );
          expect(realCallOf(row)).toBeUndefined();
        }
        expect(ran).not.toHaveBeenCalled();
      });

      it.each([
        ['it is declined', 'declined', 'ok', undefined],
        ['it may be declined', 'declined', 'outcome_unknown', undefined],
        ['the answer is cut off', 'declined', 'cut off', undefined],
        ['the decline was not saved', 'declined', 'unavailable', removal],
        ['it is approved', 'approved', 'ok', removal],
      ] as const)(
        'keeps the real value of an approval only while it can still run: %s',
        async (_answer, decision, kind, kept) => {
          const row = await heldRow();
          const handlers = createBotApprovalHandlers({
            isTrustedSender: () => true,
            isEnabled: () => true,
            list: () => Promise.resolve(rows),
            answer: () =>
              kind === 'cut off'
                ? Promise.reject(new Error('Cut off.'))
                : Promise.resolve(
                    kind === 'ok'
                      ? { kind, row: answered(row, decision), notice: null }
                      : { kind },
                  ),
            gate,
          });
          await expect(
            handlers.answer({} as never, {
              chat: CHAT,
              approvalId: row.approvalId,
              expectedRevision: 1,
              decision,
            }),
          ).resolves.toMatchObject({
            kind: kind === 'cut off' ? 'outcome_unknown' : kind,
          });
          expect(realCallOf(row)).toEqual(kept);
        },
      );

      it('stores nothing and says why while the saved secrets cannot be read', async () => {
        await unreadable();
        execute.mockImplementationOnce(async () => {
          const refusal = await botModeRefusal(
            CHAT,
            'dispatch_action',
            removal,
            gate,
          );
          return { text: refusal?.error.reason ?? 'None.', isError: true };
        });
        await expect(run()).resolves.toEqual({
          text: `approval_unavailable\n${DAEMON_TURN_REQUEST_UNHIDDEN}`,
          isError: true,
        });
        expect(rows).toEqual([]);
      });

      describe('CAN-9908: and values of the Settings', () => {
        const VARIABLE = 'made-up-variable-4711';
        const TOKEN = 'made-up-github-token-4712';
        const spies: jest.SpyInstance[] = [];

        beforeEach(() => {
          spies.push(
            jest
              .spyOn(userEnvironment, 'resolveRuntimeEnvironmentSecrets')
              .mockReturnValue({ TRACKER_KEY: VARIABLE }),
            jest
              .spyOn(githubPatEnv, 'readGitHubPatForExecution')
              .mockReturnValue(TOKEN),
          );
        });
        afterEach(() => {
          for (const spy of spies.splice(0)) spy.mockRestore();
        });

        it('keeps them out of the stored action too, and runs the approved action with them', async () => {
          const action = (serverId: string): typeof removal => ({
            action: {
              type: 'installed_items.uninstall',
              target: { kind: 'mcp-server', serverId },
            },
          });
          const real = action(`${VARIABLE}-${TOKEN}`);
          await expect(hold(real)).resolves.toMatchObject({
            error: { reason: 'awaiting_approval' },
          });
          expect(rows.map(({ call }) => call)).toEqual([
            action('[secret:TRACKER_KEY]-[secret:GH_TOKEN]'),
          ]);
          await expect(runApproved()).resolves.toEqual({
            ran: [real],
            text: 'Ran.',
          });
        });

        it("lets the person's answer to a command run only that very command, once", async () => {
          const filePath = join(dir, 'bot-approvals.json');
          const approvals = createBotApprovalStore({
            filePath,
            now: () => new Date(),
            log: () => undefined,
          });
          const deps: BotModeGateDeps = {
            ...gate,
            isShellEnabled: () => true,
            approvals: {
              ...gate.approvals,
              resolve: (request, toolUseId) =>
                approvals.resolve(request, toolUseId),
            },
          };
          const bash = (command: string, toolUseId: string): Promise<unknown> =>
            during(async () =>
              botModeToolRefusal(
                { ...CHAT, chatTurn: true, cwd: dir, toolUseId },
                'Bash',
                { command },
                deps,
              ),
            );
          const waits = expect.stringContaining(
            "waits for the person's approval",
          ) as unknown;
          const approved = `deploy ${SECRET} ${VARIABLE} ${TOKEN}`;
          const shown = `deploy ${HIDDEN} [secret:TRACKER_KEY] [secret:GH_TOKEN]`;
          await expect(bash(approved, 'call-1')).resolves.toEqual(waits);
          const [row] = await approvals.list();
          if (!row) throw new Error('Nothing was held.');
          await approvals.answer({
            approvalId: row.approvalId,
            expectedRevision: row.revision,
            decision: 'approved',
          });
          const other = 'other-value-1234567890';
          const store = secretStoreIn(dir);
          await store.put(CHAT, { API_KEY: other });
          setChatSecretStoreForTests(store);
          for (const [command, id] of [
            [approved.replace(SECRET, other), 'call-2'],
            [shown, 'call-3'],
          ] as const)
            await expect(bash(command, id)).resolves.toEqual(waits);
          expect((await approvals.list()).map(({ call }) => call)).toEqual(
            Array.from({ length: 3 }, () => ({ command: shown })),
          );
          expect(await readFile(filePath, 'utf8')).not.toMatch(
            /value-1234567890|made-up/,
          );
          await expect(bash(approved, 'call-4')).resolves.toBeNull();
          await expect(bash(approved, 'call-5')).resolves.toEqual(waits);
        });
      });

      it('stores what a Bot of the app asks as before', async () => {
        await botModeRefusal(CHAT, 'dispatch_action', removal, gate);
        expect(rows.map(({ call }) => call)).toEqual([removal]);
      });

      it('hides it in an upload that asks after its call has ended', async () => {
        const stored: BotApprovalRequest[] = [];
        const upload = (): ReturnType<typeof approveBotUpload> =>
          approveBotUpload(
            {
              chat: CHAT,
              actionKey: 'browser.upload_files',
              uploadId: 'upload-1',
              check: {
                kind: 'browser-upload',
                origin: 'https://site.test',
                topOrigin: 'https://site.test',
                files: [{ displayPath: `keys/${SECRET}.txt`, sizeBytes: 1 }],
              },
              files: [
                {
                  name: `${SECRET}.txt`,
                  displayPath: `keys/${SECRET}.txt`,
                  sizeBytes: 1,
                },
              ],
            },
            {
              route: () =>
                Promise.resolve({
                  botId: 'app_advisor',
                  context: { kind: 'personal' },
                  contextKey: 'a'.repeat(64),
                  mode: 'decides-small-things',
                  actionClass: 'share-settings-delete',
                  modeAllows: false,
                  rulesMayLift: false,
                }),
              evaluateChat: () => Promise.resolve('prompt'),
              listUploadRules: () => Promise.resolve([]),
              resolve: (request) => {
                stored.push(request);
                return Promise.resolve({
                  kind: 'declined',
                  approvalId: 'a-1',
                } as never);
              },
              readRow: () => Promise.resolve(null),
              onChanged: () => () => undefined,
              pollMs: 1,
            },
          );
        const later = async (): Promise<Awaited<ReturnType<typeof upload>>> => {
          let start = (): void => undefined;
          const staged = new Promise<void>((done) => {
            start = done;
          });
          const { asking } = await during(() =>
            Promise.resolve({ asking: staged.then(upload) }),
          );
          start();
          return asking;
        };
        await later();
        expect(stored).toMatchObject([
          {
            call: {
              action: { files: [{ displayPath: `keys/${HIDDEN}.txt` }] },
            },
            upload: { files: [{ name: `${HIDDEN}.txt` }] },
          },
        ]);
        expect(JSON.stringify(stored)).not.toContain(SECRET);
        await unreadable();
        await expect(later()).resolves.toEqual({
          decision: 'deny',
          message: DAEMON_TURN_REQUEST_UNHIDDEN,
        });
        expect(stored).toHaveLength(1);
      });

      it('hides it in a question an action asks', async () => {
        const asked: unknown[] = [];
        const spies = [
          jest.spyOn(turnPauses, 'commitChatTurnPause').mockResolvedValue(),
          jest
            .spyOn(observability, 'getExecutionObservabilityIngest')
            .mockReturnValue({
              pauseChatTurn: () => undefined,
              resumeChatTurn: () => undefined,
            } as never),
          jest
            .spyOn(appAdvisorIpc, 'requestAppAdvisorRendererTool')
            .mockImplementation((request) => {
              asked.push(request);
              return Promise.resolve({
                requestId: request.requestId,
                ok: true,
                answer: { question: 'q', selectedOptions: [`Drop ${HIDDEN}`] },
              } as never);
            }),
        ];
        const answers = await during(() =>
          createAppAdvisorToolRuntime({} as never, CHAT).requestUserAnswers([
            { question: `Drop ${SECRET}?`, options: [`Drop ${SECRET}`, 'No'] },
          ]),
        ).finally(() => {
          for (const spy of spies) spy.mockRestore();
        });
        expect(asked).toMatchObject([
          { question: { question: `Drop ${HIDDEN}?` } },
        ]);
        expect(JSON.stringify(asked)).not.toContain(SECRET);
        expect(answers).toMatchObject([
          { selectedOptions: [`Drop ${SECRET}`] },
        ]);
      });
    });

    it("keeps a chat's memory tools once core-daemon names the turn's session", async () => {
      const put = jest.fn(() => Promise.resolve());
      const store = {
        read: (): Promise<undefined> => Promise.resolve(undefined),
        remove: (): Promise<void> => Promise.resolve(),
        put,
      };
      let session: typeof MemorySessionModule | undefined;
      jest.doMock('@canopy/core-runtime/node/bots/registry-store', () => ({
        ...jest.requireActual<object>(
          '@canopy/core-runtime/node/bots/registry-store',
        ),
        createBotChatMemorySessionStore: (): typeof store => store,
      }));
      try {
        jest.isolateModules(() => {
          session = jest.requireActual<typeof MemorySessionModule>(
            '../../bots/memory-session',
          );
        });
        await session?.prepareBotChatMemorySession({
          ...CHAT,
          startsNewSession: true,
          sdkSessionId: undefined,
          experimentOn: true,
          memoryOn: true,
          executionHarness: 'claude',
        });
        for (const providerSessionId of ['session-1', 'session-1'])
          await session?.bindBotChatMemorySession({
            ...CHAT,
            providerSessionId,
          });
        expect(put.mock.calls).toEqual([
          [
            {
              chatId: CHAT.chatId,
              projectId: CHAT.projectId,
              providerSessionId: 'session-1',
              memoryOn: true,
              executionHarness: 'claude',
            },
          ],
        ]);
      } finally {
        jest.dontMock('@canopy/core-runtime/node/bots/registry-store');
      }
    });
  });
}
