import {
  CodexSpeedPage,
  DAEMON_CODEX_SPEED_PLATFORMS,
} from '../daemon-codex-speed-route';
import { createCanopyDispatcher } from '@canopy/core-runtime';
import {
  CODEX_SPEED_HOST_GRANT,
  CORE_CODEX_SPEED_QUERIES,
  CORE_CODEX_SPEED_INSTRUCTIONS,
  type CanopyCallerDescriptor,
  type CodexSpeedConsumerState,
  type CodexSpeedRouteObservation,
} from '@canopy/protocol/canopy-core';
import { createDaemonCodexSpeed } from '../../../../../core-daemon/src/codex-speed';
import { isDaemonLeaseBoundOperation } from '../../../../../core-daemon/src/route-registry';

export function registerCodexSpeedDaemonSuite(): void {
  describe('CAN-9909 desktop speed discovery', () => {
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:codex-speed',
      authorityId: 'authority-1',
      interfaceKind: 'desktop',
      dispatchTagPrincipal: 'local-desktop',
      grants: [CODEX_SPEED_HOST_GRANT],
    };
    const module = createDaemonCodexSpeed(() => 100);
    const dispatcher = createCanopyDispatcher({
      profile: 'core+worker',
      definitions: module.definitions,
      handlers: module.handlers,
    });
    const native = { expiresAt: 100, pending: false, retryAt: null };
    const read = 'core.agent.codexSpeed.read';
    const route = 'core.agent.codexSpeed.readRoute';
    const active = 'core.agent.codexSpeed.setActive';
    const base: CodexSpeedRouteObservation = {
      cursor: false,
      ollama: false,
      codex: true,
      proxy: false,
      unresolved: false,
      gateway: null,
      foreignEnvironment: false,
      mock: false,
      providerOverride: false,
      daemonChat: false,
    };

    it('serializes a page, drops a late response on reload and recovers after a refusal', async () => {
      expect(DAEMON_CODEX_SPEED_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      const refresh = jest.fn();
      const page = new CodexSpeedPage(
        {
          setActive: async (params): Promise<CodexSpeedConsumerState> => {
            const result = await dispatcher.instruction(active, params, {
              caller,
            });
            return CORE_CODEX_SPEED_INSTRUCTIONS[active].result.parse(result);
          },
        },
        refresh,
      );
      await expect(page.update('bad/id', true)).rejects.toMatchObject({
        payload: { kind: 'invalid_argument' },
      });
      await Promise.all([
        page.update('a', true),
        page.update('b', true),
        page.update('a', false),
      ]);
      expect(refresh.mock.calls).toEqual([[true], [true], [true]]);
      const pending = page.update('c', true);
      await Promise.resolve();
      page.close();
      await pending;
      expect(refresh.mock.calls).toEqual([[true], [true], [true], [false]]);
    });

    it('requires a leased desktop peer, even with a claimed grant, and rejects unexpected host data', async () => {
      for (const name of [read, route, active])
        expect(isDaemonLeaseBoundOperation({ plane: 'core', name })).toBe(true);
      for (const other of [
        { ...caller, grants: [] },
        { ...caller, dispatchTagPrincipal: undefined },
      ]) {
        const denied = { payload: { kind: 'permission_denied' } };
        await expect(
          dispatcher.query(read, { native, force: false }, { caller: other }),
        ).rejects.toMatchObject(denied);
        await expect(
          dispatcher.query(route, base, { caller: other }),
        ).rejects.toMatchObject(denied);
        await expect(
          dispatcher.instruction(
            active,
            { previous: [], consumerId: 'one', active: true },
            { caller: other },
          ),
        ).rejects.toMatchObject(denied);
      }
      expect(
        CORE_CODEX_SPEED_QUERIES[route].params.safeParse({
          ...base,
          environment: {},
        }).success,
      ).toBe(false);
      expect(
        CORE_CODEX_SPEED_QUERIES[read].params.safeParse({
          force: true,
          native: { ...native, accountId: 'invalid' },
        }).success,
      ).toBe(false);
    });

    it('codex-speed:read honors expiry, backoff and an explicit refresh while joining existing work on either route', async () => {
      const failed = { expiresAt: null, retryAt: 101, pending: false };
      await expect(
        dispatcher.query(read, { native, force: false }, { caller }),
      ).resolves.toEqual({ native: 'reuse' });
      await expect(
        dispatcher.query(
          read,
          { native: failed, proxy: { ...failed, retryAt: 100 }, force: false },
          { caller },
        ),
      ).resolves.toEqual({ native: 'reuse', proxy: 'refresh' });
      await expect(
        dispatcher.query(
          read,
          { native: { ...native, pending: true }, proxy: failed, force: true },
          { caller },
        ),
      ).resolves.toEqual({ native: 'join', proxy: 'refresh' });
      await expect(
        dispatcher.query(
          read,
          { native, proxy: { ...native, pending: true }, force: true },
          { caller },
        ),
      ).resolves.toEqual({ native: 'refresh', proxy: 'join' });
    });

    it('codex-speed:read-route preserves routing precedence and withholds Persistent only for daemon chat launches', async () => {
      for (const [facts, routeProfile] of [
        [{}, 'codex-native'],
        [{ proxy: true, mock: true }, 'account-proxy'],
        [{ proxy: true, foreignEnvironment: true, mock: true }, 'foreign'],
        [{ providerOverride: true }, 'foreign'],
        [{ mock: true, providerOverride: true }, 'codex-native'],
        [{ codex: false }, 'foreign'],
        [{ unresolved: true }, 'unknown'],
        [{ gateway: 'org-gateway' }, 'org-gateway'],
        [{ gateway: 'ai-credits' }, 'ai-credits'],
        [{ cursor: true, ollama: true }, 'cursor'],
        [{ ollama: true }, 'ollama'],
      ] as const) {
        await expect(
          dispatcher.query(route, { ...base, ...facts }, { caller }),
        ).resolves.toEqual({ routeProfile });
      }
      await expect(
        dispatcher.query(route, { ...base, daemonChat: true }, { caller }),
      ).resolves.toEqual({
        routeProfile: 'codex-native',
        persistentUnavailable: true,
      });
    });

    it('codex-speed:set-active tracks a page idempotently and stops refresh only after its last consumer leaves', async () => {
      const update = (
        previous: string[],
        consumerId: string,
        enabled: boolean,
      ): Promise<unknown> =>
        dispatcher.instruction(
          active,
          { previous, consumerId, active: enabled },
          { caller },
        );
      await expect(update([], 'composer:1', true)).resolves.toEqual({
        consumers: ['composer:1'],
        refresh: true,
      });
      await expect(update(['a', 'b'], 'a', false)).resolves.toEqual({
        consumers: ['b'],
        refresh: true,
      });
      await expect(update(['b'], 'b', false)).resolves.toEqual({
        consumers: [],
        refresh: false,
      });
      const full = Array.from({ length: 64 }, (_, i) => String(i));
      await expect(update(full, '1', true)).resolves.toEqual({
        consumers: full,
        refresh: true,
      });
      await expect(update(full, '65', true)).rejects.toMatchObject({
        payload: { kind: 'invalid_argument' },
      });
      await expect(update([], '../bad', true)).rejects.toMatchObject({
        payload: { kind: 'invalid_argument' },
      });
    });
  });
}
