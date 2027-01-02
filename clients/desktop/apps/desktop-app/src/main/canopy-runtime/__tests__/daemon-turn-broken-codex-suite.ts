import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectHostedTurnSettings } from '@canopy/core-runtime/node/chat/hosted-turn-settings';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import type {
  WorkerAgentTurnCapabilities,
  WorkerAgentTurnCapabilitiesRequest,
} from '@canopy/protocol/canopy-core';
import { PIPELINE_EDITOR_REQUIRED_SKILL_REF } from '@canopy/desktop-shared/lib/pipeline-editor-tools';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { CURATED_PLUGIN_MARKETPLACE_ID } from '@canopy/protocol/plugins';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { forgetDoMock } from '../../../__tests__/forgetDoMock';
import type * as HostedTurnSettingsModule from '../daemon-chat-hosted-turn-settings';
import {
  agentSettingsNoticeText,
  createClaudeSettingsGate,
} from '@canopy/core-runtime/node/agent/agent-settings';
import type * as ClaudeQueryModule from '@canopy/execution-engine/node/claude/claude-query';
import type * as ClaudeTerminalSettingsModule from '../../integration/claude-terminal-settings';
import type * as PluginResolverModule from '../../plugins/plugin-resolver';
import type * as CoreCatalogHostModule from '../core-catalog-host';
import type * as DaemonDeferredToolsRouteModule from '../daemon-deferred-tools-route';
import type * as DaemonDelegateItemsModule from '../daemon-delegate-items';
import type * as DaemonTurnCapabilitiesModule from '../daemon-turn-capabilities';
import { DaemonTurnMcpLeases } from '../daemon-turn-mcp-servers';

const NOTHING = {
  collectionIds: [] as string[],
  skillRefs: [] as { sourceId: string; skillName: string }[],
  pluginRefs: [] as { marketplaceId: string; pluginName: string }[],
};
const UNCHECKED: WorkerAgentTurnCapabilities = {
  skills: [],
  plugins: [],
  unprepared: ["The app couldn't check this chat's skills and plugins."],
};
const plugins = (
  marketplaceId: string,
  ...names: string[]
): typeof NOTHING => ({
  ...NOTHING,
  pluginRefs: names.map((pluginName) => ({ marketplaceId, pluginName })),
});
const OLLAMA = 'ollama-llama3.2:latest';
const EXITED = 'Codex app-server exited (exit code 1)';
const NO_MANIFEST =
  'lint: Local Codex plugin "lint" did not contain .codex-plugin/plugin.json at /lint.';
type LoadPlugins = typeof PluginResolverModule.resolvePlugins;
type TerminalConfig = Awaited<
  ReturnType<
    typeof ClaudeTerminalSettingsModule.buildClaudeTerminalLaunchConfig
  >
>;
const HUNG = 'It never finished.';
const NAMED = { marketplaceName: 'listed' };
const APP_DEFAULTS = {
  globalPluginSelections: plugins(CURATED_PLUGIN_MARKETPLACE_ID, 'docs'),
  initializedCuratedPluginDefaults: ['docs'],
};

type Mocks = Readonly<Record<string, () => object>>;

function becomes(used: object, own: object): () => void {
  const before = Object.getOwnPropertyDescriptors(used);
  const fill = (next: PropertyDescriptorMap): void => {
    for (const key of Reflect.ownKeys(used)) Reflect.deleteProperty(used, key);
    Object.defineProperties(used, next);
  };
  fill(Object.getOwnPropertyDescriptors(own));
  return () => fill(before);
}

function useOwnMocks(mocks: Mocks): () => void {
  const made = new Set<object>();
  for (const [path, value] of Object.entries(mocks))
    jest.doMock(path, () => {
      const own = value();
      made.add(own);
      return own;
    });
  const putBack = Object.entries(mocks).flatMap(([path, value]) => {
    const loadedEarlier = jest.requireMock<object>(path);
    return made.has(loadedEarlier) ? [] : [becomes(loadedEarlier, value())];
  });
  return () => {
    for (const undo of putBack.reverse()) undo();
    for (const path of Object.keys(mocks)) forgetDoMock(jest, path);
  };
}

export function registerDaemonTurnBrokenCodexSuite(): void {
  describe('a turn core-daemon runs while Codex is installed but fails', () => {
    let root = '';
    let marketplacePath = '';
    let preferences: Partial<PreferencesData> = {};
    let projectDefaults: object = {};
    let stored: Partial<PersistedChatTab> | null | undefined;
    let failedScan: { marketplaceName?: string; error: string } | undefined;
    let moreMarketplaces: object[] = [];
    let codex: () => Promise<unknown>;
    let asked = 0;
    let limits: jest.SpyInstance | undefined;
    let forgetMocks: (() => void) | undefined;
    let hung: Promise<string>;
    let sayHung: () => void;
    let hangTimer: NodeJS.Timeout | undefined;
    let silence: Promise<never>;
    let endSilence: () => void;
    let module: typeof DaemonTurnCapabilitiesModule;
    const savedClaudeFolder = process.env.CLAUDE_CONFIG_DIR;

    const broken = (): Promise<unknown> =>
      Promise.resolve({
        marketplaces: [],
        marketplaceLoadErrors: [{ marketplacePath, message: 'Not loaded.' }],
      });
    const working = (...turnedOff: string[]): (() => Promise<unknown>) => {
      return () =>
        Promise.resolve({
          marketplaces: [
            {
              name: 'listed',
              path: marketplacePath,
              plugins: ['docs', 'lint'].map((name) => ({
                name,
                installed: true,
                enabled: !turnedOff.includes(name),
              })),
            },
          ],
          marketplaceLoadErrors: [],
        });
    };
    const catalog = (): Promise<object> =>
      Promise.resolve({
        success: true,
        data: {
          version: 2,
          lastRefreshed: '',
          marketplaces: [
            [CURATED_PLUGIN_MARKETPLACE_ID, 'docs'],
            ['market', 'lint'],
          ]
            .map(([id, name]): object => ({
              id,
              name: failedScan ? 'listed' : id,
              installLocation: root,
              plugins: [
                {
                  name,
                  facets: Object.fromEntries(
                    (failedScan ? ['claude'] : ['claude', 'codex']).map(
                      (provider) => [
                        provider,
                        {
                          provider,
                          mode: 'native',
                          name,
                          category: '',
                          sourcePath: '',
                          installLocation: join(root, String(name)),
                        },
                      ],
                    ),
                  ),
                },
              ],
              providerStatus: {
                codex: failedScan
                  ? { accepted: false, ...failedScan }
                  : { accepted: true, marketplacePath },
              },
            }))
            .concat(moreMarketplaces),
        },
      });
    const mocks: Readonly<Record<string, () => object>> = {
      '../../lib/preferences-store': () => ({
        readPreferencesFile: () => Promise.resolve(preferences),
        peekPreferencesLoadError: () => null,
        readLocalMemoryEnabledPreference: () => Promise.resolve(false),
      }),
      '../../lib/workspace-persistence': () => ({
        readProjectPluginDefaults: () => Promise.resolve(projectDefaults),
      }),
      '../../plugins/connector-scope': () => ({
        resolveCachedConnectorScope: () =>
          Promise.resolve({ kind: 'personal' }),
        resolveConnectorScope: () => Promise.resolve({ kind: 'personal' }),
      }),
      '../../organization-capabilities/service': () => ({
        organizationLayerForWorkspace: () => Promise.resolve(undefined),
      }),
      '../../plugins/plugin-service': () => ({
        loadMarketplaces: catalog,
        loadMarketplacesCacheOnly: catalog,
      }),
      '../../plugins/codex-marketplace-service': () => ({
        listCodexPlugins: () => {
          asked += 1;
          return codex();
        },
      }),
      '../../codex/codex-executable-availability': () => ({
        withOptionalCodex: (read: () => Promise<unknown>) => read(),
      }),
      '../../pipelines/config-paths': () => ({
        getBundledSkillsDir: () => root,
        getBundledSkillDir: (name: string) => join(root, name),
      }),
      '../daemon-chat-hosted-turn-settings': () => {
        const { readHostedTurnSettings } = jest.requireActual<
          typeof HostedTurnSettingsModule
        >('../daemon-chat-hosted-turn-settings');
        const query = (): Promise<object> =>
          stored
            ? Promise.resolve({
                chat: projectHostedTurnSettings({
                  id: 'chat-1',
                  messages: [],
                  ...stored,
                } as unknown as PersistedChatTab),
              })
            : stored === null
              ? Promise.resolve({})
              : Promise.reject(new Error('Not read.'));
        const session = (): Promise<never> =>
          Promise.resolve({ query } as never);
        return {
          readHostedTurnSettings: (
            ...[chat, options]: Parameters<typeof readHostedTurnSettings>
          ) =>
            readHostedTurnSettings(chat, {
              ...options,
              route: () => 'daemon',
              session,
            }),
        };
      },
    };

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'broken-codex-turn-'));
      marketplacePath = join(root, '.agents', 'plugins', 'marketplace.json');
      process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
      for (const name of ['docs', 'lint']) {
        mkdirSync(join(root, name, '.claude-plugin'), { recursive: true });
        writeFileSync(
          join(root, name, '.claude-plugin', 'plugin.json'),
          JSON.stringify({ name, version: '1.0.0' }),
        );
      }
      preferences = {};
      projectDefaults = {};
      stored = { providerType: 'claude', executionHarness: 'claude' };
      codex = broken;
      asked = 0;
      failedScan = undefined;
      moreMarketplaces = [];
      hung = new Promise((resolve) => {
        sayHung = (): void => resolve(HUNG);
      });
      silence = new Promise((_resolve, reject) => {
        endSilence = (): void => reject(new Error(EXITED));
      });
      silence.catch(() => undefined);
      jest.isolateModules(() => {
        forgetMocks = useOwnMocks(
          Object.fromEntries(
            Object.entries(mocks).map(([path, value]) => [
              path,
              (): object => ({
                ...jest.requireActual<object>(path),
                ...value(),
              }),
            ]),
          ),
        );
        module = jest.requireActual('../daemon-turn-capabilities');
      });
    });
    afterEach(() => {
      limits?.mockRestore();
      limits = undefined;
      clearTimeout(hangTimer);
      hangTimer = undefined;
      forgetMocks?.();
      forgetMocks = undefined;
      if (savedClaudeFolder === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedClaudeFolder;
      rmSync(root, { recursive: true, force: true });
    });

    const turn = (
      fields: Partial<WorkerAgentTurnCapabilitiesRequest> = {},
      servers = false,
    ): Promise<WorkerAgentTurnCapabilities> => {
      const none = (): never => {
        throw new Error('No server was picked.');
      };
      return module.capabilitiesForDaemonTurn(
        {
          kind: 'owner.turn.capabilities',
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          chatId: 'chat-1',
          provider: 'claude',
          selections: NOTHING,
          inheritsProjectDefaults: true,
          ...(servers && {
            mcp: {
              leaseId: '33333333-3333-4333-8333-333333333333',
              cwd: root,
              attended: true,
            },
          }),
          ...fields,
        },
        new AbortController().signal,
        servers
          ? () =>
              new DaemonTurnMcpLeases({
                proxy: () =>
                  ({
                    ensureStarted: none,
                    registerRoute: none,
                    unregisterRoutesForSession: () => undefined,
                  }) as never,
                broker: none,
              })
          : undefined,
      );
    };
    const names = ({ plugins }: WorkerAgentTurnCapabilities): string[] =>
      plugins.map(({ pluginName }) => pluginName);

    it.each([
      ['', false],
      [' and may load MCP servers', true],
    ])(
      'runs a Claude turn in a chat where nothing is selected%s',
      async (_which, servers) => {
        await expect(turn({}, servers)).resolves.toEqual({
          skills: [],
          plugins: [],
          ...(servers && { mcpServers: [] }),
          unprepared: [],
        });
        expect(asked).toBe(0);
      },
    );

    it.each([
      ['fails', broken],
      ['never answers', (): Promise<unknown> => new Promise(() => undefined)],
    ])(
      'runs a Claude turn without the plugins the app gives every chat when Codex %s',
      async (_how, answer) => {
        preferences = APP_DEFAULTS;
        codex = answer;
        for (const servers of [false, true]) {
          const given = await turn({}, servers);
          expect([names(given), given.unprepared]).toEqual([[], []]);
        }
        expect(asked).toBe(2);
      },
      30_000,
    );

    it('runs a Claude turn of the workflow editor with its own skill', async () => {
      const { skillName } = PIPELINE_EDITOR_REQUIRED_SKILL_REF;
      mkdirSync(join(root, skillName));
      writeFileSync(join(root, skillName, 'SKILL.md'), 'Write a workflow.\n');
      await expect(
        turn({ projectId: PIPELINE_EDITOR_PROJECT_ID }),
      ).resolves.toMatchObject({
        skills: [{ name: skillName }],
        unprepared: [],
      });
    });

    it.each([
      ['a Google chat', { providerType: 'antigravity' as const }],
      [
        "an Ollama chat on Claude's harness",
        {
          providerType: 'ollama' as const,
          executionHarness: 'claude' as const,
        },
      ],
      ['an old Ollama chat that saved only its model', { model: OLLAMA }],
      ['a chat whose agent cannot be read', undefined],
      ['a missing chat without a pick from the app', null],
    ])(
      'still refuses %s, which core-daemon asks for as Claude',
      async (_chat, chat) => {
        stored = chat;
        await expect(turn()).resolves.toEqual(UNCHECKED);
      },
    );

    it('reads a catalog that was saved while Codex failed as one nobody could check', async () => {
      failedScan = { marketplaceName: 'listed', error: EXITED };
      const selections = plugins('market', 'lint');
      await expect(turn({ selections })).resolves.toEqual(UNCHECKED);
      codex = working('lint');
      const off = await turn({ selections });
      expect([names(off), off.unprepared]).toEqual([[], []]);
      codex = working();
      expect(names(await turn({ selections }))).toEqual(['lint']);
      codex = broken;
      const nothing = await turn();
      expect([names(nothing), nothing.unprepared]).toEqual([[], []]);
    });

    it.each([
      ['first scan failed, so Codex never named it', { error: EXITED }],
      [
        'scan found no plugin for several reasons, and only one is about its content',
        {
          marketplaceName: 'listed',
          error: `${NO_MANIFEST}; docs: The marketplace checkout looks incomplete.`,
        },
      ],
      [
        'new revision could not be listed, and only an older one had no Codex plugins',
        {
          marketplaceName: 'listed',
          error: EXITED,
          structurallyInvalidAtRevision: 'older',
        },
      ],
    ])(
      'never runs a plugin turned off in Codex from a marketplace whose %s',
      async (_which, scan) => {
        failedScan = scan;
        const selections = plugins('market', 'lint');
        codex = working('lint');
        const off = await turn({ selections });
        expect([names(off), off.unprepared]).toEqual([[], []]);
        codex = working();
        expect(names(await turn({ selections }))).toEqual(['lint']);
        codex = broken;
        await expect(turn({ selections })).resolves.toEqual(UNCHECKED);
      },
    );

    it.each([
      ['has no plugins for Codex', { error: `${NO_MANIFEST}; ${NO_MANIFEST}` }],
      [
        'the app took out of Codex',
        {
          marketplaceName: 'listed',
          error:
            'listed: Codex marketplace "listed" was not returned by plugin/list or plugin/installed.',
          structurallyInvalidAtRevision: 'current',
        },
      ],
    ])(
      'runs a picked plugin without asking Codex when its marketplace %s',
      async (_which, scan) => {
        failedScan = scan;
        const given = await turn({ selections: plugins('market', 'lint') });
        expect([names(given), given.unprepared]).toEqual([['lint'], []]);
        expect(asked).toBe(0);
      },
    );

    it.each<[string, { marketplaceName?: string }, string, string[]]>([
      ["another marketplace that isn't in the app", NAMED, 'other', ['lint']],
      ['another marketplace the app knows', {}, 'known', ['lint']],
      ['this marketplace', NAMED, 'listed', []],
      ['a marketplace that may be this one', {}, 'other', []],
    ])(
      'reads an unlisted marketplace beside a load error of %s',
      async (_whose, scan, folder, loaded) => {
        failedScan = { ...scan, error: EXITED };
        moreMarketplaces = [
          {
            id: 'known',
            name: 'known',
            plugins: [],
            providerStatus: {
              codex: { error: 'No Codex plugins were detected.' },
            },
          },
        ];
        codex = (): Promise<unknown> =>
          Promise.resolve({
            marketplaces: [],
            marketplaceLoadErrors: [
              {
                marketplacePath: join(
                  tmpdir(),
                  'codex-of-nobody',
                  '.tmp',
                  'marketplaces',
                  folder,
                  '.agents',
                  'plugins',
                  'marketplace.json',
                ),
                message: 'Not loaded.',
              },
            ],
          });
        const given = await turn({ selections: plugins('market', 'lint') });
        expect([names(given), given.unprepared]).toEqual([
          loaded,
          loaded.length > 0 ? [] : UNCHECKED.unprepared,
        ]);
      },
    );

    const never = (): Promise<unknown> => {
      hangTimer ??= setTimeout(sayHung, 3_000);
      return silence;
    };
    const unlessHung = async <R>(work: Promise<R>): Promise<R | string> => {
      try {
        return await Promise.race([work, hung]);
      } finally {
        endSilence();
        await Promise.race([
          work.catch(() => undefined),
          new Promise((resolve) => setTimeout(resolve, 1_000)),
        ]);
      }
    };
    const hurry = (): void => {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      limits = jest
        .spyOn(AbortSignal, 'timeout')
        .mockImplementation((ms) => timeout(ms / 100));
    };
    const isolated = async <T, R>(
      path: string,
      extra: Mocks,
      run: (loaded: T) => Promise<R>,
    ): Promise<R | string> => {
      const ended: (R | string)[] = [];
      let limit: NodeJS.Timeout | undefined;
      const putBack: (() => void)[] = [];
      try {
        await jest.isolateModulesAsync(async () => {
          putBack.push(useOwnMocks(extra));
          const loaded = jest.requireActual<T & object>(path);
          limit = setTimeout(sayHung, 4_000);
          ended.push(await unlessHung(run(loaded)));
        });
      } finally {
        clearTimeout(limit);
        for (const undo of putBack) undo();
      }
      for (const value of ended) return value;
      throw new Error('Nothing ran.');
    };

    it('refuses a picked plugin soon when Codex never answers', async () => {
      hurry();
      codex = never;
      await expect(
        unlessHung(turn({ selections: plugins('market', 'lint') })),
      ).resolves.toEqual(UNCHECKED);
      expect(asked).toBe(1);
    }, 10_000);

    it("asks a Codex that never answers only once when the chat also has the app's plugins", async () => {
      hurry();
      preferences = APP_DEFAULTS;
      codex = never;
      await expect(
        unlessHung(turn({ selections: plugins('market', 'lint') })),
      ).resolves.toEqual(UNCHECKED);
      expect(asked).toBe(1);
    }, 10_000);

    it.each([
      ['fails', broken],
      ['never answers', never],
    ])(
      "says why a delegate can't get its Agent's plugin when Codex %s",
      async (_how, answer) => {
        hurry();
        codex = answer;
        await expect(
          isolated<typeof DaemonDelegateItemsModule, unknown>(
            '../daemon-delegate-items',
            {},
            ({ agentItemsForDelegate }) =>
              agentItemsForDelegate(
                {
                  kind: 'owner.delegate.agentItems',
                  projectId: 'project-1',
                  worktreeId: 'worktree-1',
                  chatId: 'chat-1',
                  provider: 'claude',
                  agent: plugins('market', 'lint'),
                  inheritsProjectDefaults: true,
                },
                new AbortController().signal,
              ),
          ),
        ).resolves.toEqual({
          items: [],
          leftOut: [],
          unprepared: UNCHECKED.unprepared,
        });
      },
      10_000,
    );

    const terminal = (
      pluginSelections: typeof NOTHING,
      projectId: string,
      watch: {
        written?: string[];
        onLoad?: (load: LoadPlugins) => LoadPlugins;
        starts?: ReturnType<typeof ClaudeQueryModule.claudeStarts>;
      } = {},
    ): Promise<TerminalConfig | string> =>
      isolated<typeof ClaudeTerminalSettingsModule, TerminalConfig>(
        '../../integration/claude-terminal-settings',
        {
          '../../integration/desktop-integration-server': () => ({
            getDesktopIntegrationServer: (): object => ({
              getCanopyWorktreeMcpUrl: () => 'http://127.0.0.1:1/mcp',
              getClaudeTerminalHookUrl: () => 'http://127.0.0.1:1/hook',
              getClaudeMcpHeadersUrl: () => 'http://127.0.0.1:1/headers',
              setClaudeMcpHeaders: () => new Map(),
            }),
          }),
          '../../lib/daemon-chat-plugin-route': () => ({
            ...jest.requireActual<object>('../../lib/daemon-chat-plugin-route'),
            projectChatPlugin: () => Promise.reject(new Error('No folder.')),
          }),
          '@canopy/execution-engine/node/claude/claude-query': () => ({
            ...jest.requireActual<object>(
              '@canopy/execution-engine/node/claude/claude-query',
            ),
            claudeStarts: () => watch.starts,
          }),
          '../../lib/node-runtime': () => ({
            getDesktopNodeRuntime: () =>
              Promise.resolve({ nodeProcess: { command: '/node' } }),
          }),
          '../../lib/model-policy-state': () => ({
            isModelBlockedByStoredPolicy: () => Promise.resolve(false),
            isOrgModelPolicyActiveForStoredAccount: () =>
              Promise.resolve(false),
          }),
          '../../collections/collection-store': () => ({
            readCollectionConfig: (): Promise<null> => Promise.resolve(null),
          }),
          '../../agents/work-owner': () => ({
            resolveSessionWorkOwner: () => Promise.resolve(undefined),
          }),
          '../../terminal/worker-terminal': () => ({
            desktopTerminalEnvironmentFor: () => ({}),
          }),
          '../../lib/chat-tabs-reader': () => ({
            readPersistedChatPluginInheritance: () =>
              Promise.resolve({ inheritsProjectDefaults: true }),
          }),
          '@canopy/desktop-shared/node/claude/claude-mod-admission-launch':
            () => ({
              ...jest.requireActual<object>(
                '@canopy/desktop-shared/node/claude/claude-mod-admission-launch',
              ),
              resolveClaudeModAdmissionContext: () =>
                Promise.resolve(undefined),
            }),
          '../../pipelines/config-paths': () => ({
            ...jest.requireActual<object>('../../pipelines/config-paths'),
            getBundledSkillsDir: () => root,
            getBundledSkillDir: (name: string) => join(root, name),
            getBundledClaudeBinaryPath: () => '/claude',
            getBundledRgBinaryPath: () => '/rg',
            getBundledRtkBinaryPath: () => '/rtk',
            getRtkManagedEnv: () => ({}),
          }),
        },
        ({ buildClaudeTerminalLaunchConfig }) => {
          if (watch.onLoad) {
            const resolver = jest.requireActual<typeof PluginResolverModule>(
              '../../plugins/plugin-resolver',
            );
            const load = watch.onLoad(resolver.resolvePlugins);
            jest.spyOn(resolver, 'resolvePlugins').mockImplementation(load);
          }
          return buildClaudeTerminalLaunchConfig({
            projectId,
            worktreeId: 'worktree-1',
            chatId: 'chat-1',
            cwd: root,
            runtimeDir: join(root, 'runtime'),
            sessionKey: 'terminal',
            authToken: 'token',
            sdkSessionId: '33333333-3333-4333-8333-333333333333',
            resumeExistingSession: false,
            pluginSelections,
            writeRuntimeFiles: (files) => {
              watch.written?.push(...files.map(({ content }) => content));
              return Promise.resolve();
            },
          });
        },
      );

    it.each([
      ['fails', broken],
      ['never answers', never],
    ])(
      'starts a Claude Code terminal without the plugins the app gives every chat when Codex %s',
      async (_how, answer) => {
        hurry();
        preferences = APP_DEFAULTS;
        codex = answer;
        await expect(terminal(NOTHING, 'project-1')).resolves.toMatchObject({
          sessionKey: 'terminal',
        });
        expect(asked).toBeGreaterThan(0);
      },
      10_000,
    );

    it.each([true, false])(
      'starts a Claude Code terminal with the agent settings of the project only when they are agreed (%s)',
      async (agreed) => {
        const changed = {
          repository: 'r',
          name: '.mcp.json',
          fingerprint: 'f',
          path: join(root, '.mcp.json'),
          kind: 'new' as const,
        };
        const tellChat = jest.fn();
        const written: string[] = [];
        const started = await terminal(NOTHING, 'project-1', {
          written,
          starts: {
            gate: createClaudeSettingsGate({
              check: () =>
                Promise.resolve(
                  agreed
                    ? { agreed }
                    : {
                        agreed,
                        changes: [changed],
                        unsearched: false,
                        rules: { deny: ['Read(/secret)'], ask: [] },
                      },
                ),
              isWatched: () => Promise.resolve(true),
              rules: () => Promise.resolve({ deny: [], ask: [] }),
              onClosed: () => (): void => undefined,
            }),
            onWithheld: jest.fn(),
            tellChat: (chat, notice) => {
              tellChat(chat, agentSettingsNoticeText(notice));
            },
          },
        });
        const { args, env } = started as unknown as {
          args: string[];
          env: Record<string, string>;
        };
        const sources = args[args.indexOf('--setting-sources') + 1];
        expect(sources).toBe(agreed ? 'user,project,local' : 'user');
        expect(args.slice(0, 2)).toEqual(
          agreed ? ['--settings', expect.any(String)] : ['--add-dir', root],
        );
        expect(env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD).toBe(
          agreed ? undefined : '1',
        );
        expect(written.join().includes('Read(/secret)')).toBe(!agreed);
        expect(tellChat.mock.calls).toEqual(
          agreed
            ? []
            : [
                [
                  expect.objectContaining({ chatId: 'chat-1' }),
                  expect.stringContaining(changed.path),
                ],
              ],
        );
      },
    );

    it.each(['project', 'chat'] as const)(
      'starts a Claude Code terminal without a deleted collection the %s still turns on, and names where it is selected',
      async (place) => {
        const dead = { ...NOTHING, collectionIds: ['dead'] };
        if (place === 'project')
          projectDefaults = { defaultPluginSelections: dead };
        codex = working();
        await expect(
          terminal(place === 'chat' ? dead : NOTHING, 'project-1'),
        ).resolves.toMatchObject({
          skippedPicks: [{ kind: 'collection', from: [{ place }] }],
        });
      },
      10_000,
    );

    it.each(['project-1', 'app-advisor'])(
      "says plainly why a Claude Code terminal in %s can't start with a picked plugin",
      async (projectId) => {
        codex = (): Promise<unknown> => Promise.reject(new Error(EXITED));
        await expect(
          terminal(plugins('market', 'lint'), projectId),
        ).rejects.toThrow(
          /^Claude Code didn't start, because this chat's skills and plugins can't all be used\. The app couldn't check this chat's skills and plugins\.$/,
        );
      },
    );

    it.each([
      ['starts a Claude Code terminal with', 1],
      ['says why a Claude Code terminal cannot start without', 2],
    ])(
      '%s a picked MCP server that failed to load %i time(s) and works in the check',
      async (_does, failures) => {
        codex = working();
        writeFileSync(
          join(root, 'lint', '.mcp.json'),
          JSON.stringify({ mcpServers: { tracker: { command: 'never' } } }),
        );
        const written: string[] = [];
        let loads = 0;
        const started = terminal(plugins('market', 'lint'), 'project-1', {
          written,
          onLoad:
            (load) =>
            async (...args): ReturnType<LoadPlugins> => {
              const loaded = await load(...args);
              loads += 1;
              return loads > failures
                ? loaded
                : {
                    ...loaded,
                    mcpServers: {},
                    mcpCapabilityIdentities: {},
                    warnings: ['MCP server "tracker" skipped.'],
                  };
            },
        });
        if (failures === 1) {
          await expect(started).resolves.toMatchObject({
            sessionKey: 'terminal',
          });
          expect(written.join()).toContain('tracker');
        } else
          await expect(started).rejects.toThrow(
            "Claude Code didn't start, because this chat's skills and plugins can't all be used. The plugin \"lint\" has an MCP server that didn't load. Try again, or check the server in MCP Servers.",
          );
        expect(loads).toBe(2);
      },
      10_000,
    );

    const SKILL = { sourceId: 'source', skillName: 'review' };
    const rows = {
      skills: [
        { ...SKILL, name: 'review', description: 'Reviews', source: 'mine' },
      ],
      plugins: ['docs', 'lint'].map((pluginName) => ({
        marketplaceId:
          pluginName === 'docs' ? CURATED_PLUGIN_MARKETPLACE_ID : 'market',
        pluginName,
        name: pluginName,
        description: '',
        marketplaceName: 'listed',
        claudeSupported: true,
        codexSupported: true,
      })),
      accountMcpServers: [],
    };

    it.each<[string, () => Promise<unknown>, string[]]>([
      ['fails', broken, ['docs', 'lint']],
      ['never answers', never, ['docs', 'lint']],
      ['works', working('lint'), ['lint']],
    ])(
      'reads the catalog that tool search uses when Codex %s, and counts a plugin nobody could check as turned off',
      async (_how, answer, off) => {
        hurry();
        codex = answer;
        await expect(
          isolated<typeof CoreCatalogHostModule, object>(
            '../core-catalog-host',
            {
              '../../services/plugin-catalog-service': () => ({
                readCatalogMainSnapshotRows: (): Promise<object> =>
                  Promise.resolve(rows),
              }),
              '../../collections/collection-store': () => ({
                readCollectionIndex: (): Promise<object> =>
                  Promise.resolve({ collections: [] }),
                readCollectionConfig: (): Promise<null> =>
                  Promise.resolve(null),
              }),
            },
            async ({ readDesktopCatalogMainFacts }) => {
              const { snapshot } = await readDesktopCatalogMainFacts({
                action: 'owner.catalog.mainFacts',
                snapshot: true,
                accountConnections: false,
                organization: null,
              });
              return {
                skills: snapshot?.skills.map(({ skillName }) => skillName),
                off: snapshot?.codexDisabledPluginRefs.map(
                  ({ pluginName }) => pluginName,
                ),
              };
            },
          ),
        ).resolves.toEqual({ skills: ['review'], off });
      },
      10_000,
    );

    const askForTools = (
      payload: object,
      requested: () => unknown = () => undefined,
    ): Promise<unknown> =>
      isolated<typeof DaemonDeferredToolsRouteModule, unknown>(
        '../daemon-deferred-tools-route',
        {
          '../desktop-runtime': () => ({
            getActiveDesktopRuntime: (): object => ({
              query: () => Promise.resolve({ entries: [] }),
            }),
          }),
          '../../deferred-tools/reload-coordinator': () => ({
            deferredToolsReloadCoordinator: {
              request: () => Promise.resolve(requested()),
            },
          }),
        },
        ({ createDaemonDeferredToolsRoute }) =>
          new Promise((resolve, reject) => {
            const client = {
              signal: new AbortController().signal,
              openStream: (): Promise<object> =>
                Promise.resolve({
                  close: () => undefined,
                  onFrame: (listen: (frame: object) => void) => {
                    listen({
                      kind: 'item',
                      item: { kind: 'request', requestId: 'r1', payload },
                    });
                    return (): void => undefined;
                  },
                }),
              instruction: (
                _name: string,
                { outcome }: { outcome: unknown },
              ): Promise<void> => Promise.resolve(resolve(outcome)),
            };
            createDaemonDeferredToolsRoute({
              connect: () => Promise.resolve(client as never),
            })
              .ensureHostBridge()
              .catch(reject);
          }),
      );

    it.each([
      ['nothing picked', NOTHING, 0],
      ['a picked plugin', plugins('market', 'lint'), 1],
    ])(
      'lets an agent search for tools in a chat with %s while Codex fails',
      async (_with, pluginSelections, times) => {
        codex = (): Promise<unknown> => Promise.reject(new Error(EXITED));
        const answer = await askForTools({
          action: 'catalog.read',
          provider: 'claude',
          pluginSelections,
        });
        expect(answer).not.toHaveProperty('error');
        expect(answer).toMatchObject({
          ok: true,
          value: { effectiveSelections: { pluginRefs: [] } },
        });
        expect(asked).toBe(times);
      },
    );

    it('loads no tool while Codex fails, says why, and leaves the turn alone', async () => {
      codex = (): Promise<unknown> => Promise.reject(new Error(EXITED));
      const requested = jest.fn(() => ({ accepted: true, requestId: 'r2' }));
      const load = {
        action: 'reload.request',
        recipient: {
          workspaceId: 'project-1',
          worktreeId: 'worktree-1',
          chatId: 'chat-1',
        },
        toolCallId: 'call-1',
        additions: {
          skillRefs: [],
          pluginRefs: plugins('market', 'lint').pluginRefs,
          mcpServerRefs: [],
        },
        enabledResources: [],
      };
      await expect(askForTools(load, requested)).resolves.toEqual({
        ok: false,
        error: {
          kind: 'failed_precondition',
          message:
            "Nothing was loaded, because this chat can't use it. The app couldn't check this chat's skills and plugins. Continue with the tools you have.",
        },
      });
      expect(requested).not.toHaveBeenCalled();
      codex = working();
      await expect(askForTools(load, requested)).resolves.toMatchObject({
        ok: true,
      });
      expect(requested).toHaveBeenCalledTimes(1);
    });

    it('keeps a plugin the app gives every chat off when the person turned it off in Codex', async () => {
      preferences = APP_DEFAULTS;
      codex = working('docs');
      const off = await turn();
      expect([names(off), off.unprepared]).toEqual([[], []]);
      codex = working();
      const on = await turn();
      expect([names(on), on.unprepared]).toEqual([['docs'], []]);
    });

    it.each<
      [
        string,
        Partial<WorkerAgentTurnCapabilitiesRequest>,
        Partial<PreferencesData>,
        object,
      ]
    >([
      ['Codex as its agent', { provider: 'codex' }, {}, {}],
      ['OpenCode as its agent', { provider: 'opencode' }, {}, {}],
      ['a plugin', { selections: plugins('market', 'lint') }, {}, {}],
      [
        'a plugin that the app also gives every chat',
        { selections: plugins(CURATED_PLUGIN_MARKETPLACE_ID, 'docs') },
        APP_DEFAULTS,
        {},
      ],
      [
        'a plugin turned on by hand for every chat',
        {},
        { globalPluginSelections: plugins('market', 'lint') },
        {},
      ],
      [
        'a skill',
        {
          selections: {
            ...NOTHING,
            skillRefs: [{ sourceId: 's', skillName: 'demo' }],
          },
        },
        {},
        {},
      ],
      [
        'a collection',
        { selections: { ...NOTHING, collectionIds: ['c0'] } },
        {},
        {},
      ],
      [
        'an MCP server',
        {
          selections: {
            ...NOTHING,
            mcpServerRefs: [{ serverId: 'server', configId: 'cfg' }],
          },
        },
        {},
        {},
      ],
      ['project defaults nobody could read', {}, {}, { unread: true }],
    ])(
      'still refuses a chat with %s, in the same words',
      async (_with, fields, given, defaults) => {
        preferences = given;
        projectDefaults = defaults;
        await expect(turn(fields)).resolves.toEqual(UNCHECKED);
        expect(asked).toBeGreaterThan(0);
      },
    );
  });
}
