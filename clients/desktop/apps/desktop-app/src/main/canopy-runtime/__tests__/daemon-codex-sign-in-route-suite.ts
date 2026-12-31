import { registerTerminalControlSuite } from './daemon-terminal-controls-suite';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type * as CodexLoginModule from '../../auth/codex-login';
import type * as HooksModule from '../../sign-in-runs/daemon-sign-in-hooks';
import type * as RouteModule from '../../sign-in-runs/daemon-sign-in-route';
import type * as WorkerContextModule from '../../sign-in-runs/sign-in-worker-context';
import type * as WorkerHostModule from '../../sign-in-runs/sign-in-worker-host';

/*
 * CAN-9909 codex-login flip: Electron main's Codex sign-in on core-daemon.
 * core-daemon owns the attempt (worker.agent.signIn.run, .cancel and
 * .retryVerification) over the proven owner connection; main answers the
 * sign-in host channel (core.agent.signInHost.*) from the launch it staged
 * and the login manager's hooks. Pins: every platform is selected and the
 * route fails closed with nothing launched; the staged launch runs only on
 * the daemon's request, in the sign-in worker context, and only ids, an
 * outcome and a verification flag go back; Cancel and Retry go to the
 * daemon, whose stop ends the provider step (a stop nobody asked for is the
 * daemon's window, a timeout) and whose verify runs the check and commit;
 * and an attempt the daemon no longer holds is closed in main without a
 * verified account. Terminal sign-ins (`auth-terminal:start`, `:stop`) run
 * on the same route: only the staged provider launches, the daemon's stop
 * ends the terminal, and a terminal outliving its daemon run is stopped.
 * The channels themselves (`codex-login:start`,
 * `codex-login:cancel`, `codex-login:retry-verification`) are driven through
 * their registered handlers end to end, and the device code reaches only the
 * owning window, never the daemon.
 */

const RUN = 'worker.agent.signIn.run';
const CANCEL = 'worker.agent.signIn.cancel';
const RETRY = 'worker.agent.signIn.retryVerification';
const HOST_REQUESTS = 'core.agent.signInHost.requests';
const HOST_RESPOND = 'core.agent.signInHost.respond';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
};

type Frame =
  | { kind: 'item'; cursor: null; item: Record<string, unknown> }
  | { kind: 'end'; cursor: null; outcome: 'error'; error: null };

interface FakeOwner {
  readonly client: unknown;
  readonly instruction: jest.Mock;
  readonly replies: Record<string, unknown>[];
  /** Sends a host request as the daemon, and waits for main to answer it. */
  request(item: Record<string, unknown>): Promise<Record<string, unknown>>;
  missing: Set<string>;
}

export function registerDaemonCodexSignInRouteSuite(): void {
  describe('daemon provider sign-in route (CAN-9909 codex-login and auth-terminal flip)', () => {
    let route: typeof RouteModule;
    let hooks: typeof HooksModule;
    let workerHost: typeof WorkerHostModule;
    let workerContext: typeof WorkerContextModule;
    let login: typeof CodexLoginModule;
    let mockLatched = false;
    let mockPlatform: 'darwin' | 'linux' | 'win32' = 'darwin';
    let mockOwner: () => Promise<unknown> = () =>
      Promise.reject(new Error('no owner'));
    const mockRecordFailure = jest.fn();
    const mockStopTerminal = jest.fn();
    const mockStartTerminal = jest.fn(() =>
      Promise.resolve({ sessionId: 'term-session' }),
    );
    const mockRevokeGrant = jest.fn(() => Promise.resolve());
    const mockCommit = jest.fn((account: unknown) => Promise.resolve(account));
    const lifetime = new AbortController();
    const anySignal: unknown = expect.any(AbortSignal);
    const anyRequestId: unknown = expect.any(Number);
    const anyError: unknown = expect.any(String);
    let nextRequestId = 0;
    let nextRun = 0;
    const ipcHandlers = new Map<
      string,
      (event: unknown, ...args: unknown[]) => unknown
    >();
    const mockSendToWindow = jest.fn();
    let mockSession: Record<string, unknown> = {};

    const MOCKED = [
      '../electron-daemon-owner',
      '../electron-daemon-health',
      '@canopy/core-platform',
      '../../lib/main-process-logging',
      '../../observability',
      '../../codex/runtime-service',
      '@canopy/core-runtime/node/agent/session',
      '../../lib/usage-limited-chats-registry',
      '../../sign-in-runs/sign-in-runs',
      '../../pipelines/pipeline-execution-registry',
      '../../auth/provider-auth-state',
      '../../lib/provider-connection-events',
      '../../ipc/register',
      '../../lib/window-send',
      '../../lib/open-external',
      '../../remote-control/host/bridge-window',
    ] as const;

    beforeAll(async () => {
      jest.resetModules();
      jest.doMock('../electron-daemon-owner', () => ({
        getDaemonPipelineOwnerClient: (): Promise<unknown> => mockOwner(),
        daemonOwnerLifetime: (): AbortSignal => lifetime.signal,
      }));
      jest.doMock('../electron-daemon-health', () => ({
        getElectronDaemonHealth: (): unknown => ({
          isLatched: (): boolean => mockLatched,
        }),
      }));
      jest.doMock('@canopy/core-platform', () => ({
        ...jest.requireActual<object>('@canopy/core-platform'),
        hostPlatformOperatingSystem: (): string => mockPlatform,
      }));
      jest.doMock('../../lib/main-process-logging', () => ({
        logMainProcessWarn: jest.fn(),
      }));
      jest.doMock('../../observability', () => ({
        peekObservabilityService: (): undefined => undefined,
      }));
      jest.doMock('../../codex/runtime-service', () => ({
        getCodexRuntimeService: (): unknown => ({
          admin: (): unknown => ({ getResourceSnapshots: (): unknown[] => [] }),
          beginAuthentication: (): unknown => mockSession,
        }),
      }));
      jest.doMock('@canopy/core-runtime/node/agent/session', () => ({
        agentSessionRuntime: (): unknown => ({
          getCodexAuthenticationActiveWorkCount: (): number => 0,
          pauseCodexSessionsForAuthentication: (): unknown => ({
            paused: Promise.resolve(0),
            release: jest.fn(),
          }),
        }),
      }));
      jest.doMock('../../ipc/register', () => ({
        registerIpcHandler: (
          channel: string,
          handler: (event: unknown, ...args: unknown[]) => unknown,
        ): void => {
          ipcHandlers.set(channel, handler);
        },
      }));
      jest.doMock('../../lib/window-send', () => ({
        sendToWindow: mockSendToWindow,
      }));
      jest.doMock('../../lib/open-external', () => ({
        openExternalGuarded: jest.fn(),
      }));
      jest.doMock('../../remote-control/host/bridge-window', () => ({
        resolveRemoteBridgeSender: (): null => null,
      }));
      jest.doMock('../../lib/usage-limited-chats-registry', () => ({
        recordCodexAuthenticationGrant: jest.fn(() => Promise.resolve()),
        revokeCodexAuthenticationGrant: mockRevokeGrant,
        hasCodexAuthenticationGrant: jest.fn(() => Promise.resolve(false)),
      }));
      // core.signIn.run's own record is not under test: stage the launch and
      // dispatch the real sign-in worker, as beginSignInRun does.
      jest.doMock('../../sign-in-runs/sign-in-runs', () => ({
        SignInWorkerUnavailableError: class extends Error {},
        setSignInTerminalEventSender: jest.fn(),
        getActiveSignInTerminalSessionId: (): null => null,
        startSignInTerminal: mockStartTerminal,
        controlSignInTerminal: jest.fn(),
        revokeSignInTerminalInput: jest.fn(),
        stopSignInTerminal: mockStopTerminal,
        beginSignInRun: (request: {
          provider: 'codex';
          method: 'chatgpt' | 'chatgptDeviceCode';
          launch: WorkerHostModule.SignInLaunch;
        }): unknown => {
          const signInRunId = `run-ipc-${(nextRun += 1)}`;
          const staged = workerHost.stageSignInLaunch(
            signInRunId,
            request.launch,
          );
          const settled = workerHost.desktopSignInWorker
            .run(
              {
                signInRunId,
                provider: request.provider,
                method: request.method,
              },
              new AbortController().signal,
            )
            .then(
              () => staged.take(),
              () => staged.take(),
            );
          return { signInRunId, settled };
        },
      }));
      jest.doMock('../../pipelines/pipeline-execution-registry', () => ({
        getActivePipelineExecutionHandles: (): unknown[] => [],
      }));
      jest.doMock('../../auth/provider-auth-state', () => ({
        verifiedCodexAccountStatus: (response: { account: unknown }): unknown =>
          response.account,
        commitVerifiedCodexAccount: mockCommit,
        checkCodexAuthStatus: jest.fn(),
        fingerprintCodexRecoveryIdentity: (): string => 'fingerprint',
        checkClaudeAuthStatusObserved: jest.fn(() => Promise.resolve()),
        checkCodexAuthStatusObserved: jest.fn(() => Promise.resolve()),
      }));
      jest.doMock('../../lib/provider-connection-events', () => ({
        classifyConnectionFailure: (): string => 'internal',
        recordProviderConnectionFailure: mockRecordFailure,
        withProviderConnectionAttempt: <T>(
          _provider: string,
          _kind: string,
          _signal: AbortSignal | undefined,
          run: () => Promise<T>,
        ): Promise<T> => run(),
      }));
      // One registry, not an isolate: the worker host loads the route lazily
      // at run time, and it must share the context and hooks used here.
      route = await import('../../sign-in-runs/daemon-sign-in-route');
      hooks = await import('../../sign-in-runs/daemon-sign-in-hooks');
      workerHost = await import('../../sign-in-runs/sign-in-worker-host');
      workerContext = await import('../../sign-in-runs/sign-in-worker-context');
      login = await import('../../auth/codex-login');
    });

    afterAll(() => {
      for (const name of MOCKED) jest.dontMock(name);
      jest.resetModules();
    });

    beforeEach(() => {
      mockLatched = false;
      mockPlatform = 'darwin';
      mockRecordFailure.mockReset();
      mockRevokeGrant.mockClear();
      mockCommit.mockClear();
      route.resetDaemonSignInRouteForTests();
      hooks.resetDaemonSignInEntriesForTests();
    });

    function fakeOwner(
      onInstruction: (
        name: string,
        params: Record<string, unknown>,
      ) => Promise<unknown> = () => Promise.resolve({}),
    ): FakeOwner {
      let deliver: ((frame: Frame) => void) | undefined;
      const replies: Record<string, unknown>[] = [];
      const answered = new Map<
        number,
        (reply: Record<string, unknown>) => void
      >();
      const missing = new Set<string>();
      const instruction = jest.fn(
        (name: string, params: Record<string, unknown>): Promise<unknown> => {
          if (name === HOST_RESPOND) {
            const reply = params.reply as Record<string, unknown>;
            replies.push(reply);
            answered.get(reply.requestId as number)?.(reply);
            return Promise.resolve({});
          }
          return onInstruction(name, params);
        },
      );
      const client = {
        signal: new AbortController().signal,
        manifest: {
          has: (_kind: string, name: string): boolean => !missing.has(name),
        },
        instruction,
        openStream: jest.fn(
          (
            name: string,
            _params: unknown,
            options: { onFrame: (frame: Frame) => void },
          ): Promise<unknown> => {
            expect(name).toBe(HOST_REQUESTS);
            deliver = options.onFrame;
            return Promise.resolve({ close: jest.fn() });
          },
        ),
      };
      return {
        client,
        instruction,
        replies,
        missing,
        request: (item): Promise<Record<string, unknown>> =>
          new Promise((resolve) => {
            const requestId = (nextRequestId += 1);
            answered.set(requestId, resolve);
            deliver?.({
              kind: 'item',
              cursor: null,
              item: {
                requestId,
                deadlineAtMs: Date.now() + 60_000,
                params: {},
                ...item,
              },
            });
          }),
      };
    }

    /** Opens the host channel on `owner` with a run the daemon never starts. */
    async function openHost(owner: FakeOwner): Promise<void> {
      const never = new Promise<never>(() => undefined);
      mockOwner = (): Promise<unknown> => Promise.resolve(owner.client);
      owner.instruction.mockImplementationOnce(() => never);
      void route.runSignInOnDaemon(
        { signInRunId: 'host-open', provider: 'codex', method: 'chatgpt' },
        new AbortController().signal,
        { launch: jest.fn(), redeemed: jest.fn() },
      );
      await settle();
    }

    it('selects darwin, linux and win32, and refuses before anything launches when the daemon is latched, the owner is missing or the owner lacks the sign-in operations', async () => {
      expect(route.DAEMON_SIGN_IN_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        mockPlatform = platform;
        expect(route.selectDaemonSignIn()).toBe(true);
      }
      const refusedWith = {
        payload: {
          kind: 'failed_precondition',
          code: 'worker.agent.signInLaunchUnavailable',
        },
      };
      const params = {
        signInRunId: 'run-refused',
        provider: 'codex' as const,
        method: 'chatgpt' as const,
      };
      const staged = { launch: jest.fn(), redeemed: jest.fn() };
      const owner = fakeOwner();
      mockOwner = (): Promise<unknown> => Promise.resolve(owner.client);

      // CAN-10731: each refusal records the step that failed (and its
      // cause) for the run, so beginSignInRun logs it once and keeps it.
      const refusal = (): HooksModule.SignInStartRefusal | undefined =>
        hooks.takeSignInStartRefusal(params.signInRunId);

      mockLatched = true;
      expect(route.selectDaemonSignIn()).toBe(false);
      await expect(
        route.runSignInOnDaemon(params, new AbortController().signal, staged),
      ).rejects.toMatchObject(refusedWith);
      expect(refusal()).toEqual({ step: 'route-not-selected:latched' });
      mockLatched = false;

      const noOwner = new Error('no owner');
      mockOwner = (): Promise<unknown> => Promise.reject(noOwner);
      await expect(
        route.runSignInOnDaemon(params, new AbortController().signal, staged),
      ).rejects.toMatchObject(refusedWith);
      expect(refusal()).toEqual({ step: 'owner-client', cause: noOwner });
      expect(hooks.describeSignInFailure(noOwner)).toEqual({ name: 'Error' });

      mockOwner = (): Promise<unknown> => Promise.resolve(owner.client);
      for (const name of [RUN, CANCEL, RETRY, HOST_RESPOND, HOST_REQUESTS]) {
        owner.missing.clear();
        owner.missing.add(name);
        await expect(
          route.runSignInOnDaemon(params, new AbortController().signal, staged),
        ).rejects.toMatchObject(refusedWith);
        expect(refusal()).toEqual({ step: `manifest-missing:${name}` });
      }
      expect(staged.launch).not.toHaveBeenCalled();
      expect(staged.redeemed).not.toHaveBeenCalled();
      expect(owner.instruction).not.toHaveBeenCalled();
      // Cancel and Retry fail closed the same way.
      mockLatched = true;
      await expect(route.cancelSignInOnDaemon('run')).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      await expect(
        route.retrySignInVerificationOnDaemon('run'),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    });

    it('routes a Codex run from the sign-in worker host to the daemon, keyed by its run id, and runs the staged launch only on the daemon request, in the sign-in worker context, answering with ids, an outcome and the verification flag', async () => {
      const run = Promise.withResolvers<unknown>();
      const owner = fakeOwner((name) =>
        name === RUN ? run.promise : Promise.resolve({}),
      );
      mockOwner = (): Promise<unknown> => Promise.resolve(owner.client);
      let inWorker = false;
      const launch = jest.fn(
        (): Promise<WorkerHostModule.SignInLaunchOutcome> => {
          workerContext.assertSignInWorkerContext('test launch');
          inWorker = true;
          return Promise.resolve({
            status: 'succeeded',
            exitCode: null,
            signal: null,
            verification: 'required',
          });
        },
      );
      const staged = workerHost.stageSignInLaunch('run-1', launch);
      const params = {
        signInRunId: 'run-1',
        provider: 'codex' as const,
        method: 'chatgptDeviceCode' as const,
      };
      const result = workerHost.desktopSignInWorker.run(
        params,
        new AbortController().signal,
      );
      await settle();
      expect(owner.instruction).toHaveBeenCalledWith(RUN, params, {
        metadata: { idempotencyKey: 'run-1' },
        signal: anySignal,
      });
      expect(launch).not.toHaveBeenCalled();

      expect(
        await owner.request({
          signInRunId: 'run-1',
          method: 'launch',
          params: { provider: 'codex', method: 'chatgptDeviceCode' },
        }),
      ).toEqual({
        signInRunId: 'run-1',
        requestId: anyRequestId,
        method: 'launch',
        ok: true,
        result: {
          outcome: 'succeeded',
          exitCode: null,
          signal: null,
          verification: 'required',
        },
      });
      expect(inWorker).toBe(true);
      // Redeemed once: a repeat, another run or another provider ran nothing.
      for (const item of [
        {
          signInRunId: 'run-1',
          params: { provider: 'codex', method: 'chatgpt' },
        },
        {
          signInRunId: 'other',
          params: { provider: 'codex', method: 'chatgpt' },
        },
      ])
        expect(
          await owner.request({ ...item, method: 'launch' }),
        ).toMatchObject({ ok: false, reason: 'notStaged' });
      expect(launch).toHaveBeenCalledTimes(1);
      // A check for a run nobody attached hooks to verifies nothing.
      expect(
        await owner.request({ signInRunId: 'run-1', method: 'verify' }),
      ).toMatchObject({ ok: false, reason: 'notStaged' });
      // A request already past its deadline is refused unrun.
      expect(
        await owner.request({
          signInRunId: 'run-1',
          method: 'verify',
          deadlineAtMs: 0,
        }),
      ).toMatchObject({ ok: false, reason: 'expired' });

      const settled = {
        signInRunId: 'run-1',
        provider: 'codex',
        status: 'succeeded',
        credentialEffects: ['codex.darwin.auth-store'],
        exitCode: null,
        signal: null,
      };
      run.resolve(settled);
      await expect(result).resolves.toEqual(settled);
      expect(staged.take()).toEqual({ ran: true });
      // Nothing but these keys ever crosses back to the daemon.
      for (const reply of owner.replies)
        for (const key of Object.keys(reply))
          expect([
            'signInRunId',
            'requestId',
            'method',
            'ok',
            'result',
            'reason',
          ]).toContain(key);
    });

    function manager(
      signInRunId: string,
      phase: 'waiting' | 'verification-failed',
      verifyAccount: () => Promise<unknown>,
    ): {
      manager: CodexLoginModule.CodexLoginManager;
      launched: jest.Mock;
      closed: jest.Mock;
    } {
      const instance = new login.CodexLoginManager();
      const launched = jest.fn();
      const closed = jest.fn(() => Promise.resolve());
      const internals = instance as unknown as {
        hostHooks(id: string): HooksModule.DaemonSignInAttemptHooks;
      };
      Object.assign(instance, {
        state: {
          attemptId: `attempt-${signInRunId}`,
          phase,
          activeWorkCount: 0,
          ...(phase === 'verification-failed' && { outcome: 'success' }),
        },
        session: {
          retireLogin: (): Promise<void> => Promise.resolve(),
          verifyAccount,
          close: closed,
          ready: Promise.resolve(),
        },
        signInRunId,
        attemptDone:
          phase === 'waiting'
            ? { promise: new Promise(() => undefined), resolve: launched }
            : null,
        ...(phase === 'verification-failed' && { cancelled: true }),
      });
      Object.assign(instance, {
        detachHooks: hooks.attachDaemonSignInHooks(
          signInRunId,
          internals.hostHooks(signInRunId),
        ),
      });
      return { manager: instance, launched, closed };
    }

    const ACCOUNT = {
      type: 'chatgpt',
      email: 'new@example.com',
      planType: 'plus',
    };

    it('sends Cancel to the daemon, whose stop ends the provider step for its check, and whose verify runs the check and commit', async () => {
      const owner: FakeOwner = fakeOwner((name, params) => {
        if (name !== CANCEL) return Promise.resolve({});
        // The daemon stops the provider step, then checks the account.
        void owner
          .request({ signInRunId: params.signInRunId, method: 'cancel' })
          .then(() =>
            owner.request({
              signInRunId: params.signInRunId,
              method: 'verify',
            }),
          );
        return Promise.resolve({
          signInRunId: params.signInRunId,
          cancel: 'stopping',
        });
      });
      await openHost(owner);
      const { manager: cancelled, launched } = manager('run-c', 'waiting', () =>
        Promise.resolve({ account: ACCOUNT }),
      );
      await expect(cancelled.cancel()).resolves.toMatchObject({
        phase: 'complete',
        outcome: 'cancelled',
        account: ACCOUNT,
      });
      expect(owner.instruction).toHaveBeenCalledWith(CANCEL, {
        signInRunId: 'run-c',
      });
      // The provider step ended on the daemon's stop, still needing a check.
      expect(launched).toHaveBeenCalledWith({
        status: 'cancelled',
        exitCode: null,
        signal: null,
        verification: 'required',
      });
      expect(mockCommit).toHaveBeenCalledTimes(1);
      expect(
        owner.replies.find((reply) => reply.method === 'verify'),
      ).toMatchObject({ ok: true, result: { verified: true } });
    });

    it('reads a stop nobody asked for as the daemon window closing: a timeout, checked like desktop', async () => {
      const owner = fakeOwner();
      await openHost(owner);
      const { manager: timedOut, launched } = manager('run-t', 'waiting', () =>
        Promise.reject(new Error('signed out')),
      );
      await owner.request({ signInRunId: 'run-t', method: 'cancel' });
      expect(launched).toHaveBeenCalledWith({
        status: 'failed',
        exitCode: null,
        signal: null,
        verification: 'required',
      });
      expect(
        await owner.request({ signInRunId: 'run-t', method: 'verify' }),
      ).toMatchObject({ ok: true, result: { verified: false } });
      expect(
        (timedOut as unknown as { state: { phase: string } }).state.phase,
      ).toBe('verification-failed');
      expect(mockRecordFailure).toHaveBeenCalledWith(
        'codex',
        'native_login',
        'timeout',
      );
    });

    it('sends Retry to the daemon, which asks for the check; a daemon that no longer holds the attempt fails it closed, and Cancel then closes it without a verified account', async () => {
      const missing = new Set<string>();
      const owner: FakeOwner = fakeOwner((name, params) => {
        if (missing.has(String(params.signInRunId)))
          return Promise.reject(
            Object.assign(new Error('gone'), {
              payload: {
                kind: 'failed_precondition',
                code: 'worker.agent.signInAttemptNotFound',
              },
            }),
          );
        if (name === RETRY) {
          void owner.request({
            signInRunId: params.signInRunId,
            method: 'verify',
          });
          return Promise.resolve({
            signInRunId: params.signInRunId,
            verification: 'verified',
          });
        }
        return Promise.resolve({});
      });
      await openHost(owner);
      const { manager: retried } = manager('run-r', 'verification-failed', () =>
        Promise.resolve({ account: ACCOUNT }),
      );
      await expect(retried.retryVerification()).resolves.toMatchObject({
        phase: 'complete',
        account: ACCOUNT,
      });
      expect(owner.instruction).toHaveBeenCalledWith(RETRY, {
        signInRunId: 'run-r',
      });

      missing.add('run-g');
      const { manager: gone, closed } = manager(
        'run-g',
        'verification-failed',
        () => Promise.resolve({ account: ACCOUNT }),
      );
      await expect(gone.retryVerification()).resolves.toMatchObject({
        phase: 'verification-failed',
        error: anyError,
      });
      expect(mockCommit).toHaveBeenCalledTimes(1);
      await expect(gone.cancel()).resolves.toMatchObject({
        phase: 'complete',
        outcome: 'cancelled',
        account: undefined,
      });
      expect(owner.instruction).toHaveBeenCalledWith(CANCEL, {
        signInRunId: 'run-g',
      });
      expect(mockRevokeGrant).toHaveBeenCalledWith('attempt-run-g');
      expect(closed).toHaveBeenCalled();
      expect(mockCommit).toHaveBeenCalledTimes(1);
    });

    it('answers codex-login:start, codex-login:cancel and codex-login:retry-verification through core-daemon, and the device code reaches only the owning window', async () => {
      const appWindow = {
        isDestroyed: (): boolean => false,
        once: jest.fn(),
      };
      const window = {
        webContents: appWindow,
        isDestroyed: (): boolean => false,
      };
      const { registerCodexLoginHandlers } =
        await import('../../ipc/codex-login');
      registerCodexLoginHandlers(() => window as never);
      const call = (channel: string, ...args: unknown[]): Promise<unknown> =>
        Promise.resolve(
          ipcHandlers.get(channel)?.({ sender: appWindow }, ...args),
        );
      expect(IPC_CHANNELS.codexLoginStart).toBe('codex-login:start');
      expect(IPC_CHANNELS.codexLoginCancel).toBe('codex-login:cancel');
      expect(IPC_CHANNELS.codexLoginRetryVerification).toBe(
        'codex-login:retry-verification',
      );

      const runs: string[] = [];
      const finishRun = new Map<string, (value: unknown) => void>();
      let verifyAnswer = true;
      const owner: FakeOwner = fakeOwner((name, params) => {
        const signInRunId = String(params.signInRunId);
        if (name === RUN) {
          runs.push(signInRunId);
          return new Promise((resolve) => finishRun.set(signInRunId, resolve));
        }
        if (name === CANCEL) {
          void owner
            ?.request({ signInRunId, method: 'cancel' })
            .then(() => owner.request({ signInRunId, method: 'verify' }));
          return Promise.resolve({ signInRunId, cancel: 'stopping' });
        }
        if (name === RETRY) {
          void owner.request({ signInRunId, method: 'verify' });
          return Promise.resolve({ signInRunId, verification: 'verified' });
        }
        return Promise.resolve({});
      });
      mockOwner = (): Promise<unknown> => Promise.resolve(owner.client);
      let providerDone: ((result: { success: boolean }) => void) | undefined;
      const newSession = (): Record<string, unknown> => ({
        ready: Promise.resolve(),
        start: jest.fn(
          (_method: string, done: (result: { success: boolean }) => void) => {
            providerDone = done;
            return Promise.resolve({
              type: 'chatgptDeviceCode',
              userCode: 'WXYZ-9876',
              verificationUrl: 'https://auth.openai.com/codex/device',
            });
          },
        ),
        resetLogin: jest.fn(() => Promise.resolve()),
        retireLogin: jest.fn(() => Promise.resolve()),
        verifyAccount: jest.fn(() =>
          verifyAnswer
            ? Promise.resolve({ account: ACCOUNT })
            : Promise.reject(new Error('signed out')),
        ),
        close: jest.fn(() => Promise.resolve()),
      });

      // codex-login:start: the daemon run launches the staged sign-in.
      mockSession = newSession();
      await expect(
        call(IPC_CHANNELS.codexLoginStart, {
          confirmPause: false,
          method: 'chatgptDeviceCode',
        }),
      ).resolves.toMatchObject({ phase: 'pausing' });
      await settle();
      const first = runs[0] ?? '';
      expect(first).toMatch(/^run-ipc-/);
      const launch = owner.request({
        signInRunId: first,
        method: 'launch',
        params: { provider: 'codex', method: 'chatgptDeviceCode' },
      });
      await settle();
      expect(mockSendToWindow).toHaveBeenCalledWith(
        window,
        IPC_CHANNELS.codexLoginState,
        expect.objectContaining({ phase: 'waiting', userCode: 'WXYZ-9876' }),
      );
      providerDone?.({ success: true });
      await expect(launch).resolves.toMatchObject({
        ok: true,
        result: { outcome: 'succeeded', verification: 'required' },
      });
      await expect(
        owner.request({ signInRunId: first, method: 'verify' }),
      ).resolves.toMatchObject({ ok: true, result: { verified: true } });
      expect(mockSendToWindow).toHaveBeenLastCalledWith(
        window,
        IPC_CHANNELS.codexLoginState,
        expect.objectContaining({ phase: 'complete', account: ACCOUNT }),
      );
      finishRun.get(first)?.({
        signInRunId: first,
        provider: 'codex',
        status: 'succeeded',
        credentialEffects: [],
        exitCode: null,
        signal: null,
      });

      // codex-login:cancel stops the step through the daemon, whose check
      // fails on a signed-out host; codex-login:retry-verification checks
      // again through the daemon.
      mockSession = newSession();
      await call(IPC_CHANNELS.codexLoginStart, {
        confirmPause: false,
        method: 'chatgptDeviceCode',
      });
      await settle();
      const second = runs[1] ?? '';
      void owner.request({
        signInRunId: second,
        method: 'launch',
        params: { provider: 'codex', method: 'chatgptDeviceCode' },
      });
      await settle();
      verifyAnswer = false;
      await expect(call(IPC_CHANNELS.codexLoginCancel)).resolves.toMatchObject({
        phase: 'verification-failed',
        outcome: 'cancelled',
      });
      expect(owner.instruction).toHaveBeenCalledWith(CANCEL, {
        signInRunId: second,
      });
      verifyAnswer = true;
      await expect(
        call(IPC_CHANNELS.codexLoginRetryVerification),
      ).resolves.toMatchObject({ phase: 'complete', account: ACCOUNT });
      expect(owner.instruction).toHaveBeenCalledWith(RETRY, {
        signInRunId: second,
      });

      // Nothing that finishes a sign-in ever went to the daemon.
      const sent = JSON.stringify(owner.instruction.mock.calls);
      expect(sent).not.toContain('WXYZ-9876');
      expect(sent).not.toContain('auth.openai.com');
    });

    it('routes a terminal sign-in to the daemon: its launch runs only for the staged provider, the daemon stop ends the terminal, and a terminal still running when the daemon run settles is stopped', async () => {
      const finishRun = new Map<string, (value: unknown) => void>();
      const owner = fakeOwner((name, params) =>
        name === RUN
          ? new Promise((resolve) =>
              finishRun.set(String(params.signInRunId), resolve),
            )
          : Promise.resolve({}),
      );
      mockOwner = (): Promise<unknown> => Promise.resolve(owner.client);
      const terminal = (stopped: jest.Mock): WorkerHostModule.SignInLaunch =>
        jest.fn(
          (
            signal: AbortSignal,
          ): Promise<WorkerHostModule.SignInLaunchOutcome> =>
            new Promise((resolve) => {
              workerContext.assertSignInWorkerContext('test terminal');
              signal.addEventListener('abort', () => {
                stopped();
                resolve({
                  status: 'cancelled',
                  exitCode: null,
                  signal: 'SIGTERM',
                });
              });
            }),
        );
      const stopped = jest.fn();
      workerHost.stageSignInLaunch('run-term', terminal(stopped));
      void workerHost.desktopSignInWorker.run(
        { signInRunId: 'run-term', provider: 'claude', method: 'terminal' },
        new AbortController().signal,
      );
      await settle();
      expect(
        await owner.request({
          signInRunId: 'run-term',
          method: 'launch',
          params: { provider: 'github', method: 'terminal' },
        }),
      ).toMatchObject({ ok: false, reason: 'notStaged' });
      const launch = owner.request({
        signInRunId: 'run-term',
        method: 'launch',
        params: { provider: 'claude', method: 'terminal' },
      });
      await settle();
      expect(
        await owner.request({ signInRunId: 'run-term', method: 'cancel' }),
      ).toMatchObject({ ok: true, method: 'cancel' });
      expect(stopped).toHaveBeenCalledTimes(1);
      await expect(launch).resolves.toEqual({
        signInRunId: 'run-term',
        requestId: anyRequestId,
        method: 'launch',
        ok: true,
        result: {
          outcome: 'cancelled',
          exitCode: null,
          signal: 'SIGTERM',
          verification: 'none',
        },
      });

      // The daemon run settles while the terminal still runs: it stops.
      const orphaned = jest.fn();
      workerHost.stageSignInLaunch('run-term-2', terminal(orphaned));
      const second = workerHost.desktopSignInWorker.run(
        { signInRunId: 'run-term-2', provider: 'opencode', method: 'terminal' },
        new AbortController().signal,
      );
      await settle();
      void owner.request({
        signInRunId: 'run-term-2',
        method: 'launch',
        params: { provider: 'opencode', method: 'terminal' },
      });
      await settle();
      finishRun.get('run-term-2')?.({
        signInRunId: 'run-term-2',
        provider: 'opencode',
        status: 'failed',
        credentialEffects: [],
        exitCode: null,
        signal: null,
        error: {
          code: 'worker.agent.signInFailed',
          message: 'Sign-in did not complete.',
        },
      });
      await second.catch(() => undefined);
      expect(orphaned).toHaveBeenCalledTimes(1);
    });

    registerTerminalControlSuite(
      (send) => {
        const owner = fakeOwner(send);
        mockOwner = (): Promise<unknown> => Promise.resolve(owner.client);
        return owner;
      },
      ipcHandlers,
      () => workerHost,
    );

    it('answers auth-terminal:stop with worker.agent.signIn.cancel on core-daemon, and ends the terminal in main only when the daemon cannot take the cancel', async () => {
      expect(IPC_CHANNELS.authTerminalStart).toBe('auth-terminal:start');
      expect(IPC_CHANNELS.authTerminalStop).toBe('auth-terminal:stop');
      const appWindow = { isDestroyed: (): boolean => false, once: jest.fn() };
      const window = {
        webContents: appWindow,
        isDestroyed: (): boolean => false,
      };
      const { registerAuthTerminalHandlers } =
        await import('../../ipc/auth-terminal');
      registerAuthTerminalHandlers(() => window as never);
      const stop = (sessionId: string): Promise<unknown> =>
        Promise.resolve(
          ipcHandlers.get(IPC_CHANNELS.authTerminalStop)?.(
            { sender: appWindow },
            { sessionId },
          ),
        );
      let refuse = false;
      const owner = fakeOwner((name, params) => {
        if (name !== CANCEL) return Promise.resolve({});
        if (refuse)
          return Promise.reject(
            Object.assign(new Error('gone'), {
              payload: {
                kind: 'failed_precondition',
                code: 'worker.agent.signInAttemptNotFound',
              },
            }),
          );
        return Promise.resolve({
          signInRunId: params.signInRunId,
          cancel: 'stopping',
        });
      });
      await openHost(owner);
      // auth-terminal:start stages the terminal through startSignInTerminal,
      // whose beginSignInRun hands the run to the sign-in worker host, which
      // sends worker.agent.signIn.run to core-daemon (the case above).
      await expect(
        Promise.resolve(
          ipcHandlers.get(IPC_CHANNELS.authTerminalStart)?.(
            { sender: appWindow },
            { provider: 'claude', cols: 80, rows: 24 },
          ),
        ),
      ).resolves.toMatchObject({ sessionId: 'term-session' });
      expect(mockStartTerminal).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'claude' }),
      );
      mockStopTerminal.mockClear();
      await stop('term-session');
      expect(owner.instruction).toHaveBeenCalledWith(CANCEL, {
        signInRunId: 'term-session',
      });
      expect(mockStopTerminal).not.toHaveBeenCalled();
      refuse = true;
      await stop('term-session');
      expect(mockStopTerminal).toHaveBeenCalledWith('term-session');
    });
  });
}
