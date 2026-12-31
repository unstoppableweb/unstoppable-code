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
  finishBody?: Promise<void>,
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
    if (finishBody) {
      req.flushHeaders();
      void finishBody.then(() => req.end(text), reject);
    } else req.end(text);
  });
}

export function registerDaemonClaudeTerminalHookRouteGolden(): void {
  describe('CAN-9905 Claude terminal hooks forwarded to core-daemon', () => {
    it("forwards a hook at main's listener as exactly one core.terminal.claude.hook with the prompt origin, never calling main's session service", async () => {
      await jest.isolateModulesAsync(async () => {
        const markHookState = jest.fn();
        const getService = jest.fn(() => ({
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
        const origins: [typeof scope, boolean][] = [];
        const forward = route.createClaudeTerminalHookForwarder(
          scope,
          'session-hk',
          {
            ownsTerminal: () => true,
            session: () => Promise.resolve({ instruction } as never),
            takePromptOrigin: (chat, consume) => {
              origins.push([chat, consume]);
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

          await expect(
            post(url, {
              hookEventName: 'UserPromptSubmit',
              hookPayload: { prompt: 'hello', session_id: 'sdk-1' },
            }),
          ).resolves.toEqual({ status: 200, json: null });
          expect(origins).toEqual([[scope, true]]);
          expect(instruction).toHaveBeenCalledTimes(1);
          expect(instruction).toHaveBeenLastCalledWith(
            'core.terminal.claude.hook',
            {
              scope,
              sessionKey: 'session-hk',
              hookEventName: 'UserPromptSubmit',
              hookPayload: {
                prompt: 'hello',
                session_id: 'sdk-1',
                __mainPromptSubmission: expect.any(String) as string,
              },
              origin: 'remote',
            },
          );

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
          expect(markHookState).not.toHaveBeenCalled();
        } finally {
          service.unregisterCanopyWorktreeSessionRoute('session-hk');
          await service.shutdown();
        }
      });
    }, 30_000);

    it("never lets a prompt core-daemon did not hear of read as the previous turn's, and records that its turn runs", async () => {
      const route = await import('../daemon-claude-terminal-hook-route');
      const { isTerminalRemotePending } =
        await import('../../remote-control/host/terminal-input-origin');
      const typing = await import('../../remote-control/host/terminal-typing');
      const { terminalPresentationPrompt } =
        await import('@canopy/desktop-shared/lib/terminal-presentation');
      const stored = terminalPresentationPrompt('Go', 'lost-input');
      const away = (): Promise<never> =>
        Promise.reject(new Error('The daemon went away.'));
      const silent = (): Promise<never> => new Promise(() => undefined);
      const cases = [
        { prompt: 'typed', origin: 'remote', remote: true },
        { prompt: 'typed', origin: 'remote', remote: true, answer: silent },
        { prompt: 'typed', origin: 'none', remote: true },
        { prompt: 'typed', origin: 'local', remote: false },
        { prompt: stored, origin: 'local', remote: true },
        { prompt: stored, origin: 'main', remote: false },
      ] as const;
      for (const [index, sample] of cases.entries()) {
        const chat = { ...scope, chatId: `chat-lost-${index}` };
        const answer = 'answer' in sample ? sample.answer : away;
        const forward = route.createClaudeTerminalHookForwarder(
          chat,
          'session-lost',
          {
            ownsTerminal: () => true,
            session: () => Promise.resolve({ instruction: answer } as never),
            takePromptOrigin: () => sample.origin,
          },
        );
        const answered = forward({
          hookEventName: 'UserPromptSubmit',
          hookPayload: { prompt: sample.prompt },
        } as never);
        if (answer !== silent) await answered;
        if (sample.prompt === stored)
          expect(typing.wasTerminalInputSubmitted(chat, 'lost-input')).toBe(
            true,
          );
        expect([index, isTerminalRemotePending(chat)]).toEqual([
          index,
          sample.remote,
        ]);
        expect(typing.terminalTurnUnreported(chat)).toBe(true);
        const ended = forward({
          hookEventName: 'Stop',
          hookPayload: {},
        } as never);
        if (answer !== silent) await ended;
        expect(typing.terminalTurnUnreported(chat)).toBe(false);
      }
      const compact = { ...scope, chatId: 'chat-compact' };
      typing.noteTerminalTyping(compact, '/compact\r');
      const working = (at: number): boolean => {
        const now = jest.spyOn(Date, 'now').mockReturnValue(at);
        try {
          return typing.terminalMayBeWorking(compact);
        } finally {
          now.mockRestore();
        }
      };
      const later = Date.now() + 10_000;
      expect(working(later)).toBe(true);
      await route.createClaudeTerminalHookForwarder(
        compact,
        'session-compact',
        {
          ownsTerminal: () => true,
          session: () => Promise.resolve({ instruction: away } as never),
        },
      )({ hookEventName: 'PostCompact', hookPayload: {} } as never);
      expect(working(later)).toBe(false);
    });

    it.each(['exit', 'replacement'])(
      'ignores a hook body that finishes arriving after %s',
      async (end) => {
        const route = await import('../daemon-claude-terminal-hook-route');
        const origin =
          await import('../../remote-control/host/terminal-input-origin');
        const typing =
          await import('../../remote-control/host/terminal-typing');
        const chat = { ...scope, chatId: `body-${end}` };
        let owner: string | undefined = 'first';
        const instruction = jest.fn().mockResolvedValue({ output: null });
        const forward = route.createClaudeTerminalHookForwarder(chat, 'first', {
          ownsTerminal: () => owner === 'first',
          session: () => Promise.resolve({ instruction }),
        });
        const body = Promise.withResolvers<Parameters<typeof forward>[0]>();
        const pending = body.promise.then(forward);
        owner = end === 'exit' ? undefined : 'second';
        origin.forgetTerminalInput(chat);
        const mark = typing.terminalTypingMark();
        if (owner) origin.recordTerminalInput(chat, false, 'new draft');
        const before = origin.nextTerminalPromptOrder();
        body.resolve({
          hookEventName: 'UserPromptSubmit',
          hookPayload: { prompt: 'old' },
        });
        await expect(pending).resolves.toBeUndefined();
        expect(typing.terminalTurnUnreported(chat)).toBe(false);
        expect(origin.isTerminalRemotePending(chat)).toBe(false);
        expect(typing.terminalHoldsTyping(chat, mark)).toBe(Boolean(owner));
        expect(origin.nextTerminalPromptOrder()).toBe(before + 1);
        await expect(
          forward({ hookEventName: 'PreToolUse', hookPayload: {} }),
        ).resolves.toMatchObject({
          hookSpecificOutput: { permissionDecision: 'deny' },
        });
        expect(instruction).not.toHaveBeenCalled();
        if (owner)
          expect(origin.takeTerminalPromptOrigin(chat, true)).toBe('local');
        origin.forgetTerminalInput(chat);
      },
    );

    it.each(['exit', 'replacement'])(
      'ignores a failed prompt forward after terminal %s',
      async (end) => {
        const route = await import('../daemon-claude-terminal-hook-route');
        const origin =
          await import('../../remote-control/host/terminal-input-origin');
        const { terminalPresentationPrompt } =
          await import('@canopy/desktop-shared/lib/terminal-presentation');
        const chat = { ...scope, chatId: `late-${end}` };
        let owner: string | undefined = 'first';
        const sent = Promise.withResolvers<void>();
        const reply = Promise.withResolvers<never>();
        const forward = route.createClaudeTerminalHookForwarder(chat, 'first', {
          ownsTerminal: () => owner === 'first',
          session: () =>
            Promise.resolve({
              instruction: () => {
                sent.resolve();
                return reply.promise;
              },
            }),
        });
        origin.recordTerminalInput(chat, false);
        const pending = forward({
          hookEventName: 'UserPromptSubmit',
          hookPayload: { prompt: terminalPresentationPrompt('Go', 'late') },
        });
        await sent.promise;
        expect(origin.isTerminalRemotePending(chat)).toBe(false);
        owner = end === 'exit' ? undefined : 'second';
        origin.forgetTerminalInput(chat);
        if (owner) origin.recordTerminalInput(chat, false, 'new draft');
        reply.reject(new Error('The daemon went away.'));
        await pending;
        expect(origin.isTerminalRemotePending(chat)).toBe(false);
        if (owner) {
          expect(origin.takeTerminalPromptOrigin(chat, true)).toBe('local');
          origin.forgetTerminalInput(chat);
        }
      },
    );

    it("CAN-10932: stages a Claude launch's read-back MCP headers as a headersHelper and serves them only to its session", async () => {
      const { McpHttpProxyService } =
        await import('../../mcp/http-proxy-service');
      const { CANOPY_HOOKS_CLAUDE_TERMINAL_MCP_HEADERS_PATH } =
        await import('@canopy/desktop-shared/lib/desktop-integration-transport');
      const {
        assembleInteractiveClaudeTerminalLaunch,
        CLAUDE_MCP_HEADERS_HELPER_PLACEHOLDER_AUTHORIZATION,
      } =
        await import('@canopy/core-runtime/node/agent/claude-worker-launch/assemble');
      const secret = 'device-secret-value';
      const headers = {
        Authorization: `Bearer ${secret}`,
        'X-Env': '${FOO}',
      };
      const service = new McpHttpProxyService();
      await service.ensureStarted(await freePort());
      try {
        await service.registerCanopyWorktreeSessionRoute({
          sessionKey: 'session-mh',
          ...scope,
          sdkSessionId: 'sdk-1',
          authToken: AUTH,
          createdAt: Date.now(),
          chatTurn: true,
          hookHandler: () => Promise.resolve(undefined),
        });
        const refs = service.setClaudeMcpHeaders(
          'session-mh',
          new Map([['device', headers]]),
        );
        const ref = refs.get('device') ?? '';
        const url = service.getClaudeMcpHeadersUrl('session-mh');
        expect(new URL(url).pathname).toBe(
          `${CANOPY_HOOKS_CLAUDE_TERMINAL_MCP_HEADERS_PATH}/session-mh`,
        );

        const assembly = assembleInteractiveClaudeTerminalLaunch({
          platform: 'linux',
          brand: {
            internalName: 'canopy',
            displayName: 'Canopy',
            integrationTokenEnvVar: 'CANOPY_TOKEN',
            envName: (suffix) => `CANOPY_${suffix}`,
            envCandidates: (suffix) => [`CANOPY_${suffix}`],
          },
          binaries: { ripgrepBinaryPath: '/rg', nodeExecutablePath: '/node' },
          endpoint: { mcpUrl: url, hookUrl: url },
          tokenTransport: 'env',
          ...scope,
          cwd: '/work',
          runtimeDir: '/rt',
          sessionKey: 'session-mh',
          authToken: AUTH,
          sdkSessionId: 'sdk-1',
          resumeExistingSession: false,
          settingSources: [],
          thinking: {},
          canopyMcpServerName: 'canopy',
          suppressNativeAutoMemory: false,
          mcpServers: {
            device: { type: 'http', url: 'https://device.test/mcp', headers },
          },
          mcpHeadersHelper: { url, refs },
          now: () => 1,
          warn: () => undefined,
        });
        for (const file of assembly.files)
          expect(file.content).not.toContain(secret);
        const config = assembly.files.find(
          (file) => file.role === 'mcp-config',
        );
        const staged = JSON.parse(config?.content ?? '{}') as {
          mcpServers?: Record<string, unknown>;
        };
        expect(staged.mcpServers?.device).toEqual({
          type: 'http',
          url: 'https://device.test/mcp',
          headers: {
            Authorization: CLAUDE_MCP_HEADERS_HELPER_PLACEHOLDER_AUTHORIZATION,
          },
          headersHelper: `'/rt/canopy-mcp-headers.sh' ${ref}`,
        });

        const get = (token?: string, method = 'GET'): Promise<unknown> =>
          new Promise((resolve, reject) => {
            const req = request(`${url}/${ref}`, {
              method,
              headers: token ? { authorization: `Bearer ${token}` } : {},
            });
            req.on('error', reject);
            req.on('response', (response) => {
              let data = '';
              response.on('data', (chunk: Buffer) => (data += String(chunk)));
              response.on('end', () =>
                resolve([response.statusCode, data && JSON.parse(data)]),
              );
            });
            req.end();
          });
        await expect(get(AUTH)).resolves.toEqual([200, { headers }]);
        await expect(get()).resolves.toEqual([401, '']);
        await expect(get(AUTH, 'POST')).resolves.toEqual([405, '']);
        service.unregisterMcpProxyRoutesForSession('session-mh');
        await expect(get(AUTH)).resolves.toEqual([404, '']);
      } finally {
        service.unregisterCanopyWorktreeSessionRoute('session-mh');
        await service.shutdown();
      }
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

    it.each(['body read', 'memory preparation'] as const)(
      'rejects a replaced HTTP hook route during %s (NX20)',
      async (when) => {
        const { McpHttpProxyService } =
          await import('../../mcp/http-proxy-service');
        const { createClaudeTerminalHookForwarder } =
          await import('../daemon-claude-terminal-hook-route');
        const {
          recordTerminalInput,
          takeTerminalPromptOrigin,
          forgetTerminalInput,
        } = await import('../../remote-control/host/terminal-input-origin');
        const service = new McpHttpProxyService();
        const authenticated = Promise.withResolvers<void>();
        const preparing = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const sessionKey = 'reused-hook';
        const instruction = jest.fn().mockResolvedValue({ output: null });
        const forward = createClaudeTerminalHookForwarder(scope, sessionKey, {
          ownsTerminal: () => true,
          session: () => Promise.resolve({ instruction }),
          admitBotPrompt: async (): Promise<string> => {
            preparing.resolve();
            await resume.promise;
            return 'Old memory';
          },
        });
        await service.ensureStarted(await freePort());
        try {
          const route = {
            ...scope,
            sessionKey,
            sdkSessionId: 'sdk-1',
            chatTurn: true,
            createdAt: Date.now(),
            get authToken(): string {
              authenticated.resolve();
              return AUTH;
            },
            hookHandler: forward,
          };
          await service.registerCanopyWorktreeSessionRoute(route);
          const reading = when === 'body read';
          const pending = post(
            service.getClaudeTerminalHookUrl(sessionKey),
            {
              hookEventName: 'UserPromptSubmit',
              hookPayload: { prompt: 'old' },
            },
            reading ? resume.promise : undefined,
          );
          await Promise.race([
            reading ? authenticated.promise : preparing.promise,
            pending,
          ]);
          service.unregisterCanopyWorktreeSessionRoute(sessionKey);
          const replacement = jest.fn();
          await service.registerCanopyWorktreeSessionRoute({
            ...route,
            hookHandler: replacement,
          });
          recordTerminalInput(scope, false);
          resume.resolve();
          const response = await pending;
          expect(takeTerminalPromptOrigin(scope, true)).toBe('local');
          expect(instruction).not.toHaveBeenCalled();
          expect(replacement).not.toHaveBeenCalled();
          if (reading) expect(response.status).toBe(404);
        } finally {
          resume.resolve();
          forgetTerminalInput(scope);
          service.unregisterCanopyWorktreeSessionRoute(sessionKey);
          await service.shutdown();
        }
      },
      30_000,
    );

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

    it('takes worktree, standalone, code review, Bot and App Advisor chats under the daemon route to the daemon and never pipeline editor or app-scope chats', async () => {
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
        for (const projectId of [
          STANDALONE_CHAT_PROJECT_ID,
          CODE_REVIEW_CHAT_PROJECT_ID,
          APP_ADVISOR_PROJECT_ID,
          'bot--01hzk3m5n7p9q1r3s5t7v9w1x3',
        ])
          expect(
            route.usesDaemonClaudeTerminalHooks(
              { projectId, worktreeId: 'wt-1' },
              'daemon',
              platform,
            ),
          ).toBe(true);
        for (const projectId of [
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
        ).toBe(true);
      }
      const service = readFileSync(
        join(__dirname, '../../integration/claude-terminal-session-service.ts'),
        'utf8',
      );
      expect(service).toContain(
        "if (!usesDaemonClaudeTerminalHooks(request, 'daemon'))\n      throw new ClaudeTerminalLaunchError(",
      );
      expect(service).toContain(
        'if (approvalTarget === null) throw chatProjectNotFound();\n      const placement = await daemonTakesClaudeTerminalLaunch(',
      );
      expect(service).toContain(
        'const placedTerminal = await spawnDaemonOwnedClaudeTerminal(\n        spawnRequest,\n        placement,',
      );
      expect(service.match(/spawn\w*Terminal\(/g)).toEqual([
        'spawnDaemonOwnedClaudeTerminal(',
      ]);
    });
  });
}
