import { createDaemonSubagentRunRoute } from '../../canopy-runtime/daemon-subagent-run-route';

export function registerDaemonSubagentRoute(): void {
  describe('delegated children run by the background service', () => {
    it('sends a child once by reference, and stops it when its reply is lost or belongs to another child', async () => {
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
      const cancel = { ...params, cancel: true as const };
      const { signal } = new AbortController();
      const instruction = jest.fn<Promise<unknown>, unknown[]>();
      let platform: 'win32' | 'linux' = 'win32';
      const route = createDaemonSubagentRunRoute(
        () => Promise.resolve({ instruction }),
        () => platform,
      );
      const sent = (): unknown[] => instruction.mock.calls.splice(0);
      const op = 'worker.agent.subagent.run';
      const run = [op, params, { metadata: { idempotencyKey: 'run' }, signal }];
      const direct = [
        op,
        cancel,
        { metadata: { idempotencyKey: 'cancel:run' }, signal },
      ];
      const stop = [
        op,
        cancel,
        expect.objectContaining({ metadata: { idempotencyKey: 'cancel:run' } }),
      ];
      const reply = { subagentRunId: 'run', status: 'cancelled' };
      instruction.mockResolvedValue(reply);
      expect(await route.run(params, signal)).toEqual(reply);
      expect(await route.run(cancel, signal)).toEqual(reply);
      expect(sent()).toEqual([run, direct]);

      platform = 'linux';
      const unconfirmed = {
        payload: { kind: 'unavailable', retry: { kind: 'never' } },
      };
      instruction.mockRejectedValue(new Error('offline'));
      await expect(route.run(params, signal)).rejects.toMatchObject(
        unconfirmed,
      );
      expect(sent()).toEqual([run, stop]);
      instruction.mockResolvedValueOnce({
        subagentRunId: 'other',
        status: 'completed',
      });
      await expect(route.run(params, signal)).rejects.toMatchObject(
        unconfirmed,
      );
      expect(sent()).toEqual([run, stop]);
      await expect(route.run(cancel, signal)).rejects.toMatchObject(
        unconfirmed,
      );
      expect(sent()).toEqual([direct]);
      expect(await route.run(params, AbortSignal.abort())).toEqual(reply);
      expect(sent()).toEqual([]);
    });
  });
}
