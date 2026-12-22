import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type * as Runs from '../../sign-in-runs/sign-in-runs';
import type { WorkerAgentSignInRunParams } from '@canopy/protocol/canopy-core';
import type * as WorkerHost from '../../sign-in-runs/sign-in-worker-host';

interface Owner {
  instruction: jest.Mock;
  missing: Set<string>;
  request(item: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export function registerTerminalControlSuite(
  connect: (
    send: (name: string, params: Record<string, unknown>) => Promise<unknown>,
  ) => Owner,
  handlers: Map<string, (event: unknown, ...args: unknown[]) => unknown>,
  worker: () => typeof WorkerHost,
): void {
  it('orders writes and resizes for the launching window and drops failed, displaced and late input without replay', async () => {
    const write = jest.fn();
    const resize = jest.fn();
    const exit = Promise.withResolvers<{ exitCode: number; signal: null }>();
    const run = Promise.withResolvers<unknown>();
    const started = Promise.withResolvers<string>();
    const replies: Array<ReturnType<typeof Promise.withResolvers<unknown>>> =
      [];
    const controls: Record<string, unknown>[] = [];
    const owner = connect((name, params) => {
      if (name === 'worker.agent.signIn.run') {
        started.resolve(String(params.signInRunId));
        return run.promise;
      }
      const reply = Promise.withResolvers<unknown>();
      controls.push({ name, ...params });
      replies.push(reply);
      return reply.promise;
    });
    const turn = (): Promise<void> =>
      new Promise((resolve) => setImmediate(resolve));
    const reply = (index: number): void =>
      replies[index]?.resolve({ reference: controls[index]?.reference });
    const sender = { isDestroyed: jest.fn(() => false) };
    const call = (
      channel: string,
      request: object,
      from = sender,
    ): Promise<unknown> =>
      Promise.resolve(handlers.get(channel)?.({ sender: from }, request));
    jest.doMock('../../canopy-runtime/desktop-runtime', () => ({
      getActiveDesktopRuntimeIfAccepting: (): unknown => ({
        signInRuns: {
          run: (
            {
              params,
            }: {
              params: WorkerAgentSignInRunParams;
            },
            { signal }: { signal: AbortSignal },
          ): Promise<unknown> =>
            worker().desktopSignInWorker.run(params, signal),
        },
      }),
    }));
    jest.doMock('../../sign-in-runs/sign-in-terminal', () => ({
      SignInTerminal: class {
        write = write;
        resize = resize;
        exited = false;
        exit = exit.promise;
        stop = jest.fn();
      },
    }));
    const actual = jest.requireActual<typeof Runs>(
      '../../sign-in-runs/sign-in-runs',
    );
    const mocked = jest.requireMock<typeof actual>(
      '../../sign-in-runs/sign-in-runs',
    );
    const saved = { ...mocked };
    Object.assign(mocked, {
      startSignInTerminal: actual.startSignInTerminal,
      controlSignInTerminal: actual.controlSignInTerminal,
      revokeSignInTerminalInput: actual.revokeSignInTerminalInput,
    });
    try {
      const { registerAuthTerminalHandlers } =
        await import('../../ipc/auth-terminal');
      registerAuthTerminalHandlers(() => null);
      const starting = call(IPC_CHANNELS.authTerminalStart, {
        provider: 'github',
        cols: 80,
        rows: 24,
      });
      const sessionId = await started.promise;
      const launch = owner.request({
        signInRunId: sessionId,
        method: 'launch',
        params: { provider: 'github', method: 'terminal' },
      });
      await expect(starting).resolves.toEqual({ sessionId });
      const input = { sessionId, data: 'private-fixture' };
      const dimensions = { sessionId, cols: 100, rows: 30 };
      const type = (): Promise<unknown> =>
        call(IPC_CHANNELS.authTerminalWrite, input);
      const size = (): Promise<unknown> =>
        call(IPC_CHANNELS.authTerminalResize, dimensions);
      await call(IPC_CHANNELS.authTerminalWrite, input, { ...sender });
      await call(IPC_CHANNELS.authTerminalWrite, {
        ...input,
        sessionId: 'old',
      });
      await call(IPC_CHANNELS.authTerminalResize, {
        ...dimensions,
        rows: 1001,
      });
      await expect(
        call(IPC_CHANNELS.authTerminalWrite, {
          ...input,
          data: 'x'.repeat(16385),
        }),
      ).rejects.toThrow('too long');
      expect(controls).toHaveLength(0);
      const first = type();
      const second = size();
      await turn();
      expect(controls).toEqual([
        expect.objectContaining({
          name: 'core.agent.signInHost.write',
          sequence: 1,
          length: input.data.length,
          signInRunId: sessionId,
        }),
      ]);
      expect(write).not.toHaveBeenCalled();
      reply(0);
      await first;
      await turn();
      expect(write).toHaveBeenCalledWith(input.data);
      expect(controls[1]).toMatchObject({
        name: 'core.agent.signInHost.resize',
        sequence: 2,
        cols: 100,
        rows: 30,
      });
      reply(1);
      await second;
      expect(resize).toHaveBeenCalledWith(100, 30);
      const failed = type();
      const behind = size();
      await turn();
      replies[2]?.reject(new Error('lost'));
      await Promise.all([failed, behind]);
      expect(controls).toHaveLength(3);
      const mismatch = type();
      await turn();
      replies[3]?.resolve({ reference: controls[0]?.reference });
      await mismatch;
      owner.missing.add('core.agent.signInHost.write');
      await type();
      owner.missing.clear();
      expect(controls).toHaveLength(4);
      const gone = type();
      await turn();
      sender.isDestroyed.mockReturnValue(true);
      reply(4);
      await gone;
      sender.isDestroyed.mockReturnValue(false);
      const late = type();
      await turn();
      await owner.request({ signInRunId: sessionId, method: 'cancel' });
      reply(5);
      await late;
      expect(controls).toHaveLength(6);
      expect(write).toHaveBeenCalledTimes(1);
      expect(resize).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(owner.instruction.mock.calls)).not.toContain(
        input.data,
      );
      exit.resolve({ exitCode: 0, signal: null });
      await launch;
      run.resolve({
        signInRunId: sessionId,
        provider: 'github',
        status: 'succeeded',
        credentialEffects: [],
        exitCode: 0,
        signal: null,
      });
      await turn();
    } finally {
      exit.resolve({ exitCode: 0, signal: null });
      run.resolve({});
      Object.assign(mocked, saved);
      jest.dontMock('../../canopy-runtime/desktop-runtime');
      jest.dontMock('../../sign-in-runs/sign-in-terminal');
    }
  });
}
