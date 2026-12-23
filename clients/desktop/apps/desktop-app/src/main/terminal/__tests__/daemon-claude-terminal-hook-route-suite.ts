import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

/*
 * CAN-9905 (boss rulings 10:4x and 10:5x UK Dec 21): Electron main's side of
 * a worktree chat's daemon-owned Claude terminal.
 * - Hook forwarding: a hook the CLI posts to main's loopback listener becomes
 *   exactly one typed `core.terminal.claude.hook`, carrying main's own record
 *   of who wrote a submitted prompt, and main's terminal session service is
 *   not called. A daemon that does not answer leaves a tool call denied.
 * - Token custody, main's half: main vouches for a launch once; the token is
 *   redeemed once, only for the launch, scope and session it names.
 * - Scope split: only ordinary worktree chats under the daemon agent host
 *   route take this path; Bot, App Advisor and app-scope chats keep main's.
 */

const scope = { projectId: 'proj-1', worktreeId: 'wt-1', chatId: 'chat-1' };
const AUTH = 'route-token-'.padEnd(43, 'x');

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

function post(
  url: string,
  body: unknown,
): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const req = request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${AUTH}`,
        'content-length': Buffer.byteLength(text),
      },
    });
    req.on('error', reject);
    req.on('response', (response) => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (data += chunk));
      response.on('end', () =>
        resolve({
          status: response.statusCode ?? 0,
          json: data.length > 0 ? JSON.parse(data) : null,
        }),
      );
    });
    req.end(text);
  });
}

export function registerDaemonClaudeTerminalHookRouteGolden(): void {
  describe('CAN-9905 Claude terminal hooks forwarded to core-daemon', () => {
    it("forwards a hook at main's listener as exactly one core.terminal.claude.hook with the prompt origin, never calling main's session service", async () => {
      await jest.isolateModulesAsync(async () => {
        const handleHookCallback = jest.fn();
        const markHookState = jest.fn();
        const getService = jest.fn(() => ({
          handleHookCallback,
          markHookState,
        }));
        jest.doMock(
          '../../integration/claude-terminal-session-service',
          () => ({
            getClaudeTerminalSessionService: getService,
          }),
        );
        const { McpHttpProxyService } =
          await import('../../mcp/http-proxy-service');
        const route = await import('../daemon-claude-terminal-hook-route');
        const allow = {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
          },
        };
        let answering = true;
        const instruction = jest.fn(
          (name: string, params: { hookEventName: string }) => {
            if (!answering)
              return Promise.reject(new Error('The daemon went away.'));
            return Promise.resolve({
              output:
                name === 'core.terminal.claude.hook' &&
                params.hookEventName === 'PreToolUse'
                  ? allow
                  : null,
            });
          },
        );
        const origins: [string, boolean][] = [];
        const forward = route.createClaudeTerminalHookForwarder(
          scope,
          'session-hk',
          {
            session: () => Promise.resolve({ instruction } as never),
            takePromptOrigin: (chatId, consume) => {
              origins.push([chatId, consume]);
              return 'remote';
            },
          },
        );
        const service = new McpHttpProxyService();
        await service.ensureStarted(await freePort());
        try {
          await service.registerCanopyWorktreeSessionRoute({
            sessionKey: 'session-hk',
            ...scope,
            sdkSessionId: 'sdk-1',
            authToken: AUTH,
            createdAt: Date.now(),
            chatTurn: true,
            hookHandler: forward,
          });
          const url = service.getClaudeTerminalHookUrl('session-hk');

          // A typed prompt: main's origin record is consumed and carried.
          await expect(
            post(url, {
              hookEventName: 'UserPromptSubmit',
              hookPayload: { prompt: 'hello', session_id: 'sdk-1' },
            }),
          ).resolves.toEqual({ status: 200, json: null });
          expect(origins).toEqual([['chat-1', true]]);
          expect(instruction).toHaveBeenCalledTimes(1);
          expect(instruction).toHaveBeenLastCalledWith(
            'core.terminal.claude.hook',
            {
              scope,
              sessionKey: 'session-hk',
              hookEventName: 'UserPromptSubmit',
              hookPayload: { prompt: 'hello', session_id: 'sdk-1' },
              origin: 'remote',
            },
          );

          // A tool call: the daemon's answer reaches the CLI unchanged.
          const payload = {
            tool_name: 'Bash',
            tool_input: { command: 'ls' },
            tool_use_id: 'tool-1',
          };
          await expect(
            post(url, { hookEventName: 'PreToolUse', hookPayload: payload }),
          ).resolves.toEqual({ status: 200, json: allow });
          expect(instruction).toHaveBeenCalledTimes(2);
          expect(instruction).toHaveBeenLastCalledWith(
            'core.terminal.claude.hook',
            {
              scope,
              sessionKey: 'session-hk',
              hookEventName: 'PreToolUse',
              hookPayload: payload,
            },
          );

          // The daemon did not answer: the tool call is denied, a prompt
          // hook gets no answer, and main still decides nothing.
          answering = false;
          await expect(
            post(url, { hookEventName: 'PreToolUse', hookPayload: payload }),
          ).resolves.toEqual({
            status: 200,
            json: {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: 'Approval session is unavailable.',
              },
            },
          });
          await expect(
            post(url, { hookEventName: 'Stop', hookPayload: {} }),
          ).resolves.toEqual({ status: 200, json: null });
          expect(instruction).toHaveBeenCalledTimes(4);
          expect(getService).not.toHaveBeenCalled();
          expect(handleHookCallback).not.toHaveBeenCalled();
          expect(markHookState).not.toHaveBeenCalled();
        } finally {
          service.unregisterCanopyWorktreeSessionRoute('session-hk');
          await service.shutdown();
        }
      });
      // The listener's module graph loads cold inside the isolated registry.
    }, 30_000);

    it('opens, updates and closes the daemon session of a claude-terminal:launch on its own operations', async () => {
      const route = await import('../daemon-claude-terminal-hook-route');
      const instruction = jest.fn(() => Promise.resolve({ applied: true }));
      const options = {
        session: (): Promise<never> =>
          Promise.resolve({ instruction } as never),
      };
      const open = {
        scope,
        sessionKey: 'session-1',
        launchId: 'launch-1',
        runtimeDir: '/runtime',
        files: [],
        approval: {
          mode: 'ask' as const,
          planMode: false,
          sessionRules: [],
          workspaceRoot: '/worktree',
          protectedPaths: { fileWrite: [], writeOnly: [] },
        },
        advisories: { codeGraph: false, ledger: false },
      };
      await route.openDaemonClaudeTerminalSession(open, options);
      await route.updateDaemonClaudeTerminalSession(
        { scope, sessionKey: 'session-1', turnCancelled: true },
        options,
      );
      await route.closeDaemonClaudeTerminalSession(scope, 'session-1', options);
      expect(instruction.mock.calls).toEqual([
        ['core.terminal.claude.session.open', open],
        [
          'core.terminal.claude.session.update',
          { scope, sessionKey: 'session-1', turnCancelled: true },
        ],
        [
          'core.terminal.claude.session.close',
          { scope, sessionKey: 'session-1' },
        ],
      ]);
    });

    it('redeems a launch voucher once, only for the launch, scope and session it names', async () => {
      const route = await import('../daemon-claude-terminal-hook-route');
      const { answerDaemonClaudeTerminalRequest } =
        await import('../../canopy-runtime/daemon-claude-terminal-owner');
      route.resetClaudeTerminalLaunchVouchersForTests();
      const request = {
        kind: 'claudeTerminal.launch.credentials' as const,
        sessionKey: 'session-1',
        launchId: 'launch-1',
        ...scope,
      };
      const signal = new AbortController().signal;
      // Never vouched: main does not answer with a token.
      await expect(
        answerDaemonClaudeTerminalRequest(request, signal),
      ).resolves.toMatchObject({ status: 'failure' });
      route.vouchClaudeTerminalLaunch('launch-1', {
        sessionKey: 'session-1',
        scope,
        token: AUTH,
      });
      await expect(
        answerDaemonClaudeTerminalRequest(
          { ...request, chatId: 'other-chat' },
          signal,
        ),
      ).resolves.toMatchObject({ status: 'failure' });
      // A mismatched request spends the voucher too: no second guess.
      route.vouchClaudeTerminalLaunch('launch-1', {
        sessionKey: 'session-1',
        scope,
        token: AUTH,
      });
      await expect(
        answerDaemonClaudeTerminalRequest(request, signal),
      ).resolves.toEqual({
        status: 'claudeTerminal.launch.credentials',
        token: AUTH,
      });
      await expect(
        answerDaemonClaudeTerminalRequest(request, signal),
      ).resolves.toMatchObject({ status: 'failure' });
      // Expired before the daemon asked.
      route.vouchClaudeTerminalLaunch(
        'launch-2',
        { sessionKey: 'session-1', scope, token: AUTH },
        Date.now() - 61_000,
      );
      expect(
        route.redeemClaudeTerminalLaunch({ ...request, launchId: 'launch-2' }),
      ).toBeNull();
    });

    it("names the policy workspace's approval files as protected when it opens a standalone or code review session", async () => {
      await jest.isolateModulesAsync(async () => {
        // The forwarding test above replaced the session service.
        jest.dontMock('../../integration/claude-terminal-session-service');
        const opened: {
          scope: unknown;
          approval: {
            protectedPaths: { fileWrite: string[]; writeOnly: string[] };
          };
        }[] = [];
        jest.doMock(
          '../daemon-claude-terminal-hook-route',
          (): Record<string, unknown> => ({
            ...jest.requireActual<Record<string, unknown>>(
              '../daemon-claude-terminal-hook-route',
            ),
            openDaemonClaudeTerminalSession: (
              params: (typeof opened)[number],
            ): Promise<void> => {
              opened.push(params);
              return Promise.resolve();
            },
          }),
        );
        const { CODE_REVIEW_CHAT_PROJECT_ID, STANDALONE_CHAT_PROJECT_ID } =
          await import('@canopy/protocol/chat-targets');
        const paths = await import('../../lib/paths');
        const cowork = await import('../../lib/cowork-migration-map');
        const registry = paths.getCodeReviewRegistryFilePath();
        try {
          await cowork.writeCoworkMigrationMap({
            'legacy-chat-1': 'policy-ws',
          });
          mkdirSync(dirname(registry), { recursive: true });
          writeFileSync(
            registry,
            JSON.stringify({
              version: 1,
              targets: {
                'review-key-1': { projectId: 'policy-ws', worktreeId: 'wt-r' },
              },
            }),
          );
          const { DefaultClaudeTerminalSessionService } =
            await import('../../integration/claude-terminal-session-service');
          const service =
            new DefaultClaudeTerminalSessionService() as unknown as {
              openDaemonHookSession(
                record: unknown,
                launch: unknown,
              ): Promise<void>;
            };
          const dataDir = realpathSync(paths.getDataDir());
          for (const [projectId, worktreeId, policyWorkspaceId] of [
            [STANDALONE_CHAT_PROJECT_ID, 'legacy-chat-1', 'policy-ws'],
            [CODE_REVIEW_CHAT_PROJECT_ID, 'review-key-1', 'policy-ws'],
            // An ordinary worktree chat keeps its own workspace's.
            ['proj-1', 'wt-1', 'proj-1'],
          ] as const) {
            opened.length = 0;
            await service.openDaemonHookSession(
              { projectId, worktreeId, chatId: 'chat-1', planMode: false },
              {
                sessionKey: 'session-1',
                authToken: AUTH,
                runtimeDir: '/runtime',
                files: [],
                env: {},
                cwd: dataDir,
                sessionRules: [],
                codeGraph: false,
                cardWindow: () => null,
              },
            );
            expect(opened).toHaveLength(1);
            const { scope: sent, approval } = opened[0];
            // The session keeps the chat's own scope; only its policy files
            // are the policy workspace's.
            expect(sent).toEqual({ projectId, worktreeId, chatId: 'chat-1' });
            const workspace = join(dataDir, 'workspaces', policyWorkspaceId);
            expect(approval.protectedPaths.fileWrite).toContain(
              join(workspace, 'approvals.json'),
            );
            expect(approval.protectedPaths.writeOnly).toEqual([
              join(workspace, 'CLAUDE.md'),
              join(workspace, 'AGENTS.md'),
            ]);
          }
        } finally {
          rmSync(registry, { force: true });
          rmSync(paths.getCoworkMigrationMapFilePath(), { force: true });
          jest.dontMock('../daemon-claude-terminal-hook-route');
        }
      });
    }, 30_000);

    it('takes worktree, standalone and code review chats under the daemon route to the daemon and keeps Bot, App Advisor, pipeline editor and app-scope chats on main', async () => {
      const route = await import('../daemon-claude-terminal-hook-route');
      const {
        APP_ADVISOR_PROJECT_ID,
        CODE_REVIEW_CHAT_PROJECT_ID,
        PIPELINE_EDITOR_PROJECT_ID,
        PLAN_EXPLORE_CHAT_PROJECT_ID,
        STANDALONE_CHAT_PROJECT_ID,
      } = await import('@canopy/protocol/chat-targets');
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        expect(route.DAEMON_CLAUDE_TERMINAL_HOOK_PLATFORMS[platform]).toBe(
          true,
        );
        expect(
          route.usesDaemonClaudeTerminalHooks(scope, 'daemon', platform),
        ).toBe(true);
        expect(
          route.usesDaemonClaudeTerminalHooks(scope, 'in_process', platform),
        ).toBe(false);
        // Gate (d): the indirect policy scopes; core-daemon binds each to its
        // policy workspace at open (resolveIndirectPolicyBinding).
        for (const projectId of [
          STANDALONE_CHAT_PROJECT_ID,
          CODE_REVIEW_CHAT_PROJECT_ID,
        ])
          expect(
            route.usesDaemonClaudeTerminalHooks(
              { projectId, worktreeId: 'wt-1' },
              'daemon',
              platform,
            ),
          ).toBe(true);
        for (const projectId of [
          APP_ADVISOR_PROJECT_ID,
          'bot--01hzk3m5n7p9q1r3s5t7v9w1x3',
          PIPELINE_EDITOR_PROJECT_ID,
          PLAN_EXPLORE_CHAT_PROJECT_ID,
          'remote-preview',
        ])
          expect(
            route.usesDaemonClaudeTerminalHooks(
              { projectId, worktreeId: 'wt-1' },
              'daemon',
              platform,
            ),
          ).toBe(false);
        expect(
          route.usesDaemonClaudeTerminalHooks(
            { projectId: 'proj-1', worktreeId: 'home' },
            'daemon',
            platform,
          ),
        ).toBe(false);
      }
      // The census reads both claude-terminal:launch rows from these lines:
      // the daemon spawn for worktree scopes, and main's own spawn for the
      // Bot and App Advisor scopes (claude-terminal:launch:bot-advisor-scopes).
      const service = readFileSync(
        join(__dirname, '../../integration/claude-terminal-session-service.ts'),
        'utf8',
      );
      expect(service).toContain(
        '? await spawnDaemonOwnedClaudeTerminal(spawnRequest, placement)',
      );
      expect(service).toContain(
        ': await spawnPlacedManagedTerminal(spawnRequest, placement);',
      );
      // An indirect scope reaches the daemon only when main resolves its
      // policy target as well; otherwise main keeps it.
      expect(service).toContain(
        'approvalTarget !== null &&\n        usesDaemonClaudeTerminalHooks(request, launchRoute);',
      );
    });
  });
}
