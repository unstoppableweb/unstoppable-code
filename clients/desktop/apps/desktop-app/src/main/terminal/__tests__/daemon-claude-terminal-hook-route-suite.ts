import { standIn } from '@canopy/core-runtime/platform/testing';
import { createServer, request } from 'node:http';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { terminalPresentationPrompt } from '@canopy/desktop-shared/lib/terminal-presentation';
import type { McpHttpProxyService } from '../../mcp/http-proxy-service';
import { forgetDoMock } from './forget-do-mock';
import type * as HookRoute from '../daemon-claude-terminal-hook-route';

type HookHandler = Parameters<
  McpHttpProxyService['registerCanopyWorktreeSessionRoute']
>[0]['hookHandler'];

const scope = { projectId: 'proj-1', worktreeId: 'wt-1', chatId: 'chat-1' };
const AUTH = 'route-token-'.padEnd(43, 'x');
const KEY = 'session-1';

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() =>
        resolve(address && typeof address === 'object' ? address.port : 0),
      );
    });
  });
}

function send(
  url: string,
  { method = 'POST', token = AUTH, body = '', ready = Promise.resolve() } = {},
): Promise<[number | undefined, unknown]> {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token && { authorization: `Bearer ${token}` }),
        ...(body && { 'content-length': Buffer.byteLength(body) }),
      },
    });
    req.on('error', reject);
    req.on('response', (response) => {
      let data = '';
      response.on('data', (chunk: Buffer) => (data += String(chunk)));
      response.on('end', () =>
        resolve([response.statusCode, data ? JSON.parse(data) : null]),
      );
    });
    req.flushHeaders();
    void ready.then(() => req.end(body), reject);
  });
}

export function registerDaemonClaudeTerminalHookRouteGolden(): void {
  describe('Claude Code running in a terminal', () => {
    let hooks: typeof HookRoute;
    let service: McpHttpProxyService;
    beforeAll(async () => {
      hooks = await import('../daemon-claude-terminal-hook-route');
    });
    beforeEach(async () => {
      const proxy = await import('../../mcp/http-proxy-service');
      service = new proxy.McpHttpProxyService();
      await service.ensureStarted(await freePort());
    });
    afterEach(async () => {
      service.unregisterCanopyWorktreeSessionRoute(KEY);
      await service.shutdown();
    });
    const register = (
      hookHandler: HookHandler,
      onRead?: () => void,
    ): Promise<unknown> =>
      service.registerCanopyWorktreeSessionRoute({
        ...scope,
        sessionKey: KEY,
        sdkSessionId: 'sdk-1',
        createdAt: Date.now(),
        chatTurn: true,
        hookHandler,
        get authToken(): string {
          onRead?.();
          return AUTH;
        },
      });
    const post = (
      hookEventName: string,
      hookPayload: unknown,
      ready?: Promise<void>,
    ): Promise<[number | undefined, unknown]> =>
      send(service.getClaudeTerminalHookUrl(KEY), {
        body: JSON.stringify({ hookEventName, hookPayload }),
        ready,
      });

    it('asks the background service before each tool, and may not use it without an answer', async () => {
      const decided = (
        permissionDecision: string,
        permissionDecisionReason?: string,
      ): object => ({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision,
          ...(permissionDecisionReason && { permissionDecisionReason }),
        },
      });
      const instruction = jest.fn();
      const answer = (output: unknown): unknown =>
        instruction.mockResolvedValueOnce({ output });
      let owned = true;
      await register(
        hooks.createClaudeTerminalHookForwarder(scope, KEY, {
          ownsTerminal: () => owned,
          session: () => Promise.resolve({ instruction }),
          takePromptOrigin: (chat, consume) =>
            chat.chatId === scope.chatId && consume ? 'remote' : 'local',
        }),
      );
      const prompt = { prompt: 'hello', session_id: 'sdk-1' };
      answer(null);
      await expect(post('UserPromptSubmit', prompt)).resolves.toEqual([
        200,
        null,
      ]);
      const tool = {
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
        tool_use_id: 'tool-1',
      };
      answer(decided('allow'));
      await expect(post('PreToolUse', tool)).resolves.toEqual([
        200,
        decided('allow'),
      ]);
      const asked = { scope, sessionKey: KEY };
      const submission: unknown = expect.any(String);
      expect(instruction.mock.calls).toEqual([
        [
          'core.terminal.claude.hook',
          {
            ...asked,
            hookEventName: 'UserPromptSubmit',
            hookPayload: { ...prompt, __mainPromptSubmission: submission },
            origin: 'remote',
          },
        ],
        [
          'core.terminal.claude.hook',
          { ...asked, hookEventName: 'PreToolUse', hookPayload: tool },
        ],
      ]);

      instruction.mockReset();
      const denied = decided('deny', 'Approval session is unavailable.');
      instruction.mockRejectedValue(new Error('The daemon went away.'));
      await expect(post('PreToolUse', tool)).resolves.toEqual([200, denied]);
      await expect(post('Stop', {})).resolves.toEqual([200, null]);
      instruction.mockReset().mockResolvedValue({ output: decided('allow') });
      owned = false;
      await expect(post('PreToolUse', tool)).resolves.toEqual([200, denied]);
      expect(instruction).not.toHaveBeenCalled();
    }, 30_000);

    it('reads the secret headers of its MCP servers with its own token, never from a file', async () => {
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
      await register(() => Promise.resolve(undefined));
      const refs = service.setClaudeMcpHeaders(
        KEY,
        new Map([['device', headers]]),
      );
      const ref = refs.get('device') ?? '';
      const url = service.getClaudeMcpHeadersUrl(KEY);
      expect(new URL(url).pathname).toBe(
        `${CANOPY_HOOKS_CLAUDE_TERMINAL_MCP_HEADERS_PATH}/${KEY}`,
      );
      const { files } = assembleInteractiveClaudeTerminalLaunch({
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
        sessionKey: KEY,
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
      for (const { content } of files) expect(content).not.toContain(secret);
      const config = files.find(({ role }) => role === 'mcp-config');
      expect(JSON.parse(config?.content ?? '{}')).toMatchObject({
        mcpServers: {
          device: {
            type: 'http',
            headers: {
              Authorization:
                CLAUDE_MCP_HEADERS_HELPER_PLACEHOLDER_AUTHORIZATION,
            },
            url: 'https://device.test/mcp',
            headersHelper: `'/rt/canopy-mcp-headers.sh' ${ref}`,
          },
        },
      });
      const read = (method = 'GET', token = AUTH): Promise<unknown> =>
        send(`${url}/${ref}`, { method, token });
      await expect(read()).resolves.toEqual([200, { headers }]);
      await expect(read('GET', '')).resolves.toEqual([401, null]);
      await expect(read('POST')).resolves.toEqual([405, null]);
      service.unregisterMcpProxyRoutesForSession(KEY);
      await expect(read()).resolves.toEqual([404, null]);
    }, 30_000);

    it("treats a prompt the background service never heard of as another computer's unless it was typed here", async () => {
      const { isTerminalRemotePending, recordTerminalInput } =
        await import('../../remote-control/host/terminal-input-origin');
      const typing = await import('../../remote-control/host/terminal-typing');
      const away = (): Promise<never> =>
        Promise.reject(new Error('The daemon went away.'));
      const forwarder = (
        chat: typeof scope,
        options: object = {},
      ): ReturnType<typeof hooks.createClaudeTerminalHookForwarder> =>
        hooks.createClaudeTerminalHookForwarder(chat, KEY, {
          ownsTerminal: () => true,
          session: () => Promise.resolve({ instruction: away }),
          ...options,
        });
      const never = (): Promise<never> => new Promise(() => undefined);
      const stored = terminalPresentationPrompt('Go', 'lost-input');
      for (const [prompt, origin, remote, silent] of [
        ['typed', 'remote', true, true],
        ['typed', 'none', true],
        ['typed', 'local', false],
        [stored, 'local', true],
        [stored, 'main', false],
      ] as const) {
        const chat = { ...scope, chatId: `lost-${origin}-${prompt.length}` };
        const forward = forwarder(chat, {
          takePromptOrigin: () => origin,
          ...(silent && { admitBotPrompt: never }),
        });
        const answered = forward({
          hookEventName: 'UserPromptSubmit',
          hookPayload: { prompt },
        });
        if (!silent) await answered;
        expect([chat.chatId, isTerminalRemotePending(chat)]).toEqual([
          chat.chatId,
          remote,
        ]);
        expect(typing.wasTerminalInputSubmitted(chat, 'lost-input')).toBe(
          prompt === stored,
        );
        expect(typing.terminalTurnUnreported(chat)).toBe(true);
        await forward({ hookEventName: 'Stop', hookPayload: {} });
        expect(typing.terminalTurnUnreported(chat)).toBe(false);
      }

      const compacting = { ...scope, chatId: 'compacting' };
      recordTerminalInput(compacting, false, '/compact\r');
      const later = Date.now() + 10_000;
      const now = jest.spyOn(Date, 'now').mockReturnValue(later);
      try {
        expect(typing.terminalMayBeWorking(compacting)).toBe(true);
        await forwarder(compacting)({
          hookEventName: 'PostCompact',
          hookPayload: {},
        });
        expect(typing.terminalMayBeWorking(compacting)).toBe(false);
      } finally {
        now.mockRestore();
      }
    });

    it.each([
      ['still arriving', 404, 0],
      ['being prepared', 200, 0],
      ['being sent', 200, 1],
    ])(
      'does not take a prompt sent to the terminal it replaced, which was %s',
      async (stage, status, sent) => {
        const origin =
          await import('../../remote-control/host/terminal-input-origin');
        const typing =
          await import('../../remote-control/host/terminal-typing');
        const reached = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const pauseAt = (here: string): Promise<void> => {
          if (stage !== here) return Promise.resolve();
          reached.resolve();
          return resume.promise;
        };
        const instruction = jest.fn(async () => {
          await pauseAt('being sent');
          throw new Error('The daemon went away.');
        });
        await register(
          hooks.createClaudeTerminalHookForwarder(scope, KEY, {
            ownsTerminal: () => true,
            session: () => Promise.resolve({ instruction }),
            admitBotPrompt: async (): Promise<string> => {
              await pauseAt('being prepared');
              return 'Old memory';
            },
          }),
          () => void pauseAt('still arriving'),
        );
        origin.recordTerminalInput(scope, false);
        try {
          const pending = post(
            'UserPromptSubmit',
            { prompt: terminalPresentationPrompt('old', 'late') },
            stage === 'still arriving' ? resume.promise : undefined,
          );
          await Promise.race([reached.promise, pending]);
          service.unregisterCanopyWorktreeSessionRoute(KEY);
          origin.forgetTerminalInput(scope);
          const replacement = jest.fn();
          await register(replacement);
          const mark = typing.terminalTypingMark();
          origin.recordTerminalInput(scope, false, 'new draft');
          resume.resolve();
          await expect(pending).resolves.toEqual([status, null]);
          expect(instruction).toHaveBeenCalledTimes(sent);
          expect(replacement).not.toHaveBeenCalled();
          expect(origin.isTerminalRemotePending(scope)).toBe(false);
          expect(typing.terminalTurnUnreported(scope)).toBe(false);
          expect(typing.terminalHoldsTyping(scope, mark)).toBe(true);
          expect(origin.takeTerminalPromptOrigin(scope, true)).toBe('local');
        } finally {
          resume.resolve();
          origin.forgetTerminalInput(scope);
        }
      },
      30_000,
    );

    it.each(['exit', 'replacement'])(
      'ignores a hook body that finishes arriving after %s',
      async (end): Promise<void> => {
        const origin =
          await import('../../remote-control/host/terminal-input-origin');
        const typing =
          await import('../../remote-control/host/terminal-typing');
        const chat = { ...scope, chatId: `body-${end}` };
        let owner: string | undefined = 'first';
        const instruction = jest.fn().mockResolvedValue({ output: null });
        const forward = hooks.createClaudeTerminalHookForwarder(chat, 'first', {
          ownsTerminal: (): boolean => owner === 'first',
          session: (): Promise<{ instruction: typeof instruction }> =>
            Promise.resolve({ instruction }),
        });
        const body = Promise.withResolvers<Parameters<typeof forward>[0]>();
        const pending = body.promise.then(forward);
        owner = end === 'exit' ? undefined : 'second';
        origin.forgetTerminalInput(chat);
        try {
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
        } finally {
          origin.forgetTerminalInput(chat);
        }
      },
    );

    it('opens, updates and closes a terminal session on its own operations', async (): Promise<void> => {
      const instruction = jest.fn().mockResolvedValue({ applied: true });
      const options = {
        session: (): Promise<{ instruction: typeof instruction }> =>
          Promise.resolve({ instruction }),
      };
      const open = {
        scope,
        sessionKey: KEY,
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
        advisories: { ledger: false },
      };
      await hooks.openDaemonClaudeTerminalSession(open, options);
      await hooks.updateDaemonClaudeTerminalSession(
        { scope, sessionKey: KEY, turnCancelled: true },
        options,
      );
      await hooks.closeDaemonClaudeTerminalSession(scope, KEY, options);
      expect(instruction.mock.calls).toEqual([
        ['core.terminal.claude.session.open', open],
        [
          'core.terminal.claude.session.update',
          { scope, sessionKey: KEY, turnCancelled: true },
        ],
        ['core.terminal.claude.session.close', { scope, sessionKey: KEY }],
      ]);
    });

    it('gets its token once, only for the launch, chat and session it was made for', async () => {
      const { answerDaemonClaudeTerminalRequest } =
        await import('../../canopy-runtime/daemon-claude-terminal-owner');
      hooks.resetClaudeTerminalLaunchVouchersForTests();
      const ask = (other: object = {}): Promise<unknown> =>
        answerDaemonClaudeTerminalRequest(
          {
            kind: 'claudeTerminal.launch.credentials',
            sessionKey: KEY,
            launchId: 'launch-1',
            ...scope,
            ...other,
          },
          new AbortController().signal,
        );
      const vouch = (now?: number): void =>
        hooks.vouchClaudeTerminalLaunch(
          'launch-1',
          { sessionKey: KEY, scope, token: AUTH },
          now,
        );
      const refused = { status: 'failure' };
      await expect(ask()).resolves.toMatchObject(refused);
      for (const other of [
        { chatId: 'other' },
        { worktreeId: 'other' },
        { projectId: 'other' },
        { sessionKey: 'other' },
      ]) {
        vouch();
        await expect(ask(other)).resolves.toMatchObject(refused);
        await expect(ask()).resolves.toMatchObject(refused);
      }
      vouch();
      await expect(ask({ launchId: 'other' })).resolves.toMatchObject(refused);
      await expect(ask()).resolves.toEqual({
        status: 'claudeTerminal.launch.credentials',
        token: AUTH,
      });
      await expect(ask()).resolves.toMatchObject(refused);
      vouch(Date.now() - 61_000);
      await expect(ask()).resolves.toMatchObject(refused);
      vouch();
      hooks.withdrawClaudeTerminalLaunch('launch-1');
      await expect(ask()).resolves.toMatchObject(refused);
    });

    it('may not change the approval files of the project its chat belongs to', async () => {
      const open = jest.fn();
      const path = '../daemon-claude-terminal-hook-route';
      await jest.isolateModulesAsync(async () => {
        const targets = await import('@canopy/protocol/chat-targets');
        const paths = await import('../../lib/paths');
        const cowork = await import('../../lib/cowork-migration-map');
        const registry = paths.getCodeReviewRegistryFilePath();
        jest.dontMock('../../integration/claude-terminal-session-service');
        jest.doMock(path, () => ({
          ...jest.requireActual<object>(path),
          openDaemonClaudeTerminalSession: open,
        }));
        try {
          await cowork.writeCoworkMigrationMap({ 'legacy-1': 'policy-ws' });
          mkdirSync(dirname(registry), { recursive: true });
          const review = { projectId: 'policy-ws', worktreeId: 'wt-r' };
          writeFileSync(
            registry,
            JSON.stringify({ version: 1, targets: { 'review-1': review } }),
          );
          const { DefaultClaudeTerminalSessionService } =
            await import('../../integration/claude-terminal-session-service');
          const sessions = new DefaultClaudeTerminalSessionService();
          const dataDir = realpathSync(paths.getDataDir());
          for (const [projectId, worktreeId, policy] of [
            [targets.STANDALONE_CHAT_PROJECT_ID, 'legacy-1', 'policy-ws'],
            [targets.CODE_REVIEW_CHAT_PROJECT_ID, 'review-1', 'policy-ws'],
            ['proj-1', 'wt-1', 'proj-1'],
          ] as const) {
            await sessions['openDaemonHookSession'](
              standIn({
                projectId,
                worktreeId,
                chatId: 'chat-1',
                planMode: false,
              }),
              {
                sessionKey: KEY,
                authToken: AUTH,
                runtimeDir: '/runtime',
                files: [],
                env: {},
                cwd: dataDir,
                sessionRules: [],
                cardWindow: () => null,
              },
            );
            const file = (name: string): string =>
              join(dataDir, 'workspaces', policy, name);
            const fileWrite: unknown = expect.arrayContaining([
              file('approvals.json'),
            ]);
            const approval: unknown = expect.objectContaining({
              protectedPaths: {
                fileWrite,
                writeOnly: [file('CLAUDE.md'), file('AGENTS.md')],
              },
            });
            expect(open).toHaveBeenLastCalledWith(
              expect.objectContaining({
                scope: { projectId, worktreeId, chatId: 'chat-1' },
                approval,
              }),
            );
          }
        } finally {
          rmSync(registry, { force: true });
          rmSync(paths.getCoworkMigrationMapFilePath(), { force: true });
          forgetDoMock(path);
        }
      });
    }, 30_000);

    it('belongs to the background service in every chat but those of the app itself', async () => {
      const targets = await import('@canopy/protocol/chat-targets');
      for (const [projectId, worktreeId, served] of [
        ['proj-1', 'wt-1', true],
        [targets.STANDALONE_CHAT_PROJECT_ID, 'wt-1', true],
        [targets.CODE_REVIEW_CHAT_PROJECT_ID, 'wt-1', true],
        [targets.APP_ADVISOR_PROJECT_ID, 'wt-1', true],
        ['bot--01hzk3m5n7p9q1r3s5t7v9w1x3', 'wt-1', true],
        ['proj-1', 'home', true],
        [targets.PIPELINE_EDITOR_PROJECT_ID, 'wt-1', false],
        [targets.PLAN_EXPLORE_CHAT_PROJECT_ID, 'wt-1', false],
        ['remote-preview', 'wt-1', false],
      ] as const) {
        const target = { projectId, worktreeId };
        expect(hooks.usesDaemonClaudeTerminalHooks(target, 'daemon')).toBe(
          served,
        );
        expect(hooks.usesDaemonClaudeTerminalHooks(target, 'in_process')).toBe(
          false,
        );
      }
    });
  });
}
