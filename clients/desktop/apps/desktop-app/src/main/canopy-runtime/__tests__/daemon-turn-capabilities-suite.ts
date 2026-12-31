import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  WorkerAgentDelegateItemsRequest,
  WorkerAgentTurnCapabilitiesRequest,
} from '@canopy/protocol/canopy-core';
import { PIPELINE_EDITOR_REQUIRED_SKILL_REF } from '@canopy/desktop-shared/lib/pipeline-editor-tools';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { InstalledItemRef } from '@canopy/protocol/installed-items';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type * as PluginResolverModule from '../../plugins/plugin-resolver';
import type * as DaemonDelegateItemsModule from '../daemon-delegate-items';
import type * as DaemonTurnCapabilitiesModule from '../daemon-turn-capabilities';
import { registerDaemonTurnBrokenCodexSuite } from './daemon-turn-broken-codex-suite';
import { registerDaemonTurnMcpServersSuite } from './daemon-turn-mcp-servers-suite';
import { endMock } from './end-mock';

type Module = typeof DaemonTurnCapabilitiesModule;

const REQUEST: WorkerAgentTurnCapabilitiesRequest = {
  kind: 'owner.turn.capabilities',
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
  provider: 'claude',
  selections: {
    collectionIds: [],
    skillRefs: [{ sourceId: 's', skillName: 'demo' }],
    pluginRefs: [],
  },
  turnedOff: { skillRefs: [{ sourceId: 's', skillName: 'off' }] },
  inheritsProjectDefaults: true,
};

export function registerDaemonTurnCapabilitiesSuite(): void {
  registerDaemonTurnMcpServersSuite();
  registerDaemonTurnBrokenCodexSuite();
  describe('skills and plugins of a turn core-daemon runs (CAN-9909)', () => {
    const context = jest.fn();
    const sources = jest.fn();
    const preferences = jest.fn();
    const home = jest.fn();
    const signal = new AbortController().signal;
    let module: Module;

    beforeEach(() => {
      context.mockReset();
      sources.mockReset();
      preferences.mockReset();
      home.mockReset().mockResolvedValue({ inheritedPluginRefs: [] });
      context.mockResolvedValue({
        selections: { collectionIds: ['c'], skillRefs: [], pluginRefs: [] },
        preferences: { marker: true },
      });
      sources.mockResolvedValue({ skills: [], plugins: [], unprepared: [] });
      jest.doMock('../../plugins/global-plugin-overlay', () => ({
        resolveEffectiveChatPluginContext: context,
      }));
      jest.doMock('../../plugins/plugin-resolver', () => ({
        resolveTurnCapabilitySources: sources,
      }));
      jest.doMock('../../lib/preferences-store', () => ({
        readPreferencesFile: preferences,
        peekPreferencesLoadError: (): null => null,
      }));
      jest.doMock('../daemon-chat-hosted-turn-settings', () => ({
        readHostedTurnSettings: (): Promise<object> =>
          Promise.resolve({ status: 'unread' }),
      }));
      jest.doMock('../../plugins/home-capabilities', () => ({
        discoverHomeCapabilities: home,
      }));
      jest.isolateModules(() => {
        module = jest.requireActual('../daemon-turn-capabilities');
      });
    });
    afterEach(() => {
      endMock('../../plugins/global-plugin-overlay');
      endMock('../../plugins/plugin-resolver');
      endMock('../../lib/preferences-store');
      endMock('../../plugins/home-capabilities');
      endMock('../daemon-chat-hosted-turn-settings');
    });

    it("reads the chat's picks behind the defaults, minus what the chat turned off", async () => {
      await module.capabilitiesForDaemonTurn(REQUEST, signal);
      const [picks, target, overlay] = context.mock.calls[0] as unknown[];
      expect(picks).toMatchObject({
        skillRefs: [{ sourceId: 's', skillName: 'demo' }],
      });
      expect(target).toEqual({
        projectId: 'project-1',
        worktreeId: 'worktree-1',
        chatId: 'chat-1',
        providerType: 'claude',
      });
      expect(overlay).toMatchObject({
        chatTombstones: { skillRefs: [{ sourceId: 's', skillName: 'off' }] },
        inheritsProjectDefaults: true,
        includeChatTombstones: true,
      });
      expect(sources).toHaveBeenCalledWith(
        { collectionIds: ['c'], skillRefs: [], pluginRefs: [] },
        { projectId: 'project-1', worktreeId: 'worktree-1' },
        'claude',
        expect.objectContaining({
          collectionIds: [],
          skillRefs: [{ sourceId: 's', skillName: 'demo' }],
        }),
        { marker: true },
      );

      await module.capabilitiesForDaemonTurn(
        { ...REQUEST, projectId: PIPELINE_EDITOR_PROJECT_ID },
        signal,
      );
      expect(context).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        expect.anything(),
        false,
      );
    });

    it("uses a Bot's own plugins until its chat picks some", async () => {
      const bot = { ...REQUEST, projectId: 'app-advisor' };
      const preferred = { sourceId: 's', skillName: 'preferred' };
      preferences.mockResolvedValue({
        appAdvisorPluginSelections: {
          collectionIds: [],
          skillRefs: [preferred],
          pluginRefs: [],
        },
      });
      await module.capabilitiesForDaemonTurn(bot, signal);
      await module.capabilitiesForDaemonTurn(
        { ...bot, selections: undefined },
        signal,
      );
      expect(context.mock.calls.map(([picks]) => picks as unknown)).toEqual([
        expect.objectContaining({
          skillRefs: [{ sourceId: 's', skillName: 'demo' }],
        }),
        expect.objectContaining({ skillRefs: [preferred] }),
      ]);
      expect(context.mock.calls.map(([, , last]) => last as unknown)[1]).toBe(
        false,
      );
    });

    it("adds the plugins turned on in Claude's settings for an OpenCode Bot, read from the Bot's own folder, and for no other turn", async () => {
      const fromClaude = {
        marketplaceId: 'market',
        pluginName: 'notes',
        installPath: '/claude/notes',
      };
      const tombstones = { pluginRefs: [] };
      const selections = { collectionIds: [], skillRefs: [], pluginRefs: [] };
      context.mockResolvedValue({ selections, chatTombstones: tombstones });
      home.mockResolvedValue({ inheritedPluginRefs: [fromClaude] });
      const bot = { ...REQUEST, projectId: 'app-advisor' };
      for (const request of [
        { ...bot, provider: 'opencode' as const },
        { ...bot, provider: 'claude' as const },
        { ...bot, provider: 'codex' as const },
        { ...REQUEST, provider: 'opencode' as const },
      ])
        await module.capabilitiesForDaemonTurn(request, signal);
      expect(home.mock.calls).toEqual([
        [
          {
            cwd: expect.stringMatching(
              /app-workspaces.app-advisor.home$/,
            ) as string,
            selections,
            tombstones,
            signal,
          },
        ],
      ]);
      expect(
        sources.mock.calls.map((call: unknown[]) => call.slice(5)),
      ).toEqual([[undefined, [fromClaude]], [], [], []]);
    });

    it("gives every workflow editor turn the writing skill, and the editor's own picks when the chat saved none", async () => {
      const editor = { ...REQUEST, projectId: PIPELINE_EDITOR_PROJECT_ID };
      const demo = { sourceId: 's', skillName: 'demo' };
      const preferred = { sourceId: 's', skillName: 'preferred' };
      preferences.mockResolvedValue({
        pipelineEditorPluginSelections: {
          collectionIds: [],
          skillRefs: [preferred],
          pluginRefs: [],
        },
      });
      await module.capabilitiesForDaemonTurn(editor, signal);
      await module.capabilitiesForDaemonTurn(
        { ...editor, selections: undefined },
        signal,
      );
      expect(context.mock.calls.map(([picks]) => picks as unknown)).toEqual([
        expect.objectContaining({
          skillRefs: [demo, PIPELINE_EDITOR_REQUIRED_SKILL_REF],
        }),
        expect.objectContaining({
          skillRefs: [preferred, PIPELINE_EDITOR_REQUIRED_SKILL_REF],
        }),
      ]);
    });

    it('answers a failed check with a reason and never with the text of an unknown error', async () => {
      context.mockRejectedValueOnce(
        new Error('ENOENT /home/person/token=abc123'),
      );
      await expect(
        module.capabilitiesForDaemonTurn(REQUEST, signal),
      ).resolves.toEqual({
        skills: [],
        plugins: [],
        unprepared: ["The app couldn't check this chat's skills and plugins."],
      });
      sources.mockRejectedValueOnce(
        new Error('Skill unavailable (access-removed)'),
      );
      await expect(
        module.capabilitiesForDaemonTurn(REQUEST, signal),
      ).resolves.toMatchObject({
        unprepared: [
          "A skill this chat uses isn't available to you here (access-removed).",
        ],
      });
    });

    it('names the skills of picks and collections, leaves out what is off, and says what is missing by name only for its own picks', async () => {
      const root = mkdtempSync(join(tmpdir(), 'w106-main-'));
      const actual = (path: string): object => jest.requireActual(path);
      const mocks: Readonly<Record<string, object>> = {
        '../../installed-items/installed-item-policy': {
          readInstalledItemPolicy: () =>
            Promise.resolve({
              isDisabled: (ref: InstalledItemRef) =>
                (ref.kind === 'skill' && ref.skillName === 'off') ||
                (ref.kind === 'plugin' && ref.pluginName === 'off-plugin'),
              canonical: (ref: InstalledItemRef) => ref,
              disabledPluginRefs: [],
              hasDisabledKind: () => false,
              isUnreadInClaude: () => false,
            }),
        },
        '../../collections/collection-store': {
          readCollectionConfig: (id: string) =>
            Promise.resolve(
              id === 'c1'
                ? {
                    collection: {
                      name: 'Team',
                      skills: [
                        { sourceId: 's', skillName: 'member' },
                        { sourceId: 's', skillName: 'off' },
                      ],
                      plugins: [],
                      mcpServers: [],
                    },
                  }
                : null,
            ),
        },
        '../../skills/paths': {
          getSkillDir: (source: string, name: string) =>
            join(root, source, name),
          getSkillsRootDir: () => root,
          isBuiltinSourceId: () => false,
        },
        '../../plugins/plugin-service': {
          loadMarketplaces: () =>
            Promise.resolve({
              success: true,
              data: {
                marketplaces: [
                  {
                    id: 'codex-market',
                    installLocation: root,
                    plugins: [
                      {
                        name: 'charts',
                        facets: {
                          codex: {
                            name: 'charts',
                            installLocation: join(root, 'charts'),
                          },
                        },
                      },
                    ],
                  },
                ],
              },
            }),
        },
        '../../plugins/harness-installs': {
          createPendingAwareHarnessInstallReader: () => ({
            read: () =>
              Promise.resolve({
                'plugin:codex-market/charts': {
                  version: 1,
                  harnesses: {
                    claude: {
                      status: 'installed',
                      via: 'converted',
                      updatedAt: '2026-12-26T00:00:00.000Z',
                    },
                  },
                  createdAt: '2026-12-26T00:00:00.000Z',
                  updatedAt: '2026-12-26T00:00:00.000Z',
                },
              }),
          }),
        },
        '../../lib/paths': {
          getMcpServerFilePath: (id: string) => join(root, `${id}.json`),
        },
        '../../skills/skill-install-context': {
          assertStoredSkillContext: () => Promise.resolve(),
        },
      };
      try {
        for (const name of ['demo', 'member', 'off']) {
          mkdirSync(join(root, 's', name), { recursive: true });
          writeFileSync(
            join(root, 's', name, 'SKILL.md'),
            `---\nname: ${name}\ndescription: About ${name}\n---\nHi\n`,
          );
        }
        writeFileSync(
          join(root, 'srv.json'),
          JSON.stringify({
            version: 1,
            server: {
              definition: {
                id: 'srv',
                name: 'Tracker',
                description: '',
                type: 'command',
                command: 'tracker',
                createdAt: '',
                updatedAt: '',
              },
              configs: [
                {
                  id: 'cfg',
                  name: 'Default',
                  description: '',
                  enabled: true,
                  envVars: {},
                  extraArgs: [],
                  extraHeaders: {},
                  createdAt: '',
                  updatedAt: '',
                },
              ],
            },
          }),
        );
        jest.dontMock('../../plugins/plugin-resolver');
        jest.dontMock('../../lib/preferences-store');
        let resolver: typeof PluginResolverModule | undefined;
        jest.isolateModules(() => {
          for (const [path, value] of Object.entries(mocks))
            jest.doMock(path, () => ({ ...actual(path), ...value }));
          resolver = jest.requireActual('../../plugins/plugin-resolver');
        });
        if (!resolver) throw new Error('not loaded');
        const { resolveTurnCapabilitySources } = resolver;
        const read = (
          collectionIds: string[],
          skillNames: string[],
          picked = true,
        ): ReturnType<typeof resolveTurnCapabilitySources> => {
          const chosen = {
            collectionIds,
            skillRefs: skillNames.map((skillName) => ({
              sourceId: 's',
              skillName,
            })),
            pluginRefs: [{ marketplaceId: 'm', pluginName: 'gone-plugin' }],
            mcpServerRefs: [
              { serverId: 'srv', configId: 'cfg' },
              {
                serverId: 'shared-id',
                configId: 'cfg',
                owner: { type: 'organization' as const, organizationId: 'o' },
              },
            ],
          };
          const used = collectionIds.includes('dead')
            ? chosen
            : { ...chosen, pluginRefs: [], mcpServerRefs: [] };
          return resolveTurnCapabilitySources(
            used,
            { projectId: 'project-1', worktreeId: 'worktree-1' },
            'claude',
            picked
              ? used
              : { collectionIds: [], skillRefs: [], pluginRefs: [] },
            {} as PreferencesData,
          );
        };
        await expect(read(['c1'], ['demo', 'off'])).resolves.toEqual({
          skills: ['demo', 'member'].map((name) => ({
            name,
            description: `About ${name}`,
            sourceDir: join(root, 's', name),
            from: { kind: 'skill', sourceId: 's', skillName: name },
          })),
          plugins: [],
          unprepared: [],
        });
        const drawn = join(root, 'charts', 'skills', 'draw');
        mkdirSync(join(root, 'charts', '.codex-plugin'), { recursive: true });
        mkdirSync(drawn, { recursive: true });
        writeFileSync(
          join(root, 'charts', '.codex-plugin', 'plugin.json'),
          JSON.stringify({ name: 'charts' }),
        );
        writeFileSync(
          join(drawn, 'SKILL.md'),
          '---\nname: draw\ndescription: Draws\n---\nHi\n',
        );
        const charts = {
          marketplaceId: 'codex-market',
          pluginName: 'charts',
        };
        const turned = {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [charts],
        };
        const chartsFor = (
          provider: 'claude' | 'codex',
        ): ReturnType<typeof resolveTurnCapabilitySources> =>
          resolveTurnCapabilitySources(
            turned,
            { projectId: 'project-1', worktreeId: 'worktree-1' },
            provider,
            turned,
            {} as PreferencesData,
          );
        await expect(chartsFor('claude')).resolves.toMatchObject({
          skills: [{ name: 'draw', description: 'Draws', plugin: charts }],
          plugins: [],
          unprepared: [],
        });
        await expect(chartsFor('codex')).resolves.toMatchObject({
          skills: [],
          plugins: [charts],
          unprepared: [],
        });
        await expect(read(['dead'], ['gone'])).resolves.toMatchObject({
          skills: [],
          unprepared: [
            'A deleted collection is still selected. Remove it in Plugins.',
            'The MCP server "Tracker" can\'t be used in background turns yet.',
            "An MCP server shared by your organization can't be used in background turns yet.",
            'The skill "gone" isn\'t installed on this computer. Install it again, or remove it in Plugins.',
            'The plugin "gone-plugin" isn\'t ready on this computer. Install it again, or turn it off.',
          ],
        });
        const deleted = {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
          mcpServerRefs: [{ serverId: 'no-such-server', configId: 'cfg' }],
          unresolvedCapabilities: ['Charts', 'Maps'].map((name) => ({
            kind: 'plugin' as const,
            sourceId: 'https://user:secret@example.com/repo',
            catalogId: name,
            name,
          })),
        };
        const told = await resolveTurnCapabilitySources(
          deleted,
          { projectId: 'project-1', worktreeId: 'worktree-1' },
          'claude',
          deleted,
          {} as PreferencesData,
        );
        expect(told.unprepared).toEqual([
          '"Charts", "Maps" aren\'t installed on this computer. Install what is missing, or remove it in Plugins.',
          'A deleted MCP server is still selected. Remove it in Plugins.',
        ]);
        rmSync(join(root, 's', 'member'), { recursive: true });
        await expect(read(['c1'], ['demo'])).resolves.toMatchObject({
          unprepared: [
            'A skill from the collection "Team" isn\'t installed on this computer. Install it again, or remove it in Plugins.',
          ],
        });
        const plugin = (
          pluginName: string,
        ): {
          marketplaceId: string;
          pluginName: string;
          installPath: string;
        } => {
          const installPath = join(root, 'claude', pluginName);
          mkdirSync(installPath, { recursive: true });
          return { marketplaceId: 'm', pluginName, installPath };
        };
        const inherited = [
          plugin('notes'),
          plugin('off-plugin'),
          { ...plugin('gone'), installPath: join(root, 'nowhere') },
        ];
        const nothing = { collectionIds: [], skillRefs: [], pluginRefs: [] };
        const inherit = (
          refs: typeof inherited,
        ): ReturnType<typeof resolveTurnCapabilitySources> =>
          resolveTurnCapabilitySources(
            nothing,
            { projectId: 'app-advisor', worktreeId: 'work' },
            'opencode',
            nothing,
            {} as PreferencesData,
            undefined,
            refs,
          );
        await expect(inherit(inherited)).resolves.toMatchObject({
          plugins: [
            {
              marketplaceId: 'm',
              pluginName: 'notes',
              path: join(root, 'claude', 'notes'),
              provider: 'claude',
              mode: 'native',
            },
          ],
          unprepared: [],
        });
        const served = plugin('with-server');
        writeFileSync(
          join(served.installPath, '.mcp.json'),
          JSON.stringify({ mcpServers: { tracker: { command: 'tracker' } } }),
        );
        await expect(inherit([served])).resolves.toMatchObject({
          plugins: [],
          unprepared: [
            "A plugin turned on in Claude's settings has its own MCP servers, which can't be used in background turns yet.",
          ],
        });
        await expect(read(['dead'], ['gone'], false)).resolves.toMatchObject({
          skills: [],
          unprepared: [
            "A collection from your defaults wasn't found.",
            "An MCP server from your defaults can't be used in background turns yet.",
            "An MCP server shared by your organization can't be used in background turns yet.",
            "A skill from your defaults isn't installed on this computer. Install it again, or remove it in Plugins.",
            "A plugin from your defaults isn't ready on this computer. Install it again, or turn it off.",
          ],
        });
      } finally {
        for (const path of Object.keys(mocks)) jest.dontMock(path);
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('refuses a turn for a collection it cannot read only while that collection is turned on, and never for its name alone', async () => {
      const root = mkdtempSync(join(tmpdir(), 'unread-collection-'));
      const unread = new Error('The collections cannot be read.');
      let named = false;
      const mocks: Readonly<Record<string, object>> = {
        '../../installed-items/installed-item-policy': {
          readInstalledItemPolicy: () =>
            Promise.resolve({
              isDisabled: (ref: InstalledItemRef) =>
                ref.kind === 'collection' && ref.collectionId === '0ff',
              canonical: (ref: InstalledItemRef) => ref,
              disabledPluginRefs: [],
              hasDisabledKind: () => false,
              isUnreadInClaude: () => false,
            }),
        },
        '../../collections/collection-store': {
          readCollectionConfig: (id: string) => {
            if (id !== 'c1' || named) return Promise.reject(unread);
            named = true;
            return Promise.resolve({
              collection: {
                name: 'Team',
                skills: [{ sourceId: 's', skillName: 'gone' }],
                plugins: [],
                mcpServers: [],
              },
            });
          },
        },
        '../../skills/paths': {
          getSkillDir: (source: string, name: string) =>
            join(root, source, name),
          getSkillsRootDir: () => root,
          isBuiltinSourceId: () => false,
        },
        '../../skills/skill-install-context': {
          assertStoredSkillContext: () => Promise.resolve(),
        },
      };
      try {
        jest.dontMock('../../plugins/plugin-resolver');
        jest.dontMock('../../lib/preferences-store');
        let resolver: typeof PluginResolverModule | undefined;
        jest.isolateModules(() => {
          for (const [path, value] of Object.entries(mocks))
            jest.doMock(path, () => ({
              ...jest.requireActual<object>(path),
              ...value,
            }));
          resolver = jest.requireActual('../../plugins/plugin-resolver');
        });
        if (!resolver) throw new Error('not loaded');
        const { resolveTurnCapabilitySources } = resolver;
        const read = (
          ...collectionIds: string[]
        ): ReturnType<typeof resolveTurnCapabilitySources> => {
          const picked = { collectionIds, skillRefs: [], pluginRefs: [] };
          return resolveTurnCapabilitySources(
            picked,
            { projectId: 'project-1', worktreeId: 'worktree-1' },
            'claude',
            picked,
            {} as PreferencesData,
          );
        };
        await expect(read('0ff')).resolves.toEqual({
          skills: [],
          plugins: [],
          unprepared: [],
        });
        await expect(read('c2')).rejects.toBe(unread);
        await expect(read('c1')).resolves.toMatchObject({
          unprepared: [
            "A skill from a collection isn't installed on this computer. Install it again, or remove it in Plugins.",
          ],
        });
      } finally {
        for (const path of Object.keys(mocks)) jest.dontMock(path);
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("starts no server a plugin turned off in the app's own Claude chat, and only marks it as off for the other agents", async () => {
      const root = mkdtempSync(join(tmpdir(), 'disabled-servers-'));
      let unread = false;
      const mocks: Readonly<Record<string, object>> = {
        '../../installed-items/installed-item-policy': {
          readInstalledItemPolicy: () =>
            Promise.resolve({
              isDisabled: () => false,
              hasDisabledKind: () => false,
              isUnreadInClaude: () => unread,
            }),
        },
        '../../lib/daemon-chat-plugin-route': {
          projectChatPlugin: () =>
            Promise.resolve({ ok: true, path: root, warnings: [] }),
        },
      };
      try {
        mkdirSync(join(root, '.claude-plugin'));
        writeFileSync(
          join(root, '.claude-plugin', 'plugin.json'),
          JSON.stringify({ name: 'demo' }),
        );
        writeFileSync(
          join(root, '.mcp.json'),
          JSON.stringify({
            mcpServers: {
              on: { command: 'on-server' },
              off: { command: 'off-server', enabled: false },
            },
          }),
        );
        jest.dontMock('../../plugins/plugin-resolver');
        let resolver: typeof PluginResolverModule | undefined;
        jest.isolateModules(() => {
          for (const [path, value] of Object.entries(mocks))
            jest.doMock(path, () => ({
              ...jest.requireActual<object>(path),
              ...value,
            }));
          resolver = jest.requireActual('../../plugins/plugin-resolver');
        });
        if (!resolver) throw new Error('not loaded');
        const { resolvePlugins, resolveTurnCapabilitySources } = resolver;
        const servers = async (
          purpose: 'claude-session' | 'copilot-session',
        ): Promise<unknown[]> => {
          const { mcpServers } = await resolvePlugins(
            { collectionIds: [], skillRefs: [], pluginRefs: [] },
            'project-1',
            'worktree-1',
            'chat-1',
            {
              purpose,
              claudeModAdmissionContext: undefined,
              preferences: {} as PreferencesData,
              packageOverlay: {
                packageDigest: 'digest',
                resources: [
                  {
                    kind: 'plugin',
                    provider: 'claude',
                    resourceId: 'demo',
                    displayName: 'Demo',
                    rootPath: root,
                  },
                ],
              } as never,
            },
          );
          return Object.values(mcpServers);
        };
        expect(await servers('claude-session')).toEqual([
          expect.objectContaining({ command: 'on-server' }),
        ]);
        expect(await servers('copilot-session')).toEqual([
          expect.objectContaining({ command: 'on-server' }),
          expect.objectContaining({ command: 'off-server', enabled: false }),
        ]);
        unread = true;
        const refusal =
          "The packaged plugin \"Demo\" can't be used, because Claude's plugin settings on this computer can't be read.";
        await expect(servers('claude-session')).rejects.toThrow(refusal);
        const none = { collectionIds: [], skillRefs: [], pluginRefs: [] };
        const turn = await resolveTurnCapabilitySources(
          none,
          { projectId: 'project-1', worktreeId: 'worktree-1' },
          'claude',
          none,
          {} as PreferencesData,
          undefined,
          [],
          undefined,
          {
            packageDigest: 'digest',
            resources: [
              {
                kind: 'plugin',
                provider: 'claude',
                resourceId: 'demo',
                displayName: 'Demo',
                rootPath: root,
              },
            ],
          } as never,
        );
        expect(turn.plugins).toEqual([]);
        expect(turn.unprepared).toEqual([expect.stringContaining(refusal)]);
      } finally {
        for (const path of Object.keys(mocks)) jest.dontMock(path);
        rmSync(root, { recursive: true, force: true });
      }
    });

    describe('a plugin whose copy without its servers cannot be made (CAN-9912)', () => {
      const ON = { command: 'on-server' };
      const OFF = { command: 'off-server', enabled: false };
      const json = (...servers: object[]): string =>
        JSON.stringify({
          mcpServers: Object.fromEntries(
            servers.map((server, index) => [`s${String(index)}`, server]),
          ),
        });

      it.each([
        ['left out', 'a server is off', json(ON, OFF), 'refused', undefined],
        [
          'left out',
          'a server is off',
          json(ON, OFF),
          'unreachable',
          undefined,
        ],
        [
          'left out',
          'nobody can tell whether one is off',
          json({ ...ON, enabled: 'no' }),
          'refused',
          undefined,
        ],
        ['left out', 'its file cannot be read', '{', 'refused', undefined],
        ['kept as it is', 'all servers are on', json(ON), 'refused', 'source'],
        [
          'kept as it is',
          'all servers are on',
          json(ON),
          'unreachable',
          'source',
        ],
        ['copied', 'the copy works', json(ON, OFF), 'works', 'copy'],
        ['copied', 'the copy works', json(ON), 'works', 'copy'],
      ] as const)(
        'is %s when %s, with and without a check of its mods (%#)',
        async (_how, _when, file, copying, loaded) => {
          const root = mkdtempSync(join(tmpdir(), 'plugin-copy-'));
          const source = join(root, 'source');
          const copy = join(root, 'copy');
          const mocks: Readonly<Record<string, object>> = {
            '../../installed-items/installed-item-policy': {
              readInstalledItemPolicy: () =>
                Promise.resolve({
                  isDisabled: () => false,
                  hasDisabledKind: () => false,
                  isUnreadInClaude: () => false,
                }),
            },
            '../../lib/daemon-chat-plugin-route': {
              projectChatPlugin: () =>
                copying === 'unreachable'
                  ? Promise.reject(new Error('no answer'))
                  : Promise.resolve(
                      copying === 'works'
                        ? { ok: true, path: copy, warnings: [] }
                        : { ok: false, warnings: ['It was not copied.'] },
                    ),
            },
          };
          try {
            for (const folder of [source, copy]) {
              mkdirSync(join(folder, '.claude-plugin'), { recursive: true });
              writeFileSync(
                join(folder, '.claude-plugin', 'plugin.json'),
                JSON.stringify({ name: 'demo' }),
              );
            }
            writeFileSync(join(source, '.mcp.json'), file);
            jest.dontMock('../../plugins/plugin-resolver');
            let resolver: typeof PluginResolverModule | undefined;
            jest.isolateModules(() => {
              for (const [path, value] of Object.entries(mocks))
                jest.doMock(path, () => ({
                  ...jest.requireActual<object>(path),
                  ...value,
                }));
              resolver = jest.requireActual('../../plugins/plugin-resolver');
            });
            if (!resolver) throw new Error('not loaded');
            const { resolvePlugins } = resolver;
            for (const enabled of [false, true]) {
              const { sdkPlugins, warnings } = await resolvePlugins(
                { collectionIds: [], skillRefs: [], pluginRefs: [] },
                'project-1',
                'worktree-1',
                'chat-1',
                {
                  purpose: 'claude-session',
                  claudeModAdmissionContext: enabled
                    ? ({
                        enabled,
                        admissions: [],
                        ambientPlugins: [],
                        claudeConfigDir: join(root, 'config'),
                      } as never)
                    : undefined,
                  preferences: {} as PreferencesData,
                  packageOverlay: {
                    packageDigest: 'digest',
                    resources: [
                      {
                        kind: 'plugin',
                        provider: 'claude',
                        resourceId: 'demo',
                        rootPath: source,
                      },
                    ],
                  } as never,
                },
              );
              expect(sdkPlugins).toEqual(
                loaded === undefined
                  ? []
                  : [{ type: 'local', path: join(root, loaded) }],
              );
              expect(warnings.join()).toEqual(
                loaded === undefined
                  ? expect.stringContaining('omitted from this launch')
                  : expect.not.stringContaining('omitted'),
              );
            }
          } finally {
            for (const path of Object.keys(mocks)) jest.dontMock(path);
            rmSync(root, { recursive: true, force: true });
          }
        },
        60_000,
      );
    });

    it('hands on the servers the app opened for the turn, and none when something is missing', async () => {
      const mcp = {
        leaseId: '33333333-3333-4333-8333-333333333333',
        cwd: '/work/tree',
        attended: true,
      };
      const server = {
        kind: 'route' as const,
        name: 'tracker',
        url: `http://127.0.0.1:4200/mcp/proxy/${'r'.repeat(22)}`,
        contentId: '1'.repeat(64),
      };
      const routes = { chatId: 'chat-1' };
      const open = jest.fn(
        async (
          _asked: unknown,
          _chatId: string,
          resolve: (given: never) => Promise<unknown>,
        ) => ({ resolved: await resolve(routes as never), servers: [server] }),
      );
      const ask = (): Promise<unknown> =>
        module.capabilitiesForDaemonTurn(
          { ...REQUEST, mcp },
          signal,
          () => ({ open }) as never,
        );
      await expect(ask()).resolves.toEqual({
        skills: [],
        plugins: [],
        mcpServers: [server],
        unprepared: [],
      });
      expect(open).toHaveBeenCalledWith(
        mcp,
        'chat-1',
        expect.any(Function),
        signal,
      );
      const [first] = sources.mock.calls as unknown[][];
      expect(first?.[5]).toBe(routes);
      sources.mockResolvedValueOnce({
        skills: [],
        plugins: [],
        unprepared: ['The MCP server "Linear" isn\'t ready.'],
      });
      await expect(ask()).resolves.toEqual({
        skills: [],
        plugins: [],
        unprepared: ['The MCP server "Linear" isn\'t ready.'],
      });
      open.mockRejectedValueOnce(new Error('token=abc123'));
      await expect(ask()).resolves.toEqual({
        skills: [],
        plugins: [],
        unprepared: ["The app couldn't check this chat's skills and plugins."],
      });
    });

    it("CAN-9910: hands an automation's package and its connection limits to the check, and refuses a package it can't read", async () => {
      const packageOverlay = {
        packageDigest: 'digest-1',
        resources: [
          {
            virtualSourceId: 'package',
            resourceId: 'triage',
            provider: 'claude' as const,
            rootPath: '/packages/triage',
            kind: 'standalone_skill' as const,
            displayName: 'Triage',
            invocationKeys: ['triage'],
          },
        ],
      };
      const sharedConnectionWrites = { linear: ['create_issue'] };
      const mcp = {
        leaseId: '33333333-3333-4333-8333-333333333333',
        cwd: '/work/tree',
        attended: false,
      };
      const open = jest.fn(
        async (
          _asked: unknown,
          _chatId: string,
          resolve: (given: never) => Promise<unknown>,
        ) => ({ resolved: await resolve({} as never), servers: [] }),
      );
      await module.capabilitiesForDaemonTurn(
        {
          ...REQUEST,
          mcp,
          automation: { packageOverlay, sharedConnectionWrites },
        },
        signal,
        () => ({ open }) as never,
      );
      expect(open).toHaveBeenCalledWith(
        mcp,
        'chat-1',
        expect.any(Function),
        signal,
        sharedConnectionWrites,
      );
      const [asked] = sources.mock.calls as unknown[][];
      expect(asked?.[8]).toEqual(packageOverlay);
      sources.mockClear();
      const refused = await module.capabilitiesForDaemonTurn(
        { ...REQUEST, automation: { packageOverlay: { resources: 'none' } } },
        signal,
      );
      expect(refused.unprepared).toHaveLength(1);
      expect(sources).not.toHaveBeenCalled();
    });

    it('names the plugin of a skill only to a daemon that reads it', async () => {
      const skill = { name: 'draw', description: 'Draws', sourceDir: '/s' };
      const plugin = { marketplaceId: 'm', pluginName: 'charts' };
      sources.mockResolvedValue({
        skills: [{ ...skill, plugin }],
        plugins: [],
        unprepared: [],
      });
      const asked = (reads?: boolean): Promise<unknown> =>
        module.capabilitiesForDaemonTurn(REQUEST, signal, undefined, reads);
      await expect(asked()).resolves.toMatchObject({ skills: [skill] });
      expect(JSON.stringify(await asked())).not.toContain('charts');
      await expect(asked(true)).resolves.toMatchObject({
        skills: [{ ...skill, plugin }],
      });
    });

    describe("an Agent's own items for a delegate (CAN-9909)", () => {
      const skill = (skillName: string): object => ({
        sourceId: 's',
        skillName,
      });
      const picks = (...names: string[]): Record<string, unknown> => ({
        collectionIds: [],
        skillRefs: names.map(skill),
        pluginRefs: [],
        mcpServerRefs: [],
      });
      const request: WorkerAgentDelegateItemsRequest = {
        kind: 'owner.delegate.agentItems',
        projectId: 'project-1',
        worktreeId: 'worktree-1',
        chatId: 'chat-1',
        provider: 'claude',
        agent: { ...picks('own'), collectionIds: ['c1'] },
        inheritsProjectDefaults: true,
      };
      const agentPicks = jest.fn();
      const refs = jest.fn();
      const open = jest.fn();
      let items: typeof DaemonDelegateItemsModule;

      beforeEach(() => {
        for (const each of [agentPicks, refs, open]) each.mockReset();
        const off = new Set(['off']);
        agentPicks.mockImplementation((selections: object) =>
          Promise.resolve({
            selections,
            dropped: picks('blocked'),
            withoutTurnedOff: (chosen: {
              skillRefs: { skillName: string }[];
            }) => ({
              ...chosen,
              skillRefs: chosen.skillRefs.filter(
                ({ skillName }) => !off.has(skillName),
              ),
            }),
          }),
        );
        refs.mockImplementation(
          ({ collectionIds }: { collectionIds: string[] }) =>
            Promise.resolve({
              ...(collectionIds.includes('c1')
                ? picks('own', 'member', 'off')
                : picks('member')),
              disabledRefs: [
                { kind: 'plugin', marketplaceId: 'm', pluginName: 'disabled' },
              ],
              warnings: [],
            }),
        );
        preferences.mockResolvedValue({});
        context.mockResolvedValue({ selections: picks('member') });
        jest.doMock('../../plugins/global-plugin-overlay', () => ({
          resolveAgentPluginPicks: agentPicks,
          resolveEffectiveChatPluginContext: context,
        }));
        jest.doMock('../../plugins/plugin-resolver', () => ({
          describeTurnPlugins: (): Promise<unknown[]> => Promise.resolve([]),
          describeTurnServer: jest.fn(),
          resolveEffectivePluginSelectionRefs: refs,
          resolveTurnCapabilitySources: sources,
        }));
        jest.isolateModules(() => {
          items = jest.requireActual('../daemon-delegate-items');
        });
      });

      const own = {
        ref: { kind: 'skill', ...skill('own') },
        name: 'own',
        inChat: false,
        servers: [],
      };

      it('expands collections to exact items, marks what the chat has, and leaves out what is off or blocked', async () => {
        const answer = await items.agentItemsForDelegate(request, signal);
        expect(answer).toMatchObject({
          items: [
            own,
            { ref: { kind: 'skill', ...skill('member') }, inChat: true },
          ],
          unprepared: [],
        });
        expect(answer.leftOut).toEqual([
          { kind: 'skill', name: 'blocked' },
          { kind: 'plugin', name: 'disabled' },
          { kind: 'skill', name: 'off' },
        ]);
        expect(answer).not.toHaveProperty('loaded');
      });

      it('loads exactly the items it is asked for, and none that the Agent does not use', async () => {
        const from = own.ref;
        const resolved = {
          skills: [{ name: 'own', description: '', sourceDir: '/own', from }],
          plugins: [],
          unprepared: [],
        };
        open.mockImplementation(
          async (
            _lease: unknown,
            _chat: unknown,
            resolve: (routes: object) => Promise<unknown>,
          ) => {
            await resolve({});
            return { resolved, servers: [] };
          },
        );
        const load = (skillName: string): Promise<{ loaded?: object }> =>
          items.agentItemsForDelegate(
            {
              ...request,
              load: {
                refs: [{ kind: 'skill', sourceId: 's', skillName }],
                mcp: {
                  leaseId: '11111111-1111-4111-8111-111111111111',
                  cwd: '/wt',
                  attended: true,
                },
              },
            },
            signal,
            () => ({ open }) as never,
          );
        await expect(load('own')).resolves.toMatchObject({
          loaded: { skills: [{ name: 'own', ref: from }], mcpServers: [] },
        });
        const [chosen] = sources.mock.calls[0] as unknown[];
        expect(chosen).toMatchObject(picks('own'));
        for (const refused of ['off', 'elsewhere'])
          expect(await load(refused)).not.toHaveProperty('loaded');
        expect(open).toHaveBeenCalledTimes(1);
      });

      it('gives nothing when an organization rule cannot be read or an item is missing', async () => {
        agentPicks.mockRejectedValueOnce(new Error('unreadable'));
        await expect(
          items.agentItemsForDelegate(request, signal),
        ).resolves.toMatchObject({
          items: [],
          unprepared: [
            "The app couldn't check this chat's skills and plugins.",
          ],
        });
        refs.mockImplementation((_picks: unknown, warnings: string[]) => {
          warnings.push('Collection "c1" not found, skipping.');
          return Promise.resolve({
            ...picks(),
            disabledRefs: [],
            warnings: [],
          });
        });
        await expect(
          items.agentItemsForDelegate(request, signal),
        ).resolves.toMatchObject({
          items: [],
          unprepared: ['Collection "c1" not found.'],
        });
      });
    });

    it('names no folder when something could not be prepared', async () => {
      sources.mockResolvedValueOnce({
        skills: [{ name: 'demo', description: '', sourceDir: '/skills/demo' }],
        plugins: [],
        unprepared: ['The MCP server "Linear" can\'t be used yet.'],
      });
      await expect(
        module.capabilitiesForDaemonTurn(REQUEST, signal),
      ).resolves.toEqual({
        skills: [],
        plugins: [],
        unprepared: ['The MCP server "Linear" can\'t be used yet.'],
      });
    });
  });
}
