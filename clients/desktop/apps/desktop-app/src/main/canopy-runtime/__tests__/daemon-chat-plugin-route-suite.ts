/**
 * CAN-9911 migration golden: Electron main keeps every generated chat plugin
 * folder (`<data>/chat-plugins`, storage row `chat_plugins`) on core-daemon,
 * its single writer, as the launching desktop's proven peer on macOS, Linux
 * and Windows. Main sends folder names (the worktree's storage key resolved
 * at call time) and source paths, never a destination path, and has no file
 * fallback: a refusal is typed and nothing is written in main, cleanup never
 * throws, and a migration move is skipped.
 */
import type * as ChatPluginRoute from '../../lib/daemon-chat-plugin-route';

const SCOPE = { projectId: 'proj-1', worktreeId: 'wt-1', chatId: 'chat-1' };
const FOLDER = '/data/canopy/chat-plugins/proj-1/key-wt-1/chat-1';

async function route(
  options: {
    readonly platform?: 'darwin' | 'linux' | 'win32' | null;
    readonly latched?: boolean;
    readonly answer?: (call: ChatPluginRoute.ChatPluginCall) => unknown;
    readonly fail?: Error;
    readonly relocateTimeoutMs?: number;
  } = {},
): Promise<{
  readonly route: ChatPluginRoute.DaemonChatPluginRoute;
  readonly sent: ChatPluginRoute.ChatPluginCall[];
  readonly warnings: string[];
}> {
  const { createDaemonChatPluginRoute } =
    await import('../../lib/daemon-chat-plugin-route');
  const sent: ChatPluginRoute.ChatPluginCall[] = [];
  const warnings: string[] = [];
  const answer = (call: ChatPluginRoute.ChatPluginCall): unknown => {
    if (options.answer) return options.answer(call);
    switch (call.operation) {
      case 'core.catalog.chatPlugin.skillDir.materialize':
        return { pluginDir: FOLDER, warnings: [] };
      case 'core.catalog.chatPlugin.project':
        return {
          ok: true,
          path: `${FOLDER}/projected-plugins/x`,
          warnings: [],
        };
      case 'core.catalog.chatPlugin.remove':
        return { removed: true, errorCode: null };
      case 'core.catalog.chatPlugin.relocate':
        return { outcome: 'moved' };
    }
  };
  const created = createDaemonChatPluginRoute({
    platform: options.platform === undefined ? 'darwin' : options.platform,
    reachable: () => options.latched !== true,
    worktreeKey: (projectId, worktreeId) => `key-${worktreeId}`,
    ...(options.relocateTimeoutMs !== undefined && {
      relocateTimeoutMs: options.relocateTimeoutMs,
    }),
    warn: (message) => {
      warnings.push(message);
    },
    send: (call) => {
      sent.push(call);
      if (options.fail !== undefined) return Promise.reject(options.fail);
      return new Promise((resolve) => resolve(answer(call)));
    },
  });
  return { route: created, sent, warnings };
}

function kindOf(error: unknown): string | null {
  return typeof error === 'object' &&
    error !== null &&
    'payload' in error &&
    typeof error.payload === 'object' &&
    error.payload !== null &&
    'kind' in error.payload &&
    typeof error.payload.kind === 'string'
    ? error.payload.kind
    : null;
}

export function registerDaemonChatPluginRouteSuite(): void {
  describe('Chat plugin folders on core-daemon (CAN-9911)', () => {
    it('sends every write to the daemon on every desktop platform, Windows included', async () => {
      const { DAEMON_CHAT_PLUGIN_PLATFORMS } =
        await import('../../lib/daemon-chat-plugin-route');
      expect(DAEMON_CHAT_PLUGIN_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        const { route: r, sent } = await route({ platform });
        await expect(
          r.materializeSkillDir(SCOPE, [
            { name: 'review', sourceDir: '/skills/review' },
          ]),
        ).resolves.toEqual({ pluginDir: FOLDER, warnings: [] });
        await expect(
          r.project(SCOPE, {
            kind: 'withoutMcpServers',
            sourcePluginPath: '/plugins/p',
            marketplaceId: 'm',
            pluginName: 'p',
          }),
        ).resolves.toMatchObject({ ok: true });
        await expect(
          r.project(SCOPE, {
            kind: 'launch',
            sourcePluginPath: '/plugins/p',
            removeModules: true,
            removeMcpServers: false,
          }),
        ).resolves.toMatchObject({ ok: true });
        await expect(r.remove(SCOPE)).resolves.toBeUndefined();
        await expect(
          r.remove({ projectId: 'proj-1', worktreeId: 'wt-1' }),
        ).resolves.toBeUndefined();
        await expect(
          r.relocate(['standalone', 'legacy'], ['ws', 'home'], 'merge'),
        ).resolves.toBe('moved');
        expect(sent).toEqual([
          {
            operation: 'core.catalog.chatPlugin.skillDir.materialize',
            params: {
              projectId: 'proj-1',
              worktreeKey: 'key-wt-1',
              chatId: 'chat-1',
              skills: [{ name: 'review', sourceDir: '/skills/review' }],
            },
          },
          {
            operation: 'core.catalog.chatPlugin.project',
            params: {
              kind: 'withoutMcpServers',
              projectId: 'proj-1',
              worktreeKey: 'key-wt-1',
              chatId: 'chat-1',
              sourcePluginPath: '/plugins/p',
              marketplaceId: 'm',
              pluginName: 'p',
            },
          },
          {
            operation: 'core.catalog.chatPlugin.project',
            params: {
              kind: 'launch',
              projectId: 'proj-1',
              worktreeKey: 'key-wt-1',
              chatId: 'chat-1',
              sourcePluginPath: '/plugins/p',
              removeModules: true,
              removeMcpServers: false,
            },
          },
          {
            operation: 'core.catalog.chatPlugin.remove',
            params: {
              projectId: 'proj-1',
              worktreeKey: 'key-wt-1',
              chatId: 'chat-1',
            },
          },
          {
            operation: 'core.catalog.chatPlugin.remove',
            params: { projectId: 'proj-1', worktreeKey: 'key-wt-1' },
          },
          {
            operation: 'core.catalog.chatPlugin.relocate',
            params: {
              source: ['standalone', 'legacy'],
              destination: ['ws', 'home'],
              mode: 'merge',
            },
          },
        ]);
      }
    });

    it('refuses a launch write before any send on an unknown platform or a latched daemon', async () => {
      for (const [options, kind] of [
        [{ platform: null }, 'capability_unavailable'],
        [{ latched: true }, 'unavailable'],
      ] as const) {
        const { route: r, sent } = await route(options);
        const error: unknown = await r
          .materializeSkillDir(SCOPE, [{ name: 's', sourceDir: '/s' }])
          .then(
            () => null,
            (caught: unknown) => caught,
          );
        expect(kindOf(error)).toBe(kind);
        const projected: unknown = await r
          .project(SCOPE, {
            kind: 'launch',
            sourcePluginPath: '/p',
            removeModules: false,
            removeMcpServers: true,
          })
          .then(
            () => null,
            (caught: unknown) => caught,
          );
        expect(kindOf(projected)).toBe(kind);
        expect(sent).toEqual([]);
      }
    });

    it('turns an unreachable daemon into a typed unavailable refusal, never a main write', async () => {
      const { route: r, warnings } = await route({
        fail: new Error('socket closed'),
      });
      const error: unknown = await r
        .materializeSkillDir(SCOPE, [{ name: 's', sourceDir: '/s' }])
        .then(
          () => null,
          (caught: unknown) => caught,
        );
      expect(kindOf(error)).toBe('unavailable');
      expect(warnings).toContain('Chat plugin folder write unavailable');
    });

    it('never throws from cleanup and skips a migration move the daemon cannot make', async () => {
      const unreachable = await route({ fail: new Error('down') });
      await expect(unreachable.route.remove(SCOPE)).resolves.toBeUndefined();
      expect(unreachable.warnings).toContain(
        'Generated plugin state was not removed',
      );
      await expect(
        unreachable.route.relocate(
          ['ws', 'home', 'c'],
          ['ws', 'e', 'c'],
          'renameIfAbsent',
        ),
      ).resolves.toBe('failed');

      const failedRemove = await route({
        answer: () => ({ removed: false, errorCode: 'EPERM' }),
      });
      await expect(failedRemove.route.remove(SCOPE)).resolves.toBeUndefined();
      expect(failedRemove.warnings).toContain(
        'Failed to remove generated plugin state',
      );

      const hung = await route({
        relocateTimeoutMs: 5,
        answer: () => new Promise<never>(() => undefined),
      });
      await expect(
        hung.route.relocate(
          ['ws', 'home', 'c'],
          ['ws', 'e', 'c'],
          'renameIfAbsent',
        ),
      ).resolves.toBe('failed');

      const latched = await route({ latched: true });
      await expect(latched.route.remove(SCOPE)).resolves.toBeUndefined();
      expect(latched.sent).toEqual([]);
    });

    it("resolves the worktree's storage key when cleanup is called, before any await", async () => {
      const { createDaemonChatPluginRoute } =
        await import('../../lib/daemon-chat-plugin-route');
      let captured = 'captured-key';
      const sent: ChatPluginRoute.ChatPluginCall[] = [];
      const r = createDaemonChatPluginRoute({
        platform: 'linux',
        reachable: () => true,
        worktreeKey: () => captured,
        warn: () => undefined,
        send: async (call) => {
          await Promise.resolve();
          sent.push(call);
          return { removed: true, errorCode: null };
        },
      });
      const pending = r.remove({ projectId: 'p', worktreeId: 'gone' });
      captured = 'fallback-id';
      await pending;
      expect(sent).toEqual([
        {
          operation: 'core.catalog.chatPlugin.remove',
          params: { projectId: 'p', worktreeKey: 'captured-key' },
        },
      ]);
    });
  });
}
