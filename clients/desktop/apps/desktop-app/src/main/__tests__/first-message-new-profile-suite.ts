import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { readPluginCatalog } from '@canopy/execution-engine/node/plugins/catalog-read-health';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { CURATED_PLUGIN_MARKETPLACE_ID } from '@canopy/protocol/plugins';
import type { WorkerAgentTurnCapabilities } from '@canopy/protocol/canopy-core';
import type * as PluginServiceModule from '../plugins/plugin-service';
import { pluginMutationPeer } from '../plugins/__tests__/plugin-mutation-peer';
import { inProcessCatalogCacheSession } from './helpers/catalog-cache-daemon';

export interface FirstMessageHost {
  readonly message: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
    readonly userMessageId: string;
    readonly text: string;
  };
  readonly start: () => Promise<{
    readonly saved: jest.Mock;
    readonly launch: jest.SpyInstance;
  }>;
  readonly send: (data: object, saved: jest.Mock) => Promise<unknown>;
  readonly setPreferences: (preferences: Partial<PreferencesData>) => void;
}

type Picks = {
  collectionIds: string[];
  skillRefs: { sourceId: string; skillName: string }[];
  pluginRefs: { marketplaceId: string; pluginName: string }[];
};
const NOTHING: Picks = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
};
const curated = (pluginName: string): Picks => ({
  ...NOTHING,
  pluginRefs: [{ marketplaceId: CURATED_PLUGIN_MARKETPLACE_ID, pluginName }],
});
const AGENTS = [
  { agent: 'claude', model: 'claude-sonnet-4-6' },
  { agent: 'codex', model: 'gpt-5.5' },
] as const;
type Agent = (typeof AGENTS)[number];
const CATALOGS = ['only the default plugins listed', 'no catalog'] as const;

export function registerFirstMessageNewProfileSuite(
  host: FirstMessageHost,
): void {
  describe('the first message in a new profile with the default plugins', () => {
    let root = '';
    let service: typeof PluginServiceModule;
    let updates = 0;
    let sends = 0;
    let letUpdatesEnd: () => void = () => undefined;
    let updatesEnd: Promise<void> = Promise.resolve();
    let offInCodex: string[] = [];
    const before = new Map<string, string | undefined>();
    const setEnv = (key: string, value: string | undefined): void => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    const data = (...path: string[]): string => join(root, 'data', ...path);
    const defaults = (...path: string[]): string =>
      data('curated-plugins', 'marketplace', ...path);
    const catalogFile = (): string => data('plugins-cache.json');
    const saveJson = (file: string, value: unknown): void => {
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, JSON.stringify(value));
    };
    const savedCatalog = (): { refreshed: boolean; ids: string[] } => {
      const read = readPluginCatalog(catalogFile());
      return read.state === 'valid'
        ? {
            refreshed: read.data.lastRefreshed !== '',
            ids: read.data.marketplaces.map(({ id }) => id),
          }
        : { refreshed: false, ids: [] };
    };
    const holdUpdates = (): void => {
      updatesEnd = new Promise((resolve) => {
        letUpdatesEnd = resolve;
      });
    };
    const updateStarted = async (): Promise<void> => {
      for (let tries = 0; tries < 1_000 && updates === 0; tries += 1)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(updates).toBe(1);
    };

    const writeDefaultPlugin = (name: string): void => {
      saveJson(defaults('.claude-plugin', 'marketplace.json'), {
        name: 'defaults',
        owner: { name: 'App' },
        plugins: [{ name, source: `./${name}` }],
      });
      saveJson(defaults('.agents', 'plugins', 'marketplace.json'), {
        name: 'defaults',
        plugins: [{ name, source: { source: 'local', path: `./${name}` } }],
      });
      for (const provider of ['claude', 'codex'])
        saveJson(defaults(name, `.${provider}-plugin`, 'plugin.json'), {
          name,
          version: '1.0.0',
          description: name,
        });
    };
    const listDefaultPlugins = async (): Promise<void> => {
      const { publishPluginCatalog } =
        await import('../plugins/plugin-catalog-store');
      const rows = await service.scanManagedMarketplacesFresh();
      await publishPluginCatalog({
        version: 2,
        lastRefreshed: '',
        marketplaces: rows.filter(
          ({ id }) => id === CURATED_PLUGIN_MARKETPLACE_ID,
        ),
      });
      expect(savedCatalog()).toEqual({
        refreshed: false,
        ids: [CURATED_PLUGIN_MARKETPLACE_ID],
      });
    };

    beforeEach(async () => {
      root = realpathSync(mkdtempSync(join(tmpdir(), 'first-message-')));
      updates = 0;
      offInCodex = [];
      updatesEnd = Promise.resolve();
      letUpdatesEnd = (): void => undefined;
      for (const [key, value] of [
        ['CANOPY_DATA_DIR', data()],
        ['CLAUDE_CONFIG_DIR', undefined],
        ['CODEX_HOME', join(root, '.codex')],
      ] as const) {
        before.set(key, process.env[key]);
        setEnv(key, value);
      }
      mkdirSync(data(), { recursive: true });
      mkdirSync(join(root, '.codex'), { recursive: true });
      jest.spyOn(os, 'homedir').mockReturnValue(root);
      writeDefaultPlugin('docs');
      const team = join(root, '.claude', 'plugins', 'marketplaces', 'team');
      saveJson(join(team, '.claude-plugin', 'marketplace.json'), {
        name: 'team',
        owner: { name: 'Team' },
        plugins: [{ name: 'lint', source: './lint' }],
      });
      saveJson(join(team, 'lint', '.claude-plugin', 'plugin.json'), {
        name: 'lint',
        version: '1.0.0',
      });
      saveJson(join(root, '.claude', 'plugins', 'known_marketplaces.json'), {
        team: {
          source: { source: 'github', repo: 'acme/team' },
          installLocation: team,
          lastUpdated: '2026-12-01T00:00:00.000Z',
        },
      });

      const mutations = await import('../lib/daemon-plugin-mutation-route');
      const { runDaemonPluginMutation } = pluginMutationPeer();
      jest
        .spyOn(mutations, 'runDaemonPluginMutation')
        .mockImplementation(runDaemonPluginMutation);
      const cacheRoute = await import('../lib/daemon-catalog-cache-route');
      const usedRoute = cacheRoute.daemonCatalogCacheRoute;
      const ownRoute = cacheRoute.createDaemonCatalogCacheRoute({
        platform: 'linux',
        reachable: () => true,
        session: inProcessCatalogCacheSession(),
      });
      jest
        .spyOn(usedRoute, 'scan')
        .mockImplementation((...args) => ownRoute.scan(...args));
      jest.spyOn(usedRoute, 'token').mockImplementation(() => ownRoute.token());
      jest
        .spyOn(usedRoute, 'publish')
        .mockImplementation((...args) => ownRoute.publish(...args));
      jest
        .spyOn(usedRoute, 'publishPair')
        .mockImplementation((...args) => ownRoute.publishPair(...args));
      const defaultsCatalog = await import('../plugins/curated-plugin-catalog');
      jest
        .spyOn(defaultsCatalog, 'fetchCuratedPluginsForSync')
        .mockResolvedValue(null);
      const inventory = await import('../plugins/invocable-inventory-service');
      jest
        .spyOn(inventory, 'refreshInvocableInventoryAfterMutation')
        .mockReturnValue(undefined);
      const persistence = await import('../lib/workspace-persistence');
      jest
        .spyOn(persistence, 'readProjectPluginDefaults')
        .mockResolvedValue({});
      const scopes = await import('../plugins/connector-scope');
      jest
        .spyOn(scopes, 'resolveCachedConnectorScope')
        .mockResolvedValue({ kind: 'personal' });

      const claude = await import('../agents/claude-process-host-runner');
      jest
        .spyOn(claude, 'runClaudeCliProcessOffMain')
        .mockImplementation(async ({ args }) => {
          if (args.join(' ') === 'plugin marketplace update team') {
            updates += 1;
            await updatesEnd;
          }
          return { stdout: '[]', stderr: '' };
        });
      const executable = await import('../codex/codex-executable-availability');
      jest
        .spyOn(executable, 'withOptionalCodex')
        .mockImplementation((read) => read());
      const codex = await import('../plugins/codex-marketplace-service');
      jest
        .spyOn(codex, 'addCodexMarketplace')
        .mockResolvedValue({ accepted: false, error: 'Not added.' });
      jest.spyOn(codex, 'listCodexPlugins').mockImplementation(() =>
        Promise.resolve({
          marketplaces: offInCodex.length
            ? [
                {
                  name: 'defaults',
                  path: defaults('.agents', 'plugins', 'marketplace.json'),
                  plugins: offInCodex.map((name) => ({
                    name,
                    installed: true,
                    enabled: false,
                    source: { type: 'local', path: defaults(name) },
                  })),
                },
              ]
            : [],
          marketplaceLoadErrors: [],
        } as never),
      );
      service = await import('../plugins/plugin-service');
      service.resetBuiltInMarketplaceScanCacheForTests();
      const { syncDaemonCatalogToken } =
        await import('../plugins/plugin-catalog-store');
      await syncDaemonCatalogToken();
      host.setPreferences({
        globalPluginSelections: curated('docs'),
        initializedCuratedPluginDefaults: ['docs'],
      });
    });

    afterEach(async () => {
      letUpdatesEnd();
      await settleDetachedWork();
      for (const [key, value] of before) setEnv(key, value);
      service.resetBuiltInMarketplaceScanCacheForTests();
      rmSync(root, { recursive: true, force: true });
    });

    const send = async (
      { agent, model }: Agent,
      pluginSelections = NOTHING,
    ): Promise<{ answer: unknown; saves: number; starts: number }> => {
      const { saved, launch } = await host.start();
      sends += 1;
      const answer = await host.send(
        {
          ...host.message,
          userMessageId: `${host.message.userMessageId}-${String(sends)}`,
          providerType: agent,
          executionHarness: agent,
          model,
          startsNewTrackedChat: true,
          deferredToolsAllowed: true,
          pluginSelections,
        },
        saved,
      );
      return {
        answer,
        saves: saved.mock.calls.length,
        starts: launch.mock.calls.length,
      };
    };
    const pluginsOfTurn = async (
      { agent }: Agent,
      selections = NOTHING,
    ): Promise<
      Pick<WorkerAgentTurnCapabilities, 'unprepared'> & { names: string[] }
    > => {
      const { capabilitiesForDaemonTurn } =
        await import('../canopy-runtime/daemon-turn-capabilities');
      const { projectId, worktreeId, chatId } = host.message;
      const { plugins, unprepared } = await capabilitiesForDaemonTurn(
        {
          kind: 'owner.turn.capabilities',
          projectId,
          worktreeId,
          chatId,
          provider: agent,
          selections: { ...selections },
          inheritsProjectDefaults: true,
        },
        AbortSignal.timeout(8_000),
      );
      return {
        names: plugins.map(({ pluginName, path }) => {
          expect(path).toBe(defaults(pluginName));
          return pluginName;
        }),
        unprepared,
      };
    };
    const RUN_ONCE = {
      answer: { disposition: 'dispatched' },
      saves: 1,
      starts: 1,
    };
    const REFUSED = {
      answer: { refusedSend: expect.anything() as unknown },
      saves: 0,
      starts: 0,
    };

    it.each(
      AGENTS.flatMap((agent) =>
        CATALOGS.map((catalog) => ({ ...agent, catalog })),
      ),
    )(
      'runs once with them on $agent while marketplace updates are still running ($catalog)',
      async ({ catalog, ...chat }) => {
        if (catalog !== 'no catalog') await listDefaultPlugins();
        holdUpdates();
        const others = [
          service.loadMarketplaces(),
          service.refreshMarketplaces(undefined, {
            providerUpdates: 'if-stale',
          }),
          service.loadMarketplaces(),
        ];
        await updateStarted();

        expect(await send(chat)).toEqual(RUN_ONCE);
        expect(await pluginsOfTurn(chat)).toEqual({
          names: ['docs'],
          unprepared: [],
        });
        expect(savedCatalog().refreshed).toBe(false);

        letUpdatesEnd();
        for (const { success } of await Promise.all(others))
          expect(success).toBe(true);
        await settleDetachedWork();
        expect(savedCatalog()).toEqual({
          refreshed: true,
          ids: expect.arrayContaining([
            'team',
            CURATED_PLUGIN_MARKETPLACE_ID,
          ]) as unknown,
        });
      },
      30_000,
    );

    it('leaves the marketplace updates to a refresh that runs after it', async () => {
      await listDefaultPlugins();
      holdUpdates();
      expect(await send(AGENTS[1])).toEqual(RUN_ONCE);
      expect(savedCatalog().refreshed).toBe(false);
      letUpdatesEnd();
      await settleDetachedWork();
      expect(updates).toBe(1);
      expect(savedCatalog()).toMatchObject({
        refreshed: true,
        ids: expect.arrayContaining(['team']) as unknown,
      });
    }, 30_000);

    it('updates the marketplaces once for pages that load together, and again when a person asks', async () => {
      holdUpdates();
      const loads = [1, 2, 3].map(() => service.loadMarketplaces());
      await updateStarted();
      const asked = service.refreshMarketplaces(undefined, {
        providerUpdates: 'always',
      });
      letUpdatesEnd();
      for (const { success, data: loaded } of await Promise.all(loads)) {
        expect(success).toBe(true);
        expect(loaded?.marketplaces.map(({ id }) => id)).toContain('team');
      }
      expect(await asked).toMatchObject({ success: true });
      expect(updates).toBe(2);
    }, 30_000);

    it.each(
      AGENTS.flatMap((agent) => [
        { ...agent, what: 'is not on this computer', plugin: 'gone' },
        { ...agent, what: 'lost its files', plugin: 'docs' },
      ]),
    )(
      'is refused on $agent when a chosen plugin $what',
      async ({ what, plugin, ...chat }) => {
        await listDefaultPlugins();
        if (plugin === 'docs')
          rmSync(defaults('docs'), { recursive: true, force: true });
        expect({ what, ...(await send(chat, curated(plugin))) }).toEqual({
          what,
          ...REFUSED,
        });
        expect(await pluginsOfTurn(chat, curated(plugin))).toEqual({
          names: [],
          unprepared: [
            `The plugin "${plugin}" isn't ready on this computer. Install it again, or turn it off.`,
          ],
        });
      },
      30_000,
    );

    it.each(CATALOGS)(
      'runs without a default plugin that is turned off in Codex (%s)',
      async (catalog) => {
        offInCodex = ['docs'];
        if (catalog !== 'no catalog') await listDefaultPlugins();
        holdUpdates();
        expect(await pluginsOfTurn(AGENTS[1])).toEqual({
          names: [],
          unprepared: [],
        });
      },
      30_000,
    );

    it.each(AGENTS)(
      'runs once on $agent without plugins when the catalog is in the older format',
      async (chat) => {
        host.setPreferences({});
        saveJson(catalogFile(), {
          version: 1,
          lastRefreshed: '2026-12-01T00:00:00.000Z',
          marketplaces: [],
        });
        expect(await pluginsOfTurn(chat)).toEqual({
          names: [],
          unprepared: [],
        });
        expect(await send(chat)).toEqual(RUN_ONCE);
      },
      30_000,
    );

    it('still reports a damaged catalog, and rebuilds it', async () => {
      writeFileSync(catalogFile(), '{"version":2,');
      const report = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
      expect(await send(AGENTS[1])).toEqual(RUN_ONCE);
      expect(report.mock.calls.map(([text]) => String(text))).toContainEqual(
        expect.stringContaining(`${catalogFile()} is damaged`),
      );
      report.mockRestore();
      expect(savedCatalog()).toMatchObject({
        refreshed: true,
        ids: expect.arrayContaining(['team']) as unknown,
      });
    }, 30_000);
  });
}
