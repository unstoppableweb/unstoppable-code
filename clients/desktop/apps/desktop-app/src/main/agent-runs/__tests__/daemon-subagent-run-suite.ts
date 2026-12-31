import { createDaemonSubagentRunRoute } from '../../canopy-runtime/daemon-subagent-run-route';

export function registerDaemonSubagentRoute(): void {
  describe('desktop subagent dispatch', () => {
    const params = {
      subagentRunId: 'run',
      delegationId: 'child',
      runGeneration: 1,
      harnessId: 'codex',
      scope: { workspaceId: 'ws', worktreeId: 'wt', chatId: 'chat' },
      delegationRef: {
        runtimeGeneration: 1,
        launchKey: 'key',
        toolCallId: 'tool',
        parentTurnId: 'message',
        parentDelegationId: null,
        parentRunGeneration: null,
        depth: 0,
      },
    };
    const signal = new AbortController().signal;
    it('dispatches by reference and uses a separate cancellation key on Windows', async () => {
      const reply = { subagentRunId: 'run', status: 'cancelled' };
      const instruction = jest.fn().mockResolvedValue(reply);
      const route = createDaemonSubagentRunRoute(
        () => Promise.resolve({ instruction }),
        () => 'win32',
      );
      await expect(route.run(params, signal)).resolves.toEqual(reply);
      const cancellation = { ...params, cancel: true as const };
      await expect(route.run(cancellation, signal)).resolves.toEqual(reply);
      expect(instruction).toHaveBeenNthCalledWith(
        1,
        'worker.agent.subagent.run',
        params,
        { metadata: { idempotencyKey: 'run' }, signal },
      );
      expect(instruction).toHaveBeenNthCalledWith(
        2,
        'worker.agent.subagent.run',
        { ...params, cancel: true },
        { metadata: { idempotencyKey: 'cancel:run' }, signal },
      );
    });
    it('fails closed on a lost reply or another child’s receipt, and asks the daemon to stop the child', async () => {
      const replies = [
        (): Promise<unknown> => Promise.reject(new Error('offline')),
        (): Promise<unknown> =>
          Promise.resolve({ subagentRunId: 'other', status: 'completed' }),
      ];
      const instruction = jest.fn<Promise<unknown>, [string, unknown, unknown]>(
        (_name, dispatched) =>
          typeof dispatched === 'object' &&
          dispatched !== null &&
          'cancel' in dispatched
            ? Promise.reject(new Error('offline'))
            : (replies.shift()?.() ?? Promise.reject(new Error('unexpected'))),
      );
      const route = createDaemonSubagentRunRoute(
        () => Promise.resolve({ instruction }),
        () => 'linux',
      );
      for (let i = 0; i < 2; i++)
        await expect(route.run(params, signal)).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'never' } },
        });
      expect(
        instruction.mock.calls.map(([, dispatched]) => dispatched),
      ).toEqual([
        params,
        { ...params, cancel: true },
        params,
        { ...params, cancel: true },
      ]);
      const [, , options] = instruction.mock.lastCall ?? [];
      expect(options).toMatchObject({
        metadata: { idempotencyKey: 'cancel:run' },
      });
      instruction.mockClear();
      await expect(
        route.run({ ...params, cancel: true }, signal),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(instruction).toHaveBeenCalledTimes(1);
    });
  });
}
