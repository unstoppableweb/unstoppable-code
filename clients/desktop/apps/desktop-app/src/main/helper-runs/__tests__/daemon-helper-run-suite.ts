import type { BrokeredHelperResult } from '@canopy/protocol/canopy-core/worker/agent-brokered-helper';
import { randomUUID } from 'node:crypto';
import {
  DaemonHelperUnavailableError,
  daemonServesBrokeredHelper,
  runBrokeredHelper,
  DAEMON_HELPER_RUN_PLATFORMS,
} from '../daemon-helper-run-route';
const request = {
  kind: 'slack_relevance',
  label: 'score',
  model: 'selected',
  workspaceId: 'workspace',
  workOwner: { kind: 'organization', organizationId: 'org' },
  systemPrompt: 'private instructions',
  userMessage: 'private topic',
  schema: { type: 'object' },
  maxTurns: 1,
  timeoutMs: 10000,
  localMemoryEnabled: false,
  routing: { onDeviceOnly: false },
} as const;
export function registerDaemonHelperRouteSuite(): void {
  describe('CAN-9909 brokered helper run client', () => {
    it('sends a single owner call and applies the predicate in candidate order on every platform', async () => {
      expect(DAEMON_HELPER_RUN_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      const sent: string[] = [];
      await expect(
        runBrokeredHelper(
          () =>
            Promise.resolve({
              instruction: (
                name,
                input,
                options,
              ): Promise<BrokeredHelperResult> => {
                sent.push(name);
                expect(options.metadata.idempotencyKey).toBe(input.helperRunId);
                return Promise.resolve({
                  kind: input.kind,
                  helperRunId: input.helperRunId,
                  usage: { inputTokens: 3 },
                  candidates: [null, 'first', 'second'],
                });
              },
            }),
          request,
          'model-gateway',
          (value): value is string => typeof value === 'string',
          new AbortController().signal,
        ),
      ).resolves.toEqual({ value: 'first', usage: { inputTokens: 3 } });
      expect(sent).toEqual(['worker.agent.helper.run']);
    });
    it('fails closed on a disconnected owner and a reply for another run', async () => {
      const predicate = jest.fn(
        (value: unknown): boolean => typeof value === 'string',
      );
      const isString = (value: unknown): value is string => predicate(value);
      for (const instruction of [
        (): Promise<never> => Promise.reject(new Error('private failure')),
        (): Promise<BrokeredHelperResult> =>
          Promise.resolve({
            kind: request.kind,
            helperRunId: randomUUID(),
            usage: {},
            candidates: ['wrong'],
          }),
      ]) {
        await expect(
          runBrokeredHelper(
            () => Promise.resolve({ instruction }),
            { ...request, workOwner: { kind: 'personal' } },
            'ai-credits',
            isString,
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({
          reason: 'daemon-unreachable',
          payload: {
            code: 'worker.agent.helperUnavailable',
            retry: { kind: 'never' },
          },
        });
      }
      expect(predicate).not.toHaveBeenCalled();
      await expect(
        runBrokeredHelper(
          () => Promise.reject(new Error('owner went away')),
          request,
          'account-proxy',
          isString,
          new AbortController().signal,
        ),
      ).rejects.toBeInstanceOf(DaemonHelperUnavailableError);
    });
    it('selects the brokered run only when the reached daemon registered it', () => {
      const owner = (
        names: readonly string[],
      ): { manifest: { has(kind: 'operations', name: string): boolean } } => ({
        manifest: {
          has: (kind, name): boolean =>
            kind === 'operations' && names.includes(name),
        },
      });
      // The shipped launch: no credential custody, so main keeps the route.
      expect(
        daemonServesBrokeredHelper(owner(['worker.agent.helper.request'])),
      ).toBe(false);
      expect(
        daemonServesBrokeredHelper(
          owner(['worker.agent.helper.request', 'worker.agent.helper.run']),
        ),
      ).toBe(true);
    });
  });
}
